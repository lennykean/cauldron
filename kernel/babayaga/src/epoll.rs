//! Epoll sets: waiting for many files where something rarely happens.
//!
//! Each file of a set has an *entry*. When something happens to a file, its
//! `Watchers` find the entry and put it on the set's *ready list*. So files where
//! nothing happens cost nothing, however many there are. Before the program gets
//! to know about an entry, the set asks the file what is really the case.
//!
//! - **Level-triggered**, the default: the entry goes back to the end of the ready
//!   list after it was reported. So the next call asks the file again, and drops the
//!   entry if there is nothing any more.
//! - **Edge-triggered** (EPOLLET): the entry only comes back when something new
//!   happens.
//!
//! # Sets in sets
//!
//! An event goes from its file up through every set that has it, directly or not. With a few
//! sets in each of several rows, all in all of the next row, there are thousands of ways up. So
//! `add` counts them, and refuses the same as Linux: see `Ways` and `Check`.
//!
//! # Locks
//!
//! Whoever holds one of these may only take those that come later:
//!
//! 1. `NESTING`, for a `Check`.
//! 2. `Set::table`, that of an outer set before those of the sets in it. This also
//!    keeps other threads from collecting, so that they get different entries.
//! 3. `OpenFile::in_sets`, that of a file before those of the sets that have it.
//! 4. The lock of a file itself, such as that of a pipe.
//! 5. The list of its `Watchers`.
//! 6. `Set::ready`. If the set is in another set, its own `Watchers` come after this,
//!    and then the outer set's `ready`.
//!
//! # Closing
//!
//! An entry does not keep its file open. When the last number of a file is closed,
//! `forget` takes it out of all sets. While that happens, a set may be closed too.
//! So a set counts who still uses it. An entry can only be released by somebody who
//! holds `OpenFile::in_sets` of its file, so whoever finds an entry there can rely on
//! the entry's set until the lock is released, and count itself as a user.

use crate::abi::*;
use crate::file_system::Time;
use crate::files::{OpenFile, Special, SpecialKind};
use crate::list::{Item, Link, List};
use crate::program::Address;
use crate::sync::{Field, Guard, Lock};
use crate::thread::{Thread, ThreadSet};
use crate::watchers::{ALWAYS, Watchers};
use crate::{Error, Result, clock, container, heap};
use core::mem::replace;
use core::ptr;
use core::sync::atomic::{AtomicU32, AtomicU64, Ordering::SeqCst};

pub const EXCLUSIVE: u32 = 1 << 28;
const WAKEUP: u32 = 1 << 29;
const ONESHOT: u32 = 1 << 30;
const EDGE: u32 = 1 << 31;
/// What is not an event, but says how to report events.
const OPTIONS: u32 = EXCLUSIVE | WAKEUP | ONESHOT | EDGE;

/// The most sets in a row, each in the next one.
const MOST_NESTED: usize = 5;

const ELOOP: i32 = 40;

/// As many entries as all sets of a container may have. `/proc/sys/fs/epoll` says the same.
/// Without a limit, one container could take the memory of all others for them.
const MOST_ENTRIES: u32 = 1_000_000;

static NESTING: Lock<()> = Lock::new(());
/// The number of the last check. Only changed with `NESTING` locked. Sets begin with 0.
static LAST_CHECK: AtomicU64 = AtomicU64::new(1);

/// Whoever puts a set into another one, or a file into a set that is in another one, needs a
/// check, and keeps it until that is done. There is only one at a time. So nobody can close a
/// circle while somebody else finds that there is none.
///
/// What it finds out about a set or a file is kept there with the number of the check. So it
/// looks at each of them only once, however many ways lead there.
struct Check {
    number: u64,
    _nesting: Guard<'static, ()>,
}

impl Check {
    fn begin() -> Self {
        let nesting = NESTING.lock();
        Self { number: LAST_CHECK.fetch_add(1, SeqCst) + 1, _nesting: nesting }
    }
}

/// How many ways lead up from a file or a set to sets that are in no other one: how many go
/// through one set, through two, and so on.
#[derive(Clone, Copy)]
struct Ways([u16; MOST_NESTED]);

impl Ways {
    const NONE: Self = Self([0; MOST_NESTED]);
    /// For a set that is in no other one.
    const OUTERMOST: Self = Self([1, 0, 0, 0, 0]);
    /// As in Linux. Any number of sets can have the same file.
    const MOST: Self = Self([u16::MAX, 500, 100, 50, 10]);

    fn plus(self, other: Self) -> Self {
        let mut sum = self.0;
        for (sum, more) in sum.iter_mut().zip(other.0) {
            *sum = sum.saturating_add(more);
        }
        Self(sum)
    }

    /// The same ways, with one more set at their beginning.
    fn longer(self) -> Self {
        let mut longer = [0; MOST_NESTED];
        longer[1..].copy_from_slice(&self.0[..MOST_NESTED - 1]);
        Self(longer)
    }

    /// The most sets on one of them.
    fn height(self) -> usize {
        self.0.iter().rposition(|&count| count > 0).map_or(0, |index| index + 1)
    }

    fn are_too_many(self) -> bool {
        self.0.iter().zip(Self::MOST.0).any(|(&count, most)| count > most)
    }
}

/// Where an open file is in sets.
pub struct InSets {
    entries: List<Entry, OfFile>,
    /// The last check that has counted the ways up from here for a set below the changed one.
    checked_in: u64,
}

impl InSets {
    pub const NONE: Self = Self { entries: List::EMPTY, checked_in: 0 };

    /// The ways up. While this is locked, the sets with these entries cannot go away.
    fn ways(&self, check: &Check) -> Ways {
        self.entries.iter().fold(Ways::NONE, |sum, entry| sum.plus(entry.set.ways(check)))
    }

    /// False if the same check has asked before.
    fn have_too_many_ways(&mut self, check: &Check) -> bool {
        let is_new = replace(&mut self.checked_in, check.number) != check.number;
        is_new && self.ways(check).are_too_many()
    }
}

#[repr(C)]
pub struct Set {
    /// The open file of the set, and everybody who is closing a file in it.
    users: AtomicU32,
    /// The open file of the set. Set once, before others know the set.
    file: Field<*const OpenFile>,
    table: Lock<Table>,
    ready: Lock<Ready>,
    /// Who waits for this set as a file: a thread in `poll`, or an outer set.
    watchers: Watchers,
    /// The number of its container.
    container: u32,
    /// See `ways` and `depth`, with the number of the check that found out. Only used by checks.
    ways: Field<(u64, Ways)>,
    depth: Field<(u64, usize)>,
    /// The last check that has looked at the files in the set. Only used with the table locked.
    files_checked_in: Field<u64>,
}

struct Ready {
    list: List<Entry, IsReady>,
    /// Threads that wait in `wait`.
    waiting: ThreadSet,
}

/// A file in a set, under one of its numbers.
#[repr(C)]
pub struct Entry {
    set: &'static Set,
    file: *const OpenFile,
    fd: i32,
    /// The events that the program wants, and options. After EPOLLONESHOT was
    /// reported, only the options are left. Only changed with the table locked.
    events: AtomicU32,
    /// What the program wants to get back. Only used with the table locked.
    data: Field<u64>,
    /// The next one in the same chain of the table. Only used with that locked.
    next: Field<*const Entry>,
    /// Where the entry is registered. For signals, this depends on who asks the file.
    watchers: Field<*const Watchers>,
    watching: Link<Entry>,
    is_ready: Link<Entry>,
    of_file: Link<Entry>,
}

// The three lists that an entry can be in.
/// Of `Watchers`.
pub struct Watching;
/// Of a set.
pub struct IsReady;
/// Of an open file.
pub struct OfFile;

impl Item<Watching> for Entry {
    fn link(&self) -> &Link<Self> {
        &self.watching
    }
}

impl Item<IsReady> for Entry {
    fn link(&self) -> &Link<Self> {
        &self.is_ready
    }
}

impl Item<OfFile> for Entry {
    fn link(&self) -> &Link<Self> {
        &self.of_file
    }
}

impl Entry {
    /// For the watchers of a file. Does the program want to know about these events?
    pub fn events(&self) -> u32 {
        self.events.load(SeqCst)
    }

    /// For the watchers of a file, when something has happened. Adds a thread to
    /// wake to `woken`. Returns false if none waits.
    pub fn note(&self, woken: &mut ThreadSet) -> bool {
        let set = self.set;
        let mut ready = set.ready.lock();
        if !self.is_ready.is_in_list() {
            ready.list.push(self);
        }
        let thread = ready.waiting.take_any();
        drop(ready);
        if let Some(thread) = thread {
            woken.insert(thread);
        }
        set.watchers.find(POLLIN, woken);
        thread.is_some()
    }

    fn file(&self) -> &'static OpenFile {
        unsafe { &*self.file }
    }

    /// What the file reports now, out of what the program wants.
    fn look(&self) -> u32 {
        let events = self.events() & !OPTIONS;
        if events == 0 { 0 } else { self.file().poll(events as i32) as u32 }
    }

    /// Puts the entry on the ready list if there is something to report. For new and
    /// changed entries.
    fn look_first(&self, woken: &mut ThreadSet) {
        if self.look() != 0 {
            self.note(woken);
        }
    }
}

/// What the program passes and gets. x86-64 has no gap before `data`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    events: u32,
    data: u64,
}

#[repr(C, packed)]
#[derive(Clone, Copy)]
struct PackedEvent {
    events: u32,
    data: u64,
}

/// Where the program's `struct epoll_event` are.
#[derive(Clone, Copy)]
pub struct Events {
    pub address: Address,
    pub is_packed: bool,
}

impl Events {
    pub fn read(self) -> Result<Event> {
        if self.is_packed {
            let PackedEvent { events, data } = self.address.read()?;
            Ok(Event { events, data })
        } else {
            self.address.read()
        }
    }

    fn write(self, index: usize, events: u32, data: u64) -> Result<()> {
        if self.is_packed {
            let to = self.address.add((index * size_of::<PackedEvent>()) as u32);
            to.write(&PackedEvent { events, data })
        } else {
            self.address.add((index * size_of::<Event>()) as u32).write(&Event { events, data })
        }
    }

    /// The most that one call can ask for.
    pub fn most(self) -> i32 {
        i32::MAX / if self.is_packed { size_of::<PackedEvent>() } else { size_of::<Event>() } as i32
    }
}

// --- The entries of a set ---------------------------------------------------------

/// All entries of a set, in chains by the number of the file.
struct Table {
    chains: *mut *const Entry,
    /// How many chains. A power of two, or 0 before the first entry.
    size: usize,
    count: usize,
}

impl Table {
    const FIRST_SIZE: usize = 16;

    fn chain(&self, fd: i32) -> *mut *const Entry {
        unsafe { self.chains.add(fd as usize & (self.size - 1)) }
    }

    /// The caller may release an entry that it gets.
    fn iter(&self) -> impl Iterator<Item = &'static Entry> + use<> {
        let (chains, size) = (self.chains, self.size);
        let mut index = 0;
        let mut next: *const Entry = ptr::null();
        core::iter::from_fn(move || {
            while next.is_null() {
                if index == size {
                    return None;
                }
                next = unsafe { *chains.add(index) };
                index += 1;
            }
            let entry = unsafe { &*next };
            next = entry.next.get();
            Some(entry)
        })
    }

    fn find(&self, file: &OpenFile, fd: i32) -> Option<&'static Entry> {
        if self.size == 0 {
            return None;
        }
        let mut next = unsafe { *self.chain(fd) };
        while let Some(entry) = unsafe { next.as_ref() } {
            if entry.fd == fd && ptr::eq(entry.file, file) {
                return Some(entry);
            }
            next = entry.next.get();
        }
        None
    }

    fn insert(&mut self, entry: &'static Entry) -> Result<()> {
        if self.count >= self.size {
            let grown = self.grow();
            // Without memory, the chains just become longer.
            if self.size == 0 {
                grown?;
            }
        }
        self.link(entry);
        self.count += 1;
        Ok(())
    }

    fn link(&mut self, entry: &Entry) {
        let chain = self.chain(entry.fd);
        unsafe {
            entry.next.set(*chain);
            *chain = entry;
        }
    }

    fn grow(&mut self) -> Result<()> {
        let size = if self.size == 0 { Self::FIRST_SIZE } else { self.size * 4 };
        let chains = heap::allocate_zeroed(size * size_of::<*const Entry>())?.cast();
        let mut old = replace(self, Table { chains, size, count: self.count });
        for entry in old.iter() {
            self.link(entry);
        }
        old.release();
        Ok(())
    }

    fn remove(&mut self, entry: &Entry) {
        let mut link = self.chain(entry.fd);
        unsafe {
            while !ptr::eq(*link, entry) {
                link = (**link).next.address();
            }
            *link = entry.next.get();
        }
        self.count -= 1;
    }

    fn release(&mut self) {
        if self.size > 0 {
            heap::release(self.chains.cast(), self.size * size_of::<*const Entry>());
            self.size = 0;
        }
    }
}

// --- Sets -------------------------------------------------------------------------

impl Set {
    /// Creates a set and its open file, for a program of a container.
    pub fn open(container: u32) -> Result<&'static OpenFile> {
        let set = heap::allocate(size_of::<Set>())?.cast::<Set>();
        unsafe {
            set.write(Set {
                users: AtomicU32::new(1),
                file: Field::new(ptr::null()),
                table: Lock::new(Table { chains: ptr::null_mut(), size: 0, count: 0 }),
                ready: Lock::new(Ready { list: List::EMPTY, waiting: ThreadSet::EMPTY }),
                watchers: Watchers::NEW,
                container,
                ways: Field::new((0, Ways::NONE)),
                depth: Field::new((0, 0)),
                files_checked_in: Field::new(0),
            });
        }
        let set: &'static Set = unsafe { &*set };
        let file = OpenFile::for_special(set, O_RDWR).inspect_err(|_| set.close())?;
        set.file.set(file);
        Ok(file)
    }

    /// The set that an open file is, or EINVAL.
    pub fn of(file: &OpenFile) -> Result<&'static Set> {
        file.special_of(SpecialKind::Epoll).ok_or(Error(EINVAL))
    }

    /// EPOLL_CTL_ADD. The caller uses both files, so nobody can close them now.
    pub fn add(&'static self, file: &OpenFile, fd: i32, event: Event) -> Result<()> {
        let Event { events, data } = event;
        let watchers = file.watchers().ok_or(Error(EPERM))?;
        let inner = Set::of(file).ok();
        const WITH_EXCLUSIVE: u32 = (POLLIN | POLLOUT | ALWAYS) as u32 | OPTIONS & !ONESHOT;
        if events & EXCLUSIVE != 0 && (inner.is_some() || events & !WITH_EXCLUSIVE != 0) {
            return Err(Error(EINVAL));
        }
        let (check, mut table) = self.lock_to_add(inner)?;
        if table.find(file, fd).is_some() {
            return Err(Error(EEXIST));
        }
        let entries = &container::at(self.container).epoll_entries;
        if entries.load(SeqCst) >= MOST_ENTRIES {
            return Err(Error(ENOSPC));
        }
        if check.as_ref().is_some_and(|check| self.gives_too_many_ways(file, inner, check)) {
            return Err(Error(EINVAL));
        }
        let place = heap::allocate(size_of::<Entry>())?.cast::<Entry>();
        unsafe {
            place.write(Entry {
                set: self,
                file,
                fd,
                events: AtomicU32::new(events | ALWAYS as u32),
                data: Field::new(data),
                next: Field::new(ptr::null()),
                watchers: Field::new(watchers),
                watching: Link::new(),
                is_ready: Link::new(),
                of_file: Link::new(),
            });
        }
        let entry: &'static Entry = unsafe { &*place };
        table.insert(entry).inspect_err(|_| heap::release(place.cast(), size_of::<Entry>()))?;
        entries.fetch_add(1, SeqCst);
        file.in_sets.lock().entries.push(entry);
        // In this order. See watchers.rs.
        watchers.add_entry(entry);
        let mut woken = ThreadSet::EMPTY;
        entry.look_first(&mut woken);
        drop(table);
        drop(check);
        woken.wake();
        Ok(())
    }

    /// EPOLL_CTL_MOD. What has happened before counts as new again.
    pub fn change(&self, file: &OpenFile, fd: i32, event: Event) -> Result<()> {
        let Event { events, data } = event;
        if events & EXCLUSIVE != 0 {
            return Err(Error(EINVAL));
        }
        let table = self.table.lock();
        let entry = table.find(file, fd).ok_or(Error(ENOENT))?;
        if entry.events() & EXCLUSIVE != 0 {
            return Err(Error(EINVAL));
        }
        entry.data.set(data);
        entry.events.store(events | ALWAYS as u32, SeqCst);
        unsafe { &*entry.watchers.get() }.change_entry(entry);
        let mut woken = ThreadSet::EMPTY;
        entry.look_first(&mut woken);
        drop(table);
        woken.wake();
        Ok(())
    }

    /// EPOLL_CTL_DEL.
    pub fn remove(&self, file: &OpenFile, fd: i32) -> Result<()> {
        let mut table = self.table.lock();
        let entry = table.find(file, fd).ok_or(Error(ENOENT))?;
        self.release_entry(&mut table, entry);
        Ok(())
    }

    /// Takes an entry out of all lists, and releases it. The table is locked.
    fn release_entry(&self, table: &mut Table, entry: &'static Entry) {
        table.remove(entry);
        let file = entry.file();
        let mut in_sets = file.in_sets.lock();
        // After this, nobody can put it on the ready list any more.
        unsafe { &*entry.watchers.get() }.remove_entry(entry);
        self.ready.lock().list.remove(entry);
        in_sets.entries.remove(entry);
        drop(in_sets);
        heap::release(ptr::from_ref(entry).cast_mut().cast(), size_of::<Entry>());
        container::at(self.container).epoll_entries.fetch_sub(1, SeqCst);
    }

    // --- Sets in sets -------------------------------------------------------------

    /// Locks the table for one more file, and begins a check if there has to be one.
    fn lock_to_add(&self, inner: Option<&Set>) -> Result<(Option<Check>, Guard<'_, Table>)> {
        if let Some(inner) = inner {
            let check = Check::begin();
            if self.ways(&check).height() + inner.depth(self, &check)? > MOST_NESTED {
                return Err(Error(ELOOP));
            }
            // Not before `depth`, which locks other tables. Without a circle, they come later.
            return Ok((Some(check), self.table.lock()));
        }
        // Most files get into sets that are in no other one, and need no check.
        let table = self.table.lock();
        if !self.may_be_nested() {
            return Ok((None, table));
        }
        drop(table);
        let check = Check::begin();
        Ok((Some(check), self.table.lock()))
    }

    /// Is this set in another one? Or is somebody putting it there, and has looked at its files
    /// already? Only with the table locked.
    fn may_be_nested(&self) -> bool {
        // In this order. When the next check begins, the set has got where the last one put it.
        self.files_checked_in.get() == LAST_CHECK.load(SeqCst) || self.is_nested()
    }

    fn is_nested(&self) -> bool {
        self.own_file().is_some_and(|file| file.in_sets.lock().entries.first().is_some())
    }

    fn own_file(&self) -> Option<&OpenFile> {
        unsafe { self.file.get().as_ref() }
    }

    /// The ways up from this set, which is on all of them.
    fn ways(&self, check: &Check) -> Ways {
        let (known_in, ways) = self.ways.get();
        if known_in == check.number {
            return ways;
        }
        let above = self.own_file().map_or(Ways::NONE, |file| file.in_sets.lock().ways(check));
        let ways = if above.height() == 0 { Ways::OUTERMOST } else { above.longer() };
        self.ways.set((check.number, ways));
        ways
    }

    /// How many sets are in a row from this one to the innermost one. Fails if `outer` is
    /// one of them.
    fn depth(&self, outer: &Set, check: &Check) -> Result<usize> {
        if ptr::eq(self, outer) {
            return Err(Error(ELOOP));
        }
        let (known_in, depth) = self.depth.get();
        if known_in == check.number {
            return Ok(depth);
        }
        let table = self.table.lock();
        let mut depth = 1;
        for inner in table.iter().filter_map(|entry| Set::of(entry.file()).ok()) {
            depth = depth.max(1 + inner.depth(outer, check)?);
        }
        self.depth.set((check.number, depth));
        Ok(depth)
    }

    /// Would any file have too many ways up if `file` were in this set too? If it is a set,
    /// this is about all files in it.
    fn gives_too_many_ways(&self, file: &OpenFile, inner: Option<&Set>, check: &Check) -> bool {
        let ways = file.in_sets.lock().ways(check).plus(self.ways(check));
        let Some(inner) = inner else { return ways.are_too_many() };
        // What is found below builds on this.
        inner.ways.set((check.number, ways.longer()));
        inner.has_too_many_ways(check)
    }

    /// Has any file in this set, or in the sets in it, too many ways up? False if the same
    /// check has asked before.
    fn has_too_many_ways(&self, check: &Check) -> bool {
        let table = self.table.lock();
        if self.files_checked_in.replace(check.number) == check.number {
            return false;
        }
        table.iter().any(|entry| match Set::of(entry.file()) {
            Ok(inner) => inner.has_too_many_ways(check),
            Err(_) => entry.file().in_sets.lock().have_too_many_ways(check),
        })
    }

    // --- Waiting ------------------------------------------------------------------

    /// Tells the program about up to `most` entries. Waits until there is one, or
    /// until a moment on the monotonic clock. That may have passed. Returns how many
    /// there were.
    pub fn wait(
        &self,
        thread: &'static Thread,
        to: Events,
        most: usize,
        until: Option<Time>,
    ) -> Result<usize> {
        loop {
            if !self.ready.lock().list.is_empty() {
                // This can find nothing, if the files are not ready any more or if
                // another thread was faster.
                let count = self.collect(to, most)?;
                if count > 0 {
                    return Ok(count);
                }
            }
            if until.is_some_and(|until| clock::now() >= until) {
                return Ok(0);
            }
            if thread.has_signal() {
                return Err(Error(EINTR));
            }
            let seen = thread.wakeups();
            {
                let mut ready = self.ready.lock();
                if !ready.list.is_empty() {
                    continue;
                }
                ready.waiting.insert(thread);
            }
            if thread.sleep_or_park(seen, until) {
                thread.stay_in_set(unsafe { &*self.file.get() });
                return Err(Error(EINTR));
            }
            self.forget_waiting(thread);
        }
    }

    /// The thread does not wait here any more.
    pub fn forget_waiting(&self, thread: &Thread) {
        self.ready.lock().waiting.remove(thread);
    }

    fn collect(&self, to: Events, most: usize) -> Result<usize> {
        let table = self.table.lock();
        let mut count = 0;
        let mut result = Ok(());
        let mut ready = self.ready.lock();
        // Entries that go back to the end of the list do not get a second turn.
        let last = ready.list.last().map_or(ptr::null(), ptr::from_ref);
        while count < most {
            let Some(entry) = ready.list.pop() else { break };
            drop(ready);
            let found = entry.look();
            let mut goes_back = false;
            if found != 0 {
                result = to.write(count, found, entry.data.get());
                if result.is_ok() {
                    count += 1;
                    let events = entry.events();
                    goes_back = events & (ONESHOT | EDGE) == 0;
                    if events & ONESHOT != 0 {
                        entry.events.store(events & OPTIONS, SeqCst);
                    }
                }
            }
            ready = self.ready.lock();
            // If something happened in the meantime, it is there already.
            if !entry.is_ready.is_in_list() {
                if goes_back {
                    ready.list.push(entry);
                } else if result.is_err() {
                    // The program can ask again, with a better address.
                    ready.list.push_first(entry);
                }
            }
            if result.is_err() || ptr::eq(entry, last) {
                break;
            }
        }
        // Each new entry wakes one thread. This one may have left some, or it may
        // have taken those for which others will wake up in vain.
        let mut woken = ThreadSet::EMPTY;
        if !ready.list.is_empty() {
            if let Some(thread) = ready.waiting.take_any() {
                woken.insert(thread);
            }
        }
        drop(ready);
        drop(table);
        woken.wake();
        if count > 0 { Ok(count) } else { result.map(|()| 0) }
    }

    /// One user less. The last one releases the memory.
    fn release(&'static self) {
        if self.users.fetch_sub(1, SeqCst) == 1 {
            heap::release(ptr::from_ref(self).cast_mut().cast(), size_of::<Set>());
        }
    }
}

impl Special for Set {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Epoll
    }

    /// Is there anything to report? This also drops entries that are not ready.
    fn poll(&self) -> i32 {
        let _table = self.table.lock();
        loop {
            let Some(entry) = self.ready.lock().list.pop() else { return 0 };
            if entry.look() != 0 {
                let mut ready = self.ready.lock();
                if !entry.is_ready.is_in_list() {
                    ready.list.push_first(entry);
                }
                return POLLIN;
            }
        }
    }

    fn watchers(&self) -> &Watchers {
        &self.watchers
    }

    fn close(&'static self) {
        let mut table = self.table.lock();
        for entry in table.iter() {
            self.release_entry(&mut table, entry);
        }
        table.release();
        drop(table);
        self.release();
    }
}

/// Takes a file out of all sets, before it is closed.
pub fn forget(file: &OpenFile) {
    loop {
        let (set, fd) = {
            let in_sets = file.in_sets.lock();
            let Some(entry) = in_sets.entries.first() else { return };
            entry.set.users.fetch_add(1, SeqCst);
            (entry.set, entry.fd)
        };
        {
            let mut table = set.table.lock();
            // The set may have been closed in the meantime, and all its entries with it.
            if let Some(entry) = table.find(file, fd) {
                set.release_entry(&mut table, entry);
            }
        }
        set.release();
    }
}
