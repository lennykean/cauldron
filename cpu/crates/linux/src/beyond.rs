//! Memory of the process behind the shared window, for programs that need more than 3 GB of addresses.
//!
//! .NET reserves two thirds of what `ulimit -v` allows, and glibc 8 MB for the stack of each thread. So
//! `dotnet watch` has no room for its last threads. If `mmap` finds nothing for new pages, the process's own
//! memory goes on behind the shared window: at [`FIRST_BEHIND`], or behind the last shared memory that it has.
//! The kernel gives it only places in front of that from then on.
//!
//! The first 4 GB of addresses are all in use by then, for this process's memory and for the shared window. So
//! the program sees these places at far addresses, see `far.rs`. The emulator knows them by their places.

use crate::far::{LARGEST_FOR_CODE, address_of};
use crate::kernel::errno::*;
use crate::kernel::{Error, Result};
use crate::layout::{BEHIND_END, END};
use crate::mappings::*;
use crate::memory::{MAP_HUGETLB, Memory, Request, begin_mode, grow_to, page_up};
use crate::reservations::{HEAP, start_of_heap};
use crate::views;
use core::ops::Range;
use guest::{FIRST_BEHIND, memory, memory_mode};

/// Where the part of the process's own memory ends that a place is in.
pub fn end_of_places(place: u32) -> u32 {
    if place < memory::shared_end() { END } else { BEHIND_END }
}

impl Request {
    /// Can this be behind the shared window? Code cannot run there, and there are no huge pages.
    pub fn can_be_beyond(&self) -> bool {
        let is_usual = self.flags & MAP_HUGETLB == 0 && self.protection & EXECUTE as u32 == 0;
        !self.is_fixed() && is_usual
    }
}

/// Code cannot run at an address above 4 GB. The program has to hear that now: later, it would only find an
/// instruction that does not exist.
pub fn check_code(protection: u32) -> Result<()> {
    if protection & EXECUTE as u32 == 0 { Ok(()) } else { Err(Error(ENOMEM)) }
}

impl Memory {
    /// `mmap` for a thread. `refused` counts the heaps in a row that it did not get.
    ///
    /// When a heap of glibc is full and there is no other one, `malloc` maps pages for this block alone.
    /// Only if it does not get them either, it uses the main heap, which is much better: otherwise each
    /// small block has a mapping. So this refuses them too, as Linux does when it has no more addresses.
    /// A thread that never had a heap asks for one twice in a row. It would not go on to the main heap,
    /// so it gets the pages.
    pub fn map_for_thread(&mut self, request: &Request, refused: &mut u8) -> Result<u64> {
        if *refused == 1 && request.is_for_block() && self.has_room_in_main_heap(request.length) {
            *refused = 0;
            return Err(Error(ENOMEM));
        }
        let is_large_heap = request.is_for_heap(2 * HEAP);
        let is_small_heap = self.is_smaller_heap(request);
        let result = self.map_for_program(request);
        *refused = match result {
            Err(Error(ENOMEM)) if is_large_heap => *refused,
            Err(Error(ENOMEM)) if is_small_heap => refused.saturating_add(1),
            _ => 0,
        };
        result
    }

    /// `mmap`, as the program sees it: with far addresses.
    pub fn map_for_program(&mut self, request: &Request) -> Result<u64> {
        if guest::is_far(request.address)
            && !views::is_name(request.address)
            && let Some(address) = self.map_far(request)?
        {
            return Ok(address);
        }
        // The places behind the window do not have these addresses.
        let is_place = (END as u64..1 << 32).contains(&request.address);
        if is_place && request.is_fixed() && request.is_private() {
            return Err(Error(ENOMEM));
        }
        let is_small_heap = self.is_smaller_heap(request);
        // After this, glibc asks for a smaller heap.
        let is_large_heap = request.is_for_heap(2 * HEAP);
        if is_small_heap || is_large_heap {
            let result = self.map_heap(request, is_small_heap);
            self.note_answer(is_large_heap, result == Err(Error(ENOMEM)));
            return result;
        }
        // The translated code of such a process is not faster with other addresses, and here only what is opened
        // takes something away from the 3 GB.
        let is_better_far = memory::has_far()
            && request.is_reservation()
            && request.address == 0
            && request.length > LARGEST_FOR_CODE;
        if is_better_far && let Ok(address) = self.reserve_far(request) {
            return Ok(address);
        }
        match self.map(request) {
            Err(Error(ENOMEM)) if request.is_for_new_pages() && request.can_be_beyond() => {
                self.map_beyond(request).or_else(|_| self.reserve_far(request))
            }
            result => result,
        }
    }

    fn map_heap(&mut self, request: &Request, is_small: bool) -> Result<u64> {
        if self.is_certainly_full() {
            return Err(Error(ENOMEM));
        }
        if self.should_heaps_be_far() {
            // The smaller one is the one that `reserve_far` can place.
            let result = if is_small { self.reserve_far(request) } else { Err(Error(ENOMEM)) };
            if !is_small || result.is_ok() {
                return result;
            }
        }
        match self.map(request) {
            Err(Error(ENOMEM)) if is_small => {
                let place = self.reserve_heap_behind()?;
                Ok(address_of(place, self.window_behind()?))
            }
            result => result,
        }
    }

    /// Lets the process's own memory go on behind the shared window, which ends at `places` then.
    fn add_places(&mut self, places: u32) -> Result<()> {
        if self.end_of_shared() > places {
            return Err(Error(ENOMEM));
        }
        grow_to(places + PAGE)?;
        memory::begin_behind(places);
        begin_mode(memory_mode::BEHIND);
        Ok(())
    }

    /// Where the last shared memory of the process ends, whatever its name is.
    fn end_of_shared(&self) -> u32 {
        let mappings = self.table.within(END..u32::MAX).iter();
        let shared = mappings.filter(|mapping| mapping.kind == Kind::Shared);
        let named = self.views.all().iter().map(|view| &view.mapping);
        shared.chain(named).map(|mapping| mapping.end).max().unwrap_or(END)
    }

    /// Where the own memory could go on. A file that is mapped already cannot move when the program maps
    /// more of it. So it keeps the room that the kernel gives it at most, if that is possible.
    fn places_for_more(&self) -> [u32; 2] {
        const PAGE_OF_WASM: u32 = 1 << 16;
        const ROOM_OF_FILE: u32 = 64 << 20;
        let end = self.end_of_shared().min(BEHIND_END).next_multiple_of(PAGE_OF_WASM);
        [end.saturating_add(ROOM_OF_FILE).min(BEHIND_END), end]
            .map(|places| places.max(FIRST_BEHIND))
    }

    /// Maps new pages behind the shared window, because there is no room in front of it.
    fn map_beyond(&mut self, request: &Request) -> Result<u64> {
        let length = page_up(request.length).ok_or(Error(ENOMEM))?;
        self.check_limit(length, 0..0)?;
        let (new, address) = self.find_mapping_behind(length, request.protection as u8 & 7)?;
        self.add_pages(new, None)?;
        Ok(address)
    }

    /// Finds room for a mapping behind the shared window. Returns the mapping and its address. It is not
    /// in the table yet.
    pub fn find_mapping_behind(&mut self, length: u32, protection: u8) -> Result<(Mapping, u64)> {
        self.open_places_behind(length)?;
        // Before the search, because a new table can have places there too.
        let window = self.window_behind()?;
        let place = self.find_beyond(length)?;
        let mut new = Mapping::new(place..place + length, protection, Kind::Far);
        new.uses = window;
        Ok((new, address_of(place, window)))
    }

    /// The window with all places behind the shared one. So the process gets far addresses, if it has none.
    pub fn window_behind(&mut self) -> Result<u16> {
        if let Some(window) = self.far.window_behind() {
            return Ok(window);
        }
        if !memory::has_far() {
            self.begin_far()?;
        }
        let window = self.free_window()?;
        self.far.open_behind(memory::shared_end(), window)?;
        Ok(window)
    }

    /// Finds room behind the shared window, if possible away from where heaps can begin.
    pub fn find_beyond(&mut self, length: u32) -> Result<u32> {
        self.open_places_behind(length)?;
        let places = memory::shared_end()..BEHIND_END;
        // Larger ones would waste too much between two heaps.
        const MOST_BESIDE: u32 = 16 << 20;
        let find = |kept| self.table.find_room_beside(places.clone(), length, PAGE, kept);
        let beside = if length <= MOST_BESIDE { find(start_of_heap) } else { None };
        beside.or_else(|| self.table.find_room(places, length, PAGE)).ok_or(Error(ENOMEM))
    }

    /// Lets the process have memory behind the shared window, if so much fits there.
    pub fn open_places_behind(&mut self, length: u32) -> Result<()> {
        let find =
            |memory: &Self, from: u32| memory.table.find_room(from..BEHIND_END, length, PAGE);
        if !memory::has_places_behind() {
            let places = self.places_for_more();
            let places = places.into_iter().find(|&places| find(self, places).is_some());
            let places = places.ok_or(Error(ENOMEM))?;
            self.add_places(places)?;
        }
        Ok(())
    }

    /// What `munmap` means for these places. A heap of glibc can be smaller than glibc believes, and
    /// what is behind it belongs to somebody else.
    pub fn without_others(&self, places: Range<u32>) -> Range<u32> {
        let heap = if places.start < END { None } else { self.heap_at(places.start) };
        let end = heap.map_or(places.end, |heap| places.end.min(heap.end));
        places.start..end
    }
}

/// Where the process's own memory ends.
pub fn end_of_memory() -> u32 {
    if memory::has_places_behind() { BEHIND_END } else { END }
}
