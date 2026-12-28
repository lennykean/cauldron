//! Open files: reading, writing, and everything else that needs no path.
//!
//! - files/table.rs has the numbers that processes know them by.
//! - files/open.rs opens them.
//! - files/list.rs reads directories.
//!
//! A call that fails halfway has still done something. So the functions here that
//! move data only return an error if there was nothing to move, and otherwise the
//! `Input` or `Output` says how much it was. [`OpenFile::write`] is the exception.

use crate::abi::*;
use crate::attention;
use crate::devices::{self, Device};
use crate::epoll::{self, InSets};
use crate::file_system::{self, *};
use crate::generated::{Generated, Text};
use crate::inotify;
use crate::mounts::{self, Location, Type, put_in_front};
use crate::pipe::End;
use crate::process::{self, Contents, Process};
use crate::program::{Input, Output};
use crate::settings::limit;
use crate::sync::{Field, Lock};
use crate::thread::{Thread, current};
use crate::watchers::{ALWAYS, Watchers, with_other_names};
use crate::{Error, Result, followers, heap, host, locks, names};
use alloc::boxed::Box;
use core::fmt::Write;
use core::ptr;
use core::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::{Relaxed, SeqCst}};

mod list;
mod open;
mod table;
pub mod writers;

pub use open::{OpenHow, open, open_device, open_directory, open_program, open_queue};
pub use table::{FileTable, InUse, MAX_FILES};
use writers::Role;

/// Writes go to the disk before the call returns. The first one is also about the
/// file's attributes. O_SYNC includes the bit of O_DSYNC.
pub const O_DSYNC: u32 = 0o10000;
/// Open it only as a place in the tree of files.
pub const O_PATH: u32 = 0o10000000;
pub const O_NOATIME: u32 = 0o1000000;
/// The file has no name. Linux's O_TMPFILE is this one and O_DIRECTORY.
pub const O_NAMELESS: u32 = 0o20000000;
/// For a pipe: each write is a packet. For other files, it has no effect here.
pub const O_DIRECT: u32 = 0o40000;
pub const O_ASYNC: u32 = 0o20000;
/// Every program can use large files. Only `fcntl` shows this flag.
pub const O_LARGEFILE: u32 = 0o100000;

/// The most that one call transfers, so that the result fits. It is the same on Linux.
pub const MAX_TRANSFER: u32 = 0x7fff_f000;

/// The flags that `fcntl` can change.
const CHANGEABLE: u32 = O_APPEND | O_NONBLOCK | O_DIRECT | O_NOATIME;

pub const SEEK_DATA: i32 = 3;
pub const SEEK_HOLE: i32 = 4;

/// An open file. Several numbers, also in different processes, can refer to the
/// same one. They then share the position and the flags.
#[repr(C)]
pub struct OpenFile {
    /// How many numbers and calls use it.
    users: AtomicU32,
    flags: AtomicU32,
    target: Target,
    /// The file itself. What has no name, such as most pipes, is in a file system that
    /// only the kernel knows.
    pub file: Location,
    /// How to find it.
    name: Name,
    position: Lock<Position>,
    /// Where it is in epoll sets.
    pub in_sets: Lock<InSets>,
    /// Who gets a signal when something happens. Only remembered: nobody sends it.
    pub signals: Lock<Signals>,
    /// As set by F_SET_RW_HINT.
    pub write_hint: Field<u64>,
    /// There were locks on the file that belong to this open file.
    pub has_locks: AtomicBool,
    /// What writers.rs knows about it.
    role: Role,
    /// Whether a program has opened it by its name. Then inotify is about reading and closing
    /// it as well.
    is_opened: AtomicBool,
    /// Follower generation in which this open file last recorded a write, so tight write loops skip locking.
    last_noted: AtomicU64,
}

/// What it does. This can be something else than the file's kind says.
#[repr(C, u32)]
enum Target {
    File,
    Directory,
    Pipe(End),
    Device(Device),
    Special(&'static dyn Special),
    /// `/proc/PID/mem`: the positions are addresses.
    Memory(Contents),
    /// It is only a place in the tree of files (O_PATH).
    Nothing,
}

/// Where an open file was found, for the symlinks in `/proc/self/fd`.
pub enum Name {
    /// It has none, or it knows by itself where it is.
    None,
    /// This name in a directory.
    In(Location, Box<[u8]>),
    /// Something that is not in the tree.
    Fixed(Box<[u8]>),
}

/// As set by F_SETOWN and F_SETSIG.
#[derive(Clone, Copy, Default)]
pub struct Signals {
    /// A process, or minus a process group.
    pub owner: i32,
    /// The owner is a thread.
    pub is_thread: bool,
    pub signal: i32,
}

/// What kind of special file it is, to get from `dyn Special` back to the type.
/// Whoever adds a kind of file adds it here.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum SpecialKind {
    Socket,
    Epoll,
    Event,
    Timer,
    Signals,
    Watches,
    Process,
    TerminalMaster,
    Terminal,
    Queue,
}

impl SpecialKind {
    /// Does O_ASYNC have a meaning for it?
    fn has_signals(self) -> bool {
        use SpecialKind::*;
        matches!(self, Socket | Terminal | TerminalMaster | Watches)
    }

    /// What `/proc/self/fd` calls it. The others have names of their own.
    fn name(self) -> &'static str {
        match self {
            SpecialKind::Socket
            | SpecialKind::TerminalMaster
            | SpecialKind::Terminal
            | SpecialKind::Queue => "",
            SpecialKind::Epoll => "anon_inode:[eventpoll]",
            SpecialKind::Event => "anon_inode:[eventfd]",
            SpecialKind::Timer => "anon_inode:[timerfd]",
            SpecialKind::Signals => "anon_inode:[signalfd]",
            SpecialKind::Watches => "anon_inode:inotify",
            SpecialKind::Process => "anon_inode:[pidfd]",
        }
    }
}

/// An open file that is not in a file system, and has a module of its own: a
/// socket, an epoll set, one end of a terminal. Several threads can use it at
/// once, so it has locks of its own.
///
/// It is in kernel memory and holds a pointer to its functions. That stays valid
/// in a saved container, because only the same build of the kernel can load it.
pub trait Special: Sync {
    fn kind(&self) -> SpecialKind;

    /// Reads what there is, up to the room in `to`. If there is nothing, it waits,
    /// or fails with EAGAIN if it may not. Writing nothing means the end.
    fn read(&self, _to: &mut Output, _can_wait: bool) -> Result<()> {
        Err(Error(EINVAL))
    }

    /// Takes bytes from `from`. An error means that it took nothing, also if it has looked
    /// at the data. But if it is interrupted while it waits, it fails with EINTR and
    /// leaves in `Thread::progress` how much it has taken. When the call is made again, it
    /// begins by skipping that.
    fn write(&self, _from: &mut Input, _can_wait: bool) -> Result<()> {
        Err(Error(EINVAL))
    }

    /// What is the case now: POLLIN, POLLOUT, POLLHUP and so on, whether or not
    /// somebody asked for it. It never waits, and changes nothing.
    fn poll(&self) -> i32;

    /// Who wants to know when that changes. After every change, call `notify` on
    /// it. See watchers.rs, which can also do the waiting for `read` and `write`.
    fn watchers(&self) -> &Watchers;

    /// Adds what `/proc/self/fdinfo` says about it, after the lines that all files have.
    fn add_details(&self, _text: &mut crate::generated::Text) {}

    /// It is open now, with a file of this number, as `fstat` returns it.
    fn note_number(&self, _number: u32) {}

    /// Who gets signals about it. See F_SETOWN.
    fn set_owner(&self, _owner: Signals) {}

    /// Linux's `ioctl`.
    fn control(&self, _request: u32, _argument: i64) -> Result<i64> {
        Err(Error(crate::abi::ENOTTY))
    }

    /// The last user has closed it. It releases its own memory.
    fn close(&'static self);
}

#[repr(C)]
struct Position {
    offset: u64,
    /// Whether the time of the last read was already updated.
    read_noted: bool,
    /// For a directory that is being read: the last name that was returned.
    after: list::LastName,
    /// For a file in `/proc` or the like: what it said when somebody last began to read it.
    text: Option<Text>,
}

/// The two halves of O_RDONLY, O_WRONLY and O_RDWR. O_ACCMODE itself is neither, for
/// programs that only want to use `ioctl`.
pub fn reads(flags: u32) -> bool {
    (flags & O_ACCMODE).wrapping_add(1) & 1 != 0
}

pub fn writes(flags: u32) -> bool {
    (flags & O_ACCMODE).wrapping_add(1) & 2 != 0
}

fn now() -> Time {
    host::now(CLOCK_REALTIME)
}

// --- Creating and closing -----------------------------------------------------------

impl OpenFile {
    /// Creates an open file with one user.
    fn create(target: Target, file: Location, name: Name, flags: u32) -> Result<&'static OpenFile> {
        let is_writer = matches!(target, Target::File) && writes(flags);
        Self::create_as(if is_writer { Role::Writes } else { Role::Reads }, target, file, name, flags)
    }

    fn create_as(
        role: Role,
        target: Target,
        file: Location,
        name: Name,
        flags: u32,
    ) -> Result<&'static OpenFile> {
        let position = Position { offset: 0, read_noted: false, after: list::LastName::NONE, text: None };
        let this = OpenFile {
            users: AtomicU32::new(1),
            flags: AtomicU32::new(flags),
            target,
            file,
            name,
            position: Lock::new(position),
            in_sets: Lock::new(InSets::NONE),
            signals: Lock::new(Signals::default()),
            write_hint: Field::new(0),
            has_locks: AtomicBool::new(false),
            role,
            is_opened: AtomicBool::new(false),
            last_noted: AtomicU64::new(0),
        };
        let memory = heap::allocate(size_of::<OpenFile>())?.cast::<OpenFile>();
        writers::add(&this.file, role).inspect_err(|_| heap::release(memory.cast(), size_of::<Self>()))?;
        unsafe {
            memory.write(this);
            Ok(&*memory)
        }
    }

    /// Like `create`. If this fails, it closes a special file.
    fn create_or_close(target: Target, file: Location, name: Name, flags: u32) -> Result<&'static OpenFile> {
        let special = if let Target::Special(special) = target { Some(special) } else { None };
        Self::create(target, file, name, flags).inspect_err(|_| {
            if let Some(special) = special {
                special.close();
            }
        })
    }

    /// For the host, to read a file.
    pub fn for_reading(file: Location) -> Result<&'static OpenFile> {
        Self::create(Target::File, file, Name::None, O_RDONLY)
    }

    /// For the host, to write to a file that it creates.
    pub fn for_host(file: Location) -> Result<&'static OpenFile> {
        Self::create(Target::File, file, Name::None, O_WRONLY)
    }

    /// For a process's current directory.
    pub fn for_directory(file: Location) -> Result<&'static OpenFile> {
        if file.kind != Kind::Directory {
            return Err(Error(ENOTDIR));
        }
        Self::create(Target::Directory, file, Name::None, O_RDONLY)
    }

    /// For the modules that implement [`Special`]. If this fails, `file` still
    /// belongs to the caller.
    pub fn for_special(file: &'static dyn Special, flags: u32) -> Result<&'static OpenFile> {
        let internal = mounts::internal();
        let place = match file.kind() {
            SpecialKind::Socket => {
                let place = internal.create(&internal.sockets, New::Socket, 0o777)?;
                file.note_number(place.node as u32);
                place
            }
            _ => internal.nameless.clone(),
        };
        Self::create(Target::Special(file), place, Name::None, flags)
    }

    /// Both ends of a new pipe.
    fn for_pipe(flags: u32) -> Result<[InUse; 2]> {
        let internal = mounts::internal();
        let file = internal.create(&internal.pipes, New::Pipe, 0o600)?;
        let (reader, writer) = End::pair();
        // Only writing makes packets.
        let for_reading = O_RDONLY | flags & !O_DIRECT;
        let reader = Self::create(Target::Pipe(reader), file.clone(), Name::None, for_reading)?;
        let reader = InUse::new(reader);
        let writer = Self::create(Target::Pipe(writer), file, Name::None, O_WRONLY | flags)?;
        Ok([reader, InUse::new(writer)])
    }

    /// A file in memory that has no place in the tree, for `memfd_create`.
    pub fn for_memory(name: &[u8], permissions: u32, seals: u32) -> Result<InUse> {
        let internal = mounts::internal();
        let file = internal.create(&internal.memory, New::File, permissions)?;
        internal.memory_files.prepare_memory(file.node, seals);
        let name = Name::Fixed(name.into());
        Self::create_as(Role::Made, Target::File, file, name, O_RDWR | O_LARGEFILE).map(InUse::new)
    }

    /// One more user.
    pub fn share(&'static self) -> &'static OpenFile {
        self.users.fetch_add(1, SeqCst);
        self
    }

    /// How many there are right now.
    pub fn users(&self) -> u32 {
        self.users.load(SeqCst)
    }

    /// One user less. The last one closes the file.
    pub fn release(&'static self) {
        if self.users.fetch_sub(1, SeqCst) > 1 {
            return;
        }
        self.tell(if writes(self.flags()) { inotify::CLOSED_AFTER_WRITING } else { inotify::CLOSED });
        if writes(self.flags()) {
            self.note_write();
        }
        epoll::forget(self);
        if self.has_locks.load(SeqCst) {
            locks::remove_all_of(&self.file, locks::Owner::file(self));
        }
        if let Target::Special(file) = self.target {
            file.close();
        }
        writers::remove(&self.file, self.role);
        let this = ptr::from_ref(self).cast_mut();
        unsafe { this.drop_in_place() };
        heap::release(this.cast(), size_of::<Self>());
    }

    #[inline(always)]
    pub fn flags(&self) -> u32 {
        self.flags.load(SeqCst)
    }

    /// For F_SETFL.
    pub fn change_flags(&self, flags: u32) -> Result<()> {
        let is_pipe = matches!(self.target, Target::Pipe(_));
        if flags & O_DIRECT != 0 && !is_pipe && !self.is_file() {
            return Err(Error(EINVAL));
        }
        let changeable = CHANGEABLE | if self.has_signals() { O_ASYNC } else { 0 };
        self.flags.store(self.flags() & !changeable | flags & changeable, SeqCst);
        Ok(())
    }

    /// Does O_ASYNC have a meaning for it? Nobody sends SIGIO, but programs can ask for it.
    pub fn has_signals(&self) -> bool {
        match self.target {
            Target::Special(file) => file.kind().has_signals(),
            _ => matches!(self.target, Target::Pipe(_)),
        }
    }

    /// Turns one flag on or off, for `ioctl` with FIONBIO and FIOASYNC.
    pub fn set_flag(&self, flag: u32, is_on: bool) {
        match is_on {
            true => self.flags.fetch_or(flag, SeqCst),
            false => self.flags.fetch_and(!flag, SeqCst),
        };
    }

    /// Is it only a place in the tree of files? Most calls do not work on it then.
    #[inline(always)]
    pub fn is_only_place(&self) -> bool {
        matches!(self.target, Target::Nothing)
    }

    /// The special file that this is, if it is one.
    pub fn special(&self) -> Option<&'static dyn Special> {
        match self.target {
            Target::Special(file) => Some(file),
            _ => None,
        }
    }

    /// The same as a `T`, which has to be the type that belongs to this kind.
    pub fn special_of<T: Special>(&self, kind: SpecialKind) -> Option<&'static T> {
        let file = self.special().filter(|file| file.kind() == kind)?;
        Some(unsafe { &*ptr::from_ref(file).cast::<T>() })
    }

    /// Where it is in a file system, unless it is something without a file, such as a
    /// socket.
    pub fn location(&self) -> Option<&Location> {
        let has_none = self.file.mount.is_internal() && !self.is_file();
        if has_none { None } else { Some(&self.file) }
    }

    pub fn is_write_only(&self) -> bool {
        self.flags() & O_ACCMODE == O_WRONLY
    }

    /// The pipe that this is an end of, if it is one.
    pub fn pipe(&self) -> Option<&End> {
        match &self.target {
            Target::Pipe(end) => Some(end),
            _ => None,
        }
    }

    pub fn device(&self) -> Option<Device> {
        if let Target::Device(device) = self.target { Some(device) } else { None }
    }

    pub fn directory(&self) -> Result<&Location> {
        if self.file.kind == Kind::Directory { Ok(&self.file) } else { Err(Error(ENOTDIR)) }
    }

    pub fn is_directory(&self) -> bool {
        matches!(self.target, Target::Directory)
    }

    /// Is this an ordinary file, open for reading or writing?
    pub fn is_file(&self) -> bool {
        matches!(self.target, Target::File)
    }

    /// Is it `/dev/zero`, or another file with its number?
    pub fn is_zero_device(&self) -> bool {
        matches!(self.target, Target::Device(Device::Zero))
    }

    pub fn attributes(&self) -> Result<Attributes> {
        self.file.attributes(self.file.node)
    }

    /// Does `st_mode` say what kind of file it is? Linux has no word for some kinds.
    pub fn has_kind(&self) -> bool {
        !self.file.is_same_file(&mounts::internal().nameless)
    }

    /// Which of `events` are the case now. POLLERR and POLLHUP always count.
    pub fn poll(&self, events: i32) -> i32 {
        let state = match &self.target {
            Target::Pipe(end) => end.poll(),
            Target::Special(file) => file.poll(),
            Target::File => self.poll_generated().map_or(POLLIN | POLLOUT, |(state, _)| state),
            // Everything else never waits.
            _ => POLLIN | POLLOUT,
        };
        with_other_names(state) & (events | ALWAYS)
    }

    /// The same for a file that the kernel makes up, with who wants to know when that changes.
    fn poll_generated(&self) -> Option<(i32, &Watchers)> {
        let files = self.file.mount.instance.generated?;
        let was_read = self.position.lock().text.is_some();
        Some((files.poll(self.file.node, was_read)?, &files.watchers))
    }

    /// Who wants to know when the result of `poll` changes. `None` if it never does.
    pub fn watchers(&self) -> Option<&Watchers> {
        match &self.target {
            Target::Pipe(end) => Some(end.watchers()),
            Target::Special(file) => Some(file.watchers()),
            Target::File => self.poll_generated().map(|(_, watchers)| watchers),
            _ => None,
        }
    }

    /// Writes what `/proc/self/fd` says about the file to the end of a buffer.
    /// Returns where it begins.
    pub fn describe(&self, root: &Location, buffer: &mut [u8]) -> Result<usize> {
        let end = buffer.len();
        if self.file.kind == Kind::Directory
            && let Ok((start, _)) = self.file.path(root, buffer, end)
        {
            return Ok(start);
        }
        let node = self.file.number();
        let mut text = ShortText::new();
        let result = match (&self.name, &self.target) {
            (Name::Fixed(name), _) => return put_before(buffer, end, name),
            (Name::In(directory, name), _) => return self.describe_place(directory, name, root, buffer),
            (_, Target::Special(file)) if !file.kind().name().is_empty() => {
                return put_before(buffer, end, file.kind().name().as_bytes());
            }
            (_, Target::Special(_)) => write!(text, "socket:[{node}]"),
            (_, Target::Pipe(_)) => write!(text, "pipe:[{node}]"),
            _ => return self.file.path(root, buffer, end).map(|(start, _)| start),
        };
        result.map_err(|_| Error(EINVAL))?;
        put_before(buffer, end, text.bytes())
    }

    /// The path of a file that somebody has opened by this name in a directory.
    fn describe_place(&self, directory: &Location, name: &[u8], root: &Location, buffer: &mut [u8]) -> Result<usize> {
        let mut end = buffer.len();
        let new_name = self.name_in(directory, name);
        if new_name.is_none() {
            end = put_before(buffer, end, b" (deleted)")?;
        }
        if directory.shown_name().is_some() {
            // It is where the container has the mount, whatever it is called behind that.
            return put_before(buffer, end, &directory.mount.path);
        }
        let start = put_in_front(buffer, end, new_name.as_deref().unwrap_or(name))?;
        let (start_of_directory, _) = directory.path(root, buffer, start)?;
        // The path of `/` is a slash, and there is one already.
        let is_root = start_of_directory + 1 == start;
        Ok(if is_root { start } else { start_of_directory })
    }

    /// Tells whoever watches the file, if a program has opened it.
    fn tell(&self, what: u32) {
        if self.is_opened.load(SeqCst) {
            inotify::tell(&self.file, &self.name, what, || match &self.name {
                Name::In(directory, name) => self.name_in(directory, name),
                _ => None,
            });
        }
    }

    /// Tells whoever follows the changes of the file system that this one has other contents.
    #[inline]
    fn note_write(&self) {
        if !followers::any() {
            return;
        }
        let turn = followers::generation();
        if self.last_noted.load(Relaxed) == turn {
            return;
        }
        if let Name::In(directory, name) = &self.name {
            followers::note_write(directory, self.file.node, name);
            self.last_noted.store(turn, Relaxed);
        }
    }

    /// The name that the file has now in the directory where somebody opened it. Programs rename
    /// files that are open, for example when a log gets too long.
    fn name_in(&self, directory: &Location, name: &[u8]) -> Option<Box<[u8]>> {
        // Somebody may have put another file there.
        let there = directory.lookup(directory.node, name);
        if there.is_ok_and(|(node, kind)| directory.sibling(node, kind).topmost().is_same_file(&self.file)) {
            return Some(name.into());
        }
        let is_elsewhere = self.file.device() != directory.device() || directory.shown_name().is_some();
        if is_elsewhere || self.attributes().ok()?.links == 0 {
            return None;
        }
        let mut found = None;
        let mut look = |entry: file_system::Entry| {
            if entry.node == self.file.node {
                found = Some(entry.name.into());
            }
            found.is_none()
        };
        directory.list(directory.node, b"", &mut look).ok()?;
        found
    }
}

/// Writes a text so that it ends at `end`. Returns where it begins.
fn put_before(buffer: &mut [u8], end: usize, text: &[u8]) -> Result<usize> {
    let start = end.checked_sub(text.len()).ok_or(Error(ENAMETOOLONG))?;
    buffer[start..end].copy_from_slice(text);
    Ok(start)
}

/// For numbers in texts.
pub struct ShortText {
    text: [u8; 64],
    len: usize,
}

impl ShortText {
    pub fn new() -> Self {
        Self { text: [0; 64], len: 0 }
    }

    pub fn bytes(&self) -> &[u8] {
        &self.text[..self.len]
    }
}

impl Write for ShortText {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        let to = self.text.get_mut(self.len..self.len + text.len()).ok_or(core::fmt::Error)?;
        to.copy_from_slice(text.as_bytes());
        self.len += text.len();
        Ok(())
    }
}

// --- Reading and writing ------------------------------------------------------------

impl OpenFile {
    /// Reads at the position, and moves it.
    #[inline(always)]
    pub fn read(&self, to: &mut Output) -> Result<()> {
        self.read_with(self.flags(), to)
    }

    /// The same for a call with other flags than those of the file.
    pub fn read_with(&self, flags: u32, to: &mut Output) -> Result<()> {
        if !reads(flags) {
            return Err(Error(EBADF));
        }
        let can_wait = flags & O_NONBLOCK == 0;
        match &self.target {
            Target::File => {
                if let Some(files) = self.file.mount.instance.generated {
                    return self.read_text(files, None, to);
                }
                let mut position = self.position.lock();
                let before = to.written();
                let start = position.offset;
                self.read_file(start, to, &mut position.read_noted)?;
                position.offset += (to.written() - before) as u64;
                Ok(())
            }
            Target::Pipe(end) => end.pipe.read(to, can_wait),
            Target::Device(device) => devices::read(*device, to),
            Target::Special(file) => file.read(to, can_wait),
            Target::Memory(contents) => {
                // This can take a while, so it is done without the lock.
                let (start, before) = (self.position(), to.written());
                contents.read_at(start, to)?;
                self.position.lock().offset = start + (to.written() - before) as u64;
                Ok(())
            }
            Target::Directory => Err(Error(EISDIR)),
            Target::Nothing => Err(Error(EBADF)),
        }
    }

    /// Reads at another position, and leaves the one of the file alone.
    pub fn read_at(&self, position: u64, flags: u32, to: &mut Output) -> Result<()> {
        self.check_position()?;
        if !reads(flags) {
            return Err(Error(EBADF));
        }
        match &self.target {
            Target::File => match self.file.mount.instance.generated {
                Some(files) => self.read_text(files, Some(position), to),
                None => self.read_file(position, to, &mut false),
            },
            Target::Memory(contents) => contents.read_at(position, to),
            _ => self.read_with(flags, to),
        }
    }

    /// Reads a file that the kernel makes up. At the start of the file, it says something new.
    /// After that, the program gets the rest of the same text.
    fn read_text(&self, files: &Generated, position: Option<u64>, to: &mut Output) -> Result<()> {
        // The text can be about this very file and its position, so it is written without the lock.
        let is_at_start = position.unwrap_or_else(|| self.position()) == 0;
        let is_new = is_at_start || self.position.lock().text.is_none();
        let new = if is_new { Some(files.text(self.file.node)?) } else { None };
        let mut state = self.position.lock();
        if new.is_some() {
            state.text = new;
        }
        let start = position.unwrap_or(state.offset) as usize;
        let rest = state.text.as_ref().and_then(|text| text.bytes().get(start..)).unwrap_or(&[]);
        let count = rest.len().min(to.room());
        to.write(&rest[..count])?;
        if position.is_none() {
            state.offset += count as u64;
        }
        Ok(())
    }

    fn read_file(&self, position: u64, to: &mut Output, read_noted: &mut bool) -> Result<()> {
        check_range(position, to.room())?;
        if to.room() == 0 {
            return Ok(());
        }
        let before = to.written();
        let mut result = self.file.read(position, to);
        if result == Err(Error(EFAULT)) && to.limit_to_usable() {
            // As on Linux, the program gets what fits before the page that it may not use.
            let position = position + (to.written() - before) as u64;
            result = self.file.read(position, to);
        }
        if to.written() == before {
            result?;
        } else {
            self.tell(inotify::READ);
        }
        if !*read_noted {
            self.note_read();
            *read_noted = true;
        }
        Ok(())
    }

    /// Updates the time of the last read, but only if the file changed since the
    /// last time. This is what Linux does by default, and it saves many writes.
    fn note_read(&self) {
        const DAY: Time = 24 * 3600 * 1_000_000_000;
        if self.flags() & O_NOATIME != 0 || self.file.check_writable().is_err() {
            return;
        }
        let Ok(attributes) = self.file.attributes(self.file.node) else { return };
        let now = now();
        if attributes.read <= attributes.modified
            || attributes.read <= attributes.changed
            || now - attributes.read >= DAY
        {
            let changes = Changes { read: Some(now), ..Changes::default() };
            // A read-only file system has no such times.
            let _ = self.file.set_attributes(&changes);
        }
    }

    /// Writes everything at the position, and moves it. If this fails, `from.taken()`
    /// says how much was written before that.
    #[inline(always)]
    pub fn write(&self, who: &Process, from: &mut Input) -> Result<()> {
        self.write_with(who, self.flags(), from)
    }

    /// The same for a call with other flags than those of the file.
    pub fn write_with(&self, who: &Process, flags: u32, from: &mut Input) -> Result<()> {
        if !writes(flags) {
            return Err(Error(EBADF));
        }
        let can_wait = flags & O_NONBLOCK == 0;
        match &self.target {
            Target::File => {
                let mut position = self.position.lock();
                let start = if flags & O_APPEND != 0 {
                    file_system::Position::End
                } else {
                    file_system::Position::At(position.offset)
                };
                check_range(position.offset, from.left())?;
                position.offset = self.write_file(who, start, flags, from)?.unwrap_or(position.offset);
                position.read_noted = false;
                Ok(())
            }
            Target::Pipe(end) => {
                let progress = &current().progress;
                from.skip(progress.replace(0) as usize);
                let result = end.pipe.write(from, flags & O_DIRECT != 0, can_wait);
                if result == Err(Error(EINTR)) {
                    progress.set(from.taken());
                }
                result
            }
            Target::Device(device) => devices::write(*device, from),
            Target::Special(file) => {
                let before = from.clone();
                file.write(from, can_wait).inspect_err(|_| *from = before)
            }
            Target::Memory(contents) => {
                let (start, before) = (self.position(), from.taken());
                contents.write_at(start, from)?;
                self.position.lock().offset = start + (from.taken() - before) as u64;
                Ok(())
            }
            Target::Directory | Target::Nothing => Err(Error(EBADF)),
        }
    }

    pub fn write_at(&self, who: &Process, position: u64, flags: u32, from: &mut Input) -> Result<()> {
        self.check_position()?;
        if !writes(flags) {
            return Err(Error(EBADF));
        }
        match &self.target {
            Target::File => {
                // This looks wrong, but it is what Linux does.
                let is_at_end = flags & O_APPEND != 0;
                check_range(position, from.left())?;
                let start =
                    if is_at_end { file_system::Position::End } else { file_system::Position::At(position) };
                self.write_file(who, start, flags, from).map(drop)
            }
            Target::Memory(contents) => contents.write_at(position, from),
            _ => self.write_with(who, flags, from),
        }
    }

    /// Returns the position after what was written, if there was anything.
    fn write_file(
        &self,
        who: &Process,
        start: file_system::Position,
        flags: u32,
        from: &mut Input,
    ) -> Result<Option<u64>> {
        if from.left() == 0 {
            return Ok(None);
        }
        // `from` only counts what was written. After an error, that is nothing, even if
        // the file system has looked at some of it.
        let mut data = from.clone();
        let limit = size_limit(who);
        if limit != u64::MAX {
            let start = match start {
                file_system::Position::At(start) => start,
                file_system::Position::End => self.attributes()?.size,
            };
            check_size_limit(limit, start.saturating_add(1))?;
            data.limit((limit - start).min(MAX_TRANSFER as u64) as usize);
        }
        // As on Linux, what comes before a page that the program may not use is written.
        if !data.limit_to_usable() {
            return Err(Error(EFAULT));
        }
        names::remove_rights(who, &self.file)?;
        let end = self.write_in_steps(start, &mut data)?;
        self.note_write();
        from.skip((data.taken() - from.taken()) as usize);
        if flags & O_DSYNC != 0 {
            self.file.sync()?;
        }
        Ok(end)
    }

    /// Between two steps, others can use the file system, and the disk can catch up. Otherwise the
    /// data of a large write would all be in the kernel's memory at the same time. Returns the
    /// position after what was written.
    fn write_in_steps(&self, start: file_system::Position, from: &mut Input) -> Result<Option<u64>> {
        const STEP: usize = 8 << 20;
        let mut end = None;
        while from.left() > 0 && (end.is_none() || !attention::is_told_to_end(current())) {
            let mut step = from.clone();
            step.limit(STEP);
            let place = match (start, end) {
                (file_system::Position::At(_), Some(end)) => file_system::Position::At(end),
                _ => start,
            };
            match self.file.write(place, &mut step, now()) {
                Ok(position) => end = Some(position),
                // What was written before that counts.
                Err(_) if end.is_some() => break,
                Err(error) => return Err(error),
            }
            from.skip((step.taken() - from.taken()) as usize);
            if step.left() > 0 {
                break;
            }
        }
        Ok(end)
    }

    /// Writes everything to the end of the file, for the host.
    pub fn append(&self, from: &mut Input) -> Result<()> {
        while from.left() > 0 {
            self.write_in_steps(file_system::Position::End, from)?;
        }
        Ok(())
    }

    /// Fails if this has no positions, like a pipe.
    pub fn check_position(&self) -> Result<()> {
        match self.target {
            Target::Pipe(_) | Target::Special(_) => Err(Error(ESPIPE)),
            Target::Nothing => Err(Error(EBADF)),
            _ => Ok(()),
        }
    }

    /// Where the next `read` or `write` begins.
    pub fn position(&self) -> u64 {
        self.position.lock().offset
    }

    /// For a file that has positions.
    pub fn set_position(&self, offset: u64) -> Result<()> {
        if self.is_file() {
            self.position.lock().offset = offset;
        }
        Ok(())
    }

    pub fn seek(&self, offset: i64, whence: i32) -> Result<i64> {
        if !(SEEK_SET..=SEEK_HOLE).contains(&whence) {
            return Err(Error(EINVAL));
        }
        match self.target {
            Target::File | Target::Directory => {}
            Target::Memory(_) if whence > SEEK_CUR => return Err(Error(EINVAL)),
            // Linux accepts it, and does nothing.
            Target::Device(_) => return Ok(0),
            Target::Special(file) if !file.kind().name().is_empty() => return Ok(0),
            _ => self.check_position()?,
        }
        let file = &self.file;
        let mut position = self.position.lock();
        let is_directory = self.is_directory();
        let base = match whence {
            SEEK_SET => 0,
            SEEK_CUR => position.offset as i64,
            SEEK_END if is_directory => match file.mount.instance.kind {
                Type::MEMORY | Type::TERMINALS => return Err(Error(EINVAL)),
                // Behind all entries, as on ext4.
                Type::LAYERS | Type::VOLUME => i64::MAX,
                _ => 0,
            },
            _ if is_directory => return Err(Error(EINVAL)),
            SEEK_END => file.attributes(file.node)?.size as i64,
            _ => {
                let size = file.attributes(file.node)?.size;
                let start = u64::try_from(offset).ok().filter(|&start| start < size).ok_or(Error(ENXIO))?;
                let wanted = if whence == SEEK_DATA { Region::Data } else { Region::Hole };
                let found = file.find(start, wanted)?.ok_or(Error(ENXIO))?;
                position.offset = found;
                return Ok(found as i64);
            }
        };
        let new = base.checked_add(offset).filter(|&new| new >= 0).ok_or(Error(EINVAL))?;
        if is_directory {
            position.move_to_entry(file, new as u64)?;
        }
        position.offset = new as u64;
        Ok(new)
    }

    /// How many bytes a `read` could return now, for FIONREAD. For what has no answer to
    /// that, it fails like any other request to it.
    pub fn waiting_bytes(&self) -> Result<i32> {
        match &self.target {
            Target::Pipe(end) => Ok(end.pipe.len() as i32),
            Target::File => Ok((self.attributes()?.size as i64 - self.position() as i64) as i32),
            _ => Err(Error(ENOTTY)),
        }
    }

    pub fn truncate(&self, who: &Process, size: i64) -> Result<()> {
        if self.is_only_place() {
            return Err(Error(EBADF));
        }
        let size = u64::try_from(size).map_err(|_| Error(EINVAL))?;
        if matches!(self.target, Target::Memory(_)) && writes(self.flags()) {
            return Ok(()); // This has no effect, as for all files in `/proc`.
        }
        if !self.is_file() || !writes(self.flags()) {
            return Err(Error(EINVAL));
        }
        check_growth(who, &self.file, size)?;
        names::remove_rights(who, &self.file)?;
        resize(&self.file, size)
    }

    pub fn sync(&self) -> Result<()> {
        match &self.target {
            Target::File | Target::Directory => self.file.sync(),
            Target::Nothing => Err(Error(EBADF)),
            _ => Err(Error(EINVAL)),
        }
    }
}

/// The whole of a program's `write`. Returns how much was written.
pub fn write(thread: &'static Thread, file: &OpenFile, flags: u32, from: &mut Input) -> Result<u32> {
    let result = file.write_with(thread.process(), flags, from);
    finish_write(thread, result, from)
}

/// Somebody has written to a pipe or socket that nobody reads from.
pub fn send_broken_pipe(thread: &'static Thread) {
    process::signal_caller(thread, SIGPIPE);
}

/// How large a process may make files (RLIMIT_FSIZE).
fn size_limit(who: &Process) -> u64 {
    who.settings.lock().limits[limit::FILE_SIZE].soft
}

/// Fails if a file must not get this large. The program also gets a signal for that.
fn check_size_limit(limit: u64, size: u64) -> Result<()> {
    if size <= limit {
        return Ok(());
    }
    process::signal_caller(current(), SIGXFSZ);
    Err(Error(EFBIG))
}

/// Checks whether a process may give a file another size.
pub fn check_growth(who: &Process, file: &Location, size: u64) -> Result<()> {
    let limit = size_limit(who);
    if limit == u64::MAX || size <= file.attributes(file.node)?.size {
        return Ok(());
    }
    check_size_limit(limit, size)
}

/// How much of `len` bytes from `start` on a process may write.
pub fn limit_len(who: &Process, start: u64, len: u64) -> Result<u64> {
    let limit = size_limit(who);
    check_size_limit(limit, start.saturating_add(1))?;
    Ok(len.min(limit - start))
}

/// Turns the end of a write into what the program gets. Also for sockets.
pub fn finish_write(thread: &'static Thread, result: Result<()>, from: &Input) -> Result<u32> {
    let taken = from.taken();
    match result {
        Ok(()) => return Ok(taken),
        Err(Error(EPIPE)) => send_broken_pipe(thread),
        // Whether the call goes on or returns its progress depends on the signal.
        Err(Error(EINTR)) => return Err(Error(EINTR)),
        Err(_) => {}
    }
    if taken > 0 { Ok(taken) } else { Err(result.unwrap_err()) }
}

/// The position after a read or write has to fit into a signed number, even if there is
/// less to read.
fn check_range(position: u64, len: usize) -> Result<()> {
    let end = position.checked_add(len as u64);
    if end.is_some_and(|end| end <= i64::MAX as u64) { Ok(()) } else { Err(Error(EINVAL)) }
}

pub fn resize(file: &Location, size: u64) -> Result<()> {
    let now = Some(now());
    let changes = Changes { size: Some(size), modified: now, changed: now, ..Changes::default() };
    file.set_attributes(&changes)
}
