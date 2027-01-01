//! C3 Zero-Credential IPC Gateway + R2 P1-2 Full SSE (`GET` + `POST` with body) + Native Auth/Quick-Capture Skeleton.
//! Fix Round 1 hardened:
//! - Pre-connect SSE stream registration + `InFlightFetchRegistry` for instant cancel/revoke disconnect
//! - Strict end-to-end REST deadline across connect/write/read
//! - Checked arithmetic, `Content-Length` completeness, strict chunked termination, 3-state SSE chunk drain
//! - Independent SSE budgets (size-line, single-chunk, pending buffer) & pre-decode 4 MiB body cap
//! - Sanitized error messages (zero raw upstream status lines, chunk lengths, or external detail reflection)

use crate::auth_state::{
    validate_issuer_fingerprint, CleanExitInspectStatus, DesktopAuthStateStore,
};
use crate::plane1_runtime::{
    generate_csprng_hex, parse_loopback_runtime_addr, ActiveRuntimeCredentials,
};
use crate::security::{compute_sha256_hex, SecurityError};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_IPC_FETCH_TIMEOUT_MS: u64 = 15_000;
const MAX_IPC_FETCH_TIMEOUT_MS: u64 = 60_000;
const MAX_IPC_RESPONSE_BYTES: usize = 8 * 1024 * 1024; // 8 MiB safety cap
const MAX_IPC_REQUEST_BODY_BYTES: usize = 4 * 1024 * 1024; // 4 MiB safety cap
const MAX_SSE_HEADER_BYTES: usize = 65_536;
const MAX_SSE_CHUNK_SIZE_LINE_BYTES: usize = 64;
const MAX_SSE_SINGLE_CHUNK_BYTES: usize = 1024 * 1024; // 1 MiB per SSE chunk
const MAX_SSE_PENDING_BUFFER_BYTES: usize = 2 * 1024 * 1024; // 2 MiB undecoded buffer cap
const MAX_QUICK_DRAFT_BYTES: usize = 16_384;
const IO_POLL_SLICE_MS: u64 = 100;
const WRITE_CHUNK_BYTES: usize = 16_384;
const MAX_TOMBSTONE_ENTRIES: usize = 512;

const FORBIDDEN_OUTBOUND_HEADERS: &[&str] = &[
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-opcorbit-session-token",
    "x-opcorbit-ipc-channel",
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
    "te",
];

const FORBIDDEN_INBOUND_HEADERS: &[&str] = &[
    "set-cookie",
    "set-cookie2",
    "authorization",
    "proxy-authenticate",
    "www-authenticate",
    "x-opcorbit-session-token",
];

static FETCH_OP_SEQ: AtomicU64 = AtomicU64::new(1);
static HANDLE_INSTANCE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Strictly sanitized desktop session view returned by `get_desktop_session_state`.
/// NEVER contains plaintext `session_token`, Cookie secret, `human_confirm_hmac_secret`, or loopback proxy handle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedSessionView {
    pub connected: bool,
    pub runtime_connected: bool,
    pub authenticated: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub session_generation: u64,
    pub issuer_fingerprint: Option<String>,
    pub principal_summary: Option<String>,
    pub execution_mode: String,
    pub transport_mode: String,
    pub api_base_url: Option<String>,
    pub browser_target_url: Option<String>,
    pub runtime_pid: Option<u32>,
    pub allowed_origins: Vec<String>,
    pub clean_exit_state: String,
    pub pending_revoke_locked: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DesktopApiFetchRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub body_base64: Option<String>,
    #[serde(default)]
    pub client_request_id: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopApiFetchResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: BTreeMap<String, String>,
    pub body_base64: String,
}

fn default_get_method() -> String {
    "GET".to_string()
}

/// R2 P1-2: Full SSE open request supporting BOTH `GET /api/plane1/ip01/status-events`
/// AND `POST /api/plane1/turns` with JSON `body`, `headers`, and optional pre-allocated `client_stream_id`.
#[derive(Debug, Clone, Deserialize)]
pub struct DesktopApiSseOpenRequest {
    #[serde(default = "default_get_method")]
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub body_base64: Option<String>,
    #[serde(default)]
    pub client_stream_id: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopApiSseOpenResponse {
    pub stream_id: String,
    pub status: u16,
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopApiSseCloseReceipt {
    pub stream_id: String,
    pub closed: bool,
    pub already_closed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DesktopSseChannelEvent {
    Chunk {
        stream_id: String,
        data_base64: String,
    },
    End {
        stream_id: String,
        reason: String,
    },
    Error {
        stream_id: String,
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct NativeAuthSheetRequest {
    pub issuer_fingerprint: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub tenant_id: Option<String>,
    #[serde(default)]
    pub actor_id: Option<String>,
    #[serde(default)]
    pub target_control_epoch: Option<u64>,
    #[serde(default)]
    pub reason_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeAuthSheetReceipt {
    pub sheet_state: String,
    pub issuer_fingerprint: String,
    pub authenticated: bool,
    pub locked: bool,
    pub pending_revoke_locked: bool,
    pub lock_reason: Option<String>,
    pub revoke_operation_id: Option<String>,
    pub disconnected_sse_count: usize,
    pub cancelled_fetch_count: usize,
    pub credentials_exposed_to_webview: bool,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct QuickDraftSubmissionRequest {
    pub draft_client_id: String,
    pub body_text: String,
    #[serde(default)]
    pub issuer_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickDraftReceipt {
    pub draft_client_id: String,
    pub accepted: bool,
    pub duplicate: bool,
    pub byte_length: usize,
    pub sha256: String,
    pub tasks_delta: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HideWindowReceipt {
    pub window: String,
    pub hidden: bool,
}

// ---------------------------------------------------------------------------
// Standard RFC 4648 Base64 Codec (zero external crates, pre-decode cap enforced)
// ---------------------------------------------------------------------------

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < input.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

pub fn base64_decode_bounded(input: &str, max_decoded_bytes: usize) -> Result<Vec<u8>, SecurityError> {
    // Count non-whitespace bytes FIRST without allocating a full copy (P1-04 pre-decode bound).
    let mut non_ws_len: usize = 0;
    let mut trailing_pad: usize = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        non_ws_len = non_ws_len.checked_add(1).ok_or_else(|| {
            SecurityError::new("IPC_BODY_TOO_LARGE", "Encoded body length overflow")
        })?;
        if b == b'=' {
            trailing_pad += 1;
        } else {
            trailing_pad = 0;
        }
    }
    if non_ws_len == 0 {
        return Ok(Vec::new());
    }
    if non_ws_len % 4 != 0 || trailing_pad > 2 {
        return Err(SecurityError::new(
            "INVALID_BASE64",
            "Base64 payload length or padding is invalid",
        ));
    }
    let decoded_len = (non_ws_len / 4)
        .checked_mul(3)
        .and_then(|v| v.checked_sub(trailing_pad))
        .ok_or_else(|| SecurityError::new("IPC_BODY_TOO_LARGE", "Decoded body length overflow"))?;
    if decoded_len > max_decoded_bytes {
        return Err(SecurityError::new(
            "IPC_BODY_TOO_LARGE",
            "IPC request body exceeds safety byte cap before decoding",
        ));
    }

    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let mut out = Vec::with_capacity(decoded_len);
    let mut quad = [0u8; 4];
    let mut q_idx = 0usize;
    let mut seen_bytes = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        quad[q_idx] = b;
        q_idx += 1;
        seen_bytes += 1;
        if q_idx < 4 {
            continue;
        }
        q_idx = 0;
        let is_last = seen_bytes == non_ws_len;
        let a = val(quad[0]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;
        let b1 = val(quad[1]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;

        if quad[2] == b'=' {
            if !is_last || quad[3] != b'=' {
                return Err(SecurityError::new(
                    "INVALID_BASE64",
                    "Malformed Base64 padding",
                ));
            }
            out.push((a << 2) | (b1 >> 4));
            break;
        }

        let c = val(quad[2]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;
        out.push((a << 2) | (b1 >> 4));

        if quad[3] == b'=' {
            if !is_last {
                return Err(SecurityError::new(
                    "INVALID_BASE64",
                    "Malformed Base64 padding",
                ));
            }
            out.push(((b1 & 0x0f) << 4) | (c >> 2));
            break;
        }

        let d = val(quad[3]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;
        out.push(((b1 & 0x0f) << 4) | (c >> 2));
        out.push(((c & 0x03) << 6) | d);
    }

    Ok(out)
}

pub fn base64_decode(input: &str) -> Result<Vec<u8>, SecurityError> {
    base64_decode_bounded(input, MAX_IPC_RESPONSE_BYTES)
}

// ---------------------------------------------------------------------------
// Strict IPC Path, Method & Header Validation (SSRF / CRLF / Credential Forgery Prevention)
// ---------------------------------------------------------------------------

pub fn validate_ipc_method(method: &str, allowed: &[&str]) -> Result<String, SecurityError> {
    let normalized = method.trim().to_ascii_uppercase();
    if allowed.iter().any(|m| *m == normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(SecurityError::new(
            "INVALID_IPC_METHOD",
            "HTTP method is not allowed over Desktop IPC",
        ))
    }
}

pub fn validate_ipc_request_path(raw_path: &str) -> Result<String, SecurityError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(SecurityError::new(
            "INVALID_IPC_PATH",
            "IPC request path must be 1..=2048 characters",
        ));
    }
    if !trimmed.starts_with('/') || trimmed.starts_with("//") {
        return Err(SecurityError::new(
            "INVALID_IPC_PATH",
            "IPC request path must start with a single '/'",
        ));
    }
    if trimmed.contains("://")
        || trimmed.contains('\\')
        || trimmed.contains('#')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(SecurityError::new(
            "INVALID_IPC_PATH",
            "IPC request path contains forbidden protocol, control, or separator characters",
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    for forbidden_encoded in ["%0d", "%0a", "%00", "%5c", "%2e%2e", "%2e.", ".%2e"] {
        if lower.contains(forbidden_encoded) {
            return Err(SecurityError::new(
                "INVALID_IPC_PATH",
                "IPC request path rejected due to encoded traversal or control sequence",
            ));
        }
    }

    let pathname = trimmed.split('?').next().unwrap_or(trimmed);
    for segment in pathname.split('/') {
        if segment == ".." || segment == "." || segment.contains("..") {
            return Err(SecurityError::new(
                "INVALID_IPC_PATH",
                "IPC request path traversal segment rejected",
            ));
        }
    }

    Ok(trimmed.to_string())
}

pub fn validate_client_stream_id(raw: &str) -> Result<String, SecurityError> {
    if raw.len() < 8
        || raw.len() > 96
        || !raw.starts_with("sse_")
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "INVALID_STREAM_ID",
            "client_stream_id must match ^sse_[A-Za-z0-9_-]{4,92}$",
        ));
    }
    Ok(raw.to_string())
}

pub fn validate_client_request_id(raw: &str) -> Result<String, SecurityError> {
    if raw.len() < 8
        || raw.len() > 96
        || !raw.starts_with("req_")
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "INVALID_REQUEST_ID",
            "client_request_id must match ^req_[A-Za-z0-9_-]{4,92}$",
        ));
    }
    Ok(raw.to_string())
}

pub fn resolve_client_request_id(raw: Option<&str>) -> Result<String, SecurityError> {
    match raw {
        Some(id) if !id.is_empty() => validate_client_request_id(id),
        _ => {
            let seq = FETCH_OP_SEQ.fetch_add(1, Ordering::Relaxed);
            Ok(format!("req_auto_{}", seq))
        }
    }
}

pub fn resolve_client_stream_id(raw: Option<&str>) -> Result<String, SecurityError> {
    match raw {
        Some(id) if !id.is_empty() => validate_client_stream_id(id),
        _ => Ok(format!("sse_{}", generate_csprng_hex(12)?)),
    }
}

/// Computes caller IPC deadline (P1-03):
/// - `None` uses `DEFAULT_IPC_FETCH_TIMEOUT_MS`;
/// - Explicit `Some(0)` immediately returns timeout error;
/// - Explicit `Some(ms)` (`ms >= 1`) clamps ONLY the upper cap (`MAX_IPC_FETCH_TIMEOUT_MS`) and
///   NEVER inflates `< 100ms` remaining budgets!
pub fn compute_ipc_deadline(
    timeout_ms: Option<u64>,
    timeout_code: &'static str,
) -> Result<Instant, SecurityError> {
    match timeout_ms {
        None => Ok(Instant::now() + Duration::from_millis(DEFAULT_IPC_FETCH_TIMEOUT_MS)),
        Some(0) => Err(SecurityError::new(
            timeout_code,
            "Desktop IPC request received zero remaining timeout budget",
        )),
        Some(ms) => Ok(Instant::now() + Duration::from_millis(ms.min(MAX_IPC_FETCH_TIMEOUT_MS))),
    }
}

pub fn sanitize_outbound_headers(
    raw_headers: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, SecurityError> {
    let mut sanitized = BTreeMap::new();
    for (k, v) in raw_headers {
        let name = k.trim();
        let value = v.trim();
        if name.is_empty()
            || name.len() > 128
            || value.len() > 4096
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || value.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
        {
            return Err(SecurityError::new(
                "INVALID_IPC_HEADER",
                "Rejected malformed or CRLF-containing IPC header",
            ));
        }
        let lower = name.to_ascii_lowercase();
        if FORBIDDEN_OUTBOUND_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        sanitized.insert(lower, value.to_string());
    }
    Ok(sanitized)
}

pub fn sanitize_inbound_headers(
    raw_headers: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut clean = BTreeMap::new();
    for (k, v) in raw_headers {
        let lower = k.trim().to_ascii_lowercase();
        if FORBIDDEN_INBOUND_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        clean.insert(lower, v.trim().to_string());
    }
    clean
}

fn decode_request_body(
    body: Option<&str>,
    body_base64: Option<&str>,
) -> Result<Vec<u8>, SecurityError> {
    if let Some(b64) = body_base64 {
        base64_decode_bounded(b64, MAX_IPC_REQUEST_BODY_BYTES)
    } else if let Some(text) = body {
        if text.len() > MAX_IPC_REQUEST_BODY_BYTES {
            return Err(SecurityError::new(
                "IPC_BODY_TOO_LARGE",
                "IPC request body exceeds 4 MiB safety cap",
            ));
        }
        Ok(text.as_bytes().to_vec())
    } else {
        Ok(Vec::new())
    }
}

struct ParsedResponseHead {
    status: u16,
    status_text: String,
    raw_headers: BTreeMap<String, String>,
    is_chunked: bool,
    content_length: Option<usize>,
}

fn parse_http_response_head(header_bytes: &[u8]) -> Result<ParsedResponseHead, SecurityError> {
    let header_text = std::str::from_utf8(header_bytes).map_err(|_| {
        SecurityError::new(
            "IPC_MALFORMED_UPSTREAM_RESPONSE",
            "Upstream HTTP response headers are not valid UTF-8",
        )
    })?;
    let mut lines = header_text.lines();
    let status_line = lines.next().unwrap_or("");
    let mut parts = status_line.splitn(3, ' ');
    let http_ver = parts.next().unwrap_or("");
    let status_code = parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| {
            SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Malformed upstream HTTP status line",
            )
        })?;
    if !http_ver.starts_with("HTTP/1.") {
        return Err(SecurityError::new(
            "IPC_MALFORMED_UPSTREAM_RESPONSE",
            "Unsupported upstream HTTP version",
        ));
    }
    let status_text = parts.next().unwrap_or("").trim().to_string();

    let mut raw_headers = BTreeMap::new();
    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;

    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            }
            if key == "content-length" {
                let parsed_len = val.parse::<usize>().map_err(|_| {
                    SecurityError::new(
                        "IPC_MALFORMED_UPSTREAM_RESPONSE",
                        "Invalid upstream Content-Length header",
                    )
                })?;
                if let Some(prev) = content_length {
                    if prev != parsed_len {
                        return Err(SecurityError::new(
                            "IPC_MALFORMED_UPSTREAM_RESPONSE",
                            "Conflicting duplicate upstream Content-Length headers",
                        ));
                    }
                }
                content_length = Some(parsed_len);
            }
            raw_headers.insert(key, val);
        }
    }

    Ok(ParsedResponseHead {
        status: status_code,
        status_text,
        raw_headers,
        is_chunked,
        content_length,
    })
}

/// Strictly decodes a complete HTTP/1.1 chunked body using checked arithmetic and `max_body_bytes`.
/// Rejects truncated streams lacking the terminal `0\r\n...\r\n` terminator.
fn decode_complete_chunked_body_bounded(
    raw: &[u8],
    max_body_bytes: usize,
) -> Result<Vec<u8>, SecurityError> {
    let mut out = Vec::new();
    let mut cursor: usize = 0;

    while cursor < raw.len() {
        let Some(rel_end) = raw[cursor..].windows(2).position(|w| w == b"\r\n") else {
            return Err(SecurityError::new(
                "RESPONSE_TRUNCATED",
                "Chunked upstream response truncated before chunk size terminator",
            ));
        };
        if rel_end > MAX_SSE_CHUNK_SIZE_LINE_BYTES {
            return Err(SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Chunk size line exceeded safety cap",
            ));
        }
        let size_end = cursor.checked_add(rel_end).ok_or_else(|| {
            SecurityError::new("IPC_MALFORMED_UPSTREAM_RESPONSE", "Chunk cursor overflow")
        })?;
        let size_line = std::str::from_utf8(&raw[cursor..size_end]).map_err(|_| {
            SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Invalid UTF-8 chunk size header",
            )
        })?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16).map_err(|_| {
            SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Invalid hexadecimal chunk length",
            )
        })?;
        let data_start = size_end.checked_add(2).ok_or_else(|| {
            SecurityError::new("IPC_MALFORMED_UPSTREAM_RESPONSE", "Chunk cursor overflow")
        })?;

        if chunk_len == 0 {
            // Require terminal CRLF (empty trailer) or trailer section ending in \r\n\r\n
            let rest = raw.get(data_start..).unwrap_or(&[]);
            if rest.starts_with(b"\r\n") || rest.windows(4).any(|w| w == b"\r\n\r\n") {
                return Ok(out);
            }
            return Err(SecurityError::new(
                "RESPONSE_TRUNCATED",
                "Chunked upstream response missing final trailer CRLF terminator",
            ));
        }

        let payload_end = data_start.checked_add(chunk_len).ok_or_else(|| {
            SecurityError::new("IPC_MALFORMED_UPSTREAM_RESPONSE", "Chunk payload length overflow")
        })?;
        let frame_end = payload_end.checked_add(2).ok_or_else(|| {
            SecurityError::new("IPC_MALFORMED_UPSTREAM_RESPONSE", "Chunk frame length overflow")
        })?;
        if frame_end > raw.len() {
            return Err(SecurityError::new(
                "RESPONSE_TRUNCATED",
                "Chunked upstream response truncated mid-chunk",
            ));
        }
        let next_total = out.len().checked_add(chunk_len).ok_or_else(|| {
            SecurityError::new("IPC_RESPONSE_TOO_LARGE", "Decoded response size overflow")
        })?;
        if next_total > max_body_bytes {
            return Err(SecurityError::new(
                "IPC_RESPONSE_TOO_LARGE",
                "Decoded upstream response exceeded safety cap",
            ));
        }
        if raw.get(payload_end..frame_end) != Some(b"\r\n") {
            return Err(SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Missing CRLF chunk terminator",
            ));
        }
        out.extend_from_slice(&raw[data_start..payload_end]);
        cursor = frame_end;
    }

    Err(SecurityError::new(
        "RESPONSE_TRUNCATED",
        "Chunked upstream response ended without terminal zero chunk",
    ))
}

/// Shared bounded HTTP/1.1 response parser used by BOTH `ipc_gateway` REST fetches AND
/// `plane1_runtime` loopback health probes (P1-04 / P2-04).
pub(crate) struct ParsedBoundedHttpResponse {
    pub status: u16,
    pub status_text: String,
    pub raw_headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

pub(crate) fn parse_bounded_http_response(
    raw: &[u8],
    max_body_bytes: usize,
    force_no_body: bool,
) -> Result<ParsedBoundedHttpResponse, SecurityError> {
    let Some(header_pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(SecurityError::new(
            "IPC_MALFORMED_UPSTREAM_RESPONSE",
            "Upstream HTTP response missing header separator",
        ));
    };
    let header_bytes = &raw[..header_pos];
    let body_raw = &raw[header_pos + 4..];

    let head = parse_http_response_head(header_bytes)?;
    let no_body_status = force_no_body || matches!(head.status, 204 | 205 | 304);
    let body = if no_body_status {
        Vec::new()
    } else if head.is_chunked {
        decode_complete_chunked_body_bounded(body_raw, max_body_bytes)?
    } else if let Some(declared_len) = head.content_length {
        if declared_len > max_body_bytes {
            return Err(SecurityError::new(
                "IPC_RESPONSE_TOO_LARGE",
                "Declared Content-Length exceeded safety cap",
            ));
        }
        if body_raw.len() < declared_len {
            return Err(SecurityError::new(
                "RESPONSE_TRUNCATED",
                "Upstream HTTP response ended before declared Content-Length",
            ));
        }
        body_raw[..declared_len].to_vec()
    } else {
        if body_raw.len() > max_body_bytes {
            return Err(SecurityError::new(
                "IPC_RESPONSE_TOO_LARGE",
                "Upstream response body exceeded safety cap",
            ));
        }
        body_raw.to_vec()
    };

    Ok(ParsedBoundedHttpResponse {
        status: head.status,
        status_text: head.status_text,
        raw_headers: head.raw_headers,
        body,
    })
}

// ---------------------------------------------------------------------------
// In-Flight REST Registry (synchronous pre-spawn reservation + per-ID & bulk cancel)
// ---------------------------------------------------------------------------

struct ActiveFetchHandle {
    instance_id: u64,
    cancelled: AtomicBool,
    #[allow(dead_code)]
    session_generation: u64,
    shutdown_stream: Mutex<Option<TcpStream>>,
}

impl ActiveFetchHandle {
    fn new(session_generation: u64) -> Self {
        Self {
            instance_id: HANDLE_INSTANCE_SEQ.fetch_add(1, Ordering::Relaxed),
            cancelled: AtomicBool::new(false),
            session_generation,
            shutdown_stream: Mutex::new(None),
        }
    }

    fn set_stream(&self, cloned: TcpStream) {
        if let Ok(mut guard) = self.shutdown_stream.lock() {
            *guard = Some(cloned);
        }
        if self.cancelled.load(Ordering::SeqCst) {
            self.cancel();
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.shutdown_stream.lock() {
            if let Some(sock) = guard.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }
}

struct FetchRegistryInner {
    active: HashMap<String, Arc<ActiveFetchHandle>>,
    pre_cancelled: VecDeque<String>,
}

pub struct InFlightFetchRegistry {
    inner: Mutex<FetchRegistryInner>,
    activity_hook: OnceLock<Arc<dyn Fn() + Send + Sync>>,
}

impl Default for InFlightFetchRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// `'static + Send` RAII handle reserved synchronously BEFORE `spawn_blocking` (Bugbot #5108749388).
/// Unregister is guarded by `instance_id` so a stale Drop never evicts a newer handle reusing the same ID (R3-P2-06 / Bugbot #5109216759).
pub struct ReservedFetchHandle {
    registry: Arc<InFlightFetchRegistry>,
    request_id: String,
    instance_id: u64,
    handle: Arc<ActiveFetchHandle>,
}

impl ReservedFetchHandle {
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    pub fn is_cancelled(&self) -> bool {
        self.handle.cancelled.load(Ordering::SeqCst)
    }
}

impl std::fmt::Debug for ReservedFetchHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReservedFetchHandle")
            .field("request_id", &self.request_id)
            .field("instance_id", &self.instance_id)
            .finish()
    }
}

impl Drop for ReservedFetchHandle {
    fn drop(&mut self) {
        self.registry.unregister(&self.request_id, self.instance_id);
    }
}

impl InFlightFetchRegistry {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(FetchRegistryInner {
                active: HashMap::new(),
                pre_cancelled: VecDeque::new(),
            }),
            activity_hook: OnceLock::new(),
        }
    }

    /// Registers a wait-free activity notifier (P1-01). Always invoked STRICTLY AFTER dropping
    /// the registry mutex to guarantee an acyclic lock graph.
    pub fn bind_activity_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.activity_hook.set(hook);
    }

    fn notify_activity(&self) {
        if let Some(hook) = self.activity_hook.get() {
            hook();
        }
    }

    pub fn active_count(&self) -> usize {
        self.inner.lock().map(|g| g.active.len()).unwrap_or(0)
    }

    /// Synchronously reserves a cancellable REST handle bound to `session_generation` BEFORE
    /// spawning blocking network I/O. Honors any pre-arrival cancellation tombstone.
    pub fn reserve_fetch(
        self: &Arc<Self>,
        request_id: String,
        session_generation: u64,
    ) -> Result<ReservedFetchHandle, SecurityError> {
        let reserved = {
            let mut guard = self.inner.lock().map_err(|_| {
                SecurityError::new("FETCH_REGISTRY_POISONED", "In-flight fetch registry poisoned")
            })?;
            if let Some(pos) = guard.pre_cancelled.iter().position(|id| id == &request_id) {
                guard.pre_cancelled.remove(pos);
                return Err(SecurityError::new(
                    "IPC_REQUEST_CANCELLED",
                    "Desktop IPC request was cancelled before dispatch",
                ));
            }
            if guard.active.contains_key(&request_id) {
                return Err(SecurityError::new(
                    "DUPLICATE_REQUEST_ID",
                    "Desktop IPC request_id is already active",
                ));
            }
            let handle = Arc::new(ActiveFetchHandle::new(session_generation));
            let instance_id = handle.instance_id;
            guard.active.insert(request_id.clone(), Arc::clone(&handle));
            ReservedFetchHandle {
                registry: Arc::clone(self),
                request_id,
                instance_id,
                handle,
            }
        };
        // P1-01: Run wait-free activity update strictly AFTER releasing registry mutex!
        self.notify_activity();
        Ok(reserved)
    }

    fn unregister(&self, request_id: &str, expected_instance_id: u64) {
        let removed = {
            if let Ok(mut guard) = self.inner.lock() {
                let matches = guard
                    .active
                    .get(request_id)
                    .map(|existing| existing.instance_id == expected_instance_id)
                    .unwrap_or(false);
                if matches {
                    guard.active.remove(request_id).is_some()
                } else {
                    false
                }
            } else {
                false
            }
        };
        // P1-01: Invoke activity hook strictly AFTER dropping registry mutex!
        if removed {
            self.notify_activity();
        }
    }

    /// Cancels a single in-flight REST request by ID (or records bounded tombstone if close beat reserve).
    pub fn cancel_request(&self, request_id: &str) -> Result<bool, SecurityError> {
        let trimmed = request_id.trim();
        let removed = {
            let mut guard = self.inner.lock().map_err(|_| {
                SecurityError::new("FETCH_REGISTRY_POISONED", "In-flight fetch registry poisoned")
            })?;
            if let Some(handle) = guard.active.remove(trimmed) {
                Some(handle)
            } else {
                if trimmed.starts_with("req_")
                    && !guard.pre_cancelled.iter().any(|id| id == trimmed)
                {
                    if guard.pre_cancelled.len() >= MAX_TOMBSTONE_ENTRIES {
                        guard.pre_cancelled.pop_front();
                    }
                    guard.pre_cancelled.push_back(trimmed.to_string());
                }
                None
            }
        };
        if let Some(handle) = removed {
            handle.cancel();
            self.notify_activity();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Cancels and shuts down ALL in-flight REST sockets immediately (called on revoke / exit).
    pub fn cancel_all(&self) -> usize {
        let drained: Vec<Arc<ActiveFetchHandle>> = match self.inner.lock() {
            Ok(mut guard) => {
                guard.pre_cancelled.clear();
                guard.active.drain().map(|(_, h)| h).collect()
            }
            Err(_) => return 0,
        };
        let count = drained.len();
        for handle in drained {
            handle.cancel();
        }
        count
    }
}

fn remaining_deadline(deadline: Instant, timeout_code: &'static str) -> Result<Duration, SecurityError> {
    let now = Instant::now();
    if now >= deadline {
        return Err(SecurityError::new(
            timeout_code,
            "Desktop IPC upstream request exceeded caller deadline",
        ));
    }
    Ok(deadline.saturating_duration_since(now))
}

fn write_all_with_deadline_and_cancel(
    stream: &mut TcpStream,
    wire: &[u8],
    deadline: Instant,
    cancelled: &AtomicBool,
    cancel_code: &'static str,
    timeout_code: &'static str,
    write_err_code: &'static str,
) -> Result<(), SecurityError> {
    let mut written = 0usize;
    while written < wire.len() {
        if cancelled.load(Ordering::SeqCst) {
            return Err(SecurityError::new(
                cancel_code,
                "Desktop IPC request was cancelled during write",
            ));
        }
        let rem = remaining_deadline(deadline, timeout_code)?;
        let slice_timeout = rem.min(Duration::from_millis(IO_POLL_SLICE_MS));
        let _ = stream.set_write_timeout(Some(slice_timeout));
        let end = (written + WRITE_CHUNK_BYTES).min(wire.len());
        match stream.write(&wire[written..end]) {
            Ok(0) => {
                if cancelled.load(Ordering::SeqCst) {
                    return Err(SecurityError::new(
                        cancel_code,
                        "Desktop IPC request was cancelled during write",
                    ));
                }
                return Err(SecurityError::new(
                    write_err_code,
                    "Upstream closed socket before completing request write",
                ));
            }
            Ok(n) => {
                written += n;
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(_) => {
                if cancelled.load(Ordering::SeqCst) {
                    return Err(SecurityError::new(
                        cancel_code,
                        "Desktop IPC request was cancelled during write",
                    ));
                }
                if Instant::now() >= deadline {
                    return Err(SecurityError::new(
                        timeout_code,
                        "Desktop IPC write exceeded caller deadline",
                    ));
                }
                return Err(SecurityError::new(
                    write_err_code,
                    "Failed to write IPC upstream request",
                ));
            }
        }
    }
    let _ = stream.flush();
    Ok(())
}

/// Executes a REST request over loopback HTTP/1.1 strictly inside Rust memory.
/// Enforces caller total deadline from command entry across connect/write/read, supports single-request
/// and bulk cancellation via `ReservedFetchHandle`, validates `Content-Length` / chunked completeness,
/// and strips all credential headers.
pub fn execute_ipc_fetch_against_runtime(
    creds: &ActiveRuntimeCredentials,
    req: &DesktopApiFetchRequest,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    let ephemeral = Arc::new(InFlightFetchRegistry::new());
    execute_ipc_fetch_with_registry(creds, req, &ephemeral)
}

pub fn execute_ipc_fetch_with_registry(
    creds: &ActiveRuntimeCredentials,
    req: &DesktopApiFetchRequest,
    registry: &Arc<InFlightFetchRegistry>,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    let deadline = compute_ipc_deadline(req.timeout_ms, "IPC_FETCH_TIMEOUT")?;
    let request_id = resolve_client_request_id(req.client_request_id.as_deref())?;
    let reserved = registry.reserve_fetch(request_id, 1)?;
    execute_ipc_fetch_with_reserved_handle(creds, req, deadline, reserved)
}

pub fn execute_ipc_fetch_with_reserved_handle(
    creds: &ActiveRuntimeCredentials,
    req: &DesktopApiFetchRequest,
    deadline: Instant,
    reserved: ReservedFetchHandle,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    let handle = Arc::clone(&reserved.handle);
    let _guard = reserved;

    if handle.cancelled.load(Ordering::SeqCst) {
        return Err(SecurityError::new(
            "IPC_REQUEST_CANCELLED",
            "Desktop IPC request was cancelled before connecting",
        ));
    }

    let method = validate_ipc_method(
        &req.method,
        &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )?;
    let path = validate_ipc_request_path(&req.path)?;
    let outbound_headers = sanitize_outbound_headers(&req.headers)?;
    let body_bytes = decode_request_body(req.body.as_deref(), req.body_base64.as_deref())?;

    let (host, port) = parse_loopback_runtime_addr(&creds.api_base_url)?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    let connect_rem = remaining_deadline(deadline, "IPC_FETCH_TIMEOUT")?;
    let mut stream = TcpStream::connect_timeout(&addr, connect_rem).map_err(|_| {
        if handle.cancelled.load(Ordering::SeqCst) {
            SecurityError::new("IPC_REQUEST_CANCELLED", "Desktop IPC request was cancelled")
        } else if Instant::now() >= deadline {
            SecurityError::new("IPC_FETCH_TIMEOUT", "Desktop IPC connect timed out")
        } else {
            SecurityError::new("IPC_UPSTREAM_UNREACHABLE", "Loopback upstream is unreachable")
        }
    })?;

    if let Ok(cloned) = stream.try_clone() {
        handle.set_stream(cloned);
    }
    if handle.cancelled.load(Ordering::SeqCst) {
        let _ = stream.shutdown(Shutdown::Both);
        return Err(SecurityError::new(
            "IPC_REQUEST_CANCELLED",
            "Desktop IPC request was cancelled",
        ));
    }

    let mut wire = Vec::with_capacity(512 + body_bytes.len());
    let _ = write!(
        wire,
        "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
        method, path, host, port
    );
    let _ = write!(
        wire,
        "x-opcorbit-session-token: {}\r\nx-opcorbit-ipc-channel: business_ipc\r\n",
        creds.session_token.trim()
    );
    if let Some(ref bearer) = creds.bearer_assertion {
        if !bearer.trim().is_empty() {
            let _ = write!(wire, "Authorization: Bearer {}\r\n", bearer.trim());
        }
    }
    for (k, v) in &outbound_headers {
        let _ = write!(wire, "{}: {}\r\n", k, v);
    }
    if !body_bytes.is_empty() || matches!(method.as_str(), "POST" | "PUT" | "PATCH") {
        let _ = write!(wire, "Content-Length: {}\r\n", body_bytes.len());
    }
    wire.extend_from_slice(b"\r\n");
    wire.extend_from_slice(&body_bytes);

    write_all_with_deadline_and_cancel(
        &mut stream,
        &wire,
        deadline,
        &handle.cancelled,
        "IPC_REQUEST_CANCELLED",
        "IPC_FETCH_TIMEOUT",
        "IPC_UPSTREAM_WRITE_ERROR",
    )?;

    // Read full response while enforcing strict total deadline + cancellation + 8 MiB raw cap.
    let mut raw = Vec::new();
    let mut scratch = [0u8; 8192];
    loop {
        if handle.cancelled.load(Ordering::SeqCst) {
            return Err(SecurityError::new(
                "IPC_REQUEST_CANCELLED",
                "Desktop IPC request was cancelled",
            ));
        }
        let rem = remaining_deadline(deadline, "IPC_FETCH_TIMEOUT")?;
        let slice_timeout = rem.min(Duration::from_millis(IO_POLL_SLICE_MS));
        let _ = stream.set_read_timeout(Some(slice_timeout));

        match stream.read(&mut scratch) {
            Ok(0) => {
                // P1-03: Check cancellation FIRST on EOF before parsing headers!
                if handle.cancelled.load(Ordering::SeqCst) {
                    return Err(SecurityError::new(
                        "IPC_REQUEST_CANCELLED",
                        "Desktop IPC request was cancelled",
                    ));
                }
                break;
            }
            Ok(n) => {
                let next_len = raw.len().checked_add(n).ok_or_else(|| {
                    SecurityError::new("IPC_RESPONSE_TOO_LARGE", "Upstream response length overflow")
                })?;
                if next_len > MAX_IPC_RESPONSE_BYTES {
                    return Err(SecurityError::new(
                        "IPC_RESPONSE_TOO_LARGE",
                        "Upstream response exceeded safety cap",
                    ));
                }
                raw.extend_from_slice(&scratch[..n]);
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(_) => {
                if handle.cancelled.load(Ordering::SeqCst) {
                    return Err(SecurityError::new(
                        "IPC_REQUEST_CANCELLED",
                        "Desktop IPC request was cancelled",
                    ));
                }
                if Instant::now() >= deadline {
                    return Err(SecurityError::new(
                        "IPC_FETCH_TIMEOUT",
                        "Desktop IPC read timed out",
                    ));
                }
                return Err(SecurityError::new(
                    "IPC_UPSTREAM_READ_ERROR",
                    "Failed to read IPC upstream response",
                ));
            }
        }
    }

    if handle.cancelled.load(Ordering::SeqCst) {
        return Err(SecurityError::new(
            "IPC_REQUEST_CANCELLED",
            "Desktop IPC request was cancelled",
        ));
    }

    let parsed = parse_bounded_http_response(&raw, MAX_IPC_RESPONSE_BYTES, method == "HEAD")?;
    Ok(DesktopApiFetchResponse {
        status: parsed.status,
        status_text: parsed.status_text,
        headers: sanitize_inbound_headers(&parsed.raw_headers),
        body_base64: base64_encode(&parsed.body),
    })
}

// ---------------------------------------------------------------------------
// Active SSE Stream Registry & R2 P1-2 Streaming Engine (`GET` + `POST` with body)
// ---------------------------------------------------------------------------

struct ActiveSseStream {
    instance_id: u64,
    cancelled: Arc<AtomicBool>,
    session_generation: u64,
    shutdown_stream: Mutex<Option<TcpStream>>,
}

impl ActiveSseStream {
    fn new(session_generation: u64) -> Self {
        Self {
            instance_id: HANDLE_INSTANCE_SEQ.fetch_add(1, Ordering::Relaxed),
            cancelled: Arc::new(AtomicBool::new(false)),
            session_generation,
            shutdown_stream: Mutex::new(None),
        }
    }

    fn set_stream(&self, sock: TcpStream) {
        if let Ok(mut guard) = self.shutdown_stream.lock() {
            *guard = Some(sock);
        }
        if self.cancelled.load(Ordering::SeqCst) {
            self.cancel();
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.shutdown_stream.lock() {
            if let Some(sock) = guard.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }
}

struct SseRegistryInner {
    streams: HashMap<String, Arc<ActiveSseStream>>,
    pre_closed: VecDeque<(String, u64)>,
}

pub struct SseStreamRegistry {
    inner: Mutex<SseRegistryInner>,
    activity_hook: OnceLock<Arc<dyn Fn() + Send + Sync>>,
}

impl Default for SseStreamRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// `'static + Send` RAII SSE reservation created synchronously BEFORE `spawn_blocking` (P1-02 / Bugbot #5108749388).
/// Unregister is guarded by `instance_id` so stale Drop never removes a newer stream reusing the same ID (R3-P2-06 / Bugbot #5109216759).
pub struct ReservedSseStream {
    registry: Arc<SseStreamRegistry>,
    stream_id: String,
    instance_id: u64,
    handle: Arc<ActiveSseStream>,
    armed: bool,
}

impl ReservedSseStream {
    pub fn stream_id(&self) -> &str {
        &self.stream_id
    }

    pub fn is_cancelled(&self) -> bool {
        self.handle.cancelled.load(Ordering::SeqCst)
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl std::fmt::Debug for ReservedSseStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReservedSseStream")
            .field("stream_id", &self.stream_id)
            .field("instance_id", &self.instance_id)
            .finish()
    }
}

impl Drop for ReservedSseStream {
    fn drop(&mut self) {
        if self.armed {
            self.registry.remove(&self.stream_id, self.instance_id);
        }
    }
}

impl SseStreamRegistry {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(SseRegistryInner {
                streams: HashMap::new(),
                pre_closed: VecDeque::new(),
            }),
            activity_hook: OnceLock::new(),
        }
    }

    /// Registers a wait-free activity notifier (P1-01). Always invoked STRICTLY AFTER dropping
    /// the registry mutex to guarantee an acyclic lock graph.
    pub fn bind_activity_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.activity_hook.set(hook);
    }

    fn notify_activity(&self) {
        if let Some(hook) = self.activity_hook.get() {
            hook();
        }
    }

    pub fn active_count(&self) -> usize {
        self.inner.lock().map(|g| g.streams.len()).unwrap_or(0)
    }

    /// P1-02 + Bugbot #5108749388: Synchronously reserves `stream_id` bound to `session_generation`
    /// BEFORE `spawn_blocking`. If `close_stream` arrived earlier for the same `stream_id`,
    /// consumes the tombstone and immediately fails with `IPC_SSE_CANCELLED` (0 connect, 0 chunks, 0 ends).
    pub fn reserve_stream(
        self: &Arc<Self>,
        stream_id: String,
        session_generation: u64,
    ) -> Result<ReservedSseStream, SecurityError> {
        let reserved = {
            let mut guard = self.inner.lock().map_err(|_| {
                SecurityError::new("SSE_REGISTRY_POISONED", "SSE stream registry lock poisoned")
            })?;
            if let Some(pos) = guard
                .pre_closed
                .iter()
                .position(|(id, gen)| id == &stream_id && (*gen == 0 || *gen == session_generation))
            {
                guard.pre_closed.remove(pos);
                return Err(SecurityError::new(
                    "IPC_SSE_CANCELLED",
                    "SSE stream was closed before open registration",
                ));
            }
            if guard.streams.contains_key(&stream_id) {
                return Err(SecurityError::new(
                    "DUPLICATE_STREAM_ID",
                    "SSE stream_id is already registered",
                ));
            }
            let handle = Arc::new(ActiveSseStream::new(session_generation));
            let instance_id = handle.instance_id;
            guard
                .streams
                .insert(stream_id.clone(), Arc::clone(&handle));
            ReservedSseStream {
                registry: Arc::clone(self),
                stream_id,
                instance_id,
                handle,
                armed: true,
            }
        };
        // P1-01: Run wait-free activity update strictly AFTER releasing registry mutex!
        self.notify_activity();
        Ok(reserved)
    }

    fn remove(&self, stream_id: &str, expected_instance_id: u64) {
        let removed = {
            if let Ok(mut guard) = self.inner.lock() {
                let matches = guard
                    .streams
                    .get(stream_id)
                    .map(|existing| existing.instance_id == expected_instance_id)
                    .unwrap_or(false);
                if matches {
                    guard.streams.remove(stream_id).is_some()
                } else {
                    false
                }
            } else {
                false
            }
        };
        // P1-01: Invoke activity hook strictly AFTER dropping registry mutex!
        if removed {
            self.notify_activity();
        }
    }

    /// Idempotent close & reclaim of a single SSE stream (works both while waiting for headers
    /// AND when `close` races ahead of `open` registration via bounded tombstone — P1-02!).
    pub fn close_stream(&self, stream_id: &str) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
        self.close_stream_with_generation(stream_id, 0)
    }

    pub fn close_stream_with_generation(
        &self,
        stream_id: &str,
        session_generation: u64,
    ) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
        let trimmed = stream_id.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(SecurityError::new(
                "INVALID_STREAM_ID",
                "stream_id must be 1..=128 characters",
            ));
        }
        let removed = {
            let mut guard = self.inner.lock().map_err(|_| {
                SecurityError::new("SSE_REGISTRY_POISONED", "SSE stream registry lock poisoned")
            })?;
            if let Some(handle) = guard.streams.remove(trimmed) {
                Some(handle)
            } else {
                if trimmed.starts_with("sse_")
                    && !guard
                        .pre_closed
                        .iter()
                        .any(|(id, g)| id == trimmed && *g == session_generation)
                {
                    if guard.pre_closed.len() >= MAX_TOMBSTONE_ENTRIES {
                        guard.pre_closed.pop_front();
                    }
                    guard
                        .pre_closed
                        .push_back((trimmed.to_string(), session_generation));
                }
                None
            }
        };
        if let Some(handle) = removed {
            handle.cancel();
            self.notify_activity();
            Ok(DesktopApiSseCloseReceipt {
                stream_id: trimmed.to_string(),
                closed: true,
                already_closed: false,
            })
        } else {
            Ok(DesktopApiSseCloseReceipt {
                stream_id: trimmed.to_string(),
                closed: true,
                already_closed: true,
            })
        }
    }

    /// Bulk-disconnect ALL active and connecting/header-waiting SSE streams immediately.
    pub fn close_all_streams(&self) -> usize {
        let drained: Vec<Arc<ActiveSseStream>> = match self.inner.lock() {
            Ok(mut guard) => {
                guard.pre_closed.clear();
                guard.streams.drain().map(|(_, h)| h).collect()
            }
            Err(_) => return 0,
        };
        let count = drained.len();
        for handle in drained {
            handle.cancel();
        }
        count
    }

    /// Closes any stream bound to an older `session_generation`.
    pub fn close_stale_generation_streams(&self, active_generation: u64) -> usize {
        let stale: Vec<Arc<ActiveSseStream>> = match self.inner.lock() {
            Ok(mut guard) => {
                guard
                    .pre_closed
                    .retain(|(_, gen)| *gen == 0 || *gen == active_generation);
                let keys: Vec<String> = guard
                    .streams
                    .iter()
                    .filter(|(_, h)| h.session_generation != active_generation)
                    .map(|(k, _)| k.clone())
                    .collect();
                keys.into_iter()
                    .filter_map(|k| guard.streams.remove(&k))
                    .collect()
            }
            Err(_) => return 0,
        };
        let count = stale.len();
        for handle in stale {
            handle.cancel();
        }
        count
    }

    /// Convenience wrapper that reserves & opens an SSE stream in one step.
    pub fn open_sse_stream_with_emitter<F>(
        self: &Arc<Self>,
        creds: &ActiveRuntimeCredentials,
        req: &DesktopApiSseOpenRequest,
        session_generation: u64,
        emit: F,
    ) -> Result<DesktopApiSseOpenResponse, SecurityError>
    where
        F: Fn(DesktopSseChannelEvent) -> Result<(), String> + Send + 'static,
    {
        let open_deadline = compute_ipc_deadline(req.timeout_ms, "IPC_SSE_OPEN_TIMEOUT")?;
        let stream_id = resolve_client_stream_id(req.client_stream_id.as_deref())?;
        let reserved = self.reserve_stream(stream_id, session_generation)?;
        self.open_sse_stream_with_reserved_handle(creds, req, open_deadline, reserved, emit)
    }

    /// Opens an SSE stream (`GET` or `POST` with optional body) using a handle ALREADY reserved
    /// synchronously under the session lock BEFORE `spawn_blocking` (P1-02 / Bugbot #5108749388).
    pub fn open_sse_stream_with_reserved_handle<F>(
        self: &Arc<Self>,
        creds: &ActiveRuntimeCredentials,
        req: &DesktopApiSseOpenRequest,
        open_deadline: Instant,
        mut reserved: ReservedSseStream,
        emit: F,
    ) -> Result<DesktopApiSseOpenResponse, SecurityError>
    where
        F: Fn(DesktopSseChannelEvent) -> Result<(), String> + Send + 'static,
    {
        let stream_id = reserved.stream_id.clone();
        let handle = Arc::clone(&reserved.handle);
        let cancelled = Arc::clone(&handle.cancelled);

        if cancelled.load(Ordering::SeqCst) {
            return Err(SecurityError::new(
                "IPC_SSE_CANCELLED",
                "SSE open cancelled before connecting",
            ));
        }

        let method = validate_ipc_method(&req.method, &["GET", "POST"])?;
        let path = validate_ipc_request_path(&req.path)?;
        let mut outbound_headers = sanitize_outbound_headers(&req.headers)?;
        outbound_headers
            .entry("accept".to_string())
            .or_insert_with(|| "text/event-stream".to_string());
        let body_bytes = decode_request_body(req.body.as_deref(), req.body_base64.as_deref())?;

        let (host, port) = parse_loopback_runtime_addr(&creds.api_base_url)?;
        let addr = SocketAddr::from(([127, 0, 0, 1], port));

        let connect_rem = remaining_deadline(open_deadline, "IPC_SSE_OPEN_TIMEOUT")?;
        let mut stream = TcpStream::connect_timeout(&addr, connect_rem).map_err(|_| {
            if cancelled.load(Ordering::SeqCst) {
                SecurityError::new("IPC_SSE_CANCELLED", "SSE open cancelled during connect")
            } else if Instant::now() >= open_deadline {
                SecurityError::new("IPC_SSE_OPEN_TIMEOUT", "SSE upstream connect timed out")
            } else {
                SecurityError::new(
                    "IPC_SSE_UPSTREAM_UNREACHABLE",
                    "SSE loopback upstream unreachable",
                )
            }
        })?;

        let shutdown_clone = stream.try_clone().map_err(|_| {
            SecurityError::new("IPC_SSE_CLONE_ERROR", "Failed to clone SSE socket handle")
        })?;
        handle.set_stream(shutdown_clone);

        if cancelled.load(Ordering::SeqCst) {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(SecurityError::new(
                "IPC_SSE_CANCELLED",
                "SSE open cancelled immediately after connect",
            ));
        }

        let mut wire = Vec::with_capacity(512 + body_bytes.len());
        let _ = write!(
            wire,
            "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
            method, path, host, port
        );
        let _ = write!(
            wire,
            "x-opcorbit-session-token: {}\r\nx-opcorbit-ipc-channel: business_ipc\r\n",
            creds.session_token.trim()
        );
        if let Some(ref bearer) = creds.bearer_assertion {
            if !bearer.trim().is_empty() {
                let _ = write!(wire, "Authorization: Bearer {}\r\n", bearer.trim());
            }
        }
        for (k, v) in &outbound_headers {
            let _ = write!(wire, "{}: {}\r\n", k, v);
        }
        if !body_bytes.is_empty() || method == "POST" {
            let _ = write!(wire, "Content-Length: {}\r\n", body_bytes.len());
        }
        wire.extend_from_slice(b"\r\n");
        wire.extend_from_slice(&body_bytes);

        write_all_with_deadline_and_cancel(
            &mut stream,
            &wire,
            open_deadline,
            &cancelled,
            "IPC_SSE_CANCELLED",
            "IPC_SSE_OPEN_TIMEOUT",
            "IPC_SSE_WRITE_ERROR",
        )?;

        // Read response headers incrementally with short poll slices so close_stream / close_all_streams
        // immediately interrupts header waiting (P1-02).
        let mut head_buf = Vec::with_capacity(1024);
        let mut scratch = [0u8; 2048];
        let header_end_pos = loop {
            if cancelled.load(Ordering::SeqCst) {
                let _ = stream.shutdown(Shutdown::Both);
                return Err(SecurityError::new(
                    "IPC_SSE_CANCELLED",
                    "SSE open cancelled while waiting for response headers",
                ));
            }
            if let Some(pos) = head_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            if head_buf.len() >= MAX_SSE_HEADER_BYTES {
                return Err(SecurityError::new(
                    "IPC_MALFORMED_UPSTREAM_RESPONSE",
                    "SSE response headers exceeded safety cap",
                ));
            }
            let rem = remaining_deadline(open_deadline, "IPC_SSE_OPEN_TIMEOUT")?;
            let _ = stream.set_read_timeout(Some(rem.min(Duration::from_millis(IO_POLL_SLICE_MS))));
            match stream.read(&mut scratch) {
                Ok(0) => {
                    if cancelled.load(Ordering::SeqCst) {
                        return Err(SecurityError::new(
                            "IPC_SSE_CANCELLED",
                            "SSE open cancelled while waiting for response headers",
                        ));
                    }
                    return Err(SecurityError::new(
                        "IPC_MALFORMED_UPSTREAM_RESPONSE",
                        "Upstream closed SSE connection before sending response headers",
                    ));
                }
                Ok(n) => {
                    let next_len = head_buf.len().checked_add(n).ok_or_else(|| {
                        SecurityError::new(
                            "IPC_MALFORMED_UPSTREAM_RESPONSE",
                            "SSE header length overflow",
                        )
                    })?;
                    if next_len > MAX_SSE_HEADER_BYTES + 4096 {
                        return Err(SecurityError::new(
                            "IPC_MALFORMED_UPSTREAM_RESPONSE",
                            "SSE response headers exceeded safety cap",
                        ));
                    }
                    head_buf.extend_from_slice(&scratch[..n]);
                }
                Err(err)
                    if matches!(
                        err.kind(),
                        std::io::ErrorKind::WouldBlock
                            | std::io::ErrorKind::TimedOut
                            | std::io::ErrorKind::Interrupted
                    ) =>
                {
                    continue;
                }
                Err(_) => {
                    if cancelled.load(Ordering::SeqCst) {
                        return Err(SecurityError::new(
                            "IPC_SSE_CANCELLED",
                            "SSE open cancelled while waiting for response headers",
                        ));
                    }
                    return Err(SecurityError::new(
                        "IPC_SSE_READ_ERROR",
                        "Failed to read SSE response headers",
                    ));
                }
            }
        };

        let header_bytes = &head_buf[..header_end_pos];
        let initial_body = head_buf[header_end_pos + 4..].to_vec();
        let head = parse_http_response_head(header_bytes)?;
        let sanitized_headers = sanitize_inbound_headers(&head.raw_headers);

        // Null-body statuses (204/205/304) have no stream body; drop reserved guard to unregister immediately!
        if matches!(head.status, 204 | 205 | 304) {
            let _ = stream.shutdown(Shutdown::Both);
            return Ok(DesktopApiSseOpenResponse {
                stream_id,
                status: head.status,
                headers: sanitized_headers,
            });
        }

        let _ = stream.set_read_timeout(Some(Duration::from_millis(IO_POLL_SLICE_MS)));
        let instance_id = reserved.instance_id;
        reserved.disarm();

        let registry_ref = Arc::clone(self);
        let sid = stream_id.clone();
        thread::spawn(move || {
            pump_sse_body(
                stream,
                initial_body,
                head.is_chunked,
                head.content_length,
                &sid,
                &cancelled,
                &emit,
            );
            registry_ref.remove(&sid, instance_id);
        });

        Ok(DesktopApiSseOpenResponse {
            stream_id,
            status: head.status,
            headers: sanitized_headers,
        })
    }
}

/// Three-state incremental chunk outcome (fixes Bugbot #5108560291: NEVER conflate ChannelClosed with TerminalZeroChunk!).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IncrementalChunkOutcome {
    NeedMoreData,
    TerminalZeroChunk,
    ChannelClosed,
}

fn pump_sse_body<F>(
    mut stream: TcpStream,
    initial_body: Vec<u8>,
    is_chunked: bool,
    declared_content_length: Option<usize>,
    stream_id: &str,
    cancelled: &AtomicBool,
    emit: &F,
) where
    F: Fn(DesktopSseChannelEvent) -> Result<(), String>,
{
    let mut chunk_buf: Vec<u8> = Vec::new();
    let mut non_chunked_received: usize = 0;

    let emit_payload = |bytes: &[u8]| -> bool {
        if bytes.is_empty() {
            return true;
        }
        emit(DesktopSseChannelEvent::Chunk {
            stream_id: stream_id.to_string(),
            data_base64: base64_encode(bytes),
        })
        .is_ok()
    };

    if is_chunked {
        if initial_body.len() > MAX_SSE_PENDING_BUFFER_BYTES {
            let _ = emit(DesktopSseChannelEvent::Error {
                stream_id: stream_id.to_string(),
                code: "SSE_BUFFER_LIMIT_EXCEEDED".to_string(),
                message: "SSE pending chunk buffer exceeded safety limit".to_string(),
            });
            return;
        }
        chunk_buf.extend_from_slice(&initial_body);
        match drain_incremental_chunks(&mut chunk_buf, &emit_payload) {
            Ok(IncrementalChunkOutcome::TerminalZeroChunk) => {
                let _ = emit(DesktopSseChannelEvent::End {
                    stream_id: stream_id.to_string(),
                    reason: "eof".to_string(),
                });
                return;
            }
            Ok(IncrementalChunkOutcome::ChannelClosed) => {
                // Bugbot #5108560291: channel closed by consumer; stop silently without emitting false End/eof!
                return;
            }
            Ok(IncrementalChunkOutcome::NeedMoreData) => {}
            Err((code, msg)) => {
                let _ = emit(DesktopSseChannelEvent::Error {
                    stream_id: stream_id.to_string(),
                    code: code.to_string(),
                    message: msg.to_string(),
                });
                return;
            }
        }
    } else if let Some(expected_len) = declared_content_length {
        // P1-04: Strictly cap non-chunked SSE delivery at declared Content-Length (never emit surplus bytes!).
        let take = initial_body.len().min(expected_len);
        if take > 0 && !emit_payload(&initial_body[..take]) {
            return;
        }
        non_chunked_received = take;
        if non_chunked_received >= expected_len {
            let _ = emit(DesktopSseChannelEvent::End {
                stream_id: stream_id.to_string(),
                reason: "eof".to_string(),
            });
            return;
        }
    } else if !initial_body.is_empty() {
        non_chunked_received = non_chunked_received.saturating_add(initial_body.len());
        if !emit_payload(&initial_body) {
            return;
        }
    }

    let mut read_buf = [0u8; 4096];
    loop {
        if cancelled.load(Ordering::SeqCst) {
            let _ = emit(DesktopSseChannelEvent::End {
                stream_id: stream_id.to_string(),
                reason: "cancelled".to_string(),
            });
            return;
        }

        match stream.read(&mut read_buf) {
            Ok(0) => {
                if cancelled.load(Ordering::SeqCst) {
                    let _ = emit(DesktopSseChannelEvent::End {
                        stream_id: stream_id.to_string(),
                        reason: "cancelled".to_string(),
                    });
                    return;
                }
                // P1-04: Chunked EOF WITHOUT terminal zero chunk MUST emit STREAM_TRUNCATED error!
                if is_chunked {
                    let _ = emit(DesktopSseChannelEvent::Error {
                        stream_id: stream_id.to_string(),
                        code: "STREAM_TRUNCATED".to_string(),
                        message: "Chunked SSE stream ended before terminal zero chunk".to_string(),
                    });
                    return;
                }
                if let Some(expected_len) = declared_content_length {
                    if non_chunked_received < expected_len {
                        let _ = emit(DesktopSseChannelEvent::Error {
                            stream_id: stream_id.to_string(),
                            code: "STREAM_TRUNCATED".to_string(),
                            message: "SSE stream ended before declared Content-Length".to_string(),
                        });
                        return;
                    }
                }
                let _ = emit(DesktopSseChannelEvent::End {
                    stream_id: stream_id.to_string(),
                    reason: "eof".to_string(),
                });
                return;
            }
            Ok(n) => {
                if cancelled.load(Ordering::SeqCst) {
                    let _ = emit(DesktopSseChannelEvent::End {
                        stream_id: stream_id.to_string(),
                        reason: "cancelled".to_string(),
                    });
                    return;
                }
                if is_chunked {
                    let next_pending = match chunk_buf.len().checked_add(n) {
                        Some(v) if v <= MAX_SSE_PENDING_BUFFER_BYTES => v,
                        _ => {
                            let _ = emit(DesktopSseChannelEvent::Error {
                                stream_id: stream_id.to_string(),
                                code: "SSE_BUFFER_LIMIT_EXCEEDED".to_string(),
                                message: "SSE pending chunk buffer exceeded safety limit".to_string(),
                            });
                            return;
                        }
                    };
                    let _ = next_pending;
                    chunk_buf.extend_from_slice(&read_buf[..n]);
                    match drain_incremental_chunks(&mut chunk_buf, &emit_payload) {
                        Ok(IncrementalChunkOutcome::TerminalZeroChunk) => {
                            let _ = emit(DesktopSseChannelEvent::End {
                                stream_id: stream_id.to_string(),
                                reason: "eof".to_string(),
                            });
                            return;
                        }
                        Ok(IncrementalChunkOutcome::ChannelClosed) => {
                            return;
                        }
                        Ok(IncrementalChunkOutcome::NeedMoreData) => {}
                        Err((code, msg)) => {
                            let _ = emit(DesktopSseChannelEvent::Error {
                                stream_id: stream_id.to_string(),
                                code: code.to_string(),
                                message: msg.to_string(),
                            });
                            return;
                        }
                    }
                } else if let Some(expected_len) = declared_content_length {
                    let remaining = expected_len.saturating_sub(non_chunked_received);
                    let take = n.min(remaining);
                    if take > 0 && !emit_payload(&read_buf[..take]) {
                        return;
                    }
                    non_chunked_received = non_chunked_received.saturating_add(take);
                    if non_chunked_received >= expected_len {
                        let _ = emit(DesktopSseChannelEvent::End {
                            stream_id: stream_id.to_string(),
                            reason: "eof".to_string(),
                        });
                        return;
                    }
                } else {
                    non_chunked_received = non_chunked_received.saturating_add(n);
                    if !emit_payload(&read_buf[..n]) {
                        return;
                    }
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(_) => {
                if cancelled.load(Ordering::SeqCst) {
                    let _ = emit(DesktopSseChannelEvent::End {
                        stream_id: stream_id.to_string(),
                        reason: "cancelled".to_string(),
                    });
                } else {
                    let _ = emit(DesktopSseChannelEvent::Error {
                        stream_id: stream_id.to_string(),
                        code: "IPC_SSE_STREAM_ERROR".to_string(),
                        message: "SSE upstream read failed".to_string(),
                    });
                }
                return;
            }
        }
    }
}

/// Incrementally parses complete HTTP/1.1 chunked frames using checked arithmetic and independent budgets.
/// Returns explicit 3-state `IncrementalChunkOutcome` so channel closure NEVER masquerades as EOF.
fn drain_incremental_chunks<F>(
    buf: &mut Vec<u8>,
    emit: &F,
) -> Result<IncrementalChunkOutcome, (&'static str, &'static str)>
where
    F: Fn(&[u8]) -> bool,
{
    loop {
        let Some(size_end) = buf.windows(2).position(|w| w == b"\r\n") else {
            if buf.len() > MAX_SSE_CHUNK_SIZE_LINE_BYTES {
                return Err((
                    "SSE_CHUNK_SIZE_LINE_TOO_LONG",
                    "SSE chunk size line exceeded safety budget",
                ));
            }
            return Ok(IncrementalChunkOutcome::NeedMoreData);
        };
        if size_end > MAX_SSE_CHUNK_SIZE_LINE_BYTES {
            return Err((
                "SSE_CHUNK_SIZE_LINE_TOO_LONG",
                "SSE chunk size line exceeded safety budget",
            ));
        }
        let size_line = std::str::from_utf8(&buf[..size_end])
            .map_err(|_| ("IPC_SSE_CHUNK_ERROR", "Invalid UTF-8 SSE chunk size"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| ("IPC_SSE_CHUNK_ERROR", "Invalid hexadecimal SSE chunk length"))?;

        if chunk_len > MAX_SSE_SINGLE_CHUNK_BYTES {
            return Err((
                "SSE_SINGLE_CHUNK_TOO_LARGE",
                "Single SSE chunk exceeded safety budget",
            ));
        }

        let data_start = size_end
            .checked_add(2)
            .ok_or(("IPC_SSE_CHUNK_ERROR", "SSE chunk offset overflow"))?;

        if chunk_len == 0 {
            let rest = buf.get(data_start..).unwrap_or(&[]);
            if rest.starts_with(b"\r\n") {
                buf.drain(..data_start + 2);
                return Ok(IncrementalChunkOutcome::TerminalZeroChunk);
            }
            if let Some(trailer_end) = rest.windows(4).position(|w| w == b"\r\n\r\n") {
                let total_drain = data_start
                    .checked_add(trailer_end)
                    .and_then(|v| v.checked_add(4))
                    .ok_or(("IPC_SSE_CHUNK_ERROR", "SSE trailer offset overflow"))?;
                buf.drain(..total_drain);
                return Ok(IncrementalChunkOutcome::TerminalZeroChunk);
            }
            return Ok(IncrementalChunkOutcome::NeedMoreData);
        }

        let payload_end = data_start
            .checked_add(chunk_len)
            .ok_or(("IPC_SSE_CHUNK_ERROR", "SSE chunk payload length overflow"))?;
        let frame_end = payload_end
            .checked_add(2)
            .ok_or(("IPC_SSE_CHUNK_ERROR", "SSE chunk frame length overflow"))?;
        if buf.len() < frame_end {
            return Ok(IncrementalChunkOutcome::NeedMoreData);
        }
        if buf.get(payload_end..frame_end) != Some(b"\r\n") {
            return Err((
                "IPC_SSE_CHUNK_ERROR",
                "Missing CRLF terminator after SSE chunk payload",
            ));
        }
        let payload = buf[data_start..payload_end].to_vec();
        buf.drain(..frame_end);
        if !emit(&payload) {
            return Ok(IncrementalChunkOutcome::ChannelClosed);
        }
    }
}

// ---------------------------------------------------------------------------
// Native Auth Sheet & Quick-Capture Draft Store Skeletons
// ---------------------------------------------------------------------------

pub fn evaluate_native_auth_sheet(
    auth_store: &DesktopAuthStateStore,
    req: &NativeAuthSheetRequest,
) -> Result<NativeAuthSheetReceipt, SecurityError> {
    let fp = validate_issuer_fingerprint(&req.issuer_fingerprint)?;
    let mode = req.mode.as_deref().unwrap_or("sign_in").trim();
    if !matches!(mode, "sign_in" | "reauth_for_revoke" | "unlock_check") {
        return Err(SecurityError::new(
            "INVALID_AUTH_SHEET_MODE",
            "Unsupported native auth sheet mode",
        ));
    }
    let summary = auth_store.summarize_partition(&fp)?;
    if summary.pending_revoke_locked && mode != "reauth_for_revoke" {
        return Err(SecurityError::new(
            "PENDING_REVOKE_LOCK_ACTIVE",
            "Deployment partition holds an active pending_revoke.json lock; use reauth_for_revoke",
        ));
    }

    // Bugbot #5108560263: Distinguish cleanly between:
    // 1. pending_revoke_locked => locked: true, sheet_state: "native_sheet_locked_pending_revoke"
    // 2. dirty/corrupted crash state => locked: true, sheet_state: "native_sheet_locked_dirty_exit"
    // 3. normal first-time sign-in (missing marker, empty Keychain, no lock) => locked: false, sheet_state: "native_sheet_pending_operator"
    let dirty_or_corrupted = matches!(
        summary.clean_exit_status,
        CleanExitInspectStatus::Dirty | CleanExitInspectStatus::Corrupted
    );
    let is_locked = summary.pending_revoke_locked || dirty_or_corrupted;
    let sheet_state = if summary.pending_revoke_locked {
        "native_sheet_locked_pending_revoke"
    } else if dirty_or_corrupted {
        "native_sheet_locked_dirty_exit"
    } else if summary.auto_auth_allowed && summary.has_credentials {
        "native_session_ready"
    } else {
        "native_sheet_pending_operator"
    };

    Ok(NativeAuthSheetReceipt {
        sheet_state: sheet_state.to_string(),
        issuer_fingerprint: fp,
        authenticated: summary.has_credentials && !is_locked && summary.auto_auth_allowed,
        locked: is_locked,
        pending_revoke_locked: summary.pending_revoke_locked,
        lock_reason: if is_locked { summary.lock_reason } else { None },
        revoke_operation_id: summary.revoke_operation_id,
        disconnected_sse_count: 0,
        cancelled_fetch_count: 0,
        credentials_exposed_to_webview: false,
        message: "Native auth sheet evaluated in Rust memory with zero WebView credential exposure"
            .to_string(),
    })
}

pub struct QuickDraftStore {
    drafts: Mutex<HashMap<(String, String), String>>,
}

impl Default for QuickDraftStore {
    fn default() -> Self {
        Self::new()
    }
}

impl QuickDraftStore {
    pub fn new() -> Self {
        Self {
            drafts: Mutex::new(HashMap::new()),
        }
    }

    /// P0-01: Always requires the authenticated active partition `active_issuer_fingerprint`
    /// supplied by `DesktopSessionCoordinator` (zero fallback to all-zero placeholder partition!).
    pub fn submit(
        &self,
        req: &QuickDraftSubmissionRequest,
        active_issuer_fingerprint: &str,
    ) -> Result<QuickDraftReceipt, SecurityError> {
        let client_id = req.draft_client_id.trim();
        if client_id.len() < 4
            || client_id.len() > 128
            || !client_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err(SecurityError::new(
                "INVALID_DRAFT_CLIENT_ID",
                "draft_client_id must be 4..=128 safe ASCII characters",
            ));
        }

        let scope_fp = validate_issuer_fingerprint(active_issuer_fingerprint)?;
        if scope_fp.bytes().all(|b| b == b'0') {
            return Err(SecurityError::new(
                "INVALID_ISSUER_FINGERPRINT",
                "All-zero placeholder issuerFingerprint is rejected",
            ));
        }
        if let Some(req_fp) = req.issuer_fingerprint.as_deref() {
            if !req_fp.is_empty() {
                let validated_req_fp = validate_issuer_fingerprint(req_fp)?;
                if validated_req_fp != scope_fp {
                    return Err(SecurityError::new(
                        "ISSUER_PARTITION_MISMATCH",
                        "Quick draft issuerFingerprint does not match active authenticated partition",
                    ));
                }
            }
        }

        let body = req.body_text.as_str();
        if body.trim().is_empty() {
            return Err(SecurityError::new(
                "EMPTY_QUICK_DRAFT",
                "Quick draft body_text must be non-empty",
            ));
        }
        if body.len() > MAX_QUICK_DRAFT_BYTES {
            return Err(SecurityError::new(
                "QUICK_DRAFT_TOO_LARGE",
                "Quick draft body_text exceeds 16 KiB safety cap",
            ));
        }
        if body
            .chars()
            .any(|c| c == '\0' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t')))
        {
            return Err(SecurityError::new(
                "INVALID_QUICK_DRAFT_CONTROL_CHAR",
                "Quick draft body_text contains forbidden NUL or control characters",
            ));
        }

        let sha256 = compute_sha256_hex(body.as_bytes());
        let mut guard = self.drafts.lock().map_err(|_| {
            SecurityError::new("QUICK_DRAFT_LOCK_POISONED", "Quick draft store lock poisoned")
        })?;
        let key = (scope_fp, client_id.to_string());
        if let Some(existing_sha) = guard.get(&key) {
            if existing_sha == &sha256 {
                return Ok(QuickDraftReceipt {
                    draft_client_id: client_id.to_string(),
                    accepted: true,
                    duplicate: true,
                    byte_length: body.len(),
                    sha256,
                    tasks_delta: 0,
                });
            }
            return Err(SecurityError::new(
                "DRAFT_IDEMPOTENCY_CONFLICT",
                "draft_client_id already exists with different body_text payload",
            ));
        }
        guard.insert(key, sha256.clone());

        Ok(QuickDraftReceipt {
            draft_client_id: client_id.to_string(),
            accepted: true,
            duplicate: false,
            byte_length: body.len(),
            sha256,
            tasks_delta: 0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth_state::compute_issuer_fingerprint;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use tempfile::TempDir;

    #[test]
    fn test_ipc_path_validation_blocks_ssrf_traversal_and_crlf() {
        assert_eq!(
            validate_ipc_request_path("/api/plane1/health").expect("valid"),
            "/api/plane1/health"
        );
        assert_eq!(
            validate_ipc_request_path("/api/plane1/turns?botId=bot_cos").expect("valid query"),
            "/api/plane1/turns?botId=bot_cos"
        );

        for bad in [
            "",
            "api/plane1/health",
            "//evil.example.com/api",
            "http://127.0.0.1:3000/api/plane1/health",
            "https://evil.example.com/steal",
            "/api/../etc/passwd",
            "/api/%2e%2e/secret",
            "/api/plane1/health\r\nX-Injected: 1",
            "/api/plane1/health%0d%0aX-Injected:1",
            "/api/plane1\\secret",
            "/api/plane1/health#frag",
            "/api/plane1/health with space",
        ] {
            assert_eq!(
                validate_ipc_request_path(bad).unwrap_err().code,
                "INVALID_IPC_PATH"
            );
        }
    }

    #[test]
    fn test_ipc_fetch_enforces_content_length_truncation_total_deadline_and_sanitized_errors() {
        // 1. Truncated Content-Length returns RESPONSE_TRUNCATED (P1-04)
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{\"short\":true}",
            );
            let _ = stream.flush();
        });
        let creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_trunc_test_00000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let err = execute_ipc_fetch_against_runtime(
            &creds,
            &DesktopApiFetchRequest {
                method: "GET".to_string(),
                path: "/api/plane1/health".to_string(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                client_request_id: None,
                timeout_ms: Some(2_000),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "RESPONSE_TRUNCATED");
        server.join().expect("join");

        // 2. Slow trickle upstream obeys caller total timeout_ms (P1-03)
        let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind2");
        let port2 = listener2.local_addr().expect("addr2").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let server2 = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener2.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                while !stop_clone.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(20));
                }
            }
        });
        let creds2 = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port2),
            session_token: "p1tok_timeout_test_000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let started = Instant::now();
        let timeout_err = execute_ipc_fetch_against_runtime(
            &creds2,
            &DesktopApiFetchRequest {
                method: "GET".to_string(),
                path: "/api/plane1/slow".to_string(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                client_request_id: None,
                timeout_ms: Some(300),
            },
        )
        .unwrap_err();
        let elapsed = started.elapsed();
        assert_eq!(timeout_err.code, "IPC_FETCH_TIMEOUT");
        assert!(elapsed < Duration::from_secs(2), "deadline exceeded: {:?}", elapsed);
        stop.store(true, Ordering::SeqCst);
        server2.join().expect("join2");

        // 3. P2-04: Malformed status line with secret text NEVER echoes raw status line in error!
        let bad_head = b"BROKEN_SECRET_TOKEN_XYZ 999 Weird\r\nContent-Type: text/plain";
        let parse_err = parse_http_response_head(bad_head).err().expect("must fail");
        assert_eq!(parse_err.code, "IPC_MALFORMED_UPSTREAM_RESPONSE");
        assert!(!parse_err.message.contains("BROKEN_SECRET_TOKEN_XYZ"));

        // 4. P1-04: Pre-decode 4 MiB body limit rejects oversized base64 immediately
        let oversized_b64 = "A".repeat((MAX_IPC_REQUEST_BODY_BYTES / 3 + 10) * 4);
        assert_eq!(
            base64_decode_bounded(&oversized_b64, MAX_IPC_REQUEST_BODY_BYTES)
                .unwrap_err()
                .code,
            "IPC_BODY_TOO_LARGE"
        );
    }

    #[test]
    fn test_ipc_sse_header_wait_cancellation_truncated_chunk_and_channel_closed_no_false_eof() {
        // 1. P1-02: Cancel SSE WHILE waiting for response headers via close_all_streams -> 0 lingering streams!
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let (accepted_tx, accepted_rx) = mpsc::channel::<()>();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let server = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = accepted_tx.send(());
                while !stop_clone.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(20));
                }
            }
        });

        let registry = Arc::new(SseStreamRegistry::new());
        let reg_clone = Arc::clone(&registry);
        let creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_header_cancel_00000000000000000".to_string(),
            bearer_assertion: None,
        };
        let open_handle = thread::spawn(move || {
            reg_clone.open_sse_stream_with_emitter(
                &creds,
                &DesktopApiSseOpenRequest {
                    method: "POST".to_string(),
                    path: "/api/plane1/turns".to_string(),
                    headers: BTreeMap::new(),
                    body: Some(r#"{"prompt":"wait"}"#.to_string()),
                    body_base64: None,
                    client_stream_id: Some("sse_wait_header_001".to_string()),
                    timeout_ms: Some(5_000),
                },
                1,
                |_| Ok(()),
            )
        });

        accepted_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("server accepted request");
        assert_eq!(registry.active_count(), 1);
        assert_eq!(registry.close_all_streams(), 1);
        let open_res = open_handle.join().expect("join open");
        assert_eq!(open_res.unwrap_err().code, "IPC_SSE_CANCELLED");
        assert_eq!(registry.active_count(), 0);
        stop.store(true, Ordering::SeqCst);
        server.join().expect("join server");

        // 2. P1-04: Truncated chunked SSE emits STREAM_TRUNCATED Error (NEVER End/eof!)
        let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind2");
        let port2 = listener2.local_addr().expect("addr2").port();
        let server2 = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener2.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n10\r\ndata: partial\n\n\r\n",
                );
                let _ = stream.flush();
                // Drop WITHOUT sending terminal 0\r\n\r\n!
            }
        });
        let creds2 = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port2),
            session_token: "p1tok_sse_trunc_000000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let (ev_tx, ev_rx) = mpsc::channel::<DesktopSseChannelEvent>();
        let _opened = registry
            .open_sse_stream_with_emitter(
                &creds2,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    client_stream_id: None,
                    timeout_ms: Some(2_000),
                },
                1,
                move |ev| {
                    let _ = ev_tx.send(ev);
                    Ok(())
                },
            )
            .expect("open");
        let mut saw_truncated_err = false;
        for _ in 0..5 {
            match ev_rx.recv_timeout(Duration::from_secs(2)).expect("event") {
                DesktopSseChannelEvent::Chunk { .. } => {}
                DesktopSseChannelEvent::Error { code, .. } => {
                    assert_eq!(code, "STREAM_TRUNCATED");
                    saw_truncated_err = true;
                    break;
                }
                DesktopSseChannelEvent::End { reason, .. } => {
                    panic!("Truncated chunked SSE MUST NOT emit End({})", reason);
                }
            }
        }
        assert!(saw_truncated_err);
        server2.join().expect("join2");

        // 3. Bugbot #5108560291: Channel closed during drain returns ChannelClosed (NOT TerminalZeroChunk)
        let mut buf = b"5\r\nhello\r\n".to_vec();
        let outcome = drain_incremental_chunks(&mut buf, &|_| false).expect("drain");
        assert_eq!(outcome, IncrementalChunkOutcome::ChannelClosed);
    }

    #[test]
    fn test_ipc_fetch_strips_forged_auth_headers_injects_rust_creds_strips_set_cookie_and_preserves_binary()
    {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let (tx, rx) = mpsc::channel::<String>();

        let png_bytes: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF];
        let png_clone = png_bytes.clone();

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).expect("read");
            tx.send(String::from_utf8_lossy(&buf[..n]).to_string())
                .expect("send");
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nSet-Cookie: opcorbit_session=secret_cookie; HttpOnly\r\nX-OpcOrbit-Session-Token: leaked_token\r\nX-Safe-Header: keep-me\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                png_clone.len()
            );
            stream.write_all(head.as_bytes()).expect("write head");
            stream.write_all(&png_clone).expect("write binary");
            stream.flush().expect("flush");
        });

        let creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_rust_only_secret_1234567890abcdef".to_string(),
            bearer_assertion: Some("eyJ_rust_only_bearer_assertion".to_string()),
        };

        let mut forged_headers = BTreeMap::new();
        forged_headers.insert("Authorization".to_string(), "Bearer FORGED_BY_JS".to_string());
        forged_headers.insert("Cookie".to_string(), "opcorbit_session=FORGED".to_string());
        forged_headers.insert(
            "x-opcorbit-session-token".to_string(),
            "FORGED_TOKEN".to_string(),
        );
        forged_headers.insert("Accept".to_string(), "image/png".to_string());

        let resp = execute_ipc_fetch_against_runtime(
            &creds,
            &DesktopApiFetchRequest {
                method: "GET".to_string(),
                path: "/api/plane1/browser-ops/sess1/screenshot".to_string(),
                headers: forged_headers,
                body: None,
                body_base64: None,
                client_request_id: None,
                timeout_ms: Some(2_000),
            },
        )
        .expect("ipc fetch succeeds");

        let seen_req = rx.recv_timeout(Duration::from_secs(2)).expect("seen req");
        assert!(!seen_req.contains("FORGED_BY_JS"));
        assert!(!seen_req.contains("FORGED_TOKEN"));
        assert!(!seen_req.contains("opcorbit_session=FORGED"));
        assert!(seen_req.contains("x-opcorbit-session-token: p1tok_rust_only_secret_1234567890abcdef"));
        assert!(seen_req.contains("Authorization: Bearer eyJ_rust_only_bearer_assertion"));

        assert_eq!(resp.status, 200);
        assert!(!resp.headers.contains_key("set-cookie"));
        assert!(!resp.headers.contains_key("x-opcorbit-session-token"));

        let decoded = base64_decode(&resp.body_base64).expect("decode png");
        assert_eq!(decoded, png_bytes);
        server.join().expect("join server");
    }

    #[test]
    fn test_native_auth_sheet_distinguishes_first_time_sign_in_unlocked_from_revoke_lock() {
        let tmp = TempDir::new().expect("tempdir");
        let auth_store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-first-login");

        // Bugbot #5108560263: Normal first-time sign_in with NO revoke lock has locked == false!
        let first_login = evaluate_native_auth_sheet(
            &auth_store,
            &NativeAuthSheetRequest {
                issuer_fingerprint: fp.clone(),
                mode: Some("sign_in".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: None,
                reason_code: None,
            },
        )
        .expect("first sign_in");
        assert_eq!(first_login.sheet_state, "native_sheet_pending_operator");
        assert!(!first_login.authenticated);
        assert!(!first_login.locked);
        assert!(!first_login.pending_revoke_locked);
        assert!(!first_login.credentials_exposed_to_webview);

        // Once revoke lock is persisted, sign_in rejects and reauth_for_revoke reports locked == true!
        auth_store
            .begin_revoke_persist_lock(&fp, "tenant_a", "owner_a", 2, "revoke", 1, 100)
            .expect("lock");
        assert_eq!(
            evaluate_native_auth_sheet(
                &auth_store,
                &NativeAuthSheetRequest {
                    issuer_fingerprint: fp.clone(),
                    mode: Some("sign_in".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: None,
                    reason_code: None,
                },
            )
            .unwrap_err()
            .code,
            "PENDING_REVOKE_LOCK_ACTIVE"
        );
        let reauth = evaluate_native_auth_sheet(
            &auth_store,
            &NativeAuthSheetRequest {
                issuer_fingerprint: fp,
                mode: Some("reauth_for_revoke".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: None,
                reason_code: None,
            },
        )
        .expect("reauth mode allowed");
        assert_eq!(reauth.sheet_state, "native_sheet_locked_pending_revoke");
        assert!(reauth.locked);
        assert!(reauth.pending_revoke_locked);
        assert!(!reauth.credentials_exposed_to_webview);
    }

    #[test]
    fn test_p1_02_p1_03_p1_04_preclose_tombstone_single_rest_cancel_sse_content_length_cap_and_draft_partition()
    {
        // 1. P1-02: close_stream arriving BEFORE open_sse_stream_with_emitter cancels cleanly (0 chunks, 0 ends, 0 active)
        let registry = Arc::new(SseStreamRegistry::new());
        let pre_receipt = registry
            .close_stream_with_generation("sse_preclosed_race_001", 7)
            .expect("pre-close");
        assert!(pre_receipt.closed);
        let dummy_creds = ActiveRuntimeCredentials {
            api_base_url: "http://127.0.0.1:9".to_string(),
            session_token: "p1tok_preclose_0000000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let (ev_tx, ev_rx) = mpsc::channel::<DesktopSseChannelEvent>();
        let pre_open_err = registry
            .open_sse_stream_with_emitter(
                &dummy_creds,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    client_stream_id: Some("sse_preclosed_race_001".to_string()),
                    timeout_ms: Some(1_000),
                },
                7,
                move |ev| {
                    let _ = ev_tx.send(ev);
                    Ok(())
                },
            )
            .unwrap_err();
        assert_eq!(pre_open_err.code, "IPC_SSE_CANCELLED");
        assert_eq!(registry.active_count(), 0);
        assert!(ev_rx.try_recv().is_err(), "pre-closed SSE must emit 0 Chunk / 0 End events");

        // 2. P1-03: Single-request REST cancel_request returns IPC_REQUEST_CANCELLED (NEVER IPC_MALFORMED_UPSTREAM_RESPONSE)
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind rest cancel");
        let port = listener.local_addr().expect("addr").port();
        let (acc_tx, acc_rx) = mpsc::channel::<()>();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = acc_tx.send(());
                while !stop_c.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(15));
                }
            }
        });
        let fetch_reg = Arc::new(InFlightFetchRegistry::new());
        let fetch_reg_c = Arc::clone(&fetch_reg);
        let rest_creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_rest_cancel_0000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let rest_thread = thread::spawn(move || {
            execute_ipc_fetch_with_registry(
                &rest_creds,
                &DesktopApiFetchRequest {
                    method: "POST".to_string(),
                    path: "/api/plane1/execution-mode".to_string(),
                    headers: BTreeMap::new(),
                    body: Some(r#"{"executionMode":"byok"}"#.to_string()),
                    body_base64: None,
                    client_request_id: Some("req_single_cancel_001".to_string()),
                    timeout_ms: Some(5_000),
                },
                &fetch_reg_c,
            )
        });
        acc_rx.recv_timeout(Duration::from_secs(2)).expect("accepted");
        assert_eq!(fetch_reg.active_count(), 1);
        assert!(fetch_reg
            .cancel_request("req_single_cancel_001")
            .expect("cancel"));
        let rest_err = rest_thread.join().expect("join rest").unwrap_err();
        assert_eq!(rest_err.code, "IPC_REQUEST_CANCELLED");
        assert_eq!(fetch_reg.active_count(), 0);
        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");

        // 3. P1-04: Non-chunked SSE enforces exact Content-Length cap (0 surplus bytes emitted!)
        let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind sse cl");
        let port2 = listener2.local_addr().expect("addr2").port();
        let srv2 = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener2.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                // Declares Content-Length: 10 but writes 20 bytes on the wire!
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789SURPLUS_XX",
                );
                let _ = stream.flush();
            }
        });
        let sse_creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port2),
            session_token: "p1tok_sse_cl_cap_00000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let (cl_tx, cl_rx) = mpsc::channel::<DesktopSseChannelEvent>();
        let _opened = registry
            .open_sse_stream_with_emitter(
                &sse_creds,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    client_stream_id: None,
                    timeout_ms: Some(2_000),
                },
                1,
                move |ev| {
                    let _ = cl_tx.send(ev);
                    Ok(())
                },
            )
            .expect("open cl sse");
        let mut received_bytes = Vec::new();
        let mut end_count = 0usize;
        for _ in 0..5 {
            match cl_rx.recv_timeout(Duration::from_secs(2)).expect("event") {
                DesktopSseChannelEvent::Chunk { data_base64, .. } => {
                    received_bytes.extend_from_slice(&base64_decode(&data_base64).expect("b64"));
                }
                DesktopSseChannelEvent::End { reason, .. } => {
                    assert_eq!(reason, "eof");
                    end_count += 1;
                    break;
                }
                DesktopSseChannelEvent::Error { code, .. } => {
                    panic!("Unexpected SSE error: {}", code);
                }
            }
        }
        assert_eq!(received_bytes, b"0123456789");
        assert_eq!(end_count, 1);
        srv2.join().expect("join srv2");

        // 4. P0-01: QuickDraftStore rejects all-zero placeholder and cross-partition fingerprints
        let draft_store = QuickDraftStore::new();
        let valid_fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-draft");
        let other_fp = compute_issuer_fingerprint("http://127.0.0.1:3195", "deploy-other");
        assert_eq!(
            draft_store
                .submit(
                    &QuickDraftSubmissionRequest {
                        draft_client_id: "draft_001".to_string(),
                        body_text: "hello".to_string(),
                        issuer_fingerprint: None,
                    },
                    &"0".repeat(64),
                )
                .unwrap_err()
                .code,
            "INVALID_ISSUER_FINGERPRINT"
        );
        assert_eq!(
            draft_store
                .submit(
                    &QuickDraftSubmissionRequest {
                        draft_client_id: "draft_001".to_string(),
                        body_text: "hello".to_string(),
                        issuer_fingerprint: Some(other_fp),
                    },
                    &valid_fp,
                )
                .unwrap_err()
                .code,
            "ISSUER_PARTITION_MISMATCH"
        );
        let ok_draft = draft_store
            .submit(
                &QuickDraftSubmissionRequest {
                    draft_client_id: "draft_001".to_string(),
                    body_text: "hello".to_string(),
                    issuer_fingerprint: None,
                },
                &valid_fp,
            )
            .expect("authenticated partition draft succeeds");
        assert!(ok_draft.accepted && !ok_draft.duplicate);
    }

    #[test]
    fn test_p1_03_explicit_sub_100ms_and_zero_timeout_not_inflated_and_r3_p2_06_instance_id_guarded_drop()
    {
        // 1. P1-03: Explicit Some(0) fails immediately; Some(20) against 60ms delay returns IPC_FETCH_TIMEOUT (NEVER inflated to 100ms!)
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind slow 60ms");
        let port = listener.local_addr().expect("addr").port();
        let srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                thread::sleep(Duration::from_millis(75));
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
                );
                let _ = stream.flush();
            }
        });
        let creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_sub100ms_0000000000000000000000".to_string(),
            bearer_assertion: Some("bearer_sub100ms".to_string()),
        };

        assert_eq!(
            execute_ipc_fetch_against_runtime(
                &creds,
                &DesktopApiFetchRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/health".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    client_request_id: None,
                    timeout_ms: Some(0),
                },
            )
            .unwrap_err()
            .code,
            "IPC_FETCH_TIMEOUT"
        );

        let err_20ms = execute_ipc_fetch_against_runtime(
            &creds,
            &DesktopApiFetchRequest {
                method: "GET".to_string(),
                path: "/api/plane1/health".to_string(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                client_request_id: None,
                timeout_ms: Some(20),
            },
        )
        .unwrap_err();
        assert_eq!(err_20ms.code, "IPC_FETCH_TIMEOUT");
        srv.join().expect("join slow 60ms");

        // 2. R3-P2-06 + Bugbot #5109216759: Dropping Gen 1 handle MUST NOT evict Gen 2 handle reusing same ID!
        let fetch_reg = Arc::new(InFlightFetchRegistry::new());
        let sse_reg = Arc::new(SseStreamRegistry::new());

        let f_gen1 = fetch_reg
            .reserve_fetch("req_reuse_id_001".to_string(), 1)
            .expect("reserve f1");
        let s_gen1 = sse_reg
            .reserve_stream("sse_reuse_id_001".to_string(), 1)
            .expect("reserve s1");
        assert_eq!(fetch_reg.cancel_all(), 1);
        assert_eq!(sse_reg.close_all_streams(), 1);

        let f_gen2 = fetch_reg
            .reserve_fetch("req_reuse_id_001".to_string(), 2)
            .expect("reserve f2");
        let s_gen2 = sse_reg
            .reserve_stream("sse_reuse_id_001".to_string(), 2)
            .expect("reserve s2");
        assert_eq!(fetch_reg.active_count(), 1);
        assert_eq!(sse_reg.active_count(), 1);

        // Drop stale Gen 1 guards -> Gen 2 MUST remain registered!
        drop(f_gen1);
        drop(s_gen1);
        assert_eq!(fetch_reg.active_count(), 1);
        assert_eq!(sse_reg.active_count(), 1);
        assert_eq!(fetch_reg.cancel_all(), 1);
        assert_eq!(sse_reg.close_all_streams(), 1);
        drop(f_gen2);
        drop(s_gen2);
        assert_eq!(fetch_reg.active_count(), 0);
        assert_eq!(sse_reg.active_count(), 0);
    }
}
