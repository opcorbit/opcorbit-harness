pub mod auth_state;
pub mod ipc_gateway;
pub mod plane1_runtime;
pub mod security;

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
    ActiveRuntimeCredentials, HumanConfirmTicketReceipt, Plane1RuntimeManager,
    PLANE1_ALLOWED_ORIGINS,
};
use security::{
    inspect_capabilities_manifest, reopen_and_verify_artifact_in_dir,
    save_verified_artifact_in_dir, validate_caller_context_for_command, CapabilityAuditReport,
    SavedArtifactReceipt, SecurityError, VerifiedReopenReceipt,
};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, RunEvent, State, WebviewWindow};

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1)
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
        }
    }
}

/// Shared Desktop Host Coordinator (Fix Round 2 hardened):
/// - Owns the single shared partitioned `DesktopAuthStateStore`, `Plane1RuntimeManager`,
///   `SseStreamRegistry`, `InFlightFetchRegistry`, and `QuickDraftStore`.
/// - Enforces fail-closed auth gating across ALL business commands (fetch, SSE, confirm, artifacts, quick drafts).
/// - Performs auth verification + active handle reservation in ONE short critical section before `spawn_blocking`
///   (eliminates Bugbot #5108749388 TOCTOU race).
/// - Validates revoke scope against authoritative active session BEFORE mutating state, and ALWAYS cancels REST,
///   closes all SSE, and locks runtime even if disk lock persistence fails (Bugbot #5108749371 & #5108749376).
pub struct DesktopSessionCoordinator {
    auth_store: Arc<DesktopAuthStateStore>,
    runtime: Arc<Plane1RuntimeManager>,
    sse_registry: Arc<SseStreamRegistry>,
    fetch_registry: Arc<InFlightFetchRegistry>,
    quick_draft_store: Arc<QuickDraftStore>,
    session: Mutex<HostSessionSnapshot>,
    sign_in_gate: Mutex<()>,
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
        Self {
            auth_store: Arc::new(DesktopAuthStateStore::new(PathBuf::from(
                "/nonexistent-fail-closed-auth-state",
            ))),
            runtime,
            sse_registry: Arc::new(SseStreamRegistry::new()),
            fetch_registry: Arc::new(InFlightFetchRegistry::new()),
            quick_draft_store: Arc::new(QuickDraftStore::new()),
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
            }),
            sign_in_gate: Mutex::new(()),
        }
    }

    pub fn with_components(
        auth_store: Arc<DesktopAuthStateStore>,
        runtime: Arc<Plane1RuntimeManager>,
        sse_registry: Arc<SseStreamRegistry>,
        fetch_registry: Arc<InFlightFetchRegistry>,
        quick_draft_store: Arc<QuickDraftStore>,
    ) -> Self {
        Self {
            auth_store,
            runtime,
            sse_registry,
            fetch_registry,
            quick_draft_store,
            session: Mutex::new(HostSessionSnapshot::default()),
            sign_in_gate: Mutex::new(()),
        }
    }

    /// P1-09: Debug/test-ONLY opt-in fixture hook for `verify-native-tauri-webview.mjs` Scenarios A/B/C.
    /// Completely compiled OUT in `--release` builds so release remains 100% default-deny!
    #[cfg(any(test, debug_assertions))]
    pub fn maybe_seed_debug_test_auth_session(&self) {
        if std::env::var("OPCORBIT_DESKTOP_TEST_AUTH_FIXTURE").as_deref() != Ok("1") {
            return;
        }
        let Ok(fp) = self.resolve_target_issuer_fingerprint(None) else {
            return;
        };
        let now_ms = now_epoch_ms();
        let _ = self
            .auth_store
            .keychain()
            .put_bundle(PartitionedCredentialBundle {
                issuer_fingerprint: fp.clone(),
                tenant_id: "tenant_synth_001".to_string(),
                actor_id: "owner_test_fixture".to_string(),
                principal_summary: "owner@debug-fixture".to_string(),
                bearer_assertion: "bearer_debug_fixture_only".to_string(),
                policy_epoch: 2,
                control_epoch: 2,
            });
        let _ = self.auth_store.mark_session_active_dirty(&fp, 1, now_ms);
        let _ = self.auth_store.mark_clean_exit(&fp, 1, now_ms.saturating_add(1));
    }

    pub fn auth_store(&self) -> &Arc<DesktopAuthStateStore> {
        &self.auth_store
    }

    pub fn runtime(&self) -> &Arc<Plane1RuntimeManager> {
        &self.runtime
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

    fn resolve_target_issuer_fingerprint(&self, explicit: Option<&str>) -> Result<String, SecurityError> {
        if let Some(fp) = explicit {
            return validate_issuer_fingerprint(fp);
        }
        if let Ok(guard) = self.session.lock() {
            if let Some(ref active_fp) = guard.active_issuer_fingerprint {
                return Ok(active_fp.clone());
            }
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

    /// Evaluates startup / current desktop session state strictly fail-closed (P0-01):
    /// 1. If `locked == true` or active partition has `pending_revoke.json`, NEVER calls `ensure_started`
    ///    or restarts the runtime; immediately returns a locked, unauthenticated `SanitizedSessionView`.
    /// 2. Only enters `authenticated = true` after `auth_store.activate_auto_auth_session` succeeds
    ///    (verified `Clean` marker + stored Keychain credentials + 0 revoke locks + atomic `Dirty` write).
    /// 3. Empty Keychain / missing marker returns `authenticated: false, locked: false` (0 business requests).
    /// 4. Crash restart (`Dirty` / `Corrupted` marker) returns `authenticated: false, locked: true`.
    pub fn get_session_state(&self, data_dir: &Path) -> Result<SanitizedSessionView, SecurityError> {
        let now_ms = now_epoch_ms();
        let target_fp = self.resolve_target_issuer_fingerprint(None)?;

        let mut guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;

        // Bugbot #5108560252 + #5108749403: If startup failed closed or already locked,
        // NEVER call ensure_started or restart runtime!
        if guard.startup_lock_error.is_some() || guard.locked {
            let summary = if guard.startup_lock_error.is_none() {
                self.auth_store.summarize_partition(&target_fp).ok()
            } else {
                None
            };
            return Ok(SanitizedSessionView {
                connected: false,
                runtime_connected: false,
                authenticated: false,
                locked: true,
                lock_reason: guard
                    .startup_lock_error
                    .clone()
                    .or_else(|| guard.lock_reason.clone())
                    .or_else(|| summary.as_ref().and_then(|s| s.lock_reason.clone())),
                session_generation: guard.session_generation,
                issuer_fingerprint: if guard.startup_lock_error.is_none() {
                    Some(target_fp)
                } else {
                    None
                },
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
                clean_exit_state: summary
                    .as_ref()
                    .map(|s| s.clean_exit_status.as_str().to_string())
                    .unwrap_or_else(|| "dirty".to_string()),
                pending_revoke_locked: summary
                    .as_ref()
                    .map(|s| s.pending_revoke_locked)
                    .unwrap_or(true),
            });
        }

        // Check partition revoke lock BEFORE touching runtime.
        let summary = self.auth_store.summarize_partition(&target_fp)?;
        if summary.pending_revoke_locked {
            guard.authenticated = false;
            guard.locked = true;
            guard.lock_reason = summary.lock_reason.clone();
            guard.active_issuer_fingerprint = Some(target_fp.clone());
            return Ok(SanitizedSessionView {
                connected: false,
                runtime_connected: false,
                authenticated: false,
                locked: true,
                lock_reason: summary.lock_reason,
                session_generation: guard.session_generation,
                issuer_fingerprint: Some(target_fp),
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
                clean_exit_state: summary.clean_exit_status.as_str().to_string(),
                pending_revoke_locked: true,
            });
        }

        // If this process already holds a verified authenticated session for this partition,
        // ensure runtime is healthy and return sanitized authenticated view.
        if guard.authenticated
            && guard.active_issuer_fingerprint.as_deref() == Some(target_fp.as_str())
            && summary.has_credentials
        {
            let gen = guard.session_generation;
            drop(guard);
            return self.runtime.ensure_started_with_auth_summary(
                data_dir,
                Some(&summary),
                true,
                gen,
            );
        }

        // Attempt silent auto-auth strictly via `activate_auto_auth_session` (requires Clean + Keychain + 0 locks).
        match self.auth_store.evaluate_auto_auth_eligibility(&target_fp)? {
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
                // Keep authenticated=false until runtime health handshake succeeds!
                guard.authenticated = false;
                guard.locked = false;
                guard.lock_reason = None;
                guard.active_tenant_id = Some(bundle.tenant_id.clone());
                guard.active_actor_id = Some(bundle.actor_id.clone());
                guard.active_control_epoch = bundle.control_epoch.max(1);
                drop(guard);

                let post_summary = self.auth_store.summarize_partition(&target_fp)?;
                let view = match self.runtime.ensure_started_with_auth_summary(
                    data_dir,
                    Some(&post_summary),
                    true,
                    next_gen,
                ) {
                    Ok(v) => v,
                    Err(err) => {
                        if let Ok(mut g) = self.session.lock() {
                            if g.session_generation == next_gen {
                                g.authenticated = false;
                                g.locked = true;
                                g.lock_reason = Some(err.code.clone());
                            }
                        }
                        self.runtime.lock_session_fail_closed(err.code.clone());
                        return Err(err);
                    }
                };
                // Re-check generation before publishing authenticated=true
                {
                    let mut g = self.session.lock().map_err(|_| {
                        SecurityError::new(
                            "SESSION_LOCK_POISONED",
                            "Desktop session state mutex poisoned",
                        )
                    })?;
                    if g.session_generation != next_gen || g.locked {
                        self.runtime
                            .lock_session_fail_closed("SESSION_REVOKED_OR_LOCKED");
                        return Err(SecurityError::new(
                            "SESSION_REVOKED_OR_LOCKED",
                            "Session was revoked during auto-auth startup",
                        ));
                    }
                    g.authenticated = true;
                }
                Ok(view)
            }
            AutoAuthEligibility::Blocked {
                code,
                clean_exit_status,
                pending_revoke_locked,
                ..
            } => {
                // Distinguish unauthenticated first launch (locked=false) vs crash-dirty/corrupted/revoke (locked=true)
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

                Ok(SanitizedSessionView {
                    connected: false,
                    runtime_connected: false,
                    authenticated: false,
                    locked: is_locked,
                    lock_reason: if is_locked {
                        Some(code.to_string())
                    } else {
                        None
                    },
                    session_generation: gen,
                    issuer_fingerprint: Some(target_fp),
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
                    clean_exit_state: clean_exit_status.as_str().to_string(),
                    pending_revoke_locked,
                })
            }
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
        let _sign_in_guard = self.sign_in_gate.lock().map_err(|_| {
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

        let proposed_gen = {
            let guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            if let Some(ref startup_err) = guard.startup_lock_error {
                return Err(SecurityError::new(
                    startup_err.clone(),
                    "Desktop host is locked fail-closed due to startup directory error",
                ));
            }
            guard.session_generation.saturating_add(1).max(1)
        };

        // Atomically verify zero pending_revoke.json, persist Keychain slot, and write Dirty(effective_gen)
        let dirty_marker = self
            .auth_store
            .store_credentials_and_mark_dirty(bundle, proposed_gen, now_ms)?;
        let effective_gen = dirty_marker.session_generation;

        // Reserve generation in coordinator while keeping authenticated=false until handshake succeeds
        {
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            guard.active_issuer_fingerprint = Some(fp.clone());
            guard.session_generation = effective_gen;
            guard.authenticated = false;
            guard.locked = false;
            guard.lock_reason = None;
            guard.active_tenant_id = Some(tenant.clone());
            guard.active_actor_id = Some(actor.clone());
            guard.active_control_epoch = control_epoch;
        }

        // Controlled runtime unlock ONLY after confirming zero active revoke lock (R2-P1-11)
        self.runtime.unlock_for_new_session();

        let summary = self.auth_store.summarize_partition(&fp)?;
        let view = match self.runtime.ensure_started_with_auth_summary(
            data_dir,
            Some(&summary),
            true,
            effective_gen,
        ) {
            Ok(v) => v,
            Err(err) => {
                // Handshake failed -> keep locked=true, authenticated=false so exit NEVER flips Clean!
                if let Ok(mut guard) = self.session.lock() {
                    if guard.session_generation == effective_gen {
                        guard.authenticated = false;
                        guard.locked = true;
                        guard.lock_reason = Some(err.code.clone());
                    }
                }
                self.runtime.lock_session_fail_closed(err.code.clone());
                return Err(err);
            }
        };

        // Bugbot #5108749393: Re-verify generation & revoke state AFTER handshake before publishing auth!
        {
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            let revoke_appeared = self
                .auth_store
                .inspect_pending_revoke_lock(&fp)
                .map(|opt| opt.is_some())
                .unwrap_or(true);
            if guard.session_generation != effective_gen || guard.locked || revoke_appeared {
                guard.authenticated = false;
                guard.locked = true;
                self.runtime
                    .lock_session_fail_closed("SESSION_REVOKED_OR_LOCKED");
                return Err(SecurityError::new(
                    "SESSION_REVOKED_OR_LOCKED",
                    "Concurrent revoke invalidated sign-in before completion",
                ));
            }
            guard.authenticated = true;
            guard.locked = false;
            guard.lock_reason = None;
            guard.active_issuer_fingerprint = Some(fp);
            guard.active_tenant_id = Some(tenant);
            guard.active_actor_id = Some(actor);
            guard.active_control_epoch = control_epoch;
        }

        Ok(view)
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
        if guard.locked {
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

    /// Bugbot #5108749388: Verifies auth/generation AND synchronously reserves the REST handle
    /// in `InFlightFetchRegistry` inside ONE short critical section BEFORE `spawn_blocking`!
    pub fn authorize_and_reserve_fetch(
        &self,
        client_request_id: Option<&str>,
    ) -> Result<(ActiveRuntimeCredentials, ReservedFetchHandle), SecurityError> {
        let request_id = resolve_client_request_id(client_request_id)?;
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (_active_fp, session_gen, bundle) =
            self.verify_authenticated_under_session_lock(&guard)?;
        let creds = self.runtime.active_credentials(Some(bundle.bearer_assertion))?;
        let reserved = self.fetch_registry.reserve_fetch(request_id, session_gen)?;
        Ok((creds, reserved))
    }

    /// Bugbot #5108749388 + P1-02: Verifies auth/generation AND synchronously reserves the SSE handle
    /// in `SseStreamRegistry` inside ONE short critical section BEFORE `spawn_blocking`!
    pub fn authorize_and_reserve_sse(
        &self,
        client_stream_id: Option<&str>,
    ) -> Result<(ActiveRuntimeCredentials, ReservedSseStream), SecurityError> {
        let stream_id = resolve_client_stream_id(client_stream_id)?;
        let guard = self.session.lock().map_err(|_| {
            SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
        })?;
        let (_active_fp, session_gen, bundle) =
            self.verify_authenticated_under_session_lock(&guard)?;
        let creds = self.runtime.active_credentials(Some(bundle.bearer_assertion))?;
        let reserved = self.sse_registry.reserve_stream(stream_id, session_gen)?;
        Ok((creds, reserved))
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

    /// Ordered Native Revoke Cascade (P0-02 + Bugbot #5108749371, #5108749376, #5108749388):
    /// 0. Validate target & caller scope against authoritative active session BEFORE mutating anything!
    ///    Reject unauthenticated, all-zero fingerprint, wrong partition, or conflicting tenant/actor.
    /// 1. Freeze new operations inside `session` critical section (`gen++`, `authenticated = false`, `locked = true`).
    /// 2. Attempt atomic `begin_revoke_persist_lock`.
    /// 3. UNCONDITIONALLY cancel ALL in-flight REST, disconnect ALL SSE streams, and lock runtime
    ///    EVEN IF disk lock persistence fails (Bugbot #5108749376)!
    /// 4. Wipe partition Keychain credentials ONLY after durable lock persistence succeeded.
    pub fn execute_native_revoke(
        &self,
        req: &NativeAuthSheetRequest,
    ) -> Result<NativeAuthSheetReceipt, SecurityError> {
        let fp = validate_issuer_fingerprint(&req.issuer_fingerprint)?;
        if fp.bytes().all(|b| b == b'0') {
            return Err(SecurityError::new(
                "INVALID_ISSUER_FINGERPRINT",
                "All-zero placeholder issuerFingerprint cannot initiate native revoke",
            ));
        }
        let now_ms = now_epoch_ms();

        // Step 0 + Step 1: Validate authoritative active session FIRST, then freeze in ONE critical section!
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
            // Allow revoke when authenticated OR retrying on an already-locked active partition
            if !guard.authenticated && !guard.locked {
                return Err(SecurityError::new(
                    "UNAUTHENTICATED",
                    "Cannot initiate native revoke when session is not authenticated",
                ));
            }
            let Some(auth_tenant) = guard.active_tenant_id.clone() else {
                return Err(SecurityError::new(
                    "UNAUTHENTICATED",
                    "Active session is missing authoritative tenant scope",
                ));
            };
            let Some(auth_actor) = guard.active_actor_id.clone() else {
                return Err(SecurityError::new(
                    "UNAUTHENTICATED",
                    "Active session is missing authoritative actor scope",
                ));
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

            let min_epoch = guard.active_control_epoch.max(1);
            let effective_epoch = req.target_control_epoch.unwrap_or(min_epoch).max(min_epoch);

            // Validation passed -> NOW freeze session atomically before releasing lock!
            guard.session_generation = guard.session_generation.saturating_add(1).max(1);
            guard.authenticated = false;
            guard.locked = true;
            guard.lock_reason = Some("PENDING_REVOKE_LOCK_ACTIVE".to_string());
            (guard.session_generation, auth_tenant, auth_actor, effective_epoch)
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
        // and lock runtime EVEN IF lock persistence returned a disk/IO error!
        let cancelled_fetch_count = self.fetch_registry.cancel_all();
        let disconnected_sse_count = self.sse_registry.close_all_streams();
        let _ = self.sse_registry.close_stale_generation_streams(next_gen);
        self.runtime
            .lock_session_fail_closed("PENDING_REVOKE_LOCK_ACTIVE");

        let lock = match persist_result {
            Ok(lock) => lock,
            Err(_) => {
                // Keep locked with 0 streams & runtime stopped, do NOT wipe recovery Keychain until lock persists
                if let Ok(mut guard) = self.session.lock() {
                    guard.authenticated = false;
                    guard.locked = true;
                    guard.lock_reason = Some("REVOKE_LOCK_PERSIST_FAILED".to_string());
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

    /// Final application exit hook (`RunEvent::Exit` ONLY — Bugbot #5108749382):
    /// Immediately clears in-memory `authenticated = false`, cancels all REST & SSE streams,
    /// then flips `clean_exit_marker` from `Dirty(gen)` to `Clean(gen)` ONLY if the session
    /// was authenticated, unlocked, owned `session_generation > 0`, and has zero revoke locks.
    pub fn handle_app_exit(&self) {
        let snapshot = self.session.lock().ok().map(|mut g| {
            let snap = g.clone();
            g.authenticated = false;
            snap
        });

        let _ = self.fetch_registry.cancel_all();
        let _ = self.sse_registry.close_all_streams();

        if let Some(snap) = snapshot {
            if snap.startup_lock_error.is_none()
                && snap.authenticated
                && !snap.locked
                && snap.session_generation > 0
            {
                if let Some(fp) = snap.active_issuer_fingerprint {
                    let _ = self
                        .auth_store
                        .mark_clean_exit(&fp, snap.session_generation, now_epoch_ms());
                }
            }
        }
        self.runtime.shutdown();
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
/// Computes deadline at entry (P1-03), atomically verifies auth + reserves cancellable handle BEFORE
/// `spawn_blocking` (Bugbot #5108749388).
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_fetch(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: DesktopApiFetchRequest,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_fetch")?;
    let deadline = compute_ipc_deadline(request.timeout_ms);
    let (creds, reserved) =
        coordinator.authorize_and_reserve_fetch(request.client_request_id.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        execute_ipc_fetch_with_reserved_handle(&creds, &request, deadline, reserved)
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "IPC_FETCH_TASK_JOIN_ERROR",
            "Failed to join desktop_api_fetch task",
        )
    })?
}

/// C3 Zero-Credential SSE Open IPC (`main` window only · R2 P1-2 + P1-02):
/// Computes deadline at entry, atomically verifies auth + reserves stream handle BEFORE `spawn_blocking`!
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_sse_open(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: DesktopApiSseOpenRequest,
    on_event: Channel<DesktopSseChannelEvent>,
) -> Result<DesktopApiSseOpenResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_open")?;
    let open_deadline = compute_ipc_deadline(request.timeout_ms);
    let (creds, reserved) =
        coordinator.authorize_and_reserve_sse(request.client_stream_id.as_deref())?;
    let registry = Arc::clone(coordinator.sse_registry());
    tauri::async_runtime::spawn_blocking(move || {
        registry.open_sse_stream_with_reserved_handle(
            &creds,
            &request,
            open_deadline,
            reserved,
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

/// Independent high-risk human confirmation IPC (`main` window only · P0-02):
/// Verifies authenticated & unlocked session BEFORE dialog AND re-verifies `session_generation`
/// AFTER blocking OS dialog returns before minting HMAC ticket!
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
    let (_creds, admitted_gen) = coordinator.require_authenticated_credentials()?;
    let coord = Arc::clone(coordinator.inner());
    let mgr = Arc::clone(coordinator.runtime());
    tauri::async_runtime::spawn_blocking(move || {
        mgr.confirm_human_action_native_with_verify(&action, &action_id, &summary, &target, move || {
            coord.verify_session_generation_active(admitted_gen)
        })
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "CONFIRM_TASK_JOIN_ERROR",
            "Failed to join native confirmation dialog task",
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
            let coordinator = match resolve_auth_state_dir(app.handle()) {
                Ok(auth_dir) => Arc::new(DesktopSessionCoordinator::new(auth_dir)),
                Err(_) => Arc::new(DesktopSessionCoordinator::new_fail_closed(
                    "APP_DATA_DIR_UNAVAILABLE",
                )),
            };
            #[cfg(any(test, debug_assertions))]
            coordinator.maybe_seed_debug_test_auth_session();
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
        // Strictly minimal F05/ADR-5 2D-gated command set (EXACT 9 main + 2 quick-capture = 11 commands):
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
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;
    use tempfile::TempDir;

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
            ]
        );
        assert_eq!(
            QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS,
            &["submit_quick_draft", "hide_quick_capture"]
        );
        assert_eq!(ALLOWED_COMMANDS.len(), 11);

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
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
                            let mut buf = [0u8; 2048];
                            let n = stream.read(&mut buf).unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            if req.starts_with("GET /api/plane1/health") {
                                let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                let _ = stream.write_all(resp.as_bytes());
                                let _ = stream.flush();
                            } else if req.starts_with("GET /api/plane1/ip01/status-events") {
                                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"ok\":true}\n\n";
                                let _ = stream.write_all(head.as_bytes());
                                let _ = stream.flush();
                                while !stop_w.load(Ordering::SeqCst) {
                                    thread::sleep(Duration::from_millis(20));
                                }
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
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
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
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
                            let mut buf = [0u8; 1024];
                            let n = stream.read(&mut buf).unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            if req.starts_with("GET /api/plane1/health") {
                                let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                                let resp = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                );
                                let _ = stream.write_all(resp.as_bytes());
                                let _ = stream.flush();
                            } else {
                                let _ = stream.write_all(
                                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: ping\n\n",
                                );
                                let _ = stream.flush();
                                while !stop_w.load(Ordering::SeqCst) {
                                    thread::sleep(Duration::from_millis(20));
                                }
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
        let (creds, reserved_sse) = coord
            .authorize_and_reserve_sse(Some("sse_persist_err_001"))
            .expect("reserve sse");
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
                compute_ipc_deadline(Some(2_000)),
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
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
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
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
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
}
