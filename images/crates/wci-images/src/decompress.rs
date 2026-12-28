//! Undoes the compression of a layer, as much at a time as the caller has room for.

use crate::{Error, Result};
use flate2::{Crc, Decompress, FlushDecompress, Status};
use ruzstd::decoding::{BlockDecodingStrategy, FrameDecoder, errors::FrameDecoderError};
use std::io::Read;

/// Like Docker, this looks at the first bytes to find out which compression was used. The media
/// type in the manifest is not always right.
#[allow(clippy::large_enum_variant)] // There is only one of these for each layer.
pub enum Decompressor {
    /// `verify` says whether to compare checksums. The digest of a layer says more, and to compute
    /// both would take more time. But nobody knows the digest of what a user imports.
    Undecided {
        verify: bool,
    },
    Plain,
    Gzip(Gzip),
    Zstd(Zstd),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Compression {
    None = 0,
    Gzip = 1,
    Zstd = 2,
}

/// How much input was used, and how much output there is.
pub type Progress = (usize, usize);

impl Decompressor {
    /// Decodes until there is no more room or no more input. `last` means that the input ends here.
    /// Input that was not used has to come again, together with what follows it.
    pub fn decode(&mut self, input: &[u8], output: &mut [u8], last: bool) -> Result<Progress> {
        if let Decompressor::Undecided { verify } = *self {
            if input.len() < 4 && !last {
                return Ok((0, 0));
            }
            *self = Self::choose(input, verify)?;
        }
        match self {
            Decompressor::Undecided { .. } => unreachable!("it has just been decided"),
            Decompressor::Plain => {
                let size = input.len().min(output.len());
                output[..size].copy_from_slice(&input[..size]);
                Ok((size, size))
            }
            Decompressor::Gzip(gzip) => gzip.decode(input, output),
            Decompressor::Zstd(zstd) => zstd.decode(input, output, last),
        }
    }

    fn choose(start: &[u8], verify: bool) -> Result<Decompressor> {
        Ok(match start {
            [0x1f, 0x8b, ..] => {
                let checksum = verify.then(Crc::new);
                Decompressor::Gzip(Gzip { checksum, ..Gzip::default() })
            }
            // The second pattern is a skippable frame. Some tools put one at the start.
            [0x28, 0xb5, 0x2f, 0xfd, ..] | [0x50..=0x5f, 0x2a, 0x4d, 0x18, ..] => {
                Decompressor::Zstd(Zstd::default())
            }
            [b'B', b'Z', b'h', ..] | [0xfd, b'7', b'z', b'X', ..] => {
                return Err(Error::Unsupported("a layer compressed with bzip2 or xz".into()));
            }
            _ => Decompressor::Plain,
        })
    }

    pub fn compression(&self) -> Compression {
        match self {
            Decompressor::Undecided { .. } | Decompressor::Plain => Compression::None,
            Decompressor::Gzip(_) => Compression::Gzip,
            Decompressor::Zstd(_) => Compression::Zstd,
        }
    }

    /// Fails if the data ended too early. `rest` is input that was not used.
    pub fn finish(&self, rest: &[u8]) -> Result<()> {
        let is_complete = match self {
            Decompressor::Undecided { .. } | Decompressor::Plain => true,
            Decompressor::Gzip(gzip) => matches!(gzip.part, Part::Header(Header::Start)),
            Decompressor::Zstd(zstd) => !zstd.in_frame && zstd.skip == 0,
        };
        if is_complete && rest.is_empty() {
            return Ok(());
        }
        Err(Error::Invalid("the compressed data ends too early".into()))
    }
}

/// Some tools write a layer as many small gzip files in a row.
#[derive(Default)]
pub struct Gzip {
    part: Part,
    inflate: Option<Decompress>,
    /// Of the current file, if somebody wants to know.
    checksum: Option<Crc>,
    trailer: [u8; Gzip::TRAILER],
}

enum Part {
    Header(Header),
    Data,
    /// Checksum and size. So many bytes of it are still to come.
    Trailer(usize),
}

/// The parts of a gzip header, in their order.
#[derive(Clone, Copy)]
enum Header {
    Start,
    ExtraSize { flags: u8 },
    Extra { flags: u8, left: usize },
    Name { flags: u8 },
    Comment { flags: u8 },
    Checksum,
}

impl Default for Part {
    fn default() -> Self {
        Part::Header(Header::Start)
    }
}

impl Gzip {
    const TRAILER: usize = 8;

    fn decode(&mut self, input: &[u8], output: &mut [u8]) -> Result<Progress> {
        let (mut used, mut made) = (0, 0);
        while used < input.len() && made < output.len() {
            let rest = &input[used..];
            match self.part {
                Part::Header(header) => {
                    let Some((size, next)) = header.read(rest)? else { break };
                    used += size;
                    self.part = match next {
                        Some(next) => Part::Header(next),
                        None => {
                            self.inflate.get_or_insert_with(|| Decompress::new(false)).reset(false);
                            Part::Data
                        }
                    };
                }
                Part::Data => {
                    let inflate = self.inflate.as_mut().expect("the header comes first");
                    let before = (inflate.total_in(), inflate.total_out());
                    let status = inflate
                        .decompress(rest, &mut output[made..], FlushDecompress::None)
                        .map_err(|error| Error::Invalid(format!("gzip: {error}")))?;
                    used += (inflate.total_in() - before.0) as usize;
                    let start = made;
                    made += (inflate.total_out() - before.1) as usize;
                    if let Some(checksum) = &mut self.checksum {
                        checksum.update(&output[start..made]);
                    }
                    if status == Status::StreamEnd {
                        self.part = Part::Trailer(Self::TRAILER);
                    }
                }
                Part::Trailer(left) => {
                    let size = left.min(rest.len());
                    used += size;
                    self.trailer[Self::TRAILER - left..][..size].copy_from_slice(&rest[..size]);
                    self.part = match left - size {
                        0 => {
                            self.verify()?;
                            Part::default()
                        }
                        left => Part::Trailer(left),
                    };
                }
            }
        }
        Ok((used, made))
    }

    /// Compares what the end of a file says with what came out of it.
    fn verify(&mut self) -> Result<()> {
        let Some(actual) = &mut self.checksum else { return Ok(()) };
        let [a, b, c, d, size @ ..] = self.trailer;
        let expected = (u32::from_le_bytes([a, b, c, d]), u32::from_le_bytes(size));
        let is_same = (actual.sum(), actual.amount()) == expected;
        actual.reset();
        if is_same { Ok(()) } else { Err(Error::Invalid("gzip: invalid checksum".into())) }
    }
}

impl Header {
    /// Reads one part. Returns its size and the part after it, if there is another one. Returns
    /// nothing if it is not complete.
    fn read(self, input: &[u8]) -> Result<Option<(usize, Option<Header>)>> {
        let text_end = || input.iter().position(|&byte| byte == 0).map(|end| end + 1);
        let (size, next) = match self {
            Header::Start => {
                let Some(start) = input.first_chunk::<10>() else { return Ok(None) };
                if start[..3] != [0x1f, 0x8b, 8] {
                    return Err(Error::Invalid("gzip: this is not the start of a file".into()));
                }
                (10, Header::after_start(start[3]))
            }
            Header::ExtraSize { flags } => {
                let Some(size) = input.first_chunk::<2>() else { return Ok(None) };
                (2, Some(Header::Extra { flags, left: u16::from_le_bytes(*size).into() }))
            }
            Header::Extra { flags, left } => {
                let size = left.min(input.len());
                match left - size {
                    0 => (size, Header::after_extra(flags)),
                    left => (size, Some(Header::Extra { flags, left })),
                }
            }
            // Texts are not limited, so that what is there of them is used up right away.
            Header::Name { flags } => match text_end() {
                Some(end) => (end, Header::after_name(flags)),
                None => (input.len(), Some(self)),
            },
            Header::Comment { flags } => match text_end() {
                Some(end) => (end, Header::after_comment(flags)),
                None => (input.len(), Some(self)),
            },
            Header::Checksum if input.len() < 2 => return Ok(None),
            Header::Checksum => (2, None),
        };
        Ok(Some((size, next)))
    }

    fn after_start(flags: u8) -> Option<Header> {
        if flags & 4 != 0 { Some(Header::ExtraSize { flags }) } else { Self::after_extra(flags) }
    }

    fn after_extra(flags: u8) -> Option<Header> {
        if flags & 8 != 0 { Some(Header::Name { flags }) } else { Self::after_name(flags) }
    }

    fn after_name(flags: u8) -> Option<Header> {
        if flags & 16 != 0 { Some(Header::Comment { flags }) } else { Self::after_comment(flags) }
    }

    fn after_comment(flags: u8) -> Option<Header> {
        (flags & 2 != 0).then_some(Header::Checksum)
    }
}

/// A zstd file is a row of frames, and a frame is a row of blocks of up to 128 KB. The decoder can
/// only read whole blocks, so input that is not a complete block stays unused.
#[derive(Default)]
pub struct Zstd {
    decoder: FrameDecoder,
    in_frame: bool,
    /// Whether the current frame ends with a checksum.
    checksum: bool,
    /// All blocks of a frame are decoded, but nobody has compared its checksum.
    is_unverified: bool,
    /// How much of a skippable frame is still to come. Some tools store an index in one.
    skip: usize,
}

impl Zstd {
    const LARGEST_FRAME_HEADER: usize = 18;

    fn decode(&mut self, input: &[u8], output: &mut [u8], last: bool) -> Result<Progress> {
        let (mut used, mut made) = (0, 0);
        loop {
            // What is decoded already comes first. The decoder keeps what later blocks refer to.
            if made < output.len() {
                made += self.decoder.read(&mut output[made..])?;
            }
            let rest = &input[used..];
            if self.decoder.can_collect() > 0 {
                break;
            }
            if std::mem::take(&mut self.is_unverified)
                && self.decoder.get_checksum_from_data() != self.decoder.get_calculated_checksum()
            {
                return Err(Error::Invalid("zstd: invalid checksum".into()));
            }
            if rest.is_empty() {
                break;
            }
            let size = if self.skip > 0 {
                let size = self.skip.min(rest.len());
                self.skip -= size;
                size
            } else if self.in_frame {
                self.block(rest)?
            } else {
                self.header(rest, last)?
            };
            if size == 0 {
                break;
            }
            used += size;
        }
        Ok((used, made))
    }

    /// Decodes a block, and returns its size, or 0 if it is not complete.
    fn block(&mut self, input: &[u8]) -> Result<usize> {
        // A block starts with three bytes: one bit for "last block", two bits for its type, and 21
        // bits for its size.
        let [a, b, c, ..] = *input else { return Ok(0) };
        let header = u32::from_le_bytes([a, b, c, 0]);
        let size = match header >> 1 & 3 {
            1 => 1, // One byte that is repeated.
            _ => (header >> 3) as usize,
        };
        // The last block can be followed by a checksum.
        let checksum = if header & 1 == 1 && self.checksum { 4 } else { 0 };
        let Some(mut block) = input.get(..3 + size + checksum) else { return Ok(0) };
        let size = block.len();
        self.decoder
            .decode_blocks(&mut block, BlockDecodingStrategy::UptoBlocks(1))
            .map_err(invalid)?;
        self.in_frame = !self.decoder.is_finished();
        self.is_unverified = !self.in_frame && self.checksum;
        Ok(size)
    }

    /// Reads the start of a frame, and returns its size, or 0 if it is not complete.
    fn header(&mut self, input: &[u8], last: bool) -> Result<usize> {
        if input.len() < 8 {
            return Ok(0);
        }
        if let [0x50..=0x5f, 0x2a, 0x4d, 0x18, a, b, c, d, ..] = *input {
            self.skip = u32::from_le_bytes([a, b, c, d]) as usize;
            return Ok(8);
        }
        if input.len() < Self::LARGEST_FRAME_HEADER && !last {
            return Ok(0);
        }
        let mut rest = input;
        self.decoder.reset(&mut rest).map_err(invalid)?;
        self.checksum = input[4] & 4 != 0;
        self.in_frame = true;
        Ok(input.len() - rest.len())
    }
}

fn invalid(error: FrameDecoderError) -> Error {
    Error::Invalid(format!("zstd: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use std::io::Write;

    /// Decodes with pieces of input and output of these sizes.
    fn decode(data: &[u8], piece: usize, room: usize) -> Result<Vec<u8>> {
        let mut decompressor = Decompressor::Undecided { verify: true };
        let (mut waiting, mut out, mut buffer) = (Vec::new(), Vec::new(), vec![0; room]);
        let mut pieces = data.chunks(piece).peekable();
        while let Some(piece) = pieces.next() {
            waiting.extend_from_slice(piece);
            loop {
                let last = pieces.peek().is_none();
                let (used, made) = decompressor.decode(&waiting, &mut buffer, last)?;
                waiting.drain(..used);
                out.extend_from_slice(&buffer[..made]);
                if (used, made) == (0, 0) {
                    break;
                }
            }
        }
        decompressor.finish(&waiting)?;
        Ok(out)
    }

    fn gzip(text: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(text).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn reads_gzip_files_in_a_row_with_any_header() {
        let text: Vec<u8> = (0..20_000u32).flat_map(|i| (i * i).to_le_bytes()).collect();
        let (first, second) = text.split_at(30_000);
        // The second file has every optional part: extra data, a name, a comment and a checksum.
        let plain = gzip(second);
        let mut header = plain[..10].to_vec();
        header[3] = 4 | 8 | 16 | 2;
        let options = [&[3, 0][..], b"abc", b"name\0", b"a comment\0", &[1, 2]].concat();
        let data = [gzip(first), header, options, plain[10..].to_vec()].concat();
        for (piece, room) in
            [(1, 100_000), (7, 64), (100, 1000), (data.len(), 1), (data.len(), 1 << 20)]
        {
            assert!(decode(&data, piece, room).unwrap() == text, "{piece} {room}");
        }
    }

    #[test]
    fn compares_checksums() {
        // Data that cannot be compressed is in the file as it is, so any change of it can be decoded.
        let noise: Vec<u8> =
            (0..50_000u32).map(|i| (i.wrapping_mul(0x9e37_79b9) >> 24) as u8).collect();
        let zstd = ruzstd::encoding::compress_to_vec(
            &noise[..],
            ruzstd::encoding::CompressionLevel::Uncompressed,
        );
        for data in [gzip(&noise), zstd] {
            for (piece, room) in [(1000, 100), (data.len(), 100_000)] {
                assert!(decode(&data, piece, room).unwrap() == noise);
                let mut damaged = data.clone();
                damaged[data.len() / 2] ^= 1;
                let error = decode(&damaged, piece, room).unwrap_err().to_string();
                assert!(error.contains("invalid checksum"), "{error}");
            }
        }
    }

    #[test]
    fn notices_gzip_files_that_end_too_early() {
        let data = gzip(b"something that is long enough");
        for size in [5, 12, data.len() - 9, data.len() - 1] {
            assert!(decode(&data[..size], 4, 100).is_err(), "{size}");
        }
        let with_rest = [&data[..], b"0123456789"].concat();
        assert!(decode(&with_rest, 100, 100).is_err());
    }
}
