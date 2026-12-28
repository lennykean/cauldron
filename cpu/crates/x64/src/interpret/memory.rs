//! How instructions access memory.
//!
//! # The order that other threads see
//!
//! x86-64 programs rely on what the manual calls "total store order": other threads see a
//! thread's writes in the order of the program, and a thread's reads happen in that order
//! too. Only a write may still be on its way when a later read happens. Compilers make use
//! of it: for x86-64, `atomic_store_explicit(release)` and `atomic_load_explicit(acquire)`
//! are ordinary `mov` instructions, which look like any other.
//!
//! wasm promises much less for ordinary loads and stores. What really happens depends on the
//! PC. An x86-64 PC keeps the order by itself, because browsers neither remove nor swap
//! accesses to wasm memory. An ARM PC swaps them whenever that is faster. So on ARM, a
//! program with several threads could see "ready = 1" before the data that it announces.
//!
//! wasm has two tools for this: atomic accesses, which are ordered with everything else, and
//! `atomic.fence`. Browsers turn the first into `ldar` and `stlr` on ARM. That is exactly
//! what is needed, and a bit more: these also keep a read behind an earlier write.
//!
//! So this is the rule, if [`Cpu::ordered`] is set:
//!
//! - An access of up to 8 bytes to an address that is a multiple of its size is atomic.
//! - 16 bytes are two such accesses. SSE code copies data between two looks at a version
//!   number, and must not do that too early or too late.
//! - All other addresses are not possible for atomic accesses in wasm. On x86-64 nobody uses
//!   them to talk to other threads, but their data may be what is talked about. A fence
//!   comes after such a read, and before such a write.
//!
//! [`Cpu::ordered`] is only set if the process has several threads or shares memory with
//! others, and the PC is not an x86-64 PC. See [`pc_reorders`]. A single thread always sees
//! its own accesses in order.
//!
//! Instructions with `lock` are atomic in any case, and `xchg` with memory as well.

use crate::Cpu;
use crate::instruction::Instruction;
use core::hint::black_box;
use core::sync::atomic::{AtomicU32, Ordering, fence};
use guest::memory::{self, Change, Number, atomic};

/// Does this PC reorder memory accesses in ways that an x86-64 PC never does?
///
/// wasm does not say which PC it runs on, but arithmetic gives it away: for 0 / 0, x86-64
/// makes a NaN with a sign, and all others one without.
pub fn pc_reorders() -> bool {
    let zero = black_box(0.0f64);
    (zero / zero).to_bits() >> 63 == 0
}

/// The address of the memory operand. For `lea`, this is the result.
#[inline(always)]
pub fn address(cpu: &Cpu, i: &Instruction) -> u64 {
    debug_assert!(i.scale < 4);
    let index = cpu.reg(i.index) << (i.scale & 3);
    cpu.reg(i.base).wrapping_add(index).wrapping_add(i.disp as i32 as u64)
}

/// The same for an instruction whose address is not split yet. See
/// [`Instruction::split_address`].
pub fn whole_address(cpu: &Cpu, i: &Instruction) -> u64 {
    let mut parts = *i;
    parts.scale &= 3;
    let address = address(cpu, &parts);
    let address = if i.has_short_address() { address as u32 as u64 } else { address };
    address.wrapping_add(i.segment().map_or(0, |segment| cpu.reg(segment)))
}

/// An integer that a register can hold.
pub trait Word: Number {
    /// 0 for 1 byte, 3 for 8 bytes.
    const SIZE: u32;
    fn from_u64(value: u64) -> Self;
    fn to_u64(self) -> u64;
}

macro_rules! words {
    ($($type:ty: $size:literal),*) => { $(
        impl Word for $type {
            const SIZE: u32 = $size;
            #[inline(always)]
            fn from_u64(value: u64) -> Self {
                value as $type
            }
            #[inline(always)]
            fn to_u64(self) -> u64 {
                self as u64
            }
        }
    )* };
}

words!(u8: 0, u16: 1, u32: 2, u64: 3);

#[inline(always)]
pub fn read<T: Word>(cpu: &Cpu, address: u64) -> T {
    if cpu.ordered != 0 {
        return T::from_u64(read_ordered(cpu, address, T::SIZE));
    }
    memory::read(&cpu.control, address)
}

#[inline(always)]
pub fn write<T: Word>(cpu: &Cpu, address: u64, value: T) {
    if cpu.ordered != 0 {
        return write_ordered(cpu, address, T::SIZE, value.to_u64());
    }
    memory::write(&cpu.control, address, value)
}

#[inline(never)]
fn read_ordered(cpu: &Cpu, address: u64, size: u32) -> u64 {
    if address & ((1 << size) - 1) == 0 {
        return atomic::load(&cpu.control, address, 1 << size);
    }
    let value = read_plain(cpu, address, size);
    fence(Ordering::SeqCst);
    value
}

#[inline(never)]
fn write_ordered(cpu: &Cpu, address: u64, size: u32, value: u64) {
    if address & ((1 << size) - 1) == 0 {
        return atomic::store(&cpu.control, address, 1 << size, value);
    }
    fence(Ordering::SeqCst);
    write_plain(cpu, address, size, value);
}

fn read_plain(cpu: &Cpu, address: u64, size: u32) -> u64 {
    match size {
        0 => memory::read::<u8>(&cpu.control, address) as u64,
        1 => memory::read::<u16>(&cpu.control, address) as u64,
        2 => memory::read::<u32>(&cpu.control, address) as u64,
        _ => memory::read::<u64>(&cpu.control, address),
    }
}

fn write_plain(cpu: &Cpu, address: u64, size: u32, value: u64) {
    match size {
        0 => memory::write(&cpu.control, address, value as u8),
        1 => memory::write(&cpu.control, address, value as u16),
        2 => memory::write(&cpu.control, address, value as u32),
        _ => memory::write(&cpu.control, address, value),
    }
}

/// Reads a number whose size is only known now. `size` is 0 for 1 byte, 3 for 8 bytes.
#[inline]
pub fn read_sized(cpu: &Cpu, address: u64, size: u32) -> u64 {
    if cpu.ordered != 0 {
        return read_ordered(cpu, address, size);
    }
    read_plain(cpu, address, size)
}

#[inline]
pub fn write_sized(cpu: &Cpu, address: u64, size: u32, value: u64) {
    if cpu.ordered != 0 {
        return write_ordered(cpu, address, size, value);
    }
    write_plain(cpu, address, size, value)
}

#[inline(always)]
pub fn read_vector(cpu: &Cpu, address: u64) -> u128 {
    if cpu.ordered != 0 {
        let low = read_ordered(cpu, address, 3) as u128;
        return low | (read_ordered(cpu, address.wrapping_add(8), 3) as u128) << 64;
    }
    memory::read(&cpu.control, address)
}

#[inline(always)]
pub fn write_vector(cpu: &Cpu, address: u64, value: u128) {
    if cpu.ordered != 0 {
        write_ordered(cpu, address, 3, value as u64);
        return write_ordered(cpu, address.wrapping_add(8), 3, (value >> 64) as u64);
    }
    memory::write(&cpu.control, address, value)
}

// --- Atomic instructions -------------------------------------------------------------

/// For the atomic operations that wasm does not have: 16 bytes, and addresses that are not a
/// multiple of the size. They exclude each other, but not smaller atomic operations at the
/// same place. Programs do not mix them: they change a pair of a pointer and a counter with
/// `cmpxchg16b` only, and what they read of it with other instructions is only a first guess
/// that `cmpxchg16b` then confirms.
///
/// These locks are in the emulator's own memory. So processes that share memory do not
/// exclude each other. Threads do.
static LOCKS: [AtomicU32; 64] = [const { AtomicU32::new(0) }; 64];

pub fn with_lock<R>(address: u64, body: impl FnOnce() -> R) -> R {
    // The same lock for all addresses in 64 bytes, and for nearly all accesses beyond them.
    let lock = &LOCKS[(address as usize >> 6) % LOCKS.len()];
    while lock.compare_exchange_weak(0, 1, Ordering::SeqCst, Ordering::Relaxed).is_err() {
        core::hint::spin_loop();
    }
    let result = body();
    lock.store(0, Ordering::SeqCst);
    result
}

/// For the child of a `fork`: the thread that had a lock is not in it.
pub fn release_locks() {
    LOCKS.iter().for_each(|lock| lock.store(0, Ordering::SeqCst));
}

/// Replaces a number by what `new` makes of it, as one step for all threads. Returns the old
/// one.
pub fn replace(cpu: &Cpu, address: u64, size: u32, new: impl Fn(u64) -> u64) -> u64 {
    let bytes = 1 << size;
    if address & (bytes as u64 - 1) != 0 {
        memory::check_writable(address, bytes as u64);
        return with_lock(address, || {
            let old = read_plain(cpu, address, size);
            write_plain(cpu, address, size, new(old));
            old
        });
    }
    let mut expected = atomic::load(&cpu.control, address, bytes);
    loop {
        let found = atomic::compare_exchange(&cpu.control, address, bytes, expected, new(expected));
        if found == expected {
            return found;
        }
        expected = found;
    }
}

/// The same for what wasm has instructions for. `operand` must not be longer than `size`.
pub fn change(cpu: &Cpu, address: u64, size: u32, change: Change, operand: u64) -> u64 {
    if address & ((1 << size) - 1) != 0 {
        return replace(cpu, address, size, |old| match change {
            Change::Add => old.wrapping_add(operand),
            Change::Sub => old.wrapping_sub(operand),
            Change::And => old & operand,
            Change::Or => old | operand,
            Change::Xor => old ^ operand,
            Change::Swap => operand,
        });
    }
    atomic::change(&cpu.control, address, 1 << size, change, operand)
}

/// Stores `new` if the old value is `expected`. Returns the old value.
pub fn compare_exchange(cpu: &Cpu, address: u64, size: u32, expected: u64, new: u64) -> u64 {
    if address & ((1 << size) - 1) != 0 {
        return replace(cpu, address, size, |old| if old == expected { new } else { old });
    }
    atomic::compare_exchange(&cpu.control, address, 1 << size, expected, new)
}

/// The same for 16 bytes. The address has to be a multiple of 16.
pub fn compare_exchange_pair(cpu: &Cpu, address: u64, expected: u128, new: u128) -> u128 {
    memory::check_writable(address, 16);
    // Atomic instructions also trap if this thread does not know yet that the memory has grown.
    atomic::load(&cpu.control, address, 8);
    with_lock(address, || {
        let low = atomic::load(&cpu.control, address, 8);
        let high = atomic::load(&cpu.control, address + 8, 8);
        let old = low as u128 | (high as u128) << 64;
        if old == expected {
            atomic::store(&cpu.control, address, 8, new as u64);
            atomic::store(&cpu.control, address + 8, 8, (new >> 64) as u64);
        }
        old
    })
}
