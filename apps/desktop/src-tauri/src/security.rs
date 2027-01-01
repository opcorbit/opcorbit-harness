use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

#[cfg(target_os = "macos")]
use std::os::unix::fs::OpenOptionsExt;

#[cfg(target_os = "macos")]
const MACOS_O_NOFOLLOW: i32 = 0x0100;

pub const APP_IDENTIFIER: &str = "com.opcorbit.harness.desktop";
pub const MAIN_CAPABILITY_ID: &str = "opcorbit-minimal-main";
pub const QUICK_CAPTURE_CAPABILITY_ID: &str = "opcorbit-quick-capture";
pub const ALLOWED_WINDOWS: &[&str] = &["main", "quick-capture"];
pub const MAIN_WINDOW_ALLOWED_COMMANDS: &[&str] = &[
    "save_verified_artifact",
    "reopen_and_verify_artifact",
    "inspect_capabilities",
    "get_desktop_session_state",
    "desktop_api_fetch",
    "desktop_api_sse_open",
    "desktop_api_sse_close",
    "confirm_human_action",
    "open_native_auth_sheet",
    "desktop_runtime_hygiene",
    "desktop_updater_action",
    "desktop_speech_action",
];
pub const QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS: &[&str] = &[
    "submit_quick_draft",
    "hide_quick_capture",
];
pub const ALLOWED_COMMANDS: &[&str] = &[
    "save_verified_artifact",
    "reopen_and_verify_artifact",
    "inspect_capabilities",
    "get_desktop_session_state",
    "desktop_api_fetch",
    "desktop_api_sse_open",
    "desktop_api_sse_close",
    "confirm_human_action",
    "open_native_auth_sheet",
    "desktop_runtime_hygiene",
    "desktop_updater_action",
    "desktop_speech_action",
    "submit_quick_draft",
    "hide_quick_capture",
];
pub const ALLOWED_EXTENSIONS: &[&str] = &["md", "txt", "json", "html", "csv"];
pub const BINDINGS_SUBDIR: &str = ".f04-bindings";
pub const BINDING_SCHEMA_VERSION: u32 = 1;
pub const DECLARED_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:*; object-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecurityError {
    pub code: String,
    pub message: String,
}

impl SecurityError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactBindingMetadata {
    pub schema_version: u32,
    pub filename: String,
    pub artifact_id: String,
    pub release_id: String,
    pub original_release_epoch: u64,
    pub server_release_receipt_id: String,
    pub sha256: String,
    pub byte_length: usize,
    pub bound_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedArtifactReceipt {
    pub filename: String,
    pub absolute_path: String,
    pub sandbox_dir: String,
    pub binding_path: String,
    pub artifact_id: String,
    pub release_id: String,
    pub original_release_epoch: u64,
    pub server_release_receipt_id: String,
    pub bound_origin: Option<String>,
    pub sha256: String,
    pub byte_length: usize,
    pub byte_exact_write_verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifiedReopenReceipt {
    pub filename: String,
    pub absolute_path: String,
    pub artifact_id: String,
    pub release_id: String,
    pub original_release_epoch: u64,
    pub current_release_epoch: u64,
    pub server_release_receipt_id: String,
    pub bound_origin: Option<String>,
    pub content: String,
    pub sha256: String,
    pub expected_sha256: String,
    pub byte_length: usize,
    pub byte_exact_match: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockedCapabilityItem {
    pub capability: String,
    pub status: String,
    pub rationale: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowCommandMatrixEntry {
    pub window: String,
    pub capability_id: String,
    pub allowed_commands: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapabilityAuditReport {
    pub app_identifier: String,
    pub capability_id: String,
    pub capability_ids: Vec<String>,
    pub caller_window: String,
    pub caller_origin: String,
    pub allowed_windows: Vec<String>,
    pub allowed_commands: Vec<String>,
    pub window_command_matrix: Vec<WindowCommandMatrixEntry>,
    pub blocked_capabilities: Vec<BlockedCapabilityItem>,
    pub sandbox_exports_dir: String,
    pub csp_policy: String,
    pub symlink_protection: bool,
    pub path_traversal_protection: bool,
    pub stale_draft_epoch_gate: bool,
    pub arbitrary_shell_blocked: bool,
    pub unrestricted_fs_blocked: bool,
}

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn validate_sha256_hex(digest: &str) -> Result<String, SecurityError> {
    let normalized = digest.trim();
    if normalized.len() != 64
        || !normalized
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(SecurityError::new(
            "INVALID_DIGEST_FORMAT",
            "expected_sha256 must be a lowercase 64-char SHA-256 hex digest",
        ));
    }
    Ok(normalized.to_string())
}

pub fn validate_artifact_id(artifact_id: &str) -> Result<String, SecurityError> {
    let trimmed = artifact_id.trim();
    if trimmed.len() < 6
        || trimmed.len() > 128
        || !trimmed.starts_with("art_")
        || !trimmed
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "INVALID_ARTIFACT_ID",
            "artifact_id must match ^art_[a-z0-9_-]+$ (6..=128 chars)",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_release_id(release_id: &str) -> Result<String, SecurityError> {
    let trimmed = release_id.trim();
    if trimmed.len() < 6
        || trimmed.len() > 128
        || !trimmed.starts_with("rel_")
        || !trimmed
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "INVALID_RELEASE_ID",
            "release_id must match ^rel_[a-z0-9_-]+$ (6..=128 chars)",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_server_receipt_id(receipt_id: &str) -> Result<String, SecurityError> {
    let trimmed = receipt_id.trim();
    if trimmed.len() < 6
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "INVALID_RECEIPT_ID",
            "server_release_receipt_id must be 6..=128 safe ASCII characters",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_epoch(epoch: u64, field_name: &str) -> Result<u64, SecurityError> {
    if epoch == 0 {
        return Err(SecurityError::new(
            "INVALID_EPOCH",
            format!("{} must be a positive integer (>= 1)", field_name),
        ));
    }
    Ok(epoch)
}

pub fn format_canonical_http_origin(host: &str, port: u16) -> String {
    if port == 80 {
        format!("http://{}", host)
    } else {
        format!("http://{}:{}", host, port)
    }
}

pub fn parse_loopback_http_origin(raw: &str) -> Result<(String, u16), SecurityError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(SecurityError::new(
            "INVALID_BOUND_ORIGIN",
            "Origin must be a valid loopback HTTP origin without whitespace or control characters",
        ));
    }

    let without_slash = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if without_slash.len() < 7 || !without_slash[..7].eq_ignore_ascii_case("http://") {
        return Err(SecurityError::new(
            "INVALID_BOUND_ORIGIN",
            "Origin must use strict loopback http://127.0.0.1[:<port>] or http://localhost[:<port>]",
        ));
    }

    let authority = &without_slash[7..];
    if authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
    {
        return Err(SecurityError::new(
            "INVALID_BOUND_ORIGIN",
            "Origin must not contain credentials, path segments, query, or fragment",
        ));
    }

    let (host_raw, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };

    let host = if host_raw == "127.0.0.1" {
        "127.0.0.1".to_string()
    } else if host_raw.eq_ignore_ascii_case("localhost") {
        "localhost".to_string()
    } else {
        return Err(SecurityError::new(
            "INVALID_BOUND_ORIGIN",
            format!(
                "Host '{}' is outside F05 loopback-only boundary (127.0.0.1 or localhost)",
                host_raw
            ),
        ));
    };

    let port = match port_opt {
        None => 80u16,
        Some(port_str) => {
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return Err(SecurityError::new(
                    "INVALID_BOUND_ORIGIN",
                    format!("Invalid loopback port '{}'", port_str),
                ));
            }
            let parsed: u16 = port_str.parse().map_err(|_| {
                SecurityError::new(
                    "INVALID_BOUND_ORIGIN",
                    format!("Loopback port '{}' is out of u16 range", port_str),
                )
            })?;
            if parsed == 0 {
                return Err(SecurityError::new(
                    "INVALID_BOUND_ORIGIN",
                    "Loopback origin port must be >= 1",
                ));
            }
            parsed
        }
    };

    Ok((host, port))
}

pub fn validate_bound_origin(bound_origin: Option<&str>) -> Result<Option<String>, SecurityError> {
    let Some(raw) = bound_origin else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let (host, port) = parse_loopback_http_origin(trimmed)?;
    Ok(Some(format_canonical_http_origin(&host, port)))
}

pub fn validate_window_label(label: &str) -> Result<(), SecurityError> {
    if ALLOWED_WINDOWS.contains(&label) {
        Ok(())
    } else {
        Err(SecurityError::new(
            "UNAUTHORIZED_WINDOW",
            format!(
                "Window '{}' is not in F05 minimal allowlist ({:?})",
                label, ALLOWED_WINDOWS
            ),
        ))
    }
}

fn matches_origin_boundary(url: &str, expected_lower_origin: &str) -> bool {
    let len = expected_lower_origin.len();
    if url.len() < len || !url.is_char_boundary(len) {
        return false;
    }
    if !url[..len].eq_ignore_ascii_case(expected_lower_origin) {
        return false;
    }
    let rest = &url[len..];
    rest.is_empty()
        || rest.starts_with('/')
        || rest.starts_with('?')
        || rest.starts_with('#')
}

pub fn validate_origin_url(url: &str, allow_dev_loopback: bool) -> Result<(), SecurityError> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(SecurityError::new(
            "UNAUTHORIZED_ORIGIN",
            format!(
                "Origin '{}' is outside F05 trusted desktop origin boundary",
                trimmed
            ),
        ));
    }

    let is_tauri_origin = matches_origin_boundary(trimmed, "tauri://localhost")
        || matches_origin_boundary(trimmed, "http://tauri.localhost")
        || matches_origin_boundary(trimmed, "http://tauri.localhost:80")
        || matches_origin_boundary(trimmed, "https://tauri.localhost")
        || matches_origin_boundary(trimmed, "https://tauri.localhost:443");

    let is_dev_origin = allow_dev_loopback
        && (matches_origin_boundary(trimmed, "http://127.0.0.1:1420")
            || matches_origin_boundary(trimmed, "http://localhost:1420"));

    if is_tauri_origin || is_dev_origin {
        Ok(())
    } else {
        Err(SecurityError::new(
            "UNAUTHORIZED_ORIGIN",
            format!(
                "Origin '{}' is outside F05 trusted desktop origin boundary",
                trimmed
            ),
        ))
    }
}

pub fn validate_caller_context(
    label: &str,
    url: &str,
    allow_dev_loopback: bool,
) -> Result<(String, String), SecurityError> {
    validate_window_label(label)?;
    validate_origin_url(url, allow_dev_loopback)?;
    Ok((label.to_string(), url.trim().to_string()))
}

pub fn allowed_commands_for_window(label: &str) -> Result<&'static [&'static str], SecurityError> {
    match label {
        "main" => Ok(MAIN_WINDOW_ALLOWED_COMMANDS),
        "quick-capture" => Ok(QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS),
        _ => Err(SecurityError::new(
            "UNAUTHORIZED_WINDOW",
            format!(
                "Window '{}' is not in F05/ADR-5 minimal allowlist ({:?})",
                label, ALLOWED_WINDOWS
            ),
        )),
    }
}

pub fn validate_command_allowed(command_name: &str) -> Result<(), SecurityError> {
    if ALLOWED_COMMANDS.contains(&command_name) {
        Ok(())
    } else {
        Err(SecurityError::new(
            "UNAUTHORIZED_COMMAND",
            format!(
                "Command '{}' is rejected by F05/ADR-5 minimal command allowlist",
                command_name
            ),
        ))
    }
}

/// 2D Window-Command Authorization Matrix (ADR-5 / §3.4 / W4 PR-a):
/// Enforces exact `(window.label, origin, command_name)` triple on every `#[tauri::command]`.
/// - `main`: strictly the 10 main-window commands
/// - `quick-capture`: strictly `submit_quick_draft` and `hide_quick_capture`
/// - Rejects cross-window privilege escalation (`UNAUTHORIZED_WINDOW_COMMAND`), unknown commands
///   (`UNAUTHORIZED_COMMAND`), unlisted windows (`UNAUTHORIZED_WINDOW`), and untrusted origins (`UNAUTHORIZED_ORIGIN`).
pub fn validate_caller_context_for_command(
    label: &str,
    url: &str,
    command_name: &str,
    allow_dev_loopback: bool,
) -> Result<(String, String), SecurityError> {
    validate_window_label(label)?;
    validate_origin_url(url, allow_dev_loopback)?;
    validate_command_allowed(command_name)?;
    let window_cmds = allowed_commands_for_window(label)?;
    if !window_cmds.contains(&command_name) {
        return Err(SecurityError::new(
            "UNAUTHORIZED_WINDOW_COMMAND",
            format!(
                "Window '{}' is forbidden from invoking command '{}' under ADR-5 2D authorization matrix",
                label, command_name
            ),
        ));
    }
    Ok((label.to_string(), url.trim().to_string()))
}

pub fn validate_safe_filename(filename: &str) -> Result<String, SecurityError> {
    if filename.is_empty() || filename.len() > 128 {
        return Err(SecurityError::new(
            "INVALID_FILENAME",
            "Filename must be 1..=128 characters",
        ));
    }

    if filename.contains('\0') || filename.chars().any(|c| c.is_control()) {
        return Err(SecurityError::new(
            "PATH_TRAVERSAL_REJECTED",
            "Control characters and NUL bytes are forbidden in filenames",
        ));
    }

    if filename.contains("..")
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains(':')
        || filename.starts_with('.')
    {
        return Err(SecurityError::new(
            "PATH_TRAVERSAL_REJECTED",
            format!(
                "Path traversal, directory separator, or hidden filename rejected: '{}'",
                filename
            ),
        ));
    }

    let path = Path::new(filename);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                format!("Filename must resolve to a single normal path segment: '{}'", filename),
            ));
        }
    }

    if !filename
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(SecurityError::new(
            "INVALID_FILENAME",
            "Filename may only contain ASCII letters, digits, '.', '_', and '-'",
        ));
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_EXTENSIONS.contains(&ext.as_str()) {
        return Err(SecurityError::new(
            "INVALID_FILENAME",
            format!(
                "Unsupported deliverable extension '.{}'; allowed: {:?}",
                ext, ALLOWED_EXTENSIONS
            ),
        ));
    }

    Ok(filename.to_string())
}

fn ensure_safe_exports_dir(exports_dir: &Path) -> Result<PathBuf, SecurityError> {
    if let Ok(meta) = fs::symlink_metadata(exports_dir) {
        if meta.file_type().is_symlink() {
            return Err(SecurityError::new(
                "SYMLINK_REJECTED",
                "Exports sandbox directory cannot be a symlink",
            ));
        }
        if !meta.file_type().is_dir() {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                "Exports sandbox path is not a regular directory",
            ));
        }
    } else {
        fs::create_dir_all(exports_dir).map_err(|err| {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to create sandbox exports directory: {}", err),
            )
        })?;
    }

    let meta = fs::symlink_metadata(exports_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to stat sandbox exports directory: {}", err),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(SecurityError::new(
            "SYMLINK_REJECTED",
            "Sandbox exports directory failed symlink/directory integrity verification",
        ));
    }

    fs::canonicalize(exports_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to canonicalize sandbox exports directory: {}", err),
        )
    })
}

fn ensure_target_safe(canonical_dir: &Path, safe_name: &str) -> Result<PathBuf, SecurityError> {
    let target = canonical_dir.join(safe_name);

    if let Ok(meta) = fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err(SecurityError::new(
                "SYMLINK_REJECTED",
                format!("Symlink target rejected inside exports sandbox: '{}'", safe_name),
            ));
        }
        if !meta.file_type().is_file() {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                format!("Non-regular file target rejected: '{}'", safe_name),
            ));
        }
    }

    let parent = target.parent().ok_or_else(|| {
        SecurityError::new(
            "PATH_TRAVERSAL_REJECTED",
            "Resolved artifact target has no valid parent directory",
        )
    })?;
    let canonical_parent = fs::canonicalize(parent).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to canonicalize target parent: {}", err),
        )
    })?;
    if canonical_parent != canonical_dir {
        return Err(SecurityError::new(
            "PATH_TRAVERSAL_REJECTED",
            "Resolved target escaped sandbox exports directory",
        ));
    }

    Ok(target)
}

fn ensure_safe_bindings_dir(canonical_exports_dir: &Path) -> Result<PathBuf, SecurityError> {
    let bindings_dir = canonical_exports_dir.join(BINDINGS_SUBDIR);
    if let Ok(meta) = fs::symlink_metadata(&bindings_dir) {
        if meta.file_type().is_symlink() {
            return Err(SecurityError::new(
                "SYMLINK_REJECTED",
                "Bindings metadata directory cannot be a symlink",
            ));
        }
        if !meta.file_type().is_dir() {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                "Bindings metadata path is not a regular directory",
            ));
        }
    } else {
        fs::create_dir_all(&bindings_dir).map_err(|err| {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to create bindings metadata directory: {}", err),
            )
        })?;
    }

    let meta = fs::symlink_metadata(&bindings_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to stat bindings metadata directory: {}", err),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(SecurityError::new(
            "SYMLINK_REJECTED",
            "Bindings metadata directory failed symlink/directory verification",
        ));
    }

    let canonical_bindings = fs::canonicalize(&bindings_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to canonicalize bindings directory: {}", err),
        )
    })?;
    if canonical_bindings.parent() != Some(canonical_exports_dir) {
        return Err(SecurityError::new(
            "PATH_TRAVERSAL_REJECTED",
            "Bindings directory escaped sandbox exports directory",
        ));
    }
    Ok(canonical_bindings)
}

fn binding_filename(safe_name: &str) -> String {
    format!("{}.binding.json", safe_name)
}

fn read_verified_binding_in_dir(
    canonical_exports_dir: &Path,
    safe_name: &str,
) -> Result<ArtifactBindingMetadata, SecurityError> {
    let bindings_dir = canonical_exports_dir.join(BINDINGS_SUBDIR);
    let meta = match fs::symlink_metadata(&bindings_dir) {
        Ok(m) => m,
        Err(_) => {
            return Err(SecurityError::new(
                "BINDING_METADATA_MISSING",
                format!(
                    "Immutable artifact binding metadata missing for '{}'; refuse to trust unbound disk payload",
                    safe_name
                ),
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return Err(SecurityError::new(
            "SYMLINK_REJECTED",
            "Bindings metadata directory is a symlink or invalid type",
        ));
    }
    let canonical_bindings = fs::canonicalize(&bindings_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to canonicalize bindings directory: {}", err),
        )
    })?;
    if canonical_bindings.parent() != Some(canonical_exports_dir) {
        return Err(SecurityError::new(
            "PATH_TRAVERSAL_REJECTED",
            "Bindings directory escaped sandbox exports directory",
        ));
    }

    let bname = binding_filename(safe_name);
    let binding_target = ensure_target_safe(&canonical_bindings, &bname)?;
    if !binding_target.exists() {
        return Err(SecurityError::new(
            "BINDING_METADATA_MISSING",
            format!(
                "Immutable artifact binding metadata missing for '{}'; refuse to trust unbound disk payload",
                safe_name
            ),
        ));
    }

    let mut open_opts = OpenOptions::new();
    open_opts.read(true);
    #[cfg(target_os = "macos")]
    open_opts.custom_flags(MACOS_O_NOFOLLOW);

    let mut file = open_opts.open(&binding_target).map_err(|err| {
        if err.raw_os_error() == Some(62) {
            SecurityError::new(
                "SYMLINK_REJECTED",
                format!("Kernel O_NOFOLLOW rejected symlink binding file '{}'", bname),
            )
        } else {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to read binding metadata: {}", err),
            )
        }
    })?;

    let mut raw = Vec::new();
    file.read_to_end(&mut raw).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to read binding metadata bytes: {}", err),
        )
    })?;

    let parsed: ArtifactBindingMetadata = serde_json::from_slice(&raw).map_err(|err| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            format!("Failed to parse immutable artifact binding metadata: {}", err),
        )
    })?;

    if parsed.schema_version != BINDING_SCHEMA_VERSION || parsed.filename != safe_name {
        return Err(SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted artifact binding schema version or filename mismatch",
        ));
    }
    validate_artifact_id(&parsed.artifact_id).map_err(|_| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding contains invalid artifact_id",
        )
    })?;
    validate_release_id(&parsed.release_id).map_err(|_| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding contains invalid release_id",
        )
    })?;
    validate_server_receipt_id(&parsed.server_release_receipt_id).map_err(|_| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding contains invalid server_release_receipt_id",
        )
    })?;
    validate_epoch(parsed.original_release_epoch, "original_release_epoch").map_err(|_| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding contains invalid original_release_epoch",
        )
    })?;
    validate_sha256_hex(&parsed.sha256).map_err(|_| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding contains invalid sha256 digest",
        )
    })?;
    if parsed.byte_length == 0 {
        return Err(SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding byte_length must be positive",
        ));
    }
    validate_bound_origin(parsed.bound_origin.as_deref()).map_err(|_| {
        SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Persisted binding contains invalid bound_origin",
        )
    })?;

    Ok(parsed)
}

#[allow(clippy::too_many_arguments)]
pub fn save_verified_artifact_in_dir(
    exports_dir: &Path,
    filename: &str,
    content: &str,
    expected_sha256: &str,
    artifact_id: &str,
    release_id: &str,
    original_release_epoch: u64,
    server_release_receipt_id: &str,
    bound_origin: Option<&str>,
) -> Result<SavedArtifactReceipt, SecurityError> {
    let safe_name = validate_safe_filename(filename)?;
    let expected = validate_sha256_hex(expected_sha256)?;
    let valid_artifact_id = validate_artifact_id(artifact_id)?;
    let valid_release_id = validate_release_id(release_id)?;
    let valid_original_epoch = validate_epoch(original_release_epoch, "original_release_epoch")?;
    let valid_receipt_id = validate_server_receipt_id(server_release_receipt_id)?;
    let valid_origin = validate_bound_origin(bound_origin)?;

    let bytes = content.as_bytes();
    if bytes.is_empty() {
        return Err(SecurityError::new(
            "EMPTY_ARTIFACT",
            "Artifact payload cannot be empty",
        ));
    }
    let actual_sha256 = compute_sha256_hex(bytes);

    if actual_sha256 != expected {
        return Err(SecurityError::new(
            "DIGEST_MISMATCH",
            format!(
                "Pre-save SHA-256 mismatch: expected {}, got {}",
                expected, actual_sha256
            ),
        ));
    }

    let canonical_dir = ensure_safe_exports_dir(exports_dir)?;
    let target = ensure_target_safe(&canonical_dir, &safe_name)?;
    let canonical_bindings = ensure_safe_bindings_dir(&canonical_dir)?;
    let bname = binding_filename(&safe_name);
    let binding_target = ensure_target_safe(&canonical_bindings, &bname)?;

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create(true).truncate(true);
    #[cfg(target_os = "macos")]
    open_opts.custom_flags(MACOS_O_NOFOLLOW);

    let mut file = open_opts.open(&target).map_err(|err| {
        if err.raw_os_error() == Some(62) {
            // macOS ELOOP when O_NOFOLLOW hits a symlink
            SecurityError::new(
                "SYMLINK_REJECTED",
                format!("Kernel O_NOFOLLOW rejected symlink target '{}'", safe_name),
            )
        } else {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to open sandbox target for write: {}", err),
            )
        }
    })?;

    file.write_all(bytes).map_err(|err| {
        SecurityError::new("IO_ERROR", format!("Failed to write artifact bytes: {}", err))
    })?;
    file.sync_all().map_err(|err| {
        SecurityError::new("IO_ERROR", format!("Failed to sync artifact to disk: {}", err))
    })?;

    // Re-read immediately from disk to verify byte-exact write persistence.
    let persisted = fs::read(&target).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to read back persisted artifact: {}", err),
        )
    })?;
    let persisted_sha256 = compute_sha256_hex(&persisted);
    if persisted_sha256 != expected || persisted.len() != bytes.len() {
        return Err(SecurityError::new(
            "DIGEST_MISMATCH",
            "Post-write disk verification failed byte-exact SHA-256 check",
        ));
    }

    let binding = ArtifactBindingMetadata {
        schema_version: BINDING_SCHEMA_VERSION,
        filename: safe_name.clone(),
        artifact_id: valid_artifact_id.clone(),
        release_id: valid_release_id.clone(),
        original_release_epoch: valid_original_epoch,
        server_release_receipt_id: valid_receipt_id.clone(),
        sha256: persisted_sha256.clone(),
        byte_length: persisted.len(),
        bound_origin: valid_origin.clone(),
    };
    let binding_bytes = serde_json::to_vec_pretty(&binding).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to serialize artifact binding metadata: {}", err),
        )
    })?;

    let mut binding_open = OpenOptions::new();
    binding_open.write(true).create(true).truncate(true);
    #[cfg(target_os = "macos")]
    binding_open.custom_flags(MACOS_O_NOFOLLOW);

    let mut binding_file = binding_open.open(&binding_target).map_err(|err| {
        if err.raw_os_error() == Some(62) {
            SecurityError::new(
                "SYMLINK_REJECTED",
                format!("Kernel O_NOFOLLOW rejected symlink binding target '{}'", bname),
            )
        } else {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to open binding metadata for write: {}", err),
            )
        }
    })?;
    binding_file.write_all(&binding_bytes).map_err(|err| {
        SecurityError::new("IO_ERROR", format!("Failed to write binding metadata: {}", err))
    })?;
    binding_file.sync_all().map_err(|err| {
        SecurityError::new("IO_ERROR", format!("Failed to sync binding metadata: {}", err))
    })?;

    // Verify persisted binding can be read back identically.
    let readback_binding = read_verified_binding_in_dir(&canonical_dir, &safe_name)?;
    if readback_binding != binding {
        return Err(SecurityError::new(
            "BINDING_METADATA_CORRUPTED",
            "Post-write binding readback did not match written immutable metadata",
        ));
    }

    Ok(SavedArtifactReceipt {
        filename: safe_name,
        absolute_path: target.to_string_lossy().to_string(),
        sandbox_dir: canonical_dir.to_string_lossy().to_string(),
        binding_path: binding_target.to_string_lossy().to_string(),
        artifact_id: valid_artifact_id,
        release_id: valid_release_id,
        original_release_epoch: valid_original_epoch,
        server_release_receipt_id: valid_receipt_id,
        bound_origin: valid_origin,
        sha256: persisted_sha256,
        byte_length: persisted.len(),
        byte_exact_write_verified: true,
    })
}

/// F04 fail-closed reopen verifier:
/// Reads persisted immutable binding metadata (`artifact_id`, `original_release_epoch`, `sha256`)
/// from `.f04-bindings/<filename>.binding.json` instead of trusting caller-synthesized epochs.
pub fn reopen_and_verify_artifact_in_dir(
    exports_dir: &Path,
    filename: &str,
    current_release_epoch: u64,
    expected_artifact_id: Option<&str>,
    expected_sha256: Option<&str>,
) -> Result<VerifiedReopenReceipt, SecurityError> {
    let safe_name = validate_safe_filename(filename)?;
    let valid_current_epoch = validate_epoch(current_release_epoch, "current_release_epoch")?;
    let expected_id = match expected_artifact_id {
        Some(id) => Some(validate_artifact_id(id)?),
        None => None,
    };
    let expected_digest_override = match expected_sha256 {
        Some(d) => Some(validate_sha256_hex(d)?),
        None => None,
    };

    let canonical_dir = ensure_safe_exports_dir(exports_dir)?;
    let target = ensure_target_safe(&canonical_dir, &safe_name)?;

    // Read persisted immutable binding metadata BEFORE trusting or reading payload bytes.
    let binding = match read_verified_binding_in_dir(&canonical_dir, &safe_name) {
        Ok(b) => b,
        Err(err) => {
            if err.code == "BINDING_METADATA_MISSING" && !target.exists() {
                return Err(SecurityError::new(
                    "ARTIFACT_NOT_FOUND",
                    format!(
                        "Artifact '{}' does not exist in sandbox exports directory",
                        safe_name
                    ),
                ));
            }
            return Err(err);
        }
    };

    if let Some(ref exp_id) = expected_id {
        if binding.artifact_id != *exp_id {
            return Err(SecurityError::new(
                "BINDING_MISMATCH",
                format!(
                    "Persisted artifact_id '{}' does not match expected '{}'",
                    binding.artifact_id, exp_id
                ),
            ));
        }
    }

    // F04 hard gate: compare persisted original_release_epoch against authoritative current_release_epoch
    // BEFORE reading or returning disk payload (eliminates self-comparing synthetic epoch bypass).
    if binding.original_release_epoch < valid_current_epoch {
        return Err(SecurityError::new(
            "STALE_DRAFT_REJECTED",
            format!(
                "Stale or revoked artifact rejected: persisted original_release_epoch ({}) < current_release_epoch ({}) for artifact '{}'. Re-verify against the latest active release before opening.",
                binding.original_release_epoch, valid_current_epoch, binding.artifact_id
            ),
        ));
    }

    if !target.exists() {
        return Err(SecurityError::new(
            "ARTIFACT_NOT_FOUND",
            format!(
                "Artifact '{}' does not exist in sandbox exports directory",
                safe_name
            ),
        ));
    }

    let mut open_opts = OpenOptions::new();
    open_opts.read(true);
    #[cfg(target_os = "macos")]
    open_opts.custom_flags(MACOS_O_NOFOLLOW);

    let mut file = open_opts.open(&target).map_err(|err| {
        if err.raw_os_error() == Some(62) {
            SecurityError::new(
                "SYMLINK_REJECTED",
                format!("Kernel O_NOFOLLOW rejected symlink reopen '{}'", safe_name),
            )
        } else {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to reopen artifact from disk: {}", err),
            )
        }
    })?;

    let mut raw_bytes = Vec::new();
    file.read_to_end(&mut raw_bytes).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to read reopened artifact bytes: {}", err),
        )
    })?;

    let actual_sha256 = compute_sha256_hex(&raw_bytes);
    if actual_sha256 != binding.sha256 || raw_bytes.len() != binding.byte_length {
        return Err(SecurityError::new(
            "DIGEST_MISMATCH",
            format!(
                "Reopened file failed byte-for-byte SHA-256 verification against persisted binding: bound {}, disk has {}",
                binding.sha256, actual_sha256
            ),
        ));
    }

    if let Some(ref exp_sha) = expected_digest_override {
        if actual_sha256 != *exp_sha {
            return Err(SecurityError::new(
                "DIGEST_MISMATCH",
                format!(
                    "Reopened file failed SHA-256 verification against expected digest: expected {}, disk has {}",
                    exp_sha, actual_sha256
                ),
            ));
        }
    }

    let content = String::from_utf8(raw_bytes.clone()).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Artifact bytes are not valid UTF-8 text: {}", err),
        )
    })?;

    Ok(VerifiedReopenReceipt {
        filename: safe_name,
        absolute_path: target.to_string_lossy().to_string(),
        artifact_id: binding.artifact_id,
        release_id: binding.release_id,
        original_release_epoch: binding.original_release_epoch,
        current_release_epoch: valid_current_epoch,
        server_release_receipt_id: binding.server_release_receipt_id,
        bound_origin: binding.bound_origin,
        content,
        sha256: actual_sha256,
        expected_sha256: binding.sha256,
        byte_length: raw_bytes.len(),
        byte_exact_match: true,
    })
}

pub fn inspect_capabilities_manifest(
    exports_dir: &Path,
    caller_window: &str,
    caller_origin: &str,
    allow_dev_loopback: bool,
) -> Result<CapabilityAuditReport, SecurityError> {
    validate_caller_context_for_command(
        caller_window,
        caller_origin,
        "inspect_capabilities",
        allow_dev_loopback,
    )?;
    let canonical_dir = ensure_safe_exports_dir(exports_dir)?;
    let caller_allowed_commands = allowed_commands_for_window(caller_window)?;

    Ok(CapabilityAuditReport {
        app_identifier: APP_IDENTIFIER.to_string(),
        capability_id: MAIN_CAPABILITY_ID.to_string(),
        capability_ids: vec![
            MAIN_CAPABILITY_ID.to_string(),
            QUICK_CAPTURE_CAPABILITY_ID.to_string(),
        ],
        caller_window: caller_window.to_string(),
        caller_origin: caller_origin.to_string(),
        allowed_windows: ALLOWED_WINDOWS.iter().map(|s| (*s).to_string()).collect(),
        allowed_commands: caller_allowed_commands
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        window_command_matrix: vec![
            WindowCommandMatrixEntry {
                window: "main".to_string(),
                capability_id: MAIN_CAPABILITY_ID.to_string(),
                allowed_commands: MAIN_WINDOW_ALLOWED_COMMANDS
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
            },
            WindowCommandMatrixEntry {
                window: "quick-capture".to_string(),
                capability_id: QUICK_CAPTURE_CAPABILITY_ID.to_string(),
                allowed_commands: QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
            },
        ],
        blocked_capabilities: vec![
            BlockedCapabilityItem {
                capability: "shell:allow-execute".to_string(),
                status: "DENIED".to_string(),
                rationale: "未安装 tauri-plugin-shell，禁止渲染层执行任何宿主机命令或子进程".to_string(),
            },
            BlockedCapabilityItem {
                capability: "fs:allow-read-file (unrestricted)".to_string(),
                status: "DENIED".to_string(),
                rationale: "未安装 tauri-plugin-fs，仅允许通过自定义命令访问应用沙箱 exports 子目录".to_string(),
            },
            BlockedCapabilityItem {
                capability: "fs:allow-write-file (unrestricted)".to_string(),
                status: "DENIED".to_string(),
                rationale: "写盘前强校验 SHA-256、白名单文件名、禁止路径穿越与符号链接".to_string(),
            },
            BlockedCapabilityItem {
                capability: "window:cross-window-escalation".to_string(),
                status: "DENIED".to_string(),
                rationale: "二维窗口-命令鉴权矩阵：main 仅限 10 命令，quick-capture 仅限 submit_quick_draft/hide_quick_capture，拒绝跨窗越权与未授权窗口".to_string(),
            },
            BlockedCapabilityItem {
                capability: "remote-untrusted-origin".to_string(),
                status: "DENIED".to_string(),
                rationale: "严苛 CSP（child-src 'none' / frame-src 'none'）+ 运行时 origin 边界校验，拒绝外部未授信网页触发本地命令".to_string(),
            },
        ],
        sandbox_exports_dir: canonical_dir.to_string_lossy().to_string(),
        csp_policy: DECLARED_CSP.to_string(),
        symlink_protection: true,
        path_traversal_protection: true,
        stale_draft_epoch_gate: true,
        arbitrary_shell_blocked: true,
        unrestricted_fs_blocked: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    const TEST_ARTIFACT_ID: &str = "art_alpha_visible_001";
    const TEST_RELEASE_ID: &str = "rel_alpha_visible_001";
    const TEST_RECEIPT_ID: &str = "rcpt_test_0001";
    const TEST_ORIGIN: &str = "http://127.0.0.1:3000";

    #[test]
    fn test_save_and_reopen_byte_exact_sha256_match_with_persisted_binding() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "# 合成商机 A 品牌单页\n\n内部复核结论：无未核实报价与吞吐承诺。\n";
        let expected = compute_sha256_hex(content.as_bytes());

        let saved = save_verified_artifact_in_dir(
            &exports,
            "brand-onepager-opp-alpha-v2.md",
            content,
            &expected,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            2,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect("save should succeed");
        assert_eq!(saved.sha256, expected);
        assert_eq!(saved.byte_length, content.len());
        assert_eq!(saved.artifact_id, TEST_ARTIFACT_ID);
        assert_eq!(saved.release_id, TEST_RELEASE_ID);
        assert_eq!(saved.original_release_epoch, 2);
        assert_eq!(saved.server_release_receipt_id, TEST_RECEIPT_ID);
        assert_eq!(saved.bound_origin.as_deref(), Some(TEST_ORIGIN));
        assert!(saved.byte_exact_write_verified);
        assert!(Path::new(&saved.binding_path).exists());

        let reopened = reopen_and_verify_artifact_in_dir(
            &exports,
            "brand-onepager-opp-alpha-v2.md",
            2,
            Some(TEST_ARTIFACT_ID),
            Some(&expected),
        )
        .expect("reopen should succeed");
        assert!(reopened.byte_exact_match);
        assert_eq!(reopened.sha256, expected);
        assert_eq!(reopened.content, content);
        assert_eq!(reopened.artifact_id, TEST_ARTIFACT_ID);
        assert_eq!(reopened.release_id, TEST_RELEASE_ID);
        assert_eq!(reopened.original_release_epoch, 2);
        assert_eq!(reopened.current_release_epoch, 2);
        assert_eq!(reopened.server_release_receipt_id, TEST_RECEIPT_ID);
    }

    #[test]
    fn test_path_traversal_and_invalid_filenames_rejected() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "test";
        let sha = compute_sha256_hex(content.as_bytes());

        let traversal_cases = [
            "../etc/passwd",
            "..\\secret.txt",
            "/etc/hosts",
            "sub/nested.md",
            ".env",
            ".hidden.md",
            ".f04-bindings/evil.md",
            "a..b.md",
            "bad\0name.md",
            "C:secret.md",
        ];

        for bad in traversal_cases {
            let err = save_verified_artifact_in_dir(
                &exports,
                bad,
                content,
                &sha,
                TEST_ARTIFACT_ID,
                TEST_RELEASE_ID,
                1,
                TEST_RECEIPT_ID,
                Some(TEST_ORIGIN),
            )
            .expect_err(&format!("expected path traversal rejection for '{}'", bad));
            assert_eq!(
                err.code, "PATH_TRAVERSAL_REJECTED",
                "unexpected error for '{}': {:?}",
                bad, err
            );
        }

        let invalid_ext = save_verified_artifact_in_dir(
            &exports,
            "run.sh",
            content,
            &sha,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            1,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect_err("shell script extension must be rejected");
        assert_eq!(invalid_ext.code, "INVALID_FILENAME");
    }

    #[cfg(unix)]
    #[test]
    fn test_symlink_target_and_binding_rejected_on_save_and_reopen() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        fs::create_dir_all(&exports).expect("create exports");

        let outside_file = dir.path().join("outside-secret.md");
        fs::write(&outside_file, "SECRET_OUTSIDE_SANDBOX").expect("write outside");

        let link_path = exports.join("sneaky.md");
        symlink(&outside_file, &link_path).expect("create symlink");

        let content = "overwrite attempt";
        let sha = compute_sha256_hex(content.as_bytes());

        let save_err = save_verified_artifact_in_dir(
            &exports,
            "sneaky.md",
            content,
            &sha,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            1,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect_err("symlink save must be rejected");
        assert_eq!(save_err.code, "SYMLINK_REJECTED");
        assert_eq!(
            fs::read_to_string(&outside_file).expect("outside unchanged"),
            "SECRET_OUTSIDE_SANDBOX"
        );

        let outside_sha = compute_sha256_hex(b"SECRET_OUTSIDE_SANDBOX");
        let reopen_err = reopen_and_verify_artifact_in_dir(
            &exports,
            "sneaky.md",
            1,
            Some(TEST_ARTIFACT_ID),
            Some(&outside_sha),
        )
        .expect_err("symlink reopen must be rejected");
        assert_eq!(reopen_err.code, "SYMLINK_REJECTED");

        // Also test symlinked binding sidecar file rejection.
        let valid_content = "legit content";
        let valid_sha = compute_sha256_hex(valid_content.as_bytes());
        let saved = save_verified_artifact_in_dir(
            &exports,
            "legit.md",
            valid_content,
            &valid_sha,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            1,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect("legit save succeeds");
        fs::remove_file(&saved.binding_path).expect("remove original binding");
        symlink(&outside_file, &saved.binding_path).expect("symlink binding");
        let binding_symlink_err =
            reopen_and_verify_artifact_in_dir(&exports, "legit.md", 1, None, None)
                .expect_err("symlinked binding must be rejected");
        assert_eq!(binding_symlink_err.code, "SYMLINK_REJECTED");
    }

    #[test]
    fn test_same_bytes_revoked_original_epoch_rejected_using_persisted_binding() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "immutable approved bytes saved at epoch 1";
        let sha = compute_sha256_hex(content.as_bytes());

        // Saved while authoritative release epoch was 1.
        save_verified_artifact_in_dir(
            &exports,
            "draft-v1.md",
            content,
            &sha,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            1,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect("initial save succeeds");

        // After C01 revocation advances authoritative epoch to 2, disk bytes are identical
        // and caller cannot pass a forged artifact_epoch — Rust reads persisted original_release_epoch=1.
        let err = reopen_and_verify_artifact_in_dir(
            &exports,
            "draft-v1.md",
            2,
            Some(TEST_ARTIFACT_ID),
            Some(&sha),
        )
        .expect_err("same bytes with revoked original_release_epoch must be rejected");
        assert_eq!(err.code, "STALE_DRAFT_REJECTED");
        assert!(err
            .message
            .contains("persisted original_release_epoch (1) < current_release_epoch (2)"));
    }

    #[test]
    fn test_one_byte_tampered_file_on_disk_rejected_on_reopen() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "approved content v2";
        let sha = compute_sha256_hex(content.as_bytes());

        let saved = save_verified_artifact_in_dir(
            &exports,
            "approved-v2.md",
            content,
            &sha,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            2,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect("save succeeds");

        // Flip exactly 1 byte on disk (same length, 1 byte modified).
        let mut tampered = content.as_bytes().to_vec();
        tampered[0] = b'A'; // 'a' -> 'A' (1-byte tamper)
        fs::write(&saved.absolute_path, &tampered).expect("tamper 1 byte on disk");

        let err = reopen_and_verify_artifact_in_dir(&exports, "approved-v2.md", 2, None, None)
            .expect_err("1-byte tampered file must fail SHA-256 check against persisted binding");
        assert_eq!(err.code, "DIGEST_MISMATCH");
    }

    #[test]
    fn test_missing_or_corrupted_binding_metadata_fails_closed() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        fs::create_dir_all(&exports).expect("create exports");

        // Unbound file dropped directly into sandbox directory must fail closed.
        fs::write(exports.join("unbound.md"), "untracked payload").expect("write unbound");
        let missing_err =
            reopen_and_verify_artifact_in_dir(&exports, "unbound.md", 1, None, None)
                .expect_err("unbound file must fail closed");
        assert_eq!(missing_err.code, "BINDING_METADATA_MISSING");

        // Corrupted binding JSON must fail closed.
        let content = "bound payload";
        let sha = compute_sha256_hex(content.as_bytes());
        let saved = save_verified_artifact_in_dir(
            &exports,
            "corrupt.md",
            content,
            &sha,
            TEST_ARTIFACT_ID,
            TEST_RELEASE_ID,
            1,
            TEST_RECEIPT_ID,
            Some(TEST_ORIGIN),
        )
        .expect("save succeeds");
        fs::write(&saved.binding_path, "{broken-json").expect("corrupt binding");
        let corrupt_err =
            reopen_and_verify_artifact_in_dir(&exports, "corrupt.md", 1, None, None)
                .expect_err("corrupted binding must fail closed");
        assert_eq!(corrupt_err.code, "BINDING_METADATA_CORRUPTED");
    }

    #[test]
    fn test_invalid_provenance_ids_and_zero_epoch_rejected() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "payload";
        let sha = compute_sha256_hex(content.as_bytes());

        assert_eq!(
            save_verified_artifact_in_dir(
                &exports,
                "bad-id.md",
                content,
                &sha,
                "invalid_id",
                TEST_RELEASE_ID,
                1,
                TEST_RECEIPT_ID,
                None,
            )
            .unwrap_err()
            .code,
            "INVALID_ARTIFACT_ID"
        );
        assert_eq!(
            save_verified_artifact_in_dir(
                &exports,
                "bad-rel.md",
                content,
                &sha,
                TEST_ARTIFACT_ID,
                "bad_rel",
                1,
                TEST_RECEIPT_ID,
                None,
            )
            .unwrap_err()
            .code,
            "INVALID_RELEASE_ID"
        );
        assert_eq!(
            save_verified_artifact_in_dir(
                &exports,
                "zero-epoch.md",
                content,
                &sha,
                TEST_ARTIFACT_ID,
                TEST_RELEASE_ID,
                0,
                TEST_RECEIPT_ID,
                None,
            )
            .unwrap_err()
            .code,
            "INVALID_EPOCH"
        );
    }

    #[test]
    fn test_unauthorized_window_origin_and_command_refused() {
        assert!(validate_window_label("main").is_ok());
        assert_eq!(
            validate_window_label("popup-untrusted").unwrap_err().code,
            "UNAUTHORIZED_WINDOW"
        );

        assert!(validate_origin_url("tauri://localhost/index.html", false).is_ok());
        assert!(validate_origin_url("tauri://LOCALHOST/index.html", false).is_ok());
        assert!(validate_origin_url("tauri://localhost#f04-verify", false).is_ok());
        assert_eq!(
            validate_origin_url("tauri://localhost.evil.com/index.html", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_origin_url("tauri://localhost@evil.com/index.html", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_origin_url("https://evil.example.com", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_origin_url("http://127.0.0.1:1420", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert!(validate_origin_url("http://127.0.0.1:1420/", true).is_ok());
        assert!(validate_origin_url("http://LOCALHOST:1420/", true).is_ok());
        assert_eq!(
            validate_origin_url("http://localhost:14200/", true)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_origin_url("http://127.0.0.1:1420.evil.com/", true)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );

        assert_eq!(
            validate_bound_origin(Some("http://127.0.0.1")).expect("default port 80 bare"),
            Some("http://127.0.0.1".to_string())
        );
        assert_eq!(
            validate_bound_origin(Some("http://127.0.0.1:80")).expect("explicit port 80"),
            Some("http://127.0.0.1".to_string())
        );
        assert_eq!(
            validate_bound_origin(Some("http://LOCALHOST:80/")).expect("mixed-case localhost port 80"),
            Some("http://localhost".to_string())
        );
        assert_eq!(
            validate_bound_origin(Some("http://127.0.0.1:4312/")).expect("non-default port"),
            Some("http://127.0.0.1:4312".to_string())
        );
        assert_eq!(
            validate_bound_origin(Some("http://LOCALHOST:19630/")).expect("mixed-case localhost"),
            Some("http://localhost:19630".to_string())
        );
        assert_eq!(
            validate_bound_origin(Some("HTTP://127.0.0.1:19631/")).expect("uppercase http"),
            Some("http://127.0.0.1:19631".to_string())
        );
        for bad_bound in [
            "http://127.0.0.1.evil.com:3000",
            "http://127.0.0.1.evil.com",
            "http://localhost.evil.com:3000",
            "http://localhost.evil.com",
            "http://127.0.0.1@evil.com:3000",
            "http://127.0.0.1:",
            "https://evil.example.com",
            "https://127.0.0.1:3000",
            "http://127.0.0.1:0",
            "http://127.0.0.1:3000/extra",
            "http://[::1]:3000",
        ] {
            assert_eq!(
                validate_bound_origin(Some(bad_bound)).unwrap_err().code,
                "INVALID_BOUND_ORIGIN",
                "bound_origin should reject '{}'",
                bad_bound
            );
        }

        assert!(validate_command_allowed("save_verified_artifact").is_ok());
        assert_eq!(
            validate_command_allowed("shell_exec").unwrap_err().code,
            "UNAUTHORIZED_COMMAND"
        );
        assert_eq!(
            validate_command_allowed("fs_read_arbitrary")
                .unwrap_err()
                .code,
            "UNAUTHORIZED_COMMAND"
        );
    }

    #[test]
    fn test_f04_save_and_reopen_default_port_80_canonical_origin_parity() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "# F04 HTTP :80 canonical origin parity\n";
        let sha = compute_sha256_hex(content.as_bytes());

        let cases = [
            ("parity-bare-ip.md", "http://127.0.0.1", "http://127.0.0.1"),
            ("parity-port80-ip.md", "http://127.0.0.1:80", "http://127.0.0.1"),
            ("parity-port80-localhost.md", "http://LOCALHOST:80/", "http://localhost"),
            ("parity-port4312.md", "http://127.0.0.1:4312/", "http://127.0.0.1:4312"),
        ];

        for (filename, input_origin, expected_canonical) in cases {
            let saved = save_verified_artifact_in_dir(
                &exports,
                filename,
                content,
                &sha,
                TEST_ARTIFACT_ID,
                TEST_RELEASE_ID,
                2,
                TEST_RECEIPT_ID,
                Some(input_origin),
            )
            .expect("save should succeed for canonical loopback origin");
            assert_eq!(saved.bound_origin.as_deref(), Some(expected_canonical));

            let reopened = reopen_and_verify_artifact_in_dir(
                &exports,
                filename,
                2,
                Some(TEST_ARTIFACT_ID),
                Some(&sha),
            )
            .expect("reopen should preserve canonical bound_origin");
            assert_eq!(reopened.bound_origin.as_deref(), Some(expected_canonical));
        }
    }

    #[test]
    fn test_2d_window_command_matrix_and_cross_window_escalation_blocked() {
        assert_eq!(MAIN_WINDOW_ALLOWED_COMMANDS.len(), 12);
        assert_eq!(QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS.len(), 2);

        // All 12 main commands allowed from main on trusted release & debug origins
        for cmd in MAIN_WINDOW_ALLOWED_COMMANDS {
            assert!(
                validate_caller_context_for_command("main", "tauri://localhost/", cmd, false)
                    .is_ok(),
                "main should allow {}",
                cmd
            );
            assert!(
                validate_caller_context_for_command("main", "http://127.0.0.1:1420/", cmd, true)
                    .is_ok(),
                "main debug should allow {}",
                cmd
            );
            // Cross-window privilege escalation: quick-capture MUST NOT call ANY main command!
            assert_eq!(
                validate_caller_context_for_command(
                    "quick-capture",
                    "tauri://localhost/",
                    cmd,
                    false
                )
                .unwrap_err()
                .code,
                "UNAUTHORIZED_WINDOW_COMMAND",
                "quick-capture must be blocked from calling main command {}",
                cmd
            );
        }

        // All 2 quick-capture commands allowed from quick-capture
        for cmd in QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS {
            assert!(
                validate_caller_context_for_command(
                    "quick-capture",
                    "tauri://localhost/",
                    cmd,
                    false
                )
                .is_ok(),
                "quick-capture should allow {}",
                cmd
            );
            assert!(
                validate_caller_context_for_command(
                    "quick-capture",
                    "http://127.0.0.1:1420/",
                    cmd,
                    true
                )
                .is_ok(),
                "quick-capture debug should allow {}",
                cmd
            );
            // Cross-window escalation: main MUST NOT call quick-capture-only commands!
            assert_eq!(
                validate_caller_context_for_command("main", "tauri://localhost/", cmd, false)
                    .unwrap_err()
                    .code,
                "UNAUTHORIZED_WINDOW_COMMAND",
                "main must be blocked from calling quick-capture command {}",
                cmd
            );
        }

        // Untrusted origin rejected for BOTH main and quick-capture
        for win in ["main", "quick-capture"] {
            let valid_cmd = if win == "main" {
                "desktop_api_fetch"
            } else {
                "submit_quick_draft"
            };
            for bad_origin in [
                "https://evil.example.com/",
                "http://127.0.0.1:1420/", // rejected in release
                "tauri://localhost.evil.com/",
                "file:///etc/passwd",
            ] {
                assert_eq!(
                    validate_caller_context_for_command(win, bad_origin, valid_cmd, false)
                        .unwrap_err()
                        .code,
                    "UNAUTHORIZED_ORIGIN",
                    "window '{}' must reject origin '{}'",
                    win,
                    bad_origin
                );
            }
        }

        // Unknown / deprecated commands (including legacy get_plane1_bootstrap) rejected for all windows
        for unknown in [
            "get_plane1_bootstrap",
            "plugin:shell|execute",
            "eval_js",
            "unknown_cmd",
        ] {
            for win in ["main", "quick-capture"] {
                assert_eq!(
                    validate_caller_context_for_command(win, "tauri://localhost/", unknown, false)
                        .unwrap_err()
                        .code,
                    "UNAUTHORIZED_COMMAND"
                );
            }
        }

        // CapabilityAuditReport reflects dual capabilities and 2D matrix, and rejects quick-capture caller
        let tmp = TempDir::new().expect("tempdir");
        let report = inspect_capabilities_manifest(
            &tmp.path().join("exports"),
            "main",
            "tauri://localhost/",
            false,
        )
        .expect("inspect report");
        assert_eq!(report.capability_id, MAIN_CAPABILITY_ID);
        assert_eq!(
            report.capability_ids,
            vec![
                MAIN_CAPABILITY_ID.to_string(),
                QUICK_CAPTURE_CAPABILITY_ID.to_string()
            ]
        );
        assert_eq!(report.allowed_windows, vec!["main", "quick-capture"]);
        assert_eq!(report.allowed_commands.len(), 12);
        assert_eq!(report.window_command_matrix.len(), 2);
        assert_eq!(report.window_command_matrix[0].window, "main");
        assert_eq!(report.window_command_matrix[0].allowed_commands.len(), 12);
        assert_eq!(report.window_command_matrix[1].window, "quick-capture");
        assert_eq!(report.window_command_matrix[1].allowed_commands.len(), 2);

        assert_eq!(
            inspect_capabilities_manifest(
                &tmp.path().join("exports"),
                "quick-capture",
                "tauri://localhost/",
                false,
            )
            .unwrap_err()
            .code,
            "UNAUTHORIZED_WINDOW_COMMAND"
        );
    }

    #[test]
    fn test_capabilities_and_tauri_conf_enforce_f05_minimal_permissions() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let desktop_dir = manifest_dir.parent().expect("desktop dir");

        // 1. Validate physical dual capability manifests (disjoint windows, zero shell/fs/execute)
        let cap_specs = [
            ("capabilities/default.json", MAIN_CAPABILITY_ID, "main"),
            (
                "capabilities/quick-capture.json",
                QUICK_CAPTURE_CAPABILITY_ID,
                "quick-capture",
            ),
        ];
        for (rel_path, expected_id, expected_window) in cap_specs {
            let cap_raw = fs::read_to_string(manifest_dir.join(rel_path))
                .unwrap_or_else(|e| panic!("read {}: {}", rel_path, e));
            let cap_json: serde_json::Value =
                serde_json::from_str(&cap_raw).expect("parse cap json");
            assert_eq!(cap_json["identifier"].as_str(), Some(expected_id));

            let windows = cap_json["windows"].as_array().expect("windows array");
            assert_eq!(windows.len(), 1);
            assert_eq!(windows[0].as_str(), Some(expected_window));

            let perms = cap_json["permissions"]
                .as_array()
                .expect("permissions array");
            for perm in perms {
                let s = perm.as_str().unwrap_or_default();
                assert!(
                    !s.starts_with("shell:"),
                    "F05 violation in {}: shell permission found: {}",
                    rel_path,
                    s
                );
                assert!(
                    !s.starts_with("fs:"),
                    "F05 violation in {}: unrestricted fs permission found: {}",
                    rel_path,
                    s
                );
                assert!(
                    !s.contains("allow-execute"),
                    "F05 violation in {}: execute permission found: {}",
                    rel_path,
                    s
                );
            }
        }

        let conf_raw = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let conf_json: serde_json::Value = serde_json::from_str(&conf_raw).expect("parse conf");
        let registered_caps: Vec<&str> = conf_json["app"]["security"]["capabilities"]
            .as_array()
            .expect("security.capabilities array")
            .iter()
            .map(|v| v.as_str().expect("cap id"))
            .collect();
        assert_eq!(
            registered_caps,
            vec![MAIN_CAPABILITY_ID, QUICK_CAPTURE_CAPABILITY_ID],
            "tauri.conf.json must register both isolated capabilities"
        );

        let csp = conf_json["app"]["security"]["csp"]
            .as_str()
            .expect("strict non-null CSP required");
        assert_eq!(
            csp, DECLARED_CSP,
            "tauri.conf.json CSP must match DECLARED_CSP verbatim"
        );
        // D0-5 ADR-4 guard: child-src 'none' AND frame-src 'none' strictly unchanged in D0
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("object-src 'none'"));
        assert!(csp.contains("frame-src 'none'"));
        assert!(csp.contains("child-src 'none'"));
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(!csp.contains("opcorbit-card:"), "D0 must not open microcard protocol prematurely");
        assert!(!csp.contains("unsafe-eval"), "CSP must forbid unsafe-eval");
        assert!(!csp.contains("unsafe-inline"), "CSP must forbid unsafe-inline");

        // Byte-for-byte sync check with tauriBridge.ts and index.html (if CSP meta present)
        let bridge_raw = fs::read_to_string(desktop_dir.join("src/lib/tauriBridge.ts"))
            .expect("read tauriBridge.ts");
        assert!(
            bridge_raw.contains(DECLARED_CSP),
            "apps/desktop/src/lib/tauriBridge.ts CONVERGED_DESKTOP_CSP must match DECLARED_CSP byte-for-byte"
        );
        let index_html =
            fs::read_to_string(desktop_dir.join("index.html")).expect("read index.html");
        if index_html
            .to_ascii_lowercase()
            .contains("content-security-policy")
        {
            assert!(
                index_html.contains(DECLARED_CSP),
                "apps/desktop/index.html CSP meta must match DECLARED_CSP verbatim"
            );
        }
        // Strictly forbid bare '*' or non-loopback wildcards anywhere in CSP
        for directive in csp.split(';').map(str::trim).filter(|d| !d.is_empty()) {
            let mut parts = directive.split_whitespace();
            let name = parts.next().unwrap_or_default();
            for token in parts {
                if token.contains('*') {
                    assert!(
                        name == "connect-src"
                            && (token == "http://127.0.0.1:*" || token == "http://localhost:*"),
                        "CSP wildcard only allowed for loopback ephemeral port in connect-src, found {} -> {}",
                        name,
                        token
                    );
                }
            }
        }
        let private_lan_prefix = ["192", "168", ""].join(".");
        assert!(
            !csp.contains(&private_lan_prefix),
            "CSP must not hardcode plaintext LAN IPs"
        );

        let connect_src = csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("connect-src "))
            .expect("explicit connect-src required");
        assert!(
            !connect_src.contains("https:"),
            "connect-src must stay loopback-only without broad https: exfiltration channel"
        );
        for token in connect_src.split_whitespace().skip(1) {
            let allowed = token == "'self'"
                || token == "http://127.0.0.1:*"
                || token == "http://localhost:*";
            assert!(
                allowed,
                "connect-src must only permit strict loopback origins, found: {}",
                token
            );
        }

        // P1-11: Every icon listed in bundle.icon must exist, be non-empty, and cover all 5 required assets.
        let icons = conf_json["bundle"]["icon"]
            .as_array()
            .expect("bundle.icon array required");
        let icon_paths: Vec<&str> = icons
            .iter()
            .map(|v| v.as_str().expect("icon path string"))
            .collect();
        for required in [
            "icons/32x32.png",
            "icons/128x128.png",
            "icons/128x128@2x.png",
            "icons/icon.icns",
            "icons/icon.ico",
        ] {
            assert!(
                icon_paths.contains(&required),
                "bundle.icon missing required path: {}",
                required
            );
        }
        for rel in icon_paths {
            let full = manifest_dir.join(rel);
            assert!(full.exists(), "Icon file missing on disk: {}", full.display());
            let bytes = fs::read(&full).expect("read icon bytes");
            assert!(
                bytes.len() > 200,
                "Icon '{}' looks like a stub ({} bytes)",
                rel,
                bytes.len()
            );
            if rel.ends_with(".png") {
                assert_eq!(&bytes[0..8], &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
            } else if rel.ends_with(".icns") {
                assert_eq!(&bytes[0..4], b"icns");
            } else if rel.ends_with(".ico") {
                assert_eq!(&bytes[0..4], &[0x00, 0x00, 0x01, 0x00]);
            }
        }

        // W4 PR-a (E-W4A-01 / P0-01): `main` window MUST explicitly set `"acceptFirstMouse": true`
        let main_window = conf_json["app"]["windows"]
            .as_array()
            .expect("app.windows array")
            .iter()
            .find(|w| w["label"].as_str() == Some("main"))
            .expect("main window config required");
        assert_eq!(
            main_window["acceptFirstMouse"].as_bool(),
            Some(true),
            "tauri.conf.json main window must explicitly set acceptFirstMouse: true"
        );
    }

    /// PR-B-P1-01 + Bugbot #5114865409: Strips `//` comment lines and ONLY the single
    /// immediately following item/field annotated by `#[cfg(test)]` — terminating properly on
    /// balanced `{ ... }`, top-level `;`, OR top-level `,` for `#[cfg(test)]` struct/enum/literal
    /// fields so subsequent production fields and `impl` headers are NEVER skipped.
    fn strip_comments_and_tests(src: &str) -> String {
        fn is_item_declaration_start(line: &str) -> bool {
            let mut rest = line.trim_start();
            loop {
                if let Some(after) = rest.strip_prefix("pub(") {
                    if let Some(close_idx) = after.find(')') {
                        rest = after[close_idx + 1..].trim_start();
                        continue;
                    }
                }
                let mut matched = false;
                for prefix in ["pub ", "async ", "unsafe ", "const ", "default "] {
                    if let Some(after) = rest.strip_prefix(prefix) {
                        rest = after.trim_start();
                        matched = true;
                        break;
                    }
                }
                if !matched {
                    break;
                }
            }
            rest.starts_with("fn ")
                || rest.starts_with("mod ")
                || rest.starts_with("impl ")
                || rest.starts_with("impl<")
                || rest.starts_with("struct ")
                || rest.starts_with("enum ")
                || rest.starts_with("trait ")
                || rest.starts_with("union ")
                || rest.starts_with("type ")
                || rest.starts_with("const ")
                || rest.starts_with("static ")
                || rest.starts_with("use ")
                || rest.starts_with("extern ")
        }

        fn strip_inline_comment_outside_strings(line: &str) -> &str {
            let bytes = line.as_bytes();
            let mut in_str = false;
            let mut escape = false;
            let mut i = 0;
            while i < bytes.len() {
                let b = bytes[i];
                if escape {
                    escape = false;
                    i += 1;
                    continue;
                }
                if in_str {
                    if b == b'\\' {
                        escape = true;
                    } else if b == b'"' {
                        in_str = false;
                    }
                    i += 1;
                    continue;
                }
                if b == b'"' {
                    in_str = true;
                    i += 1;
                    continue;
                }
                if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    return &line[..i];
                }
                i += 1;
            }
            line
        }

        let mut out = String::with_capacity(src.len());
        let mut lines = src.lines().peekable();
        while let Some(line) = lines.next() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("//") {
                continue;
            }
            if trimmed == "#[cfg(test)]" {
                let mut brace_depth: i32 = 0;
                let mut paren_depth: i32 = 0;
                let mut bracket_depth: i32 = 0;
                let mut saw_open_brace = false;
                let mut is_item_decl: Option<bool> = None;

                while let Some(&peek_line) = lines.peek() {
                    let peek_trim = peek_line.trim();
                    if !saw_open_brace && is_item_decl == Some(false) && peek_trim.starts_with('}') {
                        // Last field inside struct/literal without trailing comma -> do not eat `}`!
                        break;
                    }
                    let item_line = lines.next().unwrap();
                    let code_part = strip_inline_comment_outside_strings(item_line);
                    let t = code_part.trim();
                    if t.is_empty() {
                        continue;
                    }
                    if !saw_open_brace && t.starts_with("#[") {
                        continue;
                    }
                    let decl = *is_item_decl.get_or_insert_with(|| is_item_declaration_start(t));

                    let mut in_str = false;
                    let mut escape = false;
                    let chars: Vec<char> = code_part.chars().collect();
                    let mut idx = 0;
                    while idx < chars.len() {
                        let ch = chars[idx];
                        if escape {
                            escape = false;
                            idx += 1;
                            continue;
                        }
                        if in_str {
                            if ch == '\\' {
                                escape = true;
                            } else if ch == '"' {
                                in_str = false;
                            }
                            idx += 1;
                            continue;
                        }
                        if ch == '"' {
                            in_str = true;
                            idx += 1;
                            continue;
                        }
                        // Skip char literals `'{'` / `'\n'` without confusing lifetimes `'a`
                        if ch == '\'' {
                            if idx + 2 < chars.len() && chars[idx + 1] != '\'' && chars[idx + 2] == '\''
                            {
                                idx += 3;
                                continue;
                            }
                            if idx + 3 < chars.len() && chars[idx + 1] == '\\' && chars[idx + 3] == '\''
                            {
                                idx += 4;
                                continue;
                            }
                        }
                        match ch {
                            '{' => {
                                brace_depth += 1;
                                saw_open_brace = true;
                            }
                            '}' => brace_depth -= 1,
                            '(' => paren_depth += 1,
                            ')' => paren_depth -= 1,
                            '[' => bracket_depth += 1,
                            ']' => bracket_depth -= 1,
                            _ => {}
                        }
                        idx += 1;
                    }

                    if saw_open_brace && brace_depth <= 0 {
                        break;
                    }
                    if !saw_open_brace
                        && brace_depth == 0
                        && paren_depth == 0
                        && bracket_depth == 0
                    {
                        if t.ends_with(';') || (!decl && t.ends_with(',')) {
                            break;
                        }
                    }
                }
                continue;
            }
            out.push_str(line);
            out.push('\n');
        }
        out
    }

    #[test]
    fn test_bugbot_5114865409_strip_comments_and_tests_preserves_following_fields_and_impls() {
        let synthetic = r#"
pub struct Demo {
    #[cfg(test)]
    test_hook: Option<fn(u32, u32)>,
    pub prod_field: String,
    #[cfg(test)]
    test_last_no_comma: usize
}

impl Default for Demo {
    fn default() -> Self {
        Self {
            #[cfg(test)]
            test_hook: None,
            prod_field: String::from("live"),
            #[cfg(test)]
            test_last_no_comma: 0,
        }
    }
}

impl Demo {
    #[cfg(test)]
    pub(crate) fn helper_with_where<F>(
        &self,
        cb: F,
    ) -> bool
    where
        F: Fn(u32, u32) -> bool,
    {
        cb(1, 2)
    }

    pub fn prod_after_test_fn(&self) -> &str {
        &self.prod_field
    }
}
"#;
        let stripped = strip_comments_and_tests(synthetic);
        assert!(!stripped.contains("test_hook"));
        assert!(!stripped.contains("test_last_no_comma"));
        assert!(!stripped.contains("helper_with_where"));
        assert!(
            stripped.contains("pub prod_field: String,"),
            "Immediately following production struct field MUST be preserved"
        );
        assert!(
            stripped.contains("impl Default for Demo {"),
            "Following impl Default header MUST be preserved"
        );
        assert!(
            stripped.contains("prod_field: String::from(\"live\"),"),
            "Following struct-literal production field MUST be preserved"
        );
        assert!(
            stripped.contains("pub fn prod_after_test_fn(&self) -> &str"),
            "Following production fn after multi-line where-clause #[cfg(test)] fn MUST be preserved"
        );

        // Also verify directly against real `plane1_runtime.rs` (lines 605-629)!
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let runtime_src = fs::read_to_string(manifest_dir.join("src/plane1_runtime.rs"))
            .expect("read plane1_runtime.rs");
        let runtime_stripped = strip_comments_and_tests(&runtime_src);
        assert!(
            !runtime_stripped.contains("managed_spawner"),
            "#[cfg(test)] managed_spawner field/init should be stripped"
        );
        assert!(
            runtime_stripped.contains("impl Default for Plane1RuntimeManager {"),
            "Bugbot #5114865409: impl Default for Plane1RuntimeManager MUST NOT be skipped!"
        );
        assert!(
            runtime_stripped.contains("impl Plane1RuntimeManager {"),
            "Bugbot #5114865409: impl Plane1RuntimeManager MUST NOT be skipped!"
        );
        assert!(
            runtime_stripped.contains("pub fn new() -> Self {"),
            "Bugbot #5114865409: Plane1RuntimeManager::new() MUST NOT be skipped!"
        );
    }

    #[test]
    fn test_e_w4a_01_and_e_w4a_07_static_guards_for_async_hygiene_zero_ub_and_zero_ps() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let lib_src = fs::read_to_string(manifest_dir.join("src/lib.rs")).expect("read lib.rs");
        let hygiene_src = fs::read_to_string(manifest_dir.join("src/runtime_hygiene.rs"))
            .expect("read runtime_hygiene.rs");
        let runtime_src = fs::read_to_string(manifest_dir.join("src/plane1_runtime.rs"))
            .expect("read plane1_runtime.rs");

        assert!(
            lib_src.contains("async fn desktop_runtime_hygiene("),
            "desktop_runtime_hygiene MUST be an async fn (P0-01)"
        );
        assert!(
            !lib_src.contains("fn desktop_runtime_hygiene(")
                || lib_src.contains("async fn desktop_runtime_hygiene("),
            "desktop_runtime_hygiene must not be synchronous"
        );
        let non_async_decl = "\nfn desktop_runtime_hygiene(";
        assert!(
            !lib_src.contains(non_async_decl),
            "desktop_runtime_hygiene must not be declared as sync fn"
        );

        let ps_bin = ["/bin/", "ps"].concat();
        let ps_cmd = ["Command::new(", "\"ps\""].concat();
        let ub_probe = ["acceptsFirstMouse:", " ptr::null"].concat();
        for (name, src) in [
            ("lib.rs", &lib_src),
            ("runtime_hygiene.rs", &hygiene_src),
            ("plane1_runtime.rs", &runtime_src),
        ] {
            let code_only = strip_comments_and_tests(src);
            if name == "lib.rs" {
                // PR-B-P1-01: Mechanically verify production coverage of lib.rs never contracts!
                for required_fn in [
                    "fn require_authenticated_session(",
                    "fn verify_session_generation_active(",
                    "fn execute_authorized_fetch(",
                    "async fn desktop_updater_action(",
                ] {
                    assert!(
                        code_only.contains(required_fn),
                        "PR-B-P1-01 regression: lib.rs production scan dropped '{}'",
                        required_fn
                    );
                }
            }
            if name == "plane1_runtime.rs" {
                assert!(
                    code_only.contains("impl Default for Plane1RuntimeManager {"),
                    "Bugbot #5114865409 regression: plane1_runtime.rs scan dropped impl Default"
                );
            }
            assert!(
                !code_only.contains(&ps_bin) && !code_only.contains(&ps_cmd),
                "{} must NEVER spawn /bin/ps or Command::new(\"ps\")",
                name
            );
            assert!(
                !code_only.contains(&ub_probe) && !code_only.contains("with_webview"),
                "{} must NEVER use with_webview or null-NSEvent acceptsFirstMouse UB probe (P0-01)",
                name
            );
        }

        // Capabilities files MUST remain strictly minimal (zero Gate 0 D0 relaxation)
        let default_cap: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(manifest_dir.join("capabilities/default.json")).expect("default cap"),
        )
        .expect("parse default cap");
        assert_eq!(default_cap["permissions"], serde_json::json!(["core:default"]));
        let qc_cap: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(manifest_dir.join("capabilities/quick-capture.json"))
                .expect("quick-capture cap"),
        )
        .expect("parse quick-capture cap");
        assert_eq!(
            qc_cap["permissions"],
            serde_json::json!(["core:window:allow-hide"])
        );
    }

    #[test]
    fn test_e_w4b_01_and_e_w4b_08_static_guards_for_verified_updater_and_zero_d0_relaxation() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cargo_toml =
            fs::read_to_string(manifest_dir.join("Cargo.toml")).expect("read Cargo.toml");
        let lib_src = fs::read_to_string(manifest_dir.join("src/lib.rs")).expect("read lib.rs");
        let updater_src = [
            "src/updater/mod.rs",
            "src/updater/manifest.rs",
            "src/updater/macos_security.rs",
            "src/updater/transport.rs",
            "src/updater/archive.rs",
            "src/updater/swap.rs",
        ]
        .iter()
        .map(|rel| {
            fs::read_to_string(manifest_dir.join(rel))
                .unwrap_or_else(|e| panic!("read {}: {}", rel, e))
        })
        .collect::<Vec<_>>()
        .join("\n");

        // Zero forbidden Tauri plugins in Cargo.toml
        for forbidden in [
            "tauri-plugin-updater",
            "tauri-plugin-shell",
            "tauri-plugin-fs",
        ] {
            assert!(
                !cargo_toml.contains(forbidden),
                "Cargo.toml MUST NEVER introduce forbidden plugin {}",
                forbidden
            );
        }

        // Exact P1-04 19-feature objc2-foundation + objc2/exception lock
        assert!(cargo_toml.contains("default-features = false"));
        for required_feat in [
            "\"NSDate\"",
            "\"NSHTTPCookieStorage\"",
            "\"NSURLCache\"",
            "\"NSNotification\"",
            "\"NSURLSession\"",
            "\"NSOperation\"",
            "\"NSProcessInfo\"",
        ] {
            assert!(
                cargo_toml.contains(required_feat),
                "Cargo.toml must explicitly enable {}",
                required_feat
            );
        }
        assert!(cargo_toml.contains("features = [\"exception\"]"));

        // desktop_updater_action MUST be async fn (G-S2-16 / P2-02)
        assert!(lib_src.contains("async fn desktop_updater_action("));
        assert!(!lib_src.contains("\nfn desktop_updater_action("));

        // All 6 files under src/updater/ are production modules (tests live separately in src/updater/tests/mod.rs)
        let prod_code_no_comments: String = updater_src
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");

        // E-W4B-01 + Option A: Zero bypass stubs, zero embedded private keys, zero TLS challenge relaxation,
        // zero /bin/sh, and zero tx.json two-step fallback journal in production updater code
        for forbidden_prod in [
            "skip_verify",
            "BEGIN PRIVATE KEY",
            "BEGIN EC PRIVATE KEY",
            "didReceiveChallenge",
            "/bin/sh",
            "tx.json",
            "UPDATE_SWAP_ROLLED_BACK",
            "UPDATE_ROLLBACK_FAILED_BACKUP_PRESERVED",
        ] {
            assert!(
                !prod_code_no_comments.contains(forbidden_prod),
                "updater production code must NEVER contain '{}'",
                forbidden_prod
            );
        }

        // Required P1-04 / R2-P1-01 / R2-S2-01 / Option A security primitives present in production code
        for required_prod in [
            "option_env!(\"OPCORBIT_UPDATER_PUBKEY_HEX\")",
            "option_env!(\"OPCORBIT_UPDATER_MANIFEST_URL\")",
            "ephemeralSessionConfiguration",
            "setURLCache(None)",
            "setHTTPCookieStorage(None)",
            "setTimeoutIntervalForRequest(30.0)",
            "setTimeoutIntervalForResource(300.0)",
            "K_SEC_CS_SIGNING_INFORMATION",
            "K_SEC_CS_STRICT_VALIDATE",
            "K_SEC_CS_CHECK_ALL_ARCHITECTURES",
            "K_SEC_CS_CHECK_NESTED_CODE",
            "inflateInit2_",
            "kSecKeyAlgorithmECDSASignatureMessageX962SHA256",
            "RENAME_SWAP",
            "UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP",
            "UPDATE_WORKSPACE_PERMISSIONS_INVALID",
        ] {
            assert!(
                prod_code_no_comments.contains(required_prod),
                "updater.rs production code missing required security primitive '{}'",
                required_prod
            );
        }

        // Cross-window isolation check for desktop_updater_action
        assert!(validate_caller_context_for_command(
            "main",
            "tauri://localhost/",
            "desktop_updater_action",
            false
        )
        .is_ok());
        assert_eq!(
            validate_caller_context_for_command(
                "quick-capture",
                "tauri://localhost/",
                "desktop_updater_action",
                false
            )
            .unwrap_err()
            .code,
            "UNAUTHORIZED_WINDOW_COMMAND"
        );
    }

    #[test]
    fn test_e_w4c_01_03_08_speech_native_only_and_frozen_permissions() {
        let plist = include_str!("../Info.plist");
        for key in ["NSSpeechRecognitionUsageDescription", "NSMicrophoneUsageDescription"] {
            let (_, value) = plist.split_once(&format!("<key>{key}</key>")).unwrap();
            let (description, _) = value.trim_start().strip_prefix("<string>").unwrap()
                .split_once("</string>").unwrap();
            assert!(!description.trim().is_empty());
        }
        let speech = strip_comments_and_tests(include_str!("speech.rs"));
        for required in [
            "OBJC_CLASS_$_SFSpeechRecognizer", "OBJC_CLASS_$_AVAudioEngine", "AVMediaTypeAudio",
            "setRequiresOnDeviceRecognition", "requiresOnDeviceRecognition", "supportsOnDeviceRecognition",
            "objc2::exception::catch", "AVAudioEngineConfigurationChangeNotification", "isRunning",
            "RcBlock::new", "verify_speech_bundle_tcc_readiness", "WindowEvent::CloseRequested",
            "verify_session_generation_active", "is_focused()", "is_visible()",
            "emit_to(\"main\", \"opcorbit://speech-event\"",
        ] {
            assert!(speech.contains(required), "missing {required}");
        }
        assert!(!speech.contains("StackBlock"));
        let tap = speech.split_once("let tap = RcBlock::new").unwrap().1.split_once("native(||").unwrap().0;
        assert!(tap.contains("appendAudioPCMBuffer") && tap.contains("done.load"));
        for forbidden in ["Mutex", ".lock(", ".send(", "coord."] {
            assert!(!tap.contains(forbidden));
        }
        let lib = strip_comments_and_tests(include_str!("lib.rs"));
        assert!(lib.contains("async fn desktop_speech_action("));
        assert!(lib.contains("verify_caller_context_for_command(&window, \"desktop_speech_action\")?"));
        assert!(lib.contains("coord.speech.window_event(window.label(), event)"));
        assert_eq!((MAIN_WINDOW_ALLOWED_COMMANDS.len(), QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS.len(), ALLOWED_COMMANDS.len()), (12, 2, 14));
        assert!(DECLARED_CSP.contains("media-src 'none'"));
        assert_eq!(compute_sha256_hex(DECLARED_CSP.as_bytes()), "0806a4d912cd2a7b8ccbb5c95eabbe31680a899d562e270a7d98718b3e2d706d");
        assert_eq!(compute_sha256_hex(include_bytes!("../capabilities/default.json")),
            "d11283e89da05f5b32d423999f385600330fe2c5a5c81b2d8d2e5de0e9b87e50");
        assert_eq!(compute_sha256_hex(include_bytes!("../capabilities/quick-capture.json")),
            "d6443e7cb98601b33b3559c353e5d3db0f74235a5d2789fb75be2d7530fe0eeb");
    }
}
