use super::*;
use crate::ipc_gateway::base64_encode;
use semver::Version;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use tempfile::TempDir;

    fn crc32_ieee(bytes: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &b in bytes {
            crc ^= b as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    struct RawZipEntrySpec {
        name: String,
        method: u16,
        compressed: Vec<u8>,
        declared_uncomp_size: u32,
        crc32: u32,
        unix_mode: u16,
        lfh_uncomp_override: Option<u32>,
    }

    fn build_raw_zip(entries: &[RawZipEntrySpec]) -> Vec<u8> {
        let mut buf = Vec::new();
        let mut cd = Vec::new();

        for e in entries {
            let local_offset = buf.len() as u32;
            let name_bytes = e.name.as_bytes();
            let comp_len = e.compressed.len() as u32;
            let lfh_uncomp = e.lfh_uncomp_override.unwrap_or(e.declared_uncomp_size);

            // Local File Header (30 bytes + name)
            buf.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            buf.extend_from_slice(&20u16.to_le_bytes()); // version needed
            buf.extend_from_slice(&0u16.to_le_bytes()); // flags
            buf.extend_from_slice(&e.method.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes()); // mod time
            buf.extend_from_slice(&0u16.to_le_bytes()); // mod date
            buf.extend_from_slice(&e.crc32.to_le_bytes());
            buf.extend_from_slice(&comp_len.to_le_bytes());
            buf.extend_from_slice(&lfh_uncomp.to_le_bytes());
            buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes()); // extra len
            buf.extend_from_slice(name_bytes);
            buf.extend_from_slice(&e.compressed);

            // Central Directory Header (46 bytes + name)
            let external_attrs = (e.unix_mode as u32) << 16;
            cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            cd.extend_from_slice(&((3u16 << 8) | 20u16).to_le_bytes()); // Unix + v2.0
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&e.method.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&e.crc32.to_le_bytes());
            cd.extend_from_slice(&comp_len.to_le_bytes());
            cd.extend_from_slice(&e.declared_uncomp_size.to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&external_attrs.to_le_bytes());
            cd.extend_from_slice(&local_offset.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }

        let cd_offset = buf.len() as u32;
        let cd_size = cd.len() as u32;
        buf.extend_from_slice(&cd);

        // EOCD (22 bytes)
        buf.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        buf.extend_from_slice(&cd_size.to_le_bytes());
        buf.extend_from_slice(&cd_offset.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf
    }

    #[cfg(target_os = "macos")]
    fn sign_manifest_for_test(
        kp: &crate::updater::macos_security::native::TestEcdsaP256KeyPair,
        mut manifest: SignedUpdateManifest,
        policy: &UrlValidationPolicy,
    ) -> SignedUpdateManifest {
        // Exact Plan v2 (`adef61ea:L39`) 10-line injective canonical string (`PR-B-P1-02`)
        let canonical = format!(
            "{header}\nbundle_id={bundle_id}\narch={arch}\nchannel={channel}\nversion={version}\npub_date={pub_date}\nmin_os_version={min_os_version}\nartifact_url={artifact_url}\nartifact_sha256={artifact_sha256}\nartifact_size_bytes={artifact_size_bytes}\n",
            header = UPDATER_CANONICAL_HEADER,
            bundle_id = manifest.bundle_id,
            arch = manifest.arch,
            channel = manifest.channel,
            version = manifest.version,
            pub_date = manifest.pub_date,
            min_os_version = manifest.min_os_version,
            artifact_url = manifest.artifact_url,
            artifact_sha256 = manifest.artifact_sha256,
            artifact_size_bytes = manifest.artifact_size_bytes,
        );
        let sig_der = kp.sign_der(canonical.as_bytes());
        manifest.signature_b64 = base64_encode(&sig_der);
        let _ = policy;
        manifest
    }

    #[cfg(target_os = "macos")]
    fn build_valid_signed_app_zip(version: &str) -> (Vec<u8>, String) {
        let tmp = TempDir::new().expect("tempdir");
        let app_dir = tmp.path().join("OpcOrbit Desktop.app");
        let macos_dir = app_dir.join("Contents").join("MacOS");
        fs::create_dir_all(&macos_dir).expect("create MacOS dir");

        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>opcorbit-desktop</string>
  <key>CFBundleIdentifier</key>
  <string>{}</string>
  <key>CFBundleShortVersionString</key>
  <string>{}</string>
  <key>CFBundleVersion</key>
  <string>{}</string>
</dict>
</plist>
"#,
            UPDATER_BUNDLE_ID, version, version
        );
        fs::write(app_dir.join("Contents").join("Info.plist"), plist).expect("write Info.plist");

        // Copy tiny real Mach-O binary (`/usr/bin/true`) so real `codesign` signs & verifies cleanly!
        let bin_path = macos_dir.join("opcorbit-desktop");
        fs::copy("/usr/bin/true", &bin_path).expect("copy /usr/bin/true");

        let sign_out = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-"])
            .arg(&app_dir)
            .output()
            .expect("run codesign");
        assert!(
            sign_out.status.success(),
            "ad-hoc codesign failed: {}",
            String::from_utf8_lossy(&sign_out.stderr)
        );

        let zip_path = tmp.path().join("release.zip");
        let zip_out = Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--keepParent", "--norsrc"])
            .arg(&app_dir)
            .arg(&zip_path)
            .output()
            .expect("ditto zip");
        assert!(zip_out.status.success(), "ditto zip failed");

        let zip_bytes = fs::read(&zip_path).expect("read zip");
        let sha = hex::encode(Sha256::digest(&zip_bytes));
        (zip_bytes, sha)
    }

    fn spawn_one_shot_http_server(
        responses: Vec<Vec<u8>>,
    ) -> (u16, Arc<AtomicUsize>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let handle = thread::spawn(move || {
            for resp in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                hits_clone.fetch_add(1, Ordering::SeqCst);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req_buf = [0u8; 2048];
                let _ = stream.read(&mut req_buf);
                let _ = stream.write_all(&resp);
                let _ = stream.flush();
                let _ = stream.shutdown(Shutdown::Write);
            }
        });
        (port, hits, handle)
    }

    use std::time::Duration;

    // ------------------------------------------------------------------------
    // E-W4B-01: Unconfigured Fail-Closed Default-Off (`4+2` Rule #1)
    // ------------------------------------------------------------------------
    #[test]
    fn test_e_w4b_01_unconfigured_fail_closed_default_off() {
        let tmp = TempDir::new().unwrap();
        let sibling_user_dir = tmp.path().join("staging-client");
        fs::create_dir_all(&sibling_user_dir).unwrap();
        fs::write(sibling_user_dir.join("work.txt"), "keep").unwrap();

        let mgr = UpdaterManager::from_compile_time_env();
        assert!(!mgr.is_configured());
        // PR-B-P0-01: Unconfigured sweep/status/check MUST perform ZERO filesystem deletion or workspace creation!
        assert_eq!(mgr.sweep_stale_staging_if_idle(tmp.path()), 0);
        assert!(sibling_user_dir.join("work.txt").exists());
        assert!(!tmp.path().join(UPDATER_WORKSPACE_DIR_NAME).exists());

        let status = mgr.get_status(1).expect("get_status unconfigured");
        assert!(!status.configured);
        assert_eq!(status.state, UpdaterStateKind::NotConfigured);
        assert!(!status.update_available);
        assert_eq!(
            status.reason_code.as_deref(),
            Some("UPDATER_NOT_CONFIGURED")
        );
        assert!(status.message.contains("未配置发布公钥"));

        let checked = mgr
            .check_for_updates(1, Some(tmp.path()), || Ok(()))
            .expect("check unconfigured");
        assert!(!checked.configured);
        assert!(!checked.update_available);
        assert_eq!(
            checked.reason_code.as_deref(),
            Some("UPDATER_NOT_CONFIGURED")
        );
        assert!(sibling_user_dir.join("work.txt").exists());
        assert!(!tmp.path().join(UPDATER_WORKSPACE_DIR_NAME).exists());

        let err = mgr
            .confirm_install_and_relaunch(
                1,
                "upd_tok_fake",
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(|| unreachable!()),
                    confirm_os_dialog: Box::new(|_| unreachable!()),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                },
            )
            .unwrap_err();
        assert_eq!(err.code, "UPDATER_NOT_CONFIGURED");
    }

    // PR-B-P1-02: Independent fixed wire-format byte vector & SHA-256 lock matching Plan v2 (`adef61ea:L39`)
    #[cfg(target_os = "macos")]
    #[test]
    fn test_pr_b_p1_02_canonical_payload_fixed_plan_v2_wire_vector_interop() {
        const EXPECTED_PLAN_V2_WIRE: &str = concat!(
            "OPCORBIT-DESKTOP-UPDATE-V1\n",
            "bundle_id=com.opcorbit.harness.desktop\n",
            "arch=aarch64\n",
            "channel=stable\n",
            "version=0.2.0\n",
            "pub_date=2027-01-01T12:00:00Z\n",
            "min_os_version=13.0\n",
            "artifact_url=https://updates.opcorbit.ai/releases/v0.2.0/OpcOrbit.zip\n",
            "artifact_sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
            "artifact_size_bytes=1024\n"
        );
        const EXPECTED_WIRE_SHA256: &str =
            "3da2cc6b4bab31a7b15cf063bb2c82cec13077f35dd73f6b6095327c86f6d69f";

        assert_eq!(EXPECTED_PLAN_V2_WIRE.len(), 334);
        assert_eq!(
            hex::encode(Sha256::digest(EXPECTED_PLAN_V2_WIRE.as_bytes())),
            EXPECTED_WIRE_SHA256
        );

        // Sign the independent publisher wire vector directly (NOT via production formatter!)
        let kp = crate::updater::macos_security::native::TestEcdsaP256KeyPair::generate();
        let publisher_sig = kp.sign_der(EXPECTED_PLAN_V2_WIRE.as_bytes());
        let manifest = SignedUpdateManifest {
            channel: "stable".to_string(),
            version: "0.2.0".to_string(),
            pub_date: "2027-01-01T12:00:00Z".to_string(),
            min_os_version: "13.0".to_string(),
            bundle_id: UPDATER_BUNDLE_ID.to_string(),
            arch: "aarch64".to_string(),
            artifact_url: "https://updates.opcorbit.ai/releases/v0.2.0/OpcOrbit.zip".to_string(),
            artifact_sha256: "a".repeat(64),
            artifact_size_bytes: 1024,
            signature_alg: UPDATER_SIGNATURE_ALG.to_string(),
            signature_b64: base64_encode(&publisher_sig),
            release_notes: None,
        };
        let policy = UrlValidationPolicy::ReleaseStrict {
            allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
        };
        let (canonical, _, _, sig_der) =
            build_canonical_manifest_payload(&manifest, &policy, "aarch64")
                .expect("client parses publisher manifest");
        assert_eq!(canonical, EXPECTED_PLAN_V2_WIRE);
        assert_eq!(
            hex::encode(Sha256::digest(canonical.as_bytes())),
            EXPECTED_WIRE_SHA256
        );
        verify_ecdsa_p256_signature(&kp.pubkey_x963, canonical.as_bytes(), &sig_der)
            .expect("client MUST verify signature created by independent Plan v2 publisher");
    }

    // ------------------------------------------------------------------------
    // E-W4B-02: Real OS Security.framework ECDSA P-256 + Injective Payload
    // ------------------------------------------------------------------------
    #[cfg(target_os = "macos")]
    #[test]
    fn test_e_w4b_02_real_ecdsa_p256_injective_payload_arch_bundle_and_der() {
        let kp = crate::updater::macos_security::native::TestEcdsaP256KeyPair::generate();
        let policy = UrlValidationPolicy::ReleaseStrict {
            allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
        };
        let valid = sign_manifest_for_test(
            &kp,
            SignedUpdateManifest {
                channel: "stable".to_string(),
                version: "0.2.0".to_string(),
                pub_date: "2027-01-01T12:00:00Z".to_string(),
                min_os_version: "13.0".to_string(),
                bundle_id: UPDATER_BUNDLE_ID.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                artifact_url: "https://updates.opcorbit.ai/releases/v0.2.0/OpcOrbit.zip".to_string(),
                artifact_sha256: "a".repeat(64),
                artifact_size_bytes: 1024,
                signature_alg: UPDATER_SIGNATURE_ALG.to_string(),
                signature_b64: String::new(),
                release_notes: Some("Verified update".to_string()),
            },
            &policy,
        );

        // 1. Valid signature MUST pass real OS Security.framework verification!
        let (canonical, ver, _min_os, sig_der) =
            build_canonical_manifest_payload(&valid, &policy, std::env::consts::ARCH)
                .expect("valid manifest builds canonical");
        assert_eq!(ver, Version::new(0, 2, 0));
        verify_ecdsa_p256_signature(&kp.pubkey_x963, canonical.as_bytes(), &sig_der)
            .expect("real OS ECDSA P-256 verification must pass");

        // 2. Tamper 1 bit in signature_b64 -> UPDATE_SIGNATURE_INVALID
        let mut tampered_sig = sig_der.clone();
        let last = tampered_sig.len() - 1;
        tampered_sig[last] ^= 0x01;
        assert_eq!(
            verify_ecdsa_p256_signature(&kp.pubkey_x963, canonical.as_bytes(), &tampered_sig)
                .unwrap_err()
                .code,
            "UPDATE_SIGNATURE_INVALID"
        );

        // 3. Tamper 1 bit in any signed field -> UPDATE_SIGNATURE_INVALID
        let mut tampered_field = valid.clone();
        tampered_field.artifact_size_bytes = 1025;
        let (tampered_canonical, _, _, sig2) =
            build_canonical_manifest_payload(&tampered_field, &policy, std::env::consts::ARCH)
                .expect("builds canonical");
        assert_eq!(
            verify_ecdsa_p256_signature(&kp.pubkey_x963, tampered_canonical.as_bytes(), &sig2)
                .unwrap_err()
                .code,
            "UPDATE_SIGNATURE_INVALID"
        );

        // 4. Newline injection into channel -> rejected BEFORE canonical payload!
        let mut injected = valid.clone();
        injected.channel = "stable\nversion=9.9.9".to_string();
        assert_eq!(
            build_canonical_manifest_payload(&injected, &policy, std::env::consts::ARCH)
                .unwrap_err()
                .code,
            "UPDATE_MANIFEST_INVALID"
        );

        // 5. Cross-arch mismatch -> UPDATE_ARCH_MISMATCH
        let wrong_arch = if std::env::consts::ARCH == "aarch64" {
            "x86_64"
        } else {
            "aarch64"
        };
        let mut bad_arch = valid.clone();
        bad_arch.arch = wrong_arch.to_string();
        assert_eq!(
            build_canonical_manifest_payload(&bad_arch, &policy, std::env::consts::ARCH)
                .unwrap_err()
                .code,
            "UPDATE_ARCH_MISMATCH"
        );

        // 6. Wrong bundle_id -> UPDATE_MANIFEST_INVALID
        let mut bad_bundle = valid.clone();
        bad_bundle.bundle_id = "com.evil.spoof".to_string();
        assert_eq!(
            build_canonical_manifest_payload(&bad_bundle, &policy, std::env::consts::ARCH)
                .unwrap_err()
                .code,
            "UPDATE_MANIFEST_INVALID"
        );

        // 7. Wrong signature_alg -> UPDATE_MANIFEST_INVALID
        let mut bad_alg = valid.clone();
        bad_alg.signature_alg = "ed25519".to_string();
        assert_eq!(
            build_canonical_manifest_payload(&bad_alg, &policy, std::env::consts::ARCH)
                .unwrap_err()
                .code,
            "UPDATE_MANIFEST_INVALID"
        );

        // 8. Raw 64-byte non-DER signature -> UPDATE_SIGNATURE_INVALID
        let mut raw64 = valid.clone();
        raw64.signature_b64 = base64_encode(&[0x42u8; 64]);
        assert_eq!(
            build_canonical_manifest_payload(&raw64, &policy, std::env::consts::ARCH)
                .unwrap_err()
                .code,
            "UPDATE_SIGNATURE_INVALID"
        );
    }

    // ------------------------------------------------------------------------
    // E-W4B-03: Streaming NSURLSessionDataDelegate SHA-256 mismatch & mid-stream byte cap
    // ------------------------------------------------------------------------
    #[cfg(target_os = "macos")]
    #[test]
    fn test_e_w4b_03_streaming_sha256_mismatch_and_chunked_midstream_abort() {
        let kp = crate::updater::macos_security::native::TestEcdsaP256KeyPair::generate();
        let tmp = TempDir::new().expect("tempdir");
        let current_app = tmp.path().join("OpcOrbit Desktop.app");
        fs::create_dir_all(current_app.join("Contents").join("MacOS")).unwrap();
        fs::write(current_app.join("Contents").join("marker.txt"), "v0.1.0-intact").unwrap();

        // Part A: 1-byte tampered artifact served over real loopback NSURLSessionDataDelegate
        let good_payload = b"REAL-SIGNED-ZIP-BYTES-0123456789";
        let good_sha = hex::encode(Sha256::digest(good_payload));
        let mut tampered_payload = good_payload.to_vec();
        tampered_payload[0] ^= 0xFF;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let policy = UrlValidationPolicy::TestLoopbackHttpOnly {
            allowed_ports: vec![port],
        };
        let manifest_url = format!("http://127.0.0.1:{}/manifest.json", port);
        let artifact_url = format!("http://127.0.0.1:{}/update.zip", port);
        let signed_manifest = sign_manifest_for_test(
            &kp,
            SignedUpdateManifest {
                channel: "stable".to_string(),
                version: "0.2.0".to_string(),
                pub_date: "2027-01-01T12:00:00Z".to_string(),
                min_os_version: "13.0".to_string(),
                bundle_id: UPDATER_BUNDLE_ID.to_string(),
                arch: "universal".to_string(),
                artifact_url: artifact_url.clone(),
                artifact_sha256: good_sha,
                artifact_size_bytes: good_payload.len() as u64,
                signature_alg: UPDATER_SIGNATURE_ALG.to_string(),
                signature_b64: String::new(),
                release_notes: None,
            },
            &policy,
        );
        let manifest_json = serde_json::to_vec(&signed_manifest).unwrap();
        let manifest_http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            manifest_json.len()
        );
        let mut resp1 = manifest_http.into_bytes();
        resp1.extend_from_slice(&manifest_json);

        let art_http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            tampered_payload.len()
        );
        let mut resp2 = art_http.into_bytes();
        resp2.extend_from_slice(&tampered_payload);

        let server = thread::spawn(move || {
            for resp in [resp1, resp2] {
                if let Ok((mut s, _)) = listener.accept() {
                    let mut req = [0u8; 2048];
                    let _ = s.read(&mut req);
                    let _ = s.write_all(&resp);
                    let _ = s.flush();
                    let _ = s.shutdown(Shutdown::Write);
                }
            }
        });

        let mgr = UpdaterManager::for_test(
            UpdaterProvisioning::for_test(PinnedUpdateConfig {
                pubkey_uncompressed_x963: kp.pubkey_x963,
                manifest_url,
                allowed_hosts: vec![],
                require_team_id: None,
            }),
            default_updater_transport(),
            Some(policy.clone()),
            "0.1.0",
            std::env::consts::ARCH,
            Some(OsVersionTriplet {
                major: 15,
                minor: 0,
                patch: 0,
            }),
        );

        let checked = mgr.check_for_updates(7, None, || Ok(())).expect("check passes");
        let token = checked.pending_update.unwrap().pending_token;
        let current_app_clone = current_app.clone();
        let err = mgr
            .confirm_install_and_relaunch(
                7,
                &token,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(current_app_clone.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(true)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                },
            )
            .unwrap_err();
        let _ = server.join();
        assert_eq!(err.code, "UPDATE_SHA256_MISMATCH");
        // PR-B-S2-01: After install failure, GetStatus MUST reset to Idle (NOT stuck at Installing)!
        let after_fail = mgr.get_status(7).expect("get_status after fail");
        assert_eq!(after_fail.state, UpdaterStateKind::Idle);
        assert!(!after_fail.update_available);
        assert!(after_fail.pending_update.is_none());
        // Existing .app untouched & StagingGuard left 0 stage-* subdirs inside workspace!
        assert_eq!(
            fs::read_to_string(current_app.join("Contents").join("marker.txt")).unwrap(),
            "v0.1.0-intact"
        );
        let ws_dir = tmp.path().join(UPDATER_WORKSPACE_DIR_NAME);
        let leftover_staging = fs::read_dir(&ws_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(UPDATER_STAGE_SUBDIR_PREFIX))
            .count();
        assert_eq!(leftover_staging, 0, "StagingGuard must leave 0 stage-* dirs");

        // Part B: Chunked (no Content-Length) stream exceeding max_bytes aborts mid-stream!
        let chunk_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let chunk_port = chunk_listener.local_addr().unwrap().port();
        let chunk_policy = UrlValidationPolicy::TestLoopbackHttpOnly {
            allowed_ports: vec![chunk_port],
        };
        let chunks_sent = Arc::new(AtomicUsize::new(0));
        let chunks_sent_clone = Arc::clone(&chunks_sent);
        let chunk_server = thread::spawn(move || {
            if let Ok((mut s, _)) = chunk_listener.accept() {
                let mut req = [0u8; 2048];
                let _ = s.read(&mut req);
                let _ = s.write_all(
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                );
                let block = vec![b'X'; 4096];
                let hdr = format!("{:x}\r\n", block.len());
                for _ in 0..100 {
                    if s.write_all(hdr.as_bytes()).is_err()
                        || s.write_all(&block).is_err()
                        || s.write_all(b"\r\n").is_err()
                        || s.flush().is_err()
                    {
                        break;
                    }
                    chunks_sent_clone.fetch_add(1, Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(5));
                }
                let _ = s.write_all(b"0\r\n\r\n");
            }
        });

        let staged_file = tmp.path().join("chunked.bin");
        let transport = default_updater_transport();
        let dl_err = transport
            .stream_artifact_to_file(
                &format!("http://127.0.0.1:{}/bomb.zip", chunk_port),
                &staged_file,
                &chunk_policy,
                8192, // cap at 8 KiB while server attempts 400 KiB!
            )
            .unwrap_err();
        let _ = chunk_server.join();
        assert_eq!(dl_err.code, "UPDATE_ARTIFACT_TOO_LARGE");
        assert!(
            fs::metadata(&staged_file).unwrap().len() <= 8192,
            "Mid-stream cancel must stop writing once byte cap exceeded"
        );
        assert!(
            chunks_sent.load(Ordering::SeqCst) < 100,
            "Server stream should be cancelled well before completing 100 chunks"
        );
    }

    // ------------------------------------------------------------------------
    // E-W4B-04: URL Allowlist, Anti-HTTP Downgrade, Anti-Redirect Escape & Anti-SSRF
    // ------------------------------------------------------------------------
    #[cfg(target_os = "macos")]
    #[test]
    fn test_e_w4b_04_url_allowlist_anti_ssrf_and_redirect_cancel() {
        for bad_url in [
            "http://updates.opcorbit.ai/manifest.json",
            "https://evil.example.com/manifest.json",
            "https://127.0.0.1/manifest.json",
            "https://169.254.169.254/latest/meta-data",
            "https://192.168.1.1/manifest.json",
            "https://[::1]/manifest.json",
            "https://localhost/manifest.json",
            "https://updates.local/manifest.json",
            "https://updates.internal/manifest.json",
            "https://user:pass@updates.opcorbit.ai/manifest.json",
            "https://updates.opcorbit.ai:8443/manifest.json",
            "https://updates.opcorbit.ai./manifest.json",
            "file:///etc/passwd",
        ] {
            assert_eq!(
                validate_release_update_url(bad_url, ALLOWED_UPDATE_HOSTS)
                    .unwrap_err()
                    .code,
                "UPDATE_URL_NOT_ALLOWLISTED",
                "URL '{}' must be hard-rejected",
                bad_url
            );
        }
        assert!(validate_release_update_url(
            "https://updates.opcorbit.ai/v0.2.0/manifest.json",
            ALLOWED_UPDATE_HOSTS
        )
        .is_ok());

        // Real NSURLSessionDataDelegate 302 redirect to disallowed port -> UPDATE_REDIRECT_REJECTED (NOT 302 body!)
        let (port, _hits, srv) = spawn_one_shot_http_server(vec![
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/evil.zip\r\nContent-Length: 14\r\nConnection: close\r\n\r\nEVIL-302-BODY!".to_vec(),
        ]);
        let tmp = TempDir::new().unwrap();
        let dest = tmp.path().join("redir.zip");
        let policy = UrlValidationPolicy::TestLoopbackHttpOnly {
            allowed_ports: vec![port],
        };
        let transport = default_updater_transport();
        let err = transport
            .stream_artifact_to_file(
                &format!("http://127.0.0.1:{}/start", port),
                &dest,
                &policy,
                65_536,
            )
            .unwrap_err();
        let _ = srv.join();
        assert_eq!(err.code, "UPDATE_REDIRECT_REJECTED");
        assert_eq!(fs::metadata(&dest).unwrap().len(), 0);

        // 4-hop redirect loop (> MAX_HTTP_REDIRECTS = 3) -> UPDATE_REDIRECT_REJECTED!
        let loop_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let loop_port = loop_listener.local_addr().unwrap().port();
        loop_listener.set_nonblocking(true).unwrap();
        let loop_policy = UrlValidationPolicy::TestLoopbackHttpOnly {
            allowed_ports: vec![loop_port],
        };
        let loop_stop = Arc::new(AtomicBool::new(false));
        let loop_stop_c = Arc::clone(&loop_stop);
        let loop_srv = thread::spawn(move || {
            let mut hop = 0usize;
            while !loop_stop_c.load(Ordering::SeqCst) && hop < 8 {
                match loop_listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_nonblocking(false);
                        let _ = s.set_read_timeout(Some(Duration::from_secs(1)));
                        let mut req = [0u8; 1024];
                        let _ = s.read(&mut req);
                        hop += 1;
                        let resp = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/hop{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            loop_port, hop
                        );
                        let _ = s.write_all(resp.as_bytes());
                        let _ = s.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        let dest2 = tmp.path().join("loop.zip");
        let err2 = transport
            .stream_artifact_to_file(
                &format!("http://127.0.0.1:{}/hop0", loop_port),
                &dest2,
                &loop_policy,
                65_536,
            )
            .unwrap_err();
        loop_stop.store(true, Ordering::SeqCst);
        let _ = loop_srv.join();
        assert_eq!(err2.code, "UPDATE_REDIRECT_REJECTED");
        assert_eq!(fs::metadata(&dest2).unwrap().len(), 0);
    }

    // ------------------------------------------------------------------------
    // E-W4B-05: Strict SemVer Anti-Downgrade & min_os_version Guard
    // ------------------------------------------------------------------------
    #[test]
    fn test_e_w4b_05_semver_anti_downgrade_and_min_os_version() {
        let host_os = OsVersionTriplet {
            major: 15,
            minor: 2,
            patch: 0,
        };
        // Equal -> UpToDate
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.1.0").unwrap(),
                OsVersionTriplet {
                    major: 13,
                    minor: 0,
                    patch: 0
                },
                host_os
            )
            .unwrap(),
            VersionCompareDecision::UpToDate
        );
        // Lower patch/minor -> UPDATE_DOWNGRADE_REJECTED
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.0.9").unwrap(),
                OsVersionTriplet {
                    major: 13,
                    minor: 0,
                    patch: 0
                },
                host_os
            )
            .unwrap_err()
            .code,
            "UPDATE_DOWNGRADE_REJECTED"
        );
        // Pre-release of same version -> strictly lower in SemVer 2.0.0 -> UPDATE_DOWNGRADE_REJECTED
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.1.0-alpha.1").unwrap(),
                OsVersionTriplet {
                    major: 13,
                    minor: 0,
                    patch: 0
                },
                host_os
            )
            .unwrap_err()
            .code,
            "UPDATE_DOWNGRADE_REJECTED"
        );
        // Higher min_os_version -> UPDATE_OS_VERSION_UNSUPPORTED
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.2.0").unwrap(),
                parse_os_version_triplet("99.0").unwrap(),
                host_os
            )
            .unwrap_err()
            .code,
            "UPDATE_OS_VERSION_UNSUPPORTED"
        );
        // Higher version & supported OS -> UpgradeAvailable
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.2.0").unwrap(),
                parse_os_version_triplet("13.0").unwrap(),
                host_os
            )
            .unwrap(),
            VersionCompareDecision::UpgradeAvailable
        );
        // PR-B-P1-05: SemVer 2.0.0 build metadata MUST NOT affect precedence (cmp_precedence)
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.1.0+build.2").unwrap(),
                parse_os_version_triplet("13.0").unwrap(),
                host_os
            )
            .unwrap(),
            VersionCompareDecision::UpToDate
        );
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0+build.1",
                &Version::parse("0.1.0+build.2").unwrap(),
                parse_os_version_triplet("13.0").unwrap(),
                host_os
            )
            .unwrap(),
            VersionCompareDecision::UpToDate
        );
        assert_eq!(
            evaluate_version_and_os_gates(
                "0.1.0",
                &Version::parse("0.1.1+build.1").unwrap(),
                parse_os_version_triplet("13.0").unwrap(),
                host_os
            )
            .unwrap(),
            VersionCompareDecision::UpgradeAvailable
        );
    }

    // ------------------------------------------------------------------------
    // E-W4B-06: Single-Flight, Token Lifecycle, User Cancel & Pre-Rename Revoke (G-S2-06)
    // ------------------------------------------------------------------------
    #[cfg(target_os = "macos")]
    #[test]
    fn test_e_w4b_06_no_silent_install_single_flight_cancel_and_pre_rename_revoke() {
        let kp = crate::updater::macos_security::native::TestEcdsaP256KeyPair::generate();
        let (zip_bytes, zip_sha) = build_valid_signed_app_zip("0.2.0");

        let manifest = sign_manifest_for_test(
            &kp,
            SignedUpdateManifest {
                channel: "stable".to_string(),
                version: "0.2.0".to_string(),
                pub_date: "2027-01-01T12:00:00Z".to_string(),
                min_os_version: "13.0".to_string(),
                bundle_id: UPDATER_BUNDLE_ID.to_string(),
                arch: "universal".to_string(),
                artifact_url: "https://updates.opcorbit.ai/v0.2.0.zip".to_string(),
                artifact_sha256: zip_sha.clone(),
                artifact_size_bytes: zip_bytes.len() as u64,
                signature_alg: UPDATER_SIGNATURE_ALG.to_string(),
                signature_b64: String::new(),
                release_notes: Some("Release 0.2.0".to_string()),
            },
            &UrlValidationPolicy::ReleaseStrict {
                allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
            },
        );
        let manifest_bytes = serde_json::to_vec(&manifest).unwrap();

        struct MockDeliverTransport {
            manifest_bytes: Vec<u8>,
            zip_bytes: Vec<u8>,
            download_calls: AtomicUsize,
            on_after_download: Mutex<Option<Box<dyn Fn() + Send>>>,
        }
        impl UpdaterTransport for MockDeliverTransport {
            fn fetch_manifest_bytes(
                &self,
                _url: &str,
                _policy: &UrlValidationPolicy,
                _max_bytes: u64,
            ) -> Result<Vec<u8>, SecurityError> {
                Ok(self.manifest_bytes.clone())
            }
            fn stream_artifact_to_file(
                &self,
                _url: &str,
                dest_file: &Path,
                _policy: &UrlValidationPolicy,
                _max_bytes: u64,
            ) -> Result<StreamDownloadReceipt, SecurityError> {
                self.download_calls.fetch_add(1, Ordering::SeqCst);
                fs::write(dest_file, &self.zip_bytes).unwrap();
                if let Some(cb) = self.on_after_download.lock().unwrap().as_ref() {
                    cb();
                }
                Ok(StreamDownloadReceipt {
                    bytes_written: self.zip_bytes.len() as u64,
                    sha256_hex: hex::encode(Sha256::digest(&self.zip_bytes)),
                    redirects_followed: 0,
                })
            }
        }

        let transport = Arc::new(MockDeliverTransport {
            manifest_bytes,
            zip_bytes,
            download_calls: AtomicUsize::new(0),
            on_after_download: Mutex::new(None),
        });
        let mgr = Arc::new(UpdaterManager::for_test(
            UpdaterProvisioning::for_test(PinnedUpdateConfig {
                pubkey_uncompressed_x963: kp.pubkey_x963,
                manifest_url: "https://updates.opcorbit.ai/manifest.json".to_string(),
                allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
                require_team_id: None,
            }),
            transport.clone(),
            None,
            "0.1.0",
            std::env::consts::ARCH,
            Some(OsVersionTriplet {
                major: 15,
                minor: 0,
                patch: 0,
            }),
        ));

        let tmp = TempDir::new().unwrap();
        let current_app = tmp.path().join("OpcOrbit Desktop.app");
        fs::create_dir_all(current_app.join("Contents").join("MacOS")).unwrap();
        fs::write(current_app.join("Contents").join("marker.txt"), "v0.1.0").unwrap();

        let checked = mgr.check_for_updates(3, None, || Ok(())).unwrap();
        let token = checked.pending_update.unwrap().pending_token;

        // 1. Forged token -> UPDATE_TOKEN_INVALID
        let cur1 = current_app.clone();
        assert_eq!(
            mgr.confirm_install_and_relaunch(
                3,
                "upd_tok_forged",
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(cur1.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(true)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                }
            )
            .unwrap_err()
            .code,
            "UPDATE_TOKEN_INVALID"
        );

        // 2. OS dialog Cancel -> UPDATE_USER_CANCELLED, 0 downloads, token RESTORED!
        let cur2 = current_app.clone();
        assert_eq!(
            mgr.confirm_install_and_relaunch(
                3,
                &token,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(cur2.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(false)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                }
            )
            .unwrap_err()
            .code,
            "UPDATE_USER_CANCELLED"
        );
        assert_eq!(transport.download_calls.load(Ordering::SeqCst), 0);

        // 3. Concurrent double ConfirmInstallAndRelaunch -> second returns UPDATE_ALREADY_IN_PROGRESS
        //    AND revocation during OS dialog -> SESSION_REVOKED_OR_LOCKED with 0 downloads!
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let revoked_in_dialog = Arc::new(AtomicBool::new(false));
        let revoked_clone = Arc::clone(&revoked_in_dialog);
        let mgr_t1 = Arc::clone(&mgr);
        let cur3 = current_app.clone();
        let tok_t1 = token.clone();
        let t1 = thread::spawn(move || {
            mgr_t1.confirm_install_and_relaunch(
                3,
                &tok_t1,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(cur3.clone())),
                    confirm_os_dialog: Box::new(move |_| {
                        let _ = entered_tx.send(());
                        let _ = release_rx.recv();
                        Ok(true)
                    }),
                    verify_session_active: Box::new(move || {
                        if revoked_clone.load(Ordering::SeqCst) {
                            Err(SecurityError::new("SESSION_REVOKED_OR_LOCKED", "revoked"))
                        } else {
                            Ok(())
                        }
                    }),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                },
            )
        });
        entered_rx.recv().unwrap();

        let cur4 = current_app.clone();
        assert_eq!(
            mgr.confirm_install_and_relaunch(
                3,
                &token,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(cur4.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(true)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                }
            )
            .unwrap_err()
            .code,
            "UPDATE_ALREADY_IN_PROGRESS"
        );

        // Trigger revoke while OS confirmation is open, then release dialog
        revoked_in_dialog.store(true, Ordering::SeqCst);
        release_tx.send(()).unwrap();
        assert_eq!(t1.join().unwrap().unwrap_err().code, "SESSION_REVOKED_OR_LOCKED");
        assert_eq!(transport.download_calls.load(Ordering::SeqCst), 0);

        // Token was consumed on claim -> reusing it MUST fail UPDATE_TOKEN_INVALID!
        let cur5 = current_app.clone();
        assert_eq!(
            mgr.confirm_install_and_relaunch(
                3,
                &token,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(cur5.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(true)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|_, _| Ok(())),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                }
            )
            .unwrap_err()
            .code,
            "UPDATE_TOKEN_INVALID"
        );

        // 4. Revocation AFTER download completes, right BEFORE atomic swap (`G-S2-06`)!
        let checked2 = mgr.check_for_updates(4, None, || Ok(())).unwrap();
        let token2 = checked2.pending_update.unwrap().pending_token;
        let revoked_during_dl = Arc::new(AtomicBool::new(false));
        let revoked_trigger = Arc::clone(&revoked_during_dl);
        *transport.on_after_download.lock().unwrap() = Some(Box::new(move || {
            revoked_trigger.store(true, Ordering::SeqCst);
        }));
        let rename_calls = Arc::new(AtomicUsize::new(0));
        let rename_calls_clone = Arc::clone(&rename_calls);
        let cur6 = current_app.clone();
        let res = mgr.confirm_install_and_relaunch(
            4,
            &token2,
            UpdaterInstallHooks {
                resolve_app_bundle: Box::new(move || Ok(cur6.clone())),
                confirm_os_dialog: Box::new(|_| Ok(true)),
                verify_session_active: Box::new(move || {
                    if revoked_during_dl.load(Ordering::SeqCst) {
                        Err(SecurityError::new("SESSION_REVOKED_OR_LOCKED", "revoked during dl"))
                    } else {
                        Ok(())
                    }
                }),
                verify_codesign: Box::new(|p, tid| verify_candidate_app_codesign(p, tid)),
                atomic_swap_override: Some(Box::new(move |staged, current| {
                    rename_calls_clone.fetch_add(1, Ordering::SeqCst);
                    atomic_swap_app_bundle(staged, current)
                })),
                on_prepare_exit: Box::new(|| {}),
                relaunch_app: Box::new(|_| Ok(())),
                exit_process: Box::new(|_| {}),
                max_artifact_bytes: MAX_ARTIFACT_BYTES,
                max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
            },
        );
        assert_eq!(res.unwrap_err().code, "SESSION_REVOKED_OR_LOCKED");
        assert_eq!(rename_calls.load(Ordering::SeqCst), 0, "Zero rename after pre-rename revoke");
        assert_eq!(
            fs::read_to_string(current_app.join("Contents").join("marker.txt")).unwrap(),
            "v0.1.0"
        );
        let ws_dir = tmp.path().join(UPDATER_WORKSPACE_DIR_NAME);
        let leftover = fs::read_dir(&ws_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(UPDATER_STAGE_SUBDIR_PREFIX))
            .count();
        assert_eq!(leftover, 0, "Staging dir must be cleaned on pre-rename abort");
    }

    // ------------------------------------------------------------------------
    // E-W4B-07 + R2-P1-01: ZIP Symlink-Follow, Forged-Header DEFLATE Bomb,
    // Trust-Anchor CodeSign Downgrade, AppTranslocation, Rollback & No-Zombie Exit
    // ------------------------------------------------------------------------
    #[cfg(target_os = "macos")]
    #[test]
    fn test_e_w4b_07_and_r2_p1_01_zip_gates_forged_deflate_bomb_codesign_and_atomic_swap() {
        let tmp = TempDir::new().unwrap();

        // 1. Pre-extract ZIP symlink-follow write-through (`P0-03`) -> UPDATE_ARCHIVE_SYMLINK_ESCAPE
        let outside_dir = tmp.path().join("outside");
        fs::create_dir_all(&outside_dir).unwrap();
        let outside_str = outside_dir.to_string_lossy().into_owned();
        let pwn_payload = b"pwned";
        let symlink_zip = build_raw_zip(&[
            RawZipEntrySpec {
                name: "OpcOrbit.app/Contents/link".to_string(),
                method: 0,
                compressed: outside_str.as_bytes().to_vec(),
                declared_uncomp_size: outside_str.len() as u32,
                crc32: crc32_ieee(outside_str.as_bytes()),
                unix_mode: 0o120777, // S_IFLNK
                lfh_uncomp_override: None,
            },
            RawZipEntrySpec {
                name: "OpcOrbit.app/Contents/link/pwn.txt".to_string(),
                method: 0,
                compressed: pwn_payload.to_vec(),
                declared_uncomp_size: pwn_payload.len() as u32,
                crc32: crc32_ieee(pwn_payload),
                unix_mode: 0o100644,
                lfh_uncomp_override: None,
            },
        ]);
        let symlink_zip_path = tmp.path().join("symlink_attack.zip");
        fs::write(&symlink_zip_path, &symlink_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&symlink_zip_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_SYMLINK_ESCAPE"
        );
        assert_eq!(fs::read_dir(&outside_dir).unwrap().count(), 0);

        // 2. R2-P1-01: Forged-header DEFLATE Zip Bomb!
        //    Real DEFLATE payload inflates to 2 MiB, but BOTH LFH and Central Directory lie
        //    with `uncompressed_size = 16`! Must abort BEFORE ditto with `UPDATE_ARCHIVE_TOO_LARGE`!
        let real_bomb_payload = vec![0u8; 2 * 1024 * 1024]; // 2 MiB zeroes -> tiny compressed deflate
        let bomb_deflated = crate::updater::archive::libz_native::raw_deflate_compress(&real_bomb_payload);
        assert!(bomb_deflated.len() < 8192, "2 MiB zeroes should compress tiny");
        let forged_bomb_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/Contents/big.bin".to_string(),
            method: 8, // DEFLATE
            compressed: bomb_deflated,
            declared_uncomp_size: 16, // FORGED small header!
            crc32: crc32_ieee(&real_bomb_payload),
            unix_mode: 0o100644,
            lfh_uncomp_override: Some(16), // LFH also lies!
        }]);
        let forged_bomb_path = tmp.path().join("forged_bomb.zip");
        fs::write(&forged_bomb_path, &forged_bomb_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&forged_bomb_path, 512 * 1024)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_TOO_LARGE",
            "R2-P1-01: Forged small uncompressed_size must be caught by real libz inflation cap BEFORE ditto"
        );

        // 2b. R2-P1-01 subtle lie (fits under cap, but actual 4096 != declared 16) -> UPDATE_ARCHIVE_SIZE_MISMATCH!
        let subtle_payload = vec![b'A'; 4096];
        let subtle_deflated = crate::updater::archive::libz_native::raw_deflate_compress(&subtle_payload);
        let subtle_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/Contents/lie.bin".to_string(),
            method: 8,
            compressed: subtle_deflated,
            declared_uncomp_size: 16,
            crc32: crc32_ieee(&subtle_payload),
            unix_mode: 0o100644,
            lfh_uncomp_override: Some(16),
        }]);
        let subtle_zip_path = tmp.path().join("subtle_lie.zip");
        fs::write(&subtle_zip_path, &subtle_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&subtle_zip_path, 512 * 1024)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_SIZE_MISMATCH"
        );

        // 3. PR-B-S2-02 + G-PRB-S2-12: Declared uncompressed_size > cap, `__MACOSX/`, AppleDouble `._*`, `..`, FIFO, LFH encrypted
        let declared_huge_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/Contents/huge.bin".to_string(),
            method: 0,
            compressed: b"x".to_vec(),
            declared_uncomp_size: 2 * 1024 * 1024, // exceeds 512 KiB test cap!
            crc32: crc32_ieee(b"x"),
            unix_mode: 0o100644,
            lfh_uncomp_override: None,
        }]);
        let declared_huge_path = tmp.path().join("declared_huge.zip");
        fs::write(&declared_huge_path, &declared_huge_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&declared_huge_path, 512 * 1024)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_TOO_LARGE"
        );

        let macosx_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "__MACOSX/OpcOrbit.app/Contents/Info.plist".to_string(),
            method: 0,
            compressed: b"x".to_vec(),
            declared_uncomp_size: 1,
            crc32: crc32_ieee(b"x"),
            unix_mode: 0o100644,
            lfh_uncomp_override: None,
        }]);
        let macosx_path = tmp.path().join("macosx.zip");
        fs::write(&macosx_path, &macosx_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&macosx_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_BOMB_OR_INVALID"
        );

        let mut lfh_enc_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/Contents/enc.txt".to_string(),
            method: 0,
            compressed: b"x".to_vec(),
            declared_uncomp_size: 1,
            crc32: crc32_ieee(b"x"),
            unix_mode: 0o100644,
            lfh_uncomp_override: None,
        }]);
        // Set LFH bit 0 (encrypted) while keeping CD flags == 0 (`G-PRB-S2-12`)
        lfh_enc_zip[6] |= 0x01;
        let lfh_enc_path = tmp.path().join("lfh_enc.zip");
        fs::write(&lfh_enc_path, &lfh_enc_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&lfh_enc_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_BOMB_OR_INVALID"
        );

        let apple_double_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/Contents/._Info.plist".to_string(),
            method: 0,
            compressed: b"x".to_vec(),
            declared_uncomp_size: 1,
            crc32: crc32_ieee(b"x"),
            unix_mode: 0o100644,
            lfh_uncomp_override: None,
        }]);
        let ad_path = tmp.path().join("appledouble.zip");
        fs::write(&ad_path, &apple_double_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&ad_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_BOMB_OR_INVALID"
        );

        let traversal_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/../../escape.txt".to_string(),
            method: 0,
            compressed: b"x".to_vec(),
            declared_uncomp_size: 1,
            crc32: crc32_ieee(b"x"),
            unix_mode: 0o100644,
            lfh_uncomp_override: None,
        }]);
        let trav_path = tmp.path().join("traversal.zip");
        fs::write(&trav_path, &traversal_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&trav_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_BOMB_OR_INVALID"
        );

        let fifo_zip = build_raw_zip(&[RawZipEntrySpec {
            name: "OpcOrbit.app/Contents/pipe".to_string(),
            method: 0,
            compressed: Vec::new(),
            declared_uncomp_size: 0,
            crc32: crc32_ieee(b""),
            unix_mode: 0o010644, // S_IFIFO
            lfh_uncomp_override: None,
        }]);
        let fifo_path = tmp.path().join("fifo.zip");
        fs::write(&fifo_path, &fifo_zip).unwrap();
        assert_eq!(
            preflight_verify_zip_archive(&fifo_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
                .unwrap_err()
                .code,
            "UPDATE_ARCHIVE_BOMB_OR_INVALID"
        );

        // 4. Real Security.framework codesign anchor: ad-hoc passes ad-hoc anchor, tampered fails,
        //    formal TeamID running anchor hard-rejects ad-hoc candidate (`UPDATE_CODESIGN_DOWNGRADE_REJECTED`)!
        let (valid_zip_bytes, _) = build_valid_signed_app_zip("0.2.0");
        let valid_zip_path = tmp.path().join("valid.zip");
        fs::write(&valid_zip_path, &valid_zip_bytes).unwrap();
        preflight_verify_zip_archive(&valid_zip_path, DEFAULT_MAX_UNCOMPRESSED_BYTES)
            .expect("valid signed app zip passes preflight");
        let extract_dir = tmp.path().join("extracted_valid");
        extract_verified_zip_with_ditto(&valid_zip_path, &extract_dir).unwrap();
        let staged_app = post_extract_verify_app_bundle(
            &extract_dir,
            "0.2.0",
            DEFAULT_MAX_UNCOMPRESSED_BYTES,
        )
        .expect("valid extracted app passes post-extract walk + Info.plist");

        // Ad-hoc running anchor -> passes strict Security.framework validation
        crate::updater::macos_security::native::verify_candidate_app_codesign_macos_for_test(&staged_app, None, None)
            .expect("ad-hoc signed candidate passes ad-hoc anchor");
        // Formal TeamID running anchor -> MUST reject ad-hoc candidate as downgrade!
        assert_eq!(
            crate::updater::macos_security::native::verify_candidate_app_codesign_macos_for_test(
                &staged_app,
                None,
                Some("TEAM123456"),
            )
            .unwrap_err()
            .code,
            "UPDATE_CODESIGN_DOWNGRADE_REJECTED"
        );
        // Tamper 1 byte inside signed binary -> strict Security.framework validation rejects!
        fs::write(staged_app.join("Contents").join("MacOS").join("opcorbit-desktop"), b"corrupt")
            .unwrap();
        assert_eq!(
            crate::updater::macos_security::native::verify_candidate_app_codesign_macos_for_test(&staged_app, None, None)
                .unwrap_err()
                .code,
            "UPDATE_CODESIGN_INVALID"
        );

        // 5. AppTranslocation, bare binary, and non-writable parent dir checks
        assert_eq!(
            resolve_app_bundle_from_exe_path(Path::new(
                "/private/var/folders/xx/AppTranslocation/ABC/d/OpcOrbit Desktop.app/Contents/MacOS/opcorbit-desktop"
            ))
            .unwrap_err()
            .code,
            "UPDATER_APP_TRANSLOCATED"
        );
        assert_eq!(
            resolve_app_bundle_from_exe_path(Path::new("/usr/local/bin/opcorbit-desktop"))
                .unwrap_err()
                .code,
            "UPDATER_REQUIRES_APP_BUNDLE"
        );
        let ro_parent = tmp.path().join("readonly_parent");
        fs::create_dir_all(&ro_parent).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).unwrap();
            assert_eq!(
                check_parent_dir_writable(&ro_parent).unwrap_err().code,
                "UPDATER_INSTALL_DIR_NOT_WRITABLE"
            );
            fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // 6. Option A (`e4648`): Pure macOS single-syscall atomic `renamex_np(RENAME_SWAP)` +
        //    Fail-Closed `UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP` on unsupported volumes (`ENOTSUP` / `EINVAL`)!
        assert_eq!(
            map_macos_rename_swap_errno(Some(libc::ENOTSUP)).code,
            "UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP"
        );
        assert_eq!(
            map_macos_rename_swap_errno(Some(libc::EINVAL)).code,
            "UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP"
        );
        assert_eq!(
            map_macos_rename_swap_errno(Some(libc::EACCES)).code,
            "UPDATE_SWAP_FAILED"
        );

        let swap_root = tmp.path().join("swap_test");
        fs::create_dir_all(&swap_root).unwrap();
        let cur_app = swap_root.join("OpcOrbit Desktop.app");
        let new_app = swap_root.join("staged_new.app");
        fs::create_dir_all(&cur_app).unwrap();
        fs::create_dir_all(&new_app).unwrap();
        fs::write(cur_app.join("ver.txt"), "old-0.1.0").unwrap();
        fs::write(new_app.join("ver.txt"), "new-0.2.0").unwrap();

        atomic_swap_app_bundle(&new_app, &cur_app)
            .expect("real macOS RENAME_SWAP atomic swap succeeds");
        assert_eq!(
            fs::read_to_string(cur_app.join("ver.txt")).unwrap(),
            "new-0.2.0"
        );
        assert_eq!(
            fs::read_to_string(new_app.join("ver.txt")).unwrap(),
            "old-0.1.0",
            "Displaced old bundle now resides at staged path (cleaned up on StagingGuard drop)"
        );

        // End-to-end confirm_install_and_relaunch tests:
        // (a) Simulated `ENOTSUP` -> Fail-Closed `UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP`,
        //     original `.app` 100% unchanged, 0 staging leftovers, 0 backup dirs in parent!
        // (b) Real macOS `renamex_np(RENAME_SWAP)` end-to-end -> new v0.2.0 replaces current `.app`,
        //     displaced old bundle removed with staging subdir, 0 leftovers/backups in parent,
        //     and even if `open -n` fails it STILL calls `handle_app_exit` & `exit(0)`!
        let kp = crate::updater::macos_security::native::TestEcdsaP256KeyPair::generate();
        let (good_zip, good_sha) = build_valid_signed_app_zip("0.2.0");
        let e2e_manifest = sign_manifest_for_test(
            &kp,
            SignedUpdateManifest {
                channel: "stable".to_string(),
                version: "0.2.0".to_string(),
                pub_date: "2027-01-01T12:00:00Z".to_string(),
                min_os_version: "13.0".to_string(),
                bundle_id: UPDATER_BUNDLE_ID.to_string(),
                arch: "universal".to_string(),
                artifact_url: "https://updates.opcorbit.ai/v0.2.0.zip".to_string(),
                artifact_sha256: good_sha,
                artifact_size_bytes: good_zip.len() as u64,
                signature_alg: UPDATER_SIGNATURE_ALG.to_string(),
                signature_b64: String::new(),
                release_notes: None,
            },
            &UrlValidationPolicy::ReleaseStrict {
                allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
            },
        );
        struct StaticTransport(Vec<u8>, Vec<u8>);
        impl UpdaterTransport for StaticTransport {
            fn fetch_manifest_bytes(
                &self,
                _u: &str,
                _p: &UrlValidationPolicy,
                _m: u64,
            ) -> Result<Vec<u8>, SecurityError> {
                Ok(self.0.clone())
            }
            fn stream_artifact_to_file(
                &self,
                _u: &str,
                d: &Path,
                _p: &UrlValidationPolicy,
                _m: u64,
            ) -> Result<StreamDownloadReceipt, SecurityError> {
                fs::write(d, &self.1).unwrap();
                Ok(StreamDownloadReceipt {
                    bytes_written: self.1.len() as u64,
                    sha256_hex: hex::encode(Sha256::digest(&self.1)),
                    redirects_followed: 0,
                })
            }
        }
        let e2e_mgr = UpdaterManager::for_test(
            UpdaterProvisioning::for_test(PinnedUpdateConfig {
                pubkey_uncompressed_x963: kp.pubkey_x963,
                manifest_url: "https://updates.opcorbit.ai/manifest.json".to_string(),
                allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
                require_team_id: None,
            }),
            Arc::new(StaticTransport(
                serde_json::to_vec(&e2e_manifest).unwrap(),
                good_zip,
            )),
            None,
            "0.1.0",
            std::env::consts::ARCH,
            Some(OsVersionTriplet {
                major: 15,
                minor: 0,
                patch: 0,
            }),
        );

        // (a) Simulated ENOTSUP on unsupported volume
        let enotsup_dir = tmp.path().join("enotsup_apps");
        let enotsup_app = enotsup_dir.join("OpcOrbit Desktop.app");
        fs::create_dir_all(enotsup_app.join("Contents").join("MacOS")).unwrap();
        fs::write(enotsup_app.join("Contents").join("original.txt"), "v0.1.0-intact").unwrap();

        let enotsup_snap = e2e_mgr.check_for_updates(8, None, || Ok(())).unwrap();
        let enotsup_tok = enotsup_snap.pending_update.unwrap().pending_token;
        let enotsup_app_hook = enotsup_app.clone();
        let enotsup_err = e2e_mgr
            .confirm_install_and_relaunch(
                8,
                &enotsup_tok,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(enotsup_app_hook.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(true)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|p, _| {
                        crate::updater::macos_security::native::verify_candidate_app_codesign_macos_for_test(p, None, None)
                    }),
                    atomic_swap_override: Some(Box::new(|_, _| {
                        Err(map_macos_rename_swap_errno(Some(libc::ENOTSUP)))
                    })),
                    on_prepare_exit: Box::new(|| {}),
                    relaunch_app: Box::new(|_| Ok(())),
                    exit_process: Box::new(|_| {}),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                },
            )
            .unwrap_err();
        assert_eq!(enotsup_err.code, "UPDATE_VOLUME_REQUIRES_ATOMIC_SWAP");
        assert_eq!(
            fs::read_to_string(enotsup_app.join("Contents").join("original.txt")).unwrap(),
            "v0.1.0-intact",
            "ENOTSUP fail-closed MUST leave original .app 100% untouched"
        );
        let enotsup_parent_names: Vec<String> = fs::read_dir(&enotsup_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            enotsup_parent_names.len(),
            2,
            "ENOTSUP MUST leave zero backup/leftover entries in parent dir: {:?}",
            enotsup_parent_names
        );
        let enotsup_stage_leftovers = fs::read_dir(enotsup_dir.join(UPDATER_WORKSPACE_DIR_NAME))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(UPDATER_STAGE_SUBDIR_PREFIX))
            .count();
        assert_eq!(enotsup_stage_leftovers, 0, "Staging dir cleaned on ENOTSUP");

        // (b) Native macOS RENAME_SWAP end-to-end with open -n failing -> new version live, 0 backups, exit(0)!
        let e2e_dir = tmp.path().join("e2e_apps");
        let e2e_app = e2e_dir.join("OpcOrbit Desktop.app");
        fs::create_dir_all(e2e_app.join("Contents").join("MacOS")).unwrap();
        fs::write(e2e_app.join("Contents").join("old-marker.txt"), "v0.1.0-old").unwrap();

        let snap = e2e_mgr.check_for_updates(9, None, || Ok(())).unwrap();
        let tok = snap.pending_update.unwrap().pending_token;
        let prepared_exit = Arc::new(AtomicBool::new(false));
        let exited_code = Arc::new(Mutex::new(None));
        let pe = Arc::clone(&prepared_exit);
        let ec = Arc::clone(&exited_code);
        let app_for_hook = e2e_app.clone();
        let final_snap = e2e_mgr
            .confirm_install_and_relaunch(
                9,
                &tok,
                UpdaterInstallHooks {
                    resolve_app_bundle: Box::new(move || Ok(app_for_hook.clone())),
                    confirm_os_dialog: Box::new(|_| Ok(true)),
                    verify_session_active: Box::new(|| Ok(())),
                    verify_codesign: Box::new(|p, _| {
                        crate::updater::macos_security::native::verify_candidate_app_codesign_macos_for_test(p, None, None)
                    }),
                    atomic_swap_override: None,
                    on_prepare_exit: Box::new(move || {
                        pe.store(true, Ordering::SeqCst);
                    }),
                    relaunch_app: Box::new(|_| {
                        Err(SecurityError::new("UPDATE_RELAUNCH_SPAWN_FAILED", "simulated open -n fail"))
                    }),
                    exit_process: Box::new(move |code| {
                        *ec.lock().unwrap() = Some(code);
                    }),
                    max_artifact_bytes: MAX_ARTIFACT_BYTES,
                    max_uncompressed_bytes: DEFAULT_MAX_UNCOMPRESSED_BYTES,
                },
            )
            .expect("install succeeds and unconditionally exits even if open -n fails");
        assert_eq!(final_snap.state, UpdaterStateKind::Relaunching);
        assert!(prepared_exit.load(Ordering::SeqCst));
        assert_eq!(*exited_code.lock().unwrap(), Some(0));
        // New v0.2.0 bundle replaced current `.app`; old marker is gone; 0 backup/leftover files!
        assert!(!e2e_app.join("Contents").join("old-marker.txt").exists());
        let installed_plist = fs::read_to_string(e2e_app.join("Contents").join("Info.plist")).unwrap();
        assert!(installed_plist.contains("<string>0.2.0</string>"));
        let mut e2e_parent_names: Vec<String> = fs::read_dir(&e2e_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        e2e_parent_names.sort();
        assert_eq!(
            e2e_parent_names,
            vec![
                UPDATER_WORKSPACE_DIR_NAME.to_string(),
                "OpcOrbit Desktop.app".to_string()
            ],
            "Zero backup or leftover files in parent dir after native RENAME_SWAP"
        );
        let e2e_ws_entries: Vec<String> = fs::read_dir(e2e_dir.join(UPDATER_WORKSPACE_DIR_NAME))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            e2e_ws_entries,
            vec![UPDATER_LOCK_FILE_NAME.to_string()],
            "Displaced old bundle & staging subdir removed cleanly, zero tx.json created"
        );
    }

    // ------------------------------------------------------------------------
    // E-W4B-08 + PR-B-P0-01 + PR-B-P1-03: Isolated workspace sweep, sibling dir protection
    // (`staging-client/`, `staging-12345/`), and two-manager cross-process flock protection!
    // ------------------------------------------------------------------------
    #[cfg(target_os = "macos")]
    #[test]
    fn test_e_w4b_08_owned_workspace_sweep_preserves_siblings_and_cross_instance_active_staging() {
        let tmp = TempDir::new().unwrap();
        // Unrelated user sibling directories in `current_app.parent()` MUST NEVER be touched!
        let sibling_client = tmp.path().join("staging-client");
        let sibling_12345 = tmp.path().join("staging-12345");
        let legit_app = tmp.path().join("OpcOrbit Desktop.app");
        let outside = tmp.path().join("outside_victim");
        fs::create_dir_all(&sibling_client).unwrap();
        fs::create_dir_all(&sibling_12345).unwrap();
        fs::create_dir_all(&legit_app).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(sibling_client.join("important.txt"), "user-data").unwrap();
        fs::write(sibling_12345.join("notes.txt"), "user-data").unwrap();
        fs::write(outside.join("keep.txt"), "precious").unwrap();

        // 1. Unconfigured manager startup/check/status MUST perform 0 deletions & 0 workspace writes
        let unconf_mgr = UpdaterManager::from_compile_time_env();
        assert_eq!(unconf_mgr.sweep_stale_staging_if_idle(tmp.path()), 0);
        assert!(sibling_client.join("important.txt").exists());
        assert!(sibling_12345.join("notes.txt").exists());
        assert!(!tmp.path().join(UPDATER_WORKSPACE_DIR_NAME).exists());

        // 2. Two independent configured UpdaterManager instances sharing the same parent dir:
        //    Manager A acquires cross-process flock and creates active `stage-*` inside workspace ->
        //    Manager B runs startup/idle sweep -> MUST skip (0 deleted) and preserve Manager A's stage!
        let kp = crate::updater::macos_security::native::TestEcdsaP256KeyPair::generate();
        let make_cfg_mgr = || {
            UpdaterManager::for_test(
                UpdaterProvisioning::for_test(PinnedUpdateConfig {
                    pubkey_uncompressed_x963: kp.pubkey_x963,
                    manifest_url: "https://updates.opcorbit.ai/manifest.json".to_string(),
                    allowed_hosts: vec!["updates.opcorbit.ai".to_string()],
                    require_team_id: None,
                }),
                default_updater_transport(),
                None,
                "0.1.0",
                std::env::consts::ARCH,
                None,
            )
        };
        let _mgr_a = make_cfg_mgr();
        let mgr_b = make_cfg_mgr();

        let ws_dir = ensure_updater_workspace_dir(tmp.path()).unwrap();
        let lock_a = UpdaterFsLockGuard::try_acquire(&ws_dir)
            .expect("lock_a acquire")
            .expect("lock_a obtained");
        let active_stage_a = ws_dir.join("stage-active-instance-a");
        fs::create_dir_all(&active_stage_a).unwrap();
        fs::write(active_stage_a.join("update.zip"), b"in-progress").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, ws_dir.join("stage-symlink-trap")).unwrap();

        // While Manager A holds flock, Manager B MUST NOT delete Manager A's active staging!
        assert_eq!(mgr_b.sweep_stale_staging_if_idle(tmp.path()), 0);
        assert!(
            active_stage_a.join("update.zip").exists(),
            "PR-B-P1-03: Manager B sweep must NEVER delete Manager A active staging while flock held"
        );
        assert!(sibling_client.join("important.txt").exists());
        assert!(sibling_12345.join("notes.txt").exists());

        // Simulate Manager A crash releasing OS flock while leaving orphaned `stage-*` inside workspace:
        drop(lock_a);
        let cleaned = mgr_b.sweep_stale_staging_if_idle(tmp.path());
        assert_eq!(cleaned, 1, "Only owned orphaned stage-* inside workspace should be swept");
        assert!(!active_stage_a.exists());
        // Sibling dirs, legit app, and symlink target MUST stay 100% intact!
        assert!(
            sibling_client.join("important.txt").exists(),
            "PR-B-P0-01: Unowned sibling staging-client/ must NEVER be deleted"
        );
        assert!(
            sibling_12345.join("notes.txt").exists(),
            "PR-B-P0-01: Unowned sibling staging-12345/ must NEVER be deleted"
        );
        assert!(legit_app.exists());
        assert!(outside.join("keep.txt").exists());
    }

    // ------------------------------------------------------------------------
    // PR-B-R2-S2-01: Pre-existing non-0700 (e.g. 0755) workspace directory MUST be
    // rejected Fail-Closed with `UPDATE_WORKSPACE_PERMISSIONS_INVALID` by BOTH
    // workspace reuse (`ensure_updater_workspace_dir`) AND sweep (`sweep_owned_workspace_dirs`)!
    // ------------------------------------------------------------------------
    #[cfg(unix)]
    #[test]
    fn test_pr_b_r2_s2_01_non_0700_workspace_rejected_fail_closed_on_reuse_and_sweep() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new().unwrap();
        let ws_dir = tmp.path().join(UPDATER_WORKSPACE_DIR_NAME);
        let stage_inside = ws_dir.join("stage-do-not-touch");
        fs::create_dir_all(&stage_inside).unwrap();
        fs::write(stage_inside.join("marker.txt"), "intact").unwrap();

        // Set pre-existing workspace directory to world/group-readable 0755
        fs::set_permissions(&ws_dir, fs::Permissions::from_mode(0o755)).unwrap();

        // 1. Workspace reuse MUST fail closed with UPDATE_WORKSPACE_PERMISSIONS_INVALID
        let reuse_err = ensure_updater_workspace_dir(tmp.path()).unwrap_err();
        assert_eq!(reuse_err.code, "UPDATE_WORKSPACE_PERMISSIONS_INVALID");

        // 2. Sweep MUST ALSO fail closed with UPDATE_WORKSPACE_PERMISSIONS_INVALID & delete 0 files
        let sweep_err = sweep_owned_workspace_dirs(tmp.path()).unwrap_err();
        assert_eq!(sweep_err.code, "UPDATE_WORKSPACE_PERMISSIONS_INVALID");
        assert!(
            stage_inside.join("marker.txt").exists(),
            "Rejected non-0700 workspace must NOT be mutated during sweep"
        );

        // 3. Direct validate_owned_workspace_dir rejects 0755 and accepts strict 0700
        let canon_parent = fs::canonicalize(tmp.path()).unwrap();
        assert_eq!(
            validate_owned_workspace_dir(&canon_parent, &ws_dir)
                .unwrap_err()
                .code,
            "UPDATE_WORKSPACE_PERMISSIONS_INVALID"
        );
        fs::set_permissions(&ws_dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(validate_owned_workspace_dir(&canon_parent, &ws_dir).is_ok());
        assert_eq!(sweep_owned_workspace_dirs(tmp.path()).unwrap(), 1);
        assert!(!stage_inside.exists());
    }
