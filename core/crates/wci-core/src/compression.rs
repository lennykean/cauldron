//! Archives that clients send are often compressed. As in Docker, nobody has to say so.

use crate::host::Bytes;
use flate2::write::MultiGzDecoder;
use futures::stream::{self, StreamExt};
use std::io::Write;

/// The first bytes of the formats that Docker knows.
const GZIP: &[u8] = &[0x1f, 0x8b];
const OTHERS: [(&[u8], &str); 3] = [
    (b"BZh", "bzip2"),
    (&[0xfd, b'7', b'z', b'X', b'Z', 0], "xz"),
    (&[0x28, 0xb5, 0x2f, 0xfd], "zstd"),
];
const LONGEST_MARK: usize = 6;

/// At most this many bytes are unpacked at once. They can become a thousand times as many.
const STEP: usize = 4 << 10;

enum State {
    Start(Bytes),
    Plain(Bytes),
    Gzip(Box<Gzip>),
}

struct Gzip {
    input: Bytes,
    /// Pieces that have arrived, the last one first.
    waiting: Vec<Vec<u8>>,
    decoder: MultiGzDecoder<Vec<u8>>,
}

/// Unpacks an archive if it is compressed, and passes on everything else as it is.
pub fn decompress(input: Bytes) -> Bytes {
    stream::try_unfold(State::Start(input.fuse().boxed_local()), |state| async move {
        match state {
            State::Start(input) => start(input).await,
            State::Plain(mut input) => {
                let next = input.next().await.transpose()?;
                Ok(next.map(|piece| (piece, State::Plain(input))))
            }
            State::Gzip(mut gzip) => {
                let piece = gzip.next().await?;
                Ok(piece.map(|piece| (piece, State::Gzip(gzip))))
            }
        }
    })
    .boxed_local()
}

/// Reads enough to recognise the format.
async fn read_mark(input: &mut Bytes) -> Result<Vec<u8>, String> {
    let mut first = Vec::new();
    while first.len() < LONGEST_MARK {
        match input.next().await.transpose()? {
            Some(piece) => first.extend(piece),
            None => break,
        }
    }
    Ok(first)
}

/// One of the formats that Docker knows and [`decompress`] does not.
fn other_format(first: &[u8]) -> Option<&'static str> {
    OTHERS.iter().find(|(mark, _)| first.starts_with(mark)).map(|(_, name)| *name)
}

/// The name of the format if [`decompress`] cannot read this. Also gives the bytes back.
pub(crate) async fn unreadable(mut input: Bytes) -> Result<(Option<&'static str>, Bytes), String> {
    let first = read_mark(&mut input).await?;
    Ok((other_format(&first), stream::iter([Ok(first)]).chain(input).boxed_local()))
}

async fn start(mut input: Bytes) -> Result<Option<(Vec<u8>, State)>, String> {
    let first = read_mark(&mut input).await?;
    if let Some(name) = other_format(&first) {
        return Err(format!(
            "The archive is compressed with {name}, which wci cannot read. Use gzip"
        ));
    }
    if !first.starts_with(GZIP) {
        return Ok(Some((first, State::Plain(input))));
    }
    let decoder = MultiGzDecoder::new(Vec::new());
    let mut gzip = Box::new(Gzip { input, waiting: Vec::new(), decoder });
    gzip.push(&first);
    let piece = gzip.next().await?;
    Ok(piece.map(|piece| (piece, State::Gzip(gzip))))
}

impl Gzip {
    fn push(&mut self, piece: &[u8]) {
        self.waiting.extend(piece.chunks(STEP).rev().map(<[u8]>::to_vec));
    }

    async fn next(&mut self) -> Result<Option<Vec<u8>>, String> {
        let invalid = |error| format!("The archive cannot be unpacked: {error}");
        loop {
            let Some(piece) = self.waiting.pop() else {
                match self.input.next().await.transpose()? {
                    Some(piece) => self.push(&piece),
                    None => {
                        self.decoder.try_finish().map_err(invalid)?;
                        let last = std::mem::take(self.decoder.get_mut());
                        return Ok(Some(last).filter(|last| !last.is_empty()));
                    }
                }
                continue;
            };
            self.decoder.write_all(&piece).map_err(invalid)?;
            let unpacked = std::mem::take(self.decoder.get_mut());
            if !unpacked.is_empty() {
                return Ok(Some(unpacked));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use futures::executor::block_on;

    fn unpack(bytes: &[u8], size: usize) -> Result<Vec<u8>, String> {
        let pieces: Vec<_> = bytes.chunks(size).map(|piece| Ok(piece.to_vec())).collect();
        block_on(async {
            let mut unpacked = Vec::new();
            let mut pieces = decompress(stream::iter(pieces).boxed_local());
            while let Some(piece) = pieces.next().await {
                unpacked.extend(piece?);
            }
            Ok(unpacked)
        })
    }

    fn pack(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn unpacks_only_what_is_compressed() {
        let text = "0123456789".repeat(50_000).into_bytes();
        for size in [1, 7, 10_000, 1 << 20] {
            assert_eq!(unpack(&pack(&text), size).unwrap(), text, "in pieces of {size}");
            assert_eq!(unpack(&text, size).unwrap(), text, "in pieces of {size}");
        }
        // Two archives in a row are one.
        assert_eq!(unpack(&[pack(b"ab"), pack(b"cd")].concat(), 5).unwrap(), b"abcd");
        for short in [&b""[..], b"a", b"BZ"] {
            assert_eq!(unpack(short, 1).unwrap(), short);
        }
    }

    #[test]
    fn says_what_it_cannot_read() {
        assert!(unpack(b"BZh91AY&SY", 3).unwrap_err().contains("bzip2"));
        assert!(unpack(&[0xfd, b'7', b'z', b'X', b'Z', 0, 1], 1).unwrap_err().contains("xz"));
        let mut broken = pack(&[5; 100_000]);
        broken.truncate(60);
        assert!(unpack(&broken, 10).unwrap_err().starts_with("The archive cannot be unpacked"));
    }
}
