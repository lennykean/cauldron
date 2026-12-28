//! The cache in an ordinary program, whose stores can be anything. This is for tests.

use crate::{Cache, CachedStore, Kind, Limits, System};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread::{self, JoinHandle, ThreadId};
use std::time::{Duration, Instant};
use std::vec::Vec;
use wci_file_system::{Error, Result};
use wci_files::Store;

/// Passes requests on to other stores. All threads sleep in the same place.
pub struct Threads<S> {
    stores: RwLock<Vec<Option<S>>>,
    disk_thread: Mutex<ThreadId>,
    place: Mutex<()>,
    signal: Condvar,
}

pub type SharedCache<S> = Arc<Cache<Threads<S>>>;

/// Creates a cache. For now, the current thread is the disk's thread. If it calls `Cache::work`
/// itself, it can decide how far the disk has got.
pub fn new_cache<S: Store + Send + Sync>(limits: Limits) -> SharedCache<S> {
    let system = Threads {
        stores: RwLock::new(Vec::new()),
        disk_thread: Mutex::new(thread::current().id()),
        place: Mutex::new(()),
        signal: Condvar::new(),
    };
    Arc::new(Cache::new(system, limits))
}

pub type SharedStore<S> = CachedStore<SharedCache<S>>;

/// Puts a store behind the cache.
pub fn add_store<S: Store + Send + Sync>(
    cache: &SharedCache<S>,
    kind: Kind,
    store: S,
    partner: Option<u32>,
) -> Result<SharedStore<S>> {
    let (number, size) = (cache.free_number(), store.size()?);
    let mut stores = cache.system().stores.write().unwrap();
    if number as usize >= stores.len() {
        stores.resize_with(number as usize + 1, || None);
    }
    stores[number as usize] = Some(store);
    Ok(CachedStore::new(cache.clone(), number, kind, size, partner))
}

/// A thread that carries out requests until this is dropped.
pub struct DiskThread<S: Store + Send + Sync + 'static> {
    cache: SharedCache<S>,
    is_done: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl<S: Store + Send + Sync + 'static> DiskThread<S> {
    /// Starts it. From time to time, it calls `tidy_up`.
    pub fn start(cache: &SharedCache<S>, tidy_up: impl Fn() + Send + 'static) -> Self {
        const PAUSE: Duration = Duration::from_millis(100);
        let is_done = Arc::new(AtomicBool::new(false));
        let (own, own_cache) = (is_done.clone(), cache.clone());
        let (sender, is_ready) = std::sync::mpsc::channel();
        let thread = thread::spawn(move || {
            *own_cache.system().disk_thread.lock().unwrap() = thread::current().id();
            sender.send(()).unwrap();
            let mut last = Instant::now();
            loop {
                let bell = own_cache.bell().load(SeqCst);
                if own.load(SeqCst) {
                    break;
                }
                if !own_cache.work() {
                    own_cache.sleep(bell, Some(PAUSE.as_millis() as u32));
                }
                if last.elapsed() >= PAUSE {
                    tidy_up();
                    last = Instant::now();
                }
            }
        });
        is_ready.recv().unwrap();
        DiskThread { cache: cache.clone(), is_done, thread: Some(thread) }
    }
}

impl<S: Store + Send + Sync + 'static> Drop for DiskThread<S> {
    fn drop(&mut self) {
        self.is_done.store(true, SeqCst);
        self.cache.ring();
        let result = self.thread.take().unwrap().join();
        // From now on, whoever is still here does its work.
        *self.cache.system().disk_thread.lock().unwrap() = thread::current().id();
        if !thread::panicking() {
            result.unwrap();
        }
    }
}

impl<S: Store> Threads<S> {
    fn with<R>(&self, store: u32, act: impl FnOnce(&S) -> Result<R>) -> Result<R> {
        let stores = self.stores.read().unwrap();
        act(stores.get(store as usize).and_then(Option::as_ref).ok_or(Error::IO)?)
    }
}

impl<S: Store + Send + Sync> System for Threads<S> {
    type Lock<T: Send> = Mutex<T>;

    fn is_disk_thread(&self) -> bool {
        *self.disk_thread.lock().unwrap() == thread::current().id()
    }

    fn read(&self, store: u32, position: u64, to: &mut [u8]) -> Result<usize> {
        self.with(store, |store| store.read(position, to))
    }

    fn write(&self, store: u32, position: u64, from: &[u8]) -> Result<()> {
        self.with(store, |store| store.write(position, from))
    }

    fn resize(&self, store: u32, size: u64) -> Result<()> {
        self.with(store, |store| store.resize(size))
    }

    fn flush(&self, store: u32) -> Result<()> {
        self.with(store, |store| store.flush())
    }

    fn close(&self, store: u32) {
        self.stores.write().unwrap()[store as usize] = None;
    }

    fn sleep_while(&self, word: &AtomicU32, value: u32, milliseconds: Option<u32>) {
        let place = self.place.lock().unwrap();
        // Tests should fail instead of hanging.
        let limit = Duration::from_millis(milliseconds.unwrap_or(60_000).into());
        let is_asleep = |_: &mut ()| word.load(SeqCst) == value;
        let (_place, result) = self.signal.wait_timeout_while(place, limit, is_asleep).unwrap();
        assert!(!result.timed_out() || milliseconds.is_some(), "nobody woke this thread");
    }

    fn wake(&self, _: &AtomicU32) {
        let _place = self.place.lock().unwrap();
        self.signal.notify_all();
    }

    // There is no other memory here.
    unsafe fn copy_out(&self, _: u32, _: *const u8, _: usize) -> Result<()> {
        Err(Error::NOT_SUPPORTED)
    }

    unsafe fn copy_in(&self, _: *mut u8, _: u32, _: usize) -> Result<()> {
        Err(Error::NOT_SUPPORTED)
    }
}
