//! The files of an image, as one read-only tree.

use crate::extended;
use crate::extents::BLOCK;
use crate::store::{Store, read_to};
use crate::tree::{ROOT, Record, Tree};
use alloc::vec::Vec;
use wci_file_system::{
    Attributes, Entry, Error, FileSystem, Kind, NAME_MAX, Node, Origin, Output, Result, Time,
};

/// The size that every directory reports, as on common Linux file systems.
pub(crate) const DIRECTORY_SIZE: u64 = 4096;

/// The files of an image.
///
/// Nothing here changes, so it needs no locks, and any number of threads can use it at once. Nodes
/// do not have to be released. The numbers are the same every time the image is opened.
pub struct ImageFs<S> {
    tree: Tree,
    layers: Vec<S>,
}

impl<S: Store> ImageFs<S> {
    /// `layers` are the stores with the tar files that [`Tree::layers`] names, in that order.
    pub fn new(tree: Tree, layers: Vec<S>) -> Self {
        ImageFs { tree, layers }
    }

    pub fn tree(&self) -> &Tree {
        &self.tree
    }

    pub(crate) fn record(&self, node: Node) -> Result<Record> {
        self.tree.record(node).ok_or(Error::STALE)
    }

    /// The record of a file that has data.
    pub(crate) fn data_of(&self, node: Node) -> Option<Record> {
        self.record(node).ok().filter(|record| record.kind() == Kind::File)
    }

    /// Where the data of this file is, if it has any.
    pub(crate) fn origin_of(&self, file: &Record) -> Option<Origin> {
        let layer = *self.tree.layers().get(file.layer as usize)?;
        (file.size > 0).then_some(Origin { layer, position: file.data })
    }

    pub(crate) fn directory(&self, node: Node) -> Result<Record> {
        let record = self.record(node)?;
        if record.kind().is_directory() { Ok(record) } else { Err(Error::NOT_A_DIRECTORY) }
    }

    pub(crate) fn find(&self, directory: Node, name: &[u8]) -> Result<Option<Node>> {
        let directory = self.directory(directory)?;
        Ok(self.tree.find(&directory, name).map(Node::from))
    }

    /// Reads exactly this much. The caller has checked that the file is long enough.
    pub(crate) fn read_data(
        &self,
        file: &Record,
        position: u64,
        to: &mut dyn Output,
        len: usize,
    ) -> Result<()> {
        let layer = self.layers.get(file.layer as usize).ok_or(Error::IO)?;
        // If the store ends too early, it is damaged.
        if read_to(layer, file.data + position, to, len)? == len { Ok(()) } else { Err(Error::IO) }
    }
}

impl Record {
    pub(crate) fn attributes(&self) -> Attributes {
        let kind = self.kind();
        let size = if kind.is_directory() { DIRECTORY_SIZE } else { self.size };
        let has_blocks = matches!(kind, Kind::File | Kind::Directory);
        Attributes {
            kind,
            permissions: self.mode & 0o7777,
            owner: self.owner,
            group: self.group,
            links: self.links,
            size,
            blocks: if has_blocks { size.div_ceil(BLOCK) * (BLOCK / 512) } else { 0 },
            device: self.device(),
            // Images only have one time, and it is not the one when a file was created.
            read: self.modified as Time,
            modified: self.modified as Time,
            changed: self.modified as Time,
            created: 0,
        }
    }

    pub(crate) fn device(&self) -> u64 {
        match self.kind() {
            Kind::CharDevice | Kind::BlockDevice => self.data,
            _ => 0,
        }
    }
}

/// Fails unless this is something that can be read or written.
pub(crate) fn check_file(kind: Kind) -> Result<()> {
    match kind {
        Kind::File => Ok(()),
        Kind::Directory => Err(Error::IS_A_DIRECTORY),
        _ => Err(Error::INVALID),
    }
}

impl<S: Store + Sync> FileSystem for ImageFs<S> {
    fn root(&self) -> Node {
        ROOT
    }

    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        let record = self.directory(directory)?;
        let node = match name {
            b"." => directory,
            b".." => record.data,
            _ if name.len() > NAME_MAX => return Err(Error::NAME_TOO_LONG),
            _ => self.tree.find(&record, name).ok_or(Error::NOT_FOUND)?.into(),
        };
        Ok((node, self.record(node)?.kind()))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        Ok(self.record(node)?.attributes())
    }

    fn read(&self, node: Node, position: u64, to: &mut dyn Output) -> Result<()> {
        let record = self.record(node)?;
        check_file(record.kind())?;
        let left = record.size.saturating_sub(position);
        match left.min(to.room() as u64) as usize {
            0 => Ok(()),
            len => self.read_data(&record, position, to, len),
        }
    }

    fn list(
        &self,
        directory: Node,
        after: &[u8],
        each: &mut dyn FnMut(Entry) -> bool,
    ) -> Result<()> {
        let record = self.directory(directory)?;
        for entry in self.tree.entries(&record, (!after.is_empty()).then_some(after)) {
            let node = Node::from(entry.node);
            if !each(Entry { name: entry.name, node, kind: self.record(node)?.kind() }) {
                break;
            }
        }
        Ok(())
    }

    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize> {
        let record = self.record(node)?;
        if record.kind() != Kind::Symlink {
            return Err(Error::INVALID);
        }
        Ok(copy_target(self.tree.link_target(&record), to))
    }

    fn read_extended(&self, node: Node, name: &[u8], to: &mut [u8]) -> Result<usize> {
        extended::read(self.tree.xattrs(&self.record(node)?), name, to)
    }

    fn list_extended(&self, node: Node, each: &mut dyn FnMut(&[u8])) -> Result<()> {
        extended::all(self.tree.xattrs(&self.record(node)?)).for_each(|(name, _)| each(name));
        Ok(())
    }

    fn release(&self, _node: Node) {}

    fn origin(&self, node: Node) -> Option<Origin> {
        self.origin_of(&self.data_of(node)?)
    }

    fn retain(&self, _node: Node) {}
}

/// Copies as much of a symlink's target as fits. Returns its full length.
pub(crate) fn copy_target(target: &[u8], to: &mut [u8]) -> usize {
    let len = target.len().min(to.len());
    to[..len].copy_from_slice(&target[..len]);
    target.len()
}
