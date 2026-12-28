//! The memory for pages, and which page gives way when there is not enough.

use alloc::alloc::{alloc, dealloc};
use alloc::boxed::Box;
use alloc::vec::Vec;
use core::alloc::Layout;
use core::cell::Cell;
use core::ops::Deref;
use core::ptr::NonNull;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};
use wci_file_system::{Error, Result};

/// The cache knows stores in pieces of this size.
pub const PAGE: usize = 4096;

/// Memory comes in pieces for this many pages. Pages that are read together are then usually next
/// to each other.
const CHUNK: usize = 64;
const CHUNK_LAYOUT: Layout = match Layout::from_size_align(CHUNK * PAGE, PAGE) {
    Ok(layout) => layout,
    Err(_) => panic!(),
};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    /// Holds nothing.
    Free,
    /// The disk's thread will fill it.
    Loading,
    /// No longer belongs to a store, but somebody may still look at it.
    Left,
    /// The same as on the disk.
    Clean,
    /// Newer than the disk, and in its store's list of changed pages.
    Changed,
    /// In a queue, so its contents must stay as they are.
    Queued,
    /// In a queue, but its store has newer contents for this page elsewhere.
    Replaced,
    /// Belongs to a store that has no disk.
    Kept,
}

/// Whether a page has its contents yet. Threads sleep on this.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Progress {
    Loading,
    Loaded,
    Broken,
}

/// The memory for one page.
pub struct Frame {
    data: NonNull<u8>,
    // These five are only used with the cache locked.
    pub status: Cell<Status>,
    pub store: Cell<u32>,
    pub page: Cell<u32>,
    /// How many threads write to it at the moment.
    pub writers: Cell<u32>,
    /// How often it was used, up to 2. See `find_old`.
    uses: Cell<u32>,
    /// How many threads wait for the contents, or copy from or to them. This only goes up with the
    /// cache locked. While it is not 0, nobody takes the memory for something else.
    pins: AtomicU32,
    pub progress: AtomicU32,
}

impl Frame {
    pub fn data(&self) -> *mut u8 {
        self.data.as_ptr()
    }

    pub fn pin(&self) {
        self.pins.fetch_add(1, SeqCst);
    }

    pub fn unpin(&self) {
        self.pins.fetch_sub(1, SeqCst);
    }

    pub fn pins(&self) -> u32 {
        self.pins.load(SeqCst)
    }

    pub fn is_pinned(&self) -> bool {
        self.pins() > 0
    }

    pub fn touch(&self) {
        self.uses.set((self.uses.get() + 1).min(2));
    }

    pub fn set_progress(&self, progress: Progress) {
        self.progress.store(progress as u32, SeqCst);
    }

    /// Fills the page with zeros.
    pub fn clear(&self) {
        unsafe { self.data().write_bytes(0, PAGE) };
    }

    pub fn copy_from(&self, other: &Frame) {
        unsafe { self.data().copy_from_nonoverlapping(other.data(), PAGE) };
    }
}

/// Points to a frame. A frame stays where it is for as long as it is in use.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct FrameRef(NonNull<Frame>);

// The cells in a frame are only used with the cache locked, as described there.
unsafe impl Send for FrameRef {}

impl Deref for FrameRef {
    type Target = Frame;
    fn deref(&self) -> &Frame {
        unsafe { self.0.as_ref() }
    }
}

type Chunk = Box<[Frame]>;

pub struct Frames {
    chunks: Vec<Chunk>,
    /// The last one is used first.
    free: Vec<FrameRef>,
    /// Where `find_old` goes on.
    hand: usize,
    /// How many pages belong to stores without a disk.
    kept: usize,
    /// How many pages of other stores to have at most, if possible.
    pub limit: usize,
    #[cfg(test)]
    pub fail_alloc: bool,
}

unsafe impl Send for Frames {}

fn free_chunk(chunk: &Chunk) {
    unsafe { dealloc(chunk[0].data(), CHUNK_LAYOUT) };
}

impl Frames {
    pub fn new(limit: usize) -> Self {
        Frames {
            chunks: Vec::new(),
            free: Vec::new(),
            hand: 0,
            kept: 0,
            limit,
            #[cfg(test)]
            fail_alloc: false,
        }
    }

    fn total(&self) -> usize {
        self.chunks.len() * CHUNK
    }

    /// How many pages hold something.
    pub fn in_use(&self) -> usize {
        self.total() - self.free.len()
    }

    fn at(&self, index: usize) -> FrameRef {
        FrameRef(NonNull::from(&self.chunks[index / CHUNK][index % CHUNK]))
    }

    pub fn iter(&self) -> impl Iterator<Item = FrameRef> {
        (0..self.total()).map(|index| self.at(index))
    }

    /// Returns memory for a page, with undefined contents. If it held another page until now,
    /// `forget` learns which one, and has to take it out of its store.
    pub fn take(
        &mut self,
        store: u32,
        page: u32,
        status: Status,
        mut forget: impl FnMut(u32, u32),
    ) -> Result<FrameRef> {
        let mut find_old = |frames: &mut Self| {
            let frame = frames.find_old()?;
            if frame.status.get() == Status::Clean {
                forget(frame.store.get(), frame.page.get());
            }
            Some(frame)
        };
        // If too many pages were needed at the same time once, their number has to go down again.
        if self.in_use() - self.kept > self.limit
            && let Some(frame) = find_old(self)
        {
            self.give_back(frame);
        }
        let is_full = self.in_use() - self.kept >= self.limit && status != Status::Kept;
        let frame = match is_full.then(|| find_old(self)).flatten() {
            Some(frame) => frame,
            // If all pages are in use or not written yet, it takes more than the limit.
            None => {
                if self.free.is_empty() {
                    self.add_chunk()?;
                }
                self.free.pop().ok_or(Error::OUT_OF_MEMORY)?
            }
        };
        self.kept += usize::from(status == Status::Kept);
        frame.store.set(store);
        frame.page.set(page);
        frame.status.set(status);
        frame.uses.set(0);
        let is_loading = status == Status::Loading;
        frame.set_progress(if is_loading { Progress::Loading } else { Progress::Loaded });
        Ok(frame)
    }

    /// Finds a page that nobody has used for a while. This goes around in circles. A page that was
    /// used again since the last time gets another chance. One that was only used once does not,
    /// and that is what most pages are after somebody read a large file from front to back.
    fn find_old(&mut self) -> Option<FrameRef> {
        for _ in 0..2 * self.total() {
            let frame = self.at(self.hand);
            self.hand = (self.hand + 1) % self.total();
            if frame.is_pinned() {
                continue;
            }
            match frame.status.get() {
                Status::Left => return Some(frame),
                Status::Clean if frame.uses.replace(1) < 2 => return Some(frame),
                _ => {}
            }
        }
        None
    }

    fn add_chunk(&mut self) -> Result<()> {
        #[cfg(test)]
        if self.fail_alloc {
            return Err(Error::OUT_OF_MEMORY);
        }
        let memory = NonNull::new(unsafe { alloc(CHUNK_LAYOUT) }).ok_or(Error::OUT_OF_MEMORY)?;
        let frame = |index| Frame {
            data: unsafe { memory.add(index * PAGE) },
            status: Cell::new(Status::Free),
            store: Cell::new(0),
            page: Cell::new(0),
            writers: Cell::new(0),
            uses: Cell::new(0),
            pins: AtomicU32::new(0),
            progress: AtomicU32::new(Progress::Loaded as u32),
        };
        let first = self.total();
        self.chunks.push((0..CHUNK).map(frame).collect());
        for index in (first..self.total()).rev() {
            self.free.push(self.at(index));
        }
        Ok(())
    }

    /// Takes back the memory of a page that no longer belongs to a store.
    pub fn give_back(&mut self, frame: FrameRef) {
        self.kept -= usize::from(frame.status.get() == Status::Kept);
        if frame.is_pinned() {
            frame.status.set(Status::Left);
        } else {
            frame.status.set(Status::Free);
            self.free.push(frame);
        }
    }

    /// Gives memory back that holds nothing. What cannot be given back becomes zeros.
    pub fn shrink(&mut self) {
        let is_used = |frame: &Frame| frame.status.get() != Status::Free;
        self.free.clear();
        self.hand = 0;
        self.chunks.retain(|chunk| {
            let is_needed = chunk.iter().any(is_used);
            if !is_needed {
                free_chunk(chunk);
            }
            is_needed
        });
        self.free = self.iter().filter(|frame| !is_used(frame)).collect();
        self.free.reverse();
        self.free.iter().for_each(|frame| frame.clear());
    }
}

impl Drop for Frames {
    fn drop(&mut self) {
        self.chunks.iter().for_each(free_chunk);
    }
}
