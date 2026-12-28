//! The interface for JavaScript. The same wasm file runs in Node and in Chrome.
//!
//! 1. `alloc` memory for the module and for the options, and fill it.
//! 2. Call `run`. It returns the address of five 32-bit numbers: 0 for success,
//!    then address and length of the new module, then of the report. On failure
//!    the first number is 1, and the report is the error message.
//! 3. Copy the results. Throw the instance away; that frees everything.

use crate::{Options, instrument};

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// # Safety
/// Both ranges must come from `alloc` and must be filled.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn run(
    module: *const u8,
    module_len: usize,
    options: *const u8,
    options_len: usize,
) -> *const u32 {
    let (module, options) = unsafe {
        (
            std::slice::from_raw_parts(module, module_len),
            std::slice::from_raw_parts(options, options_len),
        )
    };
    let result = std::str::from_utf8(options)
        .map_err(|e| e.to_string())
        .and_then(Options::parse)
        .and_then(|options| instrument(module, &options));
    let (status, wasm, report) = match result {
        Ok(output) => (0, output.wasm, output.report),
        Err(message) => (1, Vec::new(), message),
    };
    let wasm = Box::leak(wasm.into_boxed_slice());
    let report = Box::leak(report.into_bytes().into_boxed_slice());
    Box::leak(Box::new([
        status,
        wasm.as_ptr() as u32,
        wasm.len() as u32,
        report.as_ptr() as u32,
        report.len() as u32,
    ]))
    .as_ptr()
}
