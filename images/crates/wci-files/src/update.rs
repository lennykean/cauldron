//! Changes to the table of files, and how they are written down.
//!
//! An update says what the result is, not how to get there. Reading the journal therefore needs no
//! knowledge of what an operation like `rename` does.

use crate::extents::Extent;
use alloc::vec::Vec;
use wci_file_system::{Changes, Kind, Node, Time};

/// Everything about a file except its contents.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Header {
    pub kind: Kind,
    pub permissions: u32,
    pub owner: u32,
    pub group: u32,
    pub links: u32,
    pub size: u64,
    pub device: u64,
    pub read: Time,
    pub modified: Time,
    pub changed: Time,
    /// 0 if nobody knows, for files from before this was written down.
    pub created: Time,
}

/// How a file begins.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Start<'a> {
    Nothing,
    Target(&'a [u8]),
    /// How many bytes come from the image.
    Data {
        image: u64,
    },
    Directory {
        parent: Node,
        /// Whether the entries of the image's directory are in it.
        image: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Update<'a> {
    /// A new file, or one from the image that is about to differ from it.
    File {
        node: Node,
        header: Header,
        start: Start<'a>,
    },
    Attributes {
        node: Node,
        changes: Changes,
        links: Option<u32>,
    },
    /// A name in a directory. Without a node, the name is hidden, because the image has it.
    Entry {
        directory: Node,
        name: &'a [u8],
        node: Option<Node>,
    },
    NoEntry {
        directory: Node,
        name: &'a [u8],
    },
    /// A directory has moved.
    Parent {
        directory: Node,
        parent: Node,
    },
    /// A file has new blocks in the data store.
    Blocks {
        node: Node,
        extent: Extent,
    },
    /// A block that is not in the data store. This is all of its data, up to where zeros begin.
    Hold {
        node: Node,
        at: u32,
        data: &'a [u8],
    },
    /// New bytes in a block that is held.
    Bytes {
        node: Node,
        at: u32,
        offset: u32,
        data: &'a [u8],
    },
    /// A file has lost all blocks from this one on, and has only this much of the image left.
    Cut {
        node: Node,
        from: u32,
        image: u64,
    },
    /// A file has lost these blocks, and has only this much of the image left. If nothing of the image
    /// is there, they read as zeros.
    Hole {
        node: Node,
        at: u32,
        count: u32,
        image: u64,
    },
    /// All extended attributes that a file has now, as in [`crate::extended`].
    Extended {
        node: Node,
        all: &'a [u8],
    },
    /// Nobody uses this file any more, and it has no name.
    Gone {
        node: Node,
    },
    /// The number for the next new file. Only at the start of a snapshot.
    NextNode {
        node: Node,
    },
    /// When the files were opened. This changes nothing. See [`crate::journal`].
    Opened {
        at: Time,
    },
}

const FILE: u64 = 1;
const ATTRIBUTES: u64 = 2;
const ENTRY: u64 = 3;
const NO_ENTRY: u64 = 4;
const PARENT: u64 = 5;
const BLOCKS: u64 = 6;
const CUT: u64 = 7;
const GONE: u64 = 8;
const NEXT_NODE: u64 = 9;
const HOLD: u64 = 10;
const BYTES: u64 = 11;
/// Like `FILE`, but the time when the file was created comes first.
const FILE_WITH_BIRTH: u64 = 12;
const HOLE: u64 = 13;
const EXTENDED: u64 = 14;
const OPENED: u64 = 15;

/// So that there is always a next number.
const MAX_NODE: Node = i64::MAX as Node;

const START_NOTHING: u64 = 0;
const START_TARGET: u64 = 1;
const START_DATA: u64 = 2;
const START_DIRECTORY: u64 = 3;

/// Writes a number in 7-bit groups, so that small ones are short.
fn put(out: &mut Vec<u8>, mut number: u64) {
    while number >= 0x80 {
        out.push(number as u8 | 0x80);
        number >>= 7;
    }
    out.push(number as u8);
}

fn put_all(out: &mut Vec<u8>, numbers: &[u64]) {
    numbers.iter().for_each(|&number| put(out, number));
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    put(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

impl Update<'_> {
    pub fn encode(&self, out: &mut Vec<u8>) {
        match *self {
            Update::File { node, header: h, start } => {
                match h.created {
                    0 => put_all(out, &[FILE, node]),
                    created => put_all(out, &[FILE_WITH_BIRTH, node, created as u64]),
                }
                put(out, (h.kind as u32 | h.permissions).into());
                put_all(out, &[h.owner.into(), h.group.into(), h.links.into(), h.size, h.device]);
                put_all(out, &[h.read as u64, h.modified as u64, h.changed as u64]);
                match start {
                    Start::Nothing => put(out, START_NOTHING),
                    Start::Target(target) => {
                        put(out, START_TARGET);
                        put_bytes(out, target);
                    }
                    Start::Data { image } => put_all(out, &[START_DATA, image]),
                    Start::Directory { parent, image } => {
                        put_all(out, &[START_DIRECTORY, parent, image.into()]);
                    }
                }
            }
            Update::Attributes { node, changes: c, links } => {
                let fields = [
                    c.permissions.map(u64::from),
                    c.owner.map(u64::from),
                    c.group.map(u64::from),
                    c.size,
                    c.read.map(|time| time as u64),
                    c.modified.map(|time| time as u64),
                    c.changed.map(|time| time as u64),
                    links.map(u64::from),
                ];
                let mask =
                    |(index, field): (usize, &Option<u64>)| u64::from(field.is_some()) << index;
                put_all(out, &[ATTRIBUTES, node, fields.iter().enumerate().map(mask).sum()]);
                fields.iter().flatten().for_each(|&field| put(out, field));
            }
            Update::Entry { directory, name, node } => {
                put_all(out, &[ENTRY, directory, node.unwrap_or(0)]);
                put_bytes(out, name);
            }
            Update::NoEntry { directory, name } => {
                put_all(out, &[NO_ENTRY, directory]);
                put_bytes(out, name);
            }
            Update::Parent { directory, parent } => put_all(out, &[PARENT, directory, parent]),
            Update::Blocks { node, extent: Extent { at, block, count } } => {
                put_all(out, &[BLOCKS, node, at.into(), block.into(), count.into()]);
            }
            Update::Hold { node, at, data } => {
                put_all(out, &[HOLD, node, at.into()]);
                put_bytes(out, data);
            }
            Update::Bytes { node, at, offset, data } => {
                put_all(out, &[BYTES, node, at.into(), offset.into()]);
                put_bytes(out, data);
            }
            Update::Cut { node, from, image } => put_all(out, &[CUT, node, from.into(), image]),
            Update::Hole { node, at, count, image } => {
                put_all(out, &[HOLE, node, at.into(), count.into(), image]);
            }
            Update::Extended { node, all } => {
                put_all(out, &[EXTENDED, node]);
                put_bytes(out, all);
            }
            Update::Gone { node } => put_all(out, &[GONE, node]),
            Update::NextNode { node } => put_all(out, &[NEXT_NODE, node]),
            Update::Opened { at } => put_all(out, &[OPENED, at as u64]),
        }
    }

    /// When this was done, if the update says so.
    pub fn time(&self) -> Option<Time> {
        match *self {
            // A file from the image keeps its own time, but gets this one as its birth.
            Update::File { header, .. } => Some(header.changed.max(header.created)),
            Update::Attributes { changes, .. } => changes.changed,
            Update::Opened { at } => Some(at),
            _ => None,
        }
    }

    /// The file whose contents or attributes this changes, if it was there before.
    pub fn written(&self) -> Option<Node> {
        match *self {
            Update::Attributes { node, .. }
            | Update::Blocks { node, .. }
            | Update::Hold { node, .. }
            | Update::Bytes { node, .. } => Some(node),
            _ => None,
        }
    }

    /// Which file this changes. For a name, it is the directory.
    pub fn file(&self) -> Option<Node> {
        match *self {
            Update::File { node, .. }
            | Update::Attributes { node, .. }
            | Update::Blocks { node, .. }
            | Update::Hold { node, .. }
            | Update::Bytes { node, .. }
            | Update::Cut { node, .. }
            | Update::Hole { node, .. }
            | Update::Extended { node, .. }
            | Update::Gone { node } => Some(node),
            Update::Entry { directory, .. }
            | Update::NoEntry { directory, .. }
            | Update::Parent { directory, .. } => Some(directory),
            Update::NextNode { .. } | Update::Opened { .. } => None,
        }
    }

    /// Reads the next update, and moves `from` behind it.
    pub fn decode<'a>(from: &mut &'a [u8]) -> Option<Update<'a>> {
        let mut input = Input(from);
        let update = input.update();
        *from = input.0;
        update
    }
}

struct Input<'a>(&'a [u8]);

impl<'a> Input<'a> {
    fn number(&mut self) -> Option<u64> {
        let mut number = 0;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = self.0.split_first()?;
            self.0 = rest;
            number |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(number);
            }
        }
        None
    }

    fn small(&mut self) -> Option<u32> {
        self.number()?.try_into().ok()
    }

    fn time(&mut self) -> Option<Time> {
        self.number().map(|number| number as Time)
    }

    fn bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.number()?.try_into().ok()?;
        let (bytes, rest) = self.0.split_at_checked(len)?;
        self.0 = rest;
        Some(bytes)
    }

    fn update(&mut self) -> Option<Update<'a>> {
        let what = self.number()?;
        let node = self.number()?;
        if node > MAX_NODE && what != OPENED {
            return None;
        }
        Some(match what {
            FILE | FILE_WITH_BIRTH => {
                let created = if what == FILE { 0 } else { self.time()? };
                let mode = self.small()?;
                let header = Header {
                    kind: Kind::of(mode)?,
                    permissions: mode & 0o7777,
                    owner: self.small()?,
                    group: self.small()?,
                    links: self.small()?,
                    size: self.number()?,
                    device: self.number()?,
                    read: self.time()?,
                    modified: self.time()?,
                    changed: self.time()?,
                    created,
                };
                let start = match self.number()? {
                    START_NOTHING => Start::Nothing,
                    START_TARGET => Start::Target(self.bytes()?),
                    START_DATA => Start::Data { image: self.number()? },
                    START_DIRECTORY => {
                        Start::Directory { parent: self.number()?, image: self.number()? != 0 }
                    }
                    _ => return None,
                };
                Update::File { node, header, start }
            }
            ATTRIBUTES => {
                let mask = self.number()?;
                let mut has = (0..8).map(|index| mask >> index & 1 == 1);
                let mut next = |input: &mut Self| match has.next() {
                    Some(true) => input.number().map(Some),
                    _ => Some(None),
                };
                let small = |number: Option<u64>| number.map(|number| number as u32);
                let time = |number: Option<u64>| number.map(|number| number as Time);
                let changes = Changes {
                    permissions: small(next(self)?),
                    owner: small(next(self)?),
                    group: small(next(self)?),
                    size: next(self)?,
                    read: time(next(self)?),
                    modified: time(next(self)?),
                    changed: time(next(self)?),
                };
                Update::Attributes { node, changes, links: small(next(self)?) }
            }
            ENTRY => {
                let entry = self.number()?;
                let name = self.bytes()?;
                Update::Entry { directory: node, name, node: (entry != 0).then_some(entry) }
            }
            NO_ENTRY => Update::NoEntry { directory: node, name: self.bytes()? },
            PARENT => Update::Parent { directory: node, parent: self.number()? },
            BLOCKS => {
                let extent =
                    Extent { at: self.small()?, block: self.small()?, count: self.small()? };
                // The checksum can be right although this is nonsense. Then nothing may overflow.
                extent.at.checked_add(extent.count).filter(|_| extent.count > 0)?;
                extent.block.checked_add(extent.count)?;
                Update::Blocks { node, extent }
            }
            HOLD => Update::Hold { node, at: self.small()?, data: self.bytes()? },
            BYTES => {
                let (at, offset) = (self.small()?, self.small()?);
                Update::Bytes { node, at, offset, data: self.bytes()? }
            }
            CUT => Update::Cut { node, from: self.small()?, image: self.number()? },
            HOLE => {
                let (at, count) = (self.small()?, self.small()?);
                Update::Hole { node, at, count, image: self.number()? }
            }
            EXTENDED => Update::Extended { node, all: self.bytes()? },
            GONE => Update::Gone { node },
            NEXT_NODE => Update::NextNode { node },
            OPENED => Update::Opened { at: node as Time },
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_update_survives_writing_and_reading() {
        let header = Header {
            kind: Kind::CharDevice,
            permissions: 0o4755,
            owner: u32::MAX,
            group: 1000,
            links: 3,
            size: u64::MAX,
            device: 0x103,
            read: 0,
            modified: -1,
            changed: i64::MAX,
            created: 0,
        };
        let dated = Header { created: i64::MIN, ..header };
        let changes = Changes { owner: Some(7), modified: Some(-5), ..Changes::default() };
        let all = Changes {
            permissions: Some(0),
            owner: Some(1),
            group: Some(2),
            size: Some(3),
            read: Some(4),
            modified: Some(5),
            changed: Some(6),
        };
        let updates = [
            Update::File { node: 1, header, start: Start::Nothing },
            Update::File { node: 2, header, start: Start::Target(b"../x") },
            Update::File { node: 3, header, start: Start::Data { image: 1 << 40 } },
            Update::File { node: 4, header, start: Start::Directory { parent: 1, image: true } },
            Update::File { node: 4, header: dated, start: Start::Nothing },
            Update::Attributes { node: 5, changes, links: None },
            Update::Attributes { node: 6, changes: all, links: Some(7) },
            Update::Attributes { node: 7, changes: Changes::default(), links: None },
            Update::Entry { directory: 8, name: b"name", node: Some(1 << 40) },
            Update::Entry { directory: 9, name: b"\xff\0", node: None },
            Update::NoEntry { directory: 10, name: b"" },
            Update::Parent { directory: 11, parent: 12 },
            Update::Blocks {
                node: 13,
                extent: Extent { at: 0, block: u32::MAX - 127, count: 127 },
            },
            Update::Hold { node: 13, at: 1, data: b"" },
            Update::Bytes { node: 13, at: 1, offset: 4095, data: b"x" },
            Update::Cut { node: 14, from: 128, image: 0 },
            Update::Hole { node: 14, at: 1, count: 128, image: 4096 },
            Update::Extended { node: 14, all: b"" },
            Update::Extended { node: 14, all: b"a name and a value" },
            Update::Gone { node: 15 },
            Update::NextNode { node: 16 },
            Update::Opened { at: -17 },
        ];
        let mut data = Vec::new();
        updates.iter().for_each(|update| update.encode(&mut data));
        let mut rest = data.as_slice();
        for update in updates {
            assert_eq!(Update::decode(&mut rest), Some(update));
        }
        assert!(rest.is_empty());
        // Nothing that is cut short can be read, or makes this crash.
        for update in updates {
            let mut data = Vec::new();
            update.encode(&mut data);
            for end in 0..data.len() {
                assert_eq!(Update::decode(&mut &data[..end]), None, "{update:?} up to {end}");
            }
        }
    }
}
