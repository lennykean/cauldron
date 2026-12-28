//! Reads a tar archive as it arrives, without holding on to the files' data.
//!
//! Docker reads layers with Go's `archive/tar`. Where archives are unclear, this does the same.

use crate::{BLOCK, EntryKind, Error, padding};
use alloc::borrow::ToOwned;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use core::mem::take;
use core::str::{FromStr, from_utf8};

type Result<T> = core::result::Result<T, Error>;

#[derive(Debug)]
pub struct Entry {
    pub kind: EntryKind,
    pub path: Vec<u8>,
    /// The target of a symlink or a hard link.
    pub link: Vec<u8>,
    /// Permissions only, without the type.
    pub mode: u32,
    pub owner: u32,
    pub group: u32,
    /// Nanoseconds since 1970.
    pub modified: i64,
    pub size: u64,
    /// Where the file's data starts in the archive.
    pub position: u64,
    pub device: (u32, u32),
    pub xattrs: Vec<(Vec<u8>, Vec<u8>)>,
}

/// Gets what is in an archive.
pub trait Sink<E> {
    fn entry(&mut self, entry: Entry) -> core::result::Result<(), E>;
    /// The next bytes of the last entry.
    fn data(&mut self, data: &[u8]) -> core::result::Result<(), E>;
}

pub struct Scanner {
    /// How much of the archive has been read.
    position: u64,
    state: State,
    /// The header block, or the extra information, that is being collected.
    buffer: Vec<u8>,
    extra: Extra,
}

enum State {
    Header,
    /// A block of zeros. A second one ends the archive.
    Zeros,
    /// Extra information for the next file: its type and its length.
    Extra {
        kind: u8,
        length: usize,
    },
    /// A file's data, and the zeros after it.
    Data {
        left: u64,
        padding: usize,
    },
    Done,
}

/// What an archive says about the next file in front of its header, because the header has too
/// little room for it.
#[derive(Default)]
struct Extra {
    path: Option<Vec<u8>>,
    link: Option<Vec<u8>>,
    size: Option<u64>,
    owner: Option<u32>,
    group: Option<u32>,
    modified: Option<i64>,
    xattrs: Vec<(Vec<u8>, Vec<u8>)>,
}

impl Default for Scanner {
    fn default() -> Self {
        Self::new()
    }
}

impl Scanner {
    pub fn new() -> Self {
        Scanner {
            position: 0,
            state: State::Header,
            buffer: Vec::with_capacity(BLOCK),
            extra: Extra::default(),
        }
    }

    /// Reads the next piece of the archive.
    pub fn read<E: From<Error>>(
        &mut self,
        mut data: &[u8],
        sink: &mut impl Sink<E>,
    ) -> core::result::Result<(), E> {
        while !data.is_empty() {
            let wanted = match self.state {
                State::Header | State::Zeros => BLOCK,
                State::Extra { length, .. } => length.next_multiple_of(BLOCK),
                State::Data { left: 0, padding } => {
                    let skipped = padding.min(data.len());
                    self.position += skipped as u64;
                    data = &data[skipped..];
                    self.state = match padding - skipped {
                        0 => State::Header,
                        padding => State::Data { left: 0, padding },
                    };
                    continue;
                }
                State::Data { left, padding } => {
                    let (piece, rest) = data.split_at(left.min(data.len() as u64) as usize);
                    self.position += piece.len() as u64;
                    self.state = State::Data { left: left - piece.len() as u64, padding };
                    sink.data(piece)?;
                    data = rest;
                    continue;
                }
                State::Done => return Ok(()),
            };
            let (piece, rest) = data.split_at(data.len().min(wanted - self.buffer.len()));
            self.buffer.extend_from_slice(piece);
            self.position += piece.len() as u64;
            data = rest;
            if self.buffer.len() == wanted {
                let buffer = take(&mut self.buffer);
                if let Some(entry) = self.block(&buffer)? {
                    sink.entry(entry)?;
                }
                self.buffer = buffer;
                self.buffer.clear();
            }
        }
        Ok(())
    }

    /// Checks that the archive did not end in the middle of a file. The zeros after the last file
    /// can be missing, because some tools leave them out. One of them is `docker build -f -`.
    pub fn finish(&self) -> Result<()> {
        let complete = match self.state {
            State::Header | State::Zeros => self.buffer.is_empty(),
            State::Data { left, .. } => left == 0,
            State::Done => true,
            State::Extra { .. } => false,
        };
        if complete { Ok(()) } else { Err(Error::Invalid("the tar archive ends too early".into())) }
    }

    fn block(&mut self, block: &[u8]) -> Result<Option<Entry>> {
        match self.state {
            State::Extra { kind, length } => {
                self.state = State::Header;
                self.extra.read(kind, &block[..length])?;
            }
            State::Header if block.iter().all(|&byte| byte == 0) => self.state = State::Zeros,
            State::Header => return self.header(block),
            State::Zeros if block.iter().all(|&byte| byte == 0) => self.state = State::Done,
            State::Zeros => {
                return Err(Error::Invalid("tar: data after the end of the archive".into()));
            }
            State::Data { .. } | State::Done => unreachable!("these states do not collect blocks"),
        }
        Ok(None)
    }

    fn header(&mut self, block: &[u8]) -> Result<Option<Entry>> {
        check_header(block)?;
        let size = number(&block[124..136])?;
        let kind = block[156];

        // Extra information for the next file.
        if let b'x' | b'g' | b'L' | b'K' = kind {
            if size > 1 << 20 {
                return Err(Error::Invalid(
                    "tar: more than 1 MB of information on one file".into(),
                ));
            }
            self.state = match size {
                0 => State::Header,
                _ => State::Extra { kind, length: size as usize },
            };
            return Ok(None);
        }

        let extra = take(&mut self.extra);
        let path = extra.path.unwrap_or_else(|| {
            let name = text(&block[..100]);
            // Only the POSIX format has a prefix. GNU tar uses the same space for other things.
            // The star program marks its own version of that format, with a shorter prefix.
            let end = if &block[508..512] == b"tar\0" { 476 } else { 500 };
            match text(&block[345..end]) {
                prefix if &block[257..263] == b"ustar\0" && !prefix.is_empty() => {
                    [prefix, b"/", name].concat()
                }
                _ => name.to_owned(),
            }
        });
        let shown = String::from_utf8_lossy(&path);

        let kind = match kind {
            // Before there was a type for directories, a slash at the end marked them.
            0 if path.ends_with(b"/") => EntryKind::Directory,
            b'0' | 0 => EntryKind::File,
            b'1' => EntryKind::HardLink,
            b'2' => EntryKind::Symlink,
            b'3' => EntryKind::CharDevice,
            b'4' => EntryKind::BlockDevice,
            b'5' => EntryKind::Directory,
            b'6' => EntryKind::Pipe,
            b'S' => return Err(Error::Unsupported(format!("tar: the sparse file {shown:?}"))),
            other => {
                let other = other as char;
                return Err(Error::Unsupported(format!("tar: {shown:?} has the type {other:?}")));
            }
        };
        // Only files have data. Some tools write a size for the other types as well.
        let size = match kind {
            EntryKind::File => extra.size.unwrap_or(size),
            _ => 0,
        };
        if size > i64::MAX as u64 {
            return Err(Error::Invalid(format!("tar: {shown:?} is too large")));
        }

        let small = |field: &[u8]| number(field).map(|value| value as u32);
        let entry = Entry {
            kind,
            link: extra.link.unwrap_or_else(|| text(&block[157..257]).to_vec()),
            mode: small(&block[100..108])? & 0o7777,
            owner: extra.owner.map_or_else(|| small(&block[108..116]), Ok)?,
            group: extra.group.map_or_else(|| small(&block[116..124]), Ok)?,
            modified: match extra.modified {
                Some(modified) => modified,
                None => signed(&block[136..148])?.saturating_mul(1_000_000_000),
            },
            size,
            position: self.position,
            device: match kind {
                EntryKind::CharDevice | EntryKind::BlockDevice => {
                    (small(&block[329..337])?, small(&block[337..345])?)
                }
                _ => (0, 0),
            },
            xattrs: extra.xattrs,
            path,
        };
        self.state = match size {
            0 => State::Header,
            left => State::Data { left, padding: padding(size) },
        };
        Ok(Some(entry))
    }
}

impl Extra {
    fn read(&mut self, kind: u8, data: &[u8]) -> Result<()> {
        match kind {
            b'L' => self.path = Some(text(data).to_vec()),
            b'K' => self.link = Some(text(data).to_vec()),
            b'x' => self.read_pax(data)?,
            // Defaults for the whole archive. Docker ignores them too.
            _ => {}
        }
        Ok(())
    }

    /// Reads records such as `30 mtime=1350244992.023960108\n`. The number is the record's length.
    fn read_pax(&mut self, mut data: &[u8]) -> Result<()> {
        let invalid = || Error::Invalid("tar: a damaged PAX record".into());
        while !data.is_empty() {
            let space = data.iter().position(|&byte| byte == b' ').ok_or_else(invalid)?;
            let length: usize = decimal(&data[..space]).ok_or_else(invalid)?;
            if length <= space + 1 || length > data.len() || data[length - 1] != b'\n' {
                return Err(invalid());
            }
            let record = &data[space + 1..length - 1];
            data = &data[length..];
            let equals = record.iter().position(|&byte| byte == b'=').ok_or_else(invalid)?;
            let (key, value) = (&record[..equals], &record[equals + 1..]);

            if let Some(name) = key.strip_prefix(b"SCHILY.xattr.") {
                self.xattrs.push((name.to_vec(), value.to_vec()));
                continue;
            }
            if key.starts_with(b"GNU.sparse.") {
                return Err(Error::Unsupported("tar: a sparse file".into()));
            }
            // An empty value means "use the header's".
            if value.is_empty() {
                continue;
            }
            match key {
                b"path" => self.path = Some(value.to_vec()),
                b"linkpath" => self.link = Some(value.to_vec()),
                b"size" => self.size = Some(decimal(value).ok_or_else(invalid)?),
                b"uid" => self.owner = Some(decimal(value).ok_or_else(invalid)?),
                b"gid" => self.group = Some(decimal(value).ok_or_else(invalid)?),
                b"mtime" => self.modified = Some(pax_time(value).ok_or_else(invalid)?),
                _ => {}
            }
        }
        Ok(())
    }
}

fn check_header(block: &[u8]) -> Result<()> {
    let stored = number(&block[148..156])?;
    // The checksum counts its own field as spaces. Very old tools summed signed bytes.
    let bytes =
        || block.iter().enumerate().map(|(i, &b)| if (148..156).contains(&i) { 32 } else { b });
    let unsigned: u64 = bytes().map(u64::from).sum();
    let signed: i64 = bytes().map(|byte| i64::from(byte as i8)).sum();
    if stored == unsigned || i64::try_from(stored) == Ok(signed) {
        return Ok(());
    }
    Err(Error::Invalid("this is not a tar archive, or it is damaged".into()))
}

/// The text up to the first zero byte.
fn text(field: &[u8]) -> &[u8] {
    field.split(|&byte| byte == 0).next().unwrap_or_default()
}

fn decimal<T: FromStr>(field: &[u8]) -> Option<T> {
    from_utf8(field).ok()?.parse().ok()
}

fn number(field: &[u8]) -> Result<u64> {
    u64::try_from(signed(field)?).map_err(|_| Error::Invalid("tar: a negative number".into()))
}

/// Reads an octal number, or a binary one if the first bit is set. The binary form is for numbers
/// that are too large for the field, and for times before 1970.
fn signed(field: &[u8]) -> Result<i64> {
    let invalid = || Error::Invalid(format!("tar: \"{}\" is not a number", field.escape_ascii()));
    if field[0] & 0x80 != 0 {
        // The first bit is only a marker, and the second one is the sign.
        let negative = field[0] & 0x40 != 0;
        let first = if negative { field[0] } else { field[0] & 0x7f };
        let mut value = i64::from(first as i8);
        for &byte in &field[1..] {
            value = value.checked_mul(256).ok_or_else(invalid)? | i64::from(byte);
        }
        return Ok(value);
    }
    let digits = field.trim_ascii_start();
    let digits = text(&digits[digits.iter().take_while(|&&byte| byte == 0).count()..]).trim_ascii();
    if digits.is_empty() {
        return Ok(0);
    }
    let digits = from_utf8(digits).map_err(|_| invalid())?;
    i64::from_str_radix(digits, 8).map_err(|_| invalid())
}

/// Reads a time such as `1350244992.023960108` as nanoseconds.
fn pax_time(value: &[u8]) -> Option<i64> {
    let value = from_utf8(value).ok()?;
    let (seconds, fraction) = value.split_once('.').unwrap_or((value, ""));
    if !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let digits: String = fraction.chars().chain("000000000".chars()).take(9).collect();
    let nanoseconds: i64 = digits.parse().ok()?;
    let whole = seconds.parse::<i64>().ok()?.saturating_mul(1_000_000_000);
    Some(if value.starts_with('-') {
        whole.saturating_sub(nanoseconds)
    } else {
        whole.saturating_add(nanoseconds)
    })
}
