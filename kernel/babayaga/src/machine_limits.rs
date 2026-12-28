//! Limits for all guest programs together. A CPU limit is a budget of processor time.
//! The processor numbers stay valid for threads and containers with a CPU affinity.

use crate::abi::{EBUSY, EINVAL, ENOMEM};
use crate::file_system::Time;
use crate::settings::PROCESSORS;
use crate::sync::{Field, Lock};
use crate::thread::{self, Life, Thread};
use crate::{Error, Result, clock, container, host, linux, process, sys};
use core::sync::atomic::{AtomicI64, AtomicU64, Ordering::SeqCst};

const DEFAULT_MB: u32 = 4096;

/// An unconfigured machine has no aggregate limit, even if a restored image did.
#[unsafe(export_name = "host.clear_machine_limits")]
extern "C" fn clear_machine_limits() {
    let mut memory = MEMORY.lock();
    LIMIT.store(u64::MAX, SeqCst);
    *memory = Memory::EMPTY;
    drop(memory);
    linux::system::set_memory(DEFAULT_MB);
    CPU.set(Cpu::UNLIMITED);
    WAIT_UNTIL.store(0, SeqCst);
}

#[unsafe(export_name = "host.set_machine_limits")]
extern "C" fn set_machine_limits(cpus: u32, megabytes: u32) -> i32 {
    apply(cpus, megabytes, false)
}

/// A saved machine may already have more in use than the current limit allows. Keep
/// its programs alive and refuse further allocations until there is room again.
#[unsafe(export_name = "host.restore_machine_limits")]
extern "C" fn restore_machine_limits(cpus: u32, megabytes: u32) -> i32 {
    apply(cpus, megabytes, true)
}

fn apply(cpus: u32, megabytes: u32, restoring: bool) -> i32 {
    if !(1..=PROCESSORS).contains(&cpus) || !(1024..=DEFAULT_MB).contains(&megabytes) {
        return -EINVAL;
    }
    let limit = (megabytes as u64) << 20;
    let before = LIMIT.load(SeqCst);
    if limit != before || restoring {
        let used = used_memory();
        let mut memory = MEMORY.lock();
        if restoring {
            *memory = Memory::EMPTY;
        } else if limit < before && used + memory.reserved > limit {
            return -EBUSY;
        }
        memory.used = used;
        LIMIT.store(limit, SeqCst);
    }
    linux::system::set_memory(megabytes);
    if restoring || CPU.get().cpus != cpus {
        let _table = process::lock();
        let now = clock::now();
        CPU.set(Cpu { cpus, next: now + SLICE, ran: run_time(now) });
        WAIT_UNTIL.store(0, SeqCst);
        host::ring(host::TIME);
    }
    0
}

// --- Memory ------------------------------------------------------------------------

/// The host can measure resident pages, but only periodically. Charge new requests
/// against the last measurement until the next count sees their pages or their release.
struct Memory {
    used: u64,
    reserved: u64,
    before_count: u64,
}

impl Memory {
    const EMPTY: Self = Self { used: 0, reserved: 0, before_count: 0 };
}

static MEMORY: Lock<Memory> = Lock::new(Memory::EMPTY);
static LIMIT: AtomicU64 = AtomicU64::new(u64::MAX);

fn used_memory() -> u64 {
    container::all().map(sys::groups::unreclaimable_of).sum()
}

pub fn memory_limited() -> bool {
    LIMIT.load(SeqCst) != u64::MAX
}

#[unsafe(export_name = "host.begin_machine_memory_refresh")]
extern "C" fn begin_machine_memory_refresh() {
    let mut memory = MEMORY.lock();
    memory.before_count = memory.reserved;
}

#[unsafe(export_name = "host.refresh_machine_memory")]
extern "C" fn refresh_machine_memory() {
    let used = used_memory();
    let mut memory = MEMORY.lock();
    memory.used = used;
    // A worker may have reserved more after the host counted its process.
    memory.reserved = memory.reserved.saturating_sub(memory.before_count);
    memory.before_count = 0;
}

/// Never wait for a host count here. The caller can hold the emulator's mapping lock
/// or the lock of a shared memory or a file system.
pub fn reserve(bytes: u64) -> Result<()> {
    if bytes == 0 || !memory_limited() {
        return Ok(());
    }
    let mut memory = MEMORY.lock();
    let limit = LIMIT.load(SeqCst);
    if limit == u64::MAX {
        return Ok(());
    }
    if bytes > limit.saturating_sub(memory.used + memory.reserved) {
        return Err(Error(ENOMEM));
    }
    memory.reserved += bytes;
    Ok(())
}

/// Private writable mappings, including heap growth, are managed by the emulator.
#[unsafe(export_name = "linux_1.reserve_memory")]
extern "C" fn reserve_memory(bytes: u32) -> i32 {
    #[inline(never)]
    fn act(bytes: u32) -> i32 {
        crate::reply(reserve(bytes as u64).map(|()| 0))
    }
    let thread = thread::enter();
    thread::leave(thread, act(bytes))
}

// --- Processor time -----------------------------------------------------------------

const SLICE: Time = clock::SECOND / 125;

/// Only the host changes or reads these numbers. Workers need just the deadline.
#[derive(Clone, Copy)]
struct Cpu {
    cpus: u32,
    next: Time,
    ran: Time,
}

impl Cpu {
    const UNLIMITED: Self = Self { cpus: 0, next: 0, ran: 0 };
}

static CPU: Field<Cpu> = Field::new(Cpu::UNLIMITED);
static WAIT_UNTIL: AtomicI64 = AtomicI64::new(0);

/// With the process table locked. Include threads that ended during this slice.
fn run_time(now: Time) -> Time {
    let live = thread::all().filter(|thread| thread.process.get() != 0);
    clock::EARLIER_RUN_TIME.get() + live.map(|thread| thread.run_time.at(now)).sum::<Time>()
}

/// On the host, give all threads a short turn together. If they used more than the
/// budget, let the clock catch up before the next turn. Sleeping time is already
/// excluded from RunTime. Idle time never buys a later burst.
pub fn work() -> Option<Time> {
    let cpu = CPU.get();
    if cpu.cpus == 0 {
        return None;
    }
    let left = cpu.next - clock::now();
    if left > 0 {
        return Some(left);
    }
    let _table = process::lock();
    let now = clock::now();
    let ran = run_time(now);
    let elapsed = now - cpu.next + SLICE;
    // The browser can suspend just the host. Bound the delay after it comes back.
    let over = ((ran - cpu.ran) / cpu.cpus as Time - elapsed).max(0);
    let over = if elapsed > clock::SECOND / 4 { over.min(clock::SECOND / 4) } else { over };
    let until = now + over;
    CPU.set(Cpu { next: until + SLICE, ran, ..cpu });
    WAIT_UNTIL.store(if over > 0 { until } else { 0 }, SeqCst);
    if over > 0 {
        for thread in thread::all() {
            if thread.life() == Life::Running && thread.process.get() != 0 && thread.process().is_emulated()
            {
                // Set only the emulator flag. A signal would interrupt a call that waits.
                host::set_flag(thread.process().container.get(), thread.index(), true);
            }
        }
    }
    thread::all().any(|thread| thread.process.get() != 0).then_some(over + SLICE)
}

#[inline(always)]
pub fn throttled() -> bool {
    WAIT_UNTIL.load(SeqCst) != 0
}

/// Only at a check-in, after signals and pauses and with no locks. A signal may
/// interrupt this sleep. Look again on waking, also if the host changed the limit.
#[inline(never)]
pub fn wait_for_cpu(thread: &Thread) {
    loop {
        let until = WAIT_UNTIL.load(SeqCst);
        if until == 0 || thread.has_signal() {
            return;
        }
        let now = clock::now();
        if until <= now {
            return;
        }
        thread.sleep(thread.wakeups(), Some(until.min(now + SLICE)));
    }
}
