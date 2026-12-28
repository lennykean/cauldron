//! The output of a program without a terminal, as `logs`, `attach` and `exec` send it. With a
//! terminal, there is only one stream, and the bytes come as they are.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stream {
    Stdout,
    Stderr,
}

/// Output of a program with a terminal, as it is.
pub const RAW: &str = "application/vnd.docker.raw-stream";
/// Output of a program without a terminal, in frames.
pub const MULTIPLEXED: &str = "application/vnd.docker.multiplexed-stream";

const HEADER: usize = 8;

/// Each piece of output starts with 8 bytes that say which stream it belongs to and how long it is.
pub fn frame_header(stream: Stream, length: usize) -> [u8; HEADER] {
    let number = match stream {
        Stream::Stdout => 1,
        Stream::Stderr => 2,
    };
    let [a, b, c, d] = (length as u32).to_be_bytes();
    [number, 0, 0, 0, a, b, c, d]
}

/// Takes frames apart, no matter where the data was cut on its way.
#[derive(Debug, Default)]
pub struct Frames {
    header: Vec<u8>,
    stream: Option<Stream>,
    /// How much of the current frame is missing.
    left: usize,
}

impl Frames {
    /// Returns the pieces of output in the data. They can be parts of a frame, so nothing waits for
    /// the rest of a long one. Fails if this is not such output.
    pub fn read<'a>(&mut self, mut data: &'a [u8]) -> Result<Vec<(Stream, &'a [u8])>, String> {
        let mut pieces = Vec::new();
        while !data.is_empty() {
            if self.left == 0 {
                let part = data.len().min(HEADER - self.header.len());
                self.header.extend_from_slice(&data[..part]);
                data = &data[part..];
                let [number, 0, 0, 0, a, b, c, d] = self.header[..] else {
                    if self.header.len() < HEADER {
                        break;
                    }
                    return Err("this is not the output of a container".into());
                };
                self.stream = match number {
                    // Docker has a third one for its own errors.
                    1 => Some(Stream::Stdout),
                    2 | 3 => Some(Stream::Stderr),
                    _ => return Err(format!("there is no stream with the number {number}")),
                };
                self.left = u32::from_be_bytes([a, b, c, d]) as usize;
                self.header.clear();
                continue;
            }
            let (piece, rest) = data.split_at(data.len().min(self.left));
            self.left -= piece.len();
            data = rest;
            pieces.extend(self.stream.map(|stream| (stream, piece)));
        }
        Ok(pieces)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_frames_wherever_the_data_is_cut() {
        let mut data = Vec::new();
        let expected = [(Stream::Stdout, "hello"), (Stream::Stderr, "oh"), (Stream::Stdout, "!")];
        for (stream, text) in expected {
            data.extend(frame_header(stream, text.len()));
            data.extend(text.as_bytes());
        }
        // An empty frame is allowed, and says nothing.
        data.extend(frame_header(Stream::Stdout, 0));
        for size in 1..=data.len() {
            let mut frames = Frames::default();
            let mut found: Vec<(Stream, String)> = Vec::new();
            for part in data.chunks(size) {
                for (stream, piece) in frames.read(part).unwrap() {
                    let text = std::str::from_utf8(piece).unwrap();
                    match found.last_mut() {
                        Some((last, whole)) if *last == stream => whole.push_str(text),
                        _ => found.push((stream, text.into())),
                    }
                }
            }
            let found: Vec<_> = found.iter().map(|(stream, text)| (*stream, &text[..])).collect();
            assert_eq!(found, expected, "in pieces of {size}");
        }
        assert!(Frames::default().read(b"plain text").is_err());
    }
}
