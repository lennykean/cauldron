//! Fills a new volume with what an image has in the same place.

use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::vec;
use alloc::vec::Vec;
use wci_file_system::{
    Attributes, Changes, Entry, Error, FileSystem, Kind, New, Node, Owner, Position, Result, Rule,
    Time,
};

/// How much data to copy at once.
const PIECE: usize = 256 * 1024;

/// Copies everything in a directory to an empty directory in another file system. That one also gets
/// the owner, the permissions and the times. Returns false if it was not empty, and then changes
/// nothing. If something goes wrong, what was copied until then stays.
///
/// Files keep their times, but a directory that gets entries has changed `now`. Docker does it the
/// same way.
///
/// `pause` runs after every piece, for a thread that has other things to do in between.
pub fn fill(
    (to, target): (&dyn FileSystem, Node),
    (from, source): (&dyn FileSystem, Node),
    now: Time,
    pause: &mut dyn FnMut(),
) -> Result<bool> {
    let mut is_empty = true;
    to.list(target, b"", &mut |_| {
        is_empty = false;
        false
    })?;
    if !is_empty {
        return Ok(false);
    }
    let attributes = from.attributes(source)?;
    let changes = Changes {
        permissions: Some(attributes.permissions),
        owner: Some(attributes.owner),
        group: Some(attributes.group),
        ..times(&attributes, now)
    };
    to.set_attributes(target, &changes)?;

    let mut copy = Copy { from, to, now, pause, buffer: vec![0; PIECE], links: BTreeMap::new() };
    let mut directories = Vec::new();
    copy.entries(source, target, &mut directories)?;
    while let Some((source, target)) = directories.pop() {
        copy.entries(source.node, target.node, &mut directories)?;
    }
    Ok(true)
}

fn times(attributes: &Attributes, now: Time) -> Changes {
    Changes {
        read: Some(attributes.read),
        modified: Some(attributes.modified),
        changed: Some(now),
        ..Changes::default()
    }
}

/// A file that is in use until this goes away.
struct InUse<'a> {
    files: &'a dyn FileSystem,
    node: Node,
}

impl Drop for InUse<'_> {
    fn drop(&mut self) {
        self.files.release(self.node);
    }
}

struct Copy<'a> {
    from: &'a dyn FileSystem,
    to: &'a dyn FileSystem,
    now: Time,
    pause: &'a mut dyn FnMut(),
    buffer: Vec<u8>,
    /// For files with several names, which file of the copy it is.
    links: BTreeMap<Node, Node>,
}

impl<'a> Copy<'a> {
    /// Copies the entries of one directory. Those that are directories themselves are still empty
    /// then, and in the list.
    fn entries(
        &mut self,
        source: Node,
        target: Node,
        directories: &mut Vec<(InUse<'a>, InUse<'a>)>,
    ) -> Result<()> {
        let mut names: Vec<Box<[u8]>> = Vec::new();
        self.from.list(source, b"", &mut |Entry { name, .. }| {
            names.push(name.into());
            true
        })?;
        for name in names {
            let (node, kind) = self.from.lookup(source, &name)?;
            let old = InUse { files: self.from, node };
            if let Some(new) = self.entry(&old, target, &name)?
                && kind.is_directory()
            {
                directories.push((old, new));
            }
            (self.pause)();
        }
        Ok(())
    }

    /// Returns the new file, unless it is just another name for one that was already there.
    fn entry(&mut self, old: &InUse, directory: Node, name: &[u8]) -> Result<Option<InUse<'a>>> {
        let attributes = self.from.attributes(old.node)?;
        let has_names = attributes.links > 1 && !attributes.kind.is_directory();
        if let Some(&known) = self.links.get(&old.node) {
            self.to.link(known, directory, name, self.now)?;
            return Ok(None);
        }
        let mut link_target = Vec::new();
        let new = match attributes.kind {
            Kind::File => New::File,
            Kind::Directory => New::Directory,
            Kind::Symlink => {
                link_target.resize(attributes.size as usize, 0);
                self.from.read_link(old.node, &mut link_target)?;
                New::Symlink(&link_target)
            }
            Kind::Pipe => New::Pipe,
            Kind::Socket => New::Socket,
            Kind::CharDevice => New::CharDevice(attributes.device),
            Kind::BlockDevice => New::BlockDevice(attributes.device),
        };
        let Attributes { permissions, owner, group, .. } = attributes;
        let owner = Owner { permissions, owner, group };
        let node = self.to.create(directory, name, new, owner, self.now)?;
        let new = InUse { files: self.to, node };
        if attributes.kind == Kind::File {
            self.data(old.node, node)?;
        }
        self.extended(old.node, node)?;
        self.to.set_attributes(node, &times(&attributes, self.now))?;
        if has_names {
            self.links.insert(old.node, node);
        }
        Ok(Some(new))
    }

    fn extended(&mut self, old: Node, new: Node) -> Result<()> {
        let mut names: Vec<Box<[u8]>> = Vec::new();
        self.from.list_extended(old, &mut |name| names.push(name.into()))?;
        for name in names {
            let len = self.from.read_extended(old, &name, &mut [])?;
            let mut value = vec![0; len];
            self.from.read_extended(old, &name, &mut value)?;
            self.to.change_extended(new, &name, Some(&value), Rule::Always, self.now)?;
        }
        Ok(())
    }

    fn data(&mut self, old: Node, new: Node) -> Result<()> {
        let mut position = 0;
        loop {
            let mut rest = &mut self.buffer[..];
            self.from.read(old, position, &mut rest)?;
            let len = PIECE - rest.len();
            if len > 0 {
                let data = &mut &self.buffer[..len];
                let written = self.to.write(new, Position::At(position), data, self.now)?;
                if written.end < position + len as u64 {
                    return Err(Error::NO_SPACE);
                }
            }
            if len < PIECE {
                return Ok(());
            }
            position += len as u64;
            (self.pause)();
        }
    }
}
