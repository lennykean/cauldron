//! The files of images, containers and volumes, and the disk that they are on.
//!
//! The file systems come from images/crates. `ImageFs` shows the files of an image.
//! `StoredFiles` is what a container has changed on top of one, or a volume. They keep
//! their data in stores, which are files of the host. Only one worker can open those: the
//! disk worker. In between is `wci-disk`: a page cache for all stores together, and a queue
//! with requests for that worker.
//!
//! The disk worker also opens and closes the file systems, with the functions here that are
//! called `disk.…`. **It must not wait for anybody who may wait for the disk.** So it stays
//! away from mounts, paths and processes. The kernel thread looks up paths, and passes on
//! what it has found.

use crate::abi::*;
use crate::clock::{self, SECOND};
use crate::container::{self, Container};
use crate::file_system::{self, Attributes, FileSystem, Kind, New, Node, Owner, Position, Time};
use crate::followers::{self, Follower};
use crate::memory_files::{Limits, MemoryFiles};
use crate::mounts::{self, BY_NAME, FAKE_OWNER, How, Instance, Part, Type};
use crate::paths::{self, Found, LastLink, Location, rule};
use crate::program::{Address, Input};
use crate::sync::{self, Field, Lock, wake_all};
use crate::thread::{self, Thread};
use crate::{Error, Result, heap, host, inotify, names, process};
use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::sync::{Arc, Weak};
use alloc::vec::Vec;
use core::fmt::Write;
use core::slice::from_raw_parts;
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use core::{ptr, str};
use wci_disk::{Cache, CachedStore, Counts, Kind as Keep, System};
use wci_files::Store as _;
use wci_files::{
    Budget, Change, Gap, ImageFs, Loss, OpenError, Options, Rescued, State, StoredFiles, Stores, Tree,
};

/// Only Linux has this one: "Structure needs cleaning".
const EUCLEAN: i32 = 117;

// --- The disk -----------------------------------------------------------------------

#[link(wasm_import_module = "host")]
unsafe extern "C" {
    /// Uses a store. Returns a number of bytes, or minus an error. Only for the disk worker.
    #[link_name = "disk"]
    fn host_disk(what: u32, store: u32, position: f64, address: *const u8, len: usize) -> f64;
}

/// What the disk can do. For the first two, `position` is one of the kinds of access.
#[repr(u32)]
enum Request {
    /// Says that the store with this name will be opened. Fails with EAGAIN if the host
    /// needs time for that.
    Prepare,
    /// Opens the store with this name under a number, and returns its size.
    Open,
    Read,
    Write,
    /// Changes the size to `position`. Returns 1 if the host has something to do after that.
    Resize,
    Flush,
    Close,
    /// Says in words what is wrong. The call that does this then fails.
    Explain,
    /// Deletes the stores of a removed container whose last open file has just closed.
    Delete,
}

/// The kinds of access. A store that can change is created if it does not exist.
const READ: u32 = 0;
const CHANGE: u32 = 1;

fn request(what: Request, store: u32, position: u64, data: &[u8]) -> Result<u64> {
    let result = unsafe { host_disk(what as u32, store, position as f64, data.as_ptr(), data.len()) };
    if result < 0.0 { Err(Error(-result as i32)) } else { Ok(result as u64) }
}

/// The disk as the page cache sees it.
struct Disk;

impl System for Disk {
    type Lock<T: Send> = Lock<T>;

    fn is_disk_thread(&self) -> bool {
        ptr::eq(thread::current(), &THREAD)
    }

    fn read(&self, store: u32, position: u64, to: &mut [u8]) -> Result<usize> {
        request(Request::Read, store, position, to).map(|count| count as usize)
    }

    fn write(&self, store: u32, position: u64, from: &[u8]) -> Result<()> {
        request(Request::Write, store, position, from).map(drop)
    }

    fn resize(&self, store: u32, size: u64) -> Result<()> {
        let more = request(Request::Resize, store, size, &[])?;
        HOST_HAS_WORK.fetch_or(more > 0, SeqCst);
        Ok(())
    }

    fn flush(&self, store: u32) -> Result<()> {
        request(Request::Flush, store, 0, &[]).map(drop)
    }

    fn close(&self, store: u32) {
        // Those in memory have no name.
        if STORES.lock().remove(&store).is_some() {
            let _ = request(Request::Close, store, 0, &[]);
        }
    }

    fn sleep_while(&self, word: &AtomicU32, value: u32, milliseconds: Option<u32>) {
        sync::sleep_while(word, value, milliseconds.map_or(-1, |time| i64::from(time) * 1_000_000));
    }

    fn wake(&self, word: &AtomicU32) {
        wake_all(word);
    }

    unsafe fn copy_out(&self, to: u32, from: *const u8, len: usize) -> Result<()> {
        unsafe { Address(to).write_from(from, len as u32) }
    }

    unsafe fn copy_in(&self, to: *mut u8, from: u32, len: usize) -> Result<()> {
        unsafe { Address(from).read_to(to, len as u32) }
    }
}

impl<T> wci_files::Lock<T> for Lock<T> {
    fn new(value: T) -> Self {
        Lock::new(value)
    }

    fn with<R>(&self, act: impl FnOnce(&mut T) -> R) -> R {
        act(&mut self.lock())
    }

    fn try_with<R>(&self, act: impl FnOnce(&mut T) -> R) -> Option<R> {
        self.try_lock().map(|mut value| act(&mut value))
    }
}

/// The lock of a file system. Whoever has it can wait for the disk, for example for more
/// room. So the disk's thread goes on with its work while it wants the lock too.
struct FilesLock<T> {
    value: Lock<T>,
    /// What this kernel knows is from an earlier moment, and the disk is not. Until the disk's
    /// thread has read it again, all others wait.
    is_outdated: AtomicU32,
}

impl<T> FilesLock<T> {
    fn set_outdated(&self, is_outdated: bool) {
        self.is_outdated.store(is_outdated.into(), SeqCst);
        wake_all(&self.is_outdated);
    }
}

impl<T> wci_files::Lock<T> for FilesLock<T> {
    fn new(value: T) -> Self {
        FilesLock { value: Lock::new(value), is_outdated: AtomicU32::new(0) }
    }

    fn with<R>(&self, act: impl FnOnce(&mut T) -> R) -> R {
        if !Disk.is_disk_thread() {
            while self.is_outdated.load(SeqCst) != 0 {
                sync::sleep_while(&self.is_outdated, 1, -1);
            }
            return act(&mut self.value.lock());
        }
        let mut value = loop {
            match self.value.try_lock() {
                Some(value) => break value,
                None => help(),
            }
        };
        act(&mut value)
    }

    fn try_with<R>(&self, act: impl FnOnce(&mut T) -> R) -> Option<R> {
        self.value.try_lock().map(|mut value| act(&mut value))
    }
}

/// The disk's thread needs something from another one, which may need the disk first.
fn help() {
    let bell = cache().bell().load(SeqCst);
    if !cache().work() {
        cache().sleep(bell, Some(1));
    }
}

/// Set once, before the disk worker starts.
static CACHE: Field<Option<&'static Cache<Disk>>> = Field::new(None);

fn cache() -> &'static Cache<Disk> {
    CACHE.get().unwrap_or_else(|| unreachable!())
}

/// A file of the host that is open.
struct Opened {
    name: Box<str>,
    access: u32,
}

/// Which stores are open under which numbers. After the machine was loaded, the host has to
/// open them again.
static STORES: Lock<BTreeMap<u32, Opened>> = Lock::new(BTreeMap::new());

type Store = CachedStore<&'static Cache<Disk>>;

/// Has to come before `open`, with everything that will be opened. In a browser, that takes
/// a while, and the host does it for all of them at once. This fails with EAGAIN then, and
/// the host calls the same function once more.
fn prepare(names: &[String], access: u32) -> Result<()> {
    let ask = |name: &String| request(Request::Prepare, 0, access.into(), name.as_bytes());
    let all: Vec<_> = names.iter().map(ask).collect();
    all.into_iter().try_for_each(|result| result.map(drop))
}

/// Opens a store that was prepared. If its writes depend on those of another one, that is
/// its partner.
fn open(name: &str, access: u32, keep: Keep, partner: Option<u32>) -> Result<Store> {
    let number = cache().free_number();
    let size = open_as(number, name, access)?;
    STORES.lock().insert(number, Opened { name: name.into(), access });
    Ok(CachedStore::new(cache(), number, keep, size, partner))
}

fn open_as(number: u32, name: &str, access: u32) -> Result<u64> {
    request(Request::Open, number, access.into(), name.as_bytes())
}

/// A store without a file.
fn open_in_memory(keep: Keep) -> Store {
    CachedStore::new(cache(), cache().free_number(), keep, 0, None)
}

/// Tells the host why files cannot be opened. `name` is what their stores are called.
fn explain(name: &str, error: OpenError) -> Error {
    let (why, error) = match error {
        OpenError::Storage(error) => return error,
        OpenError::Damaged(why) => (why, Error(EUCLEAN)),
        OpenError::OtherImage => ("belongs to another image", Error(ESTALE)),
    };
    let _ = request(Request::Explain, 0, 0, format!("{name} {why}").as_bytes());
    error
}

// --- Images ---------------------------------------------------------------------------

/// Pages of an image to load at once. Files that were made together are next to each other
/// in a layer, and reading 64 KB takes hardly longer than reading 4 KB.
const AHEAD_IN_IMAGE: u32 = 16;
const AHEAD: u32 = 8;

/// How many images to remember that no container uses.
const MAX_UNUSED_IMAGES: usize = 16;

/// An image that somebody uses, or that was used before. Then its pages can still be in
/// memory, and they are right, because an image never changes. But its files are closed, so
/// that the image store can delete them.
struct Image {
    id: Box<str>,
    files: Arc<ImageFs<Store>>,
    /// The numbers of its stores. They stay the same.
    layers: Vec<u32>,
    is_open: bool,
}

/// Only the disk's thread uses this. The last one in the list was used last.
static IMAGES: Lock<Vec<Image>> = Lock::new(Vec::new());

/// The index of an image whose layers are not open yet.
static NEXT_IMAGE: Lock<Option<(Box<str>, Tree)>> = Lock::new(None);

/// Finds an image, or opens it.
fn open_image(id: &str) -> Result<Arc<ImageFs<Store>>> {
    let mut images = IMAGES.lock();
    if let Some(index) = images.iter().position(|image| *image.id == *id) {
        images[index].open_again()?;
        let image = images.remove(index);
        let files = image.files.clone();
        images.push(image);
        return Ok(files);
    }
    let mut next = NEXT_IMAGE.lock();
    if next.as_ref().is_none_or(|(other, _)| **other != *id) {
        *next = Some((id.into(), read_tree(id)?));
    }
    let Some((_, tree)) = &*next else { return Err(Error(EIO)) };
    let names: Vec<_> = tree.layers().iter().map(|digest| layer_name(digest.as_ref())).collect();
    prepare(&names, READ)?;
    let keep = Keep::Cached { ahead: AHEAD_IN_IMAGE };
    let stores = names.iter().map(|name| open(name, READ, keep, None)).collect::<Result<Vec<_>>>()?;
    let layers = stores.iter().map(CachedStore::number).collect();
    let Some((id, tree)) = next.take() else { return Err(Error(EIO)) };
    let files = Arc::new(ImageFs::new(tree, stores));
    images.push(Image { id, files: files.clone(), layers, is_open: true });
    Ok(files)
}

/// Reads the index of an image.
fn read_tree(id: &str) -> Result<Tree> {
    let name = format!("image-{id}.index");
    prepare(&[name.clone()], READ)?;
    let store = open(&name, READ, Keep::Direct, None)?;
    let mut data = alloc::vec![0; cache().size(store.number())? as usize];
    let len = cache().read_directly(store.number(), 0, &mut data)?;
    data.truncate(len);
    Tree::open(data).map_err(|damaged| explain(&format!("The image {id}"), damaged.into()))
}

fn layer_name(digest: &[u8]) -> String {
    let mut name = String::from("layer-");
    for byte in digest {
        let _ = write!(name, "{byte:02x}");
    }
    name.push_str(".tar");
    name
}

impl Image {
    fn open_again(&mut self) -> Result<()> {
        if self.is_open {
            return Ok(());
        }
        let digests = self.files.tree().layers().iter();
        let names: Vec<_> = digests.map(|digest| layer_name(digest.as_ref())).collect();
        prepare(&names, READ)?;
        for (&number, name) in self.layers.iter().zip(&names) {
            open_as(number, name, READ)?;
            STORES.lock().insert(number, Opened { name: name.as_str().into(), access: READ });
        }
        self.is_open = true;
        Ok(())
    }

    fn close(&mut self) {
        self.is_open = false;
        for &number in &self.layers {
            cache().system().close(number);
        }
    }
}

/// Closes the files of images that no container uses any more.
fn close_images() {
    let mut images = IMAGES.lock();
    let is_unused = |image: &Image| Arc::strong_count(&image.files) == 1;
    if images.iter().any(|image| image.is_open && is_unused(image)) {
        // Some pages may still be on their way, because they were wanted ahead of time.
        while cache().work() {}
        images.iter_mut().filter(|image| image.is_open && is_unused(image)).for_each(Image::close);
    }
    let unused = images.iter().filter(|image| is_unused(image)).count();
    let mut left = unused.saturating_sub(MAX_UNUSED_IMAGES);
    images.retain(|image| {
        let goes = left > 0 && is_unused(image);
        left -= usize::from(goes);
        !goes
    });
}

// --- Containers and volumes --------------------------------------------------------------

type Files = StoredFiles<Store, FilesLock<State<Store>>>;

/// What all containers and volumes may take together, with everything else on the disk.
static BUDGET: Budget = Budget::new();

/// A file system that is open. The host knows it by its place in the list, plus 1.
struct Open {
    /// What its stores are called, without the ending.
    name: Box<str>,
    /// The disk's thread frees this in the end.
    files: &'static Files,
    /// For the next mount.
    instance: Weak<Instance>,
    /// Keeps it open until the host has mounted it, and how often the host asked for it.
    claim: Option<Arc<Instance>>,
    claims: u32,
    /// The kernel does not use it any more. If the disk did not take its last changes: when to try again.
    is_unused: bool,
    /// Removed while another container still held a file open; drop without syncing once unused.
    is_deleted: bool,
    try_again_at: Time,
    kind: Type,
    medium: Medium,
}

/// Only the disk's thread adds and removes something.
static OPEN: Lock<Vec<Option<Open>>> = Lock::new(Vec::new());

/// Passes on what happens in the file system with this number.
struct Listener(u32);

impl wci_files::Listener for Listener {
    fn report(&self, event: file_system::Event) {
        file_system::report(event);
    }

    fn changed_entry(
        &self,
        directory: Node,
        name: &[u8],
        what: file_system::What,
        is_directory: bool,
        replaced: bool,
        child: Option<Node>,
    ) {
        followers::note_entry(self.0, directory, name, what, is_directory, replaced, child);
    }

    fn lost(&self, watch: file_system::Watch) {
        inotify::lose(watch);
    }
}

/// Any thread can call this, when the last mount goes away.
fn unused(number: u32) {
    if let Some(Some(open)) = OPEN.lock().get_mut(number as usize - 1) {
        open.is_unused = true;
    }
    cache().ring();
}

fn with_open<R>(number: u32, act: impl FnOnce(&mut Open) -> R) -> Result<R> {
    let mut open = OPEN.lock();
    let open = open.get_mut((number as usize).wrapping_sub(1)).and_then(Option::as_mut);
    open.map(act).ok_or(Error(EINVAL))
}

/// Takes a file system out of the list if the kernel does not use it any more.
fn take_unused(is_wanted: impl Fn(&Open) -> bool) -> Option<(usize, Open)> {
    let mut list = OPEN.lock();
    let is_it = |open: &Option<Open>| open.as_ref().is_some_and(|open| open.is_unused && is_wanted(open));
    let index = list.iter().position(is_it)?;
    list[index].take().map(|open| (index, open))
}

/// Drops the file systems that the kernel does not use any more. If the disk does not take their last
/// changes, for example because it is full, they stay open, and this tries again later.
fn close_unused() {
    let mut is_any = false;
    let now = clock::now();
    while let Some((index, mut open)) = take_unused(|open| open.is_deleted || open.try_again_at <= now) {
        if !open.is_deleted && open.files.sync_all().is_err() {
            open.try_again_at = now + SYNC_AFTER;
            SYNC_AT.set(SYNC_AT.get().or(Some(open.try_again_at)));
            // Only this thread puts something into the list, so the place is still free.
            OPEN.lock()[index] = Some(open);
            continue;
        }
        let deleted = open.is_deleted.then(|| open.name.clone());
        open.free();
        if let Some(name) = deleted {
            let _ = request(Request::Delete, 0, 0, name.as_bytes());
        }
        is_any = true;
    }
    if is_any {
        close_images();
    }
}

impl Open {
    /// Whatever is not on the disk yet is lost.
    fn free(self) {
        let files = unsafe { Box::from_raw(ptr::from_ref(self.files).cast_mut()) };
        if matches!(self.medium, Medium::Disk { .. }) {
            BUDGET.closed(blocks_of(&files.stores().data));
        }
        drop(files);
    }
}

/// Finds a file system that is already open, for one more mount.
fn find_open(name: &str) -> Option<u32> {
    loop {
        close_unused();
        let mut list = OPEN.lock();
        let is_it =
            |open: &Option<Open>| open.as_ref().is_some_and(|open| !open.is_deleted && *open.name == *name);
        let index = list.iter().position(is_it)?;
        let open = list[index].as_mut()?;
        if let Some(instance) = open.instance.upgrade() {
            open.claim = Some(instance);
            open.claims += 1;
            return Some(index as u32 + 1);
        }
        if open.is_unused {
            // The disk did not take its last changes. They are still here.
            let instance = Instance::new(open.files, open.kind);
            open.instance = Arc::downgrade(&instance);
            (open.claim, open.claims, open.is_unused) = (Some(instance), 1, false);
            return Some(index as u32 + 1);
        }
        // The last mount is just going away.
        drop(list);
        help();
    }
}

/// Where to keep the files of a container or a volume.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Medium {
    Disk {
        /// They do not go back with the machine to an earlier moment.
        stays: bool,
    },
    /// The memory of the kernel. They are gone after the last mount.
    Memory,
}

fn blocks_of(store: &Store) -> u32 {
    store.size().map_or(0, |size| size.div_ceil(4096) as u32)
}

/// What the stores of a file system are called.
fn stores_of(name: &str) -> [String; 2] {
    [format!("{name}.data"), format!("{name}.index")]
}

/// How to open a file system on the disk. The number is that in the list.
fn options(number: u32, medium: Medium) -> Options<Store> {
    let now = host::now(CLOCK_REALTIME);
    // If a volume that stays is deleted and created anew, then after going back, programs can still
    // have files of the old one open. So the new one must not use any of its numbers. Microseconds
    // are fine enough for that, and JavaScript can still tell such numbers apart.
    let first_node = (medium == Medium::Disk { stays: true }).then_some(now as Node / 1000);
    Options {
        owner: Owner { permissions: 0o755, owner: 0, group: 0 },
        first_node,
        now,
        listener: Some(Box::new(Listener(number))),
        budget: matches!(medium, Medium::Disk { .. }).then_some(&BUDGET),
        write_later: true,
        when_unused: Some((unused, number)),
        ..Options::default()
    }
}

/// Opens a container or a volume, or creates it. Returns its number.
fn open_files(name: String, kind: Type, image: Option<&str>, medium: Medium) -> Result<u32> {
    match find_open(&name) {
        Some(number) => Ok(number),
        None => open_new(name, kind, image, medium, Files::open),
    }
}

/// The same for one that is not open yet. `read` finds out from its stores which files there are.
fn open_new(
    name: String,
    kind: Type,
    image: Option<&str>,
    medium: Medium,
    read: impl FnOnce(Stores<Store>, Options<Store>) -> core::result::Result<Files, OpenError>,
) -> Result<u32> {
    let image = image.map(open_image).transpose()?;
    let mut limits = wci_files::Limits::default();
    let stores = match medium {
        Medium::Disk { .. } => {
            let names = stores_of(&name);
            prepare(&names, CHANGE)?;
            let data = open(&names[0], CHANGE, Keep::Cached { ahead: AHEAD }, None)?;
            BUDGET.opened(blocks_of(&data));
            let index = open(&names[1], CHANGE, Keep::Direct, Some(data.number()))?;
            Stores { data, index }
        }
        Medium::Memory => {
            // Nobody reads the journal, so there is no reason to begin a new one.
            (limits.journal, limits.held) = (u64::MAX, usize::MAX);
            Stores { data: open_in_memory(Keep::Memory), index: open_in_memory(Keep::Nowhere) }
        }
    };
    let number = {
        let mut list = OPEN.lock();
        let free = list.iter().position(Option::is_none).unwrap_or(list.len());
        if free == list.len() {
            list.push(None);
        }
        free as u32 + 1
    };
    let options = Options { image, limits, ..options(number, medium) };
    let files = read(stores, options).map_err(|error| explain(&name, error))?;
    let files: &'static Files = Box::leak(Box::new(files));
    let instance = Instance::new(files, kind);
    let open = Open {
        name: name.into(),
        files,
        instance: Arc::downgrade(&instance),
        claim: Some(instance),
        claims: 1,
        is_unused: false,
        is_deleted: false,
        try_again_at: 0,
        kind,
        medium,
    };
    OPEN.lock()[number as usize - 1] = Some(open);
    Ok(number)
}

// --- For the kernel thread ------------------------------------------------------------------

/// The disk worker as a thread. It has no process, so it is not one of the slots.
static THREAD: Thread = Thread::NEW;
const STACK_SIZE: usize = 256 * 1024;

/// How many messages the host has sent to the disk worker. See `serve`.
static MESSAGES: AtomicU32 = AtomicU32::new(0);

/// What the host needs to start the disk worker and to wake it.
#[repr(C)]
struct Start {
    thread: *const Thread,
    /// Its top.
    stack: *const u8,
    /// To wake the worker, add 1 to `messages` and to `bell`, and notify those who wait for
    /// `bell`.
    messages: *const AtomicU32,
    bell: *const AtomicU32,
}

/// Prepares the page cache, or changes its limits. They are in bytes: for its size, and for
/// what can wait to be written.
#[unsafe(export_name = "host.prepare_disk")]
extern "C" fn prepare_disk(size: usize, unwritten: usize, to: &mut Start) -> i32 {
    let limits = wci_disk::Limits { size, unwritten };
    match CACHE.get() {
        Some(cache) => cache.set_limits(limits),
        None => CACHE.set(Some(Box::leak(Box::new(Cache::new(Disk, limits))))),
    }
    if THREAD.stack.get().is_null() {
        match heap::allocate(STACK_SIZE) {
            Ok(stack) => THREAD.stack.set(stack),
            Err(error) => return -error.0,
        }
    }
    let stack = unsafe { THREAD.stack.get().add(STACK_SIZE) };
    *to = Start { thread: &THREAD, stack, messages: &MESSAGES, bell: cache().bell() };
    0
}

/// Docker has volumes and small files such as `/etc/hosts` on the PC's own disk.
const DISK: &[u8] = b"/dev/vda1";

/// Mounts a file system that is open, or a part of it. The text is the path, followed by the
/// path inside the file system, and by the place on the disk that Docker would have for that.
/// For the layers of an image, there is none. `flags` are those in mounts.rs. The first mount of a
/// container is its `/`. For all others, the place is created if it is missing. Programs may
/// already run.
#[unsafe(export_name = "host.mount_files")]
unsafe extern "C" fn mount_files(
    container: u32,
    number: u32,
    text: *const u8,
    path_len: usize,
    part_len: usize,
    origin_len: usize,
    flags: u32,
) -> i32 {
    let text = unsafe { from_raw_parts(text, path_len + part_len + origin_len) };
    let (path, text) = text.split_at(path_len);
    let (part, origin) = text.split_at(part_len);
    let mount = || {
        let container = container::find(container)?;
        let instance = instance(number)?;
        if container.mounts.all().is_empty() {
            return mounts::mount(container, instance, path, How { flags, ..How::default() });
        }
        let found = find_part(instance, part, flags)?;
        ensure_place(&container.mounts.root(), path, found.kind(), flags)?;
        let inside = [b"/", part].concat();
        let (source, part) = if origin.is_empty() { (&b""[..], &inside[..]) } else { (DISK, origin) };
        mounts::bind(container, found, path, How { flags, source, part, ..How::default() })
    };
    crate::reply(mount().map(|()| 0))
}

/// A file system that is open, for one more mount.
pub fn instance(number: u32) -> Result<Arc<Instance>> {
    with_open(number, |open| open.instance.upgrade())?.ok_or(Error(EINVAL))
}

/// Remembers from now on in which directories something changes. `None` if these are not the files
/// of a container or volume.
pub fn follow(instance: &Arc<Instance>) -> Option<Follower> {
    let is_it = |open: &Open| Weak::as_ptr(&open.instance) == Arc::as_ptr(instance);
    let index = OPEN.lock().iter().position(|open| open.as_ref().is_some_and(is_it))?;
    Some(Follower::new(index as u32 + 1, instance.device))
}

/// Remembers from now on which entries change. `None` if these are not the files of a container
/// or volume.
pub fn follow_entries(instance: &Arc<Instance>) -> Option<Follower> {
    let is_it = |open: &Open| Weak::as_ptr(&open.instance) == Arc::as_ptr(instance);
    let index = OPEN.lock().iter().position(|open| open.as_ref().is_some_and(is_it))?;
    Some(Follower::new_entries(index as u32 + 1, instance.device))
}

/// Finds something in a file system. Symlinks must not lead out of there. Files are mounted by their
/// names. With BY_NAME, everything is, and there does not have to be anything yet.
pub fn find_part(instance: Arc<Instance>, path: &[u8], flags: u32) -> Result<Part> {
    let path = if path.is_empty() { b"." } else { path };
    let top = mounts::top_of(instance);
    let found = paths::walk_with(&process::HOST, &top, path, LastLink::Follow, rule::BENEATH)?;
    if flags & BY_NAME != 0 && (!found.is_ordinary() || found.wants_directory) {
        return Err(Error(EISDIR));
    }
    let name = found.name().into();
    match found.file {
        Some(file) if file.kind == Kind::Directory && flags & BY_NAME == 0 => Ok(Part::File(file)),
        None if flags & BY_NAME == 0 => Err(Error(ENOENT)),
        _ => Ok(Part::Name(found.directory, name)),
    }
}

/// Creates the place for a mount with these flags if it does not exist.
pub fn ensure_place(root: &Location, path: &[u8], kind: Kind, flags: u32) -> Result<()> {
    match paths::walk(&process::HOST, root, path, LastLink::Follow) {
        // Otherwise the name would get a file, in the other file system.
        Ok(found) if found.directory.shown_name().is_some() => return Err(Error(EBUSY)),
        Ok(Found { file: Some(_), .. }) => return Ok(()),
        Ok(_) | Err(Error(ENOENT)) => {}
        Err(error) => return Err(error),
    }
    let now = host::now(CLOCK_REALTIME);
    if flags & FAKE_OWNER != 0 {
        // For `/home/node/.config/gh` in Docker, `.config` would belong to root, and the user of the
        // container could have nothing else in there.
        names::create_above(root, path, names::Above::OfTheOneAbove, now)?;
    }
    let new = if kind == Kind::Directory { New::Directory } else { New::File };
    let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
    names::create_for_host(root, path, new, owner, now).map(drop)
}

/// Creates a directory, and those above it. If there is something already, it stays as it is.
#[unsafe(export_name = "host.create_directory")]
unsafe extern "C" fn create_directory(container: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let create = |container: &Container| ensure_place(&container.mounts.root(), path, Kind::Directory, 0);
    crate::reply(container::find(container).and_then(create).map(|()| 0))
}

/// What Docker puts into every container on top of its image. Most of it are places for what is
/// mounted later.
const PLACES: [(&[u8], New); 10] = [
    (b"/dev/pts", New::Directory),
    (b"/dev/shm", New::Directory),
    (b"/proc", New::Directory),
    (b"/sys", New::Directory),
    (b"/.dockerenv", New::File),
    (b"/dev/console", New::File),
    (b"/etc/hostname", New::File),
    (b"/etc/hosts", New::File),
    (b"/etc/resolv.conf", New::File),
    (b"/etc/mtab", New::Symlink(b"/proc/mounts")),
];

/// Creates those files in a new container, in place of what the image has there.
#[unsafe(export_name = "host.prepare_layer")]
extern "C" fn prepare_layer(container: u32) -> i32 {
    let create = |root: &Location, path: &[u8], new: New| {
        let now = host::now(CLOCK_REALTIME);
        match paths::walk(&process::HOST, root, path, LastLink::Name) {
            Ok(Found { file: Some(file), .. }) if file.kind == Kind::Directory => return Ok(()),
            Ok(found @ Found { file: Some(_), .. }) => {
                found.directory.remove(found.directory.node, found.name(), false, now)?;
            }
            _ => {}
        }
        let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
        names::create_for_host(root, path, new, owner, now).map(drop)
    };
    let prepare = || {
        let root = container::find(container)?.mounts.root();
        PLACES.into_iter().try_for_each(|(path, new)| create(&root, path, new))
    };
    crate::reply(prepare().map(|()| 0))
}

/// Is this one of those files, and still as it was created? The two directories above them count
/// too. Whoever compares a container with its image should not mention it.
fn is_prepared(path: &[u8], attributes: &Attributes, target: &[u8]) -> bool {
    let is_like = |new: New| match new {
        New::Symlink(place) => target == place,
        _ => {
            attributes.kind == new.kind()
                && (attributes.permissions, attributes.owner, attributes.group) == (0o755, 0, 0)
        }
    };
    let is_empty = attributes.kind != Kind::File || attributes.size == 0;
    let directories = [&b"/dev"[..], b"/etc"].map(|path| (path, New::Directory));
    is_empty && PLACES.into_iter().chain(directories).any(|(place, new)| place == path && is_like(new))
}

/// A file with this text that is not in any container yet.
pub fn small_file(content: &[u8]) -> Result<Location> {
    let now = host::now(CLOCK_REALTIME);
    let owner = |permissions| Owner { permissions, owner: 0, group: 0 };
    let files = MemoryFiles::create(owner(0o755), Limits::DEFAULT, false, now)?;
    // Like volumes, it is not in the container.
    let top = mounts::top_of(Instance::in_memory(files, Type::VOLUME));
    let file = top.sibling(files.create(top.node, b"file", New::File, owner(0o644), now)?, Kind::File);
    files.write(file.node, Position::At(0), &mut Input::from_kernel(content), now)?;
    Ok(file)
}

/// Mounts a small file that only this container has, for example as `/etc/hosts`. The text is
/// the path, followed by the place on the disk that Docker would have for it, and the contents.
#[unsafe(export_name = "host.mount_file")]
unsafe extern "C" fn mount_file(
    container: u32,
    text: *const u8,
    path_len: usize,
    origin_len: usize,
    len: usize,
) -> i32 {
    let text = unsafe { from_raw_parts(text, path_len + origin_len + len) };
    let (path, text) = text.split_at(path_len);
    let (origin, content) = text.split_at(origin_len);
    let mount = || {
        let container = container::find(container)?;
        ensure_place(&container.mounts.root(), path, Kind::File, 0)?;
        let how = How { source: DISK, part: origin, is_own: true, ..How::default() };
        mounts::bind(container, small_file(content)?, path, how)
    };
    crate::reply(mount().map(|()| 0))
}

/// Takes away what is mounted at a place, also while programs run. Files that are open there stay
/// usable. Fails with EINVAL if nothing is mounted there, and with EBUSY if something is mounted
/// inside.
#[unsafe(export_name = "host.unmount")]
unsafe extern "C" fn unmount(container: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let unmount = |container: &'static Container| {
        let root = container.mounts.root();
        // A mount that shows a name can lead to a symlink, or to nothing.
        let named = paths::walk(&process::HOST, &root, path, LastLink::Name)?;
        let place = if named.directory.shown_name().is_some() {
            named.directory
        } else {
            paths::find(&process::HOST, &root, path)?
        };
        container.mounts.remove(&place)
    };
    crate::reply(container::find(container).and_then(unmount).map(|()| 0))
}

/// Unmounts everything except `/`, before a container starts again, or after it has ended.
#[unsafe(export_name = "host.unmount_all")]
extern "C" fn unmount_all(container: u32) -> i32 {
    crate::reply(container::find(container).map(|container| {
        container.mounts.keep_first();
        0
    }))
}

/// The host has mounted a file system wherever it wanted. From now on, it stays open as long
/// as it is mounted somewhere.
#[unsafe(export_name = "host.release_files")]
extern "C" fn release_files(number: u32) -> i32 {
    let release = |open: &mut Open| {
        open.claims = open.claims.saturating_sub(1);
        if open.claims == 0 { open.claim.take() } else { None }
    };
    // The last use ends without the lock, because that calls `unused`.
    crate::reply(with_open(number, release).map(|claim| {
        drop(claim);
        0
    }))
}

/// Where a path leads to: a node, and the number of its file system.
#[repr(C)]
struct Place {
    node: Node,
    number: u32,
}

/// Follows a path to a directory. Fails with EXDEV if that is not in a file system from here.
#[unsafe(export_name = "host.find_files")]
unsafe extern "C" fn find_files(container: u32, path: *const u8, len: usize, to: &mut Place) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let mut find = || {
        let container = container::find(container)?;
        let found = paths::find(&process::HOST, &container.mounts.root(), path)?;
        let instance = Arc::as_ptr(&found.mount.instance);
        let is_it =
            |open: &Option<Open>| open.as_ref().is_some_and(|open| ptr::eq(open.instance.as_ptr(), instance));
        let index = OPEN.lock().iter().position(is_it).ok_or(Error(EXDEV))?;
        *to = Place { node: directory(&found)?, number: index as u32 + 1 };
        Ok(0)
    };
    crate::reply(find())
}

/// Finds a directory in a file system that is open, as `mount_files` does with a part of it.
#[unsafe(export_name = "host.find_part")]
unsafe extern "C" fn find_directory(number: u32, path: *const u8, len: usize, to: &mut Place) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let mut find = || {
        let Part::File(found) = find_part(instance(number)?, path, 0)? else { return Err(Error(ENOTDIR)) };
        *to = Place { node: directory(&found)?, number };
        Ok(0)
    };
    crate::reply(find())
}

/// What a container has changed, compared with its image. Not for the disk's thread, like the next
/// two. The caller has to make sure that the files stay open.
pub fn changes(number: u32) -> Result<Vec<Change>> {
    with_open(number, |open| open.files)?.changes(&is_prepared)
}

/// The same as a layer for an image.
pub fn layer(number: u32) -> Result<Vec<Change>> {
    with_open(number, |open| open.files)?.layer(&is_prepared)
}

/// How many bytes there are in files whose data is not from the image.
pub fn size(number: u32) -> Result<u64> {
    with_open(number, |open| open.files).map(StoredFiles::size)
}

fn directory(found: &Location) -> Result<Node> {
    if found.kind == Kind::Directory { Ok(found.node) } else { Err(Error(ENOTDIR)) }
}

/// Forgets pages that are the same as on the disk, before the memory is saved to a file.
#[unsafe(export_name = "host.drop_clean_pages")]
extern "C" fn drop_clean_pages() {
    cache().drop_clean();
}

/// Numbers for tests, and for people who want to know.
#[unsafe(export_name = "host.count_disk")]
extern "C" fn count_disk(to: &mut Counts) {
    *to = cache().counts();
}

// --- For the disk worker ----------------------------------------------------------------------

/// How long changes stay in memory before they go to the disk. From then on, they survive if somebody
/// closes the tab, or if the browser crashes. A tab is closed more often than a PC loses its power, so
/// this has to be short. It is not 0, because whoever writes much changes the same pages many times.
const WRITE_OUT_AFTER: Time = SECOND / 20;
/// How long before they are safe if the PC loses power. ext4 does this as often.
const SYNC_AFTER: Time = 5 * SECOND;
/// When to try again if another thread was using a file system. Each time, this doubles.
const TRY_AGAIN_AFTER: Time = SECOND / 200;

/// When to do this the next time. Only for the disk's thread.
static WRITE_OUT_AT: Field<Option<Time>> = Field::new(None);
static SYNC_AT: Field<Option<Time>> = Field::new(None);
/// How many blocks the browser would still take, if the host knows it.
static ROOM: AtomicU32 = AtomicU32::new(u32::MAX);
static HAS_LIMIT: AtomicBool = AtomicBool::new(false);
/// How often writing out has not worked in a row.
static FAILURES: Field<u32> = Field::new(0);

/// Whether there are changes that nobody has written out yet.
static HAS_CHANGES: AtomicBool = AtomicBool::new(false);
static IS_URGENT: AtomicBool = AtomicBool::new(false);

/// A program has ended, so what it has written should be with the browser now. After `git commit`, a
/// person can close the tab, although the shell goes on. This does not wait: that would cost each
/// step of a script some milliseconds.
pub fn hurry() {
    // A machine can be without a disk.
    let Some(cache) = CACHE.get() else { return };
    if (HAS_CHANGES.load(SeqCst) || cache.has_changed()) && !IS_URGENT.swap(true, SeqCst) {
        cache.ring();
    }
}

fn is_due(plan: &Field<Option<Time>>, now: Time) -> bool {
    let is_due = plan.get().is_some_and(|time| time <= now);
    if is_due {
        plan.set(None);
    }
    is_due
}

/// Calls this for every file system that is open. Returns whether it worked for all of them.
fn each_open(mut act: impl FnMut(&'static Files) -> bool) -> bool {
    let mut all = true;
    let mut index = 0;
    loop {
        // Only this thread frees them, so the lock can go before they are used.
        let files = OPEN.lock().get(index).map(|open| open.as_ref().map(|open| open.files));
        match files {
            None => return all,
            Some(files) => all &= files.is_none_or(&mut act),
        }
        index += 1;
    }
}

/// Does what is due when there is nothing else to do. Returns when it has to be called
/// again, in milliseconds.
fn tidy_up() -> Option<u32> {
    close_unused();
    let now = clock::now();
    if cache().take_changed() {
        WRITE_OUT_AT.set(WRITE_OUT_AT.get().or(Some(now + WRITE_OUT_AFTER)));
        SYNC_AT.set(SYNC_AT.get().or(Some(now + SYNC_AFTER)));
        HAS_CHANGES.store(true, SeqCst);
    }
    if IS_URGENT.swap(false, SeqCst) && WRITE_OUT_AT.get().is_some() {
        WRITE_OUT_AT.set(Some(now));
    }
    // If another thread is using a file system right now, its turn comes later.
    if is_due(&WRITE_OUT_AT, now) {
        // Before the attempt, because more changes can come during it.
        HAS_CHANGES.store(false, SeqCst);
        if each_open(Files::try_write_out) {
            FAILURES.set(0);
        } else {
            WRITE_OUT_AT.set(Some(now + (TRY_AGAIN_AFTER << FAILURES.get().min(8))));
            HAS_CHANGES.store(true, SeqCst);
            FAILURES.set(FAILURES.get().min(8) + 1);
        }
    }
    if is_due(&SYNC_AT, now) {
        cache().try_again();
        if !each_open(Files::sync_soon) {
            SYNC_AT.set(Some(now + SYNC_AFTER));
        }
    }
    let next = WRITE_OUT_AT.get().into_iter().chain(SYNC_AT.get()).min()?;
    Some(((next - now).max(0) / 1_000_000) as u32 + 1)
}

/// Does everything that there is to do. Returns the milliseconds until there will be more,
/// or infinity. The host reads the bell before it calls this, and then waits until that has
/// changed.
#[unsafe(export_name = "disk.work")]
extern "C" fn work() -> f64 {
    loop {
        while cache().work() {}
        let next = tidy_up();
        if !cache().work() {
            if HOST_HAS_WORK.swap(false, SeqCst) {
                return 0.0;
            }
            return next.map_or(f64::INFINITY, f64::from);
        }
    }
}

/// The disk's thread has to go back to the host, although there is no message.
static HOST_HAS_WORK: AtomicBool = AtomicBool::new(false);

/// Makes `serve` go back to the host. It asks for that while the kernel writes something.
#[unsafe(export_name = "disk.come_back")]
extern "C" fn come_back() {
    HOST_HAS_WORK.store(true, SeqCst);
}

/// Works, and sleeps in between, until the host has sent a message. `received` is how many
/// have arrived so far.
#[unsafe(export_name = "disk.serve")]
extern "C" fn serve(received: u32) {
    loop {
        // Whoever changes something after one of these looks rings later than this.
        let bell = cache().bell().load(SeqCst);
        if MESSAGES.load(SeqCst) != received || HOST_HAS_WORK.swap(false, SeqCst) {
            return;
        }
        if !cache().work() {
            let next = tidy_up();
            if HOST_HAS_WORK.load(SeqCst) {
                continue;
            }
            cache().sleep(bell, next);
        }
    }
}

unsafe fn text<'a>(text: *const u8, len: usize) -> Result<&'a str> {
    str::from_utf8(unsafe { from_raw_parts(text, len) }).map_err(|_| Error(EINVAL))
}

fn reply(result: Result<u32>) -> i32 {
    crate::reply(result.map(|number| number as i32))
}

/// Opens the files of a container, or creates them. The text is its ID, followed by that of
/// its image. The next functions all return a number for `mount_files`. If they fail with
/// EAGAIN, the host has to open some stores first.
#[unsafe(export_name = "disk.open_container")]
unsafe extern "C" fn open_container(ids: *const u8, id_len: usize, image_len: usize, in_memory: bool) -> i32 {
    let open = || {
        let ids = unsafe { text(ids, id_len + image_len) }?;
        let (id, image) = ids.split_at_checked(id_len).ok_or(Error(EINVAL))?;
        let medium = if in_memory { Medium::Memory } else { Medium::Disk { stays: false } };
        open_files(format!("container-{id}"), Type::LAYERS, Some(image), medium)
    };
    reply(open())
}

/// If the volume `stays`, it does not go back when the machine does.
#[unsafe(export_name = "disk.open_volume")]
unsafe extern "C" fn open_volume(name: *const u8, len: usize, stays: bool) -> i32 {
    let open = |name| open_files(format!("volume-{name}"), Type::VOLUME, None, Medium::Disk { stays });
    reply(unsafe { text(name, len) }.and_then(open))
}

/// What a repair has found, as [`Rescued`] has it.
#[repr(C)]
struct Report {
    until: Time,
    newest: Time,
    is_complete: u64,
    files: u64,
    nameless: u64,
    incomplete: u64,
    missing: u64,
    uncertain: u64,
}

/// Makes a damaged volume or container usable again, with what can still be read of it. The text is what
/// its stores are called, followed by the ID of its image, if it has one. This writes behind everything
/// that is there, so if it fails or is interrupted, nothing has changed.
///
/// `report` gets the numbers. `names` gets a line with a zero at the end for each gap (`g`, the times in
/// milliseconds and the number of files), and for each file that has lost something (a letter for the kind
/// of loss, and its path), as many as fit. Returns how many bytes that are.
#[unsafe(export_name = "disk.rescue")]
unsafe extern "C" fn rescue(
    text_at: *const u8,
    name_len: usize,
    image_len: usize,
    report: &mut Report,
    names: *mut u8,
    room: usize,
) -> i32 {
    let mut rescue = || {
        let all = unsafe { text(text_at, name_len + image_len) }?;
        let (name, image) = all.split_at_checked(name_len).ok_or(Error(EINVAL))?;
        if find_open(name).is_some() {
            return Err(Error(EBUSY));
        }
        let mut found = Rescued::default();
        let read = |stores, options| {
            let (files, rescued) = Files::rescue(stores, options)?;
            found = rescued;
            Ok(files)
        };
        let (kind, image) = match image {
            "" => (Type::VOLUME, None),
            image => (Type::LAYERS, Some(image)),
        };
        let number = open_new(name.into(), kind, image, Medium::Disk { stays: false }, read)?;
        release_files(number);
        let mut len = 0;
        let gaps = found.gaps.iter().map(|gap| {
            const MILLISECOND: Time = 1_000_000;
            let Gap { from, to, files } = *gap;
            format!("g{} {} {files}\0", from / MILLISECOND, to / MILLISECOND).into_bytes()
        });
        let files = found.names.iter().map(|(loss, path)| {
            let kind = match loss {
                Loss::Incomplete => b'i',
                Loss::Missing => b'm',
                Loss::Uncertain => b'u',
            };
            [&[kind][..], path, &[0]].concat()
        });
        for line in gaps.chain(files) {
            if len + line.len() > room {
                break;
            }
            unsafe { names.add(len).copy_from_nonoverlapping(line.as_ptr(), line.len()) };
            len += line.len();
        }
        let Rescued { until, is_complete, files, nameless, incomplete, missing, .. } = found;
        let Rescued { uncertain, newest, .. } = found;
        let is_complete = is_complete.into();
        *report = Report { until, newest, is_complete, files, nameless, incomplete, missing, uncertain };
        Ok(len as u32)
    };
    reply(rescue())
}

/// Opens an image, to mount it in containers that were made from another one. All of them share it,
/// so it has to be mounted read-only. It is like a container that never changes anything.
#[unsafe(export_name = "disk.open_image")]
unsafe extern "C" fn open_image_alone(id: *const u8, len: usize) -> i32 {
    let open = |id| open_files(format!("image-{id}"), Type::LAYERS, Some(id), Medium::Memory);
    reply(unsafe { text(id, len) }.and_then(open))
}

/// Copies what is in a directory to another one, if that is empty. Otherwise it returns 0. Both
/// file systems have to be open.
#[unsafe(export_name = "disk.fill")]
extern "C" fn fill(to: u32, to_node: Node, from: u32, from_node: Node) -> i32 {
    let fill = || {
        let to = with_open(to, |open| open.files)?;
        let from = with_open(from, |open| open.files)?;
        // Others go on reading and writing in the meantime.
        let mut pause = || while cache().work() {};
        let now = host::now(CLOCK_REALTIME);
        wci_files::fill((to, to_node), (from, from_node), now, &mut pause).map(u32::from)
    };
    reply(fill())
}

/// Forgets a file system whose stores are going to be deleted. The text is the name of the
/// stores without the ending. When `defer` is true and a file is still open in another container,
/// marks it deleted so it frees itself and asks the host to delete its stores once unused, and
/// returns 1. Otherwise returns 0 when freed (or not open) and fails with EBUSY if still in use.
#[unsafe(export_name = "disk.forget")]
unsafe extern "C" fn forget(name: *const u8, len: usize, defer: bool) -> i32 {
    let forget = |name: &str| {
        loop {
            if let Some((_, open)) = take_unused(|open| *open.name == *name) {
                open.free();
                close_images();
                return Ok(0);
            }
            let state = {
                let mut list = OPEN.lock();
                match list.iter_mut().flatten().find(|open| *open.name == *name) {
                    None => None,
                    Some(open) if open.instance.strong_count() > 0 => {
                        if defer {
                            open.is_deleted = true;
                            Some(true)
                        } else {
                            return Err(Error(EBUSY));
                        }
                    }
                    Some(_) => Some(false),
                }
            };
            match state {
                None => return Ok(0),
                Some(true) => return Ok(1),
                // The last mount is just going away.
                Some(false) => help(),
            }
        }
    };
    reply(unsafe { text(name, len) }.and_then(forget))
}

/// Returns when everything written so far is with the browser. From then on, it survives if somebody
/// closes the tab, but maybe not if the PC loses its power.
#[unsafe(export_name = "disk.write_out")]
extern "C" fn write_out() -> i32 {
    let mut result = Ok(());
    each_open(|files| {
        result = result.and(files.write_out());
        true
    });
    reply(result.and_then(|()| cache().finish_writing()).map(|()| 0))
}

/// Makes everything safe, also if the PC loses power.
#[unsafe(export_name = "disk.sync")]
extern "C" fn sync_all() -> i32 {
    close_unused();
    let mut result = Ok(0);
    each_open(|files| {
        if let Err(error) = files.sync_all() {
            result = Err(error);
        }
        true
    });
    reply(result)
}

// Some volumes do not go back when the machine does, for example the one with people's logins: a
// server may have replaced an old one in the meantime. The kernel's memory does go back. So what it
// knows about these volumes is wrong then, and has to be read again.

/// The volumes that stay and are open: their numbers, what their stores are called, and the files.
fn staying() -> Vec<(u32, Box<str>, &'static Files)> {
    let list = OPEN.lock();
    let all = list.iter().zip(1..).filter_map(|(open, number)| Some((number, open.as_ref()?)));
    let staying = all.filter(|(_, open)| open.medium == Medium::Disk { stays: true });
    staying.map(|(number, open)| (number, open.name.clone(), open.files)).collect()
}

/// The size of Cauldron's disk, what is on it besides the containers and volumes that are open, and what
/// the browser would still take. All in blocks of 4 KB.
#[unsafe(export_name = "disk.set_space")]
extern "C" fn set_space(limit: u32, others: u32, room: u32) {
    BUDGET.set_limit(limit);
    BUDGET.set_others(others);
    ROOM.store(room, SeqCst);
    HAS_LIMIT.store(true, SeqCst);
}

/// For what the host has written since then or, if it is negative, deleted.
#[unsafe(export_name = "disk.add_others")]
extern "C" fn add_others(blocks: i32) {
    match u32::try_from(blocks) {
        Ok(blocks) => BUDGET.closed(blocks),
        Err(_) => BUDGET.opened(blocks.unsigned_abs()),
    }
}

/// What is in use, with `others`.
#[unsafe(export_name = "disk.used_space")]
extern "C" fn used_space() -> u32 {
    BUDGET.used()
}

/// How many blocks the files of a container or a volume need, by the number of its data store. The largest
/// number if this is not one of them.
#[unsafe(export_name = "disk.used_blocks")]
extern "C" fn used_blocks(store: u32) -> u32 {
    let mut blocks = u32::MAX;
    each_open(|files| {
        let is_it = files.stores().data.number() == store;
        if is_it {
            blocks = files.used_blocks();
        }
        !is_it
    });
    blocks
}

/// Returns nothing as long as nobody has measured it.
pub fn space() -> Option<file_system::Usage> {
    let free_blocks = u64::from(BUDGET.left().min(ROOM.load(SeqCst)));
    let blocks = u64::from(BUDGET.limit());
    HAS_LIMIT.load(SeqCst).then_some(file_system::Usage {
        block_size: 4096,
        blocks,
        free_blocks,
        // There is no limit for files, but some programs do not like a 0.
        files: blocks,
        free_files: free_blocks,
    })
}

/// The last thing to do before the machine goes back. All others lose what they have not written.
#[unsafe(export_name = "disk.sync_staying")]
extern "C" fn sync_staying() -> i32 {
    reply(staying().iter().try_for_each(|(_, _, files)| files.sync_all()).map(|()| 0))
}

/// After the machine went back or was loaded, and before any program runs: whoever needs the volumes
/// that stay waits for `disk.open_again`. The others can already use what is in memory.
#[unsafe(export_name = "host.expect_files")]
extern "C" fn expect_files() {
    staying().iter().for_each(|(_, _, files)| files.lock().set_outdated(true));
}

/// After that: opens all stores again that were open. Can fail with EAGAIN, as above.
#[unsafe(export_name = "disk.open_again")]
extern "C" fn open_again() -> i32 {
    let staying = staying();
    let changed: Vec<_> = staying.iter().flat_map(|(_, name, _)| stores_of(name)).collect();
    let open_all = || {
        let stores = STORES.lock();
        for access in [READ, CHANGE] {
            let wanted = stores.values().filter(|store| store.access == access);
            prepare(&wanted.map(|store| String::from(&*store.name)).collect::<Vec<_>>(), access)?;
        }
        for (&number, store) in &*stores {
            let size = open_as(number, &store.name, store.access)?;
            if changed.iter().any(|name| **name == *store.name) {
                cache().start_again(number, size);
            }
        }
        Ok(())
    };
    let read = |(number, name, files): (u32, Box<str>, &'static Files)| {
        let options = options(number, Medium::Disk { stays: true });
        files.read_again(options).map_err(|error| explain(&name, error))?;
        files.lock().set_outdated(false);
        Ok(())
    };
    reply(open_all().and_then(|()| staying.into_iter().try_for_each(read)).map(|()| 0))
}
