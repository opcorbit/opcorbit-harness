//! C3 Zero-Credential IPC Gateway + R2 P1-2 Full SSE (`GET` + `POST` with body) + Native Auth/Quick-Capture Skeleton.
//! Zero external Cargo crates beyond workspace baseline (`std`, `serde`, `serde_json`, `sha2`, `hex`, `tauri`).

use crate::auth_state::{validate_issuer_fingerprint, DesktopAuthStateStore};
use crate::plane1_runtime::{
    generate_csprng_hex, parse_loopback_runtime_addr, ActiveRuntimeCredentials,
};
use crate::security::{compute_sha256_hex, SecurityError};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const DEFAULT_IPC_FETCH_TIMEOUT_MS: u64 = 15_000;
const MAX_IPC_FETCH_TIMEOUT_MS: u64 = 60_000;
const MAX_IPC_RESPONSE_BYTES: usize = 8 * 1024 * 1024; // 8 MiB safety cap
const MAX_IPC_REQUEST_BODY_BYTES: usize = 4 * 1024 * 1024; // 4 MiB safety cap
const MAX_SSE_HEADER_BYTES: usize = 65_536;
const MAX_QUICK_DRAFT_BYTES: usize = 16_384;

const FORBIDDEN_OUTBOUND_HEADERS: &[&str] = &[
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-opcorbit-session-token",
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

/// Strictly sanitized desktop session view returned by `get_desktop_session_state`.
/// NEVER contains plaintext `session_token`, Cookie secret, `human_confirm_hmac_secret`, or loopback proxy handle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedSessionView {
    pub connected: bool,
    pub authenticated: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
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
/// AND `POST /api/plane1/turns` with JSON `body` and `headers`.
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeAuthSheetReceipt {
    pub sheet_state: String,
    pub issuer_fingerprint: String,
    pub authenticated: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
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
// Standard RFC 4648 Base64 Codec (zero external crates)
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

pub fn base64_decode(input: &str) -> Result<Vec<u8>, SecurityError> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if clean.len() % 4 != 0 {
        return Err(SecurityError::new(
            "INVALID_BASE64",
            "Base64 payload length must be a multiple of 4",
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

    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for (chunk_idx, chunk) in clean.chunks_exact(4).enumerate() {
        let is_last = (chunk_idx + 1) * 4 == clean.len();
        let a = val(chunk[0]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;
        let b = val(chunk[1]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;

        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err(SecurityError::new(
                    "INVALID_BASE64",
                    "Malformed Base64 padding",
                ));
            }
            out.push((a << 2) | (b >> 4));
            break;
        }

        let c = val(chunk[2]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;
        out.push((a << 2) | (b >> 4));

        if chunk[3] == b'=' {
            if !is_last {
                return Err(SecurityError::new(
                    "INVALID_BASE64",
                    "Malformed Base64 padding",
                ));
            }
            out.push(((b & 0x0f) << 4) | (c >> 2));
            break;
        }

        let d = val(chunk[3]).ok_or_else(|| {
            SecurityError::new("INVALID_BASE64", "Invalid Base64 character in payload")
        })?;
        out.push(((b & 0x0f) << 4) | (c >> 2));
        out.push(((c & 0x03) << 6) | d);
    }
    Ok(out)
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
            format!("HTTP method '{}' is not allowed over Desktop IPC", method),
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
            "IPC request path must start with a single '/' (absolute URLs and scheme-relative paths rejected)",
        ));
    }
    if trimmed.contains("://")
        || trimmed.contains('\\')
        || trimmed.contains('#')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(SecurityError::new(
            "INVALID_IPC_PATH",
            "IPC request path contains forbidden protocol, backslash, fragment, whitespace, or control characters",
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    for forbidden_encoded in ["%0d", "%0a", "%00", "%5c", "%2e%2e", "%2e.", ".%2e"] {
        if lower.contains(forbidden_encoded) {
            return Err(SecurityError::new(
                "INVALID_IPC_PATH",
                format!(
                    "IPC request path rejected due to encoded control/traversal sequence '{}'",
                    forbidden_encoded
                ),
            ));
        }
    }

    let pathname = trimmed.split('?').next().unwrap_or(trimmed);
    for segment in pathname.split('/') {
        if segment == ".." || segment == "." || segment.contains("..") {
            return Err(SecurityError::new(
                "INVALID_IPC_PATH",
                "IPC request path traversal segment ('..' or '.') rejected",
            ));
        }
    }

    Ok(trimmed.to_string())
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
                format!("Rejected malformed or CRLF-containing IPC header '{}'", k),
            ));
        }
        let lower = name.to_ascii_lowercase();
        if FORBIDDEN_OUTBOUND_HEADERS.contains(&lower.as_str()) {
            // Strip forged Authorization / Cookie / x-opcorbit-session-token / framing headers!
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
    let bytes = if let Some(b64) = body_base64 {
        base64_decode(b64)?
    } else if let Some(text) = body {
        text.as_bytes().to_vec()
    } else {
        Vec::new()
    };
    if bytes.len() > MAX_IPC_REQUEST_BODY_BYTES {
        return Err(SecurityError::new(
            "IPC_BODY_TOO_LARGE",
            format!(
                "IPC request body exceeds {} bytes safety cap",
                MAX_IPC_REQUEST_BODY_BYTES
            ),
        ));
    }
    Ok(bytes)
}

fn parse_http_response_head(
    header_bytes: &[u8],
) -> Result<(u16, String, BTreeMap<String, String>, bool), SecurityError> {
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
                format!("Malformed upstream HTTP status line '{}'", status_line),
            )
        })?;
    if !http_ver.starts_with("HTTP/1.") {
        return Err(SecurityError::new(
            "IPC_MALFORMED_UPSTREAM_RESPONSE",
            format!("Unsupported upstream HTTP version '{}'", http_ver),
        ));
    }
    let status_text = parts.next().unwrap_or("").trim().to_string();

    let mut raw_headers = BTreeMap::new();
    let mut is_chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            }
            raw_headers.insert(key, val);
        }
    }

    Ok((status_code, status_text, raw_headers, is_chunked))
}

fn decode_complete_chunked_body(raw: &[u8]) -> Result<Vec<u8>, SecurityError> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let Some(rel_end) = raw[cursor..].windows(2).position(|w| w == b"\r\n") else {
            return Err(SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Malformed chunked transfer encoding in upstream response",
            ));
        };
        let size_line = std::str::from_utf8(&raw[cursor..cursor + rel_end]).map_err(|_| {
            SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Invalid UTF-8 chunk size header",
            )
        })?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16).map_err(|_| {
            SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Invalid hex chunk length",
            )
        })?;
        cursor += rel_end + 2;
        if chunk_len == 0 {
            return Ok(out);
        }
        if cursor.saturating_add(chunk_len + 2) > raw.len() {
            return Err(SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Truncated chunked upstream body",
            ));
        }
        out.extend_from_slice(&raw[cursor..cursor + chunk_len]);
        cursor += chunk_len;
        if &raw[cursor..cursor + 2] != b"\r\n" {
            return Err(SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Missing CRLF chunk terminator",
            ));
        }
        cursor += 2;
    }
    Err(SecurityError::new(
        "IPC_MALFORMED_UPSTREAM_RESPONSE",
        "Unterminated chunked upstream response",
    ))
}

/// Executes a REST request over loopback HTTP/1.1 strictly inside Rust memory.
/// Strips any renderer-supplied `Authorization`/`Cookie`/`x-opcorbit-session-token`,
/// injects Rust-held session credentials, and strips `Set-Cookie`/credential headers on return.
pub fn execute_ipc_fetch_against_runtime(
    creds: &ActiveRuntimeCredentials,
    req: &DesktopApiFetchRequest,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    let method = validate_ipc_method(
        &req.method,
        &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )?;
    let path = validate_ipc_request_path(&req.path)?;
    let outbound_headers = sanitize_outbound_headers(&req.headers)?;
    let body_bytes = decode_request_body(req.body.as_deref(), req.body_base64.as_deref())?;

    let (host, port) = parse_loopback_runtime_addr(&creds.api_base_url)?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(
        req.timeout_ms
            .unwrap_or(DEFAULT_IPC_FETCH_TIMEOUT_MS)
            .clamp(500, MAX_IPC_FETCH_TIMEOUT_MS),
    );

    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|err| {
        SecurityError::new(
            "IPC_UPSTREAM_UNREACHABLE",
            format!("Loopback upstream {}:{} unreachable: {}", host, port, err),
        )
    })?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let mut wire = Vec::with_capacity(512 + body_bytes.len());
    let _ = write!(
        wire,
        "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
        method, path, host, port
    );
    // Inject credentials ONLY from Rust memory
    let _ = write!(
        wire,
        "x-opcorbit-session-token: {}\r\n",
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

    stream.write_all(&wire).map_err(|err| {
        SecurityError::new(
            "IPC_UPSTREAM_WRITE_ERROR",
            format!("Failed to write IPC upstream request: {}", err),
        )
    })?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    let mut limited = stream.take((MAX_IPC_RESPONSE_BYTES + 1) as u64);
    limited.read_to_end(&mut raw).map_err(|err| {
        SecurityError::new(
            "IPC_UPSTREAM_READ_ERROR",
            format!("Failed to read IPC upstream response: {}", err),
        )
    })?;
    if raw.len() > MAX_IPC_RESPONSE_BYTES {
        return Err(SecurityError::new(
            "IPC_RESPONSE_TOO_LARGE",
            format!(
                "Upstream response exceeded {} bytes safety cap",
                MAX_IPC_RESPONSE_BYTES
            ),
        ));
    }

    let (header_bytes, body_raw) =
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            (&raw[..pos], &raw[pos + 4..])
        } else {
            return Err(SecurityError::new(
                "IPC_MALFORMED_UPSTREAM_RESPONSE",
                "Upstream HTTP response missing CRLF header separator",
            ));
        };

    let (status, status_text, raw_headers, is_chunked) = parse_http_response_head(header_bytes)?;
    let decoded_body = if method == "HEAD" || status == 204 || status == 304 {
        Vec::new()
    } else if is_chunked {
        decode_complete_chunked_body(body_raw)?
    } else {
        body_raw.to_vec()
    };

    Ok(DesktopApiFetchResponse {
        status,
        status_text,
        headers: sanitize_inbound_headers(&raw_headers),
        body_base64: base64_encode(&decoded_body),
    })
}

// ---------------------------------------------------------------------------
// Active SSE Stream Registry & R2 P1-2 Streaming Engine (`GET` + `POST` with body)
// ---------------------------------------------------------------------------

struct ActiveSseStream {
    cancelled: Arc<AtomicBool>,
    shutdown_stream: Mutex<Option<TcpStream>>,
}

impl ActiveSseStream {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.shutdown_stream.lock() {
            if let Some(sock) = guard.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }
}

pub struct SseStreamRegistry {
    streams: Mutex<HashMap<String, Arc<ActiveSseStream>>>,
}

impl Default for SseStreamRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SseStreamRegistry {
    pub fn new() -> Self {
        Self {
            streams: Mutex::new(HashMap::new()),
        }
    }

    pub fn active_count(&self) -> usize {
        self.streams.lock().map(|g| g.len()).unwrap_or(0)
    }

    fn insert(&self, stream_id: String, handle: Arc<ActiveSseStream>) -> Result<(), SecurityError> {
        let mut guard = self.streams.lock().map_err(|_| {
            SecurityError::new("SSE_REGISTRY_POISONED", "SSE stream registry lock poisoned")
        })?;
        guard.insert(stream_id, handle);
        Ok(())
    }

    fn remove(&self, stream_id: &str) {
        if let Ok(mut guard) = self.streams.lock() {
            guard.remove(stream_id);
        }
    }

    /// Idempotent close & reclaim of a single SSE stream.
    pub fn close_stream(&self, stream_id: &str) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
        let trimmed = stream_id.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(SecurityError::new(
                "INVALID_STREAM_ID",
                "stream_id must be 1..=128 characters",
            ));
        }
        let removed = {
            let mut guard = self.streams.lock().map_err(|_| {
                SecurityError::new("SSE_REGISTRY_POISONED", "SSE stream registry lock poisoned")
            })?;
            guard.remove(trimmed)
        };
        if let Some(handle) = removed {
            handle.cancel();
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

    /// Bulk-disconnect all active SSE streams (invoked on session revoke, lock, or exit).
    pub fn close_all_streams(&self) -> usize {
        let drained: Vec<Arc<ActiveSseStream>> = match self.streams.lock() {
            Ok(mut guard) => guard.drain().map(|(_, h)| h).collect(),
            Err(_) => return 0,
        };
        let count = drained.len();
        for handle in drained {
            handle.cancel();
        }
        count
    }

    /// Opens an SSE stream (`GET` or `POST` with optional body) strictly inside Rust memory,
    /// injects credentials out-of-band, returns `{ stream_id, status, headers }`, and streams
    /// body chunks asynchronously via `emit` until EOF or cancellation.
    pub fn open_sse_stream_with_emitter<F>(
        self: &Arc<Self>,
        creds: &ActiveRuntimeCredentials,
        req: &DesktopApiSseOpenRequest,
        emit: F,
    ) -> Result<DesktopApiSseOpenResponse, SecurityError>
    where
        F: Fn(DesktopSseChannelEvent) -> Result<(), String> + Send + 'static,
    {
        let method = validate_ipc_method(&req.method, &["GET", "POST"])?;
        let path = validate_ipc_request_path(&req.path)?;
        let mut outbound_headers = sanitize_outbound_headers(&req.headers)?;
        outbound_headers
            .entry("accept".to_string())
            .or_insert_with(|| "text/event-stream".to_string());
        let body_bytes = decode_request_body(req.body.as_deref(), req.body_base64.as_deref())?;

        let (host, port) = parse_loopback_runtime_addr(&creds.api_base_url)?;
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let connect_timeout = Duration::from_millis(DEFAULT_IPC_FETCH_TIMEOUT_MS);

        let mut stream = TcpStream::connect_timeout(&addr, connect_timeout).map_err(|err| {
            SecurityError::new(
                "IPC_SSE_UPSTREAM_UNREACHABLE",
                format!("SSE loopback upstream {}:{} unreachable: {}", host, port, err),
            )
        })?;
        let _ = stream.set_read_timeout(Some(connect_timeout));
        let _ = stream.set_write_timeout(Some(connect_timeout));

        let mut wire = Vec::with_capacity(512 + body_bytes.len());
        let _ = write!(
            wire,
            "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
            method, path, host, port
        );
        let _ = write!(
            wire,
            "x-opcorbit-session-token: {}\r\n",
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

        stream.write_all(&wire).map_err(|err| {
            SecurityError::new(
                "IPC_SSE_WRITE_ERROR",
                format!("Failed to send SSE open request: {}", err),
            )
        })?;
        let _ = stream.flush();

        // Read response headers incrementally so we don't block waiting for SSE EOF.
        let mut head_buf = Vec::with_capacity(1024);
        let mut scratch = [0u8; 2048];
        let header_end_pos = loop {
            if let Some(pos) = head_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            if head_buf.len() >= MAX_SSE_HEADER_BYTES {
                return Err(SecurityError::new(
                    "IPC_MALFORMED_UPSTREAM_RESPONSE",
                    "SSE response headers exceeded safety cap",
                ));
            }
            let n = stream.read(&mut scratch).map_err(|err| {
                SecurityError::new(
                    "IPC_SSE_READ_ERROR",
                    format!("Failed to read SSE response headers: {}", err),
                )
            })?;
            if n == 0 {
                return Err(SecurityError::new(
                    "IPC_MALFORMED_UPSTREAM_RESPONSE",
                    "Upstream closed SSE connection before sending response headers",
                ));
            }
            head_buf.extend_from_slice(&scratch[..n]);
        };

        let header_bytes = &head_buf[..header_end_pos];
        let initial_body = head_buf[header_end_pos + 4..].to_vec();
        let (status, _status_text, raw_headers, is_chunked) =
            parse_http_response_head(header_bytes)?;
        let sanitized_headers = sanitize_inbound_headers(&raw_headers);

        // Switch to periodic read timeout so cancellation flag is checked cleanly even on idle streams.
        let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
        let shutdown_clone = stream.try_clone().map_err(|err| {
            SecurityError::new(
                "IPC_SSE_CLONE_ERROR",
                format!("Failed to clone SSE socket for cancellation: {}", err),
            )
        })?;

        let stream_id = format!("sse_{}", generate_csprng_hex(12)?);
        let cancelled = Arc::new(AtomicBool::new(false));
        let handle = Arc::new(ActiveSseStream {
            cancelled: Arc::clone(&cancelled),
            shutdown_stream: Mutex::new(Some(shutdown_clone)),
        });
        self.insert(stream_id.clone(), handle)?;

        let registry_ref = Arc::clone(self);
        let sid = stream_id.clone();
        thread::spawn(move || {
            pump_sse_body(
                stream,
                initial_body,
                is_chunked,
                &sid,
                &cancelled,
                &emit,
            );
            registry_ref.remove(&sid);
        });

        Ok(DesktopApiSseOpenResponse {
            stream_id,
            status,
            headers: sanitized_headers,
        })
    }
}

fn pump_sse_body<F>(
    mut stream: TcpStream,
    initial_body: Vec<u8>,
    is_chunked: bool,
    stream_id: &str,
    cancelled: &AtomicBool,
    emit: &F,
) where
    F: Fn(DesktopSseChannelEvent) -> Result<(), String>,
{
    let mut chunk_buf: Vec<u8> = Vec::new();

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
        chunk_buf.extend_from_slice(&initial_body);
        match drain_incremental_chunks(&mut chunk_buf, &emit_payload) {
            Ok(true) => {
                let _ = emit(DesktopSseChannelEvent::End {
                    stream_id: stream_id.to_string(),
                    reason: "eof".to_string(),
                });
                return;
            }
            Ok(false) => {}
            Err(msg) => {
                let _ = emit(DesktopSseChannelEvent::Error {
                    stream_id: stream_id.to_string(),
                    code: "IPC_SSE_CHUNK_ERROR".to_string(),
                    message: msg,
                });
                return;
            }
        }
    } else if !initial_body.is_empty() && !emit_payload(&initial_body) {
        return;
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
                let reason = if cancelled.load(Ordering::SeqCst) {
                    "cancelled"
                } else {
                    "eof"
                };
                let _ = emit(DesktopSseChannelEvent::End {
                    stream_id: stream_id.to_string(),
                    reason: reason.to_string(),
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
                    chunk_buf.extend_from_slice(&read_buf[..n]);
                    match drain_incremental_chunks(&mut chunk_buf, &emit_payload) {
                        Ok(true) => {
                            let _ = emit(DesktopSseChannelEvent::End {
                                stream_id: stream_id.to_string(),
                                reason: "eof".to_string(),
                            });
                            return;
                        }
                        Ok(false) => {}
                        Err(msg) => {
                            let _ = emit(DesktopSseChannelEvent::Error {
                                stream_id: stream_id.to_string(),
                                code: "IPC_SSE_CHUNK_ERROR".to_string(),
                                message: msg,
                            });
                            return;
                        }
                    }
                } else if !emit_payload(&read_buf[..n]) {
                    return;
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
            Err(err) => {
                if cancelled.load(Ordering::SeqCst) {
                    let _ = emit(DesktopSseChannelEvent::End {
                        stream_id: stream_id.to_string(),
                        reason: "cancelled".to_string(),
                    });
                } else {
                    let _ = emit(DesktopSseChannelEvent::Error {
                        stream_id: stream_id.to_string(),
                        code: "IPC_SSE_STREAM_ERROR".to_string(),
                        message: format!("SSE upstream read error: {}", err),
                    });
                }
                return;
            }
        }
    }
}

/// Incrementally parses complete HTTP/1.1 chunked frames from `buf`.
/// Returns `Ok(true)` when the terminal `0\r\n` chunk is observed.
fn drain_incremental_chunks<F>(buf: &mut Vec<u8>, emit: &F) -> Result<bool, String>
where
    F: Fn(&[u8]) -> bool,
{
    loop {
        let Some(size_end) = buf.windows(2).position(|w| w == b"\r\n") else {
            return Ok(false);
        };
        let size_line = std::str::from_utf8(&buf[..size_end])
            .map_err(|_| "Invalid UTF-8 chunk size".to_string())?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("Invalid chunk length '{}'", size_hex))?;
        let data_start = size_end + 2;
        if chunk_len == 0 {
            buf.drain(..data_start);
            return Ok(true);
        }
        let frame_end = data_start.saturating_add(chunk_len + 2);
        if buf.len() < frame_end {
            return Ok(false);
        }
        if &buf[data_start + chunk_len..frame_end] != b"\r\n" {
            return Err("Missing CRLF terminator after chunk payload".to_string());
        }
        let payload = buf[data_start..data_start + chunk_len].to_vec();
        buf.drain(..frame_end);
        if !emit(&payload) {
            return Ok(true);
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
            format!("Unsupported native auth sheet mode '{}'", mode),
        ));
    }
    let summary = auth_store.summarize_partition(&fp)?;
    if summary.pending_revoke_locked && mode != "reauth_for_revoke" {
        return Err(SecurityError::new(
            "PENDING_REVOKE_LOCK_ACTIVE",
            "Deployment partition holds an active pending_revoke.json lock; use reauth_for_revoke to re-authenticate natively and replay /control/v1/revoke",
        ));
    }
    Ok(NativeAuthSheetReceipt {
        sheet_state: if summary.pending_revoke_locked {
            "native_reauth_required".to_string()
        } else if summary.auto_auth_allowed && summary.has_credentials {
            "native_session_ready".to_string()
        } else {
            "native_sheet_pending_operator".to_string()
        },
        issuer_fingerprint: fp,
        authenticated: summary.has_credentials && !summary.pending_revoke_locked,
        locked: summary.pending_revoke_locked || !summary.auto_auth_allowed,
        lock_reason: summary.lock_reason,
        credentials_exposed_to_webview: false,
        message: "Native auth sheet evaluated strictly in Rust memory with zero WebView credential exposure".to_string(),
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

    pub fn submit(
        &self,
        req: &QuickDraftSubmissionRequest,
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

        let scope_fp = match req.issuer_fingerprint.as_deref() {
            Some(fp) if !fp.trim().is_empty() => validate_issuer_fingerprint(fp)?,
            _ => "0000000000000000000000000000000000000000000000000000000000000000".to_string(),
        };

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
                format!(
                    "Quick draft body_text exceeds {} bytes safety cap",
                    MAX_QUICK_DRAFT_BYTES
                ),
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
                "INVALID_IPC_PATH",
                "expected rejection for '{}'",
                bad
            );
        }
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
        assert_eq!(
            resp.headers.get("content-type").map(String::as_str),
            Some("image/png")
        );
        assert_eq!(
            resp.headers.get("x-safe-header").map(String::as_str),
            Some("keep-me")
        );
        assert!(!resp.headers.contains_key("set-cookie"));
        assert!(!resp.headers.contains_key("x-opcorbit-session-token"));

        let decoded = base64_decode(&resp.body_base64).expect("decode png");
        assert_eq!(decoded, png_bytes);
        server.join().expect("join server");
    }

    #[test]
    fn test_ipc_sse_supports_post_with_json_body_idempotent_close_and_bulk_revoke_disconnect() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let (req_tx, req_rx) = mpsc::channel::<String>();

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).expect("read");
            req_tx
                .send(String::from_utf8_lossy(&buf[..n]).to_string())
                .expect("send req");

            let chunk1 = "event: delta\ndata: {\"text\":\"hello\"}\n\n";
            let chunk2 = "event: done\ndata: {\"ok\":true}\n\n";
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nSet-Cookie: leak=no\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(format!("{:x}\r\n{}\r\n", chunk1.len(), chunk1).as_bytes());
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(20));
            let _ = stream.write_all(format!("{:x}\r\n{}\r\n0\r\n\r\n", chunk2.len(), chunk2).as_bytes());
            let _ = stream.flush();
        });

        let creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_sse_secret_00000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let registry = Arc::new(SseStreamRegistry::new());
        let (ev_tx, ev_rx) = mpsc::channel::<DesktopSseChannelEvent>();

        let mut headers = BTreeMap::new();
        headers.insert("Content-Type".to_string(), "application/json".to_string());
        headers.insert("Authorization".to_string(), "Bearer FORGED".to_string());

        let opened = registry
            .open_sse_stream_with_emitter(
                &creds,
                &DesktopApiSseOpenRequest {
                    method: "POST".to_string(),
                    path: "/api/plane1/turns".to_string(),
                    headers,
                    body: Some(r#"{"botId":"bot_cos","prompt":"hello"}"#.to_string()),
                    body_base64: None,
                },
                move |event| {
                    let _ = ev_tx.send(event);
                    Ok(())
                },
            )
            .expect("open POST SSE");

        assert_eq!(opened.status, 200);
        assert!(opened.stream_id.starts_with("sse_"));
        assert!(!opened.headers.contains_key("set-cookie"));
        assert_eq!(
            opened.headers.get("content-type").map(String::as_str),
            Some("text/event-stream")
        );

        let wire = req_rx.recv_timeout(Duration::from_secs(2)).expect("wire");
        assert!(wire.starts_with("POST /api/plane1/turns HTTP/1.1"));
        assert!(wire.contains(r#"{"botId":"bot_cos","prompt":"hello"}"#));
        assert!(wire.contains("x-opcorbit-session-token: p1tok_sse_secret_00000000000000000000"));
        assert!(!wire.contains("FORGED"));

        let mut collected = String::new();
        let mut saw_end = false;
        for _ in 0..10 {
            match ev_rx.recv_timeout(Duration::from_secs(2)).expect("event") {
                DesktopSseChannelEvent::Chunk { data_base64, .. } => {
                    let bytes = base64_decode(&data_base64).expect("decode");
                    collected.push_str(&String::from_utf8(bytes).expect("utf8"));
                }
                DesktopSseChannelEvent::End { reason, .. } => {
                    assert_eq!(reason, "eof");
                    saw_end = true;
                    break;
                }
                DesktopSseChannelEvent::Error { message, .. } => {
                    panic!("Unexpected SSE error: {}", message);
                }
            }
        }
        assert!(saw_end);
        assert!(collected.contains("event: delta"));
        assert!(collected.contains("event: done"));

        // Idempotent close on already-ended stream succeeds cleanly
        let c1 = registry.close_stream(&opened.stream_id).expect("close 1");
        let c2 = registry.close_stream(&opened.stream_id).expect("close 2");
        assert!(c1.closed && c2.closed && c2.already_closed);
        server.join().expect("join");
    }

    #[test]
    fn test_ipc_sse_active_close_and_bulk_revoke_disconnect_unblock_streaming_socket() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let stop_server = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_server);

        let server = thread::spawn(move || {
            let mut workers = Vec::new();
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let stop_worker = Arc::clone(&stop_clone);
                    workers.push(thread::spawn(move || {
                        let mut buf = [0u8; 2048];
                        let _ = stream.read(&mut buf);
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"ready\":true}\n\n";
                        let _ = stream.write_all(head.as_bytes());
                        let _ = stream.flush();
                        while !stop_worker.load(Ordering::SeqCst) {
                            thread::sleep(Duration::from_millis(20));
                        }
                    }));
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let creds = ActiveRuntimeCredentials {
            api_base_url: format!("http://127.0.0.1:{}", port),
            session_token: "p1tok_sse_cancel_00000000000000000000".to_string(),
            bearer_assertion: None,
        };
        let registry = Arc::new(SseStreamRegistry::new());
        let (ev_tx1, ev_rx1) = mpsc::channel::<DesktopSseChannelEvent>();
        let (ev_tx2, ev_rx2) = mpsc::channel::<DesktopSseChannelEvent>();

        let s1 = registry
            .open_sse_stream_with_emitter(
                &creds,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                },
                move |ev| {
                    let _ = ev_tx1.send(ev);
                    Ok(())
                },
            )
            .expect("open s1");
        let s2 = registry
            .open_sse_stream_with_emitter(
                &creds,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                },
                move |ev| {
                    let _ = ev_tx2.send(ev);
                    Ok(())
                },
            )
            .expect("open s2");

        assert_ne!(s1.stream_id, s2.stream_id);
        assert_eq!(registry.active_count(), 2);
        // Active close on s1
        let close_s1 = registry.close_stream(&s1.stream_id).expect("close s1");
        assert!(close_s1.closed && !close_s1.already_closed);
        assert_eq!(registry.active_count(), 1);

        // Bulk disconnect on revoke closes remaining s2
        let disconnected = registry.close_all_streams();
        assert_eq!(disconnected, 1);
        assert_eq!(registry.active_count(), 0);

        // Both streams observe cancellation end cleanly
        for rx in [ev_rx1, ev_rx2] {
            let mut ended = false;
            for _ in 0..10 {
                if let Ok(DesktopSseChannelEvent::End { reason, .. }) =
                    rx.recv_timeout(Duration::from_secs(2))
                {
                    assert_eq!(reason, "cancelled");
                    ended = true;
                    break;
                }
            }
            assert!(ended, "cancelled SSE stream should emit End event");
        }

        stop_server.store(true, Ordering::SeqCst);
        server.join().expect("join server");
    }

    #[test]
    fn test_quick_draft_validation_idempotency_and_native_auth_sheet_fail_closed() {
        let store = QuickDraftStore::new();
        let r1 = store
            .submit(&QuickDraftSubmissionRequest {
                draft_client_id: "draft_001".to_string(),
                body_text: "记一条待办草稿\n第二行".to_string(),
                issuer_fingerprint: None,
            })
            .expect("submit 1");
        assert!(r1.accepted && !r1.duplicate && r1.tasks_delta == 0);

        let r2 = store
            .submit(&QuickDraftSubmissionRequest {
                draft_client_id: "draft_001".to_string(),
                body_text: "记一条待办草稿\n第二行".to_string(),
                issuer_fingerprint: None,
            })
            .expect("duplicate idempotent");
        assert!(r2.accepted && r2.duplicate && r2.sha256 == r1.sha256);

        assert_eq!(
            store
                .submit(&QuickDraftSubmissionRequest {
                    draft_client_id: "draft_001".to_string(),
                    body_text: "冲突内容".to_string(),
                    issuer_fingerprint: None,
                })
                .unwrap_err()
                .code,
            "DRAFT_IDEMPOTENCY_CONFLICT"
        );
        assert_eq!(
            store
                .submit(&QuickDraftSubmissionRequest {
                    draft_client_id: "draft_ctl".to_string(),
                    body_text: "bad\x07bell".to_string(),
                    issuer_fingerprint: None,
                })
                .unwrap_err()
                .code,
            "INVALID_QUICK_DRAFT_CONTROL_CHAR"
        );

        let tmp = TempDir::new().expect("tempdir");
        let auth_store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-auth-sheet");
        auth_store
            .begin_revoke_persist_lock(&fp, "tenant_a", "owner_a", 2, "revoke", 1, 100)
            .expect("lock");
        assert_eq!(
            evaluate_native_auth_sheet(
                &auth_store,
                &NativeAuthSheetRequest {
                    issuer_fingerprint: fp.clone(),
                    mode: Some("sign_in".to_string()),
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
            },
        )
        .expect("reauth mode allowed");
        assert_eq!(reauth.sheet_state, "native_reauth_required");
        assert!(!reauth.credentials_exposed_to_webview);
    }
}
