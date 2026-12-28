//! Files in the kernel's memory: `tmpfs` mounts, `/dev`, `memfd`, and until the
//! layers of images are in the kernel, the root of a container.
//!
//! One lock protects the tree: names, link counts, and which files are in use.
//! Each file has a lock of its own for its data and attributes. Whoever needs
//! both takes the tree first.
//!
//! The number of a file is the address of its `Inode`, with a serial number in the
//! upper half. So a new file never has the number of an old one, although it may
//! get the same memory. Git, for example, recognizes files by their numbers.

use crate::abi::*;
use crate::file_system::*;
use crate::queues::{self, Queue};
use crate::sync::{Field, Guard, Lock};
use crate::{Error, Result, file_system, heap};
use alloc::{boxed::Box, collections::BTreeMap, sync::Arc, vec::Vec};
use core::ops::{Bound, Range};
use core::ptr;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};
use wci_files::Watches;

mod pages;

use pages::{PAGE, Pages};

/// How large the files of all file systems together may get, in pages. The rest of
/// the kernel's memory is for everything else.
const MAX_PAGES: u32 = 5 << 17; // 2.5 GB
static PAGES_IN_USE: AtomicU32 = AtomicU32::new(0);

/// The longest file.
const MAX_SIZE: u64 = i64::MAX as u64;

/// Linux counts this many bytes for each entry of a directory in a `tmpfs`, and for
/// `.` and `..`.
const ENTRY_SIZE: u64 = 20;

/// What directories have as their size on common file systems on a disk.
const DISK_DIRECTORY_SIZE: u64 = 4096;

/// What must not happen to a file any more. See `fcntl` with F_ADD_SEALS.
pub mod seal {
    pub const SEAL: u32 = 1;
    pub const SHRINK: u32 = 2;
    pub const GROW: u32 = 4;
    pub const WRITE: u32 = 8;
    pub const FUTURE_WRITE: u32 = 16;
    pub const EXECUTE: u32 = 32;
    pub const ALL: u32 = 63;
}

/// The permissions to run a file.
const MAY_RUN: u32 = 0o111;

/// How large a file system may get.
#[derive(Clone, Copy)]
pub struct Limits {
    /// The size of all files together, in bytes. 0 means no limit.
    pub size: u64,
    /// How many files there can be. 0 means no limit.
    pub files: u32,
}

impl Limits {
    /// Linux allows half of the PC's memory.
    pub const DEFAULT: Self = Self { size: 1 << 30, files: 1 << 18 };
    pub const NONE: Self = Self { size: 0, files: 0 };
}

#[repr(C)]
pub struct MemoryFiles {
    root: *mut Inode,
    /// The watches also belong to the tree.
    tree: Lock<Watches>,
    /// How many watches there are, to know without the lock that there are none.
    watch_count: AtomicU32,
    /// It pretends to be on a disk, for the root of a container.
    is_like_disk: bool,
    /// In pages. `u32::MAX` means no limit.
    max_pages: AtomicU32,
    max_files: AtomicU32,
    pages: AtomicU32,
    files: AtomicU32,
}

unsafe impl Sync for MemoryFiles {}

#[repr(C)]
struct Inode {
    // These never change.
    kind: Kind,
    /// 0 once the file is deleted.
    serial: u32,
    /// For a device: which one.
    device: u64,
    /// For a symlink.
    target: Box<[u8]>,
    created: Time,

    // Only used with the tree locked.
    /// How often the kernel uses this file.
    uses: Field<u32>,
    links: Field<u32>,
    /// It has no name yet, but `link` may give it one.
    can_get_name: Field<bool>,
    /// The kernel created it for itself. It does not need a name to have a link.
    is_internal: Field<bool>,
    /// For a directory: the one above, and the entries. A directory that was removed
    /// counts as a user of the one above: programs in there can still go up.
    parent: Field<*mut Inode>,
    entries: Field<*mut Entries>,

    data: Lock<Data>,
}

type Entries = BTreeMap<Box<[u8]>, *mut Inode>;

#[repr(C)]
struct Data {
    permissions: u32,
    owner: u32,
    group: u32,
    read: Time,
    modified: Time,
    changed: Time,
    size: u64,
    /// How many entries a directory has. Also changes only with the tree locked.
    entries: u32,
    seals: u32,
    pages: Pages,
    /// The last name in the alphabet comes first, as Linux lists them.
    extended: Vec<Extended>,
    /// For how many pages those count, so that they have a limit too.
    extended_pages: u32,
    /// The messages, if it is a file in `/dev/mqueue`.
    queue: Option<Arc<Queue>>,
}

impl Data {
    /// Where an extended attribute is, or where a new one belongs.
    fn find_extended(&self, name: &[u8]) -> core::result::Result<usize, usize> {
        self.extended.binary_search_by(|extended| name.cmp(&extended.name))
    }

    /// What `setcap` has allowed a program does not hold for other contents, or for
    /// another owner.
    fn remove_capability(&mut self) {
        if !self.extended.is_empty()
            && let Ok(index) = self.find_extended(CAPABILITY)
        {
            self.extended.remove(index);
        }
    }
}

/// An extended attribute.
#[repr(C)]
struct Extended {
    name: Box<[u8]>,
    value: Box<[u8]>,
}

impl Extended {
    /// How much memory one takes.
    fn size(name: &[u8], value: &[u8]) -> u64 {
        (size_of::<Self>() + name.len() + value.len()) as u64
    }
}

/// Fails instead of stopping the kernel if there is not enough memory.
fn copy_of(bytes: &[u8]) -> Result<Box<[u8]>> {
    let mut copy = Vec::new();
    copy.try_reserve_exact(bytes.len()).map_err(|_| Error(ENOMEM))?;
    copy.extend_from_slice(bytes);
    Ok(copy.into_boxed_slice())
}

/// How many pages hold this many bytes, for limits.
fn pages_for(size: u64) -> u32 {
    size.div_ceil(PAGE as u64).min(u32::MAX as u64 - 1) as u32
}

impl Inode {
    fn is_directory(&self) -> bool {
        self.kind == Kind::Directory
    }

    /// The entries of a directory, with the tree locked.
    #[allow(clippy::mut_from_ref)] // The lock makes sure that there is only one.
    fn entries(&self) -> &mut Entries {
        unsafe { &mut *self.entries.get() }
    }

    fn find(&self, name: &[u8]) -> Result<&'static Inode> {
        self.entries().get(name).map(|&inode| unsafe { &*inode }).ok_or(Error(ENOENT))
    }

    /// Can somebody find it in the tree? With that locked.
    fn has_name(&self) -> bool {
        self.links.get() > 0 && !self.is_internal.get()
    }

    /// Changes the link count, with the tree locked.
    fn add_links(&self, count: i32) {
        self.links.set(self.links.get().wrapping_add_signed(count));
    }

    /// Takes away one name, or both links of a directory.
    fn lose_name(&self, now: Time) {
        if self.is_directory() {
            self.links.set(0);
            let above = unsafe { &*self.parent.get() };
            above.uses.set(above.uses.get() + 1);
        } else {
            self.add_links(-1);
        }
        self.data.lock().changed = now;
    }

    /// An entry was added to the directory or removed from it.
    fn touch(&self, now: Time) {
        let mut data = self.data.lock();
        data.modified = now;
        data.changed = now;
        data.entries = self.entries().len() as u32;
    }

    fn address(&self) -> *mut Inode {
        ptr::from_ref(self).cast_mut()
    }

    fn number(&self) -> Node {
        (self.serial as Node) << 32 | ptr::from_ref(self) as usize as Node
    }
}

/// All containers share the kernel's memory. So it is better to stop than to go on with
/// what was a file once.
fn inode(node: Node) -> &'static Inode {
    let inode = unsafe { &*(node as u32 as usize as *const Inode) };
    assert!(inode.serial == (node >> 32) as u32, "somebody uses a deleted file");
    inode
}

fn directory(node: Node) -> Result<&'static Inode> {
    let inode = inode(node);
    if inode.is_directory() { Ok(inode) } else { Err(Error(ENOTDIR)) }
}

/// Only ordinary files have contents.
fn file(node: Node) -> Result<&'static Inode> {
    let inode = inode(node);
    match inode.kind {
        Kind::File => Ok(inode),
        Kind::Directory => Err(Error(EISDIR)),
        _ => Err(Error(EINVAL)),
    }
}

impl MemoryFiles {
    /// Creates an empty file system.
    pub fn create(
        owner: Owner,
        limits: Limits,
        is_like_disk: bool,
        now: Time,
    ) -> Result<&'static MemoryFiles> {
        let this = heap::allocate(size_of::<MemoryFiles>())?.cast::<MemoryFiles>();
        unsafe {
            this.write(MemoryFiles {
                root: ptr::null_mut(),
                tree: Lock::new(Watches::new(Some(Box::new(file_system::report)))),
                watch_count: AtomicU32::new(0),
                is_like_disk,
                max_pages: AtomicU32::new(0),
                max_files: AtomicU32::new(0),
                pages: AtomicU32::new(0),
                files: AtomicU32::new(0),
            });
            (*this).set_limits(limits);
            let root = (*this).new_inode(New::Directory, owner, ptr::null_mut(), now);
            let root = root.inspect_err(|_| heap::release(this.cast(), size_of::<MemoryFiles>()))?;
            (*root).parent.set(root);
            (*this).root = root;
            Ok(&*this)
        }
    }

    pub fn set_limits(&self, limits: Limits) {
        let or_none = |limit: u32| if limit == 0 { u32::MAX } else { limit };
        self.max_pages.store(or_none(pages_for(limits.size)), SeqCst);
        self.max_files.store(or_none(limits.files), SeqCst);
    }

    /// Counts pages that a file is about to get.
    fn take_pages(&self, count: u32, is_write_back: bool) -> Result<()> {
        let take = |used: &AtomicU32, limit: u32| {
            let add = |used: u32| used.checked_add(count).filter(|&sum| sum <= limit);
            used.try_update(SeqCst, SeqCst, add).map_err(|_| Error(ENOSPC))
        };
        take(&self.pages, self.max_pages.load(SeqCst))?;
        take(&PAGES_IN_USE, MAX_PAGES).inspect_err(|_| {
            self.pages.fetch_sub(count, SeqCst);
        })?;
        // The guest already got the memory of a mapped file. A refusal at write-back
        // would discard changes that it has made.
        if !is_write_back && !self.is_like_disk && crate::thread::current().process.get() != 0 {
            crate::machine_limits::reserve(count as u64 * PAGE as u64)
                .inspect_err(|_| self.give_back_pages(count))?;
        }
        Ok(())
    }

    /// The file's existing pages already count toward guest memory. A shared
    /// mapping can fill holes before a write to the file system sees the change.
    pub fn reserve_mapping(&self, node: Node, pages: Range<u64>) -> Result<()> {
        if !crate::machine_limits::memory_limited() {
            return Ok(());
        }
        let data = file(node)?.data.lock();
        let missing = (pages.end - pages.start).saturating_sub(data.pages.count_in(pages));
        crate::machine_limits::reserve(missing * PAGE as u64)
    }

    fn give_back_pages(&self, count: u32) {
        if count > 0 {
            self.pages.fetch_sub(count, SeqCst);
            PAGES_IN_USE.fetch_sub(count, SeqCst);
        }
    }

    fn new_inode(&self, new: New, owner: Owner, parent: *mut Inode, now: Time) -> Result<*mut Inode> {
        static SERIAL: AtomicU32 = AtomicU32::new(0);
        let limit = self.max_files.load(SeqCst);
        let kind = new.kind();
        let target = copy_of(if let New::Symlink(target) = new { target } else { &[] })?;
        let device = match new {
            New::CharDevice(device) | New::BlockDevice(device) => device,
            _ => 0,
        };
        let memory = heap::allocate(size_of::<Inode>())?.cast::<Inode>();
        if self.files.fetch_add(1, SeqCst) >= limit {
            self.files.fetch_sub(1, SeqCst);
            heap::release(memory.cast(), size_of::<Inode>());
            return Err(Error(ENOSPC));
        }
        let entries = if kind == Kind::Directory { Box::into_raw(Box::default()) } else { ptr::null_mut() };
        let data = Data {
            permissions: owner.permissions,
            owner: owner.owner,
            group: owner.group,
            read: now,
            modified: now,
            changed: now,
            size: 0,
            entries: 0,
            seals: seal::SEAL,
            pages: Pages::NONE,
            extended: Vec::new(),
            extended_pages: 0,
            queue: None,
        };
        unsafe {
            memory.write(Inode {
                kind,
                serial: SERIAL.fetch_add(1, SeqCst).wrapping_add(1).max(1),
                device,
                target,
                created: now,
                uses: Field::new(1),
                links: Field::new(if kind == Kind::Directory { 2 } else { 1 }),
                can_get_name: Field::new(false),
                is_internal: Field::new(false),
                parent: Field::new(parent),
                entries: Field::new(entries),
                data: Lock::new(data),
            });
        }
        Ok(memory)
    }

    /// Frees a file that has no names and no users left.
    fn delete(&self, inode: *mut Inode) {
        let serial = unsafe { ptr::replace(&raw mut (*inode).serial, 0) };
        assert!(serial != 0, "a file was deleted twice");
        let this = unsafe { &*inode };
        let mut data = this.data.lock();
        self.give_back_pages(data.pages.release_from(0) + data.extended_pages);
        drop(data);
        self.files.fetch_sub(1, SeqCst);
        if this.is_directory() {
            drop(unsafe { Box::from_raw(this.entries.get()) });
        }
        unsafe { inode.drop_in_place() };
        heap::release(inode.cast(), size_of::<Inode>());
    }

    /// Frees a file if nothing refers to it any more. After a directory, the one above
    /// may be next.
    fn delete_if_unused<'a>(&'a self, mut tree: Guard<'a, Watches>, inode: &Inode) {
        let mut address = inode.address();
        loop {
            let inode = unsafe { &*address };
            if inode.uses.get() > 0 || inode.has_name() {
                return;
            }
            if self.is_watched() && tree.is_watched(inode.number()) {
                tree.itself(inode.number(), What::SelfRemoved, inode.is_directory());
                self.watch_count.fetch_sub(tree.forget(inode.number()) as u32, SeqCst);
            }
            let above = if inode.is_directory() { inode.parent.get() } else { ptr::null_mut() };
            // Nobody can find it any more, so this does not need the lock.
            drop(tree);
            self.delete(address);
            let Some(user) = (unsafe { above.as_ref() }) else { return };
            tree = self.tree.lock();
            user.uses.set(user.uses.get() - 1);
            address = above;
        }
    }

    #[inline(always)]
    fn is_watched(&self) -> bool {
        self.watch_count.load(SeqCst) > 0
    }

    /// Tells whoever watches a file or its directory about a change.
    #[inline(always)]
    fn report(&self, inode: &Inode, what: What) {
        if self.is_watched() {
            self.tree.lock().file(inode.number(), what, inode.is_directory());
        }
    }

    /// Prepares a directory for a new entry, with the tree locked.
    fn check_new(parent: &Inode, name: &[u8]) -> Result<Box<[u8]>> {
        if name.len() > NAME_MAX as usize {
            return Err(Error(ENAMETOOLONG));
        }
        if parent.links.get() == 0 {
            return Err(Error(ENOENT)); // The directory itself was removed.
        }
        if parent.entries().contains_key(name) {
            return Err(Error(EEXIST));
        }
        copy_of(name)
    }

    /// Creates a file that has no name and never gets one, for the kernel's own use. As
    /// on Linux, it says that it has one link.
    pub fn create_of_kind(&self, new: New, owner: Owner, now: Time) -> Result<Node> {
        let inode = unsafe { &*self.new_inode(new, owner, ptr::null_mut(), now)? };
        inode.is_internal.set(true);
        Ok(inode.number())
    }

    /// Creates a file. Before anybody can find it, `prepare` may change its data.
    fn create_with(
        &self,
        parent: Node,
        name: &[u8],
        new: New,
        owner: Owner,
        now: Time,
        prepare: impl FnOnce(&mut Data),
    ) -> Result<Node> {
        let parent = directory(parent)?;
        let mut tree = self.tree.lock();
        let name = Self::check_new(parent, name)?;
        let inode = self.new_inode(new, owner, parent.address(), now)?;
        let is_directory = matches!(new, New::Directory);
        let node = unsafe { &*inode }.number();
        prepare(&mut unsafe { &*inode }.data.lock());
        if self.is_watched() {
            tree.add_place(parent.number(), &name, node);
            tree.entry(parent.number(), &name, What::Created, 0, is_directory);
        }
        parent.entries().insert(name, inode);
        if is_directory {
            parent.add_links(1);
        }
        parent.touch(now);
        Ok(node)
    }

    // --- Message queues

    pub fn create_queue(
        &self,
        directory: Node,
        name: &[u8],
        queue: Arc<Queue>,
        owner: Owner,
        now: Time,
    ) -> Result<Node> {
        self.create_with(directory, name, New::File, owner, now, |data| {
            data.size = queues::FILE_SIZE;
            data.queue = Some(queue);
        })
    }

    pub fn queue(&self, node: Node) -> Option<Arc<Queue>> {
        inode(node).data.lock().queue.clone()
    }

    // --- Seals

    pub fn seals(&self, node: Node) -> u32 {
        inode(node).data.lock().seals
    }

    /// Finishes a file from `create_of_kind` for `memfd_create`, before anybody else can
    /// have it.
    pub fn prepare_memory(&self, node: Node, seals: u32) {
        let inode = inode(node);
        inode.links.set(0);
        inode.data.lock().seals = seals;
    }

    pub fn add_seals(&self, node: Node, seals: u32) -> Result<()> {
        if seals & !seal::ALL != 0 {
            return Err(Error(EINVAL));
        }
        let mut data = inode(node).data.lock();
        check_seals(&data, seal::SEAL)?;
        data.seals |= seals;
        if seals & seal::EXECUTE != 0 && data.permissions & MAY_RUN != 0 {
            // What can always be run must never change.
            data.seals |= seal::SHRINK | seal::GROW | SEALED;
        }
        Ok(())
    }

    // --- For the shared memory

    /// Is there nobody but the caller who can still find or use this file?
    pub fn is_last_use(&self, node: Node) -> bool {
        let _tree = self.tree.lock();
        let inode = inode(node);
        inode.uses.get() == 1 && !inode.has_name()
    }

    fn write_data(
        &self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
        is_write_back: bool,
    ) -> Result<Range<u64>> {
        let seals = if is_write_back { 0 } else { SEALED | seal::GROW };
        let inode = file(node)?;
        let mut data = inode.data.lock();
        let start = match position {
            Position::At(position) => position,
            Position::End => data.size,
        };
        let len = from.left() as u64;
        if len == 0 {
            return Ok(start..start);
        }
        check_seals(&data, seals & SEALED)?;
        if start >= MAX_SIZE {
            return Err(Error(EFBIG));
        }
        let end = start.saturating_add(len).min(MAX_SIZE);
        let mut at = start;
        let mut result = Ok(());
        while at < end && result.is_ok() {
            let number = at / PAGE as u64;
            let offset = (at % PAGE as u64) as usize;
            let count = (end - at).min((PAGE - offset) as u64) as usize;
            // Linux looks at this for every page, so the ones before the end get written.
            if at + count as u64 > data.size {
                result = check_seals(&data, seals & seal::GROW);
                if result.is_err() {
                    break;
                }
            }
            let take = || self.take_pages(1, is_write_back);
            let (page, is_new) = match data.pages.get_or_add(number, count == PAGE, take) {
                Ok(page) => page,
                Err(error) => {
                    result = Err(error);
                    break;
                }
            };
            let page = unsafe { core::slice::from_raw_parts_mut(page.add(offset), count) };
            let left = from.left();
            result = from.read(page);
            let copied = if result.is_ok() { count } else { left - from.left() };
            // What came before a wrong address counts. The rest of an old page stays.
            if is_new && copied == 0 {
                self.give_back_pages(data.pages.release(number..number + 1));
            } else if is_new {
                page[copied..].fill(0);
            }
            at += copied as u64;
        }
        if at == start {
            result?;
        }
        data.size = data.size.max(at);
        data.remove_capability();
        data.modified = now;
        data.changed = now;
        Ok(start..at)
    }

    /// Like `write`, but the seals do not matter, and nobody hears of it. This is for stores
    /// through memory: Linux has no events for them.
    pub fn write_anyway(
        &self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
    ) -> Result<Range<u64>> {
        self.write_data(node, position, from, now, true)
    }
}

/// Fails if this would change a file in a way that somebody has ruled out.
fn check_seals(data: &Data, forbidden: u32) -> Result<()> {
    if data.seals & forbidden == 0 { Ok(()) } else { Err(Error(EPERM)) }
}

/// The seals that keep anybody from writing to a file.
const SEALED: u32 = seal::WRITE | seal::FUTURE_WRITE;

impl FileSystem for MemoryFiles {
    fn root(&self) -> Node {
        unsafe { &*self.root }.number()
    }

    fn lookup(&self, parent: Node, name: &[u8]) -> Result<(Node, Kind)> {
        let parent = directory(parent)?;
        let _tree = self.tree.lock();
        let found = match name {
            b"." => parent,
            b".." => unsafe { &*parent.parent.get() },
            _ => parent.find(name)?,
        };
        found.uses.set(found.uses.get() + 1);
        Ok((found.number(), found.kind))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        let inode = inode(node);
        // Whoever changes the count does it in one step.
        let links = inode.links.get();
        let data = inode.data.lock();
        let blocks = data.pages.count() as u64 * (PAGE as u64 / 512);
        let (size, blocks) = match inode.kind {
            Kind::Directory if self.is_like_disk => (DISK_DIRECTORY_SIZE, DISK_DIRECTORY_SIZE / 512),
            Kind::Directory => ((data.entries as u64 + 2) * ENTRY_SIZE, 0),
            Kind::Symlink => (inode.target.len() as u64, 0),
            _ => (data.size, blocks),
        };
        Ok(Attributes {
            kind: inode.kind,
            permissions: data.permissions,
            owner: data.owner,
            group: data.group,
            links,
            size,
            blocks,
            device: inode.device,
            read: data.read,
            modified: data.modified,
            changed: data.changed,
            created: inode.created,
        })
    }

    fn read(&self, node: Node, position: u64, to: &mut dyn Output) -> Result<()> {
        let data = file(node)?.data.lock();
        let mut at = position;
        let end = data.size.min(position.saturating_add(to.room() as u64));
        while at < end {
            let offset = (at % PAGE as u64) as usize;
            let count = (end - at).min((PAGE - offset) as u64) as usize;
            match data.pages.get(at / PAGE as u64) {
                Some(page) => to.write(unsafe { core::slice::from_raw_parts(page.add(offset), count) })?,
                None => to.write_zeros(count)?,
            }
            at += count as u64;
        }
        Ok(())
    }

    fn list(&self, parent: Node, after: &[u8], each: &mut dyn FnMut(Entry) -> bool) -> Result<()> {
        let parent = directory(parent)?;
        let _tree = self.tree.lock();
        let start = if after.is_empty() { Bound::Unbounded } else { Bound::Excluded(after) };
        for (name, &inode) in parent.entries().range::<[u8], _>((start, Bound::Unbounded)) {
            let inode = unsafe { &*inode };
            if !each(Entry { name, node: inode.number(), kind: inode.kind }) {
                break;
            }
        }
        Ok(())
    }

    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize> {
        let inode = inode(node);
        if inode.kind != Kind::Symlink {
            return Err(Error(EINVAL));
        }
        let count = inode.target.len().min(to.len());
        to[..count].copy_from_slice(&inode.target[..count]);
        Ok(inode.target.len())
    }

    fn release(&self, node: Node) {
        let tree = self.tree.lock();
        let inode = inode(node);
        inode.uses.set(inode.uses.get() - 1);
        self.delete_if_unused(tree, inode);
    }

    fn retain(&self, node: Node) {
        let _tree = self.tree.lock();
        let inode = inode(node);
        inode.uses.set(inode.uses.get() + 1);
    }

    fn set_attributes(&self, node: Node, changes: &Changes) -> Result<()> {
        let inode = inode(node);
        let mut data = inode.data.lock();
        if let Some(size) = changes.size {
            file(node)?;
            match size.cmp(&data.size) {
                core::cmp::Ordering::Less => check_seals(&data, seal::SHRINK)?,
                core::cmp::Ordering::Greater => check_seals(&data, seal::GROW)?,
                core::cmp::Ordering::Equal => {}
            }
            if size > MAX_SIZE {
                return Err(Error(EFBIG));
            }
            if size < data.size {
                self.give_back_pages(data.pages.release_from(size.div_ceil(PAGE as u64)));
                // What is behind the new end must read as zeros if the file grows again.
                data.pages.clear(size, size.next_multiple_of(PAGE as u64));
            }
            data.size = size;
        }
        if let Some(permissions) = changes.permissions {
            if (permissions ^ data.permissions) & MAY_RUN != 0 {
                check_seals(&data, seal::EXECUTE)?;
            }
            data.permissions = permissions;
        }
        if changes.size.is_some() || changes.owner.is_some() || changes.group.is_some() {
            data.remove_capability();
        }
        data.owner = changes.owner.unwrap_or(data.owner);
        data.group = changes.group.unwrap_or(data.group);
        data.read = changes.read.unwrap_or(data.read);
        data.modified = changes.modified.unwrap_or(data.modified);
        data.changed = changes.changed.unwrap_or(data.changed);
        drop(data);
        let only_read = *changes == Changes { read: changes.read, ..Changes::default() };
        // As on Linux, reading a file is no change, although the kernel notes its time here.
        if !only_read {
            self.report(inode, if changes.size.is_some() { What::Written } else { What::Attributes });
        }
        Ok(())
    }

    fn write(&self, node: Node, position: Position, from: &mut dyn Input, now: Time) -> Result<Range<u64>> {
        let written = self.write_data(node, position, from, now, false)?;
        if !written.is_empty() {
            self.report(inode(node), What::Written);
        }
        Ok(written)
    }

    fn create(&self, parent: Node, name: &[u8], new: New, owner: Owner, now: Time) -> Result<Node> {
        self.create_with(parent, name, new, owner, now, |_| ())
    }

    fn create_nameless(&self, _directory: Node, owner: Owner, can_get_name: bool, now: Time) -> Result<Node> {
        if self.is_like_disk {
            return Err(Error::NOT_SUPPORTED); // As Docker's overlay.
        }
        let inode = unsafe { &*self.new_inode(New::File, owner, ptr::null_mut(), now)? };
        inode.links.set(0);
        inode.can_get_name.set(can_get_name);
        Ok(inode.number())
    }

    fn link(&self, node: Node, parent: Node, name: &[u8], now: Time) -> Result<()> {
        let inode = inode(node);
        if inode.is_directory() {
            return Err(Error(EPERM));
        }
        let parent = directory(parent)?;
        let mut tree = self.tree.lock();
        let name = Self::check_new(parent, name)?;
        if inode.links.get() == 0 && !inode.can_get_name.get() {
            return Err(Error(ENOENT));
        }
        inode.can_get_name.set(false);
        inode.add_links(1);
        inode.data.lock().changed = now;
        if self.is_watched() {
            tree.itself(node, What::Attributes, false);
            tree.add_place(parent.number(), &name, node);
            tree.entry(parent.number(), &name, What::Created, 0, false);
        }
        parent.entries().insert(name, inode.address());
        parent.touch(now);
        Ok(())
    }

    fn remove(&self, parent: Node, name: &[u8], is_directory: bool, now: Time) -> Result<()> {
        let parent = directory(parent)?;
        let mut tree = self.tree.lock();
        let inode = parent.find(name)?;
        match (is_directory, inode.is_directory()) {
            (true, false) => return Err(Error(ENOTDIR)),
            (false, true) => return Err(Error(EISDIR)),
            (true, true) if !inode.entries().is_empty() => return Err(Error(ENOTEMPTY)),
            _ => {}
        }
        parent.entries().remove(name);
        inode.lose_name(now);
        if is_directory {
            parent.add_links(-1);
        }
        parent.touch(now);
        if self.is_watched() {
            let node = inode.number();
            if !is_directory {
                tree.itself(node, What::Attributes, false);
            }
            tree.remove_place(parent.number(), name, node);
        }
        self.delete_if_unused(tree, inode);
        // As on Linux, whoever watches the file itself hears first that it is gone.
        if self.is_watched() {
            self.tree.lock().entry(parent.number(), name, What::Removed, 0, is_directory);
        }
        Ok(())
    }

    fn rename(&self, from_parent: Node, from: &[u8], to_parent: Node, to: &[u8], now: Time) -> Result<()> {
        self.rename_or_fail(from_parent, from, to_parent, to, now, false)
    }

    fn rename_new(
        &self,
        from_parent: Node,
        from: &[u8],
        to_parent: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        self.rename_or_fail(from_parent, from, to_parent, to, now, true)
    }

    fn exchange(&self, from_parent: Node, from: &[u8], to_parent: Node, to: &[u8], now: Time) -> Result<()> {
        let from_parent = directory(from_parent)?;
        let to_parent = directory(to_parent)?;
        let mut tree = self.tree.lock();
        let first = from_parent.find(from)?;
        let second = to_parent.find(to)?;
        if ptr::eq(first, second) {
            return Ok(());
        }
        check_not_above(first, to_parent)?;
        check_not_above(second, from_parent)?;
        *from_parent.entries().get_mut(from).unwrap() = second.address();
        *to_parent.entries().get_mut(to).unwrap() = first.address();
        for (inode, old, new) in [(first, from_parent, to_parent), (second, to_parent, from_parent)] {
            if inode.is_directory() {
                inode.parent.set(new.address());
                old.add_links(-1);
                new.add_links(1);
            }
            inode.data.lock().changed = now;
        }
        from_parent.touch(now);
        to_parent.touch(now);
        if self.is_watched() {
            for (inode, (old, old_name), (new, new_name)) in [
                (first, (from_parent, from), (to_parent, to)),
                (second, (to_parent, to), (from_parent, from)),
            ] {
                report_move(&mut tree, inode, (old, old_name), (new, new_name), None);
            }
        }
        Ok(())
    }

    fn sync(&self, _node: Node) -> Result<()> {
        Ok(())
    }

    fn allocate(&self, node: Node, start: u64, end: u64, grows: bool, now: Time) -> Result<()> {
        let inode = file(node)?;
        let mut data = inode.data.lock();
        if end > MAX_SIZE {
            return Err(Error(EFBIG));
        }
        if end > data.size {
            check_seals(&data, seal::GROW)?;
        }
        let pages = start / PAGE as u64..end.div_ceil(PAGE as u64);
        // First see whether there is enough, so that nothing is left behind if not.
        let missing = (pages.end - pages.start).saturating_sub(data.pages.count_in(pages.clone()));
        let missing = u32::try_from(missing).map_err(|_| Error(ENOSPC))?;
        self.take_pages(missing, false)?;
        let mut left = missing;
        for page in pages {
            let added = data.pages.reserve(page, || {
                left -= 1;
                Ok(())
            });
            if let Err(error) = added {
                self.give_back_pages(left);
                return Err(error);
            }
        }
        if grows && end > data.size {
            data.size = end;
        }
        data.remove_capability();
        data.modified = now;
        data.changed = now;
        drop(data);
        self.report(inode, What::Written);
        Ok(())
    }

    fn punch(&self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        let inode = file(node)?;
        let mut data = inode.data.lock();
        check_seals(&data, SEALED)?;
        let page = PAGE as u64;
        let whole = start.div_ceil(page)..end / page;
        if whole.start <= whole.end {
            data.pages.clear(start, whole.start * page);
            self.give_back_pages(data.pages.release(whole.clone()));
            data.pages.clear(whole.end * page, end);
        } else {
            data.pages.clear(start, end); // All of it is inside one page.
        }
        data.remove_capability();
        data.modified = now;
        data.changed = now;
        drop(data);
        self.report(inode, What::Written);
        Ok(())
    }

    fn find(&self, node: Node, position: u64, wanted: Region) -> Result<Option<u64>> {
        let data = file(node)?.data.lock();
        let page = data.pages.find(position / PAGE as u64, wanted == Region::Data);
        let found = page.map(|page| (page * PAGE as u64).max(position)).filter(|&found| found < data.size);
        Ok(match wanted {
            Region::Data => found,
            Region::Hole => Some(found.unwrap_or(data.size)),
        })
    }

    fn usage(&self) -> Result<Usage> {
        if self.max_pages.load(SeqCst) == u32::MAX {
            // There is as much room as the browser has memory, which it does not say.
            return Err(Error::NOT_SUPPORTED);
        }
        let of = |limit: &AtomicU32, used: &AtomicU32| match limit.load(SeqCst) {
            u32::MAX => (0, 0),
            limit => (limit as u64, limit.saturating_sub(used.load(SeqCst)) as u64),
        };
        let (blocks, free_blocks) = of(&self.max_pages, &self.pages);
        let (files, free_files) = of(&self.max_files, &self.files);
        Ok(Usage { block_size: PAGE as u32, blocks, free_blocks, files, free_files })
    }

    fn read_extended(&self, node: Node, name: &[u8], to: &mut [u8]) -> Result<usize> {
        let data = inode(node).data.lock();
        let found = &data.extended[data.find_extended(name).map_err(|_| Error::NO_DATA)?];
        if let Some(to) = to.get_mut(..found.value.len()) {
            to.copy_from_slice(&found.value);
        }
        Ok(found.value.len())
    }

    fn list_extended(&self, node: Node, each: &mut dyn FnMut(&[u8])) -> Result<()> {
        inode(node).data.lock().extended.iter().for_each(|extended| each(&extended.name));
        Ok(())
    }

    fn change_extended(
        &self,
        node: Node,
        name: &[u8],
        value: Option<&[u8]>,
        rule: Rule,
        now: Time,
    ) -> Result<()> {
        let inode = inode(node);
        let mut data = inode.data.lock();
        let found = data.find_extended(name);
        match (found, value, rule) {
            (Ok(_), Some(_), Rule::IfNew) => return Err(Error(EEXIST)),
            (Err(_), None, _) | (Err(_), _, Rule::IfThere) => return Err(Error::NO_DATA),
            _ => {}
        }
        let others = data.extended.iter().filter(|other| *other.name != *name);
        let size = others.map(|other| Extended::size(&other.name, &other.value)).sum::<u64>()
            + value.map_or(0, |value| Extended::size(name, value));
        let (before, after) = (data.extended_pages, pages_for(size));
        if after > before {
            self.take_pages(after - before, false)?;
            data.extended_pages = after;
        }
        match (found, value) {
            (Ok(index), None) => drop(data.extended.remove(index)),
            (Ok(index), Some(value)) => data.extended[index].value = copy_of(value)?,
            (Err(index), Some(value)) => {
                data.extended.try_reserve(1).map_err(|_| Error(ENOMEM))?;
                let new = Extended { name: copy_of(name)?, value: copy_of(value)? };
                data.extended.insert(index, new);
            }
            (Err(_), None) => {}
        }
        if after < before {
            self.give_back_pages(before - after);
            data.extended_pages = after;
        }
        data.changed = now;
        drop(data);
        self.report(inode, What::Attributes);
        Ok(())
    }

    fn watch(&self, node: Node, watch: Watch) -> Result<()> {
        let mut tree = self.tree.lock();
        let inode = inode(node);
        let is_first = !tree.is_watched(node);
        tree.add(node, watch);
        if is_first && inode.is_directory() {
            for (name, &entry) in inode.entries().iter() {
                tree.add_place(node, name, unsafe { &*entry }.number());
            }
        }
        self.watch_count.fetch_add(1, SeqCst);
        Ok(())
    }

    fn stop_watching(&self, node: Node, watch: Watch) {
        // It may have ended together with the file.
        if self.tree.lock().remove(node, watch) {
            self.watch_count.fetch_sub(1, SeqCst);
        }
    }

    /// Frees all files. Nobody uses any of them.
    fn close(&self) {
        let mut directories = Vec::new();
        directories.push(self.root);
        while let Some(directory) = directories.pop() {
            for (_, inode) in core::mem::take(unsafe { &*directory }.entries()) {
                let this = unsafe { &*inode };
                if this.is_directory() {
                    directories.push(inode);
                } else {
                    this.add_links(-1);
                    if this.links.get() == 0 {
                        self.delete(inode);
                    }
                }
            }
            self.delete(directory);
        }
        let this = ptr::from_ref(self).cast_mut();
        unsafe { this.drop_in_place() };
        heap::release(this.cast(), size_of::<MemoryFiles>());
    }
}

/// Fails if a directory would move into itself.
fn check_not_above(moved: &Inode, into: &Inode) -> Result<()> {
    let mut above = into.address();
    while moved.is_directory() {
        if above == moved.address() {
            return Err(Error(EINVAL));
        }
        let next = unsafe { (*above).parent.get() };
        if next == above {
            break;
        }
        above = next;
    }
    Ok(())
}

/// Tells the watches about an entry that has moved, and maybe taken the place of a file.
fn report_move(
    tree: &mut Watches,
    inode: &Inode,
    from: (&Inode, &[u8]),
    to: (&Inode, &[u8]),
    replaced: Option<&Inode>,
) {
    let node = inode.number();
    let is_directory = inode.is_directory();
    tree.remove_place(from.0.number(), from.1, node);
    if let Some(replaced) = replaced {
        tree.remove_place(to.0.number(), to.1, replaced.number());
    }
    tree.add_place(to.0.number(), to.1, node);
    let cookie = tree.new_cookie();
    tree.entry(from.0.number(), from.1, What::MovedFrom, cookie, is_directory);
    tree.entry(to.0.number(), to.1, What::MovedTo, cookie, is_directory);
    if let Some(replaced) = replaced {
        tree.itself(replaced.number(), What::Attributes, replaced.is_directory());
    }
    tree.itself(node, What::SelfMoved, is_directory);
}

impl MemoryFiles {
    fn rename_or_fail(
        &self,
        from_parent: Node,
        from: &[u8],
        to_parent: Node,
        to: &[u8],
        now: Time,
        must_be_new: bool,
    ) -> Result<()> {
        let from_parent = directory(from_parent)?;
        let to_parent = directory(to_parent)?;
        let mut tree = self.tree.lock();
        let inode = from_parent.find(from)?;
        if to_parent.links.get() == 0 {
            return Err(Error(ENOENT));
        }
        if to.len() > NAME_MAX as usize {
            return Err(Error(ENAMETOOLONG));
        }
        check_not_above(inode, to_parent)?;
        let replaced = to_parent.find(to).ok();
        if let Some(target) = replaced {
            if must_be_new {
                return Err(Error(EEXIST));
            }
            if ptr::eq(target, inode) {
                return Ok(()); // Two names of the same file: nothing to do.
            }
            match (inode.is_directory(), target.is_directory()) {
                (true, false) => return Err(Error(ENOTDIR)),
                (false, true) => return Err(Error(EISDIR)),
                (true, true) if !target.entries().is_empty() => return Err(Error(ENOTEMPTY)),
                _ => {}
            }
        }
        let name = copy_of(to)?;
        // From here on, nothing can fail.
        from_parent.entries().remove(from);
        to_parent.entries().insert(name, inode.address());
        if let Some(target) = replaced {
            target.lose_name(now);
            if target.is_directory() {
                to_parent.add_links(-1);
            }
        }
        if inode.is_directory() {
            inode.parent.set(to_parent.address());
            from_parent.add_links(-1);
            to_parent.add_links(1);
        }
        inode.data.lock().changed = now;
        from_parent.touch(now);
        to_parent.touch(now);
        if self.is_watched() {
            report_move(&mut tree, inode, (from_parent, from), (to_parent, to), replaced);
        }
        if let Some(target) = replaced {
            self.delete_if_unused(tree, target);
        }
        Ok(())
    }
}
