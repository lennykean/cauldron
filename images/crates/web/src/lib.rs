//! Unpacks, checks and merges layers, for JavaScript. The other side is
//! `machine/src/images/tools.ts`.
//!
//! JavaScript calls these functions directly, so there is no generated code in between:
//!
//! - **Bytes come in** through `room(size)`. JavaScript puts them at the address that it returns,
//!   and calls the function that uses them right after that.
//! - **Bytes go out** through `result()`. It is the address of what the last call returned the size
//!   of, until the next call.
//! - **A call that fails** returns -1. `result()` then has the reason, and `result_size()` its size.
//! - **Hashers, unpackers and mergers** are known by their address. They live until their `finish`
//!   or `drop` is called.
//!
//! Each worker has an instance of its own, and an instance never runs on two threads.

use std::cell::RefCell;
use wci_images::{Hasher, Merger, Unpacked, Unpacker};

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
extern "C" fn room(size: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|input| {
        input.resize(size, 0);
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
extern "C" fn result() -> *const u8 {
    RESULT.with_borrow(|result| result.as_ptr())
}

#[unsafe(no_mangle)]
extern "C" fn result_size() -> usize {
    RESULT.with_borrow(|result| result.len())
}

/// Keeps the bytes for `result`, and returns their size.
fn give(result: wci_images::Result<Vec<u8>>) -> i32 {
    let (size, bytes) = match result {
        Ok(bytes) => (bytes.len() as i32, bytes),
        Err(error) => (-1, error.to_string().into_bytes()),
    };
    RESULT.set(bytes);
    size
}

fn address<T>(value: T) -> *mut T {
    Box::into_raw(Box::new(value))
}

// --- SHA-256 -------------------------------------------------------------------------------------

#[unsafe(no_mangle)]
extern "C" fn hasher_new() -> *mut Hasher {
    address(Hasher::default())
}

/// Adds bytes that are anywhere in this memory: in `room`, or a piece of an unpacker.
///
/// # Safety
/// The bytes have to be there. In this function and all that follow, the first address has to come
/// from the function that ends in `_new`, and nothing may have ended it yet.
#[unsafe(no_mangle)]
unsafe extern "C" fn hasher_add(hasher: *mut Hasher, address: *const u8, size: usize) {
    unsafe { (*hasher).update(std::slice::from_raw_parts(address, size)) };
}

/// The result has the 32 bytes of the digest.
#[unsafe(no_mangle)]
unsafe extern "C" fn hasher_finish(hasher: *mut Hasher) -> i32 {
    let digest: [u8; 32] = unsafe { Box::from_raw(hasher) }.finish().into();
    give(Ok(digest.to_vec()))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn hasher_drop(hasher: *mut Hasher) {
    drop(unsafe { Box::from_raw(hasher) });
}

// --- Layers --------------------------------------------------------------------------------------

/// `verify` is for layers whose digest nobody knows.
#[unsafe(no_mangle)]
extern "C" fn unpacker_new(verify: bool) -> *mut Unpacker {
    address(if verify { Unpacker::with_checksums() } else { Unpacker::default() })
}

/// Returns where the next bytes of the layer go. They have to be there before the next call.
#[unsafe(no_mangle)]
unsafe extern "C" fn unpacker_room(unpacker: *mut Unpacker, size: usize) -> *mut u8 {
    unsafe { &mut *unpacker }.room(size).as_mut_ptr()
}

/// Returns the size of the next piece of the archive, or 0 if more of the layer has to come first.
/// The piece is at `unpacker_piece`.
#[unsafe(no_mangle)]
unsafe extern "C" fn unpacker_next(unpacker: *mut Unpacker, last: bool) -> i32 {
    match unsafe { &mut *unpacker }.next(last) {
        Ok(piece) => piece.map_or(0, |piece| piece.len() as i32),
        Err(error) => give(Err(error)),
    }
}

/// Where the last piece is, until the next call of `unpacker_next`.
#[unsafe(no_mangle)]
unsafe extern "C" fn unpacker_piece(unpacker: *mut Unpacker) -> *const u8 {
    unsafe { &*unpacker }.piece().as_ptr()
}

/// How the layer was compressed: 0 for not at all, 1 for gzip, and 2 for zstd. Known as soon as there
/// was a piece.
#[unsafe(no_mangle)]
unsafe extern "C" fn unpacker_compression(unpacker: *mut Unpacker) -> i32 {
    unsafe { &*unpacker }.compression() as i32
}

/// `room` has the 32 bytes of the archive's digest. The result is the index of the layer's files.
#[unsafe(no_mangle)]
unsafe extern "C" fn unpacker_finish(unpacker: *mut Unpacker) -> i32 {
    let unpacker = unsafe { Box::from_raw(unpacker) };
    let digest: [u8; 32] = INPUT.with_borrow(|input| input[..].try_into()).expect("a digest");
    give(unpacker.finish(digest.into()).map(|Unpacked { index, .. }| index))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn unpacker_drop(unpacker: *mut Unpacker) {
    drop(unsafe { Box::from_raw(unpacker) });
}

// --- Images --------------------------------------------------------------------------------------

#[unsafe(no_mangle)]
extern "C" fn merger_new() -> *mut Merger {
    address(Merger::default())
}

/// Puts the next layer on top. `room` has its index. Returns 0.
#[unsafe(no_mangle)]
unsafe extern "C" fn merger_add(merger: *mut Merger) -> i32 {
    let index = INPUT.take();
    give(unsafe { &mut *merger }.add(index).map(|()| Vec::new()))
}

/// The result is the index of the image's files.
#[unsafe(no_mangle)]
unsafe extern "C" fn merger_finish(merger: *mut Merger) -> i32 {
    give(unsafe { Box::from_raw(merger) }.finish())
}

#[unsafe(no_mangle)]
unsafe extern "C" fn merger_drop(merger: *mut Merger) {
    drop(unsafe { Box::from_raw(merger) });
}
