//! The first process of an environment whose image has nothing to run: it waits until the container
//! is stopped, and meanwhile removes processes whose parents have ended.

use crate::sys;

pub fn run() -> i32 {
    let ending = [libc::SIGTERM, libc::SIGINT, libc::SIGQUIT, libc::SIGHUP];
    // They stay blocked except while it waits, so none can arrive between the look and the waiting.
    let before = sys::block(&[&ending[..], &[libc::SIGCHLD]].concat());
    for signal in ending {
        sys::note(signal);
    }
    sys::note(libc::SIGCHLD);
    while !ending.iter().any(|signal| sys::was_noted(*signal)) {
        if !sys::reap() {
            sys::sleep_until_signal(&before);
        }
    }
    0
}
