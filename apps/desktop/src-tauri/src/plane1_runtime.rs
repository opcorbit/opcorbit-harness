use crate::security::SecurityError;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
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

const STARTUP_TIMEOUT_SECS: u64 = 15;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plane1BootstrapPayload {
    pub api_base_url: String,
    pub session_token: String,
    pub execution_mode: String,
    pub browser_target_url: String,
    pub runtime_pid: Option<u32>,
    pub allowed_origins: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HumanConfirmTokenReceipt {
    pub approved: bool,
    pub action: String,
    pub action_id: String,
    pub human_confirm_token: String,
    pub issued_at_ms: u64,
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
    human_confirm_token: String,
    execution_mode: String,
    child: Option<Child>,
    runtime_pid: Option<u32>,
}

pub struct Plane1RuntimeManager {
    state: Mutex<Option<ActiveRuntime>>,
}

impl Default for Plane1RuntimeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Plane1RuntimeManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(None),
        }
    }

    pub fn ensure_started(&self, data_dir: &Path) -> Result<Plane1BootstrapPayload, SecurityError> {
        let mut guard = self.state.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
        })?;

        if let Some(active) = guard.as_mut() {
            if let Some(child) = active.child.as_mut() {
                match child.try_wait() {
                    Ok(None) => {
                        return Ok(build_bootstrap_payload(active));
                    }
                    Ok(Some(_)) | Err(_) => {
                        // Child exited unexpectedly; clean up and respawn.
                        kill_and_wait_child(child);
                        *guard = None;
                    }
                }
            } else {
                return Ok(build_bootstrap_payload(active));
            }
        }

        // Optional external pre-started loopback runtime (strictly loopback validated)
        if let Ok(external_url) = std::env::var("OPCORBIT_PLANE1_EXTERNAL_URL") {
            let trimmed_url = validate_loopback_runtime_url(&external_url)?;
            let ext_session = std::env::var("OPCORBIT_PLANE1_EXTERNAL_SESSION_TOKEN")
                .map_err(|_| {
                    SecurityError::new(
                        "MISSING_RUNTIME_SESSION_TOKEN",
                        "OPCORBIT_PLANE1_EXTERNAL_SESSION_TOKEN is required when OPCORBIT_PLANE1_EXTERNAL_URL is set",
                    )
                })?;
            let session_token = ext_session.trim().to_string();
            if session_token.len() < 12 {
                return Err(SecurityError::new(
                    "INVALID_RUNTIME_SESSION_TOKEN",
                    "External Plane 1 session token is too short",
                ));
            }
            let human_confirm_token =
                std::env::var("OPCORBIT_PLANE1_EXTERNAL_HUMAN_CONFIRM_TOKEN")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| s.len() >= 12)
                    .unwrap_or_else(|| generate_csprng_token("p1hcfm").unwrap_or_default());

            if human_confirm_token.is_empty() || human_confirm_token == session_token {
                return Err(SecurityError::new(
                    "INVALID_HUMAN_CONFIRM_TOKEN",
                    "humanConfirmToken must be non-empty and strictly distinct from sessionToken",
                ));
            }

            let active = ActiveRuntime {
                api_base_url: trimmed_url,
                session_token,
                human_confirm_token,
                execution_mode: "byos_internal_self_use".to_string(),
                child: None,
                runtime_pid: None,
            };
            let payload = build_bootstrap_payload(&active);
            *guard = Some(active);
            return Ok(payload);
        }

        let spawned = spawn_managed_plane1_server(data_dir)?;
        let payload = build_bootstrap_payload(&spawned);
        *guard = Some(spawned);
        Ok(payload)
    }

    pub fn confirm_human_action(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        operator_confirmed: bool,
    ) -> Result<HumanConfirmTokenReceipt, SecurityError> {
        let normalized_action = validate_confirm_action(action)?;
        let normalized_id = action_id.trim();
        let normalized_summary = summary.trim();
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
        if !operator_confirmed {
            return Err(SecurityError::new(
                "HUMAN_CONFIRMATION_DECLINED",
                "Operator declined or did not explicitly confirm high-risk action",
            ));
        }

        let guard = self.state.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
        })?;
        let active = guard.as_ref().ok_or_else(|| {
            SecurityError::new(
                "RUNTIME_NOT_STARTED",
                "Plane 1 runtime server must be bootstrapped before human confirmation",
            )
        })?;

        let issued_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        Ok(HumanConfirmTokenReceipt {
            approved: true,
            action: normalized_action.to_string(),
            action_id: normalized_id.to_string(),
            human_confirm_token: active.human_confirm_token.clone(),
            issued_at_ms,
        })
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.state.lock() {
            if let Some(mut active) = guard.take() {
                if let Some(mut child) = active.child.take() {
                    kill_and_wait_child(&mut child);
                }
            }
        }
    }
}

impl Drop for Plane1RuntimeManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn build_bootstrap_payload(active: &ActiveRuntime) -> Plane1BootstrapPayload {
    Plane1BootstrapPayload {
        api_base_url: active.api_base_url.clone(),
        session_token: active.session_token.clone(),
        execution_mode: active.execution_mode.clone(),
        browser_target_url: format!(
            "{}/__local-browser-target?tag=desktop-live",
            active.api_base_url
        ),
        runtime_pid: active.runtime_pid,
        allowed_origins: PLANE1_ALLOWED_ORIGINS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    }
}

pub fn validate_confirm_action(action: &str) -> Result<&'static str, SecurityError> {
    match action.trim() {
        "browser_irreversible" => Ok("browser_irreversible"),
        "pr_merge" => Ok("pr_merge"),
        other => Err(SecurityError::new(
            "INVALID_CONFIRM_ACTION",
            format!(
                "Unsupported high-risk action '{}' (allowed: browser_irreversible, pr_merge)",
                other
            ),
        )),
    }
}

pub fn validate_loopback_runtime_url(raw: &str) -> Result<String, SecurityError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://127.0.0.1:")
        .or_else(|| trimmed.strip_prefix("http://localhost:"))
        .ok_or_else(|| {
            SecurityError::new(
                "INVALID_RUNTIME_ORIGIN",
                format!(
                    "Plane 1 runtime URL '{}' must bind loopback http://127.0.0.1:<port> or http://localhost:<port>",
                    trimmed
                ),
            )
        })?;
    let port: u16 = rest.parse().map_err(|_| {
        SecurityError::new(
            "INVALID_RUNTIME_ORIGIN",
            format!("Invalid loopback port in Plane 1 runtime URL '{}'", trimmed),
        )
    })?;
    if port == 0 {
        return Err(SecurityError::new(
            "INVALID_RUNTIME_ORIGIN",
            "Plane 1 runtime URL port must be >= 1",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn generate_csprng_token(prefix: &str) -> Result<String, SecurityError> {
    let mut bytes = [0u8; 24];
    let mut urandom = File::open("/dev/urandom").map_err(|err| {
        SecurityError::new(
            "CSPRNG_UNAVAILABLE",
            format!("Unable to open /dev/urandom for token generation: {}", err),
        )
    })?;
    urandom.read_exact(&mut bytes).map_err(|err| {
        SecurityError::new(
            "CSPRNG_UNAVAILABLE",
            format!("Unable to read CSPRNG bytes: {}", err),
        )
    })?;
    Ok(format!("{}_{}", prefix, hex::encode(bytes)))
}

fn parse_ready_signal_line(line: &str) -> Option<ReadySignal> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let parsed: ReadySignal = serde_json::from_str(trimmed).ok()?;
    if parsed.ready && (parsed.host == "127.0.0.1" || parsed.host == "localhost") && parsed.port > 0
    {
        Some(parsed)
    } else {
        None
    }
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
    let session_token = generate_csprng_token("p1tok")?;
    let human_confirm_token = generate_csprng_token("p1hcfm")?;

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
        .env("PLANE1_HUMAN_CONFIRM_TOKEN", &human_confirm_token)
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

    let runtime_pid = ready.pid.or(Some(child.id()));
    Ok(ActiveRuntime {
        api_base_url: validated_url,
        session_token,
        human_confirm_token,
        execution_mode: "byos_internal_self_use".to_string(),
        child: Some(child),
        runtime_pid,
    })
}

pub fn kill_and_wait_child(child: &mut Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        // Terminate entire child process group (-pid) cleanly first, then SIGKILL fallback.
        let pgid_arg = format!("-{}", pid);
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pgid_arg])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        let deadline = Instant::now() + Duration::from_millis(600);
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
    fn test_csprng_tokens_are_distinct_and_high_entropy() {
        let s1 = generate_csprng_token("p1tok").expect("session token");
        let h1 = generate_csprng_token("p1hcfm").expect("human confirm token");
        assert!(s1.starts_with("p1tok_"));
        assert!(h1.starts_with("p1hcfm_"));
        assert_eq!(s1.len(), "p1tok_".len() + 48);
        assert_eq!(h1.len(), "p1hcfm_".len() + 48);
        assert_ne!(s1, h1);
    }

    #[test]
    fn test_bootstrap_payload_never_exposes_human_confirm_token() {
        let active = ActiveRuntime {
            api_base_url: "http://127.0.0.1:49152".to_string(),
            session_token: "p1tok_session_secret_value_0000000000000000000000".to_string(),
            human_confirm_token: "p1hcfm_human_only_secret_value_00000000000000000".to_string(),
            execution_mode: "byos_internal_self_use".to_string(),
            child: None,
            runtime_pid: Some(4242),
        };
        let payload = build_bootstrap_payload(&active);
        let serialized = serde_json::to_string(&payload).expect("serialize bootstrap");
        assert!(serialized.contains(&active.session_token));
        assert!(
            !serialized.contains(&active.human_confirm_token),
            "human_confirm_token MUST NEVER appear in get_plane1_bootstrap payload"
        );
        assert!(!serialized.contains("human_confirm_token"));
        assert!(payload
            .allowed_origins
            .contains(&"tauri://localhost".to_string()));
        assert!(payload
            .allowed_origins
            .contains(&"http://127.0.0.1:*".to_string()));
    }

    #[test]
    fn test_confirm_human_action_requires_explicit_operator_approval_and_valid_kind() {
        let mgr = Plane1RuntimeManager::new();
        {
            let mut guard = mgr.state.lock().expect("lock");
            *guard = Some(ActiveRuntime {
                api_base_url: "http://127.0.0.1:49153".to_string(),
                session_token: "p1tok_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                human_confirm_token:
                    "p1hcfm_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
                execution_mode: "byos_internal_self_use".to_string(),
                child: None,
                runtime_pid: None,
            });
        }

        let declined = mgr
            .confirm_human_action("browser_irreversible", "act_1", "Delete staging", false)
            .expect_err("must reject unconfirmed");
        assert_eq!(declined.code, "HUMAN_CONFIRMATION_DECLINED");

        let invalid_kind = mgr
            .confirm_human_action("arbitrary_shell", "act_2", "Bad action", true)
            .expect_err("must reject unknown action");
        assert_eq!(invalid_kind.code, "INVALID_CONFIRM_ACTION");

        let ok = mgr
            .confirm_human_action("browser_irreversible", "act_3", "Confirm click", true)
            .expect("explicit confirm succeeds");
        assert!(ok.approved);
        assert_eq!(ok.action, "browser_irreversible");
        assert!(ok.human_confirm_token.starts_with("p1hcfm_"));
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
        assert!(validate_loopback_runtime_url("http://127.0.0.1:0").is_err());
        assert!(validate_loopback_runtime_url("https://evil.example.com:4310").is_err());
        assert!(validate_loopback_runtime_url("http://127.0.0.1.evil.com:4310").is_err());
    }

    #[test]
    fn test_parse_ready_signal_line() {
        let line =
            r#"{"ready":true,"host":"127.0.0.1","port":52345,"url":"http://127.0.0.1:52345","pid":999}"#;
        let parsed = parse_ready_signal_line(line).expect("parse ready");
        assert_eq!(parsed.port, 52345);
        assert_eq!(parsed.pid, Some(999));
        assert!(parse_ready_signal_line("not json").is_none());
        assert!(parse_ready_signal_line(r#"{"ready":false,"host":"127.0.0.1","port":1,"url":"http://127.0.0.1:1"}"#).is_none());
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

        // Verify process is dead (`kill -0` returns non-zero)
        let alive = Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("probe kill -0")
            .success();
        assert!(!alive, "child process {} must be terminated cleanly", pid);
    }
}
