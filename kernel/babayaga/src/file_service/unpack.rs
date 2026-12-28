//! Unpacks a tar archive in a directory. The rules are those of Docker, as its version 29 shows
//! them. Also writes the contents of a single file.

use super::{now, remove_all};
use crate::abi::*;
use crate::file_system::{Changes, Kind, New, Node, Owner, Position, Rule, Time, device_number};
use crate::mounts::Location;
use crate::paths::{self, Found, LastLink};
use crate::process::HOST;
use crate::program::Input;
use crate::{Error, Result, followers, names};
use alloc::boxed::Box;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use wci_tar::{Entry, EntryKind, Scanner, Sink};

pub struct Unpack {
    scanner: Scanner,
    target: Target,
}

/// An entry created by a staged unpack, kept so rollback removes only what this unpack made.
struct Created {
    parent: Location,
    name: Vec<u8>,
    device: u64,
    node: Node,
    is_directory: bool,
    is_hard_link: bool,
}

/// Where the files go.
struct Target {
    top: Location,
    /// The path of `top`, for messages.
    path: Vec<u8>,
    keep_kind: bool,
    /// If true, every created entry is tracked and unmodified ones are removed on failure or drop.
    rollback: bool,
    created: Vec<Created>,
    created_nodes: BTreeSet<(u64, Node)>,
    /// `(size, modified, changed, links)` after this unpack's last write or attribute update.
    file_states: BTreeMap<(u64, Node), (u64, Time, Time, u32)>,
    /// The file whose contents come next.
    file: Option<NewFile>,
    /// Directories get their times in the end, because creating something in them changes those.
    directories: Vec<(Location, Time)>,
}

struct NewFile {
    file: Location,
    changes: Changes,
    path: Vec<u8>,
    position: u64,
    size: u64,
}

/// An error, and what it is about. If the text ends with a colon, the reason comes after it.
struct Failure(Error, String);

impl From<wci_tar::Error> for Failure {
    fn from(error: wci_tar::Error) -> Self {
        Failure(Error(EINVAL), format!("{error}"))
    }
}

impl Failure {
    /// Names the call that failed, as Go does.
    fn of(call: &str, path: &[u8]) -> impl FnOnce(Error) -> Failure {
        move |error| Failure(error, format!("{call} {}:", String::from_utf8_lossy(path)))
    }

    fn tell(self, problem: &mut String) -> Error {
        *problem = self.1;
        self.0
    }
}

impl Unpack {
    pub fn new(top: Location, path: &[u8], keep_kind: bool, rollback: bool) -> Self {
        let path = [b"/", &*clean(path).0].concat();
        let target = Target {
            top,
            path,
            keep_kind,
            rollback,
            created: Vec::new(),
            created_nodes: BTreeSet::new(),
            file_states: BTreeMap::new(),
            file: None,
            directories: Vec::new(),
        };
        Self { scanner: Scanner::new(), target }
    }

    pub fn take(&mut self, from: &[u8], problem: &mut String) -> Result<()> {
        let result = self.scanner.read(from, &mut self.target).map_err(|failure| failure.tell(problem));
        if result.is_err() {
            self.target.rollback();
        }
        result
    }

    pub fn finish(mut self, problem: &mut String) -> Result<()> {
        self.scanner.finish().map_err(|error| Failure::from(error).tell(problem))?;
        for (directory, time) in &self.target.directories {
            let changes = Changes { read: Some(*time), modified: Some(*time), ..Changes::default() };
            directory.set_attributes(&changes)?;
        }
        self.target.top.sync()?;
        self.target.rollback = false;
        Ok(())
    }
}

impl Drop for Unpack {
    fn drop(&mut self) {
        self.target.rollback();
    }
}

/// Resolves `.` and `..` in a path without looking at any files, as Go does. Returns it without a
/// slash at the beginning, and whether it leads out of where it begins.
fn clean(path: &[u8]) -> (Vec<u8>, bool) {
    let mut names = Vec::new();
    let mut leaves = false;
    for name in path.split(|&byte| byte == b'/') {
        match name {
            b"" | b"." => {}
            b".." => leaves |= names.pop().is_none(),
            name => names.push(name),
        }
    }
    (names.join(&b'/'), leaves && path[0] != b'/')
}

impl Target {
    /// The path of something in the archive, as seen from `top`. It must not lead out of there.
    fn inside(&self, path: &[u8]) -> core::result::Result<Vec<u8>, Failure> {
        match clean(path) {
            (path, false) => Ok(path),
            (path, true) if self.path == b"/" => Ok(path),
            _ => {
                let [path, top] = [path, &self.path].map(String::from_utf8_lossy);
                Err(Failure(Error(EINVAL), format!("{path:?} is outside of {top:?}")))
            }
        }
    }

    /// The full path, for messages.
    fn full(&self, path: &[u8]) -> Vec<u8> {
        let top = self.path.strip_suffix(b"/").unwrap_or(&self.path);
        [top, b"/", path].concat()
    }

    /// Finds the place of a file, and creates the directories above it that are missing.
    fn place(&mut self, path: &[u8]) -> Result<Found> {
        match paths::walk(&HOST, &self.top, path, LastLink::Name) {
            Err(Error(ENOENT)) => {}
            found => return found,
        }
        if !self.rollback {
            names::create_above(&self.top, path, names::Above::OfRoot, now())?;
            return paths::walk(&HOST, &self.top, path, LastLink::Name);
        }
        if let Some(slash) = path.iter().rposition(|&byte| byte == b'/') {
            let mut directory = self.top.clone();
            let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
            for part in path[..slash].split(|&byte| byte == b'/').filter(|part| !part.is_empty()) {
                directory = match directory.child(part) {
                    Ok(child) if child.kind == Kind::Directory => child,
                    Ok(_) => return Err(Error(ENOTDIR)),
                    Err(Error(ENOENT)) => {
                        directory.check_writable()?;
                        let node = directory.create(directory.node, part, New::Directory, owner, now())?;
                        let child = directory.sibling(node, Kind::Directory);
                        self.note_created(&directory, part, &child, true, false);
                        child
                    }
                    Err(error) => return Err(error),
                };
            }
        }
        paths::walk(&HOST, &self.top, path, LastLink::Name)
    }

    fn note_created(
        &mut self,
        parent: &Location,
        name: &[u8],
        child: &Location,
        is_directory: bool,
        is_hard_link: bool,
    ) {
        if !self.rollback {
            return;
        }
        let key = (child.device(), child.node);
        self.created.push(Created {
            parent: parent.clone(),
            name: name.to_vec(),
            device: key.0,
            node: key.1,
            is_directory,
            is_hard_link,
        });
        self.created_nodes.insert(key);
    }

    fn note_file_state(&mut self, file: &Location) {
        if !self.rollback {
            return;
        }
        if let Ok(attrs) = file.attributes(file.node) {
            self.file_states
                .insert((file.device(), file.node), (attrs.size, attrs.modified, attrs.changed, attrs.links));
        }
    }

    /// Removes only entries this unpack created and nobody else replaced or modified.
    /// Directories are removed only when empty, so anything moved into them by another writer stays.
    fn rollback(&mut self) {
        if !self.rollback {
            return;
        }
        self.rollback = false;
        self.file = None;
        self.directories.clear();
        for entry in self.created.drain(..).rev() {
            let Ok(child) = entry.parent.child(&entry.name) else { continue };
            if (child.device(), child.node) != (entry.device, entry.node) {
                continue;
            }
            if entry.is_directory {
                drop(child);
                let _ = entry.parent.remove(entry.parent.node, &entry.name, true, now());
                continue;
            }
            if let Some(&(size, modified, changed, links)) = self.file_states.get(&(entry.device, entry.node))
            {
                let Ok(attrs) = child.attributes(child.node) else { continue };
                if (attrs.size, attrs.modified, attrs.changed, attrs.links)
                    != (size, modified, changed, links)
                {
                    continue;
                }
            }
            drop(child);
            let at = now();
            if entry.parent.remove(entry.parent.node, &entry.name, false, at).is_ok()
                && entry.is_hard_link
                && let Some(state) = self.file_states.get_mut(&(entry.device, entry.node))
            {
                state.2 = at;
                state.3 = state.3.saturating_sub(1);
            }
        }
        let _ = self.top.sync();
    }

    /// Fails if a directory and something else would replace each other, but must not.
    fn check_kind(
        &self,
        path: &[u8],
        old: &Location,
        is_directory: bool,
    ) -> core::result::Result<(), Failure> {
        let was_directory = old.kind == Kind::Directory;
        if !self.keep_kind || was_directory == is_directory {
            return Ok(());
        }
        let name = |is_directory| if is_directory { "directory" } else { "non-directory" };
        let (old, new) = (name(was_directory), name(is_directory));
        let [path, top] = [path, &self.path].map(String::from_utf8_lossy);
        Err(Failure(Error(EEXIST), format!("cannot overwrite {old} {path:?} with {new} {top:?}")))
    }

    /// Creates what an entry describes, or the beginning of it.
    fn create(&mut self, found: &Found, entry: &Entry, path: &[u8], old: Option<Location>) -> Result<()> {
        let is_directory = entry.kind == EntryKind::Directory;
        let directory = &found.directory;
        if self.rollback
            && let Some(old) = &old
            && !(is_directory
                && old.kind == Kind::Directory
                && self.created_nodes.contains(&(old.device(), old.node)))
        {
            return Err(Error(EEXIST));
        }
        // Two directories become one. Everything else goes away first.
        let old = match old {
            Some(old) if is_directory && old.kind == Kind::Directory => {
                old.check_writable()?;
                Some(old)
            }
            Some(old) => {
                remove_all(directory, found.name(), old)?;
                None
            }
            None => None,
        };
        directory.check_writable()?;
        let owner = Owner { permissions: entry.mode & 0o7777, owner: entry.owner, group: entry.group };
        let device = device_number(entry.device.0, entry.device.1);
        let new = match entry.kind {
            EntryKind::HardLink => return self.link(found, entry, owner),
            EntryKind::File => New::File,
            EntryKind::Directory => New::Directory,
            EntryKind::Symlink => New::Symlink(&entry.link),
            EntryKind::CharDevice => New::CharDevice(device),
            EntryKind::BlockDevice => New::BlockDevice(device),
            EntryKind::Pipe => New::Pipe,
        };
        let file = match old {
            Some(old) => old,
            None => {
                let owner = match new {
                    New::Symlink(_) => Owner { permissions: 0o777, ..owner },
                    _ => owner,
                };
                let node = directory.create(directory.node, found.name(), new, owner, now())?;
                let file = directory.sibling(node, new.kind());
                self.note_created(directory, found.name(), &file, is_directory, false);
                if !is_directory {
                    self.note_file_state(&file);
                }
                file
            }
        };
        let mut changes = describe(owner, entry);
        if file.kind == Kind::Symlink {
            changes.permissions = None;
        }
        if entry.kind == EntryKind::File && entry.size > 0 {
            for (name, value) in &entry.xattrs {
                set_extended(&file, name, value)?;
            }
            self.note_file_state(&file);
            self.file = Some(NewFile { file, changes, path: path.into(), position: 0, size: entry.size });
            return Ok(());
        }
        file.set_attributes(&changes)?;
        for (name, value) in &entry.xattrs {
            set_extended(&file, name, value)?;
        }
        if !is_directory {
            self.note_file_state(&file);
        }
        if is_directory {
            self.directories.push((file, time_of(entry)));
        }
        Ok(())
    }

    /// Gives a file that is there already one more name.
    fn link(&mut self, found: &Found, entry: &Entry, owner: Owner) -> Result<()> {
        let directory = &found.directory;
        let (path, leaves) = clean(&entry.link);
        if leaves && self.path != b"/" {
            return Err(Error(EXDEV));
        }
        let file = paths::walk(&HOST, &self.top, &path, LastLink::Name)?.file.ok_or(Error(ENOENT))?;
        if !file.is_same_mount(directory) {
            return Err(Error(EXDEV));
        }
        if file.kind == Kind::Directory {
            return Err(Error(EPERM));
        }
        if self.rollback && !self.created_nodes.contains(&(file.device(), file.node)) {
            return Err(Error(EPERM));
        }
        file.link(file.node, directory.node, found.name(), now())?;
        self.note_created(directory, found.name(), &file, false, true);
        // Docker sets the attributes once more, those of the link this time.
        let mut changes = describe(owner, entry);
        if file.kind == Kind::Symlink {
            changes = Changes { owner: changes.owner, group: changes.group, ..Changes::default() };
        }
        let result = file.set_attributes(&changes);
        self.note_file_state(&file);
        result
    }
}

/// Docker does the same with times before 1970.
fn time_of(entry: &Entry) -> Time {
    entry.modified.max(0)
}

fn describe(owner: Owner, entry: &Entry) -> Changes {
    Changes {
        permissions: Some(owner.permissions),
        owner: Some(owner.owner),
        group: Some(owner.group),
        size: None,
        read: Some(time_of(entry)),
        modified: Some(time_of(entry)),
        changed: Some(now()),
    }
}

/// Not every file system has them, and Docker goes on then.
fn set_extended(file: &Location, name: &[u8], value: &[u8]) -> Result<()> {
    match file.change_extended(file.node, name, Some(value), Rule::Always, now()) {
        Err(Error(EOPNOTSUPP | EPERM)) => Ok(()),
        result => result,
    }
}

/// Writes all of it. Returns where it ends.
fn write(file: &Location, mut position: u64, from: &[u8]) -> Result<u64> {
    let mut from = Input::from_kernel(from);
    while from.left() > 0 {
        position = file.write(Position::At(position), &mut from, now())?;
    }
    Ok(position)
}

impl Sink<Failure> for Target {
    fn entry(&mut self, entry: Entry) -> core::result::Result<(), Failure> {
        let path = self.inside(&entry.path)?;
        if path.is_empty() {
            return Ok(()); // The directory itself. Docker leaves it as it is.
        }
        let full = self.full(&path);
        let call = match entry.kind {
            EntryKind::File => "open",
            EntryKind::Directory => "mkdir",
            EntryKind::Symlink => "symlink",
            EntryKind::HardLink => "link",
            EntryKind::CharDevice | EntryKind::BlockDevice | EntryKind::Pipe => "mknod",
        };
        let found = self.place(&path).map_err(Failure::of(call, &full))?;
        let old = found.file.clone();
        if let Some(old) = &old {
            self.check_kind(&full, old, entry.kind == EntryKind::Directory)?;
        }
        self.create(&found, &entry, &full, old).map_err(Failure::of(call, &full))
    }

    fn data(&mut self, data: &[u8]) -> core::result::Result<(), Failure> {
        let Some(new) = self.file.as_mut() else { return Ok(()) };
        let written = write(&new.file, new.position, data);
        let file = new.file.clone();
        match written {
            Ok(position) => new.position = position,
            Err(error) => {
                let path = new.path.clone();
                self.note_file_state(&file);
                return Err(Failure::of("write", &path)(error));
            }
        }
        if new.position == new.size {
            let changes = new.changes;
            let path = new.path.clone();
            let set = file.set_attributes(&changes);
            self.note_file_state(&file);
            set.map_err(Failure::of("chmod", &path))?;
            self.file = None;
        } else {
            self.note_file_state(&file);
        }
        Ok(())
    }
}

/// Keep small saves in memory. Larger ones go to a private file in whole blocks, even when
/// the stream arrives in small or uneven pieces.
const PIECE: usize = 256 << 10;

pub struct Replace {
    path: Box<[u8]>,
    file: Option<Location>,
    directory: Location,
    name: Box<[u8]>,
    owner: Owner,
    collected: Vec<u8>,
    staged: Option<Location>,
    position: u64,
}

impl Replace {
    pub fn new(path: &[u8], found: Found, owner: Owner) -> Result<Self> {
        let name = found.name().into();
        match &found.file {
            Some(file) => match file.kind {
                Kind::File => file.check_writable()?,
                Kind::Directory => return Err(Error(EISDIR)),
                _ => return Err(Error(EINVAL)),
            },
            None if found.wants_directory => return Err(Error(EISDIR)),
            None => found.directory.check_writable()?,
        }
        Ok(Self {
            path: path.into(),
            file: found.file,
            directory: found.directory,
            name,
            owner,
            collected: Vec::new(),
            staged: None,
            position: 0,
        })
    }

    fn stage_piece(&mut self) -> Result<Location> {
        let staged = match self.staged.take() {
            Some(staged) => staged,
            None => {
                // A file mounted by itself can be on another file system than its parent.
                let here = self.file.as_ref().unwrap_or(&self.directory);
                let node = here.stage(self.owner, now())?;
                here.sibling(node, Kind::File)
            }
        };
        self.position = write(&staged, self.position, &self.collected)?;
        self.collected.clear();
        Ok(staged)
    }

    pub fn take(&mut self, mut from: &[u8]) -> Result<()> {
        while !from.is_empty() {
            if self.collected.len() == PIECE {
                self.staged = Some(self.stage_piece()?);
            }
            let count = from.len().min(PIECE - self.collected.len());
            self.collected.try_reserve(count).map_err(|_| Error(ENOMEM))?;
            self.collected.extend_from_slice(&from[..count]);
            from = &from[count..];
        }
        Ok(())
    }

    // A program may have renamed a file or a parent while we waited for the stream or
    // the disk. The old file can still be open and even have other names.
    fn check_path(&self, root: &Location, file: Option<&Location>) -> Result<()> {
        let found = paths::walk(&HOST, root, &self.path, LastLink::Follow)?;
        if !self.directory.is_same_place(&found.directory) || self.name.as_ref() != found.name() {
            return Err(Error(ESTALE));
        }
        match (file, found.file) {
            (Some(old), Some(current)) if old.is_same_place(&current) => Ok(()),
            (None, None) if !found.wants_directory => Ok(()),
            (None, Some(_)) => Err(Error(EEXIST)),
            _ => Err(Error(ESTALE)),
        }
    }

    /// When this returns, the file is safe, also if the PC loses its power.
    pub fn finish(mut self, root: &Location) -> Result<()> {
        let file = if self.staged.is_none()
            && let Some(file) = self.file.take()
        {
            self.check_path(root, Some(&file))?;
            file.replace(&self.collected, now())?;
            file
        } else {
            let staged = self.stage_piece()?;
            staged.sync()?;
            self.check_path(root, self.file.as_ref())?;
            if let Some(file) = self.file.take() {
                file.replace_from(file.node, staged.node, now())?;
                file
            } else {
                staged.link(staged.node, self.directory.node, &self.name, now())?;
                staged
            }
        };
        followers::note_write(&self.directory, file.node, &self.name);
        file.sync()?;
        self.check_path(root, Some(&file))
    }
}
