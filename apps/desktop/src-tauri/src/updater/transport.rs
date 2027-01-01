use super::*;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};

// ============================================================================
// 5. Ephemeral Streaming macOS NSURLSessionDataDelegate (`P1-04`, `E-W4B-03`, `E-W4B-04`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamDownloadReceipt {
    pub bytes_written: u64,
    pub sha256_hex: String,
    pub redirects_followed: usize,
}

pub trait UpdaterTransport: Send + Sync {
    fn fetch_manifest_bytes(
        &self,
        url: &str,
        policy: &UrlValidationPolicy,
        max_bytes: u64,
    ) -> Result<Vec<u8>, SecurityError>;

    fn stream_artifact_to_file(
        &self,
        url: &str,
        dest_file: &Path,
        policy: &UrlValidationPolicy,
        max_bytes: u64,
    ) -> Result<StreamDownloadReceipt, SecurityError>;
}

#[cfg(target_os = "macos")]
mod macos_url_session {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
    use objc2_foundation::{
        NSCachedURLResponse, NSData, NSError, NSHTTPURLResponse, NSObject, NSObjectProtocol,
        NSOperationQueue, NSString, NSURLRequest, NSURLResponse, NSURLSession,
        NSURLSessionConfiguration, NSURLSessionDataDelegate, NSURLSessionDataTask,
        NSURLSessionDelegate, NSURLSessionResponseDisposition, NSURLSessionTask,
        NSURLSessionTaskDelegate, NSURL,
    };
    use std::ptr;
    use std::sync::Condvar;
    use std::time::Duration;

    enum StreamSink {
        Memory(Vec<u8>),
        File(File),
    }

    impl StreamSink {
        fn write_all(&mut self, bytes: &[u8]) -> std::io::Result<()> {
            match self {
                Self::Memory(buf) => {
                    buf.extend_from_slice(bytes);
                    Ok(())
                }
                Self::File(file) => file.write_all(bytes),
            }
        }

        fn flush(&mut self) -> std::io::Result<()> {
            match self {
                Self::Memory(_) => Ok(()),
                Self::File(file) => file.flush(),
            }
        }
    }

    struct StreamSessionInner {
        policy: UrlValidationPolicy,
        max_bytes: u64,
        too_large_code: &'static str,
        redirects_followed: usize,
        bytes_written: u64,
        hasher: Sha256,
        sink: StreamSink,
        terminal_error: Option<SecurityError>,
        done: bool,
    }

    struct StreamSessionShared {
        inner: Mutex<StreamSessionInner>,
        cvar: Condvar,
    }

    struct DelegateIvars {
        shared: Arc<StreamSessionShared>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[ivars = DelegateIvars]
        struct UpdaterSessionDelegate;

        unsafe impl NSObjectProtocol for UpdaterSessionDelegate {}

        unsafe impl NSURLSessionDelegate for UpdaterSessionDelegate {
            #[unsafe(method(URLSession:didBecomeInvalidWithError:))]
            fn url_session_did_become_invalid_with_error(
                &self,
                _session: &NSURLSession,
                _error: Option<&NSError>,
            ) {
                let shared = &self.ivars().shared;
                let mut guard = shared
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if !guard.done {
                    if guard.terminal_error.is_none() {
                        guard.terminal_error = Some(SecurityError::new(
                            "UPDATE_NETWORK_ERROR",
                            "NSURLSession invalidated before download completed",
                        ));
                    }
                    guard.done = true;
                    shared.cvar.notify_all();
                }
            }
        }

        unsafe impl NSURLSessionTaskDelegate for UpdaterSessionDelegate {
            #[unsafe(method(URLSession:task:willPerformHTTPRedirection:newRequest:completionHandler:))]
            unsafe fn url_session_will_redirect(
                &self,
                _session: &NSURLSession,
                task: &NSURLSessionTask,
                _response: &NSHTTPURLResponse,
                request: &NSURLRequest,
                completion_handler: &block2::DynBlock<dyn Fn(*mut NSURLRequest)>,
            ) {
                let shared = &self.ivars().shared;
                let allow = {
                    let mut guard = match shared.inner.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if guard.terminal_error.is_some() {
                        false
                    } else if guard.redirects_followed >= MAX_HTTP_REDIRECTS {
                        guard.terminal_error = Some(SecurityError::new(
                            "UPDATE_REDIRECT_REJECTED",
                            "Update HTTP redirect hop limit (3) exceeded",
                        ));
                        false
                    } else {
                        let next_url_str = request
                            .URL()
                            .and_then(|u| u.absoluteString())
                            .map(|s| s.to_string())
                            .unwrap_or_default();
                        match validate_update_url_with_policy(
                            &next_url_str,
                            &guard.policy,
                            "UPDATE_REDIRECT_REJECTED",
                        ) {
                            Ok(_) => {
                                guard.redirects_followed += 1;
                                true
                            }
                            Err(err) => {
                                guard.terminal_error = Some(err);
                                false
                            }
                        }
                    }
                };

                if allow {
                    let req_ptr = request as *const NSURLRequest as *mut NSURLRequest;
                    completion_handler.call((req_ptr,));
                } else {
                    // P1-04: On redirect violation call completion_handler(null) AND task.cancel()
                    // so NSURLSession NEVER treats the 302 response body as a successful download!
                    completion_handler.call((ptr::null_mut(),));
                    task.cancel();
                }
            }

            #[unsafe(method(URLSession:task:didCompleteWithError:))]
            fn url_session_task_did_complete(
                &self,
                _session: &NSURLSession,
                _task: &NSURLSessionTask,
                error: Option<&NSError>,
            ) {
                let shared = &self.ivars().shared;
                let mut guard = shared
                    .inner
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.terminal_error.is_none() {
                    if let Some(ns_err) = error {
                        let code = ns_err.code();
                        guard.terminal_error = Some(SecurityError::new(
                            "UPDATE_NETWORK_ERROR",
                            format!("Update download failed (NSError code {})", code),
                        ));
                    } else if let Err(_) = guard.sink.flush() {
                        guard.terminal_error = Some(SecurityError::new(
                            "UPDATE_IO_ERROR",
                            "Failed to flush downloaded update bytes",
                        ));
                    }
                }
                guard.done = true;
                shared.cvar.notify_all();
            }
        }

        unsafe impl NSURLSessionDataDelegate for UpdaterSessionDelegate {
            #[unsafe(method(URLSession:dataTask:didReceiveResponse:completionHandler:))]
            unsafe fn url_session_did_receive_response(
                &self,
                _session: &NSURLSession,
                _data_task: &NSURLSessionDataTask,
                response: &NSURLResponse,
                completion_handler: &block2::DynBlock<dyn Fn(NSURLSessionResponseDisposition)>,
            ) {
                let shared = &self.ivars().shared;
                let disposition = {
                    let mut guard = match shared.inner.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if guard.terminal_error.is_some() {
                        NSURLSessionResponseDisposition::Cancel
                    } else if let Some(http_resp) = response.downcast_ref::<NSHTTPURLResponse>() {
                        let status = http_resp.statusCode();
                        if status != 200 {
                            guard.terminal_error = Some(SecurityError::new(
                                "UPDATE_HTTP_STATUS_INVALID",
                                format!("Update endpoint returned HTTP status {}", status),
                            ));
                            NSURLSessionResponseDisposition::Cancel
                        } else {
                            let expected = response.expectedContentLength();
                            if expected >= 0 && (expected as u64) > guard.max_bytes {
                                let code = guard.too_large_code;
                                guard.terminal_error = Some(SecurityError::new(
                                    code,
                                    "Update response Content-Length exceeds hard byte limit",
                                ));
                                NSURLSessionResponseDisposition::Cancel
                            } else {
                                NSURLSessionResponseDisposition::Allow
                            }
                        }
                    } else {
                        guard.terminal_error = Some(SecurityError::new(
                            "UPDATE_HTTP_STATUS_INVALID",
                            "Update endpoint returned non-HTTP response",
                        ));
                        NSURLSessionResponseDisposition::Cancel
                    }
                };
                completion_handler.call((disposition,));
            }

            #[unsafe(method(URLSession:dataTask:didReceiveData:))]
            fn url_session_did_receive_data(
                &self,
                _session: &NSURLSession,
                data_task: &NSURLSessionDataTask,
                data: &NSData,
            ) {
                let shared = &self.ivars().shared;
                let chunk = data.to_vec();
                let should_cancel = {
                    let mut guard = match shared.inner.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if guard.terminal_error.is_some() {
                        true
                    } else {
                        let next_total = guard.bytes_written.saturating_add(chunk.len() as u64);
                        if next_total > guard.max_bytes {
                            let code = guard.too_large_code;
                            guard.terminal_error = Some(SecurityError::new(
                                code,
                                "Streaming update payload exceeded hard byte limit",
                            ));
                            true
                        } else {
                            guard.hasher.update(&chunk);
                            if guard.sink.write_all(&chunk).is_err() {
                                guard.terminal_error = Some(SecurityError::new(
                                    "UPDATE_IO_ERROR",
                                    "Failed writing streamed update chunk to staging file",
                                ));
                                true
                            } else {
                                guard.bytes_written = next_total;
                                false
                            }
                        }
                    }
                };
                if should_cancel {
                    data_task.cancel();
                }
            }

            #[unsafe(method(URLSession:dataTask:willCacheResponse:completionHandler:))]
            unsafe fn url_session_will_cache_response(
                &self,
                _session: &NSURLSession,
                _data_task: &NSURLSessionDataTask,
                _proposed_response: &NSCachedURLResponse,
                completion_handler: &block2::DynBlock<dyn Fn(*mut NSCachedURLResponse)>,
            ) {
                // Zero URLCache persistence!
                completion_handler.call((ptr::null_mut(),));
            }
        }
    );

    unsafe impl Send for UpdaterSessionDelegate {}
    unsafe impl Sync for UpdaterSessionDelegate {}

    impl UpdaterSessionDelegate {
        fn new(shared: Arc<StreamSessionShared>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(DelegateIvars { shared });
            unsafe { msg_send![super(this), init] }
        }
    }

    /// RAII guard breaking the `NSURLSession -> delegate` retain cycle unconditionally.
    struct UrlSessionGuard(Retained<NSURLSession>);
    impl Drop for UrlSessionGuard {
        fn drop(&mut self) {
            self.0.invalidateAndCancel();
        }
    }

    fn execute_streaming_request(
        url_str: &str,
        policy: &UrlValidationPolicy,
        max_bytes: u64,
        too_large_code: &'static str,
        sink: StreamSink,
    ) -> Result<(StreamDownloadReceipt, Option<Vec<u8>>), SecurityError> {
        validate_update_url_with_policy(url_str, policy, "UPDATE_URL_NOT_ALLOWLISTED")?;

        let shared = Arc::new(StreamSessionShared {
            inner: Mutex::new(StreamSessionInner {
                policy: policy.clone(),
                max_bytes,
                too_large_code,
                redirects_followed: 0,
                bytes_written: 0,
                hasher: Sha256::new(),
                sink,
                terminal_error: None,
                done: false,
            }),
            cvar: Condvar::new(),
        });

        let ns_url_str = NSString::from_str(url_str);
        let ns_url = NSURL::URLWithString(&ns_url_str).ok_or_else(|| {
            SecurityError::new("UPDATE_URL_NOT_ALLOWLISTED", "NSURL rejected update URL")
        })?;
        let ns_request = NSURLRequest::requestWithURL(&ns_url);

        // P1-04: Ephemeral session with URLCache = None, HTTPCookieStorage = None,
        // 30s request timeout, 300s resource timeout, and default strict TLS validation.
        let config = NSURLSessionConfiguration::ephemeralSessionConfiguration();
        config.setURLCache(None);
        config.setHTTPCookieStorage(None);
        config.setTimeoutIntervalForRequest(30.0);
        config.setTimeoutIntervalForResource(300.0);

        let queue = NSOperationQueue::new();
        queue.setMaxConcurrentOperationCount(1);

        let delegate = UpdaterSessionDelegate::new(Arc::clone(&shared));
        let delegate_proto: &ProtocolObject<dyn NSURLSessionDelegate> =
            ProtocolObject::from_ref(&*delegate);

        let session = unsafe {
            NSURLSession::sessionWithConfiguration_delegate_delegateQueue(
                &config,
                Some(delegate_proto),
                Some(&queue),
            )
        };
        let session_guard = UrlSessionGuard(session);

        let task = session_guard.0.dataTaskWithRequest(&ns_request);
        task.resume();

        let wait_timeout = Duration::from_secs(310);
        let mut guard = shared
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let deadline = std::time::Instant::now() + wait_timeout;
        while !guard.done {
            let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
                task.cancel();
                guard.terminal_error = Some(SecurityError::new(
                    "UPDATE_NETWORK_TIMEOUT",
                    "Update streaming transfer exceeded resource timeout",
                ));
                break;
            };
            let (next_guard, wait_res) = shared
                .cvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard = next_guard;
            if wait_res.timed_out() && !guard.done {
                task.cancel();
                guard.terminal_error = Some(SecurityError::new(
                    "UPDATE_NETWORK_TIMEOUT",
                    "Update streaming transfer exceeded resource timeout",
                ));
                break;
            }
        }

        // Drop session_guard via invalidateAndCancel() BEFORE releasing result.
        let result = if let Some(err) = guard.terminal_error.take() {
            Err(err)
        } else {
            let digest = hex::encode(guard.hasher.clone().finalize());
            let receipt = StreamDownloadReceipt {
                bytes_written: guard.bytes_written,
                sha256_hex: digest,
                redirects_followed: guard.redirects_followed,
            };
            let mem_bytes = match &mut guard.sink {
                StreamSink::Memory(buf) => Some(std::mem::take(buf)),
                StreamSink::File(_) => None,
            };
            Ok((receipt, mem_bytes))
        };
        drop(guard);
        drop(session_guard);
        result
    }

    pub struct MacOsUrlSessionTransport;

    impl UpdaterTransport for MacOsUrlSessionTransport {
        fn fetch_manifest_bytes(
            &self,
            url: &str,
            policy: &UrlValidationPolicy,
            max_bytes: u64,
        ) -> Result<Vec<u8>, SecurityError> {
            let (_receipt, bytes) = execute_streaming_request(
                url,
                policy,
                max_bytes,
                "UPDATE_MANIFEST_TOO_LARGE",
                StreamSink::Memory(Vec::new()),
            )?;
            Ok(bytes.unwrap_or_default())
        }

        fn stream_artifact_to_file(
            &self,
            url: &str,
            dest_file: &Path,
            policy: &UrlValidationPolicy,
            max_bytes: u64,
        ) -> Result<StreamDownloadReceipt, SecurityError> {
            let file = File::create(dest_file).map_err(|_| {
                SecurityError::new("UPDATE_IO_ERROR", "Unable to create staged artifact file")
            })?;
            let (receipt, _) = execute_streaming_request(
                url,
                policy,
                max_bytes,
                "UPDATE_ARTIFACT_TOO_LARGE",
                StreamSink::File(file),
            )?;
            Ok(receipt)
        }
    }
}

pub fn default_updater_transport() -> Arc<dyn UpdaterTransport> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos_url_session::MacOsUrlSessionTransport)
    }
    #[cfg(not(target_os = "macos"))]
    {
        struct UnsupportedTransport;
        impl UpdaterTransport for UnsupportedTransport {
            fn fetch_manifest_bytes(
                &self,
                _url: &str,
                _policy: &UrlValidationPolicy,
                _max_bytes: u64,
            ) -> Result<Vec<u8>, SecurityError> {
                Err(SecurityError::new(
                    "UPDATER_PLATFORM_UNSUPPORTED",
                    "macOS NSURLSession updater transport is only available on macOS",
                ))
            }

            fn stream_artifact_to_file(
                &self,
                _url: &str,
                _dest_file: &Path,
                _policy: &UrlValidationPolicy,
                _max_bytes: u64,
            ) -> Result<StreamDownloadReceipt, SecurityError> {
                Err(SecurityError::new(
                    "UPDATER_PLATFORM_UNSUPPORTED",
                    "macOS NSURLSession updater transport is only available on macOS",
                ))
            }
        }
        Arc::new(UnsupportedTransport)
    }
}
