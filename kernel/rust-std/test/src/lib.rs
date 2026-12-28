//! A library with `fork`, for the tests of that.

pub fn number() -> u32 {
    std::process::id()
}

/// A program that only uses the function above must not contain `fork`, although both are in
/// the same file for the linker.
pub fn start_copy() -> i32 {
    // SAFETY: the programs that call this have one thread.
    unsafe { libc::fork() }
}
