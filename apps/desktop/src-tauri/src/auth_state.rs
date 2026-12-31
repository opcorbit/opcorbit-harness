//! ADR-2 / E04 Desktop Auth State Skeleton (Fix Round 1 Hardened):
//! - Strict raw 64-char lowercase hex `issuerFingerprint` (no `.trim()` aliasing)
//! - Per-`issuerFingerprint` mutex serialization for all state transitions
//! - Explicit `0600` file permissions + single-fd `O_NOFOLLOW` anti-TOCTOU reads + parent dir `sync_all`
//! - `clean_exit_marker.json` bound to `session_generation` (stale generation exit rejected)
//! - 6-breakpoint `pending_revoke.json` state machine with immutable `revoke_operation_id`,
//!   monotonic `phase`, mandatory `credentials_wiped` verification before unlock, and sanitized diagnostics

use crate::plane1_runtime::generate_csprng_hex;
use crate::security::{compute_sha256_hex, SecurityError};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

#[cfg(target_os = "macos")]
const O_NOFOLLOW_FLAG: i32 = 0x0100;
#[cfg(all(unix, not(target_os = "macos")))]
const O_NOFOLLOW_FLAG: i32 = 0x20000;

#[cfg(target_os = "macos")]
const OS_ELOOP_ERRNO: i32 = 62;
#[cfg(all(unix, not(target_os = "macos")))]
const OS_ELOOP_ERRNO: i32 = 40;

pub const AUTH_STATE_SCHEMA_VERSION: u32 = 2;
pub const CLEAN_EXIT_MARKER_FILENAME: &str = "clean_exit_marker.json";
pub const PENDING_REVOKE_LOCK_FILENAME: &str = "pending_revoke.json";
const MAX_STATE_FILE_BYTES: usize = 65_536;

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Validates an `issuerFingerprint` directly against raw bytes (NO `.trim()`):
/// strictly 64 lowercase hexadecimal characters (`[0-9a-f]{64}`).
pub fn validate_issuer_fingerprint(fingerprint: &str) -> Result<String, SecurityError> {
    if fingerprint.len() != 64
        || !fingerprint
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(SecurityError::new(
            "INVALID_ISSUER_FINGERPRINT",
            "issuerFingerprint must be an exact lowercase 64-char SHA-256 hex digest with no whitespace",
        ));
    }
    Ok(fingerprint.to_string())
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

fn sanitize_identifier(raw: &str, code: &'static str) -> Result<String, SecurityError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':' | b'@'))
    {
        return Err(SecurityError::new(
            code,
            "Identifier failed safe ASCII format validation",
        ));
    }
    Ok(trimmed.to_string())
}

/// Finite allowlisted revoke reason codes (P2-04: zero raw caller text persisted).
pub const ALLOWED_REVOKE_REASON_CODES: &[&str] = &[
    "user_stop_or_plan_only",
    "emergency_revoke",
    "session_expired",
    "policy_revoked",
    "operator_sign_out",
    "other_revoke",
];

fn normalize_revoke_reason_code(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "user_stop_or_plan_only" => "user_stop_or_plan_only",
        "emergency_revoke" => "emergency_revoke",
        "session_expired" => "session_expired",
        "policy_revoked" => "policy_revoked",
        "operator_sign_out" => "operator_sign_out",
        _ => "other_revoke",
    }
}

fn validate_safe_receipt_id(raw: &str) -> Result<&str, SecurityError> {
    let trimmed = raw.trim();
    if trimmed.len() < 6
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "INVALID_RECEIPT_ID",
            "Server revoke/epoch-check receipt_id failed safe format validation",
        ));
    }
    Ok(trimmed)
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
    pub tenant_id: String,
    pub actor_id: String,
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
    pub session_generation: u64,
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
        last_session_generation: u64,
    },
    Blocked {
        code: &'static str,
        reason: String,
        clean_exit_status: CleanExitInspectStatus,
        pending_revoke_locked: bool,
    },
}

/// Monotonic revoke lock phases: `LockPersisted < CredentialsWiped < PushRetryRequired < ReauthRequired`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokeLockPhase {
    /// Breakpoint 1/2: lock durably written to disk before Keychain deletion or UI clear.
    LockPersisted = 0,
    /// Breakpoint 3: Keychain & in-memory credentials wiped before `/control/v1/revoke` push.
    CredentialsWiped = 1,
    /// Breakpoint 4: `/control/v1/revoke` push failed with timeout/network error or 5xx.
    PushRetryRequired = 2,
    /// Breakpoint 5: `/control/v1/revoke` returned 401/403; zero old Bearer retained, awaiting native re-auth.
    ReauthRequired = 3,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingRevokeLock {
    pub schema_version: u32,
    pub revoke_operation_id: String,
    pub issuer_fingerprint: String,
    pub tenant_id: String,
    pub actor_id: String,
    pub target_control_epoch: u64,
    pub reason_code: String,
    pub phase: RevokeLockPhase,
    pub credentials_wiped: bool,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub last_attempt_status: Option<u16>,
    pub last_error_code: Option<String>,
    pub old_bearer_retained: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevokePushOutcome {
    NetworkTimeout,
    ServerError { status: u16 },
    AuthRejected { status: u16 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokeProofKind {
    ServerRevokeReceipt,
    EpochCheckReceipt,
}

/// Server-signed verification proof required to unlock a persisted `pending_revoke.json` lock.
/// Explicitly bound to `revoke_operation_id`, `issuer_fingerprint`, `tenant_id`, and `actor_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifiedRevokeProof {
    pub revoke_operation_id: String,
    pub issuer_fingerprint: String,
    pub tenant_id: String,
    pub actor_id: String,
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
    pub revoke_operation_id: Option<String>,
    pub revoke_phase: Option<RevokeLockPhase>,
    pub auto_auth_allowed: bool,
    pub lock_reason: Option<String>,
}

/// Physical partition manager for `issuerFingerprint`-scoped Keychain slots,
/// `clean_exit_marker.json`, and `pending_revoke.json`, with per-partition mutex serialization.
pub struct DesktopAuthStateStore {
    state_root: PathBuf,
    keychain: Box<dyn PartitionedKeychainStore>,
    partition_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl DesktopAuthStateStore {
    pub fn new(state_root: PathBuf) -> Self {
        Self {
            state_root,
            keychain: Box::new(InMemoryPartitionedKeychain::new()),
            partition_locks: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_keychain(
        state_root: PathBuf,
        keychain: Box<dyn PartitionedKeychainStore>,
    ) -> Self {
        Self {
            state_root,
            keychain,
            partition_locks: Mutex::new(HashMap::new()),
        }
    }

    pub fn state_root(&self) -> &Path {
        &self.state_root
    }

    pub fn keychain(&self) -> &dyn PartitionedKeychainStore {
        self.keychain.as_ref()
    }

    fn partition_mutex(&self, fp: &str) -> Result<Arc<Mutex<()>>, SecurityError> {
        let mut map = self.partition_locks.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition mutex map poisoned")
        })?;
        Ok(Arc::clone(
            map.entry(fp.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        ))
    }

    /// Resolves `<state_root>/issuers/<validated_64_hex_fp>` safely without symlinks or traversal.
    pub fn partition_dir(&self, issuer_fingerprint: &str) -> Result<PathBuf, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let issuers_root = self.state_root.join("issuers");
        ensure_non_symlink_dir(&self.state_root)?;
        ensure_non_symlink_dir(&issuers_root)?;
        let partition = issuers_root.join(&fp);
        ensure_non_symlink_dir(&partition)?;
        let canonical_root = fs::canonicalize(&issuers_root).map_err(|_| {
            SecurityError::new("IO_ERROR", "Failed to canonicalize issuers root directory")
        })?;
        let canonical_partition = fs::canonicalize(&partition).map_err(|_| {
            SecurityError::new("IO_ERROR", "Failed to canonicalize issuer partition directory")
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

    fn inspect_clean_exit_marker_unlocked(
        &self,
        fp: &str,
    ) -> Result<(CleanExitInspectStatus, Option<CleanExitMarkerRecord>), SecurityError> {
        let marker_path = self.clean_exit_marker_path(fp)?;
        let raw = match read_regular_file_no_follow(&marker_path, MAX_STATE_FILE_BYTES) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok((CleanExitInspectStatus::Missing, None)),
            Err(_) => return Ok((CleanExitInspectStatus::Corrupted, None)),
        };
        let parsed: CleanExitMarkerRecord = match serde_json::from_slice(&raw) {
            Ok(rec) => rec,
            Err(_) => return Ok((CleanExitInspectStatus::Corrupted, None)),
        };
        if parsed.schema_version != AUTH_STATE_SCHEMA_VERSION
            || parsed.issuer_fingerprint != fp
            || parsed.session_generation == 0
        {
            return Ok((CleanExitInspectStatus::Corrupted, None));
        }
        let status = match parsed.state {
            CleanExitState::Clean => CleanExitInspectStatus::Clean,
            CleanExitState::Dirty => CleanExitInspectStatus::Dirty,
        };
        Ok((status, Some(parsed)))
    }

    /// Inspects `clean_exit_marker.json` using single-fd `O_NOFOLLOW` reading.
    pub fn inspect_clean_exit_marker(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<(CleanExitInspectStatus, Option<CleanExitMarkerRecord>), SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;
        self.inspect_clean_exit_marker_unlocked(&fp)
    }

    fn inspect_pending_revoke_lock_unlocked(
        &self,
        fp: &str,
    ) -> Result<Option<PendingRevokeLock>, SecurityError> {
        let lock_path = self.pending_revoke_path(fp)?;
        let raw = match read_regular_file_no_follow(&lock_path, MAX_STATE_FILE_BYTES) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(None),
            Err(err) => {
                let code = if err.code == "SYMLINK_REJECTED" {
                    "SYMLINK_REJECTED"
                } else {
                    "PENDING_REVOKE_LOCK_CORRUPTED"
                };
                return Err(SecurityError::new(
                    code,
                    "Unable to safely read pending_revoke.json (fail-closed)",
                ));
            }
        };
        let parsed: PendingRevokeLock = serde_json::from_slice(&raw).map_err(|_| {
            SecurityError::new(
                "PENDING_REVOKE_LOCK_CORRUPTED",
                "Corrupted pending_revoke.json payload (fail-closed)",
            )
        })?;
        if parsed.schema_version != AUTH_STATE_SCHEMA_VERSION
            || parsed.issuer_fingerprint != fp
            || parsed.target_control_epoch == 0
            || parsed.revoke_operation_id.trim().len() < 8
            || parsed.tenant_id.trim().is_empty()
            || parsed.actor_id.trim().is_empty()
        {
            return Err(SecurityError::new(
                "PENDING_REVOKE_LOCK_CORRUPTED",
                "pending_revoke.json failed structural validation (fail-closed)",
            ));
        }
        Ok(Some(parsed))
    }

    /// Inspects `pending_revoke.json` for a given `issuerFingerprint` using single-fd `O_NOFOLLOW`.
    pub fn inspect_pending_revoke_lock(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<Option<PendingRevokeLock>, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;
        self.inspect_pending_revoke_lock_unlocked(&fp)
    }

    fn evaluate_auto_auth_eligibility_unlocked(
        &self,
        fp: &str,
    ) -> Result<AutoAuthEligibility, SecurityError> {
        let (clean_status, marker_opt) = self.inspect_clean_exit_marker_unlocked(fp)?;

        match self.inspect_pending_revoke_lock_unlocked(fp) {
            Ok(Some(lock)) => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "PENDING_REVOKE_LOCK_ACTIVE",
                    reason: format!(
                        "PENDING_REVOKE_LOCK_ACTIVE (phase={:?}, target_epoch={})",
                        lock.phase, lock.target_control_epoch
                    ),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: true,
                });
            }
            Err(corrupt) => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "PENDING_REVOKE_LOCK_CORRUPTED",
                    reason: corrupt.code,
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
                    reason: "CLEAN_EXIT_MARKER_DIRTY".to_string(),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: false,
                });
            }
            CleanExitInspectStatus::Missing => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_MISSING",
                    reason: "CLEAN_EXIT_MARKER_MISSING".to_string(),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: false,
                });
            }
            CleanExitInspectStatus::Corrupted => {
                return Ok(AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_CORRUPTED",
                    reason: "CLEAN_EXIT_MARKER_CORRUPTED".to_string(),
                    clean_exit_status: clean_status,
                    pending_revoke_locked: false,
                });
            }
            CleanExitInspectStatus::Clean => {}
        }

        if !self.keychain.has_bundle(fp)? {
            return Ok(AutoAuthEligibility::Blocked {
                code: "KEYCHAIN_CREDENTIALS_MISSING",
                reason: "KEYCHAIN_CREDENTIALS_MISSING".to_string(),
                clean_exit_status: clean_status,
                pending_revoke_locked: false,
            });
        }

        let last_session_generation = marker_opt.map(|m| m.session_generation).unwrap_or(1);
        Ok(AutoAuthEligibility::Eligible {
            last_session_generation,
        })
    }

    pub fn evaluate_auto_auth_eligibility(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<AutoAuthEligibility, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;
        self.evaluate_auto_auth_eligibility_unlocked(&fp)
    }

    /// Activates automatic session authentication ONLY AFTER verifying `Clean` marker + stored
    /// Keychain credentials + zero revoke locks, and atomically persisting `clean_exit_marker = Dirty`
    /// bound to `next_session_generation` (`0600` + `sync_all` + `rename` + parent dir `sync_all`).
    pub fn activate_auto_auth_session(
        &self,
        issuer_fingerprint: &str,
        next_session_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if next_session_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_SESSION_GENERATION",
                "session_generation must be >= 1",
            ));
        }
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        match self.evaluate_auto_auth_eligibility_unlocked(&fp)? {
            AutoAuthEligibility::Eligible {
                last_session_generation,
            } => {
                if next_session_generation <= last_session_generation {
                    return Err(SecurityError::new(
                        "STALE_SESSION_GENERATION",
                        "next_session_generation must strictly advance past previous clean marker generation",
                    ));
                }
            }
            AutoAuthEligibility::Blocked { code, reason, .. } => {
                return Err(SecurityError::new(code, reason));
            }
        }

        let dirty_record = CleanExitMarkerRecord {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.clone(),
            state: CleanExitState::Dirty,
            session_generation: next_session_generation,
            updated_at_ms: now_ms,
        };
        let marker_path = self.clean_exit_marker_path(&fp)?;
        atomic_write_json(&marker_path, &dirty_record)?;
        Ok(dirty_record)
    }

    fn mark_session_active_dirty_unlocked(
        &self,
        fp: &str,
        session_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        if session_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_SESSION_GENERATION",
                "session_generation must be >= 1",
            ));
        }
        let dirty_record = CleanExitMarkerRecord {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.to_string(),
            state: CleanExitState::Dirty,
            session_generation,
            updated_at_ms: now_ms,
        };
        let marker_path = self.clean_exit_marker_path(fp)?;
        atomic_write_json(&marker_path, &dirty_record)?;
        Ok(dirty_record)
    }

    /// Writes `clean_exit_marker = Dirty` bound to `session_generation` after interactive native sign-in.
    pub fn mark_session_active_dirty(
        &self,
        issuer_fingerprint: &str,
        session_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;
        self.mark_session_active_dirty_unlocked(&fp, session_generation, now_ms)
    }

    /// Atomically coordinates writing `clean_exit_marker = Dirty` BEFORE storing Keychain credentials
    /// under the partition mutex, strictly failing closed if a `pending_revoke.json` lock exists
    /// (P1-06 / Bugbot #5109216762).
    /// - If persisting `Dirty` fails, Keychain slot is NEVER written so an older `Clean` marker can
    ///   never pair with newly stored credentials.
    /// - If storing Keychain credentials fails, `Dirty` is already durable on disk so auto-auth stays blocked.
    pub fn store_credentials_and_mark_dirty(
        &self,
        bundle: PartitionedCredentialBundle,
        session_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(&bundle.issuer_fingerprint)?;
        if session_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_SESSION_GENERATION",
                "session_generation must be >= 1",
            ));
        }
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        match self.inspect_pending_revoke_lock_unlocked(&fp) {
            Ok(Some(_)) => {
                return Err(SecurityError::new(
                    "PENDING_REVOKE_LOCK_ACTIVE",
                    "Cannot complete sign-in while pending_revoke.json lock is active",
                ));
            }
            Err(corrupt) => return Err(corrupt),
            Ok(None) => {}
        }

        let (_, existing_marker) = self.inspect_clean_exit_marker_unlocked(&fp)?;
        let existing_gen = existing_marker.map(|m| m.session_generation).unwrap_or(0);
        let effective_gen = session_generation.max(existing_gen.saturating_add(1));

        // Bugbot #5109216762: Persist Dirty(effective_gen) FIRST before publishing credentials!
        let dirty_record = self.mark_session_active_dirty_unlocked(&fp, effective_gen, now_ms)?;
        self.keychain.put_bundle(bundle)?;
        Ok(dirty_record)
    }

    /// Flips `clean_exit_marker` to `Clean` ONLY when (P1-06):
    /// 1. No `pending_revoke.json` lock is active or corrupted; AND
    /// 2. Disk currently holds `Dirty(expected_session_generation)` (or idempotently `Clean(expected_session_generation)`).
    ///    Refuses `Missing`, `Corrupted`, or any mismatched generation.
    pub fn mark_clean_exit(
        &self,
        issuer_fingerprint: &str,
        expected_session_generation: u64,
        now_ms: u64,
    ) -> Result<CleanExitMarkerRecord, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if expected_session_generation == 0 {
            return Err(SecurityError::new(
                "INVALID_SESSION_GENERATION",
                "session_generation must be >= 1",
            ));
        }
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        match self.inspect_pending_revoke_lock_unlocked(&fp) {
            Ok(Some(_)) => {
                return Err(SecurityError::new(
                    "REVOKE_LOCK_ACTIVE_CANNOT_MARK_CLEAN",
                    "Cannot flip clean_exit_marker to clean while pending_revoke.json lock is active",
                ));
            }
            Err(corrupt) => return Err(corrupt),
            Ok(None) => {}
        }

        let (current_status, current_marker) = self.inspect_clean_exit_marker_unlocked(&fp)?;
        match (current_status, current_marker) {
            (CleanExitInspectStatus::Dirty, Some(existing)) => {
                if existing.session_generation != expected_session_generation {
                    return Err(SecurityError::new(
                        "STALE_SESSION_GENERATION_EXIT",
                        "Session generation does not match active dirty marker owner",
                    ));
                }
            }
            (CleanExitInspectStatus::Clean, Some(existing)) => {
                if existing.session_generation == expected_session_generation {
                    return Ok(existing);
                }
                return Err(SecurityError::new(
                    "STALE_SESSION_GENERATION_EXIT",
                    "Session generation does not match persisted clean marker owner",
                ));
            }
            (CleanExitInspectStatus::Missing, _) => {
                return Err(SecurityError::new(
                    "CLEAN_EXIT_MARKER_MISSING",
                    "Cannot mark clean exit without an active dirty session marker",
                ));
            }
            _ => {
                return Err(SecurityError::new(
                    "CLEAN_EXIT_MARKER_CORRUPTED",
                    "Cannot mark clean exit over corrupted clean_exit_marker",
                ));
            }
        }

        let clean_record = CleanExitMarkerRecord {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            issuer_fingerprint: fp.clone(),
            state: CleanExitState::Clean,
            session_generation: expected_session_generation,
            updated_at_ms: now_ms,
        };
        let marker_path = self.clean_exit_marker_path(&fp)?;
        atomic_write_json(&marker_path, &clean_record)?;
        Ok(clean_record)
    }

    // -------------------------------------------------------------------------
    // 6-Breakpoint Revocation Write-Lock State Machine (`pending_revoke.json`)
    // -------------------------------------------------------------------------

    /// Breakpoint 1 (Serialized, Conflict-First & Idempotent — P1-06 / Bugbot #5108749424):
    /// - Checks existing `pending_revoke.json` conflict BEFORE mutating `clean_exit_marker.json`!
    /// - Preserves monotonic `session_generation` (`max(existing, incoming)`).
    /// - Matching `(tenant_id, actor_id)` -> idempotent recovery: preserves `revoke_operation_id`,
    ///   NEVER regresses `phase`, NEVER lowers `target_control_epoch` (`max`), preserves `credentials_wiped`.
    /// - Conflicting `(tenant_id, actor_id)` -> rejects `REVOKE_LOCK_CONFLICT` with zero disk mutation.
    #[allow(clippy::too_many_arguments)]
    pub fn begin_revoke_persist_lock(
        &self,
        issuer_fingerprint: &str,
        tenant_id: &str,
        actor_id: &str,
        target_control_epoch: u64,
        reason: &str,
        session_generation: u64,
        now_ms: u64,
    ) -> Result<PendingRevokeLock, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        if target_control_epoch == 0 {
            return Err(SecurityError::new(
                "INVALID_EPOCH",
                "target_control_epoch must be >= 1",
            ));
        }
        let tenant = sanitize_identifier(tenant_id, "INVALID_REVOKE_CONTEXT")?;
        let actor = sanitize_identifier(actor_id, "INVALID_REVOKE_CONTEXT")?;
        let reason_code = normalize_revoke_reason_code(reason).to_string();

        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        let lock_path = self.pending_revoke_path(&fp)?;
        // Bugbot #5108749424: Check existing lock conflict BEFORE touching clean_exit_marker!
        let existing_lock = self.inspect_pending_revoke_lock_unlocked(&fp)?;
        if let Some(ref existing) = existing_lock {
            if existing.tenant_id != tenant || existing.actor_id != actor {
                return Err(SecurityError::new(
                    "REVOKE_LOCK_CONFLICT",
                    "Existing active revoke lock belongs to a different tenant/actor scope",
                ));
            }
        }

        let (_, existing_marker) = self.inspect_clean_exit_marker_unlocked(&fp)?;
        let existing_gen = existing_marker.map(|m| m.session_generation).unwrap_or(0);
        let monotonic_gen = session_generation.max(existing_gen).max(1);
        self.mark_session_active_dirty_unlocked(&fp, monotonic_gen, now_ms)?;

        if let Some(mut existing) = existing_lock {
            existing.target_control_epoch =
                existing.target_control_epoch.max(target_control_epoch);
            existing.updated_at_ms = now_ms;
            atomic_write_json(&lock_path, &existing)?;
            return Ok(existing);
        }

        let revoke_operation_id = format!("revop_{}", generate_csprng_hex(12)?);
        let has_existing_creds = self.keychain.has_bundle(&fp)?;
        let lock = PendingRevokeLock {
            schema_version: AUTH_STATE_SCHEMA_VERSION,
            revoke_operation_id,
            issuer_fingerprint: fp.clone(),
            tenant_id: tenant,
            actor_id: actor,
            target_control_epoch,
            reason_code,
            phase: RevokeLockPhase::LockPersisted,
            credentials_wiped: false,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            last_attempt_status: None,
            last_error_code: None,
            old_bearer_retained: has_existing_creds,
        };

        atomic_write_json(&lock_path, &lock)?;
        Ok(lock)
    }

    /// Breakpoint 2 -> 3 (Serialized, Operation-Bound & Monotonic — P1-06):
    /// Deletes Keychain slot for `issuer_fingerprint` ONLY, sets `credentials_wiped = true`,
    /// `old_bearer_retained = false`, and monotonically advances `LockPersisted -> CredentialsWiped`
    /// (NEVER regresses `PushRetryRequired` or `ReauthRequired`!).
    pub fn wipe_credentials_for_revoke(
        &self,
        issuer_fingerprint: &str,
        expected_revoke_operation_id: &str,
        now_ms: u64,
    ) -> Result<PendingRevokeLock, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let expected_op = expected_revoke_operation_id.trim();
        if expected_op.len() < 8 {
            return Err(SecurityError::new(
                "REVOKE_OPERATION_ID_MISMATCH",
                "expected_revoke_operation_id is required",
            ));
        }
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        let mut lock = self
            .inspect_pending_revoke_lock_unlocked(&fp)?
            .ok_or_else(|| {
                SecurityError::new(
                    "REVOKE_LOCK_NOT_PERSISTED",
                    "Refuse to wipe credentials before pending_revoke.json lock is persisted",
                )
            })?;

        if lock.revoke_operation_id != expected_op {
            return Err(SecurityError::new(
                "REVOKE_OPERATION_ID_MISMATCH",
                "revoke_operation_id does not match active partition lock",
            ));
        }

        let _ = self.keychain.delete_bundle(&fp)?;
        lock.credentials_wiped = true;
        lock.old_bearer_retained = false;
        if lock.phase < RevokeLockPhase::CredentialsWiped {
            lock.phase = RevokeLockPhase::CredentialsWiped;
        }
        lock.updated_at_ms = now_ms;

        let lock_path = self.pending_revoke_path(&fp)?;
        atomic_write_json(&lock_path, &lock)?;
        Ok(lock)
    }

    /// Breakpoint 4 & 5 (Serialized, Operation-Bound, Monotonic, Sanitized Diagnostics):
    /// Records non-success push outcome without persisting raw external detail strings.
    /// Ensures Keychain has ZERO residual old Bearer token.
    pub fn record_revoke_push_failure(
        &self,
        issuer_fingerprint: &str,
        expected_revoke_operation_id: &str,
        outcome: RevokePushOutcome,
        now_ms: u64,
    ) -> Result<PendingRevokeLock, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let expected_op = expected_revoke_operation_id.trim();
        if expected_op.len() < 8 {
            return Err(SecurityError::new(
                "REVOKE_OPERATION_ID_MISMATCH",
                "expected_revoke_operation_id is required",
            ));
        }
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        let mut lock = self
            .inspect_pending_revoke_lock_unlocked(&fp)?
            .ok_or_else(|| {
                SecurityError::new(
                    "REVOKE_LOCK_NOT_FOUND",
                    "No pending_revoke.json lock found for this issuerFingerprint",
                )
            })?;

        if lock.revoke_operation_id != expected_op {
            return Err(SecurityError::new(
                "REVOKE_OPERATION_ID_MISMATCH",
                "revoke_operation_id does not match active partition lock",
            ));
        }

        // Defensive guarantee: old bearer token must NEVER linger in Keychain once revoke started.
        let _ = self.keychain.delete_bundle(&fp)?;
        lock.credentials_wiped = true;
        lock.old_bearer_retained = false;
        lock.updated_at_ms = now_ms;

        match outcome {
            RevokePushOutcome::NetworkTimeout => {
                if lock.phase < RevokeLockPhase::PushRetryRequired {
                    lock.phase = RevokeLockPhase::PushRetryRequired;
                }
                lock.last_attempt_status = None;
                lock.last_error_code = Some("CONTROL_PLANE_NETWORK_TIMEOUT".to_string());
            }
            RevokePushOutcome::ServerError { status } => {
                if lock.phase < RevokeLockPhase::PushRetryRequired {
                    lock.phase = RevokeLockPhase::PushRetryRequired;
                }
                lock.last_attempt_status = Some(status);
                lock.last_error_code = Some("CONTROL_PLANE_SERVER_ERROR".to_string());
            }
            RevokePushOutcome::AuthRejected { status } => {
                lock.phase = RevokeLockPhase::ReauthRequired;
                lock.last_attempt_status = Some(status);
                lock.last_error_code = Some(if status == 403 {
                    "CONTROL_PLANE_AUTH_FORBIDDEN".to_string()
                } else {
                    "CONTROL_PLANE_AUTH_UNAUTHORIZED".to_string()
                });
            }
        }

        let lock_path = self.pending_revoke_path(&fp)?;
        atomic_write_json(&lock_path, &lock)?;
        Ok(lock)
    }

    /// Breakpoint 6 (Serialized, Operation-Bound, Pre-Unlock Credential Wipe Verified):
    /// Unlocks `pending_revoke.json` ONLY when:
    /// - Credentials have been wiped (`lock.credentials_wiped == true`, `phase >= CredentialsWiped`,
    ///   and Keychain slot for `target_fp` is confirmed empty);
    /// - Proof matches `issuer_fingerprint`, `revoke_operation_id`, `tenant_id`, and `actor_id`;
    /// - Proof is NOT locally derived, IS signature-verified, has HTTP `200` status, and
    ///   `observed_control_epoch >= lock.target_control_epoch`.
    pub fn try_unlock_revoke_lock(
        &self,
        target_issuer_fingerprint: &str,
        expected_revoke_operation_id: &str,
        proof: &VerifiedRevokeProof,
    ) -> Result<(), SecurityError> {
        let target_fp = validate_issuer_fingerprint(target_issuer_fingerprint)?;
        let proof_fp = validate_issuer_fingerprint(&proof.issuer_fingerprint)?;
        let expected_op = expected_revoke_operation_id.trim();
        if expected_op.len() < 8 {
            return Err(SecurityError::new(
                "REVOKE_OPERATION_ID_MISMATCH",
                "expected_revoke_operation_id is required",
            ));
        }

        let pmutex = self.partition_mutex(&target_fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        let lock = self
            .inspect_pending_revoke_lock_unlocked(&target_fp)?
            .ok_or_else(|| {
                SecurityError::new(
                    "REVOKE_LOCK_NOT_FOUND",
                    "No pending_revoke.json lock exists in target issuerFingerprint partition",
                )
            })?;

        if proof_fp != target_fp {
            return Err(SecurityError::new(
                "CROSS_DEPLOYMENT_PROOF_REJECTED",
                "Proof issuerFingerprint does not match target deployment partition",
            ));
        }
        if lock.revoke_operation_id != expected_op
            || proof.revoke_operation_id != lock.revoke_operation_id
        {
            return Err(SecurityError::new(
                "REVOKE_OPERATION_ID_MISMATCH",
                "Proof revoke_operation_id does not match active partition lock",
            ));
        }
        if proof.tenant_id != lock.tenant_id || proof.actor_id != lock.actor_id {
            return Err(SecurityError::new(
                "REVOKE_SCOPE_MISMATCH",
                "Proof tenant_id or actor_id does not match active partition lock",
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
        let receipt_id = validate_safe_receipt_id(&proof.receipt_id)?;
        // P1-06: Explicit proof_kind dispatch verifying distinct server receipt contracts!
        match proof.proof_kind {
            RevokeProofKind::ServerRevokeReceipt => {
                if !(receipt_id.starts_with("rcpt_server_revoke_")
                    || receipt_id.starts_with("rcpt_revoke_"))
                {
                    return Err(SecurityError::new(
                        "PROOF_KIND_RECEIPT_MISMATCH",
                        "ServerRevokeReceipt requires a server revoke receipt_id prefix",
                    ));
                }
            }
            RevokeProofKind::EpochCheckReceipt => {
                if !(receipt_id.starts_with("rcpt_epoch_") || receipt_id.starts_with("epoch_")) {
                    return Err(SecurityError::new(
                        "PROOF_KIND_RECEIPT_MISMATCH",
                        "EpochCheckReceipt requires an epoch-check receipt_id prefix",
                    ));
                }
            }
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
        // Bugbot #5108560272: NEVER unlock while credentials remain unwiped or Keychain still holds a slot!
        if !lock.credentials_wiped
            || lock.phase < RevokeLockPhase::CredentialsWiped
            || self.keychain.has_bundle(&target_fp)?
        {
            return Err(SecurityError::new(
                "CREDENTIALS_NOT_WIPED",
                "Cannot unlock pending_revoke.json before partition credentials are confirmed wiped",
            ));
        }

        let lock_path = self.pending_revoke_path(&target_fp)?;
        fs::remove_file(&lock_path).map_err(|_| {
            SecurityError::new("IO_ERROR", "Failed to remove unlocked pending_revoke.json")
        })?;
        sync_parent_dir(&lock_path)?;
        Ok(())
    }

    /// Produces a non-secret status summary safe for `SanitizedSessionView`.
    pub fn summarize_partition(
        &self,
        issuer_fingerprint: &str,
    ) -> Result<PartitionAuthStatusSummary, SecurityError> {
        let fp = validate_issuer_fingerprint(issuer_fingerprint)?;
        let pmutex = self.partition_mutex(&fp)?;
        let _guard = pmutex.lock().map_err(|_| {
            SecurityError::new("PARTITION_LOCK_POISONED", "Partition state mutex poisoned")
        })?;

        let bundle = self.keychain.get_bundle(&fp)?;
        let (clean_status, _) = self.inspect_clean_exit_marker_unlocked(&fp)?;
        let (pending_revoke_locked, revoke_operation_id, revoke_phase, lock_err) =
            match self.inspect_pending_revoke_lock_unlocked(&fp) {
                Ok(Some(lock)) => (
                    true,
                    Some(lock.revoke_operation_id),
                    Some(lock.phase),
                    None,
                ),
                Ok(None) => (false, None, None, None),
                Err(err) => (true, None, None, Some(err.code)),
            };
        let eligibility = self.evaluate_auto_auth_eligibility_unlocked(&fp)?;
        let (auto_auth_allowed, lock_reason) = match eligibility {
            AutoAuthEligibility::Eligible { .. } => (true, None),
            AutoAuthEligibility::Blocked { reason, .. } => {
                (false, Some(lock_err.unwrap_or(reason)))
            }
        };
        Ok(PartitionAuthStatusSummary {
            issuer_fingerprint: fp,
            has_credentials: bundle.is_some(),
            principal_summary: bundle.map(|b| b.principal_summary),
            clean_exit_status: clean_status,
            pending_revoke_locked,
            revoke_operation_id,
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
                "Auth state directory cannot be a symlink",
            ));
        }
        if !meta.file_type().is_dir() {
            return Err(SecurityError::new(
                "PATH_TRAVERSAL_REJECTED",
                "Auth state path is not a directory",
            ));
        }
    } else {
        fs::create_dir_all(dir).map_err(|_| {
            SecurityError::new("IO_ERROR", "Failed to create auth state directory")
        })?;
    }
    Ok(())
}

/// Single-fd `O_NOFOLLOW` regular-file reader (anti-TOCTOU: opens once with `O_NOFOLLOW`,
/// verifies `file.metadata().is_file()` and bounded size on the SAME descriptor, then reads).
fn read_regular_file_no_follow(
    path: &Path,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, SecurityError> {
    let mut open_opts = OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    open_opts.custom_flags(O_NOFOLLOW_FLAG);

    let file = match open_opts.open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            #[cfg(unix)]
            if err.raw_os_error() == Some(OS_ELOOP_ERRNO) {
                return Err(SecurityError::new(
                    "SYMLINK_REJECTED",
                    "Kernel O_NOFOLLOW rejected symlink state file",
                ));
            }
            return Err(SecurityError::new(
                "IO_ERROR",
                "Failed to open state file with O_NOFOLLOW",
            ));
        }
    };

    let meta = file.metadata().map_err(|_| {
        SecurityError::new("IO_ERROR", "Failed to stat opened state file descriptor")
    })?;
    if !meta.file_type().is_file() {
        return Err(SecurityError::new(
            "STATE_FILE_INVALID_TYPE",
            "State file descriptor is not a regular file",
        ));
    }
    if meta.len() > max_bytes as u64 {
        return Err(SecurityError::new(
            "STATE_FILE_TOO_LARGE",
            "State file exceeds safety byte cap",
        ));
    }

    let mut raw = Vec::new();
    file.take((max_bytes + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|_| SecurityError::new("IO_ERROR", "Failed to read opened state file"))?;
    if raw.len() > max_bytes {
        return Err(SecurityError::new(
            "STATE_FILE_TOO_LARGE",
            "State file exceeds safety byte cap",
        ));
    }
    Ok(Some(raw))
}

fn sync_parent_dir(target: &Path) -> Result<(), SecurityError> {
    let Some(parent) = target.parent() else {
        return Ok(());
    };
    let dir = File::open(parent).map_err(|_| {
        SecurityError::new("IO_ERROR", "Failed to open parent directory for sync_all")
    })?;
    dir.sync_all().map_err(|_| {
        SecurityError::new("IO_ERROR", "Failed to sync parent directory metadata")
    })?;
    Ok(())
}

/// Atomically persists JSON with explicit `0600` mode, `O_NOFOLLOW`, `sync_all`, POSIX `rename`,
/// and parent directory `sync_all`.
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

    let bytes = serde_json::to_vec_pretty(value).map_err(|_| {
        SecurityError::new("SERIALIZE_ERROR", "Failed to serialize auth state JSON")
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
    #[cfg(unix)]
    {
        open_opts.mode(0o600);
        open_opts.custom_flags(O_NOFOLLOW_FLAG);
    }

    let mut file = open_opts.open(&tmp_path).map_err(|_| {
        SecurityError::new("IO_ERROR", "Failed to create atomic 0600 temp file")
    })?;
    if file.write_all(&bytes).and_then(|_| file.sync_all()).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(SecurityError::new(
            "IO_ERROR",
            "Failed to write and fsync atomic temp file",
        ));
    }
    drop(file);

    if fs::rename(&tmp_path, target).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(SecurityError::new(
            "IO_ERROR",
            "Failed to atomically rename state file",
        ));
    }
    sync_parent_dir(target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample_bundle(fp: &str, principal: &str, token: &str) -> PartitionedCredentialBundle {
        PartitionedCredentialBundle {
            issuer_fingerprint: fp.to_string(),
            tenant_id: "tenant_synth_001".to_string(),
            actor_id: "owner_a".to_string(),
            principal_summary: principal.to_string(),
            bearer_assertion: token.to_string(),
            policy_epoch: 2,
            control_epoch: 3,
        }
    }

    #[test]
    fn test_issuer_fingerprint_strict_raw_64_hex_and_keychain_physical_partitioning() {
        let tmp = TempDir::new().expect("tempdir");
        let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());

        let fp_a = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-alpha");
        let fp_b = compute_issuer_fingerprint("http://127.0.0.1:3195", "deploy-beta");
        assert_eq!(fp_a.len(), 64);
        assert_eq!(fp_b.len(), 64);
        assert_ne!(fp_a, fp_b);

        // P2-01: Reject invalid, uppercase, traversal, AND leading/trailing whitespace fingerprints!
        let leading_ws = format!(" {}", fp_a);
        let trailing_ws = format!("{}\n", fp_a);
        let wrapped_ws = format!(" {} ", fp_a);
        for bad in [
            "",
            "short",
            &fp_a.to_uppercase(),
            &leading_ws,
            &trailing_ws,
            &wrapped_ws,
            "../etc/passwd",
            &format!("{}g", &fp_a[..63]),
            &format!("{}/escape", &fp_a[..57]),
        ] {
            assert_eq!(
                validate_issuer_fingerprint(bad).unwrap_err().code,
                "INVALID_ISSUER_FINGERPRINT",
                "expected rejection for {:?}",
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

        assert!(store.keychain().delete_bundle(&fp_a).expect("del A"));
        assert!(!store.keychain().has_bundle(&fp_a).expect("has A"));
        assert!(store.keychain().has_bundle(&fp_b).expect("has B"));
    }

    #[cfg(unix)]
    #[test]
    fn test_state_files_enforce_0600_mode_and_reject_symlinks_on_read_and_write() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let tmp = TempDir::new().expect("tempdir");
        let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-perms");

        store
            .mark_session_active_dirty(&fp, 1, 1_000)
            .expect("write dirty marker");
        let marker_path = store.clean_exit_marker_path(&fp).expect("marker path");
        let marker_mode = fs::metadata(&marker_path)
            .expect("stat marker")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(marker_mode, 0o600, "clean_exit_marker must be 0600");

        store
            .begin_revoke_persist_lock(
                &fp,
                "tenant_synth_001",
                "owner_a",
                3,
                "emergency_revoke",
                2,
                2_000,
            )
            .expect("write revoke lock");
        let lock_path = store.pending_revoke_path(&fp).expect("lock path");
        let lock_mode = fs::metadata(&lock_path)
            .expect("stat lock")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(lock_mode, 0o600, "pending_revoke.json must be 0600");

        // Replace lock with symlink -> single-fd O_NOFOLLOW read AND write both reject!
        let decoy = tmp.path().join("decoy.json");
        fs::write(&decoy, b"{}").expect("write decoy");
        fs::remove_file(&lock_path).expect("rm lock");
        symlink(&decoy, &lock_path).expect("symlink lock");

        assert_eq!(
            store
                .inspect_pending_revoke_lock(&fp)
                .unwrap_err()
                .code,
            "SYMLINK_REJECTED"
        );
        assert_eq!(
            store
                .begin_revoke_persist_lock(
                    &fp,
                    "tenant_synth_001",
                    "owner_a",
                    4,
                    "retry",
                    2,
                    3_000,
                )
                .unwrap_err()
                .code,
            "SYMLINK_REJECTED"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_p1_06_dirty_write_failure_keeps_keychain_empty_so_old_clean_never_becomes_eligible() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new().expect("tempdir");
        let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-readonly-dirty");

        // Prepare Clean(8) on disk with EMPTY Keychain slot
        store
            .mark_session_active_dirty(&fp, 8, 1_000)
            .expect("dirty 8");
        store.mark_clean_exit(&fp, 8, 1_100).expect("clean 8");
        assert!(!store.keychain().has_bundle(&fp).expect("empty slot"));

        // Make partition directory read-only so Dirty(9) write fails with IO_ERROR
        let part_dir = store.partition_dir(&fp).expect("part dir");
        fs::set_permissions(&part_dir, fs::Permissions::from_mode(0o500)).expect("chmod 0500");

        let write_res = store.store_credentials_and_mark_dirty(
            sample_bundle(&fp, "owner@ro", "tok_should_not_be_published"),
            9,
            2_000,
        );

        // Always restore directory permissions before assertions so TempDir cleans up cleanly
        fs::set_permissions(&part_dir, fs::Permissions::from_mode(0o700)).expect("chmod 0700");

        assert_eq!(write_res.unwrap_err().code, "IO_ERROR");
        assert!(
            !store.keychain().has_bundle(&fp).expect("still empty"),
            "Bugbot #5109216762: Keychain slot MUST remain empty when Dirty write fails"
        );
        // Old Clean(8) + empty slot MUST stay Blocked (NEVER Eligible!)
        assert!(matches!(
            store
                .evaluate_auto_auth_eligibility(&fp)
                .expect("eval after restore"),
            AutoAuthEligibility::Blocked {
                code: "KEYCHAIN_CREDENTIALS_MISSING",
                ..
            }
        ));
    }

    mod clean_exit_marker {
        use super::*;

        #[test]
        fn test_clean_exit_marker_blocks_missing_dirty_corrupted_and_stale_generation_exit() {
            let tmp = TempDir::new().expect("tempdir");
            let store = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "deploy-clean-exit");
            store
                .keychain()
                .put_bundle(sample_bundle(&fp, "owner@alpha", "tok_secret_a"))
                .expect("put bundle");

            // 1. Missing marker -> fail-closed AND cannot mark_clean_exit from Missing (P1-06)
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
                store.mark_clean_exit(&fp, 1, 1_500).unwrap_err().code,
                "CLEAN_EXIT_MARKER_MISSING"
            );

            // 2. Active session writes Dirty(1), then normal clean exit flips Dirty(1) -> Clean(1)
            store.mark_session_active_dirty(&fp, 1, 1_800).expect("mark dirty gen 1");
            store.mark_clean_exit(&fp, 1, 2_000).expect("mark clean gen 1");
            // Idempotent same-generation clean exit succeeds; different generation rejected!
            store.mark_clean_exit(&fp, 1, 2_050).expect("idempotent clean gen 1");
            assert_eq!(
                store.mark_clean_exit(&fp, 2, 2_060).unwrap_err().code,
                "STALE_SESSION_GENERATION_EXIT"
            );
            assert_eq!(
                store
                    .evaluate_auto_auth_eligibility(&fp)
                    .expect("eval eligible"),
                AutoAuthEligibility::Eligible {
                    last_session_generation: 1
                }
            );

            // Stale generation (<= 1) cannot activate auto-auth
            assert_eq!(
                store
                    .activate_auto_auth_session(&fp, 1, 2_500)
                    .unwrap_err()
                    .code,
                "STALE_SESSION_GENERATION"
            );

            // 3. Activating auto-auth at generation 2 atomically persists `dirty` with generation 2
            let active = store
                .activate_auto_auth_session(&fp, 2, 3_000)
                .expect("activate gen 2");
            assert_eq!(active.state, CleanExitState::Dirty);
            assert_eq!(active.session_generation, 2);

            // Stale generation 1 late exit MUST NOT flip generation 2 dirty marker to clean!
            assert_eq!(
                store.mark_clean_exit(&fp, 1, 3_100).unwrap_err().code,
                "STALE_SESSION_GENERATION_EXIT"
            );
            assert_eq!(
                store.inspect_clean_exit_marker(&fp).expect("inspect").0,
                CleanExitInspectStatus::Dirty
            );

            // 4. Simulated crash/restart without normal exit -> sees `dirty` -> fail-closed!
            let restarted = DesktopAuthStateStore::new(tmp.path().to_path_buf());
            restarted
                .keychain()
                .put_bundle(sample_bundle(&fp, "owner@alpha", "tok_secret_a"))
                .expect("rehydrate keychain");
            assert!(matches!(
                restarted
                    .evaluate_auto_auth_eligibility(&fp)
                    .expect("eval dirty"),
                AutoAuthEligibility::Blocked {
                    code: "CLEAN_EXIT_MARKER_DIRTY",
                    clean_exit_status: CleanExitInspectStatus::Dirty,
                    ..
                }
            ));

            // 5. Corrupted marker file -> fail-closed!
            let marker_path = restarted.clean_exit_marker_path(&fp).expect("marker path");
            fs::write(&marker_path, "{broken_json").expect("corrupt marker");
            assert!(matches!(
                restarted
                    .evaluate_auto_auth_eligibility(&fp)
                    .expect("eval corrupted"),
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
                session_generation: 5,
                updated_at_ms: 5_000,
            };
            atomic_write_json(&marker_path, &wrong_partition_marker).expect("write mismatched");
            assert!(matches!(
                restarted
                    .evaluate_auto_auth_eligibility(&fp)
                    .expect("eval mismatched"),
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
            store.mark_session_active_dirty(&fp, 1, 900).expect("initial dirty");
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

            assert_eq!(
                store.mark_clean_exit(&fp, 2, 3_000).unwrap_err().code,
                "REVOKE_LOCK_ACTIVE_CANNOT_MARK_CLEAN"
            );
            assert_eq!(
                store.inspect_clean_exit_marker(&fp).expect("inspect").0,
                CleanExitInspectStatus::Dirty
            );
        }
    }

    mod revoke_lock_breakpoints {
        use super::*;

        #[test]
        fn test_revoke_lock_breakpoints_1_through_6_monotonic_idempotency_and_both_proof_kinds() {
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
            store.mark_session_active_dirty(&fp_a, 1, 900).expect("dirty A");
            store.mark_clean_exit(&fp_a, 1, 1_000).expect("clean A");
            store.mark_session_active_dirty(&fp_b, 1, 900).expect("dirty B");
            store.mark_clean_exit(&fp_b, 1, 1_000).expect("clean B");

            // Guard: cannot wipe credentials before Breakpoint 1 lock is persisted
            assert_eq!(
                store
                    .wipe_credentials_for_revoke(&fp_a, "revop_nonexistent_1234", 1_500)
                    .unwrap_err()
                    .code,
                "REVOKE_LOCK_NOT_PERSISTED"
            );

            // Breakpoint 1: persist pending_revoke.json BEFORE clearing UI / deleting Keychain
            // P2-04: Arbitrary raw secret text in reason is coerced to finite allowlist `other_revoke`!
            let bp1 = store
                .begin_revoke_persist_lock(
                    &fp_a,
                    "tenant_synth_001",
                    "owner_a",
                    5,
                    "Bearer_SECRET_RAW_REASON_DO_NOT_PERSIST",
                    4,
                    2_000,
                )
                .expect("bp1 lock persisted");
            assert_eq!(bp1.phase, RevokeLockPhase::LockPersisted);
            assert_eq!(bp1.reason_code, "other_revoke");
            let raw_lock_disk = fs::read_to_string(store.pending_revoke_path(&fp_a).expect("path"))
                .expect("read lock json");
            assert!(!raw_lock_disk.contains("SECRET_RAW_REASON"));
            assert!(!bp1.credentials_wiped);
            assert!(store.keychain().has_bundle(&fp_a).expect("still present pre-wipe"));

            // Bugbot #5108560272: CANNOT unlock while still in LockPersisted (credentials not wiped!)
            assert_eq!(
                store
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            revoke_operation_id: bp1.revoke_operation_id.clone(),
                            issuer_fingerprint: fp_a.clone(),
                            tenant_id: "tenant_synth_001".to_string(),
                            actor_id: "owner_a".to_string(),
                            proof_kind: RevokeProofKind::ServerRevokeReceipt,
                            signature_verified: true,
                            server_http_status: 200,
                            observed_control_epoch: 5,
                            receipt_id: "rcpt_revoke_too_early".to_string(),
                            derived_locally: false,
                        },
                    )
                    .unwrap_err()
                    .code,
                "CREDENTIALS_NOT_WIPED"
            );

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
            assert_eq!(loaded_bp2.revoke_operation_id, bp1.revoke_operation_id);

            // Breakpoint 3: delete Keychain, crash BEFORE pushing /control/v1/revoke -> restart keeps lock & zero creds
            let bp3 = restarted_bp2
                .wipe_credentials_for_revoke(&fp_a, &bp1.revoke_operation_id, 3_000)
                .expect("bp3 wipe");
            assert_eq!(bp3.phase, RevokeLockPhase::CredentialsWiped);
            assert!(bp3.credentials_wiped);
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

            // Breakpoint 4: /control/v1/revoke push fails with timeout or 5xx -> lock stays active
            let bp4_timeout = restarted_bp3
                .record_revoke_push_failure(
                    &fp_a,
                    &bp1.revoke_operation_id,
                    RevokePushOutcome::NetworkTimeout,
                    4_000,
                )
                .expect("bp4 timeout");
            assert_eq!(bp4_timeout.phase, RevokeLockPhase::PushRetryRequired);
            assert_eq!(
                bp4_timeout.last_error_code.as_deref(),
                Some("CONTROL_PLANE_NETWORK_TIMEOUT")
            );

            let bp4_5xx = restarted_bp3
                .record_revoke_push_failure(
                    &fp_a,
                    &bp1.revoke_operation_id,
                    RevokePushOutcome::ServerError { status: 503 },
                    4_500,
                )
                .expect("bp4 503");
            assert_eq!(bp4_5xx.phase, RevokeLockPhase::PushRetryRequired);
            assert_eq!(bp4_5xx.last_attempt_status, Some(503));

            // Bugbot #5108560276: repeated wipe after PushRetryRequired MUST NOT regress phase!
            let repeat_wipe = restarted_bp3
                .wipe_credentials_for_revoke(&fp_a, &bp1.revoke_operation_id, 4_600)
                .expect("repeat wipe");
            assert_eq!(repeat_wipe.phase, RevokeLockPhase::PushRetryRequired);
            assert_eq!(repeat_wipe.last_attempt_status, Some(503));

            // Breakpoint 5 (with pre-populated old credential slot!): BOTH 401 AND 403 wipe old slot & move to ReauthRequired!
            for reject_status in [401u16, 403u16] {
                restarted_bp3
                    .keychain()
                    .put_bundle(sample_bundle(&fp_a, "owner@alpha", "tok_stale_residual"))
                    .expect("plant stale bearer slot");
                assert!(restarted_bp3.keychain().has_bundle(&fp_a).expect("planted"));
                let bp5 = restarted_bp3
                    .record_revoke_push_failure(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        RevokePushOutcome::AuthRejected {
                            status: reject_status,
                        },
                        5_000 + u64::from(reject_status),
                    )
                    .expect("bp5 auth rejected");
                assert_eq!(bp5.phase, RevokeLockPhase::ReauthRequired);
                assert_eq!(bp5.last_attempt_status, Some(reject_status));
                assert!(!bp5.old_bearer_retained);
                assert!(
                    !restarted_bp3.keychain().has_bundle(&fp_a).expect("wiped"),
                    "Breakpoint 5 ({}) must confirm stale bearer slot is wiped",
                    reject_status
                );
            }

            // Bugbot #5108560284 + #5108749424:
            // 1) Re-invoking begin_revoke_persist_lock with lower epoch AND lower session_generation MUST NOT regress phase, epoch, OR marker generation!
            let idempotent_retry = restarted_bp3
                .begin_revoke_persist_lock(
                    &fp_a,
                    "tenant_synth_001",
                    "owner_a",
                    3, // lower than existing 5!
                    "emergency_revoke",
                    2, // lower than existing marker generation 4!
                    5_500,
                )
                .expect("idempotent retry");
            assert_eq!(idempotent_retry.revoke_operation_id, bp1.revoke_operation_id);
            assert_eq!(idempotent_retry.phase, RevokeLockPhase::ReauthRequired);
            assert_eq!(idempotent_retry.target_control_epoch, 5);
            let (_, marker_before_conflict) = restarted_bp3
                .inspect_clean_exit_marker(&fp_a)
                .expect("inspect marker");
            assert_eq!(marker_before_conflict.as_ref().expect("marker").session_generation, 4);

            // 2) Bugbot #5108749424: Conflicting tenant/actor MUST reject BEFORE touching clean_exit_marker!
            assert_eq!(
                restarted_bp3
                    .begin_revoke_persist_lock(
                        &fp_a,
                        "tenant_other",
                        "actor_other",
                        9,
                        "emergency_revoke",
                        99,
                        5_600,
                    )
                    .unwrap_err()
                    .code,
                "REVOKE_LOCK_CONFLICT"
            );
            let (_, marker_after_conflict) = restarted_bp3
                .inspect_clean_exit_marker(&fp_a)
                .expect("inspect marker after conflict");
            assert_eq!(
                marker_after_conflict, marker_before_conflict,
                "Conflicting revoke lock attempt MUST NOT mutate clean_exit_marker.json"
            );

            // Breakpoint 6: All forged/mismatched/401/403/stale/unverified/proof-kind-mismatch proofs MUST fail closed!
            let valid_epoch_proof = VerifiedRevokeProof {
                revoke_operation_id: bp1.revoke_operation_id.clone(),
                issuer_fingerprint: fp_a.clone(),
                tenant_id: "tenant_synth_001".to_string(),
                actor_id: "owner_a".to_string(),
                proof_kind: RevokeProofKind::EpochCheckReceipt,
                signature_verified: true,
                server_http_status: 200,
                observed_control_epoch: 5,
                receipt_id: "rcpt_epoch_verified_005".to_string(),
                derived_locally: false,
            };

            // 6a) Cross-deployment receipt from fp_b
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            issuer_fingerprint: fp_b.clone(),
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "CROSS_DEPLOYMENT_PROOF_REJECTED"
            );
            // 6b) Wrong revoke_operation_id
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            revoke_operation_id: "revop_wrong_operation_id".to_string(),
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "REVOKE_OPERATION_ID_MISMATCH"
            );
            // 6c) Wrong tenant_id or actor_id
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            actor_id: "wrong_actor".to_string(),
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "REVOKE_SCOPE_MISMATCH"
            );
            // 6d) Locally inferred control epoch
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            derived_locally: true,
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "LOCAL_EPOCH_INFERENCE_REJECTED"
            );
            // 6e) Unverified signature
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            signature_verified: false,
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "UNVERIFIED_SERVER_PROOF_REJECTED"
            );
            // 6f) Control plane HTTP 401 AND HTTP 403
            for bad_status in [401u16, 403u16] {
                assert_eq!(
                    restarted_bp3
                        .try_unlock_revoke_lock(
                            &fp_a,
                            &bp1.revoke_operation_id,
                            &VerifiedRevokeProof {
                                server_http_status: bad_status,
                                ..valid_epoch_proof.clone()
                            },
                        )
                        .unwrap_err()
                        .code,
                    "CONTROL_PLANE_STATUS_REJECTED"
                );
            }
            // 6g) Stale observed_control_epoch (< 5)
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            observed_control_epoch: 4,
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "INSUFFICIENT_CONTROL_EPOCH"
            );
            // 6h) P1-06: proof_kind mismatch (EpochCheckReceipt supplied with ServerRevoke receipt prefix)
            assert_eq!(
                restarted_bp3
                    .try_unlock_revoke_lock(
                        &fp_a,
                        &bp1.revoke_operation_id,
                        &VerifiedRevokeProof {
                            proof_kind: RevokeProofKind::EpochCheckReceipt,
                            receipt_id: "rcpt_server_revoke_wrong_kind".to_string(),
                            ..valid_epoch_proof.clone()
                        },
                    )
                    .unwrap_err()
                    .code,
                "PROOF_KIND_RECEIPT_MISMATCH"
            );

            // Positive unlock #1: Verified EpochCheckReceipt unlocks fp_a cleanly
            restarted_bp3
                .try_unlock_revoke_lock(&fp_a, &bp1.revoke_operation_id, &valid_epoch_proof)
                .expect("verified epoch-check proof unlocks fp_a");
            assert!(restarted_bp3
                .inspect_pending_revoke_lock(&fp_a)
                .expect("unlocked")
                .is_none());

            // Positive unlock #2: Verified ServerRevokeReceipt unlocks a fresh revoke on fp_b cleanly
            let lock_b = store
                .begin_revoke_persist_lock(
                    &fp_b,
                    "tenant_synth_001",
                    "owner_a",
                    6,
                    "emergency_revoke",
                    2,
                    6_000,
                )
                .expect("lock B");
            store
                .wipe_credentials_for_revoke(&fp_b, &lock_b.revoke_operation_id, 6_100)
                .expect("wipe B");
            store
                .try_unlock_revoke_lock(
                    &fp_b,
                    &lock_b.revoke_operation_id,
                    &VerifiedRevokeProof {
                        revoke_operation_id: lock_b.revoke_operation_id.clone(),
                        issuer_fingerprint: fp_b.clone(),
                        tenant_id: "tenant_synth_001".to_string(),
                        actor_id: "owner_a".to_string(),
                        proof_kind: RevokeProofKind::ServerRevokeReceipt,
                        signature_verified: true,
                        server_http_status: 200,
                        observed_control_epoch: 6,
                        receipt_id: "rcpt_server_revoke_006".to_string(),
                        derived_locally: false,
                    },
                )
                .expect("verified ServerRevokeReceipt unlocks fp_b");
            assert!(store
                .inspect_pending_revoke_lock(&fp_b)
                .expect("unlocked B")
                .is_none());
        }
    }
}
