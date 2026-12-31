pub mod auth_state;
pub mod ipc_gateway;
pub mod plane1_runtime;
pub mod security;

use auth_state::DesktopAuthStateStore;
use ipc_gateway::{
    evaluate_native_auth_sheet, execute_ipc_fetch_against_runtime, DesktopApiFetchRequest,
    DesktopApiFetchResponse, DesktopApiSseCloseReceipt, DesktopApiSseOpenRequest,
    DesktopApiSseOpenResponse, DesktopSseChannelEvent, HideWindowReceipt, NativeAuthSheetReceipt,
    NativeAuthSheetRequest, QuickDraftReceipt, QuickDraftStore, QuickDraftSubmissionRequest,
    SanitizedSessionView, SseStreamRegistry,
};
use plane1_runtime::{HumanConfirmTicketReceipt, Plane1RuntimeManager};
use security::{
    inspect_capabilities_manifest, reopen_and_verify_artifact_in_dir,
    save_verified_artifact_in_dir, validate_caller_context_for_command, CapabilityAuditReport,
    SavedArtifactReceipt, SecurityError, VerifiedReopenReceipt,
};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, RunEvent, State, WebviewWindow};

fn resolve_exports_dir(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Unable to resolve sandbox app_data_dir: {}", err),
        )
    })?;
    Ok(app_data.join("exports"))
}

fn resolve_plane1_data_dir(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Unable to resolve sandbox app_data_dir: {}", err),
        )
    })?;
    Ok(app_data.join("plane1-runtime"))
}

fn resolve_auth_state_dir(app: &AppHandle) -> Result<PathBuf, SecurityError> {
    let app_data = app.path().app_data_dir().map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Unable to resolve sandbox app_data_dir: {}", err),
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

/// C3 Zero-Credential Session State IPC (replaces legacy `get_plane1_bootstrap`).
/// Starts/attaches the loopback runtime strictly inside Rust and returns ONLY a sanitized view
/// with ZERO plaintext `session_token`, Cookie secret, or loopback proxy handle.
#[tauri::command(rename_all = "snake_case")]
async fn get_desktop_session_state(
    app: AppHandle,
    window: WebviewWindow,
    runtime: State<'_, Arc<Plane1RuntimeManager>>,
) -> Result<SanitizedSessionView, SecurityError> {
    verify_caller_context_for_command(&window, "get_desktop_session_state")?;
    let data_dir = resolve_plane1_data_dir(&app)?;
    let mgr = Arc::clone(runtime.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.ensure_started(&data_dir))
        .await
        .map_err(|err| {
            SecurityError::new(
                "RUNTIME_TASK_JOIN_ERROR",
                format!("Failed to join desktop session state task: {}", err),
            )
        })?
}

/// C3 Zero-Credential REST IPC Gateway (`main` window only):
/// Validates path against SSRF/traversal/CRLF, strips forged auth headers, injects credentials
/// strictly from Rust memory, strips `Set-Cookie`/sensitive response headers, and preserves binary bytes.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_fetch(
    window: WebviewWindow,
    runtime: State<'_, Arc<Plane1RuntimeManager>>,
    request: DesktopApiFetchRequest,
) -> Result<DesktopApiFetchResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_fetch")?;
    let creds = runtime.active_credentials(None)?;
    tauri::async_runtime::spawn_blocking(move || execute_ipc_fetch_against_runtime(&creds, &request))
        .await
        .map_err(|err| {
            SecurityError::new(
                "IPC_FETCH_TASK_JOIN_ERROR",
                format!("Failed to join desktop_api_fetch task: {}", err),
            )
        })?
}

/// C3 Zero-Credential SSE Open IPC (`main` window only · R2 P1-2 compliant):
/// Supports BOTH `GET /api/plane1/ip01/status-events` and `POST /api/plane1/turns` with JSON body,
/// streaming chunks over `tauri::ipc::Channel` while tracking cancellation in `SseStreamRegistry`.
#[tauri::command(rename_all = "snake_case")]
async fn desktop_api_sse_open(
    window: WebviewWindow,
    runtime: State<'_, Arc<Plane1RuntimeManager>>,
    sse_registry: State<'_, Arc<SseStreamRegistry>>,
    request: DesktopApiSseOpenRequest,
    on_event: Channel<DesktopSseChannelEvent>,
) -> Result<DesktopApiSseOpenResponse, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_open")?;
    let creds = runtime.active_credentials(None)?;
    let registry = Arc::clone(sse_registry.inner());
    tauri::async_runtime::spawn_blocking(move || {
        registry.open_sse_stream_with_emitter(&creds, &request, move |event| {
            on_event.send(event).map_err(|err| err.to_string())
        })
    })
    .await
    .map_err(|err| {
        SecurityError::new(
            "IPC_SSE_OPEN_TASK_JOIN_ERROR",
            format!("Failed to join desktop_api_sse_open task: {}", err),
        )
    })?
}

/// Idempotent SSE close & resource reclaim IPC (`main` window only).
#[tauri::command(rename_all = "snake_case")]
fn desktop_api_sse_close(
    window: WebviewWindow,
    sse_registry: State<'_, Arc<SseStreamRegistry>>,
    stream_id: String,
) -> Result<DesktopApiSseCloseReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "desktop_api_sse_close")?;
    sse_registry.close_stream(&stream_id)
}

/// Independent high-risk human confirmation IPC (`main` window only):
/// Zero renderer boolean trust. Triggers a blocking OS-native macOS confirmation dialog off WebView
/// and mints a single-use 60s HMAC-SHA256 ticket bound to `(action, action_id, target)`.
#[tauri::command(rename_all = "snake_case")]
async fn confirm_human_action(
    window: WebviewWindow,
    runtime: State<'_, Arc<Plane1RuntimeManager>>,
    action: String,
    action_id: String,
    summary: String,
    target: String,
) -> Result<HumanConfirmTicketReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "confirm_human_action")?;
    let mgr = Arc::clone(runtime.inner());
    tauri::async_runtime::spawn_blocking(move || {
        mgr.confirm_human_action_native(&action, &action_id, &summary, &target)
    })
    .await
    .map_err(|err| {
        SecurityError::new(
            "CONFIRM_TASK_JOIN_ERROR",
            format!("Failed to join native confirmation dialog task: {}", err),
        )
    })?
}

/// Rust-native authentication sheet skeleton (`main` window only):
/// Evaluates `issuerFingerprint` partition state & revoke locks fail-closed with zero credential leakage.
#[tauri::command(rename_all = "snake_case")]
fn open_native_auth_sheet(
    app: AppHandle,
    window: WebviewWindow,
    request: NativeAuthSheetRequest,
) -> Result<NativeAuthSheetReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "open_native_auth_sheet")?;
    let auth_dir = resolve_auth_state_dir(&app)?;
    let store = DesktopAuthStateStore::new(auth_dir);
    evaluate_native_auth_sheet(&store, &request)
}

/// Quick-capture draft submission IPC (`quick-capture` window ONLY):
/// Enforces length/control-character validation and idempotency with zero credential exposure.
#[tauri::command(rename_all = "snake_case")]
fn submit_quick_draft(
    window: WebviewWindow,
    draft_store: State<'_, Arc<QuickDraftStore>>,
    request: QuickDraftSubmissionRequest,
) -> Result<QuickDraftReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "submit_quick_draft")?;
    draft_store.submit(&request)
}

/// Quick-capture hide window IPC (`quick-capture` window ONLY).
#[tauri::command(rename_all = "snake_case")]
fn hide_quick_capture(window: WebviewWindow) -> Result<HideWindowReceipt, SecurityError> {
    verify_caller_context_for_command(&window, "hide_quick_capture")?;
    window.hide().map_err(|err| {
        SecurityError::new(
            "WINDOW_HIDE_ERROR",
            format!("Unable to hide quick-capture window: {}", err),
        )
    })?;
    Ok(HideWindowReceipt {
        window: "quick-capture".to_string(),
        hidden: true,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(Arc::new(Plane1RuntimeManager::new()))
        .manage(Arc::new(SseStreamRegistry::new()))
        .manage(Arc::new(QuickDraftStore::new()))
        .setup(|app| {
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
        // Strictly minimal F05/ADR-5 2D-gated command set (9 main + 2 quick-capture = 11 commands):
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
            let sse = app_handle.state::<Arc<SseStreamRegistry>>();
            let _ = sse.close_all_streams();
            let runtime = app_handle.state::<Arc<Plane1RuntimeManager>>();
            runtime.shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security::{
        validate_caller_context, validate_command_allowed, ALLOWED_COMMANDS,
        MAIN_WINDOW_ALLOWED_COMMANDS, QUICK_CAPTURE_WINDOW_ALLOWED_COMMANDS,
    };

    #[test]
    fn test_native_ipc_allowlist_and_2d_caller_context_fail_closed_invariants() {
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

        // Release caller gate: accepts only main/quick-capture + tauri origin, rejects dev loopback & external origins
        assert!(validate_caller_context("main", "tauri://localhost/", false).is_ok());
        assert!(validate_caller_context("main", "tauri://LOCALHOST/#cockpit", false).is_ok());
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
            validate_caller_context("quick-capture", "http://127.0.0.1:1420/", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_caller_context("main", "https://evil.example.com/", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_caller_context("main", "tauri://localhost.evil.com/", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
        assert_eq!(
            validate_caller_context("main", "file:///etc/passwd", false)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );

        // Debug caller gate: permits 127.0.0.1:1420 / LOCALHOST:1420 but still rejects other ports and non-loopback hosts
        assert!(validate_caller_context("main", "http://LOCALHOST:1420/", true).is_ok());
        assert!(validate_caller_context("quick-capture", "http://127.0.0.1:1420/", true).is_ok());
        assert_eq!(
            validate_caller_context("main", "http://127.0.0.1:19630/", true)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );

        // 2D matrix cross-window enforcement
        assert!(validate_caller_context_for_command(
            "main",
            "tauri://localhost/",
            "desktop_api_sse_open",
            false
        )
        .is_ok());
        assert!(validate_caller_context_for_command(
            "quick-capture",
            "tauri://localhost/",
            "submit_quick_draft",
            false
        )
        .is_ok());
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
}
