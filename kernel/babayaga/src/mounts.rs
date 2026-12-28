//! Which file systems a container has, and where. And [`Location`], which stands
//! for a file that the kernel uses.
//!
//! A mount shows a file system, or a part of one, in the place of a file that is
//! already there. It counts who uses it: its container, every location in it, and
//! what is mounted on its files. The last one to go frees it, and the last mount of
//! a file system closes that.

use crate::abi::*;
use crate::container::Container;
use crate::file_system::*;
use crate::files::writers;
use crate::generated::Generated;
use crate::memory_files::{Limits, MemoryFiles};
use crate::paths::LastLink;
use crate::process::{self, HOST};
use crate::sync::{Field, Lock};
use crate::users::User;
use crate::{Error, Result, host, inotify, paths};
use alloc::{boxed::Box, sync::Arc, vec::Vec};
use core::ops::Deref;
use core::ptr;
use core::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::SeqCst};

/// What a mount does not allow. These are Linux's numbers, for `mount` and `statfs`.
pub const READ_ONLY: u32 = 1;
/// Programs do not get the rights of their owner or group.
pub const NO_SET_ID: u32 = 2;
pub const NO_DEVICES: u32 = 4;
pub const NO_PROGRAMS: u32 = 8;
/// Every use of a file counts for its time, and not only the first one of a day. That is
/// how Docker mounts `/dev`. Only for what programs are told.
pub const STRICT_TIMES: u32 = 1 << 24;
const RESTRICTIONS: u32 = READ_ONLY | NO_SET_ID | NO_DEVICES | NO_PROGRAMS | STRICT_TIMES;

/// What belongs to root belongs to whoever looks, and whatever is new belongs to root. So containers
/// can share files although their programs run as different users. Docker Desktop does the same.
pub const FAKE_OWNER: u32 = 1 << 4;
/// What the mount shows is one file, even if there is none at the moment. See [`Part::Name`].
pub const BY_NAME: u32 = 1 << 5;

/// Stands for the mount that a container's `/` is in. No mount has this number.
const NOWHERE: u32 = 1;

/// The most mounts that a container can have.
const MAX_MOUNTS: usize = 1024;

/// What a file system is called, and the number that `statfs` returns for it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Type {
    pub name: &'static str,
    pub magic: u32,
}

impl Type {
    /// How much programs should read at once, for `stat`.
    pub fn block_size(&self) -> u32 {
        if matches!(*self, Self::PROCESSES | Self::TERMINALS) { 1024 } else { 4096 }
    }

    /// The layers of an image, and those of a container.
    pub const LAYERS: Self = Self { name: "overlay", magic: 0x794c_7630 };
    pub const MEMORY: Self = Self { name: "tmpfs", magic: 0x0102_1994 };
    /// A volume. Docker has them in directories of the PC's own file system.
    pub const VOLUME: Self = Self { name: "ext4", magic: 0xef53 };
    pub const PROCESSES: Self = Self { name: "proc", magic: 0x9fa0 };
    pub const TERMINALS: Self = Self { name: "devpts", magic: 0x1cd1 };
    pub const SYSTEM: Self = Self { name: "sysfs", magic: 0x6265_6572 };
    pub const CONTROL_GROUPS: Self = Self { name: "cgroup2", magic: 0x6367_7270 };
    pub const QUEUES: Self = Self { name: "mqueue", magic: 0x1980_0202 };
    pub const PIPES: Self = Self { name: "pipefs", magic: 0x5049_5045 };
    pub const SOCKETS: Self = Self { name: "sockfs", magic: 0x534f_434b };
    /// For open files that are nothing but an open file, such as epoll sets.
    pub const NAMELESS: Self = Self { name: "anon_inodefs", magic: 0x0904_1934 };
}

/// A file system that is mounted at least once.
#[repr(C)]
pub struct Instance {
    pub files: &'static dyn FileSystem,
    pub kind: Type,
    /// Its number, for `st_dev`.
    pub device: u64,
    /// The same as `files`, for `/proc` and the like. What they can do besides is to keep a
    /// text together, and to say which open file a symlink stands for.
    pub generated: Option<&'static Generated>,
    /// Only for files in memory: the same as `files`, for what other file systems cannot
    /// do.
    pub memory_files: Option<&'static MemoryFiles>,
}

impl Instance {
    /// Takes over a file system. It is closed when the last mount goes away.
    pub fn new(files: &'static dyn FileSystem, kind: Type) -> Arc<Self> {
        Self::create(files, kind, None, None)
    }

    pub fn in_memory(files: &'static MemoryFiles, kind: Type) -> Arc<Self> {
        Self::create(files, kind, Some(files), None)
    }

    pub fn generated(files: &'static Generated, kind: Type) -> Arc<Self> {
        Self::create(files, kind, None, Some(files))
    }

    fn create(
        files: &'static dyn FileSystem,
        kind: Type,
        memory_files: Option<&'static MemoryFiles>,
        generated: Option<&'static Generated>,
    ) -> Arc<Self> {
        /// File systems have numbers that count for the whole machine. Programs that
        /// look for the end of a disk compare them, so 0 would be a bad one.
        static LAST_DEVICE: AtomicU32 = AtomicU32::new(0);
        let device = device_number(0, LAST_DEVICE.fetch_add(1, SeqCst) + 1);
        Arc::new(Self { files, kind, device, generated, memory_files })
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        inotify::end_all_in(self);
        writers::forget(self.device);
        self.files.close();
    }
}

#[repr(C)]
pub struct Mount {
    /// The same as in the instance, to get there faster.
    files: &'static dyn FileSystem,
    pub instance: Arc<Instance>,
    /// Those that it belongs to. `None` for file systems that only the kernel uses. This comes
    /// after the instance, so that the file system is closed before the use ends.
    mounts: Option<Use>,
    /// Its number, for `/proc/self/mountinfo`.
    pub number: u32,
    flags: AtomicU32,
    /// What it shows.
    root: Node,
    kind: Kind,
    /// For a [`Part::Name`]. `root` is the directory then, which programs never get to see.
    name: Option<Box<[u8]>>,
    /// The top directory of the file system. Its uses are not counted.
    top: Node,
    /// What comes first in `/proc/mounts`, such as the name of a volume.
    pub source: Box<[u8]>,
    /// Where it is, as seen from the container's `/`, and which file of the file system it
    /// shows there. Both are for `/proc/self/mountinfo`.
    pub path: Box<[u8]>,
    pub part: Box<[u8]>,
    /// See `How`.
    pub is_own: bool,
    /// What it hides: a file in another mount. Only used with the container's mounts
    /// locked.
    place: Field<Option<Place>>,
}

/// One use of a container's mounts.
#[repr(transparent)]
struct Use(&'static Mounts);

impl Use {
    fn new(mounts: &'static Mounts) -> Self {
        mounts.uses.fetch_add(1, SeqCst);
        Self(mounts)
    }
}

impl Drop for Use {
    fn drop(&mut self) {
        self.0.uses.fetch_sub(1, SeqCst);
    }
}

#[derive(Clone, Copy)]
struct Place {
    /// Counts as a use of the mount and of the node.
    mount: *const Mount,
    node: Node,
    kind: Kind,
    /// The directory that it is in. This does not count as a use.
    directory: Node,
}

/// What a mount shows of a file system.
pub enum Part {
    /// A file, or a directory with everything in it.
    File(Location),
    /// Whatever has this name in a directory. Most programs replace a file by renaming another one, and
    /// a mount of the file itself would go on showing the old one. It can also be that there is no such
    /// file yet.
    Name(Location, Box<[u8]>),
}

impl From<Location> for Part {
    fn from(file: Location) -> Self {
        Part::File(file)
    }
}

impl Part {
    /// What kind of file can hold the place for it.
    pub fn kind(&self) -> Kind {
        match self {
            Part::File(file) => file.kind,
            Part::Name(..) => Kind::File,
        }
    }
}

impl Mount {
    /// Shows a file system, or a part of it. The caller passes on its use of `root`.
    fn new(
        mounts: Option<&'static Mounts>,
        instance: Arc<Instance>,
        root: Option<(Node, Kind)>,
        name: Option<Box<[u8]>>,
        path: Box<[u8]>,
        how: How,
    ) -> Self {
        static LAST_NUMBER: AtomicU32 = AtomicU32::new(NOWHERE);
        let How { flags, source, part, is_own } = how;
        let kind_name = instance.kind.name.as_bytes();
        let files = instance.files;
        let top = files.root();
        let (root, kind) = root.unwrap_or((top, Kind::Directory));
        Self {
            files,
            instance,
            mounts: mounts.map(Use::new),
            number: LAST_NUMBER.fetch_add(1, SeqCst) + 1,
            flags: AtomicU32::new(flags & (RESTRICTIONS | FAKE_OWNER)),
            root,
            kind,
            name,
            top,
            source: if source.is_empty() { kind_name.into() } else { source.into() },
            path,
            part: if part.is_empty() { b"/" } else { part }.into(),
            is_own,
            place: Field::new(None),
        }
    }

    pub fn flags(&self) -> u32 {
        self.flags.load(SeqCst)
    }

    pub fn set_flags(&self, flags: u32) {
        self.flags.store(flags & RESTRICTIONS | self.flags() & FAKE_OWNER, SeqCst);
    }

    /// Does it show a name, and not a certain file?
    pub fn is_by_name(&self) -> bool {
        self.name.is_some()
    }

    /// Is this one that no container has?
    pub fn is_internal(&self) -> bool {
        self.mounts.is_none()
    }

    fn mounts(&self) -> Option<&'static Mounts> {
        self.mounts.as_ref().map(|mounts| mounts.0)
    }

    /// Returns once everything in the file system is safe.
    pub fn sync(&self) -> Result<()> {
        crate::shared_memory::files::write_back_all();
        self.files.sync(self.top)
    }
}

impl Drop for Mount {
    fn drop(&mut self) {
        if self.root != self.top {
            self.files.release(self.root);
        }
        if let Some(place) = self.place.get() {
            drop(place.into_location());
        }
    }
}

impl Place {
    /// Ends the use that a place stands for, or passes it on.
    fn into_location(self) -> Location {
        Location { mount: unsafe { Arc::from_raw(self.mount) }, node: self.node, kind: self.kind }
    }

    /// The place itself keeps its use.
    fn location(&self) -> Location {
        core::mem::ManuallyDrop::new(self.into_location()).deref().clone()
    }

    fn is(&self, location: &Location) -> bool {
        self.node == location.node && ptr::eq(self.mount, Arc::as_ptr(&location.mount))
    }
}

/// The mounts of a container, in the order in which they were made. The first one is
/// its `/`.
#[repr(C)]
pub struct Mounts {
    list: Lock<Vec<Arc<Mount>>>,
    /// For the nodes that something is mounted on, a bit that depends on the node. A
    /// path rarely has to look at the list because of this.
    covered: [AtomicU64; COVERED],
    /// Is there one that shows a name?
    has_names: AtomicBool,
    /// How many mounts there are, with those that are no longer in the list. Whoever has a
    /// file open keeps its mount, also after the container is gone.
    uses: AtomicU32,
}

/// Every container has about 20 mounts, so 64 bits would say yes to every third node.
const COVERED: usize = 16;

/// Which word of `covered` and which bit there.
#[inline(always)]
fn bit_for(node: Node) -> (usize, u64) {
    let mixed = (node as u32 ^ (node >> 32) as u32).wrapping_mul(0x9e37_79b1);
    ((mixed >> 22) as usize % COVERED, 1 << (mixed >> 26))
}

impl Mounts {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self {
        list: Lock::new(Vec::new()),
        covered: [const { AtomicU64::new(0) }; COVERED],
        has_names: AtomicBool::new(false),
        uses: AtomicU32::new(0),
    };

    /// `/` of a container that has its files and keeps them. Only the host knows that.
    pub fn root(&self) -> Location {
        self.first().unwrap_or_else(|| unreachable!())
    }

    /// `/` of the container, or `None` if that is gone.
    pub fn first(&self) -> Option<Location> {
        let first = self.list.lock().first().cloned();
        first.map(Location::at_root)
    }

    /// Is nothing of it left, not even in another container?
    pub fn are_unused(&self) -> bool {
        self.uses.load(SeqCst) == 0
    }

    /// The same for the host, which can ask for a container that has no files yet.
    pub fn root_for_host(&self) -> Result<Location> {
        self.list.lock().first().cloned().map(Location::at_root).ok_or(Error(ENOENT))
    }

    /// All mounts, each with the number of the one that it is in, for `/proc/mounts`.
    pub fn all(&self) -> Vec<(Arc<Mount>, u32)> {
        let list = self.list.lock();
        let above =
            |mount: &Mount| mount.place.get().map_or(NOWHERE, |place| unsafe { &*place.mount }.number);
        list.iter().map(|mount| (mount.clone(), above(mount))).collect()
    }

    /// Finds what is mounted on a file, if there is anything.
    #[inline(always)]
    fn on(&self, location: &Location) -> Option<Arc<Mount>> {
        let (word, bit) = bit_for(location.node);
        if self.covered[word].load(SeqCst) & bit == 0 { None } else { self.find(location) }
    }

    #[inline(never)]
    fn find(&self, location: &Location) -> Option<Arc<Mount>> {
        let list = self.list.lock();
        list.iter().rev().find(|mount| mount.place.get().is_some_and(|place| place.is(location))).cloned()
    }

    fn update_covered(&self, list: &[Arc<Mount>]) {
        let mut covered = [0; COVERED];
        for place in list.iter().filter_map(|mount| mount.place.get()) {
            let (word, bit) = bit_for(place.node);
            covered[word] |= bit;
        }
        // A bit that stays must not be gone in between, so each word changes as a whole.
        self.covered.iter().zip(covered).for_each(|(word, bits)| word.store(bits, SeqCst));
        self.has_names.store(list.iter().any(|mount| mount.is_by_name()), SeqCst);
    }

    /// Adds a mount in the place of a file, or as `/` if there is none.
    fn add(&self, mount: Mount, place: Option<(Location, Node)>) -> Result<()> {
        let is_directory = mount.kind == Kind::Directory && !mount.is_by_name();
        if let Some((place, _)) = &place
            && (place.kind == Kind::Directory) != is_directory
        {
            return Err(Error(ENOTDIR));
        }
        let mut list = self.list.lock();
        if list.is_empty() != place.is_none() {
            return Err(Error(EBUSY));
        }
        if list.len() == MAX_MOUNTS {
            return Err(Error(ENOSPC));
        }
        mount.place.set(place.map(|(place, directory)| {
            let place = core::mem::ManuallyDrop::new(place);
            let below = unsafe { ptr::read(&place.mount) };
            Place { mount: Arc::into_raw(below), node: place.node, kind: place.kind, directory }
        }));
        list.push(Arc::new(mount));
        self.update_covered(&list);
        Ok(())
    }

    /// Takes away what is mounted at a place. Whoever still uses something in there can go on. It
    /// fails for `/`, and if something else is mounted inside.
    pub fn remove(&self, location: &Location) -> Result<()> {
        let mount = &location.mount;
        if !location.is_mount_root() {
            return Err(Error(EINVAL));
        }
        let mut list = self.list.lock();
        let index = list.iter().position(|other| Arc::ptr_eq(other, mount)).ok_or(Error(EINVAL))?;
        let is_inside = |other: &Arc<Mount>| {
            other.place.get().is_some_and(|place| ptr::eq(place.mount, Arc::as_ptr(mount)))
        };
        if index == 0 || list.iter().any(is_inside) {
            return Err(Error(EBUSY));
        }
        let removed = list.remove(index);
        self.update_covered(&list);
        // Closing a file system can take a while.
        drop(list);
        drop(removed);
        Ok(())
    }

    /// Forgets everything except `/`. Whoever still uses something in there can go on.
    pub fn keep_first(&self) {
        let mut list = self.list.lock();
        let others = if list.is_empty() { Vec::new() } else { list.split_off(1) };
        self.update_covered(&list);
        // Closing a file system can take a while.
        drop(list);
        others.into_iter().rev().for_each(drop);
    }

    /// Forgets everything, in the end. Nobody may use the files any more.
    pub fn clear(&self) {
        let mounts = core::mem::take(&mut *self.list.lock());
        self.covered.iter().for_each(|word| word.store(0, SeqCst));
        // The last ones may be in directories of the first ones.
        mounts.into_iter().rev().for_each(drop);
    }
}

/// How to mount something, apart from what and where.
#[derive(Clone, Copy, Default)]
pub struct How<'a> {
    /// READ_ONLY and so on.
    pub flags: u32,
    /// What comes first in `/proc/mounts`. The name of the type if it is empty.
    pub source: &'a [u8],
    /// Where the file is in its file system, for a mount that only shows a part. It is also
    /// what programs are told.
    pub part: &'a [u8],
    /// Is it a file of the container itself, such as `/etc/hosts`? `docker run --read-only` is
    /// also about those, and not about volumes.
    pub is_own: bool,
}

/// Shows a file system in a directory that exists. The first one of a container
/// becomes its `/`.
pub fn mount(container: &'static Container, instance: Arc<Instance>, path: &[u8], how: How) -> Result<()> {
    mount_in(&container.mounts, instance, path, how)
}

/// The same for mounts that are not those of a container.
pub fn mount_in(mounts: &'static Mounts, instance: Arc<Instance>, path: &[u8], how: How) -> Result<()> {
    let is_first = mounts.list.lock().is_empty();
    let target = if is_first { None } else { Some(Target::find(mounts, path)?) };
    add(mounts, instance, None, None, target, how)
}

/// The top of a file system that does not have to be mounted anywhere.
pub fn top_of(instance: Arc<Instance>) -> Location {
    let how = How { source: b"none", ..How::default() };
    Location::at_root(Arc::new(Mount::new(None, instance, None, None, b"/"[..].into(), how)))
}

/// Shows one file or directory that is somewhere else already.
pub fn bind(container: &'static Container, source: impl Into<Part>, path: &[u8], how: How) -> Result<()> {
    bind_in(&container.mounts, source, path, how)
}

pub fn bind_in(mounts: &'static Mounts, source: impl Into<Part>, path: &[u8], how: How) -> Result<()> {
    let target = Target::find(mounts, path)?;
    let (source, name) = match source.into() {
        Part::File(file) => (file, None),
        Part::Name(directory, name) => (directory, Some(name)),
    };
    let instance = source.mount.instance.clone();
    let root = (source.node, source.kind);
    // The mount gets the use of the node.
    let source = core::mem::ManuallyDrop::new(source);
    drop(unsafe { ptr::read(&source.mount) });
    add(mounts, instance, Some(root), name, Some(target), how)
}

/// Shows an empty directory in place of this one.
pub fn hide(container: &'static Container, path: &[u8]) -> Result<()> {
    let owner = Owner { permissions: 0o1777, owner: 0, group: 0 };
    let nothing = MemoryFiles::create(owner, Limits::NONE, false, container.created.get())?;
    mount(
        container,
        Instance::in_memory(nothing, Type::MEMORY),
        path,
        How { flags: READ_ONLY, ..How::default() },
    )
}

fn add(
    mounts: &'static Mounts,
    instance: Arc<Instance>,
    root: Option<(Node, Kind)>,
    name: Option<Box<[u8]>>,
    target: Option<Target>,
    how: How,
) -> Result<()> {
    let (place, path) = target
        .map_or((None, b"/"[..].into()), |target| (Some((target.place, target.directory)), target.path));
    mounts.add(Mount::new(Some(mounts), instance, root, name, path, how), place)
}

/// Where something is going to be mounted.
struct Target {
    /// The file that it will hide, and the directory which that is in.
    place: Location,
    directory: Node,
    /// The path of that, without symlinks.
    path: Box<[u8]>,
}

impl Target {
    fn find(mounts: &'static Mounts, path: &[u8]) -> Result<Self> {
        let root = mounts.root();
        let found = paths::walk(&HOST, &root, path, LastLink::Follow)?;
        let mut buffer = alloc::vec![0; PATH_MAX as usize];
        let end = buffer.len();
        let place = found.file.as_ref().ok_or(Error(ENOENT))?.clone();
        let start = if found.is_ordinary() {
            let name = put_in_front(&mut buffer, end, found.name())?;
            let (start, _) = found.directory.path(&root, &mut buffer, name)?;
            // The path of `/` is a slash, and there is one already.
            if start + 1 == name { name } else { start }
        } else {
            place.path(&root, &mut buffer, end)?.0
        };
        Ok(Self { place, directory: found.directory.node, path: buffer[start..].into() })
    }
}

/// File systems that no container has, for open files without a name. So each of
/// them is a file like any other, with attributes that a program can ask for and
/// change.
pub struct Internal {
    pub pipes: Arc<Mount>,
    pub sockets: Arc<Mount>,
    /// The files of `memfd_create`.
    pub memory: Arc<Mount>,
    pub memory_files: &'static MemoryFiles,
    /// The one file that all other kinds share, such as epoll sets.
    pub nameless: Location,
}

static INTERNAL: Field<Option<&'static Internal>> = Field::new(None);

/// Set once, before anything else runs.
pub fn internal() -> &'static Internal {
    INTERNAL.get().unwrap_or_else(|| unreachable!())
}

pub fn prepare() -> Result<()> {
    let nobody = Owner { permissions: 0o755, owner: 0, group: 0 };
    let create = |kind| {
        let files = MemoryFiles::create(nobody, Limits::NONE, false, host::started())?;
        let how = How { source: b"none", ..How::default() };
        let mount = Mount::new(None, Instance::in_memory(files, kind), None, None, b"/"[..].into(), how);
        Ok((Arc::new(mount), files))
    };
    let (memory, memory_files) = create(Type::MEMORY)?;
    let (nameless, files) = create(Type::NAMELESS)?;
    let owner = Owner { permissions: 0o600, ..nobody };
    let file = files.create_of_kind(New::File, owner, host::started())?;
    let nameless = Location { mount: nameless, node: file, kind: Kind::File };
    let internal = Internal {
        pipes: create(Type::PIPES)?.0,
        sockets: create(Type::SOCKETS)?.0,
        memory,
        memory_files,
        nameless,
    };
    INTERNAL.set(Some(Box::leak(Box::new(internal))));
    Ok(())
}

impl Internal {
    /// Creates a file in one of them. It belongs to whoever makes the current call.
    pub fn create(&self, mount: &Arc<Mount>, new: New, permissions: u32) -> Result<Location> {
        let user = process::current().user.get();
        let owner = Owner { permissions, owner: user.fsuid, group: user.fsgid };
        // All of them are in memory, see `prepare`.
        let files = mount.instance.memory_files.ok_or(Error(EINVAL))?;
        let node = files.create_of_kind(new, owner, host::now(CLOCK_REALTIME))?;
        Ok(Location { mount: mount.clone(), node, kind: new.kind() })
    }
}

/// A file that the kernel uses. When this goes away, the file system is told.
#[repr(C)]
pub struct Location {
    pub mount: Arc<Mount>,
    pub node: Node,
    pub kind: Kind,
}

impl Clone for Location {
    fn clone(&self) -> Self {
        if self.node != self.mount.top {
            self.mount.files.retain(self.node);
        }
        Self { mount: self.mount.clone(), node: self.node, kind: self.kind }
    }
}

impl Drop for Location {
    fn drop(&mut self) {
        if self.node != self.mount.top {
            self.mount.files.release(self.node);
        }
    }
}

/// These come in place of the functions of the file system with the same names, because of what a mount
/// can change about its files. There are more of them in shared_memory/files.rs.
impl Location {
    fn has_fake_owner(&self) -> bool {
        self.mount.flags() & FAKE_OWNER != 0
    }

    /// The attributes of a file in this file system, as the caller of the kernel sees them.
    pub fn attributes(&self, node: Node) -> Result<Attributes> {
        let attributes = self.deref().attributes(node)?;
        let user = || process::current().user.get();
        Ok(if self.has_fake_owner() { seen_by(attributes, &user()) } else { attributes })
    }

    /// The same for somebody else.
    pub fn attributes_for(&self, node: Node, user: &User) -> Result<Attributes> {
        let attributes = self.deref().attributes(node)?;
        Ok(if self.has_fake_owner() { seen_by(attributes, user) } else { attributes })
    }

    pub fn create(&self, directory: Node, name: &[u8], new: New, owner: Owner, now: Time) -> Result<Node> {
        // Through these, a container could get from its one name to everything else.
        if self.mount.is_by_name() && matches!(new, New::Directory | New::Symlink(_)) {
            return Err(Error(EPERM));
        }
        self.deref().create(directory, name, new, owner, now)
    }

    pub fn create_nameless(
        &self,
        directory: Node,
        owner: Owner,
        can_get_name: bool,
        now: Time,
    ) -> Result<Node> {
        self.deref().create_nameless(directory, owner, can_get_name, now)
    }
}

fn seen_by(attributes: Attributes, user: &User) -> Attributes {
    Attributes { owner: user.fsuid, group: user.fsgid, ..attributes }
}

/// The file system that the file is in.
impl Deref for Location {
    type Target = dyn FileSystem;

    #[inline(always)]
    fn deref(&self) -> &(dyn FileSystem + 'static) {
        self.mount.files
    }
}

impl Location {
    /// A directory by its number. It can be gone by now, and then every call says so.
    pub fn directory(mount: &Arc<Mount>, node: Node) -> Location {
        if node != mount.top {
            mount.files.retain(node);
        }
        Location { mount: mount.clone(), node, kind: Kind::Directory }
    }

    /// What a mount shows. If that is a name, this is the directory.
    pub fn at_root(mount: Arc<Mount>) -> Location {
        if mount.root != mount.top {
            mount.files.retain(mount.root);
        }
        Location { node: mount.root, kind: mount.kind, mount }
    }

    /// The file system, if it keeps its files in memory and knows about seals. The files
    /// that stand for an image do not count.
    pub fn memory_files(&self) -> Option<&'static MemoryFiles> {
        let instance = &self.mount.instance;
        if self.kind == Kind::File && instance.kind == Type::MEMORY { instance.memory_files } else { None }
    }

    /// The file system, if its files are message queues.
    pub fn queue_files(&self) -> Option<&'static MemoryFiles> {
        let instance = &self.mount.instance;
        if instance.kind == Type::QUEUES { instance.memory_files } else { None }
    }

    /// The number of the file, for `st_ino`. Those of pipes and sockets are short, because
    /// `ss` and other programs that look for them in `/proc` expect 32 bits.
    pub fn number(&self) -> u64 {
        if self.mount.is_internal() { self.node as u32 as u64 } else { self.node }
    }

    /// The number of the file system, for `st_dev`.
    pub fn device(&self) -> u64 {
        self.mount.instance.device
    }

    /// Can a file have a name in both? That needs the same mount, and not only the
    /// same file system.
    pub fn is_same_mount(&self, other: &Location) -> bool {
        Arc::ptr_eq(&self.mount, &other.mount)
    }

    /// The same file, no matter how somebody got there.
    pub fn is_same_file(&self, other: &Location) -> bool {
        self.node == other.node && self.device() == other.device()
    }

    /// The same place in the tree of files.
    pub fn is_same_place(&self, other: &Location) -> bool {
        self.node == other.node && self.is_same_mount(other)
    }

    pub fn is_mount_root(&self) -> bool {
        self.node == self.mount.root
    }

    /// `/` in the container that this file belongs to, or the file itself if there is none.
    pub fn container_root(&self) -> Location {
        self.mount.mounts().and_then(Mounts::first).unwrap_or_else(|| self.clone())
    }

    /// Is something mounted on this file, or is this what is mounted?
    pub fn is_mount_point(&self) -> bool {
        self.is_mount_root() || self.mount.mounts().is_some_and(|mounts| mounts.on(self).is_some())
    }

    /// Fails if nothing may change in this mount.
    pub fn check_writable(&self) -> Result<()> {
        if self.mount.flags() & READ_ONLY == 0 { Ok(()) } else { Err(Error(EROFS)) }
    }

    /// A file in the same file system, whose use the file system has already
    /// counted.
    pub fn sibling(&self, node: Node, kind: Kind) -> Location {
        Location { mount: self.mount.clone(), node, kind }
    }

    /// What is mounted here, or the file itself.
    #[inline(always)]
    pub fn topmost(self) -> Location {
        let mut found = self;
        while let Some(mounted) = found.mount.mounts().and_then(|mounts| mounts.on(&found)) {
            found = Location::at_root(mounted);
        }
        found
    }

    /// Finds an entry of this directory.
    pub fn child(&self, name: &[u8]) -> Result<Location> {
        let found = self.entry(name)?;
        if found.shown_name().is_some() { found.behind_name() } else { Ok(found) }
    }

    /// The same, but if a name is mounted there, this returns the directory with that name. See
    /// `shown_name`.
    #[inline(always)]
    pub fn entry(&self, name: &[u8]) -> Result<Location> {
        let (node, kind) = self.lookup(self.node, name)?;
        Ok(self.sibling(node, kind).topmost())
    }

    /// If this is the directory of a mount that shows a name: the name.
    #[inline(always)]
    pub fn shown_name(&self) -> Option<&[u8]> {
        self.mount.name.as_deref().filter(|_| self.is_mount_root())
    }

    /// The file that has this name now. The container only got the name, so the file must not lead to
    /// anything else, as a directory would with its `..`.
    pub fn behind_name(&self) -> Result<Location> {
        let name = self.shown_name().ok_or(Error(ENOENT))?;
        let (node, kind) = self.lookup(self.node, name)?;
        let file = self.sibling(node, kind);
        if kind == Kind::Directory { Err(Error(EACCES)) } else { Ok(file) }
    }

    /// The entries of this directory that only hold the place for a name which nothing has now.
    pub fn empty_places(&self) -> Vec<Node> {
        let Some(mounts) = self.mount.mounts().filter(|mounts| mounts.has_names.load(SeqCst)) else {
            return Vec::new();
        };
        let place_here = |mount: &Arc<Mount>| {
            let place = mount.place.get().filter(|_| mount.is_by_name())?;
            let is_here = place.directory == self.node && ptr::eq(place.mount, Arc::as_ptr(&self.mount));
            is_here.then(|| (place.node, mount.clone()))
        };
        let places: Vec<_> = mounts.list.lock().iter().filter_map(place_here).collect();
        // Without the lock, because the other file system may have to wait for the disk.
        let is_empty = |mount| matches!(Location::at_root(mount).behind_name(), Err(Error(ENOENT)));
        places.into_iter().filter_map(|(node, mount)| is_empty(mount).then_some(node)).collect()
    }

    /// The directory where the container sees what changes in this one. Behind a mount that shows a name,
    /// it sees nothing else, and the name is in the directory of the mount's place.
    pub fn where_seen(self) -> Option<Location> {
        if !self.mount.is_by_name() {
            return Some(self);
        }
        self.mount_parent()
    }

    /// The directory holding this mount in the tree where it is visible.
    pub fn mount_parent(&self) -> Option<Location> {
        let mounts = self.mount.mounts().filter(|_| self.is_mount_root())?;
        let list = mounts.list.lock();
        let place = self.mount.place.get()?;
        let hidden = place.location();
        drop(list);
        Some(Location::directory(&hidden.mount, place.directory))
    }

    /// Leaves mounted file systems through the files that they hide. `None` means
    /// that this is the top of all of them.
    fn out_of_mounts(&self) -> Option<Location> {
        let mut out = self.clone();
        while out.is_mount_root() {
            let mounts = out.mount.mounts()?;
            let list = mounts.list.lock();
            let place = out.mount.place.get()?.location();
            drop(list);
            out = place;
        }
        Some(out)
    }

    /// The directory above. `root` is above itself, and so is whatever is not below
    /// it.
    pub fn parent(&self, root: &Location) -> Result<Location> {
        if self.is_same_place(root) {
            return Ok(self.clone());
        }
        let Some(here) = self.out_of_mounts() else { return Ok(self.clone()) };
        let (node, kind) = here.lookup(here.node, b"..")?;
        Ok(here.sibling(node, kind).topmost())
    }

    /// Writes the path of a directory to the end of a buffer, as seen from `root`.
    /// The path ends at `end`. Returns where it begins, and whether the directory is
    /// below `root` at all. Fails with ENOENT if it was deleted.
    pub fn path(&self, root: &Location, buffer: &mut [u8], end: usize) -> Result<(usize, bool)> {
        let mut start = end;
        let mut is_below = true;
        let mut current = self.clone();
        while !current.is_same_place(root) {
            let Some(here) = current.out_of_mounts() else {
                is_below = false;
                break;
            };
            let (node, kind) = here.lookup(here.node, b"..")?;
            let parent = here.sibling(node, kind);
            let mut name_start = Err(Error(ENOENT));
            parent.list(parent.node, b"", &mut |entry| {
                if entry.node != here.node {
                    return true;
                }
                name_start = put_in_front(buffer, start, entry.name);
                false
            })?;
            start = name_start?;
            current = parent.topmost();
        }
        if start == end {
            start = put_in_front(buffer, start, b"")?;
        }
        Ok((start, is_below))
    }
}

/// Writes a slash and a name before the position `start`. Returns the new start.
pub fn put_in_front(buffer: &mut [u8], start: usize, name: &[u8]) -> Result<usize> {
    let at = start.checked_sub(name.len() + 1).ok_or(Error(ENAMETOOLONG))?;
    buffer[at] = b'/';
    buffer[at + 1..start].copy_from_slice(name);
    Ok(at)
}
