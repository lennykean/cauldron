//! Packs files into a tar archive, piece by piece.

use super::names_in;
use crate::abi::*;
use crate::file_system::{Kind, Node, device_parts};
use crate::mounts::Location;
use crate::program::Output;
use crate::{Error, Result};
use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::collections::btree_map::Entry;
use alloc::vec::{IntoIter, Vec};
use core::mem::take;
use wci_files::{Change, Difference};
use wci_tar::{END, EntryKind, Header, padding};

pub struct Pack {
    files: Files,
    /// The path of the current file in the archive.
    path: Vec<u8>,
    /// Which path files with several names have got first. The others become hard links to it.
    first_names: BTreeMap<(u64, Node), Box<[u8]>>,
    /// What comes before the next data: the end of the last file, and headers.
    head: Vec<u8>,
    /// How much of that is in the archive already.
    at: usize,
    data: Option<Data>,
    is_over: bool,
}

/// A file whose contents come next.
struct Data {
    file: Location,
    position: u64,
    size: u64,
}

/// Which files to pack. A directory comes before what is in it.
enum Files {
    Below(Vec<Level>),
    /// What a container has changed. The first one is its `/`.
    Changed(Location, IntoIter<Change>),
}

/// A directory that is being packed.
struct Level {
    directory: Location,
    names: IntoIter<Box<[u8]>>,
    /// The length of its path.
    path: usize,
}

/// A layer deletes `x` with an empty file called `.wh.x`.
const DELETED: &[u8] = b".wh.";

/// The only extended attribute that Docker keeps: what a program may do that its user may not.
const CAPABILITY: &[u8] = b"security.capability";
/// It is much shorter.
const CAPABILITY_SIZE: usize = 256;

impl Pack {
    /// Packs a file, or a directory with everything in it. In the archive it is called `name`.
    pub fn new(top: Location, name: &[u8]) -> Result<Self> {
        let mut pack = Self::empty(Files::Below(Vec::new()));
        pack.path.extend_from_slice(name);
        if name.is_empty() && top.kind == Kind::Directory {
            pack.files = Files::Below(Vec::from([Level { names: names_in(&top)?, directory: top, path: 0 }]));
        } else {
            pack.enter(&top)?;
            pack.begin(top)?;
        }
        Ok(pack)
    }

    /// Packs a layer.
    pub fn of_changes(top: Location, changes: Vec<Change>) -> Self {
        Self::empty(Files::Changed(top, changes.into_iter()))
    }

    fn empty(files: Files) -> Self {
        Self {
            files,
            path: Vec::new(),
            first_names: BTreeMap::new(),
            head: Vec::new(),
            at: 0,
            data: None,
            is_over: false,
        }
    }

    /// Fills a buffer with the next part of the archive. Returns 0 at the end.
    pub fn next(&mut self, to: &mut [u8]) -> Result<usize> {
        let mut done = 0;
        while done < to.len() {
            let room = &mut to[done..];
            if self.at < self.head.len() {
                let count = room.len().min(self.head.len() - self.at);
                room[..count].copy_from_slice(&self.head[self.at..][..count]);
                self.at += count;
                done += count;
                continue;
            }
            self.head.clear();
            self.at = 0;
            match &mut self.data {
                Some(data) => {
                    let count = room.len().min((data.size - data.position) as usize);
                    let mut to = Output::to_kernel(&mut room[..count]);
                    data.file.read(data.position, &mut to)?;
                    // If the file has become shorter, the header still counts.
                    to.write_zeros(to.room())?;
                    data.position += count as u64;
                    done += count;
                    if data.position == data.size {
                        self.head.resize(padding(data.size), 0);
                        self.data = None;
                    }
                }
                None if self.is_over => break,
                None => self.go_on()?,
            }
        }
        Ok(done)
    }

    /// Begins with the next file, or ends the archive.
    fn go_on(&mut self) -> Result<()> {
        match &mut self.files {
            Files::Below(levels) => {
                while let Some(level) = levels.last_mut() {
                    let Some(name) = level.names.next() else {
                        levels.pop();
                        continue;
                    };
                    self.path.truncate(level.path);
                    self.path.extend_from_slice(&name);
                    let file = match level.directory.child(&name) {
                        // Somebody has just removed it, or it is only the place for a name that nothing
                        // has now, or no file.
                        Err(Error(ENOENT | EACCES)) => continue,
                        file => file?,
                    };
                    self.enter(&file)?;
                    return self.begin(file);
                }
            }
            Files::Changed(top, changes) => {
                if let Some(change) = changes.next() {
                    self.path.clear();
                    self.path.extend_from_slice(&change.path[1..]);
                    if change.what == Difference::Deleted {
                        self.begin_deleted();
                        return Ok(());
                    }
                    if change.kind == Kind::Directory {
                        self.path.push(b'/');
                    }
                    top.retain(change.node);
                    let file = top.sibling(change.node, change.kind);
                    return self.begin(file);
                }
            }
        }
        self.is_over = true;
        self.head.resize(END, 0);
        Ok(())
    }

    /// If this is a directory, what is in it comes next.
    fn enter(&mut self, file: &Location) -> Result<()> {
        if file.kind == Kind::Directory
            && let Files::Below(levels) = &mut self.files
        {
            if self.path.last() != Some(&b'/') {
                self.path.push(b'/');
            }
            levels.push(Level { names: names_in(file)?, directory: file.clone(), path: self.path.len() });
        }
        Ok(())
    }

    /// Writes the header of a file.
    fn begin(&mut self, file: Location) -> Result<()> {
        let attributes = file.attributes(file.node)?;
        let mut kind = match attributes.kind {
            Kind::File => EntryKind::File,
            Kind::Directory => EntryKind::Directory,
            Kind::Symlink => EntryKind::Symlink,
            Kind::CharDevice => EntryKind::CharDevice,
            Kind::BlockDevice => EntryKind::BlockDevice,
            Kind::Pipe => EntryKind::Pipe,
            // An archive cannot have it. Docker leaves it out, too.
            Kind::Socket => return Ok(()),
        };
        let mut target = Vec::new();
        if kind == EntryKind::Symlink {
            target.resize(PATH_MAX as usize, 0);
            let len = file.read_link(file.node, &mut target)?;
            target.truncate(len);
        }
        if attributes.links > 1 && kind != EntryKind::Directory {
            match self.first_names.entry((file.device(), file.node)) {
                Entry::Vacant(entry) => drop(entry.insert(self.path.as_slice().into())),
                Entry::Occupied(entry) => {
                    kind = EntryKind::HardLink;
                    target = entry.get().to_vec();
                }
            }
        }
        let mut xattrs = Vec::new();
        if kind == EntryKind::File {
            let mut value = [0; CAPABILITY_SIZE];
            if let Ok(len @ ..=CAPABILITY_SIZE) = file.read_extended(file.node, CAPABILITY, &mut value) {
                xattrs.push((CAPABILITY.to_vec(), value[..len].to_vec()));
            }
        }
        let size = if kind == EntryKind::File { attributes.size } else { 0 };
        let header = Header {
            kind,
            path: &self.path,
            link: &target,
            mode: attributes.permissions,
            owner: attributes.owner,
            group: attributes.group,
            modified: attributes.modified.div_euclid(1_000_000_000),
            size,
            device: device_parts(attributes.device),
            xattrs: &xattrs,
        };
        header.write(&mut self.head);
        self.data = (size > 0).then_some(Data { file, position: 0, size });
        Ok(())
    }

    /// Writes that there is nothing at this path any more.
    fn begin_deleted(&mut self) {
        let path = take(&mut self.path);
        let start = path.iter().rposition(|&byte| byte == b'/').map_or(0, |slash| slash + 1);
        let header = Header {
            kind: EntryKind::File,
            path: &[&path[..start], DELETED, &path[start..]].concat(),
            link: b"",
            mode: 0,
            owner: 0,
            group: 0,
            modified: 0,
            size: 0,
            device: (0, 0),
            xattrs: &[],
        };
        header.write(&mut self.head);
    }
}
