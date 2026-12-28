//! What Docker's client with its plugin buildx finds instead of BuildKit: an error that says what to
//! do. If nobody answered at all, buildx would download BuildKit, which takes minutes, and try to run
//! it in a container with all rights, which a browser cannot give it.
//!
//! buildx speaks gRPC over HTTP/2. This knows just enough of both to give the same answer to every
//! call.

use crate::api::Response;
use futures::StreamExt;
use futures::channel::mpsc;
use std::collections::BTreeMap;

const ADVICE: &str =
    "wci builds images itself, without BuildKit. Set DOCKER_BUILDKIT=0, and build again";
/// `FAILED_PRECONDITION`: it makes no sense to try again.
const STATUS: &str = "9";

/// Every client begins with this.
const PREFACE: &[u8] = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
/// Of a frame, before its content: the length, the type, flags and the number of the stream.
const HEAD: usize = 9;
/// Nobody may send longer frames without asking.
const LONGEST: usize = 16 << 10;

const HEADERS: u8 = 1;
const SETTINGS: u8 = 4;
const PING: u8 = 6;

/// The flag of `SETTINGS` and `PING` that tells that they have arrived.
const RECEIVED: u8 = 1;
/// The flags of `HEADERS` that are complete, and the last of their stream.
const ONLY: u8 = 4 | 1;

/// Answers `POST /grpc`.
pub(crate) fn refuse() -> Response {
    let (input, from_client) = mpsc::channel::<Vec<u8>>(0);
    let mut answers = Answers::default();
    let body = from_client.map(move |data| Ok(answers.read(&data)));
    let headers = [("connection", "Upgrade"), ("upgrade", "h2c")];
    let headers = headers.map(|(name, value)| (name.into(), value.into()));
    Response {
        status: 101,
        headers: BTreeMap::from(headers),
        body: body.boxed_local(),
        input: Some(input),
    }
}

#[derive(Default)]
struct Answers {
    has_begun: bool,
    received: Vec<u8>,
}

impl Answers {
    /// Takes the next bytes of the client, and returns the answer to them.
    fn read(&mut self, data: &[u8]) -> Vec<u8> {
        self.received.extend(data);
        let mut answer = Vec::new();
        if !self.has_begun {
            if self.received.len() < PREFACE.len() {
                return answer;
            }
            self.received.drain(..PREFACE.len());
            self.has_begun = true;
            answer.extend(frame(SETTINGS, 0, [0; 4], &[]));
        }
        while let Some(&[a, b, c, kind, flags, ref stream @ ..]) =
            self.received.first_chunk::<HEAD>()
        {
            let length = u32::from_be_bytes([0, a, b, c]) as usize;
            if length > LONGEST {
                // This is not a client that anything can be explained to.
                self.received.clear();
                break;
            }
            if self.received.len() < HEAD + length {
                break;
            }
            let stream = *stream;
            let content: Vec<u8> = self.received.drain(..HEAD + length).skip(HEAD).collect();
            match kind {
                SETTINGS if flags & RECEIVED == 0 => {
                    answer.extend(frame(SETTINGS, RECEIVED, [0; 4], &[]));
                }
                PING if flags & RECEIVED == 0 => {
                    answer.extend(frame(PING, RECEIVED, [0; 4], &content));
                }
                HEADERS => answer.extend(frame(HEADERS, ONLY, stream, &refusal())),
                _ => {}
            }
        }
        answer
    }
}

fn frame(kind: u8, flags: u8, stream: [u8; 4], content: &[u8]) -> Vec<u8> {
    let length = (content.len() as u32).to_be_bytes();
    [&length[1..], &[kind, flags], &stream, content].concat()
}

/// The headers of an answer that is over. In the table of HTTP/2, number 8 is `:status: 200`, and a
/// zero says that a name and a value follow as they are.
fn refusal() -> Vec<u8> {
    let mut headers = vec![0x80 | 8];
    let texts =
        [("content-type", "application/grpc"), ("grpc-status", STATUS), ("grpc-message", ADVICE)];
    for (name, value) in texts {
        headers.push(0);
        for text in [name, value] {
            debug_assert!(text.len() < 127, "longer ones need more than one byte for the length");
            headers.push(text.len() as u8);
            headers.extend(text.as_bytes());
        }
    }
    headers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_every_call() {
        let settings = frame(SETTINGS, 0, [0; 4], &[0, 3, 0, 0, 0, 100]);
        let call = frame(HEADERS, 4, [0, 0, 0, 5], b"some headers");
        let data = frame(0, 1, [0, 0, 0, 5], b"a message");
        let ping = frame(PING, 0, [0; 4], b"12345678");
        let sent = [PREFACE, &settings, &call, &data, &ping].concat();
        let expected = [
            frame(SETTINGS, 0, [0; 4], &[]),
            frame(SETTINGS, RECEIVED, [0; 4], &[]),
            frame(HEADERS, ONLY, [0, 0, 0, 5], &refusal()),
            frame(PING, RECEIVED, [0; 4], b"12345678"),
        ]
        .concat();
        for size in [1, 7, 1000] {
            let mut answers = Answers::default();
            let answer: Vec<u8> = sent.chunks(size).flat_map(|piece| answers.read(piece)).collect();
            assert_eq!(answer, expected, "{size}");
        }
        let mut answers = Answers::default();
        assert_eq!(answers.read(&[PREFACE, &[0xff; 20]].concat()), frame(SETTINGS, 0, [0; 4], &[]));
    }
}
