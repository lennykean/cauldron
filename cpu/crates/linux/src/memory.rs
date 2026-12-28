//! What `mmap` and its relatives do with the process's memory.
//!
//! The table of mappings is behind one lock, which also protects the contents while a
//! mapping changes. Nothing in here may use the heap while it has the lock, because the
//! heap comes here when it is full.

use crate::beyond;
use crate::far::{self, Far};
use crate::files::{self, File, Files};
use crate::kernel::errno::*;
use crate::kernel::{self, Error, FileId, Result, number};
use crate::layout::*;
use crate::lock::{Guard, Lock};
use crate::mappings::*;
use crate::reservations::{HEAP, SMALLEST_HEAP};
use crate::signals;
use crate::used::UsedPages;
use crate::views::{self, Views};
use core::ops::Range;
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed, Ordering::SeqCst};
use guest::code::{CodeKind, CodeRange};
use guest::{changes, memory_mode};

/// Which pages may hold something else than zeros.
pub static USED: UsedPages = UsedPages::new();

/// Those that were cleared at some time.
static CLEARED: UsedPages = UsedPages::new();

/// Goes up when code can be somewhere else than before, or is something else.
pub static CODE_EPOCH: AtomicU32 = AtomicU32::new(1);

/// What the addresses of this process can mean, see [`guest::memory_mode`].
pub static MODE: AtomicU32 = AtomicU32::new(0);

static MEMORY: Lock<Memory> = Lock::new(Memory {
    table: Mappings::new(&mut []),
    views: Views::new(&mut []),
    files: Files::new(),
    heap: 0..0,
    heap_limit: 0,
    opened: 0..0,
    has_taken_rights: false,
    without_heap: 0,
    freed_since_refusal: None,
    known_limit: 0,
    far: Far::new(),
    refused: 0,
});

pub struct Memory {
    pub table: Mappings,
    /// Shared memory that is mapped more than once.
    pub views: Views,
    pub files: Files,
    /// From where `brk` began to where it is now.
    pub heap: Range<u32>,
    heap_limit: u32,
    /// Pages that a thread has made writable with its last call. See [`Memory::protect`].
    opened: Range<u32>,
    has_taken_rights: bool,
    /// How many threads were just told by us that there is no room for the heap that glibc wants for
    /// them. See `reservations.rs`.
    without_heap: u32,
    /// If no other heap had a place: how much the program has given back since then.
    freed_since_refusal: Option<u32>,
    /// What `ulimit -v` was at the last look, or 0.
    known_limit: u64,
    /// What the program has above 4 GB, where it wanted it.
    pub far: Far,
    /// The last address that the program wished for and did not get.
    pub refused: u64,
}

pub fn lock() -> Guard<'static, Memory> {
    let memory = MEMORY.lock();
    guest::memory::notice_growth();
    memory
}

/// For `fork`. See `Lock::take`.
pub fn take() {
    MEMORY.take();
}

/// # Safety
/// Only between `take` and `give_back`.
pub unsafe fn without_lock() -> &'static mut Memory {
    unsafe { MEMORY.value() }
}

/// # Safety
/// See `Lock::give_back`.
pub unsafe fn give_back() {
    unsafe { MEMORY.give_back() };
}

// The flags of `mmap`.
const MAP_TYPE: u32 = 0xF;
const MAP_SHARED: u32 = 1;
const MAP_PRIVATE: u32 = 2;
const MAP_SHARED_VALIDATE: u32 = 3;
const MAP_FIXED: u32 = 0x10;
const MAP_ANONYMOUS: u32 = 0x20;
/// It has no meaning anymore, but glibc still sets it for libraries.
const MAP_DENYWRITE: u32 = 0x800;
const MAP_NORESERVE: u32 = 0x4000;
const MAP_STACK: u32 = 0x2_0000;
pub const MAP_HUGETLB: u32 = 0x4_0000;
const MAP_FIXED_NOREPLACE: u32 = 0x10_0000;
/// What Linux takes together with `MAP_SHARED_VALIDATE` for all files: flags that are as old as `mmap`. `MAP_SYNC` is
/// not one of them.
const KNOWN_FLAGS: u32 = 0xFC1F_FFFF & !(MAP_FIXED_NOREPLACE | MAP_SYNC);
/// A promise about memory that keeps its contents without power. No file here is on that.
const MAP_SYNC: u32 = 0x8_0000;

const PROTECTION: u32 = 7;
/// `PROT_BTI` and `PROT_MTE`, which this CPU does not have.
const PROTECTION_OF_LATER_CPUS: u32 = 0x30;
const PROT_GROWSDOWN: u32 = 0x0100_0000;
const PROT_GROWSUP: u32 = 0x0200_0000;

/// The page that an address is in, or the first one behind it.
pub fn page_up(address: u64) -> Option<u32> {
    let up = address.checked_next_multiple_of(PAGE as u64)?;
    u32::try_from(up).ok()
}

/// Checks the arguments that say which pages a call is about.
fn pages(address: u64, length: u64) -> Result<Range<u32>> {
    let start = page_of(address)?;
    let end = page_up(length).and_then(|length| start.checked_add(length)).ok_or(Error(ENOMEM))?;
    Ok(start..end)
}

fn page_of(address: u64) -> Result<u32> {
    match u32::try_from(address & 0x00FF_FFFF_FFFF_FFFF) {
        Ok(start) if start % PAGE == 0 => Ok(start),
        Ok(_) => Err(Error(EINVAL)),
        // Such an address is never mapped.
        Err(_) if address % PAGE as u64 == 0 => Err(Error(ENOMEM)),
        Err(_) => Err(Error(EINVAL)),
    }
}

/// Makes the wasm memory large enough for an address below `end`.
pub fn grow_to(end: u32) -> Result<()> {
    #[cfg(target_family = "wasm")]
    {
        /// 4 MB.
        const STEP: u32 = 64;
        if !guest::memory::grow(end, STEP, kernel::enlarge) {
            return Err(Error(ENOMEM));
        }
    }
    let _ = end;
    Ok(())
}

/// Sets pages to zero, if there can be something in them.
fn clear(range: Range<u32>) {
    USED.each_run(range.clone(), |run| {
        guest::memory::clear(run.start as u64, run.len());
        CLEARED.mark(run);
    });
    USED.unmark(range);
}

/// Memory for the emulator's heap: somewhere in the area of `mmap`, or where nobody else looks.
pub fn more_for_heap(length: u32) -> Option<u32> {
    let mut memory = lock();
    let start = memory
        .find_room(length, PAGE)
        .or_else(|| memory.find_beyond(length).ok())
        .or_else(|| {
            IS_SCARCE.store(true, Relaxed);
            memory.table.find_room(reserve(), length, PAGE)
        })?;
    memory.take_for_emulator(start..start + length).ok()?;
    Some(start)
}

impl Memory {
    /// Lets the emulator have these free places, with zeros in them.
    pub fn take_for_emulator(&mut self, places: Range<u32>) -> Result<()> {
        grow_to(places.end)?;
        let new = Mapping::new(places.clone(), READ | WRITE, Kind::Own);
        self.table.insert(new).map_err(|_| Error(ENOMEM))?;
        clear(places);
        Ok(())
    }
}

static IS_SCARCE: AtomicBool = AtomicBool::new(false);

/// Does the emulator live on its reserve already? Then a program gets no new threads.
pub fn is_scarce() -> bool {
    IS_SCARCE.load(Relaxed)
}

/// Prepares an empty memory: only the emulator is in it, up to `static_end`.
pub fn set_up(static_end: u32) {
    let mut memory = lock();
    let entries = unsafe {
        core::slice::from_raw_parts_mut(mapping_table() as usize as *mut Mapping, MAPPING_COUNT)
    };
    memory.table = Mappings::new(entries);
    memory.views = unsafe { Views::at_its_place() };
    let own = Mapping::new(emulator(), READ | WRITE, Kind::Own);
    memory.table.insert(own).expect("the table is empty");
    // Everybody who comes to this memory later needs the same emulator: other threads, the child
    // of a `fork`, and those who go on after the machine was saved. So its place is in the first
    // page, where programs have nothing.
    unsafe { (PLACE as usize as *mut u32).write_volatile(emulator().start) };
    let used = &raw const USED as usize as u32;
    unsafe { (USED_PLACE as usize as *mut u32).write_volatile(used) };
    let cleared = &raw const CLEARED as usize as u32;
    unsafe { (CLEARED_PLACE as usize as *mut u32).write_volatile(cleared) };
    USED.mark(0..PAGE);
    USED.mark(emulator().start..static_end);
    USED.mark(first_thread_stack()..first_thread() + 2 * PAGE);
}

/// What `mmap` was asked for.
pub struct Request {
    pub address: u64,
    pub length: u64,
    pub protection: u32,
    pub flags: u32,
    pub fd: i32,
    pub offset: u64,
}

impl Request {
    /// Does the program only want to have addresses, wherever they are?
    pub fn is_reservation(&self) -> bool {
        let flags = self.flags & !(MAP_DENYWRITE | MAP_NORESERVE);
        flags == MAP_PRIVATE | MAP_ANONYMOUS && self.protection == 0
    }

    /// Does it say that it may never use most of it?
    pub fn may_be_unused(&self) -> bool {
        self.flags & MAP_NORESERVE != 0
    }

    /// Is this about pages of zeros that only the program has?
    pub fn is_for_new_pages(&self) -> bool {
        self.flags & (MAP_TYPE | MAP_ANONYMOUS) == MAP_PRIVATE | MAP_ANONYMOUS
    }

    /// Does it have to be at this address?
    pub fn is_fixed(&self) -> bool {
        self.flags & (MAP_FIXED | MAP_FIXED_NOREPLACE) != 0
    }

    /// Pages that nobody may use.
    pub const RESERVATION: Request = Request {
        address: 0,
        length: 0,
        protection: 0,
        flags: MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE,
        fd: -1,
        offset: 0,
    };

    pub fn is_private(&self) -> bool {
        self.flags & MAP_TYPE == MAP_PRIVATE
    }

    /// The same at this place, for a far address. Whoever calls this has made room.
    pub fn at_place(&self, place: u32, length: u32) -> Request {
        let flags = self.flags & !MAP_FIXED_NOREPLACE | MAP_FIXED;
        Request { address: place as u64, length: length as u64, flags, ..*self }
    }

    /// Does it come in place of what is there?
    pub fn replaces(&self) -> bool {
        self.flags & (MAP_FIXED | MAP_FIXED_NOREPLACE) == MAP_FIXED
    }
}

/// An open file that is being mapped.
struct Source {
    fd: i32,
    id: FileId,
    /// It is open for writing.
    can_write: bool,
}

/// A file that the emulator has opened for itself.
struct Opened(i32);

impl Drop for Opened {
    fn drop(&mut self) {
        let _ = kernel::call_with(number::CLOSE, &[self.0 as u64]);
    }
}

impl Memory {
    pub fn map(&mut self, request: &Request) -> Result<u64> {
        let Request { flags, offset, .. } = *request;
        if offset % PAGE as u64 != 0 || request.length == 0 {
            return Err(Error(EINVAL));
        }
        let is_shared = match flags & MAP_TYPE {
            MAP_SHARED if flags & (MAP_ANONYMOUS | MAP_SYNC) == MAP_SYNC => {
                return Err(Error(EOPNOTSUPP));
            }
            MAP_SHARED => true,
            MAP_SHARED_VALIDATE if flags & MAP_ANONYMOUS != 0 => return Err(Error(EINVAL)),
            // A program asks like this whether a flag means something here.
            MAP_SHARED_VALIDATE if flags & !KNOWN_FLAGS != 0 => return Err(Error(EOPNOTSUPP)),
            MAP_SHARED_VALIDATE => true,
            MAP_PRIVATE => false,
            _ => return Err(Error(EINVAL)),
        };
        // There are none reserved, so Linux says the same.
        if flags & MAP_HUGETLB != 0 {
            return Err(Error(ENOMEM));
        }
        if self.is_smaller_heap(request) {
            return self.reserve_heap().map(u64::from);
        }
        let length =
            page_up(request.length).filter(|&length| length <= END).ok_or(Error(ENOMEM))?;
        let protection = (request.protection & PROTECTION) as u8;
        let source = if flags & MAP_ANONYMOUS != 0 {
            None
        } else {
            open_source(request.fd, is_shared && protection & WRITE != 0)?
        };

        if is_shared {
            match self.map_shared(request, length, protection, &source, false) {
                // A private copy is enough, because nobody can change the file through memory.
                Err(Error(EOPNOTSUPP)) if source.is_some() && protection & WRITE == 0 => {}
                result => return result,
            }
        }

        let mut heap_flags = 0;
        let (mut new, address) = if request.is_fixed() {
            let start = self.fixed_place(request, length)?;
            if protection == 0 && source.is_none() {
                heap_flags = self.flags_of_heap(start..start + length);
            }
            self.check_limit(length, start..start + length)?;
            (Mapping::new(start..start + length, protection, Kind::Private), start as u64)
        } else {
            self.check_limit(length, 0..0)?;
            match self.find_place(request, length, &source) {
                Some(start) => {
                    let places = start..start + length;
                    (Mapping::new(places, protection, Kind::Private), start as u64)
                }
                None => {
                    let can_be_behind = source.is_some() && request.can_be_beyond();
                    let behind = if can_be_behind {
                        self.find_mapping_behind(length, protection)
                    } else {
                        Err(Error(ENOMEM))
                    };
                    match behind {
                        Ok(found) => found,
                        // Java maps a file of 140 MB, and has no such piece left.
                        Err(_) if is_shared => {
                            return self.map_shared(request, length, protection, &source, true);
                        }
                        Err(error) => return Err(error),
                    }
                }
            }
        };
        self.reserve_writable(new.start..new.end, protection, 0)?;
        if request.is_fixed() {
            self.unmap(new.start..new.end)?;
        }
        new.flags |= heap_flags;
        new.flags |= if is_shared { SHARED_COPY } else { 0 };
        new.flags |= if flags & MAP_STACK != 0 { IS_STACK } else { 0 };
        new.flags |= if flags & MAP_NORESERVE != 0 { NO_RESERVE } else { 0 };
        if let Some(source) = &source {
            new.file = self.number_of(source);
            new.offset = offset;
        }
        self.add_reserved_pages(new, source.map(|source| source.fd))?;
        Ok(address)
    }

    fn number_of(&mut self, source: &Source) -> u16 {
        self.files.remember(source.id, source.fd, self.table.all())
    }

    /// Only new writable pages count. Check before replacing anything at a fixed address:
    /// on refusal the old mapping must stay. The kernel accounts for shared memory itself.
    fn reserve_writable(&self, range: Range<u32>, protection: u8, moved: u32) -> Result<()> {
        if protection & WRITE == 0 {
            return Ok(());
        }
        let mut more = range.end - range.start - moved;
        for mapping in self.table.within(range.clone()) {
            if mapping.kind == Kind::Shared || mapping.protection & WRITE != 0 {
                let overlap = mapping.end.min(range.end) - mapping.start.max(range.start);
                more = more.saturating_sub(overlap);
            }
        }
        if more != 0 {
            kernel::reserve_memory(more)?;
        }
        Ok(())
    }

    /// New pages in a free range, including heap growth and mappings behind the shared window.
    pub fn add_pages(&mut self, new: Mapping, fd: Option<i32>) -> Result<()> {
        self.reserve_writable(new.start..new.end, new.protection, 0)?;
        self.add_reserved_pages(new, fd)
    }

    /// Adds a mapping with new pages. In them is what the open file `fd` has there, or zeros.
    fn add_reserved_pages(&mut self, new: Mapping, fd: Option<i32>) -> Result<()> {
        if !self.table.has_room() {
            return Err(Error(ENOMEM));
        }
        let range = new.start..new.end;
        let Some(fd) = fd else {
            self.prepare_empty(range, new.protection)?;
            return self.add(new);
        };
        grow_to(range.end)?;
        let end_of_file = read_file(fd, new.offset, range.clone()).inspect_err(|_| {
            clear(range);
        })?;
        if end_of_file > new.start {
            self.add(new.part(new.start, end_of_file))?;
        }
        if end_of_file < new.end {
            let rest = new.part(end_of_file, new.end);
            self.add(Mapping { flags: rest.flags | PAST_FILE, ..rest })?;
        }
        Ok(())
    }

    /// Adds a mapping to the table. Its pages are ready.
    fn add(&mut self, mut new: Mapping) -> Result<()> {
        new.flags |= if new.protection & WRITE != 0 { WAS_WRITABLE } else { 0 };
        let result = match new.kind {
            Kind::Shared => self.table.insert_shared(new),
            _ => self.table.insert(new),
        };
        result.map_err(|_| Error(ENOMEM))?;
        self.note_window(new.start..new.end);
        if new.protection & EXECUTE != 0 {
            code_has_changed();
        }
        Ok(())
    }

    /// Writes what the program may do in a part of the shared window, for everybody who does not
    /// look at the tables. A place can have several mappings, and only those who look there know
    /// which one an address belongs to. So all of them allow what one of them does. But nobody gets
    /// to memory that only other processes have mapped.
    fn note_window(&self, range: Range<u32>) {
        let end_of_all = range.end.min(guest::memory::shared_end());
        let mut at = range.start.max(END);
        while at < end_of_all {
            let (own, end) = match self.table.at(at) {
                Some(mapping) => (mapping.protection, mapping.end.min(end_of_all)),
                None => (0, at + self.table.free_after(at, end_of_all)),
            };
            let (others, part) = self.views.protection_at(at, at..end);
            note_rights(part.clone(), own | others);
            at = part.end;
        }
    }

    /// Checks `ulimit -v` for a mapping that comes in place of what is in `replaced`. As on
    /// Linux, reserved addresses count too.
    pub fn check_limit(&mut self, more: u32, replaced: Range<u32>) -> Result<()> {
        const ADDRESSES: u64 = 9;
        // Another process can change the limit too. It is enough to notice that at the next large
        // mapping, because most mappings are small, and a call to the kernel takes longer than all the
        // rest of it.
        const SMALL: u32 = 1 << 20;
        if self.known_limit == 0 || more >= SMALL {
            self.known_limit = limit_of(ADDRESSES);
        }
        let limit = self.known_limit;
        // The usual limit is as large as the memory, and there is nothing to add up.
        if limit >= END as u64 {
            return Ok(());
        }
        let length = |used_stack: u32| {
            let mappings = self.table.all().iter().filter(|mapping| mapping.kind != Kind::Own);
            let lengths = mappings.map(|mapping| {
                let start = if usual_stack().contains(&mapping.start) {
                    used_stack.clamp(mapping.start, mapping.end)
                } else {
                    mapping.start
                };
                let from = start.max(replaced.start);
                (mapping.end - start - mapping.end.min(replaced.end).saturating_sub(from)) as u64
            });
            more as u64 + lengths.sum::<u64>()
        };
        // On Linux, the stack only has as much as the program has used. To find that out takes as
        // long as a thousand other calls, so this only looks if it makes a difference.
        let is_allowed = length(stack().start) <= limit || length(used_stack().start) <= limit;
        if is_allowed { Ok(()) } else { Err(Error(ENOMEM)) }
    }

    pub fn forget_limit(&mut self) {
        self.known_limit = 0;
    }

    /// Can `brk` give this to `malloc`, with what glibc adds to it?
    pub fn has_room_in_main_heap(&self, length: u64) -> bool {
        const MORE: u64 = 1 << 20;
        let end = page_up(self.heap.end as u64).unwrap_or(u32::MAX);
        let is_there = !self.heap.is_empty() && end < self.heap_limit;
        is_there && self.table.free_after(end, self.heap_limit) as u64 > length.saturating_add(MORE)
    }

    /// Is this the second attempt of glibc to get a heap? Others also reserve as much, like Java, but
    /// did not ask for twice as much right before.
    pub fn is_smaller_heap(&self, request: &Request) -> bool {
        request.is_for_heap(HEAP) && self.without_heap > 0
    }

    /// A thread without a heap asks for one in each `malloc`, and to look for a place takes much longer
    /// than all the rest of it. So this remembers the answer, until there can be another one.
    pub fn is_certainly_full(&self) -> bool {
        self.freed_since_refusal.is_some_and(|freed| freed < SMALLEST_HEAP)
    }

    /// Notes what a thread hears that asks for a heap: twice as much as it needs, or the smaller one.
    pub fn note_answer(&mut self, is_large: bool, is_refused: bool) {
        match (is_large, is_refused) {
            (true, true) => self.without_heap += 1,
            (true, false) => {}
            (false, _) => {
                self.without_heap -= 1;
                if !self.is_certainly_full() {
                    self.freed_since_refusal = is_refused.then_some(0);
                }
            }
        }
    }

    /// Checks the address of `MAP_FIXED`.
    fn fixed_place(&mut self, request: &Request, length: u32) -> Result<u32> {
        let start = page_of(request.address)?;
        let end_of_all = beyond::end_of_places(start);
        let end =
            start.checked_add(length).filter(|&end| end <= end_of_all).ok_or(Error(ENOMEM))?;
        if start < LOWEST {
            return Err(Error(EPERM));
        }
        if request.flags & MAP_FIXED_NOREPLACE != 0 {
            if !self.table.is_free(start..end) {
                return Err(Error(EEXIST));
            }
            if self.is_too_far_up(request, end) {
                return Err(Error(ENOMEM));
            }
        }
        let taken = self.table.within(start..end);
        let is_own = taken.iter().any(|mapping| mapping.kind == Kind::Own);
        if is_own {
            return Err(Error(ENOMEM));
        }
        Ok(start)
    }

    fn find_place(
        &mut self,
        request: &Request,
        length: u32,
        source: &Option<Source>,
    ) -> Option<u32> {
        // The program can say where it wants a mapping, but does not have to get it.
        if let Some(hint) = page_up(request.address).filter(|&hint| hint >= LOWEST) {
            let end = hint.checked_add(length).filter(|&end| end <= END);
            if end.is_some_and(|end| {
                self.table.is_free(hint..end) && !self.is_wish_too_far_up(hint, end)
            }) {
                return Some(hint);
            }
        }
        if let Some(place) = self.place_for_reservation(request, length) {
            return Some(place);
        }
        let library = self.library_seed(request, length, source);
        library
            .and_then(|seed| self.find_library_place(seed, length))
            .or_else(|| self.find_room(length, PAGE))
    }

    /// Is this where a library is going to be? Then this returns a number that depends on
    /// the library, and on nothing else.
    ///
    /// musl maps the whole file first. glibc reserves room for libraries whose alignment is
    /// larger than a page, which is normal on arm64. At that point it does not say for which
    /// file, but the size of a library is nearly as good as its name.
    fn library_seed(&self, request: &Request, length: u32, source: &Option<Source>) -> Option<u64> {
        if request.address != 0 || length > libraries().end - libraries().start {
            return None;
        }
        match source {
            Some(source) => {
                let is_start = request.offset == 0 && request.flags & MAP_TYPE == MAP_PRIVATE;
                (is_start && is_program_file(source.fd)).then(|| files::hash(&source.id.contents))
            }
            None => {
                let is_plain = request.flags & !MAP_DENYWRITE == MAP_PRIVATE | MAP_ANONYMOUS;
                (is_plain && request.protection == 0 && length >= 0x1_0000)
                    .then(|| files::hash(&[length as u64]))
            }
        }
    }

    /// The place that a library prefers, or the next one that is free.
    pub fn find_library_place(&self, seed: u64, length: u32) -> Option<u32> {
        const ALIGNMENT: u32 = 0x1_0000;
        let area = libraries();
        let places = (area.end - area.start - length) / ALIGNMENT + 1;
        let start = area.start + (seed % places as u64) as u32 * ALIGNMENT;
        self.table
            .find_room(start..area.end, length, ALIGNMENT)
            .or_else(|| self.table.find_room(area, length, ALIGNMENT))
    }

    /// Maps shared memory. The kernel finds the place for it, and returns the same one each
    /// time that the process maps the same part of a file. See `views.rs` for the addresses that
    /// the program gets then.
    fn map_shared(
        &mut self,
        request: &Request,
        length: u32,
        protection: u8,
        source: &Option<Source>,
        has_no_room: bool,
    ) -> Result<u64> {
        let file = source.as_ref().map(|source| source.fd);
        let start = kernel::shared_map(file, request.offset, length, protection, has_no_room)?;
        let result = self.add_window(request, start, length, protection, source);
        if result.is_err() {
            let _ = kernel::shared_unmap(start, length);
        }
        result
    }

    fn add_window(
        &mut self,
        request: &Request,
        start: u32,
        length: u32,
        protection: u8,
        source: &Option<Source>,
    ) -> Result<u64> {
        let places = start..end_in_window(start, length)?;
        let name = if request.is_fixed() {
            self.make_room_in_window(request, places.clone())?
        } else {
            self.name_for(&places, protection)
        };
        let may_write = source.as_ref().is_none_or(|source| source.can_write);
        let mut new = Mapping::new(places, protection, Kind::Shared);
        new.flags |= if may_write { MAY_WRITE } else { 0 };
        if let Some(source) = source {
            new.file = self.number_of(source);
            new.offset = request.offset;
        }
        self.add_shared(new, name)
    }

    /// The name for shared memory that can have any address: the first one if that is free here.
    fn name_for(&self, places: &Range<u32>, protection: u8) -> u32 {
        if protection & EXECUTE != 0 || self.table.is_free(places.clone()) {
            return views::FIRST;
        }
        // If all are taken, the program gets the same addresses once more.
        self.views.free_name(places, |range| self.can_be_names(range)).unwrap_or(views::FIRST)
    }

    /// For shared memory that has to be at a certain address. Returns the name that it has there.
    /// What is mapped there ends, if the program does not mind.
    fn make_room_in_window(&mut self, request: &Request, places: Range<u32>) -> Result<u32> {
        // Shared memory is in another wasm memory, so it cannot be anywhere else.
        let name = views::name_of(request.address, places.start).ok_or(Error(ENOMEM))?;
        let addresses = views::address(name, places.start)..views::address(name, places.end);
        let is_free = match name {
            views::FIRST => self.table.is_free(places.clone()),
            _ => self.views.is_free(addresses.clone()),
        };
        if name != views::FIRST && !self.can_be_names(&addresses) {
            return Err(Error(if request.replaces() { ENOMEM } else { EEXIST }));
        }
        if is_free {
            return Ok(name);
        }
        if !request.replaces() {
            return Err(Error(EEXIST));
        }
        match name {
            views::FIRST => self.unmap(places)?,
            _ => self.unmap_names(addresses.start, places.len() as u64)?,
        }
        Ok(name)
    }

    /// Adds shared memory that the kernel has mapped, and returns its address.
    fn add_shared(&mut self, mut new: Mapping, name: u32) -> Result<u64> {
        begin_mode(memory_mode::SHARED);
        let address = views::address(name, new.start);
        if name == views::FIRST {
            self.add(new)?;
            return Ok(address);
        }
        new.flags |= if new.protection & WRITE != 0 { WAS_WRITABLE } else { 0 };
        self.views.insert(new, name).map_err(|_| Error(ENOMEM))?;
        self.note_names(&(address..address + new.length() as u64));
        self.note_window(new.start..new.end);
        guest::memory::begin_names();
        begin_mode(memory_mode::NAMES);
        if new.protection & EXECUTE != 0 {
            code_has_changed();
        }
        Ok(address)
    }

    /// Notes a block of shared memory that the kernel has mapped by itself, for `shmat`. Returns
    /// its address, which is that of its place if the program has asked for it.
    pub fn note_block(
        &mut self,
        start: u32,
        is_fixed: bool,
        length: u32,
        protection: u8,
        block: u64,
        key: u32,
    ) -> Result<u64> {
        let places = start..end_in_window(start, length)?;
        let name = if is_fixed { views::FIRST } else { self.name_for(&places, protection) };
        let file = self.files.remember_block(block, key, self.table.all());
        let flags = if protection & WRITE != 0 { MAY_WRITE } else { 0 };
        let new = Mapping { file, flags, ..Mapping::new(places, protection, Kind::Shared) };
        self.add_shared(new, name)
    }

    /// The place of a block that the program ends its use of, for `shmdt`. The kernel only knows
    /// places. So this finds out whether the block is there by this name.
    pub fn block_at(&self, address: u64) -> Result<u32> {
        let is_name = views::is_name(address);
        let view = self.views.at(address).map(|view| view.mapping).filter(|_| is_name);
        let first = u32::try_from(address).ok().and_then(|place| self.table.at(place)).copied();
        let found = view.or(first).filter(|mapping| mapping.start == address as u32);
        let block = found.filter(|mapping| mapping.kind == Kind::Shared).ok_or(Error(EINVAL))?;
        Ok(block.start)
    }

    /// The kernel has ended one use of a block by itself, for `shmdt`.
    pub fn forget_block(&mut self, address: u64) -> Result<()> {
        if views::is_name(address) {
            return self.forget_named_block(address);
        }
        let start = address as u32;
        let first = self.table.at(start).filter(|mapping| mapping.kind == Kind::Shared);
        let first = *first.ok_or(Error(EINVAL))?;
        // Its parts can have changed in different ways since then.
        let mut end = first.end;
        for next in self.table.within(first.end..u32::MAX) {
            let goes_on = next.start == end
                && next.file == first.file
                && next.offset == first.offset + (next.start - first.start) as u64;
            if first.file == 0 || !goes_on {
                break;
            }
            end = next.end;
        }
        self.table.remove(start..end).map_err(|_| Error(ENOMEM))?;
        self.note_window(start..end);
        Ok(())
    }

    fn forget_named_block(&mut self, address: u64) -> Result<()> {
        let first = *self.views.at(address).ok_or(Error(EINVAL))?;
        let mut end = address;
        while let Some(view) = self.views.at(end) {
            let offset = first.mapping.offset + (end - address);
            if view.mapping.file != first.mapping.file || view.mapping.offset != offset {
                break;
            }
            end = view.addresses().end;
        }
        self.remove_names(address..end)
    }

    /// Removes these from the table, after the kernel has ended their use.
    fn remove_names(&mut self, range: Range<u64>) -> Result<()> {
        let places = self.views.places(range.clone());
        self.views.remove(range.clone()).map_err(|_| Error(ENOMEM))?;
        self.note_names(&range);
        self.note_window(places);
        Ok(())
    }

    /// `munmap` for shared memory that has another name. The other mappings of it stay.
    pub fn unmap_names(&mut self, address: u64, length: u64) -> Result<()> {
        let range = views::range(address, length).ok_or(Error(EINVAL))?;
        if !self.views.has_room() {
            return Err(Error(ENOMEM));
        }
        for part in self.views.parts(range.clone()) {
            kernel::shared_unmap(part.mapping.start, part.mapping.length())?;
        }
        self.code_of_names_changes(&range);
        self.remove_names(range)
    }

    /// Code may run where one of these mappings allows it, see `find_code`.
    fn code_of_names_changes(&self, range: &Range<u64>) {
        for part in self.views.parts(range.clone()) {
            if part.mapping.protection & EXECUTE != 0 {
                changes::changed(part.mapping.start as u64, part.mapping.length() as u64);
                code_has_changed();
            }
        }
    }

    /// The part of `protect` for shared memory that has another name.
    fn protect_names(&mut self, address: u64, length: u64, protection: u8) -> Result<()> {
        let range = views::range(address, length).ok_or(Error(EINVAL))?;
        let is_complete = self.views.covers(range.clone());
        let needs_write = protection & WRITE != 0;
        let may_write = |flags: u16| flags & MAY_WRITE != 0;
        if needs_write && self.views.parts(range.clone()).any(|part| !may_write(part.mapping.flags))
        {
            return Err(Error(EACCES));
        }
        self.code_of_names_changes(&range);
        let change = |mapping: &mut Mapping| {
            mapping.protection = protection;
            mapping.flags |= if needs_write { WAS_WRITABLE } else { 0 };
        };
        self.views.change(range.clone(), change).map_err(|_| Error(ENOMEM))?;
        self.note_window(self.views.places(range.clone()));
        self.code_of_names_changes(&range);
        if is_complete { Ok(()) } else { Err(Error(ENOMEM)) }
    }

    /// The part of `advise` for shared memory that has another name. Only what a child gets
    /// matters.
    fn advise_names(&mut self, address: u64, length: u64, flag: Option<bool>) -> Result<()> {
        let range = views::range(address, length).ok_or(Error(EINVAL))?;
        let is_complete = self.views.covers(range.clone());
        if let Some(is_only_for_parent) = flag {
            let value = if is_only_for_parent { NOT_IN_CHILD } else { 0 };
            let change =
                |mapping: &mut Mapping| mapping.flags = mapping.flags & !NOT_IN_CHILD | value;
            self.views.change(range, change).map_err(|_| Error(ENOMEM))?;
        }
        if is_complete { Ok(()) } else { Err(Error(ENOMEM)) }
    }

    pub fn unmap(&mut self, range: Range<u32>) -> Result<()> {
        if !self.table.has_room() {
            return Err(Error(ENOMEM));
        }
        let mut had_code = false;
        for mapping in self.table.within(range.clone()) {
            had_code |= mapping.protection & EXECUTE != 0;
            if mapping.kind == Kind::Shared {
                let (start, end) = (mapping.start.max(range.start), mapping.end.min(range.end));
                kernel::shared_unmap(start, end - start)?;
            }
        }
        if let Some(freed) = &mut self.freed_since_refusal {
            *freed = freed.saturating_add(range.end - range.start);
        }
        self.table.remove(range.clone()).map_err(|_| Error(ENOMEM))?;
        self.note_window(range.clone());
        if had_code {
            changes::changed(range.start as u64, range.len() as u64);
            code_has_changed();
        }
        Ok(())
    }

    /// Changes what the program may do with pages.
    ///
    /// Node makes 256 MB writable at once. With its next call, before it has written anything, it
    /// says that it does not need what is in them. If they counted as used by then, they would
    /// all be filled with zeros, and the browser would need RAM for them until the program ends.
    ///
    /// So if nobody has used a large area before, it only becomes `opened`. The interpreter
    /// traps at the first instruction that writes there, and [`run`](crate::run) uses nothing
    /// else until the next call of this thread. Returns true if there is such an area.
    pub fn protect(&mut self, address: u64, length: u64, protection: u32) -> Result<bool> {
        let known = PROTECTION | PROTECTION_OF_LATER_CPUS | PROT_GROWSDOWN | PROT_GROWSUP;
        if protection & !known != 0 {
            return Err(Error(EINVAL));
        }
        if views::is_name(address) {
            let protection = (protection & PROTECTION) as u8;
            return self.protect_names(address, length, protection).map(|()| false);
        }
        let mut range = pages(address, length)?;
        if range.is_empty() {
            return Ok(false);
        }
        // Another thread may be in between.
        self.settle();
        self.extend_heap(&range)?;
        if protection & PROT_GROWSDOWN != 0 {
            // Only for the stack, from the address down to its end.
            let stack = self.table.at(range.start).filter(|mapping| mapping.kind == Kind::Stack);
            range.start = stack.ok_or(Error(EINVAL))?.start;
        }
        let protection = (protection & PROTECTION) as u8;
        let mut at = range.start;
        let mut changes_code = false;
        let (mut takes, mut counts) = (false, false);
        for mapping in self.table.within(range.clone()) {
            if mapping.start > at || mapping.kind == Kind::Own {
                break;
            }
            let may_write = match mapping.kind {
                Kind::Shared => mapping.flags & MAY_WRITE != 0,
                _ => mapping.flags & SHARED_COPY == 0,
            };
            if protection & WRITE != 0 && !may_write {
                return Err(Error(EACCES));
            }
            at = mapping.end;
            let lost = mapping.protection & !protection & (READ | WRITE);
            takes |= lost != 0;
            counts |= lost != 0 && self.counts_on(mapping, &range, protection);
            changes_code |= needs_new_epoch(mapping, mapping.with_protection(protection));
        }
        let end = at.min(range.end);
        if end > range.start {
            self.reserve_writable(range.start..end, protection, 0)?;
            let is_untouched = protection & WRITE != 0 && self.is_untouched(range.start..end);
            if protection != 0 && !guest::memory::is_shared(end as u64 - 1) {
                grow_to(end)?;
                if !is_untouched {
                    USED.mark(range.start..end);
                }
            }
            let change = |mapping: &mut Mapping| {
                mapping.protection = mapping.with_protection(protection);
                mapping.flags |= if protection & WRITE != 0 { WAS_WRITABLE } else { 0 };
            };
            self.table.change(range.start..end, change).map_err(|_| Error(ENOMEM))?;
            self.note_window(range.start..end);
            if counts {
                begin_mode(memory_mode::RIGHTS);
            }
            // A range with far addresses can have several parts.
            self.has_taken_rights |= takes && MODE.load(SeqCst) & memory_mode::RIGHTS != 0;
            if changes_code {
                changes::changed(range.start as u64, (end - range.start) as u64);
                code_has_changed();
            }
            if is_untouched {
                self.opened = range.start..end;
                guest::memory::allow(self.opened.clone(), protection & !WRITE);
            }
        }
        if end < range.end { Err(Error(ENOMEM)) } else { Ok(!self.opened.is_empty()) }
    }

    /// The program takes away the right to read or write. Does it want to hear of each access from now on? Then
    /// the process gets [`memory_mode::RIGHTS`], which makes all of its accesses slower. So this is only for
    /// a program that can hear of it, and that has put something into these pages. What does not count:
    ///
    /// - Pages with nothing but zeros. These are nearly always the guard pages of new stacks. What is
    ///   behind the end of a stack shows without the mode.
    /// - A guard zone of several pages that lose all rights, with nothing but a mark in its first and in its last word.
    ///   Such marks say in a dump of the memory what these pages are. In a single page each word counts: it can be the
    ///   header of a heap's page.
    /// - What is or was code. A compiler makes it writable and back, and knows itself when it writes there. And a
    ///   program that takes code away hears of it: nothing runs without the right to.
    /// - A file that can only be read. The program has put nothing there, and loaders close the gaps between the
    ///   parts of a library like this.
    /// - The data of a library or program, which the loader makes read-only when it is ready.
    fn counts_on(&self, mapping: &Mapping, range: &Range<u32>, protection: u8) -> bool {
        if MODE.load(Relaxed) & memory_mode::RIGHTS != 0
            || !signals::HEARS_OF_FAULTS.load(Relaxed)
            || (mapping.protection | protection) & EXECUTE != 0
            || mapping.file != 0 && (mapping.protection & WRITE == 0 || self.has_code(mapping.file))
        {
            return false;
        }
        let part = mapping.start.max(range.start)..mapping.end.min(range.end);
        let mut has_contents = mapping.kind == Kind::Shared;
        let is_zone = protection == 0 && range.len() > PAGE as usize;
        let edge = if is_zone { size_of::<u64>() as u32 } else { 0 };
        let inner = range.start + edge..range.end - edge;
        USED.each_run(part, |run| {
            let run = run.start.max(inner.start)..run.end.min(inner.end);
            has_contents = has_contents || !guest::memory::is_zero(run);
        });
        has_contents
    }

    /// Is a part of this file mapped as code?
    fn has_code(&self, file: u16) -> bool {
        self.table.all().iter().any(|other| other.file == file && other.protection & EXECUTE != 0)
    }

    /// Has the last call of [`Memory::protect`] taken rights away from a process that counts on them?
    pub fn has_taken_rights(&mut self) -> bool {
        core::mem::take(&mut self.has_taken_rights)
    }

    /// Is this a large part of one mapping without a file, in which there are only zeros?
    fn is_untouched(&self, range: Range<u32>) -> bool {
        const LARGE: usize = 16 << 20;
        let is_plain = |mapping: &Mapping| {
            mapping.kind == Kind::Private && mapping.file == 0 && range.end <= mapping.end
        };
        range.len() >= LARGE
            && self.table.at(range.start).is_some_and(is_plain)
            && USED.is_unmarked(range)
    }

    /// What is in `opened` becomes memory as any other. Returns false if there was nothing.
    pub fn settle(&mut self) -> bool {
        let opened = core::mem::take(&mut self.opened);
        if opened.is_empty() {
            return false;
        }
        for mapping in self.table.within(opened.clone()) {
            let part = mapping.start.max(opened.start)..mapping.end.min(opened.end);
            guest::memory::allow(part, mapping.protection);
        }
        USED.mark(opened);
        true
    }

    pub fn remap(
        &mut self,
        control: &guest::Control,
        address: u64,
        old_length: u64,
        new_length: u64,
        flags: u32,
        new_address: u64,
    ) -> Result<u64> {
        const MAY_MOVE: u32 = 1;
        const FIXED: u32 = 2;
        const KEEP_OLD: u32 = 4;
        if flags & !(MAY_MOVE | FIXED | KEEP_OLD) != 0
            || flags & (FIXED | KEEP_OLD) != 0 && flags & MAY_MOVE == 0
            || flags & KEEP_OLD != 0 && old_length != new_length
        {
            return Err(Error(EINVAL));
        }
        let old_length = page_up(old_length).ok_or(Error(EINVAL))?;
        let new_length = page_up(new_length).filter(|&length| length != 0).ok_or(Error(EINVAL))?;
        if views::is_name(address) {
            let stays = flags & (FIXED | KEEP_OLD) == 0;
            return self.remap_name(address, old_length, new_length, stays).map(|()| address);
        }
        let start = page_of(address)?;
        let mapping = *self.table.at(start).ok_or(Error(EFAULT))?;
        if mapping.kind == Kind::Own {
            return Err(Error(EFAULT));
        }
        if old_length == 0 {
            // Makes a second view of shared memory. For anything else it is an error.
            return Err(Error(EINVAL));
        }
        let old = start..start.checked_add(old_length).ok_or(Error(EINVAL))?;
        let place = if flags & FIXED != 0 {
            let to = page_of(new_address)?;
            let end = to.checked_add(new_length).filter(|&end| end <= END).ok_or(Error(EINVAL))?;
            if to < end && to < old.end && old.start < end || to < LOWEST {
                return Err(Error(EINVAL));
            }
            let is_own = |mapping: &Mapping| mapping.kind == Kind::Own;
            if self.table.within(to..end).iter().any(is_own) {
                return Err(Error(ENOMEM));
            }
            Some(to)
        } else {
            None
        };
        if new_length <= old_length && place.is_none() && flags & KEEP_OLD == 0 {
            if new_length < old_length {
                self.unmap(start + new_length..old.end)?;
            }
            return Ok(address);
        }
        // From here on, it has to be all of one mapping.
        let kept = old_length.min(new_length);
        let parts = self.table.with_rest(&mapping);
        let end = parts.iter().flatten().last().map_or(start, |part| part.end);
        if end < start + kept {
            return Err(Error(EFAULT));
        }
        if mapping.kind == Kind::Shared && place.is_none() && flags & KEEP_OLD == 0 {
            return self.extend_shared(&mapping, old, new_length).map(|()| address);
        }
        if mapping.kind == Kind::Shared {
            // The window cannot move.
            return Err(Error(ENOMEM));
        }
        let more = new_length.saturating_sub(old_length);
        // With this offset, the new pages go on where the old ones end.
        let offset = match mapping.file {
            0 => 0,
            _ => mapping.offset + (old.end - mapping.start) as u64,
        };
        let added = |start: u32| Mapping {
            start,
            end: start + more,
            offset,
            flags: mapping.flags & !PAST_FILE,
            ..mapping
        };
        let mut source = None;
        if more > 0 {
            self.check_limit(more, 0..0)?;
            if let Some(file) = self.files.get(mapping.file) {
                source = Some(open_again(file).map_err(|_| Error(ENOMEM))?);
            }
        }
        let fd = source.as_ref().map(|source| source.0);
        let can_stay = place.is_none() && flags & KEEP_OLD == 0 && end == old.end;
        if can_stay && self.table.free_after(old.end, END) >= more {
            self.add_pages(added(old.end), fd)?;
            return Ok(address);
        }
        if flags & MAY_MOVE == 0 {
            return Err(Error(ENOMEM));
        }
        let to = match place {
            Some(to) => to,
            None => self.find_room(new_length, PAGE).ok_or(Error(ENOMEM))?,
        };
        let moved = if flags & KEEP_OLD == 0 { kept } else { 0 };
        self.reserve_writable(to..to + new_length, mapping.protection, moved)?;
        if place.is_some() {
            self.unmap(to..to + new_length)?;
        }
        if !self.table.has_room() {
            return Err(Error(ENOMEM));
        }
        if more > 0 {
            // First, because only this can fail.
            self.add_reserved_pages(added(to + kept), fd)?;
        }
        // Pages that nobody may touch now can still hold what was written before.
        let mut used = start;
        USED.each_run(start..start + kept, |run| used = run.end);
        if used > start {
            grow_to(to + (used - start))?;
        }
        self.prepare_empty(to..to + kept, mapping.protection)?;
        USED.each_run(start..start + kept, |run| {
            let target = to + (run.start - start);
            guest::memory::copy(control, target as u64, run.start as u64, run.len());
            USED.mark(target..target + (run.end - run.start));
        });
        for part in parts.iter().flatten() {
            let (from, end) = (part.start.max(start), part.end.min(start + kept));
            if from < end {
                let part = part.part(from, end);
                self.add(Mapping { start: to + (from - start), end: to + (end - start), ..part })?;
            }
        }
        if flags & KEEP_OLD == 0 {
            self.unmap(old)?;
        } else {
            clear(old.clone());
            USED.mark(old);
        }
        Ok(to as u64)
    }

    /// The part of `remap` for shared memory that has another name. As with its usual addresses, it
    /// can only grow where it is.
    fn remap_name(&mut self, address: u64, old: u32, new: u32, stays: bool) -> Result<()> {
        if address % PAGE as u64 != 0 || old == 0 {
            return Err(Error(EINVAL));
        }
        let view = *self.views.at(address).ok_or(Error(EFAULT))?;
        if !stays {
            return Err(Error(ENOMEM));
        }
        if new <= old {
            return match old - new {
                0 => Ok(()),
                rest => self.unmap_names(address + new as u64, rest as u64),
            };
        }
        let (end, more) = (address + old as u64, new - old);
        let added = end..end + more as u64;
        let is_free = self.views.is_free(added.clone()) && self.can_be_names(&added);
        if view.addresses().end != end || !is_free {
            return Err(Error(ENOMEM));
        }
        let place = view.mapping.end - old;
        end_in_window(place, new)?;
        kernel::call_with(number::MREMAP, &[place as u64, old as u64, new as u64, 0])?;
        self.views.extend(end, more);
        self.note_names(&added);
        self.note_window(place + old..place + new);
        Ok(())
    }

    /// Makes the shared mapping of a file longer. It stays where it is, so this only works if
    /// the kernel has room behind it.
    fn extend_shared(&mut self, mapping: &Mapping, old: Range<u32>, new_length: u32) -> Result<()> {
        let end = old.start.checked_add(new_length).ok_or(Error(ENOMEM))?;
        if mapping.end != old.end {
            return Err(Error(ENOMEM));
        }
        let lengths = [old.len() as u64, new_length as u64];
        kernel::call_with(number::MREMAP, &[old.start as u64, lengths[0], lengths[1], 0])?;
        let offset = if mapping.file == 0 { 0 } else { mapping.offset + mapping.length() as u64 };
        let added = Mapping { start: old.end, end, offset, uses: 1, ..*mapping };
        let result = self.table.insert_shared(added).map_err(|_| Error(ENOMEM));
        if result.is_err() {
            let _ = kernel::shared_unmap(old.end, end - old.end);
        }
        self.note_window(old.end..end);
        result
    }

    /// Makes a range of new pages ready for a mapping with this protection.
    fn prepare_empty(&mut self, range: Range<u32>, protection: u8) -> Result<()> {
        if protection != 0 {
            grow_to(range.end)?;
        }
        clear(range.clone());
        if protection != 0 {
            USED.mark(range);
        }
        Ok(())
    }

    pub fn advise(&mut self, address: u64, length: u64, advice: u32) -> Result<()> {
        const DONT_NEED: u32 = 4;
        const FREE: u32 = 8;
        const DONT_FORK: u32 = 10;
        const DO_FORK: u32 = 11;
        const WIPE: u32 = 18;
        const KEEP: u32 = 19;
        const DONT_NEED_LOCKED: u32 = 24;
        match advice {
            // What the program expects to do soon, how large pages should be, and what to
            // write to a core dump: none of it changes what the program sees.
            0..=4 | 8 | 10..=23 | 24 => {}
            // Such as removing a hole from shared memory: programs have to know that this
            // does not work.
            _ => return Err(Error(EINVAL)),
        }
        if views::is_name(address) {
            return match advice {
                WIPE | KEEP => Err(Error(EINVAL)),
                DONT_FORK | DO_FORK => {
                    self.advise_names(address, length, Some(advice == DONT_FORK))
                }
                _ => self.advise_names(address, length, None),
            };
        }
        let range = pages(address, length)?;
        let is_complete = self.table.covers(range.clone());
        match advice {
            DONT_NEED | DONT_NEED_LOCKED | FREE => {
                for mapping in self.table.within(range.clone()) {
                    let is_private = matches!(
                        mapping.kind,
                        Kind::Private | Kind::Heap | Kind::Stack | Kind::Far
                    );
                    // With `FREE`, the program has to expect that nothing happens.
                    if is_private && advice != FREE {
                        let (start, end) = (range.start, range.end);
                        self.reset(mapping.part(mapping.start.max(start), mapping.end.min(end)));
                    }
                }
            }
            WIPE | KEEP => {
                let is_wrong =
                    |mapping: &Mapping| mapping.kind != Kind::Private || mapping.file != 0;
                if self.table.within(range.clone()).iter().any(is_wrong) {
                    return Err(Error(EINVAL));
                }
                self.set_flag(range, WIPE_ON_FORK, advice == WIPE)?;
            }
            DONT_FORK | DO_FORK => self.set_flag(range, NOT_IN_CHILD, advice == DONT_FORK)?,
            _ => {}
        }
        if is_complete { Ok(()) } else { Err(Error(ENOMEM)) }
    }

    /// Forgets what the program has written to private pages. Then they have zeros again, or
    /// what is in the file.
    fn reset(&self, pages: Mapping) {
        let range = pages.start..pages.end;
        if let Some(file) = self.files.get(pages.file) {
            if pages.flags & WAS_WRITABLE == 0 || pages.is_past_file() {
                return;
            }
            // If the file is gone, the contents stay as they are.
            let Ok(source) = open_again(file) else { return };
            let _ = read_file(source.0, pages.offset, range.clone());
        } else {
            clear(range.clone());
            if pages.protection != 0 {
                USED.mark(range.clone());
            }
        }
        if pages.protection & EXECUTE != 0 {
            changes::changed(range.start as u64, range.len() as u64);
        }
    }

    fn set_flag(&mut self, range: Range<u32>, flag: u16, value: bool) -> Result<()> {
        let change = |mapping: &mut Mapping| {
            mapping.flags = mapping.flags & !flag | if value { flag } else { 0 };
        };
        self.table.change(range, change).map_err(|_| Error(ENOMEM))
    }

    /// In the child of a `fork`: removes what only the parent wanted to have.
    pub fn forget_parents(&mut self) {
        // What the parent has unmapped can still be marked, and the memory of the child can end before that. Nothing
        // is there, and `clear` would trap.
        #[cfg(target_family = "wasm")]
        USED.unmark((core::arch::wasm32::memory_size::<0>() as u32) << 16..u32::MAX & !(PAGE - 1));
        let is_parents = |mapping: &&Mapping| mapping.flags & NOT_IN_CHILD != 0;
        while let Some(&Mapping { start, end, kind, .. }) = self.table.all().iter().find(is_parents)
        {
            if kind == Kind::Shared {
                let _ = kernel::shared_unmap(start, end - start);
            }
            // Without a part that stays, this needs no room in the table.
            if self.table.remove(start..end).is_err() {
                return;
            }
            self.note_window(start..end);
        }
        while let Some(view) =
            self.views.all().iter().find(|view| view.mapping.flags & NOT_IN_CHILD != 0)
        {
            let addresses = view.addresses();
            if self.unmap_names(addresses.start, addresses.end - addresses.start).is_err() {
                return;
            }
        }
    }

    /// What a program finds at an address, by any of its names.
    pub fn find_for_program(&self, address: u64) -> Option<Mapping> {
        if views::is_name(address) {
            return self.views.at(address).map(|view| view.mapping);
        }
        self.table.find_for_program(address)
    }

    /// Can code run here because of another name of this place?
    pub fn runs_by_name(&self, pc: u64) -> bool {
        let is_place = pc <= u32::MAX as u64 || views::is_name(pc);
        is_place && self.views.protection_at(pc as u32, 0..u32::MAX).0 & EXECUTE != 0
    }

    /// Fails if the program has not mapped all of these pages.
    pub fn require(&self, address: u64, length: u64) -> Result<Range<u32>> {
        if views::is_name(address) {
            let range = views::range(address, length).ok_or(Error(EINVAL))?;
            // The place is what is left without the name.
            let places = range.start as u32..range.end as u32;
            return if self.views.covers(range) { Ok(places) } else { Err(Error(ENOMEM)) };
        }
        if far::has(address) {
            return self.require_far(address, length);
        }
        let range = pages(address, length)?;
        if self.table.covers(range.clone()) { Ok(range) } else { Err(Error(ENOMEM)) }
    }

    /// Says where the heap begins, and how far it can grow.
    pub fn set_heap(&mut self, start: u32, limit: u32) {
        self.heap = start..start;
        self.heap_limit = limit;
    }

    /// Moves the end of the heap, if there is room. Returns where it is.
    pub fn set_break(&mut self, end: u64) -> u32 {
        let (start, old) = (self.heap.start, self.heap.end);
        let new = u32::try_from(end).unwrap_or(u32::MAX);
        if new < start || new > self.heap_limit {
            return old;
        }
        let old_pages = page_up(old as u64).unwrap_or(old);
        let new_pages = page_up(new as u64).unwrap_or(new);
        let result = if new_pages > old_pages {
            self.grow_heap(old_pages..new_pages)
        } else if new_pages < old_pages {
            self.unmap(new_pages..old_pages)
        } else {
            Ok(())
        };
        if result.is_err() {
            return old;
        }
        self.heap.end = new;
        new
    }

    fn grow_heap(&mut self, added: Range<u32>) -> Result<()> {
        let length = added.end - added.start;
        if self.table.free_after(added.start, self.heap_limit) < length {
            return Err(Error(ENOMEM));
        }
        self.check_limit(length, 0..0)?;
        self.add_pages(Mapping::new(added, READ | WRITE, Kind::Heap), None)
    }

    /// Before a program starts: decides where its stack is. The limit says how large it is, as
    /// on Linux, where it says how far the stack can grow. `arguments` is what the arguments
    /// need.
    pub fn place_stack(&self, arguments: u32) -> Result<Range<u32>> {
        const LIMIT: u64 = 3;
        const LEAST: u32 = 256 << 10;
        let size = limit_of(LIMIT).clamp((LEAST + arguments) as u64, MOST_STACK as u64) as u32;
        let Range { start, end } = usual_stack();
        // A program without position-independent code can be where a larger stack would end.
        let fits = size <= END - start && self.table.is_free(start..end.max(start + size));
        let size = if fits { size } else { end - start };
        STACK_SIZE.store(size & !(PAGE - 1), Relaxed);
        let stack = stack();
        LOWEST_STACK_POINTER.store(stack.end, Relaxed);
        grow_to(stack.end)?;
        Ok(stack)
    }

    /// Calls `each` for every part of the memory that a copy of the process needs.
    ///
    /// Below the stack pointer, the stack of the main thread has nothing that matters. Most
    /// of its 8 MB were never touched. If the thread is on another stack, such as that of a
    /// signal handler, everything that was used counts.
    pub fn each_part_to_copy(&self, stack_pointer: u32, mut each: impl FnMut(Range<u32>)) {
        self.mark_rest();
        each(0..PAGE); // With the place of the emulator.
        for mapping in self.table.all() {
            if mapping.kind == Kind::Shared || mapping.flags & (WIPE_ON_FORK | NOT_IN_CHILD) != 0 {
                continue;
            }
            let mut start = mapping.start;
            if mapping.kind == Kind::Stack && usual_stack().contains(&start) {
                let is_on_it = stack().contains(&stack_pointer);
                let first =
                    if is_on_it { first_page_of_stack(stack_pointer) } else { used_stack().start };
                start = start.max(first);
            }
            if start < mapping.end {
                USED.each_run(start..mapping.end, &mut each);
            }
        }
    }

    /// How far the memory of a copy has to reach. It can be much less than what there is: a program that
    /// needed more may have been here before `exec`. Pages that nobody may use need no memory yet, see
    /// `protect`.
    #[cfg(target_family = "wasm")]
    pub fn needed_size(&self) -> u32 {
        const UNIT: u64 = 0x1_0000;
        let size = core::arch::wasm32::memory_size::<0>() as u64 * UNIT;
        if size > guest::SHARED as u64 {
            // JavaScript sees in the size that such a process has memory behind the shared window.
            return (size - PAGE as u64) as u32;
        }
        let is_there = |mapping: &&Mapping| mapping.kind != Kind::Shared && mapping.protection != 0;
        self.table.all().iter().filter(is_there).map(|mapping| mapping.end).max().unwrap_or(0)
    }

    /// Marks what the program could have written to without a call: the tables of mappings and of
    /// files, which grow without asking anybody for pages, and what is not settled yet.
    fn mark_rest(&self) {
        USED.mark(self.opened.clone());
        let mappings = (self.table.most() * size_of::<Mapping>()) as u32;
        USED.mark(mapping_table()..mapping_table() + mappings);
        USED.mark(self.views.used());
        USED.mark(file_table()..file_table() + files::table_length(self.files.count()));
    }

    /// The code that is mapped, for the function tables.
    pub fn each_code(&self, mut each: impl FnMut(&MappedCode)) {
        let mode = MODE.load(SeqCst);
        for mapping in self.table.all().iter().filter(|mapping| mapping.protection & EXECUTE != 0) {
            each(&MappedCode {
                range: mapping.start..mapping.end,
                key: self.code_key(mapping, mode),
                file: self.code_file(mapping),
                offset: mapping.offset,
                mode,
            });
        }
        for view in self.views.all().iter().filter(|view| view.mapping.protection & EXECUTE != 0) {
            let range = view.mapping.start..view.mapping.end;
            each(&MappedCode { range, key: 0, file: None, offset: 0, mode });
        }
    }

    /// The file that the code of a mapping comes from, if it is still as in there. In shared
    /// memory, somebody else can change it at any time, or the program itself by another name.
    fn code_file(&self, mapping: &Mapping) -> Option<&files::File> {
        let is_fixed = mapping.kind != Kind::Shared && mapping.flags & WAS_WRITABLE == 0;
        self.files.get(mapping.file).filter(|_| is_fixed)
    }

    /// What a translation of this mapping's code depends on, as one number. 0 if nobody else
    /// can have the same code.
    ///
    /// Where the mapping ends is a part of it, because a region can go on in code that is far
    /// away from its beginning. If the program changes a page in the middle, no region that
    /// was made before may be used any more.
    fn code_key(&self, mapping: &Mapping, mode: u32) -> u64 {
        let Some(file) = self.code_file(mapping) else { return 0 };
        let [a, b, c, d] = file.id.contents;
        let range = (mapping.start as u64) << 32 | mapping.end as u64;
        files::hash(&[a, b, c, d, mapping.offset, range, mode as u64]).max(1)
    }
}

/// Code that is mapped somewhere.
pub struct MappedCode<'a> {
    pub range: Range<u32>,
    /// See `Memory::code_key`.
    pub key: u64,
    /// Where it comes from, if the key is not 0.
    pub file: Option<&'a files::File>,
    pub offset: u64,
    /// See [`guest::memory_mode`].
    pub mode: u32,
}

/// Does this change of protection matter to the CPU? Whether arm64 code can be written makes
/// no difference, because the program says when it has changed code.
fn needs_new_epoch(mapping: &Mapping, protection: u8) -> bool {
    let code = |protection: u8| match protection & (WRITE | EXECUTE) {
        EXECUTE => 1,
        WRITE_EXECUTE => 2,
        _ => 0,
    };
    const WRITE_EXECUTE: u8 = WRITE | EXECUTE;
    code(mapping.protection) != code(protection)
}

fn code_has_changed() {
    CODE_EPOCH.fetch_add(1, SeqCst);
}

/// The kernel has written to code of the program, for a debugger or because the program has
/// asked for that in a way that is not an instruction. No translation of it may be used any more.
/// What was made from the file itself is no longer right for these pages either, now or later.
pub fn code_was_written(range: Range<u32>) {
    let pages = range.start / PAGE * PAGE..range.end.next_multiple_of(PAGE);
    let mut memory = lock();
    if memory
        .table
        .within(pages.clone())
        .iter()
        .any(|mapping| mapping.flags & WRITTEN_BY_OTHERS == 0)
    {
        memory.table.mark(pages, WAS_WRITABLE | WRITTEN_BY_OTHERS);
        code_has_changed();
    }
    changes::changed(range.start as u64, range.len() as u64);
}

/// The addresses of the process can mean more from now on, see [`guest::memory_mode`]. All code
/// has to be translated again, because what there is does not know about it.
pub fn begin_mode(mode: u32) {
    if MODE.fetch_or(mode, SeqCst) & mode == 0 {
        code_has_changed();
    }
}

/// Where shared memory ends that the kernel has put into the window. It does not know how much of
/// the window the process can see.
fn end_in_window(start: u32, length: u32) -> Result<u32> {
    let is_visible = |end: &u32| guest::memory::is_shared(*end as u64 - 1);
    start.checked_add(length).filter(is_visible).ok_or(Error(ENOMEM))
}

/// Checks a file that is to be mapped. `None` means `/dev/zero`, which is as if there was no
/// file.
fn open_source(fd: i32, needs_write: bool) -> Result<Option<Source>> {
    const F_GETFL: u64 = 3;
    let flags = kernel::call_with(number::FCNTL, &[fd as u64, F_GETFL])? as u32;
    const O_ACCMODE: u32 = 3;
    const O_WRONLY: u32 = 1;
    const O_RDWR: u32 = 2;
    const O_PATH: u32 = 0o10000000;
    if flags & O_PATH != 0 {
        return Err(Error(EBADF));
    }
    let access = flags & O_ACCMODE;
    if access == O_WRONLY || needs_write && access != O_RDWR {
        return Err(Error(EACCES));
    }
    let can_write = access == O_RDWR && !is_sealed(fd);
    Ok(kernel::file_id(fd)?.map(|id| Source { fd, id, can_write }))
}

/// A program can take away the right to change a file in memory, for itself and for others.
fn is_sealed(fd: i32) -> bool {
    const F_GET_SEALS: u64 = 1034;
    const F_SEAL_WRITE: i64 = 8;
    const F_SEAL_FUTURE_WRITE: i64 = 16;
    let seals = kernel::call_with(number::FCNTL, &[fd as u64, F_GET_SEALS]);
    seals.is_ok_and(|seals| seals & (F_SEAL_WRITE | F_SEAL_FUTURE_WRITE) != 0)
}

/// Opens the file of a mapping once more, because the program may have closed it. Fails if
/// there is none with this name any more, or another one.
fn open_again(file: &File) -> Result<Opened> {
    const O_RDONLY: u64 = 0;
    // So that it does not wait if the name belongs to a pipe now.
    const O_NONBLOCK: u64 = 0o4000;
    const O_CLOEXEC: u64 = 0o2000000;
    let mut path = [0u8; files::LONGEST_PATH + 1];
    path[..file.path().len()].copy_from_slice(file.path());
    let path = kernel::address_of(&path) as u64;
    let flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC;
    let opened = Opened(kernel::call_with(number::OPENAT, &[files::HERE, path, flags])? as i32);
    match kernel::file_id(opened.0)? {
        Some(id) if id.is_same_file(&file.id) => Ok(opened),
        _ => Err(Error(ENOENT)),
    }
}

/// Is this a program or a library?
fn is_program_file(fd: i32) -> bool {
    let mut start = [0u8; 4];
    let to = start.as_mut_ptr() as usize as u64;
    kernel::call_with(number::PREAD64, &[fd as u64, to, 4, 0]) == Ok(4) && start == *b"\x7fELF"
}

/// Reads a part of a file into memory. The rest of its last page becomes zeros, and so do the
/// pages behind it. Returns where those begin.
fn read_file(fd: i32, offset: u64, range: Range<u32>) -> Result<u32> {
    let mut at = range.start;
    while at < range.end {
        let position = offset + (at - range.start) as u64;
        let arguments = [fd as u64, at as u64, (range.end - at) as u64, position];
        match kernel::call_with(number::PREAD64, &arguments) {
            Ok(0) => break,
            Ok(count) => at += count as u32,
            Err(error) => {
                USED.mark(range.start..at);
                return Err(error);
            }
        }
    }
    let data = range.start..page_up(at as u64).unwrap_or(at);
    // Only the rest of the last page is not covered by what the file has.
    if at < data.end {
        guest::memory::clear(at as u64, (data.end - at) as usize);
    }
    clear(data.end..range.end);
    USED.mark(data.clone());
    Ok(data.end)
}

/// For the CPU: what kind of memory code is in. See `guest::code`.
pub fn find_code(address: u64) -> CodeRange {
    let address = address as u32;
    let memory = lock();
    let (mut range, mut kind, key) = match memory.table.at(address) {
        Some(mapping) => {
            let is_ours = mapping.flags & WRITTEN_BY_OTHERS == 0 && mapping.kind != Kind::Shared;
            let kind = match mapping.protection & (WRITE | EXECUTE) {
                EXECUTE if is_ours => CodeKind::Fixed,
                protection if protection & EXECUTE != 0 => CodeKind::Changeable,
                _ => CodeKind::None,
            };
            let key = memory.code_key(mapping, MODE.load(SeqCst));
            (mapping.start..mapping.end, kind, key)
        }
        None => {
            let page = address & !(PAGE - 1);
            (page..page.saturating_add(PAGE), CodeKind::None, 0)
        }
    };
    if kind == CodeKind::None {
        let protection;
        (protection, range) = memory.views.protection_at(address, range);
        if protection & EXECUTE != 0 {
            kind = CodeKind::Changeable;
        }
    }
    CodeRange { start: range.start as u64, end: range.end as u64, kind, key }
}

/// Can the program use this range in this way? For what the emulator writes itself, such as
/// signal frames.
pub fn allows(range: Range<u64>, protection: u8) -> bool {
    if views::is_name(range.start) {
        let memory = lock();
        return memory.views.covers(range.clone())
            && memory
                .views
                .parts(range)
                .all(|part| part.mapping.protection & protection == protection);
    }
    let (Some(start), Some(last)) = (place_of(range.start), place_of(range.end - 1)) else {
        return false;
    };
    let end = last + 1;
    let memory = lock();
    memory.table.covers(start..end)
        && (memory.table.within(start..end).iter())
            .all(|mapping| mapping.protection & protection == protection)
}

/// Makes the part of a page behind the data of a program file ready for its variables.
pub fn clear_part(range: Range<u32>) {
    guest::memory::clear(range.start as u64, range.len());
}

/// Calls `each` for all parts of the memory that can hold something else than zeros, at most
/// `limit` times. If there are more parts, those with a small gap between them count as one.
/// What the program has unmapped is there too, because the next one expects empty memory.
pub fn each_used_part(limit: u32, mut each: impl FnMut(Range<u32>)) {
    // The process may have ended while a thread had the lock, so this cannot wait for it.
    unsafe { without_lock() }.mark_rest();
    let (stack, used_stack) = (stack(), used_stack());
    let each_part = |gap: u32, each: &mut dyn FnMut(Range<u32>)| {
        let mut last: Option<Range<u32>> = None;
        let mut add = |part: Range<u32>| match &mut last {
            Some(last) if part.start - last.end <= gap => last.end = part.end,
            last => {
                if let Some(complete) = last.replace(part) {
                    each(complete);
                }
            }
        };
        USED.each_run(0..stack.start, &mut add);
        USED.each_run(used_stack.clone(), &mut add);
        USED.each_run(stack.end..beyond::end_of_memory(), &mut add);
        if let Some(last) = last {
            each(last);
        }
    };
    let mut gap = 0;
    loop {
        let mut count = 0;
        each_part(gap, &mut |_| count += 1);
        if count <= limit.max(1) {
            break;
        }
        gap = gap.saturating_mul(2).max(16 * PAGE);
    }
    each_part(gap, &mut each);
}

/// A part of the memory with a private copy of a file. All numbers are for JavaScript.
#[repr(C)]
pub struct FilePart {
    start: u32,
    length: u32,
    /// Where it begins in the file.
    offset: u32,
    /// The address and the length of the file's path.
    path: u32,
    path_length: u32,
    /// The address of the four numbers in `FileId::contents`.
    contents: u32,
}

/// Lists the parts that nobody has changed since they were read from a file of an image. The program can write into this
/// table, so whoever relies on it has to compare.
pub fn each_file_part(mut each: impl FnMut(FilePart)) {
    // As for `each_used_part`.
    let memory = unsafe { without_lock() };
    let is_as_in_file = |mapping: &&Mapping| {
        mapping.kind == Kind::Private
            && mapping.protection & WRITE == 0
            && mapping.flags & (WAS_WRITABLE | WRITTEN_BY_OTHERS | PAST_FILE) == 0
    };
    for mapping in memory.table.all().iter().filter(is_as_in_file) {
        let Some(file) = memory.files.get(mapping.file) else { continue };
        let is_from_image = file.id.contents[0] >> 63 != 0;
        let Ok(offset) = u32::try_from(mapping.offset + mapping.length() as u64) else { continue };
        if is_from_image {
            each(FilePart {
                start: mapping.start,
                length: mapping.length(),
                offset: offset - mapping.length(),
                path: file.path().as_ptr() as usize as u32,
                path_length: file.path().len() as u32,
                contents: file.id.contents.as_ptr() as usize as u32,
            });
        }
    }
}

/// The limit that counts now, as `ulimit` shows it.
fn limit_of(resource: u64) -> u64 {
    let mut limits = [u64::MAX; 2];
    let to = limits.as_mut_ptr() as usize as u64;
    let _ = kernel::call_with(number::PRLIMIT64, &[0, resource, 0, to]);
    limits[0]
}

static STACK_SIZE: AtomicU32 = AtomicU32::new(0);

/// The main thread's stack. If it is larger than usual, it ends further up, where `mmap` would
/// begin otherwise.
pub fn stack() -> Range<u32> {
    let size = STACK_SIZE.load(Relaxed);
    let Range { start, end } = usual_stack();
    let end = end.max(start + size);
    end - size..end
}

/// The lowest place in the main thread's stack where the stack pointer has been, as far as
/// the emulator has seen it.
static LOWEST_STACK_POINTER: AtomicU32 = AtomicU32::new(u32::MAX);

/// Remembers how much of the main thread's stack is in use. Every thread comes here each time
/// that it stops running the program's code.
pub fn note_stack_pointer(pointer: u64) {
    let is_lower = pointer < LOWEST_STACK_POINTER.load(Relaxed) as u64;
    if is_lower && pointer >= stack().start as u64 {
        LOWEST_STACK_POINTER.fetch_min(pointer as u32, Relaxed);
    }
}

/// The part of the main thread's stack that was used.
///
/// Most of it was never touched, and looking at all of it would make the browser use RAM for
/// it. So below the lowest stack pointer that anybody has seen, this only looks until there
/// are zeros for 1 MB.
pub fn used_stack() -> Range<u32> {
    const GAP: u32 = 1 << 20;
    let stack = stack();
    let mut lowest = first_page_of_stack(LOWEST_STACK_POINTER.load(Relaxed));
    let mut page = lowest;
    while page > stack.start && lowest - page < GAP {
        page -= PAGE;
        // The program may have forbidden to read here.
        let is_empty = (page..page + PAGE)
            .step_by(8)
            .all(|address| unsafe { (address as usize as *const u64).read_volatile() } == 0);
        if !is_empty {
            lowest = page;
        }
    }
    lowest..stack.end
}

/// The lowest page that matters with this stack pointer. x86-64 programs may use 128 bytes
/// below it.
fn first_page_of_stack(pointer: u32) -> u32 {
    ((pointer - 128) & !(PAGE - 1)).max(stack().start)
}
