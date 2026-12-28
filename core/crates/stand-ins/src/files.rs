//! The files of containers, and the layers of images that have some. Everything is in memory.

use futures::stream::{self, StreamExt};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_core::host::{
    Bytes, ChangeKind, FileChange, FileInfo, FolderEntry, MoveFile, Owner, RuntimeError,
};
use wci_core::tar::{self, Entry, Kind, Reader};

/// The layers of images, for the runtime. The stand-ins for the runtime and for the images share
/// one of these, because a container has the files of its image.
#[derive(Clone, Default)]
pub struct Shelf(Rc<RefCell<BTreeMap<String, Layers>>>);

/// Archives, the lowest one first.
pub(crate) type Layers = Vec<Rc<Vec<u8>>>;

impl Shelf {
    pub(crate) fn put(&self, image: &str, layers: Layers) {
        self.0.borrow_mut().insert(image.into(), layers);
    }

    /// The files of a container that nobody has changed yet.
    pub(crate) async fn files_of(&self, image: &str) -> Result<Files, String> {
        let layers = self.0.borrow().get(image).cloned().unwrap_or_default();
        let mut files = Files::basic();
        for layer in layers {
            files.apply_layer(&layer).await?;
        }
        Ok(files)
    }
}

/// A file with its contents. The path in `entry` is empty, because [`Files`] knows it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct File {
    entry: Entry,
    data: Rc<Vec<u8>>,
}

/// All files by their absolute paths, without a slash at the end. The root has an empty path.
#[derive(Clone, Default)]
pub(crate) struct Files(BTreeMap<String, File>);

const GONE: &str = ".wh.";
const OPAQUE: &str = ".wh..wh..opq";
/// The largest file that anybody can put into a container here.
const LARGEST: u64 = 1 << 30;

impl Files {
    /// An empty folder.
    pub fn empty() -> Self {
        let mut files = Files::default();
        files.add("", Entry { kind: Kind::Folder, mode: 0o755, ..Entry::default() }, Vec::new());
        files
    }

    /// What every container has, without any image.
    fn basic() -> Self {
        let mut files = Files::empty();
        for folder in ["bin", "etc", "root", "tmp", "work"] {
            let mode = if folder == "tmp" { 0o1777 } else { 0o755 };
            let entry = Entry { kind: Kind::Folder, mode, ..Entry::default() };
            files.add(&format!("/{folder}"), entry, Vec::new());
        }
        let program = Entry { mode: 0o755, ..Entry::default() };
        files.add("/bin/busybox", program, b"this is not a program".to_vec());
        for name in ["sh", "ls"] {
            let target = "/bin/busybox".into();
            let link = Entry { kind: Kind::Link, mode: 0o777, target, ..Entry::default() };
            files.add(&format!("/bin/{name}"), link, Vec::new());
        }
        for (path, text) in [
            ("/etc/passwd", "root:x:0:0:root:/root:/bin/sh\napp:x:1000:1001::/home:/bin/sh\n"),
            ("/etc/group", "root:x:0:root\nweb:x:33:app\n"),
            ("/etc/motd", "Welcome!\n"),
        ] {
            let entry = Entry { mode: 0o644, ..Entry::default() };
            files.add(path, entry, text.into());
        }
        files
    }

    fn add(&mut self, path: &str, mut entry: Entry, data: Vec<u8>) {
        entry.path.clear();
        entry.size = data.len() as u64;
        self.0.insert(path.into(), File { entry, data: Rc::new(data) });
    }

    // --- For the programs

    /// Follows links, also one at the end.
    pub fn read(&self, path: &str) -> Option<Rc<Vec<u8>>> {
        Some(self.0.get(&self.resolve(path, true))?.data.clone())
    }

    pub fn has(&self, path: &str) -> bool {
        self.0.contains_key(&self.resolve(path, true))
    }

    /// Replaces the contents, or creates the file and the folders above it.
    pub fn write(&mut self, path: &str, data: Vec<u8>, modified: i64) {
        let path = self.resolve(path, true);
        self.make_folders(&path, modified);
        let old = self.0.get(&path).map(|file| file.entry.clone());
        let entry = old.unwrap_or(Entry { mode: 0o644, ..Entry::default() });
        self.add(&path, Entry { modified, ..entry }, data);
    }

    pub fn touch(&mut self, path: &str, modified: i64) {
        let data = self.read(path).map(|data| data.to_vec()).unwrap_or_default();
        self.write(path, data, modified);
    }

    pub fn make_folders(&mut self, path: &str, modified: i64) {
        for (at, _) in path.match_indices('/') {
            if !self.0.contains_key(&path[..at]) {
                let entry = Entry { kind: Kind::Folder, mode: 0o755, modified, ..Entry::default() };
                self.add(&path[..at], entry, Vec::new());
            }
        }
    }

    /// Gives a new volume what an image has at this path.
    pub fn fill(&mut self, image: &Files, folder: &str) {
        if self.0.len() > 1 {
            return;
        }
        for (path, file) in &image.0 {
            let inside = path.strip_prefix(folder);
            if let Some(path) = inside.filter(|rest| rest.is_empty() || rest.starts_with('/')) {
                self.0.insert(path.into(), file.clone());
            }
        }
    }

    /// Removes a file, or a folder with everything in it.
    pub fn remove(&mut self, path: &str) {
        let path = self.resolve(path, false);
        let below = format!("{path}/");
        self.0.retain(|other, _| *other != path && !other.starts_with(&below));
    }

    /// The names in a folder.
    pub fn list(&self, path: &str) -> Vec<String> {
        let below = format!("{}/", self.resolve(path, true));
        let names = self.0.keys().filter_map(|path| path.strip_prefix(&below));
        names.filter(|name| !name.contains('/')).map(str::to_owned).collect()
    }

    /// Where a path leads, through all links. `follows` is about one at the end.
    pub(crate) fn resolve(&self, path: &str, follows: bool) -> String {
        let follows = follows || path.ends_with('/') || path.ends_with("/.");
        let mut done = String::new();
        let mut rest: Vec<String> = path.split('/').rev().map(str::to_owned).collect();
        let mut links = 0;
        while let Some(part) = rest.pop() {
            match part.as_str() {
                "" | "." => {}
                ".." => done.truncate(done.rfind('/').unwrap_or(0)),
                part => {
                    let next = format!("{done}/{part}");
                    let is_last = rest.iter().all(|part| part.is_empty() || part == ".");
                    match self.0.get(&next).map(|file| &file.entry) {
                        Some(entry)
                            if entry.kind == Kind::Link && (!is_last || follows) && links < 40 =>
                        {
                            links += 1;
                            if entry.target.starts_with('/') {
                                done.clear();
                            }
                            rest.extend(entry.target.split('/').rev().map(str::to_owned));
                        }
                        _ => done = next,
                    }
                }
            }
        }
        done
    }

    // --- For the engine

    pub fn stat(&self, path: &str) -> Option<FileInfo> {
        Some(self.0.get(&self.resolve(path, false))?.info())
    }

    /// Whether a part of the path before the last one is a file.
    pub fn leads_through_file(&self, path: &str) -> bool {
        let is_file = |part: &str| {
            self.0.get(&self.resolve(part, true)).is_some_and(|file| file.entry.kind == Kind::File)
        };
        path.match_indices('/').skip(1).any(|(end, _)| is_file(&path[..end]))
    }

    pub fn list_infos(&self, path: &str) -> Result<Vec<FolderEntry>, RuntimeError> {
        let folder = self.resolve(path, false);
        match self.0.get(&folder).map(|file| file.entry.kind) {
            None => return Err(RuntimeError::NotFound(format!("{path}: no such file"))),
            Some(Kind::Folder) => {}
            Some(_) => return Err(RuntimeError::NotDirectory(format!("{path}: not a directory"))),
        }
        let entries = self.list(&folder).into_iter().map(|name| {
            let path = format!("{folder}/{name}");
            let info = self.0[&path].info();
            let target = self.0.get(&self.resolve(&path, true));
            let target_mode = info.target.as_ref().and(target).map(|file| file.info().mode);
            FolderEntry { name, info, target_mode }
        });
        Ok(entries.collect())
    }

    /// A file, or a folder with everything in it. See `Runtime::read_files`.
    pub fn archive(&self, path: &str, name: &str) -> Option<Vec<u8>> {
        let path = self.resolve(path, false);
        let mut archive = Vec::new();
        self.0.get(&path)?;
        let below = format!("{path}/");
        for (other, file) in self.0.range(path.clone()..) {
            let name = match other.strip_prefix(&below) {
                Some(rest) if name.is_empty() => rest.to_owned(),
                Some(rest) => format!("{}/{rest}", name.trim_end_matches('/')),
                None if *other != path || name.is_empty() => continue,
                None => name.to_owned(),
            };
            file.write_to(&mut archive, name);
        }
        archive.extend(tar::END);
        Some(archive)
    }

    /// See `Runtime::write_files`.
    pub async fn unpack(
        &mut self,
        path: &str,
        archive: Bytes,
        keep_kind: bool,
        rollback: bool,
    ) -> Result<(), RuntimeError> {
        let folder = self.resolve(path, true);
        match self.0.get(&folder).map(|file| file.entry.kind) {
            None => return Err(RuntimeError::NotFound(format!("{path}: no such file"))),
            Some(Kind::Folder) => {}
            Some(_) => return Err(RuntimeError::NotDirectory(format!("{path}: not a directory"))),
        }
        let mut created = std::collections::BTreeSet::new();
        let mut reader = Reader::new(archive);
        while let Some(entry) = reader.next().await.map_err(RuntimeError::Failed)? {
            let path = self.resolve(&format!("{folder}/{}", entry.path), false);
            let data = reader.all(LARGEST).await.map_err(RuntimeError::Failed)?;
            let old = self.0.get(&path).map(|file| file.entry.kind == Kind::Folder);
            let is_folder = entry.kind == Kind::Folder;
            if rollback
                && old.is_some()
                && !(old == Some(true) && is_folder && created.contains(&path))
            {
                return Err(RuntimeError::Taken(format!("{path}: already exists")));
            }
            if keep_kind && old.is_some_and(|was_folder| was_folder != is_folder) {
                let what = if is_folder { "a file with a folder" } else { "a folder with a file" };
                return Err(RuntimeError::NotDirectory(format!("cannot overwrite {what}: {path}")));
            }
            if old == Some(true) && !is_folder {
                self.remove(&path);
            }
            self.make_folders(&path, entry.modified);
            self.unpack_one(&folder, &path, entry, data);
            if rollback {
                created.insert(path);
            }
        }
        Ok(())
    }

    fn unpack_one(&mut self, folder: &str, path: &str, entry: Entry, data: Vec<u8>) {
        if entry.kind == Kind::HardLink {
            let target = self.resolve(&format!("{folder}/{}", entry.target), false);
            if let Some(file) = self.0.get(&target).cloned() {
                self.0.insert(path.into(), file);
            }
            return;
        }
        self.add(path, entry, data);
    }

    /// See `Runtime::write_file`.
    pub fn replace(
        &mut self,
        path: &str,
        data: Vec<u8>,
        owner: Owner,
        modified: i64,
    ) -> Result<(), RuntimeError> {
        let path = self.resolve(path, false);
        self.check_folder_of(&path)?;
        let old = self.0.get(&path).map(|file| file.entry.clone());
        if old.as_ref().is_some_and(|entry| entry.kind == Kind::Folder) {
            return Err(RuntimeError::NotDirectory(format!("{path}: is a directory")));
        }
        let Owner { uid, gid } = owner;
        let entry = old.unwrap_or(Entry { mode: 0o644, uid, gid, ..Entry::default() });
        self.add(&path, Entry { modified, ..entry }, data);
        Ok(())
    }

    /// See `Runtime::move_file`.
    pub fn rename(&mut self, path: &str, to: &str, how: MoveFile) -> Result<(), RuntimeError> {
        let (from, to) = (self.resolve(path, false), self.resolve(to, false));
        let is_folder = |file: &File| file.entry.kind == Kind::Folder;
        let moves_folder = (self.0.get(&from).map(is_folder))
            .ok_or_else(|| RuntimeError::NotFound(format!("{path}: no such file")))?;
        self.check_folder_of(&to)?;
        if how == MoveFile::Refuse && self.0.contains_key(&to) {
            return Err(RuntimeError::Taken(format!("{to}: already exists")));
        }
        if how == MoveFile::Exchange && !self.0.contains_key(&to) {
            return Err(RuntimeError::NotFound(format!("{to}: no such file")));
        }
        if how == MoveFile::Replace
            && self.0.get(&to).is_some_and(|file| is_folder(file) != moves_folder)
        {
            return Err(RuntimeError::NotDirectory(format!("{to}: something else is there")));
        }
        if from == to {
            return Ok(());
        }
        if how == MoveFile::Replace && moves_folder && !self.list(&to).is_empty() {
            return Err(RuntimeError::NotDirectory(format!("{to}: directory not empty")));
        }
        let below = format!("{from}/");
        let old = format!("{to}/");
        for (path, file) in std::mem::take(&mut self.0) {
            let new = if path == from || path.starts_with(&below) {
                format!("{to}{}", &path[from.len()..])
            } else if path == to || path.starts_with(&old) {
                if how != MoveFile::Exchange {
                    continue;
                }
                format!("{from}{}", &path[to.len()..])
            } else {
                path
            };
            self.0.insert(new, file);
        }
        Ok(())
    }

    fn check_folder_of(&self, path: &str) -> Result<(), RuntimeError> {
        let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
        match self.0.get(folder).map(|file| file.entry.kind) {
            Some(Kind::Folder) => Ok(()),
            Some(_) => Err(RuntimeError::NotDirectory(format!("{folder}: not a directory"))),
            None => Err(RuntimeError::NotFound(format!("{folder}: no such file"))),
        }
    }

    /// Puts a layer of an image on top.
    async fn apply_layer(&mut self, layer: &[u8]) -> Result<(), String> {
        let mut reader = Reader::new(stream::iter([Ok(layer.to_vec())]).boxed_local());
        while let Some(entry) = reader.next().await? {
            let path = self.resolve(&format!("/{}", entry.path), false);
            let (folder, name) = path.rsplit_once('/').unwrap_or_default();
            if name == OPAQUE {
                let below = format!("{folder}/");
                self.0.retain(|other, _| !other.starts_with(&below));
            } else if let Some(name) = name.strip_prefix(GONE) {
                self.remove(&format!("{folder}/{name}"));
            } else {
                let data = reader.all(LARGEST).await?;
                self.make_folders(&path, entry.modified);
                self.unpack_one("", &path, entry, data);
            }
        }
        Ok(())
    }

    /// What is different from the image. As in Docker, a folder has changed if something in it has.
    pub fn changes(&self, image: &Files) -> Vec<FileChange> {
        let mut changes = BTreeMap::new();
        for (path, file) in &self.0 {
            match image.0.get(path) {
                None => drop(changes.insert(path.clone(), ChangeKind::Added)),
                Some(old) if old != file => {
                    changes.insert(path.clone(), ChangeKind::Changed);
                }
                Some(_) => {}
            }
        }
        for path in image.0.keys().filter(|path| !self.0.contains_key(*path)) {
            // Only the folder itself.
            let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
            if self.0.contains_key(folder) {
                changes.insert(path.clone(), ChangeKind::Deleted);
            }
        }
        for path in changes.keys().cloned().collect::<Vec<_>>() {
            for (at, _) in path.match_indices('/').skip(1) {
                changes.entry(path[..at].into()).or_insert(ChangeKind::Changed);
            }
        }
        let changes = changes.into_iter().filter(|(path, _)| !path.is_empty());
        changes.map(|(path, kind)| FileChange { kind, path }).collect()
    }

    /// The changes as a layer of an image.
    pub fn layer(&self, image: &Files) -> Vec<u8> {
        let mut archive = Vec::new();
        for FileChange { kind, path } in self.changes(image) {
            let name = path.trim_start_matches('/').to_owned();
            if kind == ChangeKind::Deleted {
                let (folder, name) = name.rsplit_once('/').unwrap_or(("", &name));
                let slash = if folder.is_empty() { "" } else { "/" };
                let path = format!("{folder}{slash}{GONE}{name}");
                archive.extend(tar::header(&Entry { path, ..Entry::default() }));
            } else {
                self.0[&path].write_to(&mut archive, name);
            }
        }
        archive.extend(tar::END);
        archive
    }

    /// How many bytes the changes need.
    pub fn size(&self, image: &Files) -> u64 {
        let changes = self.changes(image);
        let files = changes.iter().filter_map(|change| self.0.get(&change.path));
        files.map(|file| file.entry.size).sum()
    }
}

impl File {
    fn info(&self) -> FileInfo {
        let entry = &self.entry;
        let kind = match entry.kind {
            Kind::File | Kind::HardLink => 0o100_000,
            Kind::Link => 0o120_000,
            Kind::CharacterDevice => 0o020_000,
            Kind::BlockDevice => 0o060_000,
            Kind::Folder => 0o040_000,
            Kind::Pipe => 0o010_000,
        };
        FileInfo {
            mode: kind | entry.mode,
            uid: entry.uid,
            gid: entry.gid,
            size: if entry.kind == Kind::Folder { 4096 } else { entry.size },
            modified: entry.modified / 1_000_000,
            ino: None,
            target: (entry.kind == Kind::Link).then(|| entry.target.clone()),
        }
    }

    fn write_to(&self, archive: &mut Vec<u8>, mut path: String) {
        if self.entry.kind == Kind::Folder && !path.ends_with('/') {
            path.push('/');
        }
        archive.extend(tar::header(&Entry { path, ..self.entry.clone() }));
        archive.extend(self.data.iter());
        archive.extend(tar::fill_up(self.entry.size));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;

    fn show(changes: Vec<FileChange>) -> String {
        let line = |change: FileChange| format!("{:?} {}", change.kind, change.path);
        changes.into_iter().map(line).collect::<Vec<_>>().join(", ")
    }

    #[test]
    fn follows_links() {
        let mut files = Files::basic();
        assert_eq!(files.resolve("/bin/sh", true), "/bin/busybox");
        assert_eq!(files.resolve("/bin/sh", false), "/bin/sh");
        assert_eq!(files.resolve("/etc/../bin/./sh/", false), "/bin/busybox");
        assert_eq!(files.resolve("/", true), "");
        assert_eq!(files.list("/bin"), ["busybox", "ls", "sh"]);
        files.touch("/a/b/c", 5);
        assert_eq!(files.stat("/a/b").unwrap().mode, 0o040_755);
        files.remove("/a");
        assert!(!files.has("/a/b/c"));
    }

    #[test]
    fn a_layer_makes_the_same_changes_again() {
        let image = Files::basic();
        let mut files = image.clone();
        files.write("/work/new/file", b"hello".to_vec(), 7);
        files.write("/etc/motd", b"bye".to_vec(), 7);
        files.remove("/bin/ls");
        assert_eq!(
            show(files.changes(&image)),
            "Changed /bin, Deleted /bin/ls, Changed /etc, Changed /etc/motd, Changed /work, Added /work/new, Added /work/new/file"
        );
        assert_eq!(files.size(&image), 8);
        let mut other = Files::basic();
        block_on(other.apply_layer(&files.layer(&image))).unwrap();
        assert_eq!(show(other.changes(&files)), "");
    }

    #[test]
    fn copies_files_out_and_in() {
        let mut files = Files::basic();
        let archive = files.archive("/etc", "copy").unwrap();
        let archive = || stream::iter([Ok(archive.clone())]).boxed_local();
        block_on(files.unpack("/tmp", archive(), false, false)).unwrap();
        assert_eq!(files.list("/tmp/copy"), ["group", "motd", "passwd"]);
        assert_eq!(files.read("/tmp/copy/motd").unwrap().as_slice(), b"Welcome!\n");
        files.remove("/tmp/copy");
        files.touch("/tmp/copy", 0);
        let error = block_on(files.unpack("/tmp", archive(), true, false)).unwrap_err();
        assert!(matches!(error, RuntimeError::NotDirectory(_)), "{error:?}");
        assert!(files.archive("/nothing", "x").is_none());
    }
}
