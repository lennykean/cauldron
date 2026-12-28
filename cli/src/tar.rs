//! Archives in the format of `tar`, which is how files get into containers and out of them.

use crate::engine::describe;
use crate::failure::{Failure, Result};
use std::collections::HashMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

const BLOCK: usize = 512;

const FILE: u8 = b'0';
const HARD_LINK: u8 = b'1';
const LINK: u8 = b'2';
const FOLDER: u8 = b'5';

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    /// A letter as in the archive.
    pub kind: u8,
    pub mode: u32,
    pub user: u32,
    pub group: u32,
    pub size: u64,
    /// In seconds since 1970.
    pub time: i64,
    /// Where a link leads.
    pub target: String,
}

impl Entry {
    fn header(&self) -> Vec<u8> {
        let mut out = Vec::new();
        // What does not fit into the old fields goes into a list in front of the entry.
        let mut more = String::new();
        if self.name.len() > 100 {
            more += &record("path", &self.name);
        }
        if self.target.len() > 100 {
            more += &record("linkpath", &self.target);
        }
        if self.size > 0o777_7777_7777 {
            more += &record("size", &self.size.to_string());
        }
        for (name, value) in [("uid", self.user), ("gid", self.group)] {
            if value > 0o777_7777 {
                more += &record(name, &value.to_string());
            }
        }
        if !more.is_empty() {
            let entry = Entry {
                name: "PaxHeaders.0/entry".into(),
                kind: b'x',
                mode: 0o644,
                ..Entry::default()
            };
            out.extend(entry.block(more.len() as u64));
            out.extend(more.as_bytes());
            out.resize(out.len().next_multiple_of(BLOCK), 0);
        }
        out.extend(self.block(self.size));
        out
    }

    fn block(&self, size: u64) -> [u8; BLOCK] {
        let mut block = [0; BLOCK];
        let mut put = |at: usize, length: usize, text: &[u8]| {
            let count = text.len().min(length);
            block[at..at + count].copy_from_slice(&text[..count]);
        };
        let octal = |value: u64, digits: usize| {
            let largest = (1u64 << (3 * digits)) - 1;
            format!("{:0digits$o}", value.min(largest)).into_bytes()
        };
        put(0, 100, self.name.as_bytes());
        put(100, 8, &octal(self.mode.into(), 7));
        put(108, 8, &octal(self.user.into(), 7));
        put(116, 8, &octal(self.group.into(), 7));
        put(124, 12, &octal(size, 11));
        put(136, 12, &octal(self.time.max(0) as u64, 11));
        put(148, 8, b"        ");
        put(156, 1, &[self.kind]);
        put(157, 100, self.target.as_bytes());
        put(257, 8, b"ustar\x0000");
        let sum: u64 = block.iter().map(|byte| u64::from(*byte)).sum();
        block[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        block
    }
}

/// `LENGTH NAME=VALUE`, where the length counts its own digits, too.
fn record(name: &str, value: &str) -> String {
    let rest = name.len() + value.len() + 3;
    let mut length = rest + rest.to_string().len();
    if rest + length.to_string().len() != length {
        length = rest + length.to_string().len();
    }
    format!("{length} {name}={value}\n")
}

/// Reads an archive.
pub struct Reader<R> {
    source: R,
    /// What is left of the entry, and how much is after it up to the next block.
    left: u64,
    padding: u64,
}

impl<R: Read> Reader<R> {
    pub fn new(source: R) -> Reader<R> {
        Reader { source, left: 0, padding: 0 }
    }

    pub fn next(&mut self) -> io::Result<Option<Entry>> {
        let mut more: HashMap<String, String> = HashMap::new();
        loop {
            let rest = self.left + self.padding;
            io::copy(&mut (&mut self.source).take(rest), &mut io::sink())?;
            (self.left, self.padding) = (0, 0);
            let mut block = [0; BLOCK];
            match self.source.read_exact(&mut block) {
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
                result => result?,
            }
            if block.iter().all(|byte| *byte == 0) {
                // The end has two of these, and nobody misses the second one.
                let _ = self.source.read_exact(&mut block);
                return Ok(None);
            }
            let mut entry = parse(&block);
            self.left = entry.size;
            self.padding = entry.size.next_multiple_of(BLOCK as u64) - entry.size;
            match entry.kind {
                b'x' => more.extend(records(&self.text(entry.size)?)),
                b'g' => {}
                // Names that are too long for the header, as GNU's program writes them.
                b'L' => {
                    more.insert("path".into(), self.name(entry.size)?);
                }
                b'K' => {
                    more.insert("linkpath".into(), self.name(entry.size)?);
                }
                _ => {
                    let number = |name: &str| more.get(name).and_then(|text| text.parse().ok());
                    if let Some(size) = number("size") {
                        entry.size = size;
                        self.left = size;
                        self.padding = size.next_multiple_of(BLOCK as u64) - size;
                    }
                    entry.user = number("uid").map_or(entry.user, |user| user as u32);
                    entry.group = number("gid").map_or(entry.group, |group| group as u32);
                    if let Some(time) = more.get("mtime") {
                        let seconds = time.split('.').next().unwrap_or_default();
                        entry.time = seconds.parse().unwrap_or(entry.time);
                    }
                    entry.name = more.remove("path").unwrap_or(entry.name);
                    entry.target = more.remove("linkpath").unwrap_or(entry.target);
                    return Ok(Some(entry));
                }
            }
        }
    }

    fn text(&mut self, size: u64) -> io::Result<Vec<u8>> {
        let mut data = Vec::new();
        self.read_to_end(&mut data)?;
        if data.len() as u64 == size { Ok(data) } else { Err(io::ErrorKind::UnexpectedEof.into()) }
    }

    fn name(&mut self, size: u64) -> io::Result<String> {
        let text = self.text(size)?;
        Ok(String::from_utf8_lossy(&text).trim_end_matches('\0').into())
    }
}

/// The contents of the entry.
impl<R: Read> Read for Reader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = (&mut self.source).take(self.left).read(buffer)?;
        self.left -= count as u64;
        Ok(count)
    }
}

fn records(data: &[u8]) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let mut rest = data;
    while let Some(space) = rest.iter().position(|byte| *byte == b' ') {
        let length = std::str::from_utf8(&rest[..space]).ok().and_then(|text| text.parse().ok());
        let Some(record) = length.and_then(|length: usize| rest.get(space + 1..length)) else {
            break;
        };
        let record = String::from_utf8_lossy(record);
        if let Some((name, value)) = record.trim_end_matches('\n').split_once('=') {
            found.push((name.into(), value.into()));
        }
        rest = &rest[length.unwrap_or(rest.len())..];
    }
    found
}

fn parse(block: &[u8; BLOCK]) -> Entry {
    let text = |at: usize, length: usize| {
        let field = &block[at..at + length];
        let end = field.iter().position(|byte| *byte == 0).unwrap_or(length);
        String::from_utf8_lossy(&field[..end]).into_owned()
    };
    let number = |at: usize, length: usize| {
        let field = &block[at..at + length];
        // Large numbers are in binary, which the first bit says.
        if field[0] & 0x80 != 0 {
            let first = u64::from(field[0] & 0x7f);
            return field[1..].iter().fold(first, |sum, byte| sum << 8 | u64::from(*byte));
        }
        u64::from_str_radix(text(at, length).trim(), 8).unwrap_or_default()
    };
    let mut name = text(0, 100);
    let prefix = text(345, 155);
    if &block[257..263] == b"ustar\0" && !prefix.is_empty() {
        name = format!("{prefix}/{name}");
    }
    let kind = match block[156] {
        0 | b'7' if name.ends_with('/') => FOLDER,
        0 | b'7' => FILE,
        kind => kind,
    };
    Entry {
        name,
        kind,
        mode: number(100, 8) as u32,
        user: number(108, 8) as u32,
        group: number(116, 8) as u32,
        size: if matches!(kind, HARD_LINK | LINK | FOLDER) { 0 } else { number(124, 12) },
        time: number(136, 12) as i64,
        target: text(157, 100),
    }
}

/// Where something in an archive comes from.
pub enum Source {
    Disk(PathBuf),
    /// A file with this mode and these contents.
    Made(u32, Vec<u8>),
}

/// An archive of a file or a folder. It is made while somebody reads it, so its size does not
/// matter.
pub struct Archive {
    /// What comes next with its name in the archive, the last one first.
    waiting: Vec<(Source, String)>,
    /// Headers, and what fills blocks up.
    ready: Vec<u8>,
    contents: Option<(File, u64)>,
    /// Files with several names are only sent once.
    seen: HashMap<(u64, u64), String>,
    /// Folders come without what is in them, and everything belongs to root.
    is_list: bool,
    ended: bool,
}

impl Archive {
    /// `name` is what the file or folder is called in the archive.
    pub fn new(path: &Path, name: &str) -> Archive {
        Archive {
            waiting: vec![(Source::Disk(path.into()), name.into())],
            ready: Vec::new(),
            contents: None,
            seen: HashMap::new(),
            is_list: false,
            ended: false,
        }
    }

    /// Exactly these files and folders, each with its name in the archive.
    pub fn of(mut files: Vec<(Source, String)>) -> Archive {
        files.reverse();
        Archive { waiting: files, is_list: true, ..Archive::new(Path::new(""), "") }
    }

    fn add(&mut self, path: &Path, name: String) -> io::Result<()> {
        let info = fs::symlink_metadata(path)?;
        let mut entry = Entry {
            name,
            mode: info.permissions().mode() & 0o7777,
            user: if self.is_list { 0 } else { info.uid() },
            group: if self.is_list { 0 } else { info.gid() },
            time: info.mtime(),
            ..Entry::default()
        };
        let kind = info.file_type();
        if kind.is_dir() {
            entry.kind = FOLDER;
            let children = if self.is_list { None } else { Some(fs::read_dir(path)?) };
            let mut children: Vec<_> = children.into_iter().flatten().collect::<io::Result<_>>()?;
            children.sort_by_key(|child| std::cmp::Reverse(child.file_name()));
            for child in children {
                let name = format!("{}/{}", entry.name, child.file_name().to_string_lossy());
                self.waiting.push((Source::Disk(child.path()), name));
            }
            entry.name.push('/');
        } else if kind.is_symlink() {
            entry.kind = LINK;
            entry.target = fs::read_link(path)?.to_string_lossy().into();
        } else if kind.is_file() {
            entry.kind = FILE;
            let known = (info.nlink() > 1).then_some((info.dev(), info.ino()));
            if let Some(first) = known.and_then(|id| self.seen.get(&id)) {
                entry.kind = HARD_LINK;
                entry.target = first.clone();
            } else {
                self.seen.extend(known.map(|id| (id, entry.name.clone())));
                entry.size = info.size();
                self.contents = Some((File::open(path)?, entry.size));
            }
        } else {
            entry.kind = special_kind(&info);
            if entry.kind == 0 {
                return Ok(());
            }
        }
        self.ready.extend(entry.header());
        Ok(())
    }
}

/// An archive with one file, which belongs to root.
pub fn with_file(name: &str, mode: u32, contents: &[u8]) -> Vec<u8> {
    let mut data = file(name, mode, contents);
    data.resize(data.len() + 2 * BLOCK, 0);
    data
}

/// A file in an archive. It belongs to root.
fn file(name: &str, mode: u32, contents: &[u8]) -> Vec<u8> {
    let size = contents.len() as u64;
    let entry = Entry { name: name.into(), kind: FILE, mode, size, ..Entry::default() };
    let mut data = entry.header();
    data.extend(contents);
    data.resize(data.len().next_multiple_of(BLOCK), 0);
    data
}

/// Pipes with a name, and devices. Sockets cannot be in an archive.
fn special_kind(info: &Metadata) -> u8 {
    match info.mode() & 0o170_000 {
        0o010_000 => b'6',
        0o020_000 => b'3',
        0o060_000 => b'4',
        _ => 0,
    }
}

impl Read for Archive {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            if !self.ready.is_empty() {
                let count = self.ready.len().min(buffer.len());
                buffer[..count].copy_from_slice(&self.ready[..count]);
                self.ready.drain(..count);
                return Ok(count);
            }
            if let Some((file, size)) = &mut self.contents {
                let count = file.take(*size).read(buffer)?;
                // A file that became shorter is filled up, because its size is in the header.
                let missing = if count == 0 { *size } else { 0 };
                *size -= count as u64;
                if count > 0 && *size > 0 {
                    return Ok(count);
                }
                let position = std::io::Seek::stream_position(file)? + missing;
                self.contents = None;
                let end = position.next_multiple_of(BLOCK as u64);
                self.ready.resize((end - position + missing) as usize, 0);
                if count > 0 {
                    return Ok(count);
                }
                continue;
            }
            match self.waiting.pop() {
                Some((Source::Disk(path), name)) => self.add(&path, name)?,
                Some((Source::Made(mode, contents), name)) => {
                    self.ready.extend(file(&name, mode, &contents));
                }
                None if self.ended => return Ok(0),
                None => {
                    self.ended = true;
                    self.ready.resize(2 * BLOCK, 0);
                }
            }
        }
    }
}

/// Writes everything from an archive into a folder. `rename` changes the names.
pub fn unpack(source: impl Read, folder: &Path, rename: impl Fn(&str) -> String) -> Result {
    let mut archive = Reader::new(source);
    let mut folders = Vec::new();
    let mut last_parent = PathBuf::new();
    while let Some(entry) = archive.next()? {
        let outside = || format!("\"{}\" is outside of \"{}\"", entry.name, folder.display());
        let path = inside(folder, &rename(&entry.name)).ok_or_else(outside)?;
        let shown = path.display();
        if let Some(parent) = path.parent().filter(|parent| **parent != last_parent) {
            if has_link(folder, parent) {
                return Err(format!("cannot create \"{shown}\": it is behind a link").into());
            }
            fs::create_dir_all(parent).map_err(|error| problem("mkdir", parent, &error))?;
            last_parent = parent.into();
        }
        if let Ok(old) = fs::symlink_metadata(&path) {
            if old.is_dir() && entry.kind != FOLDER {
                return Err(format!(
                    "cannot overwrite directory \"{shown}\" with non-directory \"{}\"",
                    folder.display()
                )
                .into());
            }
            if !old.is_dir() && entry.kind == FOLDER {
                return Err(format!(
                    "cannot overwrite non-directory \"{shown}\" with directory \"{}\"",
                    folder.display()
                )
                .into());
            }
            if path == folder {
                continue;
            }
            if !old.is_dir() {
                fs::remove_file(&path).map_err(|error| problem("remove", &path, &error))?;
            }
        }
        create(&mut archive, &entry, &path, folder, &rename)?;
        if entry.kind == FOLDER {
            folders.push((path, entry.time));
        }
    }
    // Every new file changes the time of its folder, so the folders come last.
    for (path, time) in folders {
        set_time(&path, time);
    }
    Ok(())
}

fn create(
    archive: &mut Reader<impl Read>,
    entry: &Entry,
    path: &Path,
    folder: &Path,
    rename: &impl Fn(&str) -> String,
) -> Result {
    let permissions = fs::Permissions::from_mode(entry.mode & 0o7777);
    match entry.kind {
        FOLDER => {
            if !path.is_dir() {
                fs::create_dir(path).map_err(|error| problem("mkdir", path, &error))?;
            }
        }
        FILE => {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true).mode(entry.mode & 0o777);
            let mut file = options.open(path).map_err(|error| problem("open", path, &error))?;
            io::copy(archive, &mut file)?;
        }
        LINK => {
            // An absolute target is a place in the container, so it says nothing about this PC.
            let target = entry.target.trim_start_matches('/');
            let target = path.parent().unwrap_or(path).join(target);
            if !plain(&target.to_string_lossy()).starts_with(folder) {
                let (path, target) = (path.display(), &entry.target);
                return Err(format!("invalid symlink \"{path}\" -> \"{target}\"").into());
            }
            std::os::unix::fs::symlink(&entry.target, path)
                .map_err(|error| problem("symlink", path, &error))?;
            return Ok(());
        }
        HARD_LINK => {
            let invalid =
                || format!("invalid hardlink \"{}\" -> \"{}\"", path.display(), entry.target);
            let target = inside(folder, &rename(&entry.target)).ok_or_else(invalid)?;
            fs::hard_link(&target, path).map_err(|error| problem("link", path, &error))?;
            return Ok(());
        }
        // Pipes and devices need rights that people do not have here.
        kind => {
            let shown = path.display();
            return Err(
                format!("cannot create \"{shown}\": unhandled tar header type {kind}").into()
            );
        }
    }
    fs::set_permissions(path, permissions).map_err(|error| problem("chmod", path, &error))?;
    if entry.kind == FILE {
        set_time(path, entry.time);
    }
    Ok(())
}

/// Not all file systems can do this, and no copy is wrong without it.
fn set_time(path: &Path, seconds: i64) {
    let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds.max(0) as u64);
    if let Ok(file) = File::open(path) {
        let _ = file.set_modified(time);
    }
}

fn problem(what: &str, path: &Path, error: &io::Error) -> Failure {
    Failure::new(format!("{what} {}: {}", path.display(), describe(error)))
}

/// Where a name from an archive is in this folder. Nothing if it is outside of it.
fn inside(folder: &Path, name: &str) -> Option<PathBuf> {
    let name = plain(name.trim_start_matches('/'));
    (!name.starts_with("..")).then(|| folder.join(name))
}

/// Whether the way from a folder to `path` leads through a link. That can end anywhere.
fn has_link(folder: &Path, path: &Path) -> bool {
    let is_below = |part: &&Path| part.starts_with(folder) && *part != folder;
    path.ancestors().take_while(is_below).any(Path::is_symlink)
}

/// Without `.` and `..`, as far as that is possible without looking at the files.
fn plain(name: &str) -> PathBuf {
    let mut path = PathBuf::new();
    for part in Path::new(name).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir
                if matches!(path.components().next_back(), Some(Component::Normal(_))) =>
            {
                path.pop();
            }
            part => path.push(part),
        }
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Folder {
            let path =
                std::env::temp_dir().join(format!("cauldron-tar-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Folder(path.canonicalize().unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn copies_a_folder() {
        let folder = Folder::new("copy");
        let from = folder.0.join("from");
        let long = format!("{}/{}", "a".repeat(90), "b".repeat(90));
        fs::create_dir_all(from.join(&long)).unwrap();
        fs::write(from.join("empty"), "").unwrap();
        fs::write(from.join("one block"), "x".repeat(512)).unwrap();
        fs::write(from.join(&long).join("file"), "y".repeat(1000)).unwrap();
        fs::hard_link(from.join("one block"), from.join("other name")).unwrap();
        std::os::unix::fs::symlink("empty", from.join("link")).unwrap();
        fs::set_permissions(from.join("empty"), fs::Permissions::from_mode(0o750)).unwrap();
        let mut data = Vec::new();
        Archive::new(&from, "from").read_to_end(&mut data).unwrap();
        assert_eq!(data.len() % BLOCK, 0);
        let rename = |name: &str| name.replacen("from", "to", 1);
        unpack(data.as_slice(), &folder.0, rename).unwrap();
        let to = folder.0.join("to");
        assert_eq!(fs::read(to.join("one block")).unwrap(), "x".repeat(512).as_bytes());
        assert_eq!(fs::read(to.join(&long).join("file")).unwrap().len(), 1000);
        assert_eq!(fs::read_link(to.join("link")).unwrap(), Path::new("empty"));
        assert_eq!(fs::metadata(to.join("empty")).unwrap().mode() & 0o7777, 0o750);
        let inode = |name| fs::metadata(to.join(name)).unwrap().ino();
        assert_eq!(inode("one block"), inode("other name"));
    }

    /// An archive with these names, targets and kinds.
    fn archive(entries: &[(&str, &str, u8)]) -> Vec<u8> {
        let mut data = Vec::new();
        for (name, target, kind) in entries {
            let (name, target) = ((*name).into(), (*target).into());
            let entry = Entry { name, target, kind: *kind, mode: 0o644, ..Entry::default() };
            data.extend(entry.header());
        }
        data.resize(data.len() + 2 * BLOCK, 0);
        data
    }

    #[test]
    fn stays_in_its_folder() {
        let folder = Folder::new("outside");
        for entries in [
            &[("../x", "", FILE)][..],
            &[("a", "../../etc", LINK)],
            &[("b", "../x", HARD_LINK)],
            &[("c", "/..", LINK)],
            // What is behind a link could be anywhere.
            &[("d", "/", LINK), ("d/x", "", FILE)],
        ] {
            let data = archive(entries);
            assert!(unpack(data.as_slice(), &folder.0, str::to_owned).is_err(), "{entries:?}");
        }
        assert!(!folder.0.parent().unwrap().join("x").exists());
        // In a container, these are places in the container.
        let data = archive(&[("/e", "", FILE), ("f", "/etc/passwd", LINK), ("g", "/e", HARD_LINK)]);
        unpack(data.as_slice(), &folder.0, str::to_owned).unwrap();
        assert!(folder.0.join("e").is_file() && folder.0.join("g").is_file());
        assert_eq!(fs::read_link(folder.0.join("f")).unwrap(), Path::new("/etc/passwd"));
    }

    #[test]
    fn counts_the_length_of_a_record() {
        assert_eq!(record("path", "a"), "9 path=a\n");
        // One more digit makes the record longer, too.
        assert_eq!(record("path", &"a".repeat(90)).len(), 99);
        assert_eq!(record("path", &"a".repeat(91)).len(), 101);
        let data = record("path", &"a".repeat(91)) + &record("size", "7");
        let found = records(data.as_bytes());
        assert_eq!(found, [("path".into(), "a".repeat(91)), ("size".into(), "7".into())]);
    }
}
