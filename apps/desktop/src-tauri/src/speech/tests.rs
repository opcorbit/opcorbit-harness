use super::*;
use crate::{compute_issuer_fingerprint, NativeAuthSheetRequest, PartitionedCredentialBundle};
use std::cell::{Cell, RefCell};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Barrier;
use tempfile::TempDir;

// Only the external loopback health service and device are fixtures. Admission,
// Keychain partition checks, revoke and exit run the actual coordinator.
fn authenticated() -> (TempDir, Arc<DesktopSessionCoordinator>) {
    let dir = TempDir::new().unwrap();
    let coord = Arc::new(DesktopSessionCoordinator::new(dir.path().join("auth")));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 1024];
            while !request.windows(4).any(|p| p == b"\r\n\r\n") {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    return;
                }
                request.extend_from_slice(&buf[..n]);
            }
            let body = r#"{"ok":true,"executionMode":"byos_internal_self_use"}"#;
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
        }
    });
    let url = format!("http://{addr}");
    coord
        .runtime()
        .ensure_external_started(&url, "p1tok_test_speech_isolated_loopback", None)
        .unwrap();
    coord
        .complete_native_sign_in(
            PartitionedCredentialBundle {
                issuer_fingerprint: compute_issuer_fingerprint(&url, "speech-test"),
                tenant_id: "tenant_test".into(),
                actor_id: "actor_test".into(),
                principal_summary: "test".into(),
                bearer_assertion: "loopback_fixture".into(),
                policy_epoch: 1,
                control_epoch: 1,
            },
            &dir.path().join("runtime"),
        )
        .unwrap();
    drop(TcpStream::connect(addr).unwrap());
    server.join().unwrap();
    (dir, coord)
}
fn revoke(coord: &DesktopSessionCoordinator) {
    let (fp, _) = coord.require_authenticated_session().unwrap();
    coord
        .execute_native_revoke(&NativeAuthSheetRequest {
            issuer_fingerprint: fp,
            mode: Some("revoke".into()),
            tenant_id: None,
            actor_id: None,
            target_control_epoch: Some(2),
            reason_code: None,
        })
        .unwrap();
}

#[derive(Default)]
struct Window {
    blurred: AtomicBool,
    hidden: AtomicBool,
    quick: bool,
    events: Mutex<Vec<SpeechEvent>>,
    trace: Mutex<Vec<&'static str>>,
}
impl SpeechWindow for Window {
    fn label(&self) -> &str {
        if self.quick {
            "quick-capture"
        } else {
            "main"
        }
    }
    fn foreground(&self) -> bool {
        !self.blurred.load(Ordering::Acquire) && !self.hidden.load(Ordering::Acquire)
    }
    fn send(&self, event: SpeechEvent) {
        self.trace.lock().unwrap().push(event.kind);
        self.events.lock().unwrap().push(event);
    }
}
fn reserve(coord: &DesktopSessionCoordinator, window: &Window) -> Session {
    coord
        .speech
        .reserve(FocusedUserGestureToken::admit(coord, window, true).unwrap())
        .unwrap()
}

struct Device<'a> {
    coord: &'a DesktopSessionCoordinator,
    window: &'a Window,
    permissions: Cell<[Permission; 2]>,
    barrier: Option<Arc<Barrier>>,
    last_locale: RefCell<Option<String>>,
    unsupported_zh: bool,
    unavailable: bool,
    required: bool,
    ignore_request: bool,
    rate: f64,
    channels: u32,
    starts: usize,
    throw: bool,
    running: bool,
}
impl<'a> Device<'a> {
    fn new(coord: &'a DesktopSessionCoordinator, window: &'a Window) -> Self {
        Self {
            coord,
            window,
            permissions: Cell::new([Permission::Granted; 2]),
            barrier: None,
            last_locale: RefCell::default(),
            unsupported_zh: false,
            unavailable: false,
            required: false,
            ignore_request: false,
            rate: 48000.,
            channels: 1,
            starts: 0,
            throw: false,
            running: true,
        }
    }
    fn record(&self, step: &'static str) -> Native<()> {
        assert!(
            self.coord.speech.0.try_lock().is_ok(),
            "speech lock held during {step}"
        );
        assert!(
            self.coord.session.try_lock().is_ok(),
            "auth lock held during {step}"
        );
        self.window.trace.lock().unwrap().push(step);
        Ok(())
    }
}
impl SpeechBackend for Device<'_> {
    fn readiness(&self) -> Native<()> {
        Ok(())
    }
    fn permissions(&self) -> Native<[Permission; 2]> {
        Ok(self.permissions.get())
    }
    fn request(&self, _: bool, _: &AtomicBool) -> Native<()> {
        let barrier = self.barrier.as_ref().expect("unexpected prompt");
        barrier.wait();
        barrier.wait();
        self.permissions.set([Permission::Granted; 2]);
        Ok(())
    }
    fn recognizer(&mut self, locale: Option<&str>) -> Native<(bool, bool)> {
        *self.last_locale.borrow_mut() = locale.map(str::to_owned);
        Ok((
            !self.unavailable,
            !(self.unsupported_zh && locale == Some("zh-CN")),
        ))
    }
    fn require_on_device(&mut self) -> Native<bool> {
        self.required = !self.ignore_request;
        Ok(self.required)
    }
    fn input_format(&mut self) -> Native<(f64, u32)> {
        Ok((self.rate, self.channels))
    }
    fn start_capture(&mut self, _: Arc<AtomicBool>, _: Sender<Signal>) -> Native<()> {
        self.starts += 1;
        assert!(self.required);
        #[cfg(target_os = "macos")]
        if self.throw {
            // Real NSException via a valid selector and out-of-range NSString index.
            return mac::native(|| unsafe {
                let s = objc2_foundation::NSString::from_str("x");
                let _: u16 = objc2::msg_send![&*s,characterAtIndex:10usize];
                Ok(())
            });
        }
        Ok(())
    }
    fn running(&self) -> Native<bool> {
        Ok(self.running)
    }
    fn remove_tap(&mut self) -> Native<()> {
        self.record("remove")
    }
    fn stop_engine(&mut self) -> Native<()> {
        self.record("stop")
    }
    fn end_audio(&mut self) -> Native<()> {
        self.record("end")
    }
    fn cancel(&mut self) -> Native<()> {
        self.record("cancel")
    }
}
fn reject(device: &mut Device<'_>, locale: Option<&str>, code: &'static str) {
    let (coord, window) = (device.coord, device.window);
    let session = reserve(coord, window);
    let error = session.start(coord, window, device, locale).unwrap_err();
    assert_eq!(error, code);
    assert_eq!(
        session.finish(coord, window, device, Some(error)),
        Degraded { reason_code: code }
    );
    assert_eq!(coord.speech.slot().state, Idle);
}

#[test]
#[cfg(target_os = "macos")]
fn e_w4c_01_bare_binary_real_bundle_gate_precedes_status_and_start() {
    let (_dir, coord) = authenticated();
    let window = Window::default();
    let mut device = mac::MacSpeech::default();
    assert_eq!(mac::verify_speech_bundle_tcc_readiness(), Err(BUNDLE));
    assert_eq!(
        check_status(&coord, &device),
        Degraded {
            reason_code: BUNDLE
        }
    );
    let session = reserve(&coord, &window);
    let error = session
        .start(&coord, &window, &mut device, None)
        .unwrap_err();
    assert_eq!(
        session.finish(&coord, &window, &mut device, Some(error)),
        Degraded {
            reason_code: BUNDLE
        }
    );
}
#[test]
fn e_w4c_02_denied_or_restricted_never_opens_either_device() {
    let (_dir, coord) = authenticated();
    let window = Window::default();
    let mut device = Device::new(&coord, &window);
    for i in 0..2 {
        for (permission, reason_code) in [
            (Permission::Denied, DENIED),
            (Permission::Restricted, RESTRICTED),
        ] {
            let mut both = [Permission::Unknown; 2];
            both[i] = permission;
            device.permissions.set(both);
            assert_eq!(check_status(&coord, &device), Degraded { reason_code });
            reject(&mut device, None, reason_code);
        }
    }
    assert_eq!(device.starts, 0);
}
#[test]
fn e_w4c_03_exact_locale_availability_and_readback() {
    let (_dir, coord) = authenticated();
    let window = Window::default();
    let mut device = Device::new(&coord, &window);
    for invalid in ["", "zh-", "zh_CN/../", "zh-CN-GB", "en US", "zh-CN\0"] {
        reject(&mut device, Some(invalid), UNAVAILABLE);
    }
    device.unsupported_zh = true;
    reject(&mut device, Some("zh-CN"), UNAVAILABLE);
    assert_eq!(device.last_locale.borrow().as_deref(), Some("zh-CN"));
    device.unsupported_zh = false;
    device.unavailable = true;
    reject(&mut device, None, UNAVAILABLE);
    device.unavailable = false;
    device.ignore_request = true;
    reject(&mut device, Some("zh-CN"), UNAVAILABLE);
    assert_eq!(device.starts, 0);
    device.ignore_request = false;
    let session = reserve(&coord, &window);
    session
        .start(&coord, &window, &mut device, Some("ZH_cn"))
        .unwrap();
    assert_eq!(device.last_locale.borrow().as_deref(), Some("zh-CN"));
    assert!(device.required);
    assert_eq!(device.starts, 1);
    coord.speech.emergency_stop();
    session.finish(&coord, &window, &mut device, None);
}

#[cfg(target_os = "macos")]
#[test]
fn recognizer_locale_matches_system_language_and_explicit_components() {
    use objc2_foundation::{NSLocale, NSString};
    let locale = |tag: &str| NSLocale::localeWithLocaleIdentifier(&NSString::from_str(tag));
    for (target, actual, explicit, expected) in [
        ("en_CN", "en-US", false, true),
        ("zh_CN@calendar=gregorian", "zh-CN", false, true),
        ("en_US@rg=cnzzzz", "en-US", false, true),
        ("zh-Hans-CN", "zh-CN", true, true),
        ("zh", "zh-CN", true, true),
        ("en", "en-US", true, true),
        ("zh-TW", "zh-CN", true, false),
        ("fr-FR", "en-US", true, false),
        ("zh-Hant-HK", "zh-Hans-CN", true, false),
        ("zh_CN", "en-US", false, false),
        ("en-US", "en", true, false),
        ("zh-Hant-CN", "zh-Hans-CN", true, false),
        ("sr-Cyrl-RS", "sr-Latn-RS", true, false),
    ] {
        let matches = mac::native(|| {
            Ok(mac::matches_recognizer_locale(
                &locale(target),
                &locale(actual),
                explicit.then_some(target),
            ))
        })
        .unwrap();
        assert_eq!(
            matches, expected,
            "{target} -> {actual}, explicit={explicit}"
        );
    }
}

#[test]
fn e_w4c_04_focus_visibility_gesture_auth_and_window_label() {
    let (dir, coord) = authenticated();
    let mut window = Window::default();
    let denied = |coord: &DesktopSessionCoordinator, w: &Window, user| {
        FocusedUserGestureToken::admit(coord, w, user)
            .err()
            .unwrap()
            .code
    };
    assert_eq!(
        denied(
            &DesktopSessionCoordinator::new(dir.path().join("empty")),
            &window,
            true
        ),
        "UNAUTHENTICATED"
    );
    assert_eq!(denied(&coord, &window, false), BACKGROUND);
    window.blurred.store(true, Ordering::Release);
    assert_eq!(denied(&coord, &window, true), BACKGROUND);
    window.blurred.store(false, Ordering::Release);
    window.hidden.store(true, Ordering::Release);
    assert_eq!(denied(&coord, &window, true), BACKGROUND);
    window.quick = true;
    assert_eq!(denied(&coord, &window, true), "UNAUTHORIZED_WINDOW_COMMAND");
    revoke(&coord);
    assert_eq!(
        denied(&coord, &Window::default(), true),
        "SESSION_REVOKED_OR_LOCKED"
    );
    assert!(coord.speech.slot().active.is_none());
}

#[test]
fn e_w4c_05_stop_matrix_order_and_late_result_suppression() {
    assert_eq!(LIMIT, Duration::from_secs(60));
    for cause in [
        "stop",
        "timeout",
        "blur",
        "destroy",
        "hidden",
        "revoke",
        "exit",
        "route",
        "engine",
        "stop_then_blur",
        "recognizer_final",
    ] {
        let (_dir, coord) = authenticated();
        let window = Window::default();
        let mut device = Device::new(&coord, &window);
        let mut session = reserve(&coord, &window);
        let Listening { started_at, .. } =
            session.start(&coord, &window, &mut device, None).unwrap()
        else {
            panic!()
        };
        assert!(coord
            .speech
            .reserve(FocusedUserGestureToken::admit(&coord, &window, true).unwrap())
            .is_err());
        coord
            .speech
            .window_event("quick-capture", &WindowEvent::Focused(false));
        coord
            .speech
            .window_event("quick-capture", &WindowEvent::Destroyed);
        assert!(!session.stopped.load(Ordering::Acquire));
        let text = "聲".repeat(4097);
        assert!(session
            .process(
                &coord,
                &window,
                Some(Signal::Transcript(text, false)),
                started_at,
                LIMIT
            )
            .unwrap());
        assert_eq!(window.events.lock().unwrap()[0].text.chars().count(), 4096);
        let mut error = None;
        match cause {
            "stop" => {
                coord.speech.stop(UserNormalCommit);
            }
            "timeout" => {
                let limit = Duration::from_millis(50);
                assert!(!session
                    .process(&coord, &window, None, started_at + limit, limit)
                    .unwrap());
            }
            "recognizer_final" => assert!(!session
                .process(
                    &coord,
                    &window,
                    Some(Signal::Transcript("last".into(), true)),
                    started_at,
                    LIMIT
                )
                .unwrap()),
            "stop_then_blur" | "blur" => {
                if cause == "stop_then_blur" {
                    coord.speech.stop(UserNormalCommit);
                }
                coord
                    .speech
                    .window_event("main", &WindowEvent::Focused(false));
            }
            "destroy" => coord.speech.window_event("main", &WindowEvent::Destroyed),
            "revoke" => revoke(&coord),
            "exit" => coord.handle_app_exit(),
            "hidden" => {
                window.hidden.store(true, Ordering::Release);
                coord.speech.stop(UserNormalCommit);
            }
            "route" | "engine" => {
                device.running = cause != "engine";
                session
                    .tx
                    .send(if cause == "route" {
                        Signal::Failure(INPUT)
                    } else {
                        Signal::Transcript("detached".into(), true)
                    })
                    .unwrap();
                error = Some(session.listen(&coord, &window, &device, LIMIT).unwrap_err());
                assert_eq!(error, Some(INPUT));
            }
            _ => unreachable!(),
        }
        if error.is_none() {
            assert!(session.stopped.load(Ordering::Acquire), "{cause}");
        }
        session.finish(&coord, &window, &mut device, error);
        assert!(session.stopped.load(Ordering::Acquire));
        assert_eq!(coord.speech.slot().state, Idle);
        let _ = session.process(
            &coord,
            &window,
            Some(Signal::Transcript("late".into(), true)),
            started_at,
            LIMIT,
        );
        let events = window.events.lock().unwrap();
        assert_eq!(events.len(), 2, "{cause}");
        let expected = if matches!(cause, "stop" | "timeout" | "recognizer_final") {
            assert_eq!(
                events[1].text,
                if cause == "recognizer_final" {
                    "last".into()
                } else {
                    "聲".repeat(4096)
                }
            );
            ["partial", "remove", "stop", "end", "final", "cancel"]
        } else {
            assert!(events[1].text.is_empty());
            ["partial", "remove", "stop", "end", "cancel", "discarded"]
        };
        assert_eq!(*window.trace.lock().unwrap(), expected, "{cause}");
    }
}

#[test]
fn rejected_revoke_discards_capture_before_auth_mutation() {
    let (_dir, coord) = authenticated();
    let identity = coord.require_authenticated_session().unwrap();
    let window = Window::default();
    let mut device = Device::new(&coord, &window);
    let mut session = reserve(&coord, &window);
    session.start(&coord, &window, &mut device, None).unwrap();
    session.latest = "uncommitted".into();
    let error = coord
        .execute_native_revoke(&NativeAuthSheetRequest {
            issuer_fingerprint: identity.0.clone(),
            mode: Some("revoke".into()),
            tenant_id: None,
            actor_id: None,
            target_control_epoch: Some(0),
            reason_code: None,
        })
        .unwrap_err();
    assert_eq!(error.code, "INVALID_TARGET_CONTROL_EPOCH");
    assert!(session.stopped.load(Ordering::Acquire));
    assert_eq!(
        coord.speech.slot().state,
        Stopping {
            session_id: session.id
        }
    );
    session.listen(&coord, &window, &device, LIMIT).unwrap();
    session.finish(&coord, &window, &mut device, None);
    assert_eq!(coord.speech.slot().state, Idle);
    assert_eq!(coord.require_authenticated_session().unwrap(), identity);
    assert_eq!(
        *window.trace.lock().unwrap(),
        ["remove", "stop", "end", "cancel", "discarded"]
    );
    assert!(window.events.lock().unwrap()[0].text.is_empty());
}

#[test]
fn e_w4c_05_concurrent_callback_and_force_stop_do_not_hold_locks() {
    let (_dir, coord) = authenticated();
    let window = Window::default();
    let mut device = Device::new(&coord, &window);
    let session = reserve(&coord, &window);
    session.start(&coord, &window, &mut device, None).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let gate = barrier.clone();
    let stop = session.stopped.clone();
    let tap = std::thread::spawn(move || {
        assert!(!stop.load(Ordering::Acquire));
        gate.wait();
        gate.wait();
        assert!(stop.load(Ordering::Acquire));
    });
    barrier.wait();
    coord.speech.emergency_stop();
    session.finish(&coord, &window, &mut device, None);
    barrier.wait();
    tap.join().unwrap();
}

#[test]
fn e_w4c_06_permission_barrier_requires_live_focus_and_generation() {
    for cause in ["blur", "revoke", "hidden", "generation"] {
        let (_dir, coord) = authenticated();
        let window = Window::default();
        let session = reserve(&coord, &window);
        let mut device = Device::new(&coord, &window);
        device
            .permissions
            .set([Permission::Granted, Permission::Unknown]);
        let gate = Arc::new(Barrier::new(2));
        device.barrier = Some(gate.clone());
        std::thread::scope(|scope| {
            scope.spawn(|| {
                gate.wait();
                match cause {
                    "blur" => coord
                        .speech
                        .window_event("main", &WindowEvent::Focused(false)),
                    "hidden" => window.hidden.store(true, Ordering::Release),
                    "revoke" => revoke(&coord),
                    "generation" => coord.session.lock().unwrap().session_generation += 1,
                    _ => unreachable!(),
                }
                gate.wait();
            });
            let err = session
                .start(&coord, &window, &mut device, None)
                .unwrap_err();
            assert_eq!(err, BACKGROUND);
            assert_eq!(
                session.finish(&coord, &window, &mut device, Some(err)),
                Idle
            );
        });
        assert_eq!(device.starts, 0);
        assert_eq!(coord.speech.slot().state, Idle);
    }
}

#[test]
fn e_w4c_09_invalid_hardware_and_native_exception_never_abort() {
    let (_dir, coord) = authenticated();
    let window = Window::default();
    let mut device = Device::new(&coord, &window);
    for (rate, channels) in [
        (0., 1),
        (48000., 0),
        (f64::NAN, 1),
        (f64::INFINITY, 1),
        (-1., 1),
    ] {
        device.rate = rate;
        device.channels = channels;
        reject(&mut device, None, INPUT);
    }
    assert_eq!(device.starts, 0);
    #[cfg(target_os = "macos")]
    {
        device.rate = 48000.;
        device.throw = true;
        reject(&mut device, None, EXCEPTION);
        assert_eq!(device.starts, 1);
    }
}
