//! A tree of files that can still change. It is used to index a layer and to merge layers.

use crate::{Digest, Error, Result};
use std::collections::BTreeMap;
use wci_files::extended;
use wci_files::file_system::{Kind, NAME_MAX, device_number};
use wci_files::tree::{IMPLIED, OPAQUE, ROOT, Record, Tree, TreeWriter};
use wci_tar::{Entry, EntryKind, Sink};

/// A layer deletes `x` with an empty file called `.wh.x`.
const DELETED: &[u8] = b".wh.";
/// A layer hides everything that lower layers have in a directory with this file.
const HIDE_ALL: &[u8] = b".wh..wh..opq";
/// AUFS, an old storage driver, left its own files with names like this in the top directory.
const LEFTOVER: &[u8] = b".wh..wh.";

/// How much memory the files of a layer or an image can need, in bytes. An archive of a few KB can
/// need any amount, because each path stands for all directories in it. This is enough for five million
/// files.
const MOST_MEMORY: usize = 1 << 30;
/// What a file needs besides its texts, roughly.
const PER_FILE: usize = 200;

/// Linux does not have longer ones, so Docker cannot unpack such a layer either.
const LONGEST_TARGET: usize = 4095;
const LONGEST_XATTR: usize = 64 << 10;

pub(crate) struct TreeBuilder {
    /// The first one is the top directory. Nodes that were replaced stay here, but are not saved.
    nodes: Vec<File>,
    /// How much of the memory is left.
    room: usize,
}

#[derive(Clone, Default)]
struct File {
    record: Record,
    target: Vec<u8>,
    xattrs: Vec<u8>,
    /// Names that this layer deletes have no node.
    children: BTreeMap<Vec<u8>, Option<usize>>,
}

impl Default for TreeBuilder {
    fn default() -> Self {
        TreeBuilder { nodes: vec![File::implied()], room: MOST_MEMORY }
    }
}

impl Sink<Error> for TreeBuilder {
    fn entry(&mut self, entry: Entry) -> Result<()> {
        self.add(entry)
    }

    /// The archive is kept as it is, so it is enough to know where the data begins.
    fn data(&mut self, _data: &[u8]) -> Result<()> {
        Ok(())
    }
}

impl TreeBuilder {
    /// Adds a file from a layer's archive. This has the same result as unpacking it with Docker.
    pub fn add(&mut self, entry: Entry) -> Result<()> {
        let path = split(&entry.path)?;
        let Some((&name, parents)) = path.split_last() else {
            return Ok(()); // The top directory itself. Docker ignores this entry too.
        };

        let parent = self.directory(parents)?;
        if name == HIDE_ALL {
            self.nodes[parent].record.flags |= OPAQUE;
            return Ok(());
        }
        if !name.starts_with(LEFTOVER)
            && let Some(name) = name.strip_prefix(DELETED)
        {
            check_name(name, &entry.path)?;
            // Only lower layers are affected, so a file that this layer adds itself stays.
            self.nodes[parent].children.entry(name.to_vec()).or_insert(None);
            return Ok(());
        }
        check_name(name, &entry.path)?;
        let is_long = |(name, value): &(Vec<u8>, Vec<u8>)| {
            name.len() > NAME_MAX || value.len() > LONGEST_XATTR
        };
        if entry.xattrs.iter().any(is_long) {
            return Err(invalid(&entry.path, "an extended attribute is too long"));
        }

        let mut file = File {
            record: Record {
                mode: entry.mode,
                owner: entry.owner,
                group: entry.group,
                // Docker does the same with times before 1970.
                modified: entry.modified.max(0),
                ..Record::default()
            },
            xattrs: row_of(&entry.xattrs),
            ..File::default()
        };
        let kind = match entry.kind {
            EntryKind::File => {
                file.record.size = entry.size;
                file.record.data = entry.position;
                Kind::File
            }
            EntryKind::Symlink => {
                if entry.link.len() > LONGEST_TARGET {
                    return Err(invalid(&entry.path, "the target of the symlink is too long"));
                }
                file.record.mode = 0o777;
                file.record.size = entry.link.len() as u64;
                file.target = entry.link;
                Kind::Symlink
            }
            EntryKind::CharDevice | EntryKind::BlockDevice => {
                file.record.data = device_number(entry.device.0, entry.device.1);
                match entry.kind {
                    EntryKind::CharDevice => Kind::CharDevice,
                    _ => Kind::BlockDevice,
                }
            }
            EntryKind::Pipe => Kind::Pipe,
            EntryKind::Directory => {
                // A directory that is already there keeps its contents.
                if let Some(existing) = self.child(parent, name, Kind::Directory) {
                    file.children = std::mem::take(&mut self.nodes[existing].children);
                    file.record.flags = self.nodes[existing].record.flags & OPAQUE;
                }
                Kind::Directory
            }
            EntryKind::HardLink => {
                let target = self.link_target(&entry)?;
                let old = &mut self.nodes[target].record;
                if old.kind() != Kind::Symlink {
                    old.mode = old.kind() as u32 | file.record.mode;
                    old.modified = file.record.modified;
                }
                (old.owner, old.group) = (file.record.owner, file.record.group);
                self.nodes[parent].children.insert(name.to_vec(), Some(target));
                return Ok(());
            }
        };
        file.record.mode |= kind as u32;
        self.insert(parent, name, file)?;
        Ok(())
    }

    /// Removes what AUFS has left behind. This has to wait until the end of the layer, because hard
    /// links can point to these files.
    pub fn remove_leftovers(&mut self) {
        self.nodes[0].children.retain(|name, _| !name.starts_with(LEFTOVER));
    }

    /// Finds the file that a hard link points to.
    fn link_target(&mut self, entry: &Entry) -> Result<usize> {
        let missing = || invalid(&entry.path, "it is a hard link to a file that is not there");
        let target = split(&entry.link)?;
        let (name, parents) = target.split_last().ok_or_else(missing)?;
        let parent = self.directory(parents)?;
        match self.nodes[parent].children.get(*name) {
            Some(&Some(node)) if self.nodes[node].record.kind() != Kind::Directory => Ok(node),
            _ => Err(missing()),
        }
    }

    /// Finds a directory, and creates it if the archive has not mentioned it.
    fn directory(&mut self, path: &[&[u8]]) -> Result<usize> {
        let mut left: Vec<Vec<u8>> = path.iter().rev().map(|part| part.to_vec()).collect();
        // The directories on the way, for `..` in symlinks.
        let mut way = vec![0];
        let mut links = 0;
        while let Some(name) = left.pop() {
            if name == b".." {
                way.truncate((way.len() - 1).max(1));
                continue;
            }
            let here = *way.last().unwrap();
            let next = match self.nodes[here].children.get(&name) {
                Some(&Some(node)) => node,
                _ => {
                    // It can come from a symlink, which can say anything.
                    check_name(&name, &path.join(&b'/'))?;
                    self.insert(here, &name, File::implied())?
                }
            };
            match self.nodes[next].record.kind() {
                Kind::Directory => way.push(next),
                Kind::Symlink if links < 40 => {
                    links += 1;
                    let target = &self.nodes[next].target;
                    if target.starts_with(b"/") {
                        way.truncate(1);
                    }
                    let parts = target.split(|&byte| byte == b'/').rev();
                    left.extend(parts.filter(|p| !matches!(*p, b"" | b".")).map(<[u8]>::to_vec));
                }
                _ => return Err(invalid(&path.join(&b'/'), "it is not a directory")),
            }
        }
        Ok(*way.last().unwrap())
    }

    fn child(&self, directory: usize, name: &[u8], kind: Kind) -> Option<usize> {
        let node = (*self.nodes[directory].children.get(name)?)?;
        (self.nodes[node].record.kind() == kind).then_some(node)
    }

    fn insert(&mut self, directory: usize, name: &[u8], file: File) -> Result<usize> {
        let node = self.keep(file)?;
        self.nodes[directory].children.insert(name.to_vec(), Some(node));
        Ok(node)
    }

    fn keep(&mut self, file: File) -> Result<usize> {
        let size = PER_FILE + file.target.len() + file.xattrs.len();
        let too_many = || Error::Invalid("the image has too many files".into());
        self.room = self.room.checked_sub(size).ok_or_else(too_many)?;
        self.nodes.push(file);
        Ok(self.nodes.len() - 1)
    }

    /// Puts a layer on top of what is already here.
    pub fn apply(&mut self, layer: &Tree, number: u32) -> Result<()> {
        // Hard links are several names for one node, and have to stay that way.
        let mut copied: Vec<Option<usize>> = vec![None; layer.count() as usize + 1];
        let mut directories = vec![(ROOT, 0)];
        while let Some((from, to)) = directories.pop() {
            let from = layer.record(from).expect("the tree is complete");
            if from.flags & OPAQUE != 0 {
                self.nodes[to].children.clear();
            }
            for entry in layer.entries(&from, None) {
                let Some(record) = layer.record(entry.node.into()) else {
                    self.nodes[to].children.remove(entry.name);
                    continue;
                };
                if record.kind() != Kind::Directory {
                    let node = match copied[entry.node as usize] {
                        Some(node) => node,
                        None => self.keep(File::from_layer(layer, record, number))?,
                    };
                    copied[entry.node as usize] = Some(node);
                    self.nodes[to].children.insert(entry.name.to_vec(), Some(node));
                    continue;
                }
                let node = match self.child(to, entry.name, Kind::Directory) {
                    // The layer says nothing about the directory itself, so it stays as it is.
                    Some(existing) if record.flags & IMPLIED != 0 => existing,
                    Some(existing) => {
                        let mut file = File::from_layer(layer, record, number);
                        file.children = std::mem::take(&mut self.nodes[existing].children);
                        self.nodes[existing] = file;
                        existing
                    }
                    None => self.insert(to, entry.name, File::from_layer(layer, record, number))?,
                };
                directories.push((entry.node.into(), node));
            }
        }
        Ok(())
    }

    /// Writes the tree in its final form. `layers` are the digests of the layers' tar files.
    ///
    /// Nodes are numbered in the order of a walk through the tree, with names sorted by their
    /// bytes. The same files therefore always get the same numbers.
    pub fn write(&self, layers: &[Digest]) -> Result<Vec<u8>> {
        let layers: Vec<_> = layers.iter().map(|digest| digest.0).collect();
        let mut out = TreeWriter::new(&layers);
        let mut numbers = vec![0u32; self.nodes.len()];
        let children = self.write_node(0, &mut out);
        numbers[0] = 1;
        (out.nodes[0].links, out.nodes[0].data) = (2, ROOT);

        // One item for each directory on the way down: its number, its next entry, and what is
        // left of its children.
        let mut way = vec![(1u32, children, self.nodes[0].children.values())];
        while let Some((directory, entry, children)) = way.last_mut() {
            let Some(child) = children.next() else {
                way.pop();
                continue;
            };
            let (parent, this_entry) = (*directory, *entry);
            *entry += 1;
            let Some(node) = *child else { continue };
            let file = &self.nodes[node];
            if numbers[node] == 0 {
                let children = self.write_node(node, &mut out);
                numbers[node] = out.nodes.len() as u32;
                if file.record.kind() == Kind::Directory {
                    way.push((numbers[node], children, file.children.values()));
                    // A directory counts its own `.`, and each subdirectory's `..`.
                    let record = &mut out.nodes[numbers[node] as usize - 1];
                    (record.links, record.data) = (1, parent.into());
                    out.nodes[parent as usize - 1].links += 1;
                }
            }
            out.nodes[numbers[node] as usize - 1].links += 1;
            out.set_node(this_entry, numbers[node]);
        }
        Ok(out.finish()?)
    }

    /// Writes one node and, if it is a directory, the names in it. Returns the first entry.
    fn write_node(&self, node: usize, out: &mut TreeWriter) -> u32 {
        let file = &self.nodes[node];
        let first = out.next_entry();
        for name in file.children.keys() {
            out.add_entry(name);
        }
        let mut record =
            Record { first, count: file.children.len() as u32, links: 0, layer: 0, ..file.record };
        match record.kind() {
            Kind::File if record.size > 0 => record.layer = out.use_layer(file.record.layer),
            Kind::Symlink => record.data = out.add_bytes(&file.target).into(),
            _ => {}
        }
        if !file.xattrs.is_empty() {
            record.xattrs = out.add_bytes(&file.xattrs);
            record.xattrs_size = file.xattrs.len() as u32;
        }
        out.nodes.push(record);
        first
    }
}

impl File {
    /// A directory that has to exist, but that the archive does not describe.
    fn implied() -> File {
        let mode = Kind::Directory as u32 | 0o755;
        File { record: Record { mode, flags: IMPLIED, ..Record::default() }, ..File::default() }
    }

    fn from_layer(layer: &Tree, record: Record, number: u32) -> File {
        File {
            // The flags only mean something inside a layer.
            record: Record { layer: number, flags: 0, ..record },
            target: match record.kind() {
                Kind::Symlink => layer.link_target(&record).to_vec(),
                _ => Vec::new(),
            },
            xattrs: layer.xattrs(&record).to_vec(),
            children: BTreeMap::new(),
        }
    }
}

/// Splits a path into names. `.` and `..` are resolved without looking at any files, as in Docker.
/// Nothing is above the top directory, so `../a` is `a`.
fn split(path: &[u8]) -> Result<Vec<&[u8]>> {
    if path.contains(&0) || path.len() > 4096 {
        return Err(invalid(path, "the path is not valid"));
    }
    let mut parts = Vec::new();
    for part in path.split(|&byte| byte == b'/') {
        match part {
            b"" | b"." => {}
            b".." => drop(parts.pop()),
            name => parts.push(name),
        }
    }
    Ok(parts)
}

/// A kernel relies on this for every name that it gets from a file system.
fn check_name(name: &[u8], path: &[u8]) -> Result<()> {
    if name.len() > NAME_MAX {
        return Err(invalid(path, "the name is longer than 255 bytes"));
    }
    if name.contains(&0) { Err(invalid(path, "the name is not valid")) } else { Ok(()) }
}

fn invalid(path: &[u8], why: &str) -> Error {
    Error::Invalid(format!("{:?} in a layer: {why}", String::from_utf8_lossy(path)))
}

fn row_of(xattrs: &[(Vec<u8>, Vec<u8>)]) -> Vec<u8> {
    let mut row = Vec::new();
    xattrs.iter().for_each(|(name, value)| extended::add(&mut row, name, value));
    row
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each hard link to the symlink stands for all the directories that it points to.
    #[test]
    fn a_small_archive_cannot_fill_the_memory() {
        let mut files = TreeBuilder { room: 100_000, ..TreeBuilder::default() };
        let mut add = |kind, path: String, link: &str| {
            let (link, xattrs, path) = (link.into(), Vec::new(), path.into());
            let (owner, group, modified) = (0, 0, 0);
            let (mode, size, position, device) = (0o755, 0, 0, (0, 0));
            files.add(Entry {
                kind,
                path,
                link,
                mode,
                owner,
                group,
                modified,
                size,
                position,
                device,
                xattrs,
            })
        };
        add(EntryKind::Symlink, "0/link".into(), &"a/".repeat(100)).unwrap();
        let mut grow = |n| {
            add(EntryKind::HardLink, format!("{n}/link"), "0/link")?;
            add(EntryKind::File, format!("{n}/link/file"), "")
        };
        grow(1).unwrap();
        let error = (2..20).find_map(|n| grow(n).err()).expect("there is no limit");
        assert!(error.to_string().contains("too many files"), "{error}");
    }
}
