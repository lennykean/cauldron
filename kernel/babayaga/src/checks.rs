//! Functions for tests only. They exist if the kernel is built with the feature
//! `checks`. See test/heap.mjs and test/stress.mjs.

use crate::container::{self, Container};
use crate::sync::{self, Lock};
use crate::thread::{self, Kind, Thread};
use crate::{heap, host, process};
use alloc::alloc::{alloc, alloc_zeroed, dealloc, realloc};
use core::alloc::Layout;
use core::hint::black_box;
use core::sync::atomic::{
    AtomicU32,
    Ordering::{Relaxed, SeqCst},
};

/// The number of the process of `check.start`. Process 1 would be special.
const FIRST_NUMBER: i32 = 2;

/// How often a thread stays in a gap, out of 1024 times.
static CHANCE: AtomicU32 = AtomicU32::new(0);
static RANDOM: AtomicU32 = AtomicU32::new(1);

/// See `sync::gap`.
pub fn gap() {
    let chance = CHANCE.load(Relaxed);
    if chance == 0 {
        return;
    }
    let mut random = RANDOM.fetch_add(0x9E37_79B9, Relaxed);
    random = (random ^ random >> 15).wrapping_mul(0x85EB_CA6B);
    random = (random ^ random >> 13).wrapping_mul(0xC2B2_AE35);
    if random % 1024 < chance {
        // Up to a few microseconds, which is as long as a whole call takes.
        for _ in 0..random >> 19 {
            RANDOM.load(Relaxed);
        }
    }
}

/// Lets threads stay in gaps, from 0 for never to 1024 for always.
#[unsafe(export_name = "check.set_gaps")]
extern "C" fn check_set_gaps(chance: u32) {
    CHANCE.store(chance, Relaxed);
}

/// Takes one lock again and again, in both ways, while other threads do the same. Returns
/// how often it did not keep somebody out.
#[unsafe(export_name = "check.lock")]
extern "C" fn check_lock(rounds: u32) -> u32 {
    /// How many threads have the lock.
    static LOCK: Lock<u32> = Lock::new(0);
    let mut mistakes = 0;
    for round in 0..rounds {
        let guard = if round % 2 == 0 { Some(LOCK.lock()) } else { LOCK.try_lock() };
        let Some(mut inside) = guard else { continue };
        // Whoever fails to take it must not release it either.
        let is_refused = LOCK.try_lock().is_none() && LOCK.is_held();
        let is_alone = *inside == 0;
        *inside += 1;
        black_box(&mut *inside); // It really has to be in memory for others to see it.
        sync::gap();
        *inside -= 1;
        mistakes += !(is_refused && is_alone) as u32;
    }
    mistakes
}

fn layout(size: usize, align: usize) -> Layout {
    Layout::from_size_align(size, align).unwrap()
}

#[unsafe(export_name = "check.alloc")]
extern "C" fn check_alloc(size: usize, align: usize) -> *mut u8 {
    unsafe { alloc(layout(size, align)) }
}

#[unsafe(export_name = "check.alloc_zeroed")]
extern "C" fn check_alloc_zeroed(size: usize, align: usize) -> *mut u8 {
    unsafe { alloc_zeroed(layout(size, align)) }
}

#[unsafe(export_name = "check.realloc")]
unsafe extern "C" fn check_realloc(block: *mut u8, size: usize, align: usize, new_size: usize) -> *mut u8 {
    unsafe { realloc(block, layout(size, align), new_size) }
}

#[unsafe(export_name = "check.dealloc")]
unsafe extern "C" fn check_dealloc(block: *mut u8, size: usize, align: usize) {
    unsafe { dealloc(block, layout(size, align)) }
}

#[unsafe(export_name = "check.heap")]
extern "C" fn check_heap(to: &mut heap::Statistics) {
    *to = heap::statistics();
}

/// Makes a process that has no program, and threads for it that wait for workers.
#[unsafe(export_name = "check.start")]
extern "C" fn check_start(threads: u32) {
    let container = Container::create().unwrap();
    let owner = crate::file_system::Owner { permissions: 0o755, owner: 0, group: 0 };
    let files =
        crate::memory_files::MemoryFiles::create(owner, crate::memory_files::Limits::NONE, true, 0).unwrap();
    crate::mounts::mount(
        container,
        crate::mounts::Instance::in_memory(files, crate::mounts::Type::LAYERS),
        b"/",
        crate::mounts::How::default(),
    )
    .unwrap();
    let process = process::at(1);
    process::USED.store(1, SeqCst);
    process.files.set_limit(1024);
    let _table = process::lock();
    container.state.set(container::State::Running);
    process.container.set(container.number());
    process.set_directory(crate::files::OpenFile::for_directory(container.mounts.root()).unwrap());
    process.pid.set(FIRST_NUMBER);
    process.memory.set(process.number());
    process.state.set(process::State::Running);
    process.threads.set(threads);
    for index in 0..threads {
        thread::find_free().unwrap().begin(process, FIRST_NUMBER + index as i32, Kind::Thread, 0);
    }
}

/// Closes all files of that process.
#[unsafe(export_name = "check.close_files")]
extern "C" fn check_close_files() {
    let files = &thread::current().process().files;
    let limit = files.limit();
    files.close_all();
    // A process that ends can open no more files. This one goes on.
    files.set_limit(limit as u64);
}

/// Interrupts the call that a thread makes, as a pause does.
#[unsafe(export_name = "check.interrupt")]
extern "C" fn check_interrupt(thread: &'static Thread) {
    let _table = process::lock();
    thread.raise();
}

/// Changes the kernel's timers at random, and looks whether their queue stays in order.
#[unsafe(export_name = "check.timers")]
extern "C" fn check_timers(rounds: u32, seed: u32) {
    crate::timers::check(rounds, seed);
}

/// Wakes the kernel thread for nothing.
#[unsafe(export_name = "check.ring")]
extern "C" fn check_ring() {
    host::ring(host::TIME);
}

/// What the kernel does before it runs a signal handler. Returns how much the interrupted call
/// has done, see `Thread::progress`.
#[unsafe(export_name = "check.forget_call")]
extern "C" fn check_forget_call() -> u32 {
    let thread = thread::current();
    let progress = thread.progress.get();
    thread.forget_call();
    progress
}
