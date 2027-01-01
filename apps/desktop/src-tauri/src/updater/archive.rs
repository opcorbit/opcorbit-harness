use super::*;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

// ============================================================================
// 6. Pre-Extract Pure-Rust ZIP + macOS System `libz` Real Inflation Gate (`P0-03`, `R2-P1-01`)
// ============================================================================

#[cfg(target_os = "macos")]
pub(crate) mod libz_native {
    use super::*;
    use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};

    pub const Z_NO_FLUSH: c_int = 0;
    #[cfg(test)]
    pub const Z_FINISH: c_int = 4;
    pub const Z_OK: c_int = 0;
    pub const Z_STREAM_END: c_int = 1;
    #[cfg(test)]
    pub const Z_DEFLATED: c_int = 8;

    const ZLIB_VERSION_CSTR: &[u8] = b"1.2.12\0";

    #[repr(C)]
    pub struct ZStream {
        pub next_in: *const u8,
        pub avail_in: c_uint,
        pub total_in: c_ulong,
        pub next_out: *mut u8,
        pub avail_out: c_uint,
        pub total_out: c_ulong,
        pub msg: *const c_char,
        pub state: *mut c_void,
        pub zalloc: *const c_void,
        pub zfree: *const c_void,
        pub opaque: *mut c_void,
        pub data_type: c_int,
        pub adler: c_ulong,
        pub reserved: c_ulong,
    }

    impl Default for ZStream {
        fn default() -> Self {
            Self {
                next_in: std::ptr::null(),
                avail_in: 0,
                total_in: 0,
                next_out: std::ptr::null_mut(),
                avail_out: 0,
                total_out: 0,
                msg: std::ptr::null(),
                state: std::ptr::null_mut(),
                zalloc: std::ptr::null(),
                zfree: std::ptr::null(),
                opaque: std::ptr::null_mut(),
                data_type: 0,
                adler: 0,
                reserved: 0,
            }
        }
    }

    #[link(name = "z")]
    extern "C" {
        fn inflateInit2_(
            strm: *mut ZStream,
            window_bits: c_int,
            version: *const c_char,
            stream_size: c_int,
        ) -> c_int;
        fn inflate(strm: *mut ZStream, flush: c_int) -> c_int;
        fn inflateEnd(strm: *mut ZStream) -> c_int;

        #[cfg(test)]
        fn deflateInit2_(
            strm: *mut ZStream,
            level: c_int,
            method: c_int,
            window_bits: c_int,
            mem_level: c_int,
            strategy: c_int,
            version: *const c_char,
            stream_size: c_int,
        ) -> c_int;
        #[cfg(test)]
        fn deflate(strm: *mut ZStream, flush: c_int) -> c_int;
        #[cfg(test)]
        fn deflateEnd(strm: *mut ZStream) -> c_int;
    }

    /// RAII guard unconditionally calling `inflateEnd` on drop.
    /// Uses heap-pinned `Box<ZStream>` so `strm` NEVER moves in memory after `inflateInit2_`.
    struct InflateGuard {
        strm: Box<ZStream>,
        initialized: bool,
    }

    impl InflateGuard {
        fn new_raw_deflate() -> Result<Self, SecurityError> {
            let mut strm = Box::new(ZStream::default());
            // windowBits = -15 => raw DEFLATE stream (ZIP method 8, no zlib/gzip wrapper)
            let rc = unsafe {
                inflateInit2_(
                    strm.as_mut() as *mut ZStream,
                    -15,
                    ZLIB_VERSION_CSTR.as_ptr() as *const c_char,
                    std::mem::size_of::<ZStream>() as c_int,
                )
            };
            if rc != Z_OK {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    format!("Failed to initialize system libz raw DEFLATE inflater (rc {})", rc),
                ));
            }
            Ok(Self {
                strm,
                initialized: true,
            })
        }
    }

    impl Drop for InflateGuard {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    inflateEnd(self.strm.as_mut() as *mut ZStream);
                }
            }
        }
    }

    /// Streams raw DEFLATE bytes from `file` (exact length `compressed_len`) through system `libz`,
    /// counting **actual inflated bytes** and aborting IMMEDIATELY the instant
    /// `cumulative_inflated + entry_inflated > max_uncompressed_bytes` (`R2-P1-01`).
    pub fn inflate_and_count_raw_deflate(
        file: &mut File,
        compressed_len: u64,
        cumulative_before_entry: u64,
        max_uncompressed_bytes: u64,
        capture_cap: Option<usize>,
    ) -> Result<(u64, Vec<u8>), SecurityError> {
        let mut guard = InflateGuard::new_raw_deflate()?;
        let mut in_buf = [0u8; 16 * 1024];
        let mut out_buf = [0u8; 32 * 1024];
        let mut remaining_in = compressed_len;
        let mut entry_actual_out: u64 = 0;
        let mut captured = Vec::new();

        loop {
            if guard.strm.avail_in == 0 && remaining_in > 0 {
                let to_read = (remaining_in as usize).min(in_buf.len());
                file.read_exact(&mut in_buf[..to_read]).map_err(|_| {
                    SecurityError::new(
                        "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                        "Truncated compressed ZIP entry stream",
                    )
                })?;
                remaining_in -= to_read as u64;
                guard.strm.next_in = in_buf.as_ptr();
                guard.strm.avail_in = to_read as c_uint;
            }

            guard.strm.next_out = out_buf.as_mut_ptr();
            guard.strm.avail_out = out_buf.len() as c_uint;

            let rc = unsafe { inflate(guard.strm.as_mut() as *mut ZStream, Z_NO_FLUSH) };
            let produced = out_buf.len() - (guard.strm.avail_out as usize);
            if produced > 0 {
                entry_actual_out = entry_actual_out
                    .checked_add(produced as u64)
                    .ok_or_else(|| {
                        SecurityError::new(
                            "UPDATE_ARCHIVE_TOO_LARGE",
                            "Actual inflated ZIP size overflowed hard limit",
                        )
                    })?;
                let new_cumulative = cumulative_before_entry
                    .checked_add(entry_actual_out)
                    .ok_or_else(|| {
                        SecurityError::new(
                            "UPDATE_ARCHIVE_TOO_LARGE",
                            "Cumulative inflated ZIP size overflowed hard limit",
                        )
                    })?;
                if new_cumulative > max_uncompressed_bytes {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_TOO_LARGE",
                        "Real DEFLATE inflated byte count exceeded archive cap before extraction",
                    ));
                }
                if let Some(cap) = capture_cap {
                    if captured.len().saturating_add(produced) > cap {
                        return Err(SecurityError::new(
                            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                            "ZIP symlink target payload exceeds safe length cap",
                        ));
                    }
                    captured.extend_from_slice(&out_buf[..produced]);
                }
            }

            if rc == Z_STREAM_END {
                break;
            }
            if rc != Z_OK {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    format!("Corrupt DEFLATE stream in update archive (libz rc {})", rc),
                ));
            }
            if produced == 0 && guard.strm.avail_in == 0 && remaining_in == 0 {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    "Truncated DEFLATE stream ended before Z_STREAM_END",
                ));
            }
        }

        Ok((entry_actual_out, captured))
    }

    #[cfg(test)]
    pub fn raw_deflate_compress(input: &[u8]) -> Vec<u8> {
        let mut strm = ZStream::default();
        let rc = unsafe {
            deflateInit2_(
                &mut strm,
                9,
                Z_DEFLATED,
                -15,
                8,
                0,
                ZLIB_VERSION_CSTR.as_ptr() as *const c_char,
                std::mem::size_of::<ZStream>() as c_int,
            )
        };
        assert_eq!(rc, Z_OK, "deflateInit2_ failed");

        struct DeflateGuard<'a>(&'a mut ZStream);
        impl Drop for DeflateGuard<'_> {
            fn drop(&mut self) {
                unsafe {
                    deflateEnd(self.0);
                }
            }
        }
        let guard = DeflateGuard(&mut strm);
        guard.0.next_in = input.as_ptr();
        guard.0.avail_in = input.len() as c_uint;

        let mut out = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        loop {
            guard.0.next_out = chunk.as_mut_ptr();
            guard.0.avail_out = chunk.len() as c_uint;
            let status = unsafe { deflate(guard.0, Z_FINISH) };
            let written = chunk.len() - (guard.0.avail_out as usize);
            out.extend_from_slice(&chunk[..written]);
            if status == Z_STREAM_END {
                break;
            }
            assert_eq!(status, Z_OK, "deflate failed with {}", status);
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipPreflightSummary {
    pub root_app_name: String,
    pub entry_count: usize,
    pub total_actual_uncompressed_bytes: u64,
    pub symlink_count: usize,
}

#[derive(Debug, Clone)]
struct CentralDirectoryEntry {
    name: String,
    normalized_path: String,
    flags: u16,
    method: u16,
    crc32: u32,
    comp_size: u64,
    uncomp_size: u64,
    is_symlink: bool,
    local_header_offset: u64,
}

fn read_u16_le(slice: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([slice[off], slice[off + 1]])
}

fn read_u32_le(slice: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([slice[off], slice[off + 1], slice[off + 2], slice[off + 3]])
}

/// Validates a relative symlink target inside `<root_app_name>/` strictly without filesystem access.
fn validate_symlink_target_confined(
    root_app_name: &str,
    entry_normalized_path: &str,
    raw_target: &[u8],
) -> Result<(), SecurityError> {
    let target = std::str::from_utf8(raw_target).map_err(|_| {
        SecurityError::new(
            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
            "ZIP symlink target is not valid UTF-8",
        )
    })?;
    if target.is_empty()
        || target.starts_with('/')
        || target.contains('\0')
        || target.contains('\\')
    {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
            "ZIP symlink target must be a safe non-empty relative path",
        ));
    }

    // Start from parent directory of `entry_normalized_path`
    let mut stack: Vec<&str> = entry_normalized_path.split('/').collect();
    if stack.is_empty() || stack[0] != root_app_name {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
            "ZIP symlink entry is outside root .app bundle",
        ));
    }
    stack.pop(); // parent dir of the symlink itself

    for seg in target.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            // Cannot pop past `<root_app_name>`!
            if stack.len() <= 1 {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                    "ZIP symlink target escapes root .app bundle",
                ));
            }
            stack.pop();
        } else {
            stack.push(seg);
        }
    }

    if stack.first().copied() != Some(root_app_name) {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
            "ZIP symlink resolved outside root .app bundle",
        ));
    }
    Ok(())
}

fn validate_and_normalize_zip_entry_path(
    raw_name: &str,
    expected_root_app: &mut Option<String>,
) -> Result<String, SecurityError> {
    if raw_name.is_empty()
        || raw_name.len() > 1024
        || raw_name.starts_with('/')
        || raw_name.contains('\\')
        || raw_name.contains('\0')
        || raw_name.chars().any(char::is_control)
    {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP entry path contains forbidden characters or leading slash",
        ));
    }

    let trimmed = raw_name.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP entry path is empty after trimming trailing slash",
        ));
    }

    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP entry path contains path traversal or empty segment",
            ));
        }
        if seg == "__MACOSX" || seg.starts_with("._") {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP archive contains forbidden __MACOSX or AppleDouble ._* entry",
            ));
        }
        segments.push(seg);
    }

    let top = segments[0];
    if !top.ends_with(".app") || top == ".app" {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP archive root must be a single <AppName>.app directory",
        ));
    }
    match expected_root_app {
        Some(existing) if existing != top => {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP archive contains multiple top-level directories outside single .app root",
            ));
        }
        None => {
            *expected_root_app = Some(top.to_string());
        }
        _ => {}
    }

    Ok(segments.join("/"))
}

/// Pure-Rust ZIP EOCD + Central Directory + Local File Header + macOS `libz` Real Inflation Gate.
/// Executed STRICTLY BEFORE `/usr/bin/ditto -xk --noqtn --norsrc` touches disk (`P0-03`, `R2-P1-01`).
pub fn preflight_verify_zip_archive(
    zip_path: &Path,
    max_uncompressed_bytes: u64,
) -> Result<ZipPreflightSummary, SecurityError> {
    let mut file = File::open(zip_path).map_err(|_| {
        SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "Failed to open staged update ZIP archive",
        )
    })?;
    let file_len = file
        .metadata()
        .map_err(|_| {
            SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Failed to stat staged update ZIP archive",
            )
        })?
        .len();
    if file_len < 22 || file_len > MAX_ARTIFACT_BYTES {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "Staged update ZIP size is outside valid bounds",
        ));
    }

    // 1. Locate End of Central Directory (EOCD: 0x06054b50)
    let tail_len = file_len.min(22 + 65_535) as usize;
    let tail_start = file_len - (tail_len as u64);
    file.seek(SeekFrom::Start(tail_start)).map_err(|_| {
        SecurityError::new("UPDATE_ARCHIVE_BOMB_OR_INVALID", "Failed to seek ZIP tail")
    })?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail).map_err(|_| {
        SecurityError::new("UPDATE_ARCHIVE_BOMB_OR_INVALID", "Failed to read ZIP tail")
    })?;

    let mut eocd_rel: Option<usize> = None;
    for pos in (0..=tail_len - 22).rev() {
        if read_u32_le(&tail, pos) == 0x0605_4b50 {
            let comment_len = read_u16_le(&tail, pos + 20) as usize;
            if pos + 22 + comment_len == tail_len {
                eocd_rel = Some(pos);
                break;
            }
        }
    }
    let eocd_pos = eocd_rel.ok_or_else(|| {
        SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP End of Central Directory (EOCD) signature not found",
        )
    })?;
    let eocd_abs_offset = tail_start + (eocd_pos as u64);

    let disk_num = read_u16_le(&tail, eocd_pos + 4);
    let cd_disk = read_u16_le(&tail, eocd_pos + 6);
    let entries_on_disk = read_u16_le(&tail, eocd_pos + 8);
    let total_entries = read_u16_le(&tail, eocd_pos + 10);
    let cd_size = read_u32_le(&tail, eocd_pos + 12) as u64;
    let cd_offset = read_u32_le(&tail, eocd_pos + 16) as u64;

    if disk_num != 0 || cd_disk != 0 || entries_on_disk != total_entries {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "Multi-disk ZIP archives are rejected",
        ));
    }
    if total_entries == 0xFFFF || cd_size == 0xFFFF_FFFF || cd_offset == 0xFFFF_FFFF {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP64 archives are rejected fail-closed",
        ));
    }
    let entry_count = total_entries as usize;
    if entry_count == 0 || entry_count > MAX_ARCHIVE_ENTRIES {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP archive entry count is zero or exceeds hard limit (20,000)",
        ));
    }
    let cd_end = cd_offset.checked_add(cd_size).ok_or_else(|| {
        SecurityError::new("UPDATE_ARCHIVE_BOMB_OR_INVALID", "ZIP CD offset overflow")
    })?;
    if cd_end > eocd_abs_offset || cd_size > 32 * 1024 * 1024 {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP Central Directory extends past EOCD or exceeds memory cap",
        ));
    }

    // 2. Parse Central Directory completely
    file.seek(SeekFrom::Start(cd_offset)).map_err(|_| {
        SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "Failed to seek ZIP Central Directory",
        )
    })?;
    let mut cd_bytes = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd_bytes).map_err(|_| {
        SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "Failed to read ZIP Central Directory",
        )
    })?;

    let mut entries = Vec::with_capacity(entry_count);
    let mut seen_paths = HashSet::with_capacity(entry_count);
    let mut symlink_paths = HashSet::new();
    let mut root_app_name: Option<String> = None;
    let mut declared_total_uncomp: u64 = 0;
    let mut cursor = 0usize;

    for _ in 0..entry_count {
        if cursor + 46 > cd_bytes.len() || read_u32_le(&cd_bytes, cursor) != 0x0201_4b50 {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Corrupt ZIP Central Directory record signature",
            ));
        }
        let version_made_by = read_u16_le(&cd_bytes, cursor + 4);
        let flags = read_u16_le(&cd_bytes, cursor + 8);
        let method = read_u16_le(&cd_bytes, cursor + 10);
        let crc32 = read_u32_le(&cd_bytes, cursor + 16);
        let comp_size = read_u32_le(&cd_bytes, cursor + 20) as u64;
        let uncomp_size = read_u32_le(&cd_bytes, cursor + 24) as u64;
        let name_len = read_u16_le(&cd_bytes, cursor + 28) as usize;
        let extra_len = read_u16_le(&cd_bytes, cursor + 30) as usize;
        let comment_len = read_u16_le(&cd_bytes, cursor + 32) as usize;
        let external_attrs = read_u32_le(&cd_bytes, cursor + 38);
        let local_header_offset = read_u32_le(&cd_bytes, cursor + 42) as u64;

        if flags & 0x0001 != 0 {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Encrypted ZIP entries are rejected",
            ));
        }
        if method != 0 && method != 8 {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_UNSUPPORTED_METHOD",
                format!("Unsupported ZIP compression method {} (only Stored/DEFLATE allowed)", method),
            ));
        }

        let name_start = cursor + 46;
        let name_end = name_start + name_len;
        let record_end = name_end + extra_len + comment_len;
        if record_end > cd_bytes.len() {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP Central Directory entry extends past CD bounds",
            ));
        }
        let raw_name = std::str::from_utf8(&cd_bytes[name_start..name_end]).map_err(|_| {
            SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP entry filename is not valid UTF-8",
            )
        })?;
        let normalized_path = validate_and_normalize_zip_entry_path(raw_name, &mut root_app_name)?;
        if !seen_paths.insert(normalized_path.clone()) {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP archive contains duplicate entry paths",
            ));
        }

        // Check Unix file mode bits (external_attrs >> 16)
        let unix_mode = (external_attrs >> 16) & 0xFFFF;
        let file_type = unix_mode & 0o170000;
        let mut is_symlink = false;
        if (version_made_by >> 8) == 3 || file_type != 0 {
            if file_type != 0 {
                match file_type {
                    0o100000 | 0o040000 => {} // regular file or directory
                    0o120000 => {
                        is_symlink = true;
                        symlink_paths.insert(normalized_path.clone());
                    }
                    _ => {
                        return Err(SecurityError::new(
                            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                            "ZIP archive contains forbidden Unix special file mode (FIFO/device/socket)",
                        ));
                    }
                }
            }
            if unix_mode & 0o7000 != 0 {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    "ZIP archive contains forbidden setuid/setgid/sticky mode bits",
                ));
            }
        }

        declared_total_uncomp = declared_total_uncomp
            .checked_add(uncomp_size)
            .ok_or_else(|| {
                SecurityError::new(
                    "UPDATE_ARCHIVE_TOO_LARGE",
                    "Declared ZIP uncompressed size overflowed",
                )
            })?;
        if declared_total_uncomp > max_uncompressed_bytes {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_TOO_LARGE",
                "Declared ZIP uncompressed size exceeds archive cap",
            ));
        }

        entries.push(CentralDirectoryEntry {
            name: raw_name.to_string(),
            normalized_path,
            flags,
            method,
            crc32,
            comp_size,
            uncomp_size,
            is_symlink,
            local_header_offset,
        });
        cursor = record_end;
    }

    if cursor != cd_bytes.len() {
        return Err(SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP Central Directory has trailing unparsed bytes",
        ));
    }

    let root_app_name = root_app_name.ok_or_else(|| {
        SecurityError::new(
            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
            "ZIP archive has no valid root .app directory",
        )
    })?;

    // 3. Order-independent Symlink-Follow Write-Through Gate (`P0-03`):
    // Reject ANY entry whose strict ancestor path matches a declared `S_IFLNK` entry!
    if !symlink_paths.is_empty() {
        for entry in &entries {
            let mut prefix = String::new();
            let segments: Vec<&str> = entry.normalized_path.split('/').collect();
            for seg in &segments[..segments.len().saturating_sub(1)] {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(seg);
                if symlink_paths.contains(&prefix) {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                        "ZIP archive attempts symlink-follow write-through under an S_IFLNK ancestor",
                    ));
                }
            }
        }
    }

    // 4. Local File Header Cross-Check + Real Inflation Byte Cap via macOS `libz` (`R2-P1-01`):
    let mut actual_cumulative_inflated: u64 = 0;
    for entry in &entries {
        if entry.local_header_offset.checked_add(30).is_none_or(|end| end > cd_offset) {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP local file header offset is out of archive bounds",
            ));
        }
        file.seek(SeekFrom::Start(entry.local_header_offset))
            .map_err(|_| {
                SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    "Failed to seek ZIP local file header",
                )
            })?;
        let mut lfh = [0u8; 30];
        file.read_exact(&mut lfh).map_err(|_| {
            SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Failed to read ZIP local file header",
            )
        })?;
        if read_u32_le(&lfh, 0) != 0x0403_4b50 {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Corrupt ZIP local file header signature",
            ));
        }
        let lfh_flags = read_u16_le(&lfh, 6);
        // G-PRB-S2-12: Reject LFH encryption bit independently of Central Directory flags.
        if lfh_flags & 0x0001 != 0 {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Encrypted ZIP local file header entries are rejected",
            ));
        }
        let lfh_method = read_u16_le(&lfh, 8);
        let lfh_crc32 = read_u32_le(&lfh, 14);
        let lfh_comp_size = read_u32_le(&lfh, 18) as u64;
        let lfh_uncomp_size = read_u32_le(&lfh, 22) as u64;
        let lfh_name_len = read_u16_le(&lfh, 26) as usize;
        let lfh_extra_len = read_u16_le(&lfh, 28) as usize;

        if lfh_method != entry.method || lfh_name_len != entry.name.len() {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP local file header disagrees with Central Directory metadata",
            ));
        }
        if (lfh_flags & 0x0008) == 0 && (entry.flags & 0x0008) == 0 {
            if lfh_comp_size != entry.comp_size
                || lfh_uncomp_size != entry.uncomp_size
                || lfh_crc32 != entry.crc32
            {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_SIZE_MISMATCH",
                    "ZIP local file header size/CRC disagrees with Central Directory",
                ));
            }
        }

        let mut lfh_name = vec![0u8; lfh_name_len];
        file.read_exact(&mut lfh_name).map_err(|_| {
            SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Failed to read ZIP local file header filename",
            )
        })?;
        if lfh_name.as_slice() != entry.name.as_bytes() {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP local file header filename disagrees with Central Directory",
            ));
        }

        let data_offset = entry
            .local_header_offset
            .checked_add(30)
            .and_then(|v| v.checked_add(lfh_name_len as u64))
            .and_then(|v| v.checked_add(lfh_extra_len as u64))
            .ok_or_else(|| {
                SecurityError::new(
                    "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                    "ZIP entry data offset overflow",
                )
            })?;
        let data_end = data_offset.checked_add(entry.comp_size).ok_or_else(|| {
            SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP entry data end overflow",
            )
        })?;
        if data_end > cd_offset {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "ZIP entry compressed stream overlaps Central Directory",
            ));
        }

        file.seek(SeekFrom::Start(data_offset)).map_err(|_| {
            SecurityError::new(
                "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                "Failed to seek ZIP entry payload",
            )
        })?;

        let (entry_actual_out, symlink_target_bytes) = match entry.method {
            0 => {
                // Stored: compressed length MUST equal declared uncompressed length!
                if entry.comp_size != entry.uncomp_size {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_SIZE_MISMATCH",
                        "Stored ZIP entry compressed size differs from declared uncompressed size",
                    ));
                }
                let next_cum = actual_cumulative_inflated
                    .checked_add(entry.comp_size)
                    .ok_or_else(|| {
                        SecurityError::new(
                            "UPDATE_ARCHIVE_TOO_LARGE",
                            "Actual ZIP uncompressed size overflowed cap",
                        )
                    })?;
                if next_cum > max_uncompressed_bytes {
                    return Err(SecurityError::new(
                        "UPDATE_ARCHIVE_TOO_LARGE",
                        "Actual ZIP uncompressed size exceeded archive cap before extraction",
                    ));
                }
                let target_bytes = if entry.is_symlink {
                    if entry.comp_size > 4096 {
                        return Err(SecurityError::new(
                            "UPDATE_ARCHIVE_SYMLINK_ESCAPE",
                            "ZIP symlink target payload exceeds safe length cap",
                        ));
                    }
                    let mut buf = vec![0u8; entry.comp_size as usize];
                    file.read_exact(&mut buf).map_err(|_| {
                        SecurityError::new(
                            "UPDATE_ARCHIVE_BOMB_OR_INVALID",
                            "Failed to read stored ZIP symlink target",
                        )
                    })?;
                    buf
                } else {
                    Vec::new()
                };
                (entry.comp_size, target_bytes)
            }
            8 => {
                // DEFLATE: stream-inflate via macOS system libz to count REAL inflated bytes!
                #[cfg(target_os = "macos")]
                {
                    let capture_cap = if entry.is_symlink { Some(4096) } else { None };
                    let (actual_out, captured) = libz_native::inflate_and_count_raw_deflate(
                        &mut file,
                        entry.comp_size,
                        actual_cumulative_inflated,
                        max_uncompressed_bytes,
                        capture_cap,
                    )?;
                    if actual_out != entry.uncomp_size {
                        return Err(SecurityError::new(
                            "UPDATE_ARCHIVE_SIZE_MISMATCH",
                            "Actual DEFLATE inflated size does not match Central Directory uncompressed_size",
                        ));
                    }
                    (actual_out, captured)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    return Err(SecurityError::new(
                        "UPDATER_PLATFORM_UNSUPPORTED",
                        "DEFLATE verification requires macOS system libz",
                    ));
                }
            }
            _ => {
                return Err(SecurityError::new(
                    "UPDATE_ARCHIVE_UNSUPPORTED_METHOD",
                    "Unsupported ZIP compression method",
                ));
            }
        };

        if entry.is_symlink {
            validate_symlink_target_confined(
                &root_app_name,
                &entry.normalized_path,
                &symlink_target_bytes,
            )?;
        }

        actual_cumulative_inflated = actual_cumulative_inflated
            .checked_add(entry_actual_out)
            .ok_or_else(|| {
                SecurityError::new("UPDATE_ARCHIVE_TOO_LARGE", "Cumulative inflated size overflow")
            })?;
        if actual_cumulative_inflated > max_uncompressed_bytes {
            return Err(SecurityError::new(
                "UPDATE_ARCHIVE_TOO_LARGE",
                "Cumulative real inflated byte count exceeded archive cap",
            ));
        }
    }

    Ok(ZipPreflightSummary {
        root_app_name,
        entry_count,
        total_actual_uncompressed_bytes: actual_cumulative_inflated,
        symlink_count: symlink_paths.len(),
    })
}
