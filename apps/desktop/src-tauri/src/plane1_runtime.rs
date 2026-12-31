use crate::auth_state::PartitionAuthStatusSummary;
use crate::ipc_gateway::{parse_bounded_http_response, SanitizedSessionView};
use crate::security::SecurityError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

pub const PLANE1_ALLOWED_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "http://127.0.0.1:*",
    "http://localhost:*",
];

pub const HUMAN_CONFIRM_TICKET_PREFIX: &str = "p1tkt.v1.";
pub const HUMAN_CONFIRM_TICKET_TTL_MS: u64 = 60_000;

const STARTUP_TIMEOUT_SECS: u64 = 15;
const SHUTDOWN_GRACE_MS: u64 = 1_500;
const HEALTH_PROBE_TIMEOUT_MS: u64 = 3_000;
const HEALTH_PROBE_MAX_BYTES: usize = 65_536;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeHealthSnapshot {
    pub execution_mode: String,
}

/// Strictly Rust-internal credentials snapshot used ONLY by Rust IPC gateway (`desktop_api_fetch`
/// and `desktop_api_sse_open`). Intentionally NOT `Serialize` so it can never cross into WebView JS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveRuntimeCredentials {
    pub api_base_url: String,
    pub session_token: String,
    pub bearer_assertion: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HumanConfirmTicketReceipt {
    pub approved: bool,
    pub action: String,
    pub action_id: String,
    pub target: String,
    pub human_confirm_ticket: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HumanConfirmTicketPayloadJson<'a> {
    v: u8,
    action: &'a str,
    #[serde(rename = "actionId")]
    action_id: &'a str,
    target: &'a str,
    nonce: &'a str,
    #[serde(rename = "issuedAtMs")]
    issued_at_ms: u64,
    #[serde(rename = "expiresAtMs")]
    expires_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
struct ReadySignal {
    ready: bool,
    host: String,
    port: u16,
    url: String,
    pid: Option<u32>,
}

struct ActiveRuntime {
    api_base_url: String,
    session_token: String,
    /// Shared out-of-band HMAC-SHA256 signing secret ONLY held by Rust & Plane1RuntimeServer.
    /// Strictly NEVER exposed to the WebView renderer!
    human_confirm_hmac_secret: String,
    execution_mode: String,
    child: Option<Child>,
    runtime_pid: Option<u32>,
}

struct RuntimeManagerInner {
    active: Option<ActiveRuntime>,
    /// Monotonic runtime instance identifier incremented on every attach/replace/shutdown/lock (P1-A / Bugbot #5109416173).
    runtime_instance_id: u64,
    next_probe_seq: u64,
    latest_completed_probe_seq: u64,
    min_valid_probe_seq: u64,
    active_handshake_session_generation: u64,
    next_attach_seq: u64,
    latest_attach_seq: u64,
    shutting_down: bool,
}

impl RuntimeManagerInner {
    fn new() -> Self {
        Self {
            active: None,
            runtime_instance_id: 0,
            next_probe_seq: 0,
            latest_completed_probe_seq: 0,
            min_valid_probe_seq: 0,
            active_handshake_session_generation: 0,
            next_attach_seq: 0,
            latest_attach_seq: 0,
            shutting_down: false,
        }
    }

    fn advance_instance_and_invalidate_probes(&mut self) {
        self.runtime_instance_id = self.runtime_instance_id.saturating_add(1);
        self.next_probe_seq = self.next_probe_seq.saturating_add(1);
        self.min_valid_probe_seq = self.next_probe_seq;
        self.latest_completed_probe_seq = self.next_probe_seq;
    }
}

pub struct Plane1RuntimeManager {
    state: Mutex<RuntimeManagerInner>,
    session_lock_reason: Mutex<Option<String>>,
}

impl Default for Plane1RuntimeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Plane1RuntimeManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(RuntimeManagerInner::new()),
            session_lock_reason: Mutex::new(None),
        }
    }

    /// Checks shutdown, session lock, and superseded handshake generation under `self.state.lock()`.
    fn check_runtime_mutation_guard(
        &self,
        inner: &RuntimeManagerInner,
        session_generation: u64,
        stale_code: &'static str,
    ) -> Result<(), SecurityError> {
        if inner.shutting_down {
            return Err(SecurityError::new("SESSION_REVOKED_OR_LOCKED", "Desktop runtime is shutting down"));
        }
        self.assert_session_unlocked()?;
        if session_generation > 0 && session_generation < inner.active_handshake_session_generation {
            return Err(SecurityError::new(stale_code, "Session generation superseded by newer handshake"));
        }
        Ok(())
    }

    /// Locks runtime fail-closed (optionally scoped to `expected_handshake_gen`). Lock order: `state -> session_lock_reason`.
    fn lock_session_fail_closed_inner(&self, expected_handshake_gen: Option<u64>, reason: String) {
        let is_exiting = reason == "APP_EXITING";
        let taken_child = self.state.lock().ok().and_then(|mut inner| {
            if expected_handshake_gen.is_some_and(|g| inner.active_handshake_session_generation > g) {
                return None;
            }
            if is_exiting {
                inner.shutting_down = true;
            }
            if let Ok(mut lock_guard) = self.session_lock_reason.lock() {
                if lock_guard.as_deref() != Some("APP_EXITING") {
                    *lock_guard = Some(reason);
                }
            }
            inner.advance_instance_and_invalidate_probes();
            inner.active.take().and_then(|mut a| a.child.take())
        });
        if let Some(mut child) = taken_child {
            kill_and_wait_child(&mut child);
        }
    }

    pub fn lock_session_fail_closed(&self, reason: impl Into<String>) {
        self.lock_session_fail_closed_inner(None, reason.into());
    }

    pub(crate) fn lock_session_fail_closed_for_generation(&self, expected_gen: u64, reason: impl Into<String>) {
        self.lock_session_fail_closed_inner(Some(expected_gen), reason.into());
    }

    pub(crate) fn begin_session_handshake(&self, session_gen: u64) {
        if let Ok(mut inner) = self.state.lock() {
            inner.next_probe_seq = inner.next_probe_seq.saturating_add(1);
            inner.min_valid_probe_seq = inner.next_probe_seq;
            inner.active_handshake_session_generation = inner.active_handshake_session_generation.max(session_gen);
        }
    }

    pub(crate) fn unlock_for_new_session(&self) {
        if let Ok(inner) = self.state.lock() {
            if !inner.shutting_down {
                if let Ok(mut lock_guard) = self.session_lock_reason.lock() {
                    *lock_guard = None;
                }
            }
        }
    }

    pub fn assert_session_unlocked(&self) -> Result<(), SecurityError> {
        let guard = self.session_lock_reason.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Session lock state poisoned")
        })?;
        if let Some(ref reason) = *guard {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                format!("Desktop session is locked fail-closed: {}", reason),
            ));
        }
        Ok(())
    }

    /// Returns sanitized view for a started runtime ONLY when paired with explicit host auth state.
    /// Never implies `authenticated = true` on runtime reachability alone!
    pub fn ensure_started(&self, data_dir: &Path) -> Result<SanitizedSessionView, SecurityError> {
        self.ensure_started_with_auth_summary(data_dir, None, false, 0)
    }

    pub fn ensure_started_with_auth_summary(
        &self,
        data_dir: &Path,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
    ) -> Result<SanitizedSessionView, SecurityError> {
        // Bugbot #5108560252: NEVER restart or probe runtime when session is locked fail-closed!
        if let Err(lock_err) = self.assert_session_unlocked() {
            return Ok(SanitizedSessionView {
                connected: false,
                runtime_connected: false,
                authenticated: false,
                locked: true,
                lock_reason: Some(lock_err.code),
                session_generation,
                issuer_fingerprint: auth_summary.map(|s| s.issuer_fingerprint.clone()),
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
                clean_exit_state: auth_summary
                    .map(|s| s.clean_exit_status.as_str().to_string())
                    .unwrap_or_else(|| "dirty".to_string()),
                pending_revoke_locked: auth_summary
                    .map(|s| s.pending_revoke_locked)
                    .unwrap_or(true),
            });
        }

        let external_probe_target: Option<(u64, u64, String, String)> = {
            let mut inner = self.state.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
            })?;
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_PROBE")?;

            if let Some(active) = inner.active.as_mut() {
                if let Some(child) = active.child.as_mut() {
                    match child.try_wait() {
                        Ok(None) => {
                            return Ok(build_sanitized_session_view(
                                active,
                                auth_summary,
                                authenticated,
                                session_generation,
                            ));
                        }
                        Ok(Some(_)) | Err(_) => {
                            kill_and_wait_child(child);
                            inner.active = None;
                            inner.advance_instance_and_invalidate_probes();
                            None
                        }
                    }
                } else {
                    let probe_url = active.api_base_url.clone();
                    let probe_token = active.session_token.clone();
                    inner.next_probe_seq = inner.next_probe_seq.saturating_add(1);
                    let my_probe_seq = inner.next_probe_seq;
                    let probed_instance_id = inner.runtime_instance_id;
                    Some((probed_instance_id, my_probe_seq, probe_url, probe_token))
                }
            } else {
                None
            }
        };

        // P1-A + Bugbot #5109416173: Execute external health probe OUTSIDE `self.state` mutex,
        // then guard result application with BOTH `runtime_instance_id` AND `probe_seq` so a
        // late/stale 503 or 200 NEVER clears or overwrites a newer/healthy runtime instance!
        if let Some((probed_instance_id, my_probe_seq, probe_url, probe_token)) =
            external_probe_target
        {
            let probe_res = probe_loopback_runtime_health(
                &probe_url,
                &probe_token,
                Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
            );
            let mut inner = self.state.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
            })?;

            // Fail closed if locked, exiting, or superseded while probing
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_PROBE")?;

            // Case 1: Runtime instance was replaced, cleared, or restarted while this probe was in flight!
            if inner.runtime_instance_id != probed_instance_id {
                return Err(SecurityError::new(
                    "STALE_RUNTIME_PROBE",
                    "Runtime instance changed while health probe was in flight",
                ));
            }

            // Case 1b (R5-01 / Bugbot #5109642343): A newer session handshake started after this
            // probe was dispatched -> NEVER clear `inner.active` or bump `runtime_instance_id`!
            if my_probe_seq < inner.min_valid_probe_seq {
                return Err(SecurityError::new(
                    "STALE_RUNTIME_PROBE",
                    "Health probe predates active session handshake and cannot mutate runtime state",
                ));
            }

            // Case 2: A newer probe on the SAME runtime instance already completed before this one!
            if my_probe_seq < inner.latest_completed_probe_seq {
                if let Some(active) = inner.active.as_ref() {
                    return Ok(build_sanitized_session_view(
                        active,
                        auth_summary,
                        authenticated,
                        session_generation,
                    ));
                }
                return Err(probe_res.err().unwrap_or_else(|| {
                    SecurityError::new(
                        "RUNTIME_UNHEALTHY",
                        "Newer health probe already cleared runtime instance",
                    )
                }));
            }

            // Case 3: This probe is authoritative for `probed_instance_id` -> advance watermark & apply!
            inner.latest_completed_probe_seq = my_probe_seq;
            match probe_res {
                Ok(health) => {
                    if let Some(active) = inner.active.as_mut() {
                        active.execution_mode = health.execution_mode;
                        return Ok(build_sanitized_session_view(
                            active,
                            auth_summary,
                            authenticated,
                            session_generation,
                        ));
                    }
                    return Err(SecurityError::new(
                        "SESSION_REVOKED_OR_LOCKED",
                        "Runtime state was cleared during health verification",
                    ));
                }
                Err(err) => {
                    inner.active = None;
                    inner.advance_instance_and_invalidate_probes();
                    return Err(err);
                }
            }
        }

        // Optional external pre-started loopback runtime (strictly loopback validated + health-gated)
        if let Ok(external_url) = std::env::var("OPCORBIT_PLANE1_EXTERNAL_URL") {
            let ext_session = std::env::var("OPCORBIT_PLANE1_EXTERNAL_SESSION_TOKEN")
                .map_err(|_| {
                    SecurityError::new(
                        "MISSING_RUNTIME_SESSION_TOKEN",
                        "OPCORBIT_PLANE1_EXTERNAL_SESSION_TOKEN is required when OPCORBIT_PLANE1_EXTERNAL_URL is set",
                    )
                })?;
            let ext_hmac = std::env::var("OPCORBIT_PLANE1_EXTERNAL_HUMAN_CONFIRM_HMAC_SECRET").ok();
            return self.ensure_external_started_with_auth_summary(
                &external_url,
                &ext_session,
                ext_hmac.as_deref(),
                Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
                auth_summary,
                authenticated,
                session_generation,
            );
        }

        let mut inner = self.state.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
        })?;
        self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_PROBE")?;
        let spawned = spawn_managed_plane1_server(data_dir)?;
        let view = build_sanitized_session_view(
            &spawned,
            auth_summary,
            authenticated,
            session_generation,
        );
        inner.active = Some(spawned);
        inner.advance_instance_and_invalidate_probes();
        Ok(view)
    }

    pub fn ensure_external_started(
        &self,
        external_url: &str,
        session_token_raw: &str,
        human_confirm_hmac_secret_raw: Option<&str>,
    ) -> Result<SanitizedSessionView, SecurityError> {
        self.ensure_external_started_with_timeout(
            external_url,
            session_token_raw,
            human_confirm_hmac_secret_raw,
            Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
        )
    }

    pub(crate) fn ensure_external_started_with_timeout(
        &self,
        external_url: &str,
        session_token_raw: &str,
        human_confirm_hmac_secret_raw: Option<&str>,
        probe_timeout: Duration,
    ) -> Result<SanitizedSessionView, SecurityError> {
        self.ensure_external_started_with_auth_summary(
            external_url,
            session_token_raw,
            human_confirm_hmac_secret_raw,
            probe_timeout,
            None,
            false,
            0,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn ensure_external_started_with_auth_summary(
        &self,
        external_url: &str,
        session_token_raw: &str,
        human_confirm_hmac_secret_raw: Option<&str>,
        probe_timeout: Duration,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
    ) -> Result<SanitizedSessionView, SecurityError> {
        self.assert_session_unlocked()?;

        let trimmed_url = validate_loopback_runtime_url(external_url)?;
        let session_token = session_token_raw.trim().to_string();
        if session_token.len() < 12 {
            return Err(SecurityError::new(
                "INVALID_RUNTIME_SESSION_TOKEN",
                "External Plane 1 session token is too short",
            ));
        }

        let human_confirm_hmac_secret = human_confirm_hmac_secret_raw
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() >= 16)
            .unwrap_or_else(|| generate_csprng_secret("p1hcsec", 32).unwrap_or_default());

        if human_confirm_hmac_secret.is_empty() || human_confirm_hmac_secret == session_token {
            return Err(SecurityError::new(
                "INVALID_HUMAN_CONFIRM_SECRET",
                "human_confirm_hmac_secret must be non-empty and strictly distinct from sessionToken",
            ));
        }

        let (instance_before, my_attach_seq) = {
            let mut inner = self.state.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
            })?;
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH")?;
            inner.next_attach_seq = inner.next_attach_seq.saturating_add(1);
            let seq = inner.next_attach_seq;
            inner.latest_attach_seq = seq;
            (inner.runtime_instance_id, seq)
        };

        // Fail-closed loopback health gate OUTSIDE `self.state` mutex:
        let health = match probe_loopback_runtime_health(&trimmed_url, &session_token, probe_timeout)
        {
            Ok(snapshot) => snapshot,
            Err(err) => {
                if let Ok(mut inner) = self.state.lock() {
                    if self
                        .check_runtime_mutation_guard(
                            &inner,
                            session_generation,
                            "STALE_RUNTIME_ATTACH",
                        )
                        .is_ok()
                        && inner.runtime_instance_id == instance_before
                        && my_attach_seq >= inner.latest_attach_seq
                    {
                        inner.active = None;
                        inner.advance_instance_and_invalidate_probes();
                    }
                }
                return Err(err);
            }
        };

        let mut inner = self.state.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
        })?;
        self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH")?;
        if inner.runtime_instance_id != instance_before || my_attach_seq < inner.latest_attach_seq {
            return Err(SecurityError::new(
                "STALE_RUNTIME_ATTACH",
                "External runtime attach was superseded while health probe was in flight",
            ));
        }

        let active = ActiveRuntime {
            api_base_url: trimmed_url,
            session_token,
            human_confirm_hmac_secret,
            execution_mode: health.execution_mode,
            child: None,
            runtime_pid: None,
        };
        let view = build_sanitized_session_view(
            &active,
            auth_summary,
            authenticated,
            session_generation,
        );
        inner.active = Some(active);
        inner.advance_instance_and_invalidate_probes();
        Ok(view)
    }

    /// Snapshots active loopback runtime credentials strictly inside Rust memory for C3 IPC gateway.
    pub fn active_credentials(
        &self,
        bearer_assertion: Option<String>,
    ) -> Result<ActiveRuntimeCredentials, SecurityError> {
        self.assert_session_unlocked()?;
        let inner = self.state.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
        })?;
        let active = inner.active.as_ref().ok_or_else(|| {
            SecurityError::new(
                "RUNTIME_NOT_STARTED",
                "Plane 1 runtime server must be started via get_desktop_session_state before IPC calls",
            )
        })?;
        Ok(ActiveRuntimeCredentials {
            api_base_url: active.api_base_url.clone(),
            session_token: active.session_token.clone(),
            bearer_assertion,
        })
    }

    /// Triggers an OS-level native blocking confirmation dialog outside WebView JS and,
    /// ONLY if the human operator clicks confirm AND `post_verify_fn` confirms the session
    /// generation is still active & unlocked, mints a single-use 60s HMAC-SHA256 ticket.
    pub fn confirm_human_action_native_with_verify<V>(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
        post_verify_fn: V,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError>
    where
        V: FnOnce() -> Result<(), SecurityError>,
    {
        self.confirm_human_action_with_prompt_and_verify(
            action,
            action_id,
            summary,
            target,
            prompt_native_os_confirmation,
            post_verify_fn,
        )
    }

    pub fn confirm_human_action_native(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError> {
        self.confirm_human_action_native_with_verify(action, action_id, summary, target, || Ok(()))
    }

    #[cfg(test)]
    pub(crate) fn confirm_human_action_with_prompt<F>(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
        prompt_fn: F,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError>
    where
        F: FnOnce(&str, &str, &str, &str) -> Result<bool, SecurityError>,
    {
        self.confirm_human_action_with_prompt_and_verify(
            action,
            action_id,
            summary,
            target,
            prompt_fn,
            || Ok(()),
        )
    }

    pub(crate) fn confirm_human_action_with_prompt_and_verify<F, V>(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
        prompt_fn: F,
        post_verify_fn: V,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError>
    where
        F: FnOnce(&str, &str, &str, &str) -> Result<bool, SecurityError>,
        V: FnOnce() -> Result<(), SecurityError>,
    {
        let normalized_action = validate_confirm_action(action)?;
        let normalized_id = action_id.trim();
        let normalized_summary = summary.trim();
        let normalized_target = target.trim();

        if normalized_id.is_empty() || normalized_id.len() > 128 {
            return Err(SecurityError::new(
                "INVALID_ACTION_ID",
                "action_id must be 1..=128 non-empty characters",
            ));
        }
        if normalized_summary.is_empty() || normalized_summary.len() > 512 {
            return Err(SecurityError::new(
                "INVALID_CONFIRM_SUMMARY",
                "summary must be 1..=512 non-empty characters",
            ));
        }
        if normalized_target.is_empty() || normalized_target.len() > 512 {
            return Err(SecurityError::new(
                "INVALID_CONFIRM_TARGET",
                "target must be 1..=512 non-empty characters",
            ));
        }

        // Verify runtime is unlocked, active & snapshot the out-of-band HMAC secret BEFORE blocking on OS dialog
        // (do NOT hold Mutex across the blocking native OS confirmation dialog).
        self.assert_session_unlocked()?;
        let signing_secret = {
            let inner = self.state.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
            })?;
            let active = inner.active.as_ref().ok_or_else(|| {
                SecurityError::new(
                    "RUNTIME_NOT_STARTED",
                    "Plane 1 runtime server must be bootstrapped before human confirmation",
                )
            })?;
            active.human_confirm_hmac_secret.clone()
        };

        let approved_by_os_dialog = prompt_fn(
            normalized_action,
            normalized_id,
            normalized_summary,
            normalized_target,
        )?;
        if !approved_by_os_dialog {
            return Err(SecurityError::new(
                "HUMAN_CONFIRMATION_DECLINED",
                "Operator cancelled or did not confirm the native OS confirmation dialog",
            ));
        }

        // P0-02: Re-verify runtime lock AND coordinator session_generation AFTER blocking dialog returns!
        self.assert_session_unlocked()?;
        post_verify_fn()?;

        let issued_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let nonce = generate_csprng_hex(16)?;
        let (ticket, expires_at_ms) = sign_action_confirm_ticket(
            &signing_secret,
            normalized_action,
            normalized_id,
            normalized_target,
            issued_at_ms,
            &nonce,
        )?;

        Ok(HumanConfirmTicketReceipt {
            approved: true,
            action: normalized_action.to_string(),
            action_id: normalized_id.to_string(),
            target: normalized_target.to_string(),
            human_confirm_ticket: ticket,
            issued_at_ms,
            expires_at_ms,
        })
    }

    pub fn shutdown(&self) {
        let taken_child = {
            if let Ok(mut inner) = self.state.lock() {
                inner.advance_instance_and_invalidate_probes();
                inner.active.take().and_then(|mut a| a.child.take())
            } else {
                None
            }
        };
        if let Some(mut child) = taken_child {
            kill_and_wait_child(&mut child);
        }
    }
}

impl Drop for Plane1RuntimeManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn build_sanitized_session_view(
    active: &ActiveRuntime,
    auth_summary: Option<&PartitionAuthStatusSummary>,
    authenticated: bool,
    session_generation: u64,
) -> SanitizedSessionView {
    let pending_revoke_locked = auth_summary
        .map(|s| s.pending_revoke_locked)
        .unwrap_or(false);
    let clean_exit_state = auth_summary
        .map(|s| s.clean_exit_status.as_str().to_string())
        .unwrap_or_else(|| "missing".to_string());
    let dirty_or_corrupted = matches!(clean_exit_state.as_str(), "dirty" | "corrupted");
    let locked = pending_revoke_locked || (!authenticated && dirty_or_corrupted);
    let effective_authenticated = authenticated && !locked;
    let lock_reason = if locked {
        auth_summary.and_then(|s| s.lock_reason.clone())
    } else {
        None
    };

    SanitizedSessionView {
        connected: effective_authenticated,
        runtime_connected: true,
        authenticated: effective_authenticated,
        locked,
        lock_reason,
        session_generation,
        issuer_fingerprint: auth_summary.map(|s| s.issuer_fingerprint.clone()),
        principal_summary: if effective_authenticated {
            auth_summary.and_then(|s| s.principal_summary.clone())
        } else {
            None
        },
        execution_mode: active.execution_mode.clone(),
        transport_mode: "tauri_ipc_zero_credential".to_string(),
        api_base_url: Some(active.api_base_url.clone()),
        browser_target_url: Some(format!(
            "{}/__local-browser-target?tag=desktop-live",
            active.api_base_url
        )),
        runtime_pid: active.runtime_pid,
        allowed_origins: PLANE1_ALLOWED_ORIGINS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        clean_exit_state,
        pending_revoke_locked,
    }
}

pub fn validate_confirm_action(action: &str) -> Result<&'static str, SecurityError> {
    match action.trim() {
        "browser_irreversible" => Ok("browser_irreversible"),
        "pr_merge" => Ok("pr_merge"),
        _ => Err(SecurityError::new(
            "INVALID_CONFIRM_ACTION",
            "Unsupported high-risk action (allowed: browser_irreversible, pr_merge)",
        )),
    }
}

/// Validates loopback runtime origin strictly without echoing raw untrusted URL strings (P2-04).
pub fn parse_loopback_runtime_addr(raw: &str) -> Result<(String, u16), SecurityError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL must bind loopback http://127.0.0.1:<port> or http://localhost:<port>",
        ));
    }

    let without_slash = trimmed.strip_suffix('/').unwrap_or(trimmed);
    // P2-E: Check raw ASCII bytes before slicing so multi-byte UTF-8 inputs (e.g. "本机地址") NEVER panic!
    let raw_bytes = without_slash.as_bytes();
    if raw_bytes.len() < 7 || !raw_bytes[..7].eq_ignore_ascii_case(b"http://") {
        return Err(SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL must bind loopback http://127.0.0.1:<port> or http://localhost:<port>",
        ));
    }

    let authority = &without_slash[7..];
    if authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
    {
        return Err(SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL must not include credentials, paths, query, or fragment",
        ));
    }

    let (host_raw, port_str) = authority.split_once(':').ok_or_else(|| {
        SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL must specify an explicit loopback port",
        )
    })?;

    let normalized_host = if host_raw == "127.0.0.1" {
        "127.0.0.1".to_string()
    } else if host_raw.eq_ignore_ascii_case("localhost") {
        "localhost".to_string()
    } else {
        return Err(SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL host must be 127.0.0.1 or localhost",
        ));
    };

    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL contains an invalid loopback port",
        ));
    }
    let port: u16 = port_str.parse().map_err(|_| {
        SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL contains an out-of-range loopback port",
        )
    })?;
    if port == 0 {
        return Err(SecurityError::new(
            "RUNTIME_INVALID_LOOPBACK_URL",
            "Plane 1 runtime URL port must be >= 1",
        ));
    }
    Ok((normalized_host, port))
}

pub fn validate_loopback_runtime_url(raw: &str) -> Result<String, SecurityError> {
    let (host, port) = parse_loopback_runtime_addr(raw)?;
    Ok(format!("http://{}:{}", host, port))
}

fn validate_health_execution_mode(raw: Option<&serde_json::Value>) -> Result<String, SecurityError> {
    match raw {
        None | Some(serde_json::Value::Null) => Ok("byos_internal_self_use".to_string()),
        Some(serde_json::Value::String(mode))
            if matches!(
                mode.as_str(),
                "byos_internal_self_use" | "byok" | "n1x_vllm"
            ) =>
        {
            Ok(mode.clone())
        }
        Some(_) => Err(SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health payload contains invalid executionMode",
        )),
    }
}

/// Zero-dependency loopback-only HTTP/1.1 health probe (`GET /api/plane1/health`).
/// Uses the shared bounded HTTP framing parser (P1-04) and emits sanitized diagnostics only (P2-04).
pub fn probe_loopback_runtime_health(
    base_url: &str,
    session_token: &str,
    timeout: Duration,
) -> Result<RuntimeHealthSnapshot, SecurityError> {
    let (host, port) = parse_loopback_runtime_addr(base_url)?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|_| {
        SecurityError::new(
            "RUNTIME_UNREACHABLE",
            "Plane 1 loopback runtime is unreachable",
        )
    })?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = format!(
        "GET /api/plane1/health HTTP/1.1\r\nHost: {}:{}\r\nAccept: application/json\r\nx-opcorbit-session-token: {}\r\nConnection: close\r\n\r\n",
        host,
        port,
        session_token.trim()
    );
    stream.write_all(req.as_bytes()).map_err(|_| {
        SecurityError::new(
            "RUNTIME_UNREACHABLE",
            "Failed to write health probe request to loopback runtime",
        )
    })?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    let mut limited = stream.take((HEALTH_PROBE_MAX_BYTES + 1) as u64);
    limited.read_to_end(&mut raw).map_err(|_| {
        SecurityError::new(
            "RUNTIME_UNREACHABLE",
            "Failed to read health probe response from loopback runtime",
        )
    })?;
    if raw.is_empty() {
        return Err(SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health endpoint closed connection with empty response",
        ));
    }
    if raw.len() > HEALTH_PROBE_MAX_BYTES {
        return Err(SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health response exceeded safety byte cap",
        ));
    }

    let parsed_http =
        parse_bounded_http_response(&raw, HEALTH_PROBE_MAX_BYTES, false).map_err(|_| {
            SecurityError::new(
                "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
                "Plane 1 health response failed bounded HTTP framing validation",
            )
        })?;

    if parsed_http.status != 200 {
        return Err(SecurityError::new(
            "RUNTIME_UNHEALTHY",
            format!(
                "Plane 1 health endpoint returned HTTP {} (fail-closed)",
                parsed_http.status
            ),
        ));
    }

    let parsed: serde_json::Value = serde_json::from_slice(&parsed_http.body).map_err(|_| {
        SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health endpoint returned invalid JSON payload",
        )
    })?;
    let obj = parsed.as_object().ok_or_else(|| {
        SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health payload must be a JSON object",
        )
    })?;
    if obj.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health payload missing ok=true readiness flag",
        ));
    }
    let execution_mode = validate_health_execution_mode(obj.get("executionMode"))?;
    Ok(RuntimeHealthSnapshot { execution_mode })
}

fn generate_csprng_hex_with_filler<F>(byte_len: usize, fill_fn: F) -> Result<String, SecurityError>
where
    F: FnOnce(&mut [u8]) -> Result<(), String>,
{
    if byte_len == 0 {
        return Ok(String::new());
    }
    let mut bytes = vec![0u8; byte_len];
    fill_fn(&mut bytes).map_err(|err| {
        SecurityError::new(
            "CSPRNG_UNAVAILABLE",
            format!("Unable to read OS CSPRNG bytes via getrandom: {}", err),
        )
    })?;
    Ok(hex::encode(bytes))
}

pub fn generate_csprng_hex(byte_len: usize) -> Result<String, SecurityError> {
    generate_csprng_hex_with_filler(byte_len, |buf| {
        getrandom::fill(buf).map_err(|err| err.to_string())
    })
}

pub fn generate_csprng_secret(prefix: &str, byte_len: usize) -> Result<String, SecurityError> {
    Ok(format!("{}_{}", prefix, generate_csprng_hex(byte_len)?))
}

/// RFC 2104 HMAC-SHA256 using existing `sha2::Sha256` (zero external crypto crates).
pub fn hmac_sha256_hex(key: &[u8], msg: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let mut hasher = Sha256::new();
        hasher.update(key);
        let digest = hasher.finalize();
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    hex::encode(outer.finalize())
}

/// RFC 4648 URL-safe Base64 encoding without padding (`=`).
pub fn base64url_encode_no_pad(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if i + 2 < input.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

pub fn sign_action_confirm_ticket(
    secret: &str,
    action: &str,
    action_id: &str,
    target: &str,
    issued_at_ms: u64,
    nonce: &str,
) -> Result<(String, u64), SecurityError> {
    let expires_at_ms = issued_at_ms.saturating_add(HUMAN_CONFIRM_TICKET_TTL_MS);
    let payload = HumanConfirmTicketPayloadJson {
        v: 1,
        action,
        action_id,
        target,
        nonce,
        issued_at_ms,
        expires_at_ms,
    };
    let payload_json = serde_json::to_vec(&payload).map_err(|err| {
        SecurityError::new(
            "TICKET_SERIALIZE_ERROR",
            format!("Failed to serialize confirm ticket payload: {}", err),
        )
    })?;
    let payload_b64 = base64url_encode_no_pad(&payload_json);
    let signing_input = format!("{}{}", HUMAN_CONFIRM_TICKET_PREFIX, payload_b64);
    let sig_hex = hmac_sha256_hex(secret.as_bytes(), signing_input.as_bytes());
    Ok((format!("{}.{}", signing_input, sig_hex), expires_at_ms))
}

#[cfg(target_os = "macos")]
fn prompt_native_os_confirmation(
    action: &str,
    action_id: &str,
    summary: &str,
    target: &str,
) -> Result<bool, SecurityError> {
    use std::ffi::c_void;
    use std::ptr;

    type CFAllocatorRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFURLRef = *const c_void;
    type CFOptionFlags = usize;
    type CFTimeInterval = f64;
    type CFIndex = isize;
    type CFStringEncoding = u32;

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
                    "OS_CONFIRM_DIALOG_FAILED",
                    "Failed to allocate CoreFoundation UTF-8 string for native dialog",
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

    let header = CfStringGuard::from_str("OpcOrbit 高危不可逆操作 · OS 原生人工确认")?;
    let body_text = format!(
        "操作类型：{}\n操作编号：{}\n目标对象：{}\n操作说明：{}\n\n仅在您亲自核实后点击右侧确认按钮，系统将签发 60 秒单次有效且严格绑定该 action_id 的 HMAC 票据。",
        action, action_id, target, summary
    );
    let message = CfStringGuard::from_str(&body_text)?;
    // Default button (Return key) is Cancel so accidental keystrokes fail closed!
    let default_btn = CfStringGuard::from_str("取消（默认拒绝）")?;
    let alternate_btn = CfStringGuard::from_str("确认授权此次单次操作")?;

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
            "OS_CONFIRM_DIALOG_FAILED",
            format!(
                "macOS CFUserNotificationDisplayAlert failed with status {}",
                status
            ),
        ));
    }

    // Lower 2 bits encode the button clicked (0=Default/Cancel, 1=Alternate/Confirm, 3=Timeout/Cancel).
    Ok((response_flags & 0x3) == K_CF_USER_NOTIFICATION_ALTERNATE_RESPONSE)
}

#[cfg(not(target_os = "macos"))]
fn prompt_native_os_confirmation(
    _action: &str,
    _action_id: &str,
    _summary: &str,
    _target: &str,
) -> Result<bool, SecurityError> {
    Err(SecurityError::new(
        "OS_CONFIRM_DIALOG_UNSUPPORTED",
        "Native OS confirmation dialog is only supported on macOS in this build",
    ))
}

fn parse_ready_signal_line(line: &str) -> Option<ReadySignal> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let mut parsed: ReadySignal = serde_json::from_str(trimmed).ok()?;
    if !parsed.ready || parsed.port == 0 {
        return None;
    }
    let normalized_host = if parsed.host == "127.0.0.1" {
        "127.0.0.1"
    } else if parsed.host.eq_ignore_ascii_case("localhost") {
        "localhost"
    } else {
        return None;
    };
    let validated_url = validate_loopback_runtime_url(&parsed.url).ok()?;
    let expected_url = format!("http://{}:{}", normalized_host, parsed.port);
    if validated_url != expected_url {
        return None;
    }
    parsed.host = normalized_host.to_string();
    parsed.url = validated_url;
    Some(parsed)
}

fn locate_node_binary() -> PathBuf {
    if let Ok(explicit) = std::env::var("OPCORBIT_NODE_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return p;
        }
    }
    for candidate in [
        "/opt/homebrew/opt/node@24/bin/node",
        "/usr/local/opt/node@24/bin/node",
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
    ] {
        let p = PathBuf::from(candidate);
        if p.is_file() {
            return p;
        }
    }
    PathBuf::from("node")
}

fn locate_workspace_and_launcher() -> Result<(PathBuf, PathBuf, PathBuf), SecurityError> {
    if let Ok(script_env) = std::env::var("OPCORBIT_PLANE1_RUNTIME_SCRIPT") {
        let script_path = PathBuf::from(script_env);
        if script_path.is_file() {
            let repo_root = script_path
                .parent()
                .and_then(Path::parent)
                .and_then(Path::parent)
                .and_then(Path::parent)
                .unwrap_or_else(|| Path::new("."))
                .to_path_buf();
            let tsx_cli = repo_root
                .join("node_modules")
                .join("tsx")
                .join("dist")
                .join("cli.mjs");
            if tsx_cli.is_file() {
                return Ok((repo_root, tsx_cli, script_path));
            }
        }
    }

    let mut search_roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        search_roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_roots.push(dir.to_path_buf());
        }
    }
    search_roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));

    for start in search_roots {
        for ancestor in start.ancestors() {
            let script_path = ancestor
                .join("packages")
                .join("plane1-cockpit-runtime")
                .join("scripts")
                .join("start-host.ts");
            let tsx_cli = ancestor
                .join("node_modules")
                .join("tsx")
                .join("dist")
                .join("cli.mjs");
            if script_path.is_file() && tsx_cli.is_file() {
                return Ok((ancestor.to_path_buf(), tsx_cli, script_path));
            }
        }
    }

    Err(SecurityError::new(
        "PLANE1_RUNTIME_NOT_FOUND",
        "Unable to locate packages/plane1-cockpit-runtime/scripts/start-host.ts or node_modules/tsx; set OPCORBIT_PLANE1_EXTERNAL_URL or OPCORBIT_PLANE1_RUNTIME_SCRIPT",
    ))
}

fn spawn_managed_plane1_server(data_dir: &Path) -> Result<ActiveRuntime, SecurityError> {
    fs::create_dir_all(data_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Unable to create Plane 1 runtime data_dir: {}", err),
        )
    })?;

    let (repo_root, tsx_cli, launcher_script) = locate_workspace_and_launcher()?;
    let node_bin = locate_node_binary();
    let session_token = generate_csprng_secret("p1tok", 24)?;
    let human_confirm_hmac_secret = generate_csprng_secret("p1hcsec", 32)?;
    let parent_pid = std::process::id().to_string();

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&tsx_cli)
        .arg(&launcher_script)
        .current_dir(&repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PLANE1_PORT", "0")
        .env("PLANE1_DATA_DIR", data_dir)
        .env("PLANE1_REPO_ROOT", &repo_root)
        .env("PLANE1_SESSION_TOKEN", &session_token)
        .env("PLANE1_HUMAN_CONFIRM_HMAC_SECRET", &human_confirm_hmac_secret)
        .env("PLANE1_REQUIRE_SIGNED_HUMAN_TICKET", "1")
        .env("OPCORBIT_PARENT_PID", &parent_pid)
        .env("PLANE1_ALLOWED_ORIGINS", PLANE1_ALLOWED_ORIGINS.join(","))
        .env("PLANE1_SERVE_HOST_APP", "1")
        .env("PLANE1_BOOTSTRAP_JSON_STDOUT", "1");

    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().map_err(|err| {
        SecurityError::new(
            "RUNTIME_SPAWN_FAILED",
            format!(
                "Failed to launch managed Plane1RuntimeServer via '{}': {}",
                node_bin.display(),
                err
            ),
        )
    })?;

    let stdout = child.stdout.take().ok_or_else(|| {
        kill_and_wait_child(&mut child);
        SecurityError::new(
            "RUNTIME_SPAWN_FAILED",
            "Plane1RuntimeServer stdout pipe unavailable",
        )
    })?;

    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for _line in reader.lines() {
                // Drain stderr to prevent pipe buffer backpressure without printing secrets.
            }
        });
    }

    let (tx, rx) = mpsc::channel::<ReadySignal>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut sent = false;
        for line in reader.lines().map_while(Result::ok) {
            if !sent {
                if let Some(sig) = parse_ready_signal_line(&line) {
                    let _ = tx.send(sig);
                    sent = true;
                }
            }
        }
    });

    let ready = match rx.recv_timeout(Duration::from_secs(STARTUP_TIMEOUT_SECS)) {
        Ok(sig) => sig,
        Err(_) => {
            kill_and_wait_child(&mut child);
            return Err(SecurityError::new(
                "RUNTIME_START_TIMEOUT",
                format!(
                    "Managed Plane1RuntimeServer did not emit readiness signal within {}s",
                    STARTUP_TIMEOUT_SECS
                ),
            ));
        }
    };

    let validated_url = match validate_loopback_runtime_url(&ready.url) {
        Ok(url) => url,
        Err(err) => {
            kill_and_wait_child(&mut child);
            return Err(err);
        }
    };

    let health = match probe_loopback_runtime_health(
        &validated_url,
        &session_token,
        Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
    ) {
        Ok(snapshot) => snapshot,
        Err(err) => {
            kill_and_wait_child(&mut child);
            return Err(err);
        }
    };

    let runtime_pid = ready.pid.or(Some(child.id()));
    Ok(ActiveRuntime {
        api_base_url: validated_url,
        session_token,
        human_confirm_hmac_secret,
        execution_mode: health.execution_mode,
        child: Some(child),
        runtime_pid,
    })
}

pub fn kill_and_wait_child(child: &mut Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        // Terminate entire child process group (-pid) cleanly first (1500ms grace), then SIGKILL fallback.
        let pgid_arg = format!("-{}", pid);
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pgid_arg])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        let deadline = Instant::now() + Duration::from_millis(SHUTDOWN_GRACE_MS);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }

        let _ = Command::new("/bin/kill")
            .args(["-KILL", &pgid_arg])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hmac_sha256_matches_rfc4231_test_vector_2_and_base64url() {
        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        let mac = hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            mac,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(base64url_encode_no_pad(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64url_encode_no_pad(b"\xfb\xff\xfe"), "-__-");
    }

    #[test]
    fn test_csprng_secrets_are_distinct_and_high_entropy() {
        let s1 = generate_csprng_secret("p1tok", 24).expect("session token");
        let h1 = generate_csprng_secret("p1hcsec", 32).expect("hmac secret");
        assert!(s1.starts_with("p1tok_"));
        assert!(h1.starts_with("p1hcsec_"));
        assert_eq!(s1.len(), "p1tok_".len() + 48);
        assert_eq!(h1.len(), "p1hcsec_".len() + 64);
        assert_ne!(s1, h1);
    }

    #[test]
    fn test_sanitized_session_view_never_exposes_session_token_or_hmac_secret() {
        let active = ActiveRuntime {
            api_base_url: "http://127.0.0.1:49152".to_string(),
            session_token: "p1tok_session_secret_value_0000000000000000000000".to_string(),
            human_confirm_hmac_secret:
                "p1hcsec_never_expose_to_webview_00000000000000000000000000000000".to_string(),
            execution_mode: "byos_internal_self_use".to_string(),
            child: None,
            runtime_pid: Some(4242),
        };
        let view = build_sanitized_session_view(&active, None, false, 0);
        let serialized = serde_json::to_string(&view).expect("serialize sanitized view");
        assert!(
            !serialized.contains(&active.session_token),
            "C3 violation: plaintext session_token MUST NEVER appear in SanitizedSessionView"
        );
        assert!(
            !serialized.contains("session_token"),
            "C3 violation: session_token field MUST NOT exist in SanitizedSessionView"
        );
        assert!(
            !serialized.contains(&active.human_confirm_hmac_secret),
            "human_confirm_hmac_secret MUST NEVER appear in SanitizedSessionView"
        );
        assert!(!serialized.contains("human_confirm"));
        assert_eq!(view.transport_mode, "tauri_ipc_zero_credential");
        // P0-01: Without verified auth summary, runtime_connected may be true but authenticated MUST be false!
        assert!(view.runtime_connected);
        assert!(!view.authenticated);
        assert!(!view.connected);
        assert_eq!(view.clean_exit_state, "missing");
    }

    #[test]
    fn test_confirm_human_action_rejects_cancel_and_mints_distinct_action_bound_hmac_tickets() {
        let mgr = Plane1RuntimeManager::new();
        let test_secret = "p1hcsec_unit_test_hmac_secret_11112222333344445555666677778888";
        {
            let mut inner = mgr.state.lock().expect("lock");
            inner.active = Some(ActiveRuntime {
                api_base_url: "http://127.0.0.1:49153".to_string(),
                session_token: "p1tok_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                human_confirm_hmac_secret: test_secret.to_string(),
                execution_mode: "byos_internal_self_use".to_string(),
                child: None,
                runtime_pid: None,
            });
            inner.runtime_instance_id += 1;
        }

        // 1. Operator cancels native OS dialog -> rejected with HUMAN_CONFIRMATION_DECLINED
        let declined = mgr
            .confirm_human_action_with_prompt(
                "browser_irreversible",
                "act_cancel_1",
                "Delete staging",
                "http://127.0.0.1:49153/admin",
                |_a, _id, _s, _t| Ok(false),
            )
            .expect_err("must reject cancelled OS dialog");
        assert_eq!(declined.code, "HUMAN_CONFIRMATION_DECLINED");

        // 2. Invalid action rejected before prompt runs
        let invalid_kind = mgr
            .confirm_human_action_with_prompt(
                "arbitrary_shell",
                "act_bad_2",
                "Bad action",
                "http://127.0.0.1:49153",
                |_a, _id, _s, _t| panic!("prompt must not run for invalid action"),
            )
            .expect_err("must reject unknown action");
        assert_eq!(invalid_kind.code, "INVALID_CONFIRM_ACTION");

        // 3. Operator approves two different action_ids -> strictly distinct signed tickets, 60s TTL, never exposing raw secret
        let r1 = mgr
            .confirm_human_action_with_prompt(
                "browser_irreversible",
                "act_one",
                "Confirm click #1",
                "http://127.0.0.1:49153/page1",
                |_a, _id, _s, _t| Ok(true),
            )
            .expect("approved #1");
        let r2 = mgr
            .confirm_human_action_with_prompt(
                "browser_irreversible",
                "act_two",
                "Confirm click #2",
                "http://127.0.0.1:49153/page2",
                |_a, _id, _s, _t| Ok(true),
            )
            .expect("approved #2");

        assert!(r1.approved && r2.approved);
        assert!(r1.human_confirm_ticket.starts_with(HUMAN_CONFIRM_TICKET_PREFIX));
        assert!(r2.human_confirm_ticket.starts_with(HUMAN_CONFIRM_TICKET_PREFIX));
        assert_ne!(r1.human_confirm_ticket, r2.human_confirm_ticket);
        assert!(!r1.human_confirm_ticket.contains(test_secret));
        assert_eq!(r1.expires_at_ms - r1.issued_at_ms, HUMAN_CONFIRM_TICKET_TTL_MS);
        assert_eq!(r1.action_id, "act_one");
        assert_eq!(r2.action_id, "act_two");

        // Verify signature integrity on ticket #1
        let parts: Vec<&str> = r1.human_confirm_ticket.split('.').collect();
        assert_eq!(parts.len(), 4); // p1tkt . v1 . <b64> . <sig>
        let signing_input = format!("{}.{}.{}", parts[0], parts[1], parts[2]);
        let expected_sig = hmac_sha256_hex(test_secret.as_bytes(), signing_input.as_bytes());
        assert_eq!(parts[3], expected_sig);

        // 4. Locked session fails closed BEFORE running OS dialog or returning credentials
        mgr.lock_session_fail_closed("pending_revoke_active");
        assert_eq!(
            mgr.active_credentials(None).unwrap_err().code,
            "SESSION_REVOKED_OR_LOCKED"
        );
        assert_eq!(
            mgr.confirm_human_action_with_prompt(
                "browser_irreversible",
                "act_locked_1",
                "Blocked when locked",
                "http://127.0.0.1:49153/page3",
                |_a, _id, _s, _t| panic!("OS prompt must not run when session is locked"),
            )
            .unwrap_err()
            .code,
            "SESSION_REVOKED_OR_LOCKED"
        );
    }

    #[test]
    fn test_validate_loopback_runtime_url_blocks_non_loopback() {
        assert_eq!(
            validate_loopback_runtime_url("http://127.0.0.1:4310/").expect("valid"),
            "http://127.0.0.1:4310"
        );
        assert_eq!(
            validate_loopback_runtime_url("http://localhost:51234").expect("valid"),
            "http://localhost:51234"
        );
        assert_eq!(
            validate_loopback_runtime_url("http://LOCALHOST:19630/").expect("mixed-case localhost"),
            "http://localhost:19630"
        );
        assert_eq!(
            validate_loopback_runtime_url("HTTP://127.0.0.1:19631").expect("uppercase scheme"),
            "http://127.0.0.1:19631"
        );
        for bad in [
            "本机地址",
            "中文://127.0.0.1:3000",
            "🚀http://127.0.0.1:3000",
            "http://127.0.0.1:0",
            "http://localhost:0",
            "http://127.0.0.1:+19630",
            "http://127.0.0.1:19630/path",
            "http://127.0.0.1:19630?x=1",
            "http://user:pass@127.0.0.1:19630",
            "https://127.0.0.1:19630",
            "https://localhost:19630",
            "https://evil.example.com:4310",
            "http://127.0.0.1.evil.com:4310",
            "http://localhost.evil.com:4310",
            "http://[::1]:19630",
            "http://0.0.0.0:19630",
        ] {
            let err = validate_loopback_runtime_url(bad)
                .expect_err("expected loopback rejection");
            assert_eq!(err.code, "RUNTIME_INVALID_LOOPBACK_URL");
            assert!(
                !err.message.contains(bad) && !err.message.contains("evil.example.com") && !err.message.contains("pass"),
                "P2-04: URL validation error must not echo raw untrusted URL input"
            );
        }
    }

    #[test]
    fn test_parse_ready_signal_line() {
        let line =
            r#"{"ready":true,"host":"127.0.0.1","port":52345,"url":"http://127.0.0.1:52345","pid":999}"#;
        let parsed = parse_ready_signal_line(line).expect("parse ready");
        assert_eq!(parsed.port, 52345);
        assert_eq!(parsed.pid, Some(999));

        let mixed =
            r#"{"ready":true,"host":"LOCALHOST","port":19630,"url":"http://LOCALHOST:19630/","pid":1001}"#;
        let parsed_mixed = parse_ready_signal_line(mixed).expect("parse mixed-case localhost");
        assert_eq!(parsed_mixed.port, 19630);

        assert!(parse_ready_signal_line("not json").is_none());
        assert!(parse_ready_signal_line(
            r#"{"ready":false,"host":"127.0.0.1","port":1,"url":"http://127.0.0.1:1"}"#
        )
        .is_none());
        // Mismatched host/port/url in ready signal must fail closed
        assert!(parse_ready_signal_line(
            r#"{"ready":true,"host":"127.0.0.1","port":19630,"url":"http://evil.example.com:19630"}"#
        )
        .is_none());
        assert!(parse_ready_signal_line(
            r#"{"ready":true,"host":"127.0.0.1","port":19630,"url":"http://127.0.0.1:19631"}"#
        )
        .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn test_kill_and_wait_child_terminates_process_group_cleanly() {
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.process_group(0);
        let mut child = cmd.spawn().expect("spawn sleep");
        let pid = child.id();

        kill_and_wait_child(&mut child);

        let alive = Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("probe kill -0")
            .success();
        assert!(!alive, "child process {} must be terminated cleanly", pid);
    }

    fn bind_ephemeral_loopback_listener() -> (std::net::TcpListener, u16) {
        let listener =
            std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind OS ephemeral loopback port");
        let port = listener
            .local_addr()
            .expect("read OS-assigned local_addr")
            .port();
        assert!(port > 0);
        (listener, port)
    }

    fn allocate_closed_ephemeral_port() -> u16 {
        let (listener, port) = bind_ephemeral_loopback_listener();
        drop(listener);
        port
    }

    fn spawn_scripted_http_server(
        responses: Vec<String>,
    ) -> (u16, mpsc::Receiver<String>, thread::JoinHandle<()>) {
        let (listener, port) = bind_ephemeral_loopback_listener();
        let (req_tx, req_rx) = mpsc::channel::<String>();
        let handle = thread::spawn(move || {
            for response in responses {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                    let mut req_buf = Vec::with_capacity(1024);
                    let mut chunk = [0u8; 1024];
                    while !req_buf.windows(4).any(|w| w == b"\r\n\r\n") && req_buf.len() < 16_384 {
                        match stream.read(&mut chunk) {
                            Ok(0) => break,
                            Ok(n) => req_buf.extend_from_slice(&chunk[..n]),
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }
                    let req_text = String::from_utf8_lossy(&req_buf).to_string();
                    let _ = req_tx.send(req_text);
                    let _ = stream.write_all(response.as_bytes());
                    let _ = stream.flush();
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                }
            }
        });
        (port, req_rx, handle)
    }

    #[test]
    fn test_runtime_health_gate_fails_closed_on_unreachable_503_and_malformed_payloads() {
        let token = "p1tok_test_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let hmac = "p1hcsec_test_1111111111111111111111111111111111111111";

        // 1. Unreachable OS-assigned ephemeral loopback port -> RUNTIME_UNREACHABLE, state stays None
        let closed_port = allocate_closed_ephemeral_port();
        let mgr = Plane1RuntimeManager::new();
        let unreachable_err = mgr
            .ensure_external_started_with_timeout(
                &format!("http://127.0.0.1:{}", closed_port),
                token,
                Some(hmac),
                Duration::from_millis(400),
            )
            .expect_err("unreachable port must fail closed");
        assert_eq!(unreachable_err.code, "RUNTIME_UNREACHABLE");
        assert!(mgr.state.lock().expect("lock").active.is_none());

        // Confirmation must also fail closed when runtime never started
        let confirm_err = mgr
            .confirm_human_action_with_prompt(
                "browser_irreversible",
                "act_unstarted_1",
                "Blocked",
                "http://127.0.0.1:19630",
                |_, _, _, _| panic!("OS prompt must not run when runtime is unstarted"),
            )
            .expect_err("must reject unstarted runtime");
        assert_eq!(confirm_err.code, "RUNTIME_NOT_STARTED");

        // 2. HTTP 503 Service Unavailable -> RUNTIME_UNHEALTHY, state stays None
        let (port_503, rx_503, h_503) = spawn_scripted_http_server(vec![
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 30\r\nConnection: close\r\n\r\n{\"ok\":false,\"code\":\"DEGRADED\"}"
                .to_string(),
        ]);
        let err_503 = mgr
            .ensure_external_started_with_timeout(
                &format!("http://127.0.0.1:{}", port_503),
                token,
                Some(hmac),
                Duration::from_millis(1000),
            )
            .expect_err("HTTP 503 must fail closed");
        assert_eq!(err_503.code, "RUNTIME_UNHEALTHY");
        assert!(err_503.message.contains("503"));
        assert!(mgr.state.lock().expect("lock").active.is_none());
        let seen_req = rx_503.recv_timeout(Duration::from_secs(1)).expect("req");
        assert!(seen_req.starts_with("GET /api/plane1/health HTTP/1.1"));
        assert!(seen_req.contains(&format!("x-opcorbit-session-token: {}", token)));
        h_503.join().expect("join 503 server");

        // 3. Malformed payloads (non-JSON, ok=false, invalid executionMode, short Content-Length,
        //    incomplete chunked zero-terminator, and secret-bearing status line) -> RUNTIME_MALFORMED_HEALTH_PAYLOAD
        //    with ZERO raw upstream text echoed (P1-04 + P2-04)!
        let malformed_bodies = [
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 18\r\nConnection: close\r\n\r\n<html>broken</html>".to_string(),
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"ok\":false}".to_string(),
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 55\r\nConnection: close\r\n\r\n{\"ok\":true,\"executionMode\":\"SECRET_UNTRUSTED_OVERRIDE\"}".to_string(),
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 99\r\nConnection: close\r\n\r\n{\"ok\":true}".to_string(),
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nb\r\n{\"ok\":true}\r\n0\r\n".to_string(),
            "SECRET_PROTO_LEAK 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}".to_string(),
        ];
        for resp in malformed_bodies {
            let (port_bad, _rx, handle) = spawn_scripted_http_server(vec![resp]);
            let err = mgr
                .ensure_external_started_with_timeout(
                    &format!("http://LOCALHOST:{}/", port_bad),
                    token,
                    Some(hmac),
                    Duration::from_millis(1000),
                )
                .expect_err("malformed health payload must fail closed");
            assert_eq!(err.code, "RUNTIME_MALFORMED_HEALTH_PAYLOAD");
            assert!(!err.message.contains("SECRET_UNTRUSTED_OVERRIDE"));
            assert!(!err.message.contains("SECRET_PROTO_LEAK"));
            assert!(mgr.state.lock().expect("lock").active.is_none());
            handle.join().expect("join malformed server");
        }
    }

    #[test]
    fn test_cached_external_runtime_reuse_reprobes_healthy_then_fails_closed_on_503_and_closed_port()
    {
        let tmp = tempfile::TempDir::new().expect("tempdir");
        let token = "p1tok_test_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let hmac = "p1hcsec_test_2222222222222222222222222222222222222222";
        let ready_byos = r#"{"ok":true,"plane":"plane1","executionMode":"byos_internal_self_use"}"#;
        let chunked_ready_byos = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            ready_byos.len(),
            ready_byos
        );
        let ready_byok = r#"{"ok":true,"plane":"plane1","executionMode":"byok"}"#;
        let healthy_reuse_byok = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ready_byok.len(),
            ready_byok
        );
        let degraded_503 =
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"ok\":false}"
                .to_string();

        let (port, rx, handle) =
            spawn_scripted_http_server(vec![chunked_ready_byos, healthy_reuse_byok, degraded_503]);
        let mgr = Plane1RuntimeManager::new();

        // 1. Initial external start populates cached ActiveRuntime (child: None)
        let initial = mgr
            .ensure_external_started_with_timeout(
                &format!("http://LOCALHOST:{}/", port),
                token,
                Some(hmac),
                Duration::from_millis(1000),
            )
            .expect("initial external start should succeed");
        assert_eq!(
            initial.api_base_url.as_deref(),
            Some(format!("http://localhost:{}", port).as_str())
        );
        assert_eq!(initial.execution_mode, "byos_internal_self_use");
        let serialized = serde_json::to_string(&initial).expect("serialize");
        assert!(!serialized.contains(token));
        assert!(!serialized.contains(hmac));
        let first_req = rx.recv_timeout(Duration::from_secs(1)).expect("first req");
        assert!(first_req.contains(&format!("x-opcorbit-session-token: {}", token)));

        // 2. Real cached external reuse path via ensure_started(): re-probes health and updates execution_mode cleanly
        let reused = mgr
            .ensure_started(tmp.path())
            .expect("healthy cached external runtime reuse via ensure_started should succeed");
        assert_eq!(
            reused.api_base_url.as_deref(),
            Some(format!("http://localhost:{}", port).as_str())
        );
        assert_eq!(reused.execution_mode, "byok");
        let reused_json = serde_json::to_string(&reused).expect("serialize");
        assert!(!reused_json.contains(token));
        assert!(!reused_json.contains(hmac));
        let second_req = rx.recv_timeout(Duration::from_secs(1)).expect("second req");
        assert!(second_req.starts_with("GET /api/plane1/health HTTP/1.1"));
        assert!(second_req.contains(&format!("x-opcorbit-session-token: {}", token)));

        // 3. Cached external runtime degrades to HTTP 503 -> ensure_started() fails closed and clears cache
        let err_503 = mgr
            .ensure_started(tmp.path())
            .expect_err("cached external runtime returning 503 must fail closed");
        assert_eq!(err_503.code, "RUNTIME_UNHEALTHY");
        assert!(mgr.state.lock().expect("lock").active.is_none());
        let third_req = rx.recv_timeout(Duration::from_secs(1)).expect("third req");
        assert!(third_req.starts_with("GET /api/plane1/health HTTP/1.1"));
        handle.join().expect("join ready/reuse/503 server");

        // 4. Cached external runtime closes/becomes unreachable -> ensure_started() fails closed and clears cache
        let one_shot_ready = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ready_byos.len(),
            ready_byos
        );
        let (closed_port, _rx2, one_shot_handle) =
            spawn_scripted_http_server(vec![one_shot_ready]);
        mgr.ensure_external_started_with_timeout(
            &format!("http://127.0.0.1:{}", closed_port),
            token,
            Some(hmac),
            Duration::from_millis(1000),
        )
        .expect("one-shot start should succeed");
        one_shot_handle.join().expect("mock server closes and drops listener");

        let err_closed = mgr
            .ensure_started(tmp.path())
            .expect_err("cached external runtime on closed port must fail closed");
        assert_eq!(err_closed.code, "RUNTIME_UNREACHABLE");
        assert!(mgr.state.lock().expect("lock").active.is_none());
    }

    #[test]
    fn test_e_r5_03_slow_attach_a_late_200_cannot_overwrite_fast_attach_b() {
        use std::sync::Arc;

        let ok_body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
        let ok_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ok_body.len(),
            ok_body
        );

        // Case 1: Slow Attach A starts first, fast Attach B starts second & publishes first,
        // then Attach A returns 200 -> MUST be rejected with STALE_RUNTIME_ATTACH and keep B!
        {
            let (listener_a, port_a) = bind_ephemeral_loopback_listener();
            let (a_hit_tx, a_hit_rx) = mpsc::channel::<()>();
            let (a_rel_tx, a_rel_rx) = mpsc::channel::<()>();
            let resp_a = ok_resp.clone();
            let srv_a = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener_a.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf);
                    let _ = a_hit_tx.send(());
                    let _ = a_rel_rx.recv_timeout(Duration::from_secs(3));
                    let _ = stream.write_all(resp_a.as_bytes());
                    let _ = stream.flush();
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                }
            });

            let (port_b, _rx_b, srv_b) = spawn_scripted_http_server(vec![ok_resp.clone()]);
            let mgr = Arc::new(Plane1RuntimeManager::new());

            let url_a = format!("http://127.0.0.1:{}", port_a);
            let tok_a = "p1tok_attach_a_slow_00000000000000000";
            let hmac_a = "p1hcsec_attach_a_slow_11111111111111111111";

            let url_b = format!("http://127.0.0.1:{}", port_b);
            let tok_b = "p1tok_attach_b_fast_00000000000000000";
            let hmac_b = "p1hcsec_attach_b_fast_22222222222222222222";

            let mgr_a = Arc::clone(&mgr);
            let url_a_c = url_a.clone();
            let t_a = thread::spawn(move || {
                mgr_a.ensure_external_started_with_timeout(
                    &url_a_c,
                    tok_a,
                    Some(hmac_a),
                    Duration::from_secs(3),
                )
            });

            a_hit_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("attach A probe hit server A");

            let view_b = mgr
                .ensure_external_started_with_timeout(
                    &url_b,
                    tok_b,
                    Some(hmac_b),
                    Duration::from_secs(2),
                )
                .expect("fast attach B must succeed");
            assert_eq!(view_b.api_base_url.as_deref(), Some(url_b.as_str()));

            // Now release slow Attach A's 200 -> MUST NOT overwrite Attach B!
            let _ = a_rel_tx.send(());
            let err_a = t_a
                .join()
                .expect("join attach A")
                .expect_err("stale attach A returning 200 must be rejected");
            assert_eq!(err_a.code, "STALE_RUNTIME_ATTACH");

            let creds = mgr.active_credentials(None).expect("active creds must be B");
            assert_eq!(creds.api_base_url, url_b);
            assert_eq!(creds.session_token, tok_b);

            srv_a.join().expect("join srv_a");
            srv_b.join().expect("join srv_b");
        }

        // Case 2: Attach A starts first, Attach B starts second and is still probing when
        // Attach A returns 200 -> bidirectional CAS (`my_attach_seq < latest_attach_seq`)
        // rejects A without bumping `runtime_instance_id`, so Attach B still succeeds cleanly!
        {
            let (listener_a, port_a) = bind_ephemeral_loopback_listener();
            let (a_hit_tx, a_hit_rx) = mpsc::channel::<()>();
            let (a_rel_tx, a_rel_rx) = mpsc::channel::<()>();
            let resp_a = ok_resp.clone();
            let srv_a = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener_a.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf);
                    let _ = a_hit_tx.send(());
                    let _ = a_rel_rx.recv_timeout(Duration::from_secs(3));
                    let _ = stream.write_all(resp_a.as_bytes());
                    let _ = stream.flush();
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                }
            });

            let (listener_b, port_b) = bind_ephemeral_loopback_listener();
            let (b_hit_tx, b_hit_rx) = mpsc::channel::<()>();
            let (b_rel_tx, b_rel_rx) = mpsc::channel::<()>();
            let resp_b = ok_resp.clone();
            let srv_b = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener_b.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf);
                    let _ = b_hit_tx.send(());
                    let _ = b_rel_rx.recv_timeout(Duration::from_secs(3));
                    let _ = stream.write_all(resp_b.as_bytes());
                    let _ = stream.flush();
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                }
            });

            let mgr = Arc::new(Plane1RuntimeManager::new());
            let url_a = format!("http://127.0.0.1:{}", port_a);
            let url_b = format!("http://127.0.0.1:{}", port_b);
            let tok_a = "p1tok_attach_a_early_0000000000000000";
            let tok_b = "p1tok_attach_b_newer_0000000000000000";

            let mgr_a = Arc::clone(&mgr);
            let url_a_c = url_a.clone();
            let t_a = thread::spawn(move || {
                mgr_a.ensure_external_started_with_timeout(
                    &url_a_c,
                    tok_a,
                    Some("p1hcsec_attach_a_early_11111111111111111"),
                    Duration::from_secs(3),
                )
            });
            a_hit_rx.recv_timeout(Duration::from_secs(2)).expect("hit A");

            let mgr_b = Arc::clone(&mgr);
            let url_b_c = url_b.clone();
            let t_b = thread::spawn(move || {
                mgr_b.ensure_external_started_with_timeout(
                    &url_b_c,
                    tok_b,
                    Some("p1hcsec_attach_b_newer_22222222222222222"),
                    Duration::from_secs(3),
                )
            });
            b_hit_rx.recv_timeout(Duration::from_secs(2)).expect("hit B");

            // Release older A first -> rejected by latest_attach_seq CAS!
            let _ = a_rel_tx.send(());
            let err_a = t_a
                .join()
                .expect("join A")
                .expect_err("older attach A must fail when newer attach B is registered");
            assert_eq!(err_a.code, "STALE_RUNTIME_ATTACH");

            // Release newer B -> succeeds cleanly!
            let _ = b_rel_tx.send(());
            let view_b = t_b
                .join()
                .expect("join B")
                .expect("newer attach B must publish cleanly");
            assert_eq!(view_b.api_base_url.as_deref(), Some(url_b.as_str()));
            let creds = mgr.active_credentials(None).expect("creds B");
            assert_eq!(creds.api_base_url, url_b);
            assert_eq!(creds.session_token, tok_b);

            srv_a.join().expect("join srv_a");
            srv_b.join().expect("join srv_b");
        }
    }

    #[test]
    fn test_e_r5_07_getrandom_csprng_error_mapping_zero_len_entropy_and_no_dev_urandom() {
        use std::collections::HashSet;

        // 1. byte_len == 0 returns Ok("") cleanly
        assert_eq!(generate_csprng_hex(0).expect("zero byte_len"), "");

        // 2. Filler error maps deterministically to CSPRNG_UNAVAILABLE
        let err = generate_csprng_hex_with_filler(16, |_| Err("os entropy failure".to_string()))
            .expect_err("failing CSPRNG filler must return CSPRNG_UNAVAILABLE");
        assert_eq!(err.code, "CSPRNG_UNAVAILABLE");
        assert!(err.message.contains("getrandom"));

        // 3. High-entropy distinct outputs from real getrandom::fill
        let mut seen = HashSet::new();
        for _ in 0..32 {
            let hex_val = generate_csprng_hex(32).expect("getrandom 32 bytes");
            assert_eq!(hex_val.len(), 64);
            assert!(hex_val.bytes().all(|b| b.is_ascii_hexdigit()));
            assert!(
                !hex_val.bytes().all(|b| b == b'0'),
                "CSPRNG output must never be all-zero"
            );
            assert!(seen.insert(hex_val), "CSPRNG outputs must be unique");
        }

        // 4. Production source of plane1_runtime.rs uses getrandom::fill and contains ZERO /dev/urandom hardcoding
        let src = fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/plane1_runtime.rs"),
        )
        .expect("read plane1_runtime.rs");
        let prod_src = src
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("production section before mod tests");
        let legacy_device_path = ["/", "dev", "/", "urandom"].concat();
        assert!(
            !prod_src.contains(&legacy_device_path),
            "E-R5-07 violation: production code must not hardcode legacy urandom path"
        );
        assert!(
            prod_src.contains("getrandom::fill"),
            "E-R5-07 violation: production code must call getrandom::fill"
        );
    }

    #[test]
    fn test_r1_p1_01_superseded_session_generation_rejected_across_lock_window() {
        let ok_body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
        let ok_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ok_body.len(),
            ok_body
        );
        let err_503 =
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"ok\":false}"
                .to_string();
        let (port_ok, _rx_ok, srv_ok) = spawn_scripted_http_server(vec![ok_resp.clone()]);
        let (port_503, rx_503, srv_503) = spawn_scripted_http_server(vec![err_503]);

        let mgr = Plane1RuntimeManager::new();
        let url_ok = format!("http://127.0.0.1:{}", port_ok);
        let tok_ok = "p1tok_r1_p1_01_ok_0000000000000000000";
        mgr.ensure_external_started_with_timeout(
            &url_ok,
            tok_ok,
            Some("p1hcsec_r1_p1_01_ok_111111111111111111"),
            Duration::from_secs(2),
        )
        .expect("attach healthy runtime");
        let inst_before = mgr.state.lock().expect("lock").runtime_instance_id;

        // Newer handshake generation 2 starts!
        mgr.begin_session_handshake(2);

        // 1. Stale generation 1 calling ensure_started_with_auth_summary AFTER begin_session_handshake(2)
        //    must be rejected immediately with STALE_RUNTIME_PROBE without touching inner.active or runtime_instance_id!
        let tmp = tempfile::TempDir::new().expect("tempdir");
        let stale_probe = mgr
            .ensure_started_with_auth_summary(tmp.path(), None, true, 1)
            .expect_err("stale gen 1 probe must be rejected");
        assert_eq!(stale_probe.code, "STALE_RUNTIME_PROBE");
        assert_eq!(mgr.state.lock().expect("lock").runtime_instance_id, inst_before);
        assert_eq!(mgr.active_credentials(None).expect("active intact").api_base_url, url_ok);

        // 2. Stale generation 1 calling ensure_external_started_with_auth_summary against a 503 endpoint
        //    must be rejected BEFORE issuing HTTP probe with STALE_RUNTIME_ATTACH without clearing active!
        let stale_attach = mgr
            .ensure_external_started_with_auth_summary(
                &format!("http://127.0.0.1:{}", port_503),
                "p1tok_r1_p1_01_bad_000000000000000000",
                Some("p1hcsec_r1_p1_01_bad_22222222222222222"),
                Duration::from_secs(1),
                None,
                true,
                1,
            )
            .expect_err("stale gen 1 external attach must be rejected");
        assert_eq!(stale_attach.code, "STALE_RUNTIME_ATTACH");
        assert_eq!(mgr.state.lock().expect("lock").runtime_instance_id, inst_before);
        assert_eq!(mgr.active_credentials(None).expect("active still intact").api_base_url, url_ok);
        assert!(
            rx_503.try_recv().is_err(),
            "stale gen 1 attach must not even probe the 503 endpoint"
        );

        // Unblock scripted 503 server cleanly by connecting once
        let _ = TcpStream::connect(("127.0.0.1", port_503));
        srv_ok.join().expect("join srv_ok");
        srv_503.join().expect("join srv_503");
    }
}
