//! `inotify`: tells programs what happens to files.
//!
//! There are two sources:
//!
//! - **A file system** reports what changes in it, whoever does that: a program, the host,
//!   or another container with the same volume. It knows each watch by a number, and calls
//!   [`report`].
//! - **The kernel** reports what changes nothing: that a program opens, reads or closes a
//!   file. An open file knows its directory and its name there. See [`tell`].
//!
//! Whoever holds several locks takes them in this order: a file system, the table of all
//! watches, the events of one inotify file. So nobody calls a file system while the table is
//! locked. A watch gets into the table before the file system knows it, and leaves the
//! table first. In between, reports about it find nothing.

use crate::abi::*;
use crate::file_system::{Kind, Node, What};
use crate::files::{Name, Special, SpecialKind};
use crate::mounts::{Instance, Location};
use crate::process::Process;
use crate::program::{Address, Output};
use crate::sync::{Field, Lock};
use crate::watchers::Watchers;
use crate::{Error, Result, heap};
use alloc::boxed::Box;
use alloc::collections::{BTreeMap, VecDeque};
use alloc::sync::{Arc, Weak};
use alloc::vec::Vec;
use core::ptr;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

// What a program can ask for. The numbers of `What` belong to these as well.
pub const READ: u32 = 0x001;
pub const CLOSED_AFTER_WRITING: u32 = 0x008;
pub const CLOSED: u32 = 0x010;
pub const OPENED: u32 = 0x020;
const ALL: u32 = 0xfff;

// What it also gets.
const UNMOUNTED: u32 = 0x2000;
const LOST: u32 = 0x4000;
/// The watch is over.
const ENDED: u32 = 0x8000;
const IS_DIRECTORY: u32 = 0x4000_0000;

// How to watch.
pub const ONLY_DIRECTORIES: u32 = 0x0100_0000;
pub const KEEP_LINK: u32 = 0x0200_0000;
/// Nothing about files that have no name in the directory any more.
const ONLY_WITH_NAME: u32 = 0x0400_0000;
const ONLY_NEW: u32 = 0x1000_0000;
const ADD: u32 = 0x2000_0000;
const ONCE: u32 = 0x8000_0000;

/// A mask without any of these says nothing.
const KNOWN: u32 = ALL
    | UNMOUNTED
    | LOST
    | ENDED
    | IS_DIRECTORY
    | ONLY_DIRECTORIES
    | KEEP_LINK
    | ONLY_WITH_NAME
    | ONLY_NEW
    | ADD
    | ONCE;

// As in Linux. /proc/sys/fs/inotify says the same.
const MAX_EVENTS: usize = 16384;
const MAX_FILES: u32 = 128;
const MAX_WATCHES: u32 = 1_048_576;

/// The numbers of watches stay below this, because volumes have no room for more.
const NUMBERS: u32 = 1 << 24;

const FIONREAD: u32 = 0x541B;

/// Which file: the number of its file system, and its own.
type File = (u64, Node);

fn number_of(file: &Location) -> File {
    (file.mount.instance.device, file.node)
}

// --- What waits for a program ------------------------------------------------------------

/// An open inotify file.
#[repr(C)]
pub struct Inotify {
    events: Lock<Events>,
    watchers: Watchers,
    /// Whose it is, for the limits: the number of the container, and a user.
    owner: (u32, u32),
    /// The last number that the program got for a watch. Only with the table locked.
    last: Field<i32>,
}

struct Events {
    waiting: VecDeque<Event>,
    /// How many bytes a program gets for them.
    size: usize,
    /// One of them says that others were lost.
    says_lost: bool,
}

struct Event {
    /// The program's number of the watch.
    watch: i32,
    what: u32,
    cookie: u32,
    name: Vec<u8>,
}

impl Event {
    /// Every event begins with four numbers.
    const HEADER: usize = 16;

    /// The length of the name with the zeros after it.
    fn padded(&self) -> usize {
        if self.name.is_empty() { 0 } else { (self.name.len() + 1).next_multiple_of(Self::HEADER) }
    }

    fn size(&self) -> usize {
        Self::HEADER + self.padded()
    }

    fn write(&self, to: &mut Output) -> Result<()> {
        let mut bytes = [0; Self::HEADER + (NAME_MAX as usize + 1).next_multiple_of(Self::HEADER)];
        let header = [self.watch as u32, self.what, self.cookie, self.padded() as u32];
        for (to, number) in bytes.chunks_exact_mut(4).zip(header) {
            to.copy_from_slice(&number.to_ne_bytes());
        }
        bytes[Self::HEADER..][..self.name.len()].copy_from_slice(&self.name);
        to.write(&bytes[..self.size()])
    }
}

impl Events {
    /// Returns whether there is something new.
    fn add(&mut self, watch: i32, what: u32, cookie: u32, name: &[u8]) -> bool {
        let is_full = self.waiting.len() >= MAX_EVENTS;
        if !is_full && let Some(last) = self.waiting.back() {
            // The program does not have to hear the same twice in a row.
            if last.watch == watch && last.what == what && what & ENDED == 0 && last.name == name {
                return false;
            }
        }
        let mut copy = Vec::new();
        let fits =
            !is_full && copy.try_reserve_exact(name.len()).is_ok() && self.waiting.try_reserve(2).is_ok();
        if !fits {
            return self.lose();
        }
        copy.extend_from_slice(name);
        self.push(Event { watch, what, cookie, name: copy });
        true
    }

    /// Says that some events are missing. Returns whether that is new.
    fn lose(&mut self) -> bool {
        if self.says_lost || self.waiting.try_reserve(1).is_err() {
            return false;
        }
        self.says_lost = true;
        self.push(Event { watch: -1, what: LOST, cookie: 0, name: Vec::new() });
        true
    }

    fn push(&mut self, event: Event) {
        self.size += event.size();
        self.waiting.push_back(event);
    }

    /// Takes the next event if it fits in the room.
    fn take(&mut self, room: usize) -> Option<Event> {
        let event = self.waiting.pop_front_if(|event| event.size() <= room)?;
        self.size -= event.size();
        self.says_lost &= event.what != LOST;
        Some(event)
    }
}

impl Inotify {
    /// Fails if the user has too many of them.
    pub fn new(process: &Process) -> Result<Self> {
        let owner = (process.container.get(), process.user.lock().uid);
        let mut table = TABLE.lock();
        let usage = table.usage.entry(owner).or_default();
        if usage.files >= MAX_FILES {
            return Err(Error(EMFILE));
        }
        usage.files += 1;
        let events = Events { waiting: VecDeque::new(), size: 0, says_lost: false };
        Ok(Self { events: Lock::new(events), watchers: Watchers::NEW, owner, last: Field::new(0) })
    }

    fn add(&self, watch: i32, what: u32, cookie: u32, name: &[u8]) {
        // Whoever is told looks at the events, so they must not be locked by then.
        let is_new = self.events.lock().add(watch, what, cookie, name);
        if is_new {
            self.watchers.notify(POLLIN);
        }
    }

    /// The program has to look at everything again.
    fn lose(&self) {
        let is_new = self.events.lock().lose();
        if is_new {
            self.watchers.notify(POLLIN);
        }
    }

    /// Fails if a program cannot ask for this.
    pub fn check_mask(mask: u32) -> Result<()> {
        if mask & KNOWN == 0 { Err(Error(EINVAL)) } else { Ok(()) }
    }

    /// Both together would be a contradiction.
    pub fn check_ways(mask: u32) -> Result<()> {
        if mask & ADD != 0 && mask & ONLY_NEW != 0 { Err(Error(EINVAL)) } else { Ok(()) }
    }

    /// Begins to watch a file, or changes what the program wants to know about it. Returns
    /// the program's number for it.
    pub fn watch(&'static self, file: &Location, mask: u32) -> Result<i32> {
        stop_ended();
        let (number, for_program) = {
            let mut table = TABLE.lock();
            if let Some(watch) = table.find(self, number_of(file)) {
                if mask & ONLY_NEW != 0 {
                    return Err(Error(EEXIST));
                }
                let before = if mask & ADD != 0 { watch.mask } else { 0 };
                watch.mask = before | mask & (ALL | ONLY_WITH_NAME | ONCE);
                return Ok(watch.for_program);
            }
            table.add(self, file, mask)?
        };
        let files = file.mount.instance.files;
        match files.watch(file.node, number) {
            // Then only the kernel's own events arrive, for example in `/proc`.
            Ok(()) | Err(Error(EOPNOTSUPP)) => {}
            Err(error) => {
                TABLE.lock().remove(number);
                return Err(error);
            }
        }
        // Another thread may have ended it before the file system knew it.
        if !TABLE.lock().watches.contains_key(&number) {
            files.stop_watching(file.node, number);
        }
        Ok(for_program)
    }

    /// Ends a watch. The program gets an event for that as well.
    pub fn stop_watching(&'static self, for_program: i32) -> Result<()> {
        {
            let mut table = TABLE.lock();
            let number = *table.by_program.get(&(self.address(), for_program)).ok_or(Error(EINVAL))?;
            table.end(number);
        }
        stop_ended();
        Ok(())
    }

    fn address(&self) -> usize {
        ptr::from_ref(self).addr()
    }
}

impl Special for Inotify {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Watches
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        stop_ended();
        let first = self.watchers.wait_or_fail(POLLIN, can_wait, || {
            let mut events = self.events.lock();
            match events.take(to.room()) {
                None if !events.waiting.is_empty() => Err(Error(EINVAL)),
                event => Ok(event),
            }
        })?;
        // As on Linux, an event is lost if it cannot be written.
        first.write(to)?;
        loop {
            let Some(next) = self.events.lock().take(to.room()) else { return Ok(()) };
            next.write(to)?;
        }
    }

    fn poll(&self) -> i32 {
        if self.events.lock().waiting.is_empty() { 0 } else { POLLIN }
    }

    fn watchers(&self) -> &Watchers {
        &self.watchers
    }

    fn control(&self, request: u32, argument: i64) -> Result<i64> {
        if request != FIONREAD {
            return Err(Error(ENOTTY));
        }
        let size = self.events.lock().size as i32;
        Address::of(argument as u64)?.write(&size)?;
        Ok(0)
    }

    fn close(&'static self) {
        TABLE.lock().close(self);
        stop_ended();
        let this = ptr::from_ref(self).cast_mut();
        unsafe { this.drop_in_place() };
        heap::release(this.cast(), size_of::<Self>());
    }
}

// --- All watches -------------------------------------------------------------------------

static TABLE: Lock<Table> = Lock::new(Table {
    watches: BTreeMap::new(),
    by_file: BTreeMap::new(),
    by_program: BTreeMap::new(),
    usage: BTreeMap::new(),
    ended: Vec::new(),
    last: 0,
});

/// How many watches there are. Usually there are none, and then opening a file only costs
/// one look at this.
static COUNT: AtomicU32 = AtomicU32::new(0);

/// How many ended watches a file system still has to hear about.
static ENDED_COUNT: AtomicU32 = AtomicU32::new(0);

struct Watch {
    /// Stays as long as the watch is in the table.
    to: &'static Inotify,
    for_program: i32,
    mask: u32,
    file: File,
    files: Weak<Instance>,
}

struct Table {
    /// By the number that the file systems know.
    watches: BTreeMap<u32, Watch>,
    by_file: BTreeMap<File, Vec<u32>>,
    /// By the address of an inotify file, and the program's number.
    by_program: BTreeMap<(usize, i32), u32>,
    /// For each container and user.
    usage: BTreeMap<(u32, u32), Usage>,
    /// Watches that a file system may still know. See `stop_ended`.
    ended: Vec<Ended>,
    last: u32,
}

struct Ended {
    number: u32,
    node: Node,
    files: Weak<Instance>,
}

#[derive(Default)]
struct Usage {
    files: u32,
    watches: u32,
}

impl Table {
    fn find(&mut self, to: &Inotify, file: File) -> Option<&mut Watch> {
        let numbers = self.by_file.get(&file)?;
        let number = numbers.iter().find(|number| ptr::eq(self.watches[*number].to, to))?;
        self.watches.get_mut(number)
    }

    /// Returns both numbers of a new watch.
    fn add(&mut self, to: &'static Inotify, file: &Location, mask: u32) -> Result<(u32, i32)> {
        let usage = self.usage.entry(to.owner).or_default();
        if usage.watches >= MAX_WATCHES {
            return Err(Error(ENOSPC));
        }
        usage.watches += 1;
        // A number is not used again soon, because a file system may know it for a bit longer.
        loop {
            self.last = (self.last + 1) % NUMBERS;
            if !self.watches.contains_key(&self.last) {
                break;
            }
        }
        let number = self.last;
        let for_program = to.last.get() + 1;
        to.last.set(for_program);
        let file_number = number_of(file);
        let watch = Watch {
            to,
            for_program,
            mask: mask & (ALL | ONLY_WITH_NAME | ONCE),
            file: file_number,
            files: Arc::downgrade(&file.mount.instance),
        };
        self.watches.insert(number, watch);
        self.by_file.entry(file_number).or_default().push(number);
        self.by_program.insert((to.address(), for_program), number);
        COUNT.fetch_add(1, SeqCst);
        Ok((number, for_program))
    }

    fn remove(&mut self, number: u32) -> Option<Watch> {
        let watch = self.watches.remove(&number)?;
        self.by_program.remove(&(watch.to.address(), watch.for_program));
        if let Some(numbers) = self.by_file.get_mut(&watch.file) {
            numbers.retain(|&other| other != number);
            if numbers.is_empty() {
                self.by_file.remove(&watch.file);
            }
        }
        if let Some(usage) = self.usage.get_mut(&watch.to.owner) {
            usage.watches -= 1;
        }
        COUNT.fetch_sub(1, SeqCst);
        Some(watch)
    }

    /// Ends a watch, and says so to the program. The file system may be locked, so it only
    /// hears about it later.
    fn end(&mut self, number: u32) {
        let Some(watch) = self.remove(number) else { return };
        watch.to.add(watch.for_program, ENDED, 0, b"");
        self.stop_later(number, watch);
    }

    fn stop_later(&mut self, number: u32, watch: Watch) {
        self.ended.push(Ended { number, node: watch.file.1, files: watch.files });
        ENDED_COUNT.fetch_add(1, SeqCst);
    }

    /// The program has closed an inotify file.
    fn close(&mut self, file: &'static Inotify) {
        let address = file.address();
        while let Some((_, &number)) = self.by_program.range((address, 0)..=(address, i32::MAX)).next() {
            let Some(watch) = self.remove(number) else { break };
            self.stop_later(number, watch);
        }
        if let Some(usage) = self.usage.get_mut(&file.owner) {
            usage.files -= 1;
            if usage.files == 0 {
                self.usage.remove(&file.owner);
            }
        }
    }

    /// Passes an event on, if the program has asked for it.
    fn tell(&mut self, number: u32, what: u32, cookie: u32, name: &[u8]) {
        let Some(watch) = self.watches.get(&number) else { return };
        let is_wanted = (watch.mask | UNMOUNTED) & what & !IS_DIRECTORY != 0;
        if is_wanted {
            watch.to.add(watch.for_program, what, cookie, name);
        }
        let is_last = what & (What::SelfRemoved as u32 | UNMOUNTED) != 0;
        if is_last || is_wanted && watch.mask & ONCE != 0 {
            self.end(number);
        }
    }

    /// The watches of a file that want to know about something.
    fn interested(&self, file: File, what: u32) -> impl Iterator<Item = (u32, &Watch)> {
        let numbers = self.by_file.get(&file).into_iter().flatten();
        let is_interested = move |(_, watch): &(u32, &Watch)| watch.mask & what & ALL != 0;
        numbers.map(|&number| (number, &self.watches[&number])).filter(is_interested)
    }

    fn tell_all(&mut self, file: File, what: u32, name: &[u8], has_name: bool) {
        let is_meant = |watch: &Watch| has_name || watch.mask & ONLY_WITH_NAME == 0;
        let watches = self.interested(file, what).filter(|(_, watch)| is_meant(watch));
        let numbers: Vec<u32> = watches.map(|(number, _)| number).collect();
        for number in numbers {
            self.tell(number, what, 0, name);
        }
    }
}

/// Tells the file systems about watches that have ended. Only if none is locked by the
/// caller.
fn stop_ended() {
    if ENDED_COUNT.load(SeqCst) == 0 {
        return;
    }
    let ended = core::mem::take(&mut TABLE.lock().ended);
    ENDED_COUNT.fetch_sub(ended.len() as u32, SeqCst);
    for Ended { number, node, files } in ended {
        // Otherwise nothing is left of the file system.
        if let Some(instance) = files.upgrade() {
            instance.files.stop_watching(node, number);
        }
    }
}

// --- Events ------------------------------------------------------------------------------

/// Something has changed in a file system, which is locked.
pub fn report(event: crate::file_system::Event) {
    let what = event.what as u32;
    // Linux does not say it for these.
    let is_about_itself = matches!(event.what, What::SelfRemoved | What::SelfMoved);
    let flag = if event.is_directory && !is_about_itself { IS_DIRECTORY } else { 0 };
    TABLE.lock().tell(event.watch, what | flag, event.cookie, event.name);
}

/// Anything can have happened to the file of a watch.
pub fn lose(watch: u32) {
    if let Some(watch) = TABLE.lock().watches.get(&watch) {
        watch.to.lose();
    }
}

/// A program has opened, read or closed a file that was found in this place. `name_now` finds
/// out which name it has there now, or returns nothing if it is somewhere else.
pub fn tell(file: &Location, place: &Name, what: u32, name_now: impl FnOnce() -> Option<Box<[u8]>>) {
    if COUNT.load(SeqCst) == 0 {
        return;
    }
    let what = if file.kind == Kind::Directory { what | IS_DIRECTORY } else { what };
    match place {
        Name::In(directory, name) => tell_directory(file, directory, name, what, name_now),
        _ if file.kind == Kind::Directory => tell_directory_above(file, what),
        _ => {}
    }
    TABLE.lock().tell_all(number_of(file), what, b"", true);
}

fn tell_directory(
    file: &Location,
    directory: &Location,
    name: &[u8],
    what: u32,
    name_now: impl FnOnce() -> Option<Box<[u8]>>,
) {
    let directory = number_of(directory);
    // Something that is mounted there has nothing to do with the directory.
    let is_in = directory.0 == file.mount.instance.device;
    if !is_in || TABLE.lock().interested(directory, what).next().is_none() {
        return;
    }
    // This looks into the directory, so the table cannot be locked.
    if let Some(name) = name_now() {
        return TABLE.lock().tell_all(directory, what, &name, true);
    }
    // Linux goes on with the last name of a file that has none any more.
    if file.attributes(file.node).is_ok_and(|attributes| attributes.links == 0) {
        TABLE.lock().tell_all(directory, what, name, false);
    }
}

/// For a directory that a program has opened as `.` or `..`. It has a name above as well.
fn tell_directory_above(file: &Location, what: u32) {
    let Ok((above, _)) = file.lookup(file.node, b"..") else { return };
    let above_number = (file.mount.instance.device, above);
    if above == file.node || TABLE.lock().interested(above_number, what).next().is_none() {
        return;
    }
    let mut name = None;
    let listed = file.list(above, b"", &mut |entry| {
        if entry.node == file.node {
            name = Some(Box::from(entry.name));
        }
        name.is_none()
    });
    if let (Ok(_), Some(name)) = (listed, name) {
        let name: Box<[u8]> = name;
        TABLE.lock().tell_all(above_number, what, &name, true);
    }
}

/// A file system is about to be closed. Nobody uses it any more.
pub fn end_all_in(instance: &Instance) {
    if COUNT.load(SeqCst) == 0 {
        return;
    }
    let mut table = TABLE.lock();
    let files = table.by_file.range((instance.device, 0)..=(instance.device, Node::MAX));
    let numbers: Vec<u32> = files.flat_map(|(_, numbers)| numbers).copied().collect();
    for number in numbers {
        table.tell(number, UNMOUNTED, 0, b"");
    }
}
