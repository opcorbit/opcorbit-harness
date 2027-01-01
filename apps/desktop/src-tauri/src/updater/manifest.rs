use super::*;
use crate::ipc_gateway::base64_decode_bounded;
use semver::Version;
use std::net::IpAddr;
use url::{Host, Url};

// ============================================================================
// 2. Strict HTTPS Allowlist & Anti-SSRF URL Validation (`E-W4B-04`, `G-S2-04`)
// ============================================================================

#[derive(Debug, Clone)]
pub enum UrlValidationPolicy {
    ReleaseStrict { allowed_hosts: Vec<String> },
    #[cfg(test)]
    TestLoopbackHttpOnly { allowed_ports: Vec<u16> },
}

fn reject_control_chars(field: &str, value: &str) -> Result<(), SecurityError> {
    if value
        .chars()
        .any(|c| c == '\r' || c == '\n' || c == '\0' || c.is_control())
    {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            format!("Field '{}' contains forbidden control characters", field),
        ));
    }
    Ok(())
}

pub fn validate_release_update_url(raw: &str, allowed_hosts: &[&str]) -> Result<Url, SecurityError> {
    let owned: Vec<String> = allowed_hosts.iter().map(|s| (*s).to_string()).collect();
    validate_update_url_with_policy(
        raw,
        &UrlValidationPolicy::ReleaseStrict {
            allowed_hosts: owned,
        },
        "UPDATE_URL_NOT_ALLOWLISTED",
    )
}

pub fn validate_update_url_with_policy(
    raw: &str,
    policy: &UrlValidationPolicy,
    err_code: &'static str,
) -> Result<Url, SecurityError> {
    if raw.is_empty()
        || raw.len() > 2048
        || raw
            .chars()
            .any(|c| c == '\r' || c == '\n' || c == '\0' || c.is_control() || c.is_whitespace())
        || raw.contains('\\')
    {
        return Err(SecurityError::new(
            err_code,
            "Update URL contains forbidden characters or exceeds length bound",
        ));
    }

    let parsed = Url::parse(raw)
        .map_err(|_| SecurityError::new(err_code, "Update URL failed strict parsing"))?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(SecurityError::new(
            err_code,
            "Update URL must not contain embedded userinfo credentials",
        ));
    }
    if parsed.fragment().is_some() {
        return Err(SecurityError::new(
            err_code,
            "Update URL must not contain fragments",
        ));
    }

    match policy {
        UrlValidationPolicy::ReleaseStrict { allowed_hosts } => {
            if parsed.scheme() != "https" {
                return Err(SecurityError::new(
                    err_code,
                    "Update URL must use strict HTTPS scheme",
                ));
            }
            if !matches!(parsed.port(), None | Some(443)) {
                return Err(SecurityError::new(
                    err_code,
                    "Update URL must use default HTTPS port 443",
                ));
            }
            let domain = match parsed.host() {
                Some(Host::Domain(d)) => d.to_ascii_lowercase(),
                Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) | None => {
                    return Err(SecurityError::new(
                        err_code,
                        "Update URL must not target IP literals or empty host",
                    ));
                }
            };
            if domain.is_empty()
                || domain.ends_with('.')
                || domain == "localhost"
                || domain.ends_with(".localhost")
                || domain.ends_with(".local")
                || domain.ends_with(".internal")
                || domain.ends_with(".home.arpa")
                || domain.parse::<IpAddr>().is_ok()
            {
                return Err(SecurityError::new(
                    err_code,
                    "Update URL host is forbidden (localhost/local/internal/IP)",
                ));
            }
            let matched = allowed_hosts
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(&domain));
            if !matched {
                return Err(SecurityError::new(
                    err_code,
                    "Update URL host is not in the compile-time allowlist",
                ));
            }
            Ok(parsed)
        }
        #[cfg(test)]
        UrlValidationPolicy::TestLoopbackHttpOnly { allowed_ports } => {
            if parsed.scheme() != "http" {
                return Err(SecurityError::new(
                    err_code,
                    "Test loopback transport requires http://127.0.0.1",
                ));
            }
            match parsed.host() {
                Some(Host::Ipv4(ip)) if ip.is_loopback() => {}
                _ => {
                    return Err(SecurityError::new(
                        err_code,
                        "Test loopback policy rejects non-loopback host",
                    ));
                }
            }
            let Some(port) = parsed.port() else {
                return Err(SecurityError::new(
                    err_code,
                    "Test loopback policy requires explicit ephemeral port",
                ));
            };
            if !allowed_ports.contains(&port) {
                return Err(SecurityError::new(
                    err_code,
                    "Test loopback redirect target port is not allowlisted",
                ));
            }
            Ok(parsed)
        }
    }
}

// ============================================================================
// 3. Manifest Validation, Injective Canonical Payload & OS ECDSA P-256 (`E-W4B-02`, `E-W4B-05`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedUpdateManifest {
    pub channel: String,
    pub version: String,
    pub pub_date: String,
    pub min_os_version: String,
    pub bundle_id: String,
    pub arch: String,
    pub artifact_url: String,
    pub artifact_sha256: String,
    pub artifact_size_bytes: u64,
    pub signature_alg: String,
    pub signature_b64: String,
    #[serde(default)]
    pub release_notes: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct OsVersionTriplet {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

pub fn parse_os_version_triplet(raw: &str) -> Result<OsVersionTriplet, SecurityError> {
    reject_control_chars("min_os_version", raw)?;
    if raw.is_empty() || raw.len() > 24 {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "min_os_version must be 1..=24 characters",
        ));
    }
    let parts: Vec<&str> = raw.split('.').collect();
    if !(parts.len() == 2 || parts.len() == 3) {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "min_os_version must have 2 or 3 dotted numeric segments",
        ));
    }
    let mut nums = [0u64; 3];
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() || part.len() > 4 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(SecurityError::new(
                "UPDATE_MANIFEST_INVALID",
                "min_os_version segments must be ASCII digits",
            ));
        }
        nums[idx] = part.parse::<u64>().map_err(|_| {
            SecurityError::new("UPDATE_MANIFEST_INVALID", "Invalid min_os_version number")
        })?;
    }
    Ok(OsVersionTriplet {
        major: nums[0],
        minor: nums[1],
        patch: nums[2],
    })
}

fn validate_iso8601_utc(raw: &str) -> Result<(), SecurityError> {
    reject_control_chars("pub_date", raw)?;
    let bytes = raw.as_bytes();
    // Accept `YYYY-MM-DDTHH:MM:SSZ` (20 bytes) or `YYYY-MM-DDTHH:MM:SS.<1..=6 digits>Z`
    if bytes.len() < 20 || bytes.len() > 27 || *bytes.last().unwrap_or(&0) != b'Z' {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "pub_date must be strict ISO-8601 UTC (YYYY-MM-DDTHH:MM:SSZ)",
        ));
    }
    let is_digit = |idx: usize| bytes[idx].is_ascii_digit();
    let base_ok = is_digit(0)
        && is_digit(1)
        && is_digit(2)
        && is_digit(3)
        && bytes[4] == b'-'
        && is_digit(5)
        && is_digit(6)
        && bytes[7] == b'-'
        && is_digit(8)
        && is_digit(9)
        && bytes[10] == b'T'
        && is_digit(11)
        && is_digit(12)
        && bytes[13] == b':'
        && is_digit(14)
        && is_digit(15)
        && bytes[16] == b':'
        && is_digit(17)
        && is_digit(18);
    if !base_ok {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "pub_date does not match ISO-8601 UTC syntax",
        ));
    }
    if bytes.len() > 20 {
        if bytes[19] != b'.' {
            return Err(SecurityError::new(
                "UPDATE_MANIFEST_INVALID",
                "pub_date fractional seconds syntax is invalid",
            ));
        }
        let frac = &bytes[20..bytes.len() - 1];
        if frac.is_empty() || frac.len() > 6 || !frac.iter().all(u8::is_ascii_digit) {
            return Err(SecurityError::new(
                "UPDATE_MANIFEST_INVALID",
                "pub_date fractional digits are invalid",
            ));
        }
    }
    let year: u32 = raw[0..4].parse().unwrap_or(0);
    let month: u32 = raw[5..7].parse().unwrap_or(0);
    let day: u32 = raw[8..10].parse().unwrap_or(0);
    let hour: u32 = raw[11..13].parse().unwrap_or(99);
    let min: u32 = raw[14..16].parse().unwrap_or(99);
    let sec: u32 = raw[17..19].parse().unwrap_or(99);
    if !(2020..=2199).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || min > 59
        || sec > 60
    {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "pub_date calendar fields are out of valid range",
        ));
    }
    Ok(())
}

/// Validates ASN.1 DER X9.62 `ECDSA-Sig-Value ::= SEQUENCE { r INTEGER, s INTEGER }`.
/// Rejects raw 64-byte `(r || s)` signatures and malformed DER framing before Security.framework.
pub fn validate_der_ecdsa_signature_structure(sig: &[u8]) -> Result<(), SecurityError> {
    if sig.len() < 8 || sig.len() > 72 || sig[0] != 0x30 {
        return Err(SecurityError::new(
            "UPDATE_SIGNATURE_INVALID",
            "ECDSA signature must be a valid ASN.1 DER SEQUENCE",
        ));
    }
    let seq_len = sig[1] as usize;
    if seq_len >= 0x80 || 2 + seq_len != sig.len() {
        return Err(SecurityError::new(
            "UPDATE_SIGNATURE_INVALID",
            "ECDSA DER SEQUENCE length mismatch",
        ));
    }
    let mut pos = 2usize;
    for _ in 0..2 {
        if pos + 2 > sig.len() || sig[pos] != 0x02 {
            return Err(SecurityError::new(
                "UPDATE_SIGNATURE_INVALID",
                "ECDSA DER component must be an INTEGER",
            ));
        }
        let int_len = sig[pos + 1] as usize;
        pos += 2;
        if int_len == 0 || int_len > 33 || pos + int_len > sig.len() {
            return Err(SecurityError::new(
                "UPDATE_SIGNATURE_INVALID",
                "ECDSA DER INTEGER length out of P-256 bounds",
            ));
        }
        let int_bytes = &sig[pos..pos + int_len];
        // DER minimal positive integer check
        if int_bytes[0] & 0x80 != 0 {
            return Err(SecurityError::new(
                "UPDATE_SIGNATURE_INVALID",
                "ECDSA DER INTEGER must be non-negative",
            ));
        }
        if int_len > 1 && int_bytes[0] == 0x00 && (int_bytes[1] & 0x80 == 0) {
            return Err(SecurityError::new(
                "UPDATE_SIGNATURE_INVALID",
                "ECDSA DER INTEGER has non-minimal leading zero",
            ));
        }
        pos += int_len;
    }
    if pos != sig.len() {
        return Err(SecurityError::new(
            "UPDATE_SIGNATURE_INVALID",
            "ECDSA DER signature contains trailing bytes",
        ));
    }
    Ok(())
}

pub fn sanitize_release_notes(raw: Option<&str>) -> String {
    let Some(s) = raw else {
        return String::new();
    };
    let mut out = String::new();
    for ch in s.chars() {
        if ch == '\n' || !ch.is_control() {
            if out.chars().count() >= MAX_RELEASE_NOTES_CHARS {
                break;
            }
            out.push(ch);
        }
    }
    out.trim().to_string()
}

/// Validates ALL manifest fields BEFORE constructing the 10-line injective canonical payload.
pub fn build_canonical_manifest_payload(
    manifest: &SignedUpdateManifest,
    url_policy: &UrlValidationPolicy,
    host_arch: &str,
) -> Result<(String, Version, OsVersionTriplet, Vec<u8>), SecurityError> {
    reject_control_chars("channel", &manifest.channel)?;
    reject_control_chars("version", &manifest.version)?;
    reject_control_chars("pub_date", &manifest.pub_date)?;
    reject_control_chars("min_os_version", &manifest.min_os_version)?;
    reject_control_chars("bundle_id", &manifest.bundle_id)?;
    reject_control_chars("arch", &manifest.arch)?;
    reject_control_chars("artifact_url", &manifest.artifact_url)?;
    reject_control_chars("artifact_sha256", &manifest.artifact_sha256)?;
    reject_control_chars("signature_alg", &manifest.signature_alg)?;
    reject_control_chars("signature_b64", &manifest.signature_b64)?;

    if manifest.channel.is_empty()
        || manifest.channel.len() > 24
        || !manifest
            .channel
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
    {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest channel must match ^[a-z0-9_-]{1,24}$",
        ));
    }

    if manifest.version.len() > 64 || manifest.version != manifest.version.trim() {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest version is malformed",
        ));
    }
    let parsed_version = Version::parse(&manifest.version).map_err(|_| {
        SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest version must be valid SemVer 2.0.0",
        )
    })?;

    validate_iso8601_utc(&manifest.pub_date)?;
    let min_os = parse_os_version_triplet(&manifest.min_os_version)?;

    if manifest.bundle_id != UPDATER_BUNDLE_ID {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest bundle_id does not match com.opcorbit.harness.desktop",
        ));
    }

    if !matches!(manifest.arch.as_str(), "aarch64" | "x86_64" | "universal") {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest arch must be one of aarch64, x86_64, universal",
        ));
    }
    if manifest.arch != "universal" && manifest.arch != host_arch {
        return Err(SecurityError::new(
            "UPDATE_ARCH_MISMATCH",
            "Manifest arch is incompatible with current CPU architecture",
        ));
    }

    validate_update_url_with_policy(
        &manifest.artifact_url,
        url_policy,
        "UPDATE_URL_NOT_ALLOWLISTED",
    )?;

    if manifest.artifact_sha256.len() != 64
        || !manifest
            .artifact_sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest artifact_sha256 must be lowercase 64-char SHA-256 hex",
        ));
    }

    if manifest.artifact_size_bytes == 0 || manifest.artifact_size_bytes > MAX_ARTIFACT_BYTES {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest artifact_size_bytes is outside allowed 1..=256 MiB bounds",
        ));
    }

    if manifest.signature_alg != UPDATER_SIGNATURE_ALG {
        return Err(SecurityError::new(
            "UPDATE_MANIFEST_INVALID",
            "Manifest signature_alg must be ecdsa-p256-sha256-x962",
        ));
    }

    if manifest.signature_b64.is_empty()
        || manifest
            .signature_b64
            .bytes()
            .any(|b| b.is_ascii_whitespace())
    {
        return Err(SecurityError::new(
            "UPDATE_SIGNATURE_INVALID",
            "Manifest signature_b64 must be compact non-empty Base64",
        ));
    }
    let sig_der = base64_decode_bounded(&manifest.signature_b64, 128).map_err(|_| {
        SecurityError::new(
            "UPDATE_SIGNATURE_INVALID",
            "Manifest signature_b64 failed bounded Base64 decoding",
        )
    })?;
    validate_der_ecdsa_signature_structure(&sig_der)?;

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

    Ok((canonical, parsed_version, min_os, sig_der))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionCompareDecision {
    UpgradeAvailable,
    UpToDate,
}

pub fn evaluate_version_and_os_gates(
    current_version_str: &str,
    candidate_version: &Version,
    min_os_version: OsVersionTriplet,
    current_os_version: OsVersionTriplet,
) -> Result<VersionCompareDecision, SecurityError> {
    let current = Version::parse(current_version_str).map_err(|_| {
        SecurityError::new(
            "UPDATE_CURRENT_VERSION_INVALID",
            "Current application version is not valid SemVer",
        )
    })?;
    // PR-B-P1-05: Strict SemVer 2.0.0 precedence comparison (build metadata ignored per §10).
    match candidate_version.cmp_precedence(&current) {
        std::cmp::Ordering::Less => {
            return Err(SecurityError::new(
                "UPDATE_DOWNGRADE_REJECTED",
                "Update candidate version is lower than the currently running version",
            ));
        }
        std::cmp::Ordering::Equal => {
            return Ok(VersionCompareDecision::UpToDate);
        }
        std::cmp::Ordering::Greater => {}
    }
    if current_os_version < min_os_version {
        return Err(SecurityError::new(
            "UPDATE_OS_VERSION_UNSUPPORTED",
            "Current macOS version does not satisfy update min_os_version requirement",
        ));
    }
    Ok(VersionCompareDecision::UpgradeAvailable)
}

#[cfg(target_os = "macos")]
pub fn current_macos_version() -> OsVersionTriplet {
    let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    OsVersionTriplet {
        major: v.majorVersion.max(0) as u64,
        minor: v.minorVersion.max(0) as u64,
        patch: v.patchVersion.max(0) as u64,
    }
}

#[cfg(not(target_os = "macos"))]
pub fn current_macos_version() -> OsVersionTriplet {
    OsVersionTriplet {
        major: 13,
        minor: 0,
        patch: 0,
    }
}
