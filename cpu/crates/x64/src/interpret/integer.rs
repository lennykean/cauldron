//! Instructions on general registers and memory, in all sizes. The most frequent ones only
//! come here in rare forms, see `fast.rs`.

use super::fast::push;
use super::memory::{
    address, change, compare_exchange, compare_exchange_pair, read, read_sized, replace, write,
    write_sized,
};
use super::{Flow, signal};
use crate::Cpu;
use crate::flags::{AF, CF, OF, PF, SF, ZF, kind};
use crate::instruction::{Form, HIGH, Instruction, Operation, SHORT_ADDRESS};
use crate::state::{RAX, RBP, RBX, RCX, RDX, RSP};
use guest::Exit;
use guest::memory::Change;

/// The bits that a number of this size has.
#[inline(always)]
pub fn mask(size: u32) -> u64 {
    u64::MAX >> (64 - (8 << size))
}

/// Extends a number of this size with its sign.
#[inline(always)]
pub fn signed(value: u64, size: u32) -> i64 {
    let shift = 64 - (8 << size);
    (value << shift) as i64 >> shift
}

/// Reads a register, also `ah` and the like. The upper bits are 0.
#[inline(always)]
pub fn register(cpu: &Cpu, number: u8, size: u32) -> u64 {
    if number >= HIGH {
        return cpu.reg(number - HIGH) >> 8 & 0xFF;
    }
    cpu.reg(number) & mask(size)
}

/// Changes a register. 4 bytes clear the upper half, 1 and 2 bytes leave the rest alone.
#[inline(always)]
pub fn set_register(cpu: &mut Cpu, number: u8, size: u32, value: u64) {
    if number >= HIGH {
        let number = number - HIGH;
        return cpu.set_reg(number, cpu.reg(number) & !0xFF00 | (value & 0xFF) << 8);
    }
    let value = value & mask(size);
    let value = if size < 2 { cpu.reg(number) & !mask(size) | value } else { value };
    cpu.set_reg(number, value);
}

/// Reads the operand that can be a register or memory.
#[inline(always)]
pub fn operand(cpu: &Cpu, i: &Instruction, size: u32) -> u64 {
    if i.is_memory() {
        return read_sized(cpu, address(cpu, i), size);
    }
    register(cpu, i.base, size)
}

#[inline(always)]
pub fn set_operand(cpu: &mut Cpu, i: &Instruction, size: u32, value: u64) {
    if i.is_memory() {
        return write_sized(cpu, address(cpu, i), size, value);
    }
    set_register(cpu, i.base, size, value)
}

/// Replaces the operand by what `new` makes of it, atomically if there is a `lock`. Returns
/// the old value.
#[inline(always)]
fn update(cpu: &mut Cpu, i: &Instruction, new: impl Fn(u64) -> u64) -> u64 {
    let size = i.size();
    if i.is_locked() {
        return replace(cpu, address(cpu, i), size, |old| new(old) & mask(size));
    }
    let old = operand(cpu, i, size);
    set_operand(cpu, i, size, new(old));
    old
}

/// `add` to `cmp`
pub fn arithmetic(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let size = i.size();
    let operation = i.operation();
    let carry = matches!(operation, Adc | Sbb) && cpu.flags().carry();
    let carry_in = carry as u64;
    let result = |a: u64, b: u64| match operation {
        Add | Adc => a.wrapping_add(b).wrapping_add(carry_in),
        Or => a | b,
        And => a & b,
        Xor => a ^ b,
        _ => a.wrapping_sub(b).wrapping_sub(carry_in),
    };
    let (a, b);
    match i.form() {
        Form::RegRm => {
            (a, b) = (register(cpu, i.reg, size), operand(cpu, i, size));
            if operation != Cmp {
                set_register(cpu, i.reg, size, result(a, b));
            }
        }
        form => {
            b = if form == Form::RmImm { i.constant() } else { register(cpu, i.reg, size) };
            a = if operation == Cmp {
                operand(cpu, i, size)
            } else {
                update(cpu, i, |a| result(a, b))
            };
        }
    }
    match operation {
        Or | And | Xor => cpu.set_flags(kind::RESULT + size, result(a, b), 0),
        Add | Adc => cpu.set_flags(if carry { kind::ADD_CARRY } else { kind::ADD } + size, a, b),
        _ => cpu.set_flags(if carry { kind::SUB_BORROW } else { kind::SUB } + size, a, b),
    }
}

pub fn test(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let other = if i.form() == Form::RmImm { i.constant() } else { register(cpu, i.reg, size) };
    let result = operand(cpu, i, size) & other;
    cpu.set_flags(kind::RESULT + size, result, 0);
}

pub fn not(cpu: &mut Cpu, i: &Instruction) {
    update(cpu, i, |a| !a);
}

pub fn neg(cpu: &mut Cpu, i: &Instruction) {
    let old = update(cpu, i, |a| a.wrapping_neg());
    cpu.set_flags(kind::SUB + i.size(), 0, old);
}

/// `inc` and `dec` leave the carry alone.
pub fn step_by(cpu: &mut Cpu, i: &Instruction, step: u64) {
    let size = i.size();
    let carry = cpu.flags().carry() as u64;
    let old = update(cpu, i, |a| a.wrapping_add(step));
    let result = old.wrapping_add(step);
    // Up to the smallest number, or down to the largest.
    let smallest = 1 << ((8 << size) - 1);
    let limit = if step == 1 { smallest } else { smallest - 1 };
    let overflow = (result & mask(size) == limit) as u64;
    let half_carry = (old ^ result) & AF as u64;
    cpu.set_flags(kind::RESULT + size, result, carry | half_carry | overflow * OF as u64);
}

/// `rol` to `sar`
pub fn shift(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let size = i.size();
    let bits = 8 << size;
    let count = if i.form() == Form::RmCl { cpu.regs[RCX] as u32 } else { i.imm };
    let count = count & if size == 3 { 63 } else { 31 };
    let top = bits - 1;
    let carry_in = cpu.flags().carry();
    // Shifts all bits out at once, if the count is large enough.
    let shl = |a: u64, count: u32| if count >= 64 { 0 } else { a << count };
    let shr = |a: u64, count: u32| if count >= 64 { 0 } else { a >> count };

    let operation = i.operation();
    let result = |a: u64| match operation {
        Rol => {
            let count = count % bits;
            shl(a, count) | shr(a, bits - count)
        }
        Ror => {
            let count = count % bits;
            shr(a, count) | shl(a, bits - count)
        }
        Rcl => {
            let count = count % (bits + 1);
            if count == 0 {
                return a;
            }
            shl(a, count) | (carry_in as u64) << (count - 1) | shr(a, bits + 1 - count)
        }
        Rcr => {
            let count = count % (bits + 1);
            if count == 0 {
                return a;
            }
            shr(a, count) | shl(carry_in as u64, bits - count) | shl(a, bits + 1 - count)
        }
        Shl | Sal => shl(a, count),
        Shr => shr(a, count),
        _ => (signed(a, size) >> count) as u64,
    };
    let old = update(cpu, i, result);
    if count == 0 {
        return;
    }
    let result = result(old) & mask(size);
    let top_bit = |value: u64| value >> top & 1 != 0;
    let bit = |value: u64, number: u32| shr(value, number) & 1 != 0;
    let (carry, overflow) = match operation {
        Rol => (result & 1 != 0, top_bit(result) != (result & 1 != 0)),
        Ror => (top_bit(result), top_bit(result) != bit(result, top - 1)),
        Rcl => {
            let count = count % (bits + 1);
            let carry = if count == 0 { carry_in } else { bit(old, bits - count) };
            (carry, top_bit(result) != carry)
        }
        Rcr => {
            let count = count % (bits + 1);
            let carry = if count == 0 { carry_in } else { bit(old, count - 1) };
            (carry, top_bit(result) != bit(result, top - 1))
        }
        Shl | Sal => {
            let carry = count <= bits && bit(old, bits - count);
            (carry, top_bit(result) != carry)
        }
        Shr => (bit(old, count - 1), top_bit(old)),
        _ => (signed(old, size) >> (count - 1) & 1 != 0, false),
    };
    let flags = carry as u32 * CF | overflow as u32 * OF;
    if operation < Shl {
        // Rotating changes only these two.
        cpu.change_flags(CF | OF, flags);
    } else {
        cpu.set_flags(kind::RESULT + size, result, flags as u64);
    }
}

/// `shld` and `shrd`
pub fn double_shift(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let size = i.size();
    let bits = 8 << size;
    let count = if matches!(i.operation(), ShldCl | ShrdCl) { cpu.regs[RCX] as u32 } else { i.imm };
    let count = count & if size == 3 { 63 } else { 31 };
    let old = operand(cpu, i, size);
    let other = register(cpu, i.reg, size);
    if count == 0 {
        return set_operand(cpu, i, size, old);
    }
    let is_left = matches!(i.operation(), Shld | ShldCl);
    let (first, second) = (old as u128, other as u128);
    // The numbers next to each other. With 2 bytes, the count can be larger than one of them.
    // Then the result is undefined, and real CPUs go on with the first number.
    let (all, left_end) = match (is_left, count > bits) {
        (true, false) => (first << bits | second, 2 * bits),
        (false, false) => (second << bits | first, 0),
        (_, true) => (first << (2 * bits) | second << bits | first, 3 * bits),
    };
    let (result, carry) = if is_left {
        ((all >> (left_end - bits - count)) as u64, all >> (left_end - count) & 1 != 0)
    } else {
        ((all >> count) as u64, all >> (count - 1) & 1 != 0)
    };
    set_operand(cpu, i, size, result);
    let overflow = (old ^ result) >> (bits - 1) & 1 != 0;
    let flags = carry as u32 * CF | overflow as u32 * OF;
    cpu.set_flags(kind::RESULT + size, result, flags as u64);
}

/// `bt`, `bts`, `btr` and `btc`
pub fn bit_test(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let size = i.size();
    let bits = 8u64 << size;
    let number = if i.form() == Form::RmImm { i.imm as u64 } else { register(cpu, i.reg, size) };
    let bit = 1 << (number & (bits - 1));
    let mut place = 0;
    if i.is_memory() {
        place = address(cpu, i);
        if i.form() != Form::RmImm {
            // The number can be that of a bit far away, in both directions.
            let words = signed(number, size) >> (3 + size);
            place = place.wrapping_add((words << size) as u64);
        }
    }
    let new = |old: u64| match i.operation() {
        Bts => old | bit,
        Btr => old & !bit,
        _ => old ^ bit,
    };
    let old;
    if i.is_locked() {
        old = match i.operation() {
            Bts => change(cpu, place, size, Change::Or, bit),
            Btr => change(cpu, place, size, Change::And, !bit & mask(size)),
            _ => change(cpu, place, size, Change::Xor, bit),
        };
    } else if i.is_memory() {
        old = read_sized(cpu, place, size);
        if i.operation() != Bt {
            write_sized(cpu, place, size, new(old));
        }
    } else {
        old = register(cpu, i.base, size);
        if i.operation() != Bt {
            set_register(cpu, i.base, size, new(old));
        }
    }
    cpu.change_flags(CF, (old & bit != 0) as u32);
}

/// `mul` and `imul` with a result of twice the size.
pub fn multiply(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let bits = 8 << size;
    let other = operand(cpu, i, size);
    let a = register(cpu, RAX as u8, size);
    let (product, is_long);
    if i.operation() == Operation::Mul {
        product = a as u128 * other as u128;
        is_long = product >> bits != 0;
    } else {
        let long = signed(a, size) as i128 * signed(other, size) as i128;
        product = long as u128;
        is_long = long != signed(product as u64, size) as i128;
    }
    let low = product as u64 & mask(size);
    if size == 0 {
        set_register(cpu, RAX as u8, 1, product as u64);
    } else {
        set_register(cpu, RAX as u8, size, low);
        set_register(cpu, RDX as u8, size, (product >> bits) as u64);
    }
    cpu.set_flags(kind::RESULT + size, low, is_long as u64 * (CF | OF) as u64);
}

/// `imul` with a result of the same size.
pub fn multiply_short(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let a = signed(operand(cpu, i, size), size) as i128;
    let b = if i.form() == Form::RmImm {
        signed(i.constant(), size)
    } else {
        signed(register(cpu, i.reg, size), size)
    };
    let product = a * b as i128;
    set_register(cpu, i.reg, size, product as u64);
    let is_cut = product != signed(product as u64, size) as i128;
    cpu.set_flags(kind::RESULT + size, product as u64, is_cut as u64 * (CF | OF) as u64);
}

/// `div` and `idiv`
pub fn divide(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let size = i.size();
    let bits = 8 << size;
    let divisor = operand(cpu, i, size);
    let low = register(cpu, RAX as u8, size);
    let high =
        if size == 0 { register(cpu, RAX as u8 + HIGH, 0) } else { register(cpu, RDX as u8, size) };
    let result = if i.operation() == Operation::Div {
        if divisor == 0 || high >= divisor {
            None
        } else if high == 0 {
            Some((low / divisor, low % divisor))
        } else {
            let all = (high as u128) << bits | low as u128;
            let divisor = divisor as u128;
            Some(((all / divisor) as u64, (all % divisor) as u64))
        }
    } else {
        let divisor = signed(divisor, size);
        let is_short = high == (signed(low, size) >> 63) as u64 & mask(size);
        if is_short && divisor != 0 && divisor != -1 {
            let low = signed(low, size);
            Some(((low / divisor) as u64, (low % divisor) as u64))
        } else {
            // Two halves next to each other, then the sign.
            let unused = 128 - 2 * bits;
            let all = ((high as u128) << bits | low as u128) << unused;
            let all = all as i128 >> unused;
            let quotient = all.checked_div(divisor as i128);
            let fits = quotient.is_some_and(|q| q == signed(q as u64, size) as i128);
            fits.then(|| {
                let quotient = quotient.unwrap_or(0);
                let rest = all.wrapping_sub(quotient.wrapping_mul(divisor as i128));
                (quotient as u64, rest as u64)
            })
        }
    };
    let Some((quotient, rest)) = result else {
        cpu.control.exit_info = signal::DIVISION;
        return Err(Exit::Fault);
    };
    set_register(cpu, RAX as u8, size, quotient);
    set_register(cpu, if size == 0 { HIGH } else { RDX as u8 }, size, rest);
    Ok(())
}

/// `bsf` and `bsr`
pub fn bit_scan(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let value = operand(cpu, i, size);
    if value == 0 {
        // The register is not touched. The manual says that this is undefined, but programs
        // rely on it, and AMD promises it.
        return cpu.change_flags(ZF, ZF);
    }
    let number = if i.operation() == Operation::Bsf {
        value.trailing_zeros()
    } else {
        63 - value.leading_zeros()
    };
    set_register(cpu, i.reg, size, number as u64);
    cpu.change_flags(ZF, 0);
}

pub fn popcnt(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let value = operand(cpu, i, size);
    set_register(cpu, i.reg, size, value.count_ones() as u64);
    cpu.set_flags(kind::EXPLICIT, (value == 0) as u64 * ZF as u64, 0);
}

pub fn bswap(cpu: &mut Cpu, i: &Instruction) {
    let value = cpu.reg(i.base);
    let (size, value) = match i.size() {
        3 => (3, value.swap_bytes()),
        2 => (2, (value as u32).swap_bytes() as u64),
        // Undefined. Real CPUs clear the two bytes.
        _ => (1, 0),
    };
    set_register(cpu, i.base, size, value);
}

/// CRC-32C, one byte at a time.
static CRC: [u32; 256] = {
    let mut table = [0; 256];
    let mut byte = 0;
    while byte < 256 {
        let mut crc = byte as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = crc >> 1 ^ if crc & 1 != 0 { 0x82F6_3B78 } else { 0 };
            bit += 1;
        }
        table[byte] = crc;
        byte += 1;
    }
    table
};

pub fn crc32(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let mut value = operand(cpu, i, size);
    let mut crc = cpu.reg(i.reg) as u32;
    for _ in 0..1 << size {
        crc = crc >> 8 ^ CRC[(crc as u8 ^ value as u8) as usize];
        value >>= 8;
    }
    cpu.set_reg(i.reg, crc as u64);
}

pub fn mov(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    match i.form() {
        Form::RegRm => {
            let value = operand(cpu, i, size);
            set_register(cpu, i.reg, size, value);
        }
        Form::RmImm => set_operand(cpu, i, size, i.constant()),
        _ => {
            let value = register(cpu, i.reg, size);
            set_operand(cpu, i, size, value);
        }
    }
}

/// `movzx`, `movsx` and `movsxd`
pub fn extend(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let value = match i.operation() {
        MovzxByte => operand(cpu, i, 0),
        MovzxWord => operand(cpu, i, 1),
        MovsxByte => signed(operand(cpu, i, 0), 0) as u64,
        MovsxWord => signed(operand(cpu, i, 1), 1) as u64,
        // With 2 bytes, it reads only 2.
        _ => signed(operand(cpu, i, i.size().min(2)), i.size().min(2)) as u64,
    };
    set_register(cpu, i.reg, i.size(), value);
}

pub fn lea(cpu: &mut Cpu, i: &Instruction) {
    let value = address(cpu, i);
    set_register(cpu, i.reg, i.size(), value);
}

/// With memory, `xchg` is always atomic.
pub fn xchg(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let new = register(cpu, i.reg, size);
    let old = if i.is_memory() {
        change(cpu, address(cpu, i), size, Change::Swap, new)
    } else {
        let old = register(cpu, i.base, size);
        set_register(cpu, i.base, size, new);
        old
    };
    set_register(cpu, i.reg, size, old);
}

pub fn xadd(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let b = register(cpu, i.reg, size);
    let a;
    if i.is_locked() {
        a = change(cpu, address(cpu, i), size, Change::Add, b);
        set_register(cpu, i.reg, size, a);
    } else {
        a = operand(cpu, i, size);
        // The sum has to stay if both are the same register.
        if i.is_memory() {
            set_operand(cpu, i, size, a.wrapping_add(b));
            set_register(cpu, i.reg, size, a);
        } else {
            set_register(cpu, i.reg, size, a);
            set_register(cpu, i.base, size, a.wrapping_add(b));
        }
    }
    cpu.set_flags(kind::ADD + size, a, b);
}

pub fn cmpxchg(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let expected = register(cpu, RAX as u8, size);
    let new = register(cpu, i.reg, size);
    let old;
    if i.is_locked() {
        old = compare_exchange(cpu, address(cpu, i), size, expected, new);
    } else {
        old = operand(cpu, i, size);
        // Writes nothing if the comparison fails. So the upper half of a register stays, too.
        if old == expected {
            set_operand(cpu, i, size, new);
        }
    }
    if old != expected {
        set_register(cpu, RAX as u8, size, old);
    }
    cpu.set_flags(kind::SUB + size, expected, old);
}

/// `cmpxchg8b` and `cmpxchg16b`
pub fn cmpxchg_pair(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let place = address(cpu, i);
    let is_equal;
    if i.size() == 3 {
        let pair = |high: usize, low: usize| cpu.regs[high] << 32 | cpu.regs[low] as u32 as u64;
        let (expected, new) = (pair(RDX, RAX), pair(RCX, RBX));
        let old = compare_exchange(cpu, place, 3, expected, new);
        is_equal = old == expected;
        if !is_equal {
            cpu.regs[RAX] = old as u32 as u64;
            cpu.regs[RDX] = old >> 32;
        }
    } else {
        if place & 15 != 0 {
            cpu.control.exit_info = signal::PROTECTION;
            return Err(Exit::Fault);
        }
        let pair = |high: usize, low: usize| (cpu.regs[high] as u128) << 64 | cpu.regs[low] as u128;
        let (expected, new) = (pair(RDX, RAX), pair(RCX, RBX));
        let old = compare_exchange_pair(cpu, place, expected, new);
        is_equal = old == expected;
        if !is_equal {
            cpu.regs[RAX] = old as u64;
            cpu.regs[RDX] = (old >> 64) as u64;
        }
    }
    cpu.change_flags(ZF, is_equal as u32 * ZF);
    Ok(())
}

pub fn cmov(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    // Memory is read in any case.
    let value = operand(cpu, i, size);
    let is_true = cpu.flags().condition(i.imm as u8);
    let value = if is_true { value } else { register(cpu, i.reg, size) };
    set_register(cpu, i.reg, size, value);
}

pub fn set(cpu: &mut Cpu, i: &Instruction) {
    let value = cpu.flags().condition(i.imm as u8) as u64;
    set_operand(cpu, i, 0, value);
}

/// `cbw`, `cwde` and `cdqe`
pub fn extend_a(cpu: &mut Cpu, i: &Instruction) {
    let value = signed(cpu.regs[RAX], i.size() - 1) as u64;
    set_register(cpu, RAX as u8, i.size(), value);
}

/// `cwd`, `cdq` and `cqo`
pub fn extend_da(cpu: &mut Cpu, i: &Instruction) {
    let sign = signed(cpu.regs[RAX], i.size()) >> 63;
    set_register(cpu, RDX as u8, i.size(), sign as u64);
}

/// `push` with 2 bytes, or from memory.
pub fn push_operand(cpu: &mut Cpu, i: &Instruction) {
    let value = operand(cpu, i, i.size());
    push_sized(cpu, i, value);
}

pub fn push_sized(cpu: &mut Cpu, i: &Instruction, value: u64) {
    if i.size() == 3 {
        return push(cpu, i, value);
    }
    let to = cpu.regs[RSP].wrapping_sub(2);
    write(cpu, to, value as u16);
    cpu.regs[RSP] = to;
}

pub fn pop_sized(cpu: &mut Cpu, size: u32) -> u64 {
    let value = read_sized(cpu, cpu.regs[RSP], size);
    cpu.regs[RSP] = cpu.regs[RSP].wrapping_add(1 << size);
    value
}

pub fn pop_operand(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let old = cpu.regs[RSP];
    let value = pop_sized(cpu, size);
    if i.is_memory() {
        // An address with rsp uses the new value. Write first: this can trap.
        let to = address(cpu, i);
        let new = core::mem::replace(&mut cpu.regs[RSP], old);
        write_sized(cpu, to, size, value);
        cpu.regs[RSP] = new;
    } else {
        set_register(cpu, i.base, size, value);
    }
}

pub fn push_flags(cpu: &mut Cpu, i: &Instruction) {
    let flags = cpu.rflags();
    push_sized(cpu, i, flags);
}

pub fn pop_flags(cpu: &mut Cpu, i: &Instruction) {
    let value = pop_sized(cpu, i.size());
    let old = if i.size() == 3 { 0 } else { cpu.rflags() & !0xFFFF };
    cpu.set_rflags(old | value);
}

const LOW_FLAGS: u32 = CF | PF | AF | ZF | SF;

pub fn lahf(cpu: &mut Cpu) {
    let flags = cpu.flags().arithmetic() & LOW_FLAGS | 2;
    set_register(cpu, HIGH, 0, flags as u64);
}

pub fn sahf(cpu: &mut Cpu) {
    let flags = register(cpu, HIGH, 0) as u32;
    cpu.change_flags(LOW_FLAGS, flags);
}

pub fn enter(cpu: &mut Cpu, i: &Instruction) {
    let (room, level) = (i.imm as u16 as u64, i.imm >> 16 & 31);
    let size = i.size();
    let frame = cpu.regs[RBP];
    push_sized(cpu, i, frame);
    let new_frame = cpu.regs[RSP];
    if level > 0 {
        // The frames of the functions around this one. No compiler uses it.
        for n in 1..level as u64 {
            let outer = read_sized(cpu, frame.wrapping_sub(n << size), size);
            push_sized(cpu, i, outer);
        }
        push_sized(cpu, i, new_frame);
    }
    cpu.regs[RBP] = new_frame;
    cpu.regs[RSP] = cpu.regs[RSP].wrapping_sub(room);
}

pub fn leave(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let frame = cpu.regs[RBP];
    let value = read_sized(cpu, frame, size);
    set_register(cpu, RBP as u8, size, value);
    cpu.regs[RSP] = frame.wrapping_add(1 << size);
}

pub fn xlat_address(cpu: &Cpu, i: &Instruction) -> u64 {
    let place = cpu.regs[RBX].wrapping_add(cpu.regs[RAX] & 0xFF);
    let place = if i.imm & SHORT_ADDRESS != 0 { place as u32 as u64 } else { place };
    cpu.reg(i.base).wrapping_add(place)
}

pub fn xlat(cpu: &mut Cpu, i: &Instruction) {
    let value: u8 = read(cpu, xlat_address(cpu, i));
    set_register(cpu, RAX as u8, 0, value as u64);
}

/// The numbers of the segments, as Linux sets them for 64-bit programs.
const SEGMENTS: [u16; 6] = [0, 0x33, 0x2B, 0, 0, 0];

pub fn from_segment(cpu: &mut Cpu, i: &Instruction) {
    set_operand(cpu, i, i.size(), SEGMENTS[i.reg as usize] as u64);
}

/// Programs only ever write what is already there, or 0.
pub fn to_segment(cpu: &mut Cpu, i: &Instruction) {
    operand(cpu, i, 1);
}

/// `loop`, `loope`, `loopne` and `jrcxz`. A `Continue` stands behind them.
pub fn count_and_jump(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let size = i.size();
    let mut counter = register(cpu, RCX as u8, size);
    let is_taken = if i.reg == 3 {
        counter == 0
    } else {
        counter = counter.wrapping_sub(1) & mask(size);
        set_register(cpu, RCX as u8, size, counter);
        let is_zero = cpu.flags().arithmetic() & ZF != 0;
        counter != 0 && (i.reg == 2 || is_zero == (i.reg == 1))
    };
    if is_taken {
        cpu.control.pc = i.imm as u64;
        return Err(Exit::Lookup);
    }
    Ok(())
}

pub fn jump_to(cpu: &mut Cpu, i: &Instruction) -> Flow {
    cpu.control.pc = operand(cpu, i, 3);
    Err(Exit::Lookup)
}

pub fn call_to(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let to = operand(cpu, i, 3);
    push(cpu, i, i.imm as u64);
    cpu.control.pc = to;
    Err(Exit::Lookup)
}
