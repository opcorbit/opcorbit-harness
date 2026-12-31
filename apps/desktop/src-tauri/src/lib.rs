pub mod auth_state;
pub mod ipc_gateway;
pub mod plane1_runtime;
pub mod security;

use auth_state::{
    compute_issuer_fingerprint, validate_issuer_fingerprint, AutoAuthEligibility,
    CleanExitInspectStatus, DesktopAuthStateStore, PartitionedCredentialBundle,
};
use ipc_gateway::{
    evaluate_native_auth_sheet, execute_ipc_fetch_with_registry, DesktopApiFetchRequest,
    DesktopApiFetchResponse, DesktopApiSseCloseReceipt, DesktopApiSseOpenRequest,
    DesktopApiSseOpenResponse, DesktopSseChannelEvent, HideWindowReceipt, InFlightFetchRegistry,
    NativeAuthSheetReceipt, NativeAuthSheetRequest, QuickDraftReceipt, QuickDraftStore,
    QuickDraftSubmissionRequest, SanitizedSessionView, SseStreamRegistry,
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
        }
    }
}

/// Shared Desktop Host Coordinator (P0-01 / P0-02 / Bugbot #5108560252 & #5108560259):
/// - Owns the single shared partitioned `DesktopAuthStateStore`, `Plane1RuntimeManager`,
///   `SseStreamRegistry`, and `InFlightFetchRegistry`.
/// - Enforces fail-closed auth gating across `get_desktop_session_state`, `desktop_api_fetch`,
///   `desktop_api_sse_open`, `confirm_human_action`, and `open_native_auth_sheet`.
/// - Executes ordered native revoke (freeze -> persist partition lock -> cancel REST & close all SSE -> wipe creds).
pub struct DesktopSessionCoordinator {
    auth_store: Arc<DesktopAuthStateStore>,
    runtime: Arc<Plane1RuntimeManager>,
    sse_registry: Arc<SseStreamRegistry>,
    fetch_registry: Arc<InFlightFetchRegistry>,
    quick_draft_store: Arc<QuickDraftStore>,
    session: Mutex<HostSessionSnapshot>,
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
        }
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

        // Bugbot #5108560252: If already locked fail-closed, NEVER call ensure_started or restart runtime!
        if guard.locked {
            let summary = self.auth_store.summarize_partition(&target_fp).ok();
            return Ok(SanitizedSessionView {
                connected: false,
                runtime_connected: false,
                authenticated: false,
                locked: true,
                lock_reason: guard
                    .lock_reason
                    .clone()
                    .or_else(|| summary.as_ref().and_then(|s| s.lock_reason.clone())),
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
                let bundle = self.auth_store.keychain().get_bundle(&target_fp)?;
                guard.active_issuer_fingerprint = Some(target_fp.clone());
                guard.session_generation = next_gen;
                guard.authenticated = true;
                guard.locked = false;
                guard.lock_reason = None;
                guard.active_tenant_id = bundle.as_ref().map(|b| b.tenant_id.clone());
                guard.active_actor_id = bundle.as_ref().map(|b| b.actor_id.clone());
                drop(guard);

                let post_summary = self.auth_store.summarize_partition(&target_fp)?;
                self.runtime.ensure_started_with_auth_summary(
                    data_dir,
                    Some(&post_summary),
                    true,
                    next_gen,
                )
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

    /// Interactive native sign-in helper used in Rust integration & future native auth sheet completion:
    /// stores credentials in partitioned Keychain, atomically writes `Dirty` marker with new generation,
    /// unlocks session, and starts runtime.
    pub fn complete_native_sign_in(
        &self,
        bundle: PartitionedCredentialBundle,
        data_dir: &Path,
    ) -> Result<SanitizedSessionView, SecurityError> {
        let fp = validate_issuer_fingerprint(&bundle.issuer_fingerprint)?;
        if self.auth_store.inspect_pending_revoke_lock(&fp)?.is_some() {
            return Err(SecurityError::new(
                "PENDING_REVOKE_LOCK_ACTIVE",
                "Cannot complete sign-in while pending_revoke.json lock is active",
            ));
        }
        let now_ms = now_epoch_ms();
        let tenant = bundle.tenant_id.clone();
        let actor = bundle.actor_id.clone();
        self.auth_store.keychain().put_bundle(bundle)?;

        let next_gen = {
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            let (_, existing) = self.auth_store.inspect_clean_exit_marker(&fp)?;
            let prev_gen = existing.map(|m| m.session_generation).unwrap_or(0);
            let gen = guard.session_generation.max(prev_gen).saturating_add(1);
            self.auth_store.mark_session_active_dirty(&fp, gen, now_ms)?;
            guard.active_issuer_fingerprint = Some(fp.clone());
            guard.session_generation = gen;
            guard.authenticated = true;
            guard.locked = false;
            guard.lock_reason = None;
            guard.active_tenant_id = Some(tenant);
            guard.active_actor_id = Some(actor);
            gen
        };

        let summary = self.auth_store.summarize_partition(&fp)?;
        self.runtime.ensure_started_with_auth_summary(
            data_dir,
            Some(&summary),
            true,
            next_gen,
        )
    }

    /// Unified fail-closed gate shared by `desktop_api_fetch`, `desktop_api_sse_open`,
    /// and `confirm_human_action` (P0-01): refuses ALL unauthenticated or locked callers.
    pub fn require_authenticated_credentials(
        &self,
    ) -> Result<(ActiveRuntimeCredentials, u64), SecurityError> {
        let (fp, session_gen, authenticated, locked) = {
            let guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            (
                guard.active_issuer_fingerprint.clone(),
                guard.session_generation,
                guard.authenticated,
                guard.locked,
            )
        };

        if locked {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Desktop session is locked fail-closed",
            ));
        }
        if !authenticated {
            return Err(SecurityError::new(
                "UNAUTHENTICATED",
                "Desktop session is not authenticated",
            ));
        }
        let active_fp = fp.ok_or_else(|| {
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

        let bearer = self
            .auth_store
            .keychain()
            .get_bundle(&active_fp)?
            .map(|b| b.bearer_assertion);
        let creds = self.runtime.active_credentials(bearer)?;
        Ok((creds, session_gen))
    }

    /// Ordered Native Revoke Cascade (P0-02 + Bugbot #5108560259):
    /// 1. Freeze new operations (advance `session_generation`, `authenticated = false`, `locked = true`).
    /// 2. Atomically persist `clean_exit_marker = Dirty` + `pending_revoke.json` (Breakpoint 1).
    /// 3. Cancel ALL in-flight REST requests AND disconnect ALL active/connecting SSE streams.
    /// 4. Wipe partition Keychain credentials (`wipe_credentials_for_revoke`) & lock/wipe runtime memory.
    pub fn execute_native_revoke(
        &self,
        req: &NativeAuthSheetRequest,
    ) -> Result<NativeAuthSheetReceipt, SecurityError> {
        let fp = validate_issuer_fingerprint(&req.issuer_fingerprint)?;
        let now_ms = now_epoch_ms();

        // Step 1: Freeze new operations FIRST
        let (next_gen, tenant_id, actor_id) = {
            let mut guard = self.session.lock().map_err(|_| {
                SecurityError::new("SESSION_LOCK_POISONED", "Desktop session state mutex poisoned")
            })?;
            guard.session_generation = guard.session_generation.saturating_add(1).max(1);
            guard.authenticated = false;
            guard.locked = true;
            guard.lock_reason = Some("PENDING_REVOKE_LOCK_ACTIVE".to_string());
            guard.active_issuer_fingerprint = Some(fp.clone());
            let tenant = req
                .tenant_id
                .clone()
                .or_else(|| guard.active_tenant_id.clone())
                .unwrap_or_else(|| "tenant_desktop_local".to_string());
            let actor = req
                .actor_id
                .clone()
                .or_else(|| guard.active_actor_id.clone())
                .unwrap_or_else(|| "operator_local".to_string());
            (guard.session_generation, tenant, actor)
        };

        let target_epoch = req.target_control_epoch.unwrap_or(1).max(1);
        let reason_code = req
            .reason_code
            .as_deref()
            .unwrap_or("user_stop_or_plan_only");

        // Step 2: Persist partition revoke lock BEFORE wiping credentials or clearing runtime
        let lock = self.auth_store.begin_revoke_persist_lock(
            &fp,
            &tenant_id,
            &actor_id,
            target_epoch,
            reason_code,
            next_gen,
            now_ms,
        )?;

        // Step 3: Cancel ALL in-flight REST requests & disconnect ALL SSE streams immediately
        let cancelled_fetch_count = self.fetch_registry.cancel_all();
        let disconnected_sse_count = self.sse_registry.close_all_streams();

        // Step 4: Wipe partition Keychain credentials & lock/wipe runtime in-memory secrets
        let wiped_lock = self.auth_store.wipe_credentials_for_revoke(
            &fp,
            Some(&lock.revoke_operation_id),
            now_ms.saturating_add(1),
        )?;
        self.runtime
            .lock_session_fail_closed("PENDING_REVOKE_LOCK_ACTIVE");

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
        evaluate_native_auth_sheet(&self.auth_store, req)
    }

    /// Normal application exit hook (P0-02):
    /// Closes all SSE streams & in-flight REST requests, then flips `clean_exit_marker` to `Clean`
    /// ONLY if the session is currently authenticated, unlocked, owns the active `session_generation`,
    /// and has NO active revoke lock.
    pub fn handle_app_exit(&self) {
        let _ = self.fetch_registry.cancel_all();
        let _ = self.sse_registry.close_all_streams();

        let snapshot = self.session.lock().ok().map(|g| g.clone());
        if let Some(snap) = snapshot {
            if snap.authenticated && !snap.locked && snap.session_generation > 0 {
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

fn resolve_auth_state_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("opcorbit-desktop-fallback"))
        .join("auth-state")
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
    filename: String,
    current_release_epoch: u64,
    expected_artifact_id: Option<String>,
    expected_sha256: Option<String>,
) -> Result<VerifiedReopenReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "reopen_and_verify_artifact")?;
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
/// Requires verified authenticated & unlocked session, enforces end-to-end deadline & cancellation.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_fetch(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: DesktopApiFetchRequest,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_fetch")?;
    let (creds, _gen) = coordinator.require_authenticated_credentials()?;
    let fetch_registry = Arc::clone(coordinator.fetch_registry());
    tauri::async_runtime::spawn_blocking(move || {
        execute_ipc_fetch_with_registry(&creds, &request, &fetch_registry)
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
/// Requires verified authenticated & unlocked session, pre-registers stream before connect/headers.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_sse_open(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: DesktopApiSseOpenRequest,
    on_event: Channel<DesktopSseChannelEvent>,
) -> Result<DesktopApiSseOpenResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_open")?;
    let (creds, session_gen) = coordinator.require_authenticated_credentials()?;
    let registry = Arc::clone(coordinator.sse_registry());
    tauri::async_runtime::spawn_blocking(move || {
        registry.open_sse_stream_with_emitter(&creds, &request, session_gen, move |event| {
            on_event.send(event).map_err(|err| err.to_string())
        })
    })
    .await
    .map_err(|_| {
        SecurityError::new(
            "IPC_SSE_OPEN_TASK_JOIN_ERROR",
            "Failed to join desktop_api_sse_open task",
        )
    })?
}

/// Idempotent SSE close & resource reclaim IPC (`main` window only).
#[tauri::command(rename_all = "snake_case")]
fn desktop_api_sse_close(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    stream_id: String,
) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_close")?;
    coordinator.sse_registry().close_stream(&stream_id)
}

/// Independent high-risk human confirmation IPC (`main` window only):
/// Requires verified authenticated & unlocked session before showing native OS confirmation dialog.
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
    let (_creds, _gen) = coordinator.require_authenticated_credentials()?;
    let mgr = Arc::clone(coordinator.runtime());
    tauri::async_runtime::spawn_blocking(move || {
        mgr.confirm_human_action_native(&action, &action_id, &summary, &target)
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
/// `mode = "revoke"` drives ordered lock -> cancel REST/SSE -> wipe credentials.
#[tauri::command(rename_all = "snake_case")]
fn open_native_auth_sheet(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: NativeAuthSheetRequest,
) -> Result<NativeAuthSheetReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "open_native_auth_sheet")?;
    coordinator.handle_native_auth_sheet(&request)
}

/// Quick-capture draft submission IPC (`quick-capture` window ONLY).
#[tauri::command(rename_all = "snake_case")]
fn submit_quick_draft(
    window: WebviewWindow,
    coordinator: State<'_, Arc<DesktopSessionCoordinator>>,
    request: QuickDraftSubmissionRequest,
) -> Result<QuickDraftReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "submit_quick_draft")?;
    coordinator.quick_draft_store().submit(&request)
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
            let auth_dir = resolve_auth_state_dir(app.handle());
            app.manage(Arc::new(DesktopSessionCoordinator::new(auth_dir)));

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
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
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
}
