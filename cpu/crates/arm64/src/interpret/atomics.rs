//! Atomic, exclusive and ordered loads and stores.
//!
//! All of them are atomic instructions of the PC, ordered with everything else.
//!
//! **Exclusive pairs** (`ldxr` and `stxr`): the load remembers the address and the value,
//! and the store is a compare-and-swap against that value. So a store also succeeds if
//! somebody else has changed the value and changed it back. Programs that work with
//! compare-and-swap on other CPUs work with that too.
//!
//! **128 bits** (`casp`, `ldxp` and `stxp` with two `x` registers): wasm has nothing for
//! that, so they take one of a few locks. They are atomic among each other. A plain store,
//! or an atomic one of 64 bits, does not take the lock: if it hits the same 16 bytes at
//! the same moment, it can get lost. A plain load can see one half before and one half
//! after a change. The locks belong to the process, so in memory that several processes
//! share, 128 bits are not atomic between processes.

use super::arithmetic::{a as t2, d as t, m as s, n};
use super::word::Word;
use crate::Cpu;
use crate::decode::{bit, bits};
use crate::state::NO_EXCLUSIVE;
use core::sync::atomic::{AtomicU32, Ordering};
use guest::Control;
use guest::memory::atomic::{self, compare_exchange};
use guest::memory::{self, Change};

// --- 128 bits -----------------------------------------------------------------------

static LOCKS: [AtomicU32; 64] = [const { AtomicU32::new(0) }; 64];

/// Opens all locks. For the child after `fork`: another thread of the parent, which does
/// not exist here, may have had one.
pub fn release_locks() {
    LOCKS.iter().for_each(|lock| lock.store(0, Ordering::Relaxed));
}

fn read_both(control: &Control, address: u64) -> u128 {
    let low = atomic::load(control, address, 8);
    (atomic::load(control, address.wrapping_add(8), 8) as u128) << 64 | low as u128
}

/// Changes 16 bytes. `change` gets the old value and returns the new one. The address has
/// to be a multiple of 16.
fn change_both(control: &Control, address: u64, change: impl FnOnce(u128) -> Option<u128>) -> u128 {
    // If the address is bad, it has to trap before the lock is taken.
    read_both(control, address);
    let lock = &LOCKS[(address >> 4) as usize % LOCKS.len()];
    while lock.compare_exchange_weak(0, 1, Ordering::Acquire, Ordering::Relaxed).is_err() {
        core::hint::spin_loop();
    }
    let old = read_both(control, address);
    if let Some(new) = change(old) {
        atomic::store(control, address, 8, new as u64);
        atomic::store(control, address.wrapping_add(8), 8, (new >> 64) as u64);
    }
    lock.store(0, Ordering::Release);
    old
}

/// Returns the old value of 16 bytes. The new one is only stored if that was `expected`.
fn compare_exchange_both(control: &Control, address: u64, expected: u128, new: u128) -> u128 {
    memory::check_writable(address, 16);
    change_both(control, address, |old| (old == expected).then_some(new))
}

/// wasm traps by itself if the address of a smaller atomic access is not a multiple of its
/// size. For 16 bytes, this does it: an access that cannot be aligned.
fn check_16(control: &Control, address: u64) {
    if address & 15 != 0 {
        atomic::load(control, address | 1, 8);
    }
}

// --- Exclusive ----------------------------------------------------------------------

/// `ldxr` `ldaxr`
pub fn load_exclusive(cpu: &mut Cpu, i: u32) -> bool {
    let address = u64::get_sp(cpu, n(i));
    let value = atomic::load(&cpu.control, address, 1 << bits(i, 31, 30));
    cpu.exclusive_address = address;
    cpu.exclusive_value = value as u128;
    value.set(cpu, t(i));
    true
}

/// `stxr` `stlxr`
pub fn store_exclusive(cpu: &mut Cpu, i: u32) -> bool {
    let (address, size) = (u64::get_sp(cpu, n(i)), 1 << bits(i, 31, 30));
    let mut is_failed = cpu.exclusive_address != address;
    if !is_failed {
        let expected = cpu.exclusive_value as u64 & u64::MAX >> (64 - 8 * size);
        let new = u64::get(cpu, t(i));
        is_failed = compare_exchange(&cpu.control, address, size, expected, new) != expected;
    }
    cpu.exclusive_address = NO_EXCLUSIVE;
    (is_failed as u64).set(cpu, s(i));
    true
}

/// `ldxp` `ldaxp`
pub fn load_exclusive_pair(cpu: &mut Cpu, i: u32) -> bool {
    let address = u64::get_sp(cpu, n(i));
    let (value, low, high) = if bit(i, 30) {
        check_16(&cpu.control, address);
        let value = change_both(&cpu.control, address, |_| None);
        (value, value as u64, (value >> 64) as u64)
    } else {
        let value = atomic::load(&cpu.control, address, 8);
        (value as u128, value as u32 as u64, value >> 32)
    };
    cpu.exclusive_address = address;
    cpu.exclusive_value = value;
    low.set(cpu, t(i));
    high.set(cpu, t2(i));
    true
}

/// `stxp` `stlxp`
pub fn store_exclusive_pair(cpu: &mut Cpu, i: u32) -> bool {
    let address = u64::get_sp(cpu, n(i));
    let (low, high) = (u64::get(cpu, t(i)), u64::get(cpu, t2(i)));
    let mut is_failed = cpu.exclusive_address != address;
    if !is_failed {
        let expected = cpu.exclusive_value;
        is_failed = if bit(i, 30) {
            check_16(&cpu.control, address);
            let new = (high as u128) << 64 | low as u128;
            compare_exchange_both(&cpu.control, address, expected, new) != expected
        } else {
            let (expected, new) = (expected as u64, high << 32 | low as u32 as u64);
            compare_exchange(&cpu.control, address, 8, expected, new) != expected
        };
    }
    cpu.exclusive_address = NO_EXCLUSIVE;
    (is_failed as u64).set(cpu, s(i));
    true
}

// --- Ordered ------------------------------------------------------------------------

/// `ldar`
pub fn load_ordered(cpu: &mut Cpu, i: u32) -> bool {
    if !bit(i, 15) {
        return false;
    }
    let address = u64::get_sp(cpu, n(i));
    atomic::load(&cpu.control, address, 1 << bits(i, 31, 30)).set(cpu, t(i));
    true
}

/// `stlr`
pub fn store_ordered(cpu: &mut Cpu, i: u32) -> bool {
    if !bit(i, 15) {
        return false;
    }
    let (address, value) = (u64::get_sp(cpu, n(i)), u64::get(cpu, t(i)));
    atomic::store(&cpu.control, address, 1 << bits(i, 31, 30), value);
    true
}

// --- In one instruction (FEAT_LSE) --------------------------------------------------

/// `cas`
pub fn compare_and_swap(cpu: &mut Cpu, i: u32) -> bool {
    if bits(i, 14, 10) != 31 {
        return false;
    }
    let (address, size) = (u64::get_sp(cpu, n(i)), 1 << bits(i, 31, 30));
    let expected = u64::get(cpu, s(i)) & u64::MAX >> (64 - 8 * size);
    let new = u64::get(cpu, t(i));
    compare_exchange(&cpu.control, address, size, expected, new).set(cpu, s(i));
    true
}

/// `casp`: with two registers for each value, which begin with an even one.
pub fn compare_and_swap_pair(cpu: &mut Cpu, i: u32) -> bool {
    let (s, t) = (s(i), t(i));
    if bits(i, 14, 10) != 31 || s & 1 != 0 || t & 1 != 0 {
        return false;
    }
    let address = u64::get_sp(cpu, n(i));
    let pair = |cpu: &Cpu, first| (u64::get(cpu, first), u64::get(cpu, first + 1));
    let (expected, new) = (pair(cpu, s), pair(cpu, t));
    if bit(i, 30) {
        check_16(&cpu.control, address);
        let both = |(low, high): (u64, u64)| (high as u128) << 64 | low as u128;
        let old = compare_exchange_both(&cpu.control, address, both(expected), both(new));
        (old as u64).set(cpu, s);
        ((old >> 64) as u64).set(cpu, s + 1);
    } else {
        let both = |(low, high): (u64, u64)| high << 32 | low as u32 as u64;
        let old = compare_exchange(&cpu.control, address, 8, both(expected), both(new));
        (old as u32 as u64).set(cpu, s);
        (old >> 32).set(cpu, s + 1);
    }
    true
}

/// `ldadd` `ldclr` `ldeor` `ldset` `ldsmax` `ldsmin` `ldumax` `ldumin` `swp`, and `ldapr` in
/// the same place.
pub fn change(cpu: &mut Cpu, i: u32) -> bool {
    let (address, size) = (u64::get_sp(cpu, n(i)), 1u32 << bits(i, 31, 30));
    let operand = u64::get(cpu, s(i));
    let control = &cpu.control;
    let simple = |change, operand| atomic::change(control, address, size, change, operand);
    let old = match bits(i, 15, 12) {
        0b0000 => simple(Change::Add, operand),
        0b0001 => simple(Change::And, !operand),
        0b0010 => simple(Change::Xor, operand),
        0b0011 => simple(Change::Or, operand),
        0b0100..=0b0111 => {
            let (is_min, is_unsigned) = (bit(i, 12), bit(i, 13));
            keep_one(control, address, size, operand, is_min, is_unsigned)
        }
        0b1000 => simple(Change::Swap, operand),
        // `ldapr` is like `ldar`, but allows more reordering.
        0b1100 if bits(i, 23, 22) == 0b10 && s(i) == 31 => atomic::load(control, address, size),
        _ => return false,
    };
    old.set(cpu, t(i));
    true
}

/// Stores the larger or the smaller one of two numbers. Returns the old value.
fn keep_one(
    control: &Control,
    address: u64,
    size: u32,
    operand: u64,
    is_min: bool,
    is_unsigned: bool,
) -> u64 {
    let unused = 64 - 8 * size;
    let operand = operand << unused >> unused;
    // Moves a number so that comparing it without a sign gives the right order.
    let order = |value: u64| value << unused ^ if is_unsigned { 0 } else { 1 << 63 };
    let mut old = atomic::load(control, address, size);
    loop {
        let is_kept = (order(old) < order(operand)) == is_min || old == operand;
        let new = if is_kept { old } else { operand };
        match compare_exchange(control, address, size, old, new) {
            seen if seen == old => return old,
            seen => old = seen,
        }
    }
}
