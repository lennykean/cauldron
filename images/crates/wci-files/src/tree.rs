//! The index: all files, directories and links of a layer, or of a whole image, in one block of
//! bytes.
//!
//! The block is written once and used as it is. Nothing is parsed when an image is opened. There
//! are no pointers in it, so a kernel can keep one copy in shared memory for all its threads.
//!
//! All numbers are little-endian. The parts follow each other without gaps:
//!
//! | Part | Size | Contents |
//! |---|---|---|
//! | Header | 32 | Format, checksum, and how many there are of everything below |
//! | Layers | 32 each | The digest of each tar file that has data of these files |
//! | Nodes | 64 each | One [`Record`] for each file, directory or link |
//! | Entries | 12 each | Name and node. Each directory's entries are together, sorted by name |
//! | Bytes | | Names, symlink targets and extended attributes |

use alloc::vec::Vec;
use core::cmp::Ordering;
use wci_file_system::{Kind, NAME_MAX, Node};

/// The number at the end is the version. Change it when the format changes.
const FORMAT: &[u8; 8] = b"wcitree2";
const HEADER: usize = 32;
const LAYER: usize = 32;
const RECORD: usize = 64;
const ENTRY: usize = 12;

/// The node number of the top directory.
pub const ROOT: Node = 1;

/// The SHA-256 digest of a layer's tar file.
pub type LayerDigest = [u8; 32];

/// An index that cannot be used, and why.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Damaged(pub &'static str);

/// In a layer: everything that lower layers have in this directory is deleted.
pub const OPAQUE: u32 = 1;
/// In a layer: the archive has files in this directory, but not the directory itself.
pub const IMPLIED: u32 = 2;

/// Everything about a file except its name.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Record {
    /// The type and the permissions, as in Linux.
    pub mode: u32,
    pub owner: u32,
    pub group: u32,
    pub links: u32,
    /// Nanoseconds since 1970.
    pub modified: i64,
    pub size: u64,
    /// For a file, the position of its data in the layer's tar file. For a symlink, the position
    /// of its target in the tree's bytes. For a directory, the node of the one above. For a device,
    /// its number, as in Linux's `st_rdev`.
    pub data: u64,
    /// For a file: which of the tree's layers its data is in.
    pub layer: u32,
    pub flags: u32,
    /// For a directory: its first entry, and how many there are.
    pub first: u32,
    pub count: u32,
    /// The extended attributes, in the tree's bytes. See [`crate::extended`].
    pub xattrs: u32,
    pub xattrs_size: u32,
}

impl Record {
    pub fn kind(&self) -> Kind {
        Kind::of(self.mode).unwrap_or(Kind::File)
    }

    fn to_bytes(self) -> [u8; RECORD] {
        let mut out = [0; RECORD];
        let mut at = 0;
        let mut put = |bytes: &[u8]| {
            out[at..at + bytes.len()].copy_from_slice(bytes);
            at += bytes.len();
        };
        for value in [self.mode, self.owner, self.group, self.links] {
            put(&value.to_le_bytes());
        }
        put(&self.modified.to_le_bytes());
        put(&self.size.to_le_bytes());
        put(&self.data.to_le_bytes());
        for value in [self.layer, self.flags, self.first, self.count, self.xattrs, self.xattrs_size]
        {
            put(&value.to_le_bytes());
        }
        out
    }

    fn from_bytes(bytes: &[u8]) -> Record {
        let small = |at| read_u32(bytes, at);
        let large = |at| u64::from(small(at)) | u64::from(small(at + 4)) << 32;
        Record {
            mode: small(0),
            owner: small(4),
            group: small(8),
            links: small(12),
            modified: large(16) as i64,
            size: large(24),
            data: large(32),
            layer: small(40),
            flags: small(44),
            first: small(48),
            count: small(52),
            xattrs: small(56),
            xattrs_size: small(60),
        }
    }
}

/// One name in a directory. In a layer, node 0 means that the layer deletes this name.
#[derive(Clone, Copy, Debug)]
pub struct RawEntry<'a> {
    pub name: &'a [u8],
    pub node: u32,
}

pub struct Tree {
    data: Vec<u8>,
    layers: usize,
    nodes: usize,
    entries: usize,
    /// Where the bytes part starts.
    bytes: usize,
}

impl Tree {
    /// Takes the bytes of a saved tree. The checksum catches a file that was only partly written.
    pub fn open(data: Vec<u8>) -> Result<Tree, Damaged> {
        if data.len() < HEADER || &data[..8] != FORMAT {
            return Err(Damaged("is missing, or has another version"));
        }
        let count = |at| read_u32(&data, at) as usize;
        let (layers, nodes, entries, size) = (count(12), count(16), count(20), count(24));
        let bytes = HEADER as u64
            + layers as u64 * LAYER as u64
            + nodes as u64 * RECORD as u64
            + entries as u64 * ENTRY as u64;
        if data.len() as u64 != bytes + size as u64 || nodes == 0 {
            return Err(Damaged("is incomplete"));
        }
        if read_u32(&data, 8) != crc32fast::hash(&data[12..]) {
            return Err(Damaged("is damaged"));
        }
        let tree = Tree { data, layers, nodes, entries, bytes: bytes as usize };
        if (0..entries as u32).any(|index| tree.entry(index).name.len() > NAME_MAX) {
            return Err(Damaged("has a name that is too long"));
        }
        Ok(tree)
    }

    /// The digests of the tar files that have data of these files. Other layers of the image are not
    /// needed to read it.
    pub fn layers(&self) -> &[LayerDigest] {
        self.data[HEADER..HEADER + self.layers * LAYER].as_chunks().0
    }

    /// Different for every image, so that a container is never opened with another one.
    pub fn checksum(&self) -> u32 {
        read_u32(&self.data, 8)
    }

    /// How many files, directories and links there are.
    pub fn count(&self) -> u64 {
        self.nodes as u64
    }

    /// The size of the index in bytes.
    pub fn size(&self) -> usize {
        self.data.len()
    }

    pub fn record(&self, node: u64) -> Option<Record> {
        if !(1..=self.nodes as u64).contains(&node) {
            return None;
        }
        let start = HEADER + self.layers * LAYER + (node as usize - 1) * RECORD;
        Some(Record::from_bytes(&self.data[start..start + RECORD]))
    }

    fn entry(&self, index: u32) -> RawEntry<'_> {
        let nodes = HEADER + self.layers * LAYER + self.nodes * RECORD;
        debug_assert!((index as usize) < self.entries);
        let entry = &self.data[nodes + index as usize * ENTRY..][..ENTRY];
        let name = self.bytes(read_u32(entry, 0), read_u32(entry, 4));
        RawEntry { name, node: read_u32(entry, 8) }
    }

    /// The entries of a directory, sorted by name. If `after` is given, starts behind that name.
    pub fn entries<'a>(
        &'a self,
        directory: &Record,
        after: Option<&[u8]>,
    ) -> impl Iterator<Item = RawEntry<'a>> + use<'a> {
        let skip = after.map_or(0, |after| match self.search(directory, after) {
            Ok(found) => found + 1,
            Err(next) => next,
        });
        (directory.first + skip..directory.first + directory.count).map(|index| self.entry(index))
    }

    pub fn find(&self, directory: &Record, name: &[u8]) -> Option<u32> {
        let index = self.search(directory, name).ok()?;
        Some(self.entry(directory.first + index).node)
    }

    /// Finds a name, or the place where it would be.
    fn search(&self, directory: &Record, name: &[u8]) -> core::result::Result<u32, u32> {
        let (mut low, mut high) = (0, directory.count);
        while low < high {
            let middle = low + (high - low) / 2;
            match self.entry(directory.first + middle).name.cmp(name) {
                Ordering::Less => low = middle + 1,
                Ordering::Greater => high = middle,
                Ordering::Equal => return Ok(middle),
            }
        }
        Err(low)
    }

    pub fn bytes(&self, start: u32, size: u32) -> &[u8] {
        &self.data[self.bytes + start as usize..][..size as usize]
    }

    pub fn link_target(&self, record: &Record) -> &[u8] {
        self.bytes(record.data as u32, record.size as u32)
    }

    pub fn xattrs(&self, record: &Record) -> &[u8] {
        self.bytes(record.xattrs, record.xattrs_size)
    }
}

fn read_u32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

/// Puts a tree together. Nodes and entries have to come in the order of a walk through the tree, with
/// names sorted by their bytes.
pub struct TreeWriter {
    /// All layers, and where each one is in the tree's list if any file needs it.
    layers: Vec<(LayerDigest, Option<u32>)>,
    used: Vec<LayerDigest>,
    pub nodes: Vec<Record>,
    entries: Vec<(u32, u32, u32)>,
    bytes: Vec<u8>,
}

impl TreeWriter {
    pub fn new(layers: &[LayerDigest]) -> Self {
        TreeWriter {
            layers: layers.iter().map(|&digest| (digest, None)).collect(),
            used: Vec::new(),
            nodes: Vec::new(),
            entries: Vec::new(),
            bytes: Vec::new(),
        }
    }

    /// Notes that a file has data in this layer, and returns the layer's place in the tree's list.
    pub fn use_layer(&mut self, number: u32) -> u32 {
        let (digest, place) = &mut self.layers[number as usize];
        *place.get_or_insert_with(|| {
            self.used.push(*digest);
            self.used.len() as u32 - 1
        })
    }

    pub fn add_bytes(&mut self, bytes: &[u8]) -> u32 {
        let start = self.bytes.len() as u32;
        self.bytes.extend_from_slice(bytes);
        start
    }

    /// Adds an entry and returns its index. Its node is filled in later.
    pub fn add_entry(&mut self, name: &[u8]) -> u32 {
        let start = self.add_bytes(name);
        self.entries.push((start, name.len() as u32, 0));
        self.entries.len() as u32 - 1
    }

    pub fn next_entry(&self) -> u32 {
        self.entries.len() as u32
    }

    pub fn set_node(&mut self, entry: u32, node: u32) {
        self.entries[entry as usize].2 = node;
    }

    pub fn finish(self) -> Result<Vec<u8>, Damaged> {
        // Positions in the bytes part have 32 bits.
        if self.bytes.len() > u32::MAX as usize {
            return Err(Damaged("would need more than 4 GB for names"));
        }
        let mut out = Vec::with_capacity(
            HEADER
                + self.used.len() * LAYER
                + self.nodes.len() * RECORD
                + self.entries.len() * ENTRY
                + self.bytes.len(),
        );
        out.extend_from_slice(FORMAT);
        out.extend_from_slice(&[0; 4]);
        for count in [self.used.len(), self.nodes.len(), self.entries.len(), self.bytes.len(), 0] {
            out.extend_from_slice(&(count as u32).to_le_bytes());
        }
        for layer in &self.used {
            out.extend_from_slice(layer);
        }
        for node in self.nodes {
            out.extend_from_slice(&node.to_bytes());
        }
        for (name, size, node) in self.entries {
            for value in [name, size, node] {
                out.extend_from_slice(&value.to_le_bytes());
            }
        }
        out.extend_from_slice(&self.bytes);
        let checksum = crc32fast::hash(&out[12..]);
        out[8..12].copy_from_slice(&checksum.to_le_bytes());
        Ok(out)
    }
}
