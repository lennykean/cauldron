//! What Rust's standard library does not offer: terminals, signals, and waiting for several files
//! at once. This is the only module that may use unsafe code.

use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Duration;

pub const INPUT: RawFd = 0;
pub const OUTPUT: RawFd = 1;
pub const ERRORS: RawFd = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowSize {
    pub rows: u16,
    pub columns: u16,
}

pub fn is_terminal(file: RawFd) -> bool {
    // SAFETY: only looks at a file descriptor.
    unsafe { libc::isatty(file) == 1 }
}

pub fn window_size(file: RawFd) -> Option<WindowSize> {
    // SAFETY: the kernel fills the structure, which is valid with zeros.
    let size = unsafe {
        let mut size: libc::winsize = std::mem::zeroed();
        (libc::ioctl(file, libc::TIOCGWINSZ as _, &mut size) == 0).then_some(size)
    }?;
    Some(WindowSize { rows: size.ws_row, columns: size.ws_col })
}

/// The terminal passes on every key at once and as it is, until this is dropped.
pub struct RawMode {
    file: RawFd,
    before: libc::termios,
}

impl RawMode {
    pub fn begin(file: RawFd) -> Option<RawMode> {
        if !is_terminal(file) {
            return None;
        }
        // SAFETY: the kernel fills the structure, which is valid with zeros.
        let before = unsafe {
            let mut settings: libc::termios = std::mem::zeroed();
            (libc::tcgetattr(file, &mut settings) == 0).then_some(settings)
        }?;
        let mut raw = before;
        raw.c_iflag &= !(libc::IGNBRK
            | libc::BRKINT
            | libc::PARMRK
            | libc::ISTRIP
            | libc::INLCR
            | libc::IGNCR
            | libc::ICRNL
            | libc::IXON);
        raw.c_oflag &= !libc::OPOST;
        raw.c_lflag &= !(libc::ECHO | libc::ECHONL | libc::ICANON | libc::ISIG | libc::IEXTEN);
        raw.c_cflag &= !(libc::CSIZE | libc::PARENB);
        raw.c_cflag |= libc::CS8;
        raw.c_cc[libc::VMIN] = 1;
        raw.c_cc[libc::VTIME] = 0;
        // SAFETY: passes a valid structure.
        let done = unsafe { libc::tcsetattr(file, libc::TCSANOW, &raw) == 0 };
        done.then_some(RawMode { file, before })
    }

    /// Only hides what is typed, for passwords.
    pub fn hidden(file: RawFd) -> Option<RawMode> {
        // SAFETY: as in `begin`.
        unsafe {
            let mut settings: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(file, &mut settings) != 0 {
                return None;
            }
            let before = settings;
            settings.c_lflag &= !libc::ECHO;
            (libc::tcsetattr(file, libc::TCSANOW, &settings) == 0)
                .then_some(RawMode { file, before })
        }
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        // SAFETY: passes a valid structure.
        unsafe { libc::tcsetattr(self.file, libc::TCSANOW, &self.before) };
    }
}

/// What to wait for with a file.
#[derive(Clone, Copy)]
pub struct Watch {
    pub file: RawFd,
    pub read: bool,
    pub write: bool,
}

impl Watch {
    pub fn read(file: RawFd) -> Watch {
        Watch { file, read: true, write: false }
    }
}

/// What a file is ready for. A file that has ended or failed counts as both.
#[derive(Clone, Copy, Default, Debug)]
pub struct Ready {
    pub read: bool,
    pub write: bool,
}

/// Waits until at least one file is ready, or the time is over. A signal can end it early.
pub fn wait(files: &[Watch], limit: Option<Duration>) -> Vec<Ready> {
    let mut entries: Vec<libc::pollfd> = files
        .iter()
        .map(|watch| {
            let read = if watch.read { libc::POLLIN } else { 0 };
            let write = if watch.write { libc::POLLOUT } else { 0 };
            // A negative number is skipped.
            let file = if watch.read || watch.write { watch.file } else { -1 };
            libc::pollfd { fd: file, events: read | write, revents: 0 }
        })
        .collect();
    // Rounded up, so that nobody asks again for the last fraction of a millisecond.
    let limit = limit.map_or(-1, |limit| {
        i32::try_from(limit.as_nanos().div_ceil(1_000_000)).unwrap_or(i32::MAX)
    });
    // SAFETY: the pointer and the length belong to the same vector.
    let count = unsafe { libc::poll(entries.as_mut_ptr(), entries.len() as _, limit) };
    if count < 0 {
        entries.iter_mut().for_each(|entry| entry.revents = 0);
    }
    let ended = libc::POLLHUP | libc::POLLERR | libc::POLLNVAL;
    entries
        .iter()
        .map(|entry| Ready {
            read: entry.revents & (libc::POLLIN | ended) != 0,
            write: entry.revents & (libc::POLLOUT | ended) != 0,
        })
        .collect()
}

/// Reads what is there, at most `space`. Waits if there is nothing yet. Empty means the end.
pub fn read(file: RawFd, space: usize) -> io::Result<Vec<u8>> {
    let mut data = vec![0; space];
    loop {
        // SAFETY: the pointer and the length belong to the same vector.
        let count = unsafe { libc::read(file, data.as_mut_ptr().cast(), data.len()) };
        if count >= 0 {
            data.truncate(count as usize);
            return Ok(data);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// The signals that programs can catch, with the names that Docker knows.
const SIGNALS: &[(i32, &str)] = &[
    (libc::SIGABRT, "ABRT"),
    (libc::SIGALRM, "ALRM"),
    (libc::SIGBUS, "BUS"),
    (libc::SIGCHLD, "CHLD"),
    (libc::SIGCONT, "CONT"),
    (libc::SIGFPE, "FPE"),
    (libc::SIGHUP, "HUP"),
    (libc::SIGILL, "ILL"),
    (libc::SIGINT, "INT"),
    (libc::SIGIO, "IO"),
    (libc::SIGPIPE, "PIPE"),
    (libc::SIGPROF, "PROF"),
    (libc::SIGQUIT, "QUIT"),
    (libc::SIGSEGV, "SEGV"),
    (libc::SIGSYS, "SYS"),
    (libc::SIGTERM, "TERM"),
    (libc::SIGTRAP, "TRAP"),
    (libc::SIGTSTP, "TSTP"),
    (libc::SIGTTIN, "TTIN"),
    (libc::SIGTTOU, "TTOU"),
    (libc::SIGURG, "URG"),
    (libc::SIGUSR1, "USR1"),
    (libc::SIGUSR2, "USR2"),
    (libc::SIGVTALRM, "VTALRM"),
    (libc::SIGWINCH, "WINCH"),
    (libc::SIGXCPU, "XCPU"),
    (libc::SIGXFSZ, "XFSZ"),
];

/// The numbers of signals differ between systems, but not the names.
fn signal_name(number: i32) -> Option<&'static str> {
    SIGNALS.iter().find(|(other, _)| *other == number).map(|(_, name)| *name)
}

pub fn signal_number(name: &str) -> Option<i32> {
    SIGNALS.iter().find(|(_, other)| *other == name).map(|(number, _)| *number)
}

/// Signals that arrive as numbers in a file, so that [`wait`] can wait for them, too.
pub struct Signals {
    receiver: UnixStream,
    _sender: UnixStream,
    caught: Vec<i32>,
}

/// Where the handler writes to.
static SENDER: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_signal(number: i32) {
    let byte = number as u8;
    // SAFETY: a handler may call `write`. The file does not block, and it does not matter if it is
    // full: then signals are waiting already.
    unsafe {
        let error = *errno();
        libc::write(SENDER.load(Ordering::Relaxed), (&raw const byte).cast(), 1);
        *errno() = error;
    }
}

unsafe fn errno() -> *mut i32 {
    #[cfg(target_vendor = "apple")]
    // SAFETY: always returns a valid pointer.
    unsafe {
        libc::__error()
    }
    #[cfg(not(target_vendor = "apple"))]
    // SAFETY: always returns a valid pointer.
    unsafe {
        libc::__errno_location()
    }
}

impl Signals {
    pub fn catch(names: &[&str]) -> io::Result<Signals> {
        let (receiver, sender) = UnixStream::pair()?;
        receiver.set_nonblocking(true)?;
        sender.set_nonblocking(true)?;
        SENDER.store(sender.as_raw_fd(), Ordering::Relaxed);
        let caught: Vec<i32> = SIGNALS
            .iter()
            .filter(|(_, name)| names.contains(name))
            .map(|(number, _)| *number)
            .collect();
        for &number in &caught {
            set_handler(number, on_signal as *const () as libc::sighandler_t);
        }
        Ok(Signals { receiver, _sender: sender, caught })
    }

    pub fn file(&self) -> RawFd {
        self.receiver.as_raw_fd()
    }

    /// The names of those that have arrived.
    pub fn take(&mut self) -> Vec<&'static str> {
        let mut numbers = [0; 64];
        let count = self.receiver.read(&mut numbers).unwrap_or(0);
        numbers[..count].iter().filter_map(|&number| signal_name(number.into())).collect()
    }
}

impl Drop for Signals {
    fn drop(&mut self) {
        for &number in &self.caught {
            set_handler(number, libc::SIG_DFL);
        }
    }
}

fn set_handler(number: i32, handler: libc::sighandler_t) {
    // SAFETY: the structure is valid with zeros, and the handler only does what a handler may do.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = handler;
        // `poll` ends with every signal, others go on.
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        libc::sigaction(number, &action, std::ptr::null_mut());
    }
}

/// Ends as programs do whose output nobody reads any more. Rust has turned this off, because it is
/// not wanted for sockets.
pub fn end_with_broken_pipe() -> ! {
    set_handler(libc::SIGPIPE, libc::SIG_DFL);
    // SAFETY: has no requirements.
    unsafe { libc::raise(libc::SIGPIPE) };
    std::process::exit(128 + libc::SIGPIPE);
}

/// Seconds east of UTC, and the name of the time zone of the user at that time.
pub fn time_zone(seconds: i64) -> (i32, String) {
    // SAFETY: the structure is valid with zeros, and `tm_zone` points to a text that stays.
    unsafe {
        let mut fields: libc::tm = std::mem::zeroed();
        let time = seconds as libc::time_t;
        if libc::localtime_r(&time, &mut fields).is_null() || fields.tm_zone.is_null() {
            return (0, "UTC".into());
        }
        let name = std::ffi::CStr::from_ptr(fields.tm_zone).to_string_lossy().into_owned();
        (fields.tm_gmtoff as i32, name)
    }
}

/// The name of this computer or container.
pub fn host_name() -> String {
    let mut name = vec![0_u8; 256];
    // SAFETY: the pointer and the length belong to the same vector.
    unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() as _) };
    name.truncate(name.iter().position(|byte| *byte == 0).unwrap_or(name.len()));
    String::from_utf8_lossy(&name).into_owned()
}

/// Another handle for one of the standard files, for reading and writing without buffers.
pub fn duplicate(file: RawFd) -> io::Result<OwnedFd> {
    // SAFETY: the result is a new file that belongs to nobody else.
    unsafe {
        match libc::dup(file) {
            -1 => Err(io::Error::last_os_error()),
            copy => Ok(OwnedFd::from_raw_fd(copy)),
        }
    }
}

/// Writes everything to a standard file, past the buffers of `print!`.
pub fn write_all(file: RawFd, data: &[u8]) -> io::Result<()> {
    let mut rest = data;
    while !rest.is_empty() {
        // SAFETY: the pointer and the length belong to the same slice.
        let count = unsafe { libc::write(file, rest.as_ptr().cast(), rest.len()) };
        if count >= 0 {
            rest = &rest[count as usize..];
            continue;
        }
        let error = io::Error::last_os_error();
        match error.kind() {
            io::ErrorKind::Interrupted => {}
            // Somebody has set it to not block, for example the other end of a terminal.
            io::ErrorKind::WouldBlock => {
                wait(&[Watch { file, read: false, write: true }], None);
            }
            _ => return Err(error),
        }
    }
    Ok(())
}
