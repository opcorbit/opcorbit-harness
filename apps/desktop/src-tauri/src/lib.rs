pub mod plane1_runtime;
pub mod security;

use plane1_runtime::{HumanConfirmTokenReceipt, Plane1BootstrapPayload, Plane1RuntimeManager};
use security::{
    inspect_capabilities_manifest, reopen_and_verify_artifact_in_dir,
    save_verified_artifact_in_dir, validate_origin_url, validate_window_label,
    CapabilityAuditReport, SavedArtifactReceipt, SecurityError, VerifiedReopenReceipt,
};
use std::path::PathBuf;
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
    validate_window_label(&label)?;

    let url = window
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    validate_origin_url(&url, cfg!(debug_assertions))?;

    Ok((label, url))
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

/// Out-of-band bootstrap IPC: spawns/attaches local `127.0.0.1:0` `Plane1RuntimeServer`
/// and returns `api_base_url` + `session_token` ONLY (strictly excludes `human_confirm_token`).
#[tauri::command(rename_all = "snake_case")]
fn get_plane1_bootstrap(
    app: AppHandle,
    window: WebviewWindow,
    runtime: State<'_, Plane1RuntimeManager>,
) -> Result<Plane1BootstrapPayload, SecurityError> {
    verify_caller_context(&window)?;
    let data_dir = resolve_plane1_data_dir(&app)?;
    runtime.ensure_started(&data_dir)
}

/// Independent high-risk human confirmation IPC (strictly separate from `get_plane1_bootstrap`).
/// Releases `human_confirm_token` ONLY after explicit operator confirmation for allowed actions.
#[tauri::command(rename_all = "snake_case")]
fn confirm_human_action(
    window: WebviewWindow,
    runtime: State<'_, Plane1RuntimeManager>,
    action: String,
    action_id: String,
    summary: String,
    operator_confirmed: bool,
) -> Result<HumanConfirmTokenReceipt, SecurityError> {
    verify_caller_context(&window)?;
    runtime.confirm_human_action(&action, &action_id, &summary, operator_confirmed)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(Plane1RuntimeManager::new())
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
            let runtime = app_handle.state::<Plane1RuntimeManager>();
            runtime.shutdown();
        }
    });
}
