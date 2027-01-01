//! W4 PR-a: Runtime Hygiene, Scoped Disk Cache Self-Cleanup & Zero-`ps` RSS Diagnostics.
//!
//! Security invariants enforced:
//! - Cache cleanup is strictly confined to `app_cache_dir()/opcorbit-cache` and rejects any
//!   symlink root or overlap with `auth-state`, `plane1-runtime`, `exports`, or `.f04-bindings`.
//! - Traversal uses `fs::symlink_metadata` (zero symlink following) + macOS `O_NOFOLLOW | O_DIRECTORY`
//!   fd identity verification on every descended directory (`G-S2-03`).
//! - Hard-excludes sensitive state files (`pending_revoke.json`, `clean_exit_marker.json`,
//!   `.f04-bindings`, `*.keychain*`, `*.binding.json`) from deletion.
//! - Memory diagnostics query macOS `libc::proc_pid_rusage(..., RUSAGE_INFO_V2, ...)` directly
//!   without spawning any subprocess (zero `ps`).
//! - Public DTOs contain ZERO raw absolute filesystem paths, ZERO tokens, and ZERO secrets.

use crate::ipc_gateway::SanitizedSessionView;
use crate::security::SecurityError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const CACHE_SUBDIR_NAME: &str = "opcorbit-cache";
pub const CACHE_SCOPE_LABEL: &str = "app_cache/opcorbit-cache";
pub const DEFAULT_CACHE_TTL_SECS: u64 = 7 * 24 * 60 * 60; // 7 days
pub const DEFAULT_CACHE_MAX_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
pub const DEFAULT_IDLE_HIBERNATE_SECS: u64 = 30 * 60; // 30 minutes
const MAX_CACHE_WALK_DEPTH: usize = 16;

const FORBIDDEN_CACHE_DIR_NAMES: &[&str] = &[
    "auth-state",
    "plane1-runtime",
    "exports",
    ".f04-bindings",
];

const PROTECTED_EXACT_NAMES: &[&str] = &[
    "pending_revoke.json",
    "clean_exit_marker.json",
    ".f04-bindings",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum RuntimeHygieneAction {
    Inspect,
    RunCacheCleanup,
    WakeManagedRuntime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeLifecyclePhase {
    Stopped,
    RunningManaged,
    RunningExternal,
    Hibernating,
    Hibernated,
    Waking,
    Locked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessMemoryUsage {
    pub rss_bytes: u64,
    pub phys_footprint_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheCleanupPolicy {
    pub ttl: Duration,
    pub max_bytes: u64,
}

impl Default for CacheCleanupPolicy {
    fn default() -> Self {
        Self {
            ttl: Duration::from_secs(DEFAULT_CACHE_TTL_SECS),
            max_bytes: DEFAULT_CACHE_MAX_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CacheUsageSummary {
    pub file_count: u64,
    pub total_bytes: u64,
    pub skipped_symlinks: u64,
    pub skipped_protected: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheCleanupReport {
    pub cache_scope: String,
    pub deleted_files: u64,
    pub deleted_bytes: u64,
    pub deleted_empty_dirs: u64,
    pub remaining_files: u64,
    pub remaining_bytes: u64,
    pub skipped_symlinks: u64,
    pub skipped_protected: u64,
    pub failed_entries: u64,
    pub ttl_secs: u64,
    pub max_bytes: u64,
    pub ran_at_ms: u64,
}

/// Strictly sanitized runtime hygiene & diagnostics snapshot returned by `desktop_runtime_hygiene`.
/// NEVER contains raw filesystem paths, session tokens, bearer assertions, or HMAC secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeHygieneSnapshot {
    pub lifecycle_phase: RuntimeLifecyclePhase,
    pub runtime_ownership: String,
    pub accept_first_mouse_enabled: bool,
    pub idle_timeout_secs: u64,
    pub idle_elapsed_secs: u64,
    pub hibernation_count: u64,
    pub wake_count: u64,
    pub last_hibernated_at_ms: Option<u64>,
    pub last_woke_at_ms: Option<u64>,
    pub active_fetch_count: usize,
    pub active_sse_count: usize,
    pub in_flight_human_confirms: usize,
    pub host_pid: u32,
    pub managed_runtime_pid: Option<u32>,
    pub host_rss_bytes: Option<u64>,
    pub host_phys_footprint_bytes: Option<u64>,
    pub managed_rss_bytes: Option<u64>,
    pub managed_phys_footprint_bytes: Option<u64>,
    pub cache_scope: String,
    pub cache_bytes: u64,
    pub cache_files: u64,
    pub cache_max_bytes: u64,
    pub cache_ttl_secs: u64,
    pub last_cleanup: Option<CacheCleanupReport>,
    pub refreshed_session_view: Option<SanitizedSessionView>,
}

/// Queries live process RSS and physical memory footprint via macOS `proc_pid_rusage` FFI.
/// Zero external process spawning (`ps` is strictly forbidden). Returns `None` on non-macOS.
#[cfg(target_os = "macos")]
pub fn query_process_memory_bytes(pid: u32) -> Option<ProcessMemoryUsage> {
    let pid_i32 = i32::try_from(pid).ok()?;
    if pid_i32 <= 0 {
        return None;
    }
    let mut info = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
    // SAFETY: `info` is validly aligned, zero-initialized storage for `rusage_info_v2`,
    // and Apple's `proc_pid_rusage(..., RUSAGE_INFO_V2, ...)` writes exactly `rusage_info_v2`.
    let rc = unsafe {
        libc::proc_pid_rusage(
            pid_i32,
            libc::RUSAGE_INFO_V2,
            info.as_mut_ptr() as *mut libc::rusage_info_t,
        )
    };
    if rc != 0 {
        return None;
    }
    // SAFETY: `proc_pid_rusage` returned 0 indicating `info` was fully populated by the kernel.
    let populated = unsafe { info.assume_init() };
    Some(ProcessMemoryUsage {
        rss_bytes: populated.ri_resident_size,
        phys_footprint_bytes: populated.ri_phys_footprint,
    })
}

#[cfg(not(target_os = "macos"))]
pub fn query_process_memory_bytes(_pid: u32) -> Option<ProcessMemoryUsage> {
    None
}

pub fn is_protected_entry_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if PROTECTED_EXACT_NAMES
        .iter()
        .any(|protected| lower == *protected)
    {
        return true;
    }
    if lower.contains(".keychain") || lower.ends_with(".binding.json") {
        return true;
    }
    false
}

fn canonicalize_allowing_nonexistent(path: &Path) -> Option<PathBuf> {
    if let Ok(c) = fs::canonicalize(path) {
        return Some(c);
    }
    let mut probe = path;
    while !probe.exists() {
        probe = probe.parent()?;
    }
    let canonical_ancestor = fs::canonicalize(probe).ok()?;
    let suffix = path.strip_prefix(probe).ok()?;
    Some(canonical_ancestor.join(suffix))
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

#[cfg(target_os = "macos")]
fn verify_dir_no_follow_identity(dir_path: &Path, expected_meta: &fs::Metadata) -> Result<(), bool> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    let c_path = CString::new(dir_path.as_os_str().as_bytes()).map_err(|_| false)?;
    // SAFETY: `c_path` is a valid NUL-terminated path; `O_NOFOLLOW | O_DIRECTORY` ensures
    // kernel-level rejection if `dir_path` was swapped to a symlink or non-directory.
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let errno = std::io::Error::last_os_error().raw_os_error();
        let is_symlink_swap = errno == Some(libc::ELOOP);
        return Err(is_symlink_swap);
    }
    struct FdGuard(libc::c_int);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            unsafe {
                libc::close(self.0);
            }
        }
    }
    let _fd_guard = FdGuard(fd);
    let mut st = std::mem::MaybeUninit::<libc::stat>::zeroed();
    let rc = unsafe { libc::fstat(fd, st.as_mut_ptr()) };
    if rc != 0 {
        return Err(false);
    }
    let st = unsafe { st.assume_init() };
    if (st.st_dev as u64) != expected_meta.dev() || (st.st_ino as u64) != expected_meta.ino() {
        return Err(false);
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn verify_dir_no_follow_identity(dir_path: &Path, _expected_meta: &fs::Metadata) -> Result<(), bool> {
    match fs::symlink_metadata(dir_path) {
        Ok(m) if m.file_type().is_symlink() => Err(true),
        Ok(m) if m.file_type().is_dir() => Ok(()),
        _ => Err(false),
    }
}

/// Validates that `cache_root` is NOT a symlink, does NOT overlap any protected application
/// directory (`auth-state`, `plane1-runtime`, `exports`, `.f04-bindings`, or explicit `forbidden_dirs`),
/// and passes `O_NOFOLLOW | O_DIRECTORY` verification when present on disk.
pub fn validate_scoped_cache_root(
    cache_root: &Path,
    forbidden_dirs: &[PathBuf],
) -> Result<Option<PathBuf>, SecurityError> {
    if cache_root.as_os_str().is_empty() {
        return Err(SecurityError::new(
            "CACHE_ROOT_INVALID",
            "Scoped cache root path cannot be empty",
        ));
    }

    if let Some(name) = cache_root.file_name().and_then(|n| n.to_str()) {
        let lower = name.to_ascii_lowercase();
        if FORBIDDEN_CACHE_DIR_NAMES.iter().any(|f| lower == *f) {
            return Err(SecurityError::new(
                "CACHE_ROOT_OVERLAP_FORBIDDEN",
                "Cache root cannot target a protected application state directory",
            ));
        }
    }

    let existing_meta = match fs::symlink_metadata(cache_root) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(SecurityError::new(
                    "CACHE_ROOT_SYMLINK_REJECTED",
                    "Scoped cache root cannot be a symlink",
                ));
            }
            if !meta.file_type().is_dir() {
                return Err(SecurityError::new(
                    "CACHE_ROOT_INVALID",
                    "Scoped cache root is not a regular directory",
                ));
            }
            Some(meta)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => {
            return Err(SecurityError::new(
                "CACHE_ROOT_INVALID",
                "Unable to inspect scoped cache root metadata",
            ));
        }
    };

    let normalized_root = canonicalize_allowing_nonexistent(cache_root).ok_or_else(|| {
        SecurityError::new(
            "CACHE_ROOT_INVALID",
            "Unable to resolve canonical path for scoped cache root",
        )
    })?;

    for forbidden in forbidden_dirs {
        if let Some(norm_forbidden) = canonicalize_allowing_nonexistent(forbidden) {
            if paths_overlap(&normalized_root, &norm_forbidden) {
                return Err(SecurityError::new(
                    "CACHE_ROOT_OVERLAP_FORBIDDEN",
                    "Scoped cache root overlaps protected application data directory",
                ));
            }
        }
    }

    if let Some(meta) = existing_meta {
        if let Err(is_symlink) = verify_dir_no_follow_identity(&normalized_root, &meta) {
            if is_symlink {
                return Err(SecurityError::new(
                    "CACHE_ROOT_SYMLINK_REJECTED",
                    "Scoped cache root failed kernel O_NOFOLLOW verification",
                ));
            }
            return Err(SecurityError::new(
                "CACHE_ROOT_INVALID",
                "Scoped cache root failed directory identity verification",
            ));
        }
        Ok(Some(normalized_root))
    } else {
        Ok(None)
    }
}

#[derive(Debug, Clone)]
struct ScannedCacheFile {
    path: PathBuf,
    size: u64,
    mtime: SystemTime,
}

#[derive(Debug, Default)]
struct CacheWalkResult {
    files: Vec<ScannedCacheFile>,
    subdirs: Vec<(usize, PathBuf)>,
    skipped_symlinks: u64,
    skipped_protected: u64,
    failed_entries: u64,
}

fn walk_cache_dir_no_follow(
    canonical_root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut CacheWalkResult,
) {
    if depth > MAX_CACHE_WALK_DEPTH {
        out.failed_entries = out.failed_entries.saturating_add(1);
        return;
    }

    let dir_meta = match fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(_) => {
            out.failed_entries = out.failed_entries.saturating_add(1);
            return;
        }
    };
    if dir_meta.file_type().is_symlink() {
        out.skipped_symlinks = out.skipped_symlinks.saturating_add(1);
        return;
    }
    if !dir_meta.file_type().is_dir() {
        out.failed_entries = out.failed_entries.saturating_add(1);
        return;
    }
    if let Err(is_symlink_swap) = verify_dir_no_follow_identity(dir, &dir_meta) {
        if is_symlink_swap {
            out.skipped_symlinks = out.skipped_symlinks.saturating_add(1);
        } else {
            out.failed_entries = out.failed_entries.saturating_add(1);
        }
        return;
    }
    if let Ok(canon_dir) = fs::canonicalize(dir) {
        if !canon_dir.starts_with(canonical_root) {
            out.skipped_symlinks = out.skipped_symlinks.saturating_add(1);
            return;
        }
    } else {
        out.failed_entries = out.failed_entries.saturating_add(1);
        return;
    }

    let read_dir = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => {
            out.failed_entries = out.failed_entries.saturating_add(1);
            return;
        }
    };

    for entry_res in read_dir {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => {
                out.failed_entries = out.failed_entries.saturating_add(1);
                continue;
            }
        };
        let entry_path = entry.path();
        let name_lossy = entry.file_name().to_string_lossy().into_owned();
        if is_protected_entry_name(&name_lossy) {
            out.skipped_protected = out.skipped_protected.saturating_add(1);
            continue;
        }

        let meta = match fs::symlink_metadata(&entry_path) {
            Ok(m) => m,
            Err(_) => {
                out.failed_entries = out.failed_entries.saturating_add(1);
                continue;
            }
        };
        if meta.file_type().is_symlink() {
            out.skipped_symlinks = out.skipped_symlinks.saturating_add(1);
            continue;
        }
        if meta.file_type().is_dir() {
            out.subdirs.push((depth + 1, entry_path.clone()));
            walk_cache_dir_no_follow(canonical_root, &entry_path, depth + 1, out);
        } else if meta.file_type().is_file() {
            out.files.push(ScannedCacheFile {
                path: entry_path,
                size: meta.len(),
                mtime: meta.modified().unwrap_or(UNIX_EPOCH),
            });
        }
    }
}

/// Read-only cache usage inspection (never deletes anything, never follows symlinks).
pub fn inspect_scoped_cache(
    cache_root: &Path,
    forbidden_dirs: &[PathBuf],
) -> Result<CacheUsageSummary, SecurityError> {
    let Some(canonical_root) = validate_scoped_cache_root(cache_root, forbidden_dirs)? else {
        return Ok(CacheUsageSummary::default());
    };
    let mut walk = CacheWalkResult::default();
    walk_cache_dir_no_follow(&canonical_root, &canonical_root, 0, &mut walk);
    let total_bytes = walk
        .files
        .iter()
        .fold(0u64, |acc, f| acc.saturating_add(f.size));
    Ok(CacheUsageSummary {
        file_count: walk.files.len() as u64,
        total_bytes,
        skipped_symlinks: walk.skipped_symlinks,
        skipped_protected: walk.skipped_protected,
    })
}

fn remove_regular_cache_file_safe(canonical_root: &Path, path: &Path) -> Result<(), ()> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if is_protected_entry_name(name) {
        return Err(());
    }
    let meta = fs::symlink_metadata(path).map_err(|_| ())?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(());
    }
    let parent = path.parent().ok_or(())?;
    let canon_parent = fs::canonicalize(parent).map_err(|_| ())?;
    if !canon_parent.starts_with(canonical_root) {
        return Err(());
    }
    fs::remove_file(path).map_err(|_| ())
}

/// Runs 3-pass scoped cache self-cleanup strictly inside `cache_root`:
/// 1. Pass 1: Remove regular files older than `policy.ttl`.
/// 2. Pass 2: If remaining bytes exceed `policy.max_bytes`, remove oldest `(mtime, path)` until within cap.
/// 3. Pass 3: Remove empty subdirectories strictly inside `canonical_root` (deepest first).
pub fn run_scoped_cache_cleanup(
    cache_root: &Path,
    forbidden_dirs: &[PathBuf],
    policy: &CacheCleanupPolicy,
    now: SystemTime,
) -> Result<CacheCleanupReport, SecurityError> {
    let ran_at_ms = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0);

    let Some(canonical_root) = validate_scoped_cache_root(cache_root, forbidden_dirs)? else {
        return Ok(CacheCleanupReport {
            cache_scope: CACHE_SCOPE_LABEL.to_string(),
            deleted_files: 0,
            deleted_bytes: 0,
            deleted_empty_dirs: 0,
            remaining_files: 0,
            remaining_bytes: 0,
            skipped_symlinks: 0,
            skipped_protected: 0,
            failed_entries: 0,
            ttl_secs: policy.ttl.as_secs(),
            max_bytes: policy.max_bytes,
            ran_at_ms,
        });
    };

    let mut walk = CacheWalkResult::default();
    walk_cache_dir_no_follow(&canonical_root, &canonical_root, 0, &mut walk);

    let mut deleted_files: u64 = 0;
    let mut deleted_bytes: u64 = 0;
    let mut failed_entries = walk.failed_entries;
    let mut survivors: Vec<ScannedCacheFile> = Vec::with_capacity(walk.files.len());

    // Pass 1: TTL expiry
    for file in walk.files {
        let age = now.duration_since(file.mtime).unwrap_or(Duration::ZERO);
        if age > policy.ttl {
            if remove_regular_cache_file_safe(&canonical_root, &file.path).is_ok() {
                deleted_files = deleted_files.saturating_add(1);
                deleted_bytes = deleted_bytes.saturating_add(file.size);
            } else {
                failed_entries = failed_entries.saturating_add(1);
                survivors.push(file);
            }
        } else {
            survivors.push(file);
        }
    }

    // Pass 2: Oldest-first capacity enforcement (`<= policy.max_bytes`)
    let mut remaining_bytes: u64 = survivors
        .iter()
        .fold(0u64, |acc, f| acc.saturating_add(f.size));
    if remaining_bytes > policy.max_bytes {
        survivors.sort_by(|a, b| a.mtime.cmp(&b.mtime).then_with(|| a.path.cmp(&b.path)));
        let mut kept: Vec<ScannedCacheFile> = Vec::with_capacity(survivors.len());
        for file in survivors {
            if remaining_bytes > policy.max_bytes {
                if remove_regular_cache_file_safe(&canonical_root, &file.path).is_ok() {
                    deleted_files = deleted_files.saturating_add(1);
                    deleted_bytes = deleted_bytes.saturating_add(file.size);
                    remaining_bytes = remaining_bytes.saturating_sub(file.size);
                } else {
                    failed_entries = failed_entries.saturating_add(1);
                    kept.push(file);
                }
            } else {
                kept.push(file);
            }
        }
        survivors = kept;
    }

    // Pass 3: Remove empty subdirectories strictly inside `canonical_root` (deepest-first)
    let mut deleted_empty_dirs: u64 = 0;
    walk.subdirs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, subdir) in walk.subdirs {
        if subdir == canonical_root {
            continue;
        }
        let name = subdir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        if is_protected_entry_name(name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&subdir) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            continue;
        }
        if verify_dir_no_follow_identity(&subdir, &meta).is_err() {
            continue;
        }
        // PR-A-S2-03: Re-verify full canonical ancestor prefix before removing empty subdirectory.
        let Ok(canonical_subdir) = fs::canonicalize(&subdir) else {
            continue;
        };
        if canonical_subdir == canonical_root || !canonical_subdir.starts_with(&canonical_root) {
            continue;
        }
        let is_empty = fs::read_dir(&subdir)
            .map(|mut rd| rd.next().is_none())
            .unwrap_or(false);
        if is_empty && fs::remove_dir(&subdir).is_ok() {
            deleted_empty_dirs = deleted_empty_dirs.saturating_add(1);
        }
    }

    Ok(CacheCleanupReport {
        cache_scope: CACHE_SCOPE_LABEL.to_string(),
        deleted_files,
        deleted_bytes,
        deleted_empty_dirs,
        remaining_files: survivors.len() as u64,
        remaining_bytes,
        skipped_symlinks: walk.skipped_symlinks,
        skipped_protected: walk.skipped_protected,
        failed_entries,
        ttl_secs: policy.ttl.as_secs(),
        max_bytes: policy.max_bytes,
        ran_at_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;
    use tempfile::TempDir;

    fn write_file_with_size(path: &Path, byte_len: usize) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        let mut f = File::create(path).expect("create file");
        f.write_all(&vec![b'x'; byte_len]).expect("write bytes");
        f.flush().expect("flush");
    }

    #[cfg(target_os = "macos")]
    fn set_file_mtime_secs_ago(path: &Path, secs_ago: u64) {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("now")
            .as_secs();
        let target_secs = now_secs.saturating_sub(secs_ago) as libc::time_t;
        let tv = [
            libc::timeval {
                tv_sec: target_secs,
                tv_usec: 0,
            },
            libc::timeval {
                tv_sec: target_secs,
                tv_usec: 0,
            },
        ];
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c_path = CString::new(path.as_os_str().as_bytes()).expect("cstr");
        let rc = unsafe { libc::utimes(c_path.as_ptr(), tv.as_ptr()) };
        assert_eq!(rc, 0, "utimes should succeed for {}", path.display());
    }

    #[test]
    fn test_e_w4a_06_scoped_cache_cleanup_blocks_symlinks_protects_state_files_and_enforces_ttl_and_cap()
    {
        let tmp = TempDir::new().expect("tempdir");
        let app_data = tmp.path().join("app-data");
        let auth_state = app_data.join("auth-state");
        let plane1_runtime = app_data.join("plane1-runtime");
        let exports = app_data.join("exports");
        fs::create_dir_all(&auth_state).expect("auth_state");
        fs::create_dir_all(&plane1_runtime).expect("plane1_runtime");
        fs::create_dir_all(&exports).expect("exports");

        let forbidden = vec![auth_state.clone(), plane1_runtime.clone(), exports.clone()];
        let cache_root = tmp.path().join("app-cache").join(CACHE_SUBDIR_NAME);
        fs::create_dir_all(&cache_root).expect("cache_root");

        // Outside target that symlink points to — MUST remain 100% intact!
        let outside_dir = tmp.path().join("outside-victim");
        fs::create_dir_all(&outside_dir).expect("outside_dir");
        let outside_secret = outside_dir.join("do-not-delete.txt");
        write_file_with_size(&outside_secret, 128);

        // 1. Expired TTL file inside nested subdir (will also make subdir empty for Pass 3!)
        let expired_file = cache_root.join("old-subdir").join("expired.bin");
        write_file_with_size(&expired_file, 100);
        #[cfg(target_os = "macos")]
        set_file_mtime_secs_ago(&expired_file, 3600);

        // 2. Non-expired files exceeding max_bytes (250B cap; 3 files x 120B = 360B -> oldest deleted)
        let cap_old = cache_root.join("cap-old.bin");
        let cap_mid = cache_root.join("cap-mid.bin");
        let cap_new = cache_root.join("cap-new.bin");
        write_file_with_size(&cap_old, 120);
        write_file_with_size(&cap_mid, 120);
        write_file_with_size(&cap_new, 120);
        #[cfg(target_os = "macos")]
        {
            set_file_mtime_secs_ago(&cap_old, 300);
            set_file_mtime_secs_ago(&cap_mid, 120);
            set_file_mtime_secs_ago(&cap_new, 10);
        }

        // 3. Protected sensitive filenames accidentally dropped inside cache dir — MUST NOT be deleted!
        let protected_revoke = cache_root.join("pending_revoke.json");
        let protected_clean = cache_root.join("clean_exit_marker.json");
        let protected_keychain = cache_root.join("login.keychain-db");
        let protected_bindings_dir = cache_root.join(".f04-bindings");
        write_file_with_size(&protected_revoke, 64);
        write_file_with_size(&protected_clean, 64);
        write_file_with_size(&protected_keychain, 64);
        fs::create_dir_all(&protected_bindings_dir).expect("bindings dir");
        write_file_with_size(&protected_bindings_dir.join("a.binding.json"), 64);
        #[cfg(target_os = "macos")]
        {
            set_file_mtime_secs_ago(&protected_revoke, 9999);
            set_file_mtime_secs_ago(&protected_clean, 9999);
            set_file_mtime_secs_ago(&protected_keychain, 9999);
        }

        // 4. Symlinks pointing outside cache root (both file symlink and directory symlink)
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_secret, cache_root.join("escape-file-link.bin"))
                .expect("file symlink");
            std::os::unix::fs::symlink(&outside_dir, cache_root.join("escape-dir-link"))
                .expect("dir symlink");
        }

        let policy = CacheCleanupPolicy {
            ttl: Duration::from_secs(600),
            max_bytes: 250,
        };
        let report = run_scoped_cache_cleanup(&cache_root, &forbidden, &policy, SystemTime::now())
            .expect("cleanup must succeed");

        assert_eq!(report.cache_scope, CACHE_SCOPE_LABEL);
        assert!(!expired_file.exists(), "TTL-expired file must be deleted");
        assert!(
            !cache_root.join("old-subdir").exists(),
            "Empty subdir after Pass 1 must be removed in Pass 3"
        );
        assert!(!cap_old.exists(), "Oldest over-cap file must be deleted");
        assert!(cap_mid.exists() && cap_new.exists(), "Newer files within cap remain");
        assert!(
            report.remaining_bytes <= policy.max_bytes,
            "Remaining bytes ({}) must be <= cap ({})",
            report.remaining_bytes,
            policy.max_bytes
        );
        assert_eq!(report.deleted_files, 2);
        assert_eq!(report.deleted_bytes, 220);
        assert_eq!(report.deleted_empty_dirs, 1);
        assert!(
            report.skipped_protected >= 4,
            "Protected state files & dirs must be skipped"
        );
        assert!(protected_revoke.exists());
        assert!(protected_clean.exists());
        assert!(protected_keychain.exists());
        assert!(protected_bindings_dir.join("a.binding.json").exists());

        #[cfg(unix)]
        {
            assert!(
                report.skipped_symlinks >= 2,
                "Both file and dir symlinks must be counted as skipped"
            );
            assert!(
                outside_secret.exists(),
                "Symlink target outside cache root MUST stay 100% untouched"
            );
        }

        // 5. Cache root itself being a symlink -> HARD REJECT!
        #[cfg(unix)]
        {
            let symlink_root = tmp.path().join("symlink-cache-root");
            std::os::unix::fs::symlink(&outside_dir, &symlink_root).expect("root symlink");
            let err = run_scoped_cache_cleanup(&symlink_root, &forbidden, &policy, SystemTime::now())
                .expect_err("symlink cache root must fail closed");
            assert_eq!(err.code, "CACHE_ROOT_SYMLINK_REJECTED");
            assert!(outside_secret.exists());
        }

        // 6. Cache root overlapping auth-state / plane1-runtime / exports -> HARD REJECT!
        for bad_root in [&auth_state, &plane1_runtime, &exports, &auth_state.join("nested")] {
            let err = run_scoped_cache_cleanup(bad_root, &forbidden, &policy, SystemTime::now())
                .expect_err("overlapping cache root must fail closed");
            assert_eq!(err.code, "CACHE_ROOT_OVERLAP_FORBIDDEN");
        }
    }

    #[test]
    fn test_e_w4a_07_zero_ps_memory_diagnostics_and_sanitized_dto_contains_no_paths_or_secrets() {
        let host_pid = std::process::id();
        let usage = query_process_memory_bytes(host_pid);
        #[cfg(target_os = "macos")]
        {
            let u = usage.expect("macOS proc_pid_rusage must succeed for current process");
            assert!(u.rss_bytes > 0, "host_rss_bytes must be > 0 on macOS");
        }

        let snapshot = RuntimeHygieneSnapshot {
            lifecycle_phase: RuntimeLifecyclePhase::RunningManaged,
            runtime_ownership: "managed".to_string(),
            accept_first_mouse_enabled: true,
            idle_timeout_secs: DEFAULT_IDLE_HIBERNATE_SECS,
            idle_elapsed_secs: 12,
            hibernation_count: 1,
            wake_count: 1,
            last_hibernated_at_ms: Some(1_700_000_000_000),
            last_woke_at_ms: Some(1_700_000_010_000),
            active_fetch_count: 0,
            active_sse_count: 0,
            in_flight_human_confirms: 0,
            host_pid,
            managed_runtime_pid: None,
            host_rss_bytes: usage.map(|u| u.rss_bytes),
            host_phys_footprint_bytes: usage.map(|u| u.phys_footprint_bytes),
            managed_rss_bytes: None,
            managed_phys_footprint_bytes: None,
            cache_scope: CACHE_SCOPE_LABEL.to_string(),
            cache_bytes: 0,
            cache_files: 0,
            cache_max_bytes: DEFAULT_CACHE_MAX_BYTES,
            cache_ttl_secs: DEFAULT_CACHE_TTL_SECS,
            last_cleanup: None,
            refreshed_session_view: None,
        };
        let json = serde_json::to_string(&snapshot).expect("serialize snapshot");
        for forbidden in ["/Users/", "session_token", "bearer", "hmac"] {
            assert!(
                !json.to_ascii_lowercase().contains(&forbidden.to_ascii_lowercase()),
                "RuntimeHygieneSnapshot JSON must never contain '{}'",
                forbidden
            );
        }

        // Source-level zero-`ps` check on production portion of runtime_hygiene.rs
        let self_src = fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/runtime_hygiene.rs"),
        )
        .expect("read runtime_hygiene.rs");
        let prod_src = self_src.split("#[cfg(test)]").next().unwrap_or(&self_src);
        let ps_bin = ["/bin/", "ps"].concat();
        let ps_cmd = ["Command::new(", "\"ps\""].concat();
        assert!(!prod_src.contains(&ps_bin), "production code must not invoke ps binary");
        assert!(!prod_src.contains(&ps_cmd), "production code must not spawn ps command");
    }
}
