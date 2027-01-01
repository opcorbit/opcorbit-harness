//! W4 PR-b: ECDSA P-256 + SHA-256 Verified Auto-Updater with Fail-Closed Default-Off.
//!
//! Security & Supply-Chain Invariants Enforced:
//! - Fail-Closed default-off provisioning (`UpdaterProvisioning::Unconfigured` when compile-time
//!   `OPCORBIT_UPDATER_PUBKEY_HEX` / `OPCORBIT_UPDATER_MANIFEST_URL` are unset; Release builds
//!   NEVER allow WebView IPC or runtime env vars to override pinned keys or endpoints).
//! - Strict HTTPS allowlist + anti-SSRF validator (`url = "2"`): rejects non-HTTPS, userinfo,
//!   non-443 ports, IPv4/IPv6 literals, `localhost`, `.local`, `.internal`, RFC1918/link-local,
//!   and any host outside compile-time `ALLOWED_UPDATE_HOSTS`.
//! - Ephemeral streaming macOS `NSURLSessionDataDelegate` (`URLCache = None`,
//!   `HTTPCookieStorage = None`, 30s request / 300s resource timeout, default strict TLS):
//!   per-hop redirect allowlist validation (<= 3 hops) calling `completion_handler(null)` +
//!   `task.cancel()` on violation, mid-stream byte-cap cancellation, and RAII `UrlSessionGuard`
//!   calling `invalidateAndCancel()` on drop.
//! - Injective 10-line canonical signed payload (`OPCORBIT-DESKTOP-UPDATE-V1`) rejecting control
//!   characters before formatting, verified via macOS `Security.framework` ECDSA P-256
//!   (`kSecKeyAlgorithmECDSASignatureMessageX962SHA256`, ASN.1 DER X9.62) + strict SemVer
//!   anti-downgrade + `NSProcessInfo::operatingSystemVersion()` `min_os_version` gate.
//! - Pre-extract pure-Rust ZIP EOCD/Central Directory/LFH + macOS system `libz` real DEFLATE
//!   inflation byte-cap gate (`R2-P1-01`): kills forged-header Zip Bombs, symlink-follow
//!   write-through (`S_IFLNK` ancestor match), `..`, `._*`, `__MACOSX/`, and special Unix modes
//!   BEFORE `/usr/bin/ditto -xk --noqtn --norsrc` touches disk.
//! - Running-`.app` trust-anchor `codesign` via `Security.framework` (`SecCodeCopySelf`,
//!   `SecCodeCopySigningInformation` with `kSecCSSigningInformation`,
//!   `SecCodeCopyDesignatedRequirement`, `SecStaticCodeCheckValidityWithErrors` with
//!   `kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate`) blocking
//!   formal -> ad-hoc downgrade (`R2-S2-01`).
//! - Single-flight `install_in_progress`, consume-on-claim CSPRNG `pending_token`, same-volume
//!   staging dir inside `current_app.parent()` (eliminates `EXDEV`), native OS confirmation
//!   (`CFUserNotificationDisplayAlert`, default Cancel), pre-rename revocation re-check (`G-S2-06`),
//!   atomic double `rename` with rollback + backup cleanup, idempotent `handle_app_exit()`, and
//!   unconditional `app.exit(0)` even if `/usr/bin/open -n` fails (zero zombie state).

use crate::security::{SecurityError, APP_IDENTIFIER};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};


pub const UPDATER_BUNDLE_ID: &str = APP_IDENTIFIER;
pub const UPDATER_SIGNATURE_ALG: &str = "ecdsa-p256-sha256-x962";
pub const UPDATER_CANONICAL_HEADER: &str = "OPCORBIT-DESKTOP-UPDATE-V1";
pub const ALLOWED_UPDATE_HOSTS: &[&str] = &["updates.opcorbit.ai", "releases.opcorbit.ai"];

pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024; // 64 KiB
pub const MAX_ARTIFACT_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
pub const MAX_ARCHIVE_ENTRIES: usize = 20_000;
pub const DEFAULT_MAX_UNCOMPRESSED_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB
pub const MAX_HTTP_REDIRECTS: usize = 3;
pub const MAX_RELEASE_NOTES_CHARS: usize = 2_048;

pub const UPDATER_WORKSPACE_DIR_NAME: &str = ".opcorbit-desktop-updater-ws";
pub const UPDATER_LOCK_FILE_NAME: &str = ".lock";
pub const UPDATER_TX_FILE_NAME: &str = "tx.json";
pub const UPDATER_STAGE_SUBDIR_PREFIX: &str = "stage-";
pub const UPDATER_BACKUP_PREFIX: &str = ".OpcOrbit-Desktop.backup-";

pub const NOT_CONFIGURED_MESSAGE: &str = "未配置发布公钥（Fail-Closed 默认关闭）";

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1)
}

pub fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_csprng_hex(num_bytes: usize) -> Result<String, SecurityError> {
    let mut buf = vec![0u8; num_bytes];
    getrandom::fill(&mut buf).map_err(|_| {
        SecurityError::new("UPDATER_ENTROPY_FAILED", "Failed to generate CSPRNG bytes")
    })?;
    Ok(hex::encode(buf))
}

// ============================================================================
// 1. Provisioning & Closed IPC DTOs (Fail-Closed Default-Off)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedUpdateConfig {
    pub pubkey_uncompressed_x963: [u8; 65],
    pub manifest_url: String,
    pub allowed_hosts: Vec<String>,
    pub require_team_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdaterProvisioning {
    Unconfigured,
    Configured(PinnedUpdateConfig),
}

impl UpdaterProvisioning {
    /// Reads ONLY compile-time constants (`option_env!`).
    /// Strictly NEVER reads runtime environment variables or WebView IPC overrides.
    pub fn from_compile_time_env() -> Self {
        let Some(pubkey_hex) = option_env!("OPCORBIT_UPDATER_PUBKEY_HEX") else {
            return Self::Unconfigured;
        };
        let Some(manifest_url) = option_env!("OPCORBIT_UPDATER_MANIFEST_URL") else {
            return Self::Unconfigured;
        };
        let require_team_id = option_env!("OPCORBIT_UPDATER_REQUIRE_TEAM_ID")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let Ok(pubkey) = parse_p256_uncompressed_pubkey_hex(pubkey_hex) else {
            return Self::Unconfigured;
        };
        if validate_release_update_url(manifest_url, ALLOWED_UPDATE_HOSTS).is_err() {
            return Self::Unconfigured;
        }
        Self::Configured(PinnedUpdateConfig {
            pubkey_uncompressed_x963: pubkey,
            manifest_url: manifest_url.trim().to_string(),
            allowed_hosts: ALLOWED_UPDATE_HOSTS
                .iter()
                .map(|h| (*h).to_string())
                .collect(),
            require_team_id,
        })
    }

    #[cfg(test)]
    pub fn for_test(config: PinnedUpdateConfig) -> Self {
        Self::Configured(config)
    }
}

pub fn parse_p256_uncompressed_pubkey_hex(raw: &str) -> Result<[u8; 65], SecurityError> {
    let trimmed = raw.trim();
    if trimmed.len() != 130 {
        return Err(SecurityError::new(
            "UPDATER_PUBKEY_INVALID",
            "ECDSA P-256 uncompressed X9.63 public key must be 130 hex chars (65 bytes)",
        ));
    }
    let decoded = hex::decode(trimmed).map_err(|_| {
        SecurityError::new(
            "UPDATER_PUBKEY_INVALID",
            "ECDSA P-256 public key hex is malformed",
        )
    })?;
    if decoded.len() != 65 || decoded[0] != 0x04 {
        return Err(SecurityError::new(
            "UPDATER_PUBKEY_INVALID",
            "ECDSA P-256 public key must be 65-byte uncompressed X9.63 (0x04 prefix)",
        ));
    }
    let mut out = [0u8; 65];
    out.copy_from_slice(&decoded);
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum UpdaterAction {
    GetStatus,
    Check,
    ConfirmInstallAndRelaunch { pending_token: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdaterStateKind {
    NotConfigured,
    Idle,
    UpToDate,
    UpdateAvailable,
    Installing,
    Relaunching,
}

/// Sanitized update summary safe for WebView display (ZERO filesystem paths, ZERO auth secrets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingUpdateSummary {
    pub channel: String,
    pub version: String,
    pub pub_date: String,
    pub min_os_version: String,
    pub arch: String,
    pub artifact_sha256_prefix: String,
    pub artifact_sha256: String,
    pub artifact_size_bytes: u64,
    pub release_notes: String,
    pub pending_token: String,
}

/// Strictly sanitized updater status DTO returned by `desktop_updater_action`.
/// Contains ZERO raw filesystem paths, ZERO session tokens, ZERO bearer assertions, ZERO HMAC secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdaterStatusSnapshot {
    pub configured: bool,
    pub state: UpdaterStateKind,
    pub current_version: String,
    pub update_available: bool,
    pub reason_code: Option<String>,
    pub message: String,
    pub pending_update: Option<PendingUpdateSummary>,
    pub checked_at_ms: Option<u64>,
    pub cleaned_stale_staging_dirs: u64,
}


pub mod archive;
pub mod macos_security;
pub mod manifest;
pub mod swap;
pub mod transport;

pub use archive::{preflight_verify_zip_archive, ZipPreflightSummary};
pub use macos_security::{
    evaluate_codesign_trust_anchor_policy, verify_candidate_app_codesign,
    verify_ecdsa_p256_signature,
};
pub use manifest::{
    build_canonical_manifest_payload, current_macos_version, evaluate_version_and_os_gates,
    parse_os_version_triplet, sanitize_release_notes, validate_der_ecdsa_signature_structure,
    validate_release_update_url, validate_update_url_with_policy, OsVersionTriplet,
    SignedUpdateManifest, UrlValidationPolicy, VersionCompareDecision,
};
pub use swap::{
    atomic_swap_app_bundle_transactional, check_parent_dir_writable, ensure_updater_workspace_dir,
    extract_verified_zip_with_ditto, post_extract_verify_app_bundle,
    prompt_native_os_update_confirmation, read_tx_record, resolve_app_bundle_from_exe_path,
    sweep_owned_workspace_dirs, write_tx_record_atomic, StagingGuard, UpdaterFsLockGuard,
    UpdaterTxRecord, UpdaterTxState,
};
pub use transport::{default_updater_transport, StreamDownloadReceipt, UpdaterTransport};

#[cfg(test)]
mod tests;

// ============================================================================
// 10. UpdaterManager State Machine (Single-Flight, Token Lifecycle, No-Zombie Exit)
// ============================================================================

#[derive(Debug, Clone)]
struct PendingVerifiedUpdate {
    pending_token: String,
    bound_session_generation: u64,
    manifest: SignedUpdateManifest,
    checked_at_ms: u64,
}

impl PendingVerifiedUpdate {
    fn to_summary(&self) -> PendingUpdateSummary {
        let sha_prefix = self.manifest.artifact_sha256
            [..16.min(self.manifest.artifact_sha256.len())]
            .to_string();
        PendingUpdateSummary {
            channel: self.manifest.channel.clone(),
            version: self.manifest.version.clone(),
            pub_date: self.manifest.pub_date.clone(),
            min_os_version: self.manifest.min_os_version.clone(),
            arch: self.manifest.arch.clone(),
            artifact_sha256_prefix: sha_prefix,
            artifact_sha256: self.manifest.artifact_sha256.clone(),
            artifact_size_bytes: self.manifest.artifact_size_bytes,
            release_notes: sanitize_release_notes(self.manifest.release_notes.as_deref()),
            pending_token: self.pending_token.clone(),
        }
    }
}

#[derive(Debug, Default)]
struct UpdaterInnerState {
    install_in_progress: bool,
    pending: Option<PendingVerifiedUpdate>,
    last_checked_at_ms: Option<u64>,
    last_state: Option<UpdaterStateKind>,
    last_cleaned_stale_dirs: u64,
    revoke_clear_seq: u64,
}

struct InstallFlightGuard<'a> {
    state: &'a Mutex<UpdaterInnerState>,
    claimed_revoke_seq: u64,
    completed_relaunch: bool,
    restore_pending: Option<PendingVerifiedUpdate>,
}

impl Drop for InstallFlightGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.install_in_progress = false;
            if let Some(pending) = self.restore_pending.take() {
                if guard.revoke_clear_seq == self.claimed_revoke_seq && guard.pending.is_none() {
                    guard.pending = Some(pending);
                    guard.last_state = Some(UpdaterStateKind::UpdateAvailable);
                } else {
                    guard.last_state = Some(UpdaterStateKind::Idle);
                }
            } else if !self.completed_relaunch {
                // PR-B-S2-01: Never leave last_state stuck at `Installing` on error/abort!
                guard.last_state = Some(UpdaterStateKind::Idle);
            }
        }
    }
}

/// Injectable platform hooks so production runs real macOS OS APIs while unit tests
/// exercise EVERY failure mode cleanly without mutating real running binaries.
pub struct UpdaterInstallHooks<'a> {
    pub resolve_app_bundle: Box<dyn Fn() -> Result<PathBuf, SecurityError> + 'a>,
    pub confirm_os_dialog: Box<dyn Fn(&SignedUpdateManifest) -> Result<bool, SecurityError> + 'a>,
    pub verify_session_active: Box<dyn Fn() -> Result<(), SecurityError> + 'a>,
    pub verify_codesign: Box<dyn Fn(&Path, Option<&str>) -> Result<(), SecurityError> + 'a>,
    /// `None` uses native macOS `renamex_np(RENAME_SWAP)` with transactional two-step fallback.
    pub rename_bundle: Option<Box<dyn FnMut(&Path, &Path) -> std::io::Result<()> + 'a>>,
    pub on_prepare_exit: Box<dyn Fn() + 'a>,
    pub relaunch_app: Box<dyn Fn(&Path) -> Result<(), SecurityError> + 'a>,
    pub exit_process: Box<dyn Fn(i32) + 'a>,
    pub max_artifact_bytes: u64,
    pub max_uncompressed_bytes: u64,
}

pub fn default_relaunch_macos_app(app_path: &Path) -> Result<(), SecurityError> {
    let status = Command::new("/usr/bin/open")
        .arg("-n")
        .arg(app_path)
        .status()
        .map_err(|_| {
            SecurityError::new(
                "UPDATE_RELAUNCH_SPAWN_FAILED",
                "Failed launching /usr/bin/open -n for updated app bundle",
            )
        })?;
    if !status.success() {
        return Err(SecurityError::new(
            "UPDATE_RELAUNCH_NONZERO_EXIT",
            "Updated app relaunch via /usr/bin/open -n exited non-zero",
        ));
    }
    Ok(())
}

pub struct UpdaterManager {
    provisioning: UpdaterProvisioning,
    transport: Arc<dyn UpdaterTransport>,
    url_policy_override: Option<UrlValidationPolicy>,
    current_version: String,
    host_arch: String,
    os_version_override: Option<OsVersionTriplet>,
    state: Mutex<UpdaterInnerState>,
}

impl UpdaterManager {
    pub fn from_compile_time_env() -> Self {
        Self {
            provisioning: UpdaterProvisioning::from_compile_time_env(),
            transport: default_updater_transport(),
            url_policy_override: None,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            host_arch: std::env::consts::ARCH.to_string(),
            os_version_override: None,
            state: Mutex::new(UpdaterInnerState::default()),
        }
    }

    #[cfg(test)]
    pub fn for_test(
        provisioning: UpdaterProvisioning,
        transport: Arc<dyn UpdaterTransport>,
        url_policy_override: Option<UrlValidationPolicy>,
        current_version: impl Into<String>,
        host_arch: impl Into<String>,
        os_version_override: Option<OsVersionTriplet>,
    ) -> Self {
        Self {
            provisioning,
            transport,
            url_policy_override,
            current_version: current_version.into(),
            host_arch: host_arch.into(),
            os_version_override,
            state: Mutex::new(UpdaterInnerState::default()),
        }
    }

    fn effective_url_policy(&self, cfg: &PinnedUpdateConfig) -> UrlValidationPolicy {
        if let Some(ref ov) = self.url_policy_override {
            return ov.clone();
        }
        UrlValidationPolicy::ReleaseStrict {
            allowed_hosts: cfg.allowed_hosts.clone(),
        }
    }

    fn effective_os_version(&self) -> OsVersionTriplet {
        self.os_version_override.unwrap_or_else(current_macos_version)
    }

    fn unconfigured_snapshot(&self, cleaned_stale: u64) -> UpdaterStatusSnapshot {
        UpdaterStatusSnapshot {
            configured: false,
            state: UpdaterStateKind::NotConfigured,
            current_version: self.current_version.clone(),
            update_available: false,
            reason_code: Some("UPDATER_NOT_CONFIGURED".to_string()),
            message: NOT_CONFIGURED_MESSAGE.to_string(),
            pending_update: None,
            checked_at_ms: None,
            cleaned_stale_staging_dirs: cleaned_stale,
        }
    }

    pub fn is_configured(&self) -> bool {
        matches!(self.provisioning, UpdaterProvisioning::Configured(_))
    }

    /// Clears any cached pending update token on session revoke/exit (strictly leaf lock).
    pub fn clear_pending_token(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.pending = None;
            guard.revoke_clear_seq = guard.revoke_clear_seq.saturating_add(1);
            if guard.last_state == Some(UpdaterStateKind::UpdateAvailable) {
                guard.last_state = Some(UpdaterStateKind::Idle);
            }
        }
    }

    /// Sweeps ONLY app-owned `stage-*` subdirs strictly inside `.opcorbit-desktop-updater-ws`
    /// when configured, locally idle, AND non-blocking cross-process `flock` succeeds (`PR-B-P0-01`, `PR-B-P1-03`).
    /// Performs ZERO filesystem operations when `UpdaterProvisioning::Unconfigured`!
    pub fn sweep_stale_staging_if_idle(&self, parent_dir: &Path) -> u64 {
        if !self.is_configured() {
            return 0;
        }
        let can_sweep = self
            .state
            .lock()
            .map(|g| !g.install_in_progress)
            .unwrap_or(false);
        if !can_sweep {
            return 0;
        }
        let cleaned = sweep_owned_workspace_dirs(parent_dir);
        if cleaned > 0 {
            if let Ok(mut g) = self.state.lock() {
                g.last_cleaned_stale_dirs = g.last_cleaned_stale_dirs.saturating_add(cleaned);
            }
        }
        cleaned
    }

    /// 100% read-only status inspection (NEVER performs any filesystem sweep or mutation!).
    pub fn get_status(
        &self,
        session_generation: u64,
    ) -> Result<UpdaterStatusSnapshot, SecurityError> {
        let UpdaterProvisioning::Configured(_) = &self.provisioning else {
            return Ok(self.unconfigured_snapshot(0));
        };

        let mut guard = self.state.lock().map_err(|_| {
            SecurityError::new("UPDATER_LOCK_POISONED", "Updater state mutex poisoned")
        })?;
        // Invalidate pending token if session generation advanced!
        if guard
            .pending
            .as_ref()
            .is_some_and(|p| p.bound_session_generation != session_generation)
        {
            guard.pending = None;
            if guard.last_state == Some(UpdaterStateKind::UpdateAvailable) {
                guard.last_state = Some(UpdaterStateKind::Idle);
            }
        }
        let state = if guard.install_in_progress {
            UpdaterStateKind::Installing
        } else if guard.pending.is_some() {
            UpdaterStateKind::UpdateAvailable
        } else {
            guard.last_state.unwrap_or(UpdaterStateKind::Idle)
        };
        let pending_summary = guard.pending.as_ref().map(PendingVerifiedUpdate::to_summary);
        let message = match state {
            UpdaterStateKind::UpdateAvailable => "已发现并通过 ECDSA P-256 验真的新版本，等待人工确认安装".to_string(),
            UpdaterStateKind::UpToDate => format!("当前已是最新版本 v{}", self.current_version),
            UpdaterStateKind::Installing => "正在下载并校验已签名更新包…".to_string(),
            UpdaterStateKind::Relaunching => "更新已替换完成，正在重启应用…".to_string(),
            UpdaterStateKind::Idle => "自动更新通道已就绪（点击“检查更新”拉取签名清单）".to_string(),
            UpdaterStateKind::NotConfigured => NOT_CONFIGURED_MESSAGE.to_string(),
        };

        Ok(UpdaterStatusSnapshot {
            configured: true,
            state,
            current_version: self.current_version.clone(),
            update_available: pending_summary.is_some(),
            reason_code: None,
            message,
            pending_update: pending_summary,
            checked_at_ms: guard.last_checked_at_ms,
            cleaned_stale_staging_dirs: guard.last_cleaned_stale_dirs,
        })
    }

    pub fn check_for_updates<F>(
        &self,
        session_generation: u64,
        stale_sweep_parent: Option<&Path>,
        verify_session_active: F,
    ) -> Result<UpdaterStatusSnapshot, SecurityError>
    where
        F: Fn() -> Result<(), SecurityError>,
    {
        // PR-B-P0-01: When Unconfigured, return immediately with ZERO filesystem sweep/touch!
        let UpdaterProvisioning::Configured(cfg) = &self.provisioning else {
            return Ok(self.unconfigured_snapshot(0));
        };
        let _cleaned = stale_sweep_parent
            .map(|p| self.sweep_stale_staging_if_idle(p))
            .unwrap_or(0);

        // Ensure no install is concurrently mutating state
        {
            let guard = self.state.lock().map_err(|_| {
                SecurityError::new("UPDATER_LOCK_POISONED", "Updater state mutex poisoned")
            })?;
            if guard.install_in_progress {
                return Err(SecurityError::new(
                    "UPDATE_ALREADY_IN_PROGRESS",
                    "Cannot check for updates while an installation is in progress",
                ));
            }
        }

        let policy = self.effective_url_policy(cfg);
        let manifest_bytes =
            self.transport
                .fetch_manifest_bytes(&cfg.manifest_url, &policy, MAX_MANIFEST_BYTES)?;
        let manifest: SignedUpdateManifest = serde_json::from_slice(&manifest_bytes).map_err(|_| {
            SecurityError::new(
                "UPDATE_MANIFEST_INVALID",
                "Signed update manifest JSON failed schema parsing",
            )
        })?;

        let (canonical, candidate_version, min_os, sig_der) =
            build_canonical_manifest_payload(&manifest, &policy, &self.host_arch)?;

        // Verify real OS ECDSA P-256 signature BEFORE trusting version/release fields!
        verify_ecdsa_p256_signature(&cfg.pubkey_uncompressed_x963, canonical.as_bytes(), &sig_der)?;

        let decision = evaluate_version_and_os_gates(
            &self.current_version,
            &candidate_version,
            min_os,
            self.effective_os_version(),
        )?;

        // Re-verify session remained active & unrevoked across network fetch!
        verify_session_active()?;

        let checked_at = now_unix_ms();
        match decision {
            VersionCompareDecision::UpToDate => {
                let mut guard = self.state.lock().map_err(|_| {
                    SecurityError::new("UPDATER_LOCK_POISONED", "Updater state mutex poisoned")
                })?;
                // G-PRB-S2-05: Re-check install_in_progress before publishing post-network state!
                if guard.install_in_progress {
                    return Err(SecurityError::new(
                        "UPDATE_ALREADY_IN_PROGRESS",
                        "An update installation started while checking for updates",
                    ));
                }
                guard.pending = None;
                guard.last_checked_at_ms = Some(checked_at);
                guard.last_state = Some(UpdaterStateKind::UpToDate);
                Ok(UpdaterStatusSnapshot {
                    configured: true,
                    state: UpdaterStateKind::UpToDate,
                    current_version: self.current_version.clone(),
                    update_available: false,
                    reason_code: None,
                    message: format!("当前已是最新版本 v{}", self.current_version),
                    pending_update: None,
                    checked_at_ms: Some(checked_at),
                    cleaned_stale_staging_dirs: guard.last_cleaned_stale_dirs,
                })
            }
            VersionCompareDecision::UpgradeAvailable => {
                let token = format!("upd_tok_{}", generate_csprng_hex(16)?);
                let pending = PendingVerifiedUpdate {
                    pending_token: token,
                    bound_session_generation: session_generation,
                    manifest,
                    checked_at_ms: checked_at,
                };
                let summary = pending.to_summary();
                let mut guard = self.state.lock().map_err(|_| {
                    SecurityError::new("UPDATER_LOCK_POISONED", "Updater state mutex poisoned")
                })?;
                // G-PRB-S2-05: Re-check install_in_progress before storing new pending token!
                if guard.install_in_progress {
                    return Err(SecurityError::new(
                        "UPDATE_ALREADY_IN_PROGRESS",
                        "An update installation started while checking for updates",
                    ));
                }
                guard.pending = Some(pending);
                guard.last_checked_at_ms = Some(checked_at);
                guard.last_state = Some(UpdaterStateKind::UpdateAvailable);
                Ok(UpdaterStatusSnapshot {
                    configured: true,
                    state: UpdaterStateKind::UpdateAvailable,
                    current_version: self.current_version.clone(),
                    update_available: true,
                    reason_code: None,
                    message: format!(
                        "发现已验真新版本 v{}（SHA-256 {}…），请确认后安装重启",
                        summary.version, summary.artifact_sha256_prefix
                    ),
                    pending_update: Some(summary),
                    checked_at_ms: Some(checked_at),
                    cleaned_stale_staging_dirs: guard.last_cleaned_stale_dirs,
                })
            }
        }
    }

    pub fn confirm_install_and_relaunch(
        &self,
        admitted_session_generation: u64,
        pending_token: &str,
        mut hooks: UpdaterInstallHooks<'_>,
    ) -> Result<UpdaterStatusSnapshot, SecurityError> {
        let UpdaterProvisioning::Configured(cfg) = &self.provisioning else {
            return Err(SecurityError::new(
                "UPDATER_NOT_CONFIGURED",
                "Auto-updater is not configured with a release public key (fail-closed)",
            ));
        };

        if pending_token.trim().is_empty() || pending_token.len() > 128 {
            return Err(SecurityError::new(
                "UPDATE_TOKEN_INVALID",
                "Missing or malformed update confirmation token",
            ));
        }

        // Single-flight gate + atomic consume-on-claim inside short mutex section (`P1-06`).
        let (claimed, claimed_revoke_seq) = {
            let mut guard = self.state.lock().map_err(|_| {
                SecurityError::new("UPDATER_LOCK_POISONED", "Updater state mutex poisoned")
            })?;
            if guard.install_in_progress {
                return Err(SecurityError::new(
                    "UPDATE_ALREADY_IN_PROGRESS",
                    "An update installation is already in progress",
                ));
            }
            let Some(existing) = guard.pending.as_ref() else {
                return Err(SecurityError::new(
                    "UPDATE_TOKEN_INVALID",
                    "No verified pending update token is available",
                ));
            };
            if existing.bound_session_generation != admitted_session_generation
                || !constant_time_eq_bytes(
                    existing.pending_token.as_bytes(),
                    pending_token.as_bytes(),
                )
            {
                return Err(SecurityError::new(
                    "UPDATE_TOKEN_INVALID",
                    "Update confirmation token is invalid, expired, or bound to another session",
                ));
            }
            let taken = guard.pending.take().unwrap();
            guard.install_in_progress = true;
            guard.last_state = Some(UpdaterStateKind::Installing);
            (taken, guard.revoke_clear_seq)
        };

        let mut flight_guard = InstallFlightGuard {
            state: &self.state,
            claimed_revoke_seq,
            completed_relaunch: false,
            restore_pending: None,
        };

        // 1. Pre-download bundle & environment validation (fail-fast BEFORE dialog or network I/O)
        let current_app = (hooks.resolve_app_bundle)()?;
        let parent_dir = current_app.parent().ok_or_else(|| {
            SecurityError::new(
                "UPDATER_REQUIRES_APP_BUNDLE",
                "App bundle has no parent directory",
            )
        })?;
        check_parent_dir_writable(parent_dir)?;

        // 2. Native OS human confirmation dialog (default Cancel; zero disk I/O if cancelled!)
        let confirmed = (hooks.confirm_os_dialog)(&claimed.manifest)?;
        // Re-verify session IMMEDIATELY after OS alert returns!
        (hooks.verify_session_active)()?;
        if !confirmed {
            // Restore pending token ONLY when user explicitly cancelled BEFORE any disk I/O!
            flight_guard.restore_pending = Some(claimed);
            return Err(SecurityError::new(
                "UPDATE_USER_CANCELLED",
                "Update installation cancelled by user in native OS confirmation dialog",
            ));
        }

        // 3. Acquire cross-process flock inside app-owned `.opcorbit-desktop-updater-ws` BEFORE staging!
        let ws_dir = ensure_updater_workspace_dir(parent_dir)?;
        let _fs_lock = UpdaterFsLockGuard::try_acquire(&ws_dir)?.ok_or_else(|| {
            SecurityError::new(
                "UPDATE_ALREADY_IN_PROGRESS",
                "Another process holds the updater workspace lock for this installation directory",
            )
        })?;

        let staging_guard = StagingGuard::create_in_workspace(&ws_dir)?;
        write_tx_record_atomic(
            &ws_dir,
            &UpdaterTxRecord {
                schema_version: 1,
                state: UpdaterTxState::Staging,
                stage_subdir: Some(staging_guard.subdir_name().to_string()),
                backup_name: None,
                target_version: Some(claimed.manifest.version.clone()),
                updated_at_ms: now_unix_ms(),
            },
        )?;
        let staged_zip = staging_guard.path().join("update.zip");
        let extract_dir = staging_guard.path().join("extracted");

        // 4. Stream download + incremental SHA-256 verification
        let policy = self.effective_url_policy(cfg);
        let dl_receipt = self.transport.stream_artifact_to_file(
            &claimed.manifest.artifact_url,
            &staged_zip,
            &policy,
            hooks.max_artifact_bytes,
        )?;
        if dl_receipt.bytes_written != claimed.manifest.artifact_size_bytes
            || !constant_time_eq_bytes(
                dl_receipt.sha256_hex.as_bytes(),
                claimed.manifest.artifact_sha256.as_bytes(),
            )
        {
            return Err(SecurityError::new(
                "UPDATE_SHA256_MISMATCH",
                "Downloaded update artifact SHA-256 digest or byte size does not match signed manifest",
            ));
        }

        // 5. Pre-extract pure-Rust ZIP + macOS system `libz` real inflation gate (`P0-03`, `R2-P1-01`)
        preflight_verify_zip_archive(&staged_zip, hooks.max_uncompressed_bytes)?;

        // 6. Extract via fixed `/usr/bin/ditto -xk --noqtn --norsrc`
        extract_verified_zip_with_ditto(&staged_zip, &extract_dir)?;

        // 7. Defense-in-depth post-extract walk + Info.plist verification
        let staged_app = post_extract_verify_app_bundle(
            &extract_dir,
            &claimed.manifest.version,
            hooks.max_uncompressed_bytes,
        )?;

        // 8. Running-`.app` trust-anchor `codesign` verification (`P0-03`, `R2-S2-01`)
        (hooks.verify_codesign)(&staged_app, cfg.require_team_id.as_deref())?;

        // 9. Pre-rename revocation re-check (`G-S2-06`): abort cleanly with 0 rename if revoked!
        (hooks.verify_session_active)()?;

        // 10. Atomic same-volume swap (`renamex_np(RENAME_SWAP)` -> transactional two-step fallback)
        atomic_swap_app_bundle_transactional(
            &ws_dir,
            &current_app,
            &staged_app,
            Some(staging_guard.subdir_name()),
            &claimed.manifest.version,
            hooks.rename_bundle.as_deref_mut(),
        )?;

        // Drop staging dir BEFORE releasing `_fs_lock` so workspace is spotless
        drop(staging_guard);
        drop(_fs_lock);

        // Update state to Relaunching before handing off to exit
        flight_guard.completed_relaunch = true;
        if let Ok(mut g) = self.state.lock() {
            g.last_state = Some(UpdaterStateKind::Relaunching);
        }

        // 11. Idempotent clean exit + `/usr/bin/open -n` + UNCONDITIONAL `app.exit(0)` (`G-S2-07`)
        (hooks.on_prepare_exit)();
        if let Err(relaunch_err) = (hooks.relaunch_app)(&current_app) {
            // Log ONLY redacted error code (ZERO raw paths!) and STILL exit(0) so app never zombies!
            eprintln!(
                "[opcorbit-updater] relaunch warning code={}",
                relaunch_err.code
            );
        }
        (hooks.exit_process)(0);

        Ok(UpdaterStatusSnapshot {
            configured: true,
            state: UpdaterStateKind::Relaunching,
            current_version: self.current_version.clone(),
            update_available: false,
            reason_code: None,
            message: format!(
                "已验证并替换至 v{}，正在重启应用…",
                claimed.manifest.version
            ),
            pending_update: None,
            checked_at_ms: Some(claimed.checked_at_ms),
            cleaned_stale_staging_dirs: 0,
        })
    }
}
