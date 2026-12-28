//! Guest memory, and the part of the CPU state that all architectures share.
//!
//! See docs/machine.md for the memory layout. Only this crate touches guest
//! memory. Everybody else uses the functions in [`memory`].
#![cfg_attr(not(test), no_std)]

extern crate alloc;

use core::ops::Range;

pub mod changes;
pub mod code;
pub mod memory;

/// Nothing is ever mapped below this address, as on Linux. Programs rely on a signal when
/// they use a null pointer: Go and Java turn it into an error that the program can handle.
pub const LOWEST: u32 = 0x1_0000;

/// Where the shared window begins. Everything below is the process's own memory.
/// An address `a` in the window is the address `a - SHARED` in the shared memory of
/// the container.
pub const SHARED: u32 = 0xC000_0000;

/// Where a process gets memory of its own behind the shared window when everything below is in use, see
/// `linux::beyond`. If it has shared memory behind this already, its own begins behind that.
pub const FIRST_BEHIND: u32 = 0xD000_0000;

/// Where such a process keeps the place at which its own memory goes on, for the kernel and for translated
/// code. All others have a 0 there.
pub const BEHIND_AT: u32 = 20;

/// Where a process with far addresses keeps the address of its table, for the kernel and for translated code.
/// Without one, there is a 0.
pub const TABLE_AT: u32 = 32;

/// The distance of the far addresses for memory behind the shared window, see `linux::far`. No other far
/// address leads there, so everybody can recognize a wrong one.
pub const DISTANCE_BEHIND: u32 = 0x1000_0000;

/// The distance between the names of a place in the shared window. A program that maps the same
/// part of a file twice has to get two addresses, but the memory cannot be in two places. So the
/// second one is `number * NAME + place`, see `linux::views`.
pub const NAME: u64 = 1 << 35;

/// The numbers of these names. Linux has no addresses for programs from 2^47 on.
pub const NAMES: Range<u32> = 2..1 << 12;

/// The bits of an address that say which name it is.
pub const NAME_BITS: u64 = (NAMES.end as u64 - 1) * NAME;

/// The place in the shared window that this address is another name for, if it is one.
#[inline(always)]
pub fn named_place(address: u64) -> Option<u32> {
    let place = address & !NAME_BITS;
    let is_name = address >= NAMES.start as u64 * NAME && place <= u32::MAX as u64;
    (is_name && place >= SHARED as u64).then_some(place as u32)
}

/// What the addresses of a process can mean, beyond a place in its own memory. A translation is
/// only good for one of these modes. A process gets each bit when it needs it, and keeps it.
pub mod memory_mode {
    /// It uses shared memory.
    pub const SHARED: u32 = 1;
    /// It has memory of its own behind the shared window, from the place on that is at
    /// [`BEHIND_AT`](crate::BEHIND_AT).
    pub const BEHIND: u32 = 2;
    /// It has more than one name for a part of the shared memory.
    pub const NAMES: u32 = 4;
    /// It has far addresses, see [`SLOTS_OF_FAR`](crate::SLOTS_OF_FAR).
    pub const FAR: u32 = 8;
    /// It counts on SIGSEGV for pages that it has used and then taken rights away from. So translated code looks at the
    /// byte in [`pages`](crate::pages) before each access.
    pub const RIGHTS: u32 = 32;
}

/// Some programs only take memory above 4 GB, at an address of their own choice, see `linux::far`.
/// In a process that has asked for that, each 64 MB of the addresses that Linux has for programs have an
/// entry in a table. It says where they are: the place is `(address | NOWHERE) + entry`, in 32 bits.
///
/// So an entry of 0 leads to [`NOWHERE`], and a table that has just been mapped is right for all addresses
/// that the program does not have. It is large, but only a few of its pages are ever written. The addresses
/// below 4 GB have entries too, so translated code does not have to look which kind of address it has.
pub const SLOTS_OF_FAR: usize = 1 << 21;
pub const SLOT_SIZE: u64 = 1 << 26;
pub const TABLE_SIZE: u32 = 4 * SLOTS_OF_FAR as u32;

/// The last 64 MB below 4 GB. No process has memory of its own there. The last entry always leads there: with
/// small negative numbers, `[x0, #16]` has to be a null pointer.
pub const NOWHERE: u32 = 0u32.wrapping_sub(SLOT_SIZE as u32);

/// Which entry is the one for an address, as the number of bytes from the first one.
#[inline(always)]
pub fn slot_of(address: u64) -> u32 {
    (address >> 24) as u32 & (TABLE_SIZE - 4)
}

/// The bits that only far addresses have.
pub const FAR_BITS: u64 = (1 << 47) - (1 << 32);

/// Can only a far address look like this? Linux has none for programs from 2^47 on.
#[inline(always)]
pub fn is_far(address: u64) -> bool {
    (1 << 32..1 << 47).contains(&address)
}

/// Where the emulator of a process is, unless its program is small, or cannot be moved and reaches far up.
pub const USUAL_BASE: u32 = 0x0E00_0000;

/// Where the emulator is in the process's memory. It has the next 32 MB, with the stack of the main
/// thread. The program is below, so one that reaches further up needs another emulator:
/// cpu/build.mjs links it for more than one place.
#[inline(always)]
pub fn base() -> u32 {
    place::BASE as usize as u32
}

/// Here is one byte for each 4 KB of the process's own memory, which says what the program may
/// do there, as in `mmap`: 1 to read, 2 to write, 4 to execute. The `linux` crate writes them.
/// The interpreter looks at them for every access. Translated code and the kernel can as well.
#[inline(always)]
pub fn pages() -> u32 {
    base() + PAGES_AT as u32
}

/// How far they are from the beginning of the emulator.
const PAGES_AT: usize = 0x90_0000;

#[cfg(target_family = "wasm")]
mod place {
    unsafe extern "C" {
        /// The linker puts this where the static data begins.
        static __global_base: [u8; 0x0200_0000];
    }

    pub const BASE: *const u8 = (&raw const __global_base).cast();
}

/// On the PC, for tests, this only has to be a place where nothing else is.
#[cfg(not(target_family = "wasm"))]
mod place {
    pub const BASE: *const u8 = super::USUAL_BASE as *const u8;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_in_the_window_has_other_names() {
        let name = |number: u64, place: u32| number * NAME + place as u64;
        for number in [2, 3, 1000, 4095] {
            assert_eq!(named_place(name(number, SHARED)), Some(SHARED));
            assert_eq!(named_place(name(number, u32::MAX)), Some(u32::MAX));
            assert_eq!(named_place(name(number, SHARED - 1)), None, "not in the window");
            assert_eq!(named_place(name(number, 8)), None, "a null pointer with a name");
            assert_eq!(named_place(name(number, SHARED) + (1 << 32)), None);
        }
        // Not another name, but the first one, a number that nobody uses, and what no program can have.
        for number in [0, 1, 4096, 1 << 28] {
            assert_eq!(named_place(name(number, SHARED)), None);
        }
    }
}

/// How many entries the table of translated code has. The entry for an address
/// is `(pc >> 2) & (SLOTS - 1)`.
pub const SLOTS: u32 = 1 << 16;

/// The beginning of the CPU state of every architecture. Translated code uses
/// it at these offsets, so they are fixed.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug, Default)]
pub struct Control {
    /// 0: The next instruction.
    pub pc: u64,
    /// 8: Details of the last exit, such as the number of a breakpoint.
    pub exit_info: u64,
    /// 16: Where this thread's check-in flag is, in the shared memory.
    pub flag: u32,
    /// 20: The last indirect jump: the address of the instruction, and where it went. Calls and
    /// returns do not count. The translator learns from it, see `translate::Jumps`.
    pub jump: [u32; 2],
    /// 28: See [`memory_mode`].
    pub memory_mode: u32,
    /// 32: The number of the thread.
    pub tid: i32,
    /// 36: The state of the process's code mappings that this thread has seen.
    pub code_epoch: u32,
    /// 40: How the condition flags follow from the next two fields. 0 means that the
    /// architecture's own register for flags is right. Only translated code writes
    /// anything else, and the dispatcher works out the flags before it returns.
    pub flags: u64,
    /// 48 and 56: What the flags follow from, for example two numbers that were compared.
    pub flags_a: u64,
    pub flags_b: u64,
}

const _: () = assert!(size_of::<Control>() == 64);

impl Control {
    /// A bit of `pc` that is set while translated code runs. If something traps then, the
    /// registers in the CPU state are those from before, and `pc` is where that code began.
    pub const IN_REGION: u64 = 1 << 63;
}

/// Why code stopped running. Regions return these numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Exit {
    /// Go on at `pc`. There is no translated code for it, or nobody has looked.
    Lookup = 0,
    /// A system call. `pc` is behind the instruction.
    Call = 1,
    /// The check-in flag is set.
    Interrupt = 2,
    /// A breakpoint instruction at `pc`. Its number is in `exit_info`.
    Break = 3,
    /// An instruction at `pc` that does not exist, or that nobody has written yet.
    Undefined = 4,
    /// The program changed code. The address is in `exit_info`.
    CodeChanged = 5,
    /// The instruction at `pc` did something that a program may not do, such as a division
    /// by zero. `exit_info` has the signal in its lower half and the signal's code in the
    /// upper one. The address that belongs to it is `pc`.
    Fault = 6,
}

/// What the rest of the emulator needs from an architecture.
pub trait Architecture: 'static {
    /// `e_machine` in a program file.
    const MACHINE: u16;
    /// How far to go back to make a system call again.
    const CALL_LENGTH: u64;

    /// `repr(C)`, and begins with [`Control`].
    type Cpu: 'static;

    fn control(cpu: &Self::Cpu) -> &Control;
    fn control_mut(cpu: &mut Self::Cpu) -> &mut Control;

    /// Runs code until it jumps, or until something else has to happen. The
    /// caller looks for translated code after every jump, and counts them.
    fn interpret(cpu: &mut Self::Cpu) -> Exit;

    /// Runs the one instruction at `pc`. Translated code uses this for what the
    /// translator does not know. `Lookup` means that it is done.
    fn step(cpu: &mut Self::Cpu) -> Exit;

    /// After the instruction at `pc` has trapped: the first address that it accesses, and how
    /// many bytes from there. `None` if it does not access memory.
    fn access(_cpu: &Self::Cpu) -> Option<(u64, u64)> {
        None
    }
}
