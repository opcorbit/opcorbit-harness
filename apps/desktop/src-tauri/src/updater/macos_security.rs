use super::*;
use std::path::Path;

// ============================================================================
// 4. macOS Security.framework ECDSA P-256 & Trust-Anchor CodeSign (`R2-S2-01`)
// ============================================================================

#[cfg(target_os = "macos")]
pub(crate) mod native {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;

    type CFAllocatorRef = *const c_void;
    type CFTypeRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFNumberRef = *const c_void;
    type CFURLRef = *const c_void;
    type CFErrorRef = *mut c_void;
    type SecKeyRef = *const c_void;
    type SecKeyAlgorithm = CFStringRef;
    type SecCodeRef = *const c_void;
    type SecStaticCodeRef = *const c_void;
    type SecRequirementRef = *const c_void;
    type CFIndex = isize;
    type CFTypeID = usize;
    type CFStringEncoding = u32;
    type OSStatus = i32;
    type SecCSFlags = u32;

    const K_CF_NUMBER_SINT32_TYPE: CFIndex = 3;
    const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;

    // SecCode.h & SecStaticCode.h exact flags (R2-S2-01)
    const K_SEC_CS_DEFAULT_FLAGS: SecCSFlags = 0;
    const K_SEC_CS_SIGNING_INFORMATION: SecCSFlags = 1 << 1;
    const K_SEC_CS_CHECK_ALL_ARCHITECTURES: SecCSFlags = 1 << 0;
    const K_SEC_CS_CHECK_NESTED_CODE: SecCSFlags = 1 << 3;
    const K_SEC_CS_STRICT_VALIDATE: SecCSFlags = 1 << 4;
    const STRICT_VALIDITY_FLAGS: SecCSFlags =
        K_SEC_CS_CHECK_ALL_ARCHITECTURES | K_SEC_CS_CHECK_NESTED_CODE | K_SEC_CS_STRICT_VALIDATE;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFRelease(cf: CFTypeRef);
        fn CFDataCreate(alloc: CFAllocatorRef, bytes: *const u8, length: CFIndex) -> CFDataRef;
        #[cfg(test)]
        fn CFDataGetLength(the_data: CFDataRef) -> CFIndex;
        #[cfg(test)]
        fn CFDataGetBytePtr(the_data: CFDataRef) -> *const u8;
        fn CFNumberCreate(
            alloc: CFAllocatorRef,
            the_type: CFIndex,
            value_ptr: *const c_void,
        ) -> CFNumberRef;
        fn CFDictionaryCreate(
            alloc: CFAllocatorRef,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: CFIndex,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
        fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFURLCreateFromFileSystemRepresentation(
            alloc: CFAllocatorRef,
            buffer: *const u8,
            buf_len: CFIndex,
            is_directory: u8,
        ) -> CFURLRef;
        fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
        fn CFStringGetTypeID() -> CFTypeID;
        fn CFStringGetLength(the_string: CFStringRef) -> CFIndex;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut i8,
            buffer_size: CFIndex,
            encoding: CFStringEncoding,
        ) -> u8;
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecAttrKeyType: CFStringRef;
        static kSecAttrKeyTypeECSECPrimeRandom: CFStringRef;
        static kSecAttrKeyClass: CFStringRef;
        static kSecAttrKeyClassPublic: CFStringRef;
        static kSecAttrKeySizeInBits: CFStringRef;
        static kSecKeyAlgorithmECDSASignatureMessageX962SHA256: SecKeyAlgorithm;
        static kSecCodeInfoTeamIdentifier: CFStringRef;

        fn SecKeyCreateWithData(
            key_data: CFDataRef,
            attributes: CFDictionaryRef,
            error: *mut CFErrorRef,
        ) -> SecKeyRef;
        fn SecKeyVerifySignature(
            key: SecKeyRef,
            algorithm: SecKeyAlgorithm,
            signed_data: CFDataRef,
            signature: CFDataRef,
            error: *mut CFErrorRef,
        ) -> u8;

        #[cfg(test)]
        fn SecKeyCreateRandomKey(
            parameters: CFDictionaryRef,
            error: *mut CFErrorRef,
        ) -> SecKeyRef;
        #[cfg(test)]
        fn SecKeyCopyPublicKey(key: SecKeyRef) -> SecKeyRef;
        #[cfg(test)]
        fn SecKeyCopyExternalRepresentation(key: SecKeyRef, error: *mut CFErrorRef) -> CFDataRef;
        #[cfg(test)]
        fn SecKeyCreateSignature(
            key: SecKeyRef,
            algorithm: SecKeyAlgorithm,
            data_to_sign: CFDataRef,
            error: *mut CFErrorRef,
        ) -> CFDataRef;

        fn SecCodeCopySelf(flags: SecCSFlags, self_code: *mut SecCodeRef) -> OSStatus;
        fn SecCodeCopyDesignatedRequirement(
            code: SecStaticCodeRef,
            flags: SecCSFlags,
            requirement: *mut SecRequirementRef,
        ) -> OSStatus;
        fn SecCodeCopySigningInformation(
            code: SecStaticCodeRef,
            flags: SecCSFlags,
            information: *mut CFDictionaryRef,
        ) -> OSStatus;
        fn SecStaticCodeCreateWithPath(
            path: CFURLRef,
            flags: SecCSFlags,
            static_code: *mut SecStaticCodeRef,
        ) -> OSStatus;
        fn SecStaticCodeCheckValidityWithErrors(
            static_code: SecStaticCodeRef,
            flags: SecCSFlags,
            requirement: SecRequirementRef,
            errors: *mut CFErrorRef,
        ) -> OSStatus;
    }

    struct CfOwned(CFTypeRef);
    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CFRelease(self.0);
                }
            }
        }
    }

    fn release_cf_err(err: &mut CFErrorRef) {
        if !err.is_null() {
            unsafe {
                CFRelease(*err as CFTypeRef);
            }
            *err = ptr::null_mut();
        }
    }

    fn cf_string_to_rust(cf_str: CFStringRef) -> Option<String> {
        if cf_str.is_null() {
            return None;
        }
        unsafe {
            if CFGetTypeID(cf_str) != CFStringGetTypeID() {
                return None;
            }
            let len = CFStringGetLength(cf_str);
            if len <= 0 || len > 512 {
                return None;
            }
            let cap = (len as usize).saturating_mul(4).saturating_add(1);
            let mut buf = vec![0i8; cap];
            let ok = CFStringGetCString(
                cf_str,
                buf.as_mut_ptr(),
                cap as CFIndex,
                K_CF_STRING_ENCODING_UTF8,
            );
            if ok == 0 {
                return None;
            }
            let cstr = std::ffi::CStr::from_ptr(buf.as_ptr());
            let s = cstr.to_str().ok()?.trim().to_string();
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        }
    }

    fn extract_team_identifier(static_code: SecStaticCodeRef) -> Option<String> {
        let mut info_dict: CFDictionaryRef = ptr::null();
        // R2-S2-01: MUST pass `kSecCSSigningInformation` (NOT default flags) to populate TeamIdentifier!
        let status = unsafe {
            SecCodeCopySigningInformation(static_code, K_SEC_CS_SIGNING_INFORMATION, &mut info_dict)
        };
        if status != 0 || info_dict.is_null() {
            return None;
        }
        let _dict_guard = CfOwned(info_dict);
        let raw_val = unsafe { CFDictionaryGetValue(info_dict, kSecCodeInfoTeamIdentifier) };
        cf_string_to_rust(raw_val)
    }

    pub fn verify_ecdsa_p256_sha256_der(
        pubkey_x963: &[u8; 65],
        payload: &[u8],
        signature_der: &[u8],
    ) -> Result<(), SecurityError> {
        if pubkey_x963[0] != 0x04 {
            return Err(SecurityError::new(
                "UPDATER_PUBKEY_INVALID",
                "ECDSA P-256 public key must be 65-byte uncompressed X9.63",
            ));
        }
        unsafe {
            let key_data = CfOwned(CFDataCreate(
                ptr::null(),
                pubkey_x963.as_ptr(),
                pubkey_x963.len() as CFIndex,
            ));
            if key_data.0.is_null() {
                return Err(SecurityError::new(
                    "UPDATE_SIGNATURE_INVALID",
                    "Failed to allocate CFData for ECDSA public key",
                ));
            }
            let key_size_bits: i32 = 256;
            let size_num = CfOwned(CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_SINT32_TYPE,
                &key_size_bits as *const i32 as *const c_void,
            ));
            if size_num.0.is_null() {
                return Err(SecurityError::new(
                    "UPDATE_SIGNATURE_INVALID",
                    "Failed to allocate CFNumber for ECDSA key size",
                ));
            }
            let keys: [*const c_void; 3] =
                [kSecAttrKeyType, kSecAttrKeyClass, kSecAttrKeySizeInBits];
            let values: [*const c_void; 3] = [
                kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeyClassPublic,
                size_num.0,
            ];
            let attrs = CfOwned(CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                3,
                &kCFTypeDictionaryKeyCallBacks as *const c_void,
                &kCFTypeDictionaryValueCallBacks as *const c_void,
            ));
            if attrs.0.is_null() {
                return Err(SecurityError::new(
                    "UPDATE_SIGNATURE_INVALID",
                    "Failed to allocate CFDictionary for ECDSA public key",
                ));
            }

            let mut cf_err: CFErrorRef = ptr::null_mut();
            let sec_key = CfOwned(SecKeyCreateWithData(key_data.0, attrs.0, &mut cf_err));
            release_cf_err(&mut cf_err);
            if sec_key.0.is_null() {
                return Err(SecurityError::new(
                    "UPDATE_SIGNATURE_INVALID",
                    "Security.framework rejected ECDSA P-256 public key",
                ));
            }

            let payload_data = CfOwned(CFDataCreate(
                ptr::null(),
                payload.as_ptr(),
                payload.len() as CFIndex,
            ));
            let sig_data = CfOwned(CFDataCreate(
                ptr::null(),
                signature_der.as_ptr(),
                signature_der.len() as CFIndex,
            ));
            if payload_data.0.is_null() || sig_data.0.is_null() {
                return Err(SecurityError::new(
                    "UPDATE_SIGNATURE_INVALID",
                    "Failed to allocate CFData for signature verification",
                ));
            }

            let valid = SecKeyVerifySignature(
                sec_key.0,
                kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
                payload_data.0,
                sig_data.0,
                &mut cf_err,
            );
            release_cf_err(&mut cf_err);
            if valid != 0 {
                Ok(())
            } else {
                Err(SecurityError::new(
                    "UPDATE_SIGNATURE_INVALID",
                    "ECDSA P-256 signature verification failed",
                ))
            }
        }
    }

    fn verify_candidate_app_codesign_with_anchor(
        candidate_app_path: &Path,
        pinned_team_id: Option<&str>,
        running_team_id: Option<String>,
        running_req: Option<CfOwned>,
        require_running_dr: bool,
    ) -> Result<(), SecurityError> {
        use std::os::unix::ffi::OsStrExt;

        let path_bytes = candidate_app_path.as_os_str().as_bytes();
        if path_bytes.is_empty() {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_INVALID",
                "Candidate app bundle path is empty",
            ));
        }

        let cf_url = CfOwned(unsafe {
            CFURLCreateFromFileSystemRepresentation(
                ptr::null(),
                path_bytes.as_ptr(),
                path_bytes.len() as CFIndex,
                1,
            )
        });
        if cf_url.0.is_null() {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_INVALID",
                "Failed to construct CFURL for candidate app bundle",
            ));
        }

        let mut cand_code: SecStaticCodeRef = ptr::null();
        let create_status = unsafe {
            SecStaticCodeCreateWithPath(cf_url.0, K_SEC_CS_DEFAULT_FLAGS, &mut cand_code)
        };
        if create_status != 0 || cand_code.is_null() {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_INVALID",
                "Security.framework could not load candidate app bundle static code",
            ));
        }
        let cand_guard = CfOwned(cand_code);
        let cand_team_id = extract_team_identifier(cand_guard.0);

        let expected_team_id = pinned_team_id.or(running_team_id.as_deref());
        // Fail-closed: when running as a formally signed app in production, Designated Requirement
        // MUST be available so candidate is validated against the running trust anchor!
        if require_running_dr && running_team_id.is_some() && running_req.is_none() {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_ANCHOR_UNAVAILABLE",
                "Failed to extract designated requirement from formally signed running app",
            ));
        }

        // Check formal -> ad-hoc or cross-team downgrade BEFORE/ALONGSIDE strict validation
        if let Some(req_tid) = expected_team_id {
            if cand_team_id.as_deref() != Some(req_tid) {
                return Err(SecurityError::new(
                    "UPDATE_CODESIGN_DOWNGRADE_REJECTED",
                    "Candidate app bundle TeamIdentifier does not match running app trust anchor",
                ));
            }
        }

        // R2-S2-01: Enforce kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate!
        let req_ptr = if expected_team_id.is_some() {
            running_req
                .as_ref()
                .map(|r| r.0)
                .unwrap_or(ptr::null())
        } else {
            ptr::null()
        };

        let mut cf_err: CFErrorRef = ptr::null_mut();
        let validity_status = unsafe {
            SecStaticCodeCheckValidityWithErrors(
                cand_guard.0,
                STRICT_VALIDITY_FLAGS,
                req_ptr,
                &mut cf_err,
            )
        };
        release_cf_err(&mut cf_err);

        evaluate_codesign_trust_anchor_policy(
            running_team_id.as_deref(),
            pinned_team_id,
            cand_team_id.as_deref(),
            validity_status == 0,
            expected_team_id.is_none() || validity_status == 0,
        )
    }

    pub fn verify_candidate_app_codesign_macos(
        candidate_app_path: &Path,
        pinned_team_id: Option<&str>,
    ) -> Result<(), SecurityError> {
        let mut self_code: SecCodeRef = ptr::null();
        let self_status = unsafe { SecCodeCopySelf(K_SEC_CS_DEFAULT_FLAGS, &mut self_code) };
        if self_status != 0 || self_code.is_null() {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_ANCHOR_UNAVAILABLE",
                "Failed to inspect running app code signature trust anchor",
            ));
        }
        let self_guard = CfOwned(self_code);
        let team_id = extract_team_identifier(self_guard.0);
        let mut req_ref: SecRequirementRef = ptr::null();
        let req_status = unsafe {
            SecCodeCopyDesignatedRequirement(
                self_guard.0,
                K_SEC_CS_DEFAULT_FLAGS,
                &mut req_ref,
            )
        };
        let req_guard = if req_status == 0 && !req_ref.is_null() {
            Some(CfOwned(req_ref))
        } else {
            None
        };
        verify_candidate_app_codesign_with_anchor(
            candidate_app_path,
            pinned_team_id,
            team_id,
            req_guard,
            true,
        )
    }

    #[cfg(test)]
    pub fn verify_candidate_app_codesign_macos_for_test(
        candidate_app_path: &Path,
        pinned_team_id: Option<&str>,
        running_team_id: Option<&str>,
    ) -> Result<(), SecurityError> {
        verify_candidate_app_codesign_with_anchor(
            candidate_app_path,
            pinned_team_id,
            running_team_id.map(ToOwned::to_owned),
            None,
            false,
        )
    }

    #[cfg(test)]
    pub struct TestEcdsaP256KeyPair {
        priv_key: CfOwned,
        pub pubkey_x963: [u8; 65],
    }

    #[cfg(test)]
    impl TestEcdsaP256KeyPair {
        /// Generates a real ephemeral ECDSA P-256 keypair in memory via macOS Security.framework.
        pub fn generate() -> Self {
            unsafe {
                let key_size_bits: i32 = 256;
                let size_num = CfOwned(CFNumberCreate(
                    ptr::null(),
                    K_CF_NUMBER_SINT32_TYPE,
                    &key_size_bits as *const i32 as *const c_void,
                ));
                assert!(!size_num.0.is_null());
                let keys: [*const c_void; 2] = [kSecAttrKeyType, kSecAttrKeySizeInBits];
                let values: [*const c_void; 2] = [kSecAttrKeyTypeECSECPrimeRandom, size_num.0];
                let params = CfOwned(CFDictionaryCreate(
                    ptr::null(),
                    keys.as_ptr(),
                    values.as_ptr(),
                    2,
                    &kCFTypeDictionaryKeyCallBacks as *const c_void,
                    &kCFTypeDictionaryValueCallBacks as *const c_void,
                ));
                let mut cf_err: CFErrorRef = ptr::null_mut();
                let priv_key = CfOwned(SecKeyCreateRandomKey(params.0, &mut cf_err));
                release_cf_err(&mut cf_err);
                assert!(!priv_key.0.is_null(), "SecKeyCreateRandomKey failed");

                let pub_key = CfOwned(SecKeyCopyPublicKey(priv_key.0));
                assert!(!pub_key.0.is_null(), "SecKeyCopyPublicKey failed");

                let ext_data = CfOwned(SecKeyCopyExternalRepresentation(pub_key.0, &mut cf_err));
                release_cf_err(&mut cf_err);
                assert!(!ext_data.0.is_null(), "SecKeyCopyExternalRepresentation failed");
                let len = CFDataGetLength(ext_data.0) as usize;
                let ptr = CFDataGetBytePtr(ext_data.0);
                assert_eq!(len, 65);
                let slice = std::slice::from_raw_parts(ptr, len);
                let mut pubkey_x963 = [0u8; 65];
                pubkey_x963.copy_from_slice(slice);
                assert_eq!(pubkey_x963[0], 0x04);

                Self {
                    priv_key,
                    pubkey_x963,
                }
            }
        }

        pub fn sign_der(&self, payload: &[u8]) -> Vec<u8> {
            unsafe {
                let data = CfOwned(CFDataCreate(
                    ptr::null(),
                    payload.as_ptr(),
                    payload.len() as CFIndex,
                ));
                let mut cf_err: CFErrorRef = ptr::null_mut();
                let sig = CfOwned(SecKeyCreateSignature(
                    self.priv_key.0,
                    kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
                    data.0,
                    &mut cf_err,
                ));
                release_cf_err(&mut cf_err);
                assert!(!sig.0.is_null(), "SecKeyCreateSignature failed");
                let len = CFDataGetLength(sig.0) as usize;
                let ptr = CFDataGetBytePtr(sig.0);
                std::slice::from_raw_parts(ptr, len).to_vec()
            }
        }
    }
}

pub fn evaluate_codesign_trust_anchor_policy(
    running_team_id: Option<&str>,
    pinned_team_id: Option<&str>,
    candidate_team_id: Option<&str>,
    strict_validity_ok: bool,
    designated_requirement_ok: bool,
) -> Result<(), SecurityError> {
    let required_team = pinned_team_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| running_team_id.map(str::trim).filter(|s| !s.is_empty()));

    if let Some(req_tid) = required_team {
        let cand_tid = candidate_team_id.map(str::trim).filter(|s| !s.is_empty());
        if cand_tid != Some(req_tid) {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_DOWNGRADE_REJECTED",
                "Candidate app bundle failed trust-anchor TeamIdentifier match (ad-hoc/cross-team downgrade blocked)",
            ));
        }
        if !strict_validity_ok || !designated_requirement_ok {
            return Err(SecurityError::new(
                "UPDATE_CODESIGN_INVALID",
                "Candidate app bundle failed strict Security.framework designated requirement validation",
            ));
        }
        return Ok(());
    }

    if !strict_validity_ok {
        return Err(SecurityError::new(
            "UPDATE_CODESIGN_INVALID",
            "Candidate app bundle failed strict Security.framework code signature validation",
        ));
    }
    Ok(())
}

pub fn verify_ecdsa_p256_signature(
    pubkey_x963: &[u8; 65],
    payload: &[u8],
    signature_der: &[u8],
) -> Result<(), SecurityError> {
    #[cfg(target_os = "macos")]
    {
        native::verify_ecdsa_p256_sha256_der(pubkey_x963, payload, signature_der)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (pubkey_x963, payload, signature_der);
        Err(SecurityError::new(
            "UPDATER_PLATFORM_UNSUPPORTED",
            "OS Security.framework ECDSA P-256 verification is only supported on macOS",
        ))
    }
}

pub fn verify_candidate_app_codesign(
    candidate_app_path: &Path,
    pinned_team_id: Option<&str>,
) -> Result<(), SecurityError> {
    #[cfg(target_os = "macos")]
    {
        native::verify_candidate_app_codesign_macos(candidate_app_path, pinned_team_id)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (candidate_app_path, pinned_team_id);
        Err(SecurityError::new(
            "UPDATER_PLATFORM_UNSUPPORTED",
            "macOS Security.framework codesign verification is only supported on macOS",
        ))
    }
}
