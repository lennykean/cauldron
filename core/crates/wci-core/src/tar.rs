//! Tar archives, which carry files between containers, images and clients. Everything is read and
//! written piece by piece, because an archive can be larger than the memory.
//!
//! The reader knows the formats that exist in practice: the oldest one, ustar, GNU's long names, and
//! pax. The writer uses ustar, and adds pax records where that is not enough.

use crate::host::Bytes;
use futures::stream::{self, StreamExt};
use std::collections::BTreeMap;

/// Everything in an archive comes in blocks of this size.
const BLOCK: usize = 512;
/// Names, and the other things that pax writes in front of a file, are never longer than this. The same
/// goes for everything that it writes for all files.
const LONGEST_EXTENSION: u64 = 1 << 20;
/// The largest number that fits into a field of eight letters.
const LARGEST_ID: u32 = 0o7_777_777;
const LARGEST_SIZE: u64 = 0o77_777_777_777;
/// How extended attributes are called in pax records.
const ATTRIBUTE: &str = "SCHILY.xattr.";

/// What an archive says about a file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    /// As it is in the archive. Often without a slash at the start, and folders have one at the end.
    pub path: String,
    pub kind: Kind,
    /// The permissions, with the bits for setuid, setgid and sticky.
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    /// How many bytes follow.
    pub size: u64,
    /// Nanoseconds since 1970.
    pub modified: i64,
    /// Where a link leads. For a hard link, this is a path in the same archive.
    pub target: String,
    /// The numbers of a device.
    pub device: (u32, u32),
    /// For example `security.capability`.
    pub attributes: BTreeMap<String, Vec<u8>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    #[default]
    File,
    HardLink,
    Link,
    CharacterDevice,
    BlockDevice,
    Folder,
    Pipe,
}

impl Kind {
    fn letter(self) -> u8 {
        match self {
            Kind::File => b'0',
            Kind::HardLink => b'1',
            Kind::Link => b'2',
            Kind::CharacterDevice => b'3',
            Kind::BlockDevice => b'4',
            Kind::Folder => b'5',
            Kind::Pipe => b'6',
        }
    }
}

/// Reads an archive: first `next` for a file, and then `data` for its bytes, until there are no more.
/// Bytes that nobody wants can be left out.
pub struct Reader {
    input: Bytes,
    waiting: Vec<u8>,
    /// How much of `waiting` was read.
    start: usize,
    /// How many bytes of the current file are left, and how many zeros come after them.
    left: u64,
    padding: u64,
    /// Records of pax that count for all files from here on.
    global: Records,
    /// How long more of them can be.
    global_room: u64,
}

type Records = BTreeMap<String, Vec<u8>>;

impl Reader {
    pub fn new(input: Bytes) -> Self {
        let (waiting, global, global_room) = (Vec::new(), Records::new(), LONGEST_EXTENSION);
        Reader { input, waiting, start: 0, left: 0, padding: 0, global, global_room }
    }

    /// Waits until there are at least `count` bytes. Returns false if the input ends before that.
    async fn fill(&mut self, count: usize) -> Result<bool, String> {
        while self.waiting.len() - self.start < count {
            match self.input.next().await {
                Some(piece) => {
                    self.waiting.drain(..std::mem::take(&mut self.start));
                    self.waiting.extend(piece?);
                }
                None => return Ok(false),
            }
        }
        Ok(true)
    }

    /// At most `limit` bytes, and at least one. `None` means that the input is over.
    async fn piece(&mut self, limit: u64) -> Result<Option<Vec<u8>>, String> {
        if !self.fill(1).await? {
            return Ok(None);
        }
        let available = &self.waiting[self.start..];
        let count = usize::try_from(limit).unwrap_or(usize::MAX).min(available.len());
        let piece = available[..count].to_vec();
        self.start += count;
        Ok(Some(piece))
    }

    /// The next bytes of the current file, or `None` at its end.
    pub async fn data(&mut self) -> Result<Option<Vec<u8>>, String> {
        if self.left == 0 {
            return Ok(None);
        }
        let piece = self.piece(self.left).await?.ok_or("The archive ends in the middle")?;
        self.left -= piece.len() as u64;
        Ok(Some(piece))
    }

    /// The whole current file. Fails if it is longer than `limit`.
    pub async fn all(&mut self, limit: u64) -> Result<Vec<u8>, String> {
        if self.left > limit {
            return Err(format!(
                "A file in the archive has {} bytes, which is too much",
                self.left
            ));
        }
        let mut all = Vec::new();
        while let Some(piece) = self.data().await? {
            all.extend(piece);
        }
        Ok(all)
    }

    /// Goes to the next file.
    pub async fn next(&mut self) -> Result<Option<Entry>, String> {
        Ok(self.next_entry(false).await?.map(|(entry, _)| entry))
    }

    async fn next_entry(&mut self, transfer: bool) -> Result<Option<(Entry, RawNames)>, String> {
        let (mut own, mut own_room) = (Records::new(), LONGEST_EXTENSION);
        loop {
            let mut skipped = self.left + self.padding;
            while skipped > 0 {
                let piece = self.piece(skipped).await?.ok_or("The archive ends in the middle")?;
                skipped -= piece.len() as u64;
            }
            (self.left, self.padding) = (0, 0);
            // An archive ends with empty blocks, but some programs leave them out.
            if !self.fill(BLOCK).await? {
                if transfer {
                    return Err("The archive has no end blocks".into());
                }
                return match self.waiting.len() == self.start {
                    true => Ok(None),
                    false => Err("The archive ends in the middle".into()),
                };
            }
            let block: [u8; BLOCK] =
                self.waiting[self.start..self.start + BLOCK].try_into().expect("this is one block");
            self.start += BLOCK;
            if block.iter().all(|byte| *byte == 0) {
                if transfer {
                    if !self.fill(BLOCK).await?
                        || self.waiting[self.start..self.start + BLOCK]
                            .iter()
                            .any(|&byte| byte != 0)
                    {
                        return Err("The archive is missing its second end block".into());
                    }
                    self.start += BLOCK;
                    while let Some(piece) = self.input.next().await {
                        piece?;
                    }
                } else {
                    self.skip_rest().await;
                }
                return Ok(None);
            }
            let mut header = Header::read(&block)?;
            let kind = header.kind;
            if kind == b'g' {
                self.expect(header.entry.size);
                let data = self.all(self.global_room).await?;
                self.global_room -= data.len() as u64;
                self.global.extend(read_records(&data)?);
                continue;
            }
            if b"xLK".contains(&kind) {
                self.expect(header.entry.size);
                let data = self.all(own_room).await?;
                own_room -= data.len() as u64;
                if kind == b'x' {
                    own.extend(read_records(&data)?);
                } else {
                    // GNU's way ends the text with a zero.
                    let end = data.iter().position(|byte| *byte == 0).unwrap_or(data.len());
                    let name = if kind == b'L' { "path" } else { "linkpath" };
                    own.insert(name.into(), data[..end].to_vec());
                }
                continue;
            }
            let mut all = self.global.clone();
            all.append(&mut own);
            let names = header.names(&block, &mut all, transfer);
            header.apply(all)?;
            let mut entry = header.entry;
            entry.kind = match kind {
                // Some very old programs only say it with a slash at the end of the name.
                0 | b'0' | b'7' if entry.path.ends_with('/') => Kind::Folder,
                0 | b'0' | b'7' => Kind::File,
                b'1' => Kind::HardLink,
                b'2' => Kind::Link,
                b'3' => Kind::CharacterDevice,
                b'4' => Kind::BlockDevice,
                b'5' => Kind::Folder,
                b'6' => Kind::Pipe,
                other => {
                    let (kind, path) = (char::from(other), &entry.path);
                    return Err(format!(
                        "The archive has a file of an unknown kind: {path} ({kind})"
                    ));
                }
            };
            if entry.kind != Kind::File {
                // Hard links can have the size of their target, but no bytes follow.
                entry.size = 0;
            }
            self.expect(entry.size);
            return Ok(Some((entry, names)));
        }
    }

    /// Takes whatever comes after the end, which does not matter. If the archive comes through a
    /// pipe and nobody took this, the program that writes it would be killed.
    async fn skip_rest(&mut self) {
        while let Some(Ok(_)) = self.input.next().await {}
    }

    fn expect(&mut self, size: u64) {
        self.left = size;
        self.padding = padding(size) as u64;
    }
}

/// How many zeros come after a file.
fn padding(size: u64) -> usize {
    (BLOCK - (size % BLOCK as u64) as usize) % BLOCK
}

/// Only machine transfers need names that cannot be represented by `Entry`.
#[derive(Default)]
struct RawNames {
    path: Option<Vec<u8>>,
    target: Option<Vec<u8>>,
}

struct Header {
    entry: Entry,
    kind: u8,
}

impl Header {
    fn read(block: &[u8; BLOCK]) -> Result<Self, String> {
        let sum: u64 = (block.iter().enumerate())
            // The sum itself counts as spaces.
            .map(|(at, byte)| u64::from(if (148..156).contains(&at) { b' ' } else { *byte }))
            .sum();
        if number(&block[148..156]) != Ok(sum) {
            return Err("This is not a tar archive".into());
        }
        let id = |field: &[u8]| number(field).map(|id| id as u32);
        let device = match block[156] {
            b'3' | b'4' => (id(&block[329..337])?, id(&block[337..345])?),
            _ => (0, 0),
        };
        let entry = Entry {
            path: String::new(),
            kind: Kind::File,
            mode: id(&block[100..108])? & 0o7777,
            uid: id(&block[108..116])?,
            gid: id(&block[116..124])?,
            size: number(&block[124..136])?,
            modified: (number(&block[136..148])? as i64).saturating_mul(1_000_000_000),
            target: String::new(),
            device,
            attributes: BTreeMap::new(),
        };
        Ok(Header { entry, kind: block[156] })
    }

    fn names(&mut self, block: &[u8; BLOCK], records: &mut Records, transfer: bool) -> RawNames {
        let mut raw = RawNames::default();
        let mut name = |key: &str, field: &[u8], original: &mut Option<Vec<u8>>| {
            let record = records.remove(key);
            let bytes = record.as_deref().unwrap_or(field);
            let text = String::from_utf8_lossy(bytes);
            if transfer && text.as_bytes() != bytes {
                *original = Some(bytes.to_vec());
            }
            text.into_owned()
        };
        let mut path = field(&block[..100]);
        let prefix = field(&block[345..500]);
        let full;
        // GNU has other things in this place.
        if &block[257..263] == b"ustar\0" && !prefix.is_empty() {
            full = [prefix, b"/", path].concat();
            path = &full;
        }
        self.entry.path = name("path", path, &mut raw.path);
        self.entry.target = name("linkpath", field(&block[157..257]), &mut raw.target);
        raw
    }

    /// Pax records win over the header.
    fn apply(&mut self, records: Records) -> Result<(), String> {
        let entry = &mut self.entry;
        for (name, value) in records {
            if let Some(attribute) = name.strip_prefix(ATTRIBUTE) {
                entry.attributes.insert(attribute.into(), value);
                continue;
            }
            let value = String::from_utf8_lossy(&value).into_owned();
            let invalid = |_| format!("The archive has an invalid {name}: {value}");
            match name.as_str() {
                "size" => entry.size = value.parse().map_err(invalid)?,
                "uid" => entry.uid = value.parse().map_err(invalid)?,
                "gid" => entry.gid = value.parse().map_err(invalid)?,
                "mtime" => {
                    entry.modified = nanoseconds(&value)
                        .ok_or_else(|| format!("The archive has an invalid {name}: {value}"))?;
                }
                name if name.starts_with("GNU.sparse") => {
                    return Err("The archive has sparse files, which wci cannot read".into());
                }
                // Times of access, names of users, comments.
                _ => {}
            }
        }
        Ok(())
    }
}

/// The bytes before the first zero.
fn field(bytes: &[u8]) -> &[u8] {
    let end = bytes.iter().position(|byte| *byte == 0).unwrap_or(bytes.len());
    &bytes[..end]
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(field(bytes)).into_owned()
}

/// Octal digits, or GNU's way for numbers that are too large: the first bit is set, and the others
/// are the number itself.
fn number(field: &[u8]) -> Result<u64, String> {
    if field[0] & 0x80 != 0 {
        let first = u64::from(field[0] & 0x7f);
        return Ok(field[1..].iter().fold(first, |all, byte| all << 8 | u64::from(*byte)));
    }
    let digits = text(field);
    let digits = digits.trim_matches([' ', '\0']);
    if digits.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(digits, 8)
        .map_err(|_| format!("The archive has an invalid number: {digits}"))
}

/// Reads seconds with a fraction, such as `1700000000.25`.
fn nanoseconds(text: &str) -> Option<i64> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let digits: String = fraction.chars().chain("000000000".chars()).take(9).collect();
    let (whole, fraction): (i64, i64) = (whole.parse().ok()?, digits.parse().ok()?);
    let sign = if text.starts_with('-') { -1 } else { 1 };
    whole.checked_mul(1_000_000_000)?.checked_add(sign * fraction)
}

/// Reads lines such as `13 path=a/b/c`, where the number is the length of the line.
fn read_records(mut data: &[u8]) -> Result<Records, String> {
    let invalid = || "The archive has invalid pax records".to_owned();
    let mut records = Records::new();
    while !data.is_empty() {
        let space = data.iter().position(|byte| *byte == b' ').ok_or_else(invalid)?;
        let length: usize = text(&data[..space]).parse().map_err(|_| invalid())?;
        if length <= space + 1 || length > data.len() {
            return Err(invalid());
        }
        let line = &data[space + 1..length - 1];
        let equals = line.iter().position(|byte| *byte == b'=').ok_or_else(invalid)?;
        records.insert(text(&line[..equals]), line[equals + 1..].to_vec());
        data = &data[length..];
    }
    Ok(records)
}

fn add_record(records: &mut Vec<u8>, name: &str, value: &[u8]) {
    // The length counts its own digits, too.
    let rest = name.len() + value.len() + 3;
    let mut length = rest + 1;
    while length.to_string().len() + rest != length {
        length = length.to_string().len() + rest;
    }
    records.extend(format!("{length} {name}=").into_bytes());
    records.extend(value);
    records.push(b'\n');
}

/// Two empty blocks end an archive.
pub const END: [u8; 2 * BLOCK] = [0; 2 * BLOCK];

/// What comes before the bytes of a file.
pub fn header(entry: &Entry) -> Vec<u8> {
    header_with_names(entry, RawNames::default())
}

fn header_with_names(entry: &Entry, raw: RawNames) -> Vec<u8> {
    let mut records = Vec::new();
    let mut short = entry.clone();
    // Longer names could be split into two fields, but not every reader gets that right.
    if entry.path.len() > 100 || raw.path.is_some() {
        add_record(&mut records, "path", raw.path.as_deref().unwrap_or(entry.path.as_bytes()));
        short.path = shorten(&entry.path);
    }
    if entry.target.len() > 100 || raw.target.is_some() {
        add_record(
            &mut records,
            "linkpath",
            raw.target.as_deref().unwrap_or(entry.target.as_bytes()),
        );
        short.target = shorten(&entry.target);
    }
    if entry.size > LARGEST_SIZE {
        add_record(&mut records, "size", entry.size.to_string().as_bytes());
        short.size = 0;
    }
    for (name, id) in [("uid", &mut short.uid), ("gid", &mut short.gid)] {
        if *id > LARGEST_ID {
            add_record(&mut records, name, id.to_string().as_bytes());
            *id = 0;
        }
    }
    let (seconds, fraction) =
        (entry.modified.div_euclid(1_000_000_000), entry.modified.rem_euclid(1_000_000_000));
    if fraction != 0 || !(0..LARGEST_SIZE as i64).contains(&seconds) {
        let text = if entry.modified < 0 {
            format!("-{}.{:09}", entry.modified / -1_000_000_000, -(entry.modified % 1_000_000_000))
        } else {
            format!("{seconds}.{fraction:09}")
        };
        add_record(&mut records, "mtime", text.as_bytes());
    }
    for (name, value) in &entry.attributes {
        add_record(&mut records, &format!("{ATTRIBUTE}{name}"), value);
    }

    let mut bytes = Vec::new();
    if !records.is_empty() {
        let size = records.len() as u64;
        let path = format!("PaxHeaders.0/{}", short.path.rsplit('/').next().unwrap_or_default());
        let extension = Entry { path: shorten(&path), mode: 0o644, size, ..Entry::default() };
        bytes.extend(block(&extension, b'x'));
        bytes.extend(&records);
        bytes.resize(bytes.len() + padding(size), 0);
    }
    bytes.extend(block(&short, entry.kind.letter()));
    bytes
}

/// The zeros after the bytes of a file.
pub fn fill_up(size: u64) -> Vec<u8> {
    vec![0; padding(size)]
}

/// At most 100 bytes. The complete text is in a record.
fn shorten(text: &str) -> String {
    let mut end = text.len().min(100);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].into()
}

fn block(entry: &Entry, kind: u8) -> [u8; BLOCK] {
    let mut block = [0; BLOCK];
    let mut put = |at: usize, bytes: &[u8]| block[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, entry.path.as_bytes());
    put(100, format!("{:07o}", entry.mode & 0o7777).as_bytes());
    put(108, format!("{:07o}", entry.uid).as_bytes());
    put(116, format!("{:07o}", entry.gid).as_bytes());
    put(124, format!("{:011o}", entry.size).as_bytes());
    let seconds = entry.modified.div_euclid(1_000_000_000).clamp(0, LARGEST_SIZE as i64);
    put(136, format!("{seconds:011o}").as_bytes());
    put(148, b"        ");
    put(156, &[kind]);
    put(157, entry.target.as_bytes());
    put(257, b"ustar\x0000");
    if entry.device != (0, 0) {
        put(329, format!("{:07o}", entry.device.0).as_bytes());
        put(337, format!("{:07o}", entry.device.1).as_bytes());
    }
    let sum: u32 = block.iter().map(|byte| u32::from(*byte)).sum();
    block[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    block
}

/// Changes what an archive says about its files, and leaves their bytes alone. With `None`, a file
/// is left out.
pub fn rewrite(input: Bytes, change: impl FnMut(Entry) -> Option<Entry> + 'static) -> Bytes {
    rewritten(input, change, false)
}

/// Transfers change owners but must preserve the original name bytes. The machine
/// always sends both end blocks, so an incomplete copy must fail the comparison.
pub(crate) fn rewrite_complete(
    input: Bytes,
    change: impl FnMut(Entry) -> Option<Entry> + 'static,
) -> Bytes {
    rewritten(input, change, true)
}

fn rewritten(
    input: Bytes,
    change: impl FnMut(Entry) -> Option<Entry> + 'static,
    transfer: bool,
) -> Bytes {
    enum Step {
        NextFile,
        /// The bytes of a file with this size.
        Data(u64),
        End,
    }
    let state = (Reader::new(input), change, Step::NextFile);
    stream::try_unfold(state, move |(mut reader, mut change, step)| async move {
        let (piece, step) = match step {
            Step::End => return Ok(None),
            Step::NextFile => loop {
                match reader.next_entry(transfer).await? {
                    None => break (END.to_vec(), Step::End),
                    Some((entry, names)) => {
                        if let Some(entry) = change(entry) {
                            break (header_with_names(&entry, names), Step::Data(entry.size));
                        }
                    }
                }
            },
            Step::Data(size) => match reader.data().await? {
                Some(piece) => (piece, Step::Data(size)),
                None => (fill_up(size), Step::NextFile),
            },
        };
        Ok(Some((piece, (reader, change, step))))
    })
    .boxed_local()
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;
    use std::cell::Cell;
    use std::rc::Rc;

    fn in_pieces(bytes: &[u8], size: usize) -> Bytes {
        let pieces: Vec<_> = bytes.chunks(size).map(|piece| Ok(piece.to_vec())).collect();
        stream::iter(pieces).boxed_local()
    }

    fn read_all(bytes: &[u8], size: usize) -> Result<Vec<(Entry, Vec<u8>)>, String> {
        block_on(async {
            let mut reader = Reader::new(in_pieces(bytes, size));
            let mut files = Vec::new();
            while let Some(entry) = reader.next().await? {
                files.push((entry, reader.all(1 << 20).await?));
            }
            Ok(files)
        })
    }

    fn write_all(files: &[(Entry, Vec<u8>)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (entry, data) in files {
            bytes.extend(header(entry));
            bytes.extend(data);
            bytes.extend(fill_up(entry.size));
        }
        bytes.extend(END);
        bytes
    }

    fn examples() -> Vec<(Entry, Vec<u8>)> {
        let file = |path: &str, data: &[u8]| {
            let entry = Entry {
                path: path.into(),
                mode: 0o644,
                size: data.len() as u64,
                modified: 1_700_000_000_000_000_000,
                ..Entry::default()
            };
            (entry, data.to_vec())
        };
        let mut special = file("a/special", b"x");
        special.0.uid = 4_000_000_000;
        special.0.modified += 123_456_789;
        special.0.mode = 0o4755;
        special.0.attributes.insert("security.capability".into(), vec![0, 1, b'\n', 255]);
        let mut old = file("a/old", b"");
        old.0.modified = -1_500_000_000;
        let link = |kind, path: &str, target: &str| {
            let (path, target) = (path.into(), target.into());
            (Entry { path, target, kind, mode: 0o777, ..Entry::default() }, Vec::new())
        };
        let mut device = link(Kind::CharacterDevice, "dev/null", "");
        device.0.device = (1, 3);
        vec![
            link(Kind::Folder, "a/", ""),
            file("a/empty", b""),
            file("a/hello", b"hello"),
            file("a/block", &[7; BLOCK]),
            file(&format!("a/{}/\u{e9}", "long".repeat(60)), &[8; 3 * BLOCK + 1]),
            link(Kind::Link, "a/link", &"far/".repeat(50)),
            link(Kind::HardLink, "a/same", "a/hello"),
            device,
            special,
            old,
        ]
    }

    #[test]
    fn reads_what_it_has_written() {
        let files = examples();
        let bytes = write_all(&files);
        assert_eq!(bytes.len() % BLOCK, 0);
        for size in [1, 100, BLOCK, 5000, bytes.len()] {
            assert_eq!(read_all(&bytes, size).unwrap(), files, "in pieces of {size}");
        }
        // Without the empty blocks at the end, and with more of them.
        assert_eq!(read_all(&bytes[..bytes.len() - 1024], 1000).unwrap(), files);
        assert_eq!(read_all(&[&bytes[..], &[0; 9000]].concat(), 1000).unwrap(), files);
    }

    #[test]
    fn takes_everything_that_comes_after_the_end() {
        let bytes = [&write_all(&examples())[..], &[0; 9000], b"more"].concat();
        for error in [None, Some(Err("not in gzip format".to_owned()))] {
            let left = Rc::new(Cell::new(bytes.len()));
            let taken = left.clone();
            let input = in_pieces(&bytes, 100)
                .inspect(move |piece| taken.set(taken.get() - piece.as_ref().unwrap().len()));
            let mut reader = Reader::new(input.chain(stream::iter(error)).boxed_local());
            while block_on(reader.next()).unwrap().is_some() {}
            assert_eq!(left.get(), 0);
        }
    }

    #[test]
    fn skips_files_that_nobody_reads() {
        let bytes = write_all(&examples());
        let paths = block_on(async {
            let mut reader = Reader::new(in_pieces(&bytes, 300));
            let mut paths = Vec::new();
            while let Some(entry) = reader.next().await.unwrap() {
                // Only a part of it.
                reader.data().await.unwrap();
                paths.push(entry.path);
            }
            paths
        });
        let expected: Vec<_> = examples().into_iter().map(|(entry, _)| entry.path).collect();
        assert_eq!(paths, expected);
    }

    #[test]
    fn says_what_is_wrong() {
        let bytes = write_all(&examples());
        assert_eq!(read_all(&[1; 1024], 100).unwrap_err(), "This is not a tar archive");
        assert_eq!(read_all(&bytes[..700], 100).unwrap_err(), "The archive ends in the middle");
        // In the middle of the bytes of a file.
        assert_eq!(read_all(&bytes[..2600], 100).unwrap_err(), "The archive ends in the middle");
        let broken = stream::iter([Ok(bytes[..100].to_vec()), Err("gone".into())]).boxed_local();
        assert_eq!(block_on(Reader::new(broken).next()).unwrap_err(), "gone");
    }

    /// Otherwise, a small file could fill the memory once it is unpacked.
    #[test]
    fn what_comes_between_files_has_a_limit() {
        let extension = |kind: u8, name: &str| {
            let mut records = Vec::new();
            add_record(&mut records, name, &[b'x'; 600 << 10]);
            let size = records.len() as u64;
            let start = block(&Entry { size, ..Entry::default() }, kind);
            [&start[..], &records, &fill_up(size)].concat()
        };
        let file = header(&Entry { path: "a".into(), ..Entry::default() });
        for kind in *b"xg" {
            let one = [extension(kind, "a"), file.clone()].concat();
            assert_eq!(read_all(&one, 5000).unwrap().len(), 1);
            let two = [extension(kind, "a"), extension(kind, "b"), file.clone()].concat();
            assert!(read_all(&two, 5000).unwrap_err().contains("too much"));
        }
        // Each file can have its own.
        let one = [extension(b'x', "a"), file.clone()].concat();
        assert_eq!(read_all(&one.repeat(3), 5000).unwrap().len(), 3);
    }

    #[test]
    fn changes_owners_and_leaves_files_out() {
        let bytes = write_all(&examples());
        let changed = rewrite(in_pieces(&bytes, 700), |mut entry| {
            (entry.uid, entry.gid) = (33, 34);
            (entry.path != "a/hello").then_some(entry)
        });
        let changed: Vec<Vec<u8>> =
            block_on(changed.map(|piece| piece.unwrap()).collect::<Vec<_>>());
        let files = read_all(&changed.concat(), 1000).unwrap();
        let mut expected = examples();
        expected.retain(|(entry, _)| entry.path != "a/hello");
        for (entry, _) in &mut expected {
            (entry.uid, entry.gid) = (33, 34);
        }
        assert_eq!(files, expected);
    }

    fn collect(mut stream: Bytes) -> Result<Vec<u8>, String> {
        block_on(async {
            let mut all = Vec::new();
            while let Some(piece) = stream.next().await {
                all.extend(piece?);
            }
            Ok(all)
        })
    }

    fn copy_with_byte_name(field: &str, value: &[u8], kind: Kind) {
        let mut records = Vec::new();
        add_record(&mut records, field, value);
        let size = records.len() as u64;
        let mut bytes =
            header(&Entry { kind: Kind::Folder, path: "dir/".into(), ..Entry::default() });
        bytes.extend(block(&Entry { size, ..Entry::default() }, b'x'));
        bytes.extend(&records);
        bytes.extend(fill_up(size));
        bytes.extend(header(&Entry { path: "dir/item".into(), kind, ..Entry::default() }));
        bytes.extend(END);

        let change_owner = |uid| move |entry| Some(Entry { uid, gid: uid, ..entry });
        let sent = collect(rewrite_complete(in_pieces(&bytes, 73), change_owner(0))).unwrap();
        let saved = collect(rewrite_complete(in_pieces(&sent, 97), change_owner(501))).unwrap();
        let checked = collect(rewrite_complete(in_pieces(&saved, 123), change_owner(0))).unwrap();
        assert_eq!(sent, checked);
        assert!(saved.windows(records.len()).any(|window| window == records), "{field} lost");
        let ordinary = collect(rewrite(in_pieces(&bytes, 700), Some)).unwrap();
        assert_ne!(sent, ordinary);
        let files = read_all(&ordinary, 700).unwrap();
        let item = &files[1].0;
        let text = if field == "path" { &item.path } else { &item.target };
        assert_eq!(*text, String::from_utf8_lossy(value));
    }

    #[test]
    fn copy_keeps_non_utf8_child_names() {
        copy_with_byte_name("path", b"dir/\xff", Kind::File);
    }

    #[test]
    fn copy_keeps_non_utf8_link_targets() {
        copy_with_byte_name("linkpath", b"../\xfe", Kind::Link);
    }

    #[test]
    fn rewrite_complete_requires_end_blocks_and_clean_end() {
        let bytes = write_all(&examples());
        let with_padding = [&bytes[..], &[0; 2048]].concat();
        let complete = collect(rewrite_complete(in_pieces(&with_padding, 700), Some)).unwrap();
        assert_eq!(read_all(&complete, 1000).unwrap(), examples());

        assert!(
            collect(rewrite_complete(in_pieces(&bytes[..bytes.len() - 2 * BLOCK], 700), Some))
                .unwrap_err()
                .contains("end blocks")
        );
        assert!(
            collect(rewrite_complete(in_pieces(&bytes[..bytes.len() - BLOCK], 700), Some))
                .unwrap_err()
                .contains("second end block")
        );
        let mut bad_second = bytes.clone();
        *bad_second.last_mut().unwrap() = 1;
        assert!(
            collect(rewrite_complete(in_pieces(&bad_second, 700), Some))
                .unwrap_err()
                .contains("second end block")
        );
        let trailing_error = in_pieces(&bytes, 700)
            .chain(stream::iter([Err("cut short after end".to_owned())]))
            .boxed_local();
        assert_eq!(
            collect(rewrite_complete(trailing_error, Some)).unwrap_err(),
            "cut short after end"
        );
    }
}
