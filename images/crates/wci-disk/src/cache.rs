//! The cache as all threads see it: reading and writing stores through pages in memory.

use crate::frames::{FrameRef, PAGE, Progress};
use crate::queue::Urgent;
use crate::state::State;
use crate::{Counts, Kind, Limits, System};
use alloc::vec::Vec;
use core::cell::UnsafeCell;
use core::mem::take;
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use wci_file_system::{Error, Result};
use wci_files::Lock;

/// The size that a store can have, because pages have 32-bit numbers.
const MOST_BYTES: u64 = (u32::MAX as u64) * PAGE as u64;

/// The file of a store grows by a quarter, but by at least and at most this much.
pub(crate) const GROW_AT_LEAST: u64 = 1 << 20;
const GROW_AT_MOST: u64 = 64 << 20;

fn growth(size: u64) -> u64 {
    (size / 4).clamp(GROW_AT_LEAST, GROW_AT_MOST)
}

/// How long the disk's thread sleeps when it needs something from another thread.
const SHORT: Option<u32> = Some(1);

/// How often a flush tries again on a full disk, and how long it waits in between, in milliseconds.
const ROOM_TRIES: u32 = 100;
const ROOM_PAUSE: u32 = 200;

static ZEROS: [u8; PAGE] = [0; PAGE];

/// Pages of stores in memory, shared by all threads.
pub struct Cache<S: System> {
    pub(crate) system: S,
    pub(crate) state: S::Lock<State>,
    /// Changes when the disk's thread gets something to do. It sleeps on this.
    bell: AtomicU32,
    is_changed: AtomicBool,
    /// Changes when the disk's thread has done something that others may wait for, except for
    /// loading pages. How many threads sleep on it.
    news: AtomicU32,
    waiting: AtomicU32,
    /// Room for pages that are not next to each other in memory. Only for the disk's thread.
    pub(crate) buffer: UnsafeCell<Vec<u8>>,
}

// The buffer is only used by one thread.
unsafe impl<S: System> Sync for Cache<S> {}

impl<S: System> Cache<S> {
    pub fn new(system: S, limits: Limits) -> Self {
        Cache {
            system,
            state: Lock::new(State::new(limits)),
            bell: AtomicU32::new(0),
            is_changed: AtomicBool::new(false),
            news: AtomicU32::new(0),
            waiting: AtomicU32::new(0),
            buffer: UnsafeCell::new(Vec::new()),
        }
    }

    pub fn system(&self) -> &S {
        &self.system
    }

    /// Changes the limits. If there are more pages than that, they go when others need the memory.
    pub fn set_limits(&self, limits: Limits) {
        self.state.with(|state| state.set_limits(limits));
    }

    pub fn counts(&self) -> Counts {
        self.state.with(|state| state.counts())
    }

    /// Changes something, and wakes the disk's thread if there is something to do for it.
    pub(crate) fn change<R>(&self, act: impl FnOnce(&mut State) -> R) -> R {
        let (result, is_new) = self.state.with(|state| (act(state), take(&mut state.is_new)));
        if is_new {
            self.ring();
        }
        result
    }

    // --- Stores -------------------------------------------------------------------------

    // Only the disk's thread adds and removes stores. See also `CachedStore`.

    /// A number that no store has.
    pub fn free_number(&self) -> u32 {
        self.state.with(|state| state.free_number())
    }

    /// Adds a store whose file has this size. If its writes depend on those of another store, that
    /// one is its partner.
    pub(crate) fn add_store(&self, number: u32, kind: Kind, size: u64, partner: Option<u32>) {
        self.state.with(|state| state.add_store(number, kind, size, partner));
    }

    /// Forgets a store. Whatever was not written yet is lost.
    pub(crate) fn remove_store(&self, number: u32) {
        self.state.with(|state| state.remove_store(number));
        self.tell_news();
    }

    /// The file of a store has other contents now, and this size, because the memory of the whole
    /// machine is one from before. Nobody may be in the middle of reading or writing.
    pub fn start_again(&self, store: u32, size: u64) {
        self.state.with(|state| state.start_again(store, size));
    }

    pub fn size(&self, store: u32) -> Result<u64> {
        self.state.with(|state| {
            let store = state.store(store)?;
            Ok(if store.kind == Kind::Direct { store.room } else { store.size })
        })
    }

    /// Makes a store larger. The new part contains zeros. Fails if the disk is full.
    pub fn grow(&self, number: u32, size: u64) -> Result<()> {
        self.make_room(number, size.next_multiple_of(PAGE as u64))?;
        self.state.with(|state| {
            let store = state.store(number)?;
            store.size = store.size.max(size);
            Ok(())
        })
    }

    /// Lets the file of a store become shorter, as soon as everything written so far has reached the disk.
    pub fn shrink(&self, number: u32, size: u64) -> Result<()> {
        self.change(|state| state.add_shrink(number, size))
    }

    /// Makes sure that the file of a store has at least the size `needed`. It grows in large steps, and
    /// the next step begins when half of the last one is used. So those who write have to wait only if
    /// they are faster than the disk's thread, which can take long to wake up on a busy PC.
    fn make_room(&self, number: u32, needed: u64) -> Result<()> {
        if needed > MOST_BYTES {
            return Err(Error::TOO_LARGE);
        }
        let growth = growth(needed);
        let better = (needed + growth).next_multiple_of(GROW_AT_LEAST).min(MOST_BYTES);
        let mut attempts = None;
        self.wait_for(|state| {
            let store = state.store(number)?;
            if !store.kind.has_file() {
                return Ok(Some(()));
            }
            let is_enough = needed <= store.room;
            if is_enough {
                store.claimed = store.claimed.max(needed);
            }
            // Once it did not work, only somebody who needs the room tries again.
            if is_enough && (store.room - needed >= growth / 2 || store.grow_error.is_some()) {
                return Ok(Some(()));
            }
            // Only an error from after the first question counts.
            let is_answered = attempts.is_some_and(|before| before != store.attempts);
            if let Some(error) = store.grow_error.filter(|_| is_answered) {
                return Err(error);
            }
            attempts.get_or_insert(store.attempts);
            if !store.is_growing {
                store.is_growing = true;
                let needed = (!is_enough).then_some(needed);
                state.urgent.push_back(Urgent::Grow { store: number, needed, better });
                state.is_new = true;
            }
            Ok(is_enough.then_some(()))
        })
    }

    // --- Reading and writing --------------------------------------------------------------

    /// Passes the contents of a store to `copy`, piece by piece. Returns fewer bytes only at the end
    /// of the store.
    pub fn read(
        &self,
        store: u32,
        position: u64,
        len: usize,
        mut copy: impl FnMut(*const u8, usize) -> Result<()>,
    ) -> Result<usize> {
        let mut done = 0;
        while done < len {
            let from = position + done as u64;
            let (batch, mut left) = self.change(|state| state.find(store, from, len - done))?;
            if left == 0 {
                break;
            }
            let mut offset = (from % PAGE as u64) as usize;
            for (frame, _) in batch.iter() {
                let data = match &frame {
                    Some(frame) => {
                        self.wait_until_loaded(frame)?;
                        frame.data().cast_const()
                    }
                    None => ZEROS.as_ptr(),
                };
                let part = left.min(PAGE - offset);
                copy(unsafe { data.add(offset) }, part)?;
                (done, left, offset) = (done + part, left - part, 0);
            }
        }
        Ok(done)
    }

    /// Gets the new contents of a store from `copy`, piece by piece.
    pub fn write(
        &self,
        store: u32,
        position: u64,
        len: usize,
        mut copy: impl FnMut(*mut u8, usize) -> Result<()>,
    ) -> Result<()> {
        let end = position + len as u64;
        // Pages are written as a whole.
        self.make_room(store, end.next_multiple_of(PAGE as u64))?;
        let mut position = position;
        while position < end {
            // `prepare` was before this, but a single write can be larger than all the memory.
            let batch = self.wait_for(|state| {
                if state.is_far_behind() && state.store(store)?.kind.has_file() {
                    return state.catch_up().map(|()| None);
                }
                state.find_to_write(store, position, end).map(Some)
            })?;
            let (mut filled, mut result) = (0, Ok(()));
            for (frame, is_new) in batch.iter() {
                let Some(frame) = frame else { break };
                let offset = (position % PAGE as u64) as usize;
                let part = (end - position).min((PAGE - offset) as u64) as usize;
                if !is_new {
                    result = self.wait_until_loaded(&frame);
                }
                result = result.and_then(|()| copy(unsafe { frame.data().add(offset) }, part));
                if result.is_err() {
                    break;
                }
                if is_new {
                    self.announce(&frame, Progress::Loaded, 1);
                }
                position += part as u64;
                filled += 1;
            }
            let (finished, released_writer) = self.change(|state| {
                let mut released = false;
                let finished = state.finish_write(store, &batch, filled, position, &mut released);
                (finished, released)
            });
            if released_writer {
                self.tell_news();
            }
            finished?;
            result?;
        }
        Ok(())
    }

    /// Reads a store without pages. Only the disk's thread can do that, and only before anything is
    /// written.
    pub fn read_directly(&self, store: u32, position: u64, to: &mut [u8]) -> Result<usize> {
        self.system.read(store, position, to)
    }

    /// Writes to a store without pages.
    pub fn write_directly(&self, store: u32, position: u64, from: &[u8]) -> Result<()> {
        self.make_room(store, position + from.len() as u64)?;
        self.change(|state| state.write_directly(store, position, from))
    }

    /// Forgets some bytes that nobody needs any more. What they are after that is undefined.
    pub fn discard(&self, store: u32, position: u64, len: u64) -> Result<()> {
        let first = position.div_ceil(PAGE as u64);
        let end = (position + len) / PAGE as u64;
        self.state
            .with(|state| state.discard(store, first as u32, end.saturating_sub(first) as u32))
    }

    /// Forgets all pages that are the same as on the disk, and gives their memory back.
    pub fn drop_clean(&self) {
        self.state.with(|state| state.drop_clean());
    }

    // --- Order ------------------------------------------------------------------------------

    /// Moves everything that was written to a store so far to its queue.
    pub fn hand_over(&self, store: u32) -> Result<()> {
        self.change(|state| state.hand_over(store))
    }

    /// Makes sure that everything written to a store so far is safe before anything that is written
    /// later to this store or its partner reaches the disk. This does not wait.
    pub fn fence(&self, store: u32) -> Result<()> {
        self.change(|state| state.add_flush(store))
    }

    /// Returns when everything written to a store so far is safe, also if the PC loses power.
    ///
    /// Databases treat an error here as the end, because on many systems the data is gone then. Here it
    /// is not: a step that failed stays in its queue. And a full disk often has room again a moment
    /// later. So whoever wants this waits for a while first. The disk's thread cannot wait, because
    /// everybody else needs it.
    pub fn flush(&self, store: u32) -> Result<()> {
        let last = self.change(|state| {
            state.add_flush(store)?;
            Ok::<_, Error>(state.queue(store)?.last())
        })?;
        for _ in 0..ROOM_TRIES {
            match self.wait_for_step(store, last) {
                Err(Error::NO_SPACE) if !self.system.is_disk_thread() => {
                    self.system.sleep_while(&AtomicU32::new(0), 0, Some(ROOM_PAUSE));
                }
                result => return result,
            }
        }
        self.wait_for_step(store, last)
    }

    fn wait_for_step(&self, store: u32, last: u32) -> Result<()> {
        self.change(|state| {
            let queue = state.queue(store)?;
            queue.waiting += 1;
            // If the disk did not work the last time, this is a good moment to try again.
            let is_broken = queue.error.take().is_some();
            state.is_new |= is_broken;
            Ok::<_, Error>(())
        })?;
        let result = self.wait_for(|state| {
            let queue = state.queue(store)?;
            match queue.error {
                _ if queue.has_done(last) => Ok(Some(())),
                Some(error) => Err(error),
                None => Ok(None),
            }
        });
        self.state.with(|state| state.queue(store).map(|queue| queue.waiting -= 1))?;
        result
    }

    /// Has to come before a change to a file system, while nobody else waits for this thread. If too
    /// much is not written yet, it waits until the disk's thread has caught up.
    pub fn prepare(&self) -> Result<()> {
        if !self.is_changed.load(SeqCst) && !self.is_changed.swap(true, SeqCst) {
            self.ring();
        }
        if !self.state.with(|state| state.is_behind()) {
            return Ok(());
        }
        self.wait_for(|state| match state.is_behind() {
            true => state.catch_up().map(|()| None),
            false => Ok(Some(())),
        })
    }

    /// Whether anything was changed since the last time that this was called. The disk's thread is
    /// woken up when that becomes true.
    pub fn take_changed(&self) -> bool {
        self.is_changed.swap(false, SeqCst)
    }

    /// Whether the next `take_changed` says yes.
    pub fn has_changed(&self) -> bool {
        self.is_changed.load(SeqCst)
    }

    /// Returns when the disk's thread has written everything that was changed before this. It does not
    /// wait for later changes, and does not flush.
    pub fn finish_writing(&self) -> Result<()> {
        self.try_again();
        let (handed, ends) = self.change(|state| {
            let handed = state.hand_over_all();
            let ends: Vec<_> =
                state.queues.iter().map(|queue| queue.as_ref().map(|queue| queue.last())).collect();
            (handed, ends)
        });
        let waited = self.wait_for(|state| {
            for (queue, end) in state.queues.iter().zip(&ends) {
                let (Some(queue), Some(end)) = (queue, end) else { continue };
                if queue.has_done(*end) {
                    continue;
                }
                return queue.error.map_or(Ok(None), Err);
            }
            Ok(Some(()))
        });
        waited.and(handed)
    }

    /// Tries again to write what did not work before.
    pub fn try_again(&self) {
        self.change(|state| {
            for queue in state.queues.iter_mut().flatten() {
                state.is_new |= queue.error.take().is_some();
            }
        });
    }

    // --- Waiting ------------------------------------------------------------------------------

    /// Asks again and again, whenever the disk's thread has done something.
    fn wait_for<R>(&self, mut ask: impl FnMut(&mut State) -> Result<Option<R>>) -> Result<R> {
        loop {
            let news = self.news.load(SeqCst);
            let result = self.change(|state| {
                let result = ask(state)?;
                state.counts.waits += u64::from(result.is_none());
                Ok::<_, Error>(result)
            })?;
            if let Some(result) = result {
                return Ok(result);
            }
            if self.system.is_disk_thread() {
                self.help(&self.news, news);
            } else {
                self.waiting.fetch_add(1, SeqCst);
                self.system.sleep_while(&self.news, news, None);
                self.waiting.fetch_sub(1, SeqCst);
            }
        }
    }

    /// The disk's thread does not wait for a request, but carries it out. If there is none, another
    /// thread has to do something first.
    fn help(&self, word: &AtomicU32, value: u32) {
        if !self.work() {
            self.system.sleep_while(word, value, SHORT);
        }
    }

    fn wait_until_loaded(&self, frame: &FrameRef) -> Result<()> {
        loop {
            let progress = frame.progress.load(SeqCst);
            if progress == Progress::Loaded as u32 {
                return Ok(());
            }
            if progress == Progress::Broken as u32 {
                return Err(Error::IO);
            }
            if self.system.is_disk_thread() {
                self.help(&frame.progress, progress);
            } else {
                self.system.sleep_while(&frame.progress, progress, None);
            }
        }
    }

    /// Tells those who wait for a page about it. The thread itself has pinned it this many times.
    pub(crate) fn announce(&self, frame: &FrameRef, progress: Progress, own_pins: u32) {
        frame.set_progress(progress);
        if frame.pins() > own_pins {
            self.system.wake(&frame.progress);
        }
    }

    pub(crate) fn tell_news(&self) {
        self.news.fetch_add(1, SeqCst);
        if self.waiting.load(SeqCst) > 0 {
            self.system.wake(&self.news);
        }
    }

    /// The word that the disk's thread sleeps on, for those who cannot call `ring` or `sleep`. To ring,
    /// they add 1 to it, and then wake whoever sleeps on it. To sleep, they read it, call `work` until
    /// there is nothing left to do, and sleep while it has the same value.
    pub fn bell(&self) -> &AtomicU32 {
        &self.bell
    }

    /// Wakes the disk's thread. It then returns from `sleep`.
    pub fn ring(&self) {
        self.bell.fetch_add(1, SeqCst);
        self.system.wake(&self.bell);
    }

    /// For the disk's thread: sleeps until somebody rings, but not longer than this. It has to read
    /// the bell before it looks for something to do, and pass that here. If somebody has rung since
    /// then, this returns at once: whoever came after the look is not missed.
    pub fn sleep(&self, seen: u32, milliseconds: Option<u32>) {
        self.system.sleep_while(&self.bell, seen, milliseconds);
    }
}

#[cfg(test)]
mod tests {
    use crate::threads::{DiskThread, add_store, new_cache};
    use crate::{Kind, Limits, PAGE};
    use alloc::vec;
    use alloc::vec::Vec;
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread;
    use std::time::Duration;
    use wci_file_system::{Error, Result};
    use wci_files::{Lock, Store};

    #[derive(Clone, Default)]
    struct Mem(Arc<Mutex<Vec<u8>>>);

    impl Store for Mem {
        fn read(&self, position: u64, to: &mut [u8]) -> Result<usize> {
            let data = self.0.lock().unwrap();
            let rest = data.get(position as usize..).unwrap_or_default();
            let len = rest.len().min(to.len());
            to[..len].copy_from_slice(&rest[..len]);
            Ok(len)
        }
        fn write(&self, position: u64, from: &[u8]) -> Result<()> {
            self.0.lock().unwrap()[position as usize..][..from.len()].copy_from_slice(from);
            Ok(())
        }
        fn size(&self) -> Result<u64> {
            Ok(self.0.lock().unwrap().len() as u64)
        }
        fn resize(&self, size: u64) -> Result<()> {
            self.0.lock().unwrap().resize(size as usize, 0);
            Ok(())
        }
        fn flush(&self) -> Result<()> {
            Ok(())
        }
    }

    #[test]
    fn prepare_waits_for_active_writer_when_copy_fails_instead_of_hanging_or_failing() {
        // Fill all 64 frames in the single allocated chunk: 60 Kept + 4 Changed (unwritten > 2).
        let limits = Limits { size: 64 * PAGE, unwritten: 2 * PAGE };
        let cache = new_cache(limits);
        let _disk = DiskThread::start(&cache, || {});
        let kept = add_store(&cache, Kind::Memory, Mem::default(), None).unwrap();
        let store = add_store(&cache, Kind::Cached { ahead: 0 }, Mem::default(), None).unwrap();

        kept.write(0, &vec![1u8; 60 * PAGE]).unwrap();
        store.write(0, &vec![2u8; 4 * PAGE]).unwrap();

        // Exhaust free frames and make any further chunk allocation fail (as in Wasm OOM).
        cache.state.with(|state| state.set_fail_alloc(true));

        // Hold writers > 0 on all 4 changed pages so hand_over_all fails to copy while active.
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let writer_cache = cache.clone();
        let store_num = store.number();
        let writer = thread::spawn(move || {
            let mut signaled = false;
            let _ = writer_cache.write(store_num, 0, 4 * PAGE, |_, _| {
                if !signaled {
                    signaled = true;
                    entered_tx.send(()).unwrap();
                    let _ = release_rx.recv();
                }
                Ok(())
            });
        });

        entered_rx.recv().unwrap();
        let (done_tx, done_rx) = mpsc::channel();
        let preparer_cache = cache.clone();
        let preparer = thread::spawn(move || {
            let _ = done_tx.send(preparer_cache.prepare());
        });

        // prepare() should wait for the writer to finish rather than returning spurious ENOMEM,
        // then wake via finish_write's tell_news() and flush all 4 pages without copying.
        thread::sleep(Duration::from_millis(100));
        assert!(
            done_rx.try_recv().is_err(),
            "prepare should wait while the writer holds the pages"
        );
        release_tx.send(()).unwrap();
        writer.join().unwrap();

        let result = done_rx.recv_timeout(Duration::from_secs(2));
        if result.is_err() {
            cache.state.with(|state| state.set_fail_alloc(false));
            let _ = store.hand_over();
            let _ = preparer.join();
            panic!("Cache::prepare hung forever after active writer finished");
        }
        preparer.join().unwrap();
        assert_eq!(result.unwrap(), Ok(()));
    }

    #[test]
    fn finish_writing_writes_other_pages_before_returning_copy_error() {
        let limits = Limits { size: 64 * PAGE, unwritten: 2 * PAGE };
        let cache = new_cache(limits);
        let _disk = DiskThread::start(&cache, || {});
        let kept = add_store(&cache, Kind::Memory, Mem::default(), None).unwrap();
        let backing = Mem::default();
        let store = add_store(&cache, Kind::Cached { ahead: 0 }, backing.clone(), None).unwrap();

        kept.write(0, &vec![1u8; 60 * PAGE]).unwrap();
        store.write(0, &vec![7u8; 4 * PAGE]).unwrap();
        cache.state.with(|state| state.set_fail_alloc(true));

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let writer_cache = cache.clone();
        let store_num = store.number();
        let writer = thread::spawn(move || {
            let _ = writer_cache.write(store_num, 0, PAGE, |_, _| {
                entered_tx.send(()).unwrap();
                let _ = release_rx.recv();
                Ok(())
            });
        });

        entered_rx.recv().unwrap();
        let result = cache.finish_writing();
        // Pages 1..3 had no active writers and must already be written to backing before returning Err.
        {
            let data = backing.0.lock().unwrap();
            assert!(data.len() >= 4 * PAGE, "backing len was {}", data.len());
            assert!(data[PAGE..4 * PAGE].iter().all(|&b| b == 7));
        }
        release_tx.send(()).unwrap();
        writer.join().unwrap();
        assert_eq!(result, Err(Error::OUT_OF_MEMORY));
    }

    #[test]
    fn prepare_still_queues_pages_without_writers_when_another_page_cannot_copy() {
        // Fill all 64 frames: 60 Kept + 4 Changed (unwritten > 2). Only page 0 has writers > 0,
        // so pages 1..3 should still be queued and written by the disk thread.
        let limits = Limits { size: 64 * PAGE, unwritten: 2 * PAGE };
        let cache = new_cache(limits);
        let _disk = DiskThread::start(&cache, || {});
        let kept = add_store(&cache, Kind::Memory, Mem::default(), None).unwrap();
        let store = add_store(&cache, Kind::Cached { ahead: 0 }, Mem::default(), None).unwrap();

        kept.write(0, &vec![1u8; 60 * PAGE]).unwrap();
        store.write(0, &vec![2u8; 4 * PAGE]).unwrap();
        cache.state.with(|state| state.set_fail_alloc(true));

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let writer_cache = cache.clone();
        let store_num = store.number();
        let writer = thread::spawn(move || {
            let _ = writer_cache.write(store_num, 0, PAGE, |_, _| {
                entered_tx.send(()).unwrap();
                let _ = release_rx.recv();
                Ok(())
            });
        });

        entered_rx.recv().unwrap();
        let result = cache.prepare();
        release_tx.send(()).unwrap();
        writer.join().unwrap();
        assert_eq!(result, Ok(()));
    }
}
