use crate::security::SecurityError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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

pub const HUMAN_CONFIRM_TICKET_PREFIX: &str = "p1tkt.v1.";
pub const HUMAN_CONFIRM_TICKET_TTL_MS: u64 = 60_000;

const STARTUP_TIMEOUT_SECS: u64 = 15;
const SHUTDOWN_GRACE_MS: u64 = 1_500;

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
            let human_confirm_hmac_secret =
                std::env::var("OPCORBIT_PLANE1_EXTERNAL_HUMAN_CONFIRM_HMAC_SECRET")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| s.len() >= 16)
                    .unwrap_or_else(|| generate_csprng_secret("p1hcsec", 32).unwrap_or_default());

            if human_confirm_hmac_secret.is_empty() || human_confirm_hmac_secret == session_token {
                return Err(SecurityError::new(
                    "INVALID_HUMAN_CONFIRM_SECRET",
                    "human_confirm_hmac_secret must be non-empty and strictly distinct from sessionToken",
                ));
            }

            let active = ActiveRuntime {
                api_base_url: trimmed_url,
                session_token,
                human_confirm_hmac_secret,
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

    /// Triggers an OS-level native blocking confirmation dialog outside WebView JS and,
    /// ONLY if the human operator clicks confirm, mints a single-use 60s HMAC-SHA256
    /// ticket bound to exact `(action, action_id, target, nonce, expiresAtMs)`.
    pub fn confirm_human_action_native(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError> {
        self.confirm_human_action_with_prompt(
            action,
            action_id,
            summary,
            target,
            prompt_native_os_confirmation,
        )
    }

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

        // Verify runtime is active & snapshot the out-of-band HMAC secret BEFORE blocking on OS dialog
        // (do NOT hold Mutex across the blocking native OS confirmation dialog).
        let signing_secret = {
            let guard = self.state.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
            })?;
            let active = guard.as_ref().ok_or_else(|| {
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

pub fn generate_csprng_hex(byte_len: usize) -> Result<String, SecurityError> {
    let mut bytes = vec![0u8; byte_len];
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
    Ok(hex::encode(bytes))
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

    let runtime_pid = ready.pid.or(Some(child.id()));
    Ok(ActiveRuntime {
        api_base_url: validated_url,
        session_token,
        human_confirm_hmac_secret,
        execution_mode: "byos_internal_self_use".to_string(),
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
    fn test_bootstrap_payload_never_exposes_hmac_secret() {
        let active = ActiveRuntime {
            api_base_url: "http://127.0.0.1:49152".to_string(),
            session_token: "p1tok_session_secret_value_0000000000000000000000".to_string(),
            human_confirm_hmac_secret:
                "p1hcsec_never_expose_to_webview_00000000000000000000000000000000".to_string(),
            execution_mode: "byos_internal_self_use".to_string(),
            child: None,
            runtime_pid: Some(4242),
        };
        let payload = build_bootstrap_payload(&active);
        let serialized = serde_json::to_string(&payload).expect("serialize bootstrap");
        assert!(serialized.contains(&active.session_token));
        assert!(
            !serialized.contains(&active.human_confirm_hmac_secret),
            "human_confirm_hmac_secret MUST NEVER appear in get_plane1_bootstrap payload"
        );
        assert!(!serialized.contains("human_confirm"));
    }

    #[test]
    fn test_confirm_human_action_rejects_cancel_and_mints_distinct_action_bound_hmac_tickets() {
        let mgr = Plane1RuntimeManager::new();
        let test_secret = "p1hcsec_unit_test_hmac_secret_11112222333344445555666677778888";
        {
            let mut guard = mgr.state.lock().expect("lock");
            *guard = Some(ActiveRuntime {
                api_base_url: "http://127.0.0.1:49153".to_string(),
                session_token: "p1tok_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                human_confirm_hmac_secret: test_secret.to_string(),
                execution_mode: "byos_internal_self_use".to_string(),
                child: None,
                runtime_pid: None,
            });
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
        assert!(parse_ready_signal_line(
            r#"{"ready":false,"host":"127.0.0.1","port":1,"url":"http://127.0.0.1:1"}"#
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
}
