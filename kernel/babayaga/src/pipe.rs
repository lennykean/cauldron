//! Pipes, with a name in a file system or without.
//!
//! The contents are pages, as in Linux, and not one ring of bytes. Programs can
//! tell the difference: how much fits depends on how it was written. A small write
//! goes into the page of the one before it if there is room, and otherwise needs a
//! page of its own.

use crate::abi::*;
use crate::file_system::Node;
use crate::mounts::Location;
use crate::program::{Input, Output};
use crate::sync::Lock;
use crate::watchers::Watchers;
use crate::{Error, Result, heap};
use alloc::{collections::VecDeque, sync::Arc, vec::Vec};
use core::ptr;
use core::slice::{from_raw_parts, from_raw_parts_mut};

pub const PAGE: usize = 4096;

/// How many pages a new pipe can hold.
const FIRST_PAGES: usize = 16;

/// The most that F_SETPIPE_SZ allows, as on Linux.
const MAX_PAGES: usize = 256;

pub struct Pipe {
    state: Lock<State>,
    /// Who waits for something to read, and who waits for room to write. Also those who
    /// wait for the other side to open a pipe with a name.
    readers: Watchers,
    writers: Watchers,
    /// For open files that do both, which are only possible with a name.
    both: Watchers,
    /// Where its name is, if it has one: the number of the file system, and the file.
    place: Option<(u64, Node)>,
}

struct State {
    pages: VecDeque<Page>,
    /// Pages that are promised to a `splice`, see `Reserved`.
    reserved: usize,
    /// How many pages it can hold.
    limit: usize,
    /// How many open files can read, and how many can write.
    readers: u32,
    writers: u32,
    /// How many there have been so far. Whoever waits for one looks at these: it may
    /// be gone again before they wake up.
    readers_seen: u32,
    writers_seen: u32,
    /// The page that was read last, for the next write.
    spare: Option<Block>,
}

/// A page of memory.
struct Block(*mut u8);

impl Block {
    fn new() -> Result<Self> {
        heap::allocate(PAGE).map(Self)
    }
}

impl Drop for Block {
    fn drop(&mut self) {
        heap::release(self.0, PAGE);
    }
}

struct Page {
    block: Block,
    start: usize,
    len: usize,
    /// From a write in packet mode (O_DIRECT). One read never returns more than one
    /// of these, and drops what does not fit.
    is_packet: bool,
    /// The next write can go on in this page if it has room. Not after `splice` or
    /// `tee`: there, Linux only refers to a page that belongs to somebody else.
    can_grow: bool,
}

impl Page {
    /// A copy of the first `len` bytes.
    fn copy(&self, len: usize) -> Result<Page> {
        let block = Block::new()?;
        unsafe { block.0.copy_from_nonoverlapping(self.block.0.add(self.start), len) };
        Ok(Page { block, start: 0, len, is_packet: self.is_packet, can_grow: false })
    }

    fn bytes(&self) -> &[u8] {
        unsafe { from_raw_parts(self.block.0.add(self.start), self.len) }
    }

    /// The room behind the contents.
    fn room(&mut self) -> &mut [u8] {
        let used = self.start + self.len;
        unsafe { from_raw_parts_mut(self.block.0.add(used), PAGE - used) }
    }
}

impl State {
    fn is_full(&self) -> bool {
        self.pages.len() + self.reserved >= self.limit
    }

    /// Adds what fits. Returns whether that was all.
    fn fill(&mut self, from: &mut Input, as_packets: bool) -> Result<bool> {
        // A write that is not a multiple of a page begins in the last one, if that
        // part of it fits there.
        let odd = from.left() % PAGE;
        if odd > 0
            && !as_packets
            && let Some(last) = self.pages.back_mut().filter(|last| last.can_grow)
            && let Some(room) = last.room().get_mut(..odd)
        {
            from.read(room)?;
            last.len += odd;
        }
        while from.left() > 0 {
            if self.is_full() {
                return Ok(false);
            }
            self.pages.try_reserve(1).map_err(|_| Error(ENOMEM))?;
            let block = self.spare.take().map_or_else(Block::new, Ok)?;
            let mut page = Page { block, start: 0, len: 0, is_packet: as_packets, can_grow: !as_packets };
            let len = from.left().min(PAGE);
            from.read(&mut page.room()[..len])?;
            page.len = len;
            self.pages.push_back(page);
        }
        Ok(true)
    }

    /// Takes out what there is, or one packet.
    fn drain(&mut self, to: &mut Output) -> Result<()> {
        while let Some(first) = self.pages.front_mut() {
            let len = first.len.min(to.room());
            to.write(&first.bytes()[..len])?;
            first.start += len;
            first.len -= len;
            let is_packet = first.is_packet;
            if first.len == 0 || is_packet {
                self.spare = self.pages.pop_front().map(|page| page.block);
            }
            if is_packet || to.room() == 0 {
                break;
            }
        }
        Ok(())
    }
}

/// The pipes with names that are open somewhere. There are never many.
static NAMED: Lock<Vec<Arc<Pipe>>> = Lock::new(Vec::new());

impl Pipe {
    fn new(place: Option<(u64, Node)>) -> Arc<Pipe> {
        let state = State {
            pages: VecDeque::new(),
            reserved: 0,
            limit: FIRST_PAGES,
            readers: 0,
            writers: 0,
            readers_seen: 0,
            writers_seen: 0,
            spare: None,
        };
        Arc::new(Pipe {
            state: Lock::new(state),
            readers: Watchers::NEW,
            writers: Watchers::NEW,
            both: Watchers::NEW,
            place,
        })
    }

    /// Tells whoever waits at one of the ends that something is the case now.
    fn notify(&self, events: i32) {
        if events & (POLLIN | POLLHUP) != 0 {
            self.readers.notify(events);
        }
        if events & (POLLOUT | POLLERR) != 0 {
            self.writers.notify(events);
        }
        self.both.notify(events);
    }

    pub fn is_empty(&self) -> bool {
        self.state.lock().pages.is_empty()
    }

    /// How many bytes there are to read.
    pub fn len(&self) -> usize {
        self.state.lock().pages.iter().map(|page| page.len).sum()
    }

    /// How much it can hold, in bytes.
    pub fn capacity(&self) -> usize {
        self.state.lock().limit * PAGE
    }

    /// Changes how much it can hold. Returns the new capacity, which can be more than
    /// was asked for.
    pub fn set_capacity(&self, size: u32) -> Result<usize> {
        if size > 1 << 31 {
            return Err(Error(EINVAL));
        }
        let pages = (size.max(1) as usize).div_ceil(PAGE).next_power_of_two();
        let mut state = self.state.lock();
        if pages > state.limit && pages > MAX_PAGES {
            return Err(Error(EPERM));
        }
        if pages < state.pages.len() + state.reserved {
            return Err(Error(EBUSY));
        }
        let had_room = !state.is_full();
        state.limit = pages;
        let has_room = !state.is_full();
        drop(state);
        if has_room && !had_room {
            self.notify(POLLOUT);
        }
        Ok(pages * PAGE)
    }

    /// Returns what there is. If that is nothing, it waits for more, unless nobody
    /// can write any more.
    pub fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        if to.room() == 0 {
            return Ok(());
        }
        let attempt = || {
            let mut state = self.state.lock();
            if state.pages.is_empty() {
                return match (state.writers, can_wait) {
                    (0, _) => Ok(Some(())),
                    (_, false) => Err(Error(EAGAIN)),
                    _ => Ok(None),
                };
            }
            let was_full = state.is_full();
            let result = state.drain(to);
            let has_room = !state.is_full();
            drop(state);
            if was_full && has_room {
                self.notify(POLLOUT);
            }
            if to.written() == 0 { result.map(Some) } else { Ok(Some(())) }
        };
        self.readers.wait_long(POLLIN, None, attempt).map(drop)
    }

    /// Takes everything, and waits for room in between. Fails with EPIPE if nobody
    /// can read. Whoever calls this has to send the signal. After an error,
    /// `from.taken()` says how much is in the pipe already.
    pub fn write(&self, from: &mut Input, as_packets: bool, can_wait: bool) -> Result<()> {
        if from.left() == 0 {
            return Ok(());
        }
        let attempt = || {
            let before = from.taken();
            let mut state = self.state.lock();
            if state.readers == 0 {
                return Err(Error(EPIPE));
            }
            let is_done = state.fill(from, as_packets);
            drop(state);
            if from.taken() > before {
                self.notify(POLLIN);
            }
            match is_done? {
                true => Ok(Some(())),
                false if can_wait => Ok(None),
                false => Err(Error(EAGAIN)),
            }
        };
        self.writers.wait(POLLOUT, None, attempt).map(drop)
    }

    /// Moves pages to another pipe for `splice`, or copies them for `tee`. Returns how
    /// many bytes that were, or 0 at the end of this pipe. The other one must not be
    /// the same.
    pub fn pass_on(&self, target: &Pipe, len: usize, keep: bool, can_wait: bool) -> Result<usize> {
        loop {
            self.wait_for_data(can_wait)?;
            target.wait_for_room(can_wait)?;
            // Always in the same order, for when somebody else moves data the other way.
            let (mut from, mut to);
            if ptr::from_ref(self) < ptr::from_ref(target) {
                from = self.state.lock();
                to = target.state.lock();
            } else {
                to = target.state.lock();
                from = self.state.lock();
            }
            let was_full = from.is_full();
            let has_ended = from.pages.is_empty() && from.writers == 0;
            let result = move_pages(&mut from, &mut to, len, keep);
            let has_room = !from.is_full();
            drop((from, to));
            if was_full && has_room {
                self.notify(POLLOUT);
            }
            // If it failed, some pages may have moved before that.
            if result != Ok(0) {
                target.notify(POLLIN);
            }
            let moved = result?;
            // If neither is the case, somebody else was faster.
            if moved > 0 || has_ended {
                return Ok(moved);
            }
        }
    }

    /// Waits for room, and keeps up to `pages` pages of it for the caller.
    pub fn reserve(&self, pages: usize, can_wait: bool) -> Result<Reserved<'_>> {
        loop {
            self.wait_for_room(can_wait)?;
            let mut state = self.state.lock();
            let pages = state.limit.saturating_sub(state.pages.len() + state.reserved).min(pages);
            if pages > 0 {
                state.reserved += pages;
                return Ok(Reserved { pipe: self, pages });
            }
        }
    }

    /// Puts back what is left of data that somebody has just read but could not use, for
    /// `splice`.
    pub fn unread(&self, rest: &mut Input) -> Result<()> {
        if rest.left() == 0 {
            return Ok(());
        }
        let mut pages = Vec::new();
        while rest.left() > 0 {
            let mut page = Page { block: Block::new()?, start: 0, len: 0, is_packet: false, can_grow: false };
            let len = rest.left().min(PAGE);
            rest.read(&mut page.room()[..len])?;
            page.len = len;
            pages.try_reserve(1).map_err(|_| Error(ENOMEM))?;
            pages.push(page);
        }
        let mut state = self.state.lock();
        state.pages.try_reserve(pages.len()).map_err(|_| Error(ENOMEM))?;
        for page in pages.into_iter().rev() {
            state.pages.push_front(page);
        }
        drop(state);
        self.notify(POLLIN);
        Ok(())
    }

    /// Waits until something can be written. Fails with EPIPE if nobody can read.
    pub fn wait_for_room(&self, can_wait: bool) -> Result<()> {
        let attempt = || {
            let state = self.state.lock();
            match (state.readers, state.is_full(), can_wait) {
                (0, ..) => Err(Error(EPIPE)),
                (_, true, false) => Err(Error(EAGAIN)),
                (_, true, true) => Ok(None),
                _ => Ok(Some(())),
            }
        };
        self.writers.wait(POLLOUT, None, attempt).map(drop)
    }

    /// Waits until there is something to read. Returns false if there never will be.
    pub fn wait_for_data(&self, can_wait: bool) -> Result<bool> {
        let attempt = || {
            let state = self.state.lock();
            match (state.pages.is_empty(), state.writers, can_wait) {
                (false, ..) => Ok(Some(true)),
                (_, 0, _) => Ok(Some(false)),
                (.., false) => Err(Error(EAGAIN)),
                _ => Ok(None),
            }
        };
        self.readers.wait(POLLIN, None, attempt).map(|result| result == Some(true))
    }
}

/// What `Pipe::pass_on` does, with both pipes locked. `keep` means to copy.
fn move_pages(from: &mut State, to: &mut State, len: usize, keep: bool) -> Result<usize> {
    let mut done = 0;
    let mut index = 0;
    while done < len && !to.is_full() && index < from.pages.len() {
        to.pages.try_reserve(1).map_err(|_| Error(ENOMEM))?;
        let first = &mut from.pages[index];
        let count = first.len.min(len - done);
        if keep {
            to.pages.push_back(first.copy(count)?);
            index += 1;
        } else if count < first.len {
            to.pages.push_back(first.copy(count)?);
            first.start += count;
            first.len -= count;
        } else {
            to.pages.extend(from.pages.pop_front());
        }
        done += count;
    }
    Ok(done)
}

/// Room in a pipe that nobody else can fill, for as long as it takes to get the data for
/// it. That may only come from a socket, which does not take anything back.
pub struct Reserved<'a> {
    pipe: &'a Pipe,
    pages: usize,
}

impl Reserved<'_> {
    pub fn pages(&self) -> usize {
        self.pages
    }

    /// Adds data. In a file, it begins `skew` bytes after the start of a page. On Linux,
    /// the pages of the file are the ones in the pipe, so that is how it gets divided.
    /// There have to be enough pages for all of it.
    pub fn fill(&mut self, mut from: &[u8], mut skew: usize) -> Result<()> {
        while !from.is_empty() {
            let (part, rest) = from.split_at(from.len().min(PAGE - skew));
            let block = Block::new()?;
            unsafe { block.0.copy_from_nonoverlapping(part.as_ptr(), part.len()) };
            let page = Page { block, start: 0, len: part.len(), is_packet: false, can_grow: false };
            let mut state = self.pipe.state.lock();
            state.pages.try_reserve(1).map_err(|_| Error(ENOMEM))?;
            state.pages.push_back(page);
            state.reserved -= 1;
            self.pages -= 1;
            drop(state);
            from = rest;
            skew = 0;
        }
        self.pipe.notify(POLLIN);
        Ok(())
    }
}

/// Others can have the room that is left.
impl Drop for Reserved<'_> {
    fn drop(&mut self) {
        let mut state = self.pipe.state.lock();
        let was_full = state.is_full();
        state.reserved -= self.pages;
        let has_room = !state.is_full();
        drop(state);
        if was_full && has_room {
            self.pipe.notify(POLLOUT);
        }
    }
}

/// An open end of a pipe, or both ends at once. The end closes when this goes away.
pub struct End {
    pub pipe: Arc<Pipe>,
    reads: bool,
    writes: bool,
    /// How many writers there had been when a reader opened the pipe without waiting
    /// for one. Until there is another, the pipe has not ended: it did not begin yet.
    writers_seen: Option<u32>,
}

/// What `End::new` saw of the other side while holding `pipe.state`, before its own end
/// became visible. `End::meet` uses this so a partner that opens and closes in between is
/// never missed.
struct Seen {
    has_reader: bool,
    has_writer: bool,
    readers: u32,
    writers: u32,
}

impl End {
    fn new(pipe: Arc<Pipe>, reads: bool, writes: bool, can_wait: bool) -> Result<(Self, Seen)> {
        let mut state = pipe.state.lock();
        if !can_wait && !reads && writes && state.readers == 0 {
            return Err(Error(ENXIO));
        }
        let seen = Seen {
            has_reader: state.readers > 0,
            has_writer: state.writers > 0,
            readers: state.readers_seen,
            writers: state.writers_seen,
        };
        if reads {
            state.readers += 1;
            state.readers_seen = state.readers_seen.wrapping_add(1);
        }
        if writes {
            state.writers += 1;
            state.writers_seen = state.writers_seen.wrapping_add(1);
        }
        drop(state);
        Ok((End { pipe, reads, writes, writers_seen: None }, seen))
    }

    /// Both ends of a new pipe without a name.
    pub fn pair() -> (End, End) {
        let pipe = Pipe::new(None);
        (End::new(pipe.clone(), true, false, true).unwrap().0, End::new(pipe, false, true, true).unwrap().0)
    }

    /// Opens a pipe with a name. This waits until somebody opens the other end.
    pub fn open(file: &Location, reads: bool, writes: bool, can_wait: bool) -> Result<End> {
        let place = Some((file.device(), file.node));
        let mut named = NAMED.lock();
        let pipe = match named.iter().find(|pipe| pipe.place == place) {
            Some(pipe) => pipe.clone(),
            None if !can_wait && !reads && writes => return Err(Error(ENXIO)),
            None => {
                named.try_reserve(1).map_err(|_| Error(ENOMEM))?;
                let pipe = Pipe::new(place);
                named.push(pipe.clone());
                pipe
            }
        };
        // It counts from here on, so that nobody removes the pipe from the list.
        let (end, seen) = End::new(pipe, reads, writes, can_wait)?;
        drop(named);
        end.meet(can_wait, seen)
    }

    /// Opens a pipe that is open already, through `/proc`. With one that has no name, nobody
    /// waits for the other side, which may be gone for good.
    pub fn open_again(&self, reads: bool, writes: bool, can_wait: bool) -> Result<End> {
        let is_named = self.pipe.place.is_some();
        let (end, seen) = End::new(self.pipe.clone(), reads, writes, can_wait || !is_named)?;
        if is_named {
            return end.meet(can_wait, seen);
        }
        self.pipe.notify(POLLIN | POLLOUT);
        Ok(end)
    }

    /// Waits for the other side, as POSIX says.
    fn meet(mut self, can_wait: bool, seen: Seen) -> Result<End> {
        let pipe = &self.pipe;
        pipe.notify(POLLIN | POLLOUT);
        match (self.reads, self.writes) {
            (true, false) if !can_wait => {
                let state = pipe.state.lock();
                if !seen.has_writer && state.writers == 0 && state.writers_seen == seen.writers {
                    self.writers_seen = Some(seen.writers);
                }
            }
            (true, false) if !seen.has_writer => {
                let result = pipe.readers.wait(POLLIN, None, || {
                    let state = pipe.state.lock();
                    Ok((state.writers > 0 || state.writers_seen != seen.writers).then_some(()))
                });
                if let Err(error) = result {
                    // Check once more and undo our count under one lock, so a partner cannot see
                    // us after we decide to return EINTR, and a meeting already made is kept.
                    let mut state = pipe.state.lock();
                    if state.writers == 0 && state.writers_seen == seen.writers {
                        state.readers -= 1;
                        drop(state);
                        self.reads = false;
                        return Err(error);
                    }
                }
            }
            (false, true) if !seen.has_reader => {
                let result = pipe.writers.wait(POLLOUT, None, || {
                    let state = pipe.state.lock();
                    Ok((state.readers > 0 || state.readers_seen != seen.readers).then_some(()))
                });
                if let Err(error) = result {
                    let mut state = pipe.state.lock();
                    if state.readers == 0 && state.readers_seen == seen.readers {
                        state.writers -= 1;
                        drop(state);
                        self.writes = false;
                        return Err(error);
                    }
                }
            }
            _ => {}
        }
        Ok(self)
    }

    /// Who wants to know when the result of `poll` changes.
    pub fn watchers(&self) -> &Watchers {
        match (self.reads, self.writes) {
            (true, false) => &self.pipe.readers,
            (false, true) => &self.pipe.writers,
            _ => &self.pipe.both,
        }
    }

    /// See `Special::poll`.
    pub fn poll(&self) -> i32 {
        let state = self.pipe.state.lock();
        let mut events = 0;
        if self.reads {
            if !state.pages.is_empty() {
                events |= POLLIN;
            }
            if state.writers == 0 && self.writers_seen != Some(state.writers_seen) {
                events |= POLLHUP;
            }
        }
        if self.writes {
            if !state.is_full() {
                events |= POLLOUT;
            }
            if state.readers == 0 {
                events |= POLLERR;
            }
        }
        events
    }
}

impl Drop for End {
    fn drop(&mut self) {
        let mut state = self.pipe.state.lock();
        state.readers -= self.reads as u32;
        state.writers -= self.writes as u32;
        let events = match (state.readers, state.writers) {
            (_, 0) if self.writes => POLLHUP,
            (0, _) if self.reads => POLLERR,
            _ => 0,
        };
        let is_unused = state.readers == 0 && state.writers == 0;
        if is_unused {
            // Nobody will read this. A pipe with a name starts empty the next time.
            state.pages.clear();
        }
        drop(state);
        self.pipe.notify(events);
        if is_unused && self.pipe.place.is_some() {
            let mut named = NAMED.lock();
            let state = self.pipe.state.lock();
            // Somebody may have opened it again in the meantime.
            if state.readers == 0 && state.writers == 0 {
                named.retain(|pipe| !Arc::ptr_eq(pipe, &self.pipe));
            }
        }
    }
}
