//! Memory for the kernel's own use.
//!
//! There are two layers. [`Pages`] hands out pages of 4 KB, as many in a row as
//! somebody needs. What comes back joins its free neighbours, so that it can
//! become part of something larger. Blocks of up to half a page are cut out of
//! slabs. A slab is a few pages with blocks of one size, and goes back to the
//! first layer once nobody uses any of them.
//!
//! In front of both are caches with a few free blocks of each size. A thread
//! always uses the same cache, so threads rarely wait for each other's locks.
//!
//! Blocks have no header. Whoever gives one back says how large it is.
//!
//! The locks are taken in this order: a cache, a size, the pages.

use crate::sync::Lock;
use crate::thread::{self, Thread};
use crate::{Error, Result, abi::ENOMEM};
use core::alloc::{GlobalAlloc, Layout};
use core::arch::wasm32::{memory_grow, memory_size};
use core::ops::{Deref, DerefMut};
use core::ptr;
use core::sync::atomic::{AtomicU32, AtomicU64, Ordering::Relaxed};

/// A block of this size or more begins at a multiple of it.
pub const PAGE: usize = 4096;

/// Every block begins at a multiple of this. If its size is a power of two, up
/// to `PAGE`, then it begins at a multiple of its size.
const ALIGNMENT: usize = 16;

/// `memory.grow` counts in units of 64 KB.
const WASM_PAGE: usize = 65536 / PAGE;

/// Memory has at most this many pages. The last 64 KB are never used, because the
/// address behind them would be 0.
const MOST_PAGES: usize = 65536 * WASM_PAGE;
const LAST_PAGE: usize = MOST_PAGES - WASM_PAGE;

unsafe extern "C" {
    /// The end of the static data. Set by the linker.
    static __heap_base: u8;
}

// --- Pages ----------------------------------------------------------------------

/// Free pages are kept as runs of 2^n pages, for this many values of n. A run
/// begins at a multiple of its size.
const ORDERS: usize = 20;

/// The runs of one order are a set of bits in several levels. A bit in one level
/// says whether a word of the level below has any bits. That makes it quick to
/// find the run with the lowest address.
const LEVELS: usize = 4;

const fn words_in(order: usize, level: usize) -> usize {
    ((MOST_PAGES >> order) - 1 >> (6 * (level + 1))) + 1
}

/// Where each level begins in `Pages::runs`, and how long that is.
const LEVEL_AT: ([[usize; LEVELS]; ORDERS], usize) = {
    let mut begins = [[0; LEVELS]; ORDERS];
    let mut at = 0;
    let mut index = 0;
    while index < ORDERS * LEVELS {
        let (order, level) = (index / LEVELS, index % LEVELS);
        begins[order][level] = at;
        at += words_in(order, level);
        index += 1;
    }
    (begins, at)
};

#[repr(C)]
struct Pages {
    /// The numbers of the first page, and of the one behind the last. The number
    /// of a page is its address divided by its size. 0 before the first use.
    start: usize,
    end: usize,
    /// How many are free, and how many were in use at most.
    free: usize,
    most_used: usize,
    /// Pages in blocks that are too large for the caches.
    large: usize,
    /// Bit n is set if there is a run of 2^n pages.
    available: u32,
    runs: [u64; LEVEL_AT.1],
    /// One bit for each page, set if it is free.
    is_free: [u64; MOST_PAGES / 64],
}

static PAGES: Lock<Pages> = Lock::new(Pages {
    start: 0,
    end: 0,
    free: 0,
    most_used: 0,
    large: 0,
    available: 0,
    runs: [0; LEVEL_AT.1],
    is_free: [0; MOST_PAGES / 64],
});

/// One bit for each page, set if somebody has ever used it. The others contain
/// only zeros. Whoever has a page can change its bit.
static USED_BEFORE: [AtomicU64; MOST_PAGES / 64] = [const { AtomicU64::new(0) }; MOST_PAGES / 64];

/// How often there was not enough memory.
static FAILURES: AtomicU32 = AtomicU32::new(0);

/// Calls `each` for every word that has bits for these pages: its index, and the
/// bits.
fn words(page: usize, count: usize, mut each: impl FnMut(usize, u64)) {
    let (mut at, end) = (page, page + count);
    while at < end {
        let length = (64 - at % 64).min(end - at);
        each(at / 64, u64::MAX >> (64 - length) << (at % 64));
        at += length;
    }
}

impl Pages {
    fn has_run(&self, page: usize, order: usize) -> bool {
        let number = page >> order;
        self.runs[LEVEL_AT.0[order][0] + number / 64] >> (number % 64) & 1 != 0
    }

    fn insert(&mut self, page: usize, order: usize) {
        let mut number = page >> order;
        for begin in LEVEL_AT.0[order] {
            let word = &mut self.runs[begin + number / 64];
            let was_empty = *word == 0;
            *word |= 1 << (number % 64);
            if !was_empty {
                return;
            }
            number /= 64;
        }
        self.available |= 1 << order;
    }

    fn remove(&mut self, page: usize, order: usize) {
        let mut number = page >> order;
        for begin in LEVEL_AT.0[order] {
            let word = &mut self.runs[begin + number / 64];
            *word &= !(1 << (number % 64));
            if *word != 0 {
                return;
            }
            number /= 64;
        }
        self.available &= !(1 << order);
    }

    /// The run with the lowest address. There must be one.
    fn first_run(&self, order: usize) -> usize {
        let mut number = 0;
        for begin in LEVEL_AT.0[order].iter().rev() {
            number = number * 64 + self.runs[begin + number].trailing_zeros() as usize;
        }
        number << order
    }

    /// Adds a run, together with its neighbours if they are free as well.
    fn add(&mut self, mut page: usize, mut order: usize) {
        while order + 1 < ORDERS && self.has_run(page ^ 1 << order, order) {
            self.remove(page ^ 1 << order, order);
            page &= !(1 << order);
            order += 1;
        }
        self.insert(page, order);
    }

    /// Adds all pages from `page` to `end`.
    fn add_range(&mut self, mut page: usize, end: usize) {
        while page < end {
            let order = page.trailing_zeros().min((end - page).ilog2()).min(ORDERS as u32 - 1);
            self.add(page, order as usize);
            page += 1 << order;
        }
    }

    /// Takes `count` pages in a row. The number of the first one is a multiple of
    /// `align`, which is a power of two.
    fn take(&mut self, count: usize, align: usize) -> Option<usize> {
        if count.max(align) > MOST_PAGES {
            return None;
        }
        if self.end == 0 {
            // What the memory has from the beginning, behind the static data.
            self.start = (&raw const __heap_base as usize).div_ceil(PAGE);
            self.end = self.start.max((memory_size(0) * WASM_PAGE).min(LAST_PAGE));
            self.give_back(self.start, self.end - self.start);
        }
        let page = self.find(count, align).or_else(|| {
            self.grow(count + align)?;
            self.find(count, align)
        })?;
        self.note_taken(page, count);
        Some(page)
    }

    /// Takes up to `count` pages in a row, but never splits a run if there is a
    /// smaller one. Returns how many it took.
    fn take_some(&mut self, count: usize) -> Option<(usize, usize)> {
        if self.available == 0 {
            return self.take(1, 1).map(|page| (page, 1));
        }
        let order = self.available.trailing_zeros() as usize;
        let page = self.first_run(order);
        let count = count.min(1 << order);
        self.remove(page, order);
        self.add_range(page + count, page + (1 << order));
        self.note_taken(page, count);
        Some((page, count))
    }

    fn note_taken(&mut self, page: usize, count: usize) {
        words(page, count, |index, bits| self.is_free[index] &= !bits);
        self.free -= count;
        self.most_used = self.most_used.max(self.end - self.start - self.free);
    }

    fn give_back(&mut self, page: usize, count: usize) {
        self.add_range(page, page + count);
        words(page, count, |index, bits| self.is_free[index] |= bits);
        self.free += count;
    }

    /// Always prefers low addresses. That keeps the rest in one piece, for blocks
    /// that need many pages in a row.
    fn find(&mut self, count: usize, align: usize) -> Option<usize> {
        let order = count.max(align).next_power_of_two().trailing_zeros();
        let orders = if order < ORDERS as u32 { self.available >> order << order } else { 0 };
        // A block of 1 MB or more goes to the first place that is large enough, and
        // not only to a run of the right size.
        if orders != 0 && order < 8 {
            let order = orders.trailing_zeros() as usize;
            let page = self.first_run(order);
            self.remove(page, order);
            self.add_range(page + count, page + (1 << order));
            return Some(page);
        }
        if count == 1 && align == 1 {
            return None;
        }
        let page = self.search(count, align)?;
        self.cut(page, count);
        Some(page)
    }

    /// Finds the first free pages, however they are divided into runs. This looks
    /// at 64 pages at a time, so it takes a few microseconds for each gigabyte.
    fn search(&self, count: usize, align: usize) -> Option<usize> {
        let mut begin = self.start;
        let mut page = begin;
        while page < self.end {
            let bits = self.is_free[page / 64] >> (page % 64);
            let rest = 64 - page % 64;
            let free = (bits.trailing_ones() as usize).min(rest);
            page += free;
            let found = begin.next_multiple_of(align);
            if found + count <= page {
                return Some(found);
            }
            if free < rest {
                page += ((bits >> free).trailing_zeros() as usize).min(rest - free);
                begin = page;
            }
        }
        None
    }

    /// Takes free pages out of the runs that they belong to.
    fn cut(&mut self, page: usize, count: usize) {
        let end = page + count;
        let mut at = page;
        while at < end {
            let order = (0..ORDERS).find(|&order| self.has_run(at, order)).unwrap();
            let begin = at >> order << order;
            at = begin + (1 << order);
            self.remove(begin, order);
            self.add_range(begin, page);
            self.add_range(end, at);
        }
    }

    /// Makes the memory larger, by at least `count` pages.
    fn grow(&mut self, count: usize) -> Option<()> {
        // Usually by more, because the browser interrupts every thread for this.
        let generous = count.max(256).max((self.end - self.start) / 8);
        for count in [generous, count] {
            let count = count.next_multiple_of(WASM_PAGE);
            let before = memory_grow(0, count / WASM_PAGE);
            if before != usize::MAX {
                let end = (before * WASM_PAGE + count).min(LAST_PAGE);
                self.give_back(self.end, end - self.end);
                self.end = end;
                return Some(());
            }
        }
        None
    }
}

/// Calls `each` with the beginning and the end of every part of the memory that somebody
/// uses, in order. What is in the others does not matter.
pub fn each_used_part(mut each: impl FnMut(usize, usize)) {
    let pages = PAGES.lock();
    // The static data comes first.
    let mut part = 0..(&raw const __heap_base as usize).div_ceil(PAGE);
    for page in part.end..pages.end {
        if (pages.is_free[page / 64] >> (page % 64)) & 1 != 0 {
            continue;
        }
        if page != part.end {
            each(part.start * PAGE, part.end * PAGE);
            part.start = page;
        }
        part.end = page + 1;
    }
    each(part.start * PAGE, part.end * PAGE);
}

/// The memory was replaced by a copy from before. What was still empty then can have been
/// used since, so from now on, everything has to be cleared for those who want zeros.
pub fn distrust_empty_pages() {
    for word in &USED_BEFORE[..(memory_size(0) * WASM_PAGE).div_ceil(64)] {
        word.store(!0, Relaxed);
    }
}

/// Pages in a row that now belong to the caller.
struct Taken {
    page: usize,
    count: usize,
}

impl Taken {
    /// From now on, there can be anything in them. If they have to contain zeros,
    /// this clears those that somebody has used before.
    fn begin(self, zeroed: bool) -> *mut u8 {
        words(self.page, self.count, |index, bits| {
            let mut to_clear = if zeroed { USED_BEFORE[index].load(Relaxed) & bits } else { 0 };
            while to_clear != 0 {
                let page = index * 64 + to_clear.trailing_zeros() as usize;
                unsafe { ((page * PAGE) as *mut u8).write_bytes(0, PAGE) };
                to_clear &= to_clear - 1;
            }
            USED_BEFORE[index].fetch_or(bits, Relaxed);
        });
        (self.page * PAGE) as *mut u8
    }
}

fn take_pages(count: usize, align: usize) -> Option<Taken> {
    PAGES.lock().take(count, align).map(|page| Taken { page, count })
}

// --- Small blocks ---------------------------------------------------------------

/// How many sizes there are for blocks of up to half a page: steps of 16 bytes up
/// to 128, and then four steps for each doubling.
const SIZES: usize = 24;
const LARGEST_SMALL: usize = PAGE / 2;
/// The caches also hold single pages, as if they were one more size.
const SINGLE_PAGE: usize = SIZES;

const BLOCKS: [usize; SIZES + 1] = {
    let mut blocks = [PAGE; SIZES + 1];
    let mut size = 0;
    while size < SIZES {
        blocks[size] = if size < 8 { (size + 1) * 16 } else { (5 + (size & 3)) << (size / 4 + 3) };
        size += 1;
    }
    blocks
};
const _: () = assert!(BLOCKS[7] == 128 && BLOCKS[8] == 160 && BLOCKS[SIZES - 1] == LARGEST_SMALL);

/// The index in `BLOCKS` of the smallest block with room for `size` bytes.
#[inline(always)]
fn index_for(size: usize) -> usize {
    if size > LARGEST_SMALL {
        return SINGLE_PAGE;
    }
    let last = size.max(1) - 1;
    if last < 128 {
        return last / 16;
    }
    let doublings = last.ilog2() as usize;
    (doublings - 7) * 4 + 8 + (last >> (doublings - 2) & 3)
}

/// A few pages that hold blocks of one size. This is at their beginning. They
/// begin at a multiple of their size, so every block can find it.
#[repr(C)]
struct Slab {
    // The list of slabs that have room. A full slab is in no list.
    next: *mut Slab,
    previous: *mut Slab,
    free: *mut Free,
    /// Blocks that are in use, or in a cache.
    used: usize,
    /// Blocks behind this many were never used.
    begun: usize,
}

/// A block that nobody uses.
#[repr(C)]
struct Free {
    next: *mut Free,
}

/// How many pages a slab has.
const fn slab_pages(index: usize) -> usize {
    if index < 12 { 1 } else { 1 << (index / 4 - 1) }
}

/// Where the first block begins. See `ALIGNMENT`.
const fn first_block(index: usize) -> usize {
    let header = size_of::<Slab>().next_multiple_of(32);
    let size = BLOCKS[index];
    if size.is_power_of_two() && size > header { size } else { header }
}

const fn blocks_in_slab(index: usize) -> usize {
    (slab_pages(index) * PAGE - first_block(index)) / BLOCKS[index]
}

/// The slabs with room for blocks of one size.
#[repr(C, align(64))]
struct Slabs {
    list: *mut Slab,
}

unsafe impl Send for Slabs {}

static SLABS: [Lock<Slabs>; SIZES] = [const { Lock::new(Slabs { list: ptr::null_mut() }) }; SIZES];

impl Slabs {
    fn insert(&mut self, slab: *mut Slab) {
        unsafe {
            (*slab).next = self.list;
            (*slab).previous = ptr::null_mut();
            if let Some(next) = self.list.as_mut() {
                next.previous = slab;
            }
        }
        self.list = slab;
    }

    fn remove(&mut self, slab: &Slab) {
        unsafe {
            if let Some(next) = slab.next.as_mut() {
                next.previous = slab.previous;
            }
            match slab.previous.as_mut() {
                Some(previous) => previous.next = slab.next,
                None => self.list = slab.next,
            }
        }
    }

    fn take(&mut self, index: usize) -> Option<*mut Free> {
        if self.list.is_null() {
            let pages = slab_pages(index);
            let slab = take_pages(pages, pages)?.begin(false).cast::<Slab>();
            let empty = Slab {
                next: ptr::null_mut(),
                previous: ptr::null_mut(),
                free: ptr::null_mut(),
                used: 0,
                begun: 0,
            };
            unsafe { slab.write(empty) };
            self.insert(slab);
        }
        let slab = unsafe { &mut *self.list };
        let block = if slab.free.is_null() {
            slab.begun += 1;
            let at = first_block(index) + (slab.begun - 1) * BLOCKS[index];
            unsafe { ptr::from_mut(slab).byte_add(at).cast::<Free>() }
        } else {
            let block = slab.free;
            slab.free = unsafe { (*block).next };
            block
        };
        slab.used += 1;
        if slab.used == blocks_in_slab(index) {
            self.remove(slab);
        }
        Some(block)
    }

    fn give_back(&mut self, index: usize, block: *mut Free) {
        let size = slab_pages(index) * PAGE;
        let slab = unsafe { &mut *((block as usize & !(size - 1)) as *mut Slab) };
        unsafe { (*block).next = slab.free };
        slab.free = block;
        if slab.used == blocks_in_slab(index) {
            self.insert(slab);
        }
        slab.used -= 1;
        // One empty slab stays, so that a single block that comes and goes does not
        // need new pages each time.
        let is_only_one = slab.next.is_null() && slab.previous.is_null();
        if slab.used == 0 && !is_only_one {
            self.remove(slab);
            let page = ptr::from_mut(slab) as usize / PAGE;
            PAGES.lock().give_back(page, slab_pages(index));
        }
    }
}

// --- Caches ---------------------------------------------------------------------

const CACHES: usize = 16;

#[repr(C, align(64))]
struct Cache {
    lists: [List; SIZES + 1],
    /// How many bytes went out through this cache, minus those that came in. Only
    /// the sum of all caches means something.
    used: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct List {
    first: *mut Free,
    count: usize,
}

unsafe impl Send for Cache {}

static CACHE: [Lock<Cache>; CACHES] =
    [const { Lock::new(Cache { lists: [List { first: ptr::null_mut(), count: 0 }; SIZES + 1], used: 0 }) };
        CACHES];

/// How many blocks move between a cache and the layer below at once. A cache holds
/// at most twice as many.
const fn batch(index: usize) -> usize {
    match BLOCKS[index] {
        ..=128 => 64,
        PAGE => 16,
        size if size > PAGE / 4 => 8,
        size => 2 * PAGE / size,
    }
}

/// The cache of the current thread. The host's thread has none, but uses one too.
#[inline(always)]
fn cache() -> &'static Lock<Cache> {
    let thread = ptr::from_ref(thread::current()) as usize;
    &CACHE[thread / size_of::<Thread>() % CACHES]
}

impl List {
    fn push(&mut self, block: *mut Free) {
        unsafe { (*block).next = self.first };
        self.first = block;
        self.count += 1;
    }

    fn pop(&mut self) -> Option<*mut Free> {
        let block = self.first;
        self.first = unsafe { block.as_ref()? }.next;
        self.count -= 1;
        Some(block)
    }

    /// Gets blocks from the layer below. There may be fewer than usual, or none.
    #[cold]
    #[inline(never)]
    fn fill(&mut self, index: usize) {
        let wanted = batch(index);
        if index == SINGLE_PAGE {
            let mut runs = [(0, 0); batch(SINGLE_PAGE)];
            let mut missing = wanted;
            let mut pages = PAGES.lock();
            for run in &mut runs {
                *run = if missing > 0 { pages.take_some(missing).unwrap_or_default() } else { (0, 0) };
                missing -= run.1;
            }
            drop(pages);
            // The first use of a page can take a while, so this is not done with the
            // lock held.
            for (page, count) in runs.into_iter().rev().filter(|run| run.1 > 0) {
                let start = Taken { page, count }.begin(false);
                (0..count).rev().for_each(|page| self.push(unsafe { start.add(page * PAGE) }.cast()));
            }
            return;
        }
        let mut slabs = SLABS[index].lock();
        while self.count < wanted {
            match slabs.take(index) {
                Some(block) => self.push(block),
                None => return,
            }
        }
    }

    #[cold]
    #[inline(never)]
    fn empty(&mut self, index: usize, down_to: usize) {
        if index == SINGLE_PAGE {
            let mut pages = PAGES.lock();
            while self.count > down_to
                && let Some(block) = self.pop()
            {
                pages.give_back(block as usize / PAGE, 1);
            }
            return;
        }
        let mut slabs = SLABS[index].lock();
        while self.count > down_to
            && let Some(block) = self.pop()
        {
            slabs.give_back(index, block);
        }
    }
}

/// Gives back everything that the caches hold.
fn empty_caches() {
    for cache in &CACHE {
        let mut cache = cache.lock();
        for (index, list) in cache.lists.iter_mut().enumerate() {
            list.empty(index, 0);
        }
    }
}

// --- For the rest of the kernel ---------------------------------------------------

/// With the feature `checks`, memory that nobody may read yet, or any more, is
/// filled with these.
const CHECKS: bool = cfg!(feature = "checks");
const NOT_WRITTEN: u8 = 0xaa;
const GIVEN_BACK: u8 = 0xdd;

/// Returns a block with undefined contents.
#[inline]
pub fn allocate(size: usize) -> Result<*mut u8> {
    if size > PAGE {
        return allocate_pages(size, PAGE, false);
    }
    let index = index_for(size);
    let mut cache = cache().lock();
    let block = match cache.lists[index].pop() {
        Some(block) => block,
        None => {
            cache.lists[index].fill(index);
            match cache.lists[index].pop() {
                Some(block) => block,
                None => {
                    drop(cache);
                    return allocate_the_last(index);
                }
            }
        }
    };
    cache.used = cache.used.wrapping_add(BLOCKS[index]);
    drop(cache);
    if CHECKS {
        unsafe { block.cast::<u8>().write_bytes(NOT_WRITTEN, BLOCKS[index]) };
    }
    Ok(block.cast())
}

/// There is no more memory, except for what is in other caches.
#[cold]
#[inline(never)]
fn allocate_the_last(index: usize) -> Result<*mut u8> {
    empty_caches();
    let mut cache = cache().lock();
    cache.lists[index].fill(index);
    let block = cache.lists[index].pop().ok_or_else(out_of_memory)?;
    cache.used = cache.used.wrapping_add(BLOCKS[index]);
    Ok(block.cast())
}

fn out_of_memory() -> Error {
    FAILURES.fetch_add(1, Relaxed);
    Error(ENOMEM)
}

#[inline(never)]
fn allocate_pages(size: usize, align: usize, zeroed: bool) -> Result<*mut u8> {
    let count = size.div_ceil(PAGE);
    let taken = take_pages(count, align / PAGE).or_else(|| {
        empty_caches();
        take_pages(count, align / PAGE)
    });
    let block = taken.ok_or_else(out_of_memory)?.begin(zeroed);
    PAGES.lock().large += count;
    if CHECKS && !zeroed {
        unsafe { block.write_bytes(NOT_WRITTEN, count * PAGE) };
    }
    Ok(block)
}

pub fn allocate_zeroed(size: usize) -> Result<*mut u8> {
    if size > PAGE {
        return allocate_pages(size, PAGE, true);
    }
    let block = allocate(size)?;
    unsafe { block.write_bytes(0, size) };
    Ok(block)
}

/// Gives back a block. `size` is the size it was allocated with.
#[inline]
pub fn release(block: *mut u8, size: usize) {
    if size > PAGE {
        return release_pages(block, size);
    }
    let index = index_for(size);
    if CHECKS {
        unsafe { block.write_bytes(GIVEN_BACK, BLOCKS[index]) };
    }
    let mut cache = cache().lock();
    cache.used = cache.used.wrapping_sub(BLOCKS[index]);
    let list = &mut cache.lists[index];
    list.push(block.cast());
    if list.count > 2 * batch(index) {
        list.empty(index, batch(index));
    }
}

#[inline(never)]
fn release_pages(block: *mut u8, size: usize) {
    let page = block as usize / PAGE;
    let count = size.div_ceil(PAGE);
    if CHECKS {
        unsafe { block.write_bytes(GIVEN_BACK, count * PAGE) };
    }
    let mut pages = PAGES.lock();
    pages.large -= count;
    pages.give_back(page, count);
}

/// The size to use for a block that begins at a multiple of `align`.
#[inline(always)]
fn size_for(size: usize, align: usize) -> usize {
    match align {
        ..=ALIGNMENT => size,
        // These begin at a multiple of their size.
        ..=PAGE if size <= PAGE => size.max(align).next_power_of_two(),
        ..=PAGE => size,
        // This makes sure that it does not come from a cache.
        _ => size.max(PAGE + 1),
    }
}

/// How much room a block of this size really has.
fn room(size: usize) -> usize {
    if size > PAGE { size.next_multiple_of(PAGE) } else { BLOCKS[index_for(size)] }
}

/// Lets the kernel use `Box`, `Vec` and other people's crates. If there is no more
/// memory, those panic, which stops the machine. So where a program decides how
/// large something gets, use `try_reserve` or `allocate`.
struct Global;

#[global_allocator]
static GLOBAL: Global = Global;

unsafe impl GlobalAlloc for Global {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let size = size_for(layout.size(), layout.align());
        let block =
            if size > PAGE { allocate_pages(size, layout.align().max(PAGE), false) } else { allocate(size) };
        block.unwrap_or(ptr::null_mut())
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let size = size_for(layout.size(), layout.align());
        let block = if size > PAGE {
            allocate_pages(size, layout.align().max(PAGE), true)
        } else {
            allocate_zeroed(size)
        };
        block.unwrap_or(ptr::null_mut())
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        release(block, size_for(layout.size(), layout.align()));
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let old = room(size_for(layout.size(), layout.align()));
        let new = room(size_for(size, layout.align()));
        if new == old {
            return block;
        }
        if new < old && new > PAGE {
            release_pages(unsafe { block.add(new) }, old - new);
            return block;
        }
        unsafe {
            let moved = self.alloc(Layout::from_size_align_unchecked(size, layout.align()));
            if !moved.is_null() {
                moved.copy_from_nonoverlapping(block, layout.size().min(size));
                self.dealloc(block, layout);
            }
            moved
        }
    }
}

/// A block that is used for a moment, and goes away by itself. What is in it at first is
/// left from somebody else, so only pass on what was written to it.
pub struct Buffer {
    block: *mut u8,
    size: usize,
}

impl Buffer {
    pub fn new(size: usize) -> Result<Self> {
        let block = if size == 0 { ptr::dangling_mut() } else { allocate(size)? };
        Ok(Self { block, size })
    }
}

impl Deref for Buffer {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        unsafe { core::slice::from_raw_parts(self.block, self.size) }
    }
}

impl DerefMut for Buffer {
    fn deref_mut(&mut self) -> &mut [u8] {
        unsafe { core::slice::from_raw_parts_mut(self.block, self.size) }
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        if self.size > 0 {
            release(self.block, self.size);
        }
    }
}

/// How the memory is used. All numbers are bytes, except for the last one.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct Statistics {
    /// The heap is this large. It never gets smaller.
    pub size: usize,
    /// In blocks that somebody has. Each counts with all of its room.
    pub used: usize,
    /// The most that was ever in use, including what the caches hold and what is
    /// left over in slabs.
    pub peak: usize,
    /// In pages that nobody uses at all.
    pub free: usize,
    /// How often there was not enough memory.
    pub failures: usize,
}

/// While other threads use the heap, the numbers may not fit together exactly.
pub fn statistics() -> Statistics {
    let small = CACHE.iter().fold(0, |sum: usize, cache| sum.wrapping_add(cache.lock().used));
    let pages = PAGES.lock();
    let size = (pages.end - pages.start) * PAGE;
    Statistics {
        size,
        used: small.wrapping_add(pages.large * PAGE),
        peak: pages.most_used * PAGE,
        free: pages.free * PAGE,
        failures: FAILURES.load(Relaxed) as usize,
    }
}

pub fn used() -> usize {
    statistics().used
}

pub fn is_locked() -> bool {
    PAGES.is_held() || CACHE.iter().any(Lock::is_held) || SLABS.iter().any(Lock::is_held)
}
