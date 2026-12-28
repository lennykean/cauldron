//! The connection between the user and a program in a container: what the program prints, what the
//! user types, the size of the window, and signals.

use crate::engine::{Attached, Engine};
use crate::failure::{Failure, Result};
use crate::http::Query;
use crate::output;
use crate::sys::{self, ERRORS, INPUT, OUTPUT, RawMode, Signals, Watch};
use std::io::{self, Read, Write};
use std::os::fd::RawFd;
use std::time::{Duration, Instant};

const BUFFER: usize = 32 * 1024;
/// Ctrl-P, Ctrl-Q
const DETACH: &[u8] = &[16, 17];

/// Everything that a program can get from outside. What the system uses to tell the client about
/// itself is not here.
const FORWARDED: &[&str] = &[
    "ABRT", "ALRM", "CONT", "HUP", "INT", "IO", "PROF", "QUIT", "SYS", "TERM", "TSTP", "TTIN",
    "TTOU", "USR1", "USR2", "VTALRM", "WINCH", "XCPU", "XFSZ",
];

pub struct Session<'a> {
    pub engine: &'a Engine,
    /// `/containers/ID` or `/exec/ID`
    pub path: String,
    pub attached: Attached,
    /// The program has a terminal of its own.
    pub tty: bool,
    /// The program reads what the user types.
    pub input: bool,
    /// The user sees what the program prints.
    pub output: bool,
    /// Which keys end the session, but not the program. Empty means the usual ones.
    pub detach_keys: String,
    /// The user's window has to fit.
    pub resize: bool,
}

/// How a session has ended.
#[derive(Debug, PartialEq, Eq)]
pub enum End {
    Closed,
    /// The user has pressed the keys for it, and the program goes on.
    Detached,
}

/// Catches the signals that belong to the program in the container. This begins before the program
/// does, so that none gets lost.
pub fn catch_signals(forward: bool, tty: bool) -> Result<Option<Signals>> {
    let names = match (forward, tty) {
        (true, _) => FORWARDED,
        // The terminal has to be put back in order before the client ends.
        (false, true) => &["HUP", "INT", "QUIT", "TERM", "WINCH"],
        (false, false) => return Ok(None),
    };
    Ok(Some(Signals::catch(names)?))
}

/// Refuses keys that nobody can press.
pub fn check_detach_keys(keys: &str) -> Result {
    match parse_keys(keys) {
        Ok(_) => Ok(()),
        Err(problem) => Err(Failure::new(format!("invalid detach keys ({keys}): {problem}"))),
    }
}

/// `ctrl-a,b`
fn parse_keys(keys: &str) -> std::result::Result<Vec<u8>, String> {
    if keys.is_empty() {
        return Ok(DETACH.into());
    }
    let read = |key: &str| match key.as_bytes() {
        [one] => Ok(*one),
        [b'c', b't', b'r', b'l', b'-', letter] => match letter {
            b'a'..=b'z' => Ok(letter - b'a' + 1),
            b'@' => Ok(0),
            b'[' => Ok(27),
            b'\\' => Ok(28),
            b']' => Ok(29),
            b'^' => Ok(30),
            b'_' => Ok(31),
            _ => Err(format!("Unknown character: '{key}'")),
        },
        b"DEL" => Ok(127),
        _ => Err(format!("Unknown character: '{key}'")),
    };
    keys.split(',').map(read).collect()
}

impl Session<'_> {
    /// Goes on until the program closes its output, or the user leaves. `until` is a file that has
    /// something to read when the program ends, for programs whose output nobody sees.
    pub fn run(
        mut self,
        mut signals: Option<Signals>,
        forward: bool,
        until: Option<RawFd>,
    ) -> Result<End> {
        let mut keys = Keys::new(parse_keys(&self.detach_keys)?);
        let raw = (self.input && self.tty).then(|| RawMode::begin(INPUT)).flatten();
        let mut window = Resizing::new(self.resize);
        let mut split = Demultiplexer::default();
        let mut pending: Vec<u8> = Vec::new();
        let mut reads_input = self.input;
        let mut ended_input = !self.input;
        self.attached.socket.set_blocking(false);
        let early = std::mem::take(&mut self.attached.early);
        self.show(&mut split, &early, forward)?;
        loop {
            let limit = window.step(|| self.fit_window());
            let socket = self.attached.socket.file();
            let ready = sys::wait(
                &[
                    Watch { file: socket, read: true, write: !pending.is_empty() },
                    // What the program does not take has to wait outside.
                    Watch {
                        file: INPUT,
                        read: reads_input && pending.len() < BUFFER,
                        write: false,
                    },
                    Watch::read(signals.as_ref().map_or(-1, Signals::file)),
                    Watch::read(until.filter(|_| !self.output).unwrap_or(-1)),
                ],
                limit,
            );
            for name in signals.as_mut().map(Signals::take).unwrap_or_default() {
                if name == "WINCH" && self.tty {
                    self.fit_window();
                } else if forward {
                    let query = Query::new().set("signal", name);
                    let _ = self.engine.post(&format!("{}/kill", self.path), &query, None);
                } else if name != "WINCH" {
                    drop(raw);
                    return Err(Failure::code(128 + sys::signal_number(name).unwrap_or(0)));
                }
            }
            if ready[1].read {
                let typed = sys::read(INPUT, BUFFER).unwrap_or_default();
                if typed.is_empty() {
                    reads_input = false;
                } else if self.tty {
                    if !keys.pass(&typed, &mut pending) {
                        let _ = self.attached.socket.write(&pending);
                        return Ok(End::Detached);
                    }
                } else {
                    pending.extend(typed);
                }
            }
            if !pending.is_empty() {
                match self.attached.socket.write(&pending) {
                    Ok(count) => drop(pending.drain(..count)),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    // The program does not read any more, but it can still print.
                    Err(_) => {
                        pending.clear();
                        reads_input = false;
                    }
                }
            }
            if !reads_input && !ended_input && pending.is_empty() {
                self.attached.socket.end_input();
                ended_input = true;
                if !self.output {
                    return Ok(End::Closed);
                }
            }
            if ready[0].read {
                let mut data = [0; BUFFER];
                match self.attached.socket.read(&mut data) {
                    Ok(0) => return Ok(End::Closed),
                    Ok(count) => self.show(&mut split, &data[..count], forward)?,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    Err(error) if error.kind() == io::ErrorKind::ConnectionReset => {
                        return Ok(End::Closed);
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            if ready[3].read {
                return Ok(End::Closed);
            }
        }
    }

    /// Somebody who catches signals does not end if the reader is gone.
    fn show(&self, split: &mut Demultiplexer, data: &[u8], catches_signals: bool) -> Result {
        let write = if catches_signals { output::try_write } else { write };
        if self.tty { write(OUTPUT, data) } else { split.split(data, write) }
    }

    fn fit_window(&self) -> bool {
        let Some(size) = sys::window_size(OUTPUT) else { return true };
        self.set_size(size.rows, size.columns)
    }

    fn set_size(&self, rows: u16, columns: u16) -> bool {
        set_size(self.engine, &self.path, rows, columns)
    }
}

/// Tells a program the size of its terminal. `path` is that of its container or `exec`.
pub fn set_size(engine: &Engine, path: &str, rows: u16, columns: u16) -> bool {
    let query = Query::new().set("h", rows.to_string()).set("w", columns.to_string());
    engine.post(&format!("{path}/resize"), &query, None).is_ok()
}

/// The first attempts to tell the size can come too early.
struct Resizing {
    attempts: u32,
    next: Instant,
}

impl Resizing {
    const ATTEMPTS: u32 = 11;

    fn new(wanted: bool) -> Resizing {
        Resizing { attempts: if wanted { 0 } else { Self::ATTEMPTS }, next: Instant::now() }
    }

    /// Tries it if it is time. Returns when to come back.
    fn step(&mut self, fit: impl Fn() -> bool) -> Option<Duration> {
        let now = Instant::now();
        if self.attempts < Self::ATTEMPTS && now >= self.next {
            self.attempts += 1;
            if fit() {
                self.attempts = Self::ATTEMPTS;
            } else if self.attempts == Self::ATTEMPTS {
                output::note("failed to resize tty, using default size");
            }
            self.next = now + Duration::from_millis(u64::from(self.attempts) * 10);
        }
        (self.attempts < Self::ATTEMPTS).then(|| self.next.saturating_duration_since(now))
    }
}

fn write(file: RawFd, data: &[u8]) -> Result {
    output::write(file, data);
    Ok(())
}

/// Finds the keys that end a session. Until it is clear that the user means something else, those
/// that could be the beginning of them are held back.
struct Keys {
    wanted: Vec<u8>,
    /// How many of them the user has pressed.
    seen: usize,
}

impl Keys {
    fn new(wanted: Vec<u8>) -> Keys {
        Keys { wanted, seen: 0 }
    }

    /// Adds what belongs to the program to `out`. Returns `false` if the user wants to leave.
    fn pass(&mut self, typed: &[u8], out: &mut Vec<u8>) -> bool {
        for &byte in typed {
            if byte == self.wanted[self.seen] {
                self.seen += 1;
                if self.seen == self.wanted.len() {
                    return false;
                }
                continue;
            }
            out.extend_from_slice(&self.wanted[..self.seen]);
            self.seen = 0;
            out.push(byte);
        }
        true
    }
}

/// Takes apart what programs without a terminal print. Standard output and errors share a stream,
/// and in front of each piece are eight bytes with its kind and length.
#[derive(Default)]
pub struct Demultiplexer {
    header: Vec<u8>,
    left: usize,
    /// A message of the engine about the stream itself.
    message: Vec<u8>,
}

impl Demultiplexer {
    /// Prints what has arrived, each to the place where it belongs.
    pub fn show(&mut self, data: &[u8]) -> Result {
        self.split(data, write)
    }

    fn split(&mut self, mut data: &[u8], mut write: impl FnMut(RawFd, &[u8]) -> Result) -> Result {
        while !data.is_empty() {
            if self.header.len() < 8 {
                let count = data.len().min(8 - self.header.len());
                self.header.extend_from_slice(&data[..count]);
                data = &data[count..];
                if let [_, _, _, _, a, b, c, d] = self.header[..] {
                    self.left = u32::from_be_bytes([a, b, c, d]) as usize;
                }
            }
            if self.header.len() == 8 {
                let (now, rest) = data.split_at(data.len().min(self.left));
                self.left -= now.len();
                data = rest;
                match self.header[0] {
                    _ if now.is_empty() => {}
                    0 | 1 => write(OUTPUT, now)?,
                    2 => write(ERRORS, now)?,
                    3 => self.message.extend_from_slice(now),
                    other => {
                        return Err(Failure::new(format!("Unrecognized input header: {other}")));
                    }
                }
                if self.left == 0 {
                    if self.header[0] == 3 {
                        let message = String::from_utf8_lossy(&self.message);
                        return Err(Failure::new(format!(
                            "error from daemon in stream: {message}"
                        )));
                    }
                    self.header.clear();
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_keys_to_leave() {
        let mut keys = Keys::new(parse_keys("").unwrap());
        let mut out = Vec::new();
        assert!(keys.pass(b"ab\x10", &mut out) && out == b"ab");
        assert!(keys.pass(b"c", &mut out) && out == b"ab\x10c");
        assert!(!keys.pass(b"d\x10\x11", &mut out) && out == b"ab\x10cd");
        assert_eq!(parse_keys("ctrl-a,b,DEL"), Ok(vec![1, b'b', 127]));
        assert_eq!(parse_keys("ctrl-"), Err("Unknown character: 'ctrl-'".into()));
    }

    #[test]
    fn takes_streams_apart() {
        let stream = b"\x01\0\0\0\0\0\0\x03out\x02\0\0\0\0\0\0\x03err\x01\0\0\0\0\0\0\x01!";
        for size in 1..stream.len() {
            let mut split = Demultiplexer::default();
            let (mut out, mut err) = (Vec::new(), Vec::new());
            for piece in stream.chunks(size) {
                let write = |file, data: &[u8]| {
                    if file == OUTPUT { &mut out } else { &mut err }.extend_from_slice(data);
                    Ok(())
                };
                split.split(piece, write).unwrap();
            }
            assert_eq!((out, err), (b"out!".to_vec(), b"err".to_vec()));
        }
        let error = Demultiplexer::default().split(b"\x03\0\0\0\0\0\0\x02no", |_, _| Ok(()));
        assert_eq!(error.unwrap_err().message, "error from daemon in stream: no");
    }
}
