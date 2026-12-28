//! A program that really calls `fork`. Its memory has to be a copy.
use std::os::unix::process::ExitStatusExt;
use std::process::{ExitStatus, exit};

fn main() {
    println!("before");
    let mut kept = vec![1, 2, 3];
    let child = rust_std_test::start_copy();
    if child == 0 {
        kept.push(4);
        exit(kept.len() as i32);
    }
    let mut status = 0;
    // SAFETY: `status` is there.
    let ended = unsafe { libc::waitpid(child, &mut status, 0) };
    println!("after: {} {} {kept:?}", child > 0 && ended == child, ExitStatus::from_raw(status));
}
