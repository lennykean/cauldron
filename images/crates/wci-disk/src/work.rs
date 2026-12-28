//! What the disk's thread does.

use crate::frames::{FrameRef, PAGE};
use crate::queue::{Step, Urgent};
use crate::state::{State, start_of};
use crate::{Cache, System};
use alloc::vec::Vec;
use core::slice::{from_raw_parts, from_raw_parts_mut};
use wci_file_system::{Error, Result};
use wci_files::Lock;

enum Job {
    Load {
        store: u32,
        first: u32,
        frames: Vec<FrameRef>,
    },
    Grow {
        store: u32,
        needed: Option<u64>,
        better: u64,
    },
    /// The first step of a queue.
    Step {
        queue: usize,
        step: Step,
    },
}

impl State {
    fn next_job(&mut self) -> Option<Job> {
        match self.urgent.pop_front() {
            Some(Urgent::Load { store, first, count }) => {
                Some(Job::Load { store, first, frames: self.loading(store, first, count) })
            }
            Some(Urgent::Grow { store, needed, better }) => {
                Some(Job::Grow { store, needed, better })
            }
            None => self.next_step(),
        }
    }

    /// Queues that somebody waits for come first. Otherwise they take turns.
    fn next_step(&mut self) -> Option<Job> {
        let count = self.queues.len();
        let turns = (0..count).map(|turn| (self.next_queue + turn) % count);
        let is_ready = |index: &usize| self.queues[*index].as_ref().is_some_and(|q| q.is_ready());
        let ready = turns.filter(is_ready);
        let index = ready.min_by_key(|index| self.queues[*index].as_ref().unwrap().waiting == 0)?;
        self.next_queue = index + 1;
        let step = self.queues[index].as_mut()?.begin()?;
        Some(Job::Step { queue: index, step })
    }

    fn finish_grow(&mut self, store: u32, is_needed: bool, result: Result<u64>) {
        let Ok(store) = self.store(store) else { return };
        store.is_growing = false;
        // If somebody needs more room by now, this was not an answer to them.
        store.attempts = store.attempts.wrapping_add(is_needed as u32);
        store.grow_error = result.err();
        store.room = result.unwrap_or(store.room);
    }

    /// Returns whether somebody may have waited for this.
    fn end_step(&mut self, queue: usize, step: Step, result: Result<()>) -> bool {
        let was_behind = self.is_behind();
        if let Err(error) = result {
            if let Some(queue) = &mut self.queues[queue] {
                queue.fail(step, error);
            }
            return true;
        }
        self.finish_step(&step);
        let Some(queue) = &mut self.queues[queue] else { return true };
        queue.finish();
        let is_last = queue.is_empty();
        is_last || matches!(step, Step::Flush { .. }) || was_behind && !self.is_behind()
    }
}

/// Whether some pages are next to each other in memory.
fn are_neighbours(pages: &[FrameRef]) -> bool {
    pages.windows(2).all(|pair| pair[0].data().wrapping_add(PAGE) == pair[1].data())
}

impl<S: System> Cache<S> {
    /// Carries out one request, if there is one. Only the disk's thread can do this. Returns false if
    /// there is nothing to do.
    pub fn work(&self) -> bool {
        let Some(job) = self.state.with(|state| state.next_job()) else { return false };
        match job {
            Job::Load { store, first, frames } => {
                let result = self.read_pages(store, first, &frames);
                self.state.with(|state| {
                    state.counts.reads += 1;
                    state.counts.read += (frames.len() * PAGE) as u64;
                    state.finish_load(&frames, result.is_ok());
                });
                for frame in frames.iter().filter(|frame| frame.is_pinned()) {
                    self.system.wake(&frame.progress);
                }
            }
            Job::Grow { store, needed, better } => {
                let attempt = |size| self.system.resize(store, size).map(|()| size);
                let result = attempt(better).or_else(|error| needed.map_or(Err(error), attempt));
                self.state.with(|state| state.finish_grow(store, needed.is_some(), result));
                self.tell_news();
            }
            Job::Step { queue, step } => {
                let result = self.carry_out(&step);
                if self.state.with(|state| {
                    let (writes, written, flushes) = match &step {
                        Step::Pages { frames, .. } => (1, frames.len() * PAGE, 0),
                        Step::Bytes { data, .. } => (1, data.len(), 0),
                        Step::Flush { .. } => (0, 0, 1),
                        Step::Shrink { .. } => (0, 0, 0),
                    };
                    state.counts.writes += writes;
                    state.counts.written += written as u64;
                    state.counts.flushes += flushes;
                    state.end_step(queue, step, result)
                }) {
                    self.tell_news();
                }
            }
        }
        true
    }

    fn carry_out(&self, step: &Step) -> Result<()> {
        match step {
            Step::Pages { store, first, frames } => self.write_pages(*store, *first, frames),
            Step::Bytes { store, position, data } => self.system.write(*store, *position, data),
            Step::Flush { store } => self.system.flush(*store),
            Step::Shrink { store } => {
                if let Some(size) = self.state.with(|state| state.begin_shrink(*store)) {
                    // If it does not work, the file is only longer than it has to be.
                    let _ = self.system.resize(*store, size);
                }
                Ok(())
            }
        }
    }

    /// Returns room for some pages.
    #[allow(clippy::mut_from_ref)] // Only the disk's thread calls this, and never twice at a time.
    fn buffer(&self, pages: usize) -> &mut [u8] {
        let buffer = unsafe { &mut *self.buffer.get() };
        if buffer.len() < pages * PAGE {
            buffer.resize(pages * PAGE, 0);
        }
        &mut buffer[..pages * PAGE]
    }

    fn read_pages(&self, store: u32, first: u32, frames: &[FrameRef]) -> Result<()> {
        let Some(start) = frames.first() else { return Err(Error::IO) };
        let is_direct = are_neighbours(frames);
        // Nobody else touches these pages before they are loaded.
        let to = match is_direct {
            true => unsafe { from_raw_parts_mut(start.data(), frames.len() * PAGE) },
            false => self.buffer(frames.len()),
        };
        let read = self.system.read(store, start_of(first), to)?;
        to[read..].fill(0);
        if !is_direct {
            for (frame, page) in frames.iter().zip(to.as_chunks::<PAGE>().0) {
                unsafe { frame.data().copy_from_nonoverlapping(page.as_ptr(), PAGE) };
            }
        }
        Ok(())
    }

    fn write_pages(&self, store: u32, first: u32, frames: &[FrameRef]) -> Result<()> {
        let Some(start) = frames.first() else { return Ok(()) };
        // Nobody changes pages that are in a queue.
        let from = match are_neighbours(frames) {
            true => unsafe { from_raw_parts(start.data(), frames.len() * PAGE) },
            false => {
                let buffer = self.buffer(frames.len());
                for (frame, page) in frames.iter().zip(buffer.as_chunks_mut::<PAGE>().0) {
                    page.copy_from_slice(unsafe { from_raw_parts(frame.data(), PAGE) });
                }
                buffer
            }
        };
        self.system.write(store, start_of(first), from)
    }
}
