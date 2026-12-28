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
pub const ALLOWED_WINDOWS: &[&str] = &["main"];
pub const ALLOWED_COMMANDS: &[&str] = &[
    "save_verified_artifact",
    "reopen_and_verify_artifact",
    "inspect_capabilities",
];
pub const ALLOWED_EXTENSIONS: &[&str] = &["md", "txt", "json", "html", "csv"];
pub const DECLARED_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' http://127.0.0.1:3000 http://127.0.0.1:3195 http://localhost:3000 http://localhost:3195 https:; object-src 'none'; media-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedArtifactReceipt {
    pub filename: String,
    pub absolute_path: String,
    pub sandbox_dir: String,
    pub sha256: String,
    pub byte_length: usize,
    pub byte_exact_write_verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifiedReopenReceipt {
    pub filename: String,
    pub absolute_path: String,
    pub content: String,
    pub sha256: String,
    pub expected_sha256: String,
    pub byte_length: usize,
    pub byte_exact_match: bool,
    pub artifact_epoch: u64,
    pub current_release_epoch: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockedCapabilityItem {
    pub capability: String,
    pub status: String,
    pub rationale: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapabilityAuditReport {
    pub app_identifier: String,
    pub capability_id: String,
    pub caller_window: String,
    pub caller_origin: String,
    pub allowed_windows: Vec<String>,
    pub allowed_commands: Vec<String>,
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

pub fn validate_origin_url(url: &str, allow_dev_loopback: bool) -> Result<(), SecurityError> {
    let trimmed = url.trim();
    let is_tauri_origin = trimmed == "tauri://localhost"
        || trimmed.starts_with("tauri://localhost/")
        || trimmed == "http://tauri.localhost"
        || trimmed.starts_with("http://tauri.localhost/")
        || trimmed == "https://tauri.localhost"
        || trimmed.starts_with("https://tauri.localhost/");

    let is_dev_origin = allow_dev_loopback
        && (trimmed == "http://127.0.0.1:1420"
            || trimmed.starts_with("http://127.0.0.1:1420/")
            || trimmed == "http://localhost:1420"
            || trimmed.starts_with("http://localhost:1420/"));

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

pub fn validate_command_allowed(command_name: &str) -> Result<(), SecurityError> {
    if ALLOWED_COMMANDS.contains(&command_name) {
        Ok(())
    } else {
        Err(SecurityError::new(
            "UNAUTHORIZED_COMMAND",
            format!(
                "Command '{}' is rejected by F05 minimal command allowlist",
                command_name
            ),
        ))
    }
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

pub fn save_verified_artifact_in_dir(
    exports_dir: &Path,
    filename: &str,
    content: &str,
    expected_sha256: &str,
) -> Result<SavedArtifactReceipt, SecurityError> {
    let safe_name = validate_safe_filename(filename)?;
    let expected = validate_sha256_hex(expected_sha256)?;
    let bytes = content.as_bytes();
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

    Ok(SavedArtifactReceipt {
        filename: safe_name,
        absolute_path: target.to_string_lossy().to_string(),
        sandbox_dir: canonical_dir.to_string_lossy().to_string(),
        sha256: persisted_sha256,
        byte_length: persisted.len(),
        byte_exact_write_verified: true,
    })
}

pub fn reopen_and_verify_artifact_in_dir(
    exports_dir: &Path,
    filename: &str,
    expected_sha256: &str,
    current_release_epoch: u64,
    artifact_epoch: u64,
) -> Result<VerifiedReopenReceipt, SecurityError> {
    // F04 hard gate: reject stale or revoked drafts BEFORE touching disk payload.
    if artifact_epoch < current_release_epoch {
        return Err(SecurityError::new(
            "STALE_DRAFT_REJECTED",
            format!(
                "Stale or revoked draft rejected: artifact_epoch ({}) < current_release_epoch ({}). Re-issue or verify against the latest release before opening.",
                artifact_epoch, current_release_epoch
            ),
        ));
    }

    let safe_name = validate_safe_filename(filename)?;
    let expected = validate_sha256_hex(expected_sha256)?;
    let canonical_dir = ensure_safe_exports_dir(exports_dir)?;
    let target = ensure_target_safe(&canonical_dir, &safe_name)?;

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
    if actual_sha256 != expected {
        return Err(SecurityError::new(
            "DIGEST_MISMATCH",
            format!(
                "Reopened file failed byte-for-byte SHA-256 verification: expected {}, disk has {}",
                expected, actual_sha256
            ),
        ));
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
        content,
        sha256: actual_sha256,
        expected_sha256: expected,
        byte_length: raw_bytes.len(),
        byte_exact_match: true,
        artifact_epoch,
        current_release_epoch,
    })
}

pub fn inspect_capabilities_manifest(
    exports_dir: &Path,
    caller_window: &str,
    caller_origin: &str,
    allow_dev_loopback: bool,
) -> Result<CapabilityAuditReport, SecurityError> {
    validate_window_label(caller_window)?;
    validate_origin_url(caller_origin, allow_dev_loopback)?;
    let canonical_dir = ensure_safe_exports_dir(exports_dir)?;

    Ok(CapabilityAuditReport {
        app_identifier: APP_IDENTIFIER.to_string(),
        capability_id: "opcorbit-minimal-main".to_string(),
        caller_window: caller_window.to_string(),
        caller_origin: caller_origin.to_string(),
        allowed_windows: ALLOWED_WINDOWS.iter().map(|s| (*s).to_string()).collect(),
        allowed_commands: ALLOWED_COMMANDS.iter().map(|s| (*s).to_string()).collect(),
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
                capability: "window:unlisted-caller".to_string(),
                status: "DENIED".to_string(),
                rationale: "所有 IPC 命令运行时校验 window.label == main，拒绝未授权窗口".to_string(),
            },
            BlockedCapabilityItem {
                capability: "remote-untrusted-origin".to_string(),
                status: "DENIED".to_string(),
                rationale: "严苛 CSP + 运行时 origin 边界校验，拒绝外部未授信网页触发本地命令".to_string(),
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

    #[test]
    fn test_save_and_reopen_byte_exact_sha256_match_with_chinese_utf8() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "# 合成商机 A 品牌单页\n\n内部复核结论：无未核实报价与吞吐承诺。\n";
        let expected = compute_sha256_hex(content.as_bytes());

        let saved = save_verified_artifact_in_dir(
            &exports,
            "brand-onepager-opp-alpha-v2.md",
            content,
            &expected,
        )
        .expect("save should succeed");
        assert_eq!(saved.sha256, expected);
        assert_eq!(saved.byte_length, content.as_bytes().len());
        assert!(saved.byte_exact_write_verified);

        let reopened = reopen_and_verify_artifact_in_dir(
            &exports,
            "brand-onepager-opp-alpha-v2.md",
            &expected,
            2,
            2,
        )
        .expect("reopen should succeed");
        assert!(reopened.byte_exact_match);
        assert_eq!(reopened.sha256, expected);
        assert_eq!(reopened.content, content);
        assert_eq!(reopened.artifact_epoch, 2);
        assert_eq!(reopened.current_release_epoch, 2);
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
            "a..b.md",
            "bad\0name.md",
            "C:secret.md",
        ];

        for bad in traversal_cases {
            let err = save_verified_artifact_in_dir(&exports, bad, content, &sha)
                .expect_err(&format!("expected path traversal rejection for '{}'", bad));
            assert_eq!(
                err.code, "PATH_TRAVERSAL_REJECTED",
                "unexpected error for '{}': {:?}",
                bad, err
            );
        }

        let invalid_ext = save_verified_artifact_in_dir(&exports, "run.sh", content, &sha)
            .expect_err("shell script extension must be rejected");
        assert_eq!(invalid_ext.code, "INVALID_FILENAME");
    }

    #[cfg(unix)]
    #[test]
    fn test_symlink_target_rejected_on_save_and_reopen() {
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

        let save_err = save_verified_artifact_in_dir(&exports, "sneaky.md", content, &sha)
            .expect_err("symlink save must be rejected");
        assert_eq!(save_err.code, "SYMLINK_REJECTED");
        assert_eq!(
            fs::read_to_string(&outside_file).expect("outside unchanged"),
            "SECRET_OUTSIDE_SANDBOX"
        );

        let outside_sha = compute_sha256_hex(b"SECRET_OUTSIDE_SANDBOX");
        let reopen_err =
            reopen_and_verify_artifact_in_dir(&exports, "sneaky.md", &outside_sha, 1, 1)
                .expect_err("symlink reopen must be rejected");
        assert_eq!(reopen_err.code, "SYMLINK_REJECTED");
    }

    #[test]
    fn test_stale_draft_rejected_when_artifact_epoch_older_than_release_epoch() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "draft v1 content";
        let sha = compute_sha256_hex(content.as_bytes());

        save_verified_artifact_in_dir(&exports, "draft-v1.md", content, &sha)
            .expect("initial save succeeds");

        let err = reopen_and_verify_artifact_in_dir(&exports, "draft-v1.md", &sha, 2, 1)
            .expect_err("stale draft must be rejected");
        assert_eq!(err.code, "STALE_DRAFT_REJECTED");
        assert!(err.message.contains("artifact_epoch (1) < current_release_epoch (2)"));
    }

    #[test]
    fn test_tampered_file_on_disk_rejected_on_reopen() {
        let dir = TempDir::new().expect("tempdir");
        let exports = dir.path().join("exports");
        let content = "approved content v2";
        let sha = compute_sha256_hex(content.as_bytes());

        let saved = save_verified_artifact_in_dir(&exports, "approved-v2.md", content, &sha)
            .expect("save succeeds");

        // Simulate out-of-band disk tampering.
        fs::write(&saved.absolute_path, "tampered content v2!").expect("tamper disk file");

        let err = reopen_and_verify_artifact_in_dir(&exports, "approved-v2.md", &sha, 2, 2)
            .expect_err("tampered file must fail SHA-256 check");
        assert_eq!(err.code, "DIGEST_MISMATCH");
    }

    #[test]
    fn test_unauthorized_window_origin_and_command_refused() {
        assert!(validate_window_label("main").is_ok());
        assert_eq!(
            validate_window_label("popup-untrusted").unwrap_err().code,
            "UNAUTHORIZED_WINDOW"
        );

        assert!(validate_origin_url("tauri://localhost/index.html", false).is_ok());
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
    fn test_capabilities_and_tauri_conf_enforce_f05_minimal_permissions() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cap_raw = fs::read_to_string(manifest_dir.join("capabilities/default.json"))
            .expect("read capabilities/default.json");
        let cap_json: serde_json::Value = serde_json::from_str(&cap_raw).expect("parse cap json");

        let windows = cap_json["windows"].as_array().expect("windows array");
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].as_str(), Some("main"));

        let perms = cap_json["permissions"]
            .as_array()
            .expect("permissions array");
        for perm in perms {
            let s = perm.as_str().unwrap_or_default();
            assert!(
                !s.starts_with("shell:"),
                "F05 violation: shell permission found: {}",
                s
            );
            assert!(
                !s.starts_with("fs:"),
                "F05 violation: unrestricted fs permission found: {}",
                s
            );
            assert!(
                !s.contains("allow-execute"),
                "F05 violation: execute permission found: {}",
                s
            );
        }

        let conf_raw = fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let conf_json: serde_json::Value = serde_json::from_str(&conf_raw).expect("parse conf");
        let csp = conf_json["app"]["security"]["csp"]
            .as_str()
            .expect("strict non-null CSP required");
        assert_eq!(
            csp, DECLARED_CSP,
            "tauri.conf.json CSP must match DECLARED_CSP verbatim"
        );
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("object-src 'none'"));
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(!csp.contains('*'), "CSP must not contain wildcard '*'");
        assert!(!csp.contains("unsafe-eval"), "CSP must forbid unsafe-eval");
        assert!(!csp.contains("unsafe-inline"), "CSP must forbid unsafe-inline");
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
        for token in connect_src.split_whitespace().skip(1) {
            let allowed = token == "'self'"
                || token == "http://127.0.0.1:3000"
                || token == "http://127.0.0.1:3195"
                || token == "http://localhost:3000"
                || token == "http://localhost:3195"
                || token == "https:";
            assert!(
                allowed,
                "connect-src must only permit explicit loopback or HTTPS origins, found: {}",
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
    }
}
