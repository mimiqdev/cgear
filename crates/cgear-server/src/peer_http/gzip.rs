//! Decode the single gzip member emitted by the peer's HTTP compression layer.
//! Both supported server platforms (Linux and macOS) provide the zlib ABI.
use anyhow::{Result, ensure};
use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};

#[repr(C)]
struct Stream {
    next_in: *const u8,
    avail_in: c_uint,
    total_in: c_ulong,
    next_out: *mut u8,
    avail_out: c_uint,
    total_out: c_ulong,
    msg: *const c_char,
    state: *mut c_void,
    alloc: Option<unsafe extern "C" fn(*mut c_void, c_uint, c_uint) -> *mut c_void>,
    free: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
    opaque: *mut c_void,
    data_type: c_int,
    adler: c_ulong,
    reserved: c_ulong,
}

#[link(name = "z")]
unsafe extern "C" {
    fn zlibVersion() -> *const c_char;
    fn inflateInit2_(
        stream: *mut Stream,
        bits: c_int,
        version: *const c_char,
        size: c_int,
    ) -> c_int;
    fn inflate(stream: *mut Stream, flush: c_int) -> c_int;
    fn inflateEnd(stream: *mut Stream) -> c_int;
}

pub(crate) fn decode(input: &[u8]) -> Result<Vec<u8>> {
    const MAX_OUTPUT: usize = 256 * 1024 * 1024;
    const GZIP_WINDOW_BITS: c_int = 15 + 16;
    const Z_FINISH: c_int = 4;
    const Z_STREAM_END: c_int = 1;
    ensure!(input.len() >= 18, "truncated gzip response");
    let size = u32::from_le_bytes(input.last_chunk().unwrap().to_owned()) as usize;
    ensure!(size <= MAX_OUTPUT, "oversized gzip response");
    let mut output = vec![0u8; size.max(1)];
    // SAFETY: z_stream is a C struct of integers, nullable function pointers and
    // raw pointers. Zero selects zlib's default allocator. Both buffers remain
    // live and immobile through inflateEnd, with lengths checked before the call.
    let mut stream: Stream = unsafe { std::mem::zeroed() };
    stream.next_in = input.as_ptr();
    stream.avail_in = input.len().try_into()?;
    stream.next_out = output.as_mut_ptr();
    stream.avail_out = output.len().try_into()?;
    let status = unsafe {
        let init = inflateInit2_(
            &mut stream,
            GZIP_WINDOW_BITS,
            zlibVersion(),
            size_of::<Stream>() as c_int,
        );
        ensure!(init == 0, "gzip initialization failed");
        let status = inflate(&mut stream, Z_FINISH);
        inflateEnd(&mut stream);
        status
    };
    ensure!(
        status == Z_STREAM_END && stream.avail_in == 0 && stream.total_out as usize == size,
        "invalid gzip response"
    );
    output.truncate(size);
    Ok(output)
}
