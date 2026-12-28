//! The interface between the kernel and a file system, as described in docs/file-systems.md.
//!
//! The kernel (kernel/babayaga) and the file systems in images/ both use this crate. It needs no
//! memory allocator, and knows nothing about either side.
//!
//! Buffers are traits, and a buffer can say where it is: usually in the memory of the program that
//! made the call. Storage can then copy data straight to the program, without a detour.
//!
//! A file system knows files by number and handles one name at a time. The kernel walks paths,
//! follows symlinks, checks permissions and keeps the positions of open files. Several threads can
//! call a file system at once.
//!
//! A file system has no clock. Where a time is needed, the kernel passes it in.

#![no_std]
#![forbid(unsafe_code)]

mod error;

pub use error::{Error, Result};

use core::ops::Range;

/// The number of a file. It stays the same for as long as the file exists, also after a restart.
pub type Node = u64;

/// Nanoseconds since 1970.
pub type Time = i64;

/// The longest name, in bytes. No file system passes on a longer one.
pub const NAME_MAX: usize = 255;

/// The type of a file, with the value it has in a mode.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Kind {
    Pipe = 0o010000,
    CharDevice = 0o020000,
    Directory = 0o040000,
    BlockDevice = 0o060000,
    File = 0o100000,
    Symlink = 0o120000,
    Socket = 0o140000,
}

impl Kind {
    /// Finds the type in a mode.
    pub fn of(mode: u32) -> Option<Kind> {
        Some(match mode & 0o170000 {
            0o010000 => Kind::Pipe,
            0o020000 => Kind::CharDevice,
            0o040000 => Kind::Directory,
            0o060000 => Kind::BlockDevice,
            0o100000 => Kind::File,
            0o120000 => Kind::Symlink,
            0o140000 => Kind::Socket,
            _ => return None,
        })
    }

    pub fn is_directory(self) -> bool {
        self == Kind::Directory
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Attributes {
    pub kind: Kind,
    /// The lowest 12 bits of the mode.
    pub permissions: u32,
    pub owner: u32,
    pub group: u32,
    /// How many names the file has.
    pub links: u32,
    /// For a symlink, the length of its target.
    pub size: u64,
    /// The space that it takes up, in units of 512 bytes.
    pub blocks: u64,
    /// For a device: which one, as in Linux's `st_rdev`.
    pub device: u64,
    pub read: Time,
    pub modified: Time,
    /// When anything about the file changed, including its attributes.
    pub changed: Time,
    /// When the file was created, or 0 if nobody knows.
    pub created: Time,
}

/// What `set_attributes` changes. `None` means that it stays as it is, also for the times: the file
/// system changes nothing else by itself.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Changes {
    pub permissions: Option<u32>,
    pub owner: Option<u32>,
    pub group: Option<u32>,
    pub size: Option<u64>,
    pub read: Option<Time>,
    pub modified: Option<Time>,
    pub changed: Option<Time>,
}

/// One entry of a directory. The kernel adds `.` and `..` itself.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Entry<'a> {
    pub name: &'a [u8],
    pub node: Node,
    pub kind: Kind,
}

/// Puts the two parts of a device's number together, as in Linux's `st_rdev`.
pub const fn device_number(major: u32, minor: u32) -> u64 {
    let (major, minor) = (major as u64, minor as u64);
    (major & 0xffff_f000) << 32 | (major & 0xfff) << 8 | (minor & 0xffff_ff00) << 12 | minor & 0xff
}

/// The major and the minor number of a device.
pub const fn device_parts(device: u64) -> (u32, u32) {
    let major = (device >> 32) as u32 & 0xffff_f000 | (device >> 8) as u32 & 0xfff;
    let minor = (device >> 12) as u32 & 0xffff_ff00 | device as u32 & 0xff;
    (major, minor)
}

/// What `create` creates.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum New<'a> {
    File,
    Directory,
    /// With its target.
    Symlink(&'a [u8]),
    Pipe,
    Socket,
    /// With its number, as in Linux's `st_rdev`.
    CharDevice(u64),
    BlockDevice(u64),
}

impl New<'_> {
    pub fn kind(&self) -> Kind {
        match self {
            New::File => Kind::File,
            New::Directory => Kind::Directory,
            New::Symlink(_) => Kind::Symlink,
            New::Pipe => Kind::Pipe,
            New::Socket => Kind::Socket,
            New::CharDevice(_) => Kind::CharDevice,
            New::BlockDevice(_) => Kind::BlockDevice,
        }
    }
}

/// Who a new file belongs to, and what others may do with it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Owner {
    pub permissions: u32,
    pub owner: u32,
    pub group: u32,
}

/// What `find` looks for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Region {
    Data,
    /// A part that was never written, and reads as zeros.
    Hole,
}

/// How large a file system is.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Usage {
    /// The size of the blocks that the next two count, in bytes.
    pub block_size: u32,
    pub blocks: u64,
    pub free_blocks: u64,
    /// How many files there can be. 0 if there is no limit.
    pub files: u64,
    pub free_files: u64,
}

/// When `change_extended` may store or remove a value.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Rule {
    Always,
    IfNew,
    IfThere,
}

/// Where `write` begins.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Position {
    At(u64),
    /// Wherever the file ends at that moment, for O_APPEND. Two programs that do this at once must
    /// not overwrite each other's data.
    End,
}

/// Where the next part of a buffer is.
///
/// A buffer can have several parts, for calls such as `readv`. After `advance` to the end of one,
/// `place` returns the next.
pub enum Place<T> {
    /// In memory that the file system can use like its own.
    Here(T),
    /// In another memory, for example that of the program that made the call. A file system cannot
    /// reach it, but storage usually can.
    Elsewhere { address: u32, len: usize },
}

/// The extended attribute with the rights that `setcap` gives a program. A file system removes it
/// when the contents, the size, or the owner of the file change.
pub const CAPABILITY: &[u8] = b"security.capability";

/// Where a file system puts the data that it reads.
pub trait Output {
    /// How many bytes still fit.
    fn room(&self) -> usize;
    /// Adds bytes. The caller makes sure that there is room.
    fn write(&mut self, bytes: &[u8]) -> Result<()>;
    fn write_zeros(&mut self, len: usize) -> Result<()>;
    /// Where the next bytes go, for storage that puts them there itself. This may only be a part of
    /// `room`.
    fn place(&mut self) -> Place<&mut [u8]>;
    /// Counts bytes that were put into `place`.
    fn advance(&mut self, len: usize);
}

/// Where a file system gets the data that it writes.
pub trait Input {
    /// How many bytes are left.
    fn left(&self) -> usize;
    /// Takes bytes. The caller makes sure that there are enough.
    fn read(&mut self, to: &mut [u8]) -> Result<()>;
    /// Where the next bytes are, for storage that fetches them from there itself. This may only be a
    /// part of what is left.
    fn place(&self) -> Place<&[u8]>;
    /// Counts bytes that were taken from `place`.
    fn advance(&mut self, len: usize);
}

/// This many bytes that are 0.
pub struct Zeros(pub usize);

impl Input for Zeros {
    fn left(&self) -> usize {
        self.0
    }

    fn read(&mut self, to: &mut [u8]) -> Result<()> {
        to.fill(0);
        self.0 -= to.len();
        Ok(())
    }

    fn place(&self) -> Place<&[u8]> {
        static ZEROS: [u8; 4096] = [0; 4096];
        Place::Here(&ZEROS[..self.0.min(ZEROS.len())])
    }

    fn advance(&mut self, len: usize) {
        self.0 -= len;
    }
}

/// The caller's name for something that it watches.
pub type Watch = u32;

/// What happened to a file that is watched, or to an entry of a directory that is watched. These
/// are the events of Linux's `inotify` that a file system can know about. The kernel adds the ones
/// about opening and closing.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum What {
    /// Data was written, or the size changed.
    Written = 0x002,
    /// Owner, permissions, times or the number of links changed.
    Attributes = 0x004,
    /// An entry was moved away. The entry that appears elsewhere has the same `cookie`.
    MovedFrom = 0x040,
    MovedTo = 0x080,
    Created = 0x100,
    Removed = 0x200,
    /// The watched file itself is gone. There will be no more events for it.
    SelfRemoved = 0x400,
    SelfMoved = 0x800,
}

impl What {
    pub fn of(number: u32) -> Option<What> {
        Some(match number {
            0x002 => What::Written,
            0x004 => What::Attributes,
            0x040 => What::MovedFrom,
            0x080 => What::MovedTo,
            0x100 => What::Created,
            0x200 => What::Removed,
            0x400 => What::SelfRemoved,
            0x800 => What::SelfMoved,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Event<'a> {
    pub watch: Watch,
    pub what: What,
    /// Which entry of the directory this is about. Empty if it is about the watched file itself.
    pub name: &'a [u8],
    /// Connects the two halves of a rename. Otherwise 0.
    pub cookie: u32,
    /// Whether the entry is a directory.
    pub is_directory: bool,
}

/// A place in a layer of an image. Nothing there ever changes, so this names the contents of a file:
/// in all images that have the layer, in every container, and also the next time.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Origin {
    /// The SHA-256 digest of the layer's tar file.
    pub layer: [u8; 32],
    /// Where the data of the file begins in there.
    pub position: u64,
}

/// A read-only file system only needs the first eight functions.
pub trait FileSystem: Sync {
    /// The top directory. It is always in use: the kernel never releases it, also not when `lookup`
    /// returns it.
    fn root(&self) -> Node;

    /// Finds one entry of a directory. Has to know `.`, the directory itself, and `..`, the
    /// directory above. The kernel uses the file from now on, and calls `release` once when it is
    /// done.
    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)>;

    fn attributes(&self, node: Node) -> Result<Attributes>;

    /// Fills `to` with the data from `position` on, or until the file ends.
    fn read(&self, node: Node, position: u64, to: &mut dyn Output) -> Result<()>;

    /// Calls `each` for the entries of a directory, sorted by the bytes of their names, until it
    /// returns false. If `after` is not empty, the list begins behind that name, whether or not it
    /// still exists. `each` must not call the file system.
    fn list(
        &self,
        directory: Node,
        after: &[u8],
        each: &mut dyn FnMut(Entry) -> bool,
    ) -> Result<()>;

    /// Reads the target of a symlink, and returns its length.
    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize>;

    /// Ends one use of a file. A file without a name can be deleted for good once nobody uses it any
    /// more.
    fn release(&self, node: Node);

    /// Begins one more use of a file that is already in use. It ends with a `release` of its own.
    fn retain(&self, node: Node);

    /// Where the data of a file still comes from, if nobody has changed it since the image was made.
    /// All containers can share what somebody has made out of the file, such as translated code. An
    /// empty file does not come from anywhere.
    fn origin(&self, _node: Node) -> Option<Origin> {
        None
    }

    /// Whether the data of a file is still that of an image. A shared mapping that can only be read is
    /// then a private copy, which is faster. Docker does not show later changes in such a mapping
    /// either.
    fn is_from_image(&self, node: Node) -> bool {
        self.origin(node).is_some()
    }

    fn set_attributes(&self, _node: Node, _changes: &Changes) -> Result<()> {
        Err(Error::READ_ONLY)
    }

    /// Writes data, and returns which part of the file that was. If this stops halfway, for example
    /// because the storage is full, what was written before that counts. So an error means that
    /// nothing was written. Only the result says how much it was: more than that may be missing from
    /// `from`.
    fn write(
        &self,
        _node: Node,
        _position: Position,
        _from: &mut dyn Input,
        _now: Time,
    ) -> Result<Range<u64>> {
        Err(Error::READ_ONLY)
    }

    /// Gives a file other contents. A file system that can do so does it in one step: whenever the
    /// machine ends, the file has either the old contents or the new ones.
    fn replace(&self, node: Node, from: &mut dyn Input, now: Time) -> Result<()> {
        let empty = Changes {
            size: Some(0),
            modified: Some(now),
            changed: Some(now),
            ..Changes::default()
        };
        self.set_attributes(node, &empty)?;
        let mut end = 0;
        while from.left() > 0 {
            end = self.write(node, Position::At(end), from, now)?.end;
        }
        Ok(())
    }

    /// A private file for a streamed save. Release it after `replace_from` or `link`, or to abort.
    /// This is independent of whether programs can open files with O_TMPFILE.
    fn stage(&self, _owner: Owner, _now: Time) -> Result<Node> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Moves all data from a private staged file to an existing file in one step.
    fn replace_from(&self, _node: Node, _staged: Node, _now: Time) -> Result<()> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Creates a file. Like `lookup`, this begins a use of it.
    fn create(
        &self,
        _directory: Node,
        _name: &[u8],
        _new: New,
        _owner: Owner,
        _now: Time,
    ) -> Result<Node> {
        Err(Error::READ_ONLY)
    }

    /// Gives a file one more name.
    fn link(&self, _node: Node, _directory: Node, _name: &[u8], _now: Time) -> Result<()> {
        Err(Error::READ_ONLY)
    }

    /// Removes a name: that of an empty directory, or that of anything else.
    fn remove(
        &self,
        _directory: Node,
        _name: &[u8],
        _is_directory: bool,
        _now: Time,
    ) -> Result<()> {
        Err(Error::READ_ONLY)
    }

    /// Moves an entry in one step, and replaces the target if there is one.
    fn rename(
        &self,
        _from_directory: Node,
        _from: &[u8],
        _to_directory: Node,
        _to: &[u8],
        _now: Time,
    ) -> Result<()> {
        Err(Error::READ_ONLY)
    }

    /// Like `rename`, but fails if there is already something with the new name. This one has a small
    /// gap in which somebody else can create it, so a file system should bring its own.
    fn rename_new(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        match self.lookup(to_directory, to) {
            Err(Error::NOT_FOUND) => self.rename(from_directory, from, to_directory, to, now),
            Err(error) => Err(error),
            Ok((node, _)) => {
                self.release(node);
                Err(Error::EXISTS)
            }
        }
    }

    /// Lets two entries change places in one step.
    fn exchange(
        &self,
        _from_directory: Node,
        _from: &[u8],
        _to_directory: Node,
        _to: &[u8],
        _now: Time,
    ) -> Result<()> {
        Err(Error::INVALID)
    }

    /// Creates an ordinary file that has no name, and begins a use of it. It disappears with its last
    /// use, unless `link` gives it a name first. That fails if the file must not get one.
    fn create_nameless(
        &self,
        _directory: Node,
        _owner: Owner,
        _can_get_name: bool,
        _now: Time,
    ) -> Result<Node> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Returns once everything written to the file is safe.
    fn sync(&self, _node: Node) -> Result<()> {
        Ok(())
    }

    /// Makes sure that there is room for a part of a file, so that writing there cannot fail for the
    /// lack of it. If `grows` is set, the file has at least the size `end` after that. This one only
    /// changes the size, for storage that cannot set room aside.
    fn allocate(&self, node: Node, _start: u64, end: u64, grows: bool, now: Time) -> Result<()> {
        let grows = grows && self.attributes(node)?.size < end;
        let size = grows.then_some(end);
        let changes =
            Changes { size, modified: Some(now), changed: Some(now), ..Changes::default() };
        self.set_attributes(node, &changes)
    }

    /// Makes a part of a file read as zeros, and gives back the room that it took. The size stays.
    /// This one writes zeros.
    fn punch(&self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        let end = end.min(self.attributes(node)?.size);
        let mut start = start;
        while start < end {
            let mut zeros = Zeros((end - start).min(1 << 20) as usize);
            start = self.write(node, Position::At(start), &mut zeros, now)?.end;
        }
        Ok(())
    }

    /// Finds the next data, or the next hole, from a position on that is inside the file. The end of
    /// the file counts as a hole. `None` means that there is no more data. A file system that does
    /// not know its holes says that everything is data.
    fn find(&self, node: Node, position: u64, wanted: Region) -> Result<Option<u64>> {
        match wanted {
            Region::Data => Ok(Some(position)),
            Region::Hole => self.attributes(node).map(|attributes| Some(attributes.size)),
        }
    }

    /// How large the file system is, and how much of it is in use.
    fn usage(&self) -> Result<Usage> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Reads an extended attribute. Returns its length, also if it is larger than the buffer.
    fn read_extended(&self, _node: Node, _name: &[u8], _to: &mut [u8]) -> Result<usize> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Calls `each` for the names of a file's extended attributes. It must not call the file system.
    fn list_extended(&self, _node: Node, _each: &mut dyn FnMut(&[u8])) -> Result<()> {
        Ok(())
    }

    /// Stores an extended attribute, or removes it if there is no value.
    fn change_extended(
        &self,
        _node: Node,
        _name: &[u8],
        _value: Option<&[u8]>,
        _rule: Rule,
        _now: Time,
    ) -> Result<()> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Nothing uses the file system any more, and this is the last call. It can free its memory.
    fn close(&self) {}

    /// Starts to report changes to a file, or to a directory and its entries. The caller chooses the
    /// number `watch`, which comes back in every event. Where the events go was decided when the
    /// file system was opened.
    fn watch(&self, _node: Node, _watch: Watch) -> Result<()> {
        Err(Error::NOT_SUPPORTED)
    }

    fn stop_watching(&self, _node: Node, _watch: Watch) {}
}

impl Output for &mut [u8] {
    fn room(&self) -> usize {
        self.len()
    }

    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self[..bytes.len()].copy_from_slice(bytes);
        self.advance(bytes.len());
        Ok(())
    }

    fn write_zeros(&mut self, len: usize) -> Result<()> {
        self[..len].fill(0);
        self.advance(len);
        Ok(())
    }

    fn place(&mut self) -> Place<&mut [u8]> {
        Place::Here(self)
    }

    fn advance(&mut self, len: usize) {
        let rest = core::mem::take(self);
        *self = &mut rest[len..];
    }
}

impl Input for &[u8] {
    fn left(&self) -> usize {
        self.len()
    }

    fn read(&mut self, to: &mut [u8]) -> Result<()> {
        to.copy_from_slice(&self[..to.len()]);
        self.advance(to.len());
        Ok(())
    }

    fn place(&self) -> Place<&[u8]> {
        Place::Here(self)
    }

    fn advance(&mut self, len: usize) {
        *self = &self[len..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_numbers_are_like_linux() {
        assert_eq!(device_number(1, 3), 0x103);
        assert_eq!(device_number(259, 1_048_575), 0xfff1_03ff);
        for parts in [(0, 0), (1, 3), (259, 1_048_575), (u32::MAX, u32::MAX), (4095, 256)] {
            assert_eq!(device_parts(device_number(parts.0, parts.1)), parts);
        }
    }
}
