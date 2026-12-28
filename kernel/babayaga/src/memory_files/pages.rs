//! The pages of one file, as a tree. Each table in it has room for 64 pages, or for
//! 64 tables below it. The tree is only as high as the last page needs, and holes
//! take up no memory.

use crate::{Error, Result, abi::EFBIG, heap};
use core::ops::Range;
use core::ptr;

pub const PAGE: usize = 4096;

const BITS: u32 = 6;
const SLOTS: usize = 1 << BITS;
const TABLE: usize = size_of::<[*mut u8; SLOTS]>();
/// A page that `fallocate` has added, and that nobody has written to, has this bit in its
/// address. It takes up space, but whoever looks for data finds a hole.
const UNWRITTEN: usize = 1;

#[repr(C)]
pub struct Pages {
    /// Null, or a table of the highest level. If the height is 0, the page with the
    /// number 0.
    top: *mut u8,
    height: u32,
    count: u32,
}

unsafe impl Send for Pages {}

/// A table and its slots.
fn slot(table: *mut u8, index: usize) -> *mut *mut u8 {
    unsafe { table.cast::<*mut u8>().add(index) }
}

fn has_data(page: *mut u8) -> bool {
    !page.is_null() && page.addr() & UNWRITTEN == 0
}

fn without_mark(page: *mut u8) -> *mut u8 {
    page.map_addr(|address| address & !UNWRITTEN)
}

/// Which slot of a table leads to a page. The tables with pages in them have level 1.
fn index_in(page: u64, level: u32) -> usize {
    (page >> (BITS * (level - 1))) as usize % SLOTS
}

/// How many pages are below one table of this level.
fn span(level: u32) -> u64 {
    1u64.checked_shl(BITS * level).unwrap_or(u64::MAX)
}

impl Pages {
    pub const NONE: Self = Self { top: ptr::null_mut(), height: 0, count: 0 };

    pub fn count(&self) -> u32 {
        self.count
    }

    /// Where the tree has the address of a page. `None` if a table on the way is missing.
    #[inline(always)]
    fn place_of(&self, page: u64) -> Option<*mut *mut u8> {
        if page >= span(self.height) {
            return None;
        }
        let mut place = (&raw const self.top).cast_mut();
        for level in (1..=self.height).rev() {
            let table = unsafe { *place };
            if table.is_null() {
                return None;
            }
            place = slot(table, index_in(page, level));
        }
        Some(place)
    }

    #[inline(always)]
    pub fn get(&self, page: u64) -> Option<*mut u8> {
        let found = unsafe { *self.place_of(page)? };
        if found.is_null() { None } else { Some(without_mark(found)) }
    }

    /// Like `place_of`, but adds the tables that are missing.
    fn make_place(&mut self, page: u64) -> Result<*mut *mut u8> {
        while page >= span(self.height) {
            if BITS * self.height >= 60 {
                return Err(Error(EFBIG));
            }
            if !self.top.is_null() {
                let table = heap::allocate_zeroed(TABLE)?;
                unsafe { *slot(table, 0) = self.top };
                self.top = table;
            }
            self.height += 1;
        }
        let mut place = &raw mut self.top;
        for level in (1..=self.height).rev() {
            unsafe {
                if (*place).is_null() {
                    *place = heap::allocate_zeroed(TABLE)?;
                }
                place = slot(*place, index_in(page, level));
            }
        }
        Ok(place)
    }

    /// Adds a page of zeros if there is none yet, and if `take` allows it.
    pub fn reserve(&mut self, page: u64, take: impl FnOnce() -> Result<()>) -> Result<()> {
        if self.get(page).is_some() {
            return Ok(());
        }
        let place = self.make_place(page)?;
        let new = heap::allocate_zeroed(PAGE)?;
        take().inspect_err(|_| heap::release(new, PAGE))?;
        unsafe { *place = new.map_addr(|address| address | UNWRITTEN) };
        self.count += 1;
        Ok(())
    }

    /// Returns a page to write to, and whether it is new. If it is not there yet, `take`
    /// has to allow it first. A new page contains zeros, unless the caller is going to
    /// overwrite all of it.
    pub fn get_or_add(
        &mut self,
        page: u64,
        is_overwritten: bool,
        take: impl FnOnce() -> Result<()>,
    ) -> Result<(*mut u8, bool)> {
        if let Some(place) = self.place_of(page)
            && let found = unsafe { *place }
            && !found.is_null()
        {
            let found = without_mark(found);
            unsafe { *place = found };
            return Ok((found, false));
        }
        let place = self.make_place(page)?;
        let new = if is_overwritten { heap::allocate(PAGE) } else { heap::allocate_zeroed(PAGE) }?;
        take().inspect_err(|_| heap::release(new, PAGE))?;
        unsafe { *place = new };
        self.count += 1;
        Ok((new, true))
    }

    /// Frees all pages from this one on. Returns how many there were.
    pub fn release_from(&mut self, page: u64) -> u32 {
        self.release(page..u64::MAX)
    }

    /// Frees some pages. Returns how many there were.
    pub fn release(&mut self, pages: Range<u64>) -> u32 {
        let before = self.count;
        // `release_below` relies on this: at least one of the pages is in the tree.
        if pages.start < pages.end.min(span(self.height)) && !self.top.is_null() {
            let mut freed = 0;
            if release_below(self.top, self.height, 0, &pages, &mut freed) {
                self.top = ptr::null_mut();
                self.height = 0;
            }
            self.count -= freed;
        }
        before - self.count
    }

    /// Fills a part of the file with zeros, where there are pages. Positions are in
    /// bytes, and all of them have to be in the same page.
    pub fn clear(&mut self, start: u64, end: u64) {
        if start < end
            && let Some(page) = self.get(start / PAGE as u64)
        {
            let offset = (start % PAGE as u64) as usize;
            unsafe { page.add(offset).write_bytes(0, (end - start) as usize) };
        }
    }

    /// The next page from this one on that has data, or that has none. `None` means that
    /// there is none before the end of the tree.
    pub fn find(&self, page: u64, wants_data: bool) -> Option<u64> {
        if page >= span(self.height) || self.top.is_null() {
            return if wants_data { None } else { Some(page) };
        }
        let found = find_below(self.top, self.height, 0, page, wants_data);
        if found.is_none() && !wants_data { Some(span(self.height)) } else { found }
    }

    /// How many of these pages there are.
    pub fn count_in(&self, pages: Range<u64>) -> u64 {
        if self.top.is_null() { 0 } else { count_below(self.top, self.height, 0, &pages) }
    }
}

/// Frees pages below a table, or the page itself on level 0. `first` is the number of
/// the first page there. Returns whether nothing is left, so that the caller has to
/// forget the table, which was freed too.
fn release_below(at: *mut u8, level: u32, first: u64, pages: &Range<u64>, freed: &mut u32) -> bool {
    if level == 0 {
        heap::release(without_mark(at), PAGE);
        *freed += 1;
        return true;
    }
    let step = span(level - 1);
    let mut is_empty = true;
    for index in 0..SLOTS {
        let slot = slot(at, index);
        let below = unsafe { *slot };
        if below.is_null() {
            continue;
        }
        let start = first + index as u64 * step;
        let is_affected = start < pages.end && start + step > pages.start;
        if is_affected && release_below(below, level - 1, start, pages, freed) {
            unsafe { *slot = ptr::null_mut() };
        } else {
            is_empty = false;
        }
    }
    if is_empty {
        heap::release(at, TABLE);
    }
    is_empty
}

/// How many pages there are below a table, or whether the page itself on level 0 is one of
/// those that are meant.
fn count_below(at: *mut u8, level: u32, first: u64, pages: &Range<u64>) -> u64 {
    let end = first.saturating_add(span(level));
    if at.is_null() || end <= pages.start || first >= pages.end {
        return 0;
    }
    if level == 0 {
        return 1;
    }
    let step = span(level - 1);
    let below = |index| unsafe { *slot(at, index) };
    (0..SLOTS).map(|index| count_below(below(index), level - 1, first + index as u64 * step, pages)).sum()
}

fn find_below(at: *mut u8, level: u32, first: u64, page: u64, wants_data: bool) -> Option<u64> {
    if level == 0 {
        return (has_data(at) == wants_data).then_some(first);
    }
    let step = span(level - 1);
    let from = (page.saturating_sub(first) / step) as usize;
    for index in from..SLOTS {
        let start = first + index as u64 * step;
        let below = unsafe { *slot(at, index) };
        if below.is_null() {
            if !wants_data {
                return Some(start.max(page));
            }
        } else if let Some(found) = find_below(below, level - 1, start, page, wants_data) {
            return Some(found);
        }
    }
    None
}
