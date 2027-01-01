pub mod auth_state;
pub mod ipc_gateway;
pub mod plane1_runtime;
pub mod runtime_hygiene;
pub mod security;
mod speech;
pub mod updater;

use auth_state::{
    compute_issuer_fingerprint, validate_issuer_fingerprint, AutoAuthEligibility,
    CleanExitInspectStatus, DesktopAuthStateStore, PartitionedCredentialBundle,
};
use ipc_gateway::{
    compute_ipc_deadline, evaluate_native_auth_sheet, execute_ipc_fetch_with_reserved_handle,
    resolve_client_request_id, resolve_client_stream_id, DesktopApiFetchRequest,
    DesktopApiFetchResponse, DesktopApiSseCloseReceipt, DesktopApiSseOpenRequest,
    DesktopApiSseOpenResponse, DesktopSseChannelEvent, HideWindowReceipt, InFlightFetchRegistry,
    NativeAuthSheetReceipt, NativeAuthSheetRequest, QuickDraftReceipt, QuickDraftStore,
    QuickDraftSubmissionRequest, ReservedFetchHandle, ReservedSseStream, SanitizedSessionView,
    SseStreamRegistry,
};
use plane1_runtime::{
    ActiveRuntimeCredentials, CredentialsOrWake, HibernateCheckOutcome, HumanConfirmTicketReceipt,
    OwnedHumanConfirmInFlightGuard, Plane1RuntimeManager, PLANE1_ALLOWED_ORIGINS,
};
use runtime_hygiene::{
    inspect_scoped_cache, query_process_memory_bytes, run_scoped_cache_cleanup,
    CacheCleanupPolicy, CacheCleanupReport, RuntimeHygieneAction, RuntimeHygieneSnapshot,
    RuntimeLifecyclePhase, CACHE_SCOPE_LABEL, CACHE_SUBDIR_NAME, DEFAULT_CACHE_MAX_BYTES,
    DEFAULT_CACHE_TTL_SECS,
};
use security::{
    inspect_capabilities_manifest, reopen_and_verify_artifact_in_dir,
    save_verified_artifact_in_dir, validate_caller_context_for_command, CapabilityAuditReport,
    SavedArtifactReceipt, SecurityError, VerifiedReopenReceipt,
};
use updater::{
    default_relaunch_macos_app, prompt_native_os_update_confirmation,
    resolve_app_bundle_from_exe_path, verify_candidate_app_codesign, UpdaterAction,
    UpdaterInstallHooks, UpdaterManager, UpdaterStatusSnapshot, DEFAULT_MAX_UNCOMPRESSED_BYTES,
    MAX_ARTIFACT_BYTES,
};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, RunEvent, State, WebviewWindow};

/// R5-01: Upper bound on transient `STALE_RUNTIME_PROBE` / `STALE_RUNTIME_ATTACH` retries
/// during interactive sign-in and startup auto-auth handshakes.
const MAX_HANDSHAKE_PROBE_ATTEMPTS: usize = 3;

/// R5-02 (Bugbot #5109642334): Upper bound on `get_session_state` probe-and-reverify iterations.
const MAX_SESSION_STATE_PROBE_ATTEMPTS: usize = 4;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1)
}

#[derive(Debug, Clone)]
struct AuthenticatedRevokeIdentity {
    issuer_fingerprint: String,
    tenant_id: String,
    actor_id: String,
    control_epoch: u64,
}

#[derive(Debug, Clone)]
struct PendingSignInSession {
    issuer_fingerprint: String,
    tenant_id: String,
    actor_id: String,
    control_epoch: u64,
    generation: u64,
    /// P1-B: Only populated when entering `complete_native_sign_in` from an ALREADY authenticated,
    /// unlocked session! Initial unauthenticated sign-in has `None` and NEVER grants revoke admission.
    prior_authenticated_identity: Option<AuthenticatedRevokeIdentity>,
}

#[derive(Debug, Clone)]
struct HostSessionSnapshot {
    active_issuer_fingerprint: Option<String>,
    session_generation: u64,
    authenticated: bool,
    locked: bool,
    lock_reason: Option<String>,
    active_tenant_id: Option<String>,
    active_actor_id: Option<String>,
    active_control_epoch: u64,
    startup_lock_error: Option<String>,
    /// R2-P1-11: Tracks an in-progress native sign-in handshake so same-actor revoke is admitted mid-handshake!
    sign_in_in_progress: Option<PendingSignInSession>,
    /// R3-P1-12: Tracks an in-progress startup auto-auth boot so overlapping get_session_state calls
    /// never misclassify this boot's Dirty marker as a prior crash!
    startup_in_progress_generation: Option<u64>,
    /// R1 Grok P1-01 / Bugbot #5110604752 & #5110604762: Sticky monotonic exit flag (never cleared).
    app_exiting: bool,
    /// R1 Grok P1-01: Count of in-flight native revokes between session freeze and durable lock + wipe.
    revoke_in_progress_count: usize,
}

impl Default for HostSessionSnapshot {
    fn default() -> Self {
        Self {
            active_issuer_fingerprint: None,
            session_generation: 0,
            authenticated: false,
            locked: false,
            lock_reason: None,
            active_tenant_id: None,
            active_actor_id: None,
            active_control_epoch: 1,
            startup_lock_error: None,
            sign_in_in_progress: None,
            startup_in_progress_generation: None,
            app_exiting: false,
            revoke_in_progress_count: 0,
        }
    }
}

struct RevokeInProgressGuard<'a> {
    session: &'a Mutex<HostSessionSnapshot>,
}

impl Drop for RevokeInProgressGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.session.lock() {
            guard.revoke_in_progress_count = guard.revoke_in_progress_count.saturating_sub(1);
        }
    }
}

/// W4 PR-a (`P1-03`): Synchronous pre-`spawn_blocking` authorization + reservation outcome for
/// REST fetch and SSE open. Always reserves `H` (`ReservedFetchHandle` / `ReservedSseStream`)
/// synchronously under `session` BEFORE `spawn_blocking` (preserving Bugbot `#5108749388`).
pub enum AuthorizedDispatch<H> {
    Ready {
        creds: ActiveRuntimeCredentials,
        reserved: H,
    },
    NeedsWake {
        canonical_data_dir: PathBuf,
        captured_gen: u64,
        issuer_fingerprint: String,
        bearer_assertion: String,
        reserved: H,
    },
}

impl<H: std::fmt::Debug> std::fmt::Debug for AuthorizedDispatch<H> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Ready { reserved, .. } => f
                .debug_struct("AuthorizedDispatch::Ready")
                .field("creds", &"[REDACTED]")
                .field("reserved", reserved)
                .finish(),
            Self::NeedsWake {
                captured_gen,
                reserved,
                ..
            } => f
                .debug_struct("AuthorizedDispatch::NeedsWake")
                .field("captured_gen", captured_gen)
                .field("bearer_assertion", &"[REDACTED]")
                .field("reserved", reserved)
                .finish(),
        }
    }
}

/// W4 PR-a (`P1-02`): Pre-`spawn_blocking` admission outcome for `confirm_human_action`, holding
/// an `OwnedHumanConfirmInFlightGuard` so the idle watchdog never hibernates across wake or dialog.
pub enum AuthorizedHumanConfirmDispatch {
    Ready {
        admitted_gen: u64,
        confirm_guard: OwnedHumanConfirmInFlightGuard,
    },
    NeedsWake {
        canonical_data_dir: PathBuf,
        admitted_gen: u64,
        issuer_fingerprint: String,
        bearer_assertion: String,
        confirm_guard: OwnedHumanConfirmInFlightGuard,
    },
}

/// Shared Desktop Host Coordinator (Fix Round 2 + W4 PR-a hardened):
/// - Owns the single shared partitioned `DesktopAuthStateStore`, `Plane1RuntimeManager`,
///   `SseStreamRegistry`, `InFlightFetchRegistry`, and `QuickDraftStore`.
/// - Enforces fail-closed auth gating across ALL business commands (fetch, SSE, confirm, artifacts, quick drafts, runtime hygiene).
/// - Strict acyclic lock order: `sign_in_gate -> exit_persistence_gate -> session -> { partition_mutex, runtime.state -> runtime.session_lock_reason -> (fetch_registry | sse_registry) }` (with leaf `watchdog_handle -> watchdog_stop` strictly outside all business locks).
pub struct DesktopSessionCoordinator {
    auth_store: Arc<DesktopAuthStateStore>,
    runtime: Arc<Plane1RuntimeManager>,
    sse_registry: Arc<SseStreamRegistry>,
    fetch_registry: Arc<InFlightFetchRegistry>,
    quick_draft_store: Arc<QuickDraftStore>,
    updater: Arc<UpdaterManager>,
    speech: speech::SpeechController,
    session: Mutex<HostSessionSnapshot>,
    sign_in_gate: Mutex<()>,
    exit_persistence_gate: Mutex<()>,
    last_cache_cleanup: Mutex<Option<CacheCleanupReport>>,
    watchdog_stop: Arc<(Mutex<bool>, Condvar)>,
    watchdog_handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Drop for DesktopSessionCoordinator {
    fn drop(&mut self) {
        self.stop_idle_watchdog();
    }
}

impl DesktopSessionCoordinator {
    pub fn new(auth_state_root: PathBuf) -> Self {
        Self::with_components(
            Arc::new(DesktopAuthStateStore::new(auth_state_root)),
            Arc::new(Plane1RuntimeManager::new()),
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        )
    }

    /// Bugbot #5108749403: Fail-closed coordinator when `app_data_dir()` is unavailable
    /// (NEVER falls back to system temp directory).
    pub fn new_fail_closed(reason_code: &'static str) -> Self {
        let runtime = Arc::new(Plane1RuntimeManager::new());
        runtime.lock_session_fail_closed(reason_code);
        let sse_registry = Arc::new(SseStreamRegistry::new());
        let fetch_registry = Arc::new(InFlightFetchRegistry::new());
        let activity_hook = runtime.activity_notifier();
        fetch_registry.bind_activity_hook(Arc::clone(&activity_hook));
        sse_registry.bind_activity_hook(activity_hook);
        Self {
            auth_store: Arc::new(DesktopAuthStateStore::new(PathBuf::from(
                "/nonexistent-fail-closed-auth-state",
            ))),
            runtime,
            sse_registry,
            fetch_registry,
            quick_draft_store: Arc::new(QuickDraftStore::new()),
            updater: Arc::new(UpdaterManager::from_compile_time_env()),
            speech: Default::default(),
            session: Mutex::new(HostSessionSnapshot {
                active_issuer_fingerprint: None,
                session_generation: 0,
                authenticated: false,
                locked: true,
                lock_reason: Some(reason_code.to_string()),
                active_tenant_id: None,
                active_actor_id: None,
                active_control_epoch: 1,
                startup_lock_error: Some(reason_code.to_string()),
                sign_in_in_progress: None,
                startup_in_progress_generation: None,
                app_exiting: false,
                revoke_in_progress_count: 0,
            }),
            sign_in_gate: Mutex::new(()),
            exit_persistence_gate: Mutex::new(()),
            last_cache_cleanup: Mutex::new(None),
            watchdog_stop: Arc::new((Mutex::new(false), Condvar::new())),
            watchdog_handle: Mutex::new(None),
        }
    }

    pub fn with_components(
        auth_store: Arc<DesktopAuthStateStore>,
        runtime: Arc<Plane1RuntimeManager>,
        sse_registry: Arc<SseStreamRegistry>,
        fetch_registry: Arc<InFlightFetchRegistry>,
        quick_draft_store: Arc<QuickDraftStore>,
    ) -> Self {
        let activity_hook = runtime.activity_notifier();
        fetch_registry.bind_activity_hook(Arc::clone(&activity_hook));
        sse_registry.bind_activity_hook(activity_hook);
        Self {
            auth_store,
            runtime,
            sse_registry,
            fetch_registry,
            quick_draft_store,
            updater: Arc::new(UpdaterManager::from_compile_time_env()),
            speech: Default::default(),
            session: Mutex::new(HostSessionSnapshot::default()),
            sign_in_gate: Mutex::new(()),
            exit_persistence_gate: Mutex::new(()),
            last_cache_cleanup: Mutex::new(None),
            watchdog_stop: Arc::new((Mutex::new(false), Condvar::new())),
            watchdog_handle: Mutex::new(None),
        }
    }

    /// Starts the idle hibernation watchdog backed by `Weak<Self>` + `Arc<(Mutex<bool>, Condvar)>`
    /// (`PR-A-P1-02`):
    /// - Holds ONLY `Weak<Self>` while sleeping so `DesktopSessionCoordinator::drop` stays reachable.
    /// - Idempotent: ignores duplicate calls while an active watchdog thread is still running,
    ///   and refuses to spawn once `stop_idle_watchdog()` / `handle_app_exit()` has fired.
    /// - Stores `JoinHandle` in leaf mutex `watchdog_handle` so `stop_idle_watchdog()` joins any
    ///   in-flight `-TERM -> -KILL` reap cleanly before process exit.
    pub fn start_idle_watchdog(self: &Arc<Self>, poll_interval: Duration) {
        let mut handle_slot = match self.watchdog_handle.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        if let Some(existing) = handle_slot.as_ref() {
            if !existing.is_finished() {
                return;
            }
        }
        let (stop_lock, _) = &*self.watchdog_stop;
        let already_stopped = match stop_lock.lock() {
            Ok(g) => *g,
            Err(e) => *e.into_inner(),
        };
        if already_stopped {
            return;
        }
        if let Some(stale) = handle_slot.take() {
            if stale.thread().id() != std::thread::current().id() {
                let _ = stale.join();
            }
        }

        let weak_coord = Arc::downgrade(self);
        let stop_pair = Arc::clone(&self.watchdog_stop);
        if let Ok(join_handle) = std::thread::Builder::new()
            .name("opcorbit-idle-watchdog".to_string())
            .spawn(move || {
                let (lock, cvar) = &*stop_pair;
                let mut guard = match lock.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                while !*guard {
                    let (next_guard, wait_res) = match cvar.wait_timeout(guard, poll_interval) {
                        Ok(res) => res,
                        Err(_) => return,
                    };
                    guard = next_guard;
                    if *guard {
                        break;
                    }
                    if wait_res.timed_out() {
                        drop(guard);
                        let Some(coord) = weak_coord.upgrade() else {
                            break;
                        };
                        let _ = coord.maybe_hibernate_if_idle();
                        // Drop upgraded strong Arc BEFORE re-entering Condvar wait so
                        // `DesktopSessionCoordinator::drop` remains reachable during sleep!
                        drop(coord);
                        guard = match lock.lock() {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                    }
                }
            })
        {
            *handle_slot = Some(join_handle);
        }
    }

    pub fn stop_idle_watchdog(&self) {
        let handle = {
            let mut handle_slot = match self.watchdog_handle.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            let (lock, cvar) = &*self.watchdog_stop;
            match lock.lock() {
                Ok(mut stopped) => {
                    *stopped = true;
                    cvar.notify_all();
                }
                Err(e) => {
                    *e.into_inner() = true;
                    cvar.notify_all();
                }
            }
            handle_slot.take()
        };
        if let Some(join_handle) = handle {
            // Skip self-join if the final strong `Arc` dropped on the watchdog thread itself.
            if join_handle.thread().id() != std::thread::current().id() {
                let _ = join_handle.join();
            }
        }
    }

    /// Evaluates 30m idle managed hibernation strictly obeying acyclic lock order:
    /// `session -> runtime.state -> runtime.session_lock_reason -> (fetch_registry | sse_registry)`.
    /// Drops `ReapBarrierGuard` (and underlying `ManagedChildGuard`) strictly OUTSIDE ALL LOCKS!
    pub fn maybe_hibernate_if_idle(&self) -> HibernateCheckOutcome {
        let (outcome, reap_guard) = {
            let Ok(guard) = self.session.lock() else {
                return HibernateCheckOutcome::SkippedLockedOrExiting;
            };
            if Self::is_session_blocked(&guard)
                || !guard.authenticated
                || guard.sign_in_in_progress.is_some()
                || guard.startup_in_progress_generation.is_some()
            {
                return HibernateCheckOutcome::SkippedLockedOrExiting;
            }
            self.runtime
                .try_begin_hibernate_if_idle(&self.fetch_registry, &self.sse_registry)
        };
        // Both `runtime.state` and `session` locks are dropped BEFORE reaping the managed child!
        drop(reap_guard);
        outcome
    }

    /// P1-09a + P1-D: Debug/test-ONLY opt-in fixture hook for `verify-native-tauri-webview.mjs` Scenarios A/B/C.
    /// Completely compiled OUT in `--release` builds so release remains 100% default-deny!
    /// REQUIRES an explicit isolated temporary `OPCORBIT_DESKTOP_TEST_AUTH_STATE_DIR` inside canonical
    /// `std::env::temp_dir()`, distinct from default `app_data_dir`, AND strictly fresh (no existing
    /// `clean_exit_marker.json` or `pending_revoke.json` in target partition)!
    #[cfg(any(test, debug_assertions))]
    pub fn maybe_seed_debug_test_auth_session(
        &self,
        default_app_data_dir: Option<&Path>,
    ) -> Result<bool, SecurityError> {
        if std::env::var("OPCORBIT_DESKTOP_TEST_AUTH_FIXTURE").as_deref() != Ok("1") {
            return Ok(false);
        }
        let isolated_dir = resolve_debug_test_auth_state_dir().ok_or_else(|| {
            SecurityError::new(
                "TEST_AUTH_FIXTURE_ISOLATED_DIR_REQUIRED",
                "OPCORBIT_DESKTOP_TEST_AUTH_STATE_DIR must be explicitly set to an isolated temporary directory",
            )
        })?;
        self.seed_debug_test_auth_session_for_isolated_dir(&isolated_dir, default_app_data_dir)
    }

    #[cfg(any(test, debug_assertions))]
    pub fn seed_debug_test_auth_session_for_isolated_dir(
        &self,
        expected_isolated_dir: &Path,
        default_app_data_dir: Option<&Path>,
    ) -> Result<bool, SecurityError> {
        if expected_isolated_dir.as_os_str().is_empty()
            || self.auth_store.state_root() != expected_isolated_dir
        {
            return Err(SecurityError::new(
                "TEST_AUTH_FIXTURE_ISOLATED_DIR_MISMATCH",
                "Refusing to seed debug auth fixture outside explicit isolated temporary directory",
            ));
        }
        let fp = self.resolve_target_issuer_fingerprint(None)?;
        validate_fresh_isolated_test_auth_dir(expected_isolated_dir, default_app_data_dir, &fp)?;

        let now_ms = now_epoch_ms();
        self.auth_store
            .keychain()
            .put_bundle(PartitionedCredentialBundle {
                issuer_fingerprint: fp.clone(),
                tenant_id: "tenant_synth_001".to_string(),
                actor_id: "owner_test_fixture".to_string(),
                principal_summary: "owner@debug-fixture".to_string(),
                bearer_assertion: "bearer_debug_fixture_only".to_string(),
                policy_epoch: 2,
                control_epoch: 2,
            })?;
        self.auth_store.mark_session_active_dirty(&fp, 1, now_ms)?;
        self.auth_store
            .mark_clean_exit(&fp, 1, now_ms.saturating_add(1))?;
        Ok(true)
    }

    pub fn auth_store(&self) -> &Arc<DesktopAuthStateStore> {
        &self.auth_store
    }

    pub fn runtime(&self) -> &Arc<Plane1RuntimeManager> {
        &self.runtime
    }

    pub fn updater(&self) -> &Arc<UpdaterManager> {
        &self.updater
    }

    pub fn sse_registry(&self) -> &Arc<SseStreamRegistry> {
        &self.sse_registry
    }

    pub fn fetch_registry(&self) -> &Arc<InFlightFetchRegistry> {
        &self.fetch_registry
    }

    pub fn quick_draft_store(&self) -> &Arc<QuickDraftStore> {
        &self.quick_draft_store
    }

    fn resolve_target_issuer_fingerprint_under_lock(
        guard: &HostSessionSnapshot,
        explicit: Option<&str>,
    ) -> Result<String, SecurityError> {
        if let Some(fp) = explicit {
            return validate_issuer_fingerprint(fp);
        }
        if let Some(ref active_fp) = guard.active_issuer_fingerprint {
            return Ok(active_fp.clone());
        }
        if let Ok(env_fp) = std::env::var("OPCORBIT_DESKTOP_ISSUER_FINGERPRINT") {
            if !env_fp.is_empty() {
                return validate_issuer_fingerprint(&env_fp);
            }
        }
        Ok(compute_issuer_fingerprint(
            "http://127.0.0.1:3000",
            "desktop-default-local",
        ))
    }

    #[cfg(any(test, debug_assertions))]
    fn resolve_target_issuer_fingerprint(&self, explicit: Option<&str>) -> Result<String, SecurityError> {
        if let Some(fp) = explicit {
            return validate_issuer_fingerprint(fp);
        }
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        Self::resolve_target_issuer_fingerprint_under_lock(&guard, None)
    }

    fn is_session_blocked(g: &HostSessionSnapshot) -> bool {
        g.startup_lock_error.is_some()
            || g.locked
            || g.app_exiting
            || g.revoke_in_progress_count > 0
    }

    fn ensure_sign_in_admitted(g: &HostSessionSnapshot) -> Result<(), SecurityError> {
        if let Some(ref startup_err) = g.startup_lock_error {
            return Err(SecurityError::new(startup_err.clone(), "Desktop host locked due to startup directory error"));
        }
        if g.app_exiting {
            return Err(SecurityError::new("APP_EXITING", "Desktop host is exiting; sign-in rejected"));
        }
        if g.revoke_in_progress_count > 0 {
            return Err(SecurityError::new("PENDING_REVOKE_LOCK_ACTIVE", "Native revoke is in progress; sign-in rejected"));
        }
        Ok(())
    }

    /// R5-01: Bounded handshake probe helper (up to `MAX_HANDSHAKE_PROBE_ATTEMPTS = 3`).
    fn probe_runtime_for_handshake(
        &self,
        data_dir: &Path,
        target_fp: &str,
        expected_gen: u64,
    ) -> Result<SanitizedSessionView, SecurityError> {
        let mut last_err: Option<SecurityError> = None;
        for attempt in 0..MAX_HANDSHAKE_PROBE_ATTEMPTS {
            {
                let guard = self.session.lock().map_err(|_| {
                    SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
                })?;
                let revoke_appeared = !matches!(
                    self.auth_store.inspect_pending_revoke_lock(target_fp),
                    Ok(None)
                );
                if guard.session_generation != expected_gen
                    || Self::is_session_blocked(&guard)
                    || revoke_appeared
                {
                    return Err(SecurityError::new(
                        "SESSION_REVOKED_OR_LOCKED",
                        "Session was revoked, locked, or superseded during handshake",
                    ));
                }
            }

            let summary = self.auth_store.summarize_partition(target_fp)?;
            if summary.pending_revoke_locked {
                return Err(SecurityError::new(
                    "SESSION_REVOKED_OR_LOCKED",
                    "Pending revoke lock active during handshake",
                ));
            }

            match self.runtime.ensure_started_with_auth_summary(
                data_dir,
                Some(&summary),
                true,
                expected_gen,
            ) {
                Ok(view) if !view.locked && view.authenticated => return Ok(view),
                Ok(_) => {
                    return Err(SecurityError::new(
                        "SESSION_REVOKED_OR_LOCKED",
                        "Runtime reported locked or unauthenticated state during handshake",
                    ));
                }
                Err(err)
                    if matches!(
                        err.code.as_str(),
                        "STALE_RUNTIME_PROBE" | "STALE_RUNTIME_ATTACH"
                    ) && attempt + 1 < MAX_HANDSHAKE_PROBE_ATTEMPTS =>
                {
                    last_err = Some(err);
                }
                Err(err) => {
                    last_err = Some(err);
                    break;
                }
            }
        }
        Err(last_err.unwrap_or_else(|| {
            SecurityError::new("RUNTIME_UNHEALTHY", "Runtime handshake probe failed")
        }))
    }

    fn clear_in_progress_for_gen(g: &mut HostSessionSnapshot, expected_gen: u64) {
        if g.startup_in_progress_generation == Some(expected_gen) {
            g.startup_in_progress_generation = None;
        }
        if g.sign_in_in_progress
            .as_ref()
            .is_some_and(|p| p.generation == expected_gen)
        {
            g.sign_in_in_progress = None;
        }
    }

    /// R5-01: Single-exit handshake probe + generation-verified commit/fail-closed rollback.
    fn finish_session_handshake(
        &self,
        data_dir: &Path,
        target_fp: &str,
        expected_gen: u64,
    ) -> Result<SanitizedSessionView, SecurityError> {
        let view = match self.probe_runtime_for_handshake(data_dir, target_fp, expected_gen) {
            Ok(v) => v,
            Err(err) => {
                let mut should_lock_runtime = false;
                let mut superseded = false;
                if let Ok(mut g) = self.session.lock() {
                    Self::clear_in_progress_for_gen(&mut g, expected_gen);
                    if g.session_generation == expected_gen
                        && !g.app_exiting
                        && g.revoke_in_progress_count == 0
                    {
                        g.authenticated = false;
                        g.locked = true;
                        g.lock_reason = Some(err.code.clone());
                        should_lock_runtime = true;
                    } else {
                        superseded = true;
                    }
                }
                if should_lock_runtime {
                    self.runtime
                        .lock_session_fail_closed_for_generation(expected_gen, err.code.clone());
                }
                if superseded
                    && matches!(err.code.as_str(), "STALE_RUNTIME_PROBE" | "STALE_RUNTIME_ATTACH")
                {
                    return Err(SecurityError::new(
                        "SESSION_REVOKED_OR_LOCKED",
                        "Session handshake was superseded by a newer generation, revoke, or exit",
                    ));
                }
                return Err(err);
            }
        };

        let mut g = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        Self::clear_in_progress_for_gen(&mut g, expected_gen);
        let revoke_appeared = !matches!(
            self.auth_store.inspect_pending_revoke_lock(target_fp),
            Ok(None)
        );
        if g.session_generation != expected_gen || Self::is_session_blocked(&g) || revoke_appeared {
            let same_gen = g.session_generation == expected_gen
                && !g.app_exiting
                && g.revoke_in_progress_count == 0;
            if same_gen {
                g.authenticated = false;
                g.locked = true;
                if g.lock_reason.is_none() {
                    g.lock_reason = Some("SESSION_REVOKED_OR_LOCKED".to_string());
                }
            }
            drop(g);
            if same_gen {
                self.runtime
                    .lock_session_fail_closed_for_generation(expected_gen, "SESSION_REVOKED_OR_LOCKED");
            }
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Session was revoked, exited, or superseded during handshake",
            ));
        }
        g.authenticated = true;
        g.locked = false;
        g.lock_reason = None;
        Ok(view)
    }

    /// Evaluates startup / current desktop session state strictly fail-closed (P0-01 + R5-02):
    /// 1. If `locked == true` or active partition has `pending_revoke.json`, NEVER calls `ensure_started`
    ///    or restarts the runtime; immediately returns a locked, unauthenticated `SanitizedSessionView`.
    /// 2. Only enters `authenticated = true` after `auth_store.activate_auto_auth_session` succeeds
    ///    (verified `Clean` marker + stored Keychain credentials + 0 revoke locks + atomic `Dirty` write).
    /// 3. Single bounded re-verification loop (`MAX_SESSION_STATE_PROBE_ATTEMPTS = 4`): unconditionally
    ///    re-acquires `self.session` after every out-of-lock probe to verify partition, generation,
    ///    auth, lock, startup errors, in-flight handshakes, and `pending_revoke.json` — never returning
    ///    stale `authenticated = true` or leaking internal `STALE_RUNTIME_PROBE`.
    pub fn get_session_state(&self, data_dir: &Path) -> Result<SanitizedSessionView, SecurityError> {
        let mut attempt = 0usize;
        loop {
            let now_ms = now_epoch_ms();
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            let target_fp = Self::resolve_target_issuer_fingerprint_under_lock(&guard, None)?;

            if Self::is_session_blocked(&guard) {
                let summary = if guard.startup_lock_error.is_none() {
                    self.auth_store.summarize_partition(&target_fp).ok()
                } else {
                    None
                };
                return Ok(build_locked_session_view(
                    &guard,
                    if guard.startup_lock_error.is_none() {
                        Some(target_fp)
                    } else {
                        None
                    },
                    summary.as_ref(),
                ));
            }

            // R3-P1-12 + P1-C: Active in-flight boot auto-auth or interactive sign-in handshake
            if let Some(boot_gen) = guard.startup_in_progress_generation {
                if guard.active_issuer_fingerprint.as_deref() == Some(target_fp.as_str()) {
                    return Ok(build_authenticating_session_view(target_fp, boot_gen));
                }
            }
            if let Some(ref pending) = guard.sign_in_in_progress {
                if pending.issuer_fingerprint == target_fp {
                    return Ok(build_authenticating_session_view(
                        target_fp,
                        pending.generation,
                    ));
                }
            }

            // Check partition revoke lock BEFORE touching runtime.
            let summary = self.auth_store.summarize_partition(&target_fp)?;
            if summary.pending_revoke_locked {
                guard.authenticated = false;
                guard.locked = true;
                guard.lock_reason = summary.lock_reason.clone();
                guard.active_issuer_fingerprint = Some(target_fp.clone());
                return Ok(build_locked_session_view(
                    &guard,
                    Some(target_fp),
                    Some(&summary),
                ));
            }

            // Already authenticated for this partition -> probe runtime outside lock, then
            // UNCONDITIONALLY re-acquire `self.session.lock()` and verify authoritative state (R5-02)!
            if guard.authenticated
                && guard.active_issuer_fingerprint.as_deref() == Some(target_fp.as_str())
                && summary.has_credentials
            {
                let captured_gen = guard.session_generation;
                let captured_fp = target_fp.clone();
                drop(guard);

                let probe_res = self.runtime.ensure_started_with_auth_summary(
                    data_dir,
                    Some(&summary),
                    true,
                    captured_gen,
                );

                let mut current_guard = self.session.lock().map_err(|_| {
                    SecurityError::new(
                        "SESSION_LOCK_POISONED",
                        "Desktop session state mutex poisoned",
                    )
                })?;
                let current_fp = current_guard
                    .active_issuer_fingerprint
                    .clone()
                    .unwrap_or_else(|| captured_fp.clone());
                let revoke_locked_now = !matches!(
                    self.auth_store.inspect_pending_revoke_lock(&current_fp),
                    Ok(None)
                );

                if Self::is_session_blocked(&current_guard) || revoke_locked_now {
                    if revoke_locked_now && current_guard.startup_lock_error.is_none() {
                        current_guard.authenticated = false;
                        current_guard.locked = true;
                        if current_guard.lock_reason.is_none() {
                            current_guard.lock_reason =
                                Some("PENDING_REVOKE_LOCK_ACTIVE".to_string());
                        }
                    }
                    let cur_summary = if current_guard.startup_lock_error.is_none() {
                        self.auth_store.summarize_partition(&current_fp).ok()
                    } else {
                        None
                    };
                    return Ok(build_locked_session_view(
                        &current_guard,
                        if current_guard.startup_lock_error.is_none() {
                            Some(current_fp)
                        } else {
                            None
                        },
                        cur_summary.as_ref(),
                    ));
                }

                if let Some(ref pending) = current_guard.sign_in_in_progress {
                    return Ok(build_authenticating_session_view(
                        pending.issuer_fingerprint.clone(),
                        pending.generation,
                    ));
                }
                if let Some(boot_gen) = current_guard.startup_in_progress_generation {
                    return Ok(build_authenticating_session_view(current_fp, boot_gen));
                }

                let same_auth_session = current_guard.authenticated
                    && !current_guard.locked
                    && current_guard.startup_lock_error.is_none()
                    && current_guard.session_generation == captured_gen
                    && current_guard.active_issuer_fingerprint.as_deref()
                        == Some(captured_fp.as_str());

                if !same_auth_session {
                    if current_guard.authenticated
                        && current_guard.active_issuer_fingerprint.is_some()
                    {
                        if attempt + 1 < MAX_SESSION_STATE_PROBE_ATTEMPTS {
                            attempt += 1;
                            continue;
                        }
                        return Ok(build_authenticating_session_view(
                            current_fp,
                            current_guard.session_generation,
                        ));
                    }
                    return Ok(build_unauthenticated_session_view(
                        current_fp,
                        current_guard.session_generation,
                        "missing",
                    ));
                }

                if !self
                    .auth_store
                    .keychain()
                    .has_bundle(&captured_fp)
                    .unwrap_or(false)
                {
                    current_guard.authenticated = false;
                    return Ok(build_unauthenticated_session_view(
                        captured_fp,
                        current_guard.session_generation,
                        "missing",
                    ));
                }

                match probe_res {
                    Ok(view) => {
                        if view.locked || !view.authenticated {
                            if attempt + 1 < MAX_SESSION_STATE_PROBE_ATTEMPTS {
                                attempt += 1;
                                continue;
                            }
                            let cur_summary =
                                self.auth_store.summarize_partition(&captured_fp).ok();
                            let mut locked_view = build_locked_session_view(
                                &current_guard,
                                Some(captured_fp),
                                cur_summary.as_ref(),
                            );
                            if locked_view.lock_reason.is_none() {
                                locked_view.lock_reason = view.lock_reason;
                            }
                            return Ok(locked_view);
                        }
                        return Ok(view);
                    }
                    Err(err)
                        if matches!(
                            err.code.as_str(),
                            "STALE_RUNTIME_PROBE" | "STALE_RUNTIME_ATTACH"
                        ) =>
                    {
                        if attempt + 1 < MAX_SESSION_STATE_PROBE_ATTEMPTS {
                            attempt += 1;
                            continue;
                        }
                        return Ok(build_authenticating_session_view(
                            captured_fp,
                            current_guard.session_generation,
                        ));
                    }
                    Err(err) => return Err(err),
                }
            }

            // Attempt silent auto-auth strictly via `activate_auto_auth_session` (requires Clean + Keychain + 0 locks).
            return match self.auth_store.evaluate_auto_auth_eligibility(&target_fp)? {
                AutoAuthEligibility::Eligible {
                    last_session_generation,
                } => {
                    let next_gen = guard
                        .session_generation
                        .max(last_session_generation)
                        .saturating_add(1);
                    let _dirty = self
                        .auth_store
                        .activate_auto_auth_session(&target_fp, next_gen, now_ms)?;
                    let bundle = self
                        .auth_store
                        .keychain()
                        .get_bundle(&target_fp)?
                        .ok_or_else(|| {
                            SecurityError::new(
                                "SESSION_CREDENTIALS_MISSING",
                                "Keychain credential slot empty during auto-auth activation",
                            )
                        })?;
                    guard.active_issuer_fingerprint = Some(target_fp.clone());
                    guard.session_generation = next_gen;
                    guard.authenticated = false;
                    guard.locked = false;
                    guard.lock_reason = None;
                    guard.active_tenant_id = Some(bundle.tenant_id.clone());
                    guard.active_actor_id = Some(bundle.actor_id.clone());
                    guard.active_control_epoch = bundle.control_epoch.max(1);
                    guard.startup_in_progress_generation = Some(next_gen);
                    // R5-01: Invalidate prior-generation probes atomically before releasing session lock
                    self.runtime.begin_session_handshake(next_gen);
                    drop(guard);
                    self.finish_session_handshake(data_dir, &target_fp, next_gen)
                }
                AutoAuthEligibility::Blocked {
                    code,
                    clean_exit_status,
                    pending_revoke_locked,
                    ..
                } => {
                    let is_locked = pending_revoke_locked
                        || matches!(
                            clean_exit_status,
                            CleanExitInspectStatus::Dirty | CleanExitInspectStatus::Corrupted
                        );
                    guard.authenticated = false;
                    guard.locked = is_locked;
                    guard.lock_reason = if is_locked {
                        Some(code.to_string())
                    } else {
                        None
                    };
                    guard.active_issuer_fingerprint = Some(target_fp.clone());
                    let gen = guard.session_generation;
                    drop(guard);

                    Ok(build_disconnected_session_view(
                        is_locked,
                        if is_locked {
                            Some(code.to_string())
                        } else {
                            None
                        },
                        gen,
                        Some(target_fp),
                        clean_exit_status.as_str(),
                        pending_revoke_locked,
                    ))
                }
            };
        }
    }

    /// Interactive native sign-in (R2-P1-11 + Bugbot #5108749393):
    /// 1. Serializes under `sign_in_gate` and verifies zero startup errors & zero active `pending_revoke.json`;
    /// 2. Atomically stores Keychain credentials + writes `Dirty(new_gen)` under partition mutex;
    /// 3. Keeps `authenticated = false` during runtime unlock + health handshake so a failed handshake
    ///    NEVER leaves `authenticated = true` and `handle_app_exit` NEVER flips `Dirty` to `Clean`;
    /// 4. Re-verifies `session_generation` & zero revoke lock AFTER handshake before publishing
    ///    `authenticated = true, locked = false` (defeats concurrent revoke race!).
    pub fn complete_native_sign_in(
        &self,
        bundle: PartitionedCredentialBundle,
        data_dir: &Path,
    ) -> Result<SanitizedSessionView, SecurityError> {
        let sign_in_guard = self.sign_in_gate.lock().map_err(|_| {
            SecurityError::new("SIGN_IN_LOCK_POISONED", "Sign-in serialization lock poisoned")
        })?;

        let fp = validate_issuer_fingerprint(&bundle.issuer_fingerprint)?;
        if fp.bytes().all(|b| b == b'0') {
            return Err(SecurityError::new(
                "INVALID_ISSUER_FINGERPRINT",
                "All-zero placeholder issuerFingerprint is rejected",
            ));
        }

        let now_ms = now_epoch_ms();
        let tenant = bundle.tenant_id.clone();
        let actor = bundle.actor_id.clone();
        let control_epoch = bundle.control_epoch.max(1);

        // R1 Grok P1-01 + Bugbot #5110604752/#5110604762/#5110856942: Hold `_exit_gate` + `self.session`
        // continuously across admission, `store_credentials_and_mark_dirty`, generation advance, and
        // `startup_in_progress_generation = None` (strict acyclic order L0->L1->L2->L3a/L3b->L4;
        // released BEFORE any HTTP probe in `finish_session_handshake`).
        let effective_gen = {
            let _exit_gate = self.exit_persistence_gate.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Exit persistence gate poisoned")
            })?;
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            Self::ensure_sign_in_admitted(&guard)?;
            let proposed_gen = guard.session_generation.saturating_add(1).max(1);
            let dirty_marker = self
                .auth_store
                .store_credentials_and_mark_dirty(bundle, proposed_gen, now_ms)?;
            let effective_gen = dirty_marker.session_generation;

            let prior_authenticated_identity = if guard.authenticated && !guard.locked {
                match (
                    guard.active_issuer_fingerprint.clone(),
                    guard.active_tenant_id.clone(),
                    guard.active_actor_id.clone(),
                ) {
                    (Some(prior_fp), Some(prior_tenant), Some(prior_actor)) => {
                        Some(AuthenticatedRevokeIdentity {
                            issuer_fingerprint: prior_fp,
                            tenant_id: prior_tenant,
                            actor_id: prior_actor,
                            control_epoch: guard.active_control_epoch.max(1),
                        })
                    }
                    _ => None,
                }
            } else if let Some(ref existing_pending) = guard.sign_in_in_progress {
                existing_pending.prior_authenticated_identity.clone()
            } else {
                None
            };

            guard.active_issuer_fingerprint = Some(fp.clone());
            guard.session_generation = effective_gen;
            guard.authenticated = false;
            guard.locked = false;
            guard.lock_reason = None;
            guard.active_tenant_id = Some(tenant.clone());
            guard.active_actor_id = Some(actor.clone());
            guard.active_control_epoch = control_epoch;
            guard.startup_in_progress_generation = None;
            guard.sign_in_in_progress = Some(PendingSignInSession {
                issuer_fingerprint: fp.clone(),
                tenant_id: tenant.clone(),
                actor_id: actor.clone(),
                control_epoch,
                generation: effective_gen,
                prior_authenticated_identity,
            });
            self.runtime.begin_session_handshake(effective_gen);
            self.runtime.unlock_for_new_session();
            effective_gen
        };
        // PR-1b (S2-15): Release `sign_in_gate` BEFORE out-of-lock managed spawn & health handshake
        // (after `_exit_gate` drops, preserving acyclic lock order) so a revoked slow spawn never blocks a new login!
        drop(sign_in_guard);
        self.speech.emergency_stop();

        self.finish_session_handshake(data_dir, &fp, effective_gen)
    }

    fn verify_authenticated_under_session_lock(
        &self,
        guard: &HostSessionSnapshot,
    ) -> Result<(String, u64, PartitionedCredentialBundle), SecurityError> {
        if let Some(ref startup_err) = guard.startup_lock_error {
            return Err(SecurityError::new(
                startup_err.clone(),
                "Desktop host is locked fail-closed due to startup directory error",
            ));
        }
        if guard.locked || guard.app_exiting || guard.revoke_in_progress_count > 0 {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Desktop session is locked fail-closed",
            ));
        }
        if !guard.authenticated || guard.session_generation == 0 {
            return Err(SecurityError::new(
                "UNAUTHENTICATED",
                "Desktop session is not authenticated",
            ));
        }
        let active_fp = guard.active_issuer_fingerprint.clone().ok_or_else(|| {
            SecurityError::new("UNAUTHENTICATED", "No active issuerFingerprint partition")
        })?;
        match self.auth_store.inspect_pending_revoke_lock(&active_fp) {
            Ok(Some(_)) => {
                return Err(SecurityError::new(
                    "SESSION_REVOKED_OR_LOCKED",
                    "Pending revoke lock active for deployment partition",
                ));
            }
            Err(corrupt) => return Err(corrupt),
            Ok(None) => {}
        }
        // P0-01: Empty Keychain slot MUST fail closed (NEVER pass bearer=None to runtime)!
        let bundle = self
            .auth_store
            .keychain()
            .get_bundle(&active_fp)?
            .ok_or_else(|| {
                SecurityError::new(
                    "SESSION_CREDENTIALS_MISSING",
                    "Active partition Keychain credential slot is empty (fail-closed)",
                )
            })?;
        if bundle.bearer_assertion.trim().is_empty() {
            return Err(SecurityError::new(
                "SESSION_CREDENTIALS_MISSING",
                "Active partition bearer credential is empty (fail-closed)",
            ));
        }
        Ok((active_fp, guard.session_generation, bundle))
    }

    /// P0-01: Unified fail-closed session gate for non-network business commands
    /// (`save_verified_artifact`, `reopen_and_verify_artifact`, `submit_quick_draft`).
    pub fn require_authenticated_session(&self) -> Result<(String, u64), SecurityError> {
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (active_fp, session_gen, _bundle) = self.verify_authenticated_under_session_lock(&guard)?;
        Ok((active_fp, session_gen))
    }

    /// Re-verifies that `expected_generation` is still the active authenticated, unlocked session
    /// (used by `confirm_human_action` AFTER blocking native OS dialog returns — P0-02).
    pub fn verify_session_generation_active(
        &self,
        expected_generation: u64,
    ) -> Result<(), SecurityError> {
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (_fp, current_gen, _bundle) = self.verify_authenticated_under_session_lock(&guard)?;
        if current_gen != expected_generation {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Session generation changed or was revoked while action was pending",
            ));
        }
        Ok(())
    }

    /// Unified fail-closed credentials snapshot (P0-01: rejects empty Keychain slots fail-closed!).
    pub fn require_authenticated_credentials(
        &self,
    ) -> Result<(ActiveRuntimeCredentials, u64), SecurityError> {
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (_active_fp, session_gen, bundle) =
            self.verify_authenticated_under_session_lock(&guard)?;
        let creds = self.runtime.active_credentials(Some(bundle.bearer_assertion))?;
        Ok((creds, session_gen))
    }

    /// Bugbot #5108749388 + W4 PR-a (`P1-03`): Verifies auth/generation AND synchronously reserves
    /// the REST handle in `InFlightFetchRegistry` inside ONE short critical section BEFORE
    /// `spawn_blocking` — even when the managed runtime is `Hibernated` (`AuthorizedDispatch::NeedsWake`).
    pub fn authorize_and_reserve_fetch(
        &self,
        client_request_id: Option<&str>,
    ) -> Result<AuthorizedDispatch<ReservedFetchHandle>, SecurityError> {
        let request_id = resolve_client_request_id(client_request_id)?;
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (active_fp, session_gen, bundle) =
            self.verify_authenticated_under_session_lock(&guard)?;
        self.runtime.touch_activity();
        match self
            .runtime
            .credentials_or_hibernated_dir(Some(bundle.bearer_assertion.clone()))?
        {
            CredentialsOrWake::Active(creds) => {
                let reserved = self.fetch_registry.reserve_fetch(request_id, session_gen)?;
                Ok(AuthorizedDispatch::Ready { creds, reserved })
            }
            CredentialsOrWake::Hibernated(canonical_data_dir) => {
                let reserved = self.fetch_registry.reserve_fetch(request_id, session_gen)?;
                Ok(AuthorizedDispatch::NeedsWake {
                    canonical_data_dir,
                    captured_gen: session_gen,
                    issuer_fingerprint: active_fp,
                    bearer_assertion: bundle.bearer_assertion,
                    reserved,
                })
            }
        }
    }

    /// Bugbot #5108749388 + P1-02 + W4 PR-a (`P1-03`): Verifies auth/generation AND synchronously
    /// reserves the SSE handle in `SseStreamRegistry` inside ONE short critical section BEFORE
    /// `spawn_blocking` — even when the managed runtime is `Hibernated` (`AuthorizedDispatch::NeedsWake`).
    pub fn authorize_and_reserve_sse(
        &self,
        client_stream_id: Option<&str>,
    ) -> Result<AuthorizedDispatch<ReservedSseStream>, SecurityError> {
        let stream_id = resolve_client_stream_id(client_stream_id)?;
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (active_fp, session_gen, bundle) =
            self.verify_authenticated_under_session_lock(&guard)?;
        self.runtime.touch_activity();
        match self
            .runtime
            .credentials_or_hibernated_dir(Some(bundle.bearer_assertion.clone()))?
        {
            CredentialsOrWake::Active(creds) => {
                let reserved = self.sse_registry.reserve_stream(stream_id, session_gen)?;
                Ok(AuthorizedDispatch::Ready { creds, reserved })
            }
            CredentialsOrWake::Hibernated(canonical_data_dir) => {
                let reserved = self.sse_registry.reserve_stream(stream_id, session_gen)?;
                Ok(AuthorizedDispatch::NeedsWake {
                    canonical_data_dir,
                    captured_gen: session_gen,
                    issuer_fingerprint: active_fp,
                    bearer_assertion: bundle.bearer_assertion,
                    reserved,
                })
            }
        }
    }

    /// Wakes a hibernated managed runtime via the single-flight + reap-barrier bridge,
    /// re-verifying `captured_gen` & zero pending revoke lock before returning fresh credentials.
    fn wake_managed_runtime_for_dispatch<F>(
        &self,
        canonical_data_dir: &Path,
        issuer_fingerprint: &str,
        captured_gen: u64,
        bearer_assertion: String,
        mut abort_check: F,
    ) -> Result<(ActiveRuntimeCredentials, SanitizedSessionView), SecurityError>
    where
        F: FnMut() -> Result<(), SecurityError>,
    {
        abort_check()?;
        self.verify_session_generation_active(captured_gen)?;
        let summary = self.auth_store.summarize_partition(issuer_fingerprint)?;
        if summary.pending_revoke_locked {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Pending revoke lock active while waking managed runtime",
            ));
        }

        let view = self.runtime.wake_managed_runtime_with_abort(
            canonical_data_dir,
            Some(&summary),
            true,
            captured_gen,
            || {
                abort_check()?;
                self.verify_session_generation_active(captured_gen)
            },
        )?;
        abort_check()?;
        self.verify_session_generation_active(captured_gen)?;
        if view.locked || !view.authenticated {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Runtime reported locked or unauthenticated state after wake",
            ));
        }
        let creds = self.runtime.active_credentials(Some(bearer_assertion))?;
        Ok((creds, view))
    }

    /// Executes a synchronously reserved REST fetch, waking a hibernated managed runtime under
    /// its own `STARTUP_TIMEOUT_SECS` budget and starting the HTTP I/O `deadline` AFTER wake (`P1-03`).
    pub fn execute_authorized_fetch(
        &self,
        dispatch: AuthorizedDispatch<ReservedFetchHandle>,
        request: &DesktopApiFetchRequest,
        entry_deadline: Instant,
    ) -> Result<DesktopApiFetchResponse, SecurityError> {
        match dispatch {
            AuthorizedDispatch::Ready { creds, reserved } => {
                execute_ipc_fetch_with_reserved_handle(&creds, request, entry_deadline, reserved)
            }
            AuthorizedDispatch::NeedsWake {
                canonical_data_dir,
                captured_gen,
                issuer_fingerprint,
                bearer_assertion,
                reserved,
            } => {
                if reserved.is_cancelled() {
                    return Err(SecurityError::new(
                        "IPC_REQUEST_CANCELLED",
                        "Desktop IPC request was cancelled before managed runtime wake",
                    ));
                }
                let (creds, _view) = self.wake_managed_runtime_for_dispatch(
                    &canonical_data_dir,
                    &issuer_fingerprint,
                    captured_gen,
                    bearer_assertion,
                    || {
                        if reserved.is_cancelled() {
                            Err(SecurityError::new(
                                "IPC_REQUEST_CANCELLED",
                                "Desktop IPC request was cancelled while waking managed runtime",
                            ))
                        } else {
                            Ok(())
                        }
                    },
                )?;
                if reserved.is_cancelled() {
                    return Err(SecurityError::new(
                        "IPC_REQUEST_CANCELLED",
                        "Desktop IPC request was cancelled after managed runtime wake",
                    ));
                }
                self.verify_session_generation_active(captured_gen)?;
                // P1-03: Start HTTP I/O deadline STRICTLY AFTER wake completes!
                let io_deadline = compute_ipc_deadline(request.timeout_ms, "IPC_FETCH_TIMEOUT")?;
                execute_ipc_fetch_with_reserved_handle(&creds, request, io_deadline, reserved)
            }
        }
    }

    /// Executes a synchronously reserved SSE open, waking a hibernated managed runtime under
    /// its own `STARTUP_TIMEOUT_SECS` budget and starting the SSE header `deadline` AFTER wake (`P1-03`).
    pub fn execute_authorized_sse_open<F>(
        &self,
        dispatch: AuthorizedDispatch<ReservedSseStream>,
        request: &DesktopApiSseOpenRequest,
        entry_open_deadline: Instant,
        emit: F,
    ) -> Result<DesktopApiSseOpenResponse, SecurityError>
    where
        F: Fn(DesktopSseChannelEvent) -> Result<(), String> + Send + 'static,
    {
        match dispatch {
            AuthorizedDispatch::Ready { creds, reserved } => {
                self.sse_registry.open_sse_stream_with_reserved_handle(
                    &creds,
                    request,
                    entry_open_deadline,
                    reserved,
                    emit,
                )
            }
            AuthorizedDispatch::NeedsWake {
                canonical_data_dir,
                captured_gen,
                issuer_fingerprint,
                bearer_assertion,
                reserved,
            } => {
                if reserved.is_cancelled() {
                    return Err(SecurityError::new(
                        "IPC_SSE_CANCELLED",
                        "SSE open cancelled before managed runtime wake",
                    ));
                }
                let (creds, _view) = self.wake_managed_runtime_for_dispatch(
                    &canonical_data_dir,
                    &issuer_fingerprint,
                    captured_gen,
                    bearer_assertion,
                    || {
                        if reserved.is_cancelled() {
                            Err(SecurityError::new(
                                "IPC_SSE_CANCELLED",
                                "SSE open cancelled while waking managed runtime",
                            ))
                        } else {
                            Ok(())
                        }
                    },
                )?;
                if reserved.is_cancelled() {
                    return Err(SecurityError::new(
                        "IPC_SSE_CANCELLED",
                        "SSE open cancelled after managed runtime wake",
                    ));
                }
                self.verify_session_generation_active(captured_gen)?;
                // P1-03: Start SSE open deadline STRICTLY AFTER wake completes!
                let open_deadline =
                    compute_ipc_deadline(request.timeout_ms, "IPC_SSE_OPEN_TIMEOUT")?;
                self.sse_registry.open_sse_stream_with_reserved_handle(
                    &creds,
                    request,
                    open_deadline,
                    reserved,
                    emit,
                )
            }
        }
    }

    /// W4 PR-a (`P1-02`): Synchronously acquires `OwnedHumanConfirmInFlightGuard` (wait-free)
    /// BEFORE `spawn_blocking` and determines whether `confirm_human_action` needs to wake a
    /// hibernated managed runtime first.
    pub fn authorize_human_confirm_dispatch(
        &self,
    ) -> Result<AuthorizedHumanConfirmDispatch, SecurityError> {
        let confirm_guard = self.runtime.acquire_human_confirm_guard();
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (active_fp, admitted_gen, bundle) =
            self.verify_authenticated_under_session_lock(&guard)?;
        match self
            .runtime
            .credentials_or_hibernated_dir(Some(bundle.bearer_assertion.clone()))?
        {
            CredentialsOrWake::Active(_) => Ok(AuthorizedHumanConfirmDispatch::Ready {
                admitted_gen,
                confirm_guard,
            }),
            CredentialsOrWake::Hibernated(canonical_data_dir) => {
                Ok(AuthorizedHumanConfirmDispatch::NeedsWake {
                    canonical_data_dir,
                    admitted_gen,
                    issuer_fingerprint: active_fp,
                    bearer_assertion: bundle.bearer_assertion,
                    confirm_guard,
                })
            }
        }
    }

    /// Executes native OS human confirmation with automatic managed wake when `Hibernated`,
    /// hibernation blocking via `OwnedHumanConfirmInFlightGuard`, and post-dialog verification
    /// of both `session_generation` and `runtime_instance_id` (`P1-02`).
    pub fn execute_authorized_human_confirm_native(
        self: &Arc<Self>,
        dispatch: AuthorizedHumanConfirmDispatch,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError> {
        let (admitted_gen, confirm_guard) = match dispatch {
            AuthorizedHumanConfirmDispatch::Ready {
                admitted_gen,
                confirm_guard,
            } => (admitted_gen, confirm_guard),
            AuthorizedHumanConfirmDispatch::NeedsWake {
                canonical_data_dir,
                admitted_gen,
                issuer_fingerprint,
                bearer_assertion,
                confirm_guard,
            } => {
                let _ = self.wake_managed_runtime_for_dispatch(
                    &canonical_data_dir,
                    &issuer_fingerprint,
                    admitted_gen,
                    bearer_assertion,
                    || Ok(()),
                )?;
                (admitted_gen, confirm_guard)
            }
        };
        let coord = Arc::clone(self);
        self.runtime.confirm_human_action_native_with_verify_guarded(
            action,
            action_id,
            summary,
            target,
            confirm_guard,
            move || coord.verify_session_generation_active(admitted_gen),
        )
    }

    #[cfg(test)]
    pub(crate) fn confirm_human_action_with_prompt_for_test<F>(
        self: &Arc<Self>,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
        prompt_fn: F,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError>
    where
        F: FnOnce(&str, &str, &str, &str) -> Result<bool, SecurityError>,
    {
        let dispatch = self.authorize_human_confirm_dispatch()?;
        let (admitted_gen, confirm_guard) = match dispatch {
            AuthorizedHumanConfirmDispatch::Ready {
                admitted_gen,
                confirm_guard,
            } => (admitted_gen, confirm_guard),
            AuthorizedHumanConfirmDispatch::NeedsWake {
                canonical_data_dir,
                admitted_gen,
                issuer_fingerprint,
                bearer_assertion,
                confirm_guard,
            } => {
                let _ = self.wake_managed_runtime_for_dispatch(
                    &canonical_data_dir,
                    &issuer_fingerprint,
                    admitted_gen,
                    bearer_assertion,
                    || Ok(()),
                )?;
                (admitted_gen, confirm_guard)
            }
        };
        let coord = Arc::clone(self);
        self.runtime.confirm_human_action_with_prompt_and_verify_guarded(
            action,
            action_id,
            summary,
            target,
            confirm_guard,
            prompt_fn,
            move || coord.verify_session_generation_active(admitted_gen),
        )
    }

    /// Unified authenticated runtime hygiene handler (`Inspect` / `RunCacheCleanup` / `WakeManagedRuntime`).
    /// Passive `Inspect` NEVER calls `touch_activity()` and NEVER wakes a hibernated runtime.
    pub fn handle_runtime_hygiene(
        &self,
        action: RuntimeHygieneAction,
        cache_root: &Path,
        forbidden_cache_dirs: &[PathBuf],
        data_dir: &Path,
        accept_first_mouse_enabled: bool,
    ) -> Result<RuntimeHygieneSnapshot, SecurityError> {
        let (active_fp, session_gen) = self.require_authenticated_session()?;
        let mut refreshed_session_view: Option<SanitizedSessionView> = None;

        match action {
            RuntimeHygieneAction::Inspect => {
                // Passive read-only inspection: MUST NOT call `touch_activity()` and MUST NOT wake!
                // PR-A-S2-01: When authenticated & unlocked with an active runtime, include sanitized
                // metadata so clicking the Hygiene pill refreshes topbar port/PID after an auto-wake.
                if let Ok(summary) = self.auth_store.summarize_partition(&active_fp) {
                    if !summary.pending_revoke_locked
                        && self.verify_session_generation_active(session_gen).is_ok()
                    {
                        if let Some(view) = self.runtime.snapshot_active_session_view(
                            Some(&summary),
                            true,
                            session_gen,
                        ) {
                            if !view.locked && view.authenticated {
                                refreshed_session_view = Some(view);
                            }
                        }
                    }
                }
            }
            RuntimeHygieneAction::RunCacheCleanup => {
                self.runtime.touch_activity();
                let report = run_scoped_cache_cleanup(
                    cache_root,
                    forbidden_cache_dirs,
                    &CacheCleanupPolicy::default(),
                    SystemTime::now(),
                )?;
                if let Ok(mut slot) = self.last_cache_cleanup.lock() {
                    *slot = Some(report);
                }
            }
            RuntimeHygieneAction::WakeManagedRuntime => {
                self.runtime.touch_activity();
                let diag_before = self.runtime.diagnostics_snapshot();
                let summary = self.auth_store.summarize_partition(&active_fp)?;
                if summary.pending_revoke_locked {
                    return Err(SecurityError::new(
                        "SESSION_REVOKED_OR_LOCKED",
                        "Pending revoke lock active",
                    ));
                }
                if diag_before.lifecycle_phase == RuntimeLifecyclePhase::RunningExternal {
                    refreshed_session_view = self.runtime.snapshot_active_session_view(
                        Some(&summary),
                        true,
                        session_gen,
                    );
                } else {
                    let view = self.runtime.wake_managed_runtime_with_abort(
                        data_dir,
                        Some(&summary),
                        true,
                        session_gen,
                        || self.verify_session_generation_active(session_gen),
                    )?;
                    self.verify_session_generation_active(session_gen)?;
                    if view.locked || !view.authenticated {
                        return Err(SecurityError::new(
                            "SESSION_REVOKED_OR_LOCKED",
                            "Runtime reported locked or unauthenticated state after wake",
                        ));
                    }
                    refreshed_session_view = Some(view);
                }
            }
        }

        let cache_usage = inspect_scoped_cache(cache_root, forbidden_cache_dirs)?;
        let diag = self.runtime.diagnostics_snapshot();
        let host_pid = std::process::id();
        let host_mem = query_process_memory_bytes(host_pid);
        let managed_mem = diag
            .managed_runtime_pid
            .and_then(query_process_memory_bytes);
        let last_cleanup = self
            .last_cache_cleanup
            .lock()
            .ok()
            .and_then(|g| g.clone());

        Ok(RuntimeHygieneSnapshot {
            lifecycle_phase: diag.lifecycle_phase,
            runtime_ownership: diag.runtime_ownership,
            accept_first_mouse_enabled,
            idle_timeout_secs: diag.idle_timeout_secs,
            idle_elapsed_secs: diag.idle_elapsed_secs,
            hibernation_count: diag.hibernation_count,
            wake_count: diag.wake_count,
            last_hibernated_at_ms: diag.last_hibernated_at_ms,
            last_woke_at_ms: diag.last_woke_at_ms,
            active_fetch_count: self.fetch_registry.active_count(),
            active_sse_count: self.sse_registry.active_count(),
            in_flight_human_confirms: diag.in_flight_human_confirms,
            host_pid,
            managed_runtime_pid: diag.managed_runtime_pid,
            host_rss_bytes: host_mem.map(|m| m.rss_bytes),
            host_phys_footprint_bytes: host_mem.map(|m| m.phys_footprint_bytes),
            managed_rss_bytes: managed_mem.map(|m| m.rss_bytes),
            managed_phys_footprint_bytes: managed_mem.map(|m| m.phys_footprint_bytes),
            cache_scope: CACHE_SCOPE_LABEL.to_string(),
            cache_bytes: cache_usage.total_bytes,
            cache_files: cache_usage.file_count,
            cache_max_bytes: DEFAULT_CACHE_MAX_BYTES,
            cache_ttl_secs: DEFAULT_CACHE_TTL_SECS,
            last_cleanup,
            refreshed_session_view,
        })
    }

    /// Closes either a single in-flight REST request (`req_*`) or an SSE stream (`sse_*`)
    /// through the existing `desktop_api_sse_close` command (preserves ADR-5 exact 9+2 matrix!).
    pub fn close_stream_or_request(
        &self,
        id: &str,
    ) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
        let trimmed = id.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(SecurityError::new(
                "INVALID_STREAM_ID",
                "stream_id must be 1..=128 characters",
            ));
        }
        if trimmed.starts_with("req_") {
            let cancelled_now = self.fetch_registry.cancel_request(trimmed)?;
            return Ok(DesktopApiSseCloseReceipt {
                stream_id: trimmed.to_string(),
                closed: true,
                already_closed: !cancelled_now,
            });
        }
        let current_gen = self
            .session
            .lock()
            .map(|g| g.session_generation)
            .unwrap_or(0);
        self.sse_registry
            .close_stream_with_generation(trimmed, current_gen)
    }

    /// Ordered Native Revoke Cascade (P0-02 + R2-P1-11 + Bugbot #5108749371, #5108749376, #5108749388):
    /// 0. Stop dictation on every attempt. Validate explicit `target_control_epoch != Some(0)`, active session OR
    ///    matching `sign_in_in_progress`, partition/subject scope, AND existing `pending_revoke.json`
    ///    subject conflict BEFORE mutating authentication state or wiping Keychain!
    /// 1. Freeze new operations inside `session` critical section (`gen++`, `authenticated = false`,
    ///    `locked = true`, clear `sign_in_in_progress` & `startup_in_progress_generation`).
    /// 2. Attempt atomic `begin_revoke_persist_lock` (preserving `REVOKE_LOCK_CONFLICT` verbatim!).
    /// 3. UNCONDITIONALLY cancel ALL in-flight REST, disconnect ALL SSE streams, and lock runtime
    ///    EVEN IF disk lock persistence fails (Bugbot #5108749376)!
    /// 4. Wipe partition Keychain credentials ONLY after durable lock persistence succeeded.
    pub fn execute_native_revoke(
        &self,
        req: &NativeAuthSheetRequest,
    ) -> Result<NativeAuthSheetReceipt, SecurityError> {
        self.speech.emergency_stop();
        let fp = validate_issuer_fingerprint(&req.issuer_fingerprint)?;
        if fp.bytes().all(|b| b == b'0') {
            return Err(SecurityError::new(
                "INVALID_ISSUER_FINGERPRINT",
                "All-zero placeholder issuerFingerprint cannot initiate native revoke",
            ));
        }
        // P0-02: An invalid epoch must leave authentication state intact.
        if req.target_control_epoch == Some(0) {
            return Err(SecurityError::new(
                "INVALID_TARGET_CONTROL_EPOCH",
                "Explicit target_control_epoch must be >= 1",
            ));
        }
        let now_ms = now_epoch_ms();

        // Step 0 + Step 1: Validate authoritative session / in-progress sign-in & pre-check lock conflict BEFORE freezing!
        let (next_gen, tenant_id, actor_id, target_epoch) = {
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            if let Some(ref startup_err) = guard.startup_lock_error {
                return Err(SecurityError::new(
                    startup_err.clone(),
                    "Desktop host is locked fail-closed due to startup directory error",
                ));
            }

            // Resolve authoritative target from either active/locked session OR matching same-actor
            // re-login of a PRIOR authenticated session (P1-B: initial unauthenticated sign-in MUST return UNAUTHENTICATED!)
            let (auth_tenant, auth_actor, min_epoch) = if let Some(ref pending) =
                guard.sign_in_in_progress
            {
                let Some(ref prior) = pending.prior_authenticated_identity else {
                    return Err(SecurityError::new(
                        "UNAUTHENTICATED",
                        "Cannot initiate native revoke during initial unauthenticated sign-in",
                    ));
                };
                if prior.issuer_fingerprint != fp || pending.issuer_fingerprint != fp {
                    return Err(SecurityError::new(
                        "REVOKE_TARGET_MISMATCH",
                        "Revoke issuerFingerprint does not match prior authenticated session partition",
                    ));
                }
                if prior.tenant_id != pending.tenant_id || prior.actor_id != pending.actor_id {
                    return Err(SecurityError::new(
                        "REVOKE_SCOPE_MISMATCH",
                        "In-progress sign-in subject does not match prior authenticated session",
                    ));
                }
                (
                    prior.tenant_id.clone(),
                    prior.actor_id.clone(),
                    prior.control_epoch.max(pending.control_epoch).max(1),
                )
            } else {
                let Some(ref active_fp) = guard.active_issuer_fingerprint else {
                    return Err(SecurityError::new(
                        "UNAUTHENTICATED",
                        "Cannot initiate native revoke without an active desktop session",
                    ));
                };
                if active_fp != &fp {
                    return Err(SecurityError::new(
                        "REVOKE_TARGET_MISMATCH",
                        "Revoke issuerFingerprint does not match active desktop session partition",
                    ));
                }
                if !guard.authenticated && !guard.locked {
                    return Err(SecurityError::new(
                        "UNAUTHENTICATED",
                        "Cannot initiate native revoke when session is not authenticated",
                    ));
                }
                let Some(t) = guard.active_tenant_id.clone() else {
                    return Err(SecurityError::new(
                        "UNAUTHENTICATED",
                        "Active session is missing authoritative tenant scope",
                    ));
                };
                let Some(a) = guard.active_actor_id.clone() else {
                    return Err(SecurityError::new(
                        "UNAUTHENTICATED",
                        "Active session is missing authoritative actor scope",
                    ));
                };
                (t, a, guard.active_control_epoch.max(1))
            };

            if let Some(req_tenant) = req.tenant_id.as_deref() {
                if !req_tenant.trim().is_empty() && req_tenant.trim() != auth_tenant {
                    return Err(SecurityError::new(
                        "REVOKE_SCOPE_MISMATCH",
                        "Revoke tenant_id conflicts with active authenticated session",
                    ));
                }
            }
            if let Some(req_actor) = req.actor_id.as_deref() {
                if !req_actor.trim().is_empty() && req_actor.trim() != auth_actor {
                    return Err(SecurityError::new(
                        "REVOKE_SCOPE_MISMATCH",
                        "Revoke actor_id conflicts with active authenticated session",
                    ));
                }
            }

            // P0-02: Pre-check existing partition lock for cross-subject conflict BEFORE freezing or mutating!
            if let Ok(Some(existing_lock)) = self.auth_store.inspect_pending_revoke_lock(&fp) {
                if existing_lock.tenant_id != auth_tenant || existing_lock.actor_id != auth_actor {
                    return Err(SecurityError::new(
                        "REVOKE_LOCK_CONFLICT",
                        "Existing active revoke lock belongs to a different tenant/actor scope",
                    ));
                }
            }

            let effective_epoch = match req.target_control_epoch {
                None => min_epoch,
                Some(explicit) => explicit.max(min_epoch),
            };

            // Validation passed -> NOW freeze session atomically before releasing lock!
            guard.session_generation = guard.session_generation.saturating_add(1).max(1);
            guard.authenticated = false;
            guard.locked = true;
            if !guard.app_exiting {
                guard.lock_reason = Some("PENDING_REVOKE_LOCK_ACTIVE".to_string());
            }
            guard.sign_in_in_progress = None;
            guard.startup_in_progress_generation = None;
            guard.revoke_in_progress_count = guard.revoke_in_progress_count.saturating_add(1);
            (guard.session_generation, auth_tenant, auth_actor, effective_epoch)
        };
        self.speech.emergency_stop();
        // RAII guard ensures `revoke_in_progress_count` decrements ONLY after durable lock + wipe finish.
        let _revoke_in_progress_guard = RevokeInProgressGuard {
            session: &self.session,
        };

        let reason_code = req
            .reason_code
            .as_deref()
            .unwrap_or("user_stop_or_plan_only");

        // Step 2: Persist partition revoke lock BEFORE wiping Keychain credentials
        let persist_result = self.auth_store.begin_revoke_persist_lock(
            &fp,
            &tenant_id,
            &actor_id,
            target_epoch,
            reason_code,
            next_gen,
            now_ms,
        );

        // Step 3 (Bugbot #5108749376): UNCONDITIONALLY cancel ALL in-flight REST, disconnect ALL SSE,
        // clear pending updater token, and lock runtime EVEN IF lock persistence returned a disk/IO error!
        let cancelled_fetch_count = self.fetch_registry.cancel_all();
        let disconnected_sse_count = self.sse_registry.close_all_streams();
        let _ = self.sse_registry.close_stale_generation_streams(next_gen);
        self.updater.clear_pending_token();
        self.runtime
            .lock_session_fail_closed("PENDING_REVOKE_LOCK_ACTIVE");

        let lock = match persist_result {
            Ok(lock) => lock,
            Err(err) if err.code == "REVOKE_LOCK_CONFLICT" => {
                // P0-02: Preserve REVOKE_LOCK_CONFLICT verbatim instead of conflating with disk I/O error!
                return Err(err);
            }
            Err(_) => {
                // Keep locked with 0 streams & runtime stopped, do NOT wipe recovery Keychain until lock persists
                if let Ok(mut guard) = self.session.lock() {
                    guard.authenticated = false;
                    guard.locked = true;
                    if !guard.app_exiting {
                        guard.lock_reason = Some("REVOKE_LOCK_PERSIST_FAILED".to_string());
                    }
                }
                return Err(SecurityError::new(
                    "REVOKE_LOCK_PERSIST_FAILED",
                    "Failed to persist pending_revoke.json; session locked, streams disconnected, retry required",
                ));
            }
        };

        // Step 4: Wipe partition Keychain credentials ONLY after durable lock is on disk
        let wiped_lock = self.auth_store.wipe_credentials_for_revoke(
            &fp,
            &lock.revoke_operation_id,
            now_ms.saturating_add(1),
        )?;

        Ok(NativeAuthSheetReceipt {
            sheet_state: "native_sheet_locked_pending_revoke".to_string(),
            issuer_fingerprint: fp,
            authenticated: false,
            locked: true,
            pending_revoke_locked: true,
            lock_reason: Some("PENDING_REVOKE_LOCK_ACTIVE".to_string()),
            revoke_operation_id: Some(wiped_lock.revoke_operation_id),
            disconnected_sse_count,
            cancelled_fetch_count,
            credentials_exposed_to_webview: false,
            message: "Native revoke persisted partition lock, disconnected active streams, and wiped credentials".to_string(),
        })
    }

    /// Dispatches `open_native_auth_sheet` including explicit `mode = "revoke"` (preserves exact 9+2 matrix!).
    pub fn handle_native_auth_sheet(
        &self,
        req: &NativeAuthSheetRequest,
    ) -> Result<NativeAuthSheetReceipt, SecurityError> {
        let mode = req.mode.as_deref().unwrap_or("sign_in").trim();
        if mode == "revoke" {
            return self.execute_native_revoke(req);
        }
        if let Ok(guard) = self.session.lock() {
            if let Some(ref startup_err) = guard.startup_lock_error {
                return Err(SecurityError::new(
                    startup_err.clone(),
                    "Desktop host is locked fail-closed due to startup directory error",
                ));
            }
        }
        evaluate_native_auth_sheet(&self.auth_store, req)
    }

    /// Final application exit hook (`RunEvent::Exit` ONLY — Bugbot #5108749382 + R5-03 #5109642348):
    /// Atomically increments `session_generation`, locks with `APP_EXITING`, clears in-flight handshake
    /// flags, cancels all REST & SSE streams, conditionally flips `Dirty(snap_gen)` -> `Clean(snap_gen)`
    /// ONLY if the pre-exit snapshot was authenticated and unlocked, and permanently locks runtime with
    /// `APP_EXITING` so late `200` probes can never revive `inner.active` or `authenticated = true`.
    pub fn handle_app_exit(&self) {
        self.speech.shutdown();
        self.stop_idle_watchdog();
        {
            let _exit_gate = self.exit_persistence_gate.lock();
            let snapshot = self.session.lock().ok().map(|mut g| {
                let snap = g.clone();
                g.app_exiting = true;
                g.session_generation = g.session_generation.saturating_add(1).max(1);
                g.authenticated = false;
                g.locked = true;
                g.lock_reason = Some("APP_EXITING".to_string());
                g.sign_in_in_progress = None;
                g.startup_in_progress_generation = None;
                snap
            });

            let _ = self.fetch_registry.cancel_all();
            let _ = self.sse_registry.close_all_streams();

            if let Some(snap) = snapshot {
                if snap.startup_lock_error.is_none()
                    && snap.authenticated
                    && !snap.locked
                    && !snap.app_exiting
                    && snap.revoke_in_progress_count == 0
                    && snap.session_generation > 0
                {
                    if let Some(fp) = snap.active_issuer_fingerprint {
                        let _ = self
                            .auth_store
                            .mark_clean_exit(&fp, snap.session_generation, now_epoch_ms());
                    }
                }
            }
        }
        self.updater.clear_pending_token();
        self.runtime.lock_session_fail_closed("APP_EXITING");
    }

    /// W4 PR-b: Authenticated auto-updater state machine entry point (`GetStatus`, `Check`,
    /// `ConfirmInstallAndRelaunch`). Strictly outside `session` lock during blocking I/O/dialog.
    pub fn handle_updater_action(
        &self,
        action: UpdaterAction,
        stale_sweep_parent: Option<&Path>,
        exit_fn: Box<dyn Fn(i32) + '_>,
    ) -> Result<UpdaterStatusSnapshot, SecurityError> {
        let (_fp, session_gen) = self.require_authenticated_session()?;
        match action {
            // PR-B-P0-01 / PR-B-P1-03: GetStatus is strictly 100% read-only (zero filesystem sweep!)
            UpdaterAction::GetStatus => self.updater.get_status(session_gen),
            UpdaterAction::Check => self.updater.check_for_updates(
                session_gen,
                stale_sweep_parent,
                || self.verify_session_generation_active(session_gen),
            ),
            UpdaterAction::ConfirmInstallAndRelaunch { pending_token } => {
                let hooks = UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(|| {
                        let exe = std::env::current_exe().map_err(|_| {
                            SecurityError::new(
                                "UPDATER_REQUIRES_APP_BUNDLE",
                                "Unable to resolve current executable path",
                            )
                        })?;
                        resolve_app_bundle_from_exe_path(&exe)
                    }),
                    confirm_os_dialog: Box::new(prompt_native_os_update_confirmation),
                    verify_session_active: Box::new(move || {
                        self.verify_session_generation_active(session_gen)
                    }),
                    verify_codesign: Box::new(verify_candidate_app_codesign),
                    #[cfg(test)]
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| self.handle_app_exit()),
                    relaunch_app: Box::new(default_relaunch_macos_app),
                    exit_process: exit_fn,
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                };
                self.updater
                    .confirm_install_and_relaunch(session_gen, &pending_token, hooks)
            }
        }
    }
}

fn resolve_exports_dir(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|_| {
        SecurityError::new("IO_ERROR", "Unable to resolve sandbox app_data_dir")
    })?;
    Ok(app_data.join("exports"))
}

fn resolve_plane1_data_dir(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|_| {
        SecurityError::new("IO_ERROR", "Unable to resolve sandbox app_data_dir")
    })?;
    Ok(app_data.join("plane1-runtime"))
}

fn resolve_scoped_cache_root(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_cache = app.path().app_cache_dir().map_err(|_| {
        SecurityError::new("IO_ERROR", "Unable to resolve sandbox app_cache_dir")
    })?;
    Ok(app_cache.join(CACHE_SUBDIR_NAME))
}

fn resolve_forbidden_cache_dirs(app: &AppHandle) -> Result<Vec<PathBuf>, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|_| {
        SecurityError::new("IO_ERROR", "Unable to resolve sandbox app_data_dir")
    })?;
    Ok(vec![
        app_data.clone(),
        app_data.join("auth-state"),
        app_data.join("plane1-runtime"),
        app_data.join("exports"),
    ])
}

fn build_disconnected_session_view(
    locked: bool,
    lock_reason: Option<String>,
    session_generation: u64,
    issuer_fingerprint: Option<String>,
    clean_exit_state: &str,
    pending_revoke_locked: bool,
) -> SanitizedSessionView {
    SanitizedSessionView {
        connected: false,
        runtime_connected: false,
        authenticated: false,
        locked,
        lock_reason,
        session_generation,
        issuer_fingerprint,
        principal_summary: None,
        execution_mode: "byos_internal_self_use".to_string(),
        transport_mode: "tauri_ipc_zero_credential".to_string(),
        api_base_url: None,
        browser_target_url: None,
        runtime_pid: None,
        allowed_origins: PLANE1_ALLOWED_ORIGINS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        clean_exit_state: clean_exit_state.to_string(),
        pending_revoke_locked,
    }
}

fn build_locked_session_view(
    guard: &HostSessionSnapshot,
    issuer_fingerprint: Option<String>,
    summary: Option<&auth_state::PartitionAuthStatusSummary>,
) -> SanitizedSessionView {
    build_disconnected_session_view(
        true,
        guard.startup_lock_error.clone().or_else(|| guard.lock_reason.clone()).or_else(|| summary.and_then(|s| s.lock_reason.clone())),
        guard.session_generation,
        issuer_fingerprint,
        summary.map(|s| s.clean_exit_status.as_str()).unwrap_or("dirty"),
        summary.map(|s| s.pending_revoke_locked).unwrap_or(true),
    )
}

fn build_unauthenticated_session_view(issuer_fingerprint: String, session_generation: u64, clean_exit_state: &str) -> SanitizedSessionView {
    build_disconnected_session_view(false, None, session_generation, Some(issuer_fingerprint), clean_exit_state, false)
}

fn build_authenticating_session_view(issuer_fingerprint: String, session_generation: u64) -> SanitizedSessionView {
    build_disconnected_session_view(false, Some("BOOT_AUTH_IN_PROGRESS".to_string()), session_generation, Some(issuer_fingerprint), "authenticating", false)
}

#[cfg(any(test, debug_assertions))]
fn resolve_debug_test_auth_state_dir() -> Option<PathBuf> {
    std::env::var("OPCORBIT_DESKTOP_TEST_AUTH_STATE_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// P1-D: Validates that a debug test auth fixture directory is strictly inside canonical
/// `std::env::temp_dir()`, distinct from default `app_data_dir`, AND contains zero pre-existing
/// `clean_exit_marker.json` or `pending_revoke.json` files in the target partition.
#[cfg(any(test, debug_assertions))]
fn validate_fresh_isolated_test_auth_dir(
    isolated_dir: &Path,
    default_app_data_dir: Option<&Path>,
    target_fp: &str,
) -> Result<(), SecurityError> {
    use crate::auth_state::{CLEAN_EXIT_MARKER_FILENAME, PENDING_REVOKE_LOCK_FILENAME};

    let temp_root = std::fs::canonicalize(std::env::temp_dir()).map_err(|_| {
        SecurityError::new(
            "TEST_AUTH_FIXTURE_ISOLATED_DIR_INVALID",
            "Unable to canonicalize system temporary root",
        )
    })?;

    // Check nearest existing ancestor BEFORE creating directories so we NEVER create outside temp_root!
    let mut ancestor_probe = isolated_dir;
    while !ancestor_probe.exists() {
        let Some(parent) = ancestor_probe.parent() else {
            return Err(SecurityError::new(
                "TEST_AUTH_FIXTURE_ISOLATED_DIR_OUTSIDE_TEMP",
                "Test auth state dir has no existing ancestor under system temp dir",
            ));
        };
        ancestor_probe = parent;
    }
    let canonical_ancestor = std::fs::canonicalize(ancestor_probe).map_err(|_| {
        SecurityError::new(
            "TEST_AUTH_FIXTURE_ISOLATED_DIR_INVALID",
            "Unable to canonicalize test auth state ancestor",
        )
    })?;
    if !canonical_ancestor.starts_with(&temp_root) {
        return Err(SecurityError::new(
            "TEST_AUTH_FIXTURE_ISOLATED_DIR_OUTSIDE_TEMP",
            "Test auth fixture state dir must live strictly under system temp directory",
        ));
    }

    let resolved_candidate = if isolated_dir.exists() {
        std::fs::canonicalize(isolated_dir).map_err(|_| {
            SecurityError::new(
                "TEST_AUTH_FIXTURE_ISOLATED_DIR_INVALID",
                "Unable to canonicalize test auth state directory",
            )
        })?
    } else {
        let suffix = isolated_dir.strip_prefix(ancestor_probe).map_err(|_| {
            SecurityError::new(
                "TEST_AUTH_FIXTURE_ISOLATED_DIR_INVALID",
                "Unable to resolve relative suffix for test auth state directory",
            )
        })?;
        canonical_ancestor.join(suffix)
    };

    if resolved_candidate == temp_root || !resolved_candidate.starts_with(&temp_root) {
        return Err(SecurityError::new(
            "TEST_AUTH_FIXTURE_ISOLATED_DIR_OUTSIDE_TEMP",
            "Test auth fixture state dir must be a dedicated subdirectory under system temp dir",
        ));
    }
    if let Some(app_data) = default_app_data_dir {
        let normalized_app_data = std::fs::canonicalize(app_data).unwrap_or_else(|_| {
            let mut app_anc = app_data;
            while !app_anc.exists() {
                let Some(p) = app_anc.parent() else {
                    return app_data.to_path_buf();
                };
                app_anc = p;
            }
            if let (Ok(ca), Ok(suf)) = (
                std::fs::canonicalize(app_anc),
                app_data.strip_prefix(app_anc),
            ) {
                ca.join(suf)
            } else {
                app_data.to_path_buf()
            }
        });
        if resolved_candidate.starts_with(&normalized_app_data)
            || normalized_app_data.starts_with(&resolved_candidate)
        {
            return Err(SecurityError::new(
                "TEST_AUTH_FIXTURE_CONFLICTS_APP_DATA_DIR",
                "Test auth fixture state dir must be strictly isolated from default app_data_dir",
            ));
        }
    }

    if isolated_dir.exists() {
        let partition_dir = resolved_candidate.join("issuers").join(target_fp);
        if std::fs::symlink_metadata(partition_dir.join(CLEAN_EXIT_MARKER_FILENAME)).is_ok()
            || std::fs::symlink_metadata(partition_dir.join(PENDING_REVOKE_LOCK_FILENAME)).is_ok()
        {
            return Err(SecurityError::new(
                "TEST_FIXTURE_STATE_DIR_NOT_FRESH",
                "Test auth fixture refuses to overwrite pre-existing partition marker or revoke lock",
            ));
        }
    }
    Ok(())
}

/// Bugbot #5108749403: Strictly fail-closed when `app_data_dir()` fails (NO `temp_dir()` fallback!).
fn resolve_auth_state_dir(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|_| {
        SecurityError::new(
            "APP_DATA_DIR_UNAVAILABLE",
            "Unable to resolve sandbox app_data_dir for partitioned auth state",
        )
    })?;
    Ok(app_data.join("auth-state"))
}

/// 2D Window-Command Authorization Gate (ADR-5 / §3.4).
/// Must be called as the VERY FIRST statement of every `#[tauri::command]`.
fn verify_caller_context_for_command(
    window: &WebviewWindow,
    command_name: &str,
) -> Result<(String, String), SecurityError> {
    let label = window.label().to_string();
    let url = window
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    validate_caller_context_for_command(&label, &url, command_name, cfg!(debug_assertions))
}

#[tauri::command(rename_all = "snake_case")]
#[allow(clippy::too_many_arguments)]
fn save_verified_artifact(
    app: AppHandle,
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    filename: String,
    content: String,
    expected_sha256: String,
    artifact_id: String,
    release_id: String,
    original_release_epoch: u64,
    server_release_receipt_id: String,
    bound_origin: Option<String>,
) -> Result<SavedArtifactReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "save_verified_artifact")?;
    // P0-01: Enforce shared DesktopSessionCoordinator authentication & unlock gate!
    let (_fp, _gen) = coordinator.require_authenticated_session()?;
    let exports_dir = resolve_exports_dir(&app)?;
    save_verified_artifact_in_dir(
        &exports_dir,
        &filename,
        &content,
        &expected_sha256,
        &artifact_id,
        &release_id,
        original_release_epoch,
        &server_release_receipt_id,
        bound_origin.as_deref(),
    )
}

#[tauri::command(rename_all = "snake_case")]
fn reopen_and_verify_artifact(
    app: AppHandle,
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    filename: String,
    current_release_epoch: u64,
    expected_artifact_id: Option<String>,
    expected_sha256: Option<String>,
) -> Result<VerifiedReopenReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "reopen_and_verify_artifact")?;
    // P0-01: Enforce shared DesktopSessionCoordinator authentication & unlock gate!
    let (_fp, _gen) = coordinator.require_authenticated_session()?;
    let exports_dir = resolve_exports_dir(&app)?;
    reopen_and_verify_artifact_in_dir(
        &exports_dir,
        &filename,
        current_release_epoch,
        expected_artifact_id.as_deref(),
        expected_sha256.as_deref(),
    )
}

#[tauri::command(rename_all = "snake_case")]
fn inspect_capabilities(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<CapabilityAuditReport, SecurityError> {
    let (label, origin) = verify_caller_context_for_command(&window, "inspect_capabilities")?;
    let exports_dir = resolve_exports_dir(&app)?;
    inspect_capabilities_manifest(&exports_dir, &label, &origin, cfg!(debug_assertions))
}

/// C3 Zero-Credential Session State IPC (`main` window only · P0-01):
/// Reads shared `DesktopSessionCoordinator`; NEVER treats runtime reachability as user auth and
/// NEVER restarts runtime while locked.
#[tauri::command(rename_all = "snake_case")]
async fn get_desktop_session_state(
    app: AppHandle,
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
) -> Result<SanitizedSessionView, SecurityError> {
    verify_caller_context_for_command(&window, "get_desktop_session_state")?;
    let data_dir = resolve_plane1_data_dir(&app)?;
    let coord = Arc::clone(coordinator.inner());
    tauri::async_runtime::spawn_blocking(move || coord.get_session_state(&data_dir))
        .await
        .map_err(|_| {
            SecurityError::new(
                "RUNTIME_TASK_JOIN_ERROR",
                "Failed to join desktop session state task",
            )
        })?
}

/// C3 Zero-Credential REST IPC Gateway (`main` window only):
/// Computes entry deadline (P1-03), atomically verifies auth + reserves cancellable handle BEFORE
/// `spawn_blocking` (Bugbot #5108749388), and wakes hibernated managed runtime on independent startup budget.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_fetch(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: DesktopApiFetchRequest,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_fetch")?;
    let entry_deadline = compute_ipc_deadline(request.timeout_ms, "IPC_FETCH_TIMEOUT")?;
    let dispatch =
        coordinator.authorize_and_reserve_fetch(request.client_request_id.as_deref())?;
    let coord = Arc::clone(coordinator.inner());
    tauri::async_runtime::spawn_blocking(move || {
        coord.execute_authorized_fetch(dispatch, &request, entry_deadline)
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "IPC_FETCH_TASK_JOIN_ERROR",
            "Failed to join desktop_api_fetch task",
        )
    })?
}

/// C3 Zero-Credential SSE Open IPC (`main` window only · R2 P1-2 + P1-02 + W4 PR-a P1-03):
/// Computes entry deadline, atomically verifies auth + reserves stream handle BEFORE `spawn_blocking`,
/// and wakes hibernated managed runtime on independent startup budget before starting header I/O deadline.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_sse_open(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: DesktopApiSseOpenRequest,
    on_event: Channel<DesktopSseChannelEvent>,
) -> Result<DesktopApiSseOpenResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_open")?;
    let entry_open_deadline = compute_ipc_deadline(request.timeout_ms, "IPC_SSE_OPEN_TIMEOUT")?;
    let dispatch =
        coordinator.authorize_and_reserve_sse(request.client_stream_id.as_deref())?;
    let coord = Arc::clone(coordinator.inner());
    tauri::async_runtime::spawn_blocking(move || {
        coord.execute_authorized_sse_open(
            dispatch,
            &request,
            entry_open_deadline,
            move |event| on_event.send(event).map_err(|err| err.to_string()),
        )
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "IPC_SSE_OPEN_TASK_JOIN_ERROR",
            "Failed to join desktop_api_sse_open task",
        )
    })?
}

/// Idempotent SSE stream or single in-flight REST request cancellation IPC (`main` window only).
#[tauri::command(rename_all = "snake_case")]
fn desktop_api_sse_close(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    stream_id: String,
) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_close")?;
    coordinator.close_stream_or_request(&stream_id)
}

/// Independent high-risk human confirmation IPC (`main` window only · P0-02 + W4 PR-a P1-02):
/// Synchronously guards against idle hibernation, wakes hibernated managed runtime if needed,
/// verifies authenticated & unlocked session BEFORE dialog, AND re-verifies `session_generation`
/// plus `runtime_instance_id` AFTER blocking OS dialog returns before minting HMAC ticket!
#[tauri::command(rename_all = "snake_case")]
async fn confirm_human_action(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    action: String,
    action_id: String,
    summary: String,
    target: String,
) -> Result<HumanConfirmTicketReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "confirm_human_action")?;
    let dispatch = coordinator.authorize_human_confirm_dispatch()?;
    let coord = Arc::clone(coordinator.inner());
    tauri::async_runtime::spawn_blocking(move || {
        coord.execute_authorized_human_confirm_native(
            dispatch, &action, &action_id, &summary, &target,
        )
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "CONFIRM_TASK_JOIN_ERROR",
            "Failed to join native confirmation dialog task",
        )
    })?
}

/// W4 PR-a Runtime Hygiene & Diagnostics IPC (`main` window ONLY · 10+2 matrix):
/// - Reads `acceptFirstMouse` strictly from `app.config().app.windows` (zero `with_webview`, zero UB).
/// - Requires authenticated unlocked session (`UNAUTHENTICATED` / `SESSION_REVOKED_OR_LOCKED` otherwise).
/// - Executes all disk cleanup / RSS diagnostics / managed wake strictly inside `spawn_blocking`.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_runtime_hygiene(
    app: AppHandle,
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: RuntimeHygieneAction,
) -> Result<RuntimeHygieneSnapshot, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_runtime_hygiene")?;
    let accept_first_mouse_enabled = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .is_some_and(|w| w.accept_first_mouse);
    let cache_root = resolve_scoped_cache_root(&app)?;
    let forbidden_cache_dirs = resolve_forbidden_cache_dirs(&app)?;
    let data_dir = resolve_plane1_data_dir(&app)?;
    let coord = Arc::clone(coordinator.inner());
    tauri::async_runtime::spawn_blocking(move || {
        coord.handle_runtime_hygiene(
            request,
            &cache_root,
            &forbidden_cache_dirs,
            &data_dir,
            accept_first_mouse_enabled,
        )
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "HYGIENE_TASK_JOIN_ERROR",
            "Failed to join desktop_runtime_hygiene task",
        )
    })?
}

#[tauri::command(rename_all = "snake_case")]
async fn desktop_speech_action(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    action: speech::SpeechAction,
) -> Result<speech::SpeechSessionState, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_speech_action")?;
    let coord = Arc::clone(coordinator.inner());
    tauri::async_runtime::spawn_blocking(move || speech::dispatch(coord, window, action))
        .await
        .map_err(|_| SecurityError::new("SPEECH_NATIVE_EXCEPTION", "Dictation unavailable"))?
}

/// W4 PR-b Verified Auto-Updater IPC (`main` window ONLY · 11+2 matrix):
/// - Fail-Closed default-off when release pubkey / manifest URL are unconfigured at compile time.
/// - Requires authenticated unlocked session (`UNAUTHENTICATED` / `SESSION_REVOKED_OR_LOCKED`).
/// - Executes ALL blocking dialog / NSURLSession / ZIP / ditto / codesign / swap / exit strictly
///   inside `spawn_blocking` (never blocks Tauri main thread).
#[tauri::command(rename_all = "snake_case")]
async fn desktop_updater_action(
    app: AppHandle,
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: UpdaterAction,
) -> Result<UpdaterStatusSnapshot, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_updater_action")?;
    let coord = Arc::clone(coordinator.inner());
    let app_for_exit = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let stale_parent = std::env::current_exe()
            .ok()
            .and_then(|exe| resolve_app_bundle_from_exe_path(&exe).ok())
            .and_then(|bundle| bundle.parent().map(Path::to_path_buf));
        coord.handle_updater_action(
            request,
            stale_parent.as_deref(),
            Box::new(move |code| app_for_exit.exit(code)),
        )
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "UPDATER_TASK_JOIN_ERROR",
            "Failed to join desktop_updater_action task",
        )
    })?
}

/// Rust-native authentication & revoke sheet IPC (`main` window only · P0-01/P0-02):
/// Uses the single shared `DesktopSessionCoordinator` (zero per-call ephemeral store);
/// `mode = "revoke"` drives ordered validate -> freeze -> persist lock -> cancel REST/SSE -> wipe creds.
#[tauri::command(rename_all = "snake_case")]
fn open_native_auth_sheet(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: NativeAuthSheetRequest,
) -> Result<NativeAuthSheetReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "open_native_auth_sheet")?;
    coordinator.handle_native_auth_sheet(&request)
}

/// Quick-capture draft submission IPC (`quick-capture` window ONLY · P0-01):
/// Requires authenticated active partition from `DesktopSessionCoordinator` (zero all-zero fallback).
#[tauri::command(rename_all = "snake_case")]
fn submit_quick_draft(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: QuickDraftSubmissionRequest,
) -> Result<QuickDraftReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "submit_quick_draft")?;
    let (active_fp, _gen) = coordinator.require_authenticated_session()?;
    coordinator.quick_draft_store().submit(&request, &active_fp)
}

/// Quick-capture hide window IPC (`quick-capture` window ONLY).
#[tauri::command(rename_all = "snake_case")]
fn hide_quick_capture(window: WebviewWindow) -> Result<HideWindowReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "hide_quick_capture")?;
    window.hide().map_err(|_| {
        SecurityError::new("WINDOW_HIDE_ERROR", "Unable to hide quick-capture window")
    })?;
    Ok(HideWindowReceipt {
        window: "quick-capture".to_string(),
        hidden: true,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            #[cfg(any(test, debug_assertions))]
            let coordinator = if std::env::var("OPCORBIT_DESKTOP_TEST_AUTH_FIXTURE").as_deref()
                == Ok("1")
            {
                // P1-09a + P1-D: Debug test fixture MUST bind an explicit fresh isolated temporary
                // state dir under temp_dir() and strictly isolated from default app_data_dir!
                let default_app_data = app.handle().path().app_data_dir().ok();
                match resolve_debug_test_auth_state_dir() {
                    Some(isolated_dir) => {
                        let c = Arc::new(DesktopSessionCoordinator::new(isolated_dir));
                        match c.maybe_seed_debug_test_auth_session(default_app_data.as_deref()) {
                            Ok(_) => c,
                            Err(_) => Arc::new(DesktopSessionCoordinator::new_fail_closed(
                                "TEST_AUTH_FIXTURE_SEED_FAILED",
                            )),
                        }
                    }
                    None => Arc::new(DesktopSessionCoordinator::new_fail_closed(
                        "TEST_AUTH_FIXTURE_ISOLATED_DIR_REQUIRED",
                    )),
                }
            } else {
                match resolve_auth_state_dir(app.handle()) {
                    Ok(auth_dir) => Arc::new(DesktopSessionCoordinator::new(auth_dir)),
                    Err(_) => Arc::new(DesktopSessionCoordinator::new_fail_closed(
                        "APP_DATA_DIR_UNAVAILABLE",
                    )),
                }
            };
            #[cfg(not(any(test, debug_assertions)))]
            let coordinator = match resolve_auth_state_dir(app.handle()) {
                Ok(auth_dir) => Arc::new(DesktopSessionCoordinator::new(auth_dir)),
                Err(_) => Arc::new(DesktopSessionCoordinator::new_fail_closed(
                    "APP_DATA_DIR_UNAVAILABLE",
                )),
            };
            coordinator.start_idle_watchdog(Duration::from_secs(30));
            // W4 PR-b (`PR-B-P0-01` + `PR-B-P1-03`): ONLY sweep app-owned `.opcorbit-desktop-updater-ws`
            // when configured AND non-blocking cross-process flock succeeds; ZERO fs touch when unconfigured!
            if coordinator.updater().is_configured() {
                if let Ok(exe) = std::env::current_exe() {
                    if let Ok(bundle) = resolve_app_bundle_from_exe_path(&exe) {
                        if let Some(parent) = bundle.parent() {
                            let _ = coordinator.updater().sweep_stale_staging_if_idle(parent);
                        }
                    }
                }
            }
            app.manage(coordinator);

            // Optional static view selection for deterministic F04/F05/cockpit local verification.
            if let Ok(view) = std::env::var("OPCORBIT_START_VIEW") {
                let fragment = match view.as_str() {
                    "cockpit" => Some("cockpit"),
                    "f04-verify" => Some("f04-verify"),
                    "f05-audit" => Some("f05-audit"),
                    _ => None,
                };
                if let (Some(frag), Some(window)) = (fragment, app.get_webview_window("main")) {
                    if let Ok(mut url) = window.url() {
                        url.set_fragment(Some(frag));
                        let _ = window.navigate(url);
                    }
                }
            }
            Ok(())
        })
        .on_page_load(|webview, payload| {
            // A reload destroys the UI that admitted capture, even if the window stays focused.
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                if let Some(coord) = webview.try_state::<Arc<DesktopSessionCoordinator>>() {
                    coord.speech.emergency_stop();
                }
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let Some(coord) = window.try_state::<Arc<DesktopSessionCoordinator>>() {
                    coord.speech.window_event(window.label(), event);
                }
            }
        })
        // Strictly minimal F05/ADR-5 2D-gated command set (EXACT 12 main + 2 quick-capture = 14 commands):
        // NO legacy get_plane1_bootstrap, NO arbitrary shell, NO unrestricted fs plugins.
        .invoke_handler(tauri::generate_handler![
            save_verified_artifact,
            reopen_and_verify_artifact,
            inspect_capabilities,
            get_desktop_session_state,
            desktop_api_fetch,
            desktop_api_sse_open,
            desktop_api_sse_close,
            confirm_human_action,
            open_native_auth_sheet,
            desktop_runtime_hygiene,
            desktop_updater_action,
            desktop_speech_action,
            submit_quick_draft,
            hide_quick_capture
        ])
        .build(tauri::generate_context!())
        .expect("error while building OpcOrbit Desktop application");

    app.run(|app_handle, event| {
        // Bugbot #5108749382: ONLY invoke final exit cleanup on RunEvent::Exit (NOT ExitRequested)!
        if matches!(event, RunEvent::Exit) {
            let coordinator = app_handle.state::<Arc<DesktopSessionCoordinator>>();
            coordinator.handle_app_exit();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth_state::CleanExitInspectStatus;
    use crate::security::{
        validate_caller_context, validate_command_allowed, ALLOWED_COMMANDS,
        MAIN_WINDOW_ALLOWED_COMMANDS, QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS,
    };
    use std::collections::BTreeMap;
    use std::io::{Read, Write};
    use std::net::{Shutdown, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;
    use tempfile::TempDir;

    /// P2-F: Forces accepted sockets from non-blocking listeners back into blocking mode,
    /// sets bounded timeouts, and reads until full HTTP request headers (`\r\n\r\n`) arrive.
    fn read_http_request_head(stream: &mut TcpStream) -> String {
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
        let mut received = Vec::new();
        let mut buf = [0u8; 1024];
        while received.len() < 16_384 {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    received.extend_from_slice(&buf[..n]);
                    if received.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&received).into_owned()
    }

    fn write_http_and_close(stream: &mut TcpStream, response: &[u8]) {
        let _ = stream.write_all(response);
        let _ = stream.flush();
        let _ = stream.shutdown(Shutdown::Write);
    }

    #[test]
    fn test_native_capabilities_and_2d_caller_context_fail_closed_invariants() {
        assert_eq!(
            MAIN_WINDOW_ALLOWED_COMMANDS,
            &[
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
            ]
        );
        assert_eq!(
            QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS,
            &["submit_quick_draft", "hide_quick_capture"]
        );
        assert_eq!(ALLOWED_COMMANDS.len(), 14);

        for cmd in ALLOWED_COMMANDS {
            assert!(validate_command_allowed(cmd).is_ok());
        }
        for forbidden in [
            "get_plane1_bootstrap",
            "plugin:shell|execute",
            "plugin:fs|read_file",
            "plugin:fs|write_file",
            "run_shell",
            "eval_js",
        ] {
            assert_eq!(
                validate_command_allowed(forbidden).unwrap_err().code,
                "UNAUTHORIZED_COMMAND"
            );
        }

        assert!(validate_caller_context("main", "tauri://localhost/", false).is_ok());
        assert!(validate_caller_context("quick-capture", "tauri://localhost/", false).is_ok());
        assert_eq!(
            validate_caller_context("popup", "tauri://localhost/", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_WINDOW"
        );
        assert_eq!(
            validate_caller_context("main", "http://127.0.0.1:1420/", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_caller_context_for_command(
                "quick-capture",
                "tauri://localhost/",
                "desktop_api_fetch",
                false
            )
            .unwrap_err()
            .code,
            "UNAUTHORIZED_WINDOW_COMMAND"
        );
        assert_eq!(
            validate_caller_context_for_command(
                "main",
                "tauri://localhost/",
                "hide_quick_capture",
                false
            )
            .unwrap_err()
            .code,
            "UNAUTHORIZED_WINDOW_COMMAND"
        );
    }

    #[test]
    fn test_p0_01_empty_keychain_and_dirty_restart_stay_unauthenticated_and_locked_never_restarts_runtime()
    {
        let tmp = TempDir::new().expect("tempdir");
        let auth_dir = tmp.path().join("auth-state");
        let data_dir = tmp.path().join("plane1-runtime");
        let coord = DesktopSessionCoordinator::new(auth_dir.clone());

        // 1. Empty Keychain / missing marker -> authenticated=false, locked=false, 0 IPC credentials
        let initial = coord.get_session_state(&data_dir).expect("initial state");
        assert!(!initial.authenticated);
        assert!(!initial.connected);
        assert!(!initial.locked);
        assert_eq!(initial.clean_exit_state, "missing");
        assert_eq!(
            coord.require_authenticated_credentials().unwrap_err().code,
            "UNAUTHENTICATED"
        );

        // 2. Crash restart (`dirty` marker on disk) -> authenticated=false, locked=true
        let fp = initial.issuer_fingerprint.clone().expect("default fp");
        coord
            .auth_store()
            .mark_session_active_dirty(&fp, 1, 1_000)
            .expect("dirty marker");
        let dirty_view = coord.get_session_state(&data_dir).expect("dirty state");
        assert!(!dirty_view.authenticated);
        assert!(dirty_view.locked);
        assert_eq!(dirty_view.clean_exit_state, "dirty");
        assert_eq!(
            coord.require_authenticated_credentials().unwrap_err().code,
            "SESSION_REVOKED_OR_LOCKED"
        );

        // 3. Bugbot #5108560252: Re-reading state after lock NEVER restarts or probes runtime!
        let reread = coord.get_session_state(&data_dir).expect("reread locked");
        assert!(!reread.authenticated);
        assert!(reread.locked);
        assert!(!reread.runtime_connected);
    }

    #[test]
    fn test_p0_02_native_revoke_persists_lock_closes_sse_wipes_creds_and_normal_exit_marks_clean() {
        let tmp = TempDir::new().expect("tempdir");
        let auth_dir = tmp.path().join("auth-state");
        let data_dir = tmp.path().join("plane1-runtime");

        // Spin up a local mock runtime that serves /api/plane1/health and an open SSE stream
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let stop_srv = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_srv);
        let srv = thread::spawn(move || {
            let mut workers = Vec::new();
            let _ = listener.set_nonblocking(true);
            while !stop_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let stop_w = Arc::clone(&stop_clone);
                        workers.push(thread::spawn(move || {
                            let req = read_http_request_head(&mut stream);
                            if req.starts_with("GET /api/plane1/health") {
                                let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                write_http_and_close(&mut stream, resp.as_bytes());
                            } else if req.starts_with("GET /api/plane1/ip01/status-events") {
                                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"ok\":true}\n\n";
                                let _ = stream.write_all(head.as_bytes());
                                let _ = stream.flush();
                                while !stop_w.load(Ordering::SeqCst) {
                                    thread::sleep(Duration::from_millis(20));
                                }
                                let _ = stream.shutdown(Shutdown::Write);
                            }
                        }));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let coord = DesktopSessionCoordinator::new(auth_dir.clone());
        let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "deploy-p02");
        coord
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port),
                "p1tok_p02_integration_000000000000000",
                Some("p1hcsec_p02_integration_111111111111111111111111"),
            )
            .expect("attach external runtime");

        // Authenticate via native sign-in -> dirty marker + authenticated view
        let signed_in = coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_synth_001".to_string(),
                    actor_id: "owner_a".to_string(),
                    principal_summary: "owner@local".to_string(),
                    bearer_assertion: "bearer_p02_secret".to_string(),
                    policy_epoch: 2,
                    control_epoch: 3,
                },
                &data_dir,
            )
            .expect("native sign-in");
        assert!(signed_in.authenticated && !signed_in.locked);
        assert_eq!(signed_in.clean_exit_state, "dirty");

        // Open an active SSE stream via authenticated credentials
        let (creds, gen) = coord.require_authenticated_credentials().expect("creds");
        let (ev_tx, ev_rx) = mpsc::channel::<DesktopSseChannelEvent>();
        let _opened = coord
            .sse_registry()
            .open_sse_stream_with_emitter(
                &creds,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    client_stream_id: Some("sse_p02_live_001".to_string()),
                    timeout_ms: Some(2_000),
                },
                gen,
                move |ev| {
                    let _ = ev_tx.send(ev);
                    Ok(())
                },
            )
            .expect("open SSE");
        assert_eq!(coord.sse_registry().active_count(), 1);

        // Invoke native revoke through open_native_auth_sheet(mode = "revoke")!
        let revoke_receipt = coord
            .handle_native_auth_sheet(&NativeAuthSheetRequest {
                issuer_fingerprint: fp.clone(),
                mode: Some("revoke".to_string()),
                tenant_id: Some("tenant_synth_001".to_string()),
                actor_id: Some("owner_a".to_string()),
                target_control_epoch: Some(4),
                reason_code: Some("user_stop_or_plan_only".to_string()),
            })
            .expect("native revoke");

        assert!(revoke_receipt.locked);
        assert!(!revoke_receipt.authenticated);
        assert!(revoke_receipt.pending_revoke_locked);
        assert_eq!(revoke_receipt.disconnected_sse_count, 1);
        assert_eq!(coord.sse_registry().active_count(), 0);
        assert!(revoke_receipt.revoke_operation_id.is_some());
        assert!(!coord.auth_store().keychain().has_bundle(&fp).expect("wiped"));
        assert!(coord
            .auth_store()
            .inspect_pending_revoke_lock(&fp)
            .expect("lock persisted")
            .is_some());

        // SSE stream observes cancellation end cleanly
        let mut saw_cancelled = false;
        for _ in 0..10 {
            if let Ok(DesktopSseChannelEvent::End { reason, .. }) =
                ev_rx.recv_timeout(Duration::from_secs(2))
            {
                if reason == "cancelled" {
                    saw_cancelled = true;
                    break;
                }
            }
        }
        assert!(saw_cancelled);

        // Re-reading session state stays locked and NEVER restarts runtime
        let locked_view = coord.get_session_state(&data_dir).expect("locked view");
        assert!(locked_view.locked && !locked_view.authenticated && !locked_view.runtime_connected);

        // App exit while revoked MUST keep marker Dirty!
        coord.handle_app_exit();
        assert_eq!(
            coord
                .auth_store()
                .inspect_clean_exit_marker(&fp)
                .expect("marker")
                .0,
            CleanExitInspectStatus::Dirty
        );

        // Separate clean session normal exit flips marker to Clean!
        let fp2 = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "deploy-clean");
        let coord2 = DesktopSessionCoordinator::new(auth_dir);
        coord2
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port),
                "p1tok_p02_clean_exit_0000000000000000",
                Some("p1hcsec_p02_clean_exit_222222222222222222222222"),
            )
            .expect("attach 2");
        coord2
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp2.clone(),
                    tenant_id: "tenant_synth_001".to_string(),
                    actor_id: "owner_a".to_string(),
                    principal_summary: "owner@clean".to_string(),
                    bearer_assertion: "bearer_clean".to_string(),
                    policy_epoch: 2,
                    control_epoch: 3,
                },
                &data_dir,
            )
            .expect("sign in 2");
        coord2.handle_app_exit();
        assert_eq!(
            coord2
                .auth_store()
                .inspect_clean_exit_marker(&fp2)
                .expect("marker 2")
                .0,
            CleanExitInspectStatus::Clean
        );

        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join server");
    }

    #[test]
    fn test_p0_01_session_gate_blocks_unauthenticated_and_empty_keychain_slot_fails_closed() {
        let tmp = TempDir::new().expect("tempdir");
        let auth_dir = tmp.path().join("auth-state");
        let data_dir = tmp.path().join("plane1-runtime");

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let srv = thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            while !stop_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    write_http_and_close(&mut stream, resp.as_bytes());
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        let coord = DesktopSessionCoordinator::new(auth_dir);
        // 1. Unauthenticated session rejects artifact/draft session gate AND fetch/SSE reservations
        assert_eq!(
            coord.require_authenticated_session().unwrap_err().code,
            "UNAUTHENTICATED"
        );
        assert_eq!(
            coord.authorize_and_reserve_fetch(None).unwrap_err().code,
            "UNAUTHENTICATED"
        );
        assert_eq!(
            coord.authorize_and_reserve_sse(None).unwrap_err().code,
            "UNAUTHENTICATED"
        );

        // 2. Sign in, then wipe Keychain out-of-band -> require_authenticated_credentials MUST fail closed!
        let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "deploy-p01");
        coord
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port),
                "p1tok_p01_empty_slot_000000000000000",
                Some("p1hcsec_p01_empty_slot_11111111111111111111111"),
            )
            .expect("attach");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_synth_001".to_string(),
                    actor_id: "owner_a".to_string(),
                    principal_summary: "owner@p01".to_string(),
                    bearer_assertion: "bearer_p01".to_string(),
                    policy_epoch: 2,
                    control_epoch: 2,
                },
                &data_dir,
            )
            .expect("sign in");
        assert!(coord.require_authenticated_session().is_ok());

        // Delete Keychain bundle -> MUST return SESSION_CREDENTIALS_MISSING (NEVER None passthrough!)
        coord
            .auth_store()
            .keychain()
            .delete_bundle(&fp)
            .expect("delete bundle");
        assert_eq!(
            coord.require_authenticated_session().unwrap_err().code,
            "SESSION_CREDENTIALS_MISSING"
        );
        assert_eq!(
            coord.require_authenticated_credentials().unwrap_err().code,
            "SESSION_CREDENTIALS_MISSING"
        );

        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join");
    }

    #[test]
    fn test_p0_02_revoke_validates_target_first_closes_streams_on_persist_error_and_blocks_mid_dialog_confirm()
    {
        let tmp = TempDir::new().expect("tempdir");
        let auth_dir = tmp.path().join("auth-state");
        let data_dir = tmp.path().join("plane1-runtime");

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let srv = thread::spawn(move || {
            let mut workers = Vec::new();
            let _ = listener.set_nonblocking(true);
            while !stop_c.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let stop_w = Arc::clone(&stop_c);
                        workers.push(thread::spawn(move || {
                            let req = read_http_request_head(&mut stream);
                            if req.starts_with("GET /api/plane1/health") {
                                let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                write_http_and_close(&mut stream, resp.as_bytes());
                            } else {
                                let _ = stream.write_all(
                                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: ping\n\n",
                                );
                                let _ = stream.flush();
                                while !stop_w.load(Ordering::SeqCst) {
                                    thread::sleep(Duration::from_millis(20));
                                }
                                let _ = stream.shutdown(Shutdown::Write);
                            }
                        }));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let coord = Arc::new(DesktopSessionCoordinator::new(auth_dir));
        let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "deploy-rev");
        let other_fp = compute_issuer_fingerprint("http://127.0.0.1:3195", "deploy-other");

        // Bugbot #5108749371: Unauthenticated revoke & all-zero revoke rejected BEFORE touching state
        assert_eq!(
            coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: "0".repeat(64),
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: None,
                    reason_code: None,
                })
                .unwrap_err()
                .code,
            "INVALID_ISSUER_FINGERPRINT"
        );
        assert_eq!(
            coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp.clone(),
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: None,
                    reason_code: None,
                })
                .unwrap_err()
                .code,
            "UNAUTHENTICATED"
        );

        coord
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port),
                "p1tok_p02_hardened_0000000000000000",
                Some("p1hcsec_p02_hardened_111111111111111111111111"),
            )
            .expect("attach");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_real".to_string(),
                    actor_id: "owner_real".to_string(),
                    principal_summary: "owner@real".to_string(),
                    bearer_assertion: "bearer_real".to_string(),
                    policy_epoch: 2,
                    control_epoch: 5,
                },
                &data_dir,
            )
            .expect("sign in");

        // Wrong partition OR conflicting tenant/actor MUST reject WITHOUT freezing session or wiping Keychain!
        assert_eq!(
            coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: other_fp,
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: None,
                    reason_code: None,
                })
                .unwrap_err()
                .code,
            "REVOKE_TARGET_MISMATCH"
        );
        assert_eq!(
            coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp.clone(),
                    mode: Some("revoke".to_string()),
                    tenant_id: Some("tenant_attacker".to_string()),
                    actor_id: None,
                    target_control_epoch: None,
                    reason_code: None,
                })
                .unwrap_err()
                .code,
            "REVOKE_SCOPE_MISMATCH"
        );
        // Session is STILL authenticated & Keychain STILL intact!
        assert!(coord.require_authenticated_session().is_ok());
        assert!(coord.auth_store().keychain().has_bundle(&fp).expect("intact"));

        // P0-02: Mid-dialog revoke causes confirm_human_action post-verify to reject minting ticket!
        let (_, admitted_gen) = coord.require_authenticated_credentials().expect("admitted");
        let coord_mid = Arc::clone(&coord);
        // Plant an active SSE stream AND simulate disk persistence failure (directory blocking pending_revoke.json)
        let (creds, reserved_sse) = match coord
            .authorize_and_reserve_sse(Some("sse_persist_err_001"))
            .expect("reserve sse")
        {
            AuthorizedDispatch::Ready { creds, reserved } => (creds, reserved),
            AuthorizedDispatch::NeedsWake { .. } => panic!("expected Ready SSE dispatch"),
        };
        let _opened = coord
            .sse_registry()
            .open_sse_stream_with_reserved_handle(
                &creds,
                &DesktopApiSseOpenRequest {
                    method: "GET".to_string(),
                    path: "/api/plane1/ip01/status-events".to_string(),
                    headers: BTreeMap::new(),
                    body: None,
                    body_base64: None,
                    client_stream_id: Some("sse_persist_err_001".to_string()),
                    timeout_ms: Some(2_000),
                },
                compute_ipc_deadline(Some(2_000), "IPC_SSE_OPEN_TIMEOUT").expect("deadline"),
                reserved_sse,
                |_| Ok(()),
            )
            .expect("open sse");
        assert_eq!(coord.sse_registry().active_count(), 1);

        // Sabotage pending_revoke.json path as a directory so disk lock write fails!
        let lock_path = coord.auth_store().pending_revoke_path(&fp).expect("lock path");
        std::fs::create_dir(&lock_path).expect("dir blocks atomic rename");

        let coord_verify = Arc::clone(&coord);
        let confirm_err = coord
            .runtime()
            .confirm_human_action_with_prompt_and_verify(
                "browser_irreversible",
                "act_revoked_mid_dialog",
                "Should fail after revoke",
                "http://127.0.0.1:3000/submit",
                |_, _, _, _| {
                    // Revoke happens while OS dialog is open! Even with disk persist error,
                    // Bugbot #5108749376 guarantees active SSE drops to 0 and runtime locks!
                    let rev_err = coord_mid
                        .execute_native_revoke(&NativeAuthSheetRequest {
                            issuer_fingerprint: fp.clone(),
                            mode: Some("revoke".to_string()),
                            tenant_id: None,
                            actor_id: None,
                            target_control_epoch: Some(6),
                            reason_code: Some("emergency_revoke".to_string()),
                        })
                        .unwrap_err();
                    assert_eq!(rev_err.code, "REVOKE_LOCK_PERSIST_FAILED");
                    Ok(true)
                },
                move || coord_verify.verify_session_generation_active(admitted_gen),
            )
            .unwrap_err();
        assert_eq!(confirm_err.code, "SESSION_REVOKED_OR_LOCKED");
        assert_eq!(
            coord_mid.sse_registry().active_count(),
            0,
            "Bugbot #5108749376: active SSE count MUST be 0 even when disk persistence fails"
        );
        assert!(
            coord_mid.auth_store().keychain().has_bundle(&fp).expect("kept"),
            "Recovery Keychain credential preserved until lock persists"
        );

        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join");
    }

    #[test]
    fn test_r2_p1_11_same_process_revoke_unlock_relogin_clean_exit_and_fail_closed_startup_dir() {
        use crate::auth_state::{RevokeProofKind, VerifiedRevokeProof};

        // 1. Bugbot #5108749403: Fail-closed coordinator stays locked with zero temp_dir fallback
        let fail_closed = DesktopSessionCoordinator::new_fail_closed("APP_DATA_DIR_UNAVAILABLE");
        let tmp = TempDir::new().expect("tempdir");
        let locked_view = fail_closed
            .get_session_state(tmp.path())
            .expect("locked view");
        assert!(locked_view.locked && !locked_view.authenticated);
        assert_eq!(
            locked_view.lock_reason.as_deref(),
            Some("APP_DATA_DIR_UNAVAILABLE")
        );
        assert_eq!(
            fail_closed.require_authenticated_session().unwrap_err().code,
            "APP_DATA_DIR_UNAVAILABLE"
        );

        // 2. Full same-process lifecycle: sign_in -> revoke -> unlock(proof) -> complete_native_sign_in -> Clean exit!
        let auth_dir = tmp.path().join("auth-state");
        let data_dir = tmp.path().join("plane1-runtime");
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let srv = thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            while !stop_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    write_http_and_close(&mut stream, resp.as_bytes());
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        let coord = DesktopSessionCoordinator::new(auth_dir);
        let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "deploy-cycle");
        let ext_url = format!("http://127.0.0.1:{}", port);
        let ext_tok = "p1tok_cycle_000000000000000000000000";
        let ext_hmac = "p1hcsec_cycle_1111111111111111111111111111";

        coord
            .runtime()
            .ensure_external_started(&ext_url, ext_tok, Some(ext_hmac))
            .expect("attach 1");

        let v1 = coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_cycle".to_string(),
                    actor_id: "owner_cycle".to_string(),
                    principal_summary: "owner@cycle".to_string(),
                    bearer_assertion: "bearer_v1".to_string(),
                    policy_epoch: 2,
                    control_epoch: 3,
                },
                &data_dir,
            )
            .expect("sign_in 1");
        assert!(v1.authenticated && !v1.locked);

        // Revoke -> locks runtime and persists pending_revoke.json
        let rev = coord
            .execute_native_revoke(&NativeAuthSheetRequest {
                issuer_fingerprint: fp.clone(),
                mode: Some("revoke".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: Some(4),
                reason_code: Some("emergency_revoke".to_string()),
            })
            .expect("revoke");
        let rev_op_id = rev.revoke_operation_id.expect("op id");

        // Unlock with verified server receipt
        coord
            .auth_store()
            .try_unlock_revoke_lock(
                &fp,
                &rev_op_id,
                &VerifiedRevokeProof {
                    revoke_operation_id: rev_op_id.clone(),
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_cycle".to_string(),
                    actor_id: "owner_cycle".to_string(),
                    proof_kind: RevokeProofKind::ServerRevokeReceipt,
                    signature_verified: true,
                    server_http_status: 200,
                    observed_control_epoch: 4,
                    receipt_id: "rcpt_server_revoke_cycle_004".to_string(),
                    derived_locally: false,
                },
            )
            .expect("unlock");

        // Re-attach external runtime after unlocking & complete_native_sign_in in SAME process!
        coord.runtime().unlock_for_new_session();
        coord
            .runtime()
            .ensure_external_started(&ext_url, ext_tok, Some(ext_hmac))
            .expect("re-attach after unlock");
        let v2 = coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_cycle".to_string(),
                    actor_id: "owner_cycle".to_string(),
                    principal_summary: "owner@cycle".to_string(),
                    bearer_assertion: "bearer_v2".to_string(),
                    policy_epoch: 3,
                    control_epoch: 5,
                },
                &data_dir,
            )
            .expect("same-process re-login succeeds!");
        assert!(v2.authenticated && !v2.locked);

        // Normal final exit flips Dirty -> Clean!
        coord.handle_app_exit();
        assert_eq!(
            coord
                .auth_store()
                .inspect_clean_exit_marker(&fp)
                .expect("clean marker")
                .0,
            CleanExitInspectStatus::Clean
        );

        // 3. Bugbot #5108749393: Failed handshake during sign-in keeps locked & exit MUST NOT flip Clean!
        // Attach a one-shot server that serves the initial attach probe then shuts down so
        // complete_native_sign_in's health handshake fails without mutating process-global env vars!
        let one_shot_listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind one-shot");
        let one_shot_port = one_shot_listener.local_addr().expect("addr").port();
        let one_shot_srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = one_shot_listener.accept() {
                let _ = read_http_request_head(&mut stream);
                let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_and_close(&mut stream, resp.as_bytes());
            }
        });
        let fp_fail = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", one_shot_port), "fail");
        let coord_fail = DesktopSessionCoordinator::new(tmp.path().join("auth-state-fail"));
        coord_fail
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", one_shot_port),
                "p1tok_fail_handshake_000000000000",
                Some("p1hcsec_fail_handshake_1111111111111111111111"),
            )
            .expect("attach one-shot");
        one_shot_srv.join().expect("one-shot closes port");

        let sign_in_err = coord_fail.complete_native_sign_in(
            PartitionedCredentialBundle {
                issuer_fingerprint: fp_fail.clone(),
                tenant_id: "tenant_fail".to_string(),
                actor_id: "owner_fail".to_string(),
                principal_summary: "owner@fail".to_string(),
                bearer_assertion: "bearer_fail".to_string(),
                policy_epoch: 1,
                control_epoch: 1,
            },
            &data_dir,
        );
        assert!(sign_in_err.is_err());
        // Exit after failed handshake MUST keep Dirty (NEVER flip Clean!)
        coord_fail.handle_app_exit();
        assert_eq!(
            coord_fail
                .auth_store()
                .inspect_clean_exit_marker(&fp_fail)
                .expect("marker stays dirty")
                .0,
            CleanExitInspectStatus::Dirty
        );

        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join");
    }

    #[test]
    fn test_r3_p0_02_r2_p1_11_r3_p1_12_and_p1_09a_regression_matrix() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");

        // --- 1. P0-02: Explicit target_control_epoch=Some(0) rejected BEFORE state/slot mutation,
        //        AND existing cross-subject lock returns REVOKE_LOCK_CONFLICT (NEVER REVOKE_LOCK_PERSIST_FAILED)! ---
        let listener_p0 = TcpListener::bind(("127.0.0.1", 0)).expect("bind p0");
        let port_p0 = listener_p0.local_addr().expect("addr").port();
        let stop_p0 = Arc::new(AtomicBool::new(false));
        let stop_p0_c = Arc::clone(&stop_p0);
        let srv_p0 = thread::spawn(move || {
            let _ = listener_p0.set_nonblocking(true);
            while !stop_p0_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = listener_p0.accept() {
                    let _ = read_http_request_head(&mut stream);
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    write_http_and_close(&mut stream, resp.as_bytes());
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        let coord_p0 = DesktopSessionCoordinator::new(tmp.path().join("auth-p0"));
        let fp_p0 = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port_p0), "r3-p0");
        coord_p0
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port_p0),
                "p1tok_r3_p0_00000000000000000000000",
                Some("p1hcsec_r3_p0_1111111111111111111111111"),
            )
            .expect("attach p0");
        coord_p0
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp_p0.clone(),
                    tenant_id: "tenant_a".to_string(),
                    actor_id: "owner_a".to_string(),
                    principal_summary: "owner@a".to_string(),
                    bearer_assertion: "bearer_a".to_string(),
                    policy_epoch: 2,
                    control_epoch: 5,
                },
                &data_dir,
            )
            .expect("sign in p0");

        // Explicit Some(0) MUST fail with INVALID_TARGET_CONTROL_EPOCH and keep session & Keychain intact!
        let err_zero = coord_p0
            .execute_native_revoke(&NativeAuthSheetRequest {
                issuer_fingerprint: fp_p0.clone(),
                mode: Some("revoke".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: Some(0),
                reason_code: Some("emergency_revoke".to_string()),
            })
            .unwrap_err();
        assert_eq!(err_zero.code, "INVALID_TARGET_CONTROL_EPOCH");
        assert!(coord_p0.require_authenticated_session().is_ok());
        assert!(coord_p0.auth_store().keychain().has_bundle(&fp_p0).expect("slot intact"));
        assert!(coord_p0
            .auth_store()
            .inspect_pending_revoke_lock(&fp_p0)
            .expect("no lock")
            .is_none());

        // Plant a cross-subject pending_revoke.json on disk -> execute_native_revoke MUST return
        // REVOKE_LOCK_CONFLICT (NEVER REVOKE_LOCK_PERSIST_FAILED) and leave marker & slot untouched!
        coord_p0
            .auth_store()
            .begin_revoke_persist_lock(
                &fp_p0,
                "tenant_other",
                "actor_other",
                10,
                "emergency_revoke",
                10,
                9_000,
            )
            .expect("plant cross-subject lock");
        let (_, marker_before) = coord_p0
            .auth_store()
            .inspect_clean_exit_marker(&fp_p0)
            .expect("marker before");
        let err_conflict = coord_p0
            .execute_native_revoke(&NativeAuthSheetRequest {
                issuer_fingerprint: fp_p0.clone(),
                mode: Some("revoke".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: Some(6),
                reason_code: Some("emergency_revoke".to_string()),
            })
            .unwrap_err();
        assert_eq!(err_conflict.code, "REVOKE_LOCK_CONFLICT");
        let (_, marker_after) = coord_p0
            .auth_store()
            .inspect_clean_exit_marker(&fp_p0)
            .expect("marker after");
        assert_eq!(marker_before, marker_after);
        assert!(coord_p0.auth_store().keychain().has_bundle(&fp_p0).expect("slot preserved"));

        stop_p0.store(true, Ordering::SeqCst);
        srv_p0.join().expect("join p0");

        // --- 2. R2-P1-11: Same-actor revoke admitted DURING re-login health handshake ->
        //        revoke locks & invalidates Gen 2; when health unblocks, Gen 2 fails and exit stays Dirty! ---
        let listener_relogin = TcpListener::bind(("127.0.0.1", 0)).expect("bind relogin");
        let port_relogin = listener_relogin.local_addr().expect("addr").port();
        let (relogin_hit_tx, relogin_hit_rx) = mpsc::channel::<()>();
        let (release_health_tx, release_health_rx) = mpsc::channel::<()>();
        let srv_relogin = thread::spawn(move || {
            // Request 1: initial ensure_external_started
            // Request 2: Gen 1 complete_native_sign_in
            // Request 3: Gen 2 complete_native_sign_in (blocks until revoke finishes!)
            for req_idx in 0..3 {
                if let Ok((mut stream, _)) = listener_relogin.accept() {
                    let _ = read_http_request_head(&mut stream);
                    if req_idx == 2 {
                        let _ = relogin_hit_tx.send(());
                        let _ = release_health_rx.recv_timeout(Duration::from_secs(3));
                    }
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    write_http_and_close(&mut stream, resp.as_bytes());
                }
            }
        });

        let coord_relogin = Arc::new(DesktopSessionCoordinator::new(
            tmp.path().join("auth-relogin"),
        ));
        let fp_relogin = compute_issuer_fingerprint(
            &format!("http://127.0.0.1:{}", port_relogin),
            "r3-relogin",
        );
        coord_relogin
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port_relogin),
                "p1tok_r3_relogin_0000000000000000000",
                Some("p1hcsec_r3_relogin_111111111111111111111"),
            )
            .expect("attach relogin");
        coord_relogin
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp_relogin.clone(),
                    tenant_id: "tenant_relogin".to_string(),
                    actor_id: "owner_relogin".to_string(),
                    principal_summary: "owner@relogin".to_string(),
                    bearer_assertion: "bearer_gen1".to_string(),
                    policy_epoch: 1,
                    control_epoch: 2,
                },
                &data_dir,
            )
            .expect("gen1 sign in");

        let coord_gen2 = Arc::clone(&coord_relogin);
        let fp_gen2 = fp_relogin.clone();
        let data_gen2 = data_dir.clone();
        let gen2_thread = thread::spawn(move || {
            coord_gen2.complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp_gen2,
                    tenant_id: "tenant_relogin".to_string(),
                    actor_id: "owner_relogin".to_string(),
                    principal_summary: "owner@relogin".to_string(),
                    bearer_assertion: "bearer_gen2".to_string(),
                    policy_epoch: 2,
                    control_epoch: 3,
                },
                &data_gen2,
            )
        });

        // Wait until Gen 2 health handshake is actively blocked on server
        relogin_hit_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("gen2 health hit");

        // Trigger same-actor revoke MID-HANDSHAKE -> MUST succeed & lock!
        let mid_revoke = coord_relogin
            .execute_native_revoke(&NativeAuthSheetRequest {
                issuer_fingerprint: fp_relogin.clone(),
                mode: Some("revoke".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: Some(4),
                reason_code: Some("emergency_revoke".to_string()),
            })
            .expect("mid-handshake same-actor revoke MUST succeed");
        assert!(mid_revoke.locked && mid_revoke.pending_revoke_locked);

        // Release blocked health response -> Gen 2 login MUST fail with SESSION_REVOKED_OR_LOCKED!
        let _ = release_health_tx.send(());
        let gen2_res = gen2_thread.join().expect("join gen2");
        assert_eq!(gen2_res.unwrap_err().code, "SESSION_REVOKED_OR_LOCKED");

        // Exit after mid-handshake revoke MUST keep Dirty!
        coord_relogin.handle_app_exit();
        assert_eq!(
            coord_relogin
                .auth_store()
                .inspect_clean_exit_marker(&fp_relogin)
                .expect("marker")
                .0,
            CleanExitInspectStatus::Dirty
        );
        srv_relogin.join().expect("join relogin srv");

        // --- 3. R3-P1-12: Overlapping get_session_state during slow auto-auth boot returns
        //        non-locked loading state without misclassifying current boot Dirty as crash! ---
        let listener_boot = TcpListener::bind(("127.0.0.1", 0)).expect("bind boot");
        let port_boot = listener_boot.local_addr().expect("addr").port();
        let (boot_hit_tx, boot_hit_rx) = mpsc::channel::<()>();
        let (boot_release_tx, boot_release_rx) = mpsc::channel::<()>();
        let srv_boot = thread::spawn(move || {
            for idx in 0..2 {
                if let Ok((mut stream, _)) = listener_boot.accept() {
                    let _ = read_http_request_head(&mut stream);
                    if idx == 1 {
                        let _ = boot_hit_tx.send(());
                        let _ = boot_release_rx.recv_timeout(Duration::from_secs(3));
                    }
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    write_http_and_close(&mut stream, resp.as_bytes());
                }
            }
        });

        let coord_boot = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-boot")));
        let default_fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "desktop-default-local");
        coord_boot
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port_boot),
                "p1tok_r3_boot_0000000000000000000000",
                Some("p1hcsec_r3_boot_111111111111111111111111"),
            )
            .expect("attach boot");
        coord_boot
            .auth_store()
            .keychain()
            .put_bundle(PartitionedCredentialBundle {
                issuer_fingerprint: default_fp.clone(),
                tenant_id: "tenant_boot".to_string(),
                actor_id: "owner_boot".to_string(),
                principal_summary: "owner@boot".to_string(),
                bearer_assertion: "bearer_boot".to_string(),
                policy_epoch: 1,
                control_epoch: 2,
            })
            .expect("put boot bundle");
        coord_boot
            .auth_store()
            .mark_session_active_dirty(&default_fp, 1, 100)
            .expect("dirty 1");
        coord_boot
            .auth_store()
            .mark_clean_exit(&default_fp, 1, 200)
            .expect("clean 1");

        let coord_boot_1 = Arc::clone(&coord_boot);
        let data_boot_1 = data_dir.clone();
        let boot_thread_1 = thread::spawn(move || coord_boot_1.get_session_state(&data_boot_1));

        // Wait until first boot's health probe hits server
        boot_hit_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("boot health hit");

        // Overlapping 2nd get_session_state returns loading view (locked=false, NOT CLEAN_EXIT_MARKER_DIRTY!)
        let overlap_view = coord_boot
            .get_session_state(&data_dir)
            .expect("overlap view");
        assert!(!overlap_view.authenticated);
        assert!(!overlap_view.locked);
        assert_eq!(overlap_view.clean_exit_state, "authenticating");

        // Release first boot's health probe -> completes authenticated=true, locked=false!
        let _ = boot_release_tx.send(());
        let first_boot_view = boot_thread_1
            .join()
            .expect("join boot 1")
            .expect("first boot succeeds");
        assert!(first_boot_view.authenticated && !first_boot_view.locked);
        srv_boot.join().expect("join boot srv");

        // --- 4. P1-09a + P1-D: Debug test auth fixture refuses mismatched/empty/outside-temp/non-fresh dirs! ---
        let default_dir = tmp.path().join("default-app-data-auth");
        let isolated_dir = tmp.path().join("isolated-scenario-auth");
        let coord_default = DesktopSessionCoordinator::new(default_dir.clone());
        assert_eq!(
            coord_default
                .seed_debug_test_auth_session_for_isolated_dir(Path::new(""), Some(&default_dir))
                .unwrap_err()
                .code,
            "TEST_AUTH_FIXTURE_ISOLATED_DIR_MISMATCH"
        );
        assert_eq!(
            coord_default
                .seed_debug_test_auth_session_for_isolated_dir(&isolated_dir, Some(&default_dir))
                .unwrap_err()
                .code,
            "TEST_AUTH_FIXTURE_ISOLATED_DIR_MISMATCH"
        );
        assert!(
            !default_dir.exists(),
            "P1-09a: Default app_data_dir auth directory MUST NOT be created or modified"
        );

        // P1-D: Refuses dir overlapping default_app_data_dir!
        std::fs::create_dir_all(&default_dir).expect("mk default");
        assert_eq!(
            coord_default
                .seed_debug_test_auth_session_for_isolated_dir(&default_dir, Some(&default_dir))
                .unwrap_err()
                .code,
            "TEST_AUTH_FIXTURE_CONFLICTS_APP_DATA_DIR"
        );

        // P1-D: Refuses non-fresh temp dir containing pre-existing Dirty(12) marker WITHOUT mutating bytes!
        let dirty_dir = tmp.path().join("preexisting-dirty-temp");
        let coord_dirty = DesktopSessionCoordinator::new(dirty_dir.clone());
        coord_dirty
            .auth_store()
            .mark_session_active_dirty(&default_fp, 12, 12_000)
            .expect("seed Dirty(12)");
        let marker_path = coord_dirty
            .auth_store()
            .clean_exit_marker_path(&default_fp)
            .expect("marker path");
        let before_bytes = std::fs::read(&marker_path).expect("read Dirty(12)");
        assert_eq!(
            coord_dirty
                .seed_debug_test_auth_session_for_isolated_dir(&dirty_dir, Some(&default_dir))
                .unwrap_err()
                .code,
            "TEST_FIXTURE_STATE_DIR_NOT_FRESH"
        );
        let after_bytes = std::fs::read(&marker_path).expect("read Dirty(12) after");
        assert_eq!(
            before_bytes, after_bytes,
            "P1-D: Pre-existing Dirty(12) marker MUST remain byte-for-byte unchanged!"
        );

        // Positive control: fresh isolated temp dir succeeds!
        let coord_isolated = DesktopSessionCoordinator::new(isolated_dir.clone());
        assert!(coord_isolated
            .seed_debug_test_auth_session_for_isolated_dir(&isolated_dir, Some(&default_dir))
            .expect("seed into explicit fresh isolated dir"));
        assert!(isolated_dir.exists());
    }

    #[test]
    fn test_r4_p1_a_p1_b_p1_c_concurrent_probes_initial_signin_revoke_and_relogin_overlap() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");

        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };
        let err_503_resp = {
            let body = r#"{"ok":false,"code":"DEGRADED"}"#;
            format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- 1. P1-A #1 (Bugbot #5109416173): Same-gen stale 503 finishes AFTER newer 200 -> runtime stays alive! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind p1a1");
            let port = listener.local_addr().expect("addr").port();
            let (slow_hit_tx, slow_hit_rx) = mpsc::channel::<()>();
            let (release_slow_tx, release_slow_rx) = mpsc::channel::<()>();
            let ok_clone = ok_resp.clone();
            let err_clone = err_503_resp.clone();
            let srv = thread::spawn(move || {
                let mut workers = Vec::new();
                // Req 0: ensure_external_started -> 200
                // Req 1: complete_native_sign_in -> 200
                // Req 2: slow probe A (holds, then returns 503 AFTER Req 3 finishes 200!)
                // Req 3: fast probe B -> 200 immediately
                for idx in 0..4 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let ok_w = ok_clone.clone();
                        let err_w = err_clone.clone();
                        if idx == 2 {
                            let hit_tx = slow_hit_tx.clone();
                            let rel_rx = release_slow_rx;
                            workers.push(thread::spawn(move || {
                                let _ = read_http_request_head(&mut stream);
                                let _ = hit_tx.send(());
                                let _ = rel_rx.recv_timeout(Duration::from_secs(3));
                                write_http_and_close(&mut stream, &err_w);
                            }));
                            break;
                        } else {
                            let _ = read_http_request_head(&mut stream);
                            write_http_and_close(&mut stream, &ok_w);
                        }
                    }
                }
                // Accept Req 3 (fast probe B) while Req 2 worker is still holding
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    write_http_and_close(&mut stream, &ok_clone);
                }
                for w in workers {
                    let _ = w.join();
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-p1a1")));
            let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "p1a1");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_p1a1_0000000000000000000000000",
                    Some("p1hcsec_p1a1_1111111111111111111111111"),
                )
                .expect("attach p1a1");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_p1a".to_string(),
                        actor_id: "owner_p1a".to_string(),
                        principal_summary: "owner@p1a".to_string(),
                        bearer_assertion: "bearer_p1a".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in p1a1");

            let c_slow = Arc::clone(&coord);
            let d_slow = data_dir.clone();
            let t_slow = thread::spawn(move || c_slow.get_session_state(&d_slow));
            slow_hit_rx.recv_timeout(Duration::from_secs(2)).expect("slow probe hit");

            // Fast probe B completes 200 BEFORE slow probe A returns 503!
            let fast_view = coord.get_session_state(&data_dir).expect("fast probe 200");
            assert!(fast_view.authenticated && !fast_view.locked);

            // Release slow probe A (503) -> MUST NOT clear healthy runtime!
            let _ = release_slow_tx.send(());
            let _slow_res = t_slow.join().expect("join slow");
            assert!(
                coord.require_authenticated_credentials().is_ok(),
                "P1-A: Stale 503 probe finishing after newer 200 MUST NOT clear healthy runtime"
            );
            srv.join().expect("join p1a1 srv");
        }

        // --- 2. P1-A #2: Cross-gen Gen 1 delayed 503 finishes AFTER Gen 2 re-login completes -> Gen 2 runtime intact! ---
        {
            let listener1 = TcpListener::bind(("127.0.0.1", 0)).expect("bind p1a2-1");
            let port1 = listener1.local_addr().expect("addr").port();
            let (gen1_hit_tx, gen1_hit_rx) = mpsc::channel::<()>();
            let (gen1_rel_tx, gen1_rel_rx) = mpsc::channel::<()>();
            let ok1 = ok_resp.clone();
            let err1 = err_503_resp.clone();
            let srv1 = thread::spawn(move || {
                // Req 0: attach Gen 1; Req 1: sign-in Gen 1; Req 2: Gen 1 get_session_state (delayed 503)
                for idx in 0..3 {
                    if let Ok((mut stream, _)) = listener1.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 2 {
                            let _ = gen1_hit_tx.send(());
                            let _ = gen1_rel_rx.recv_timeout(Duration::from_secs(3));
                            write_http_and_close(&mut stream, &err1);
                        } else {
                            write_http_and_close(&mut stream, &ok1);
                        }
                    }
                }
            });

            let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind p1a2-2");
            let port2 = listener2.local_addr().expect("addr").port();
            let stop_srv2 = Arc::new(AtomicBool::new(false));
            let stop_srv2_c = Arc::clone(&stop_srv2);
            let ok2 = ok_resp.clone();
            let srv2 = thread::spawn(move || {
                let _ = listener2.set_nonblocking(true);
                while !stop_srv2_c.load(Ordering::SeqCst) {
                    if let Ok((mut stream, _)) = listener2.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok2);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-p1a2")));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "p1a2-deploy");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port1),
                    "p1tok_p1a2_gen1_0000000000000000000",
                    Some("p1hcsec_p1a2_gen1_111111111111111111111"),
                )
                .expect("attach gen1");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_p1a2".to_string(),
                        actor_id: "owner_p1a2".to_string(),
                        principal_summary: "owner@p1a2".to_string(),
                        bearer_assertion: "bearer_gen1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in gen1");

            let c_gen1 = Arc::clone(&coord);
            let d_gen1 = data_dir.clone();
            let t_gen1 = thread::spawn(move || c_gen1.get_session_state(&d_gen1));
            gen1_hit_rx.recv_timeout(Duration::from_secs(2)).expect("gen1 probe hit");

            // Attach new runtime instance & complete Gen 2 re-login while Gen 1 probe is blocked!
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port2),
                    "p1tok_p1a2_gen2_0000000000000000000",
                    Some("p1hcsec_p1a2_gen2_111111111111111111111"),
                )
                .expect("attach gen2");
            let gen2_view = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_p1a2".to_string(),
                        actor_id: "owner_p1a2".to_string(),
                        principal_summary: "owner@p1a2".to_string(),
                        bearer_assertion: "bearer_gen2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect("sign in gen2");
            assert!(gen2_view.authenticated && !gen2_view.locked);

            // Release delayed Gen 1 503 -> Gen 2 runtime MUST stay 100% alive!
            let _ = gen1_rel_tx.send(());
            let _ = t_gen1.join().expect("join gen1");
            let (live_creds, live_gen) = coord
                .require_authenticated_credentials()
                .expect("P1-A: Gen 2 runtime MUST survive delayed Gen 1 503");
            assert_eq!(live_creds.api_base_url, format!("http://127.0.0.1:{}", port2));
            assert!(live_gen >= 2);
            stop_srv2.store(true, Ordering::SeqCst);
            srv1.join().expect("join srv1");
            srv2.join().expect("join srv2");
        }

        // --- 3. P1-A #3 + P1-C: Cross-gen Gen 1 delayed 200 finishes DURING Gen 2 re-login handshake ->
        //        Gen 1 call returns authenticating (NEVER Gen 1 authenticated=true), AND direct
        //        overlapping get_session_state returns authenticating (NEVER CLEAN_EXIT_MARKER_DIRTY)! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind p1a3");
            let port = listener.local_addr().expect("addr").port();
            let (gen1_probe_hit_tx, gen1_probe_hit_rx) = mpsc::channel::<()>();
            let (gen1_probe_rel_tx, gen1_probe_rel_rx) = mpsc::channel::<()>();
            let (gen2_hs_hit_tx, gen2_hs_hit_rx) = mpsc::channel::<()>();
            let (gen2_hs_rel_tx, gen2_hs_rel_rx) = mpsc::channel::<()>();
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                let mut workers = Vec::new();
                // Req 0: attach; Req 1: sign-in Gen 1
                for _ in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok_c);
                    }
                }
                // Req 2: Gen 1 get_session_state (delayed 200)
                if let Ok((mut stream, _)) = listener.accept() {
                    let ok_w = ok_c.clone();
                    workers.push(thread::spawn(move || {
                        let _ = read_http_request_head(&mut stream);
                        let _ = gen1_probe_hit_tx.send(());
                        let _ = gen1_probe_rel_rx.recv_timeout(Duration::from_secs(3));
                        write_http_and_close(&mut stream, &ok_w);
                    }));
                }
                // Req 3: Gen 2 complete_native_sign_in handshake (held open)
                if let Ok((mut stream, _)) = listener.accept() {
                    let ok_w = ok_c.clone();
                    workers.push(thread::spawn(move || {
                        let _ = read_http_request_head(&mut stream);
                        let _ = gen2_hs_hit_tx.send(());
                        let _ = gen2_hs_rel_rx.recv_timeout(Duration::from_secs(3));
                        write_http_and_close(&mut stream, &ok_w);
                    }));
                }
                for w in workers {
                    let _ = w.join();
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-p1a3")));
            let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "p1a3");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_p1a3_000000000000000000000000",
                    Some("p1hcsec_p1a3_111111111111111111111111"),
                )
                .expect("attach p1a3");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_p1a3".to_string(),
                        actor_id: "owner_p1a3".to_string(),
                        principal_summary: "owner@p1a3".to_string(),
                        bearer_assertion: "bearer_g1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in g1");

            // Start Gen 1 get_session_state and pause its probe
            let c1 = Arc::clone(&coord);
            let d1 = data_dir.clone();
            let t_gen1_probe = thread::spawn(move || c1.get_session_state(&d1));
            gen1_probe_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("gen1 probe hit");

            // Start Gen 2 interactive re-login (writes Dirty & pauses on health probe)
            let c2 = Arc::clone(&coord);
            let d2 = data_dir.clone();
            let fp2 = fp.clone();
            let t_gen2_login = thread::spawn(move || {
                c2.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp2,
                        tenant_id: "tenant_p1a3".to_string(),
                        actor_id: "owner_p1a3".to_string(),
                        principal_summary: "owner@p1a3".to_string(),
                        bearer_assertion: "bearer_g2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &d2,
                )
            });
            gen2_hs_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("gen2 hs hit");

            // P1-C: Direct overlapping get_session_state during Gen 2 re-login returns authenticating (locked=false)!
            let overlap_relogin = coord
                .get_session_state(&data_dir)
                .expect("P1-C overlap relogin");
            assert!(!overlap_relogin.authenticated);
            assert!(!overlap_relogin.locked);
            assert_eq!(overlap_relogin.clean_exit_state, "authenticating");

            // P1-A #3: Release delayed Gen 1 200 WHILE Gen 2 handshake is still in flight ->
            // MUST return authenticating (authenticated=false), NEVER stale Gen 1 authenticated=true!
            let _ = gen1_probe_rel_tx.send(());
            let late_gen1_view = t_gen1_probe
                .join()
                .expect("join gen1 probe")
                .expect("late gen1 returns authoritative authenticating view");
            assert!(
                !late_gen1_view.authenticated && !late_gen1_view.locked,
                "P1-A: Delayed Gen 1 200 probe MUST NOT return authenticated=true during Gen 2 handshake"
            );
            assert_eq!(late_gen1_view.clean_exit_state, "authenticating");

            // Release Gen 2 handshake -> Gen 2 succeeds cleanly!
            let _ = gen2_hs_rel_tx.send(());
            let gen2_final = t_gen2_login
                .join()
                .expect("join gen2 login")
                .expect("gen2 succeeds");
            assert!(gen2_final.authenticated && !gen2_final.locked);
            srv.join().expect("join p1a3 srv");
        }

        // --- 4. P1-B: Initial unauthenticated sign-in paused mid-handshake MUST REJECT revoke with UNAUTHENTICATED! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind p1b");
            let port = listener.local_addr().expect("addr").port();
            let (hs_hit_tx, hs_hit_rx) = mpsc::channel::<()>();
            let (hs_rel_tx, hs_rel_rx) = mpsc::channel::<()>();
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                // Req 0: ensure_external_started; Req 1: initial complete_native_sign_in (paused)
                for idx in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 1 {
                            let _ = hs_hit_tx.send(());
                            let _ = hs_rel_rx.recv_timeout(Duration::from_secs(3));
                        }
                        write_http_and_close(&mut stream, &ok_c);
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-p1b")));
            let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "p1b-init");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_p1b_init_0000000000000000000",
                    Some("p1hcsec_p1b_init_11111111111111111111"),
                )
                .expect("attach p1b");

            let c_init = Arc::clone(&coord);
            let d_init = data_dir.clone();
            let fp_init = fp.clone();
            let t_init = thread::spawn(move || {
                c_init.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_init,
                        tenant_id: "tenant_init".to_string(),
                        actor_id: "owner_init".to_string(),
                        principal_summary: "owner@init".to_string(),
                        bearer_assertion: "bearer_init".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &d_init,
                )
            });

            hs_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("initial sign-in handshake hit");

            // P1-B: Revoke during INITIAL unauthenticated sign-in MUST fail with UNAUTHENTICATED, 0 lock, 0 wipe!
            let rev_err = coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp.clone(),
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: Some(2),
                    reason_code: Some("emergency_revoke".to_string()),
                })
                .unwrap_err();
            assert_eq!(rev_err.code, "UNAUTHENTICATED");
            assert!(coord
                .auth_store()
                .inspect_pending_revoke_lock(&fp)
                .expect("no lock")
                .is_none());

            // Release 200 -> initial sign-in completes successfully!
            let _ = hs_rel_tx.send(());
            let signed_in = t_init
                .join()
                .expect("join initial sign-in")
                .expect("initial sign-in MUST succeed after rejected revoke");
            assert!(signed_in.authenticated && !signed_in.locked);
            srv.join().expect("join p1b srv");
        }
    }

    #[test]
    fn test_e_r5_01_same_url_relogin_stale_503_and_handshake_stale_probe_retry() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };
        let err_503_resp = {
            let body = r#"{"ok":false,"code":"DEGRADED"}"#;
            format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- A. Bugbot #5109642343: Same-URL Gen 2 re-login while Gen 1 probe is in flight.
        //        Gen 1 returns 503 FIRST, Gen 2 returns 200 SECOND -> Gen 1 MUST NOT clear
        //        `inner.active` or bump `runtime_instance_id`, and Gen 2 finishes authenticated! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind e_r5_01a");
            let port = listener.local_addr().expect("addr").port();
            let (gen1_hit_tx, gen1_hit_rx) = mpsc::channel::<()>();
            let (gen1_rel_tx, gen1_rel_rx) = mpsc::channel::<()>();
            let (gen2_hit_tx, gen2_hit_rx) = mpsc::channel::<()>();
            let (gen2_rel_tx, gen2_rel_rx) = mpsc::channel::<()>();
            let ok_c = ok_resp.clone();
            let err_c = err_503_resp.clone();
            let srv = thread::spawn(move || {
                let mut workers = Vec::new();
                // Req 0: attach, Req 1: Gen 1 sign-in
                for _ in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok_c);
                    }
                }
                // Req 2: Gen 1 get_session_state (held, returns 503 FIRST!)
                if let Ok((mut stream, _)) = listener.accept() {
                    let err_w = err_c.clone();
                    workers.push(thread::spawn(move || {
                        let _ = read_http_request_head(&mut stream);
                        let _ = gen1_hit_tx.send(());
                        let _ = gen1_rel_rx.recv_timeout(Duration::from_secs(3));
                        write_http_and_close(&mut stream, &err_w);
                    }));
                }
                // Req 3: Gen 2 same-URL sign-in handshake (held, returns 200 SECOND!)
                if let Ok((mut stream, _)) = listener.accept() {
                    let ok_w = ok_c.clone();
                    workers.push(thread::spawn(move || {
                        let _ = read_http_request_head(&mut stream);
                        let _ = gen2_hit_tx.send(());
                        let _ = gen2_rel_rx.recv_timeout(Duration::from_secs(3));
                        write_http_and_close(&mut stream, &ok_w);
                    }));
                }
                for w in workers {
                    let _ = w.join();
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r501a")));
            let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "r501a");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_r501a_00000000000000000000000",
                    Some("p1hcsec_r501a_111111111111111111111111"),
                )
                .expect("attach r501a");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r501a".to_string(),
                        actor_id: "owner_r501a".to_string(),
                        principal_summary: "owner@r501a".to_string(),
                        bearer_assertion: "bearer_g1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("gen1 sign-in");

            // Start Gen 1 probe (paused)
            let c1 = Arc::clone(&coord);
            let d1 = data_dir.clone();
            let t_gen1 = thread::spawn(move || c1.get_session_state(&d1));
            gen1_hit_rx.recv_timeout(Duration::from_secs(2)).expect("gen1 hit");

            // Start Gen 2 same-URL re-login (NO new attach -> same runtime_instance_id!)
            let c2 = Arc::clone(&coord);
            let d2 = data_dir.clone();
            let fp2 = fp.clone();
            let t_gen2 = thread::spawn(move || {
                c2.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp2,
                        tenant_id: "tenant_r501a".to_string(),
                        actor_id: "owner_r501a".to_string(),
                        principal_summary: "owner@r501a".to_string(),
                        bearer_assertion: "bearer_g2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &d2,
                )
            });
            gen2_hit_rx.recv_timeout(Duration::from_secs(2)).expect("gen2 hit");

            // Release Gen 1 stale 503 FIRST!
            let _ = gen1_rel_tx.send(());
            let gen1_view = t_gen1
                .join()
                .expect("join gen1")
                .expect("gen1 stale 503 resolves to authoritative authenticating view");
            assert!(!gen1_view.authenticated && !gen1_view.locked);
            assert_eq!(gen1_view.clean_exit_state, "authenticating");
            assert!(
                coord.runtime().active_credentials(None).is_ok(),
                "R5-01: Stale Gen 1 503 MUST NOT clear inner.active"
            );

            // Release Gen 2 200 SECOND -> Gen 2 succeeds cleanly without STALE_RUNTIME_PROBE mis-lock!
            let _ = gen2_rel_tx.send(());
            let gen2_view = t_gen2
                .join()
                .expect("join gen2")
                .expect("R5-01: Same-URL Gen 2 re-login MUST succeed");
            assert!(gen2_view.authenticated && !gen2_view.locked);
            assert!(coord.require_authenticated_credentials().is_ok());
            srv.join().expect("join srv r501a");
        }

        // --- B. Handshake encountering concurrent STALE_RUNTIME_PROBE converges via bounded retry (<=3)
        //        instead of mis-locking, AND a superseded auto-auth failure NEVER locks newer Gen 3! ---
        {
            let listener1 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r501b-1");
            let port1 = listener1.local_addr().expect("addr").port();
            let (p1_hit_tx, p1_hit_rx) = mpsc::channel::<()>();
            let (p1_rel_tx, p1_rel_rx) = mpsc::channel::<()>();
            let ok1 = ok_resp.clone();
            let srv1 = thread::spawn(move || {
                for idx in 0..2 {
                    if let Ok((mut stream, _)) = listener1.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 1 {
                            let _ = p1_hit_tx.send(());
                            let _ = p1_rel_rx.recv_timeout(Duration::from_secs(3));
                        }
                        write_http_and_close(&mut stream, &ok1);
                    }
                }
            });

            let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r501b-2");
            let port2 = listener2.local_addr().expect("addr").port();
            let stop2 = Arc::new(AtomicBool::new(false));
            let stop2_c = Arc::clone(&stop2);
            let ok2 = ok_resp.clone();
            let srv2 = thread::spawn(move || {
                let _ = listener2.set_nonblocking(true);
                while !stop2_c.load(Ordering::SeqCst) {
                    if let Ok((mut stream, _)) = listener2.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok2);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r501b")));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "r501b");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port1),
                    "p1tok_r501b_1_00000000000000000000",
                    Some("p1hcsec_r501b_1_111111111111111111111"),
                )
                .expect("attach port1");

            let c_hs = Arc::clone(&coord);
            let d_hs = data_dir.clone();
            let fp_hs = fp.clone();
            let t_hs = thread::spawn(move || {
                c_hs.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_hs,
                        tenant_id: "tenant_r501b".to_string(),
                        actor_id: "owner_r501b".to_string(),
                        principal_summary: "owner@r501b".to_string(),
                        bearer_assertion: "bearer_r501b".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &d_hs,
                )
            });
            p1_hit_rx.recv_timeout(Duration::from_secs(2)).expect("hs hit port1");

            // Swap runtime to port2 mid-handshake -> bumps runtime_instance_id so attempt 0 gets STALE_RUNTIME_PROBE!
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port2),
                    "p1tok_r501b_2_00000000000000000000",
                    Some("p1hcsec_r501b_2_222222222222222222222"),
                )
                .expect("swap runtime to port2");

            // Release port1 -> bounded retry converges on port2 without locking!
            let _ = p1_rel_tx.send(());
            let hs_view = t_hs
                .join()
                .expect("join hs")
                .expect("R5-01: bounded retry must converge STALE_RUNTIME_PROBE onto port2");
            assert!(hs_view.authenticated && !hs_view.locked);
            assert_eq!(
                hs_view.api_base_url.as_deref(),
                Some(format!("http://127.0.0.1:{}", port2).as_str())
            );
            stop2.store(true, Ordering::SeqCst);
            srv1.join().expect("join srv1");
            srv2.join().expect("join srv2");
        }

        // --- C. Superseded auto-auth Gen 2 probe failing with 503 MUST NOT lock healthy Gen 3! ---
        {
            let listener1 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r501c-1");
            let port1 = listener1.local_addr().expect("addr").port();
            let (boot_hit_tx, boot_hit_rx) = mpsc::channel::<()>();
            let (boot_rel_tx, boot_rel_rx) = mpsc::channel::<()>();
            let ok1 = ok_resp.clone();
            let err1 = err_503_resp.clone();
            let srv1 = thread::spawn(move || {
                for idx in 0..2 {
                    if let Ok((mut stream, _)) = listener1.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 1 {
                            let _ = boot_hit_tx.send(());
                            let _ = boot_rel_rx.recv_timeout(Duration::from_secs(3));
                            write_http_and_close(&mut stream, &err1);
                        } else {
                            write_http_and_close(&mut stream, &ok1);
                        }
                    }
                }
            });

            let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r501c-2");
            let port2 = listener2.local_addr().expect("addr").port();
            let stop2 = Arc::new(AtomicBool::new(false));
            let stop2_c = Arc::clone(&stop2);
            let ok2 = ok_resp.clone();
            let srv2 = thread::spawn(move || {
                let _ = listener2.set_nonblocking(true);
                while !stop2_c.load(Ordering::SeqCst) {
                    if let Ok((mut stream, _)) = listener2.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok2);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r501c")));
            let default_fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "desktop-default-local");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port1),
                    "p1tok_r501c_1_00000000000000000000",
                    Some("p1hcsec_r501c_1_111111111111111111111"),
                )
                .expect("attach port1");
            coord
                .auth_store()
                .keychain()
                .put_bundle(PartitionedCredentialBundle {
                    issuer_fingerprint: default_fp.clone(),
                    tenant_id: "tenant_boot".to_string(),
                    actor_id: "owner_boot".to_string(),
                    principal_summary: "owner@boot".to_string(),
                    bearer_assertion: "bearer_boot".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                })
                .expect("put bundle");
            coord
                .auth_store()
                .mark_session_active_dirty(&default_fp, 1, 100)
                .expect("dirty");
            coord
                .auth_store()
                .mark_clean_exit(&default_fp, 1, 200)
                .expect("clean");

            // Start auto-auth Gen 2 (pauses on port1)
            let c_boot = Arc::clone(&coord);
            let d_boot = data_dir.clone();
            let t_boot = thread::spawn(move || c_boot.get_session_state(&d_boot));
            boot_hit_rx.recv_timeout(Duration::from_secs(2)).expect("boot hit");

            // Supersede with healthy Gen 3 sign-in on port2!
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port2),
                    "p1tok_r501c_2_00000000000000000000",
                    Some("p1hcsec_r501c_2_222222222222222222222"),
                )
                .expect("attach port2");
            let gen3 = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: default_fp,
                        tenant_id: "tenant_boot".to_string(),
                        actor_id: "owner_boot".to_string(),
                        principal_summary: "owner@boot".to_string(),
                        bearer_assertion: "bearer_gen3".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect("gen3 sign-in succeeds");
            assert!(gen3.authenticated && !gen3.locked);

            // Release superseded Gen 2 auto-auth (503) -> MUST NOT lock Gen 3 or kill port2!
            let _ = boot_rel_tx.send(());
            let _ = t_boot.join().expect("join superseded auto-auth");
            let (live_creds, live_gen) = coord
                .require_authenticated_credentials()
                .expect("R5-01: superseded auto-auth failure MUST NOT lock or kill Gen 3");
            assert_eq!(live_creds.api_base_url, format!("http://127.0.0.1:{}", port2));
            assert!(live_gen >= 3);
            let live_view = coord.get_session_state(&data_dir).expect("live gen3 view");
            assert!(live_view.authenticated && !live_view.locked);
            stop2.store(true, Ordering::SeqCst);
            srv1.join().expect("join srv1");
            srv2.join().expect("join srv2");
        }

        // --- D. Gemini R1 P1-01: Cross-lock stale generation 1 probe after begin_session_handshake(2)
        //        targeting a 503 endpoint MUST immediately return STALE_RUNTIME_PROBE without clearing
        //        `inner.active` or bumping `runtime_instance_id`! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r501d");
            let port = listener.local_addr().expect("addr").port();
            let ok_c = ok_resp.clone();
            let err_c = err_503_resp.clone();
            let srv = thread::spawn(move || {
                // Req 0: attach -> 200; Req 1: Gen 2 valid probe -> 200 (stale Gen 1 must NOT even reach server!)
                for idx in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 0 {
                            write_http_and_close(&mut stream, &ok_c);
                        } else {
                            write_http_and_close(&mut stream, &ok_c);
                        }
                    }
                }
                let _ = err_c;
            });

            // Also verify against a dedicated 503 endpoint directly attached before handshake(2)
            let listener_503 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r501d-503");
            let port_503 = listener_503.local_addr().expect("addr").port();
            let ok_c2 = ok_resp.clone();
            let err_c2 = err_503_resp.clone();
            let srv_503 = thread::spawn(move || {
                // Req 0: initial attach -> 200; Req 1 (if ever hit by stale gen 1): 503!
                for idx in 0..2 {
                    if let Ok((mut stream, _)) = listener_503.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 0 {
                            write_http_and_close(&mut stream, &ok_c2);
                        } else {
                            write_http_and_close(&mut stream, &err_c2);
                        }
                    }
                }
            });

            let coord = DesktopSessionCoordinator::new(tmp.path().join("auth-r501d"));
            let url_503 = format!("http://127.0.0.1:{}", port_503);
            coord
                .runtime()
                .ensure_external_started(
                    &url_503,
                    "p1tok_r501d_503_0000000000000000000",
                    Some("p1hcsec_r501d_503_111111111111111111"),
                )
                .expect("attach 503 endpoint");

            coord.runtime().begin_session_handshake(2);
            let stale_err = coord
                .runtime()
                .ensure_started_with_auth_summary(&data_dir, None, true, 1)
                .expect_err("R1 P1-01: stale generation 1 probe after begin_session_handshake(2) must fail closed");
            assert_eq!(stale_err.code, "STALE_RUNTIME_PROBE");
            assert_eq!(
                coord.runtime().active_credentials(None).expect("inner.active must remain intact").api_base_url,
                url_503
            );

            // Now swap to healthy port and verify Gen 2 probe succeeds cleanly
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_r501d_ok_00000000000000000000",
                    Some("p1hcsec_r501d_ok_2222222222222222222"),
                )
                .expect("attach healthy port");
            let gen2_ok = coord
                .runtime()
                .ensure_started_with_auth_summary(&data_dir, None, true, 2)
                .expect("Gen 2 probe must succeed");
            assert!(gen2_ok.runtime_connected);

            let _ = TcpStream::connect(("127.0.0.1", port_503));
            srv.join().expect("join srv r501d");
            srv_503.join().expect("join srv_503 r501d");
        }
    }

    #[test]
    fn test_e_r5_02_get_session_state_reprobe_and_stale_retry_race_never_leaks_auth_or_stale_code() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- A. Bugbot #5109642334 Branch 1: Newer-gen secondary re-probe paused while
        //        concurrent `execute_native_revoke` runs -> MUST return locked=true (NEVER authenticated=true)! ---
        {
            let listener1 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r502a-1");
            let port1 = listener1.local_addr().expect("addr").port();
            let (p1_hit_tx, p1_hit_rx) = mpsc::channel::<()>();
            let (p1_rel_tx, p1_rel_rx) = mpsc::channel::<()>();
            let ok1 = ok_resp.clone();
            let srv1 = thread::spawn(move || {
                // Req 0: attach, Req 1: Gen 1 sign-in, Req 2: Gen 1 get_session_state (held)
                for idx in 0..3 {
                    if let Ok((mut stream, _)) = listener1.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 2 {
                            let _ = p1_hit_tx.send(());
                            let _ = p1_rel_rx.recv_timeout(Duration::from_secs(3));
                        }
                        write_http_and_close(&mut stream, &ok1);
                    }
                }
            });

            let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r502a-2");
            let port2 = listener2.local_addr().expect("addr").port();
            let (p2_hit_tx, p2_hit_rx) = mpsc::channel::<()>();
            let (p2_rel_tx, p2_rel_rx) = mpsc::channel::<()>();
            let ok2 = ok_resp.clone();
            let srv2 = thread::spawn(move || {
                // Req 0: attach port2, Req 1: Gen 2 sign-in, Req 2: Thread A secondary re-probe (held!)
                for idx in 0..3 {
                    if let Ok((mut stream, _)) = listener2.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 2 {
                            let _ = p2_hit_tx.send(());
                            let _ = p2_rel_rx.recv_timeout(Duration::from_secs(3));
                        }
                        write_http_and_close(&mut stream, &ok2);
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r502a")));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "r502a");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port1),
                    "p1tok_r502a_1_00000000000000000000",
                    Some("p1hcsec_r502a_1_111111111111111111111"),
                )
                .expect("attach 1");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r502a".to_string(),
                        actor_id: "owner_r502a".to_string(),
                        principal_summary: "owner@r502a".to_string(),
                        bearer_assertion: "bearer_g1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign-in g1");

            // Thread A starts get_session_state on Gen 1 (pauses on port1)
            let c_a = Arc::clone(&coord);
            let d_a = data_dir.clone();
            let t_a = thread::spawn(move || c_a.get_session_state(&d_a));
            p1_hit_rx.recv_timeout(Duration::from_secs(2)).expect("hit 1");

            // Gen 2 completes on port2 while Thread A is paused!
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port2),
                    "p1tok_r502a_2_00000000000000000000",
                    Some("p1hcsec_r502a_2_222222222222222222222"),
                )
                .expect("attach 2");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r502a".to_string(),
                        actor_id: "owner_r502a".to_string(),
                        principal_summary: "owner@r502a".to_string(),
                        bearer_assertion: "bearer_g2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect("sign-in g2");

            // Release probe 1 -> Thread A loops and enters secondary re-probe on port2 (pauses!)
            let _ = p1_rel_tx.send(());
            p2_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("secondary re-probe hit port2");

            // Fire native revoke WHILE secondary re-probe is in flight!
            let rev = coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp,
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: Some(3),
                    reason_code: Some("emergency_revoke".to_string()),
                })
                .expect("revoke during secondary re-probe");
            assert!(rev.locked && rev.pending_revoke_locked);

            // Release secondary re-probe 200 -> Thread A MUST return locked=true, authenticated=false!
            let _ = p2_rel_tx.send(());
            let view_a = t_a
                .join()
                .expect("join A")
                .expect("R5-02: re-probe after revoke returns authoritative locked view");
            assert!(
                !view_a.authenticated && view_a.locked,
                "R5-02 violation: secondary re-probe leaked stale authenticated=true after revoke"
            );
            srv1.join().expect("join srv1");
            srv2.join().expect("join srv2");
        }

        // --- B. Bugbot #5109642334 Branch 2: STALE_RUNTIME_PROBE retry paused while
        //        concurrent Gen 2 re-login begins -> MUST return authenticating (NEVER stale authenticated=true
        //        and NEVER leak STALE_RUNTIME_PROBE)! ---
        {
            let listener1 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r502b-1");
            let port1 = listener1.local_addr().expect("addr").port();
            let (p1_hit_tx, p1_hit_rx) = mpsc::channel::<()>();
            let (p1_rel_tx, p1_rel_rx) = mpsc::channel::<()>();
            let ok1 = ok_resp.clone();
            let srv1 = thread::spawn(move || {
                for idx in 0..3 {
                    if let Ok((mut stream, _)) = listener1.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 2 {
                            let _ = p1_hit_tx.send(());
                            let _ = p1_rel_rx.recv_timeout(Duration::from_secs(3));
                        }
                        write_http_and_close(&mut stream, &ok1);
                    }
                }
            });

            let listener2 = TcpListener::bind(("127.0.0.1", 0)).expect("bind r502b-2");
            let port2 = listener2.local_addr().expect("addr").port();
            let (retry_hit_tx, retry_hit_rx) = mpsc::channel::<()>();
            let (retry_rel_tx, retry_rel_rx) = mpsc::channel::<()>();
            let (gen2_hit_tx, gen2_hit_rx) = mpsc::channel::<()>();
            let (gen2_rel_tx, gen2_rel_rx) = mpsc::channel::<()>();
            let ok2 = ok_resp.clone();
            let srv2 = thread::spawn(move || {
                let mut workers = Vec::new();
                // Req 0: attach port2
                if let Ok((mut stream, _)) = listener2.accept() {
                    let _ = read_http_request_head(&mut stream);
                    write_http_and_close(&mut stream, &ok2);
                }
                // Req 1: Thread A STALE_RUNTIME_PROBE retry (held!)
                if let Ok((mut stream, _)) = listener2.accept() {
                    let ok_w = ok2.clone();
                    workers.push(thread::spawn(move || {
                        let _ = read_http_request_head(&mut stream);
                        let _ = retry_hit_tx.send(());
                        let _ = retry_rel_rx.recv_timeout(Duration::from_secs(3));
                        write_http_and_close(&mut stream, &ok_w);
                    }));
                }
                // Req 2: Gen 2 sign-in handshake (held!)
                if let Ok((mut stream, _)) = listener2.accept() {
                    let ok_w = ok2.clone();
                    workers.push(thread::spawn(move || {
                        let _ = read_http_request_head(&mut stream);
                        let _ = gen2_hit_tx.send(());
                        let _ = gen2_rel_rx.recv_timeout(Duration::from_secs(3));
                        write_http_and_close(&mut stream, &ok_w);
                    }));
                }
                for w in workers {
                    let _ = w.join();
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r502b")));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "r502b");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port1),
                    "p1tok_r502b_1_00000000000000000000",
                    Some("p1hcsec_r502b_1_111111111111111111111"),
                )
                .expect("attach 1");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r502b".to_string(),
                        actor_id: "owner_r502b".to_string(),
                        principal_summary: "owner@r502b".to_string(),
                        bearer_assertion: "bearer_g1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign-in g1");

            // Start Thread A get_session_state on Gen 1
            let c_a = Arc::clone(&coord);
            let d_a = data_dir.clone();
            let t_a = thread::spawn(move || c_a.get_session_state(&d_a));
            p1_hit_rx.recv_timeout(Duration::from_secs(2)).expect("hit 1");

            // Swap runtime to port2 (same Gen 1 -> causes STALE_RUNTIME_PROBE!)
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port2),
                    "p1tok_r502b_2_00000000000000000000",
                    Some("p1hcsec_r502b_2_222222222222222222222"),
                )
                .expect("swap port2");

            // Release probe 1 -> Thread A gets STALE_RUNTIME_PROBE and retries on port2 (pauses!)
            let _ = p1_rel_tx.send(());
            retry_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("retry hit port2");

            // Start Gen 2 sign-in while retry probe is in flight!
            let c_g2 = Arc::clone(&coord);
            let d_g2 = data_dir.clone();
            let fp_g2 = fp.clone();
            let t_g2 = thread::spawn(move || {
                c_g2.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_g2,
                        tenant_id: "tenant_r502b".to_string(),
                        actor_id: "owner_r502b".to_string(),
                        principal_summary: "owner@r502b".to_string(),
                        bearer_assertion: "bearer_g2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &d_g2,
                )
            });
            gen2_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("gen2 hit port2");

            // Release Thread A's retry probe -> MUST return authenticating (NEVER authenticated=true or STALE_RUNTIME_PROBE)!
            let _ = retry_rel_tx.send(());
            let view_a = t_a
                .join()
                .expect("join A")
                .expect("R5-02: retry during re-login returns authenticating view");
            assert!(!view_a.authenticated && !view_a.locked);
            assert_eq!(view_a.clean_exit_state, "authenticating");

            // Release Gen 2 -> succeeds cleanly
            let _ = gen2_rel_tx.send(());
            let view_g2 = t_g2.join().expect("join g2").expect("gen2 succeeds");
            assert!(view_g2.authenticated && !view_g2.locked);
            srv1.join().expect("join srv1");
            srv2.join().expect("join srv2");
        }

        // --- C. Exhausting all 4 STALE_RUNTIME_PROBE attempts NEVER leaks internal error code! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r502c");
            let port = listener.local_addr().expect("addr").port();
            let (probe_hit_tx, probe_hit_rx) = mpsc::channel::<()>();
            let (probe_rel_tx, probe_rel_rx) = mpsc::channel::<()>();
            let ok_c = ok_resp.clone();
            let stop_c = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop_c);
            let srv = thread::spawn(move || {
                let mut idx = 0usize;
                let _ = listener.set_nonblocking(true);
                while !stop_flag.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = read_http_request_head(&mut stream);
                            // Req 0: initial attach, Req 1: sign-in; even requests after that (2,4,6,8) are the 4 paused probes,
                            // odd requests (3,5,7,9) are the concurrent re-attaches that bump runtime_instance_id!
                            if idx >= 2 && idx % 2 == 0 && idx < 2 + MAX_SESSION_STATE_PROBE_ATTEMPTS * 2 {
                                let _ = probe_hit_tx.send(());
                                // Accept the concurrent re-attach while holding this probe open!
                                loop {
                                    if let Ok((mut s2, _)) = listener.accept() {
                                        let _ = read_http_request_head(&mut s2);
                                        write_http_and_close(&mut s2, &ok_c);
                                        idx += 1;
                                        break;
                                    }
                                    thread::sleep(Duration::from_millis(5));
                                }
                                let _ = probe_rel_rx.recv_timeout(Duration::from_secs(3));
                            }
                            write_http_and_close(&mut stream, &ok_c);
                            idx += 1;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r502c")));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "r502c");
            let url = format!("http://127.0.0.1:{}", port);
            coord
                .runtime()
                .ensure_external_started(
                    &url,
                    "p1tok_r502c_00000000000000000000000",
                    Some("p1hcsec_r502c_111111111111111111111111"),
                )
                .expect("attach");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_r502c".to_string(),
                        actor_id: "owner_r502c".to_string(),
                        principal_summary: "owner@r502c".to_string(),
                        bearer_assertion: "bearer_r502c".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in");

            let c_loop = Arc::clone(&coord);
            let d_loop = data_dir.clone();
            let t_loop = thread::spawn(move || c_loop.get_session_state(&d_loop));

            for _ in 0..MAX_SESSION_STATE_PROBE_ATTEMPTS {
                probe_hit_rx
                    .recv_timeout(Duration::from_secs(2))
                    .expect("probe attempt hit");
                coord
                    .runtime()
                    .ensure_external_started(
                        &url,
                        "p1tok_r502c_00000000000000000000000",
                        Some("p1hcsec_r502c_111111111111111111111111"),
                    )
                    .expect("bump instance_id mid-probe");
                let _ = probe_rel_tx.send(());
            }

            let exhausted = t_loop
                .join()
                .expect("join bounded loop")
                .expect("R5-02: exhausting STALE_RUNTIME_PROBE MUST NOT leak internal error code");
            assert!(!exhausted.authenticated && !exhausted.locked);
            assert_eq!(exhausted.clean_exit_state, "authenticating");

            stop_c.store(true, Ordering::SeqCst);
            srv.join().expect("join srv r502c");
        }
    }

    #[test]
    fn test_e_r5_04_handle_app_exit_blocks_in_flight_attach_and_signin_200_and_only_authenticated_exit_writes_clean()
    {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- A. In-flight external attach + handle_app_exit() -> late 200 cannot revive inner.active ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r504a");
            let port = listener.local_addr().expect("addr").port();
            let (hit_tx, hit_rx) = mpsc::channel::<()>();
            let (rel_tx, rel_rx) = mpsc::channel::<()>();
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    let _ = hit_tx.send(());
                    let _ = rel_rx.recv_timeout(Duration::from_secs(3));
                    write_http_and_close(&mut stream, &ok_c);
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r504a")));
            let rt = Arc::clone(coord.runtime());
            let url = format!("http://127.0.0.1:{}", port);
            let t_attach = thread::spawn(move || {
                rt.ensure_external_started(
                    &url,
                    "p1tok_r504a_00000000000000000000000",
                    Some("p1hcsec_r504a_111111111111111111111111"),
                )
            });
            hit_rx.recv_timeout(Duration::from_secs(2)).expect("attach hit");

            coord.handle_app_exit();
            let _ = rel_tx.send(());

            let err = t_attach
                .join()
                .expect("join attach")
                .expect_err("R5-03: late 200 after handle_app_exit MUST NOT publish runtime");
            assert_eq!(err.code, "SESSION_REVOKED_OR_LOCKED");
            assert_eq!(
                coord.runtime().active_credentials(None).unwrap_err().code,
                "SESSION_REVOKED_OR_LOCKED"
            );
            let locked_view = coord.get_session_state(&data_dir).expect("post-exit view");
            assert!(locked_view.locked && !locked_view.authenticated);
            assert_eq!(locked_view.lock_reason.as_deref(), Some("APP_EXITING"));
            srv.join().expect("join srv r504a");
        }

        // --- B. In-flight complete_native_sign_in + handle_app_exit() -> late 200 cannot flip
        //        authenticated=true or revive runtime, and marker stays Dirty (NOT Clean)! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r504b");
            let port = listener.local_addr().expect("addr").port();
            let (hit_tx, hit_rx) = mpsc::channel::<()>();
            let (rel_tx, rel_rx) = mpsc::channel::<()>();
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                for idx in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        if idx == 1 {
                            let _ = hit_tx.send(());
                            let _ = rel_rx.recv_timeout(Duration::from_secs(3));
                        }
                        write_http_and_close(&mut stream, &ok_c);
                    }
                }
            });

            let coord = Arc::new(DesktopSessionCoordinator::new(tmp.path().join("auth-r504b")));
            let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "r504b");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_r504b_00000000000000000000000",
                    Some("p1hcsec_r504b_111111111111111111111111"),
                )
                .expect("attach");

            let c_in = Arc::clone(&coord);
            let d_in = data_dir.clone();
            let fp_in = fp.clone();
            let t_in = thread::spawn(move || {
                c_in.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_in,
                        tenant_id: "tenant_r504b".to_string(),
                        actor_id: "owner_r504b".to_string(),
                        principal_summary: "owner@r504b".to_string(),
                        bearer_assertion: "bearer_r504b".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &d_in,
                )
            });
            hit_rx.recv_timeout(Duration::from_secs(2)).expect("signin hit");

            coord.handle_app_exit();
            let _ = rel_tx.send(());

            let err = t_in
                .join()
                .expect("join signin")
                .expect_err("R5-03: late 200 after handle_app_exit MUST NOT authenticate");
            assert_eq!(err.code, "SESSION_REVOKED_OR_LOCKED");
            assert!(coord.require_authenticated_session().is_err());
            assert_eq!(
                coord.runtime().active_credentials(None).unwrap_err().code,
                "SESSION_REVOKED_OR_LOCKED"
            );
            assert_eq!(
                coord
                    .auth_store()
                    .inspect_clean_exit_marker(&fp)
                    .expect("marker")
                    .0,
                CleanExitInspectStatus::Dirty,
                "Unauthenticated in-flight sign-in exit MUST keep marker Dirty"
            );
            // Post-exit sign-in attempt must also fail closed with APP_EXITING
            let post_exit_err = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_r504b".to_string(),
                        actor_id: "owner_r504b".to_string(),
                        principal_summary: "owner@r504b".to_string(),
                        bearer_assertion: "bearer_post".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .unwrap_err();
            assert_eq!(post_exit_err.code, "APP_EXITING");
            srv.join().expect("join srv r504b");
        }

        // --- C. Valid authenticated unlocked exit writes Clean(snap_gen) & permanently locks APP_EXITING ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r504c");
            let port = listener.local_addr().expect("addr").port();
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                for _ in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok_c);
                    }
                }
            });

            let coord = DesktopSessionCoordinator::new(tmp.path().join("auth-r504c"));
            let fp = compute_issuer_fingerprint(&format!("http://127.0.0.1:{}", port), "r504c");
            coord
                .runtime()
                .ensure_external_started(
                    &format!("http://127.0.0.1:{}", port),
                    "p1tok_r504c_00000000000000000000000",
                    Some("p1hcsec_r504c_111111111111111111111111"),
                )
                .expect("attach");
            let v = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r504c".to_string(),
                        actor_id: "owner_r504c".to_string(),
                        principal_summary: "owner@r504c".to_string(),
                        bearer_assertion: "bearer_r504c".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in");
            let snap_gen = v.session_generation;
            assert!(snap_gen >= 1);

            coord.handle_app_exit();
            let (status, record) = coord
                .auth_store()
                .inspect_clean_exit_marker(&fp)
                .expect("clean marker");
            assert_eq!(status, CleanExitInspectStatus::Clean);
            assert_eq!(record.expect("record").session_generation, snap_gen);
            let post = coord.get_session_state(&data_dir).expect("post view");
            assert!(post.locked && !post.authenticated);
            assert_eq!(post.lock_reason.as_deref(), Some("APP_EXITING"));
            assert!(post.session_generation > snap_gen);
            srv.join().expect("join srv r504c");
        }
    }

    #[test]
    fn test_r1_grok_p1_01_and_bugbot_5110604752_5110604762_revoke_freeze_and_sticky_app_exiting() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r1_grok");
        let port = listener.local_addr().expect("addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let ok_c = ok_resp.clone();
        let srv = thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            while !stop_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    write_http_and_close(&mut stream, &ok_c);
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        let url = format!("http://127.0.0.1:{}", port);

        // --- 1. Grok R1 P1-01: While revoke is frozen in memory (`revoke_in_progress_count > 0`)
        //        BEFORE `pending_revoke.json` lands on disk, `complete_native_sign_in` MUST reject
        //        with `PENDING_REVOKE_LOCK_ACTIVE` and NEVER reopen `require_authenticated_session`! ---
        {
            let coord = DesktopSessionCoordinator::new(tmp.path().join("auth-r1-revoke-freeze"));
            let fp = compute_issuer_fingerprint(&url, "r1-revoke-freeze");
            coord
                .runtime()
                .ensure_external_started(
                    &url,
                    "p1tok_r1_freeze_0000000000000000000",
                    Some("p1hcsec_r1_freeze_111111111111111111"),
                )
                .expect("attach");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r1".to_string(),
                        actor_id: "owner_r1".to_string(),
                        principal_summary: "owner@r1".to_string(),
                        bearer_assertion: "bearer_gen1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in gen1");

            // Simulate exact revoke Step 1 freeze window before pending_revoke.json hits disk!
            {
                let mut g = coord.session.lock().expect("lock session");
                g.session_generation = g.session_generation.saturating_add(1);
                g.authenticated = false;
                g.locked = true;
                g.lock_reason = Some("PENDING_REVOKE_LOCK_ACTIVE".to_string());
                g.revoke_in_progress_count += 1;
            }
            let freeze_guard = RevokeInProgressGuard {
                session: &coord.session,
            };
            assert!(
                coord
                    .auth_store()
                    .inspect_pending_revoke_lock(&fp)
                    .expect("inspect")
                    .is_none(),
                "precondition: pending_revoke.json has NOT landed on disk yet"
            );

            let sign_in_err = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_r1".to_string(),
                        actor_id: "owner_r1".to_string(),
                        principal_summary: "owner@r1".to_string(),
                        bearer_assertion: "bearer_reopen_attempt".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect_err("Grok P1-01: sign-in during revoke freeze MUST fail closed");
            assert_eq!(sign_in_err.code, "PENDING_REVOKE_LOCK_ACTIVE");
            assert_eq!(
                coord.require_authenticated_session().unwrap_err().code,
                "SESSION_REVOKED_OR_LOCKED"
            );
            assert_eq!(
                coord
                    .auth_store()
                    .keychain()
                    .get_bundle(&fp)
                    .expect("get bundle")
                    .expect("gen1 kept")
                    .bearer_assertion,
                "bearer_gen1",
                "rejected sign-in must NOT overwrite existing Keychain bundle"
            );

            // Dropping RAII guard resets revoke_in_progress_count to 0
            drop(freeze_guard);
            assert_eq!(coord.session.lock().expect("lock").revoke_in_progress_count, 0);
        }

        // --- 2. Bugbot #5110604752 + #5110604762 + Grok R1 P1-01:
        //        After `handle_app_exit()` writes `Clean(1)`, even if `execute_native_revoke` runs
        //        (or `lock_reason` is overwritten to `PENDING_REVOKE_LOCK_ACTIVE`), `app_exiting`
        //        remains sticky so `complete_native_sign_in` MUST reject with `APP_EXITING` and
        //        NEVER overwrite persisted `Clean(1)` marker or existing Keychain credentials! ---
        {
            let coord = DesktopSessionCoordinator::new(tmp.path().join("auth-r1-sticky-exit"));
            let fp = compute_issuer_fingerprint(&url, "r1-sticky-exit");
            coord
                .runtime()
                .ensure_external_started(
                    &url,
                    "p1tok_r1_exit_000000000000000000000",
                    Some("p1hcsec_r1_exit_11111111111111111111"),
                )
                .expect("attach");
            let v1 = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_exit".to_string(),
                        actor_id: "owner_exit".to_string(),
                        principal_summary: "owner@exit".to_string(),
                        bearer_assertion: "bearer_clean_orig".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("sign in gen1");
            let clean_gen = v1.session_generation;

            coord.handle_app_exit();
            let (status_after_exit, rec_after_exit) = coord
                .auth_store()
                .inspect_clean_exit_marker(&fp)
                .expect("marker after exit");
            assert_eq!(status_after_exit, CleanExitInspectStatus::Clean);
            assert_eq!(rec_after_exit.expect("rec").session_generation, clean_gen);

            // Subcase 2a: Even if `lock_reason` were overwritten to `PENDING_REVOKE_LOCK_ACTIVE`,
            // sticky `app_exiting == true` blocks `complete_native_sign_in` with `APP_EXITING`
            // BEFORE `store_credentials_and_mark_dirty`, preserving `Clean(clean_gen)` & original Keychain!
            {
                let mut g = coord.session.lock().expect("lock");
                assert!(g.app_exiting);
                g.lock_reason = Some("PENDING_REVOKE_LOCK_ACTIVE".to_string());
            }
            let err_clobbered = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_exit".to_string(),
                        actor_id: "owner_exit".to_string(),
                        principal_summary: "owner@exit".to_string(),
                        bearer_assertion: "bearer_post_exit_overwrite".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect_err("sticky app_exiting must reject sign-in with APP_EXITING");
            assert_eq!(err_clobbered.code, "APP_EXITING");
            let (status_still_clean, rec_still_clean) = coord
                .auth_store()
                .inspect_clean_exit_marker(&fp)
                .expect("marker still clean");
            assert_eq!(
                status_still_clean,
                CleanExitInspectStatus::Clean,
                "Bugbot #5110604752: rejected post-exit sign-in must NOT overwrite Clean marker"
            );
            assert_eq!(rec_still_clean.expect("rec").session_generation, clean_gen);
            assert_eq!(
                coord
                    .auth_store()
                    .keychain()
                    .get_bundle(&fp)
                    .expect("bundle")
                    .expect("orig bundle preserved")
                    .bearer_assertion,
                "bearer_clean_orig",
                "Bugbot #5110604752: rejected post-exit sign-in must NOT overwrite existing Keychain credentials"
            );
            assert_eq!(
                coord.require_authenticated_session().unwrap_err().code,
                "SESSION_REVOKED_OR_LOCKED"
            );

            // Subcase 2b: Overlay real `execute_native_revoke` after `handle_app_exit` ->
            // `revoke_in_progress_count` returns to 0, `app_exiting` remains sticky `true`,
            // and subsequent `complete_native_sign_in` STILL rejects with `APP_EXITING`!
            let rev = coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp.clone(),
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: Some(3),
                    reason_code: Some("emergency_revoke".to_string()),
                })
                .expect("revoke after exit succeeds cleanly");
            assert!(rev.locked && rev.pending_revoke_locked);
            {
                let g = coord.session.lock().expect("lock");
                assert!(g.app_exiting, "execute_native_revoke must never clear app_exiting");
                assert_eq!(g.revoke_in_progress_count, 0, "RAII guard must decrement to 0");
            }
            let err_after_exit_revoke = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_exit".to_string(),
                        actor_id: "owner_exit".to_string(),
                        principal_summary: "owner@exit".to_string(),
                        bearer_assertion: "bearer_after_exit_revoke".to_string(),
                        policy_epoch: 3,
                        control_epoch: 4,
                    },
                    &data_dir,
                )
                .expect_err("post-exit + revoke sign-in must still reject with APP_EXITING");
            assert_eq!(err_after_exit_revoke.code, "APP_EXITING");
            assert_eq!(
                coord.require_authenticated_session().unwrap_err().code,
                "SESSION_REVOKED_OR_LOCKED"
            );
        }

        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join srv r1_grok");
    }

    #[test]
    fn test_r2_bugbot_5110856942_concurrent_signin_supersedes_in_flight_auto_auth_with_consistent_identity()
    {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r2_5110856942");
        let port = listener.local_addr().expect("addr").port();
        let (auto_hit_tx, auto_hit_rx) = mpsc::channel::<()>();
        let (auto_rel_tx, auto_rel_rx) = mpsc::channel::<()>();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let ok_c = ok_resp.clone();
        let srv = thread::spawn(move || {
            let mut workers = Vec::new();
            let mut req_idx = 0usize;
            let mut rel_rx_opt = Some(auto_rel_rx);
            let _ = listener.set_nonblocking(true);
            while !stop_c.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let idx = req_idx;
                        req_idx += 1;
                        let ok_w = ok_c.clone();
                        if idx == 1 {
                            // Req 1: auto-auth Gen 2 probe -> hold on barrier until sign-in B completes!
                            let hit_tx = auto_hit_tx.clone();
                            let rel_rx = rel_rx_opt.take().expect("auto_rel_rx");
                            workers.push(thread::spawn(move || {
                                let _ = read_http_request_head(&mut stream);
                                let _ = hit_tx.send(());
                                let _ = rel_rx.recv_timeout(Duration::from_secs(3));
                                write_http_and_close(&mut stream, &ok_w);
                            }));
                        } else {
                            workers.push(thread::spawn(move || {
                                let _ = read_http_request_head(&mut stream);
                                write_http_and_close(&mut stream, &ok_w);
                            }));
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let coord = Arc::new(DesktopSessionCoordinator::new(
            tmp.path().join("auth-r2-5110856942"),
        ));
        let default_fp =
            compute_issuer_fingerprint("http://127.0.0.1:3000", "desktop-default-local");
        coord
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port),
                "p1tok_r2_5110856942_000000000000000",
                Some("p1hcsec_r2_5110856942_111111111111111"),
            )
            .expect("attach");

        // Seed Clean(1) + old Keychain bundle A so get_session_state enters auto-auth (Gen 2)
        coord
            .auth_store()
            .keychain()
            .put_bundle(PartitionedCredentialBundle {
                issuer_fingerprint: default_fp.clone(),
                tenant_id: "tenant_old_a".to_string(),
                actor_id: "actor_old_a".to_string(),
                principal_summary: "old-a@local".to_string(),
                bearer_assertion: "bearer_old_a".to_string(),
                policy_epoch: 1,
                control_epoch: 1,
            })
            .expect("seed old bundle A");
        coord
            .auth_store()
            .mark_session_active_dirty(&default_fp, 1, 100)
            .expect("dirty 1");
        coord
            .auth_store()
            .mark_clean_exit(&default_fp, 1, 200)
            .expect("clean 1");

        // Start in-flight auto-auth (Gen 2, old credentials A) and wait until it hits probe barrier
        let c_auto = Arc::clone(&coord);
        let d_auto = data_dir.clone();
        let t_auto = thread::spawn(move || c_auto.get_session_state(&d_auto));
        auto_hit_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("auto-auth probe hit barrier");
        {
            let g = coord.session.lock().expect("lock");
            assert_eq!(g.startup_in_progress_generation, Some(2));
            assert_eq!(g.active_tenant_id.as_deref(), Some("tenant_old_a"));
            assert_eq!(g.active_actor_id.as_deref(), Some("actor_old_a"));
        }

        // Concurrently execute complete_native_sign_in with new credentials B while auto-auth is in flight!
        let view_b = coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: default_fp.clone(),
                    tenant_id: "tenant_new_b".to_string(),
                    actor_id: "actor_new_b".to_string(),
                    principal_summary: "new-b@local".to_string(),
                    bearer_assertion: "bearer_new_b".to_string(),
                    policy_epoch: 3,
                    control_epoch: 5,
                },
                &data_dir,
            )
            .expect("Bugbot #5110856942: concurrent sign-in B must atomically supersede auto-auth A");
        assert!(view_b.authenticated && !view_b.locked);
        assert!(view_b.session_generation >= 3);
        assert_eq!(view_b.principal_summary.as_deref(), Some("new-b@local"));
        {
            let g = coord.session.lock().expect("lock");
            assert_eq!(g.startup_in_progress_generation, None);
            assert!(g.sign_in_in_progress.is_none());
            assert!(g.authenticated && !g.locked);
            assert_eq!(g.active_tenant_id.as_deref(), Some("tenant_new_b"));
            assert_eq!(g.active_actor_id.as_deref(), Some("actor_new_b"));
            assert_eq!(g.active_control_epoch, 5);
        }

        // Release old auto-auth Gen 2 with HTTP 200 -> MUST fail closed and NEVER overwrite B!
        let _ = auto_rel_tx.send(());
        let auto_err = t_auto
            .join()
            .expect("join superseded auto-auth")
            .expect_err("superseded auto-auth Gen 2 must not commit over sign-in B");
        assert_eq!(auto_err.code, "SESSION_REVOKED_OR_LOCKED");

        // Final authoritative session identity & Keychain credentials MUST 100% match new bundle B!
        {
            let g = coord.session.lock().expect("lock");
            assert!(g.authenticated && !g.locked);
            assert_eq!(g.session_generation, view_b.session_generation);
            assert_eq!(g.startup_in_progress_generation, None);
            assert_eq!(g.active_tenant_id.as_deref(), Some("tenant_new_b"));
            assert_eq!(g.active_actor_id.as_deref(), Some("actor_new_b"));
            assert_eq!(g.active_control_epoch, 5);
        }
        let stored_b = coord
            .auth_store()
            .keychain()
            .get_bundle(&default_fp)
            .expect("read keychain")
            .expect("bundle B present");
        assert_eq!(stored_b.tenant_id, "tenant_new_b");
        assert_eq!(stored_b.actor_id, "actor_new_b");
        assert_eq!(stored_b.bearer_assertion, "bearer_new_b");

        let (live_creds, live_gen) = coord
            .require_authenticated_credentials()
            .expect("session B credentials live");
        assert_eq!(live_creds.bearer_assertion.as_deref(), Some("bearer_new_b"));
        assert_eq!(live_gen, view_b.session_generation);

        let final_view = coord.get_session_state(&data_dir).expect("final session state");
        assert!(final_view.authenticated && !final_view.locked);
        assert_eq!(final_view.principal_summary.as_deref(), Some("new-b@local"));

        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join srv r2_5110856942");
    }

    #[cfg(unix)]
    fn is_os_pid_alive(pid: u32) -> bool {
        std::process::Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[cfg(unix)]
    fn wait_os_pid_dead(pid: u32, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if !is_os_pid_alive(pid) {
                return true;
            }
            thread::sleep(Duration::from_millis(15));
        }
        !is_os_pid_alive(pid)
    }

    #[cfg(unix)]
    fn spawn_test_pgroup_child(
        dir: &Path,
        tag: &str,
        trap_term: bool,
    ) -> (
        plane1_runtime::ManagedChildGuard,
        u32,
        u32,
        PathBuf,
        PathBuf,
    ) {
        use std::os::unix::process::CommandExt;

        let gc_file = dir.join(format!("{}_gc.pid", tag));
        let ready_file = dir.join(format!("{}_ready", tag));
        let term_file = dir.join(format!("{}_term", tag));
        let rel_file = dir.join(format!("{}_rel", tag));
        let script = if trap_term {
            r#"
/bin/sleep 30 &
echo "$!" > "$1"
trap 'touch "$3"; while [ ! -f "$4" ]; do /bin/sleep 0.02; done; exit 0' TERM
touch "$2"
while :; do /bin/sleep 0.05; done
"#
        } else {
            r#"
/bin/sleep 30 &
echo "$!" > "$1"
touch "$2"
while :; do /bin/sleep 0.05; done
"#
        };
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.arg("-c")
            .arg(script)
            .arg("sh")
            .arg(&gc_file)
            .arg(&ready_file)
            .arg(&term_file)
            .arg(&rel_file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        cmd.process_group(0);
        let child = cmd.spawn().expect("spawn test managed shell");
        let pid = child.id();
        let guard = plane1_runtime::ManagedChildGuard::new(child);
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while !ready_file.is_file() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(15));
        }
        assert!(ready_file.is_file(), "managed shell failed to reach ready");
        let gc_pid: u32 = std::fs::read_to_string(&gc_file)
            .expect("read gc pid")
            .trim()
            .parse()
            .expect("parse gc pid");
        assert!(is_os_pid_alive(pid) && is_os_pid_alive(gc_pid));
        (guard, pid, gc_pid, term_file, rel_file)
    }

    #[cfg(unix)]
    #[test]
    fn test_e_byos_01_handle_app_exit_reaps_managed_out_of_lock_and_preserves_external_service() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- 1. Managed daemon: handle_app_exit() drops child pgroup strictly AFTER releasing runtime state lock ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind e_byos_01_m");
            let port = listener.local_addr().expect("addr").port();
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    write_http_and_close(&mut stream, &ok_c);
                }
            });

            let (guard, child_pid, gc_pid, term_file, rel_file) =
                spawn_test_pgroup_child(tmp.path(), "exit_managed", true);
            let slot = Arc::new(Mutex::new(Some(guard)));
            let slot_c = Arc::clone(&slot);
            let url = format!("http://127.0.0.1:{}", port);

            let rt = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let child = slot_c.lock().expect("slot").take().expect("one spawn");
                    Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: url.clone(),
                        session_token: "p1tok_exit_managed_00000000000000000".to_string(),
                        human_confirm_hmac_secret:
                            "p1hcsec_exit_managed_1111111111111111111111".to_string(),
                        child,
                        runtime_pid: Some(child_pid),
                    })
                },
            ));
            let coord = Arc::new(DesktopSessionCoordinator::with_components(
                Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-exit-m"))),
                rt,
                Arc::new(SseStreamRegistry::new()),
                Arc::new(InFlightFetchRegistry::new()),
                Arc::new(QuickDraftStore::new()),
            ));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "byos-exit-m");
            let signed_in = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_plane1_local".to_string(),
                        actor_id: "operator_local".to_string(),
                        principal_summary: "operator@local".to_string(),
                        bearer_assertion: "bearer_exit_m".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("managed sign-in");
            assert!(signed_in.authenticated && !signed_in.locked);
            srv.join().expect("join managed exit srv");

            let coord_exit = Arc::clone(&coord);
            let t_exit = thread::spawn(move || coord_exit.handle_app_exit());
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !term_file.is_file() && std::time::Instant::now() < deadline {
                thread::sleep(Duration::from_millis(15));
            }
            assert!(term_file.is_file(), "handle_app_exit must trigger SIGTERM on managed child");
            assert!(
                coord.runtime().try_lock_state_for_test(),
                "E-BYOS-01 / S2-09: handle_app_exit MUST release runtime state lock BEFORE kill_and_wait_child"
            );
            std::fs::write(&rel_file, b"ok").expect("release managed child");
            t_exit.join().expect("join exit");

            assert!(wait_os_pid_dead(child_pid, Duration::from_secs(2)));
            assert!(wait_os_pid_dead(gc_pid, Duration::from_secs(2)));
            assert_eq!(
                coord.auth_store().inspect_clean_exit_marker(&fp).expect("marker").0,
                CleanExitInspectStatus::Clean
            );
        }

        // --- 2. External loopback service: handle_app_exit() MUST leave external OS process & HTTP server alive ---
        {
            let (ext_guard, ext_pid, _ext_gc, _t, _r) =
                spawn_test_pgroup_child(tmp.path(), "exit_external", false);
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind e_byos_01_ext");
            let port = listener.local_addr().expect("addr").port();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = Arc::clone(&stop);
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                let _ = listener.set_nonblocking(true);
                while !stop_c.load(Ordering::SeqCst) {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok_c);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let coord = DesktopSessionCoordinator::new(tmp.path().join("auth-exit-ext"));
            let ext_url = format!("http://127.0.0.1:{}", port);
            let ext_tok = "p1tok_exit_external_0000000000000000";
            coord
                .runtime()
                .ensure_external_started(
                    &ext_url,
                    ext_tok,
                    Some("p1hcsec_exit_external_111111111111111111111"),
                )
                .expect("attach external");
            let fp = compute_issuer_fingerprint(&ext_url, "byos-exit-ext");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_plane1_local".to_string(),
                        actor_id: "operator_local".to_string(),
                        principal_summary: "operator@local".to_string(),
                        bearer_assertion: "bearer_exit_ext".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("external sign-in");

            coord.handle_app_exit();

            assert!(
                is_os_pid_alive(ext_pid),
                "E-BYOS-01 violation: handle_app_exit MUST NOT kill external process"
            );
            let health = plane1_runtime::probe_loopback_runtime_health(
                &ext_url,
                ext_tok,
                Duration::from_secs(1),
            )
            .expect("external HTTP service must remain responsive after handle_app_exit");
            assert_eq!(health.execution_mode, "byos_internal_self_use");

            stop.store(true, Ordering::SeqCst);
            srv.join().expect("join ext srv");
            drop(ext_guard);
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_e_byos_02_causal_barrier_revoke_during_spawn_and_s2_15_new_login_isolation() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- 1. Causal concurrency barrier: execute_native_revoke() completes with locked=true
        //        BEFORE blocked managed spawn releases its barrier; after release, orphan is reaped! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind e_byos_02_a");
            let port = listener.local_addr().expect("addr").port();
            let ok_c = ok_resp.clone();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = Arc::clone(&stop);
            let srv = thread::spawn(move || {
                let _ = listener.set_nonblocking(true);
                while !stop_c.load(Ordering::SeqCst) {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut stream);
                        write_http_and_close(&mut stream, &ok_c);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let spawn_idx = Arc::new(AtomicUsize::new(0));
            let spawn_idx_c = Arc::clone(&spawn_idx);
            let orphan_pids = Arc::new(Mutex::new(None::<(u32, u32)>));
            let orphan_pids_c = Arc::clone(&orphan_pids);
            let (entered_tx, entered_rx) = mpsc::channel::<()>();
            let (release_tx, release_rx) = mpsc::channel::<()>();
            let release_rx = Arc::new(Mutex::new(release_rx));
            let tmp_root = tmp.path().to_path_buf();
            let url = format!("http://127.0.0.1:{}", port);

            let rt = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = spawn_idx_c.fetch_add(1, Ordering::SeqCst);
                    let (child, pid, gc_pid, _t, _r) =
                        spawn_test_pgroup_child(&tmp_root, &format!("rev_spawn_{}", n), false);
                    if n == 1 {
                        *orphan_pids_c.lock().expect("pids") = Some((pid, gc_pid));
                        let _ = entered_tx.send(());
                        // Causal barrier: blocks until AFTER execute_native_revoke() returns!
                        let _ = release_rx
                            .lock()
                            .expect("rel")
                            .recv_timeout(Duration::from_secs(5));
                    }
                    Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: url.clone(),
                        session_token: format!("p1tok_byos02_rev_{}_000000000000000", n),
                        human_confirm_hmac_secret: format!(
                            "p1hcsec_byos02_rev_{}_11111111111111111111",
                            n
                        ),
                        child,
                        runtime_pid: Some(pid),
                    })
                },
            ));
            let coord = Arc::new(DesktopSessionCoordinator::with_components(
                Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-byos02-a"))),
                rt,
                Arc::new(SseStreamRegistry::new()),
                Arc::new(InFlightFetchRegistry::new()),
                Arc::new(QuickDraftStore::new()),
            ));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "byos02-a");
            // Gen 1 authenticated session
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp.clone(),
                        tenant_id: "tenant_plane1_local".to_string(),
                        actor_id: "operator_local".to_string(),
                        principal_summary: "operator@local".to_string(),
                        bearer_assertion: "bearer_g1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("gen1 sign-in");
            // Stop Gen 1 runtime so Gen 2 re-login enters out-of-lock managed spawn #2
            coord.runtime().shutdown();

            let c_relogin = Arc::clone(&coord);
            let d_relogin = data_dir.clone();
            let fp_relogin = fp.clone();
            let t_relogin = thread::spawn(move || {
                c_relogin.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_relogin,
                        tenant_id: "tenant_plane1_local".to_string(),
                        actor_id: "operator_local".to_string(),
                        principal_summary: "operator@local".to_string(),
                        bearer_assertion: "bearer_g2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &d_relogin,
                )
            });

            // Wait until Gen 2 managed spawn is parked at the causal barrier
            entered_rx.recv_timeout(Duration::from_secs(3)).expect("spawn #2 parked");
            let (pid2, gc2) = orphan_pids.lock().expect("pids").expect("pid2 recorded");
            assert!(is_os_pid_alive(pid2) && is_os_pid_alive(gc2));

            // Causal barrier assertion (0 wall-clock thresholds): revoke MUST complete BEFORE release_tx!
            let revoke_receipt = coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp,
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: Some(3),
                    reason_code: Some("emergency_stop_during_spawn".to_string()),
                })
                .expect("E-BYOS-02: execute_native_revoke must complete while spawn is blocked");
            assert!(revoke_receipt.locked && revoke_receipt.pending_revoke_locked);

            // NOW release spawn barrier -> CAS fails and drops ManagedChildGuard outside lock (0 orphans!)
            let _ = release_tx.send(());
            let relogin_err = t_relogin
                .join()
                .expect("join relogin")
                .expect_err("revoked in-flight spawn must fail closed");
            assert_eq!(relogin_err.code, "SESSION_REVOKED_OR_LOCKED");
            assert!(
                wait_os_pid_dead(pid2, Duration::from_secs(2)),
                "E-BYOS-02: revoked orphan child {} must be killed out-of-lock",
                pid2
            );
            assert!(
                wait_os_pid_dead(gc2, Duration::from_secs(2)),
                "E-BYOS-02: revoked orphan grandchild {} must be killed",
                gc2
            );
            assert_eq!(
                coord.runtime().active_credentials(None).unwrap_err().code,
                "SESSION_REVOKED_OR_LOCKED"
            );
            stop.store(true, Ordering::SeqCst);
            srv.join().expect("join srv byos02-a");
        }

        // --- 2. S2-15 end-to-end Coordinator isolation: after revoke bumps `runtime_instance_id`,
        //        new login on unlocked partition launches independently BEFORE old paused spawn finishes! ---
        {
            let listener_a = TcpListener::bind(("127.0.0.1", 0)).expect("bind s2_15_a");
            let port_a = listener_a.local_addr().expect("addr").port();
            let listener_b = TcpListener::bind(("127.0.0.1", 0)).expect("bind s2_15_b");
            let port_b = listener_b.local_addr().expect("addr").port();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_a = Arc::clone(&stop);
            let stop_b = Arc::clone(&stop);
            let ok_a = ok_resp.clone();
            let ok_b = ok_resp.clone();
            let srv_a = thread::spawn(move || {
                let _ = listener_a.set_nonblocking(true);
                while !stop_a.load(Ordering::SeqCst) {
                    if let Ok((mut s, _)) = listener_a.accept() {
                        let _ = read_http_request_head(&mut s);
                        write_http_and_close(&mut s, &ok_a);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });
            let srv_b = thread::spawn(move || {
                let _ = listener_b.set_nonblocking(true);
                while !stop_b.load(Ordering::SeqCst) {
                    if let Ok((mut s, _)) = listener_b.accept() {
                        let _ = read_http_request_head(&mut s);
                        write_http_and_close(&mut s, &ok_b);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let spawn_idx = Arc::new(AtomicUsize::new(0));
            let spawn_idx_c = Arc::clone(&spawn_idx);
            let tracked_pids = Arc::new(Mutex::new(Vec::<(u32, u32)>::new()));
            let tracked_pids_c = Arc::clone(&tracked_pids);
            let (old_entered_tx, old_entered_rx) = mpsc::channel::<()>();
            let (old_rel_tx, old_rel_rx) = mpsc::channel::<()>();
            let old_rel_rx = Arc::new(Mutex::new(old_rel_rx));
            let tmp_root = tmp.path().to_path_buf();
            let url_a = format!("http://127.0.0.1:{}", port_a);
            let url_b = format!("http://127.0.0.1:{}", port_b);
            let url_b_c = url_b.clone();

            let rt = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = spawn_idx_c.fetch_add(1, Ordering::SeqCst);
                    let (child, pid, gc_pid, _t, _r) =
                        spawn_test_pgroup_child(&tmp_root, &format!("s2_15_coord_{}", n), false);
                    tracked_pids_c.lock().expect("pids").push((pid, gc_pid));
                    if n == 1 {
                        let _ = old_entered_tx.send(());
                        let _ = old_rel_rx
                            .lock()
                            .expect("rel")
                            .recv_timeout(Duration::from_secs(5));
                    }
                    let target_url = if n <= 1 { url_a.clone() } else { url_b_c.clone() };
                    Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: target_url,
                        session_token: format!("p1tok_s2_15_coord_{}_0000000000000", n),
                        human_confirm_hmac_secret: format!(
                            "p1hcsec_s2_15_coord_{}_111111111111111111",
                            n
                        ),
                        child,
                        runtime_pid: Some(pid),
                    })
                },
            ));
            let coord = Arc::new(DesktopSessionCoordinator::with_components(
                Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-byos02-b"))),
                rt,
                Arc::new(SseStreamRegistry::new()),
                Arc::new(InFlightFetchRegistry::new()),
                Arc::new(QuickDraftStore::new()),
            ));

            let fp_a = compute_issuer_fingerprint("http://127.0.0.1:3000", "byos02-part-a");
            let fp_b = compute_issuer_fingerprint("http://127.0.0.1:3000", "byos02-part-b");
            coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_a.clone(),
                        tenant_id: "tenant_a".to_string(),
                        actor_id: "actor_a".to_string(),
                        principal_summary: "a@local".to_string(),
                        bearer_assertion: "bearer_a1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("part A gen1");
            coord.runtime().shutdown();

            // Thread A re-logs into Partition A -> parks at spawn #1 barrier (`instance_before = k`)
            let c_a = Arc::clone(&coord);
            let d_a = data_dir.clone();
            let fp_a_c = fp_a.clone();
            let t_a = thread::spawn(move || {
                c_a.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_a_c,
                        tenant_id: "tenant_a".to_string(),
                        actor_id: "actor_a".to_string(),
                        principal_summary: "a@local".to_string(),
                        bearer_assertion: "bearer_a2".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &d_a,
                )
            });
            old_entered_rx
                .recv_timeout(Duration::from_secs(3))
                .expect("part A spawn parked");

            // Revoke Partition A -> increments `runtime_instance_id` to `k + 1`!
            let rev = coord
                .execute_native_revoke(&NativeAuthSheetRequest {
                    issuer_fingerprint: fp_a,
                    mode: Some("revoke".to_string()),
                    tenant_id: None,
                    actor_id: None,
                    target_control_epoch: Some(3),
                    reason_code: Some("revoke_part_a".to_string()),
                })
                .expect("revoke part A");
            assert!(rev.locked && rev.pending_revoke_locked);

            // IMMEDIATELY log into fresh Partition B on SAME `data_dir` BEFORE old spawn A releases!
            let view_b = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_b,
                        tenant_id: "tenant_b".to_string(),
                        actor_id: "actor_b".to_string(),
                        principal_summary: "b@local".to_string(),
                        bearer_assertion: "bearer_b1".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &data_dir,
                )
                .expect("S2-15: new login on new instance_before must independently launch child B");
            assert!(view_b.authenticated && !view_b.locked);
            assert_eq!(view_b.api_base_url.as_deref(), Some(url_b.as_str()));
            assert_eq!(spawn_idx.load(Ordering::SeqCst), 3);

            // Release stale spawn A -> MUST fail closed, reap child A, and keep Partition B healthy!
            let _ = old_rel_tx.send(());
            let err_a = t_a
                .join()
                .expect("join part A")
                .expect_err("stale part A spawn must fail");
            assert_eq!(err_a.code, "SESSION_REVOKED_OR_LOCKED");

            let pids = tracked_pids.lock().expect("pids").clone();
            assert_eq!(pids.len(), 3);
            let (old_pid, old_gc) = pids[1];
            let (live_pid, live_gc) = pids[2];
            assert!(wait_os_pid_dead(old_pid, Duration::from_secs(2)));
            assert!(wait_os_pid_dead(old_gc, Duration::from_secs(2)));
            assert!(is_os_pid_alive(live_pid), "Partition B managed child must stay alive");
            let (live_creds, _) = coord
                .require_authenticated_credentials()
                .expect("Partition B remains authenticated after stale spawn A exits");
            assert_eq!(live_creds.api_base_url, url_b);

            coord.handle_app_exit();
            assert!(wait_os_pid_dead(live_pid, Duration::from_secs(2)));
            assert!(wait_os_pid_dead(live_gc, Duration::from_secs(2)));
            stop.store(true, Ordering::SeqCst);
            srv_a.join().expect("join srv A");
            srv_b.join().expect("join srv B");
        }
    }

    #[test]
    fn test_r2_bugbot_5110856942_barrier_keychain_holds_session_lock_and_serializes_cross_partition_auto_auth()
    {
        use crate::auth_state::{InMemoryPartitionedKeychain, PartitionedKeychainStore};
        use std::sync::TryLockError;

        struct BarrierKeychain {
            inner: InMemoryPartitionedKeychain,
            block_target_fp: String,
            entered_tx: Mutex<Option<mpsc::Sender<()>>>,
            release_rx: Mutex<Option<mpsc::Receiver<()>>>,
            cross_partition_fp: String,
            cross_get_hit_tx: Mutex<Option<mpsc::Sender<()>>>,
        }

        impl PartitionedKeychainStore for BarrierKeychain {
            fn put_bundle(&self, bundle: PartitionedCredentialBundle) -> Result<(), SecurityError> {
                if bundle.issuer_fingerprint == self.block_target_fp {
                    if let Some(tx) = self.entered_tx.lock().expect("entered_tx").take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = self.release_rx.lock().expect("release_rx").take() {
                        let _ = rx.recv_timeout(Duration::from_secs(5));
                    }
                }
                self.inner.put_bundle(bundle)
            }

            fn get_bundle(
                &self,
                issuer_fingerprint: &str,
            ) -> Result<Option<PartitionedCredentialBundle>, SecurityError> {
                if issuer_fingerprint == self.cross_partition_fp {
                    if let Some(tx) = self.cross_get_hit_tx.lock().expect("cross_hit_tx").take() {
                        let _ = tx.send(());
                    }
                }
                self.inner.get_bundle(issuer_fingerprint)
            }

            fn delete_bundle(&self, issuer_fingerprint: &str) -> Result<bool, SecurityError> {
                self.inner.delete_bundle(issuer_fingerprint)
            }

            fn has_bundle(&self, issuer_fingerprint: &str) -> Result<bool, SecurityError> {
                self.inner.has_bundle(issuer_fingerprint)
            }
        }

        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind r2_barrier_kc");
        let port = listener.local_addr().expect("addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let ok_c = ok_resp.clone();
        let srv = thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            while !stop_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request_head(&mut stream);
                    write_http_and_close(&mut stream, &ok_c);
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        let default_fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "desktop-default-local");
        let other_fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "r2-cross-partition-b");
        assert_ne!(default_fp, other_fp);

        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (cross_hit_tx, cross_hit_rx) = mpsc::channel::<()>();

        let barrier_kc = BarrierKeychain {
            inner: InMemoryPartitionedKeychain::new(),
            block_target_fp: other_fp.clone(),
            entered_tx: Mutex::new(Some(entered_tx)),
            release_rx: Mutex::new(Some(release_rx)),
            cross_partition_fp: default_fp.clone(),
            cross_get_hit_tx: Mutex::new(Some(cross_hit_tx)),
        };
        let auth_store = Arc::new(DesktopAuthStateStore::with_keychain(
            tmp.path().join("auth-r2-barrier-kc"),
            Box::new(barrier_kc),
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            auth_store,
            Arc::new(Plane1RuntimeManager::new()),
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));

        coord
            .runtime()
            .ensure_external_started(
                &format!("http://127.0.0.1:{}", port),
                "p1tok_r2_barrier_kc_0000000000000000",
                Some("p1hcsec_r2_barrier_kc_11111111111111111"),
            )
            .expect("attach external");

        // Seed default_fp as auto-auth eligible (Clean(1) + Keychain bundle) on a DIFFERENT partition
        // from `other_fp` so only continuous `self.session` lock can serialize cross-partition auto-auth!
        coord
            .auth_store()
            .keychain()
            .put_bundle(PartitionedCredentialBundle {
                issuer_fingerprint: default_fp.clone(),
                tenant_id: "tenant_default_auto".to_string(),
                actor_id: "actor_default_auto".to_string(),
                principal_summary: "auto@local".to_string(),
                bearer_assertion: "bearer_default_auto".to_string(),
                policy_epoch: 1,
                control_epoch: 1,
            })
            .expect("seed default_fp bundle");
        coord
            .auth_store()
            .mark_session_active_dirty(&default_fp, 1, 100)
            .expect("dirty default_fp");
        coord
            .auth_store()
            .mark_clean_exit(&default_fp, 1, 200)
            .expect("clean default_fp");

        // Launch complete_native_sign_in for `other_fp` -> pauses at BarrierKeychain::put_bundle!
        let c_sign = Arc::clone(&coord);
        let d_sign = data_dir.clone();
        let other_fp_c = other_fp.clone();
        let t_sign = thread::spawn(move || {
            c_sign.complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: other_fp_c,
                    tenant_id: "tenant_other_b".to_string(),
                    actor_id: "actor_other_b".to_string(),
                    principal_summary: "other-b@local".to_string(),
                    bearer_assertion: "bearer_other_b".to_string(),
                    policy_epoch: 2,
                    control_epoch: 3,
                },
                &d_sign,
            )
        });
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("complete_native_sign_in reached BarrierKeychain::put_bundle");

        // 1. Direct deterministic mutation-kill assertion: `self.session` MUST be held continuously!
        assert!(
            matches!(coord.session.try_lock(), Err(TryLockError::WouldBlock)),
            "Bugbot #5110856942 violation: self.session lock MUST stay held across put_bundle"
        );

        // 2. Concurrent cross-partition `get_session_state` MUST block waiting on `self.session`
        //    and MUST NOT read `default_fp` or complete while `put_bundle` is paused at the barrier!
        let (auto_started_tx, auto_started_rx) = mpsc::channel::<()>();
        let (auto_done_tx, auto_done_rx) = mpsc::channel::<Result<SanitizedSessionView, SecurityError>>();
        let c_auto = Arc::clone(&coord);
        let d_auto = data_dir.clone();
        let t_auto = thread::spawn(move || {
            let _ = auto_started_tx.send(());
            let res = c_auto.get_session_state(&d_auto);
            let _ = auto_done_tx.send(res);
        });
        auto_started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("cross-partition get_session_state thread started");
        assert!(
            auto_done_rx.recv_timeout(Duration::from_millis(120)).is_err(),
            "Bugbot #5110856942 violation: cross-partition get_session_state MUST remain blocked until put_bundle releases self.session"
        );
        assert!(
            cross_hit_rx.try_recv().is_err(),
            "cross-partition auto-auth must NOT access default_fp Keychain while sign-in holds self.session"
        );
        assert!(matches!(coord.session.try_lock(), Err(TryLockError::WouldBlock)));

        // 3. Release `put_bundle` barrier -> sign-in atomically registers `other_fp` & completes,
        //    and serialized `get_session_state` observes `other_fp` (NEVER activating `default_fp`)!
        let _ = release_tx.send(());
        let view_b = t_sign
            .join()
            .expect("join sign-in")
            .expect("complete_native_sign_in on other_fp must succeed");
        assert!(view_b.authenticated && !view_b.locked);
        assert_eq!(view_b.issuer_fingerprint.as_deref(), Some(other_fp.as_str()));

        let auto_view = auto_done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("serialized get_session_state completed after sign-in released lock")
            .expect("serialized get_session_state returned valid view");
        t_auto.join().expect("join auto thread");
        assert_eq!(
            auto_view.issuer_fingerprint.as_deref(),
            Some(other_fp.as_str()),
            "serialized get_session_state must observe committed other_fp instead of activating default_fp"
        );
        assert!(
            cross_hit_rx.try_recv().is_err(),
            "default_fp auto-auth must never have run after other_fp atomically claimed session"
        );
        assert_eq!(
            coord.auth_store().inspect_clean_exit_marker(&default_fp).expect("marker").0,
            CleanExitInspectStatus::Clean,
            "default_fp Clean marker must remain untouched"
        );
        {
            let g = coord.session.lock().expect("lock");
            assert!(g.authenticated && !g.locked);
            assert_eq!(g.active_issuer_fingerprint.as_deref(), Some(other_fp.as_str()));
            assert_eq!(g.startup_in_progress_generation, None);
            assert_eq!(g.active_tenant_id.as_deref(), Some("tenant_other_b"));
            assert_eq!(g.active_actor_id.as_deref(), Some("actor_other_b"));
        }

        stop.store(true, Ordering::SeqCst);
        srv.join().expect("join srv r2_barrier_kc");
    }

    #[cfg(unix)]
    #[test]
    fn test_pr1b_r1_p1_01_cross_generation_managed_spawn_no_revoke_isolates_gen3_from_gen2_timeout_and_ok()
    {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let ok_resp = {
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .into_bytes()
        };

        // --- A. Gen 2 auto-auth parks in managed spawn -> concurrent Gen 3 complete_native_sign_in (NO revoke!)
        //        independently spawns & succeeds BEFORE Gen 2 releases, and Gen 2 returning non-stale
        //        RUNTIME_START_TIMEOUT MUST NOT poison or lock Gen 3! ---
        {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind pr1b_r1_a");
            let port = listener.local_addr().expect("addr").port();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = Arc::clone(&stop);
            let ok_c = ok_resp.clone();
            let srv = thread::spawn(move || {
                let _ = listener.set_nonblocking(true);
                while !stop_c.load(Ordering::SeqCst) {
                    if let Ok((mut s, _)) = listener.accept() {
                        let _ = read_http_request_head(&mut s);
                        write_http_and_close(&mut s, &ok_c);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let spawn_idx = Arc::new(AtomicUsize::new(0));
            let spawn_idx_c = Arc::clone(&spawn_idx);
            let live_pid_slot = Arc::new(Mutex::new(None::<(u32, u32)>));
            let live_pid_slot_c = Arc::clone(&live_pid_slot);
            let (g2_enter_tx, g2_enter_rx) = mpsc::channel::<()>();
            let (g2_rel_tx, g2_rel_rx) = mpsc::channel::<()>();
            let g2_rel_rx = Arc::new(Mutex::new(g2_rel_rx));
            let tmp_root = tmp.path().to_path_buf();
            let url = format!("http://127.0.0.1:{}", port);

            let rt = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = spawn_idx_c.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        let _ = g2_enter_tx.send(());
                        let _ = g2_rel_rx
                            .lock()
                            .expect("rel")
                            .recv_timeout(Duration::from_secs(5));
                        // Non-stale failure returned by superseded Gen 2 AFTER Gen 3 succeeded!
                        return Err(SecurityError::new(
                            "RUNTIME_START_TIMEOUT",
                            "Gen 2 managed spawn timed out after being superseded",
                        ));
                    }
                    let (child, pid, gc_pid, _t, _r) =
                        spawn_test_pgroup_child(&tmp_root, "r1_p1_01_gen3_a", false);
                    *live_pid_slot_c.lock().expect("pid") = Some((pid, gc_pid));
                    Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: url.clone(),
                        session_token: "p1tok_r1_p1_01_gen3_a_0000000000000".to_string(),
                        human_confirm_hmac_secret:
                            "p1hcsec_r1_p1_01_gen3_a_11111111111111111".to_string(),
                        child,
                        runtime_pid: Some(pid),
                    })
                },
            ));
            let coord = Arc::new(DesktopSessionCoordinator::with_components(
                Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-r1-p1-01-a"))),
                rt,
                Arc::new(SseStreamRegistry::new()),
                Arc::new(InFlightFetchRegistry::new()),
                Arc::new(QuickDraftStore::new()),
            ));
            let default_fp =
                compute_issuer_fingerprint("http://127.0.0.1:3000", "desktop-default-local");
            coord
                .auth_store()
                .keychain()
                .put_bundle(PartitionedCredentialBundle {
                    issuer_fingerprint: default_fp.clone(),
                    tenant_id: "tenant_auto_g2".to_string(),
                    actor_id: "actor_auto_g2".to_string(),
                    principal_summary: "g2@local".to_string(),
                    bearer_assertion: "bearer_g2".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                })
                .expect("seed g2");
            coord
                .auth_store()
                .mark_session_active_dirty(&default_fp, 1, 100)
                .expect("dirty 1");
            coord
                .auth_store()
                .mark_clean_exit(&default_fp, 1, 200)
                .expect("clean 1");

            // Start Gen 2 auto-auth -> parks inside managed spawn #0
            let c_g2 = Arc::clone(&coord);
            let d_g2 = data_dir.clone();
            let t_g2 = thread::spawn(move || c_g2.get_session_state(&d_g2));
            g2_enter_rx
                .recv_timeout(Duration::from_secs(3))
                .expect("Gen 2 auto-auth entered managed spawn");

            // Concurrent Gen 3 sign-in (ZERO revoke!) MUST NOT coalesce into Gen 2's flight;
            // it MUST independently spawn #1 and authenticate BEFORE Gen 2 releases its barrier!
            let view_g3 = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: default_fp,
                        tenant_id: "tenant_signin_g3".to_string(),
                        actor_id: "actor_signin_g3".to_string(),
                        principal_summary: "g3@local".to_string(),
                        bearer_assertion: "bearer_g3".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect("PR1B-R1-P1-01: Gen 3 sign-in must independently spawn before Gen 2 finishes");
            assert!(view_g3.authenticated && !view_g3.locked);
            assert_eq!(spawn_idx.load(Ordering::SeqCst), 2);

            // Release Gen 2 -> returns non-stale RUNTIME_START_TIMEOUT, MUST NOT poison/lock Gen 3!
            let _ = g2_rel_tx.send(());
            let g2_err = t_g2
                .join()
                .expect("join g2")
                .expect_err("superseded Gen 2 timeout must return Err");
            assert_eq!(g2_err.code, "RUNTIME_START_TIMEOUT");

            let (live_creds, live_gen) = coord
                .require_authenticated_credentials()
                .expect("PR1B-R1-P1-01: Gen 3 must remain authenticated & unlocked after Gen 2 timeout");
            assert_eq!(live_creds.bearer_assertion.as_deref(), Some("bearer_g3"));
            assert_eq!(live_gen, view_g3.session_generation);
            let (pid3, gc3) = live_pid_slot.lock().expect("pid").expect("pid3");
            assert!(is_os_pid_alive(pid3), "Gen 3 managed daemon must remain alive");

            coord.handle_app_exit();
            assert!(wait_os_pid_dead(pid3, Duration::from_secs(2)));
            assert!(wait_os_pid_dead(gc3, Duration::from_secs(2)));
            stop.store(true, Ordering::SeqCst);
            srv.join().expect("join srv a");
        }

        // --- B. Gen 2 sign-in parks in managed spawn with real child A -> concurrent Gen 3 sign-in (NO revoke!)
        //        succeeds with child B BEFORE Gen 2 releases -> releasing Gen 2 reaps orphan child A (0 orphans)
        //        and keeps Gen 3 + child B 100% healthy! ---
        {
            let listener_a = TcpListener::bind(("127.0.0.1", 0)).expect("bind pr1b_r1_ba");
            let port_a = listener_a.local_addr().expect("addr").port();
            let listener_b = TcpListener::bind(("127.0.0.1", 0)).expect("bind pr1b_r1_bb");
            let port_b = listener_b.local_addr().expect("addr").port();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_a = Arc::clone(&stop);
            let stop_b = Arc::clone(&stop);
            let ok_a = ok_resp.clone();
            let ok_b = ok_resp.clone();
            let srv_a = thread::spawn(move || {
                let _ = listener_a.set_nonblocking(true);
                while !stop_a.load(Ordering::SeqCst) {
                    if let Ok((mut s, _)) = listener_a.accept() {
                        let _ = read_http_request_head(&mut s);
                        write_http_and_close(&mut s, &ok_a);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });
            let srv_b = thread::spawn(move || {
                let _ = listener_b.set_nonblocking(true);
                while !stop_b.load(Ordering::SeqCst) {
                    if let Ok((mut s, _)) = listener_b.accept() {
                        let _ = read_http_request_head(&mut s);
                        write_http_and_close(&mut s, &ok_b);
                    } else {
                        thread::sleep(Duration::from_millis(10));
                    }
                }
            });

            let spawn_idx = Arc::new(AtomicUsize::new(0));
            let spawn_idx_c = Arc::clone(&spawn_idx);
            let pids = Arc::new(Mutex::new(Vec::<(u32, u32)>::new()));
            let pids_c = Arc::clone(&pids);
            let (g2_enter_tx, g2_enter_rx) = mpsc::channel::<()>();
            let (g2_rel_tx, g2_rel_rx) = mpsc::channel::<()>();
            let g2_rel_rx = Arc::new(Mutex::new(g2_rel_rx));
            let tmp_root = tmp.path().to_path_buf();
            let url_a = format!("http://127.0.0.1:{}", port_a);
            let url_b = format!("http://127.0.0.1:{}", port_b);
            let url_b_c = url_b.clone();

            let rt = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = spawn_idx_c.fetch_add(1, Ordering::SeqCst);
                    let (child, pid, gc_pid, _t, _r) =
                        spawn_test_pgroup_child(&tmp_root, &format!("r1_p1_01_b_{}", n), false);
                    pids_c.lock().expect("pids").push((pid, gc_pid));
                    if n == 0 {
                        let _ = g2_enter_tx.send(());
                        let _ = g2_rel_rx
                            .lock()
                            .expect("rel")
                            .recv_timeout(Duration::from_secs(5));
                        Ok(plane1_runtime::ManagedSpawnLaunch {
                            api_base_url: url_a.clone(),
                            session_token: "p1tok_r1_p1_01_ba_0000000000000000".to_string(),
                            human_confirm_hmac_secret:
                                "p1hcsec_r1_p1_01_ba_11111111111111111111".to_string(),
                            child,
                            runtime_pid: Some(pid),
                        })
                    } else {
                        Ok(plane1_runtime::ManagedSpawnLaunch {
                            api_base_url: url_b_c.clone(),
                            session_token: "p1tok_r1_p1_01_bb_0000000000000000".to_string(),
                            human_confirm_hmac_secret:
                                "p1hcsec_r1_p1_01_bb_22222222222222222222".to_string(),
                            child,
                            runtime_pid: Some(pid),
                        })
                    }
                },
            ));
            let coord = Arc::new(DesktopSessionCoordinator::with_components(
                Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-r1-p1-01-b"))),
                rt,
                Arc::new(SseStreamRegistry::new()),
                Arc::new(InFlightFetchRegistry::new()),
                Arc::new(QuickDraftStore::new()),
            ));
            let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "r1-p1-01-b");

            let c_g2 = Arc::clone(&coord);
            let d_g2 = data_dir.clone();
            let fp_c = fp.clone();
            let t_g2 = thread::spawn(move || {
                c_g2.complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp_c,
                        tenant_id: "tenant_b".to_string(),
                        actor_id: "actor_b".to_string(),
                        principal_summary: "b-g2@local".to_string(),
                        bearer_assertion: "bearer_b_g2".to_string(),
                        policy_epoch: 1,
                        control_epoch: 1,
                    },
                    &d_g2,
                )
            });
            g2_enter_rx
                .recv_timeout(Duration::from_secs(3))
                .expect("Gen 2 sign-in parked in managed spawn");

            // Concurrent Gen 3 sign-in (NO revoke!) completes independently BEFORE Gen 2 releases!
            let view_g3 = coord
                .complete_native_sign_in(
                    PartitionedCredentialBundle {
                        issuer_fingerprint: fp,
                        tenant_id: "tenant_b".to_string(),
                        actor_id: "actor_b".to_string(),
                        principal_summary: "b-g3@local".to_string(),
                        bearer_assertion: "bearer_b_g3".to_string(),
                        policy_epoch: 2,
                        control_epoch: 2,
                    },
                    &data_dir,
                )
                .expect("PR1B-R1-P1-01: Gen 3 sign-in must succeed independently");
            assert!(view_g3.authenticated && !view_g3.locked);
            assert_eq!(view_g3.api_base_url.as_deref(), Some(url_b.as_str()));
            assert_eq!(spawn_idx.load(Ordering::SeqCst), 2);

            // Release Gen 2 returning Ok(child_a) -> rejected fail-closed, child_a reaped out-of-lock (0 orphans)!
            let _ = g2_rel_tx.send(());
            let g2_err = t_g2
                .join()
                .expect("join g2")
                .expect_err("superseded Gen 2 Ok(child) must fail closed");
            assert_eq!(g2_err.code, "SESSION_REVOKED_OR_LOCKED");

            let recorded = pids.lock().expect("pids").clone();
            assert_eq!(recorded.len(), 2);
            let ((pid_a, gc_a), (pid_b, gc_b)) = (recorded[0], recorded[1]);
            assert!(
                wait_os_pid_dead(pid_a, Duration::from_secs(2)),
                "superseded Gen 2 orphan child A must be reaped out-of-lock"
            );
            assert!(
                wait_os_pid_dead(gc_a, Duration::from_secs(2)),
                "superseded Gen 2 orphan grandchild A must be reaped"
            );
            assert!(is_os_pid_alive(pid_b), "Gen 3 live child B must stay alive");
            let (live_creds, _) = coord
                .require_authenticated_credentials()
                .expect("Gen 3 session remains authenticated");
            assert_eq!(live_creds.api_base_url, url_b);
            assert_eq!(live_creds.bearer_assertion.as_deref(), Some("bearer_b_g3"));

            coord.handle_app_exit();
            assert!(wait_os_pid_dead(pid_b, Duration::from_secs(2)));
            assert!(wait_os_pid_dead(gc_b, Duration::from_secs(2)));
            stop.store(true, Ordering::SeqCst);
            srv_a.join().expect("join srv a");
            srv_b.join().expect("join srv b");
        }
    }

    // =========================================================================
    // W4 PR-a Immutable Negative Evals (`E-W4A-02` .. `E-W4A-08` + `R2-S2-01`)
    // =========================================================================

    struct TestAtomicClock {
        ms: Arc<std::sync::atomic::AtomicU64>,
    }

    impl TestAtomicClock {
        fn new(initial: u64) -> (Arc<Self>, Arc<std::sync::atomic::AtomicU64>) {
            let ms = Arc::new(std::sync::atomic::AtomicU64::new(initial));
            (Arc::new(Self { ms: Arc::clone(&ms) }), ms)
        }
    }

    impl plane1_runtime::MonotonicClock for TestAtomicClock {
        fn elapsed_ms(&self) -> u64 {
            self.ms.load(Ordering::Acquire)
        }
    }

    fn spawn_ok_plane1_mock_server() -> (u16, Arc<AtomicBool>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock server");
        let port = listener.local_addr().expect("addr").port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            let mut workers = Vec::new();
            while !stop_c.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let stop_w = Arc::clone(&stop_c);
                        workers.push(thread::spawn(move || {
                            let req = read_http_request_head(&mut stream);
                            if req.starts_with("GET /api/plane1/health") {
                                let body =
                                    r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                write_http_and_close(&mut stream, resp.as_bytes());
                            } else if req.starts_with("GET /api/plane1/ip01/status-events") {
                                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"ok\":true}\n\n";
                                let _ = stream.write_all(head.as_bytes());
                                let _ = stream.flush();
                                while !stop_w.load(Ordering::SeqCst) {
                                    thread::sleep(Duration::from_millis(15));
                                }
                                let _ = stream.shutdown(Shutdown::Write);
                            } else {
                                let body = r#"{"ok":true,"woken":true}"#;
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                write_http_and_close(&mut stream, resp.as_bytes());
                            }
                        }));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });
        (port, stop, handle)
    }

    #[cfg(unix)]
    fn spawn_slow_sigterm_pgroup_child(delay_secs: &str) -> (plane1_runtime::ManagedChildGuard, u32) {
        use std::os::unix::process::CommandExt;
        let script = format!(
            "trap 'sleep {}; exit 0' TERM; while true; do sleep 1; done",
            delay_secs
        );
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", &script])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        cmd.process_group(0);
        let child = cmd.spawn().expect("spawn slow-sigterm child");
        let pid = child.id();
        // Give /bin/sh brief moment to install the TERM trap before returning
        thread::sleep(Duration::from_millis(40));
        (plane1_runtime::ManagedChildGuard::new(child), pid)
    }

    #[cfg(unix)]
    #[test]
    fn test_e_w4a_02_idle_hibernation_reaps_managed_and_never_kills_external() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        // Part A: Managed runtime hibernates cleanly once idle >= threshold, reaping process group
        let (clock, clock_ms) = TestAtomicClock::new(1_000);
        let pids = Arc::new(Mutex::new(Vec::<(u32, u32)>::new()));
        let pids_c = Arc::clone(&pids);
        let tmp_root = tmp.path().to_path_buf();
        let url_c = url.clone();
        let rt_managed = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            50,
            2_500,
            move |_dir| {
                let (child, pid, gc_pid, _t, _r) =
                    spawn_test_pgroup_child(&tmp_root, "e_w4a_02_managed", false);
                pids_c.lock().expect("pids").push((pid, gc_pid));
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret("p1hcsec", 32)
                        .expect("hmac"),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord_managed = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-02-m"))),
            rt_managed,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-02-managed");
        let view = coord_managed
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a@local".to_string(),
                    bearer_assertion: "bearer_w4a_02".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in managed");
        assert!(view.authenticated);
        assert_eq!(
            coord_managed.runtime().diagnostics_snapshot().lifecycle_phase,
            RuntimeLifecyclePhase::RunningManaged
        );

        // Before idle threshold -> SkippedNotIdleYet
        clock_ms.store(1_030, Ordering::Release);
        assert!(matches!(
            coord_managed.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::SkippedNotIdleYet { .. }
        ));
        let (pid_m, gc_m) = pids.lock().expect("pids")[0];
        assert!(is_os_pid_alive(pid_m));

        // Past idle threshold -> Hibernated + child & grandchild fully reaped
        clock_ms.store(1_060, Ordering::Release);
        let outcome = coord_managed.maybe_hibernate_if_idle();
        assert!(matches!(outcome, HibernateCheckOutcome::Hibernated { .. }));
        assert!(wait_os_pid_dead(pid_m, Duration::from_secs(2)));
        assert!(wait_os_pid_dead(gc_m, Duration::from_secs(2)));
        let diag = coord_managed.runtime().diagnostics_snapshot();
        assert_eq!(diag.lifecycle_phase, RuntimeLifecyclePhase::Hibernated);
        assert_eq!(diag.hibernation_count, 1);

        // Part B: External runtime NEVER hibernates and external server remains reachable
        let (ext_clock, ext_clock_ms) = TestAtomicClock::new(1_000);
        let rt_ext = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            ext_clock,
            50,
            2_500,
            |_dir| panic!("external test must not spawn managed child"),
        ));
        let ext_token = "p1tok_external_e_w4a_02_keepalive_000000000000";
        rt_ext
            .ensure_external_started(&url, ext_token, None)
            .expect("attach external");
        let coord_ext = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-02-e"))),
            rt_ext,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp_e = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-02-external");
        coord_ext
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp_e,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a-ext@local".to_string(),
                    bearer_assertion: "bearer_w4a_ext".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in external");
        ext_clock_ms.store(90_000, Ordering::Release);
        assert_eq!(
            coord_ext.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::SkippedExternal
        );
        assert_eq!(
            coord_ext.runtime().diagnostics_snapshot().lifecycle_phase,
            RuntimeLifecyclePhase::RunningExternal
        );
        plane1_runtime::probe_loopback_runtime_health(
            &url,
            ext_token,
            Duration::from_secs(2),
        )
        .expect("external runtime must remain healthy after idle check");

        coord_managed.handle_app_exit();
        coord_ext.handle_app_exit();
        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
    }

    #[cfg(unix)]
    #[test]
    fn test_e_w4a_03_active_traffic_blocks_hibernation_passive_inspect_does_not_reset_clock_and_zero_abba_deadlock()
    {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let cache_root = tmp.path().join("app-cache").join(CACHE_SUBDIR_NAME);
        let forbidden = vec![tmp.path().join("auth-e-w4a-03"), data_dir.clone()];
        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        let (clock, clock_ms) = TestAtomicClock::new(1_000);
        let pids = Arc::new(Mutex::new(Vec::<(u32, u32)>::new()));
        let pids_c = Arc::clone(&pids);
        let tmp_root = tmp.path().to_path_buf();
        let url_c = url.clone();
        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            50,
            2_500,
            move |_dir| {
                let (child, pid, gc_pid, _t, _r) =
                    spawn_test_pgroup_child(&tmp_root, "e_w4a_03", false);
                pids_c.lock().expect("pids").push((pid, gc_pid));
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret("p1hcsec", 32)
                        .expect("hmac"),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-03"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-03");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a03@local".to_string(),
                    bearer_assertion: "bearer_w4a_03".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in");

        // 1. Active fetch blocks hibernation even past idle threshold
        let fetch_dispatch = coord
            .authorize_and_reserve_fetch(Some("req_block_hib_1"))
            .expect("reserve fetch");
        clock_ms.store(1_500, Ordering::Release);
        assert_eq!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::BlockedByActiveTraffic {
                active_fetches: 1,
                active_sse: 0
            }
        );
        drop(fetch_dispatch); // Drop unregisters fetch & updates wait-free activity timestamp to 1_500!

        // 2. Active SSE blocks hibernation even past idle threshold
        let sse_dispatch = coord
            .authorize_and_reserve_sse(Some("sse_block_hib_1"))
            .expect("reserve sse");
        clock_ms.store(2_000, Ordering::Release);
        assert_eq!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::BlockedByActiveTraffic {
                active_fetches: 0,
                active_sse: 1
            }
        );
        drop(sse_dispatch); // Drop unregisters SSE & updates activity timestamp to 2_000!

        // 3. Concurrent multi-threaded stress: watchdog vs rapid fetch/SSE reserve+drop & touch_activity (0 AB-BA deadlock!)
        coord.runtime().set_idle_timeout_ms_for_test(10_000);
        let stress_done = Arc::new(AtomicBool::new(false));
        let mut handles = Vec::new();
        for tid in 0..2 {
            let c = Arc::clone(&coord);
            handles.push(thread::spawn(move || {
                for i in 0..150 {
                    let id = format!("req_stress_{}_{}", tid, i);
                    if let Ok(d) = c.authorize_and_reserve_fetch(Some(&id)) {
                        c.runtime().touch_activity();
                        drop(d);
                    }
                }
            }));
        }
        for tid in 0..2 {
            let c = Arc::clone(&coord);
            handles.push(thread::spawn(move || {
                for i in 0..150 {
                    let id = format!("sse_stress_{}_{}", tid, i);
                    if let Ok(d) = c.authorize_and_reserve_sse(Some(&id)) {
                        c.runtime().touch_activity();
                        drop(d);
                    }
                }
            }));
        }
        let c_wd = Arc::clone(&coord);
        let done_c = Arc::clone(&stress_done);
        let wd_handle = thread::spawn(move || {
            while !done_c.load(Ordering::Acquire) {
                let _ = c_wd.maybe_hibernate_if_idle();
                let _ = c_wd.runtime().diagnostics_snapshot();
            }
        });
        for h in handles {
            h.join().expect("stress worker must complete without AB-BA deadlock");
        }
        stress_done.store(true, Ordering::Release);
        wd_handle.join().expect("watchdog stress thread must complete");

        // 4. Passive Inspect MUST NOT reset idle timer -> hibernation fires on schedule!
        //    PR-A-S2-01: When active & unlocked, Inspect also populates sanitized refreshed_session_view
        //    WITHOUT calling touch_activity(), and returns None once hibernated WITHOUT waking!
        coord.runtime().set_idle_timeout_ms_for_test(50);
        clock_ms.store(3_000, Ordering::Release);
        coord.runtime().touch_activity();
        for step in [3_020, 3_040, 3_055] {
            clock_ms.store(step, Ordering::Release);
            let snap = coord
                .handle_runtime_hygiene(
                    RuntimeHygieneAction::Inspect,
                    &cache_root,
                    &forbidden,
                    &data_dir,
                    true,
                )
                .expect("passive inspect");
            assert_eq!(snap.lifecycle_phase, RuntimeLifecyclePhase::RunningManaged);
            let refreshed = snap
                .refreshed_session_view
                .as_ref()
                .expect("active Inspect must populate sanitized refreshed_session_view (PR-A-S2-01)");
            assert!(refreshed.authenticated && !refreshed.locked);
            assert_eq!(refreshed.api_base_url.as_deref(), Some(url.as_str()));
        }
        assert!(
            coord.runtime().idle_elapsed_ms() >= 55,
            "Passive Inspect must NEVER reset last_activity_elapsed_ms"
        );
        assert!(matches!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::Hibernated { .. }
        ));
        let hibernated_inspect = coord
            .handle_runtime_hygiene(
                RuntimeHygieneAction::Inspect,
                &cache_root,
                &forbidden,
                &data_dir,
                true,
            )
            .expect("passive inspect while hibernated");
        assert_eq!(
            hibernated_inspect.lifecycle_phase,
            RuntimeLifecyclePhase::Hibernated
        );
        assert!(
            hibernated_inspect.refreshed_session_view.is_none(),
            "Inspect while Hibernated must return refreshed_session_view=None and NEVER wake"
        );

        coord.handle_app_exit();
        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
    }

    #[cfg(unix)]
    #[test]
    fn test_e_w4a_04_slow_reap_barrier_serializes_wake_independent_budget_and_r2_s2_01_fail_closed()
    {
        use std::sync::atomic::AtomicUsize;

        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        std::fs::create_dir_all(&data_dir).expect("data_dir");
        let persisted_marker = data_dir.join("wb30-state.json");
        std::fs::write(&persisted_marker, r#"{"persisted":true}"#).expect("write persisted state");
        let cache_root = tmp.path().join("app-cache").join(CACHE_SUBDIR_NAME);
        let forbidden = vec![tmp.path().join("auth-e-w4a-04"), data_dir.clone()];

        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        // Also spin up a 503 unhealthy server for fake-health Fail-Closed test
        let bad_listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind 503");
        let bad_port = bad_listener.local_addr().expect("addr").port();
        let stop_bad = Arc::new(AtomicBool::new(false));
        let stop_bad_c = Arc::clone(&stop_bad);
        let bad_srv = thread::spawn(move || {
            let _ = bad_listener.set_nonblocking(true);
            while !stop_bad_c.load(Ordering::SeqCst) {
                if let Ok((mut s, _)) = bad_listener.accept() {
                    let _ = read_http_request_head(&mut s);
                    let resp = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                    write_http_and_close(&mut s, resp);
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });

        let (clock, clock_ms) = TestAtomicClock::new(1_000);
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let spawn_count_c = Arc::clone(&spawn_count);
        let old_pid_slot = Arc::new(Mutex::new(0u32));
        let old_pid_slot_c = Arc::clone(&old_pid_slot);
        let old_pid_dead_on_respawn = Arc::new(AtomicBool::new(false));
        let old_pid_dead_on_respawn_c = Arc::clone(&old_pid_dead_on_respawn);
        let tmp_root = tmp.path().to_path_buf();
        let url_c = url.clone();
        let bad_url = format!("http://127.0.0.1:{}", bad_port);

        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            50,
            2_500,
            move |_dir| {
                let n = spawn_count_c.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // Initial child traps SIGTERM and delays 400ms before exiting!
                    let (child, pid) = spawn_slow_sigterm_pgroup_child("0.4");
                    *old_pid_slot_c.lock().expect("old pid") = pid;
                    return Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: url_c.clone(),
                        session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                            .expect("tok1"),
                        human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                            "p1hcsec", 32,
                        )
                        .expect("hmac1"),
                        child,
                        runtime_pid: Some(pid),
                    });
                }
                if n == 1 {
                    // G-P1-01 assertion: At the exact moment wake child #2 spawns, old_pid MUST ALREADY be ESRCH!
                    let prev_pid = *old_pid_slot_c.lock().expect("old pid");
                    #[cfg(target_os = "macos")]
                    {
                        let rc = unsafe { libc::kill(prev_pid as libc::pid_t, 0) };
                        let errno = std::io::Error::last_os_error().raw_os_error();
                        assert_eq!(rc, -1, "old PID {} must already be reaped before respawn", prev_pid);
                        assert_eq!(
                            errno,
                            Some(libc::ESRCH),
                            "kill(old_pid, 0) must return ESRCH before respawn"
                        );
                    }
                    #[cfg(not(target_os = "macos"))]
                    assert!(!is_os_pid_alive(prev_pid));
                    old_pid_dead_on_respawn_c.store(true, Ordering::Release);

                    // P1-03: Simulate 350ms cold start (> 200ms HTTP request timeout_ms!)
                    thread::sleep(Duration::from_millis(350));
                    let (child, pid, _gc, _t, _r) =
                        spawn_test_pgroup_child(&tmp_root, "e_w4a_04_woken", false);
                    return Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: url_c.clone(),
                        session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                            .expect("tok2"),
                        human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                            "p1hcsec", 32,
                        )
                        .expect("hmac2"),
                        child,
                        runtime_pid: Some(pid),
                    });
                }
                // Spawn #2: Fake health 503 -> Fail-Closed!
                let (child, pid, _gc, _t, _r) =
                    spawn_test_pgroup_child(&tmp_root, "e_w4a_04_bad503", false);
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: bad_url.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok3"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret("p1hcsec", 32)
                        .expect("hmac3"),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-04"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-04");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a04@local".to_string(),
                    bearer_assertion: "bearer_w4a_04".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in");
        let tok_before = coord
            .runtime()
            .active_session_token_for_test()
            .expect("initial token");

        // Trigger slow hibernation on background thread, then immediately launch concurrent fetch + WakeManagedRuntime!
        clock_ms.store(2_000, Ordering::Release);
        let c_hib = Arc::clone(&coord);
        let hib_thread = thread::spawn(move || c_hib.maybe_hibernate_if_idle());

        // Wait briefly until hibernation has entered `Hibernated/Hibernating` (while 400ms reap is still active!)
        let wait_start = Instant::now();
        while !coord.runtime().is_hibernated_for_test()
            && wait_start.elapsed() < Duration::from_secs(2)
        {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(coord.runtime().is_hibernated_for_test());

        // Overlapping wake: short HTTP timeout_ms=200ms (< 350ms wake!) + concurrent WakeManagedRuntime
        let c_fetch = Arc::clone(&coord);
        let fetch_thread = thread::spawn(move || {
            let req = DesktopApiFetchRequest {
                method: "GET".to_string(),
                path: "/api/plane1/tasks".to_string(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                client_request_id: Some("req_w4a_04_wake".to_string()),
                timeout_ms: Some(200),
            };
            let entry_deadline = compute_ipc_deadline(req.timeout_ms, "IPC_FETCH_TIMEOUT")?;
            let dispatch = c_fetch.authorize_and_reserve_fetch(req.client_request_id.as_deref())?;
            assert!(matches!(dispatch, AuthorizedDispatch::NeedsWake { .. }));
            c_fetch.execute_authorized_fetch(dispatch, &req, entry_deadline)
        });
        let c_wake = Arc::clone(&coord);
        let cr_c = cache_root.clone();
        let fb_c = forbidden.clone();
        let dd_c = data_dir.clone();
        let wake_thread = thread::spawn(move || {
            c_wake.handle_runtime_hygiene(
                RuntimeHygieneAction::WakeManagedRuntime,
                &cr_c,
                &fb_c,
                &dd_c,
                true,
            )
        });

        let hib_outcome = hib_thread.join().expect("join hib");
        assert!(matches!(hib_outcome, HibernateCheckOutcome::Hibernated { .. }));
        let fetch_res = fetch_thread
            .join()
            .expect("join fetch")
            .expect("P1-03: HTTP request with 200ms I/O timeout must succeed after 350ms wake");
        assert_eq!(fetch_res.status, 200);
        let wake_snap = wake_thread
            .join()
            .expect("join wake")
            .expect("concurrent WakeManagedRuntime must coalesce cleanly");
        assert_eq!(wake_snap.lifecycle_phase, RuntimeLifecyclePhase::RunningManaged);
        assert!(wake_snap.refreshed_session_view.is_some());
        assert!(old_pid_dead_on_respawn.load(Ordering::Acquire));
        assert_eq!(
            spawn_count.load(Ordering::SeqCst),
            2,
            "Concurrent fetch + wake MUST coalesce into a single respawn (0 dual-alive)"
        );
        let tok_after = coord
            .runtime()
            .active_session_token_for_test()
            .expect("new token");
        assert_ne!(tok_after, tok_before, "Wake must mint fresh CSPRNG session_token");
        assert_eq!(
            std::fs::read_to_string(&persisted_marker).expect("persisted state intact"),
            r#"{"persisted":true}"#
        );

        // Part B: Fake health 503 fails closed on wake
        clock_ms.store(3_000, Ordering::Release);
        assert!(matches!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::Hibernated { .. }
        ));
        let bad_req = DesktopApiFetchRequest {
            method: "GET".to_string(),
            path: "/api/plane1/tasks".to_string(),
            headers: BTreeMap::new(),
            body: None,
            body_base64: None,
            client_request_id: Some("req_w4a_04_bad503".to_string()),
            timeout_ms: Some(1_000),
        };
        let bad_dispatch = coord
            .authorize_and_reserve_fetch(bad_req.client_request_id.as_deref())
            .expect("reserve bad503");
        let bad_err = coord
            .execute_authorized_fetch(
                bad_dispatch,
                &bad_req,
                compute_ipc_deadline(bad_req.timeout_ms, "IPC_FETCH_TIMEOUT").expect("dl"),
            )
            .expect_err("503 health must fail closed");
        assert_eq!(bad_err.code, "RUNTIME_UNHEALTHY");
        assert!(coord.runtime().is_hibernated_for_test());

        // Part C (R2-S2-01): ReapBarrier timeout rejects spawn Fail-Closed (`RUNTIME_REAP_TIMEOUT`) with 0 spawn!
        let canonical_dir = std::fs::canonicalize(&data_dir).expect("canonical data dir");
        coord.runtime().set_reap_barrier_timeout_ms_for_test(120);
        let stuck_barrier = coord.runtime().inject_reap_barrier_for_test(canonical_dir);
        let spawns_before_timeout = spawn_count.load(Ordering::SeqCst);
        let timeout_err = coord
            .handle_runtime_hygiene(
                RuntimeHygieneAction::WakeManagedRuntime,
                &cache_root,
                &forbidden,
                &data_dir,
                true,
            )
            .expect_err("R2-S2-01: stuck reap barrier must reject spawn Fail-Closed");
        assert_eq!(timeout_err.code, "RUNTIME_REAP_TIMEOUT");
        assert_eq!(
            spawn_count.load(Ordering::SeqCst),
            spawns_before_timeout,
            "R2-S2-01: MUST NEVER spawn a second managed child when reap barrier timed out"
        );
        stuck_barrier.signal_done();

        coord.handle_app_exit();
        stop_srv.store(true, Ordering::SeqCst);
        stop_bad.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
        bad_srv.join().expect("join bad srv");
    }

    #[cfg(unix)]
    #[test]
    fn test_e_w4a_05_locked_revoked_exiting_never_wakes_and_mid_wake_revoke_counts_cancelled_handles_zero_orphans()
    {
        use std::sync::atomic::AtomicUsize;

        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let cache_root = tmp.path().join("app-cache").join(CACHE_SUBDIR_NAME);
        let forbidden = vec![tmp.path().join("auth-e-w4a-05"), data_dir.clone()];
        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        // Scenario 1: Mid-wake concurrent revoke counts cancelled fetch + SSE handles & reaps orphan child!
        let (clock, clock_ms) = TestAtomicClock::new(1_000);
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let spawn_count_c = Arc::clone(&spawn_count);
        let (wake_enter_tx, wake_enter_rx) = mpsc::channel::<()>();
        let (wake_rel_tx, wake_rel_rx) = mpsc::channel::<()>();
        let wake_rel_rx = Arc::new(Mutex::new(wake_rel_rx));
        let orphan_pids = Arc::new(Mutex::new(None::<(u32, u32)>));
        let orphan_pids_c = Arc::clone(&orphan_pids);
        let tmp_root = tmp.path().to_path_buf();
        let url_c = url.clone();

        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            50,
            2_500,
            move |_dir| {
                let n = spawn_count_c.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    let (child, pid, _gc, _t, _r) =
                        spawn_test_pgroup_child(&tmp_root, "e_w4a_05_init", false);
                    return Ok(plane1_runtime::ManagedSpawnLaunch {
                        api_base_url: url_c.clone(),
                        session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                            .expect("tok"),
                        human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                            "p1hcsec", 32,
                        )
                        .expect("hmac"),
                        child,
                        runtime_pid: Some(pid),
                    });
                }
                let _ = wake_enter_tx.send(());
                let _ = wake_rel_rx
                    .lock()
                    .expect("rel")
                    .recv_timeout(Duration::from_secs(5));
                let (child, pid, gc_pid, _t, _r) =
                    spawn_test_pgroup_child(&tmp_root, "e_w4a_05_orphan", false);
                *orphan_pids_c.lock().expect("orphan") = Some((pid, gc_pid));
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok2"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                        "p1hcsec", 32,
                    )
                    .expect("hmac2"),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-05"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-05");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a05@local".to_string(),
                    bearer_assertion: "bearer_w4a_05".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in");

        // Hibernate managed runtime
        clock_ms.store(2_000, Ordering::Release);
        assert!(matches!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::Hibernated { .. }
        ));

        // Synchronously reserve BOTH 1 fetch AND 1 SSE BEFORE spawn_blocking (Bugbot #5108749388!)
        let fetch_dispatch = coord
            .authorize_and_reserve_fetch(Some("req_mid_wake_revoke"))
            .expect("reserve fetch");
        let sse_dispatch = coord
            .authorize_and_reserve_sse(Some("sse_mid_wake_revoke"))
            .expect("reserve sse");
        assert!(matches!(fetch_dispatch, AuthorizedDispatch::NeedsWake { .. }));
        assert!(matches!(sse_dispatch, AuthorizedDispatch::NeedsWake { .. }));
        assert_eq!(coord.fetch_registry().active_count(), 1);
        assert_eq!(coord.sse_registry().active_count(), 1);

        let c_fetch = Arc::clone(&coord);
        let fetch_thread = thread::spawn(move || {
            let req = DesktopApiFetchRequest {
                method: "GET".to_string(),
                path: "/api/plane1/tasks".to_string(),
                headers: BTreeMap::new(),
                body: None,
                body_base64: None,
                client_request_id: Some("req_mid_wake_revoke".to_string()),
                timeout_ms: Some(2_000),
            };
            c_fetch.execute_authorized_fetch(
                fetch_dispatch,
                &req,
                compute_ipc_deadline(req.timeout_ms, "IPC_FETCH_TIMEOUT").expect("dl"),
            )
        });
        wake_enter_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("fetch wake parked at spawn hook barrier");

        // Revoke completes BEFORE barrier releases and counts BOTH reserved handles!
        let rev = coord
            .execute_native_revoke(&NativeAuthSheetRequest {
                issuer_fingerprint: fp.clone(),
                mode: Some("revoke".to_string()),
                tenant_id: None,
                actor_id: None,
                target_control_epoch: Some(2),
                reason_code: Some("emergency_revoke".to_string()),
            })
            .expect("revoke must complete while wake is parked");
        assert!(rev.locked);
        assert_eq!(rev.cancelled_fetch_count, 1);
        assert_eq!(rev.disconnected_sse_count, 1);

        // Release spawn barrier -> wake fails closed AND orphan child is reaped cleanly!
        let _ = wake_rel_tx.send(());
        let fetch_err = fetch_thread
            .join()
            .expect("join fetch")
            .expect_err("mid-wake revoke must fail fetch");
        assert!(matches!(
            fetch_err.code.as_str(),
            "SESSION_REVOKED_OR_LOCKED" | "IPC_REQUEST_CANCELLED"
        ));
        drop(sse_dispatch);
        let (orphan_pid, orphan_gc) = orphan_pids.lock().expect("orphan").expect("spawned");
        assert!(wait_os_pid_dead(orphan_pid, Duration::from_secs(2)));
        assert!(wait_os_pid_dead(orphan_gc, Duration::from_secs(2)));

        // Subsequent requests after revoke NEVER spawn!
        let spawns_after_revoke = spawn_count.load(Ordering::SeqCst);
        assert_eq!(
            coord.authorize_and_reserve_fetch(None).unwrap_err().code,
            "SESSION_REVOKED_OR_LOCKED"
        );
        assert_eq!(
            coord
                .handle_runtime_hygiene(
                    RuntimeHygieneAction::WakeManagedRuntime,
                    &cache_root,
                    &forbidden,
                    &data_dir,
                    true,
                )
                .unwrap_err()
                .code,
            "SESSION_REVOKED_OR_LOCKED"
        );
        assert_eq!(spawn_count.load(Ordering::SeqCst), spawns_after_revoke);

        // Scenario 2: APP_EXITING never wakes & watchdog stops instantaneously
        let (clock2, clock2_ms) = TestAtomicClock::new(1_000);
        let exit_spawns = Arc::new(AtomicUsize::new(0));
        let exit_spawns_c = Arc::clone(&exit_spawns);
        let tmp_root2 = tmp.path().to_path_buf();
        let url_c2 = url.clone();
        let rt2 = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock2,
            50,
            2_500,
            move |_dir| {
                exit_spawns_c.fetch_add(1, Ordering::SeqCst);
                let (child, pid, _gc, _t, _r) =
                    spawn_test_pgroup_child(&tmp_root2, "e_w4a_05_exit", false);
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c2.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                        "p1hcsec", 32,
                    )
                    .expect("hmac"),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord2 = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-05-exit"))),
            rt2,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        coord2.start_idle_watchdog(Duration::from_secs(30));
        let fp2 = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-05-exit");
        coord2
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp2,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a05e@local".to_string(),
                    bearer_assertion: "bearer_w4a_05e".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in exit");
        clock2_ms.store(2_000, Ordering::Release);
        assert!(matches!(
            coord2.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::Hibernated { .. }
        ));
        coord2.handle_app_exit();
        assert_eq!(
            coord2.authorize_and_reserve_fetch(None).unwrap_err().code,
            "SESSION_REVOKED_OR_LOCKED"
        );
        assert_eq!(exit_spawns.load(Ordering::SeqCst), 1, "APP_EXITING must trigger 0 spawns");

        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
    }

    #[cfg(unix)]
    #[test]
    fn test_e_w4a_07_runtime_hygiene_auth_window_isolation_and_zero_secret_path_leak() {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let cache_root = tmp.path().join("app-cache").join(CACHE_SUBDIR_NAME);
        let forbidden = vec![tmp.path().join("auth-e-w4a-07"), data_dir.clone()];
        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        // 1. quick-capture window MUST be blocked from invoking desktop_runtime_hygiene
        assert_eq!(
            validate_caller_context_for_command(
                "quick-capture",
                "tauri://localhost/",
                "desktop_runtime_hygiene",
                false
            )
            .unwrap_err()
            .code,
            "UNAUTHORIZED_WINDOW_COMMAND"
        );
        assert!(validate_caller_context_for_command(
            "main",
            "tauri://localhost/",
            "desktop_runtime_hygiene",
            false
        )
        .is_ok());

        // 2. Unauthenticated session MUST return UNAUTHENTICATED
        let (clock, _clock_ms) = TestAtomicClock::new(1_000);
        let tmp_root = tmp.path().to_path_buf();
        let url_c = url.clone();
        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            1_800_000,
            2_500,
            move |_dir| {
                let (child, pid, _gc, _t, _r) =
                    spawn_test_pgroup_child(&tmp_root, "e_w4a_07", false);
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c.clone(),
                    session_token: "p1tok_secret_never_leak_hygiene_0000000000".to_string(),
                    human_confirm_hmac_secret:
                        "p1hcsec_secret_never_leak_hygiene_1111111111111111".to_string(),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-07"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        assert_eq!(
            coord
                .handle_runtime_hygiene(
                    RuntimeHygieneAction::Inspect,
                    &cache_root,
                    &forbidden,
                    &data_dir,
                    true,
                )
                .unwrap_err()
                .code,
            "UNAUTHENTICATED"
        );

        // 3. Authenticated Inspect & RunCacheCleanup -> sanitized JSON + macOS host_rss_bytes > 0
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-07");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a07@local".to_string(),
                    bearer_assertion: "bearer_secret_never_leak_w4a07".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in");
        let snap = coord
            .handle_runtime_hygiene(
                RuntimeHygieneAction::RunCacheCleanup,
                &cache_root,
                &forbidden,
                &data_dir,
                true,
            )
            .expect("hygiene cleanup");
        assert!(snap.accept_first_mouse_enabled);
        assert_eq!(snap.lifecycle_phase, RuntimeLifecyclePhase::RunningManaged);
        assert_eq!(snap.cache_scope, CACHE_SCOPE_LABEL);
        assert!(snap.last_cleanup.is_some());
        #[cfg(target_os = "macos")]
        {
            assert!(snap.host_rss_bytes.unwrap_or(0) > 0, "host_rss_bytes > 0 on macOS");
        }
        let json = serde_json::to_string(&snap).expect("serialize");
        let lower = json.to_ascii_lowercase();
        for forbidden_tok in [
            "/users/",
            "session_token",
            "p1tok_secret",
            "p1hcsec_secret",
            "bearer_secret",
            "bearer",
            "hmac",
        ] {
            assert!(
                !lower.contains(forbidden_tok),
                "RuntimeHygieneSnapshot JSON must not contain '{}'",
                forbidden_tok
            );
        }

        coord.handle_app_exit();
        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
    }

    #[cfg(unix)]
    #[test]
    fn test_e_w4a_08_confirm_human_action_wakes_hibernated_blocks_hibernation_and_rejects_instance_change()
    {
        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        let (clock, clock_ms) = TestAtomicClock::new(1_000);
        let spawn_seq = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let spawn_seq_c = Arc::clone(&spawn_seq);
        let tmp_root = tmp.path().to_path_buf();
        let url_c = url.clone();
        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            50,
            2_500,
            move |_dir| {
                let tag = format!("e_w4a_08_{}", spawn_seq_c.fetch_add(1, Ordering::SeqCst));
                let (child, pid, _gc, _t, _r) = spawn_test_pgroup_child(&tmp_root, &tag, false);
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                        "p1hcsec", 32,
                    )
                    .expect("hmac"),
                    child,
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-e-w4a-08"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4a-08");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "w4a08@local".to_string(),
                    bearer_assertion: "bearer_w4a_08".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in");
        let secret_1 = coord
            .runtime()
            .active_hmac_secret_for_test()
            .expect("secret 1");

        // 1. Hibernate managed runtime -> confirm_human_action wakes automatically and signs with NEW instance secret!
        clock_ms.store(2_000, Ordering::Release);
        assert!(matches!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::Hibernated { .. }
        ));
        let receipt = coord
            .confirm_human_action_with_prompt_for_test(
                "browser_irreversible",
                "act_wake_confirm_1",
                "Approve after wake",
                "http://127.0.0.1:3000/op",
                |_, _, _, _| Ok(true),
            )
            .expect("confirm_human_action must wake hibernated runtime and mint ticket");
        let secret_2 = coord
            .runtime()
            .active_hmac_secret_for_test()
            .expect("secret 2");
        assert_ne!(secret_2, secret_1, "Woken runtime must rotate HMAC secret");
        let parts: Vec<&str> = receipt.human_confirm_ticket.split('.').collect();
        assert_eq!(parts.len(), 4);
        let signing_input = format!("{}.{}.{}", parts[0], parts[1], parts[2]);
        assert_eq!(
            parts[3],
            plane1_runtime::hmac_sha256_hex(secret_2.as_bytes(), signing_input.as_bytes()),
            "Ticket signature must match the NEW woken instance HMAC secret"
        );

        // 2. While OS dialog blocks on sync barrier, watchdog returns BlockedByHumanConfirm and NEVER kills runtime!
        let (dlg_enter_tx, dlg_enter_rx) = mpsc::channel::<()>();
        let (dlg_rel_tx, dlg_rel_rx) = mpsc::channel::<()>();
        let c_dlg = Arc::clone(&coord);
        let dlg_thread = thread::spawn(move || {
            c_dlg.confirm_human_action_with_prompt_for_test(
                "pr_merge",
                "act_block_hib_confirm",
                "Hold dialog open",
                "http://127.0.0.1:3000/pr",
                move |_, _, _, _| {
                    let _ = dlg_enter_tx.send(());
                    let _ = dlg_rel_rx.recv_timeout(Duration::from_secs(5));
                    Ok(true)
                },
            )
        });
        dlg_enter_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("dialog entered");
        let id_before_wd = coord.runtime().runtime_instance_id_for_test();
        clock_ms.store(9_000, Ordering::Release);
        assert_eq!(
            coord.maybe_hibernate_if_idle(),
            HibernateCheckOutcome::BlockedByHumanConfirm {
                in_flight_human_confirms: 1
            }
        );
        assert_eq!(coord.runtime().runtime_instance_id_for_test(), id_before_wd);
        let _ = dlg_rel_tx.send(());
        let ok_receipt = dlg_thread
            .join()
            .expect("join dlg")
            .expect("ticket must succeed once dialog closes");
        assert!(ok_receipt.approved);

        // 3. While OS dialog blocks on sync barrier, external replacement changes runtime_instance_id -> RUNTIME_INSTANCE_CHANGED!
        let (chg_enter_tx, chg_enter_rx) = mpsc::channel::<()>();
        let (chg_rel_tx, chg_rel_rx) = mpsc::channel::<()>();
        let c_chg = Arc::clone(&coord);
        let chg_thread = thread::spawn(move || {
            c_chg.confirm_human_action_with_prompt_for_test(
                "pr_merge",
                "act_stale_instance",
                "Instance changes mid-dialog",
                "http://127.0.0.1:3000/pr2",
                move |_, _, _, _| {
                    let _ = chg_enter_tx.send(());
                    let _ = chg_rel_rx.recv_timeout(Duration::from_secs(5));
                    Ok(true)
                },
            )
        });
        chg_enter_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("chg dialog entered");
        // Replace active runtime externally while dialog is open (rotates HMAC secret & bumps runtime_instance_id)
        coord
            .runtime()
            .ensure_external_started(
                &url,
                "p1tok_replaced_instance_during_dialog_000000",
                Some("p1hcsec_replaced_secret_during_dialog_111111111111"),
            )
            .expect("replace active runtime");
        let _ = chg_rel_tx.send(());
        let chg_err = chg_thread
            .join()
            .expect("join chg")
            .expect_err("runtime instance change during OS dialog MUST fail closed");
        assert_eq!(chg_err.code, "RUNTIME_INSTANCE_CHANGED");

        coord.handle_app_exit();
        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
    }

    #[test]
    fn test_pr_a_p1_02_watchdog_weak_arc_allows_drop_and_is_idempotent() {
        struct DropSentinel(Arc<AtomicBool>);
        impl Drop for DropSentinel {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }

        let tmp = TempDir::new().expect("tempdir");
        let (clock, _clock_ms) = TestAtomicClock::new(1_000);
        let dropped_flag = Arc::new(AtomicBool::new(false));
        let sentinel = DropSentinel(Arc::clone(&dropped_flag));
        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            1_800_000,
            2_500,
            move |_dir| {
                let _keep = &sentinel;
                Err(SecurityError::new("UNUSED", "unused spawner"))
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-wd-drop"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));

        // Start watchdog twice -> idempotent (single thread, zero duplicate spawn) & ONLY Weak ref held!
        coord.start_idle_watchdog(Duration::from_secs(30));
        let first_tid = coord
            .watchdog_handle
            .lock()
            .expect("watchdog_handle")
            .as_ref()
            .expect("watchdog started")
            .thread()
            .id();
        coord.start_idle_watchdog(Duration::from_secs(30));
        let second_tid = coord
            .watchdog_handle
            .lock()
            .expect("watchdog_handle")
            .as_ref()
            .expect("watchdog still present")
            .thread()
            .id();
        assert_eq!(first_tid, second_tid, "start_idle_watchdog must be idempotent");
        assert_eq!(
            Arc::strong_count(&coord),
            1,
            "Watchdog thread must hold ONLY Weak<DesktopSessionCoordinator>, never strong Arc"
        );

        // Drop Arc<DesktopSessionCoordinator> directly WITHOUT calling handle_app_exit():
        // Drop MUST run immediately, wake the 30s Condvar sleep, and join the watchdog thread!
        let drop_start = std::time::Instant::now();
        drop(coord);
        let elapsed = drop_start.elapsed();
        assert!(
            dropped_flag.load(Ordering::Acquire),
            "DesktopSessionCoordinator::drop MUST run when final strong Arc drops (zero Arc cycle)"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "Drop must wake and join sleeping watchdog promptly, took {:?}",
            elapsed
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_pr_a_p1_02_handle_app_exit_joins_watchdog_mid_reap_until_child_esrch() {
        use std::os::unix::process::CommandExt;

        let tmp = TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("plane1-runtime");
        let (port, stop_srv, srv) = spawn_ok_plane1_mock_server();
        let url = format!("http://127.0.0.1:{}", port);

        let (clock, clock_ms) = TestAtomicClock::new(1_000);
        let spawned_pid = Arc::new(Mutex::new(0u32));
        let spawned_pid_c = Arc::clone(&spawned_pid);
        let url_c = url.clone();
        let rt = Arc::new(Plane1RuntimeManager::with_clock_and_spawner_for_test(
            clock,
            50,
            2_500,
            move |_dir| {
                // Ignore SIGTERM so kill_and_wait_child_pgid exercises the full 1500ms -TERM -> -KILL reap window!
                let mut cmd = std::process::Command::new("/bin/sh");
                cmd.args(["-c", "trap '' TERM; while true; do sleep 1; done"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                cmd.process_group(0);
                let child = cmd.spawn().expect("spawn term-ignoring child");
                let pid = child.id();
                thread::sleep(Duration::from_millis(40));
                *spawned_pid_c.lock().expect("pid") = pid;
                Ok(plane1_runtime::ManagedSpawnLaunch {
                    api_base_url: url_c.clone(),
                    session_token: plane1_runtime::generate_csprng_secret("p1tok", 24)
                        .expect("tok"),
                    human_confirm_hmac_secret: plane1_runtime::generate_csprng_secret(
                        "p1hcsec", 32,
                    )
                    .expect("hmac"),
                    child: plane1_runtime::ManagedChildGuard::new(child),
                    runtime_pid: Some(pid),
                })
            },
        ));
        let coord = Arc::new(DesktopSessionCoordinator::with_components(
            Arc::new(DesktopAuthStateStore::new(tmp.path().join("auth-wd-exit-join"))),
            rt,
            Arc::new(SseStreamRegistry::new()),
            Arc::new(InFlightFetchRegistry::new()),
            Arc::new(QuickDraftStore::new()),
        ));
        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "wd-exit-join");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp,
                    tenant_id: "tenant_w4a".to_string(),
                    actor_id: "actor_w4a".to_string(),
                    principal_summary: "wdjoin@local".to_string(),
                    bearer_assertion: "bearer_wd_join".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &data_dir,
            )
            .expect("sign in");
        let old_pid = *spawned_pid.lock().expect("pid");
        assert!(old_pid > 0 && is_os_pid_alive(old_pid));

        // Start fast-polling watchdog and advance clock past idle threshold to trigger mid-reap window.
        coord.start_idle_watchdog(Duration::from_millis(15));
        clock_ms.store(2_000, Ordering::Release);

        // Wait deterministically until watchdog has taken active child and entered `Hibernating` (mid-reap).
        let wait_start = std::time::Instant::now();
        let mut caught_mid_reap = false;
        while wait_start.elapsed() < Duration::from_secs(3) {
            if coord.runtime().diagnostics_snapshot().lifecycle_phase
                == RuntimeLifecyclePhase::Hibernating
            {
                caught_mid_reap = true;
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            caught_mid_reap,
            "Watchdog must enter Hibernating mid-reap phase for slow/TERM-ignoring managed child"
        );
        assert!(
            is_os_pid_alive(old_pid),
            "Managed child PID {} must still be alive mid-reap before handle_app_exit()",
            old_pid
        );

        // Call handle_app_exit() mid-reap: MUST join watchdog until -TERM -> -KILL finishes and PID is ESRCH!
        let exit_start = std::time::Instant::now();
        coord.handle_app_exit();
        let exit_elapsed = exit_start.elapsed();
        assert!(
            exit_elapsed >= Duration::from_millis(200),
            "handle_app_exit() must block joining watchdog mid-reap instead of returning immediately ({:?})",
            exit_elapsed
        );

        // Immediately upon return (ZERO extra sleep), child PGID must be completely reaped (ESRCH)!
        #[cfg(target_os = "macos")]
        {
            let rc = unsafe { libc::kill(old_pid as libc::pid_t, 0) };
            let errno = std::io::Error::last_os_error().raw_os_error();
            assert_eq!(
                rc, -1,
                "Old managed PID {} must be fully reaped before handle_app_exit() returns",
                old_pid
            );
            assert_eq!(
                errno,
                Some(libc::ESRCH),
                "kill(old_pid, 0) must return ESRCH immediately after handle_app_exit()"
            );
        }
        #[cfg(not(target_os = "macos"))]
        assert!(!is_os_pid_alive(old_pid));

        stop_srv.store(true, Ordering::SeqCst);
        srv.join().expect("join srv");
    }

    #[test]
    fn test_e_w4b_01_and_e_w4b_06_coordinator_updater_auth_gate_unconfigured_and_revoke_clearing() {
        let tmp = TempDir::new().expect("tempdir");
        let coord = DesktopSessionCoordinator::new(tmp.path().join("auth-w4b"));

        // 1. Unauthenticated session MUST reject updater actions fail-closed (`UNAUTHENTICATED`)
        assert_eq!(
            coord
                .handle_updater_action(UpdaterAction::GetStatus, None, Box::new(|_| {}))
                .unwrap_err()
                .code,
            "UNAUTHENTICATED"
        );
        assert_eq!(
            coord
                .handle_updater_action(UpdaterAction::Check, None, Box::new(|_| {}))
                .unwrap_err()
                .code,
            "UNAUTHENTICATED"
        );
        assert_eq!(
            coord
                .handle_updater_action(
                    UpdaterAction::ConfirmInstallAndRelaunch {
                        pending_token: "upd_tok_none".to_string(),
                    },
                    None,
                    Box::new(|_| {}),
                )
                .unwrap_err()
                .code,
            "UNAUTHENTICATED"
        );

        // 2. Authenticate session against a live loopback health stub
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind health");
        let port = listener.local_addr().unwrap().port();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_c = Arc::clone(&stop_flag);
        listener.set_nonblocking(true).unwrap();
        let srv = thread::spawn(move || {
            while !stop_c.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = read_http_request_head(&mut stream);
                        let body = r#"{"ok":true,"status":"ok","executionMode":"byos_internal_self_use"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        write_http_and_close(&mut stream, resp.as_bytes());
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let fp = compute_issuer_fingerprint("http://127.0.0.1:3000", "w4b-coord");
        let external_url = format!("http://127.0.0.1:{}", port);
        coord
            .runtime()
            .ensure_external_started(&external_url, "p1tok_w4b_test_0123456789", None)
            .expect("attach external");
        coord
            .complete_native_sign_in(
                PartitionedCredentialBundle {
                    issuer_fingerprint: fp.clone(),
                    tenant_id: "tenant_w4b".to_string(),
                    actor_id: "actor_w4b".to_string(),
                    principal_summary: "owner@local".to_string(),
                    bearer_assertion: "bearer_w4b_coord".to_string(),
                    policy_epoch: 1,
                    control_epoch: 1,
                },
                &tmp.path().join("plane1-w4b"),
            )
            .expect("sign in");

        // 3. Default unconfigured build: Check & GetStatus return UPDATER_NOT_CONFIGURED (update_available=false);
        //    ConfirmInstallAndRelaunch hard-rejects UPDATER_NOT_CONFIGURED!
        let st = coord
            .handle_updater_action(UpdaterAction::GetStatus, None, Box::new(|_| {}))
            .expect("get_status");
        assert!(!st.configured);
        assert!(!st.update_available);
        assert_eq!(st.reason_code.as_deref(), Some("UPDATER_NOT_CONFIGURED"));

        let ck = coord
            .handle_updater_action(UpdaterAction::Check, None, Box::new(|_| {}))
            .expect("check");
        assert!(!ck.configured);
        assert!(!ck.update_available);
        assert_eq!(ck.reason_code.as_deref(), Some("UPDATER_NOT_CONFIGURED"));

        let inst_err = coord
            .handle_updater_action(
                UpdaterAction::ConfirmInstallAndRelaunch {
                    pending_token: "upd_tok_any".to_string(),
                },
                None,
                Box::new(|_| {}),
            )
            .unwrap_err();
        assert_eq!(inst_err.code, "UPDATER_NOT_CONFIGURED");

        // 4. Native revoke locks coordinator -> ALL updater actions hard-reject SESSION_REVOKED_OR_LOCKED!
        let revoke_req = NativeAuthSheetRequest {
            mode: Some("revoke".to_string()),
            issuer_fingerprint: fp,
            tenant_id: Some("tenant_w4b".to_string()),
            actor_id: Some("actor_w4b".to_string()),
            target_control_epoch: Some(2),
            reason_code: Some("w4b_revoke_test".to_string()),
        };
        coord.execute_native_revoke(&revoke_req).expect("revoke");
        assert_eq!(
            coord
                .handle_updater_action(UpdaterAction::GetStatus, None, Box::new(|_| {}))
                .unwrap_err()
                .code,
            "SESSION_REVOKED_OR_LOCKED"
        );
        assert_eq!(
            coord
                .handle_updater_action(UpdaterAction::Check, None, Box::new(|_| {}))
                .unwrap_err()
                .code,
            "SESSION_REVOKED_OR_LOCKED"
        );

        stop_flag.store(true, Ordering::SeqCst);
        let _ = srv.join();
    }
}
