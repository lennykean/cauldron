//! `seccomp`: programs that limit which calls they can make, as sshd and browsers do.
//!
//! A filter is a small program for a machine that only looks at a call: its number and its
//! arguments. It cannot loop. A thread can add filters, but never take one away, and its
//! children get them too. All of them run for every call, and the strictest answer counts.
//!
//! The emulator answers some calls without the kernel, such as `mmap` and `brk`. No filter
//! sees those, and neither the old calls of x86-64 that the emulator turns into others, such
//! as `poll` and `select`.

use super::ENOSYS;
use crate::abi::{EACCES, EFAULT, EINTR, EINVAL, ENOMEM, EOPNOTSUPP, ESRCH, SIGSYS};
use crate::process;
use crate::program::Address;
use crate::signals::Origin;
use crate::sync::{Field, Lock};
use crate::thread::Thread;
use crate::waiting::list;
use crate::{Error, Result, users};
use alloc::sync::Arc;
use alloc::vec::Vec;
use core::{mem, ptr, slice};

/// How long one filter can be, and all of a thread together. Each counts 4 more there.
const LONGEST: usize = 4096;
const LONGEST_OF_ALL: usize = 32768;

/// How many of these numbers a filter can keep while it runs.
const WORDS: usize = 16;

/// What a filter sees: the number of the call, the architecture, the address behind the
/// instruction, and six arguments. The large numbers begin with their lower half.
type Data = [u32; 16];
const DATA_SIZE: u32 = size_of::<Data>() as u32;

/// Instead of a result: the emulator ends the thread, as if that had called `exit`.
const KILLED: i64 = i64::MIN;
/// EINTR from a filter. With the usual number, the emulator would make the call again.
const ONLY_EINTR: i64 = i64::MIN + 1;

/// How Linux names the architectures here.
const ARM64: u32 = 0xc000_00b7;
const X86_64: u32 = 0xc000_003e;

/// What a filter can say about a call. The upper half is the action, and the lower one a
/// number for it. The lower the action as a number with a sign, the stricter it is.
mod action {
    pub const KILL_PROCESS: u32 = 0x8000_0000;
    pub const KILL_THREAD: u32 = 0;
    pub const TRAP: u32 = 0x0003_0000;
    pub const ERRNO: u32 = 0x0005_0000;
    pub const NOTIFY: u32 = 0x7fc0_0000;
    pub const TRACE: u32 = 0x7ff0_0000;
    pub const LOG: u32 = 0x7ffc_0000;
    pub const ALLOW: u32 = 0x7fff_0000;
    /// The bits that say it.
    pub const MASK: u32 = 0xffff_0000;
}

// --- The machine ------------------------------------------------------------------------

/// The machine has two registers, A and X. `k` is a constant, and the other two say how many
/// instructions to skip after a comparison.
#[repr(C)]
#[derive(Clone, Copy)]
struct Instruction {
    code: u16,
    if_true: u8,
    if_false: u8,
    k: u32,
}

/// All that a filter may use. Linux has more of them, for filters of packets.
mod code {
    pub const LOAD: u16 = 0x00;
    pub const LOAD_X: u16 = 0x01;
    pub const LOAD_DATA: u16 = 0x20;
    pub const LOAD_WORD: u16 = 0x60;
    pub const LOAD_X_WORD: u16 = 0x61;
    pub const LOAD_SIZE: u16 = 0x80;
    pub const LOAD_X_SIZE: u16 = 0x81;
    pub const STORE: u16 = 0x02;
    pub const STORE_X: u16 = 0x03;
    pub const A_TO_X: u16 = 0x07;
    pub const X_TO_A: u16 = 0x87;
    pub const RETURN: u16 = 0x06;
    pub const RETURN_A: u16 = 0x16;
    pub const JUMP: u16 = 0x05;
    pub const NEGATE: u16 = 0x84;

    /// These calculate with `k`, or with X if this bit is set.
    pub const WITH_X: u16 = 0x08;
    pub const ADD: u16 = 0x04;
    pub const SUBTRACT: u16 = 0x14;
    pub const MULTIPLY: u16 = 0x24;
    pub const DIVIDE: u16 = 0x34;
    pub const OR: u16 = 0x44;
    pub const AND: u16 = 0x54;
    pub const SHIFT_LEFT: u16 = 0x64;
    pub const SHIFT_RIGHT: u16 = 0x74;
    pub const XOR: u16 = 0xa4;
    pub const IF_EQUAL: u16 = 0x15;
    pub const IF_GREATER: u16 = 0x25;
    pub const IF_NOT_LESS: u16 = 0x35;
    pub const IF_ANY_BIT: u16 = 0x45;
}

/// Fails if this is not a program that ends, and that only uses what it has.
fn check(program: &[Instruction]) -> Result<()> {
    let wrong = Err(Error(EINVAL));
    // Which words have a value at each instruction, whatever way leads there.
    let mut written = list(!0u16, program.len())?;
    let mut now = 0u16;
    for (at, &Instruction { code, if_true, if_false, k }) in program.iter().enumerate() {
        now &= written[at];
        let behind = &mut written[at + 1..];
        let is_word = k < WORDS as u32;
        match code {
            code::LOAD | code::LOAD_X | code::LOAD_SIZE | code::LOAD_X_SIZE => {}
            code::A_TO_X | code::X_TO_A | code::RETURN | code::RETURN_A | code::NEGATE => {}
            code::LOAD_DATA if k < DATA_SIZE && k % 4 == 0 => {}
            code::LOAD_WORD | code::LOAD_X_WORD if is_word && now >> k & 1 != 0 => {}
            code::STORE | code::STORE_X if is_word => now |= 1 << k,
            code::JUMP => {
                let Some(target) = behind.get_mut(k as usize) else { return wrong };
                *target &= now;
                now = !0;
            }
            _ => match code & !code::WITH_X {
                code::IF_EQUAL | code::IF_GREATER | code::IF_NOT_LESS | code::IF_ANY_BIT => {
                    for skipped in [if_true, if_false] {
                        let Some(target) = behind.get_mut(skipped as usize) else { return wrong };
                        *target &= now;
                    }
                    now = !0;
                }
                code::DIVIDE if code & code::WITH_X != 0 || k != 0 => {}
                code::SHIFT_LEFT | code::SHIFT_RIGHT if code & code::WITH_X != 0 || k < 32 => {}
                code::ADD | code::SUBTRACT | code::MULTIPLY | code::OR | code::AND | code::XOR => {}
                _ => return wrong,
            },
        }
    }
    match program.last() {
        Some(last) if matches!(last.code, code::RETURN | code::RETURN_A) => Ok(()),
        _ => wrong,
    }
}

/// Runs a program that `check` has accepted.
fn run(program: &[Instruction], data: &Data) -> u32 {
    let (mut a, mut x) = (0u32, 0u32);
    let mut words = [0u32; WORDS];
    let mut at = 0;
    loop {
        let Instruction { code, if_true, if_false, k } = program[at];
        at += 1;
        match code {
            code::LOAD => a = k,
            code::LOAD_X => x = k,
            code::LOAD_DATA => a = data[k as usize / 4],
            code::LOAD_WORD => a = words[k as usize],
            code::LOAD_X_WORD => x = words[k as usize],
            code::LOAD_SIZE => a = DATA_SIZE,
            code::LOAD_X_SIZE => x = DATA_SIZE,
            code::STORE => words[k as usize] = a,
            code::STORE_X => words[k as usize] = x,
            code::A_TO_X => x = a,
            code::X_TO_A => a = x,
            code::RETURN => return k,
            code::RETURN_A => return a,
            code::JUMP => at += k as usize,
            code::NEGATE => a = a.wrapping_neg(),
            _ => {
                let other = if code & code::WITH_X != 0 { x } else { k };
                let is_true = match code & !code::WITH_X {
                    code::IF_EQUAL => a == other,
                    code::IF_GREATER => a > other,
                    code::IF_NOT_LESS => a >= other,
                    code::IF_ANY_BIT => a & other != 0,
                    calculation => {
                        a = match calculation {
                            code::ADD => a.wrapping_add(other),
                            code::SUBTRACT => a.wrapping_sub(other),
                            code::MULTIPLY => a.wrapping_mul(other),
                            code::DIVIDE if other == 0 => return 0,
                            code::DIVIDE => a / other,
                            code::OR => a | other,
                            code::AND => a & other,
                            code::SHIFT_LEFT => a.wrapping_shl(other),
                            code::SHIFT_RIGHT => a.wrapping_shr(other),
                            _ => a ^ other,
                        };
                        continue;
                    }
                };
                at += if is_true { if_true } else { if_false } as usize;
            }
        }
    }
}

// --- The filters of a thread --------------------------------------------------------------

struct Filter {
    program: Vec<Instruction>,
    /// The one that was there before.
    before: Option<Arc<Filter>>,
    /// How many there are up to here, and how long they are together.
    count: u32,
    length: usize,
}

/// There can be thousands in a row. If each dropped the one before, the kernel's stack would
/// not be large enough.
impl Drop for Filter {
    fn drop(&mut self) {
        let mut next = self.before.take();
        while let Some(mut filter) = next.and_then(Arc::into_inner) {
            next = filter.before.take();
        }
    }
}

#[repr(C)]
pub struct Filters {
    /// Is there one? Every call looks at this.
    exist: Field<bool>,
    newest: Lock<Option<Arc<Filter>>>,
}

impl Filters {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self = Self { exist: Field::new(false), newest: Lock::new(None) };

    /// Takes over what another thread has: the one that has created this one, or that wants
    /// the same for all threads of the process.
    pub fn copy_from(&self, other: &Filters) {
        if self.exist.get() || other.exist.get() {
            let theirs = other.newest();
            self.set(theirs);
        }
    }

    pub fn clear(&self) {
        self.copy_from(&Self::NONE);
    }

    pub fn count(&self) -> u32 {
        self.newest().map_or(0, |filter| filter.count)
    }

    fn newest(&self) -> Option<Arc<Filter>> {
        self.newest.lock().clone()
    }

    fn set(&self, newest: Option<Arc<Filter>>) {
        self.exist.set(newest.is_some());
        let old = mem::replace(&mut *self.newest.lock(), newest);
        drop(old);
    }

    /// Are all of these also filters of the other thread?
    fn are_part_of(&self, other: &Filters) -> bool {
        let Some(own) = self.newest() else { return true };
        let other = other.newest();
        let mut next = other.as_ref();
        while let Some(filter) = next {
            if Arc::ptr_eq(filter, &own) {
                return true;
            }
            next = filter.before.as_ref();
        }
        false
    }
}

/// Asks the filters of a thread about the call that it makes. If they do not allow it,
/// returns what the program gets as the result.
#[inline(always)]
pub fn refusal(thread: &'static Thread) -> Option<i64> {
    if thread.filters.exist.get() { ask(thread).map(mark_interruption) } else { None }
}

fn mark_interruption(result: i64) -> i64 {
    if result == -(EINTR as i64) { ONLY_EINTR } else { result }
}

#[inline(never)]
fn ask(thread: &'static Thread) -> Option<i64> {
    let data = data_of(thread)?;
    let strictness = |answer: u32| (answer & action::MASK) as i32;
    let mut answer = action::ALLOW;
    let newest = thread.filters.newest();
    let mut next = newest.as_ref();
    while let Some(filter) = next {
        let found = run(&filter.program, &data);
        if strictness(found) < strictness(answer) {
            answer = found;
        }
        next = filter.before.as_ref();
    }
    let number = answer & !action::MASK;
    match answer & action::MASK {
        action::ALLOW | action::LOG => None,
        action::ERRNO => Some(-(number.min(4095) as i64)),
        // Nobody traces it, and nobody listens.
        action::TRACE | action::NOTIFY => Some(-ENOSYS as i64),
        action::TRAP => {
            let _ = process::fault(thread, SIGSYS, origin(&data, number));
            Some(unchanged_result(thread, &data))
        }
        action::KILL_THREAD if thread.process().threads.get() > 1 => Some(KILLED),
        _ => {
            // No handler can prevent that. The thread ends as soon as it leaves the kernel.
            thread.process().begin_end(&mut process::lock(), SIGSYS);
            Some(unchanged_result(thread, &data))
        }
    }
}

/// The call as the program has made it. For x86-64, the emulator passes some calls on as
/// others, but a filter has to see the original. So this looks at the registers. `None` for
/// a program without a CPU: a wasm program, or one that the emulator is still loading.
fn data_of(thread: &Thread) -> Option<Data> {
    /// Where the registers are in the emulator's state. It begins with `pc`, which is behind
    /// the instruction already.
    const REGISTERS: u32 = 64;
    let cpu = Address(thread.cpu.get());
    if cpu == Address::NULL {
        return None;
    }
    let pc: u64 = cpu.read().ok()?;
    let registers: [u64; 11] = cpu.add(REGISTERS).read().ok()?;
    let (architecture, number, arguments) = if thread.process().is_x86() {
        // rax, and then rdi, rsi, rdx, r10, r8, r9.
        (X86_64, registers[0], [7, 6, 2, 10, 8, 9])
    } else {
        (ARM64, registers[8], [0, 1, 2, 3, 4, 5])
    };
    let mut data: Data = [0; 16];
    (data[0], data[1]) = (number as u32, architecture);
    let long = [pc].into_iter().chain(arguments.map(|register| registers[register]));
    for (place, value) in data[2..].chunks_exact_mut(2).zip(long) {
        (place[0], place[1]) = (value as u32, (value >> 32) as u32);
    }
    Some(data)
}

/// What the register for results has already. A handler for SIGSYS sees all registers as they
/// were at the call, and can set the result itself.
fn unchanged_result(thread: &Thread, data: &Data) -> i64 {
    let [number, first, more] = [data[0], data[4], data[5]];
    if thread.process().is_x86() { number as i64 } else { (first as u64 | (more as u64) << 32) as i64 }
}

/// What the handler of SIGSYS gets to know. The emulator puts it where `siginfo` has it.
fn origin(data: &Data, number: u32) -> Origin {
    const SYS_SECCOMP: i32 = 1;
    let address = data[2] as u64 | (data[3] as u64) << 32;
    let call = data[0] as u64 | (data[1] as u64) << 32;
    Origin { code: SYS_SECCOMP, status: number as i32, value: call, address, ..Origin::default() }
}

// --- The calls ----------------------------------------------------------------------------

/// `prctl(PR_SET_SECCOMP)`.
pub fn set_mode(thread: &'static Thread, mode: i64, filter: Address) -> Result<i64> {
    const FILTER: i64 = 2;
    // The strict mode fails in every container, because Docker's own filter is active.
    if mode == FILTER { add(thread, 0, filter) } else { Err(Error(EINVAL)) }
}

pub fn seccomp(thread: &'static Thread, operation: u32, flags: u32, arguments: Address) -> Result<i64> {
    const ADD_FILTER: u32 = 1;
    const IS_ACTION_KNOWN: u32 = 2;
    match operation {
        ADD_FILTER => add(thread, flags, arguments),
        IS_ACTION_KNOWN if flags == 0 => {
            use action::*;
            match arguments.read::<u32>()? {
                KILL_PROCESS | KILL_THREAD | TRAP | ERRNO | TRACE | LOG | ALLOW => Ok(0),
                _ => Err(Error(EOPNOTSUPP)),
            }
        }
        _ => Err(Error(EINVAL)),
    }
}

// Flags for adding a filter. LOG and SPEC_ALLOW change nothing here. Nobody can listen to a
// filter, so NEW_LISTENER and WAIT_KILLABLE_RECV fail as on a Linux that does not know them.
const ALL_THREADS: u32 = 1;
const LOG: u32 = 2;
const SPEC_ALLOW: u32 = 4;
/// If another thread has other filters, the call fails, and does not return its number.
const ALL_THREADS_OR_ERROR: u32 = 16;

/// How a program passes a filter.
#[repr(C)]
#[derive(Clone, Copy)]
struct Given {
    len: u16,
    reserved: [u16; 3],
    program: u64,
}

fn add(thread: &'static Thread, flags: u32, given: Address) -> Result<i64> {
    if flags & !(ALL_THREADS | LOG | SPEC_ALLOW | ALL_THREADS_OR_ERROR) != 0 {
        return Err(Error(EINVAL));
    }
    if given == Address::NULL {
        return Err(Error(EFAULT));
    }
    let Given { len, program, .. } = given.read()?;
    let len = len as usize;
    if len == 0 || len > LONGEST || program == 0 {
        return Err(Error(EINVAL));
    }
    let process = thread.process();
    let user = process.user.get();
    if !user.no_new_privileges && !user.can(users::SYS_ADMIN) {
        // Otherwise a program with more rights could be fooled by calls that fail.
        return Err(Error(EACCES));
    }
    let program = read(Address::of(program)?, len)?;
    check(&program)?;
    // No thread can begin or end now, and none can add a filter for all.
    let _table = process::lock();
    let own = &thread.filters;
    if flags & ALL_THREADS != 0
        && let Some((tid, _)) = process.filters().find(|(_, other)| !other.are_part_of(own))
    {
        return if flags & ALL_THREADS_OR_ERROR != 0 { Err(Error(ESRCH)) } else { Ok(tid as i64) };
    }
    let before = own.newest();
    let (count, length) = before.as_ref().map_or((0, 0), |filter| (filter.count, filter.length + 4));
    let (count, length) = (count + 1, length + len);
    if length > LONGEST_OF_ALL {
        return Err(Error(ENOMEM));
    }
    own.set(Some(Arc::new(Filter { program, before, count, length })));
    if flags & ALL_THREADS != 0 {
        process
            .filters()
            .filter(|(_, other)| !ptr::eq(*other, own))
            .for_each(|(_, other)| other.copy_from(own));
    }
    Ok(0)
}

fn read(from: Address, len: usize) -> Result<Vec<Instruction>> {
    let mut program = list(Instruction { code: 0, if_true: 0, if_false: 0, k: 0 }, len)?;
    let size = size_of_val(&program[..]);
    // Every pattern of bits is an instruction, maybe a wrong one.
    from.read_bytes(unsafe { slice::from_raw_parts_mut(program.as_mut_ptr().cast(), size) })?;
    Ok(program)
}
