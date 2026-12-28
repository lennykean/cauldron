//! What the cache knows about all stores. A lock protects it, and nothing here waits for anything.

use crate::cache::GROW_AT_LEAST;
use crate::frames::{FrameRef, Frames, PAGE, Progress, Status};
use crate::pages::Pages;
use crate::queue::{Queue, Step, Urgent};
use crate::readers::Readers;
use crate::{Counts, Kind, Limits, MOST_PAGES};
use alloc::collections::VecDeque;
use alloc::vec::Vec;
use core::mem::take;
use wci_file_system::{Error, Result};

/// How many pages a thread takes hold of at once.
const BATCH: usize = 16;

/// When a store has this many changed pages, they move to the queue at once.
const MANY_CHANGED: usize = 2048;

pub struct StoreState {
    pub kind: Kind,
    /// The number of its queue, which it can share with another store.
    queue: u32,
    /// How far something was written.
    pub size: u64,
    /// The size of the file. It is usually larger, because it grows in large steps.
    pub room: u64,
    /// Up to where writes have been allowed since the file was to become shorter.
    pub claimed: u64,
    /// How often it is to become shorter. What was written between two times still needs its room, so only
    /// the last one counts.
    pub shrinks: u32,
    /// Whether somebody has asked for more room, and how the last attempts went.
    pub is_growing: bool,
    pub attempts: u32,
    pub grow_error: Option<Error>,
    pages: Pages,
    changed: Vec<FrameRef>,
    readers: Readers,
    /// The page that was read last, to count several reads in a row as one.
    last_read: u32,
    /// Whether something was written since the last flush that is in the queue.
    is_unflushed: bool,
}

pub struct State {
    frames: Frames,
    stores: Vec<Option<StoreState>>,
    pub queues: Vec<Option<Queue>>,
    pub urgent: VecDeque<Urgent>,
    /// Whether there is something new for the disk's thread, which has to be woken up then.
    pub is_new: bool,
    /// Which queue the disk's thread looks at next.
    pub next_queue: usize,
    /// How many bytes are changed or in a queue.
    pub unwritten: usize,
    pub limit_unwritten: usize,
    pub counts: Counts,
}

/// Some pages in a row. Nobody can take their memory away while this exists.
pub struct Batch {
    /// `None` stands for a page of zeros.
    frames: [Option<FrameRef>; BATCH],
    /// Whether the page has no contents yet, and gets them from this thread.
    is_new: [bool; BATCH],
    len: usize,
}

impl Batch {
    fn new() -> Self {
        Batch { frames: [None; BATCH], is_new: [false; BATCH], len: 0 }
    }

    fn add(&mut self, frame: Option<FrameRef>, is_new: bool) {
        if let Some(frame) = frame {
            frame.pin();
        }
        (self.frames[self.len], self.is_new[self.len]) = (frame, is_new);
        self.len += 1;
    }

    /// The pages, and whether they are new.
    pub fn iter(&self) -> impl Iterator<Item = (Option<FrameRef>, bool)> {
        self.frames.into_iter().zip(self.is_new).take(self.len)
    }
}

impl Drop for Batch {
    fn drop(&mut self) {
        self.iter().filter_map(|(frame, _)| frame).for_each(|frame| frame.unpin());
    }
}

fn page_of(position: u64) -> u32 {
    (position / PAGE as u64) as u32
}

pub fn start_of(page: u32) -> u64 {
    u64::from(page) * PAGE as u64
}

/// The first free place in a list, which can be behind the end.
fn free_place<T>(list: &[Option<T>]) -> usize {
    list.iter().position(Option::is_none).unwrap_or(list.len())
}

fn put<T>(list: &mut Vec<Option<T>>, index: usize, value: T) {
    if index >= list.len() {
        list.resize_with(index + 1, || None);
    }
    list[index] = Some(value);
}

impl State {
    pub fn new(limits: Limits) -> Self {
        State {
            frames: Frames::new(limits.size / PAGE),
            stores: Vec::new(),
            queues: Vec::new(),
            urgent: VecDeque::new(),
            is_new: false,
            next_queue: 0,
            unwritten: 0,
            limit_unwritten: limits.unwritten,
            counts: Counts::default(),
        }
    }

    pub fn set_limits(&mut self, limits: Limits) {
        self.frames.limit = limits.size / PAGE;
        self.limit_unwritten = limits.unwritten;
    }

    #[cfg(test)]
    pub fn set_fail_alloc(&mut self, fail: bool) {
        self.frames.fail_alloc = fail;
    }

    pub fn counts(&self) -> Counts {
        let (in_use, unwritten) = ((self.frames.in_use() * PAGE) as u64, self.unwritten as u64);
        Counts { in_use, unwritten, ..self.counts }
    }

    // --- Stores -------------------------------------------------------------------------

    pub fn free_number(&self) -> u32 {
        free_place(&self.stores) as u32
    }

    pub fn add_store(&mut self, number: u32, kind: Kind, size: u64, partner: Option<u32>) {
        let shared = partner.and_then(|partner| self.store(partner).ok()).map(|store| store.queue);
        let queue = shared.unwrap_or_else(|| {
            let free = free_place(&self.queues);
            put(&mut self.queues, free, Queue::default());
            free as u32
        });
        if let Some(queue) = &mut self.queues[queue as usize] {
            queue.stores += 1;
        }
        let store = self.new_store(kind, queue, size);
        put(&mut self.stores, number as usize, store);
    }

    fn new_store(&self, kind: Kind, queue: u32, size: u64) -> StoreState {
        let ahead = if let Kind::Cached { ahead } = kind { ahead } else { 0 };
        // Whoever reads much must not push out everything else at once.
        let most = (self.frames.limit / 8).clamp(1, MOST_PAGES as usize) as u32;
        StoreState {
            kind,
            queue,
            size,
            room: size,
            claimed: size,
            shrinks: 0,
            is_growing: false,
            attempts: 0,
            grow_error: None,
            pages: Pages::default(),
            changed: Vec::new(),
            readers: Readers::new(ahead, most),
            last_read: u32::MAX,
            is_unflushed: false,
        }
    }

    /// Forgets a store, and everything in it that was not written yet.
    pub fn remove_store(&mut self, number: u32) {
        let Some(store) = self.take_store(number) else { return };
        if let Some(queue) = &mut self.queues[store.queue as usize] {
            queue.stores -= 1;
            if queue.stores == 0 {
                self.queues[store.queue as usize] = None;
            }
        }
    }

    /// The file of a store has other contents now, and this size. Nothing counts that is in memory,
    /// also if it was not written yet.
    pub fn start_again(&mut self, number: u32, size: u64) {
        let Some(StoreState { kind, queue, .. }) = self.take_store(number) else { return };
        self.stores[number as usize] = Some(self.new_store(kind, queue, size));
    }

    /// Takes a store out of the list, and gives all memory back that it had.
    fn take_store(&mut self, number: u32) -> Option<StoreState> {
        let steps = self.queue(number).ok()?.remove_steps(number);
        steps.iter().for_each(|step| self.finish_step(step));
        self.urgent.retain(|request| request.store() != number);
        let store = self.stores[number as usize].take()?;
        self.unwritten -= store.changed.len() * PAGE;
        store.pages.iter().for_each(|frame| self.frames.give_back(frame));
        Some(store)
    }

    pub fn store(&mut self, number: u32) -> Result<&mut StoreState> {
        self.stores.get_mut(number as usize).and_then(Option::as_mut).ok_or(Error::IO)
    }

    /// The queue for the steps of a store.
    pub fn queue(&mut self, store: u32) -> Result<&mut Queue> {
        let queue = self.store(store)?.queue;
        self.queues[queue as usize].as_mut().ok_or(Error::IO)
    }

    fn take_frame(&mut self, store: u32, page: u32, status: Status) -> Result<FrameRef> {
        let State { frames, stores, .. } = self;
        frames.take(store, page, status, |store, page| {
            if let Some(store) = &mut stores[store as usize] {
                store.pages.remove(page);
            }
        })
    }

    // --- Reading ------------------------------------------------------------------------

    /// Takes hold of the next pages to read. Also returns how many bytes there are to read.
    pub fn find(&mut self, number: u32, position: u64, len: usize) -> Result<(Batch, usize)> {
        let mut batch = Batch::new();
        let size = self.store(number)?.size;
        let left = size.saturating_sub(position).min(len as u64) as usize;
        if left == 0 {
            return Ok((batch, 0));
        }
        let first = page_of(position);
        let last = page_of(position + left as u64 - 1);
        for page in first..=last.min(first + BATCH as u32 - 1) {
            let store = self.store(number)?;
            if let Some(frame) = store.pages.get(page) {
                if store.last_read != page {
                    store.last_read = page;
                    frame.touch();
                }
                let more = store.readers.finds(page);
                self.counts.hits += 1;
                batch.add(Some(frame), false);
                if let Some((start, count)) = more {
                    // This only saves time, so it does not matter if it fails.
                    let _ = self.load(number, start, count);
                }
            } else if !store.kind.has_file() {
                batch.add(None, false);
            } else {
                let count = store.readers.misses(page);
                store.last_read = page;
                self.counts.misses += 1;
                let result = self.load(number, page, count);
                match self.store(number)?.pages.get(page) {
                    Some(frame) => batch.add(Some(frame), false),
                    None => return Err(result.err().unwrap_or(Error::OUT_OF_MEMORY)),
                }
            }
        }
        Ok((batch, left))
    }

    /// Asks the disk's thread for those of some pages that are missing.
    fn load(&mut self, number: u32, first: u32, count: u32) -> Result<()> {
        let end = self.store(number)?.size.div_ceil(PAGE as u64) as u32;
        for page in first..first.saturating_add(count).min(end) {
            if self.store(number)?.pages.get(page).is_some() {
                continue;
            }
            let frame = self.take_frame(number, page, Status::Loading)?;
            self.store(number)?.pages.set(page, frame);
            self.is_new = true;
            match self.urgent.back_mut() {
                Some(Urgent::Load { store, first, count })
                    if *store == number && *first + *count == page && *count < MOST_PAGES =>
                {
                    *count += 1;
                }
                _ => self.urgent.push_back(Urgent::Load { store: number, first: page, count: 1 }),
            }
        }
        Ok(())
    }

    /// The memory of pages that the disk's thread is going to load.
    pub fn loading(&mut self, number: u32, first: u32, count: u32) -> Vec<FrameRef> {
        let Ok(store) = self.store(number) else { return Vec::new() };
        (first..first + count).map_while(|page| store.pages.get(page)).collect()
    }

    pub fn finish_load(&mut self, frames: &[FrameRef], is_loaded: bool) {
        for frame in frames {
            if is_loaded {
                frame.status.set(Status::Clean);
                frame.set_progress(Progress::Loaded);
                continue;
            }
            // Those who wait for it get an error. Whoever comes next tries again.
            if let Ok(store) = self.store(frame.store.get()) {
                store.pages.remove(frame.page.get());
            }
            frame.set_progress(Progress::Broken);
            self.frames.give_back(*frame);
        }
    }

    // --- Writing ------------------------------------------------------------------------

    /// Takes hold of the next pages to write to. `finish_write` has to follow.
    pub fn find_to_write(&mut self, number: u32, position: u64, end: u64) -> Result<Batch> {
        let mut batch = Batch::new();
        let first = page_of(position);
        for page in first..=page_of(end - 1).min(first + BATCH as u32 - 1) {
            let start = start_of(page);
            let is_whole = position <= start && end >= start + PAGE as u64;
            match self.page_to_write(number, page, is_whole) {
                Ok((frame, is_new)) => {
                    frame.touch();
                    frame.writers.set(frame.writers.get() + 1);
                    batch.add(Some(frame), is_new);
                }
                Err(error) if batch.len == 0 => return Err(error),
                // Those in front of it can go on.
                Err(_) => break,
            }
        }
        Ok(batch)
    }

    /// Returns a page that may change, and whether it still needs its contents.
    fn page_to_write(
        &mut self,
        number: u32,
        page: u32,
        is_whole: bool,
    ) -> Result<(FrameRef, bool)> {
        let store = self.store(number)?;
        let is_memory = store.kind == Kind::Memory;
        let is_behind_end = start_of(page) >= store.size;
        match store.pages.get(page) {
            Some(frame) if frame.status.get() == Status::Queued => {
                let new = self.take_frame(number, page, Status::Clean)?;
                new.copy_from(&frame);
                frame.status.set(Status::Replaced);
                self.store(number)?.pages.set(page, new);
                Ok((new, false))
            }
            Some(frame) => Ok((frame, false)),
            None if is_whole || is_behind_end || is_memory => {
                let status = if is_memory { Status::Kept } else { Status::Clean };
                let frame = self.take_frame(number, page, status)?;
                // If the new contents do not arrive, the page gets its old ones from the disk. In
                // memory, those are zeros.
                let is_new = is_whole && !is_memory;
                if is_new {
                    frame.set_progress(Progress::Loading);
                } else {
                    frame.clear();
                }
                self.store(number)?.pages.set(page, frame);
                Ok((frame, is_new))
            }
            None => {
                self.load(number, page, 1)?;
                let frame = self.store(number)?.pages.get(page).ok_or(Error::OUT_OF_MEMORY)?;
                Ok((frame, false))
            }
        }
    }

    /// Ends a write that has filled this many of the pages, and has changed the store up to `end`.
    /// Sets `released_writer` when any frame's last active writer leaves, so waiters can retry
    /// handing it over without copying.
    pub fn finish_write(
        &mut self,
        number: u32,
        batch: &Batch,
        filled: usize,
        end: u64,
        released_writer: &mut bool,
    ) -> Result<()> {
        for (index, (frame, is_new)) in batch.iter().enumerate() {
            let Some(frame) = frame else { continue };
            let remaining = frame.writers.get() - 1;
            frame.writers.set(remaining);
            if remaining == 0 {
                *released_writer = true;
            }
            if frame.status.get() != Status::Clean {
                continue;
            }
            if is_new && index >= filled {
                // The page did not get its contents, so it needs the old ones after all.
                frame.status.set(Status::Loading);
                let (first, count) = (frame.page.get(), 1);
                self.urgent.push_back(Urgent::Load { store: number, first, count });
                self.is_new = true;
                continue;
            }
            frame.status.set(Status::Changed);
            self.unwritten += PAGE;
            self.store(number)?.changed.push(frame);
        }
        let store = self.store(number)?;
        store.size = store.size.max(end);
        if store.changed.len() >= MANY_CHANGED { self.hand_over(number) } else { Ok(()) }
    }

    /// Moves all changed pages of a store to its queue.
    pub fn hand_over(&mut self, number: u32) -> Result<()> {
        let mut changed = take(&mut self.store(number)?.changed);
        changed.sort_unstable_by_key(|frame| frame.page.get());
        let mut run: Vec<FrameRef> = Vec::new();
        let mut still_changed: Vec<FrameRef> = Vec::new();
        let mut first_error = Ok(());
        let mut iter = changed.into_iter();
        while let Some(frame) = iter.next() {
            let page = frame.page.get();
            let mut queued = frame;
            if frame.writers.get() > 0 {
                // Somebody is writing to it right now. The queue gets what is there so far, and the
                // page itself stays a changed one.
                queued = match self.take_frame(number, page, Status::Replaced) {
                    Ok(copy) => copy,
                    Err(error) => {
                        // Keep queuing other pages that need no copy, so the disk thread can still
                        // make progress and free memory.
                        still_changed.push(frame);
                        if first_error.is_ok() {
                            first_error = Err(error);
                        }
                        continue;
                    }
                };
                queued.copy_from(&frame);
                self.unwritten += PAGE;
                still_changed.push(frame);
            } else {
                frame.status.set(Status::Queued);
            }
            let is_next = run.last().is_none_or(|last| last.page.get() + 1 == page);
            if (!is_next || run.len() >= MOST_PAGES as usize)
                && let Err(error) = self.add_pages(number, take(&mut run))
            {
                if frame.writers.get() == 0 {
                    frame.status.set(Status::Changed);
                    still_changed.push(frame);
                }
                still_changed.extend(iter);
                if let Ok(store) = self.store(number) {
                    store.changed.extend(still_changed);
                }
                return Err(error);
            }
            run.push(queued);
        }
        self.store(number)?.changed.extend(still_changed);
        self.add_pages(number, run)?;
        first_error
    }

    fn add_pages(&mut self, store: u32, frames: Vec<FrameRef>) -> Result<()> {
        match frames.first().map(|frame| frame.page.get()) {
            Some(first) => self.add_step(Step::Pages { store, first, frames }),
            None => Ok(()),
        }
    }

    fn add_step(&mut self, step: Step) -> Result<()> {
        let number = step.store();
        self.store(number)?.is_unflushed = !matches!(step, Step::Flush { .. });
        self.queue(number)?.add(step);
        self.is_new = true;
        Ok(())
    }

    /// Adds bytes to the queue, for a store without pages.
    pub fn write_directly(&mut self, number: u32, position: u64, bytes: &[u8]) -> Result<()> {
        // Records of a journal follow each other, and one large write is faster than many small ones.
        match self.queue(number)?.back_mut() {
            Some(Step::Bytes { store, position: start, data })
                if *store == number
                    && *start + data.len() as u64 == position
                    && data.len() + bytes.len() <= MOST_PAGES as usize * PAGE =>
            {
                data.extend_from_slice(bytes);
            }
            _ => self.add_step(Step::Bytes { store: number, position, data: bytes.to_vec() })?,
        }
        self.unwritten += bytes.len();
        Ok(())
    }

    /// Makes sure that everything written to a store so far is safe before anything else in its
    /// queue is written.
    pub fn add_flush(&mut self, number: u32) -> Result<()> {
        self.hand_over(number)?;
        if self.store(number)?.is_unflushed {
            self.add_step(Step::Flush { store: number })?;
        }
        Ok(())
    }

    /// Lets the file of a store become shorter, after everything that is in the queue so far.
    pub fn add_shrink(&mut self, number: u32, size: u64) -> Result<()> {
        let store = self.store(number)?;
        if !matches!(store.kind, Kind::Cached { .. }) {
            return Ok(());
        }
        store.size = store.size.min(size);
        store.claimed = size;
        store.shrinks += 1;
        self.hand_over(number)?;
        self.add_step(Step::Shrink { store: number })
    }

    /// How long the file has to be now, if that is shorter than it is. From here on, whoever needs more
    /// asks for it.
    pub fn begin_shrink(&mut self, number: u32) -> Option<u64> {
        let store = self.store(number).ok()?;
        store.shrinks -= 1;
        let size = store.claimed.next_multiple_of(GROW_AT_LEAST);
        if store.shrinks > 0 || store.is_growing || size >= store.room {
            return None;
        }
        (store.room, store.grow_error) = (size, None);
        Some(size)
    }

    /// Moves the changed pages of all stores to their queues.
    pub fn hand_over_all(&mut self) -> Result<()> {
        let mut first = Ok(());
        for number in 0..self.stores.len() as u32 {
            // Keep trying the other stores even if one fails, and report the first error.
            if self.stores[number as usize].is_some()
                && let Err(error) = self.hand_over(number)
                && first.is_ok()
            {
                first = Err(error);
            }
        }
        first
    }

    /// Whether so much is not written yet that those who write have to wait.
    pub fn is_behind(&self) -> bool {
        self.unwritten > self.limit_unwritten
    }

    /// Whether so much is not written yet that not even a write that has begun can go on.
    pub fn is_far_behind(&self) -> bool {
        self.unwritten / 2 > self.limit_unwritten
    }

    /// Lets the disk's thread write everything that it can. Fails if neither the disk thread nor
    /// any active writer can make progress, because waiting then would take forever.
    pub fn catch_up(&mut self) -> Result<()> {
        let handed = self.hand_over_all();
        if self.is_writing() || self.has_active_writers() {
            return Ok(());
        }
        if let Some(error) = self.queues.iter().flatten().find_map(|queue| queue.error) {
            return Err(error);
        }
        handed
    }

    /// Whether any changed page still has an active writer that will finish and wake waiters.
    fn has_active_writers(&self) -> bool {
        self.stores
            .iter()
            .flatten()
            .any(|store| store.changed.iter().any(|frame| frame.writers.get() > 0))
    }

    /// Whether some of that will be written without anybody doing anything about it.
    pub fn is_writing(&self) -> bool {
        self.queues.iter().flatten().any(|queue| !queue.is_empty() && queue.error.is_none())
    }

    /// Lets go of what a step has written, or never will.
    pub fn finish_step(&mut self, step: &Step) {
        match step {
            Step::Pages { frames, .. } => {
                self.unwritten -= frames.len() * PAGE;
                for frame in frames {
                    if frame.status.get() == Status::Queued {
                        frame.status.set(Status::Clean);
                    } else {
                        self.frames.give_back(*frame);
                    }
                }
            }
            Step::Bytes { data, .. } => self.unwritten -= data.len(),
            Step::Flush { .. } | Step::Shrink { .. } => {}
        }
    }

    // --- Giving memory back -----------------------------------------------------------------

    /// Forgets those of some pages that are not needed. What they contain is then undefined.
    pub fn discard(&mut self, number: u32, first: u32, count: u32) -> Result<()> {
        for page in first..first.saturating_add(count) {
            let store = self.store(number)?;
            // Changed pages stay. They are in lists, and will soon be written.
            if let Some(frame) = store.pages.get(page)
                && matches!(frame.status.get(), Status::Clean | Status::Kept)
                && !frame.is_pinned()
            {
                store.pages.remove(page);
                self.frames.give_back(frame);
            }
        }
        Ok(())
    }

    /// Forgets all pages that are the same as on the disk.
    pub fn drop_clean(&mut self) {
        for frame in self.frames.iter().collect::<Vec<_>>() {
            if frame.status.get() == Status::Clean && !frame.is_pinned() {
                if let Ok(store) = self.store(frame.store.get()) {
                    store.pages.remove(frame.page.get());
                }
                self.frames.give_back(frame);
            }
        }
        self.frames.shrink();
    }
}
