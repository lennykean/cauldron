//! The old floating point unit. C uses it for `long double`.
//!
//! Its eight registers are a stack. All of them have 64 bits of precision, but a program can
//! ask for results with less. Everything is calculated with integers, see [`crate::float`].

mod functions;
mod wide;

use crate::Cpu;
use crate::flags::{CF, PF, ZF, kind};
use crate::float::{
    self, DENORMAL, DIVIDE_BY_ZERO, DOUBLE, EXTENDED, Environment, Format, INDEFINITE, INEXACT,
    INVALID, Kind, Number, Rounding, SINGLE,
};
use crate::instruction::Instruction;
use crate::interpret::memory::{address, read, write};
use crate::interpret::{Flow, float_signal};
use crate::state::RAX;
use core::cmp::Ordering;
use guest::Exit;

/// A register: 64 bits of significand, 15 of exponent and a sign.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Extended {
    pub significand: u64,
    /// The sign is bit 15.
    pub exponent: u16,
}

const SIGN: u16 = 1 << 15;
const FIRST_BIT: u64 = 1 << 63;

impl Extended {
    fn unpack(self) -> Number {
        let negative = self.exponent & SIGN != 0;
        let field = self.exponent & !SIGN;
        let significand = self.significand;
        let number = Number::finite(negative, field as i32 - EXTENDED.bias, significand);
        let has_first_bit = significand & FIRST_BIT != 0;
        match field {
            0 if significand == 0 => float::ZERO.with_sign(negative),
            0 => {
                let zeros = significand.leading_zeros();
                Number {
                    is_denormal: true,
                    exponent: 1 - EXTENDED.bias - zeros as i32,
                    significand: significand << zeros,
                    ..number
                }
            }
            _ if !has_first_bit => Number { kind: Kind::Unsupported, ..number },
            0x7FFF => {
                let kind = match significand << 1 {
                    0 => Kind::Infinite,
                    fraction if fraction & FIRST_BIT != 0 => Kind::Quiet,
                    _ => Kind::Signaling,
                };
                Number { kind, ..number }
            }
            _ => number,
        }
    }

    /// The number has been rounded for this format.
    fn pack(number: Number) -> Extended {
        let sign = if number.negative { SIGN } else { 0 };
        let smallest = 1 - EXTENDED.bias;
        let (field, significand) = match number.kind {
            Kind::Zero => (0, 0),
            Kind::Finite if number.exponent >= smallest => {
                ((number.exponent + EXTENDED.bias) as u16, number.significand)
            }
            Kind::Finite => (0, number.significand >> (smallest - number.exponent)),
            _ => (0x7FFF, number.significand),
        };
        Extended { significand, exponent: sign | field }
    }
}

/// The state of the unit, in 144 bytes. It is 16-byte aligned.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug)]
pub struct X87 {
    /// 0: The registers at their fixed places. The top of the stack is `regs[top]`. The MMX
    /// registers are the significands, without regard to `top`.
    pub regs: [Extended; 8],
    /// 128: Rounding, precision, and which errors do not trap.
    pub control: u16,
    /// 130: What has happened, and the result of the last comparison. Without `top`.
    pub status: u16,
    /// 132: One bit for each place: does it hold something?
    pub used: u8,
    /// 133
    pub top: u8,
    /// 134: The last opcode. Nothing here sets it, but it is part of what programs save.
    pub opcode: u16,
}

impl Default for X87 {
    /// As after `fninit`.
    fn default() -> Self {
        X87 {
            regs: [Extended::default(); 8],
            control: 0x37F,
            status: 0,
            used: 0,
            top: 0,
            opcode: 0,
        }
    }
}

// Bits of the status word. The lowest six are those of `float`.
/// The stack was full or empty.
const STACK_FAULT: u16 = 1 << 6;
/// There is an error that the program wants to know about.
const ERROR: u16 = 1 << 7;
const C0: u16 = 1 << 8;
const C1: u16 = 1 << 9;
const C2: u16 = 1 << 10;
const C3: u16 = 1 << 14;
const CONDITIONS: u16 = C0 | C1 | C2 | C3;
/// Always the same as [`ERROR`].
const BUSY: u16 = 1 << 15;

/// These errors stop an instruction before it changes anything, if they are not masked.
const EARLY: u16 = (INVALID | DENORMAL | DIVIDE_BY_ZERO) as u16;

impl X87 {
    /// The status word as programs see it.
    pub fn status_word(&self) -> u16 {
        self.status & !(7 << 11) | (self.top as u16 & 7) << 11
    }

    pub fn set_status_word(&mut self, status: u16) {
        self.top = (status >> 11 & 7) as u8;
        self.status = status & !(7 << 11);
        self.update_error();
    }

    fn update_error(&mut self) {
        let is_error = self.status & !self.control & 0x3F != 0;
        self.status &= !(ERROR | BUSY);
        if is_error {
            self.status |= ERROR | BUSY;
        }
    }

    /// Two bits for each place: 0 for a number, 1 for zero, 2 for anything special, and 3 if
    /// it is empty.
    fn tags(&self) -> u16 {
        let tag = |place: usize| {
            if self.used >> place & 1 == 0 {
                return 3;
            }
            match self.regs[place].unpack() {
                Number { is_denormal: true, .. } => 2,
                Number { kind: Kind::Finite, .. } => 0,
                Number { kind: Kind::Zero, .. } => 1,
                _ => 2,
            }
        };
        (0..8).fold(0, |all, place| all | tag(place) << (2 * place))
    }

    fn set_tags(&mut self, tags: u16) {
        self.used = (0..8).fold(0, |all, n| all | ((tags >> (2 * n) & 3 != 3) as u8) << n);
    }

    fn place(&self, n: u8) -> usize {
        (self.top.wrapping_add(n) & 7) as usize
    }

    fn is_used(&self, n: u8) -> bool {
        self.used >> self.place(n) & 1 != 0
    }

    fn get(&self, n: u8) -> Extended {
        self.regs[self.place(n)]
    }

    fn set(&mut self, n: u8, value: Extended) {
        let place = self.place(n);
        self.regs[place] = value;
        self.used |= 1 << place;
    }

    fn free(&mut self, n: u8) {
        self.used &= !(1 << self.place(n));
    }

    fn pop(&mut self) {
        self.free(0);
        self.top = self.top.wrapping_add(1) & 7;
    }

    fn environment(&self) -> Environment {
        Environment::new(Rounding::from_bits(self.control as u32 >> 10))
    }

    /// The format of results. The range of the exponent is always the full one.
    fn format(&self) -> Format {
        let precision = [24, 64, 53, 64][self.control as usize >> 8 & 3];
        Format { precision, ..EXTENDED }
    }

    /// Notes what happened. Returns false if the instruction must not change anything,
    /// because the program wants to know about the error.
    fn finish(&mut self, env: &Environment) -> bool {
        self.status &= !C1;
        if env.is_rounded_up && env.flags & INEXACT != 0 {
            self.status |= C1;
        }
        self.report(env.flags as u16)
    }

    fn report(&mut self, flags: u16) -> bool {
        self.status |= flags;
        self.update_error();
        flags & EARLY & !self.control == 0
    }

    /// Reports that a register is empty. Returns false if the instruction must not go on.
    fn misses_register(&mut self) -> bool {
        self.status &= !C1;
        self.report(INVALID as u16 | STACK_FAULT)
    }

    /// Reports that the stack is full. Returns false if the instruction must not go on.
    fn is_too_full(&mut self) -> bool {
        self.status |= C1;
        self.report(INVALID as u16 | STACK_FAULT)
    }

    /// Puts a value on the stack.
    fn push(&mut self, value: Extended) {
        let is_full = self.is_used(7);
        if is_full && !self.is_too_full() {
            return;
        }
        if !is_full {
            self.status &= !C1;
        }
        self.top = self.top.wrapping_sub(1) & 7;
        self.set(0, if is_full { Extended::pack(INDEFINITE) } else { value });
    }

    fn set_conditions(&mut self, conditions: u16) {
        self.status = self.status & !CONDITIONS | conditions;
    }
}

/// Runs one instruction. `imm` has the lower 3 bits of the opcode, then the byte behind it.
pub fn execute(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let opcode = i.imm >> 8;
    let field = i.imm as u8 >> 3 & 7;
    // The names of those that ignore an error begin with `fn`.
    let waits = match (i.is_memory(), opcode, field) {
        (true, 1 | 5, 6 | 7) | (false, 3 | 7, 4) => false,
        _ => true,
    };
    if waits && cpu.x87.status & ERROR != 0 {
        let flags = cpu.x87.status & !cpu.x87.control & 0x3F;
        cpu.control.exit_info = float_signal(flags as u32);
        return Err(Exit::Fault);
    }
    let is_known = if i.is_memory() {
        with_memory(cpu, i, opcode, field)
    } else {
        with_registers(cpu, opcode, field, i.imm as u8 & 7)
    };
    if is_known { Ok(()) } else { Err(Exit::Undefined) }
}

/// Returns false if there is no such instruction.
fn with_registers(cpu: &mut Cpu, opcode: u32, field: u8, n: u8) -> bool {
    match (opcode, field) {
        // The comparisons have more than one code.
        (0 | 4, 2) => _ = compare_with(cpu, n, true),
        (0 | 4, 3) | (6, 2) => {
            if compare_with(cpu, n, true) {
                cpu.x87.pop();
            }
        }
        (0, _) => _ = arithmetic(cpu, field, n, 0),
        (4, _) => _ = arithmetic(cpu, field, n, n),
        (1, _) => return with_top(cpu, field, n),

        (2 | 3, 0..=3) => move_if(cpu, field, n, opcode == 3),
        (2, 5) if n == 1 => {
            if compare_with(cpu, n, false) {
                cpu.x87.pop();
                cpu.x87.pop();
            }
        }
        (3, 4) => match n {
            2 => cpu.x87.status &= !(0x7F | ERROR | BUSY),
            3 => cpu.x87 = X87 { regs: cpu.x87.regs, ..X87::default() },
            // These did something on the first CPUs.
            0 | 1 | 4 => {}
            _ => return false,
        },
        (3, 5 | 6) => _ = compare_to_flags(cpu, n, field == 6),

        (5, 0) => cpu.x87.free(n),
        (5 | 7, 1) => exchange(cpu, n),
        (5, 2) => _ = store_register(cpu, n),
        (5, 3) | (7, 2 | 3) => {
            if store_register(cpu, n) {
                cpu.x87.pop();
            }
        }
        (5, 4) => _ = compare_with(cpu, n, false),
        (5, 5) => {
            if compare_with(cpu, n, false) {
                cpu.x87.pop();
            }
        }

        (6, 3) if n == 1 => {
            if compare_with(cpu, n, true) {
                cpu.x87.pop();
                cpu.x87.pop();
            }
        }
        (6, 0 | 1 | 4..=7) => {
            if arithmetic(cpu, field, n, n) {
                cpu.x87.pop();
            }
        }

        (7, 0) => {
            cpu.x87.free(n);
            cpu.x87.pop();
        }
        (7, 4) if n == 0 => {
            let status = cpu.x87.status_word();
            cpu.regs[RAX] = cpu.regs[RAX] & !0xFFFF | status as u64;
        }
        (7, 5 | 6) => {
            if compare_to_flags(cpu, n, field == 6) {
                cpu.x87.pop();
            }
        }
        _ => return false,
    }
    true
}

/// Returns false if there is no such instruction.
fn with_memory(cpu: &mut Cpu, i: &Instruction, opcode: u32, field: u8) -> bool {
    let at = address(cpu, i);
    let env = Environment::new(Rounding::Nearest);
    match (opcode, field) {
        (0 | 2 | 4 | 6, _) => {
            let other = match opcode {
                0 => SINGLE.unpack(&env, read::<u32>(cpu, at) as u64),
                2 => Number::from_integer(read::<u32>(cpu, at) as i32 as i64),
                4 => DOUBLE.unpack(&env, read(cpu, at)),
                _ => Number::from_integer(read::<u16>(cpu, at) as i16 as i64),
            };
            if !cpu.x87.is_used(0) {
                without_top(cpu, field);
            } else if !matches!(field, 2 | 3) {
                calculate(cpu, field, other, 0);
            } else if compare(cpu, &other, true) && field == 3 {
                cpu.x87.pop();
            }
        }
        (1, 0) => load_float(cpu, SINGLE.unpack(&env, read::<u32>(cpu, at) as u64)),
        (5, 0) => load_float(cpu, DOUBLE.unpack(&env, read(cpu, at))),
        (1, 2 | 3) => {
            if let Some(bits) = store_float(cpu, &SINGLE) {
                write(cpu, at, bits as u32);
                pop_if(cpu, field == 3);
            }
        }
        (5, 2 | 3) => {
            if let Some(bits) = store_float(cpu, &DOUBLE) {
                write(cpu, at, bits);
                pop_if(cpu, field == 3);
            }
        }
        (3, 5) => {
            let value = Extended { significand: read(cpu, at), exponent: read(cpu, at + 8) };
            cpu.x87.push(value);
        }
        (3, 7) => {
            if let Some(value) = top_as_it_is(cpu) {
                write(cpu, at, value.significand);
                write(cpu, at + 8, value.exponent);
                cpu.x87.pop();
            }
        }

        (3, 0) => load_integer(cpu, read::<u32>(cpu, at) as i32 as i64),
        (7, 0) => load_integer(cpu, read::<u16>(cpu, at) as i16 as i64),
        (7, 5) => load_integer(cpu, read::<u64>(cpu, at) as i64),
        (3 | 7, 1..=3) | (5, 1) | (7, 7) => {
            let bits = match (opcode, field) {
                (5, 1) | (7, 7) => 64,
                (3, _) => 32,
                _ => 16,
            };
            // `fisttp` always cuts off.
            if let Some(value) = store_integer(cpu, bits, field == 1) {
                match bits {
                    16 => write(cpu, at, value as u16),
                    32 => write(cpu, at, value as u32),
                    _ => write(cpu, at, value as u64),
                }
                pop_if(cpu, field != 2);
            }
        }
        (7, 4) => {
            let digits = read::<u64>(cpu, at) as u128 | (read::<u16>(cpu, at + 8) as u128) << 64;
            let digit = |n: u32| (digits >> (4 * n) & 15) as u64;
            let value = (0..18).rev().fold(0, |value, n| value * 10 + digit(n));
            let number = Number::from_magnitude(digits >> 79 & 1 != 0, value);
            cpu.x87.push(Extended::pack(number));
        }
        (7, 6) => {
            if let Some(digits) = store_decimal(cpu) {
                write(cpu, at, digits as u64);
                write(cpu, at + 8, (digits >> 64) as u16);
                cpu.x87.pop();
            }
        }

        (1, 5) => {
            cpu.x87.control = read(cpu, at);
            cpu.x87.update_error();
        }
        (1, 7) => write(cpu, at, cpu.x87.control),
        (5, 7) => write(cpu, at, cpu.x87.status_word()),
        (1, 4) => _ = load_environment(cpu, at, i.size()),
        (1, 6) => {
            store_environment(cpu, at, i.size());
            // All errors are masked now.
            cpu.x87.control |= 0x3F;
            cpu.x87.update_error();
        }
        (5, 4) => {
            let start = at + load_environment(cpu, at, i.size());
            for n in 0..8 {
                let from = start + 10 * n;
                let value =
                    Extended { significand: read(cpu, from), exponent: read(cpu, from + 8) };
                let place = cpu.x87.place(n as u8);
                cpu.x87.regs[place] = value;
            }
        }
        (5, 6) => {
            let start = at + store_environment(cpu, at, i.size());
            for n in 0..8 {
                let value = cpu.x87.get(n as u8);
                write(cpu, start + 10 * n, value.significand);
                write(cpu, start + 10 * n + 8, value.exponent);
            }
            cpu.x87 = X87 { regs: cpu.x87.regs, ..X87::default() };
        }
        _ => return false,
    }
    true
}

fn pop_if(cpu: &mut Cpu, pops: bool) {
    if pops {
        cpu.x87.pop();
    }
}

/// Each part of the environment has 4 bytes, or 2 with the prefix 66. Returns the length.
fn store_environment(cpu: &mut Cpu, at: u64, size: u32) -> u64 {
    let x87 = &cpu.x87;
    let parts = [x87.control, x87.status_word(), x87.tags()];
    // Where the last instruction was, only matters to programs that handle errors of the unit
    // by themselves. It is 0 here.
    for n in 0..7 {
        let part = parts.get(n as usize);
        if size == 1 {
            write(cpu, at + 2 * n, part.copied().unwrap_or(0));
        } else {
            write(cpu, at + 4 * n, part.map_or(0, |part| 0xFFFF_0000 | *part as u32));
        }
    }
    environment_length(size)
}

fn load_environment(cpu: &mut Cpu, at: u64, size: u32) -> u64 {
    let distance = environment_length(size) / 7;
    let [control, status, tags] = [0, 1, 2].map(|n| read::<u16>(cpu, at + n * distance));
    cpu.x87.control = control;
    cpu.x87.set_status_word(status);
    cpu.x87.set_tags(tags);
    7 * distance
}

fn environment_length(size: u32) -> u64 {
    if size == 1 { 14 } else { 28 }
}

// --- Loads and stores ---------------------------------------------------------------

fn load_float(cpu: &mut Cpu, number: Number) {
    if cpu.x87.is_used(7) {
        return cpu.x87.push(Extended::default());
    }
    let mut env = Environment::new(Rounding::Nearest);
    let number = float::convert(&mut env, &EXTENDED, number);
    if cpu.x87.finish(&env) {
        cpu.x87.push(Extended::pack(number));
    }
}

fn load_integer(cpu: &mut Cpu, value: i64) {
    cpu.x87.push(Extended::pack(Number::from_integer(value)));
}

/// The top of the stack in a smaller format. `None` if nothing may be stored.
fn store_float(cpu: &mut Cpu, format: &Format) -> Option<u64> {
    if !cpu.x87.is_used(0) {
        return cpu.x87.misses_register().then(|| format.pack(INDEFINITE));
    }
    let mut env = cpu.x87.environment();
    // The manual does not name denormal operands among the errors of stores.
    let number = Number { is_denormal: false, ..cpu.x87.get(0).unpack() };
    let result = float::convert(&mut env, format, number);
    // Without a register to put it, there is no result if it is too large or too small.
    let late = (float::OVERFLOW | float::UNDERFLOW) & !(cpu.x87.control as u32);
    (cpu.x87.finish(&env) && env.flags & late == 0).then(|| format.pack(result))
}

fn store_integer(cpu: &mut Cpu, bits: u32, cuts: bool) -> Option<i64> {
    let nothing = i64::MIN >> (64 - bits);
    if !cpu.x87.is_used(0) {
        return cpu.x87.misses_register().then_some(nothing);
    }
    let mut env = cpu.x87.environment();
    if cuts {
        env.rounding = Rounding::Zero;
    }
    let result = float::to_integer(&mut env, cpu.x87.get(0).unpack(), bits);
    cpu.x87.finish(&env).then(|| result.unwrap_or(nothing))
}

/// 18 decimal digits, and the sign in the highest bit.
fn store_decimal(cpu: &mut Cpu) -> Option<u128> {
    const NOTHING: u128 = 0xFFFF_C000_0000_0000_0000;
    if !cpu.x87.is_used(0) {
        return cpu.x87.misses_register().then_some(NOTHING);
    }
    let number = cpu.x87.get(0).unpack();
    let mut env = cpu.x87.environment();
    let value = float::to_integer(&mut env, number, 64).map(i64::unsigned_abs);
    let value = value.filter(|value| *value < 1_000_000_000_000_000_000);
    if value.is_none() {
        env = Environment { flags: INVALID, is_rounded_up: false, ..env };
    }
    if !cpu.x87.finish(&env) {
        return None;
    }
    let Some(mut value) = value else { return Some(NOTHING) };
    let mut digits = (number.negative as u128) << 79;
    for n in 0..18 {
        digits |= ((value % 10) as u128) << (4 * n);
        value /= 10;
    }
    Some(digits)
}

/// The top of the stack, for instructions that do not look at the number.
fn top_as_it_is(cpu: &mut Cpu) -> Option<Extended> {
    if cpu.x87.is_used(0) {
        cpu.x87.status &= !C1;
        return Some(cpu.x87.get(0));
    }
    cpu.x87.misses_register().then(|| Extended::pack(INDEFINITE))
}

fn store_register(cpu: &mut Cpu, n: u8) -> bool {
    let value = top_as_it_is(cpu);
    if let Some(value) = value {
        cpu.x87.set(n, value);
    }
    value.is_some()
}

/// Are both registers used? If not, the ones that are empty become the result of an invalid
/// operation.
fn exchange(cpu: &mut Cpu, n: u8) {
    let x87 = &mut cpu.x87;
    x87.status &= !C1;
    if !x87.is_used(0) || !x87.is_used(n) {
        if !x87.misses_register() {
            return;
        }
        for place in [0, n] {
            if !x87.is_used(place) {
                x87.set(place, Extended::pack(INDEFINITE));
            }
        }
    }
    let (a, b) = (x87.get(0), x87.get(n));
    x87.set(0, b);
    x87.set(n, a);
}

/// `fcmovcc`
fn move_if(cpu: &mut Cpu, field: u8, n: u8, is_turned: bool) {
    let flag = [CF, ZF, CF | ZF, PF][field as usize & 3];
    let is_true = (cpu.flags().arithmetic() & flag != 0) != is_turned;
    let x87 = &mut cpu.x87;
    x87.status &= !C1;
    if !x87.is_used(0) || !x87.is_used(n) {
        if x87.misses_register() {
            x87.set(0, Extended::pack(INDEFINITE));
        }
    } else if is_true {
        x87.set(0, x87.get(n));
    }
}

// --- Arithmetic ---------------------------------------------------------------------

/// The result of an instruction with two operands, if one of them is not a number.
fn nan(env: &mut Environment, a: &Number, b: &Number) -> Option<Number> {
    if a.kind == Kind::Unsupported || b.kind == Kind::Unsupported {
        return Some(env.invalid());
    }
    if !a.is_nan() && !b.is_nan() {
        return None;
    }
    let (signals_a, signals_b) = (a.kind == Kind::Signaling, b.kind == Kind::Signaling);
    if signals_a || signals_b {
        env.raise(INVALID);
    }
    let is_first = match (a.is_nan(), b.is_nan()) {
        (is_a, false) => is_a,
        (false, _) => false,
        // A quiet one goes first, and then the larger one.
        _ if signals_a != signals_b => signals_b,
        _ => {
            let (x, y) = (a.quiet().significand, b.quiet().significand);
            x > y || x == y && !a.negative
        }
    };
    Some(if is_first { a.quiet() } else { b.quiet() })
}

/// The result of an instruction with one operand, if that is not a number.
fn nan_alone(env: &mut Environment, a: &Number) -> Option<Number> {
    nan(env, a, &float::ZERO)
}

/// Calculates with the top of the stack and another number: 0 is an addition, 1 a
/// multiplication, 4 a subtraction, 5 one with the operands turned around, 6 a division, and
/// 7 one with the operands turned around. Writes the result to a register. Returns false if
/// an error stops the instruction.
fn calculate(cpu: &mut Cpu, field: u8, other: Number, to: u8) -> bool {
    let a = cpu.x87.get(0).unpack();
    let b = other;
    let mut env = cpu.x87.environment();
    let format = cpu.x87.format();
    let result = nan(&mut env, &a, &b).unwrap_or_else(|| match field {
        0 => float::add(&mut env, &format, a, b),
        1 => float::mul(&mut env, &format, a, b),
        4 => float::sub(&mut env, &format, a, b),
        5 => float::sub(&mut env, &format, b, a),
        6 => float::div(&mut env, &format, a, b),
        _ => float::div(&mut env, &format, b, a),
    });
    let goes_on = cpu.x87.finish(&env);
    if goes_on {
        cpu.x87.set(to, Extended::pack(result));
    }
    goes_on
}

/// Calculates with the top of the stack and another register.
fn arithmetic(cpu: &mut Cpu, field: u8, n: u8, to: u8) -> bool {
    if !cpu.x87.is_used(0) || !cpu.x87.is_used(n) {
        let goes_on = cpu.x87.misses_register();
        if goes_on {
            cpu.x87.set(to, Extended::pack(INDEFINITE));
        }
        return goes_on;
    }
    let other = cpu.x87.get(n).unpack();
    calculate(cpu, field, other, to)
}

/// The top of the stack is empty, and the other operand is in memory.
fn without_top(cpu: &mut Cpu, field: u8) {
    if !cpu.x87.misses_register() {
        return;
    }
    if matches!(field, 2 | 3) {
        cpu.x87.set_conditions(C0 | C2 | C3);
        pop_if(cpu, field == 3);
    } else {
        cpu.x87.set(0, Extended::pack(INDEFINITE));
    }
}

/// Compares two numbers. `None` if they have no order. Quiet NaNs are an error only if the
/// instruction wants an order.
fn order(env: &mut Environment, a: &Number, b: &Number, wants_order: bool) -> Option<Ordering> {
    let is_error = |n: &Number| match n.kind {
        Kind::Signaling | Kind::Unsupported => true,
        Kind::Quiet => wants_order,
        _ => false,
    };
    if is_error(a) || is_error(b) {
        env.raise(INVALID);
        return None;
    }
    if a.is_nan() || b.is_nan() {
        return None;
    }
    if a.is_denormal || b.is_denormal {
        env.raise(DENORMAL);
    }
    Some(float::compare(a, b))
}

/// Compares the top of the stack. The result is in the status word. Returns false if an error
/// stops the instruction.
fn compare(cpu: &mut Cpu, other: &Number, wants_order: bool) -> bool {
    let a = cpu.x87.get(0).unpack();
    let mut env = cpu.x87.environment();
    let conditions = match order(&mut env, &a, other, wants_order) {
        Some(Ordering::Greater) => 0,
        Some(Ordering::Less) => C0,
        Some(Ordering::Equal) => C3,
        None => C0 | C2 | C3,
    };
    let goes_on = cpu.x87.finish(&env);
    if goes_on {
        cpu.x87.set_conditions(conditions);
    }
    goes_on
}

fn compare_with(cpu: &mut Cpu, n: u8, wants_order: bool) -> bool {
    if !cpu.x87.is_used(0) || !cpu.x87.is_used(n) {
        let goes_on = cpu.x87.misses_register();
        if goes_on {
            cpu.x87.set_conditions(C0 | C2 | C3);
        }
        return goes_on;
    }
    let other = cpu.x87.get(n).unpack();
    compare(cpu, &other, wants_order)
}

/// `fcomi` and `fucomi`: the result is in the flags of the CPU.
fn compare_to_flags(cpu: &mut Cpu, n: u8, wants_order: bool) -> bool {
    let mut env = cpu.x87.environment();
    let (goes_on, result) = if cpu.x87.is_used(0) && cpu.x87.is_used(n) {
        let (a, b) = (cpu.x87.get(0).unpack(), cpu.x87.get(n).unpack());
        let result = order(&mut env, &a, &b, wants_order);
        (cpu.x87.finish(&env), result)
    } else {
        (cpu.x87.misses_register(), None)
    };
    let flags = match result {
        Some(Ordering::Greater) => 0,
        Some(Ordering::Less) => CF,
        Some(Ordering::Equal) => ZF,
        None => CF | PF | ZF,
    };
    if goes_on {
        cpu.set_flags(kind::EXPLICIT, flags as u64, 0);
    }
    goes_on
}

// --- Instructions with the top of the stack -----------------------------------------

/// The opcodes D9 C0 to D9 FF. Returns false if there is no such instruction.
fn with_top(cpu: &mut Cpu, field: u8, n: u8) -> bool {
    match (field, n) {
        (0, _) => {
            if cpu.x87.is_used(n) {
                cpu.x87.push(cpu.x87.get(n));
            } else if cpu.x87.misses_register() {
                cpu.x87.top = cpu.x87.top.wrapping_sub(1) & 7;
                cpu.x87.set(0, Extended::pack(INDEFINITE));
            }
        }
        (1, _) => exchange(cpu, n),
        (2, 0) => {}
        (3, _) => {
            if store_register(cpu, n) {
                cpu.x87.pop();
            }
        }
        (4, 0 | 1) => {
            if cpu.x87.is_used(0) {
                cpu.x87.status &= !C1;
                let mut value = cpu.x87.get(0);
                value.exponent =
                    if n == 0 { value.exponent ^ SIGN } else { value.exponent & !SIGN };
                cpu.x87.set(0, value);
            } else if cpu.x87.misses_register() {
                cpu.x87.set(0, Extended::pack(INDEFINITE));
            }
        }
        (4, 4) => {
            if cpu.x87.is_used(0) {
                compare(cpu, &float::ZERO, true);
            } else if cpu.x87.misses_register() {
                cpu.x87.set_conditions(C0 | C2 | C3);
            }
        }
        (4, 5) => examine(cpu),
        (5, 0..=6) => load_constant(cpu, n),
        (6, 6) => {
            cpu.x87.status &= !C1;
            cpu.x87.top = cpu.x87.top.wrapping_sub(1) & 7;
        }
        (6, 7) => {
            cpu.x87.status &= !C1;
            cpu.x87.top = cpu.x87.top.wrapping_add(1) & 7;
        }
        (6 | 7, _) => functions::execute(cpu, (field - 6) * 8 + n),
        _ => return false,
    }
    true
}

/// `fxam`: what kind of number is it?
fn examine(cpu: &mut Cpu) {
    let value = cpu.x87.get(0);
    let number = value.unpack();
    let kind = match number.kind {
        _ if !cpu.x87.is_used(0) => C3 | C0,
        Kind::Unsupported => 0,
        Kind::Quiet | Kind::Signaling => C0,
        Kind::Infinite => C2 | C0,
        Kind::Zero => C3,
        Kind::Finite if number.is_denormal => C3 | C2,
        Kind::Finite => C2,
    };
    let sign = if value.exponent & SIGN != 0 { C1 } else { 0 };
    cpu.x87.set_conditions(kind | sign);
}

/// 1, log2(10), log2(e), pi, log10(2), ln(2) and 0. The unit knows some more bits of these,
/// and rounds them as the program wants.
fn load_constant(cpu: &mut Cpu, n: u8) {
    let (exponent, significand, rest) = match n {
        0 => (0, FIRST_BIT, 0),
        1 => (1, 0xD49A_784B_CD1B_8AFE, 0x492B_F6FF_4DAF_DB4D_u64),
        2 => (0, 0xB8AA_3B29_5C17_F0BB, 0xBE87_FED0_691D_3E88),
        3 => (1, 0xC90F_DAA2_2168_C234, 0xC4C6_628B_80DC_1CD1),
        4 => (-2, 0x9A20_9A84_FBCF_F798, 0x8F89_59AC_0B7C_9178),
        5 => (-1, 0xB172_17F7_D1CF_79AB, 0xC9E3_B398_03F2_F6AF),
        _ => return cpu.x87.push(Extended::default()),
    };
    let mut env = cpu.x87.environment();
    let wide = (significand as u128) << 64 | rest as u128;
    let number = float::round(&mut env, &EXTENDED, false, exponent, wide);
    cpu.x87.push(Extended::pack(number));
}

/// Marks all registers as empty, after MMX instructions.
pub fn emms(cpu: &mut Cpu) {
    cpu.x87.used = 0;
    cpu.x87.top = 0;
}
