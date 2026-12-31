//! ADR-2 / E04 Desktop Auth State Skeleton:
//! - Physical partitioning by `issuerFingerprint` (64-char lowercase hex SHA-256)
//! - Partitioned Keychain slot abstraction (zero cross-deployment leakage)
//! - `clean_exit_marker` atomic sentinel state machine (dirty-before-activate, fail-closed on dirty/missing/corrupted)
//! - 6-breakpoint revocation write-lock state machine (`pending_revoke.json`, partitioned by `issuerFingerprint`)

use crate::security::{compute_sha256_hex, SecurityError};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[cfg(target_os = "macos")]
use std::os::unix::fs::OpenOptionsExt;

#[cfg(target_os = "macos")]
const MACOS_O_NOFOLLOW: i32 = 0x0100;

pub const AUTH_STATE_SCHEMA_VERSION: u32 = 1;
pub const CLEAN_EXIT_MARKER_FILENAME: &str = "clean_exit_marker.json";
pub const PENDING_REVOKE_LOCK_FILENAME: &str = "pending_revoke.json";

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Validates an `issuerFingerprint`: strictly 64 lowercase hexadecimal characters (SHA-256).
/// Prevents path traversal, uppercase/mixed-case aliasing, and cross-partition collisions.
pub fn validate_issuer_fingerprint(fingerprint: &str) -> Result<String, SecurityError> {
    let trimmed = fingerprint.trim();
    if trimmed.len() != 64
        || !trimmed
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(SecurityError::new(
            "INVALID_ISSUER_FINGERPRINT",
            "issuerFingerprint must be a lowercase 64-char SHA-256 hex digest",
        ));
    }
    Ok(trimmed.to_string())
}

/// Deterministically derives the 64-char lowercase hex `issuerFingerprint` for a deployment.
pub fn compute_issuer_fingerprint(issuer_origin: &str, deployment_id: &str) -> String {
    let canonical = format!(
        "{}|{}",
        issuer_origin.trim().trim_end_matches('/').to_ascii_lowercase(),
        deployment_id.trim()
    );
    compute_sha256_hex(canonical.as_bytes())
}

/// Partitioned Keychain service/account coordinates for macOS Keychain ACL isolation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeychainSlotDescriptor {
    pub service: String,
    pub account: String,
    pub issuer_fingerprint: String,
}

impl KeychainSlotDescriptor {
    pub fn for_issuer(issuer_fingerprint: &str) -> Result<Self, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        Ok(Self {
            service: format!("com.opcorbit.harness.desktop.issuer.{}", fp),
            account: "session_bundle".to_string(),
            issuer_fingerprint: fp,
        })
    }
}

/// Secret credential bundle held strictly inside Rust memory / partitioned Keychain slot.
/// Never serialized into any IPC response sent to the WebView.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionedCredentialBundle {
    pub issuer_fingerprint: String,
    pub principal_summary: String,
    pub bearer_assertion: String,
    pub policy_epoch: u64,
    pub control_epoch: u64,
}

/// Trait abstracting partitioned Keychain storage per `issuerFingerprint`.
pub trait PartitionedKeychainStore: Send + Sync {
    fn put_bundle(&self, bundle: PartitionedCredentialBundle) -> Result<(), SecurityError>;
    fn get_bundle(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<Option<PartitionedCredentialBundle>, SecurityError>;
    fn delete_bundle(&self, issuer_fingerprint: &str) -> Result<bool, SecurityError>;
    fn has_bundle(&self, issuer_fingerprint: &str) -> Result<bool, SecurityError>;
}

/// Deterministic in-memory partitioned Keychain store keyed strictly by validated 64-char `issuerFingerprint`.
pub struct InMemoryPartitionedKeychain {
    slots: Mutex<HashMap<String, PartitionedCredentialBundle>>,
}

impl Default for InMemoryPartitionedKeychain {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryPartitionedKeychain {
    pub fn new() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
        }
    }
}

impl PartitionedKeychainStore for InMemoryPartitionedKeychain {
    fn put_bundle(&self, bundle: PartitionedCredentialBundle) -> Result<(), SecurityError> {
        let fp = validate_issuer_fingerprint(&bundle.issuer_fingerprint)?;
        let mut guard = self.slots.lock().map_err(|_| {
            SecurityError::new("KEYCHAIN_LOCK_POISONED", "Keychain slot lock poisoned")
        })?;
        guard.insert(
            fp.clone(),
            PartitionedCredentialBundle {
                issuer_fingerprint: fp,
                ..bundle
            },
        );
        Ok(())
    }

    fn get_bundle(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<Option<PartitionedCredentialBundle>, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let guard = self.slots.lock().map_err(|_| {
            SecurityError::new("KEYCHAIN_LOCK_POISONED", "Keychain slot lock poisoned")
        })?;
        Ok(guard.get(&fp).cloned())
    }

    fn delete_bundle(&self, issuer_fingerprint: &str) -> Result<bool, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let mut guard = self.slots.lock().map_err(|_| {
            SecurityError::new("KEYCHAIN_LOCK_POISONED", "Keychain slot lock poisoned")
        })?;
        Ok(guard.remove(&fp).is_some())
    }

    fn has_bundle(&self, issuer_fingerprint: &str) -> Result<bool, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let guard = self.slots.lock().map_err(|_| {
            SecurityError::new("KEYCHAIN_LOCK_POISONED", "Keychain slot lock poisoned")
        })?;
        Ok(guard.contains_key(&fp))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CleanExitState {
    Clean,
    Dirty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanExitMarkerRecord {
    pub schema_version: u32,
    pub issuer_fingerprint: String,
    pub state: CleanExitState,
    pub boot_generation: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CleanExitInspectStatus {
    Clean,
    Dirty,
    Missing,
    Corrupted,
}

impl CleanExitInspectStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Clean => "clean",
            Self::Dirty => "dirty",
            Self::Missing => "missing",
            Self::Corrupted => "corrupted",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoAuthEligibility {
    Eligible {
        boot_generation: u64,
    },
    Blocked {
        code: &'static str,
        reason: String,
        clean_exit_status: CleanExitInspectStatus,
        pending_revoke_locked: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokeLockPhase {
    /// Breakpoint 1/2: lock durably written to disk before Keychain deletion or UI clear.
    LockPersisted,
    /// Breakpoint 3: Keychain & in-memory credentials wiped before `/control/v1/revoke` push.
    CredentialsWiped,
    /// Breakpoint 4: `/control/v1/revoke` push failed with timeout/network error or 5xx.
    PushRetryRequired,
    /// Breakpoint 5: `/control/v1/revoke` returned 401/403; zero old Bearer retained, awaiting native re-auth.
    ReauthRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingRevokeLock {
    pub schema_version: u32,
    pub issuer_fingerprint: String,
    pub tenant_id: String,
    pub actor_id: String,
    pub target_control_epoch: u64,
    pub reason: String,
    pub phase: RevokeLockPhase,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub last_attempt_status: Option<u16>,
    pub last_error: Option<String>,
    pub old_bearer_retained: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevokePushOutcome {
    NetworkTimeout { detail: String },
    ServerError { status: u16, detail: String },
    AuthRejected { status: u16, detail: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokeProofKind {
    ServerRevokeReceipt,
    EpochCheckReceipt,
}

/// Server-signed verification proof required to unlock a persisted `pending_revoke.json` lock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedRevokeProof {
    pub issuer_fingerprint: String,
    pub proof_kind: RevokeProofKind,
    pub signature_verified: bool,
    pub server_http_status: u16,
    pub observed_control_epoch: u64,
    pub receipt_id: String,
    /// Must be `false`: locally inferred epochs are strictly forbidden from unlocking revoke locks.
    pub derived_locally: bool,
}

/// Safe, non-secret status summary for an issuer partition (safe to project into `SanitizedSessionView`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartitionAuthStatusSummary {
    pub issuer_fingerprint: String,
    pub has_credentials: bool,
    pub principal_summary: Option<String>,
    pub clean_exit_status: CleanExitInspectStatus,
    pub pending_revoke_locked: bool,
    pub revoke_phase: Option<RevokeLockPhase>,
    pub auto_auth_allowed: bool,
    pub lock_reason: Option<String>,
}

/// Physical partition manager for `issuerFingerprint`-scoped Keychain slots,
/// `clean_exit_marker.json`, and `pending_revoke.json`.
pub struct DesktopAuthStateStore {
    state_root: PathBuf,
    keychain: Box<dyn PartitionedKeychainStore>,
}

impl DesktopAuthStateStore {
    pub fn new(state_root: PathBuf) -> Self {
        Self {
            state_root,
            keychain: Box::new(InMemoryPartitionedKeychain::new()),
        }
    }

    pub fn with_keychain(
        state_root: PathBuf,
        keychain: Box<dyn PartitionedKeychainStore>,
    ) -> Self {
        Self {
            state_root,
            keychain,
        }
    }

    pub fn state_root(&self) -> &Path {
        &self.state_root
    }

    pub fn keychain(&self) -> &dyn PartitionedKeychainStore {
        self.keychain.as_ref()
    }

    /// Resolves `<state_root>/issuers/<validated_64_hex_fp>` safely without symlinks or traversal.
    pub fn partition_dir(&self, issuer_fingerprint: &str) -> Result<PathBuf, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let issuers_root = self.state_root.join("issuers");
        ensure_non_symlink_dir(&self.state_root)?;
        ensure_non_symlink_dir(&issuers_root)?;
        let partition = issuers_root.join(&fp);
        ensure_non_symlink_dir(&partition)?;
        let canonical_root = fs::canonicalize(&issuers_root).map_err(|err| {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to canonicalize issuers root: {}", err),
            )
        })?;
        let canonical_partition = fs::canonicalize(&partition).map_err(|err| {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to canonicalize issuer partition: {}", err),
            )
        })?;
        if canonical_partition.parent() != Some(canonical_root.as_path()) {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                "Issuer partition escaped state_root/issuers directory",
            ));
        }
        Ok(canonical_partition)
    }

    pub fn clean_exit_marker_path(&self, issuer_fingerprint: &str) -> Result<PathBuf, SecurityError> {
        Ok(self
            .partition_dir(issuer_fingerprint)?
            .join(CLEAN_EXIT_MARKER_FILENAME))
    }

    pub fn pending_revoke_path(&self, issuer_fingerprint: &str) -> Result<PathBuf, SecurityError> {
        Ok(self
            .partition_dir(issuer_fingerprint)?
            .join(PENDING_REVOKE_LOCK_FILENAME))
    }

    /// Inspects `clean_exit_marker.json` for a given `issuerFingerprint` (fail-closed on missing/dirty/corrupted).
    pub fn inspect_clean_exit_marker(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<(CleanExitInspectStatus, Option<CleanExitMarkerRecord>), SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let marker_path = self.clean_exit_marker_path(&fp)?;
        let meta = match fs::symlink_metadata(&marker_path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok((CleanExitInspectStatus::Missing, None));
            }
            Err(_) => {
                return Ok((CleanExitInspectStatus::Corrupted, None));
            }
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Ok((CleanExitInspectStatus::Corrupted, None));
        }
        let raw = match fs::read(&marker_path) {
            Ok(bytes) => bytes,
            Err(_) => return Ok((CleanExitInspectStatus::Corrupted, None)),
        };
        let parsed: CleanExitMarkerRecord = match serde_json::from_slice(&raw) {
            Ok(rec) => rec,
            Err(_) => return Ok((CleanExitInspectStatus::Corrupted, None)),
        };
        if parsed.schema_version != AUTH_STATE_SCHEMA_VERSION
            || parsed.issuer_fingerprint != fp
            || parsed.boot_generation == 0
        {
            return Ok((CleanExitInspectStatus::Corrupted, None));
        }
        let status = match parsed.state {
            CleanExitState::Clean => CleanExitInspectStatus::Clean,
            CleanExitState::Dirty => CleanExitInspectStatus::Dirty,
        };
        Ok((status, Some(parsed)))
    }

    /// Inspects `pending_revoke.json` for a given `issuerFingerprint`.
    /// Returns `Ok(None)` ONLY when the lock file genuinely does not exist.
    /// Any corrupted or mismatched lock file returns `Err(PENDING_REVOKE_LOCK_CORRUPTED)` (fail-closed).
    pub fn inspect_pending_revoke_lock(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<Option<PendingRevokeLock>, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let lock_path = self.pending_revoke_path(&fp)?;
        let meta = match fs::symlink_metadata(&lock_path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => {
                return Err(SecurityError::new(
                    "PENDING_REVOKE_LOCK_CORRUPTED",
                    format!("Unable to stat pending_revoke.json: {}", err),
                ));
            }
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(SecurityError::new(
                "PENDING_REVOKE_LOCK_CORRUPTED",
                "pending_revoke.json is a symlink or non-regular file (fail-closed)",
            ));
        }
        let raw = fs::read(&lock_path).map_err(|err| {
            SecurityError::new(
                "PENDING_REVOKE_LOCK_CORRUPTED",
                format!("Failed to read pending_revoke.json: {}", err),
            )
        })?;
        let parsed: PendingRevokeLock = serde_json::from_slice(&raw).map_err(|err| {
            SecurityError::new(
                "PENDING_REVOKE_LOCK_CORRUPTED",
                format!("Corrupted pending_revoke.json (fail-closed): {}", err),
            )
        })?;
        if parsed.schema_version != AUTH_STATE_SCHEMA_VERSION
            || parsed.issuer_fingerprint != fp
            || parsed.target_control_epoch == 0
        {
            return Err(SecurityError::new(
                "PENDING_REVOKE_LOCK_CORRUPTED",
                "pending_revoke.json schema_version, issuer_fingerprint, or target_control_epoch invalid (fail-closed)",
            ));
        }
        Ok(Some(parsed))
    }

    /// Evaluates whether silent/passwordless auto-authentication is permitted at startup.
    /// Fails closed on: active/corrupted `pending_revoke.json`, `dirty` / `missing` / `corrupted`
    /// `clean_exit_marker.json`, or missing Keychain credentials for this `issuerFingerprint`.
    pub fn evaluate_auto_auth_eligibility(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<AutoAuthEligibility, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let (clean_status, marker_opt) = self.inspect_clean_exit_marker(&fp)?;

        match self.inspect_pending_revoke_lock(&fp) {
            Ok(Some(lock)) => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "PENDING_REVOKE_LOCK_ACTIVE",
                    reason: format!(
                        "Pending revoke lock active (phase={:?}, target_epoch={}); auto-auth blocked fail-closed",
                        lock.phase, lock.target_control_epoch
                    ),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: true,
                });
            }
            Err(corrupt) => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "PENDING_REVOKE_LOCK_CORRUPTED",
                    reason: corrupt.message,
                    clean_exit_status: clean_status,
                    pending_revoke_locked: true,
                });
            }
            Ok(None) => {}
        }

        match clean_status {
            CleanExitInspectStatus::Dirty => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_DIRTY",
                    reason: "Previous session did not exit cleanly (clean_exit_marker=dirty); passwordless auto-login blocked fail-closed".to_string(),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: false,
                });
            }
            CleanExitInspectStatus::Missing => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_MISSING",
                    reason: "clean_exit_marker.json missing; passwordless auto-login blocked fail-closed".to_string(),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: false,
                });
            }
            CleanExitInspectStatus::Corrupted => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_CORRUPTED",
                    reason: "clean_exit_marker.json corrupted or mismatched; passwordless auto-login blocked fail-closed".to_string(),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: false,
                });
            }
            CleanExitInspectStatus::Clean => {}
        }

        if !self.keychain.has_bundle(&fp)? {
            return Ok(AutoAuthEligibility::Blocked {
                code: "KEYCHAIN_CREDENTIALS_MISSING",
                reason: "No Keychain credentials found in this issuerFingerprint partition".to_string(),
                clean_exit_status: clean_status,
                pending_revoke_locked: false,
            });
        }

        let boot_generation = marker_opt.map(|m| m.boot_generation).unwrap_or(1);
        Ok(AutoAuthEligibility::Eligible { boot_generation })
    }

    /// Activates automatic session authentication ONLY AFTER atomically persisting
    /// `clean_exit_marker = dirty` (temp file + `sync_all` + atomic `rename`).
    pub fn activate_auto_auth_session(
        &self,
        issuer_fingerprint: &str,
        next_boot_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if next_boot_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_BOOT_GENERATION",
                "boot_generation must be >= 1",
            ));
        }
        match self.evaluate_auto_auth_eligibility(&fp)? {
            AutoAuthEligibility::Eligible { .. } => {}
            AutoAuthEligibility::Blocked { code, reason, .. } => {
                return Err(SecurityError::new(code, reason));
            }
        }

        let dirty_record = CleanExitMarkerRecord {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.clone(),
            state: CleanExitState::Dirty,
            boot_generation: next_boot_generation,
            updated_at_ms: now_ms,
        };
        let marker_path = self.clean_exit_marker_path(&fp)?;
        atomic_write_json(&marker_path, &dirty_record)?;
        Ok(dirty_record)
    }

    /// Writes `clean_exit_marker = dirty` after interactive native sign-in (marks active session).
    pub fn mark_session_active_dirty(
        &self,
        issuer_fingerprint: &str,
        boot_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if boot_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_BOOT_GENERATION",
                "boot_generation must be >= 1",
            ));
        }
        let dirty_record = CleanExitMarkerRecord {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.clone(),
            state: CleanExitState::Dirty,
            boot_generation,
            updated_at_ms: now_ms,
        };
        let marker_path = self.clean_exit_marker_path(&fp)?;
        atomic_write_json(&marker_path, &dirty_record)?;
        Ok(dirty_record)
    }

    /// Flips `clean_exit_marker` to `clean` ONLY on a normal non-revoked exit.
    /// Refuses to mark `clean` if a `pending_revoke.json` lock is active or corrupted!
    pub fn mark_clean_exit(
        &self,
        issuer_fingerprint: &str,
        boot_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if boot_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_BOOT_GENERATION",
                "boot_generation must be >= 1",
            ));
        }
        match self.inspect_pending_revoke_lock(&fp) {
            Ok(Some(_)) => {
                return Err(SecurityError::new(
                    "REVOKE_LOCK_ACTIVE_CANNOT_MARK_CLEAN",
                    "Cannot flip clean_exit_marker to clean while pending_revoke.json lock is active",
                ));
            }
            Err(corrupt) => return Err(corrupt),
            Ok(None) => {}
        }

        let clean_record = CleanExitMarkerRecord {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.clone(),
            state: CleanExitState::Clean,
            boot_generation,
            updated_at_ms: now_ms,
        };
        let marker_path = self.clean_exit_marker_path(&fp)?;
        atomic_write_json(&marker_path, &clean_record)?;
        Ok(clean_record)
    }

    // -------------------------------------------------------------------------
    // 6-Breakpoint Revocation Write-Lock State Machine (`pending_revoke.json`)
    // -------------------------------------------------------------------------

    /// Breakpoint 1: Durably persist `pending_revoke.json` AND flip `clean_exit_marker` to `dirty`
    /// BEFORE clearing UI or deleting Keychain credentials.
    pub fn begin_revoke_persist_lock(
        &self,
        issuer_fingerprint: &str,
        tenant_id: &str,
        actor_id: &str,
        target_control_epoch: u64,
        reason: &str,
        boot_generation: u64,
        now_ms: u64,
    ) -> Result<PendingRevokeLock, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if target_control_epoch == 0 {
            return Err(SecurityError::new(
                "INVALID_EPOCH",
                "target_control_epoch must be >= 1",
            ));
        }
        let tenant = tenant_id.trim();
        let actor = actor_id.trim();
        let why = reason.trim();
        if tenant.is_empty() || actor.is_empty() || why.is_empty() {
            return Err(SecurityError::new(
                "INVALID_REVOKE_CONTEXT",
                "tenant_id, actor_id, and reason must be non-empty",
            ));
        }

        let has_existing_creds = self.keychain.has_bundle(&fp)?;
        let lock = PendingRevokeLock {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.clone(),
            tenant_id: tenant.to_string(),
            actor_id: actor.to_string(),
            target_control_epoch,
            reason: why.to_string(),
            phase: RevokeLockPhase::LockPersisted,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            last_attempt_status: None,
            last_error: None,
            old_bearer_retained: has_existing_creds,
        };

        // Write dirty marker first, then durably write pending_revoke.json (atomic temp+sync+rename).
        self.mark_session_active_dirty(&fp, boot_generation.max(1), now_ms)?;
        let lock_path = self.pending_revoke_path(&fp)?;
        atomic_write_json(&lock_path, &lock)?;
        Ok(lock)
    }

    /// Breakpoint 2 -> 3: After lock is durably persisted, delete Keychain credentials for this
    /// `issuerFingerprint` ONLY and advance lock phase to `CredentialsWiped` (`old_bearer_retained = false`).
    pub fn wipe_credentials_for_revoke(
        &self,
        issuer_fingerprint: &str,
        now_ms: u64,
    ) -> Result<PendingRevokeLock, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let mut lock = self.inspect_pending_revoke_lock(&fp)?.ok_or_else(|| {
            SecurityError::new(
                "REVOKE_LOCK_NOT_PERSISTED",
                "Refuse to wipe credentials before pending_revoke.json lock is persisted (Breakpoint 1)",
            )
        })?;

        let _ = self.keychain.delete_bundle(&fp)?;
        lock.phase = RevokeLockPhase::CredentialsWiped;
        lock.old_bearer_retained = false;
        lock.updated_at_ms = now_ms;

        let lock_path = self.pending_revoke_path(&fp)?;
        atomic_write_json(&lock_path, &lock)?;
        Ok(lock)
    }

    /// Breakpoint 4 & 5: Record non-success outcome of pushing `/control/v1/revoke`.
    /// - Network timeout / 5xx -> keeps lock (`PushRetryRequired`).
    /// - HTTP 401 / 403 -> ensures Keychain has ZERO old Bearer token and keeps lock (`ReauthRequired`).
    pub fn record_revoke_push_failure(
        &self,
        issuer_fingerprint: &str,
        outcome: RevokePushOutcome,
        now_ms: u64,
    ) -> Result<PendingRevokeLock, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let mut lock = self.inspect_pending_revoke_lock(&fp)?.ok_or_else(|| {
            SecurityError::new(
                "REVOKE_LOCK_NOT_FOUND",
                "No pending_revoke.json lock found for this issuerFingerprint",
            )
        })?;

        // Defensive guarantee: old bearer token must NEVER linger in Keychain once revoke started.
        let _ = self.keychain.delete_bundle(&fp)?;
        lock.old_bearer_retained = false;
        lock.updated_at_ms = now_ms;

        match outcome {
            RevokePushOutcome::NetworkTimeout { detail } => {
                lock.phase = RevokeLockPhase::PushRetryRequired;
                lock.last_attempt_status = None;
                lock.last_error = Some(detail);
            }
            RevokePushOutcome::ServerError { status, detail } => {
                lock.phase = RevokeLockPhase::PushRetryRequired;
                lock.last_attempt_status = Some(status);
                lock.last_error = Some(detail);
            }
            RevokePushOutcome::AuthRejected { status, detail } => {
                lock.phase = RevokeLockPhase::ReauthRequired;
                lock.last_attempt_status = Some(status);
                lock.last_error = Some(detail);
            }
        }

        let lock_path = self.pending_revoke_path(&fp)?;
        atomic_write_json(&lock_path, &lock)?;
        Ok(lock)
    }

    /// Breakpoint 6: Unlock `pending_revoke.json` ONLY when presented with a server-verified
    /// revocation receipt or `epoch-check` receipt strictly matching `target_issuer_fingerprint`.
    /// Rejects:
    /// - Cross-deployment receipts (`proof.issuer_fingerprint != target_issuer_fingerprint`)
    /// - Locally inferred epochs (`proof.derived_locally == true`)
    /// - Unverified signatures (`proof.signature_verified == false`)
    /// - Control plane 401/403 or any non-200 status (`proof.server_http_status != 200`)
    /// - Insufficient control epoch (`proof.observed_control_epoch < lock.target_control_epoch`)
    pub fn try_unlock_revoke_lock(
        &self,
        target_issuer_fingerprint: &str,
        proof: &VerifiedRevokeProof,
    ) -> Result<(), SecurityError> {
        let target_fp = validate_issuer_fingerprint(target_issuer_fingerprint)?;
        let proof_fp = validate_issuer_fingerprint(&proof.issuer_fingerprint)?;
        let lock = self.inspect_pending_revoke_lock(&target_fp)?.ok_or_else(|| {
            SecurityError::new(
                "REVOKE_LOCK_NOT_FOUND",
                "No pending_revoke.json lock exists in target issuerFingerprint partition",
            )
        })?;

        if proof_fp != target_fp {
            return Err(SecurityError::new(
                "CROSS_DEPLOYMENT_PROOF_REJECTED",
                format!(
                    "Proof issuerFingerprint '{}' cannot unlock target deployment '{}'",
                    proof_fp, target_fp
                ),
            ));
        }
        if proof.derived_locally {
            return Err(SecurityError::new(
                "LOCAL_EPOCH_INFERENCE_REJECTED",
                "Locally inferred control epoch cannot unlock pending_revoke.json",
            ));
        }
        if !proof.signature_verified {
            return Err(SecurityError::new(
                "UNVERIFIED_SERVER_PROOF_REJECTED",
                "Revoke or epoch-check proof must pass server signature verification",
            ));
        }
        if proof.server_http_status != 200 {
            return Err(SecurityError::new(
                "CONTROL_PLANE_STATUS_REJECTED",
                format!(
                    "Control plane returned HTTP {} (only verified HTTP 200 unlocks pending_revoke.json)",
                    proof.server_http_status
                ),
            ));
        }
        if proof.receipt_id.trim().len() < 4 {
            return Err(SecurityError::new(
                "INVALID_RECEIPT_ID",
                "Server revoke/epoch-check receipt_id must be non-empty",
            ));
        }
        if proof.observed_control_epoch < lock.target_control_epoch {
            return Err(SecurityError::new(
                "INSUFFICIENT_CONTROL_EPOCH",
                format!(
                    "Observed control epoch {} < required target_control_epoch {}",
                    proof.observed_control_epoch, lock.target_control_epoch
                ),
            ));
        }

        let lock_path = self.pending_revoke_path(&target_fp)?;
        fs::remove_file(&lock_path).map_err(|err| {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to remove unlocked pending_revoke.json: {}", err),
            )
        })?;
        Ok(())
    }

    /// Produces a non-secret status summary safe for `SanitizedSessionView`.
    pub fn summarize_partition(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<PartitionAuthStatusSummary, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let bundle = self.keychain.get_bundle(&fp)?;
        let (clean_status, _) = self.inspect_clean_exit_marker(&fp)?;
        let (pending_revoke_locked, revoke_phase, lock_err) =
            match self.inspect_pending_revoke_lock(&fp) {
                Ok(Some(lock)) => (true, Some(lock.phase), None),
                Ok(None) => (false, None, None),
                Err(err) => (true, None, Some(err.message)),
            };
        let eligibility = self.evaluate_auto_auth_eligibility(&fp)?;
        let (auto_auth_allowed, lock_reason) = match eligibility {
            AutoAuthEligibility::Eligible { .. } => (true, None),
            AutoAuthEligibility::Blocked { reason, .. } => (false, Some(lock_err.unwrap_or(reason))),
        };
        Ok(PartitionAuthStatusSummary {
            issuer_fingerprint: fp,
            has_credentials: bundle.is_some(),
            principal_summary: bundle.map(|b| b.principal_summary),
            clean_exit_status: clean_status,
            pending_revoke_locked,
            revoke_phase,
            auto_auth_allowed,
            lock_reason,
        })
    }
}

fn ensure_non_symlink_dir(dir: &Path) -> Result<(), SecurityError> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(SecurityError::new(
                "SYMLINK_REJECTED",
                format!("Auth state directory cannot be a symlink: {}", dir.display()),
            ));
        }
        if !meta.file_type().is_dir() {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                format!("Auth state path is not a directory: {}", dir.display()),
            ));
        }
    } else {
        fs::create_dir_all(dir).map_err(|err| {
            SecurityError::new(
                "IO_ERROR",
                format!("Failed to create auth state directory: {}", err),
            )
        })?;
    }
    Ok(())
}

/// Atomically persists JSON using a sibling temp file + `sync_all` + POSIX `rename`.
fn atomic_write_json<T: Serialize>(target: &Path, value: &T) -> Result<(), SecurityError> {
    let parent = target.parent().ok_or_else(|| {
        SecurityError::new("IO_ERROR", "Target state path has no parent directory")
    })?;
    ensure_non_symlink_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err(SecurityError::new(
                "SYMLINK_REJECTED",
                "Refusing to overwrite symlink state file",
            ));
        }
    }

    let bytes = serde_json::to_vec_pretty(value).map_err(|err| {
        SecurityError::new(
            "SERIALIZE_ERROR",
            format!("Failed to serialize auth state JSON: {}", err),
        )
    })?;

    let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.tmp.{}.{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state"),
        std::process::id(),
        seq
    );
    let tmp_path = parent.join(tmp_name);

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(target_os = "macos")]
    open_opts.custom_flags(MACOS_O_NOFOLLOW);

    let mut file = open_opts.open(&tmp_path).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Failed to create atomic temp file: {}", err),
        )
    })?;
    if let Err(err) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(SecurityError::new(
            "IO_ERROR",
            format!("Failed to write and fsync atomic temp file: {}", err),
        ));
    }
    drop(file);

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(SecurityError::new(
            "IO_ERROR",
            format!("Failed to atomically rename state file: {}", err),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_bundle(fp: &str, principal: &str, token: &str) -> PartitionedCredentialBundle {
        PartitionedCredentialBundle {
            issuer_fingerprint: fp.to_string(),
            principal_summary: principal.to_string(),
            bearer_assertion: token.to_string(),
            policy_epoch: 2,
            control_epoch: 3,
        }
    }

    #[test]
    fn test_issuer_fingerprint_validation_and_keychain_physical_partitioning() {
        let tmp = TempDir::new().expect("tempdir");
        let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());

        let fp_a = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-alpha");
        let fp_b = compute_issuer_fingerprint("http://127.0.0.1:3195", "deploy-beta");
        assert_eq!(fp_a.len(), 64);
        assert_eq!(fp_b.len(), 64);
        assert_ne!(fp_a, fp_b);

        // Reject invalid / uppercase / traversal issuer fingerprints
        for bad in [
            "",
            "short",
            &fp_a.to_uppercase(),
            "../etc/passwd",
            &format!("{}g", &fp_a[..63]),
            &format!("{}/escape", &fp_a[..57]),
        ] {
            assert_eq!(
                validate_issuer_fingerprint(bad).unwrap_err().code,
                "INVALID_ISSUER_FINGERPRINT",
                "expected rejection for '{}'",
                bad
            );
        }

        // Keychain descriptors and slots are strictly isolated per deployment
        let desc_a = KeychainSlotDescriptor::for_issuer(&fp_a).expect("desc a");
        let desc_b = KeychainSlotDescriptor::for_issuer(&fp_b).expect("desc b");
        assert_ne!(desc_a.service, desc_b.service);

        store
            .keychain()
            .put_bundle(sample_bundle(&fp_a, "owner@alpha", "tok_alpha_secret"))
            .expect("put A");
        store
            .keychain()
            .put_bundle(sample_bundle(&fp_b, "owner@beta", "tok_beta_secret"))
            .expect("put B");

        assert_eq!(
            store
                .keychain()
                .get_bundle(&fp_a)
                .expect("get A")
                .expect("some A")
                .principal_summary,
            "owner@alpha"
        );
        assert_eq!(
            store
                .keychain()
                .get_bundle(&fp_b)
                .expect("get B")
                .expect("some B")
                .principal_summary,
            "owner@beta"
        );

        // Deleting A never touches B
        assert!(store.keychain().delete_bundle(&fp_a).expect("del A"));
        assert!(!store.keychain().has_bundle(&fp_a).expect("has A"));
        assert!(store.keychain().has_bundle(&fp_b).expect("has B"));
    }

    mod clean_exit_marker {
        use super::*;

        #[test]
        fn test_clean_exit_marker_blocks_missing_dirty_and_corrupted_fail_closed() {
            let tmp = TempDir::new().expect("tempdir");
            let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-clean-exit");
            store
                .keychain()
                .put_bundle(sample_bundle(&fp, "owner@alpha", "tok_secret_a"))
                .expect("put bundle");

            // 1. Missing marker -> fail-closed
            let missing = store
                .evaluate_auto_auth_eligibility(&fp)
                .expect("eval missing");
            assert!(matches!(
                missing,
                AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_MISSING",
                    clean_exit_status: CleanExitInspectStatus::Missing,
                    ..
                }
            ));
            assert_eq!(
                store.activate_auto_auth_session(&fp, 1, 1_000).unwrap_err().code,
                "CLEAN_EXIT_MARKER_MISSING"
            );

            // 2. Normal clean exit enables next startup auto-auth
            store.mark_clean_exit(&fp, 1, 2_000).expect("mark clean");
            let eligible = store
                .evaluate_auto_auth_eligibility(&fp)
                .expect("eval eligible");
            assert_eq!(eligible, AutoAuthEligibility::Eligible { boot_generation: 1 });

            // 3. Activating auto-auth MUST atomically persist `dirty` BEFORE returning
            let active = store
                .activate_auto_auth_session(&fp, 2, 3_000)
                .expect("activate");
            assert_eq!(active.state, CleanExitState::Dirty);
            assert_eq!(active.boot_generation, 2);

            // 4. Simulated crash/restart without normal exit -> sees `dirty` -> fail-closed!
            let restarted = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            restarted
                .keychain()
                .put_bundle(sample_bundle(&fp, "owner@alpha", "tok_secret_a"))
                .expect("rehydrate keychain");
            let dirty = restarted
                .evaluate_auto_auth_eligibility(&fp)
                .expect("eval dirty");
            assert!(matches!(
                dirty,
                AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_DIRTY",
                    clean_exit_status: CleanExitInspectStatus::Dirty,
                    ..
                }
            ));
            assert_eq!(
                restarted
                    .activate_auto_auth_session(&fp, 3, 4_000)
                    .unwrap_err()
                    .code,
                "CLEAN_EXIT_MARKER_DIRTY"
            );

            // 5. Corrupted marker file -> fail-closed!
            let marker_path = restarted.clean_exit_marker_path(&fp).expect("marker path");
            fs::write(&marker_path, "{broken_json").expect("corrupt marker");
            let corrupted = restarted
                .evaluate_auto_auth_eligibility(&fp)
                .expect("eval corrupted");
            assert!(matches!(
                corrupted,
                AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_CORRUPTED",
                    clean_exit_status: CleanExitInspectStatus::Corrupted,
                    ..
                }
            ));

            // 6. Cross-deployment marker planted in wrong partition -> fail-closed as corrupted!
            let other_fp = compute_issuer_fingerprint("http://127.0.0.1:3195", "deploy-other");
            let wrong_partition_marker = CleanExitMarkerRecord {
                schema_version: AUTH_STATE_SCHEMA_VERSION,
                issuer_fingerprint: other_fp,
                state: CleanExitState::Clean,
                boot_generation: 5,
                updated_at_ms: 5_000,
            };
            atomic_write_json(&marker_path, &wrong_partition_marker).expect("write mismatched");
            let mismatched = restarted
                .evaluate_auto_auth_eligibility(&fp)
                .expect("eval mismatched");
            assert!(matches!(
                mismatched,
                AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_CORRUPTED",
                    clean_exit_status: CleanExitInspectStatus::Corrupted,
                    ..
                }
            ));
        }

        #[test]
        fn test_clean_exit_marker_refuses_clean_flip_when_revoke_lock_active() {
            let tmp = TempDir::new().expect("tempdir");
            let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-revoked-exit");
            store.mark_clean_exit(&fp, 1, 1_000).expect("initial clean");
            store
                .begin_revoke_persist_lock(
                    &fp,
                    "tenant_synth_001",
                    "owner_a",
                    4,
                    "user_stop_or_plan_only",
                    2,
                    2_000,
                )
                .expect("persist lock");

            // Normal exit path MUST refuse to mark clean while revoke lock is active
            let err = store
                .mark_clean_exit(&fp, 2, 3_000)
                .expect_err("must refuse clean mark during revoke lock");
            assert_eq!(err.code, "REVOKE_LOCK_ACTIVE_CANNOT_MARK_CLEAN");

            let (status, _) = store.inspect_clean_exit_marker(&fp).expect("inspect");
            assert_eq!(status, CleanExitInspectStatus::Dirty);
        }
    }

    mod revoke_lock_breakpoints {
        use super::*;

        #[test]
        fn test_revoke_lock_breakpoints_1_through_6_and_verified_unlock() {
            let tmp = TempDir::new().expect("tempdir");
            let fp_a = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-alpha");
            let fp_b = compute_issuer_fingerprint("http://127.0.0.1:3195", "deploy-beta");

            let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            store
                .keychain()
                .put_bundle(sample_bundle(&fp_a, "owner@alpha", "tok_alpha_old"))
                .expect("put A");
            store
                .keychain()
                .put_bundle(sample_bundle(&fp_b, "owner@beta", "tok_beta_intact"))
                .expect("put B");
            store.mark_clean_exit(&fp_a, 1, 1_000).expect("clean A");
            store.mark_clean_exit(&fp_b, 1, 1_000).expect("clean B");

            // Guard: cannot wipe credentials before Breakpoint 1 lock is persisted
            assert_eq!(
                store
                    .wipe_credentials_for_revoke(&fp_a, 1_500)
                    .unwrap_err()
                    .code,
                "REVOKE_LOCK_NOT_PERSISTED"
            );

            // Breakpoint 1: persist pending_revoke.json BEFORE clearing UI / deleting Keychain
            let bp1 = store
                .begin_revoke_persist_lock(
                    &fp_a,
                    "tenant_synth_001",
                    "owner_a",
                    5,
                    "emergency_revoke",
                    2,
                    2_000,
                )
                .expect("bp1 lock persisted");
            assert_eq!(bp1.phase, RevokeLockPhase::LockPersisted);
            assert!(store.keychain().has_bundle(&fp_a).expect("still present pre-wipe"));
            assert!(store.pending_revoke_path(&fp_a).expect("path").exists());

            // Breakpoint 2: crash AFTER lock persisted, BEFORE Keychain delete -> restart keeps lock active
            let restarted_bp2 = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            restarted_bp2
                .keychain()
                .put_bundle(sample_bundle(&fp_a, "owner@alpha", "tok_alpha_old"))
                .expect("simulated surviving keychain entry across crash");
            let loaded_bp2 = restarted_bp2
                .inspect_pending_revoke_lock(&fp_a)
                .expect("inspect bp2")
                .expect("lock persists across crash");
            assert_eq!(loaded_bp2.phase, RevokeLockPhase::LockPersisted);
            assert!(matches!(
                restarted_bp2
                    .evaluate_auto_auth_eligibility(&fp_a)
                    .expect("eval bp2"),
                AutoAuthEligibility::Blocked {
                    code: "PENDING_REVOKE_LOCK_ACTIVE",
                    pending_revoke_locked: true,
                    ..
                }
            ));

            // Breakpoint 3: delete Keychain, crash BEFORE pushing /control/v1/revoke -> restart keeps lock & zero creds
            let bp3 = restarted_bp2
                .wipe_credentials_for_revoke(&fp_a, 3_000)
                .expect("bp3 wipe");
            assert_eq!(bp3.phase, RevokeLockPhase::CredentialsWiped);
            assert!(!bp3.old_bearer_retained);
            assert!(!restarted_bp2.keychain().has_bundle(&fp_a).expect("wiped"));
            let restarted_bp3 = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            assert_eq!(
                restarted_bp3
                    .inspect_pending_revoke_lock(&fp_a)
                    .expect("inspect bp3")
                    .expect("still locked")
                    .phase,
                RevokeLockPhase::CredentialsWiped
            );

            // Breakpoint 4: /control/v1/revoke push fails with network timeout or 5xx -> lock stays active
            let bp4_timeout = restarted_bp3
                .record_revoke_push_failure(
                    &fp_a,
                    RevokePushOutcome::NetworkTimeout {
                        detail: "connect ETIMEDOUT".to_string(),
                    },
                    4_000,
                )
                .expect("bp4 timeout");
            assert_eq!(bp4_timeout.phase, RevokeLockPhase::PushRetryRequired);
            assert_eq!(bp4_timeout.last_attempt_status, None);

            let bp4_5xx = restarted_bp3
                .record_revoke_push_failure(
                    &fp_a,
                    RevokePushOutcome::ServerError {
                        status: 503,
                        detail: "control plane temporarily unavailable".to_string(),
                    },
                    4_500,
                )
                .expect("bp4 503");
            assert_eq!(bp4_5xx.phase, RevokeLockPhase::PushRetryRequired);
            assert_eq!(bp4_5xx.last_attempt_status, Some(503));

            // Breakpoint 5: /control/v1/revoke returns 401/403 -> lock stays active with ZERO residual old Bearer
            let bp5_401 = restarted_bp3
                .record_revoke_push_failure(
                    &fp_a,
                    RevokePushOutcome::AuthRejected {
                        status: 401,
                        detail: "old bearer expired; native re-auth required".to_string(),
                    },
                    5_000,
                )
                .expect("bp5 401");
            assert_eq!(bp5_401.phase, RevokeLockPhase::ReauthRequired);
            assert_eq!(bp5_401.last_attempt_status, Some(401));
            assert!(!bp5_401.old_bearer_retained);
            assert!(!restarted_bp3.keychain().has_bundle(&fp_a).expect("zero residual bearer"));

            let bp5_403 = restarted_bp3
                .record_revoke_push_failure(
                    &fp_a,
                    RevokePushOutcome::AuthRejected {
                        status: 403,
                        detail: "actor permission revoked".to_string(),
                    },
                    5_200,
                )
                .expect("bp5 403");
            assert_eq!(bp5_403.phase, RevokeLockPhase::ReauthRequired);
            assert_eq!(bp5_403.last_attempt_status, Some(403));

            // Breakpoint 6: Forged / cross-deployment / local-inferred / unverified / 401 / stale proofs CANNOT unlock!
            // 6a) Cross-deployment receipt from fp_b
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_b.clone(),
                            proof_kind: RevokeProofKind::ServerRevokeReceipt,
                            signature_verified: true,
                            server_http_status: 200,
                            observed_control_epoch: 10,
                            receipt_id: "rcpt_beta_001".to_string(),
                            derived_locally: false,
                        },
                    )
                    .unwrap_err()
                    .code,
                "CROSS_DEPLOYMENT_PROOF_REJECTED"
            );
            // 6b) Locally inferred control epoch
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_a.clone(),
                            proof_kind: RevokeProofKind::EpochCheckReceipt,
                            signature_verified: true,
                            server_http_status: 200,
                            observed_control_epoch: 6,
                            receipt_id: "local_guess_001".to_string(),
                            derived_locally: true,
                        },
                    )
                    .unwrap_err()
                    .code,
                "LOCAL_EPOCH_INFERENCE_REJECTED"
            );
            // 6c) Unverified server signature
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_a.clone(),
                            proof_kind: RevokeProofKind::EpochCheckReceipt,
                            signature_verified: false,
                            server_http_status: 200,
                            observed_control_epoch: 6,
                            receipt_id: "unsigned_001".to_string(),
                            derived_locally: false,
                        },
                    )
                    .unwrap_err()
                    .code,
                "UNVERIFIED_SERVER_PROOF_REJECTED"
            );
            // 6d) Control plane returned HTTP 401
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_a.clone(),
                            proof_kind: RevokeProofKind::EpochCheckReceipt,
                            signature_verified: true,
                            server_http_status: 401,
                            observed_control_epoch: 6,
                            receipt_id: "rcpt_401".to_string(),
                            derived_locally: false,
                        },
                    )
                    .unwrap_err()
                    .code,
                "CONTROL_PLANE_STATUS_REJECTED"
            );
            // 6e) Stale observed_control_epoch (< target_control_epoch=5)
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_a.clone(),
                            proof_kind: RevokeProofKind::EpochCheckReceipt,
                            signature_verified: true,
                            server_http_status: 200,
                            observed_control_epoch: 4,
                            receipt_id: "rcpt_stale_epoch".to_string(),
                            derived_locally: false,
                        },
                    )
                    .unwrap_err()
                    .code,
                "INSUFFICIENT_CONTROL_EPOCH"
            );
            // 6f) Wrong partition (fp_b has no lock) -> error, fp_a remains locked
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_b,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_b.clone(),
                            proof_kind: RevokeProofKind::ServerRevokeReceipt,
                            signature_verified: true,
                            server_http_status: 200,
                            observed_control_epoch: 10,
                            receipt_id: "rcpt_beta_002".to_string(),
                            derived_locally: false,
                        },
                    )
                    .unwrap_err()
                    .code,
                "REVOKE_LOCK_NOT_FOUND"
            );
            assert!(restarted_bp3
                .inspect_pending_revoke_lock(&fp_a)
                .expect("still locked")
                .is_some());

            // Deployment B remains completely unaffected while A is locked
            assert!(store
                .inspect_pending_revoke_lock(&fp_b)
                .expect("inspect B")
                .is_none());
            assert_eq!(
                store
                    .evaluate_auto_auth_eligibility(&fp_b)
                    .expect("eval B"),
                AutoAuthEligibility::Eligible { boot_generation: 1 }
            );

            // Positive unlock: matching issuerFingerprint + verified server epoch-check receipt (epoch >= 5)
            restarted_bp3
                .try_unlock_revoke_lock(
                    &fp_a,
                    &VerifiedRevokeProof {
                        issuer_fingerprint: fp_a.clone(),
                        proof_kind: RevokeProofKind::EpochCheckReceipt,
                        signature_verified: true,
                        server_http_status: 200,
                        observed_control_epoch: 5,
                        receipt_id: "rcpt_epoch_check_verified_005".to_string(),
                        derived_locally: false,
                    },
                )
                .expect("verified epoch-check proof must unlock fp_a");
            assert!(restarted_bp3
                .inspect_pending_revoke_lock(&fp_a)
                .expect("unlocked")
                .is_none());
        }
    }
}
