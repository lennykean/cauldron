//! Memory above 4 GB, at addresses that the program has chosen itself.
//!
//! Some programs end if they do not get such an address:
//!
//! - Java wants 1 GB at a multiple of 4 GB for its classes, so that it can put a pointer together
//!   from two halves. It opens this from the bottom, and nearly never more than 100 MB.
//! - tcmalloc, which MongoDB has, writes into the upper bits what an address is for. For each of its
//!   uses, it takes 1 GB at a random multiple of 1 GB, and opens it from the top.
//!
//! The process only has a memory of 4 GB. So a far address has a place there, and each 64 MB of
//! addresses their own distance to it, see [`guest::SLOTS_OF_FAR`].
//!
//! **A reservation needs no memory,** and can be as large as it wants. Only when the program opens some of
//! it, this part gets a place, with room around it ([`Memory::choose_window`]). That is a window: addresses
//! and places that belong together, one after the other. What is real of it is in the table of mappings,
//! as [`Kind::Far`]. Later, it grows as long as nothing else is in the way. After that, opening more is an
//! ENOMEM. What the program opens elsewhere in the same reservation gets a window of its own.
//!
//! Two windows cannot touch: whoever reads across the end of the first one would be in the wrong place.
//! So the slots next to one have its distance too, see [`with_neighbors`].
//!
//! **Large reservations are refused at first**, because many programs have another way: Java tries
//! up to 13 far addresses for its heap, and then takes any address. That is better, because the
//! kernel and the translated code are faster with the first 4 GB. Whoever insists ([`TRIES`]) gets
//! it: for its classes, Java tries at least 30, and tcmalloc 1,000.
//!
//! **A large reservation that fits nowhere else** gets a far address of our choice, if the process has some
//! already ([`Memory::reserve_far`]). So do glibc's heaps when there are few places of 64 MB left. They
//! can only begin at multiples of 64 MB, and most of them stay small: 40 of them would leave no 64 MB
//! in one piece for anybody, although there are 2 GB between them. A far heap begins at such a
//! multiple as well, but its place can be anywhere.
//!
//! **What is lost:** a wrong far address can reach something else in the process if it is in the same
//! 64 MB as a piece, or next to them, once the code is translated. All others are errors. Code cannot run
//! at far addresses, and shared memory cannot be there, unless it is mapped twice (`views.rs`). Those
//! addresses have entries in the table too, because its lower half is the place.
//!
//! **When there are no other addresses,** memory behind the shared window (`beyond.rs`) is one more piece here.
//! All of that has one distance ([`Far::open_behind`]). Its places are only for what `mmap` finds there, and
//! each part is free again when the program gives it back.

use crate::beyond::check_code;
use crate::kernel::errno::*;
use crate::kernel::{Error, Result};
use crate::layout::{BEHIND_END, END};
use crate::mappings::*;
use crate::memory::{Memory, Request, USED, begin_mode};
use crate::reservations::{SMALLEST_HEAP, start_of_heap};
use core::ops::Range;
use core::sync::atomic::{AtomicU64, Ordering::Relaxed};
use guest::{DISTANCE_BEHIND, LOWEST, SLOT_SIZE, SLOTS_OF_FAR, TABLE_SIZE, memory, memory_mode};

/// From here on, a program has to insist.
pub const LARGE: u64 = 256 << 20;

/// No program that we know reserves more than this at once for code, which cannot run at far addresses.
pub const LARGEST_FOR_CODE: u64 = 512 << 20;

/// So often in a row it has to ask for the same size.
const TRIES: u32 = 16;

/// The room for what a program opens first, and what comes in addition when that is full. With few
/// addresses left, it is less.
const WINDOW: u32 = 256 << 20;
const GROWTH: u32 = 64 << 20;

/// The same for heaps of glibc, because most of them stay small.
const WINDOW_OF_HEAP: u32 = 4 << 20;

/// What is smaller finds room between two heaps. If it does not, there is none left, and a program
/// should hear that: it can give back other things then.
const NOT_IN_GAPS: u64 = 32 << 20;

/// Places are chosen in these steps.
const STEP: u32 = 0x1_0000;

/// So many pieces can be there at the same time.
const MOST: usize = 256;

const HALF: u64 = 1 << 32;

/// So many windows can be there at the same time.
const MOST_WINDOWS: usize = 512;

/// How far the addresses of each window are from its places. A mapping remembers the number of its window.
/// 0 is for one that nobody uses.
static WINDOWS: [AtomicU64; MOST_WINDOWS] = [const { AtomicU64::new(0) }; MOST_WINDOWS];

/// The far address of a place, if it belongs to this window.
pub fn address_of(place: u32, window: u16) -> u64 {
    WINDOWS[window as usize].load(Relaxed).wrapping_add(place as u64)
}

/// The number of the window that has these addresses, if there is one.
fn window_with(address: u64, place: u32) -> Option<u16> {
    let number = WINDOWS.iter().position(|start| {
        let start = start.load(Relaxed);
        start != 0 && start.wrapping_add(place as u64) == address
    });
    number.map(|number| number as u16)
}

/// What the program has reserved or mapped.
pub struct Far {
    pieces: [Piece; MOST],
    count: usize,
    /// The size of the last large piece that the program did not get, and how often.
    refused: (u64, u32),
    /// From the lowest to the highest of the addresses that we have chosen for pieces. Some may be free again.
    chosen: Range<u64>,
    /// The piece for the memory behind the shared window, or nothing.
    behind: Range<u64>,
    /// The number of its window.
    window_behind: u16,
}

#[derive(Clone, Copy)]
struct Piece {
    start: u64,
    end: u64,
    /// Is this a heap of glibc?
    is_heap: bool,
    /// What the program may do with the parts that are not real yet: nothing, or read zeros there.
    protection: u8,
    /// The distance of the last window in it. Others get the same one if they can.
    distance: Option<u32>,
}

/// The numbers of the slots that a range touches.
fn blocks(range: &Range<u64>) -> Range<u64> {
    range.start / SLOT_SIZE..range.end.div_ceil(SLOT_SIZE)
}

/// The same with one more at both ends. They have the same distance as the piece: translated code
/// looks for the distance with the first part of `[x0, #-16]`, and `x0` may be right behind the piece.
fn with_neighbors(range: &Range<u64>) -> Range<u64> {
    let blocks = blocks(range);
    blocks.start.saturating_sub(1)..blocks.end + 1
}

/// The slots that a piece can have. The first ones are for everything below 4 GB, and the last one leads nowhere.
/// A piece may be next to neither, because it sets its neighbors too.
const USABLE: Range<u64> = HALF / SLOT_SIZE + 1..SLOTS_OF_FAR as u64 - 2;

/// The upper halves of the addresses that we choose ourselves, the last one first. There the others are on Linux.
fn upper_halves() -> impl Iterator<Item = u64> {
    (1..USABLE.end * SLOT_SIZE / HALF).rev()
}

/// Sets the distance for some slots, or lets them lead nowhere.
fn set_distances(slots: Range<u64>, distance: Option<u32>) {
    for slot in slots {
        let address = slot * SLOT_SIZE;
        match distance {
            Some(distance) => memory::set_distance(address, distance),
            None => memory::forget_distance(address),
        }
        let at = memory::entry_at(address);
        USED.mark(at..at + size_of::<u32>() as u32);
    }
}

/// Calls `each` for all slots in a range that have a distance. A range can have a million of them, but nobody has
/// ever written to most pages of the table.
fn each_set(slots: Range<u64>, mut each: impl FnMut(u64, u32)) {
    const IN_PAGE: u64 = PAGE as u64 / size_of::<u32>() as u64;
    let mut at = slots.start;
    while at < slots.end {
        let end = slots.end.min((at / IN_PAGE + 1) * IN_PAGE);
        let first = memory::entry_at(at * SLOT_SIZE);
        if !USED.is_unmarked(first..first + size_of::<u32>() as u32) {
            for slot in at..end {
                if let Some(distance) = memory::distance(slot * SLOT_SIZE) {
                    each(slot, distance);
                }
            }
        }
        at = end;
    }
}

/// The distance that all of these slots have, as far as they have one. An error if there are two.
fn common_distance(slots: Range<u64>) -> Result<Option<u32>> {
    let (mut first, mut is_same) = (None, true);
    each_set(slots, |_, distance| is_same &= *first.get_or_insert(distance) == distance);
    if is_same { Ok(first) } else { Err(Error(ENOMEM)) }
}

/// Lets a range have this distance, with its neighbors, unless one of them has another one already.
fn claim(range: &Range<u64>, distance: u32) -> Result<()> {
    let slots = with_neighbors(range);
    if common_distance(slots.clone())?.is_some_and(|other| other != distance) {
        return Err(Error(ENOMEM));
    }
    set_distances(slots, Some(distance));
    Ok(())
}

/// The same range in whole slots, with its neighbors.
fn with_slots(range: &Range<u64>) -> Range<u64> {
    let slots = with_neighbors(range);
    slots.start * SLOT_SIZE..slots.end * SLOT_SIZE
}

/// Do these ranges or their neighbors have a slot in common?
fn belong_together(one: &Range<u64>, other: &Range<u64>) -> bool {
    !overlap(&with_neighbors(one), &with_neighbors(other)).is_empty()
}

fn overlap(one: &Range<u64>, other: &Range<u64>) -> Range<u64> {
    one.start.max(other.start)..one.end.min(other.end)
}

impl Piece {
    fn range(&self) -> Range<u64> {
        self.start..self.end
    }

    fn has(&self, range: &Range<u64>) -> bool {
        self.start <= range.start && range.end <= self.end
    }
}

impl Far {
    pub const fn new() -> Far {
        Far {
            pieces: [Piece { start: 0, end: 0, is_heap: false, protection: 0, distance: None };
                MOST],
            count: 0,
            refused: (0, 0),
            chosen: u64::MAX..0,
            behind: 0..0,
            window_behind: 0,
        }
    }

    /// Adds the piece for the memory from `first` on, which is behind the shared window. `window` is a number that
    /// nobody uses.
    pub fn open_behind(&mut self, first: u32, window: u16) -> Result<()> {
        for upper in upper_halves() {
            let address = |place: u32| upper * HALF + (place - DISTANCE_BEHIND) as u64;
            let range = address(first)..address(BEHIND_END);
            if self.is_apart(&range) {
                self.add(range.clone(), false, 0)?;
                set_distances(with_neighbors(&range), Some(DISTANCE_BEHIND));
                WINDOWS[window as usize].store(range.start - first as u64, Relaxed);
                self.window_behind = window;
                self.behind = range;
                return Ok(());
            }
        }
        Err(Error(ENOMEM))
    }

    /// Finds addresses for a piece that can be anywhere, from a multiple of 4 GB on.
    fn find_free(&self, length: u64, is_free: impl Fn(&Range<u64>) -> bool) -> Option<u64> {
        let mut start = (USABLE.end * SLOT_SIZE).checked_sub(length)? / HALF * HALF;
        while start >= HALF {
            let range = start..start + length;
            // No other piece has its upper half, so that programs can take the lower one for a distance.
            let is_near = |piece: &&Piece| {
                belong_together(&piece.range(), &range) || piece.start / HALF == start / HALF
            };
            match self.all().iter().find(is_near) {
                Some(piece) => {
                    let below = piece.start.min(start).checked_sub(length)?;
                    start = below.min(start - 1) / HALF * HALF;
                }
                None if is_free(&range) => return Some(start),
                None => start -= HALF,
            }
        }
        None
    }

    fn is_apart(&self, range: &Range<u64>) -> bool {
        !self.all().iter().any(|piece| belong_together(&piece.range(), range))
    }

    /// The number of the window for the memory behind the shared window, if the process has some.
    pub fn window_behind(&self) -> Option<u16> {
        (!self.behind.is_empty()).then_some(self.window_behind)
    }

    fn is_behind(&self, range: &Range<u64>) -> bool {
        !overlap(range, &self.behind).is_empty()
    }

    fn all(&self) -> &[Piece] {
        &self.pieces[..self.count]
    }

    /// The parts of a range that belong to one piece each, and are not empty.
    fn parts(&self, range: Range<u64>) -> impl Iterator<Item = Range<u64>> {
        let parts = self.all().iter().map(move |piece| overlap(&piece.range(), &range));
        parts.filter(|part| !part.is_empty())
    }

    /// The piece that has all of these addresses.
    fn around(&self, range: &Range<u64>) -> Option<Range<u64>> {
        self.all().iter().find(|piece| piece.has(range)).map(Piece::range)
    }

    /// From now on, nobody may read what is not real of a range.
    fn forbid_reading(&mut self, range: &Range<u64>) -> Result<()> {
        let is_open =
            |piece: &Piece| piece.protection != 0 && !overlap(&piece.range(), range).is_empty();
        while let Some(index) = self.all().iter().position(is_open) {
            let piece = self.pieces[index];
            let part = overlap(&piece.range(), range);
            // The rests become pieces of their own.
            for rest in [piece.start..part.start, part.end..piece.end] {
                if !rest.is_empty() {
                    self.add(rest, piece.is_heap, piece.protection)?;
                }
            }
            self.pieces[index] = Piece { start: part.start, end: part.end, protection: 0, ..piece };
        }
        Ok(())
    }

    /// The distance of the last window in the piece that has all of these addresses.
    fn last_distance(&mut self, range: &Range<u64>) -> Option<&mut Option<u32>> {
        let pieces = &mut self.pieces[..self.count];
        pieces.iter_mut().find(|piece| piece.has(range)).map(|piece| &mut piece.distance)
    }

    /// The pieces near a range that a program can read, but that have no places everywhere. They are so small
    /// that they can get some.
    fn small_ones_to_read(&self, near: &Range<u64>) -> Option<Range<u64>> {
        const SMALL: u64 = 32 << 20;
        let is_small = |piece: &&Piece| {
            let is_near = piece.start <= near.end && near.start <= piece.end;
            is_near && piece.protection != 0 && piece.end - piece.start <= SMALL
        };
        self.all().iter().find(is_small).map(Piece::range)
    }

    /// May the program read this, although it is not real?
    fn can_read(&self, address: u64) -> bool {
        self.all().iter().any(|piece| piece.has(&(address..address + 1)) && piece.protection != 0)
    }

    fn is_heap(&self, piece: &Range<u64>) -> bool {
        self.all().iter().any(|other| other.is_heap && other.range() == *piece)
    }

    /// Can a program have these addresses?
    fn can_have(&self, range: &Range<u64>) -> bool {
        let slots = blocks(range);
        let is_near_behind = !self.behind.is_empty() && belong_together(range, &self.behind);
        let is_usable = USABLE.start <= slots.start && slots.end <= USABLE.end;
        is_usable && !is_near_behind
    }

    /// Two pieces can be next to each other, and even in the same slot.
    fn add(&mut self, range: Range<u64>, is_heap: bool, protection: u8) -> Result<()> {
        // A cut can need one more.
        if self.count + 1 >= MOST {
            return Err(Error(ENOMEM));
        }
        self.pieces[self.count] =
            Piece { start: range.start, end: range.end, is_heap, protection, distance: None };
        self.count += 1;
        Ok(())
    }

    /// Removes a range from all pieces. Distances that nobody needs any more are free again.
    fn cut(&mut self, range: &Range<u64>) -> Result<()> {
        let mut index = 0;
        while index < self.count {
            let piece = self.pieces[index];
            // What is free behind the shared window can still be used for something else.
            if overlap(&piece.range(), range).is_empty() || piece.range() == self.behind {
                index += 1;
                continue;
            }
            let rests = [piece.start..range.start, range.end..piece.end];
            let mut rests = rests.into_iter().filter(|rest| !rest.is_empty());
            match rests.next() {
                None => {
                    self.count -= 1;
                    self.pieces[index] = self.pieces[self.count];
                }
                Some(rest) => {
                    self.pieces[index] = Piece { start: rest.start, end: rest.end, ..piece };
                    index += 1;
                    if let Some(rest) = rests.next() {
                        self.add(rest, piece.is_heap, piece.protection)?;
                    }
                }
            }
            self.forget(&overlap(&piece.range(), range));
        }
        Ok(())
    }

    /// Lets addresses that no piece has any more lead nowhere, except for the neighbors of others.
    fn forget(&self, range: &Range<u64>) {
        each_set(with_neighbors(range), |slot, _| {
            let is_used = |piece: &Piece| with_neighbors(&piece.range()).contains(&slot);
            if !self.all().iter().any(is_used) {
                set_distances(slot..slot + 1, None);
            }
        });
    }

    /// Has the program asked for so much again and again?
    pub fn insists_on(&mut self, length: u64) -> bool {
        let (last, tries) = self.refused;
        self.refused = (length, if last == length { tries + 1 } else { 1 });
        self.refused.1 > TRIES
    }
}

fn is_ours(mapping: &Mapping, window: u16) -> bool {
    mapping.kind == Kind::Far && mapping.uses == window
}

/// The addresses of a call, in whole pages.
fn range_of(address: u64, length: u64) -> Result<Range<u64>> {
    let length = length.checked_next_multiple_of(PAGE as u64);
    let end = length.and_then(|length| address.checked_add(length)).ok_or(Error(ENOMEM))?;
    if address % PAGE as u64 != 0 { Err(Error(EINVAL)) } else { Ok(address..end) }
}

/// Is a call about far addresses?
pub fn has(address: u64) -> bool {
    memory::has_far() && guest::is_far(address) && !crate::views::is_name(address)
}

/// A part of a window that is in the table of mappings.
struct Real {
    places: Range<u32>,
    window: u16,
    /// The first address behind it.
    end: u64,
}

fn clamp(length: u64) -> u32 {
    length.min(u32::MAX as u64) as u32
}

impl Memory {
    /// Can shared memory have another name at these addresses? Not next to a piece.
    pub fn can_be_names(&self, range: &Range<u64>) -> bool {
        self.far.is_apart(range)
    }

    /// After names in a range have come or gone: lets their addresses, and those next to them, lead to the places
    /// that they are names of. Without a table, translated code knows that from the addresses.
    pub fn note_names(&self, range: &Range<u64>) {
        if !memory::has_far() {
            return;
        }
        for slot in with_neighbors(range) {
            let around = slot.saturating_sub(1) * SLOT_SIZE..(slot + 2) * SLOT_SIZE;
            let is_used = !self.views.is_free(around);
            set_distances(slot..slot + 1, is_used.then_some(0));
        }
    }

    /// `mmap` with a far address. `None` if the program can have any other one.
    pub fn map_far(&mut self, request: &Request) -> Result<Option<u64>> {
        // Without `MAP_FIXED`, it is only a wish. But whoever does not get it can give back
        // everything else and try again until there is nothing left to try: Java does that up to
        // version 17. And JavaScriptCore needs its heap behind the multiple of 32 GB that it has found: it has
        // reserved those addresses before, and given them back. All others are happy with something else. V8
        // wishes for random addresses, also for its code, and says only later that a reservation is for that.
        if !request.is_fixed() {
            let is_large = request.is_reservation() && request.length >= LARGE;
            let result = if is_large || self.far.chosen.contains(&request.address) {
                self.map_far_here(request)
            } else {
                Err(Error(ENOMEM))
            };
            return Ok(result.ok());
        }
        self.map_far_here(request).map(Some)
    }

    fn map_far_here(&mut self, request: &Request) -> Result<u64> {
        if !request.is_private() {
            return Err(Error(ENOMEM));
        }
        check_code(request.protection)?;
        let range = range_of(request.address, request.length)?;
        let length = range.end - range.start;
        if length == 0 {
            return Err(Error(EINVAL));
        }
        let is_reservation = request.is_for_new_pages() && request.protection == 0;
        if !guest::is_far(range.end - 1) || !is_reservation && length > END as u64 {
            return Err(Error(ENOMEM));
        }
        let is_new = self.far.around(&range).is_none();
        if self.far.parts(range.clone()).next().is_some() && !request.replaces() {
            return Err(Error(EEXIST));
        }
        if is_new {
            let around = with_neighbors(&with_slots(&range));
            let is_near_name =
                !self.views.is_free(around.start * SLOT_SIZE..around.end * SLOT_SIZE);
            if is_near_name || !self.far.can_have(&range) {
                return Err(Error(if request.replaces() { ENOMEM } else { EEXIST }));
            }
            if length >= LARGE && !memory::has_far() && !self.far.insists_on(length) {
                return Err(Error(ENOMEM));
            }
            if !memory::has_far() {
                self.begin_far()?;
            }
            self.unmap_far(range.clone())?;
            self.far.add(range.clone(), false, 0)?;
        } else if self.far.is_behind(&range) {
            // Nobody else may get these places, also if they are only reserved.
            self.make_real(&range)?;
        }
        let result = if is_reservation {
            self.close_far(range.clone())
        } else {
            self.fill_far(range.clone(), request)
        };
        if let Err(error) = result {
            if is_new {
                self.unmap_far(range)?;
            }
            return Err(error);
        }
        Ok(request.address)
    }

    /// Lets the process have far addresses, and makes the table. Only a few pages of that are ever used.
    pub fn begin_far(&mut self) -> Result<()> {
        let table = match self.find_room(TABLE_SIZE, PAGE) {
            Some(table) => table,
            None => self.find_beyond(TABLE_SIZE)?,
        };
        self.take_for_emulator(table..table + TABLE_SIZE)?;
        memory::begin_far(table);
        USED.mark(0..PAGE);
        USED.mark(table..table + PAGE);
        for view in self.views.all() {
            self.note_names(&view.addresses());
        }
        begin_mode(memory_mode::FAR);
        Ok(())
    }

    /// A reservation that has found no room. It gets places when the program opens some of it.
    pub fn reserve_far(&mut self, request: &Request) -> Result<u64> {
        let length = range_of(0, request.length)?.end;
        // JavaScriptCore can read its 32 GB, and there are zeros.
        let is_only_read = request.is_for_new_pages() && request.protection == READ as u32;
        let is_right = request.is_reservation() || is_only_read && length > END as u64;
        let protection = if is_only_read { READ } else { 0 };
        if length < NOT_IN_GAPS || !is_right {
            return Err(Error(ENOMEM));
        }
        if let Ok(length) = u32::try_from(length) {
            self.check_limit(length, 0..0)?;
        }
        if !memory::has_far() {
            self.begin_far()?;
        }
        let has_no_names = |range: &Range<u64>| self.views.is_free(with_slots(range));
        let start = self.far.find_free(length, has_no_names).ok_or(Error(ENOMEM))?;
        let is_heap = self.is_smaller_heap(request);
        self.far.add(start..start + length, is_heap, protection)?;
        let chosen = &mut self.far.chosen;
        *chosen = chosen.start.min(start)..chosen.end.max(start + length);
        // glibc only goes on to another heap if it hears about it now, and not when it opens this one.
        if is_heap && let Err(error) = self.make_real(&(start..start + SMALLEST_HEAP as u64)) {
            self.unmap_far(start..start + length)?;
            return Err(error);
        }
        Ok(start)
    }

    /// Maps something in a piece that is there.
    fn fill_far(&mut self, range: Range<u64>, request: &Request) -> Result<()> {
        let (places, window) = self.make_real(&range)?;
        self.map_at_place(places, request, window)
    }

    fn map_at_place(&mut self, places: Range<u32>, request: &Request, window: u16) -> Result<()> {
        self.map(&request.at_place(places.start, places.end - places.start))?;
        let set = |mapping: &mut Mapping| {
            mapping.kind = Kind::Far;
            mapping.uses = window;
        };
        self.table.change(places, set).map_err(|_| Error(ENOMEM))
    }

    /// Empties a part of a piece, as a reservation. What is real stays real, for later.
    fn close_far(&mut self, range: Range<u64>) -> Result<()> {
        let mut from = range.start;
        while let Some(Real { places, window, end }) = self.next_real(from..range.end) {
            self.map_at_place(places, &Request::RESERVATION, window)?;
            from = end;
        }
        Ok(())
    }

    /// The first part of a range that is real.
    fn next_real(&self, range: Range<u64>) -> Option<Real> {
        let in_window = |number: usize| {
            let start = WINDOWS[number].load(Relaxed);
            if start == 0 {
                return None;
            }
            let place = |address: u64| address.saturating_sub(start).min(BEHIND_END as u64) as u32;
            let places = place(range.start)..place(range.end);
            let mut inside = self.table.within(places.clone()).iter();
            let mapping = inside.find(|mapping| is_ours(mapping, number as u16))?;
            let places = mapping.start.max(places.start)..mapping.end.min(places.end);
            let end = start + places.end as u64;
            (!places.is_empty()).then_some(Real { places, window: number as u16, end })
        };
        let first_address = |real: &Real| real.end - real.places.len() as u64;
        (0..MOST_WINDOWS).filter_map(in_window).min_by_key(first_address)
    }

    /// Makes sure that a part of a piece has places. Returns them, and the number of their window.
    fn make_real(&mut self, range: &Range<u64>) -> Result<(Range<u32>, u16)> {
        let piece = self.far.around(range).ok_or(Error(ENOMEM))?;
        let length = u32::try_from(range.end - range.start).map_err(|_| Error(ENOMEM))?;
        let distance = match common_distance(with_neighbors(range))? {
            Some(distance) => distance,
            None => self.choose_distance(&piece, range)?,
        };
        let start = (range.start as u32).wrapping_add(distance);
        let end = start.checked_add(length).ok_or(Error(ENOMEM))?;
        let places = start..end;
        // A window that is far down cannot grow below the first place, and one that is far up not into the shared window.
        // Any of them can have the distance of the memory behind that, so only the address says who may go there.
        let limit = if self.far.is_behind(range) { BEHIND_END } else { END };
        if start < LOWEST || end > limit {
            return Err(Error(ENOMEM));
        }
        claim(range, distance)?;
        let window = self.window_for(range.start, start)?;
        if self.has_real(&places, window) {
            return Ok((places, window));
        }
        if self.far.is_behind(range) {
            self.reserve_places(places.clone(), window)?;
            return Ok((places, window));
        }
        // More than this at once, so that nobody else takes the places right behind it.
        let growth = if self.far.is_heap(&piece) { WINDOW_OF_HEAP } else { GROWTH };
        let below = growth.min(start - LOWEST).min(clamp(range.start - piece.start));
        let above = growth.min(END - end).min(clamp(piece.end - range.end));
        if claim(&(range.start - below as u64..range.start), distance).is_ok() {
            let _ = self.reserve_places(start - below..start, window);
        }
        if claim(&(range.end..range.end + above as u64), distance).is_ok() {
            let _ = self.reserve_places(end..end + above, window);
        }
        self.take_unused(places.clone(), window);
        self.reserve_places(places.clone(), window)?;
        Ok((places, window))
    }

    /// The number of the window that has these addresses, or a new one.
    fn window_for(&self, address: u64, place: u32) -> Result<u16> {
        if let Some(number) = window_with(address, place) {
            return Ok(number);
        }
        let number = self.free_window()?;
        WINDOWS[number as usize].store(address.wrapping_sub(place as u64), Relaxed);
        Ok(number)
    }

    /// The number of a window that nobody uses.
    pub fn free_window(&self) -> Result<u16> {
        let find_free = || WINDOWS.iter().position(|start| start.load(Relaxed) == 0);
        let number = find_free().or_else(|| {
            self.forget_windows();
            find_free()
        });
        Ok(number.ok_or(Error(ENOMEM))? as u16)
    }

    /// Lets the numbers of all windows be used again that have nothing real any more.
    fn forget_windows(&self) {
        let mut is_used = [false; MOST_WINDOWS];
        for mapping in self.table.all().iter().filter(|mapping| mapping.kind == Kind::Far) {
            is_used[mapping.uses as usize] = true;
        }
        is_used[self.far.window_behind as usize] |= !self.far.behind.is_empty();
        for (window, _) in WINDOWS.iter().zip(is_used).filter(|(_, is_used)| !is_used) {
            window.store(0, Relaxed);
        }
    }

    fn has_real(&self, places: &Range<u32>, window: u16) -> bool {
        self.table.covers(places.clone())
            && self.table.within(places.clone()).iter().all(|mapping| is_ours(mapping, window))
    }

    /// Reserves what is not ours yet, or nothing if something else is there.
    fn reserve_places(&mut self, places: Range<u32>, window: u16) -> Result<()> {
        if !self.table.within(places.clone()).iter().all(|mapping| is_ours(mapping, window)) {
            return Err(Error(ENOMEM));
        }
        let mut at = places.start;
        while at < places.end {
            if let Some(mapping) = self.table.at(at) {
                at = mapping.end;
                continue;
            }
            let end = at + self.table.free_after(at, places.end);
            let mut new = Mapping::new(at..end, 0, Kind::Far);
            new.uses = window;
            self.add_pages(new, None)?;
            at = end;
        }
        Ok(())
    }

    /// Chooses the distance for a part of a piece that is not near any window.
    fn choose_distance(&mut self, piece: &Range<u64>, range: &Range<u64>) -> Result<u32> {
        // With the distance of another window in this piece, they can grow into each other.
        let last = self.far.last_distance(range).and_then(|distance| *distance);
        if let Some(distance) = last
            && let start = (range.start as u32).wrapping_add(distance)
            && let Some(end) = start.checked_add((range.end - range.start) as u32)
            && start >= LOWEST
            && end <= END
            && self.table.is_free(start..end)
        {
            return Ok(distance);
        }
        let distance = self.choose_window(piece, range)?;
        if let Some(last) = self.far.last_distance(range) {
            *last = Some(distance);
        }
        Ok(distance)
    }

    /// Finds places for a part of a piece, with room for more at both ends. Most of it is where the
    /// program is likely to go on: up from the beginning, or down from the end.
    fn choose_window(&mut self, piece: &Range<u64>, range: &Range<u64>) -> Result<u32> {
        let needed = (range.end - range.start) as u32;
        let (before, after) = (range.start - piece.start, piece.end - range.end);
        let most = if self.far.is_heap(piece) { WINDOW_OF_HEAP } else { WINDOW };
        // Eight windows leave half of the free places in one piece.
        let mut wanted = most.min(self.free_addresses() / 12 / STEP * STEP);
        loop {
            let more = wanted.saturating_sub(needed) as u64;
            let (below, above) = if before <= after {
                let below = before.min(more / 4);
                (below, after.min(more - below))
            } else {
                let above = after.min(more / 4);
                (before.min(more - above), above)
            };
            let start = (range.start - below) & !(STEP as u64 - 1);
            let start = start.max(piece.start);
            let length = (range.end + above - start) as u32;
            // One step more, because a piece can begin at any page. Others only have to give something back if
            // there is no room without that.
            let place = match self.find_gap(length + STEP, STEP, start_of_heap) {
                None if wanted == 0 => self.find_room(length + STEP, STEP),
                place => place,
            };
            if let Some(place) = place {
                let place = place + start as u32 % STEP;
                let distance = place.wrapping_sub(start as u32);
                claim(range, distance)?;
                let window = self.window_for(start, place)?;
                // If another window is near, there is less room.
                if claim(&(start..start + length as u64), distance).is_ok() {
                    self.reserve_places(place..(place + length).min(END), window)?;
                }
                return Ok(distance);
            }
            if wanted == 0 {
                return Err(Error(ENOMEM));
            }
            // In small steps: many gaps are nearly as large as a piece.
            wanted = wanted / 16 * 15 / STEP * STEP;
        }
    }

    /// Gives back the places that windows have only reserved, except for `kept` bytes next to what is or was in use.
    /// A window gets them again when it grows, if nobody else has them by then. Returns false if there are none.
    pub fn shrink_windows(&mut self, kept: u32) -> bool {
        let (mut at, mut has_shrunk) = (LOWEST, false);
        while let Some(part) = self.unused_in_window(at..END, None) {
            at = part.end;
            let part = part.start.saturating_add(kept)..part.end.saturating_sub(kept);
            has_shrunk |= part.start < part.end && self.unmap(part).is_ok();
        }
        has_shrunk
    }

    /// Lets other windows give back what they do not use of these places, because this one can only grow there.
    fn take_unused(&mut self, places: Range<u32>, window: u16) {
        let mut at = places.start;
        while let Some(part) = self.unused_in_window(at..places.end, Some(window)) {
            at = part.end;
            if self.unmap(part).is_err() {
                return;
            }
        }
    }

    /// The first of these places that a window has reserved, and that have never been written to. Not those of
    /// the window `except`.
    fn unused_in_window(&self, places: Range<u32>, except: Option<u16>) -> Option<Range<u32>> {
        let is_closed = |mapping: &&Mapping| {
            let is_far = mapping.kind == Kind::Far && Some(mapping.uses) != except;
            is_far && mapping.protection == 0
        };
        self.table.within(places.clone()).iter().filter(is_closed).find_map(|mapping| {
            let mut unused = mapping.start.max(places.start)..mapping.end.min(places.end);
            let mut is_complete = false;
            USED.each_run(unused.clone(), |run| {
                if !is_complete && run.start > unused.start {
                    unused.end = run.start;
                    is_complete = true;
                } else if !is_complete {
                    unused.start = run.end;
                }
            });
            (!unused.is_empty()).then_some(unused)
        })
    }

    pub fn unmap_far(&mut self, range: Range<u64>) -> Result<()> {
        while let Some(Real { places, .. }) = self.next_real(range.clone()) {
            self.unmap(places)?;
        }
        self.far.cut(&range)
    }

    pub fn munmap_far(&mut self, address: u64, length: u64) -> Result<()> {
        let mut range = range_of(address, length)?;
        if self.far.is_behind(&range)
            && let Some(place) = memory::place_of_far(range.start)
        {
            let end = place.saturating_add((range.end - range.start) as u32);
            let places = self.without_others(place..end);
            range.end = range.start + places.len() as u64;
        }
        self.unmap_far(range.clone())?;
        // Translated code can only read what is real.
        while let Some(piece) = self.far.small_ones_to_read(&range) {
            self.open_to_read(piece)?;
        }
        Ok(())
    }

    /// Makes all of a range real that the program can only read.
    fn open_to_read(&mut self, range: Range<u64>) -> Result<()> {
        let (places, _) = self.make_real(&range)?;
        self.protect_places(places, READ as u32)?;
        self.far.forbid_reading(&range)
    }

    /// The program has read something for the first time that is not real yet. Returns false if it may not.
    pub fn open_on_demand(&mut self, address: u64) -> bool {
        let page = address / PAGE as u64 * PAGE as u64;
        has(address)
            && self.far.can_read(address)
            && memory::place_of_far(address)
                .is_none_or(|place| self.table.is_free(place..place + 1))
            && self
                .make_real(&(page..page + PAGE as u64))
                .is_ok_and(|(places, _)| self.protect_places(places, READ as u32).is_ok())
    }

    pub fn protect_far(&mut self, address: u64, length: u64, protection: u32) -> Result<()> {
        check_code(protection)?;
        let range = range_of(address, length)?;
        let mut at = range.start;
        while at < range.end {
            // As on Linux, everything in front of the first gap is changed.
            let piece = self.far.around(&(at..at + 1)).ok_or(Error(ENOMEM))?;
            let part = at..range.end.min(piece.end);
            at = part.end;
            if protection == 0 {
                self.far.forbid_reading(&part)?;
                self.each_real(part, |memory, places| memory.protect_places(places, 0))?;
            } else {
                if self.far.is_behind(&part)
                    && let Some(place) = memory::place_of_far(part.start)
                {
                    let end = place.saturating_add((part.end - part.start) as u32);
                    self.extend_heap(&(place..end))?;
                }
                let is_gap = self.far.is_behind(&part) && self.places_of(&part).is_err();
                if is_gap {
                    return Err(Error(ENOMEM));
                }
                let (places, _) = self.make_real(&part)?;
                self.protect_places(places, protection)?;
            }
        }
        Ok(())
    }

    fn protect_places(&mut self, places: Range<u32>, protection: u32) -> Result<()> {
        self.protect(places.start as u64, places.len() as u64, protection).map(|_| ())
    }

    pub fn advise_far(&mut self, address: u64, length: u64, advice: u32) -> Result<()> {
        self.each_real(range_of(address, length)?, |memory, places| {
            memory.advise(places.start as u64, places.len() as u64, advice)
        })
    }

    fn each_real(
        &mut self,
        range: Range<u64>,
        mut each: impl FnMut(&mut Self, Range<u32>) -> Result<()>,
    ) -> Result<()> {
        let mut from = range.start;
        while let Some(Real { places, end, .. }) = self.next_real(from..range.end) {
            each(self, places)?;
            from = end;
        }
        Ok(())
    }

    /// The places of a range that has some everywhere.
    pub fn require_far(&self, address: u64, length: u64) -> Result<Range<u32>> {
        self.places_of(&range_of(address, length)?)
    }

    fn places_of(&self, range: &Range<u64>) -> Result<Range<u32>> {
        let first = memory::place_of_far(range.start).ok_or(Error(ENOMEM))?;
        let end = first.checked_add((range.end - range.start) as u32).ok_or(Error(ENOMEM))?;
        let window = window_with(range.start, first).ok_or(Error(ENOMEM))?;
        if self.has_real(&(first..end), window) { Ok(first..end) } else { Err(Error(ENOMEM)) }
    }
}
