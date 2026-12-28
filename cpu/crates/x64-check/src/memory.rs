//! Guest memory for tests on a PC.

use std::sync::Once;

/// Reserves 4 GB and tells the `guest` crate where. The PC gives out only pages that are used.
/// All tests of a program share them, so each test needs its own addresses.
pub fn reserve() {
    static ONCE: Once = Once::new();
    ONCE.call_once(reserve_once);
}

fn reserve_once() {
    let base = unsafe {
        libc::mmap(
            core::ptr::null_mut(),
            1 << 32,
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_PRIVATE | libc::MAP_ANON | libc::MAP_NORESERVE,
            -1,
            0,
        )
    };
    assert!(base != libc::MAP_FAILED, "There are no 4 GB of address space.");
    guest::memory::set_base(base.cast());
}
