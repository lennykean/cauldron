//! Many threads use the same stores through the cache, while the disk's thread works in between.

use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::thread;
use wci_disk::threads::{DiskThread, SharedCache, SharedStore, add_store, new_cache};
use wci_disk::{Kind, Limits, PAGE};
use wci_file_system::{Error, Result};
use wci_files::Store;

/// Storage in memory, which can fail.
#[derive(Clone, Default)]
struct Memory(Arc<Inner>);

#[derive(Default)]
struct Inner {
    data: Mutex<Vec<u8>>,
    /// The store cannot become larger than this. 0 means that there is no limit.
    limit: AtomicU32,
    /// So many of the next writes fail.
    failures: AtomicU32,
    writes: AtomicU32,
    /// So many of the next flushes find no room.
    full: AtomicU32,
    flushes: AtomicU32,
}

impl Store for Memory {
    fn read(&self, position: u64, to: &mut [u8]) -> Result<usize> {
        let data = self.0.data.lock().unwrap();
        let rest = data.get(position as usize..).unwrap_or_default();
        let len = rest.len().min(to.len());
        to[..len].copy_from_slice(&rest[..len]);
        Ok(len)
    }

    fn write(&self, position: u64, from: &[u8]) -> Result<()> {
        let one_less = |failures: u32| failures.checked_sub(1);
        if self.0.failures.try_update(SeqCst, SeqCst, one_less).is_ok() {
            return Err(Error::IO);
        }
        self.0.writes.fetch_add(1, SeqCst);
        // Everything has to be within the size that the store got before.
        self.0.data.lock().unwrap()[position as usize..][..from.len()].copy_from_slice(from);
        Ok(())
    }

    fn size(&self) -> Result<u64> {
        Ok(self.0.data.lock().unwrap().len() as u64)
    }

    fn resize(&self, size: u64) -> Result<()> {
        let limit = self.0.limit.load(SeqCst);
        if limit > 0 && size > limit.into() {
            return Err(Error::NO_SPACE);
        }
        self.0.data.lock().unwrap().resize(size as usize, 0);
        Ok(())
    }

    fn flush(&self) -> Result<()> {
        if self.0.full.try_update(SeqCst, SeqCst, |full| full.checked_sub(1)).is_ok() {
            return Err(Error::NO_SPACE);
        }
        self.0.flushes.fetch_add(1, SeqCst);
        Ok(())
    }
}

/// Different in every test run is not wanted, so these are not very random.
struct Random(u64);

impl Random {
    fn below(&mut self, end: u64) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.0 >> 33) % end
    }
}

fn cached(limits: Limits, kind: Kind) -> (SharedCache<Memory>, Memory, SharedStore<Memory>) {
    let (cache, memory) = (new_cache(limits), Memory::default());
    let store = add_store(&cache, kind, memory.clone(), None).unwrap();
    (cache, memory, store)
}

const CACHED: Kind = Kind::Cached { ahead: 4 };
const TINY: Limits = Limits { size: 40 * PAGE, unwritten: 20 * PAGE };

#[test]
fn threads_do_not_disturb_each_other() {
    const THREADS: usize = 6;
    const OWN: usize = 300_000;
    let (cache, memory, store) = cached(TINY, CACHED);
    let disk = DiskThread::start(&cache, || {});
    let (store, whole) = (&store, &memory);
    thread::scope(|scope| {
        for index in 0..THREADS {
            scope.spawn(move || {
                // The parts of two threads meet in the middle of a page.
                let start = index * OWN;
                let mut random = Random(index as u64);
                let mut expected = vec![0; OWN];
                for step in 0..4000 {
                    let from = random.below(OWN as u64) as usize;
                    let most = if step % 10 == 0 { 100_000 } else { 9000 };
                    let len = (random.below(most) as usize).min(OWN - from);
                    let place = (start + from) as u64;
                    match random.below(20) {
                        0 => store.hand_over().unwrap(),
                        1 => assert!(!store.fence().unwrap()),
                        2 => store.flush().unwrap(),
                        3..12 => {
                            store.prepare().unwrap();
                            let value = random.below(256) as u8;
                            let data: Vec<u8> = (0..len).map(|at| value ^ at as u8).collect();
                            store.write(place, &data).unwrap();
                            expected[from..from + len].copy_from_slice(&data);
                        }
                        _ => {
                            let mut data = vec![1; len];
                            let read = store.read(place, &mut data).unwrap();
                            // Whatever is behind the end was never written.
                            assert!(
                                expected[from + read..from + len].iter().all(|byte| *byte == 0)
                            );
                            assert!(data[..read] == expected[from..from + read], "{step}");
                        }
                    }
                }
                store.flush().unwrap();
                let data = whole.0.data.lock().unwrap();
                let end = data.len().min(start + OWN);
                assert!(data[start..end] == expected[..end - start]);
            });
        }
    });
    drop(disk);
    assert_eq!(cache.counts().unwritten, 0);
    // They needed more pages than allowed at the same time. Now that this is over, it gets less.
    for page in 0..200 {
        store.read(page * PAGE as u64, &mut [0]).unwrap();
    }
    let counts = cache.counts();
    assert!(counts.in_use <= (TINY.size + 5 * PAGE) as u64, "{counts:?}");
}

#[test]
fn whoever_reads_a_page_sees_no_other_page() {
    // Each page only ever has its own number in it, in all its bytes. Memory changes hands all the
    // time, because there is so little of it.
    const PAGES: u64 = 200;
    let (cache, _, store) = cached(TINY, CACHED);
    let _disk = DiskThread::start(&cache, || {});
    store.resize(PAGES * PAGE as u64).unwrap();
    let store = &store;
    thread::scope(|scope| {
        for index in 0..6 {
            scope.spawn(move || {
                let mut random = Random(index);
                for _ in 0..20_000 {
                    let page = random.below(PAGES);
                    let start = page * PAGE as u64;
                    if random.below(2) == 0 {
                        let from = random.below(3) * 1000;
                        store.write(start + from, &vec![page as u8; PAGE - from as usize]).unwrap();
                    } else {
                        let mut data = [0; PAGE];
                        store.read(start, &mut data).unwrap();
                        assert!(data.iter().all(|byte| [0, page as u8].contains(byte)));
                    }
                }
            });
        }
    });
}

#[test]
fn what_is_in_memory_needs_no_disk() {
    let (cache, memory, store) = cached(Limits::default(), CACHED);
    let _disk = DiskThread::start(&cache, || {});
    let data: Vec<u8> = (0..5_000_000).map(|at| (at / 7) as u8).collect();
    store.write(0, &data).unwrap();
    store.flush().unwrap();
    let mut read = vec![0; data.len()];
    assert_eq!(store.read(0, &mut read), Ok(data.len()));
    assert!(read == data);
    assert_eq!((cache.counts().reads, cache.counts().misses), (0, 0));
    // Neighbours were written together.
    assert!(memory.0.writes.load(SeqCst) < 30);

    // Without the pages, they come from the disk again, in large pieces.
    cache.drop_clean();
    assert_eq!(cache.counts().in_use, 0);
    read.fill(0);
    assert_eq!(store.read(0, &mut read), Ok(data.len()));
    assert!(read == data);
    assert!((1..30).contains(&cache.counts().reads), "{:?}", cache.counts());
    // It also knows where the store ends.
    assert_eq!(store.read(data.len() as u64 - 10, &mut read), Ok(10));
    assert_eq!(store.read(data.len() as u64, &mut read), Ok(0));
}

#[test]
fn a_full_disk_is_noticed_at_once() {
    let (cache, memory, store) = cached(Limits::default(), CACHED);
    let _disk = DiskThread::start(&cache, || {});
    memory.0.limit.store(3 << 20, SeqCst);
    let piece = vec![7; 100_000];
    let written = (0..).take_while(|index| store.write(index * 100_000, &piece).is_ok()).count();
    assert_eq!(written, 31);
    let end = written as u64 * 100_000;
    assert_eq!(store.write(end, &piece), Err(Error::NO_SPACE));
    // Everything before that is fine, and gets to the disk.
    store.write(end - 1000, &[8; 1000]).unwrap();
    store.flush().unwrap();
    assert_eq!(memory.0.data.lock().unwrap()[end as usize - 1000..end as usize], [8; 1000]);
    memory.0.limit.store(0, SeqCst);
    store.write(end, &piece).unwrap();
}

#[test]
fn nobody_waits_for_room_if_the_disk_keeps_up() {
    // This thread is the disk's thread too.
    let (cache, memory, store) = cached(Limits::default(), CACHED);
    let mut write = |index: u64| {
        store.write(index * 64_000, &[1; 64_000]).unwrap();
        while cache.work() {}
        cache.counts().waits
    };
    // Only the first write finds no room at all.
    assert_eq!((0..1000).map(&mut write).max(), Some(1));
    // When there is not much left, it is used up, without asking for more all the time.
    let end = memory.0.data.lock().unwrap().len() + 25 * PAGE;
    memory.0.limit.store(end as u32, SeqCst);
    let write = |index: &u64| store.write(index * 64_000, &[1; 64_000]);
    let written = (1000..).take_while(|index| write(index).is_ok());
    assert_eq!(1000 + written.count(), end / 64_000);
}

#[test]
fn a_store_becomes_shorter() {
    const MB: u64 = 1 << 20;
    let (cache, memory, store) = cached(Limits::default(), CACHED);
    let size = || memory.0.data.lock().unwrap().len() as u64;
    store.write(0, &vec![1; 40 << 20]).unwrap();
    while cache.work() {}
    assert!(size() >= 40 * MB);
    store.shrink(5 * MB);
    while cache.work() {}
    assert!((5 * MB..10 * MB).contains(&size()), "{}", size());
    // Whoever writes behind the new end before the disk gets there keeps the room.
    store.write(0, &vec![2; 40 << 20]).unwrap();
    while cache.work() {}
    store.shrink(5 * MB);
    store.write(30 * MB, &[3; 5000]).unwrap();
    store.flush().unwrap();
    while cache.work() {}
    assert!((30 * MB..40 * MB).contains(&size()), "{}", size());
    let mut data = [0; 5000];
    assert_eq!(memory.read(30 * MB, &mut data), Ok(5000));
    assert_eq!(data, [3; 5000]);
}

#[test]
fn a_store_becomes_shorter_and_longer_while_the_disk_works() {
    // The storage does not take writes behind its end. So it notices if there is too little room.
    let (cache, memory, store) = cached(TINY, CACHED);
    let disk = DiskThread::start(&cache, || {});
    let mut random = Random(1);
    let mut expected: Vec<u8> = Vec::new();
    let mut shorter = 0;
    for step in 0..20_000 {
        match random.below(10) {
            0 => {
                let end = random.below(expected.len() as u64 + 1) / PAGE as u64 * PAGE as u64;
                expected.truncate(end as usize);
                let before = memory.0.data.lock().unwrap().len();
                store.shrink(end);
                if random.below(3) == 0 {
                    store.flush().unwrap();
                    shorter += u32::from(memory.0.data.lock().unwrap().len() < before);
                }
            }
            1..6 => {
                // Up to 12 MB, because room is made in large steps.
                let most = if random.below(20) == 0 { 6_000_000 } else { 50_000 };
                let data = vec![step as u8 | 1; random.below(most) as usize];
                if expected.len() < 12_000_000 {
                    store.write(expected.len() as u64, &data).unwrap();
                    expected.extend(data);
                }
            }
            _ => {
                let from = random.below(expected.len() as u64 + 1) as usize;
                let len = (expected.len() - from).min(20_000);
                let mut data = vec![0; len];
                assert_eq!(store.read(from as u64, &mut data), Ok(len));
                assert!(data == expected[from..][..len], "{step}");
            }
        }
    }
    store.flush().unwrap();
    drop(disk);
    assert!(memory.0.data.lock().unwrap()[..expected.len()] == expected);
    assert!(shorter > 20, "{shorter}");
}

#[test]
fn somebody_can_wait_until_everything_is_written() {
    let (cache, memory, store) = cached(Limits::default(), CACHED);
    let _disk = DiskThread::start(&cache, || {});
    cache.finish_writing().unwrap();
    for value in 1..50 {
        store.write(0, &[value; 10_000]).unwrap();
        cache.finish_writing().unwrap();
        assert_eq!(memory.0.data.lock().unwrap()[..10_000], [value; 10_000]);
    }
    // If the disk does not work, this says so, and does not wait forever. Nothing is lost.
    memory.0.failures.store(1, SeqCst);
    store.write(0, &[50; 10_000]).unwrap();
    assert_eq!(cache.finish_writing(), Err(Error::IO));
    cache.finish_writing().unwrap();
    assert_eq!(memory.0.data.lock().unwrap()[..10_000], [50; 10_000]);
}

#[test]
fn a_flush_waits_for_room() {
    let (cache, memory, store) = cached(TINY, CACHED);
    let _disk = DiskThread::start(&cache, || {});
    store.write(0, &[1; 10_000]).unwrap();
    memory.0.full.store(3, SeqCst);
    thread::scope(|scope| {
        let flush = scope.spawn(|| store.flush());
        // Meanwhile, others can go on.
        while memory.0.full.load(SeqCst) == 3 {
            thread::yield_now();
        }
        store.write(20_000, &[2; 100]).unwrap();
        let mut data = [0; 100];
        store.read(20_000, &mut data).unwrap();
        assert_eq!(data, [2; 100]);
        assert_eq!(flush.join().unwrap(), Ok(()));
    });
    assert_eq!(memory.0.full.load(SeqCst), 0);
    assert_eq!(memory.0.flushes.load(SeqCst), 1);
    assert_eq!(memory.0.data.lock().unwrap()[..10_000], [1; 10_000]);
}

#[test]
fn writes_that_fail_are_not_lost() {
    let (cache, memory, store) = cached(TINY, CACHED);
    let _disk = DiskThread::start(&cache, || {});
    // The disk's thread can begin before the flush, and try more than once.
    memory.0.failures.store(u32::MAX, SeqCst);
    store.write(0, &[1; 10_000]).unwrap();
    assert_eq!(store.flush(), Err(Error::IO));
    assert_eq!(memory.0.data.lock().unwrap()[..10_000], [0; 10_000]);
    // The next attempt works.
    memory.0.failures.store(0, SeqCst);
    store.write(10_000, &[2; 100]).unwrap();
    store.flush().unwrap();
    assert_eq!(memory.0.data.lock().unwrap()[..10_000], [1; 10_000]);
    assert_eq!(memory.0.data.lock().unwrap()[10_000..10_100], [2; 100]);

    // If the disk never works again, those who write do not wait forever.
    memory.0.failures.store(u32::MAX, SeqCst);
    store.resize(10 << 20).unwrap();
    let mut position = 0;
    while store.prepare().is_ok() {
        store.write(position, &[3; PAGE]).unwrap();
        position += PAGE as u64;
    }
    assert!(position as usize >= TINY.unwritten);
    memory.0.failures.store(0, SeqCst);
    cache.try_again();
    store.flush().unwrap();
    assert_eq!(cache.counts().unwritten, 0);
}

#[test]
fn a_change_after_the_last_look_is_not_missed() {
    let (cache, _, store) = cached(Limits::default(), CACHED);
    // The disk's thread is this one. There is nothing to do, and nothing to plan.
    let bell = cache.bell().load(SeqCst);
    assert!(!cache.work() && !cache.take_changed());
    // Now somebody changes something, and rings while nobody sleeps yet.
    store.prepare().unwrap();
    cache.sleep(bell, None);
    assert!(cache.take_changed());
}

#[test]
fn a_write_whose_data_is_missing_changes_nothing() {
    for kind in [CACHED, Kind::Memory] {
        let (cache, _, store) = cached(TINY, kind);
        let _disk = DiskThread::start(&cache, || {});
        // The memory of the program ends after the first of three pages.
        let mut pages = 0;
        let result = cache.write(store.number(), 0, 3 * PAGE, |to, len| {
            pages += 1;
            if pages > 1 {
                return Err(Error::INVALID);
            }
            unsafe { to.write_bytes(1, len) };
            Ok(())
        });
        assert_eq!((result, pages), (Err(Error::INVALID), 2));
        // Others can use the pages that got nothing.
        store.write(PAGE as u64 + 10, &[2; 10]).unwrap();
        let mut read = vec![9; 3 * PAGE];
        assert_eq!(store.read(0, &mut read), Ok(PAGE + 20));
        assert!(read[..PAGE] == [1; PAGE] && read[PAGE..][..20] == [[0; 10], [2; 10]].concat());
    }
}

#[test]
fn a_store_in_memory_has_no_disk() {
    let (cache, memory, store) = cached(TINY, Kind::Memory);
    let _disk = DiskThread::start(&cache, || {});
    let data: Vec<u8> = (0..1_000_000).map(|at| (at / 7) as u8).collect();
    store.write(5000, &data).unwrap();
    store.flush().unwrap();
    assert!(store.fence().unwrap());
    let mut read = vec![1; 5000 + data.len()];
    assert_eq!(store.read(0, &mut read), Ok(read.len()));
    assert!(read[..5000] == [0; 5000] && read[5000..] == data);
    assert_eq!(memory.0.writes.load(SeqCst), 0);
    // Nobody needs it any more, and nobody else has to give way for it either.
    assert!(cache.counts().in_use > 1_000_000);
    store.discard(0, 2 << 20);
    assert_eq!(cache.counts().in_use, 0);
}

#[test]
fn data_that_does_not_arrive_leaves_a_store_as_it_was() {
    // A program can pass an address that does not exist. Nobody may wait for its data then.
    for kind in [CACHED, Kind::Memory] {
        let (cache, _, store) = cached(TINY, kind);
        let _disk = DiskThread::start(&cache, || {});
        let fail = |_, _| Err(Error::INVALID);
        assert_eq!(cache.write(store.number(), 0, 3 * PAGE, fail), Err(Error::INVALID));
        store.write(PAGE as u64 + 1, &[1; 10]).unwrap();
        store.resize(3 * PAGE as u64).unwrap();
        let mut read = vec![2; 3 * PAGE];
        assert_eq!(store.read(0, &mut read), Ok(read.len()));
        assert!(read[PAGE + 1..][..10] == [1; 10]);
        assert_eq!(read.iter().filter(|byte| **byte == 0).count(), read.len() - 10);
    }
}

#[test]
fn one_large_write_does_not_need_as_much_memory_as_it_has_data() {
    // The disk's thread is this one, so it only works while it waits for something.
    let (cache, memory, store) = cached(TINY, CACHED);
    let data: Vec<u8> = (0..500 * PAGE).map(|at| (at / 7) as u8).collect();
    store.write(0, &data).unwrap();
    let counts = cache.counts();
    assert!(counts.in_use <= (TINY.size + TINY.unwritten) as u64, "{counts:?}");
    store.flush().unwrap();
    assert!(memory.0.data.lock().unwrap()[..data.len()] == data);

    // If the disk is broken, this does not wait forever.
    memory.0.failures.store(u32::MAX, SeqCst);
    assert_eq!(store.write(0, &data), Err(Error::IO));
}

/// The memory of a whole machine is one from before, but the files of these stores are not.
#[test]
fn stores_can_have_other_contents_all_at_once() {
    let (cache, memory, store) = cached(TINY, CACHED);
    let partner = add_store(&cache, CACHED, Memory::default(), Some(store.number())).unwrap();
    for steps in 0..4 {
        for store in [&store, &partner] {
            store.write(0, &[1; 30_000]).unwrap();
            store.hand_over().unwrap();
            store.write(5000, &[2; 10_000]).unwrap();
        }
        // The disk's thread is this one, and only gets this far.
        for _ in 0..steps {
            cache.work();
        }
        let size = 10 * PAGE + steps * 1000;
        *memory.0.data.lock().unwrap() = vec![3; size];
        cache.start_again(store.number(), size as u64);
        let mut data = vec![0; size + 1];
        assert_eq!(store.read(0, &mut data), Ok(size));
        assert!(data[..size].iter().all(|&byte| byte == 3), "after {steps} steps");
        // From here on, it is like any other store, and the partner has noticed nothing.
        store.write(100, &[4; 100]).unwrap();
        store.flush().unwrap();
        partner.flush().unwrap();
        assert_eq!(memory.0.data.lock().unwrap()[99..101], [3, 4]);
        assert_eq!(cache.counts().unwritten, 0);
    }
}

#[test]
fn a_store_can_go_at_any_time() {
    let (cache, _, store) = cached(TINY, CACHED);
    for round in 0..50 {
        let one = add_store(&cache, CACHED, Memory::default(), None).unwrap();
        let other = add_store(&cache, CACHED, Memory::default(), Some(one.number())).unwrap();
        for store in [&one, &other] {
            store.write(round * 1000, &[1; 30_000]).unwrap();
            store.hand_over().unwrap();
            store.write(round * 1000, &[2; 10_000]).unwrap();
        }
        // The disk's thread is this one, and only gets this far.
        for _ in 0..round % 5 {
            cache.work();
        }
        drop(one);
        // The other one goes on, and so does everybody else.
        other.write(0, &[3; 100]).unwrap();
        other.flush().unwrap();
        store.write(round * 100, &[3; 100]).unwrap();
    }
    store.flush().unwrap();
    let counts = cache.counts();
    assert_eq!((counts.unwritten, counts.in_use), (0, 2 * PAGE as u64));
}
