//! The frames between the editor and the container. The README in the folder above describes them.

use std::io;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::sys;

const HEADER: usize = 12;

/// No frame has more data, so that others do not wait for long.
pub const PIECE: usize = 64 << 10;

/// The editor only sends more than this if something is wrong.
const LARGEST: usize = 16 << 20;

/// How long a small piece of output waits for what comes after it. Most programs end right after
/// their output, and then everything arrives in the editor as one message.
const PATIENCE: Duration = Duration::from_millis(1);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Kind {
    /// Something begins. JSON says what.
    Open = 1,
    Data = 2,
    /// The same for what a program writes to its standard error.
    Errors = 3,
    /// No more data comes from this side.
    End = 4,
    /// It is over. JSON says how.
    Close = 5,
    /// So many bytes have been taken, and as many more may come.
    More = 6,
}

impl Kind {
    fn of(number: u8) -> Option<Kind> {
        [Kind::Open, Kind::Data, Kind::Errors, Kind::End, Kind::Close, Kind::More]
            .into_iter()
            .find(|kind| *kind as u8 == number)
    }
}

pub struct Frame {
    pub kind: Kind,
    pub number: u32,
    pub data: Vec<u8>,
}

/// Puts the frames together from what arrives.
#[derive(Default)]
pub struct Input {
    rest: Vec<u8>,
}

impl Input {
    pub fn is_empty(&self) -> bool {
        self.rest.is_empty()
    }

    pub fn add(&mut self, data: &[u8]) {
        self.rest.extend_from_slice(data);
    }

    pub fn next(&mut self) -> Result<Option<Frame>, String> {
        let Some((header, rest)) = self.rest.split_at_checked(HEADER) else { return Ok(None) };
        let number_at = |at: usize| u32::from_be_bytes(header[at..at + 4].try_into().unwrap());
        let (number, length) = (number_at(4), number_at(8) as usize);
        let kind = Kind::of(header[0]).filter(|_| length <= LARGEST);
        let kind = kind.ok_or_else(|| format!("This is not a frame: {header:?}"))?;
        let Some(data) = rest.get(..length) else { return Ok(None) };
        let frame = Frame { kind, number, data: data.to_vec() };
        self.rest.drain(..HEADER + length);
        Ok(Some(frame))
    }
}

/// What waits for the editor.
#[derive(Default)]
pub struct Output {
    waiting: Vec<u8>,
    is_urgent: bool,
    since: Option<Instant>,
}

impl Output {
    pub fn data(&mut self, kind: Kind, number: u32, data: &[u8]) {
        let mut header = [0; HEADER];
        header[0] = kind as u8;
        header[4..8].copy_from_slice(&number.to_be_bytes());
        header[8..].copy_from_slice(&(data.len() as u32).to_be_bytes());
        self.waiting.extend_from_slice(&header);
        self.waiting.extend_from_slice(data);
        self.since.get_or_insert_with(Instant::now);
    }

    pub fn json(&mut self, kind: Kind, number: u32, value: &impl Serialize) {
        let text = serde_json::to_vec(value).expect("our own structures can be written");
        self.data(kind, number, &text);
        self.hurry();
    }

    /// Nothing that belongs to it comes soon.
    pub fn hurry(&mut self) {
        self.is_urgent = true;
    }

    pub fn len(&self) -> usize {
        self.waiting.len()
    }

    /// How long it can still wait.
    pub fn patience(&self) -> Option<Duration> {
        let since = self.since?;
        if self.is_urgent || self.waiting.len() >= PIECE {
            return Some(Duration::ZERO);
        }
        Some(PATIENCE.saturating_sub(since.elapsed()))
    }

    /// Writes as much as there is space for.
    pub fn write(&mut self, file: std::os::fd::RawFd) -> io::Result<()> {
        let mut done = 0;
        while done < self.waiting.len() {
            match sys::write(file, &self.waiting[done..]) {
                Ok(count) => done += count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Err(error),
            }
        }
        self.waiting.drain(..done);
        if self.waiting.is_empty() {
            self.since = None;
            self.is_urgent = false;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_arrive_in_any_pieces() {
        let mut output = Output::default();
        output.data(Kind::Data, 7, b"hello");
        output.json(Kind::Close, 0x0102_0304, &serde_json::json!({ "exit": 0 }));
        for size in [1, 5, 12, 100] {
            let mut input = Input::default();
            let mut frames = Vec::new();
            for piece in output.waiting.chunks(size) {
                input.add(piece);
                while let Some(frame) = input.next().unwrap() {
                    frames.push((frame.kind, frame.number, frame.data));
                }
            }
            assert_eq!(
                frames,
                [
                    (Kind::Data, 7, b"hello".to_vec()),
                    (Kind::Close, 0x0102_0304, b"{\"exit\":0}".to_vec()),
                ]
            );
        }
    }

    #[test]
    fn nonsense_is_an_error() {
        let mut input = Input::default();
        input.add(b"Usage: something else");
        assert!(input.next().is_err());
    }
}
