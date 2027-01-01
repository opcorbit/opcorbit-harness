use crate::auth_state::PartitionAuthStatusSummary;
use crate::ipc_gateway::{
    parse_bounded_http_response, InFlightFetchRegistry, SanitizedSessionView, SseStreamRegistry,
};
use crate::runtime_hygiene::{RuntimeLifecyclePhase, DEFAULT_IDLE_HIBERNATE_SECS};
use crate::security::SecurityError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard};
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
/// G-P1-01 + R2-S2-01: Upper bound waiting for an old managed child on the same `PLANE1_DATA_DIR`
/// to finish reaping before rejecting spawn Fail-Closed (`RUNTIME_REAP_TIMEOUT`).
pub const DEFAULT_REAP_BARRIER_TIMEOUT_MS: u64 = SHUTDOWN_GRACE_MS + 1_000;
const HEALTH_PROBE_TIMEOUT_MS: u64 = 3_000;
const HEALTH_PROBE_MAX_BYTES: usize = 65_536;

/// Injectable monotonic millisecond clock for wait-free idle tracking & deterministic unit tests.
pub trait MonotonicClock: Send + Sync {
    fn elapsed_ms(&self) -> u64;
}

struct SystemMonotonicClock {
    origin: Instant,
}

impl SystemMonotonicClock {
    fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl MonotonicClock for SystemMonotonicClock {
    fn elapsed_ms(&self) -> u64 {
        self.origin.elapsed().as_millis().min(u64::MAX as u128) as u64
    }
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(1)
}

/// Zero-credential metadata persisted strictly in Rust memory while a managed Plane 1 process
/// is hibernated. Intentionally stores ZERO tokens, bearer assertions, or HMAC secrets!
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HibernatedRuntimeMeta {
    pub canonical_data_dir: PathBuf,
    pub hibernated_at_ms: u64,
    pub reason: String,
}

/// Result of querying active runtime credentials when managed hibernation is supported.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialsOrWake {
    Active(ActiveRuntimeCredentials),
    Hibernated(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HibernateCheckOutcome {
    Hibernated {
        canonical_data_dir: PathBuf,
        hibernated_at_ms: u64,
    },
    SkippedNotRunning,
    SkippedAlreadyHibernated,
    SkippedExternal,
    SkippedLockedOrExiting,
    SkippedNotIdleYet {
        idle_elapsed_ms: u64,
        idle_timeout_ms: u64,
    },
    BlockedByActiveTraffic {
        active_fetches: usize,
        active_sse: usize,
    },
    BlockedByHumanConfirm {
        in_flight_human_confirms: usize,
    },
    BlockedByInFlightSpawn,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeDiagnosticsSnapshot {
    pub lifecycle_phase: RuntimeLifecyclePhase,
    pub runtime_ownership: String,
    pub idle_timeout_secs: u64,
    pub idle_elapsed_secs: u64,
    pub hibernation_count: u64,
    pub wake_count: u64,
    pub last_hibernated_at_ms: Option<u64>,
    pub last_woke_at_ms: Option<u64>,
    pub in_flight_human_confirms: usize,
    pub managed_runtime_pid: Option<u32>,
}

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

/// Owns a managed Plane 1 child subprocess (and Unix process group `pgid`); `Drop` reaps it via
/// `-TERM` (1500ms) -> `-KILL`. Callers MUST move out of `self.state` mutex before dropping (S2-09).
pub(crate) struct ManagedChildGuard {
    child: Option<Child>,
    #[cfg(unix)]
    pgid: u32,
}
impl ManagedChildGuard {
    pub(crate) fn new(child: Child) -> Self {
        #[cfg(unix)]
        let pgid = child.id();
        Self { child: Some(child), #[cfg(unix)] pgid }
    }
    pub(crate) fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(Child::id)
    }
    fn try_wait_exited(&mut self) -> bool {
        self.child.as_mut().map(|c| !matches!(c.try_wait(), Ok(None))).unwrap_or(true)
    }
}
impl Drop for ManagedChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            kill_and_wait_child_pgid(&mut child, self.pgid);
            #[cfg(not(unix))]
            kill_and_wait_child(&mut child);
        }
    }
}

/// Algebraic ownership (PR-1b): `External` has NO `Child`/PID field so exit/shutdown can never kill it.
enum RuntimeOwnership {
    Managed(ManagedChildGuard),
    External { endpoint_origin: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ManagedSpawnKey {
    instance_before: u64,
    handshake_generation: u64,
    canonical_data_dir: PathBuf,
}

struct ManagedSpawnFlight {
    result: Mutex<Option<Result<u64, SecurityError>>>,
    cvar: Condvar,
}
impl ManagedSpawnFlight {
    fn new() -> Self { Self { result: Mutex::new(None), cvar: Condvar::new() } }
    fn complete(&self, outcome: Result<u64, SecurityError>) {
        if let Ok(mut g) = self.result.lock() {
            if g.is_none() {
                *g = Some(outcome);
                self.cvar.notify_all();
            }
        }
    }
    fn wait_with_abort_check<F>(&self, mut abort_check: F) -> Result<u64, SecurityError>
    where
        F: FnMut() -> Result<(), SecurityError>,
    {
        loop {
            abort_check()?;
            let g = self.result.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Single-flight lock poisoned")
            })?;
            if let Some(outcome) = g.clone() {
                drop(g);
                abort_check()?;
                return outcome;
            }
            let (next_g, _) = self
                .cvar
                .wait_timeout(g, Duration::from_millis(25))
                .map_err(|_| {
                    SecurityError::new("RUNTIME_LOCK_POISONED", "Single-flight wait poisoned")
                })?;
            if let Some(outcome) = next_g.clone() {
                drop(next_g);
                abort_check()?;
                return outcome;
            }
        }
    }
}

/// G-P1-01 + R2-S2-01: Per-`canonical_data_dir` reap barrier ensuring any wake/spawn on the same
/// `PLANE1_DATA_DIR` waits strictly outside all locks until the previous managed child process
/// group is fully reaped, or rejects Fail-Closed (`RUNTIME_REAP_TIMEOUT`) if reaping times out.
pub(crate) struct ReapBarrier {
    done: Mutex<bool>,
    cvar: Condvar,
}

impl ReapBarrier {
    fn new() -> Self {
        Self {
            done: Mutex::new(false),
            cvar: Condvar::new(),
        }
    }

    pub(crate) fn signal_done(&self) {
        if let Ok(mut done) = self.done.lock() {
            *done = true;
            self.cvar.notify_all();
        }
    }

    fn wait_with_timeout<F>(
        &self,
        timeout: Duration,
        mut abort_check: F,
    ) -> Result<(), SecurityError>
    where
        F: FnMut() -> Result<(), SecurityError>,
    {
        let deadline = Instant::now() + timeout;
        loop {
            abort_check()?;
            let now = Instant::now();
            let guard = self.done.lock().map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Reap barrier lock poisoned")
            })?;
            if *guard {
                drop(guard);
                abort_check()?;
                return Ok(());
            }
            if now >= deadline {
                return Err(SecurityError::new(
                    "RUNTIME_REAP_TIMEOUT",
                    "Previous managed runtime process on the same data directory did not finish reaping within timeout (fail-closed)",
                ));
            }
            let wait_slice = deadline
                .saturating_duration_since(now)
                .min(Duration::from_millis(25));
            let (next_guard, _) = self.cvar.wait_timeout(guard, wait_slice).map_err(|_| {
                SecurityError::new("RUNTIME_LOCK_POISONED", "Reap barrier wait poisoned")
            })?;
            if *next_guard {
                drop(next_guard);
                abort_check()?;
                return Ok(());
            }
        }
    }
}

/// RAII guard registered BEFORE unlocking `runtime.state` whenever a `Managed` child is taken
/// for reaping. Its `Drop` reaps `active` strictly OUTSIDE all locks FIRST, and ONLY AFTER the
/// process group is completely reaped removes the exact `Arc::ptr_eq` entry and notifies waiters.
pub(crate) struct ReapBarrierGuard<'a> {
    state: &'a Mutex<RuntimeManagerInner>,
    active: Option<ActiveRuntime>,
    registration: Option<(PathBuf, Arc<ReapBarrier>)>,
}

impl Drop for ReapBarrierGuard<'_> {
    fn drop(&mut self) {
        // 1. Reap ManagedChildGuard strictly outside all locks FIRST!
        drop(self.active.take());
        // 2. ONLY AFTER process group is completely exited, clear matching barrier & notify waiters.
        if let Some((canonical_data_dir, barrier)) = self.registration.take() {
            if let Ok(mut inner) = self.state.lock() {
                if let Some(entries) = inner.reaping_data_dirs.get_mut(&canonical_data_dir) {
                    entries.retain(|b| !Arc::ptr_eq(b, &barrier));
                    if entries.is_empty() {
                        inner.reaping_data_dirs.remove(&canonical_data_dir);
                    }
                }
            }
            barrier.signal_done();
        }
    }
}

fn wrap_active_with_reap_barrier<'a>(
    state: &'a Mutex<RuntimeManagerInner>,
    inner: &mut RuntimeManagerInner,
    active: Option<ActiveRuntime>,
) -> ReapBarrierGuard<'a> {
    let registration = active.as_ref().and_then(|rt| {
        if matches!(rt.ownership, RuntimeOwnership::Managed(_)) {
            rt.managed_data_dir.clone().map(|dir| {
                let barrier = Arc::new(ReapBarrier::new());
                inner
                    .reaping_data_dirs
                    .entry(dir.clone())
                    .or_default()
                    .push(Arc::clone(&barrier));
                (dir, barrier)
            })
        } else {
            None
        }
    });
    ReapBarrierGuard {
        state,
        active,
        registration,
    }
}

/// Wait-free RAII guard held across `confirm_human_action` (both pre-wake and blocking OS alert)
/// so the idle watchdog never hibernates the active runtime while an operator confirmation is open.
pub struct OwnedHumanConfirmInFlightGuard {
    mgr: Arc<Plane1RuntimeManager>,
}

impl OwnedHumanConfirmInFlightGuard {
    fn acquire(mgr: Arc<Plane1RuntimeManager>) -> Self {
        mgr.in_flight_human_confirms.fetch_add(1, Ordering::AcqRel);
        mgr.touch_activity();
        Self { mgr }
    }
}

impl Drop for OwnedHumanConfirmInFlightGuard {
    fn drop(&mut self) {
        self.mgr
            .in_flight_human_confirms
            .fetch_sub(1, Ordering::AcqRel);
        self.mgr.touch_activity();
    }
}

struct HumanConfirmInFlightGuard<'a> {
    mgr: &'a Plane1RuntimeManager,
}

impl<'a> HumanConfirmInFlightGuard<'a> {
    fn acquire(mgr: &'a Plane1RuntimeManager) -> Self {
        mgr.in_flight_human_confirms.fetch_add(1, Ordering::AcqRel);
        mgr.touch_activity();
        Self { mgr }
    }
}

impl Drop for HumanConfirmInFlightGuard<'_> {
    fn drop(&mut self) {
        self.mgr
            .in_flight_human_confirms
            .fetch_sub(1, Ordering::AcqRel);
        self.mgr.touch_activity();
    }
}

struct WakingCountGuard<'a> {
    state: &'a Mutex<RuntimeManagerInner>,
}

impl<'a> WakingCountGuard<'a> {
    fn acquire(state: &'a Mutex<RuntimeManagerInner>) -> Self {
        if let Ok(mut inner) = state.lock() {
            inner.waking_count = inner.waking_count.saturating_add(1);
        }
        Self { state }
    }
}

impl Drop for WakingCountGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.state.lock() {
            inner.waking_count = inner.waking_count.saturating_sub(1);
        }
    }
}

fn remove_matching_flight(
    map: &mut HashMap<ManagedSpawnKey, Arc<ManagedSpawnFlight>>,
    key: &ManagedSpawnKey,
    flight: &Arc<ManagedSpawnFlight>,
) {
    if map.get(key).is_some_and(|e| Arc::ptr_eq(e, flight)) {
        map.remove(key);
    }
}

fn notify_flights(flights: Vec<Arc<ManagedSpawnFlight>>, code: &str, msg: &str) {
    for flight in flights {
        flight.complete(Err(SecurityError::new(code, msg)));
    }
}

struct SingleFlightLeaderGuard<'a> {
    state: &'a Mutex<RuntimeManagerInner>,
    key: ManagedSpawnKey,
    flight: Arc<ManagedSpawnFlight>,
    removed: bool,
    outcome: Option<Result<u64, SecurityError>>,
}
impl Drop for SingleFlightLeaderGuard<'_> {
    fn drop(&mut self) {
        if !self.removed {
            if let Ok(mut inner) = self.state.lock() {
                remove_matching_flight(&mut inner.in_flight_spawns, &self.key, &self.flight);
            }
        }
        let outcome = self.outcome.take().unwrap_or_else(|| {
            Err(SecurityError::new("RUNTIME_SPAWN_ABORTED", "Managed runtime leader aborted"))
        });
        self.flight.complete(outcome);
    }
}

#[cfg(test)]
pub(crate) struct ManagedSpawnLaunch {
    pub(crate) api_base_url: String,
    pub(crate) session_token: String,
    pub(crate) human_confirm_hmac_secret: String,
    pub(crate) child: ManagedChildGuard,
    pub(crate) runtime_pid: Option<u32>,
}
#[cfg(test)]
type ManagedSpawnHook = Arc<dyn Fn(&Path) -> Result<ManagedSpawnLaunch, SecurityError> + Send + Sync>;

type ProbeTicket = (u64, u64, String, String);

struct ActiveRuntime {
    api_base_url: String,
    session_token: String,
    /// Shared out-of-band HMAC-SHA256 signing secret ONLY held by Rust & Plane1RuntimeServer.
    /// Strictly NEVER exposed to the WebView renderer!
    human_confirm_hmac_secret: String,
    execution_mode: String,
    ownership: RuntimeOwnership,
    runtime_pid: Option<u32>,
    /// Canonical `PLANE1_DATA_DIR` for `RuntimeOwnership::Managed` instances (used by `ReapBarrierGuard`).
    managed_data_dir: Option<PathBuf>,
}

impl ActiveRuntime {
    fn origin_url(&self) -> &str {
        match &self.ownership {
            RuntimeOwnership::External { endpoint_origin } => endpoint_origin.as_str(),
            RuntimeOwnership::Managed(_) => self.api_base_url.as_str(),
        }
    }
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
    /// PR-1b (S2-15 + Fix R1): Out-of-lock managed spawns deduplicated strictly by
    /// `(instance_before, handshake_generation, canonical_data_dir)`.
    in_flight_spawns: HashMap<ManagedSpawnKey, Arc<ManagedSpawnFlight>>,
    /// W4 PR-a: Zero-credential hibernation metadata (`None` unless managed child hibernated).
    hibernated: Option<HibernatedRuntimeMeta>,
    hibernation_count: u64,
    wake_count: u64,
    last_hibernated_at_ms: Option<u64>,
    last_woke_at_ms: Option<u64>,
    waking_count: usize,
    /// W4 PR-a (`G-P1-01` + `R2-S2-01`): Active out-of-lock reap barriers keyed by `canonical_data_dir`.
    reaping_data_dirs: HashMap<PathBuf, Vec<Arc<ReapBarrier>>>,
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
            in_flight_spawns: HashMap::new(),
            hibernated: None,
            hibernation_count: 0,
            wake_count: 0,
            last_hibernated_at_ms: None,
            last_woke_at_ms: None,
            waking_count: 0,
            reaping_data_dirs: HashMap::new(),
        }
    }

    fn advance_instance_and_invalidate_probes(&mut self) {
        self.runtime_instance_id = self.runtime_instance_id.saturating_add(1);
        self.next_probe_seq = self.next_probe_seq.saturating_add(1);
        self.min_valid_probe_seq = self.next_probe_seq;
        self.latest_completed_probe_seq = self.next_probe_seq;
    }

    fn drain_flights(&mut self) -> Vec<Arc<ManagedSpawnFlight>> {
        self.in_flight_spawns.drain().map(|(_, f)| f).collect()
    }

    fn next_probe_or_take_dead(&mut self) -> (Option<ProbeTicket>, Option<ActiveRuntime>) {
        if let Some(active) = self.active.as_mut() {
            let exited = match &mut active.ownership {
                RuntimeOwnership::Managed(g) => g.try_wait_exited(),
                RuntimeOwnership::External { .. } => false,
            };
            if exited {
                let dead = self.active.take();
                self.advance_instance_and_invalidate_probes();
                return (None, dead);
            }
            let url = active.origin_url().to_string();
            let tok = active.session_token.clone();
            self.next_probe_seq = self.next_probe_seq.saturating_add(1);
            return (Some((self.runtime_instance_id, self.next_probe_seq, url, tok)), None);
        }
        (None, None)
    }
}

pub struct Plane1RuntimeManager {
    state: Mutex<RuntimeManagerInner>,
    session_lock_reason: Mutex<Option<String>>,
    /// W4 PR-a (`P1-01`): Monotonic clock & wait-free activity timestamp strictly OUTSIDE `state` mutex.
    clock: Arc<dyn MonotonicClock>,
    last_activity_elapsed_ms: AtomicU64,
    /// W4 PR-a (`P1-02`): Wait-free counter of in-flight native human confirmations blocking hibernation.
    in_flight_human_confirms: AtomicUsize,
    idle_timeout_ms: AtomicU64,
    reap_barrier_timeout_ms: AtomicU64,
    #[cfg(test)]
    managed_spawner: Option<ManagedSpawnHook>,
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
            clock: Arc::new(SystemMonotonicClock::new()),
            last_activity_elapsed_ms: AtomicU64::new(0),
            in_flight_human_confirms: AtomicUsize::new(0),
            idle_timeout_ms: AtomicU64::new(DEFAULT_IDLE_HIBERNATE_SECS * 1_000),
            reap_barrier_timeout_ms: AtomicU64::new(DEFAULT_REAP_BARRIER_TIMEOUT_MS),
            #[cfg(test)]
            managed_spawner: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_managed_spawner_for_test<F>(spawner: F) -> Self
    where
        F: Fn(&Path) -> Result<ManagedSpawnLaunch, SecurityError> + Send + Sync + 'static,
    {
        Self {
            state: Mutex::new(RuntimeManagerInner::new()),
            session_lock_reason: Mutex::new(None),
            clock: Arc::new(SystemMonotonicClock::new()),
            last_activity_elapsed_ms: AtomicU64::new(0),
            in_flight_human_confirms: AtomicUsize::new(0),
            idle_timeout_ms: AtomicU64::new(DEFAULT_IDLE_HIBERNATE_SECS * 1_000),
            reap_barrier_timeout_ms: AtomicU64::new(DEFAULT_REAP_BARRIER_TIMEOUT_MS),
            managed_spawner: Some(Arc::new(spawner)),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_clock_and_spawner_for_test<F>(
        clock: Arc<dyn MonotonicClock>,
        idle_timeout_ms: u64,
        reap_barrier_timeout_ms: u64,
        spawner: F,
    ) -> Self
    where
        F: Fn(&Path) -> Result<ManagedSpawnLaunch, SecurityError> + Send + Sync + 'static,
    {
        let initial_ms = clock.elapsed_ms();
        Self {
            state: Mutex::new(RuntimeManagerInner::new()),
            session_lock_reason: Mutex::new(None),
            clock,
            last_activity_elapsed_ms: AtomicU64::new(initial_ms),
            in_flight_human_confirms: AtomicUsize::new(0),
            idle_timeout_ms: AtomicU64::new(idle_timeout_ms),
            reap_barrier_timeout_ms: AtomicU64::new(reap_barrier_timeout_ms),
            managed_spawner: Some(Arc::new(spawner)),
        }
    }

    /// 100% wait-free activity timestamp update (P1-01): NEVER acquires `state` or any mutex!
    pub fn touch_activity(&self) {
        let now = self.clock.elapsed_ms();
        self.last_activity_elapsed_ms
            .fetch_max(now, Ordering::Release);
    }

    pub fn idle_elapsed_ms(&self) -> u64 {
        let now = self.clock.elapsed_ms();
        let last = self.last_activity_elapsed_ms.load(Ordering::Acquire);
        now.saturating_sub(last)
    }

    pub fn idle_timeout_ms(&self) -> u64 {
        self.idle_timeout_ms.load(Ordering::Acquire)
    }

    pub fn in_flight_human_confirms_count(&self) -> usize {
        self.in_flight_human_confirms.load(Ordering::Acquire)
    }

    /// Returns a wait-free activity notifier suitable for post-unlock registry hooks (`P1-01`).
    pub fn activity_notifier(self: &Arc<Self>) -> Arc<dyn Fn() + Send + Sync> {
        let mgr = Arc::clone(self);
        Arc::new(move || mgr.touch_activity())
    }

    /// Acquires a wait-free RAII guard marking a native human confirmation as in-flight (`P1-02`).
    pub fn acquire_human_confirm_guard(self: &Arc<Self>) -> OwnedHumanConfirmInFlightGuard {
        OwnedHumanConfirmInFlightGuard::acquire(Arc::clone(self))
    }

    #[cfg(test)]
    pub(crate) fn set_idle_timeout_ms_for_test(&self, timeout_ms: u64) {
        self.idle_timeout_ms.store(timeout_ms, Ordering::Release);
    }

    #[cfg(test)]
    pub(crate) fn set_reap_barrier_timeout_ms_for_test(&self, timeout_ms: u64) {
        self.reap_barrier_timeout_ms
            .store(timeout_ms, Ordering::Release);
    }

    #[cfg(test)]
    pub(crate) fn inject_reap_barrier_for_test(&self, canonical_data_dir: PathBuf) -> Arc<ReapBarrier> {
        let barrier = Arc::new(ReapBarrier::new());
        if let Ok(mut inner) = self.state.lock() {
            inner
                .reaping_data_dirs
                .entry(canonical_data_dir)
                .or_default()
                .push(Arc::clone(&barrier));
        }
        barrier
    }

    #[cfg(test)]
    pub(crate) fn active_session_token_for_test(&self) -> Option<String> {
        self.state
            .lock()
            .ok()
            .and_then(|inner| inner.active.as_ref().map(|a| a.session_token.clone()))
    }

    #[cfg(test)]
    pub(crate) fn active_hmac_secret_for_test(&self) -> Option<String> {
        self.state
            .lock()
            .ok()
            .and_then(|inner| inner.active.as_ref().map(|a| a.human_confirm_hmac_secret.clone()))
    }

    #[cfg(test)]
    pub(crate) fn runtime_instance_id_for_test(&self) -> u64 {
        self.state
            .lock()
            .map(|inner| inner.runtime_instance_id)
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn is_hibernated_for_test(&self) -> bool {
        self.state
            .lock()
            .map(|inner| inner.active.is_none() && inner.hibernated.is_some())
            .unwrap_or(false)
    }

    /// Passive read-only runtime hygiene diagnostics (NEVER calls `touch_activity()`!).
    pub fn diagnostics_snapshot(&self) -> RuntimeDiagnosticsSnapshot {
        let (
            lifecycle_phase,
            runtime_ownership,
            hibernation_count,
            wake_count,
            last_hibernated_at_ms,
            last_woke_at_ms,
            managed_runtime_pid,
        ) = match self.state.lock() {
            Ok(inner) => {
                let is_locked = inner.shutting_down
                    || self
                        .session_lock_reason
                        .lock()
                        .map(|g| g.is_some())
                        .unwrap_or(true);
                let (phase, ownership, pid) = if is_locked {
                    let own = match inner.active.as_ref().map(|a| &a.ownership) {
                        Some(RuntimeOwnership::Managed(_)) => "managed",
                        Some(RuntimeOwnership::External { .. }) => "external",
                        None => "none",
                    };
                    (RuntimeLifecyclePhase::Locked, own.to_string(), None)
                } else if let Some(ref active) = inner.active {
                    match &active.ownership {
                        RuntimeOwnership::Managed(guard) => (
                            RuntimeLifecyclePhase::RunningManaged,
                            "managed".to_string(),
                            active.runtime_pid.or_else(|| guard.pid()),
                        ),
                        RuntimeOwnership::External { .. } => (
                            RuntimeLifecyclePhase::RunningExternal,
                            "external".to_string(),
                            None,
                        ),
                    }
                } else if inner.waking_count > 0 || !inner.in_flight_spawns.is_empty() {
                    (RuntimeLifecyclePhase::Waking, "managed".to_string(), None)
                } else if let Some(ref meta) = inner.hibernated {
                    let reaping = inner
                        .reaping_data_dirs
                        .get(&meta.canonical_data_dir)
                        .is_some_and(|v| !v.is_empty());
                    let phase = if reaping {
                        RuntimeLifecyclePhase::Hibernating
                    } else {
                        RuntimeLifecyclePhase::Hibernated
                    };
                    (phase, "managed".to_string(), None)
                } else {
                    (RuntimeLifecyclePhase::Stopped, "none".to_string(), None)
                };
                (
                    phase,
                    ownership,
                    inner.hibernation_count,
                    inner.wake_count,
                    inner.last_hibernated_at_ms,
                    inner.last_woke_at_ms,
                    pid,
                )
            }
            Err(_) => (
                RuntimeLifecyclePhase::Locked,
                "none".to_string(),
                0,
                0,
                None,
                None,
                None,
            ),
        };

        RuntimeDiagnosticsSnapshot {
            lifecycle_phase,
            runtime_ownership,
            idle_timeout_secs: self.idle_timeout_ms() / 1_000,
            idle_elapsed_secs: self.idle_elapsed_ms() / 1_000,
            hibernation_count,
            wake_count,
            last_hibernated_at_ms,
            last_woke_at_ms,
            in_flight_human_confirms: self.in_flight_human_confirms_count(),
            managed_runtime_pid,
        }
    }

    /// Evaluates managed idle hibernation under `runtime.state -> runtime.session_lock_reason -> (fetch | sse)`.
    /// Returns an optional `ReapBarrierGuard` that the caller MUST drop strictly OUTSIDE `session` and `runtime.state`!
    pub(crate) fn try_begin_hibernate_if_idle(
        &self,
        fetch_registry: &InFlightFetchRegistry,
        sse_registry: &SseStreamRegistry,
    ) -> (HibernateCheckOutcome, Option<ReapBarrierGuard<'_>>) {
        let Ok(mut inner) = self.state.lock() else {
            return (HibernateCheckOutcome::SkippedLockedOrExiting, None);
        };
        if inner.shutting_down || self.assert_session_unlocked().is_err() {
            return (HibernateCheckOutcome::SkippedLockedOrExiting, None);
        }
        if !inner.in_flight_spawns.is_empty() || inner.waking_count > 0 {
            return (HibernateCheckOutcome::BlockedByInFlightSpawn, None);
        }
        let confirms = self.in_flight_human_confirms.load(Ordering::Acquire);
        if confirms > 0 {
            return (
                HibernateCheckOutcome::BlockedByHumanConfirm {
                    in_flight_human_confirms: confirms,
                },
                None,
            );
        }
        let Some(ref active) = inner.active else {
            return if inner.hibernated.is_some() {
                (HibernateCheckOutcome::SkippedAlreadyHibernated, None)
            } else {
                (HibernateCheckOutcome::SkippedNotRunning, None)
            };
        };
        let canonical_data_dir = match &active.ownership {
            RuntimeOwnership::External { .. } => {
                return (HibernateCheckOutcome::SkippedExternal, None);
            }
            RuntimeOwnership::Managed(_) => match active.managed_data_dir.clone() {
                Some(dir) => dir,
                None => return (HibernateCheckOutcome::SkippedNotRunning, None),
            },
        };

        // Acyclic lock order: runtime.state -> fetch_registry, then runtime.state -> sse_registry.
        let active_fetches = fetch_registry.active_count();
        let active_sse = sse_registry.active_count();
        if active_fetches > 0 || active_sse > 0 {
            return (
                HibernateCheckOutcome::BlockedByActiveTraffic {
                    active_fetches,
                    active_sse,
                },
                None,
            );
        }

        let idle_elapsed_ms = self.idle_elapsed_ms();
        let idle_timeout_ms = self.idle_timeout_ms();
        if idle_elapsed_ms < idle_timeout_ms {
            return (
                HibernateCheckOutcome::SkippedNotIdleYet {
                    idle_elapsed_ms,
                    idle_timeout_ms,
                },
                None,
            );
        }

        let taken = inner.active.take();
        let reap_guard = wrap_active_with_reap_barrier(&self.state, &mut inner, taken);
        inner.advance_instance_and_invalidate_probes();
        let hibernated_at_ms = current_unix_ms();
        inner.hibernated = Some(HibernatedRuntimeMeta {
            canonical_data_dir: canonical_data_dir.clone(),
            hibernated_at_ms,
            reason: "idle_timeout".to_string(),
        });
        inner.hibernation_count = inner.hibernation_count.saturating_add(1);
        inner.last_hibernated_at_ms = Some(hibernated_at_ms);

        (
            HibernateCheckOutcome::Hibernated {
                canonical_data_dir,
                hibernated_at_ms,
            },
            Some(reap_guard),
        )
    }

    pub fn maybe_hibernate_if_idle(
        &self,
        fetch_registry: &InFlightFetchRegistry,
        sse_registry: &SseStreamRegistry,
    ) -> HibernateCheckOutcome {
        let (outcome, reap_guard) = self.try_begin_hibernate_if_idle(fetch_registry, sse_registry);
        // ReapBarrierGuard drops here strictly OUTSIDE `self.state`!
        drop(reap_guard);
        outcome
    }

    /// Waits strictly OUTSIDE `session` and `runtime.state` locks for any active reap barriers on
    /// `canonical_data_dir` up to `reap_barrier_timeout_ms`, checking session lock & caller cancellation.
    /// Fail-Closed: rejects with `RUNTIME_REAP_TIMEOUT` if the old child has not exited in time (`R2-S2-01`).
    fn wait_for_reap_barriers_out_of_lock<F>(
        &self,
        canonical_data_dir: &Path,
        overall_deadline: Instant,
        abort_check: &mut F,
    ) -> Result<(), SecurityError>
    where
        F: FnMut() -> Result<(), SecurityError>,
    {
        loop {
            self.assert_session_unlocked()?;
            abort_check()?;
            let barriers: Vec<Arc<ReapBarrier>> = {
                let inner = self.lock_state()?;
                if inner.shutting_down {
                    return Err(SecurityError::new(
                        "SESSION_REVOKED_OR_LOCKED",
                        "Desktop runtime is shutting down",
                    ));
                }
                inner
                    .reaping_data_dirs
                    .get(canonical_data_dir)
                    .cloned()
                    .unwrap_or_default()
            };
            if barriers.is_empty() {
                self.assert_session_unlocked()?;
                abort_check()?;
                return Ok(());
            }
            for barrier in barriers {
                let remaining = overall_deadline.saturating_duration_since(Instant::now());
                barrier.wait_with_timeout(remaining, || {
                    self.assert_session_unlocked()?;
                    abort_check()
                })?;
            }
        }
    }

    /// Snapshots active credentials OR returns `Hibernated(canonical_data_dir)` when managed runtime
    /// is hibernated (strict lock order: `runtime.state -> runtime.session_lock_reason`).
    pub fn credentials_or_hibernated_dir(
        &self,
        bearer_assertion: Option<String>,
    ) -> Result<CredentialsOrWake, SecurityError> {
        let inner = self.lock_state()?;
        if inner.shutting_down {
            return Err(SecurityError::new(
                "SESSION_REVOKED_OR_LOCKED",
                "Desktop runtime is shutting down",
            ));
        }
        self.assert_session_unlocked()?;
        if let Some(ref active) = inner.active {
            return Ok(CredentialsOrWake::Active(ActiveRuntimeCredentials {
                api_base_url: active.origin_url().to_string(),
                session_token: active.session_token.clone(),
                bearer_assertion,
            }));
        }
        if let Some(ref meta) = inner.hibernated {
            return Ok(CredentialsOrWake::Hibernated(
                meta.canonical_data_dir.clone(),
            ));
        }
        Err(SecurityError::new(
            "RUNTIME_NOT_STARTED",
            "Plane 1 runtime server must be started via get_desktop_session_state before IPC calls",
        ))
    }

    /// Returns a sanitized session view for the currently active runtime without triggering a probe or spawn.
    pub fn snapshot_active_session_view(
        &self,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
    ) -> Option<SanitizedSessionView> {
        let inner = self.state.lock().ok()?;
        let active = inner.active.as_ref()?;
        Some(build_sanitized_session_view(
            active,
            auth_summary,
            authenticated,
            session_generation,
        ))
    }

    /// Wakes a hibernated (or stopped) managed runtime via single-flight + reap barrier serialization.
    pub fn wake_managed_runtime_with_abort<F>(
        &self,
        data_dir: &Path,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
        abort_check: F,
    ) -> Result<SanitizedSessionView, SecurityError>
    where
        F: FnMut() -> Result<(), SecurityError>,
    {
        self.assert_session_unlocked()?;
        let _waking_guard = WakingCountGuard::acquire(&self.state);
        self.ensure_managed_started_single_flight_with_abort(
            data_dir,
            auth_summary,
            authenticated,
            session_generation,
            abort_check,
        )
    }

    #[cfg(test)]
    pub(crate) fn try_lock_state_for_test(&self) -> bool {
        self.state.try_lock().is_ok()
    }

    #[cfg(test)]
    pub(crate) fn in_flight_max_refcount_for_test(&self) -> usize {
        self.state
            .lock()
            .ok()
            .and_then(|inner| inner.in_flight_spawns.values().map(Arc::strong_count).max())
            .unwrap_or(0)
    }

    fn lock_state(&self) -> Result<MutexGuard<'_, RuntimeManagerInner>, SecurityError> {
        self.state.lock().map_err(|_| {
            SecurityError::new("RUNTIME_LOCK_POISONED", "Plane 1 runtime state lock poisoned")
        })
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
    /// S2-09 + G-P1-01: Clears `hibernated`, registers `ReapBarrierGuard`, takes active runtime out of
    /// `self.state` lock, and reaps strictly AFTER unlock.
    fn lock_session_fail_closed_inner(&self, expected_handshake_gen: Option<u64>, reason: String) {
        let is_exiting = reason == "APP_EXITING";
        let (reap_guard, aborted_flights) = self
            .state
            .lock()
            .ok()
            .and_then(|mut inner| {
                if expected_handshake_gen.is_some_and(|g| inner.active_handshake_session_generation > g) {
                    return None;
                }
                if is_exiting {
                    inner.shutting_down = true;
                }
                inner.hibernated = None;
                if let Ok(mut lock_guard) = self.session_lock_reason.lock() {
                    if lock_guard.as_deref() != Some("APP_EXITING") {
                        *lock_guard = Some(reason);
                    }
                }
                inner.advance_instance_and_invalidate_probes();
                let flights = inner.drain_flights();
                let taken = inner.active.take();
                let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, taken);
                Some((Some(guard), flights))
            })
            .unwrap_or((None, Vec::new()));
        notify_flights(
            aborted_flights,
            "SESSION_REVOKED_OR_LOCKED",
            "Desktop session locked while managed runtime spawn was in flight",
        );
        drop(reap_guard);
    }

    pub fn lock_session_fail_closed(&self, reason: impl Into<String>) {
        self.lock_session_fail_closed_inner(None, reason.into());
    }

    pub(crate) fn lock_session_fail_closed_for_generation(&self, expected_gen: u64, reason: impl Into<String>) {
        self.lock_session_fail_closed_inner(Some(expected_gen), reason.into());
    }

    pub(crate) fn begin_session_handshake(&self, session_gen: u64) {
        let drained = self
            .state
            .lock()
            .ok()
            .map(|mut inner| {
                inner.next_probe_seq = inner.next_probe_seq.saturating_add(1);
                inner.min_valid_probe_seq = inner.next_probe_seq;
                if session_gen > inner.active_handshake_session_generation {
                    inner.active_handshake_session_generation = session_gen;
                    inner.drain_flights()
                } else {
                    Vec::new()
                }
            })
            .unwrap_or_default();
        notify_flights(
            drained,
            "STALE_RUNTIME_ATTACH",
            "Superseded by newer session handshake generation",
        );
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

        let (probe_target, dead_reap_guard) = {
            let mut inner = self.lock_state()?;
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_PROBE")?;
            let (ticket, dead) = inner.next_probe_or_take_dead();
            let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, dead);
            (ticket, guard)
        };
        drop(dead_reap_guard);

        if let Some(ticket) = probe_target {
            return self.verify_existing_runtime_health(ticket, auth_summary, authenticated, session_generation);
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

        self.ensure_managed_started_single_flight(data_dir, auth_summary, authenticated, session_generation)
    }

    fn verify_existing_runtime_health(
        &self,
        (probed_instance_id, my_probe_seq, probe_url, probe_token): ProbeTicket,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
    ) -> Result<SanitizedSessionView, SecurityError> {
        let probe_res = probe_loopback_runtime_health(
            &probe_url,
            &probe_token,
            Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
        );
        let mut failed_reap_guard: Option<ReapBarrierGuard<'_>> = None;
        let outcome = {
            let mut inner = self.lock_state()?;
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_PROBE")?;
            if inner.runtime_instance_id != probed_instance_id {
                Err(SecurityError::new("STALE_RUNTIME_PROBE", "Runtime instance changed while health probe was in flight"))
            } else if my_probe_seq < inner.min_valid_probe_seq {
                Err(SecurityError::new("STALE_RUNTIME_PROBE", "Health probe predates active session handshake and cannot mutate runtime state"))
            } else if my_probe_seq < inner.latest_completed_probe_seq {
                match inner.active.as_ref() {
                    Some(active) => Ok(build_sanitized_session_view(active, auth_summary, authenticated, session_generation)),
                    None => Err(probe_res.err().unwrap_or_else(|| SecurityError::new("RUNTIME_UNHEALTHY", "Newer health probe already cleared runtime instance"))),
                }
            } else {
                inner.latest_completed_probe_seq = my_probe_seq;
                match probe_res {
                    Ok(health) => match inner.active.as_mut() {
                        Some(active) => {
                            active.execution_mode = health.execution_mode;
                            Ok(build_sanitized_session_view(active, auth_summary, authenticated, session_generation))
                        }
                        None => Err(SecurityError::new("SESSION_REVOKED_OR_LOCKED", "Runtime state was cleared during health verification")),
                    },
                    Err(err) => {
                        let taken = inner.active.take();
                        failed_reap_guard = Some(wrap_active_with_reap_barrier(&self.state, &mut inner, taken));
                        inner.advance_instance_and_invalidate_probes();
                        Err(err)
                    }
                }
            }
        };
        drop(failed_reap_guard);
        outcome
    }

    fn spawn_managed_runtime_out_of_lock(&self, dir: &Path) -> Result<ActiveRuntime, SecurityError> {
        #[cfg(test)]
        if let Some(ref hook) = self.managed_spawner {
            let l = hook(dir)?;
            return finalize_managed_launch(
                l.api_base_url,
                l.session_token,
                l.human_confirm_hmac_secret,
                l.child,
                l.runtime_pid,
                dir.to_path_buf(),
            );
        }
        spawn_managed_plane1_server(dir)
    }

    /// PR-1b (S2-02 + S2-09 + S2-15 + Fix R1) + W4 PR-a (`G-P1-01` + `R2-S2-01`):
    /// Out-of-lock managed daemon startup serialized against `reaping_data_dirs` (Fail-Closed on
    /// `RUNTIME_REAP_TIMEOUT`) and deduplicated strictly by `(instance_before, handshake_generation, canonical_data_dir)`.
    fn ensure_managed_started_single_flight(
        &self,
        data_dir: &Path,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
    ) -> Result<SanitizedSessionView, SecurityError> {
        self.ensure_managed_started_single_flight_with_abort(
            data_dir,
            auth_summary,
            authenticated,
            session_generation,
            || Ok(()),
        )
    }

    fn ensure_managed_started_single_flight_with_abort<F>(
        &self,
        data_dir: &Path,
        auth_summary: Option<&PartitionAuthStatusSummary>,
        authenticated: bool,
        session_generation: u64,
        mut abort_check: F,
    ) -> Result<SanitizedSessionView, SecurityError>
    where
        F: FnMut() -> Result<(), SecurityError>,
    {
        enum FlightRole<'a> {
            Leader(ManagedSpawnKey, Arc<ManagedSpawnFlight>, u64),
            Follower(Arc<ManagedSpawnFlight>),
            Probe(ProbeTicket),
            Dead(ReapBarrierGuard<'a>),
            WaitReap,
        }

        let canonical_data_dir = canonicalize_spawn_data_dir(data_dir)?;
        let reap_deadline =
            Instant::now() + Duration::from_millis(self.reap_barrier_timeout_ms.load(Ordering::Acquire));

        for _ in 0..6 {
            self.wait_for_reap_barriers_out_of_lock(
                &canonical_data_dir,
                reap_deadline,
                &mut abort_check,
            )?;

            let role = {
                let mut inner = self.lock_state()?;
                self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_PROBE")?;
                let (ticket, dead) = inner.next_probe_or_take_dead();
                if let Some(t) = ticket {
                    FlightRole::Probe(t)
                } else if dead.is_some() {
                    let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, dead);
                    FlightRole::Dead(guard)
                } else if inner
                    .reaping_data_dirs
                    .get(&canonical_data_dir)
                    .is_some_and(|v| !v.is_empty())
                {
                    FlightRole::WaitReap
                } else {
                    let key = ManagedSpawnKey {
                        instance_before: inner.runtime_instance_id,
                        handshake_generation: inner.active_handshake_session_generation,
                        canonical_data_dir: canonical_data_dir.clone(),
                    };
                    if let Some(flight) = inner.in_flight_spawns.get(&key) {
                        FlightRole::Follower(Arc::clone(flight))
                    } else {
                        let flight = Arc::new(ManagedSpawnFlight::new());
                        inner.in_flight_spawns.insert(key.clone(), Arc::clone(&flight));
                        inner.next_attach_seq = inner.next_attach_seq.saturating_add(1);
                        let seq = inner.next_attach_seq;
                        inner.latest_attach_seq = seq;
                        FlightRole::Leader(key, flight, seq)
                    }
                }
            };

            match role {
                FlightRole::Dead(dead_guard) => {
                    drop(dead_guard);
                    continue;
                }
                FlightRole::WaitReap => {
                    if Instant::now() >= reap_deadline {
                        return Err(SecurityError::new(
                            "RUNTIME_REAP_TIMEOUT",
                            "Previous managed runtime process on the same data directory did not finish reaping within timeout (fail-closed)",
                        ));
                    }
                    continue;
                }
                FlightRole::Probe(ticket) => {
                    return self.verify_existing_runtime_health(ticket, auth_summary, authenticated, session_generation);
                }
                FlightRole::Follower(flight) => {
                    let published_id = flight.wait_with_abort_check(&mut abort_check)?;
                    let inner = self.lock_state()?;
                    self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH")?;
                    if inner.runtime_instance_id != published_id {
                        return Err(SecurityError::new("STALE_RUNTIME_ATTACH", "Managed runtime instance changed after single-flight spawn"));
                    }
                    let active = inner.active.as_ref().ok_or_else(|| {
                        SecurityError::new("RUNTIME_UNHEALTHY", "Managed runtime cleared after single-flight spawn")
                    })?;
                    return Ok(build_sanitized_session_view(active, auth_summary, authenticated, session_generation));
                }
                FlightRole::Leader(key, flight, my_attach_seq) => {
                    let mut leader_guard = SingleFlightLeaderGuard {
                        state: &self.state, key: key.clone(), flight: Arc::clone(&flight), removed: false, outcome: None,
                    };
                    let spawned = match self.spawn_managed_runtime_out_of_lock(&canonical_data_dir) {
                        Ok(rt) => rt,
                        Err(err) => { leader_guard.outcome = Some(Err(err.clone())); return Err(err); }
                    };
                    let (publish_res, drop_guard, superseded_flights) = {
                        let mut inner = self.lock_state()?;
                        remove_matching_flight(&mut inner.in_flight_spawns, &key, &flight);
                        leader_guard.removed = true;
                        if let Err(lock_err) = self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH") {
                            let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, Some(spawned));
                            (Err(lock_err), guard, Vec::new())
                        } else if inner.runtime_instance_id != key.instance_before
                            || my_attach_seq < inner.latest_attach_seq
                        {
                            let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, Some(spawned));
                            (Err(SecurityError::new("STALE_RUNTIME_ATTACH", "Managed runtime spawn superseded while starting")), guard, Vec::new())
                        } else {
                            let was_hibernated = inner.hibernated.take().is_some();
                            let view = build_sanitized_session_view(&spawned, auth_summary, authenticated, session_generation);
                            let replaced = inner.active.replace(spawned);
                            let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, replaced);
                            inner.advance_instance_and_invalidate_probes();
                            if was_hibernated {
                                inner.wake_count = inner.wake_count.saturating_add(1);
                                inner.last_woke_at_ms = Some(current_unix_ms());
                            }
                            self.touch_activity();
                            (Ok((view, inner.runtime_instance_id)), guard, inner.drain_flights())
                        }
                    };
                    // Notify followers/superseded flights and reap any orphaned/replaced ManagedChildGuard OUTSIDE lock!
                    leader_guard.outcome = Some(publish_res.as_ref().map(|(_, id)| *id).map_err(Clone::clone));
                    drop(leader_guard);
                    notify_flights(superseded_flights, "STALE_RUNTIME_ATTACH", "Managed runtime spawn superseded by published instance");
                    drop(drop_guard);
                    return publish_res.map(|(view, _)| view);
                }
            }
        }
        Err(SecurityError::new("STALE_RUNTIME_PROBE", "Managed runtime transitioned repeatedly during startup"))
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
            let mut inner = self.lock_state()?;
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH")?;
            inner.next_attach_seq = inner.next_attach_seq.saturating_add(1);
            let seq = inner.next_attach_seq;
            inner.latest_attach_seq = seq;
            (inner.runtime_instance_id, seq)
        };

        // Fail-closed loopback health gate OUTSIDE `self.state` mutex:
        let health = match probe_loopback_runtime_health(&trimmed_url, &session_token, probe_timeout) {
            Ok(snapshot) => snapshot,
            Err(err) => {
                let (cleared_guard, aborted_flights) = self
                    .state
                    .lock()
                    .ok()
                    .and_then(|mut inner| {
                        if self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH").is_ok()
                            && inner.runtime_instance_id == instance_before
                            && my_attach_seq >= inner.latest_attach_seq
                        {
                            let taken = inner.active.take();
                            let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, taken);
                            inner.advance_instance_and_invalidate_probes();
                            Some((Some(guard), inner.drain_flights()))
                        } else {
                            None
                        }
                    })
                    .unwrap_or((None, Vec::new()));
                notify_flights(aborted_flights, "STALE_RUNTIME_ATTACH", "Runtime instance advanced after external probe failure");
                drop(cleared_guard);
                return Err(err);
            }
        };

        let active = ActiveRuntime {
            api_base_url: trimmed_url.clone(),
            session_token,
            human_confirm_hmac_secret,
            execution_mode: health.execution_mode,
            ownership: RuntimeOwnership::External { endpoint_origin: trimmed_url },
            runtime_pid: None,
            managed_data_dir: None,
        };
        let (view, replaced_guard, superseded_flights) = {
            let mut inner = self.lock_state()?;
            self.check_runtime_mutation_guard(&inner, session_generation, "STALE_RUNTIME_ATTACH")?;
            if inner.runtime_instance_id != instance_before || my_attach_seq < inner.latest_attach_seq {
                return Err(SecurityError::new(
                    "STALE_RUNTIME_ATTACH",
                    "External runtime attach was superseded while health probe was in flight",
                ));
            }
            inner.hibernated = None;
            let view = build_sanitized_session_view(&active, auth_summary, authenticated, session_generation);
            let replaced = inner.active.replace(active);
            let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, replaced);
            inner.advance_instance_and_invalidate_probes();
            self.touch_activity();
            (view, guard, inner.drain_flights())
        };
        notify_flights(superseded_flights, "STALE_RUNTIME_ATTACH", "Managed runtime spawn superseded by external attach");
        drop(replaced_guard);
        Ok(view)
    }

    /// Snapshots active loopback runtime credentials strictly inside Rust memory for C3 IPC gateway.
    pub fn active_credentials(
        &self,
        bearer_assertion: Option<String>,
    ) -> Result<ActiveRuntimeCredentials, SecurityError> {
        self.assert_session_unlocked()?;
        let inner = self.lock_state()?;
        let active = inner.active.as_ref().ok_or_else(|| {
            SecurityError::new(
                "RUNTIME_NOT_STARTED",
                "Plane 1 runtime server must be started via get_desktop_session_state before IPC calls",
            )
        })?;
        Ok(ActiveRuntimeCredentials {
            api_base_url: active.origin_url().to_string(),
            session_token: active.session_token.clone(),
            bearer_assertion,
        })
    }

    /// Triggers an OS-level native blocking confirmation dialog outside WebView JS using an
    /// already-acquired `OwnedHumanConfirmInFlightGuard` (prevents double-counting `in_flight_human_confirms`).
    pub fn confirm_human_action_native_with_verify_guarded<V>(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
        confirm_guard: OwnedHumanConfirmInFlightGuard,
        post_verify_fn: V,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError>
    where
        V: FnOnce() -> Result<(), SecurityError>,
    {
        let _guard = confirm_guard;
        self.confirm_human_action_with_prompt_and_verify_inner(
            action,
            action_id,
            summary,
            target,
            prompt_native_os_confirmation,
            post_verify_fn,
        )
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
        let _confirm_guard = HumanConfirmInFlightGuard::acquire(self);
        self.confirm_human_action_with_prompt_and_verify_inner(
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

    #[cfg(test)]
    pub(crate) fn confirm_human_action_with_prompt_and_verify_guarded<F, V>(
        &self,
        action: &str,
        action_id: &str,
        summary: &str,
        target: &str,
        confirm_guard: OwnedHumanConfirmInFlightGuard,
        prompt_fn: F,
        post_verify_fn: V,
    ) -> Result<HumanConfirmTicketReceipt, SecurityError>
    where
        F: FnOnce(&str, &str, &str, &str) -> Result<bool, SecurityError>,
        V: FnOnce() -> Result<(), SecurityError>,
    {
        let _guard = confirm_guard;
        self.confirm_human_action_with_prompt_and_verify_inner(
            action,
            action_id,
            summary,
            target,
            prompt_fn,
            post_verify_fn,
        )
    }

    #[cfg(test)]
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
        let _confirm_guard = HumanConfirmInFlightGuard::acquire(self);
        self.confirm_human_action_with_prompt_and_verify_inner(
            action,
            action_id,
            summary,
            target,
            prompt_fn,
            post_verify_fn,
        )
    }

    fn confirm_human_action_with_prompt_and_verify_inner<F, V>(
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

        // Verify runtime is unlocked, active & snapshot the out-of-band HMAC secret AND runtime_instance_id
        // BEFORE blocking on OS dialog (do NOT hold Mutex across the blocking native OS confirmation dialog).
        self.assert_session_unlocked()?;
        let (signing_secret, captured_instance_id) = {
            let inner = self.lock_state()?;
            if inner.shutting_down {
                return Err(SecurityError::new(
                    "SESSION_REVOKED_OR_LOCKED",
                    "Desktop runtime is shutting down",
                ));
            }
            let active = inner.active.as_ref().ok_or_else(|| {
                SecurityError::new(
                    "RUNTIME_NOT_STARTED",
                    "Plane 1 runtime server must be bootstrapped before human confirmation",
                )
            })?;
            (
                active.human_confirm_hmac_secret.clone(),
                inner.runtime_instance_id,
            )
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

        // P0-02 + P1-02: Re-verify runtime lock, coordinator session_generation, AND runtime_instance_id
        // AFTER blocking dialog returns (prevents minting tickets with a stale rotated HMAC secret!).
        self.assert_session_unlocked()?;
        post_verify_fn()?;
        {
            let inner = self.lock_state()?;
            if inner.shutting_down {
                return Err(SecurityError::new(
                    "SESSION_REVOKED_OR_LOCKED",
                    "Desktop runtime is shutting down",
                ));
            }
            if inner.runtime_instance_id != captured_instance_id || inner.active.is_none() {
                return Err(SecurityError::new(
                    "RUNTIME_INSTANCE_CHANGED",
                    "Plane 1 runtime instance changed while native human confirmation dialog was open; refusing to sign ticket with stale secret",
                ));
            }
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

    /// S2-09 + G-P1-01: Clears `hibernated`, registers `ReapBarrierGuard`, takes active runtime out
    /// of `self.state` lock, and reaps strictly AFTER unlock so concurrent revoke/queries never block.
    pub fn shutdown(&self) {
        let (reap_guard, aborted_flights) = {
            if let Ok(mut inner) = self.state.lock() {
                inner.hibernated = None;
                inner.advance_instance_and_invalidate_probes();
                let flights = inner.drain_flights();
                let taken = inner.active.take();
                let guard = wrap_active_with_reap_barrier(&self.state, &mut inner, taken);
                (Some(guard), flights)
            } else {
                (None, Vec::new())
            }
        };
        notify_flights(
            aborted_flights,
            "STALE_RUNTIME_ATTACH",
            "Desktop runtime shut down while managed runtime spawn was in flight",
        );
        drop(reap_guard);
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
    let origin = active.origin_url().to_string();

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
        api_base_url: Some(origin.clone()),
        browser_target_url: Some(format!(
            "{}/__local-browser-target?tag=desktop-live",
            origin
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
        Some(serde_json::Value::String(mode))
            if matches!(
                mode.as_str(),
                "byos_internal_self_use" | "byok" | "n1x_vllm"
            ) =>
        {
            Ok(mode.clone())
        }
        _ => Err(SecurityError::new(
            "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            "Plane 1 health payload missing or invalid executionMode",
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

fn canonicalize_spawn_data_dir(data_dir: &Path) -> Result<PathBuf, SecurityError> {
    fs::create_dir_all(data_dir).map_err(|err| {
        SecurityError::new(
            "IO_ERROR",
            format!("Unable to create Plane 1 runtime data_dir: {}", err),
        )
    })?;
    Ok(fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf()))
}

fn finalize_managed_launch(
    api_base_url: String,
    session_token: String,
    human_confirm_hmac_secret: String,
    child_guard: ManagedChildGuard,
    runtime_pid: Option<u32>,
    canonical_data_dir: PathBuf,
) -> Result<ActiveRuntime, SecurityError> {
    // `child_guard` is owned here: any validation or health-gate failure drops it immediately (0 orphans).
    let validated_url = validate_loopback_runtime_url(&api_base_url)?;
    let health = probe_loopback_runtime_health(
        &validated_url,
        &session_token,
        Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
    )?;
    let pid = runtime_pid.or_else(|| child_guard.pid());
    Ok(ActiveRuntime {
        api_base_url: validated_url,
        session_token,
        human_confirm_hmac_secret,
        execution_mode: health.execution_mode,
        ownership: RuntimeOwnership::Managed(child_guard),
        runtime_pid: pid,
        managed_data_dir: Some(canonical_data_dir),
    })
}

fn build_managed_plane1_command(
    node_bin: &Path,
    tsx_cli: &Path,
    launcher_script: &Path,
    repo_root: &Path,
    data_dir: &Path,
    session_token: &str,
    human_confirm_hmac_secret: &str,
) -> Command {
    let parent_pid = std::process::id().to_string();
    let mut cmd = Command::new(node_bin);
    cmd.arg(tsx_cli)
        .arg(launcher_script)
        .current_dir(repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PLANE1_PORT", "0")
        .env("PLANE1_DATA_DIR", data_dir)
        .env("PLANE1_REPO_ROOT", repo_root)
        .env("PLANE1_SESSION_TOKEN", session_token)
        .env("PLANE1_HUMAN_CONFIRM_HMAC_SECRET", human_confirm_hmac_secret)
        .env("PLANE1_REQUIRE_SIGNED_HUMAN_TICKET", "1")
        .env("OPCORBIT_UNIFIED_WORKSPACE", "1")
        .env("OPCORBIT_WB30_ENABLE_LIVE_BYOS", "1")
        .env("OPCORBIT_PARENT_PID", &parent_pid)
        .env("PLANE1_ALLOWED_ORIGINS", PLANE1_ALLOWED_ORIGINS.join(","))
        .env("PLANE1_SERVE_HOST_APP", "1")
        .env("PLANE1_BOOTSTRAP_JSON_STDOUT", "1");
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    cmd
}

fn spawn_managed_plane1_server(data_dir: &Path) -> Result<ActiveRuntime, SecurityError> {
    let data_dir = canonicalize_spawn_data_dir(data_dir)?;

    let (repo_root, tsx_cli, launcher_script) = locate_workspace_and_launcher()?;
    let node_bin = locate_node_binary();
    let session_token = generate_csprng_secret("p1tok", 24)?;
    let human_confirm_hmac_secret = generate_csprng_secret("p1hcsec", 32)?;

    let mut cmd = build_managed_plane1_command(
        &node_bin,
        &tsx_cli,
        &launcher_script,
        &repo_root,
        &data_dir,
        &session_token,
        &human_confirm_hmac_secret,
    );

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

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child_guard = ManagedChildGuard::new(child);

    let stdout = stdout.ok_or_else(|| {
        SecurityError::new(
            "RUNTIME_SPAWN_FAILED",
            "Plane1RuntimeServer stdout pipe unavailable",
        )
    })?;

    if let Some(stderr) = stderr {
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

    let ready = rx
        .recv_timeout(Duration::from_secs(STARTUP_TIMEOUT_SECS))
        .map_err(|_| {
            SecurityError::new(
                "RUNTIME_START_TIMEOUT",
                format!(
                    "Managed Plane1RuntimeServer did not emit readiness signal within {}s",
                    STARTUP_TIMEOUT_SECS
                ),
            )
        })?;

    finalize_managed_launch(
        ready.url,
        session_token,
        human_confirm_hmac_secret,
        child_guard,
        ready.pid,
        data_dir,
    )
}

#[cfg(unix)]
fn send_pgid_signal(pgid: u32, sig: &str) -> bool {
    if pgid == 0 {
        return false;
    }
    Command::new("/bin/kill")
        .args([sig, "--", &format!("-{}", pgid)])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn kill_and_wait_child_pgid(child: &mut Child, pgid: u32) {
    // Terminate entire child process group (-pgid) cleanly first (1500ms grace), then SIGKILL fallback.
    let _ = send_pgid_signal(pgid, "-TERM");
    let mut leader_reaped = false;
    let deadline = Instant::now() + Duration::from_millis(SHUTDOWN_GRACE_MS);
    while Instant::now() < deadline {
        if !leader_reaped && matches!(child.try_wait(), Ok(Some(_))) {
            leader_reaped = true;
        }
        if leader_reaped && !send_pgid_signal(pgid, "-0") {
            return;
        }
        thread::sleep(Duration::from_millis(25));
    }
    let _ = send_pgid_signal(pgid, "-KILL");
    if !leader_reaped {
        let _ = child.kill();
        let _ = child.wait();
    }
}

pub fn kill_and_wait_child(child: &mut Child) {
    #[cfg(unix)]
    kill_and_wait_child_pgid(child, child.id());
    #[cfg(not(unix))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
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
            ownership: RuntimeOwnership::External {
                endpoint_origin: "http://127.0.0.1:49152".to_string(),
            },
            runtime_pid: Some(4242),
            managed_data_dir: None,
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
                ownership: RuntimeOwnership::External {
                    endpoint_origin: "http://127.0.0.1:49153".to_string(),
                },
                runtime_pid: None,
                managed_data_dir: None,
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

    #[cfg(unix)]
    fn is_pid_alive(pid: u32) -> bool {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[cfg(unix)]
    fn wait_until_pid_dead(pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !is_pid_alive(pid) {
                return true;
            }
            thread::sleep(Duration::from_millis(15));
        }
        !is_pid_alive(pid)
    }

    #[cfg(unix)]
    fn wait_for_file(path: &Path, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if path.is_file() {
                return true;
            }
            thread::sleep(Duration::from_millis(15));
        }
        path.is_file()
    }

    #[cfg(unix)]
    fn spawn_sleep_in_own_pgroup() -> ManagedChildGuard {
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.process_group(0);
        ManagedChildGuard::new(cmd.spawn().expect("spawn sleep child"))
    }

    /// Spawns a real child process in its own process group (`process_group(0)`) with a background
    /// grandchild `/bin/sleep 30` and a `SIGTERM` trap that creates `term_seen` and waits for
    /// `release_file` before exiting. Returns `(ManagedChildGuard, child_pid, grandchild_pid)`.
    #[cfg(unix)]
    fn spawn_trapped_pgroup_child(
        dir: &Path,
        tag: &str,
    ) -> (ManagedChildGuard, u32, u32, PathBuf, PathBuf) {
        let gc_pid_file = dir.join(format!("{}_gc.pid", tag));
        let ready_file = dir.join(format!("{}_ready", tag));
        let term_seen_file = dir.join(format!("{}_term_seen", tag));
        let release_file = dir.join(format!("{}_release", tag));
        let script = r#"
/bin/sleep 30 &
GC_PID=$!
echo "$GC_PID" > "$1"
trap 'touch "$3"; while [ ! -f "$4" ]; do /bin/sleep 0.02; done; exit 0' TERM
touch "$2"
while :; do /bin/sleep 0.05; done
"#;
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg(script)
            .arg("sh")
            .arg(&gc_pid_file)
            .arg(&ready_file)
            .arg(&term_seen_file)
            .arg(&release_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.process_group(0);
        let child = cmd.spawn().expect("spawn trapped shell pgroup");
        let child_pid = child.id();
        let guard = ManagedChildGuard::new(child);
        assert!(
            wait_for_file(&ready_file, Duration::from_secs(3)),
            "managed shell child did not reach ready state"
        );
        let gc_pid: u32 = fs::read_to_string(&gc_pid_file)
            .expect("read grandchild pid")
            .trim()
            .parse()
            .expect("parse grandchild pid");
        assert!(is_pid_alive(child_pid), "child must be alive before shutdown");
        assert!(is_pid_alive(gc_pid), "grandchild must be alive before shutdown");
        (guard, child_pid, gc_pid, term_seen_file, release_file)
    }

    #[cfg(unix)]
    #[test]
    fn test_e_byos_01_managed_shutdown_drops_pgroup_out_of_lock_and_external_service_untouched() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let tmp = tempfile::TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("managed-data");
        let byos_ok = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
        let byok_ok = r#"{"ok":true,"executionMode":"byok"}"#;
        let resp_byos = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            byos_ok.len(),
            byos_ok
        );
        let resp_byok = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            byok_ok.len(),
            byok_ok
        );

        // --- 1. Managed child + grandchild: alive reprobe hits /api/plane1/health, and shutdown()
        //        releases `self.state` mutex BEFORE `kill_and_wait_child` executes! ---
        let (managed_port, managed_rx, managed_srv) =
            spawn_scripted_http_server(vec![resp_byos.clone(), resp_byok.clone()]);
        let (guard, child_pid, gc_pid, term_seen_file, release_file) =
            spawn_trapped_pgroup_child(tmp.path(), "e_byos_01");
        let guard_slot = Arc::new(Mutex::new(Some(guard)));
        let guard_slot_c = Arc::clone(&guard_slot);
        let managed_url = format!("http://127.0.0.1:{}", managed_port);
        let managed_url_c = managed_url.clone();

        let mgr = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
            move |_dir| {
                let child = guard_slot_c
                    .lock()
                    .expect("slot")
                    .take()
                    .expect("single spawn expected");
                Ok(ManagedSpawnLaunch {
                    api_base_url: managed_url_c.clone(),
                    session_token: "p1tok_e_byos_01_managed_00000000000000".to_string(),
                    human_confirm_hmac_secret:
                        "p1hcsec_e_byos_01_managed_11111111111111111111".to_string(),
                    child,
                    runtime_pid: Some(child_pid),
                })
            },
        ));

        let v1 = mgr.ensure_started(&data_dir).expect("initial managed start");
        assert_eq!(v1.execution_mode, "byos_internal_self_use");
        assert_eq!(v1.runtime_pid, Some(child_pid));
        let _ = managed_rx.recv_timeout(Duration::from_secs(2)).expect("initial health req");

        // Alive managed child MUST re-verify `/api/plane1/health` outside lock (NOT rely on try_wait only)
        let v2 = mgr
            .ensure_started(&data_dir)
            .expect("alive managed reprobe must hit /api/plane1/health");
        assert_eq!(v2.execution_mode, "byok");
        let second_req = managed_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("second health req");
        assert!(second_req.starts_with("GET /api/plane1/health HTTP/1.1"));
        managed_srv.join().expect("join managed srv");

        // Trigger shutdown() on background thread -> causal barrier proves `self.state` lock is FREE
        // while `kill_and_wait_child` is waiting on the child's SIGTERM trap!
        let mgr_shut = Arc::clone(&mgr);
        let t_shut = thread::spawn(move || mgr_shut.shutdown());
        assert!(
            wait_for_file(&term_seen_file, Duration::from_secs(2)),
            "E-BYOS-01: child must receive SIGTERM from ManagedChildGuard::drop"
        );
        assert!(
            mgr.try_lock_state_for_test(),
            "E-BYOS-01 / S2-09 violation: `self.state` mutex MUST be released BEFORE kill_and_wait_child"
        );
        fs::write(&release_file, b"ok").expect("release trapped child");
        t_shut.join().expect("join shutdown");
        assert!(
            wait_until_pid_dead(child_pid, Duration::from_secs(2)),
            "E-BYOS-01: managed child {} must be terminated and reaped",
            child_pid
        );
        assert!(
            wait_until_pid_dead(gc_pid, Duration::from_secs(2)),
            "E-BYOS-01: managed grandchild {} in process group must be terminated",
            gc_pid
        );

        // --- 2. Independent external loopback service: `shutdown()` MUST NOT signal or kill it! ---
        let ext_proc_guard = spawn_sleep_in_own_pgroup();
        let ext_pid = ext_proc_guard.pid().expect("external pid");
        let (ext_listener, ext_port) = bind_ephemeral_loopback_listener();
        let ext_stop = Arc::new(AtomicBool::new(false));
        let ext_stop_c = Arc::clone(&ext_stop);
        let ext_resp = resp_byos.clone();
        let ext_srv = thread::spawn(move || {
            let _ = ext_listener.set_nonblocking(true);
            while !ext_stop_c.load(Ordering::SeqCst) {
                match ext_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = [0u8; 512];
                        let _ = stream.read(&mut buf);
                        let _ = stream.write_all(ext_resp.as_bytes());
                        let _ = stream.flush();
                        let _ = stream.shutdown(std::net::Shutdown::Write);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let ext_url = format!("http://127.0.0.1:{}", ext_port);
        let ext_tok = "p1tok_e_byos_01_external_0000000000000";
        let ext_view = mgr
            .ensure_external_started(
                &ext_url,
                ext_tok,
                Some("p1hcsec_e_byos_01_external_111111111111111111"),
            )
            .expect("attach external");
        assert_eq!(ext_view.api_base_url.as_deref(), Some(ext_url.as_str()));
        assert!(matches!(
            mgr.state.lock().expect("lock").active.as_ref().expect("active").ownership,
            RuntimeOwnership::External { .. }
        ));

        mgr.shutdown();

        // External process is STILL alive and external loopback HTTP server STILL serves 200 OK!
        assert!(
            is_pid_alive(ext_pid),
            "E-BYOS-01 violation: shutdown() must NEVER kill external service process {}",
            ext_pid
        );
        let post_health = probe_loopback_runtime_health(
            &ext_url,
            ext_tok,
            Duration::from_millis(1000),
        )
        .expect("E-BYOS-01: external service must still respond 200 OK after shutdown()");
        assert_eq!(post_health.execution_mode, "byos_internal_self_use");

        ext_stop.store(true, Ordering::SeqCst);
        ext_srv.join().expect("join ext srv");
        drop(ext_proc_guard);
    }

    #[cfg(unix)]
    #[test]
    fn test_e_byos_02_single_flight_s2_15_isolation_fail_closed_health_and_alive_reprobe_kill() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let tmp = tempfile::TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("sf-data");
        let ok_byos = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
        let resp_ok = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ok_byos.len(),
            ok_byos
        );
        let resp_503 = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"ok\":false}".to_string();

        // --- A. Same `(instance_before, canonical_data_dir)` coalesces concurrent callers (spawn_count == 1),
        //        and alive managed child failing later /api/plane1/health 503 is reaped out-of-lock! ---
        {
            let (port, _rx, srv) = spawn_scripted_http_server(vec![resp_ok.clone(), resp_503.clone()]);
            let spawn_count = Arc::new(AtomicUsize::new(0));
            let spawn_count_c = Arc::clone(&spawn_count);
            let spawned_pid = Arc::new(Mutex::new(None::<u32>));
            let spawned_pid_c = Arc::clone(&spawned_pid);
            let (enter_tx, enter_rx) = mpsc::channel::<()>();
            let (rel_tx, rel_rx) = mpsc::channel::<()>();
            let rel_rx = Arc::new(Mutex::new(rel_rx));
            let url = format!("http://127.0.0.1:{}", port);

            let mgr = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    spawn_count_c.fetch_add(1, Ordering::SeqCst);
                    let child = spawn_sleep_in_own_pgroup();
                    let pid = child.pid().expect("pid");
                    *spawned_pid_c.lock().expect("pid") = Some(pid);
                    let _ = enter_tx.send(());
                    let _ = rel_rx
                        .lock()
                        .expect("rel")
                        .recv_timeout(Duration::from_secs(3));
                    Ok(ManagedSpawnLaunch {
                        api_base_url: url.clone(),
                        session_token: "p1tok_sf_a_000000000000000000000000".to_string(),
                        human_confirm_hmac_secret:
                            "p1hcsec_sf_a_11111111111111111111111111111".to_string(),
                        child,
                        runtime_pid: Some(pid),
                    })
                },
            ));

            let m1 = Arc::clone(&mgr);
            let d1 = data_dir.clone();
            let t1 = thread::spawn(move || m1.ensure_started(&d1));
            enter_rx.recv_timeout(Duration::from_secs(2)).expect("leader entered");

            // Launch follower on equivalent non-canonical path (`sf-data/.`) -> MUST coalesce!
            let m2 = Arc::clone(&mgr);
            let d2 = data_dir.join(".");
            let t2 = thread::spawn(move || m2.ensure_started(&d2));

            let wait_deadline = Instant::now() + Duration::from_secs(2);
            while mgr.in_flight_max_refcount_for_test() < 4 && Instant::now() < wait_deadline {
                thread::sleep(Duration::from_millis(10));
            }
            assert!(
                mgr.in_flight_max_refcount_for_test() >= 4,
                "follower must join existing `(instance_before, canonical_data_dir)` single-flight"
            );

            let _ = rel_tx.send(());
            let v1 = t1.join().expect("join t1").expect("leader succeeds");
            let v2 = t2.join().expect("join t2").expect("follower succeeds");
            assert_eq!(spawn_count.load(Ordering::SeqCst), 1);
            assert_eq!(v1.api_base_url, v2.api_base_url);
            assert_eq!(v1.runtime_pid, v2.runtime_pid);
            let pid = spawned_pid.lock().expect("pid").expect("recorded pid");
            assert!(is_pid_alive(pid), "healthy managed child must remain alive");

            // Alive managed child now returns HTTP 503 on `/api/plane1/health` -> fail-closed & reap child!
            let err_503 = mgr
                .ensure_started(&data_dir)
                .expect_err("alive managed child returning 503 must fail closed");
            assert_eq!(err_503.code, "RUNTIME_UNHEALTHY");
            assert!(mgr.state.lock().expect("lock").active.is_none());
            assert!(
                wait_until_pid_dead(pid, Duration::from_secs(2)),
                "unhealthy managed child {} must be reaped out-of-lock",
                pid
            );
            srv.join().expect("join srv A");
        }

        // --- B. S2-15: Incrementing `runtime_instance_id` isolates new spawn key from old in-flight spawn! ---
        {
            let (port_a, _rx_a, srv_a) = spawn_scripted_http_server(vec![resp_ok.clone()]);
            let (port_b, _rx_b, srv_b) = spawn_scripted_http_server(vec![resp_ok.clone()]);
            let spawn_count = Arc::new(AtomicUsize::new(0));
            let spawn_count_c = Arc::clone(&spawn_count);
            let pids = Arc::new(Mutex::new(Vec::<u32>::new()));
            let pids_c = Arc::clone(&pids);
            let (a_enter_tx, a_enter_rx) = mpsc::channel::<()>();
            let (a_rel_tx, a_rel_rx) = mpsc::channel::<()>();
            let a_rel_rx = Arc::new(Mutex::new(a_rel_rx));
            let url_a = format!("http://127.0.0.1:{}", port_a);
            let url_b = format!("http://127.0.0.1:{}", port_b);
            let url_b_c = url_b.clone();

            let mgr = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = spawn_count_c.fetch_add(1, Ordering::SeqCst);
                    let child = spawn_sleep_in_own_pgroup();
                    let pid = child.pid().expect("pid");
                    pids_c.lock().expect("pids").push(pid);
                    if n == 0 {
                        let _ = a_enter_tx.send(());
                        let _ = a_rel_rx
                            .lock()
                            .expect("rel")
                            .recv_timeout(Duration::from_secs(3));
                        Ok(ManagedSpawnLaunch {
                            api_base_url: url_a.clone(),
                            session_token: "p1tok_s2_15_a_000000000000000000000".to_string(),
                            human_confirm_hmac_secret:
                                "p1hcsec_s2_15_a_111111111111111111111111".to_string(),
                            child,
                            runtime_pid: Some(pid),
                        })
                    } else {
                        Ok(ManagedSpawnLaunch {
                            api_base_url: url_b_c.clone(),
                            session_token: "p1tok_s2_15_b_000000000000000000000".to_string(),
                            human_confirm_hmac_secret:
                                "p1hcsec_s2_15_b_222222222222222222222222".to_string(),
                            child,
                            runtime_pid: Some(pid),
                        })
                    }
                },
            ));

            let m_a = Arc::clone(&mgr);
            let d_a = data_dir.clone();
            let t_a = thread::spawn(move || m_a.ensure_started(&d_a));
            a_enter_rx.recv_timeout(Duration::from_secs(2)).expect("spawn A paused");

            // Advance `runtime_instance_id` while spawn A is still paused -> next caller on SAME
            // `data_dir` MUST NOT coalesce into stale `(instance_before=0, dir)`!
            mgr.shutdown();
            let v_b = mgr
                .ensure_started(&data_dir)
                .expect("S2-15: new instance_before must independently launch child B before A releases");
            assert_eq!(v_b.api_base_url.as_deref(), Some(url_b.as_str()));
            assert_eq!(spawn_count.load(Ordering::SeqCst), 2);

            // Now release stale spawn A -> bidirectional CAS rejects it & reaps child A without hurting B!
            let _ = a_rel_tx.send(());
            let err_a = t_a
                .join()
                .expect("join A")
                .expect_err("stale spawn A must fail CAS");
            assert_eq!(err_a.code, "STALE_RUNTIME_ATTACH");

            let recorded = pids.lock().expect("pids").clone();
            assert_eq!(recorded.len(), 2);
            let (pid_a, pid_b) = (recorded[0], recorded[1]);
            assert!(
                wait_until_pid_dead(pid_a, Duration::from_secs(2)),
                "stale child A {} must be reaped (0 orphans)",
                pid_a
            );
            assert!(is_pid_alive(pid_b), "live child B {} must remain untouched", pid_b);
            assert_eq!(mgr.active_credentials(None).expect("creds B").api_base_url, url_b);

            mgr.shutdown();
            assert!(wait_until_pid_dead(pid_b, Duration::from_secs(2)));
            srv_a.join().expect("join srv A");
            srv_b.join().expect("join srv B");
        }

        // --- C. Fail-Closed health gate on managed spawn: fake 200 & 503 MUST reject & reap child! ---
        let bad_cases = [
            (
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 42\r\nConnection: close\r\n\r\n{\"ok\":false,\"executionMode\":\"byok\"}       ",
                "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
                "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 39\r\nConnection: close\r\n\r\n{\"ok\":true,\"executionMode\":\"rogue_api\"}",
                "RUNTIME_MALFORMED_HEALTH_PAYLOAD",
            ),
            (resp_503.as_str(), "RUNTIME_UNHEALTHY"),
        ];
        for (raw_resp, expected_code) in bad_cases {
            let (port, _rx, srv) = spawn_scripted_http_server(vec![raw_resp.to_string()]);
            let bad_pid = Arc::new(Mutex::new(None::<u32>));
            let bad_pid_c = Arc::clone(&bad_pid);
            let url = format!("http://127.0.0.1:{}", port);
            let mgr = Plane1RuntimeManager::with_managed_spawner_for_test(move |_dir| {
                let child = spawn_sleep_in_own_pgroup();
                let pid = child.pid().expect("pid");
                *bad_pid_c.lock().expect("pid") = Some(pid);
                Ok(ManagedSpawnLaunch {
                    api_base_url: url.clone(),
                    session_token: "p1tok_bad_health_0000000000000000000".to_string(),
                    human_confirm_hmac_secret:
                        "p1hcsec_bad_health_1111111111111111111111".to_string(),
                    child,
                    runtime_pid: Some(pid),
                })
            });
            let err = mgr
                .ensure_started(&data_dir)
                .expect_err("fake 200 / 503 health response must fail closed");
            assert_eq!(err.code, expected_code);
            assert!(mgr.state.lock().expect("lock").active.is_none());
            let pid = bad_pid.lock().expect("pid").expect("pid recorded");
            assert!(
                wait_until_pid_dead(pid, Duration::from_secs(2)),
                "E-BYOS-02: failed health check child {} must be reaped (0 orphans)",
                pid
            );
            srv.join().expect("join bad health srv");
        }

        // --- D. S2-02 source invariant: keep start-host.ts + tsx, ZERO fake OPCORBIT_BYOS_LOCAL_CLI ---
        let src = fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/plane1_runtime.rs"),
        )
        .expect("read plane1_runtime.rs");
        let prod_src = src
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("production section");
        assert!(prod_src.contains("start-host.ts"));
        assert!(prod_src.contains("OPCORBIT_PARENT_PID"));
        assert!(prod_src.contains("External { endpoint_origin: String }"));
        assert!(
            !prod_src.contains("OPCORBIT_BYOS_LOCAL_CLI"),
            "S2-02 violation: unconsumed OPCORBIT_BYOS_LOCAL_CLI flag must not exist"
        );
    }

    #[test]
    fn test_e3961_managed_spawn_command_injects_unified_workspace_env_and_hardening_vars() {
        use std::ffi::OsStr;

        let cmd = build_managed_plane1_command(
            Path::new("/opt/homebrew/opt/node@24/bin/node"),
            Path::new("/repo/node_modules/tsx/dist/cli.mjs"),
            Path::new("/repo/packages/plane1-cockpit-runtime/scripts/start-host.ts"),
            Path::new("/repo"),
            Path::new("/tmp/opcorbit-plane1-data"),
            "p1tok_env_test_000000000000000000000",
            "p1hcsec_env_test_11111111111111111111111",
        );
        let envs: HashMap<&OsStr, Option<&OsStr>> = cmd.get_envs().collect();
        assert_eq!(
            envs.get(OsStr::new("OPCORBIT_UNIFIED_WORKSPACE")).copied().flatten(),
            Some(OsStr::new("1")),
            "e3961: managed Plane1RuntimeServer spawn MUST inject OPCORBIT_UNIFIED_WORKSPACE=1"
        );
        assert_eq!(
            envs.get(OsStr::new("PLANE1_REQUIRE_SIGNED_HUMAN_TICKET")).copied().flatten(),
            Some(OsStr::new("1"))
        );
        assert_eq!(
            envs.get(OsStr::new("OPCORBIT_PARENT_PID")).copied().flatten(),
            Some(OsStr::new(&std::process::id().to_string()))
        );
        assert!(
            !envs.contains_key(OsStr::new("OPCORBIT_BYOS_LOCAL_CLI")),
            "S2-02: must not inject unconsumed OPCORBIT_BYOS_LOCAL_CLI"
        );
        assert_eq!(
            envs.get(OsStr::new("OPCORBIT_WB30_ENABLE_LIVE_BYOS")).copied().flatten(),
            Some(OsStr::new("1"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_pr1b_r1_single_flight_leader_failure_panic_unwind_and_pgid_zero_guard() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        // 1. PR1B-R1-P2-01: pgid == 0 must NEVER signal own process group
        assert!(!send_pgid_signal(0, "-0"));

        let tmp = tempfile::TempDir::new().expect("tempdir");
        let data_dir = tmp.path().join("sf-unwind");
        let ok_body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
        let resp_ok = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ok_body.len(),
            ok_body
        );

        // 2. Leader returns Err -> clears `in_flight_spawns`, wakes Follower immediately, retry succeeds!
        {
            let (port, _rx, srv) = spawn_scripted_http_server(vec![resp_ok.clone()]);
            let attempt = Arc::new(AtomicUsize::new(0));
            let attempt_c = Arc::clone(&attempt);
            let (enter_tx, enter_rx) = mpsc::channel::<()>();
            let (rel_tx, rel_rx) = mpsc::channel::<()>();
            let rel_rx = Arc::new(Mutex::new(rel_rx));
            let url = format!("http://127.0.0.1:{}", port);

            let mgr = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = attempt_c.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        let _ = enter_tx.send(());
                        let _ = rel_rx.lock().expect("rel").recv_timeout(Duration::from_secs(3));
                        return Err(SecurityError::new("RUNTIME_SPAWN_FAILED", "simulated spawn failure"));
                    }
                    let child = spawn_sleep_in_own_pgroup();
                    let pid = child.pid().expect("pid");
                    Ok(ManagedSpawnLaunch {
                        api_base_url: url.clone(),
                        session_token: "p1tok_sf_err_retry_00000000000000000".to_string(),
                        human_confirm_hmac_secret:
                            "p1hcsec_sf_err_retry_11111111111111111111".to_string(),
                        child,
                        runtime_pid: Some(pid),
                    })
                },
            ));

            let m1 = Arc::clone(&mgr);
            let d1 = data_dir.clone();
            let t1 = thread::spawn(move || m1.ensure_started(&d1));
            enter_rx.recv_timeout(Duration::from_secs(2)).expect("leader entered");

            let m2 = Arc::clone(&mgr);
            let d2 = data_dir.clone();
            let t2 = thread::spawn(move || m2.ensure_started(&d2));
            let deadline = Instant::now() + Duration::from_secs(2);
            while mgr.in_flight_max_refcount_for_test() < 4 && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            assert!(mgr.in_flight_max_refcount_for_test() >= 4);

            let _ = rel_tx.send(());
            assert_eq!(t1.join().expect("t1").unwrap_err().code, "RUNTIME_SPAWN_FAILED");
            assert_eq!(t2.join().expect("t2").unwrap_err().code, "RUNTIME_SPAWN_FAILED");
            assert!(
                mgr.state.lock().expect("lock").in_flight_spawns.is_empty(),
                "failed leader must clear in_flight_spawns"
            );

            // Subsequent retry launches cleanly and succeeds
            let recovered = mgr.ensure_started(&data_dir).expect("retry after failed leader must succeed");
            assert!(recovered.runtime_pid.is_some());
            mgr.shutdown();
            srv.join().expect("join srv err");
        }

        // 3. Leader panics (caught via catch_unwind) -> SingleFlightLeaderGuard clears map & wakes Follower with RUNTIME_SPAWN_ABORTED!
        {
            let (port, _rx, srv) = spawn_scripted_http_server(vec![resp_ok]);
            let attempt = Arc::new(AtomicUsize::new(0));
            let attempt_c = Arc::clone(&attempt);
            let (enter_tx, enter_rx) = mpsc::channel::<()>();
            let (rel_tx, rel_rx) = mpsc::channel::<()>();
            let rel_rx = Arc::new(Mutex::new(rel_rx));
            let url = format!("http://127.0.0.1:{}", port);

            let mgr = Arc::new(Plane1RuntimeManager::with_managed_spawner_for_test(
                move |_dir| {
                    let n = attempt_c.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        let _ = enter_tx.send(());
                        let _ = rel_rx.lock().expect("rel").recv_timeout(Duration::from_secs(3));
                        panic!("simulated managed spawn panic");
                    }
                    let child = spawn_sleep_in_own_pgroup();
                    let pid = child.pid().expect("pid");
                    Ok(ManagedSpawnLaunch {
                        api_base_url: url.clone(),
                        session_token: "p1tok_sf_panic_retry_000000000000000".to_string(),
                        human_confirm_hmac_secret:
                            "p1hcsec_sf_panic_retry_111111111111111111".to_string(),
                        child,
                        runtime_pid: Some(pid),
                    })
                },
            ));

            let m1 = Arc::clone(&mgr);
            let d1 = data_dir.clone();
            let t1 = thread::spawn(move || {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| m1.ensure_started(&d1)))
            });
            enter_rx.recv_timeout(Duration::from_secs(2)).expect("leader entered");

            let m2 = Arc::clone(&mgr);
            let d2 = data_dir.clone();
            let t2 = thread::spawn(move || m2.ensure_started(&d2));
            let deadline = Instant::now() + Duration::from_secs(2);
            while mgr.in_flight_max_refcount_for_test() < 4 && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            assert!(mgr.in_flight_max_refcount_for_test() >= 4);

            let _ = rel_tx.send(());
            assert!(t1.join().expect("t1").is_err(), "leader must panic cleanly inside catch_unwind");
            let follower_err = t2
                .join()
                .expect("t2 must wake immediately on leader panic unwind")
                .expect_err("follower must receive RUNTIME_SPAWN_ABORTED");
            assert_eq!(follower_err.code, "RUNTIME_SPAWN_ABORTED");
            assert!(
                mgr.state.lock().expect("lock").in_flight_spawns.is_empty(),
                "panicked leader guard must clear in_flight_spawns"
            );

            let recovered = mgr.ensure_started(&data_dir).expect("retry after panicked leader must succeed");
            assert!(recovered.runtime_pid.is_some());
            mgr.shutdown();
            srv.join().expect("join srv panic");
        }
    }
}
