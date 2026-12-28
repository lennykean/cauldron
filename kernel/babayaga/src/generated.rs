//! Files that the kernel makes up when somebody looks at them: what `/proc`, `/sys` and
//! the control groups have in common.
//!
//! Such a file system consists of tables. A table lists all files that can be there, sorted
//! by path, each with a function that writes its text. A directory can also have an entry
//! for each process, each open file and so on. In the table that is only one, with the name
//! `*`, and the number of the process or file becomes a part of the node.
//!
//! files.rs asks for a text when a program begins to read, and keeps it until the program
//! begins again. So a program that reads in small pieces gets pieces of the same text.

use crate::abi::*;
use crate::container::Container;
use crate::file_system::*;
use crate::files::InUse;
use crate::process::Contents;
use crate::sync::Lock;
use crate::watchers::Watchers;
use crate::{Error, Result};
use alloc::{boxed::Box, vec::Vec};
use core::cmp::Ordering;
use core::fmt;
use core::ops::Range;
use core::ptr;

/// The most that one `write` can pass to a file here, as on Linux.
const MAX_WRITE: usize = 4096;

/// A text while it is written.
#[derive(Default)]
pub struct Text(Vec<u8>);

impl Text {
    pub const fn new() -> Self {
        Self(Vec::new())
    }

    pub fn bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn add(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }

    /// Always works. It returns that for functions that only add this.
    pub fn put_str(&mut self, text: &str) -> Result<()> {
        self.add(text.as_bytes());
        Ok(())
    }

    /// See the macro `put`.
    pub fn put(&mut self, text: fmt::Arguments) {
        let _ = fmt::write(self, text); // Only `write_str` can fail, and it does not.
    }
}

impl fmt::Write for Text {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        self.add(text.as_bytes());
        Ok(())
    }
}

/// `put!(text, "{pid} {name}")` adds to a [`Text`], like `write!`, but cannot fail.
macro_rules! put {
    ($text:expr, $($format:tt)*) => { $text.put(format_args!($($format)*)) };
}
pub(crate) use put;

/// Which file somebody wants to know something about.
#[derive(Clone, Copy)]
pub struct About {
    pub container: &'static Container,
    /// The table that it is in.
    pub table: usize,
    /// The process or thread whose directory it is in, or 0.
    pub id: i32,
    /// What `*` stands for.
    pub number: u32,
}

type Write = fn(&About, &mut Text) -> Result<()>;

/// What a file consists of.
#[derive(Clone, Copy)]
pub enum Content {
    Directory,
    /// A directory where `*` stands for these.
    Numbered(&'static dyn Numbers),
    /// A directory with a table of its own. If its name is `*`, the number is that of a
    /// process or thread.
    Table(usize),
    /// A text that is always the same.
    Fixed(&'static str),
    /// The same, until a program changes it. Nothing else depends on it. Not for the files of
    /// a process.
    Kept(&'static str),
    /// Such a text that is not everywhere the same in the beginning.
    KeptText(Write),
    Text(Write),
    /// A text that programs can also change. The second function gets what they write.
    Setting(Write, fn(&About, &[u8]) -> Result<()>),
    Symlink(&'static str),
    Link(Write),
    /// A symlink that stands for an open file, and not only for the name that it shows.
    File(Write, fn(&About) -> Result<InUse>),
    /// What is in the memory of a process.
    Memory(fn(&About) -> Result<Contents>),
}

impl Content {
    fn kind(&self) -> Kind {
        match self {
            Content::Directory | Content::Numbered(_) | Content::Table(_) => Kind::Directory,
            Content::Symlink(_) | Content::Link(_) | Content::File(..) => Kind::Symlink,
            _ => Kind::File,
        }
    }
}

/// Things with a number each, for the entries of a directory.
pub trait Numbers: Sync {
    /// The number that belongs to a name, whether or not there is such a thing.
    fn parse(&self, _about: &About, name: &[u8]) -> Option<u32> {
        parse_number(name)
    }

    /// The first thing with this number or a higher one.
    fn next(&self, about: &About, from: u32) -> Option<u32>;

    fn has(&self, about: &About, number: u32) -> bool {
        self.next(about, number) == Some(number)
    }

    fn write_name(&self, _about: &About, number: u32, text: &mut Text) {
        put!(text, "{number}");
    }
}

/// Reads a number as the names in `/proc` have it: without a sign or extra zeros.
pub fn parse_number(name: &[u8]) -> Option<u32> {
    let is_number = !name.is_empty() && name.iter().all(u8::is_ascii_digit);
    if !is_number || name.len() > 9 || name.len() > 1 && name[0] == b'0' {
        return None;
    }
    Some(name.iter().fold(0, |number, digit| number * 10 + (digit - b'0') as u32))
}

/// Writes a set, with a bit for each number, as Linux lists processors: `0-1,3`.
pub fn add_ranges(set: u32, text: &mut Text) {
    let has = |number: u32| set as u64 >> number & 1 != 0;
    let mut separator = "";
    let mut number = 0;
    while number < 32 {
        let first = number;
        while has(number) {
            number += 1;
        }
        match number - first {
            0 => {}
            1 => put!(text, "{separator}{first}"),
            _ => put!(text, "{separator}{first}-{}", number - 1),
        }
        if number > first {
            separator = ",";
        }
        number += 1;
    }
}

// --- Tables -----------------------------------------------------------------------------

/// A line of a table: one file or directory.
pub struct Line {
    /// From where the table begins. The first line is that directory, with an empty path.
    pub path: &'static str,
    permissions: u32,
    content: Content,
    /// Not everybody who has the permission can open it, see `Tree::may_open`.
    pub is_private: bool,
    /// The tables that have this line, as bits. Processes and threads share one list.
    tables: u32,
}

impl Line {
    pub const fn new(path: &'static str, permissions: u32, content: Content) -> Self {
        Self { path, permissions, content, is_private: false, tables: !0 }
    }

    pub const fn directory(path: &'static str) -> Self {
        Self::new(path, 0o555, Content::Directory)
    }

    pub const fn text(path: &'static str, write: Write) -> Self {
        Self::new(path, 0o444, Content::Text(write))
    }

    pub const fn fixed(path: &'static str, text: &'static str) -> Self {
        Self::new(path, 0o444, Content::Fixed(text))
    }

    pub const fn kept(path: &'static str, text: &'static str) -> Self {
        Self::new(path, 0o644, Content::Kept(text))
    }

    pub const fn kept_text(path: &'static str, write: Write) -> Self {
        Self::new(path, 0o644, Content::KeptText(write))
    }

    pub const fn symlink(path: &'static str, target: &'static str) -> Self {
        Self::new(path, 0o777, Content::Symlink(target))
    }

    pub const fn link(path: &'static str, write: Write) -> Self {
        Self::new(path, 0o777, Content::Link(write))
    }

    pub const fn with(self, permissions: u32) -> Self {
        Self { permissions, ..self }
    }

    pub const fn private(self) -> Self {
        Self { is_private: true, ..self }
    }

    pub const fn only_in(self, table: usize) -> Self {
        Self { tables: 1 << table, ..self }
    }

    fn is_in(&self, table: usize) -> bool {
        self.tables & 1 << table != 0
    }

    /// The last part of the path.
    fn name(&self) -> &'static str {
        self.path.rsplit_once('/').map_or(self.path, |(_, name)| name)
    }
}

/// Paths are sorted by their parts, so that everything in a directory follows right after
/// it. For that, a slash counts as less than any other character.
const fn rank(byte: u8) -> u8 {
    if byte == b'/' { 0 } else { byte }
}

fn compare(path: &str, directory: &str, name: &[u8]) -> Ordering {
    let slash: &[u8] = if directory.is_empty() { b"" } else { b"/" };
    let wanted = directory.bytes().chain(slash.iter().copied()).chain(name.iter().copied());
    path.bytes().map(rank).cmp(wanted.map(rank))
}

fn find(lines: &[Line], directory: &str, name: &[u8]) -> Option<usize> {
    lines.binary_search_by(|line| compare(line.path, directory, name)).ok()
}

/// What is in a directory, from the line behind `start` on, with the names.
fn children(
    lines: &'static [Line],
    directory: usize,
    start: usize,
) -> impl Iterator<Item = (usize, &'static str)> {
    let path = lines[directory].path;
    let rest = lines.iter().enumerate().skip(start + 1).map_while(move |(index, line)| {
        let rest = line.path.strip_prefix(path)?;
        let name = if path.is_empty() { rest } else { rest.strip_prefix('/')? };
        Some((index, name))
    });
    rest.filter(|(_, name)| !name.contains('/'))
}

/// Checks a table while the kernel is built: is it sorted, and does every directory have a
/// line?
pub const fn is_valid(lines: &[Line]) -> bool {
    let mut index = 1;
    while index < lines.len() {
        let (before, this) = (lines[index - 1].path.as_bytes(), lines[index].path.as_bytes());
        let mut same = 0;
        while same < before.len() && same < this.len() && before[same] == this[same] {
            same += 1;
        }
        let is_sorted = same < this.len() && (same == before.len() || rank(before[same]) < rank(this[same]));
        // Where the directory's path ends.
        let mut end = this.len();
        while end > 0 && this[end - 1] != b'/' {
            end -= 1;
        }
        let end = end.saturating_sub(1);
        // The line before is that directory, or something else in it.
        let is_in_same = end == 0 || same >= end && (before.len() == end || before[end] == b'/');
        if !is_sorted || !is_in_same {
            return false;
        }
        index += 1;
    }
    !lines.is_empty() && lines[0].path.is_empty()
}

/// What is different between the file systems.
pub struct Tree {
    /// `/` is where the first one begins. The others begin at a [`Content::Table`].
    pub tables: &'static [&'static [Line]],
    /// Is the process or thread still there that a file is about?
    pub exists: fn(&About) -> bool,
    /// Which directory is above the one where the table begins: its table, its path, and the
    /// process that it belongs to.
    pub above: fn(&About) -> Result<(usize, &'static str, i32)>,
    /// May the current process open this private file? Its permissions allow it.
    pub may_open: fn(&About) -> Result<()>,
    /// Fills in the owner and the times, and what else is not in the table.
    pub describe: fn(&About, &Line, &mut Attributes) -> Result<()>,
    /// What `poll` says about an open file in this table, with the path in its line. Whether the
    /// program has read it before can matter. `None` if a set of `epoll` does not take the file.
    pub poll: fn(usize, &str, was_read: bool) -> Option<i32>,
}

/// For `/sys` and the control groups. There, POLLPRI says that a file has something new, and what
/// nobody has read yet is new.
pub fn poll_news(_: usize, _: &str, was_read: bool) -> Option<i32> {
    let news = if was_read { 0 } else { POLLERR | POLLPRI };
    Some(POLLIN | POLLOUT | news)
}

/// A file or directory. A node is the same, as one number.
#[derive(Clone, Copy)]
struct Place {
    table: usize,
    /// Which line of the table.
    line: usize,
    /// See `About`.
    id: i32,
    number: u32,
}

const LINE_BITS: u32 = 11;
const TABLE_BITS: u32 = 3;
/// Linux never gives a process a higher number than this has room for.
const ID_BITS: u32 = 22;

impl Place {
    fn node(self) -> Node {
        let id = (self.number as u64) << ID_BITS | self.id as u64;
        let table = id << TABLE_BITS | self.table as u64;
        // Some programs skip files with the number 0.
        (table << LINE_BITS | self.line as u64) + 1
    }

    fn of(node: Node) -> Self {
        let mut rest = node - 1;
        let mut take = |bits: u32| {
            let value = rest & ((1 << bits) - 1);
            rest >>= bits;
            value as usize
        };
        let (line, table) = (take(LINE_BITS), take(TABLE_BITS));
        let (id, number) = (take(ID_BITS) as i32, take(32) as u32);
        Self { table, line, id, number }
    }
}

/// What a file says after a program has written `new` to it. Where there were numbers, there
/// can only be numbers, and the ones that are missing stay as they were.
fn changed(before: &[u8], new: &[u8]) -> Result<Box<[u8]>> {
    let new = new.trim_ascii();
    fn split(text: &[u8]) -> impl Iterator<Item = &[u8]> {
        text.split(u8::is_ascii_whitespace).filter(|word| !word.is_empty())
    }
    let is_number = |word: &[u8]| {
        let digits = word.strip_prefix(b"-").unwrap_or(word);
        !digits.is_empty() && digits.iter().all(u8::is_ascii_digit)
    };
    let mut text = Vec::new();
    if split(before).next().is_some() && split(before).all(is_number) {
        if new.is_empty() || !split(new).all(is_number) {
            return Err(Error(EINVAL));
        }
        let mut new = split(new);
        for before in split(before) {
            if !text.is_empty() {
                text.push(b'\t');
            }
            text.extend_from_slice(new.next().unwrap_or(before));
        }
    } else {
        text.extend_from_slice(new);
    }
    text.push(b'\n');
    Ok(text.into())
}

/// What a program has written to a file, and the number of its directory.
type Change = (&'static Line, u32, Box<[u8]>);

fn is_about((changed, number, _): &Change, line: &'static Line, of: u32) -> bool {
    ptr::eq(*changed, line) && *number == of
}

// --- The file system ------------------------------------------------------------------------

/// One of these file systems, for one container.
pub struct Generated {
    container: &'static Container,
    tree: &'static Tree,
    /// What programs have written to files that keep it.
    changes: Lock<Vec<Change>>,
    /// Who waits for something new in a file here. Nobody tells them: files change without that
    /// anybody notices, because their text is only made when somebody reads it.
    pub watchers: Watchers,
}

impl Generated {
    pub fn create(container: &'static Container, tree: &'static Tree) -> &'static Self {
        let (changes, watchers) = (Lock::new(Vec::new()), Watchers::NEW);
        Box::leak(Box::new(Self { container, tree, changes, watchers }))
    }

    /// What `poll` says about an open file. `None` if a set of `epoll` does not take it.
    pub fn poll(&self, node: Node, was_read: bool) -> Option<i32> {
        let place = Place::of(node);
        (self.tree.poll)(place.table, self.line(place).path, was_read)
    }

    /// The whole text of a file, or what a symlink says.
    pub fn text(&self, node: Node) -> Result<Text> {
        let place = Place::of(node);
        let mut text = Text::new();
        match self.line(place).content {
            Content::Fixed(fixed) | Content::Symlink(fixed) => text.add(fixed.as_bytes()),
            Content::Kept(_) | Content::KeptText(_) => self.with_kept(place, |kept| text.add(kept))?,
            Content::Text(write)
            | Content::Setting(write, _)
            | Content::Link(write)
            | Content::File(write, _) => {
                write(&self.about(place), &mut text)?;
            }
            Content::Directory | Content::Numbered(_) | Content::Table(_) => return Err(Error(EISDIR)),
            Content::Memory(_) => return Err(Error(EIO)), // See `memory`.
        }
        Ok(text)
    }

    /// The memory that a file stands for, if that is what it does.
    pub fn memory(&self, node: Node) -> Result<Option<Contents>> {
        let place = Place::of(node);
        match self.line(place).content {
            Content::Memory(find) => find(&self.about(place)).map(Some),
            _ => Ok(None),
        }
    }

    /// The open file that a symlink stands for. `None` means that it is an ordinary one.
    pub fn open(&self, node: Node) -> Result<Option<InUse>> {
        let place = Place::of(node);
        match self.line(place).content {
            Content::File(_, open) => open(&self.about(place)).map(Some),
            _ => Ok(None),
        }
    }

    /// Fails if a program may not open a file, although its permissions allow it.
    pub fn check_open(&self, node: Node) -> Result<()> {
        let place = Place::of(node);
        if self.line(place).is_private { (self.tree.may_open)(&self.about(place)) } else { Ok(()) }
    }

    /// Each of the directories with a number has changes of its own.
    fn with_kept<T>(&self, place: Place, use_it: impl FnOnce(&[u8]) -> T) -> Result<T> {
        let line = self.line(place);
        let changes = self.changes.lock();
        if let Some((.., text)) = changes.iter().find(|change| is_about(change, line, place.number)) {
            return Ok(use_it(text));
        }
        drop(changes);
        let mut default = Text::new();
        match line.content {
            Content::Kept(text) => default.add(text.as_bytes()),
            Content::KeptText(write) => write(&self.about(place), &mut default)?,
            _ => return Err(Error(EIO)),
        }
        Ok(use_it(default.bytes()))
    }

    fn keep(&self, place: Place, new: &[u8]) -> Result<()> {
        let line = self.line(place);
        let text = self.with_kept(place, |before| changed(before, new))??;
        let mut changes = self.changes.lock();
        changes.retain(|change| !is_about(change, line, place.number));
        changes.push((line, place.number, text));
        Ok(())
    }

    fn lines(&self, place: Place) -> &'static [Line] {
        self.tree.tables[place.table]
    }

    fn line(&self, place: Place) -> &'static Line {
        &self.lines(place)[place.line]
    }

    fn about(&self, place: Place) -> About {
        About { container: self.container, table: place.table, id: place.id, number: place.number }
    }

    /// A directory that still exists.
    fn directory(&self, node: Node) -> Result<Place> {
        let place = Place::of(node);
        if self.line(place).content.kind() != Kind::Directory {
            return Err(Error(ENOTDIR));
        }
        if !(self.tree.exists)(&self.about(place)) {
            return Err(Error(ENOENT));
        }
        Ok(place)
    }

    /// Goes from a directory to one of its entries, which may have a table of its own.
    fn enter(&self, directory: Place, line: usize, number: u32) -> Place {
        let place = Place { line, number, ..directory };
        let Content::Table(table) = self.line(place).content else { return place };
        let id = if self.line(place).name() == "*" { number as i32 } else { place.id };
        Place { table, line: 0, id, number: 0 }
    }

    fn child(&self, place: Place, name: &[u8]) -> Result<Place> {
        let lines = self.lines(place);
        let directory = &lines[place.line];
        if let Some(line) = find(lines, directory.path, name)
            && lines[line].is_in(place.table)
            && name != b"*"
        {
            return Ok(self.enter(place, line, place.number));
        }
        let Content::Numbered(numbers) = directory.content else { return Err(Error(ENOENT)) };
        let about = self.about(place);
        let number = numbers.parse(&about, name).filter(|&number| numbers.has(&about, number));
        let line = find(lines, directory.path, b"*").ok_or(Error(ENOENT))?;
        Ok(self.enter(place, line, number.ok_or(Error(ENOENT))?))
    }

    fn above(&self, place: Place) -> Result<Place> {
        let path = self.line(place).path;
        if path.is_empty() && place.table == 0 {
            return Ok(place);
        }
        let (above, path) = if path.is_empty() {
            let (table, path, id) = (self.tree.above)(&self.about(place))?;
            (Place { table, id, ..place }, path)
        } else {
            let (path, name) = path.rsplit_once('/').unwrap_or(("", path));
            let number = if name == "*" { 0 } else { place.number };
            (Place { number, ..place }, path)
        };
        let line = self.lines(above).iter().position(|line| line.path == path);
        Ok(Place { line: line.ok_or(Error(ENOENT))?, ..above })
    }
}

impl FileSystem for Generated {
    fn root(&self) -> Node {
        Place { table: 0, line: 0, id: 0, number: 0 }.node()
    }

    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        // Linux says this about the directory of a process that has ended.
        let place = self
            .directory(directory)
            .map_err(|Error(error)| Error(if error == ENOENT { ESRCH } else { error }))?;
        let found = match name {
            b"." => place,
            b".." => self.above(place)?,
            _ => self.child(place, name)?,
        };
        Ok((found.node(), self.line(found).content.kind()))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        let place = Place::of(node);
        let line = self.line(place);
        let kind = line.content.kind();
        let mut links = 1;
        if kind == Kind::Directory {
            // Itself, its entry, and one for `..` in each directory inside.
            let lines = self.lines(place);
            let inside = children(lines, place.line, place.line).filter(|&(index, name)| {
                let inside = &lines[index];
                name != "*" && inside.is_in(place.table) && inside.content.kind() == Kind::Directory
            });
            links = 2 + inside.count() as u32;
        }
        let created = self.container.created.get();
        let mut attributes = Attributes {
            kind,
            permissions: line.permissions,
            owner: 0,
            group: 0,
            links,
            size: 0,
            blocks: 0,
            device: 0,
            read: created,
            modified: created,
            changed: created,
            created: 0,
        };
        (self.tree.describe)(&self.about(place), line, &mut attributes)?;
        Ok(attributes)
    }

    fn read(&self, node: Node, position: u64, to: &mut dyn Output) -> Result<()> {
        let text = self.text(node)?;
        let rest = text.bytes().get(position as usize..).unwrap_or(&[]);
        to.write(&rest[..rest.len().min(to.room())])
    }

    /// First the entries of the table, and then those with a number, by that number. It is
    /// the same on Linux, and `ps` shows processes in this order.
    fn list(&self, directory: Node, after: &[u8], each: &mut dyn FnMut(Entry) -> bool) -> Result<()> {
        let place = self.directory(directory)?;
        let lines = self.lines(place);
        let this = &lines[place.line];
        let start = if after.is_empty() { Some(place.line) } else { find(lines, this.path, after) };
        if let Some(start) = start {
            for (line, name) in children(lines, place.line, start) {
                if name == "*" || !lines[line].is_in(place.table) {
                    continue;
                }
                let node = self.enter(place, line, place.number).node();
                let kind = lines[line].content.kind();
                if !each(Entry { name: name.as_bytes(), node, kind }) {
                    return Ok(());
                }
            }
        }
        let Content::Numbered(numbers) = this.content else { return Ok(()) };
        let about = self.about(place);
        let line = find(lines, this.path, b"*").ok_or(Error(ENOENT))?;
        let kind = lines[line].content.kind();
        let mut from = match start {
            Some(_) => 0,
            None => numbers.parse(&about, after).map_or(u32::MAX, |last| last + 1),
        };
        while let Some(number) = numbers.next(&about, from) {
            let mut name = Text::new();
            numbers.write_name(&about, number, &mut name);
            let node = self.enter(place, line, number).node();
            if !each(Entry { name: name.bytes(), node, kind }) {
                break;
            }
            from = number + 1;
        }
        Ok(())
    }

    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize> {
        if self.line(Place::of(node)).content.kind() != Kind::Symlink {
            return Err(Error(EINVAL));
        }
        let text = self.text(node)?;
        let len = text.bytes().len().min(to.len());
        to[..len].copy_from_slice(&text.bytes()[..len]);
        Ok(text.bytes().len())
    }

    /// Nobody counts uses: a node is only a number, and what it stands for can be gone at any
    /// time.
    fn release(&self, _node: Node) {}

    fn retain(&self, _node: Node) {}

    /// Opening with O_TRUNC sets the size, which has no effect here.
    fn set_attributes(&self, _node: Node, changes: &Changes) -> Result<()> {
        let is_refused = changes.permissions.is_some() || changes.owner.is_some() || changes.group.is_some();
        if is_refused { Err(Error(EPERM)) } else { Ok(()) }
    }

    fn write(&self, node: Node, position: Position, from: &mut dyn Input, _now: Time) -> Result<Range<u64>> {
        let place = Place::of(node);
        let mut buffer = [0; MAX_WRITE];
        let len = from.left().min(MAX_WRITE);
        from.read(&mut buffer[..len])?;
        let new = &buffer[..len];
        match self.line(place).content {
            Content::Setting(_, change) => change(&self.about(place), new)?,
            Content::Kept(_) | Content::KeptText(_) => self.keep(place, new)?,
            _ => return Err(Error(EIO)),
        }
        let start = if let Position::At(start) = position { start } else { 0 };
        Ok(start..start + len as u64)
    }

    fn create(&self, _directory: Node, _name: &[u8], _new: New, _owner: Owner, _now: Time) -> Result<Node> {
        Err(Error(ENOENT)) // As on Linux: there is nothing that could be created.
    }

    fn link(&self, _node: Node, _directory: Node, _name: &[u8], _now: Time) -> Result<()> {
        Err(Error(EPERM))
    }

    fn remove(&self, _directory: Node, _name: &[u8], _is_directory: bool, _now: Time) -> Result<()> {
        Err(Error(EPERM))
    }

    fn rename(
        &self,
        _from_directory: Node,
        _from: &[u8],
        _to_directory: Node,
        _to: &[u8],
        _now: Time,
    ) -> Result<()> {
        Err(Error(EPERM))
    }

    fn close(&self) {
        // Nothing uses it any more, and `create` has made it from a box.
        drop(unsafe { Box::from_raw(ptr::from_ref(self).cast_mut()) });
    }
}
