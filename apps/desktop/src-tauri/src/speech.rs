//! One microphone owner per session. Only control messages cross threads. The audio
//! owner constructs and tears down Objective-C objects on the same blocking thread.
use super::{DesktopSessionCoordinator, SecurityError};
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, Sender},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{Emitter, WebviewWindow, WindowEvent};

const BUNDLE: &str = "SPEECH_REQUIRES_APP_BUNDLE_PLIST";
const INPUT: &str = "SPEECH_AUDIO_INPUT_UNAVAILABLE";
const EXCEPTION: &str = "SPEECH_NATIVE_EXCEPTION";
const UNAVAILABLE: &str = "ON_DEVICE_SPEECH_UNAVAILABLE";
const BACKGROUND: &str = "SPEECH_BACKGROUND_RECORDING_FORBIDDEN";
const DENIED: &str = "SPEECH_PERMISSION_DENIED";
const RESTRICTED: &str = "SPEECH_PERMISSION_RESTRICTED";
const LIMIT: Duration = Duration::from_secs(60);
const TICK: Duration = Duration::from_millis(100);
type Native<T> = Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum SpeechAction {
    CheckStatus,
    Start {
        locale: Option<String>,
        user_initiated: bool,
    },
    Stop,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(crate) enum SpeechSessionState {
    #[default]
    Idle,
    RequestingPermission {
        session_id: u64,
        #[serde(skip)]
        auth_gen: u64,
    },
    Listening {
        session_id: u64,
        #[serde(skip)]
        auth_gen: u64,
        #[serde(skip)]
        started_at: Instant,
    },
    Stopping {
        session_id: u64,
    },
    Degraded {
        reason_code: &'static str,
    },
}
use SpeechSessionState::*;

#[derive(Clone, Copy, PartialEq, Eq)]
enum SpeechStopMode {
    EmergencyDiscard,
    UserNormalCommit,
}
use SpeechStopMode::*;

#[derive(Clone, Serialize)]
struct SpeechEvent {
    session_id: u64,
    kind: &'static str,
    text: String,
    reason_code: Option<&'static str>,
}

trait SpeechWindow {
    fn label(&self) -> &str;
    fn foreground(&self) -> bool;
    fn send(&self, event: SpeechEvent);
}
impl SpeechWindow for WebviewWindow {
    fn label(&self) -> &str {
        self.label()
    }
    fn foreground(&self) -> bool {
        self.is_focused().unwrap_or(false) && self.is_visible().unwrap_or(false)
    }
    fn send(&self, event: SpeechEvent) {
        let _ = self.emit_to("main", "opcorbit://speech-event", event);
    }
}

struct FocusedUserGestureToken {
    auth_gen: u64,
}
impl FocusedUserGestureToken {
    fn admit(
        coord: &DesktopSessionCoordinator,
        window: &impl SpeechWindow,
        user: bool,
    ) -> Result<Self, SecurityError> {
        if window.label() != "main" {
            return Err(SecurityError::new(
                "UNAUTHORIZED_WINDOW_COMMAND",
                "Main window required",
            ));
        }
        let (_, auth_gen) = coord.require_authenticated_session()?;
        if !user || !window.foreground() {
            return Err(SecurityError::new(
                BACKGROUND,
                "Focused user gesture required",
            ));
        }
        Ok(Self { auth_gen })
    }
}

enum Signal {
    Transcript(String, bool),
    Failure(&'static str),
    Stop,
}
struct CaptureHandle {
    stopped: Arc<AtomicBool>,
    wake: Sender<Signal>,
}
#[derive(Default)]
struct Slot {
    state: SpeechSessionState,
    serial: u64,
    active: Option<CaptureHandle>,
    commit: bool,
    exiting: bool,
}
#[derive(Default)]
pub(crate) struct SpeechController(Mutex<Slot>);
impl SpeechController {
    fn slot(&self) -> std::sync::MutexGuard<'_, Slot> {
        self.0.lock().unwrap_or_else(|err| err.into_inner())
    }
    fn reserve(&self, token: FocusedUserGestureToken) -> Result<Session, SecurityError> {
        let mut slot = self.slot();
        if slot.exiting || slot.state != Idle {
            return Err(SecurityError::new("SPEECH_BUSY", "Dictation unavailable"));
        }
        slot.serial += 1;
        let id = slot.serial;
        let (tx, rx) = mpsc::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        slot.state = RequestingPermission {
            session_id: id,
            auth_gen: token.auth_gen,
        };
        slot.active = Some(CaptureHandle {
            stopped: stopped.clone(),
            wake: tx.clone(),
        });
        slot.commit = false;
        Ok(Session {
            id,
            auth_gen: token.auth_gen,
            stopped,
            tx,
            rx,
            latest: String::new(),
        })
    }

    // Linearize the stop before waking the owner. A concurrent emergency can
    // downgrade a pending commit, but a second Stop can never upgrade a discard.
    fn stop(&self, mode: SpeechStopMode) -> SpeechSessionState {
        let (handle, state) = {
            let mut slot = self.slot();
            if mode == EmergencyDiscard {
                slot.commit = false;
            }
            let Some(handle) = slot.active.take() else {
                return slot.state;
            };
            let failed = handle.stopped.swap(true, Ordering::AcqRel);
            slot.commit =
                !failed && mode == UserNormalCommit && matches!(slot.state, Listening { .. });
            slot.state = Stopping {
                session_id: slot.serial,
            };
            (handle, slot.state)
        };
        let _ = handle.wake.send(Signal::Stop);
        state
    }
    pub(crate) fn window_event(&self, label: &str, event: &WindowEvent) {
        if label == "main"
            && matches!(
                event,
                WindowEvent::Focused(false)
                    | WindowEvent::CloseRequested { .. }
                    | WindowEvent::Destroyed
            )
        {
            self.emergency_stop();
        }
    }
    pub(crate) fn emergency_stop(&self) {
        self.stop(EmergencyDiscard);
    }
    pub(crate) fn shutdown(&self) {
        self.slot().exiting = true;
        self.emergency_stop();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Permission {
    Unknown,
    Denied,
    Restricted,
    Granted,
}
fn check_permissions(status: [Permission; 2]) -> Native<bool> {
    if status.contains(&Permission::Restricted) {
        return Err(RESTRICTED);
    }
    if status.contains(&Permission::Denied) {
        return Err(DENIED);
    }
    Ok(status == [Permission::Granted; 2])
}

fn normalize(locale: &str) -> Native<String> {
    let mut parts = locale.split(['-', '_']);
    let lang = parts.next().ok_or(UNAVAILABLE)?;
    let alpha = |s: &str| s.bytes().all(|b| b.is_ascii_alphabetic());
    if !(2..=3).contains(&lang.len()) || !alpha(lang) {
        return Err(UNAVAILABLE);
    }
    let mut normalized = lang.to_ascii_lowercase();
    let mut rest = parts.next();
    if let Some(script) = rest.filter(|s| s.len() == 4 && alpha(s)) {
        normalized.push_str(&format!(
            "-{}{}",
            script[..1].to_ascii_uppercase(),
            script[1..].to_ascii_lowercase()
        ));
        rest = parts.next();
    }
    if let Some(region) = rest {
        if !(region.len() == 2 && alpha(region)
            || region.len() == 3 && region.bytes().all(|b| b.is_ascii_digit()))
            || parts.next().is_some()
        {
            return Err(UNAVAILABLE);
        }
        normalized.push('-');
        normalized.push_str(&region.to_ascii_uppercase());
    }
    Ok(normalized)
}

// Narrow seam around hardware. Policy (including the second on-device check),
// focus, authorization, cancellation and teardown order are shared with tests.
trait SpeechBackend {
    fn readiness(&self) -> Native<()>;
    fn permissions(&self) -> Native<[Permission; 2]>;
    fn request(&self, microphone: bool, stopped: &AtomicBool) -> Native<()>;
    fn recognizer(&mut self, locale: Option<&str>) -> Native<(bool, bool)>;
    fn require_on_device(&mut self) -> Native<bool>;
    fn input_format(&mut self) -> Native<(f64, u32)>;
    fn start_capture(&mut self, stopped: Arc<AtomicBool>, tx: Sender<Signal>) -> Native<()>;
    fn running(&self) -> Native<bool>;
    fn remove_tap(&mut self) -> Native<()>;
    fn stop_engine(&mut self) -> Native<()>;
    fn end_audio(&mut self) -> Native<()>;
    fn cancel(&mut self) -> Native<()>;
}

struct Session {
    id: u64,
    auth_gen: u64,
    stopped: Arc<AtomicBool>,
    tx: Sender<Signal>,
    rx: Receiver<Signal>,
    latest: String,
}
impl Session {
    fn valid(&self, coord: &DesktopSessionCoordinator, window: &impl SpeechWindow) -> bool {
        window.foreground()
            && coord
                .verify_session_generation_active(self.auth_gen)
                .is_ok()
    }
    fn pending(&self, coord: &DesktopSessionCoordinator, window: &impl SpeechWindow) -> Native<()> {
        if !self.valid(coord, window)
            || self.stopped.load(Ordering::Acquire)
            || coord.speech.slot().state
                != (RequestingPermission {
                    session_id: self.id,
                    auth_gen: self.auth_gen,
                })
        {
            return Err(BACKGROUND);
        }
        Ok(())
    }
    fn start(
        &self,
        coord: &DesktopSessionCoordinator,
        window: &impl SpeechWindow,
        backend: &mut impl SpeechBackend,
        locale: Option<&str>,
    ) -> Native<SpeechSessionState> {
        backend.readiness()?;
        let locale = locale.map(normalize).transpose()?;
        self.pending(coord, window)?;
        for i in 0..2 {
            let status = backend.permissions()?;
            if check_permissions(status)? {
                break;
            }
            if status[i] == Permission::Unknown {
                backend.request(i == 0, &self.stopped)?;
                self.pending(coord, window)?;
            }
        }
        if !check_permissions(backend.permissions()?)? {
            return Err(DENIED);
        }
        let (available, supported) = backend.recognizer(locale.as_deref())?;
        if !available || !supported || !backend.require_on_device()? {
            return Err(UNAVAILABLE);
        }
        let (rate, channels) = backend.input_format()?;
        if !rate.is_finite() || rate <= 0.0 || channels == 0 {
            return Err(INPUT);
        }
        self.pending(coord, window)?;
        let started_at = Instant::now();
        backend.start_capture(self.stopped.clone(), self.tx.clone())?;
        self.pending(coord, window)?;
        let mut slot = coord.speech.slot();
        if slot.active.is_none() || slot.serial != self.id {
            return Err(BACKGROUND);
        }
        slot.state = Listening {
            session_id: self.id,
            auth_gen: self.auth_gen,
            started_at,
        };
        Ok(slot.state)
    }

    fn process(
        &mut self,
        coord: &DesktopSessionCoordinator,
        window: &impl SpeechWindow,
        signal: Option<Signal>,
        now: Instant,
        limit: Duration,
    ) -> Native<bool> {
        if let Some(Signal::Failure(code)) = signal {
            return Err(code);
        }
        if matches!(signal, Some(Signal::Stop)) {
            return Ok(false);
        }
        if !self.valid(coord, window) {
            return Err(BACKGROUND);
        }
        let started_at = {
            // Read the stop flag with the phase. A concurrent normal Stop must
            // never be misclassified as an exception in the audio callback.
            let slot = coord.speech.slot();
            let Listening {
                session_id,
                auth_gen,
                started_at,
            } = slot.state
            else {
                return Ok(false);
            };
            if self.id != session_id || self.auth_gen != auth_gen {
                return Ok(false);
            }
            if self.stopped.load(Ordering::Acquire) {
                return Err(EXCEPTION);
            }
            started_at
        };
        if let Some(Signal::Transcript(text, complete)) = signal {
            self.latest = text.chars().take(4096).collect();
            if complete {
                coord.speech.stop(UserNormalCommit);
                return Ok(false);
            }
            if !self.stopped.load(Ordering::Acquire) {
                window.send(self.event("partial", self.latest.clone(), None));
            }
        }
        if now.saturating_duration_since(started_at) >= limit {
            coord.speech.stop(UserNormalCommit);
            return Ok(false);
        }
        Ok(true)
    }

    fn event(
        &self,
        kind: &'static str,
        text: String,
        reason_code: Option<&'static str>,
    ) -> SpeechEvent {
        SpeechEvent {
            session_id: self.id,
            kind,
            text,
            reason_code,
        }
    }

    fn listen(
        &mut self,
        coord: &DesktopSessionCoordinator,
        window: &impl SpeechWindow,
        backend: &impl SpeechBackend,
        limit: Duration,
    ) -> Native<()> {
        loop {
            let Listening { started_at, .. } = coord.speech.slot().state else {
                return Ok(());
            };
            let remaining = limit.saturating_sub(started_at.elapsed());
            let signal = self.rx.recv_timeout(TICK.min(remaining)).ok();
            if !backend.running()? {
                return Err(INPUT);
            }
            if !self.process(coord, window, signal, Instant::now(), limit)? {
                return Ok(());
            }
        }
    }

    fn finish(
        &self,
        coord: &DesktopSessionCoordinator,
        window: &impl SpeechWindow,
        backend: &mut impl SpeechBackend,
        mut failure: Option<&'static str>,
    ) -> SpeechSessionState {
        if failure.is_some() {
            coord.speech.emergency_stop();
        }
        // Each call has its own exception boundary. A failed removal must never
        // prevent engine.stop, endAudio or task.cancel.
        for res in [
            backend.remove_tap(),
            backend.stop_engine(),
            backend.end_audio(),
        ] {
            if let Err(code) = res {
                failure = Some(code);
            }
        }
        let requested = coord.speech.slot().commit;
        let commit = failure.is_none() && requested && self.valid(coord, window) && {
            let slot = coord.speech.slot();
            slot.state
                == Stopping {
                    session_id: self.id,
                }
                && slot.commit
        };
        if commit {
            window.send(self.event("final", self.latest.clone(), None));
        }
        if let Err(code) = backend.cancel() {
            failure = Some(code);
        }
        let reason = failure.filter(|code| *code != BACKGROUND);
        if !commit {
            window.send(self.event("discarded", String::new(), reason));
        }
        let mut slot = coord.speech.slot();
        if slot.serial == self.id {
            slot.state = Idle;
            slot.commit = false;
        }
        reason.map_or(Idle, |reason_code| Degraded { reason_code })
    }
}

fn check_status(
    coord: &DesktopSessionCoordinator,
    backend: &impl SpeechBackend,
) -> SpeechSessionState {
    match backend
        .readiness()
        .and_then(|_| check_permissions(backend.permissions()?))
    {
        Ok(_) => coord.speech.slot().state,
        Err(reason_code) => Degraded { reason_code },
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn dispatch(
    coord: Arc<DesktopSessionCoordinator>,
    window: WebviewWindow,
    action: SpeechAction,
) -> Result<SpeechSessionState, SecurityError> {
    match action {
        SpeechAction::CheckStatus => {
            coord.require_authenticated_session()?;
            Ok(check_status(&coord, &mac::MacSpeech::default()))
        }
        SpeechAction::Stop => {
            coord
                .require_authenticated_session()
                .inspect_err(|_| coord.speech.emergency_stop())?;
            Ok(coord.speech.stop(if window.foreground() {
                UserNormalCommit
            } else {
                EmergencyDiscard
            }))
        }
        SpeechAction::Start {
            locale,
            user_initiated,
        } => {
            let token = FocusedUserGestureToken::admit(&coord, &window, user_initiated)?;
            let mut session = coord.speech.reserve(token)?;
            let (ready, receipt) = mpsc::channel();
            let owner = coord.clone();
            // No unsafe Send for AVAudioEngine or the recognizer. Only the
            // receipt returns to the Tauri command. The worker owns the tap.
            let spawned = std::thread::Builder::new()
                .name("desktop-dictation".into())
                .spawn(move || {
                    let mut backend = mac::MacSpeech::default();
                    match session.start(&owner, &window, &mut backend, locale.as_deref()) {
                        Ok(state) => {
                            let result = if ready.send(state).is_ok() {
                                session.listen(&owner, &window, &backend, LIMIT)
                            } else {
                                Err(BACKGROUND)
                            };
                            session.finish(&owner, &window, &mut backend, result.err());
                        }
                        Err(code) => {
                            let _ = ready.send(session.finish(
                                &owner,
                                &window,
                                &mut backend,
                                Some(code),
                            ));
                        }
                    }
                });
            if spawned.is_err() {
                coord.speech.emergency_stop();
                coord.speech.slot().state = Idle;
                return Ok(Degraded {
                    reason_code: EXCEPTION,
                });
            }
            Ok(receipt.recv().unwrap_or(Degraded {
                reason_code: EXCEPTION,
            }))
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn dispatch(
    coord: Arc<DesktopSessionCoordinator>,
    _: WebviewWindow,
    _: SpeechAction,
) -> Result<SpeechSessionState, SecurityError> {
    coord.require_authenticated_session()?;
    Ok(Degraded {
        reason_code: UNAVAILABLE,
    })
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use block2::RcBlock;
    use objc2::{
        class, msg_send,
        rc::{autoreleasepool, Allocated, Retained},
        runtime::{AnyClass, AnyObject, Bool, ProtocolObject},
    };
    use objc2_foundation::{
        NSBundle, NSError, NSLocale, NSLocaleCountryCode, NSLocaleScriptCode, NSNotification,
        NSNotificationCenter, NSObjectProtocol, NSString,
    };
    use std::panic::AssertUnwindSafe;
    use std::ptr::NonNull;

    #[link(name = "Speech", kind = "framework")]
    extern "C" {
        #[link_name = "OBJC_CLASS_$_SFSpeechRecognizer"]
        static RECOGNIZER: AnyClass;
    }
    #[link(name = "AVFAudio", kind = "framework")]
    extern "C" {
        #[link_name = "OBJC_CLASS_$_AVAudioEngine"]
        static ENGINE: AnyClass;
        static AVAudioEngineConfigurationChangeNotification: &'static NSString;
    }
    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVMediaTypeAudio: &'static NSString;
    }

    // No lock or borrowed Objective-C result crosses an exception boundary.
    pub(super) fn native<T>(f: impl FnOnce() -> Native<T>) -> Native<T> {
        autoreleasepool(|_| objc2::exception::catch(AssertUnwindSafe(f)).map_err(|_| EXCEPTION)?)
    }

    pub(super) fn verify_speech_bundle_tcc_readiness() -> Native<()> {
        native(|| {
            let bundle = NSBundle::mainBundle();
            if !bundle.bundlePath().to_string().ends_with(".app") {
                return Err(BUNDLE);
            }
            let info = bundle.infoDictionary().ok_or(BUNDLE)?;
            for key in [
                "NSSpeechRecognitionUsageDescription",
                "NSMicrophoneUsageDescription",
            ] {
                let value = info.objectForKey(&NSString::from_str(key)).ok_or(BUNDLE)?;
                if value
                    .downcast_ref::<NSString>()
                    .is_none_or(|s| s.to_string().trim().is_empty())
                {
                    return Err(BUNDLE);
                }
            }
            Ok(())
        })
    }

    fn region(locale: &NSLocale) -> Option<Retained<NSString>> {
        if objc2::available!(macos = 14.0) {
            locale.regionCode()
        } else {
            // macOS 13 has no regionCode selector. Read the Foundation country key.
            locale
                .objectForKey(unsafe { NSLocaleCountryCode })?
                .downcast()
                .ok()
        }
    }

    pub(super) fn matches_recognizer_locale(
        target: &NSLocale,
        actual: &NSLocale,
        explicit: Option<&str>,
    ) -> bool {
        let language = target.languageCode().to_string();
        if language.is_empty() || !language.eq_ignore_ascii_case(&actual.languageCode().to_string())
        {
            return false;
        }
        // System formatting preferences (region, calendar, etc.) need not match
        // the recognizer. Only explicit tags constrain region and script.
        let Some(tag) = explicit else {
            return true;
        };
        let same = |a: &NSString, b: &NSString| a.to_string().eq_ignore_ascii_case(&b.to_string());
        if let Some(expected) = region(target) {
            if !region(actual).is_some_and(|found| same(&expected, &found)) {
                return false;
            }
        }
        // NSLocale can drop the default script (sr-Cyrl-RS -> sr-RS). Recover
        // it from the normalized request if the recognizer names a script.
        let script = target.scriptCode().or_else(|| {
            NSLocale::componentsFromLocaleIdentifier(&NSString::from_str(tag))
                .objectForKey(unsafe { NSLocaleScriptCode })
        });
        match (script, actual.scriptCode()) {
            (Some(expected), Some(found)) => same(&expected, &found),
            _ => true,
        }
    }

    type Object = Retained<AnyObject>;
    #[derive(Default)]
    pub(super) struct MacSpeech {
        recognizer: Option<Object>,
        request: Option<Object>,
        engine: Option<Object>,
        input: Option<Object>,
        format: Option<Object>,
        observer: Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
        task: Option<Object>,
        tap: bool,
    }

    impl MacSpeech {
        fn remove_observer(&mut self) -> Native<()> {
            if let Some(observer) = &self.observer {
                native(|| unsafe {
                    NSNotificationCenter::defaultCenter().removeObserver((**observer).as_ref());
                    Ok(())
                })?;
                self.observer = None;
            }
            Ok(())
        }
    }

    impl Drop for MacSpeech {
        fn drop(&mut self) {
            let _ = self.remove_observer();
        }
    }

    impl SpeechBackend for MacSpeech {
        fn readiness(&self) -> Native<()> {
            verify_speech_bundle_tcc_readiness()
        }

        fn permissions(&self) -> Native<[Permission; 2]> {
            // AVAuthorizationStatus swaps Restricted and Denied vs Speech.
            native(|| unsafe {
                let mic: isize = msg_send![class!(AVCaptureDevice), authorizationStatusForMediaType:AVMediaTypeAudio];
                let speech: isize = msg_send![&RECOGNIZER, authorizationStatus];
                Ok([
                    match mic {
                        0 => Permission::Unknown,
                        1 => Permission::Restricted,
                        3 => Permission::Granted,
                        _ => Permission::Denied,
                    },
                    match speech {
                        0 => Permission::Unknown,
                        2 => Permission::Restricted,
                        3 => Permission::Granted,
                        _ => Permission::Denied,
                    },
                ])
            })
        }
        fn request(&self, microphone: bool, stopped: &AtomicBool) -> Native<()> {
            let (tx, rx) = mpsc::channel();
            native(|| unsafe {
                if microphone {
                    let reply = RcBlock::new(move |_: Bool| {
                        let _ = tx.send(());
                    });
                    let _: () = msg_send![class!(AVCaptureDevice), requestAccessForMediaType: AVMediaTypeAudio, completionHandler: &*reply];
                } else {
                    let reply = RcBlock::new(move |_: isize| {
                        let _ = tx.send(());
                    });
                    let _: () = msg_send![&RECOGNIZER, requestAuthorization: &*reply];
                }
                Ok(())
            })?;
            let deadline = Instant::now() + Duration::from_secs(120);
            while !stopped.load(Ordering::Acquire) && Instant::now() < deadline {
                match rx.recv_timeout(TICK) {
                    Ok(()) => return Ok(()),
                    Err(mpsc::RecvTimeoutError::Disconnected) => return Err(EXCEPTION),
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
            Err(BACKGROUND)
        }
        fn recognizer(&mut self, locale: Option<&str>) -> Native<(bool, bool)> {
            native(|| unsafe {
                let target = locale.map_or_else(NSLocale::currentLocale, |tag| {
                    NSLocale::localeWithLocaleIdentifier(&NSString::from_str(tag))
                });
                let allocated: Allocated<AnyObject> = msg_send![&RECOGNIZER, alloc];
                self.recognizer = msg_send![allocated, initWithLocale:&*target];
                let recognizer = self.recognizer.as_deref().ok_or(UNAVAILABLE)?;
                let actual: Retained<NSLocale> = msg_send![recognizer, locale];
                if !matches_recognizer_locale(&target, &actual, locale) {
                    return Err(UNAVAILABLE);
                }
                Ok((
                    msg_send![recognizer, isAvailable],
                    msg_send![recognizer, supportsOnDeviceRecognition],
                ))
            })
        }
        fn require_on_device(&mut self) -> Native<bool> {
            native(|| unsafe {
                self.request = msg_send![class!(SFSpeechAudioBufferRecognitionRequest), new];
                let request = self.request.as_deref().ok_or(UNAVAILABLE)?;
                let _: () = msg_send![request, setShouldReportPartialResults:true];
                let _: () = msg_send![request, setRequiresOnDeviceRecognition:true];
                Ok(msg_send![request, requiresOnDeviceRecognition])
            })
        }
        fn input_format(&mut self) -> Native<(f64, u32)> {
            native(|| unsafe {
                self.engine = msg_send![&ENGINE, new];
                let engine = self.engine.as_deref().ok_or(INPUT)?;
                self.input = msg_send![engine, inputNode];
                let input = self.input.as_deref().ok_or(INPUT)?;
                let hardware: Option<Object> = msg_send![input, inputFormatForBus:0usize];
                let hardware = hardware.as_deref().ok_or(INPUT)?;
                let rate: f64 = msg_send![hardware, sampleRate];
                let channels: u32 = msg_send![hardware, channelCount];
                if !rate.is_finite() || rate <= 0.0 || channels == 0 {
                    return Err(INPUT);
                }
                self.format = msg_send![input, outputFormatForBus:0usize];
                let format = self.format.as_deref().ok_or(INPUT)?;
                Ok((
                    msg_send![format, sampleRate],
                    msg_send![format, channelCount],
                ))
            })
        }
        fn start_capture(&mut self, stopped: Arc<AtomicBool>, tx: Sender<Signal>) -> Native<()> {
            let engine = self.engine.as_deref().ok_or(INPUT)?;
            let input = self.input.as_deref().ok_or(INPUT)?;
            let format = self.format.as_deref().ok_or(INPUT)?;
            let recognizer = self.recognizer.as_deref().ok_or(UNAVAILABLE)?;
            let request = self.request.as_ref().ok_or(UNAVAILABLE)?;
            let changed = tx.clone();
            let interrupted = stopped.clone();
            let route = RcBlock::new(move |_: NonNull<NSNotification>| {
                // The engine may hold an internal lock on this callback. Never tear down inline.
                interrupted.store(true, Ordering::Release);
                let _ = changed.send(Signal::Failure(INPUT));
            });
            let result = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
                const FAILED: &str = "SPEECH_RECOGNITION_FAILED";
                let signal = native(|| unsafe {
                    if !error.is_null() {
                        return Err(FAILED);
                    }
                    let result = result.as_ref().ok_or(FAILED)?;
                    let best: Option<Object> = msg_send![result, bestTranscription];
                    let text: Option<Retained<NSString>> =
                        msg_send![best.as_deref().ok_or(FAILED)?, formattedString];
                    let complete: bool = msg_send![result, isFinal];
                    Ok(Signal::Transcript(
                        text.ok_or(FAILED)?.to_string().chars().take(4096).collect(),
                        complete,
                    ))
                });
                let _ = tx.send(signal.unwrap_or_else(Signal::Failure));
            });
            let done = stopped.clone();
            let target = request.clone();
            // Real-time path: two captures only. Do not dispatch, allocate a channel,
            // take a lock, query a window or access the coordinator here.
            let tap = RcBlock::new(move |pcm: NonNull<AnyObject>, _: NonNull<AnyObject>| {
                if !done.load(Ordering::Acquire)
                    && objc2::exception::catch(AssertUnwindSafe(|| unsafe {
                        let _: () = msg_send![&*target, appendAudioPCMBuffer:pcm.as_ref()];
                    }))
                    .is_err()
                {
                    done.store(true, Ordering::Release);
                }
            });
            native(|| unsafe {
                self.observer = Some(
                    NSNotificationCenter::defaultCenter()
                        .addObserverForName_object_queue_usingBlock(
                            Some(AVAudioEngineConfigurationChangeNotification),
                            Some(engine),
                            None,
                            &route,
                        ),
                );
                let local: bool = msg_send![&**request, requiresOnDeviceRecognition];
                if !local {
                    return Err(UNAVAILABLE);
                }
                self.task = msg_send![recognizer, recognitionTaskWithRequest:&**request, resultHandler:&*result];
                if self.task.is_none() {
                    return Err(UNAVAILABLE);
                }
                if stopped.load(Ordering::Acquire) {
                    return Err(BACKGROUND);
                }
                let _: () = msg_send![input, installTapOnBus:0usize, bufferSize:1024u32, format:format, block:&*tap];
                self.tap = true;
                let _: () = msg_send![engine, prepare];
                if stopped.load(Ordering::Acquire) {
                    return Err(BACKGROUND);
                }
                let started: bool =
                    msg_send![engine, startAndReturnError:std::ptr::null_mut::<*mut NSError>()];
                if !started {
                    return Err(INPUT);
                }
                Ok(())
            })
        }
        fn running(&self) -> Native<bool> {
            native(|| unsafe { Ok(msg_send![self.engine.as_deref().ok_or(INPUT)?, isRunning]) })
        }
        fn remove_tap(&mut self) -> Native<()> {
            native(|| unsafe {
                if std::mem::take(&mut self.tap) {
                    let _: () =
                        msg_send![self.input.as_deref().ok_or(INPUT)?, removeTapOnBus:0usize];
                }
                Ok(())
            })
        }
        fn stop_engine(&mut self) -> Native<()> {
            native(|| unsafe {
                if let Some(engine) = self.engine.as_deref() {
                    let _: () = msg_send![engine, stop];
                }
                Ok(())
            })
        }
        fn end_audio(&mut self) -> Native<()> {
            native(|| unsafe {
                if let Some(request) = self.request.as_deref() {
                    let _: () = msg_send![request, endAudio];
                }
                Ok(())
            })
        }
        fn cancel(&mut self) -> Native<()> {
            let cancelled = native(|| unsafe {
                if let Some(task) = self.task.as_deref() {
                    let _: () = msg_send![task, cancel];
                }
                Ok(())
            });
            cancelled.and(self.remove_observer())
        }
    }
}

#[cfg(test)]
mod tests;
