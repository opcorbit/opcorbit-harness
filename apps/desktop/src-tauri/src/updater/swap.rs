use super::*;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
#[cfg(unix)]
use std::os::unix::io::AsRawFd;

// ============================================================================
// 7. Extraction, Post-Extract Defense-in-Depth Walk & Info.plist Check
// ============================================================================

pub fn extract_verified_zip_with_ditto(
    zip_path: &Path,
    extract_dir: &Path,
) -> Result<(), SecurityError> {
    fs::create_dir_all(extract_dir).map_err(|_| {
        SecurityError::new("UPDATE_EXTRACT_FAILED", "Failed to create extraction directory")
    })?;
    let output = Command::new("/usr/bin/ditto")
        .args(["-xk", "--noqtn", "--norsrc"])
        .arg(zip_path)
        .arg(extract_dir)
        .output()
        .map_err(|_| {
            SecurityError::new(
                "UPDATE_EXTRACT_FAILED",
                "Failed to invoke /usr/bin/ditto for verified update archive",
            )
        })?;
    if !output.status.success() {
        return Err(SecurityError::new(
            "UPDATE_EXTRACT_FAILED",
            "Verified update archive extraction via /usr/bin/ditto failed",
        ));
    }
    Ok(())
}

fn verify_relative_symlink_stays_inside_root(
    app_root: &Path,
    entry_path: &Path,
    link_target: &Path,
) -> Result<(), SecurityError> {
    if link_target.is_absolute() {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
            "Extracted app bundle contains absolute symlink",
        ));
    }
    let rel_parent = entry_path
        .parent()
        .and_then(|p| p.strip_prefix(app_root).ok())
        .ok_or_else(|| {
            SecurityError::new(
                "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                "Extracted symlink is outside app bundle root",
            )
        })?;
    let mut stack: Vec<std::ffi::OsString> = rel_parent
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_os_string()),
            _ => None,
        })
        .collect();
    for comp in link_target.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => stack.push(seg.to_os_string()),
            Component::ParentDir => {
                if stack.pop().is_none() {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                        "Extracted symlink escapes staged app bundle root",
                    ));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                    "Extracted symlink uses forbidden root/prefix component",
                ));
            }
        }
    }
    Ok(())
}

pub fn post_extract_verify_app_bundle(
    extract_dir: &Path,
    expected_version: &str,
    max_uncompressed_bytes: u64,
) -> Result<PathBuf, SecurityError> {
    let mut top_entries = Vec::new();
    for entry_res in fs::read_dir(extract_dir).map_err(|_| {
        SecurityError::new(
            "UPDATE_EXTRACT_FAILED",
            "Failed to read extracted staging directory",
        )
    })? {
        let entry = entry_res.map_err(|_| {
            SecurityError::new(
                "UPDATE_EXTRACT_FAILED",
                "Failed reading entry in extracted staging directory",
            )
        })?;
        top_entries.push(entry.path());
    }
    if top_entries.len() != 1 {
        return Err(SecurityError::new(
            "UPDATE_EXTRACT_FAILED",
            "Extracted staging directory must contain exactly one .app bundle",
        ));
    }
    let app_root = top_entries.remove(0);
    let app_name = app_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if !app_name.ends_with(".app") || app_name == ".app" {
        return Err(SecurityError::new(
            "UPDATE_EXTRACT_FAILED",
            "Extracted top-level entry is not a .app bundle",
        ));
    }
    let root_meta = fs::symlink_metadata(&app_root).map_err(|_| {
        SecurityError::new(
            "UPDATE_EXTRACT_FAILED",
            "Failed to inspect extracted .app metadata",
        )
    })?;
    if !root_meta.file_type().is_dir() || root_meta.file_type().is_symlink() {
        return Err(SecurityError::new(
            "UPDATE_EXTRACT_FAILED",
            "Extracted .app root must be a real directory (not symlink)",
        ));
    }

    // Iterative defense-in-depth walk using symlink_metadata (zero symlink following)
    let mut stack: Vec<(PathBuf, usize)> = vec![(app_root.clone(), 0)];
    let mut total_entries = 0usize;
    let mut total_bytes = 0u64;

    while let Some((dir, depth)) = stack.pop() {
        if depth > 64 {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Extracted app bundle exceeds maximum directory depth",
            ));
        }
        for entry_res in fs::read_dir(&dir).map_err(|_| {
            SecurityError::new(
                "UPDATE_EXTRACT_FAILED",
                "Failed reading directory during post-extract verification",
            )
        })? {
            let entry = entry_res.map_err(|_| {
                SecurityError::new(
                    "UPDATE_EXTRACT_FAILED",
                    "Failed reading entry during post-extract verification",
                )
            })?;
            total_entries += 1;
            if total_entries > MAX_ARCHIVE_ENTRIES {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    "Extracted app bundle entry count exceeds hard cap",
                ));
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|_| {
                SecurityError::new(
                    "UPDATE_EXTRACT_FAILED",
                    "Failed inspecting extracted entry metadata",
                )
            })?;
            let ft = meta.file_type();
            if ft.is_symlink() {
                let target = fs::read_link(&path).map_err(|_| {
                    SecurityError::new(
                        "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                        "Failed reading extracted symlink target",
                    )
                })?;
                verify_relative_symlink_stays_inside_root(&app_root, &path, &target)?;
            } else if ft.is_dir() {
                stack.push((path, depth + 1));
            } else if ft.is_file() {
                #[cfg(unix)]
                if meta.nlink() > 1 {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_HARDLINK_REJECTED",
                        "Extracted app bundle contains disallowed hardlink (nlink > 1)",
                    ));
                }
                total_bytes = total_bytes.checked_add(meta.len()).ok_or_else(|| {
                    SecurityError::new(
                        "UPDATE_ARCHIVE_TOO_LARGE",
                        "Extracted app bundle total byte size overflowed",
                    )
                })?;
                if total_bytes > max_uncompressed_bytes {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_TOO_LARGE",
                        "Extracted app bundle total byte size exceeded cap",
                    ));
                }
            } else {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    "Extracted app bundle contains disallowed special file",
                ));
            }
        }
    }

    // Verify Contents/Info.plist CFBundleIdentifier and CFBundleShortVersionString
    let plist_path = app_root.join("Contents").join("Info.plist");
    let plist_meta = fs::symlink_metadata(&plist_path).map_err(|_| {
        SecurityError::new(
            "UPDATE_INFO_PLIST_INVALID",
            "Extracted app bundle is missing Contents/Info.plist",
        )
    })?;
    if !plist_meta.file_type().is_file() || plist_meta.file_type().is_symlink() {
        return Err(SecurityError::new(
            "UPDATE_INFO_PLIST_INVALID",
            "Extracted Contents/Info.plist must be a regular file",
        ));
    }

    let plist_json = read_plist_as_json(&plist_path)?;
    let bundle_id = plist_json
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let short_ver = plist_json
        .get("CFBundleShortVersionString")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if bundle_id != UPDATER_BUNDLE_ID {
        return Err(SecurityError::new(
            "UPDATE_INFO_PLIST_INVALID",
            "Extracted Info.plist CFBundleIdentifier does not match com.opcorbit.harness.desktop",
        ));
    }
    if short_ver != expected_version {
        return Err(SecurityError::new(
            "UPDATE_INFO_PLIST_INVALID",
            "Extracted Info.plist CFBundleShortVersionString does not match signed manifest version",
        ));
    }

    Ok(app_root)
}

fn read_plist_as_json(plist_path: &Path) -> Result<serde_json::Value, SecurityError> {
    let output = Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(plist_path)
        .output()
        .map_err(|_| {
            SecurityError::new(
                "UPDATE_INFO_PLIST_INVALID",
                "Failed invoking /usr/bin/plutil to inspect Info.plist",
            )
        })?;
    if !output.status.success() {
        return Err(SecurityError::new(
            "UPDATE_INFO_PLIST_INVALID",
            "Info.plist failed /usr/bin/plutil validation",
        ));
    }
    serde_json::from_slice(&output.stdout).map_err(|_| {
        SecurityError::new(
            "UPDATE_INFO_PLIST_INVALID",
            "Info.plist JSON conversion failed to parse",
        )
    })
}

// ============================================================================
// 8. Bundle Path Checks, Same-Volume StagingGuard, Stale Sweep & Atomic Swap
// ============================================================================

/// Resolves the enclosing `.app` bundle directory from an executable path.
/// Hard-rejects bare binaries (`UPDATER_REQUIRES_APP_BUNDLE`) and Gatekeeper
/// App Translocation (`/AppTranslocation/` -> `UPDATER_APP_TRANSLOCATED`).
pub fn resolve_app_bundle_from_exe_path(exe_path: &Path) -> Result<PathBuf, SecurityError> {
    let raw_str = exe_path.to_string_lossy();
    if raw_str.contains("/AppTranslocation/") {
        return Err(SecurityError::new(
            "UPDATER_APP_TRANSLOCATED",
            "App is running from macOS AppTranslocation; move the app to /Applications before updating",
        ));
    }
    // Expected macOS bundle layout: `<parent>/<Name>.app/Contents/MacOS/<binary>`
    let macos_dir = exe_path.parent().ok_or_else(|| {
        SecurityError::new(
            "UPDATER_REQUIRES_APP_BUNDLE",
            "Self-update requires running from a packaged macOS .app bundle",
        )
    })?;
    let contents_dir = macos_dir.parent().ok_or_else(|| {
        SecurityError::new(
            "UPDATER_REQUIRES_APP_BUNDLE",
            "Self-update requires running from a packaged macOS .app bundle",
        )
    })?;
    let app_dir = contents_dir.parent().ok_or_else(|| {
        SecurityError::new(
            "UPDATER_REQUIRES_APP_BUNDLE",
            "Self-update requires running from a packaged macOS .app bundle",
        )
    })?;

    let is_macos = macos_dir
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s == "MacOS");
    let is_contents = contents_dir
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s == "Contents");
    let is_app = app_dir
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.ends_with(".app") && s != ".app");

    if !(is_macos && is_contents && is_app) {
        return Err(SecurityError::new(
            "UPDATER_REQUIRES_APP_BUNDLE",
            "Self-update requires running from a packaged macOS .app bundle (bare binary rejected)",
        ));
    }
    let app_str = app_dir.to_string_lossy();
    if app_str.contains("/AppTranslocation/") {
        return Err(SecurityError::new(
            "UPDATER_APP_TRANSLOCATED",
            "App is running from macOS AppTranslocation; move the app to /Applications before updating",
        ));
    }
    Ok(app_dir.to_path_buf())
}

pub fn check_parent_dir_writable(parent_dir: &Path) -> Result<(), SecurityError> {
    let meta = fs::symlink_metadata(parent_dir).map_err(|_| {
        SecurityError::new(
            "UPDATER_INSTALL_DIR_NOT_WRITABLE",
            "App installation parent directory does not exist or cannot be inspected",
        )
    })?;
    if !meta.file_type().is_dir() {
        return Err(SecurityError::new(
            "UPDATER_INSTALL_DIR_NOT_WRITABLE",
            "App installation parent path is not a directory",
        ));
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c_path = CString::new(parent_dir.as_os_str().as_bytes()).map_err(|_| {
            SecurityError::new(
                "UPDATER_INSTALL_DIR_NOT_WRITABLE",
                "App installation parent path contains NUL byte",
            )
        })?;
        // SAFETY: `c_path` is a valid NUL-terminated path passed to POSIX `access(path, W_OK | X_OK)`.
        let rc = unsafe { libc::access(c_path.as_ptr(), libc::W_OK | libc::X_OK) };
        if rc != 0 {
            return Err(SecurityError::new(
                "UPDATER_INSTALL_DIR_NOT_WRITABLE",
                "App installation parent directory is not writable by current user",
            ));
        }
    }
    Ok(())
}

/// Persistent transaction state recorded inside `.opcorbit-desktop-updater-ws/tx.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdaterTxState {
    Staging,
    Swapping,
    Committed,
    RollbackFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdaterTxRecord {
    pub schema_version: u32,
    pub state: UpdaterTxState,
    pub stage_subdir: Option<String>,
    pub backup_name: Option<String>,
    pub target_version: Option<String>,
    pub updated_at_ms: u64,
}

/// Ensures the app-owned same-volume workspace directory `.opcorbit-desktop-updater-ws`
/// exists directly under canonical `parent_dir` (mode `0700`, strictly non-symlink).
pub fn ensure_updater_workspace_dir(parent_dir: &Path) -> Result<PathBuf, SecurityError> {
    let canonical_parent = fs::canonicalize(parent_dir).map_err(|_| {
        SecurityError::new(
            "UPDATER_INSTALL_DIR_NOT_WRITABLE",
            "Unable to canonicalize app installation parent directory",
        )
    })?;
    let ws_dir = canonical_parent.join(UPDATER_WORKSPACE_DIR_NAME);
    match fs::symlink_metadata(&ws_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err(SecurityError::new(
                    "UPDATER_WORKSPACE_INVALID",
                    "Updater workspace path is a symlink or non-directory (fail-closed)",
                ));
            }
            let canon_ws = fs::canonicalize(&ws_dir).map_err(|_| {
                SecurityError::new(
                    "UPDATER_WORKSPACE_INVALID",
                    "Unable to canonicalize updater workspace directory",
                )
            })?;
            if canon_ws.parent() != Some(canonical_parent.as_path()) {
                return Err(SecurityError::new(
                    "UPDATER_WORKSPACE_INVALID",
                    "Updater workspace resolved outside app installation parent directory",
                ));
            }
            Ok(canon_ws)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            builder.mode(0o700);
            builder.create(&ws_dir).map_err(|e| {
                let code = match e.kind() {
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => {
                        "UPDATER_INSTALL_DIR_NOT_WRITABLE"
                    }
                    _ => "UPDATER_STAGING_CREATE_FAILED",
                };
                SecurityError::new(
                    code,
                    "Unable to create app-owned updater workspace directory",
                )
            })?;
            let meta = fs::symlink_metadata(&ws_dir).map_err(|_| {
                SecurityError::new(
                    "UPDATER_WORKSPACE_INVALID",
                    "Unable to verify newly created updater workspace directory",
                )
            })?;
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err(SecurityError::new(
                    "UPDATER_WORKSPACE_INVALID",
                    "Newly created updater workspace is not a real directory",
                ));
            }
            Ok(ws_dir)
        }
        Err(_) => Err(SecurityError::new(
            "UPDATER_WORKSPACE_INVALID",
            "Unable to inspect updater workspace directory metadata",
        )),
    }
}

/// Cross-process exclusive `flock(LOCK_EX | LOCK_NB)` guard on `.opcorbit-desktop-updater-ws/.lock`.
/// Dropping the guard closes the underlying FD and releases the kernel lock automatically.
pub struct UpdaterFsLockGuard {
    _file: File,
}

impl UpdaterFsLockGuard {
    pub fn try_acquire(ws_dir: &Path) -> Result<Option<Self>, SecurityError> {
        let ws_meta = fs::symlink_metadata(ws_dir).map_err(|_| {
            SecurityError::new(
                "UPDATER_WORKSPACE_INVALID",
                "Updater workspace directory unavailable when acquiring cross-process lock",
            )
        })?;
        if ws_meta.file_type().is_symlink() || !ws_meta.file_type().is_dir() {
            return Err(SecurityError::new(
                "UPDATER_WORKSPACE_INVALID",
                "Updater workspace directory is not a real directory",
            ));
        }
        let lock_path = ws_dir.join(UPDATER_LOCK_FILE_NAME);
        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true);
        #[cfg(unix)]
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        let file = opts.open(&lock_path).map_err(|e| {
            let code = match e.kind() {
                std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => {
                    "UPDATER_INSTALL_DIR_NOT_WRITABLE"
                }
                _ => "UPDATER_LOCK_FAILED",
            };
            SecurityError::new(code, "Unable to open updater cross-process lockfile")
        })?;
        #[cfg(unix)]
        {
            // SAFETY: `file.as_raw_fd()` is a valid open file descriptor owned by `file`.
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if rc != 0 {
                let errno = std::io::Error::last_os_error().raw_os_error();
                if errno == Some(libc::EWOULDBLOCK) || errno == Some(libc::EAGAIN) {
                    return Ok(None);
                }
                return Err(SecurityError::new(
                    "UPDATER_LOCK_FAILED",
                    "Failed acquiring non-blocking flock on updater workspace",
                ));
            }
        }
        Ok(Some(Self { _file: file }))
    }
}

pub fn read_tx_record(ws_dir: &Path) -> Option<UpdaterTxRecord> {
    let tx_path = ws_dir.join(UPDATER_TX_FILE_NAME);
    let meta = fs::symlink_metadata(&tx_path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    let bytes = fs::read(&tx_path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn write_tx_record_atomic(ws_dir: &Path, record: &UpdaterTxRecord) -> Result<(), SecurityError> {
    let encoded = serde_json::to_vec_pretty(record).map_err(|_| {
        SecurityError::new("UPDATER_IO_ERROR", "Failed serializing updater tx.json record")
    })?;
    let tmp_name = format!("{}.tmp-{}", UPDATER_TX_FILE_NAME, generate_csprng_hex(6)?);
    let tmp_path = ws_dir.join(&tmp_name);
    let final_path = ws_dir.join(UPDATER_TX_FILE_NAME);
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    let mut f = opts.open(&tmp_path).map_err(|_| {
        SecurityError::new("UPDATER_IO_ERROR", "Failed creating updater tx.json temp file")
    })?;
    if f.write_all(&encoded).is_err() || f.sync_all().is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(SecurityError::new(
            "UPDATER_IO_ERROR",
            "Failed writing updater tx.json record",
        ));
    }
    drop(f);
    fs::rename(&tmp_path, &final_path).map_err(|_| {
        let _ = fs::remove_file(&tmp_path);
        SecurityError::new("UPDATER_IO_ERROR", "Failed committing updater tx.json record")
    })?;
    Ok(())
}

/// Same-filesystem staging subdir strictly inside `.opcorbit-desktop-updater-ws/stage-<csprng>/`
/// (eliminates `EXDEV` errno 18 while keeping `current_app.parent()` clean of unowned sibling scans).
/// Unconditionally unlinks the owned staging subdir on drop.
pub struct StagingGuard {
    dir: PathBuf,
    subdir_name: String,
}

impl StagingGuard {
    pub fn create_in_workspace(ws_dir: &Path) -> Result<Self, SecurityError> {
        let token = generate_csprng_hex(12)?;
        let subdir_name = format!("{}{}", UPDATER_STAGE_SUBDIR_PREFIX, token);
        let dir = ws_dir.join(&subdir_name);
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder.create(&dir).map_err(|err| {
            let code = match err.kind() {
                std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => {
                    "UPDATER_INSTALL_DIR_NOT_WRITABLE"
                }
                _ => "UPDATER_STAGING_CREATE_FAILED",
            };
            SecurityError::new(
                code,
                "Unable to create same-volume staging subdir inside updater workspace",
            )
        })?;
        Ok(Self { dir, subdir_name })
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    pub fn subdir_name(&self) -> &str {
        &self.subdir_name
    }
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// App-owned workspace orphan sweep (`PR-B-P0-01` + `PR-B-P1-03`):
/// - NEVER touches ANY sibling directory in `parent_dir` (e.g. `staging-client/`, `staging-12345/`,
///   or any backup directory in `parent_dir`).
/// - If `.opcorbit-desktop-updater-ws` does not exist yet, returns `0` with ZERO filesystem writes.
/// - Acquires non-blocking cross-process `flock(LOCK_EX | LOCK_NB)` on `.lock`; if busy in this
///   or another process, skips immediately with `0` deletions (preserving active staging!).
/// - Deletes ONLY non-symlink `stage-*` subdirs strictly inside `.opcorbit-desktop-updater-ws/`,
///   and NEVER removes or overwrites `tx.json` or any backup marked `rollback_failed`.
pub fn sweep_owned_workspace_dirs(parent_dir: &Path) -> u64 {
    let ws_dir = parent_dir.join(UPDATER_WORKSPACE_DIR_NAME);
    let Ok(ws_meta) = fs::symlink_metadata(&ws_dir) else {
        return 0;
    };
    if ws_meta.file_type().is_symlink() || !ws_meta.file_type().is_dir() {
        return 0;
    }
    let Ok(Some(_fs_lock)) = UpdaterFsLockGuard::try_acquire(&ws_dir) else {
        // Busy in another process or active install -> skip immediately without touching anything!
        return 0;
    };

    let Ok(read_dir) = fs::read_dir(&ws_dir) else {
        return 0;
    };
    let mut cleaned = 0u64;
    for entry_res in read_dir {
        let Ok(entry) = entry_res else {
            continue;
        };
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(UPDATER_STAGE_SUBDIR_PREFIX) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            cleaned = cleaned.saturating_add(1);
        }
    }
    cleaned
}

/// Single-syscall macOS same-volume atomic directory exchange (`libc::renamex_np(..., RENAME_SWAP)`).
/// Returns `Ok(true)` when swapped atomically (old bundle is now at `staged_app`),
/// `Ok(false)` when filesystem returns `ENOTSUP`/`EINVAL` (caller falls back to transactional two-step),
/// or `Err(e)` when swap failed with `current_app` untouched.
#[cfg(target_os = "macos")]
pub fn try_macos_atomic_rename_swap(
    staged_app: &Path,
    current_app: &Path,
) -> Result<bool, std::io::Error> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let staged_c = CString::new(staged_app.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "NUL in staged path"))?;
    let current_c = CString::new(current_app.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "NUL in current path")
    })?;
    // SAFETY: Both CStrings are valid NUL-terminated filesystem paths on the same volume.
    let rc = unsafe { libc::renamex_np(staged_c.as_ptr(), current_c.as_ptr(), libc::RENAME_SWAP) };
    if rc == 0 {
        return Ok(true);
    }
    let err = std::io::Error::last_os_error();
    match err.raw_os_error() {
        Some(libc::ENOTSUP) | Some(libc::EINVAL) => Ok(false),
        _ => Err(err),
    }
}

/// Transactional same-volume bundle swap (`PR-B-P1-04`):
/// - When `custom_rename_fn` is `None` on macOS, tries single-syscall `renamex_np(RENAME_SWAP)` first;
///   on `ENOTSUP`/`EINVAL` falls back to two-step rename with `tx.json` journaling.
/// - On step-2 failure, attempts rollback `backup -> current`:
///   - Clean rollback returns `UPDATE_SWAP_ROLLED_BACK`.
///   - Rollback failure NEVER discards error: persists `state = rollback_failed` + protected `backup_name`
///     in `tx.json` (hard-protected from sweep) and returns `UPDATE_ROLLBACK_FAILED_BACKUP_PRESERVED`.
pub fn atomic_swap_app_bundle_transactional(
    ws_dir: &Path,
    current_app: &Path,
    staged_app: &Path,
    stage_subdir: Option<&str>,
    target_version: &str,
    custom_rename_fn: Option<&mut (dyn FnMut(&Path, &Path) -> std::io::Result<()> + '_)>,
) -> Result<(), SecurityError> {
    let parent_dir = current_app.parent().ok_or_else(|| {
        SecurityError::new(
            "UPDATER_REQUIRES_APP_BUNDLE",
            "Current app bundle has no parent directory",
        )
    })?;

    // Prefer single-syscall macOS RENAME_SWAP when using default OS filesystem swap
    #[cfg(target_os = "macos")]
    if custom_rename_fn.is_none() {
        match try_macos_atomic_rename_swap(staged_app, current_app) {
            Ok(true) => {
                // `staged_app` now holds the previous bundle inside our workspace staging dir.
                let _ = write_tx_record_atomic(
                    ws_dir,
                    &UpdaterTxRecord {
                        schema_version: 1,
                        state: UpdaterTxState::Committed,
                        stage_subdir: None,
                        backup_name: None,
                        target_version: Some(target_version.to_string()),
                        updated_at_ms: now_unix_ms(),
                    },
                );
                let _ = fs::remove_dir_all(staged_app);
                return Ok(());
            }
            Ok(false) => {
                // Volume does not support RENAME_SWAP -> fall through to transactional two-step rename
            }
            Err(_) => {
                return Err(SecurityError::new(
                    "UPDATE_SWAP_FAILED",
                    "Atomic macOS RENAME_SWAP failed; existing app bundle was not modified",
                ));
            }
        }
    }

    let suffix = generate_csprng_hex(8)?;
    let backup_name = format!("{}{}", UPDATER_BACKUP_PREFIX, suffix);
    let backup_path = parent_dir.join(&backup_name);

    // Journal Swapping + backup_name BEFORE step-1 rename so backup identity is durable!
    write_tx_record_atomic(
        ws_dir,
        &UpdaterTxRecord {
            schema_version: 1,
            state: UpdaterTxState::Swapping,
            stage_subdir: stage_subdir.map(ToOwned::to_owned),
            backup_name: Some(backup_name.clone()),
            target_version: Some(target_version.to_string()),
            updated_at_ms: now_unix_ms(),
        },
    )?;

    let mut default_rename = |from: &Path, to: &Path| fs::rename(from, to);
    let rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()> = match custom_rename_fn {
        Some(f) => f,
        None => &mut default_rename,
    };

    // Step 1: Move running app to same-volume backup path
    if rename_fn(current_app, &backup_path).is_err() {
        let _ = write_tx_record_atomic(
            ws_dir,
            &UpdaterTxRecord {
                schema_version: 1,
                state: UpdaterTxState::Committed,
                stage_subdir: None,
                backup_name: None,
                target_version: Some(target_version.to_string()),
                updated_at_ms: now_unix_ms(),
            },
        );
        return Err(SecurityError::new(
            "UPDATE_SWAP_FAILED",
            "Failed moving current app bundle to same-volume backup path",
        ));
    }

    // Step 2: Move verified staged app into target location; NEVER discard rollback errors!
    if rename_fn(staged_app, current_app).is_err() {
        match rename_fn(&backup_path, current_app) {
            Ok(()) => {
                let _ = write_tx_record_atomic(
                    ws_dir,
                    &UpdaterTxRecord {
                        schema_version: 1,
                        state: UpdaterTxState::Committed,
                        stage_subdir: None,
                        backup_name: None,
                        target_version: Some(target_version.to_string()),
                        updated_at_ms: now_unix_ms(),
                    },
                );
                return Err(SecurityError::new(
                    "UPDATE_SWAP_ROLLED_BACK",
                    "Failed moving verified update into place; cleanly rolled back to previous app bundle",
                ));
            }
            Err(_) => {
                let _ = write_tx_record_atomic(
                    ws_dir,
                    &UpdaterTxRecord {
                        schema_version: 1,
                        state: UpdaterTxState::RollbackFailed,
                        stage_subdir: stage_subdir.map(ToOwned::to_owned),
                        backup_name: Some(backup_name),
                        target_version: Some(target_version.to_string()),
                        updated_at_ms: now_unix_ms(),
                    },
                );
                return Err(SecurityError::new(
                    "UPDATE_ROLLBACK_FAILED_BACKUP_PRESERVED",
                    "Update swap and rollback both failed; previous app bundle is preserved in protected backup",
                ));
            }
        }
    }

    // Step 3: Commit tx.json & best-effort remove backup bundle so Spotlight never indexes duplicates
    let _ = write_tx_record_atomic(
        ws_dir,
        &UpdaterTxRecord {
            schema_version: 1,
            state: UpdaterTxState::Committed,
            stage_subdir: None,
            backup_name: None,
            target_version: Some(target_version.to_string()),
            updated_at_ms: now_unix_ms(),
        },
    );
    let _ = fs::remove_dir_all(&backup_path);
    Ok(())
}

// ============================================================================
// 9. Native macOS OS Update Confirmation Alert (`CFUserNotificationDisplayAlert`)
// ============================================================================

#[cfg(target_os = "macos")]
pub fn prompt_native_os_update_confirmation(manifest: &SignedUpdateManifest) -> Result<bool, SecurityError> {
    use std::ffi::c_void;
    use std::ptr;

    type CFAllocatorRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFURLRef = *const c_void;
    type CFIndex = isize;
    type CFStringEncoding = u32;
    type CFTimeInterval = f64;
    type CFOptionFlags = usize;

    const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;
    const K_CF_USER_NOTIFICATION_CAUTION_ALERT_LEVEL: CFOptionFlags = 2;
    const K_CF_USER_NOTIFICATION_ALTERNATE_RESPONSE: CFOptionFlags = 1;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: CFAllocatorRef,
            bytes: *const u8,
            num_bytes: CFIndex,
            encoding: CFStringEncoding,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
        fn CFUserNotificationDisplayAlert(
            timeout: CFTimeInterval,
            flags: CFOptionFlags,
            icon_url: CFURLRef,
            sound_url: CFURLRef,
            localization_url: CFURLRef,
            alert_header: CFStringRef,
            alert_message: CFStringRef,
            default_button_title: CFStringRef,
            alternate_button_title: CFStringRef,
            other_button_title: CFStringRef,
            response_flags: *mut CFOptionFlags,
        ) -> i32;
    }

    struct CfStringGuard(CFStringRef);
    impl CfStringGuard {
        fn from_str(s: &str) -> Result<Self, SecurityError> {
            let ptr = unsafe {
                CFStringCreateWithBytes(
                    ptr::null(),
                    s.as_ptr(),
                    s.len() as CFIndex,
                    K_CF_STRING_ENCODING_UTF8,
                    0,
                )
            };
            if ptr.is_null() {
                return Err(SecurityError::new(
                    "UPDATE_OS_CONFIRM_FAILED",
                    "Failed allocating CoreFoundation string for update confirmation",
                ));
            }
            Ok(Self(ptr))
        }
    }
    impl Drop for CfStringGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CFRelease(self.0);
                }
            }
        }
    }

    let sha_prefix = &manifest.artifact_sha256[..16.min(manifest.artifact_sha256.len())];
    let size_mib = (manifest.artifact_size_bytes as f64) / (1024.0 * 1024.0);
    let header = CfStringGuard::from_str("OpcOrbit Desktop · 签名更新原生人工确认")?;
    let body = format!(
        "目标版本：v{}（通道：{}，架构：{}）\n包体大小：{:.2} MiB\nSHA-256 前缀：{}\n\n清单已通过 ECDSA P-256 验真。点击右侧按钮将下载、二次校验 SHA-256 与代码签名并重启应用。",
        manifest.version, manifest.channel, manifest.arch, size_mib, sha_prefix
    );
    let message = CfStringGuard::from_str(&body)?;
    // Default button is Cancel so Return key fails closed!
    let default_btn = CfStringGuard::from_str("取消（默认拒绝）")?;
    let alternate_btn = CfStringGuard::from_str("确认安装并重启")?;

    let mut response_flags: CFOptionFlags = 0;
    let status = unsafe {
        CFUserNotificationDisplayAlert(
            60.0,
            K_CF_USER_NOTIFICATION_CAUTION_ALERT_LEVEL,
            ptr::null(),
            ptr::null(),
            ptr::null(),
            header.0,
            message.0,
            default_btn.0,
            alternate_btn.0,
            ptr::null(),
            &mut response_flags,
        )
    };
    if status != 0 {
        return Err(SecurityError::new(
            "UPDATE_OS_CONFIRM_FAILED",
            format!(
                "macOS CFUserNotificationDisplayAlert failed with status {}",
                status
            ),
        ));
    }
    Ok((response_flags & 0x3) == K_CF_USER_NOTIFICATION_ALTERNATE_RESPONSE)
}

#[cfg(not(target_os = "macos"))]
pub fn prompt_native_os_update_confirmation(
    _manifest: &SignedUpdateManifest,
) -> Result<bool, SecurityError> {
    Err(SecurityError::new(
        "UPDATE_OS_CONFIRM_UNSUPPORTED",
        "Native OS update confirmation dialog is only supported on macOS",
    ))
}
