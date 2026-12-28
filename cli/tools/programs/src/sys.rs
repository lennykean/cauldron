//! What Rust's standard library does not offer. This is the only module that may use unsafe code.

use std::io;
use std::os::fd::RawFd;
use std::path::Path;
use std::sync::atomic::{AtomicI32, AtomicU32, Ordering};
use std::time::Duration;

/// What to wait for with a file.
#[derive(Clone, Copy)]
pub struct Watch {
    pub file: RawFd,
    pub read: bool,
    pub write: bool,
}

/// What a file is ready for. One that has failed counts as ready, so that the next call shows why.
#[derive(Clone, Copy, Default, Debug)]
pub struct Ready {
    pub read: bool,
    pub write: bool,
    /// Nobody is at the other end any more.
    pub gone: bool,
}

/// Waits until a file is ready, a signal arrives, or the time is over.
pub fn wait(files: &[Watch], limit: Option<Duration>) -> Vec<Ready> {
    let mut entries: Vec<libc::pollfd> = files
        .iter()
        .map(|&Watch { file, read, write }| {
            let events =
                if read { libc::POLLIN } else { 0 } | if write { libc::POLLOUT } else { 0 };
            libc::pollfd { fd: file, events, revents: 0 }
        })
        .collect();
    // Rounded up, so that nobody asks again for the last fraction of a millisecond.
    let limit = limit.map_or(-1, |limit| {
        i32::try_from(limit.as_nanos().div_ceil(1_000_000)).unwrap_or(i32::MAX)
    });
    // SAFETY: the pointer and the length belong to the same vector.
    if unsafe { libc::poll(entries.as_mut_ptr(), entries.len() as _, limit) } < 0 {
        entries.iter_mut().for_each(|entry| entry.revents = 0);
    }
    let failed = libc::POLLERR | libc::POLLNVAL;
    entries
        .iter()
        .map(|&libc::pollfd { fd, events, revents }| Ready {
            read: revents & (libc::POLLIN | failed) != 0
                || (events & libc::POLLIN != 0 && revents & libc::POLLHUP != 0),
            write: revents & (libc::POLLOUT | failed) != 0,
            gone: revents & failed != 0 || (revents & libc::POLLHUP != 0 && !has_partner(fd)),
        })
        .collect()
}

/// macOS also reports a connection as gone when the other end only sends no more.
#[cfg(target_vendor = "apple")]
fn has_partner(socket: RawFd) -> bool {
    // SAFETY: the structure is valid with zeros, and the call gets its size.
    unsafe {
        let mut address: libc::sockaddr_storage = std::mem::zeroed();
        let mut size = size_of_val(&address) as libc::socklen_t;
        libc::getpeername(socket, (&raw mut address).cast(), &mut size) == 0
    }
}

#[cfg(not(target_vendor = "apple"))]
fn has_partner(_: RawFd) -> bool {
    false
}

/// Calls for this file return at once, also when there is nothing to read or no space to write.
pub fn do_not_block(file: RawFd) -> io::Result<()> {
    // SAFETY: only changes a flag of an open file.
    let result = unsafe {
        match libc::fcntl(file, libc::F_GETFL) {
            -1 => -1,
            flags => libc::fcntl(file, libc::F_SETFL, flags | libc::O_NONBLOCK),
        }
    };
    if result < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

pub fn read(file: RawFd, buffer: &mut [u8]) -> io::Result<usize> {
    // SAFETY: the pointer and the length belong to the same slice.
    again(|| unsafe { libc::read(file, buffer.as_mut_ptr().cast(), buffer.len()) })
}

pub fn write(file: RawFd, data: &[u8]) -> io::Result<usize> {
    // SAFETY: the pointer and the length belong to the same slice.
    again(|| unsafe { libc::write(file, data.as_ptr().cast(), data.len()) })
}

fn again(call: impl FnMut() -> isize) -> io::Result<usize> {
    let mut call = call;
    loop {
        match call() {
            -1 => {
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
            count => return Ok(count as usize),
        }
    }
}

/// Does something with files that only their owner may use. The programs that start later have the
/// mask from before.
pub fn privately<T>(work: impl FnOnce() -> T) -> T {
    // SAFETY: has no requirements.
    let before = unsafe { libc::umask(0o177) };
    let result = work();
    // SAFETY: has no requirements.
    unsafe { libc::umask(before) };
    result
}

pub fn may_run(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return false };
    // SAFETY: the text ends with a zero.
    unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
}

pub const SIGTERM: i32 = libc::SIGTERM;
pub const SIGKILL: i32 = libc::SIGKILL;

pub fn signal(process: i32, signal: i32) {
    // SAFETY: has no requirements.
    unsafe { libc::kill(process, signal) };
}

/// All other processes in the session of this one. Nobody can leave a session without starting a new one.
pub fn session_mates() -> Vec<i32> {
    let this = std::process::id() as i32;
    // The C library for our own kernel has no `getsid`.
    let Some(own) = session_of(this) else { return Vec::new() };
    let processes = std::fs::read_dir("/proc").into_iter().flatten().flatten();
    processes
        .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
        .filter(|&process| process != this && session_of(process) == Some(own))
        .collect()
}

/// The fourth number after the name, which can have spaces and parentheses itself.
fn session_of(process: i32) -> Option<i32> {
    let text = std::fs::read_to_string(format!("/proc/{process}/stat")).ok()?;
    text.rsplit_once(") ")?.1.split(' ').nth(3)?.parse().ok()
}

/// Sends a signal to a program and to everything that it has started, unless that has left its group.
pub fn signal_group(leader: u32, signal: i32) {
    // SAFETY: has no requirements.
    unsafe { libc::kill(-(leader as i32), signal) };
}

// --- Signals ---------------------------------------------------------------------------

/// One bit for each signal that has arrived.
static NOTED: AtomicU32 = AtomicU32::new(0);
/// The handler writes a byte here, if it is a file.
static BELL: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_signal(number: i32) {
    NOTED.fetch_or(1 << number, Ordering::Relaxed);
    let bell = BELL.load(Ordering::Relaxed);
    if bell >= 0 {
        // SAFETY: a handler may call `write`. The file does not block, and it does not matter if it
        // is full: then it rings already. Nobody looks at `errno` after `poll` or `sigsuspend`.
        unsafe { libc::write(bell, [0_u8].as_ptr().cast(), 1) };
    }
}

/// Remembers from now on that this signal has arrived.
pub fn note(signal: i32) {
    // SAFETY: the structure is valid with zeros, and the handler only does what a handler may do.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_signal as *const () as libc::sighandler_t;
        // `poll` and `sigsuspend` end with every signal, other calls go on.
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        libc::sigaction(signal, &action, std::ptr::null_mut());
    }
}

pub fn was_noted(signal: i32) -> bool {
    NOTED.load(Ordering::Relaxed) & 1 << signal != 0
}

/// Signals that are noted also write to this file, so that `wait` can wait for them.
pub fn ring(file: RawFd) {
    BELL.store(file, Ordering::Relaxed);
}

pub struct Mask(libc::sigset_t);

/// Returns what was blocked before.
pub fn block(signals: &[i32]) -> Mask {
    // SAFETY: the structures are valid with zeros, and the calls fill them.
    unsafe {
        let mut blocked: libc::sigset_t = std::mem::zeroed();
        let mut before: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut blocked);
        for signal in signals {
            libc::sigaddset(&mut blocked, *signal);
        }
        libc::sigprocmask(libc::SIG_BLOCK, &blocked, &mut before);
        Mask(before)
    }
}

/// Waits for a signal with this mask instead of the current one.
pub fn sleep_until_signal(mask: &Mask) {
    // SAFETY: passes a valid structure.
    unsafe { libc::sigsuspend(&mask.0) };
}

/// Removes a process that has ended. Says whether there was one.
pub fn reap() -> bool {
    // SAFETY: a null pointer means that nobody wants to know the status.
    unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) > 0 }
}

// --- Calls for others ------------------------------------------------------------------

/// Makes a call of Linux by its number on arm64. Returns minus an error if it fails.
#[cfg(target_arch = "wasm32")]
pub fn linux_call(number: u32, [a, b, c, d, e, f]: [i64; 6]) -> i64 {
    #[link(wasm_import_module = "linux_1")]
    unsafe extern "C" {
        #[link_name = "call"]
        fn call(number: u32, a: i64, b: i64, c: i64, d: i64, e: i64, f: i64) -> i64;
    }
    #[link(wasm_import_module = "wosix_1")]
    unsafe extern "C" {
        #[link_name = "spawn"]
        fn spawn(options: u32, size: u32) -> i32;
    }
    // SAFETY: the kernel checks all addresses. A wrong one inside of our memory can break this program,
    // and whoever asks for that has no other.
    unsafe {
        match number {
            crate::calls::SPAWN => spawn(a as u32, b as u32).into(),
            _ => call(number, a, b, c, d, e, f),
        }
    }
}

/// Only our own kernel runs this.
#[cfg(not(target_arch = "wasm32"))]
pub fn linux_call(_: u32, _: [i64; 6]) -> i64 {
    -i64::from(libc::ENOSYS)
}

/// Opens the same file again, with a number above everything that programs choose for themselves. Programs that are
/// started here do not get it.
pub fn hide(file: RawFd) -> Option<RawFd> {
    // SAFETY: only works with open files.
    let hidden = unsafe { libc::fcntl(file, libc::F_DUPFD_CLOEXEC, 200) };
    (hidden >= 0).then_some(hidden)
}

/// Moves the standard input and output out of the way. Afterwards, there is nothing to read, and what
/// somebody writes goes to the standard error.
pub fn hide_input_and_output() -> Option<[RawFd; 2]> {
    let hidden = [hide(0)?, hide(1)?];
    // SAFETY: only works with open files.
    unsafe {
        let nothing = libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC);
        let is_done = libc::dup2(nothing, 0) == 0 && libc::dup2(2, 1) == 1;
        is_done.then_some(hidden)
    }
}
