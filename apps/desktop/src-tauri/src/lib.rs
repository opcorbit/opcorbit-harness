pub mod plane1_runtime;
pub mod security;

use plane1_runtime::{HumanConfirmTicketReceipt, Plane1BootstrapPayload, Plane1RuntimeManager};
use security::{
    inspect_capabilities_manifest, reopen_and_verify_artifact_in_dir,
    save_verified_artifact_in_dir, validate_caller_context,
    CapabilityAuditReport, SavedArtifactReceipt, SecurityError, VerifiedReopenReceipt,
};
use std::path::PathBuf;
use std::sync::Arc;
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

fn verify_caller_context(window: &WebviewWindow) -> Result<(String, String), SecurityError> {
    let label = window.label().to_string();
    let url = window
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    validate_caller_context(&label, &url, cfg!(debug_assertions))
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
    verify_caller_context(&window)?;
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
    verify_caller_context(&window)?;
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
    let (label, origin) = verify_caller_context(&window)?;
    let exports_dir = resolve_exports_dir(&app)?;
    inspect_capabilities_manifest(&exports_dir, &label, &origin, cfg!(debug_assertions))
}

/// Async out-of-band bootstrap IPC (never blocks the macOS main UI thread):
/// spawns/attaches local `127.0.0.1:0` `Plane1RuntimeServer` and returns `api_base_url`
/// + `session_token` ONLY (strictly excludes `human_confirm_hmac_secret`).
#[tauri::command(rename_all = "snake_case")]
async fn get_plane1_bootstrap(
    app: AppHandle,
    window: WebviewWindow,
    runtime: State<'_, Arc<Plane1RuntimeManager>>,
) -> Result<Plane1BootstrapPayload, SecurityError> {
    verify_caller_context(&window)?;
    let data_dir = resolve_plane1_data_dir(&app)?;
    let mgr = Arc::clone(runtime.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.ensure_started(&data_dir))
        .await
        .map_err(|err| {
            SecurityError::new(
                "RUNTIME_TASK_JOIN_ERROR",
                format!("Failed to join Plane 1 bootstrap worker task: {}", err),
            )
        })?
}

/// Independent high-risk human confirmation IPC (P1-1):
/// Zero renderer boolean trust (`operator_confirmed` removed). Triggers a blocking OS-native
/// macOS confirmation dialog off the WebView and mints a single-use 60s HMAC-SHA256 ticket
/// bound to exact `(action, action_id, target)` ONLY if the human operator clicks confirm.
#[tauri::command(rename_all = "snake_case")]
async fn confirm_human_action(
    window: WebviewWindow,
    runtime: State<'_, Arc<Plane1RuntimeManager>>,
    action: String,
    action_id: String,
    summary: String,
    target: String,
) -> Result<HumanConfirmTicketReceipt, SecurityError> {
    verify_caller_context(&window)?;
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(Arc::new(Plane1RuntimeManager::new()))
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
        // Strictly minimal F05 command allowlist: NO arbitrary shell, NO unrestricted fs plugins.
        .invoke_handler(tauri::generate_handler![
            save_verified_artifact,
            reopen_and_verify_artifact,
            inspect_capabilities,
            get_plane1_bootstrap,
            confirm_human_action
        ])
        .build(tauri::generate_context!())
        .expect("error while building OpcOrbit Desktop application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            let runtime = app_handle.state::<Arc<Plane1RuntimeManager>>();
            runtime.shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security::{validate_command_allowed, ALLOWED_COMMANDS};

    #[test]
    fn test_native_ipc_allowlist_and_caller_context_fail_closed_invariants() {
        assert_eq!(
            ALLOWED_COMMANDS,
            &[
                "save_verified_artifact",
                "reopen_and_verify_artifact",
                "inspect_capabilities",
                "get_plane1_bootstrap",
                "confirm_human_action",
            ]
        );
        for cmd in ALLOWED_COMMANDS {
            assert!(validate_command_allowed(cmd).is_ok());
        }
        for forbidden in [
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

        // Release caller gate: accepts only main + tauri origin (including mixed-case localhost), rejects dev loopback & external origins
        assert!(validate_caller_context("main", "tauri://localhost/", false).is_ok());
        assert!(validate_caller_context("main", "tauri://LOCALHOST/#cockpit", false).is_ok());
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
            validate_caller_context("main", "http://LOCALHOST:1420/", false)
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
        assert_eq!(
            validate_caller_context("main", "http://127.0.0.1:19630/", true)
                .unwrap_err()
                .code,
            "UNAUTHORIZED_ORIGIN"
        );
    }
}
