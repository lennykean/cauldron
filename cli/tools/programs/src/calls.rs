//! Makes Linux's calls for code that runs in the page, such as the extensions of the editor. That code
//! has JavaScript and nothing else. This program is its process here: it has the open files and the
//! children, and may do what every program in the container may. ../../../../node describes the rest.
//!
//! Frames come in, and answers go out in the same order. All numbers have the lowest byte first.
//!
//! - In: the length of the rest, a kind, and then for CALL: the number of the call, which arguments are
//!   addresses (a bit for each), how many pieces of memory come and go, six arguments of 64 bits, the
//!   pieces that the call reads (address, length, bytes), and those that it writes (address, length).
//!   A length with the highest bit says how many bytes there are for each one of the result.
//!   Addresses begin at 0 with the memory that is only for this.
//! - In: WATCH and the number of an epoll. When something happens there, its events go out once.
//! - In: LISTEN and the path of a socket. From then on, this only copies bytes between the page and the first
//!   program that comes there: see `node`.
//! - In: REFUSE and a text for the person. The program shows it and ends.
//! - Out: the length of the rest, a kind, and then for ANSWER: the result and the pieces that the call
//!   has written, unless it has failed. For EVENTS: what `epoll_pwait` has written. HELLO comes first,
//!   with where the memory begins: addresses inside of structures have to count from there.

use crate::sys;
use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const CALL: u32 = 1;
const WATCH: u32 = 2;
const LISTEN: u32 = 3;
const REFUSE: u32 = 4;
const HELLO: u32 = 1;
const ANSWER: u32 = 2;
const EVENTS: u32 = 3;

/// Not a call of Linux: starts a program, as `posix_spawn` does.
pub const SPAWN: u32 = u32::MAX;
/// Not one either: writes whole files, one after the other. With Linux's calls, whoever asks would wait three times for each.
/// Its arguments are a place in the memory and a length. There is for each file: its mode, the length of the path, that
/// of the content, and then both of them. Folders on the way are made. It ends with the first one that fails.
const STORE: u32 = u32::MAX - 1;
/// Nor these, which do in one trip what takes Linux's calls several. Everything in a folder, as `getdents64` writes it:
/// a path, a place in the memory and its size. Fails with EOVERFLOW if it does not fit.
const LIST: u32 = u32::MAX - 2;
/// The path without links, `.` and `..`: a path, a place and its size.
const RESOLVE: u32 = u32::MAX - 3;
/// Reads what is there already: an open file, a place, its size, and where to begin or -1. If it would have to wait, the
/// result is NOT_YET less another number of the same file, because the program can close its own in the meantime.
const READ_NOW: u32 = u32::MAX - 4;
const NOT_YET: i64 = -65_536;

const FCNTL: u32 = 25;
const OPENAT: u32 = 56;
const CLOSE: u32 = 57;
const GETDENTS64: u32 = 61;
const READ: u32 = 63;
const PREAD64: u32 = 67;
const READLINKAT: u32 = 78;
const AT_FDCWD: i64 = -100;
const F_DUPFD_CLOEXEC: i64 = 1030;
// On arm64.
const O_DIRECTORY: i64 = 0o40000;
const O_CLOEXEC: i64 = 0o2000000;
const O_PATH: i64 = 0o10000000;
const EPOLL_PWAIT: u32 = 22;
const EACH: u32 = 1 << 31;

/// As much as node/src/system.ts uses: a piece of a file, or all arguments and variables of a program.
const MEMORY: usize = 0x32_0000;
const MOST_EVENTS: usize = 256;
const EVENT: usize = 16;

/// Reads numbers from a frame. What is missing counts as zero.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn bytes(&mut self, count: usize) -> &'a [u8] {
        let (head, rest) = self.0.split_at(count.min(self.0.len()));
        self.0 = rest;
        head
    }

    fn word(&mut self) -> u32 {
        let mut number = [0; 4];
        let bytes = self.bytes(4);
        number[..bytes.len()].copy_from_slice(bytes);
        u32::from_le_bytes(number)
    }

    fn long(&mut self) -> i64 {
        let (low, high) = (self.word(), self.word());
        (u64::from(high) << 32 | u64::from(low)) as i64
    }
}

struct Calls {
    memory: Vec<u8>,
    /// Answers that nobody has sent yet.
    out: Vec<u8>,
    epoll: Option<RawFd>,
    /// Where another program will ask for a Node of its own.
    socket: Option<PathBuf>,
}

impl Calls {
    fn send(&mut self, kind: u32, parts: &[&[u8]]) {
        let length = 4 + parts.iter().map(|part| part.len()).sum::<usize>();
        self.out.extend((length as u32).to_le_bytes());
        self.out.extend(kind.to_le_bytes());
        parts.iter().for_each(|part| self.out.extend(*part));
    }

    fn take(&mut self, frame: &[u8]) {
        let mut frame = Reader(frame);
        match frame.word() {
            CALL => self.call(frame),
            WATCH => self.epoll = Some(frame.word() as RawFd),
            LISTEN => {
                self.socket = Some(String::from_utf8_lossy(frame.0).into_owned().into());
            }
            REFUSE => {
                eprintln!("node: {}", String::from_utf8_lossy(frame.0));
                std::process::exit(1);
            }
            _ => {}
        }
    }

    /// A piece of the memory, if all of it is there.
    fn piece(&mut self, at: u32, length: usize) -> Option<&mut [u8]> {
        self.memory.get_mut(at as usize..(at as usize).checked_add(length)?)
    }

    fn call(&mut self, mut frame: Reader) {
        let (number, addresses, ins, outs) =
            (frame.word(), frame.word(), frame.word(), frame.word());
        let mut arguments = [0_i64; 6];
        arguments.iter_mut().for_each(|argument| *argument = frame.long());
        for _ in 0..ins {
            let (at, length) = (frame.word(), frame.word());
            let bytes = frame.bytes(length as usize);
            if let Some(piece) = self.piece(at, bytes.len()) {
                piece.copy_from_slice(bytes);
            }
        }
        let base = self.memory.as_ptr() as i64;
        for (index, argument) in arguments.iter_mut().enumerate() {
            if addresses & 1 << index != 0 {
                *argument += base;
            }
        }
        let result = match number {
            STORE => self.store(arguments[0] as u32, arguments[1] as usize),
            LIST => list(arguments),
            RESOLVE => resolve(arguments),
            READ_NOW => read_now(arguments),
            _ => sys::linux_call(number, arguments),
        };
        let mut written = Vec::new();
        for _ in 0..if result < 0 { 0 } else { outs } {
            let (at, length) = (frame.word(), frame.word());
            let length = match length & EACH {
                0 => length as usize,
                _ => (length & !EACH) as usize * result as usize,
            };
            written.extend_from_slice(self.piece(at, length).unwrap_or_default());
        }
        self.send(ANSWER, &[&result.to_le_bytes(), &written]);
    }

    fn store(&mut self, at: u32, length: usize) -> i64 {
        let Some(files) = self.piece(at, length) else { return -i64::from(libc::EFAULT) };
        match store(files) {
            Ok(()) => 0,
            Err(error) => -i64::from(error.raw_os_error().unwrap_or(libc::EIO)),
        }
    }

    fn look(&mut self, epoll: RawFd) {
        let mut events = [0_u8; MOST_EVENTS * EVENT];
        let arguments = [epoll as i64, events.as_mut_ptr() as i64, MOST_EVENTS as i64, 0, 0, 8];
        let count = sys::linux_call(EPOLL_PWAIT, arguments);
        if count > 0 {
            self.epoll = None;
            self.send(EVENTS, &[&events[..count as usize * EVENT]]);
        }
    }
}

const fn error(number: i32) -> i64 {
    -(number as i64)
}

/// A call that a signal has interrupted begins again.
fn patiently(number: u32, arguments: [i64; 6]) -> i64 {
    loop {
        let result = sys::linux_call(number, arguments);
        if result != error(libc::EINTR) {
            return result;
        }
    }
}

/// Opens something only for this.
fn with_open(path: i64, flags: i64, act: impl FnOnce(i64) -> i64) -> i64 {
    let file = patiently(OPENAT, [AT_FDCWD, path, flags | O_CLOEXEC, 0, 0, 0]);
    if file < 0 {
        return file;
    }
    let result = act(file);
    sys::linux_call(CLOSE, [file, 0, 0, 0, 0, 0]);
    result
}

fn list([path, at, size, ..]: [i64; 6]) -> i64 {
    with_open(path, O_DIRECTORY, |folder| {
        let mut filled = 0;
        loop {
            match patiently(GETDENTS64, [folder, at + filled, size - filled, 0, 0, 0]) {
                0 => return filled,
                // The next one does not fit into the rest.
                result if result == error(libc::EINVAL) => return error(libc::EOVERFLOW),
                result if result < 0 => return result,
                count => filled += count,
            }
        }
    })
}

fn resolve([path, at, size, ..]: [i64; 6]) -> i64 {
    with_open(path, O_PATH, |file| {
        let link = format!("/proc/self/fd/{file}\0");
        patiently(READLINKAT, [AT_FDCWD, link.as_ptr() as i64, at, size, 0, 0])
    })
}

fn read_now([file, at, size, position, ..]: [i64; 6]) -> i64 {
    // Only files with a place to begin have one, and those never wait.
    if position != -1 {
        return patiently(PREAD64, [file, at, size, position, 0, 0]);
    }
    let watch = sys::Watch { file: file as RawFd, read: true, write: false };
    let ready = sys::wait(&[watch], Some(Duration::ZERO))[0];
    if !ready.read && !ready.gone {
        let own = sys::linux_call(FCNTL, [file, F_DUPFD_CLOEXEC, 0, 0, 0, 0]);
        // Without another number, it has to wait here.
        if own >= 0 {
            return NOT_YET - own;
        }
    }
    patiently(READ, [file, at, size, 0, 0, 0])
}

fn store(files: &[u8]) -> std::io::Result<()> {
    let mut files = Reader(files);
    while !files.0.is_empty() {
        let (mode, path, content) = (files.word(), files.word(), files.word());
        let path = Path::new(OsStr::from_bytes(files.bytes(path as usize)));
        let open =
            || OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(path);
        let mut file = match (open(), path.parent()) {
            (Err(error), Some(folder)) if error.kind() == ErrorKind::NotFound => {
                std::fs::create_dir_all(folder)?;
                open()?
            }
            (file, _) => file?,
        };
        file.write_all(files.bytes(content as usize))?;
    }
    Ok(())
}

/// Node hears with an error that a file would get larger than it may, and is not ended for that.
fn hear_of_large_files() {
    sys::note(libc::SIGXFSZ);
}

/// How long programs have to end by themselves when whoever has started them is gone.
const PATIENCE: Duration = Duration::from_millis(500);

/// Ends what this program has started, except for those with a session of their own: they are meant to stay.
fn end_all() {
    for signal in [sys::SIGTERM, sys::SIGKILL] {
        let left = sys::session_mates();
        if left.is_empty() {
            return;
        }
        left.iter().for_each(|&process| sys::signal(process, signal));
        if signal == sys::SIGTERM {
            std::thread::sleep(PATIENCE);
        }
    }
}

pub fn run() -> i32 {
    // Programs that are started here get the usual three files, and not the ones that lead to the page.
    let Some([input, output]) = sys::hide_input_and_output() else { return 1 };
    hear_of_large_files();
    if let Some(path) = serve(input, output) {
        copy_for_visitor(input, output, &path);
    }
    end_all();
    0
}

// --- Node as a program of the container --------------------------------------------------------

/// What an extension finds as `process.execPath`. The container may have no Node, or another one. This one makes the
/// calls for a Node in the page, and is an ordinary process: everything that it was started with belongs to that Node.
pub fn node() -> i32 {
    let Some(path) = std::env::var_os("CAULDRON_NODE") else {
        eprintln!("node: This one is only for the extensions of Cauldron's editor.");
        return 1;
    };
    let Some(file) = visit(Path::new(&path)).and_then(|stream| sys::hide(stream.as_raw_fd()))
    else {
        eprintln!("node: Cauldron's editor does not answer.");
        return 1;
    };
    hear_of_large_files();
    serve(file, file);
    // The Node in the page says how it ends. Without a word, the page is gone.
    1
}

/// How long a program waits for the page.
const LONGEST: Duration = Duration::from_secs(20);

/// At each moment, one of our programs waits there. If several come at once, only the first one hears something.
fn visit(path: &Path) -> Option<UnixStream> {
    let start = Instant::now();
    while start.elapsed() < LONGEST {
        if let Ok(mut stream) = UnixStream::connect(path) {
            if stream.read_exact(&mut [0]).is_ok() {
                return Some(stream);
            }
        }
        std::thread::sleep(Duration::from_millis(3));
    }
    None
}

fn copy_for_visitor(input: RawFd, output: RawFd, path: &Path) {
    let Ok(listener) = sys::privately(|| UnixListener::bind(path)) else { return };
    let watch = |file| sys::Watch { file, read: true, write: false };
    let ready = sys::wait(&[watch(input), watch(listener.as_raw_fd())], None);
    let visitor = if ready[1].read { listener.accept().ok() } else { None };
    // The next one of our programs can wait here now.
    let _ = std::fs::remove_file(path);
    drop(listener);
    let Some((mut stream, _)) = visitor else { return };
    if stream.write_all(&[1]).is_err() {
        return;
    }
    let visitor = stream.as_raw_fd();
    let mut buffer = vec![0; 1 << 17];
    loop {
        let ready = sys::wait(&[watch(input), watch(visitor)], None);
        for (ready, from, to) in [(ready[0], input, visitor), (ready[1], visitor, output)] {
            if !ready.read && !ready.gone {
                continue;
            }
            match sys::read(from, &mut buffer) {
                Ok(count) if count > 0 && write_all(to, &buffer[..count]) => {}
                _ => return,
            }
        }
    }
}

fn write_all(file: RawFd, mut data: &[u8]) -> bool {
    while !data.is_empty() {
        match sys::write(file, data) {
            Ok(count) => data = &data[count..],
            Err(_) => return false,
        }
    }
    true
}

// --- Serving ----------------------------------------------------------------------------------------

/// Makes calls until whoever asks is gone, or wants something else: then this returns the path of a socket.
fn serve(input: RawFd, output: RawFd) -> Option<PathBuf> {
    let mut calls = Calls { memory: vec![0; MEMORY], out: Vec::new(), epoll: None, socket: None };
    let base = calls.memory.as_ptr() as u32;
    calls.send(HELLO, &[&base.to_le_bytes(), &(MEMORY as u32).to_le_bytes()]);
    let mut waiting = Vec::new();
    let mut buffer = vec![0; 1 << 17];
    loop {
        // If nobody takes the answers any more, there can still be calls to read. The last one says how this ends.
        write_all(output, &calls.out);
        calls.out.clear();
        if calls.socket.is_some() {
            return calls.socket;
        }

        if let Some(epoll) = calls.epoll {
            let watch = |file| sys::Watch { file, read: true, write: false };
            let ready = sys::wait(&[watch(input), watch(epoll)], None);
            if ready[1].read {
                calls.look(epoll);
            }
            if !ready[0].read && !ready[0].gone {
                continue;
            }
        }
        match sys::read(input, &mut buffer) {
            // Whoever asked is gone.
            Ok(0) | Err(_) => return None,
            Ok(count) => waiting.extend_from_slice(&buffer[..count]),
        }
        let mut done = 0;
        while let Some(head) = waiting.get(done..done + 4) {
            let length = Reader(head).word() as usize;
            let Some(frame) = waiting.get(done + 4..done + 4 + length) else { break };
            calls.take(frame);
            done += 4 + length;
        }
        waiting.drain(..done);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn packed(files: &[(&Path, u32, &[u8])]) -> Vec<u8> {
        let mut all = Vec::new();
        for (path, mode, content) in files {
            let path = path.as_os_str().as_bytes();
            for number in [*mode, path.len() as u32, content.len() as u32] {
                all.extend(number.to_le_bytes());
            }
            all.extend(path);
            all.extend(*content);
        }
        all
    }

    #[test]
    fn reads_everything_when_nobody_takes_the_answers_any_more() {
        let path = b"/the/last/word";
        let (mut page, program) = UnixStream::pair().unwrap();
        for number in [4 + path.len() as u32, LISTEN] {
            page.write_all(&number.to_le_bytes()).unwrap();
        }
        page.write_all(path).unwrap();
        drop(page);
        let last = serve(program.as_raw_fd(), program.as_raw_fd());
        assert_eq!(last.unwrap().as_os_str().as_bytes(), path);
    }

    #[test]
    fn stores_whole_files_and_their_folders() {
        let home = std::env::temp_dir().join(format!("cauldron-calls-{}", std::process::id()));
        let (first, second) = (home.join("a/b/one"), home.join("a/empty \u{1f351}"));
        store(&packed(&[(&first, 0o755, b"longer"), (&second, 0o644, b"")])).unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"longer");
        assert_eq!(std::fs::metadata(&first).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(std::fs::read(&second).unwrap(), b"");
        store(&packed(&[(&first, 0o755, b"short")])).unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"short");
        // A file cannot be a folder, and nothing after it is written.
        let (wrong, last) = (first.join("inside"), home.join("last"));
        assert!(store(&packed(&[(&wrong, 0o644, b"x"), (&last, 0o644, b"x")])).is_err());
        assert!(!last.exists());
        std::fs::remove_dir_all(home).unwrap();
    }
}
