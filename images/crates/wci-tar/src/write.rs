//! Writes the headers of a tar archive in the format of POSIX, like Docker.
//!
//! What does not fit into a header's fields goes into a PAX record in front of it, such as a long
//! path. Times are whole seconds, because Docker rounds them down too.

use crate::{BLOCK, EntryKind};
use alloc::format;
use alloc::vec::Vec;

/// How many zeros end an archive.
pub const END: usize = 2 * BLOCK;

/// How many zeros follow a file's data.
pub const fn padding(size: u64) -> usize {
    (size.wrapping_neg() % BLOCK as u64) as usize
}

/// Everything about a file except its data.
#[derive(Clone, Copy, Debug)]
pub struct Header<'a> {
    pub kind: EntryKind,
    /// Ends with a slash if it is a directory's.
    pub path: &'a [u8],
    /// The target of a symlink, or the path of the file that a hard link belongs to.
    pub link: &'a [u8],
    /// Permissions only, without the type.
    pub mode: u32,
    pub owner: u32,
    pub group: u32,
    /// Seconds since 1970.
    pub modified: i64,
    /// Only files have data.
    pub size: u64,
    pub device: (u32, u32),
    pub xattrs: &'a [(Vec<u8>, Vec<u8>)],
}

const PATH: usize = 100;
const PREFIX: usize = 155;

impl Header<'_> {
    /// Appends the header to an archive. After it come the file's data, and `padding(size)` zeros.
    pub fn write(&self, out: &mut Vec<u8>) {
        let mut block = [0; BLOCK];
        let mut records = Vec::new();
        match split(self.path) {
            Some((prefix, name)) => {
                put(&mut block[..PATH], name);
                put(&mut block[345..500], prefix);
            }
            None => {
                record(&mut records, b"path", self.path);
                // For programs that do not know PAX.
                put(&mut block[..PATH], &self.path[..self.path.len().min(PATH)]);
            }
        }
        if self.link.len() > PATH || !self.link.is_ascii() {
            record(&mut records, b"linkpath", self.link);
        }
        put(&mut block[157..257], &self.link[..self.link.len().min(PATH)]);
        let mut number = |place: core::ops::Range<usize>, key: &[u8], value: i64| {
            // The last byte is a zero.
            let digits = place.len() - 1;
            let fits = u64::try_from(value).is_ok_and(|value| value >> (3 * digits) == 0);
            if !fits {
                record(&mut records, key, format!("{value}").as_bytes());
            }
            put(
                &mut block[place],
                format!("{:0digits$o}", if fits { value } else { 0 }).as_bytes(),
            );
        };
        number(100..108, b"mode", self.mode.into());
        number(108..116, b"uid", self.owner.into());
        number(116..124, b"gid", self.group.into());
        number(124..136, b"size", self.size as i64);
        number(136..148, b"mtime", self.modified);
        number(329..337, b"SCHILY.devmajor", self.device.0.into());
        number(337..345, b"SCHILY.devminor", self.device.1.into());
        for (name, value) in self.xattrs {
            record(&mut records, &[b"SCHILY.xattr.", &name[..]].concat(), value);
        }
        if !records.is_empty() {
            let mut before = [0; BLOCK];
            put(&mut before[..PATH], b"PaxHeaders.0");
            let size = records.len() as u64;
            put(&mut before[124..136], format!("{size:011o}").as_bytes());
            finish(&mut before, b'x', out);
            out.extend_from_slice(&records);
            out.resize(out.len() + padding(size), 0);
        }
        let kind = match self.kind {
            EntryKind::File => b'0',
            EntryKind::HardLink => b'1',
            EntryKind::Symlink => b'2',
            EntryKind::CharDevice => b'3',
            EntryKind::BlockDevice => b'4',
            EntryKind::Directory => b'5',
            EntryKind::Pipe => b'6',
        };
        finish(&mut block, kind, out);
    }
}

fn put(place: &mut [u8], bytes: &[u8]) {
    place[..bytes.len()].copy_from_slice(bytes);
}

/// Fills in what is the same everywhere, and the checksum.
fn finish(block: &mut [u8; BLOCK], kind: u8, out: &mut Vec<u8>) {
    block[156] = kind;
    put(&mut block[257..265], b"ustar\x0000");
    // The checksum counts its own field as spaces.
    block[148..156].fill(b' ');
    let sum: u32 = block.iter().map(|&byte| u32::from(byte)).sum();
    put(&mut block[148..155], format!("{sum:06o}\0").as_bytes());
    out.extend_from_slice(block);
}

/// The two fields for a path, or nothing if it does not fit there.
fn split(path: &[u8]) -> Option<(&[u8], &[u8])> {
    if !path.is_ascii() {
        return None;
    }
    if path.len() <= PATH {
        return Some((b"", path));
    }
    // The slash at the end of a directory's path belongs to the name.
    let end = path.len().min(PREFIX + 1).min(path.len() - 1);
    let slash = path[..end].iter().rposition(|&byte| byte == b'/').filter(|&slash| slash > 0)?;
    let (prefix, name) = (&path[..slash], &path[slash + 1..]);
    (name.len() <= PATH).then_some((prefix, name))
}

/// Writes a record such as `30 mtime=1350244992.023960108\n`. The number is the record's length,
/// and counts itself.
fn record(out: &mut Vec<u8>, key: &[u8], value: &[u8]) {
    let rest = key.len() + value.len() + 3;
    let mut len = rest + 1;
    while format!("{len}").len() + rest != len {
        len += 1;
    }
    out.extend_from_slice(format!("{len} ").as_bytes());
    out.extend_from_slice(key);
    out.push(b'=');
    out.extend_from_slice(value);
    out.push(b'\n');
}
