//! Programs that jump to anywhere, call the system, and usually never end.
//!
//! A `ret` can go outside of the program, after it has overwritten its stack.
//!
//! | Register | Contents |
//! |---|---|
//! | `sp` | one more address in the middle of the data |
//! | `x23` | how often a loop still runs |
//! | `x22` | a small index, with anything in the upper half |

use super::{Distance, INDEX, SP, Writer};

pub(super) const COUNTER: u32 = 23;
/// Not the same register as the other index: a jump can go to an instruction that needs it,
/// without those before that prepare it.
pub(super) const HALF_INDEX: u32 = 22;

impl Writer {
    pub(super) fn wild_program(&mut self) {
        let functions = 1 + self.below(5);
        for _ in 0..functions {
            self.wild_function();
        }
        for (at, distance) in core::mem::take(&mut self.open) {
            let to = self.random.below(self.code.len() as u64) as usize;
            self.connect(at, distance, to);
        }
    }

    fn wild_function(&mut self) {
        let has_frame = self.one_in(2);
        if has_frame {
            self.set_address(SP);
            // stp x29, x30, [sp, #-32]!
            self.write(0xA9BE_7BFD);
        }
        let items = 2 + self.random.below(12);
        self.sequence(items, 0);
        if self.has_faults && self.one_in(4) {
            let register = 26 + self.below(3);
            self.spoil(register);
        }
        if has_frame {
            // ldp x29, x30, [sp], #32
            self.write(0xA8C2_7BFD);
        }
        // ret
        self.write(0xD65F_03C0);
    }

    pub(super) fn wild_item(&mut self, depth: u32) {
        match self.below(24) {
            0 | 1 if depth < 4 => self.repeat(depth),
            2..=4 if depth < 5 => self.choose(depth),
            5 => self.jump(),
            6 | 7 if self.has_faults && self.one_in(2) => self.load_around(Writer::call),
            6 | 7 => self.call(),
            8 => self.jump_ahead(),
            _ => self.some_instructions(),
        }
    }

    /// A loop that ends, if there is no other one inside.
    fn repeat(&mut self, depth: u32) {
        let count = 1 + self.below(if depth == 0 { 40 } else { 5 });
        self.write(0xD280_0000 | count << 5 | COUNTER);
        let walker = self.begin_walk();
        let start = self.code.len();
        self.look_at(walker);
        let items = 1 + self.random.below(3);
        self.sequence(items, depth + 1);
        self.move_on(walker);
        // subs x23, x23, #1; b.ne start
        self.write(0xF100_06F7);
        self.write(0x5400_0001);
        self.connect(self.code.len() - 1, Distance::Middle, start);
    }

    /// Jumps to anywhere, but usually only if something is true.
    fn jump(&mut self) {
        let at = self.code.len();
        match self.below(20) {
            0 => {
                self.write(0x1400_0000);
                self.open.push((at, Distance::Far));
            }
            1 | 6 => self.to_register(0xD61F_0000),
            // svc #0, brk #1, and an instruction that does not exist
            2 if self.one_in(4) => self.write(0xD400_0001),
            3 if self.one_in(8) => self.write(0xD420_0020),
            4 if self.one_in(8) => self.write(0x0000_0000),
            // ret
            5 if self.one_in(2) => self.write(0xD65F_03C0),
            _ => {
                let distance = self.condition();
                self.open.push((at, distance));
            }
        }
    }

    fn call(&mut self) {
        if self.one_in(4) {
            return self.to_register(0xD63F_0000);
        }
        self.open.push((self.code.len(), Distance::Far));
        self.write(0x9400_0000);
    }

    /// `br` or `blr`, after an `adr` with any instruction.
    fn to_register(&mut self, jump: u32) {
        let (register, other) = self.jump_registers();
        self.open.push((self.code.len(), Distance::Address));
        self.write(0x1000_0000 | register);
        if register / 2 == 8 && self.one_in(2) {
            self.instruction();
        }
        if self.one_in(2) {
            // A computed distance, as for `switch`:
            // and other, value, #15; add register, register, other, lsl #2
            let value = self.source();
            self.write(0x9240_0C00 | value << 5 | other);
            self.write(0x8B00_0800 | other << 16 | register << 5 | register);
        }
        self.write(jump | register << 5);
    }

    /// Two registers for the address of a jump. With x16 and x17, it counts as a jump to another
    /// function. No instruction writes to these, but the others do not keep an address for long.
    fn jump_registers(&mut self) -> (u32, u32) {
        let (a, b) = if self.one_in(4) { (16, 17) } else { (HALF_INDEX, INDEX) };
        if self.one_in(2) { (a, b) } else { (b, a) }
    }

    /// Jumps to one of the next 16 instructions, as the code for a `switch` does.
    fn jump_ahead(&mut self) {
        let ((address, number), value) = (self.jump_registers(), self.source());
        // adr address, #16
        self.write(0x1000_0080 | address);
        // and number, value, #15; add address, address, number, lsl #2; br address
        self.write(0x9240_0C00 | value << 5 | number);
        self.write(0x8B00_0800 | number << 16 | address << 5 | address);
        self.write(0xD61F_0000 | address << 5);
        let start = self.code.len();
        while self.code.len() < start + 16 {
            self.instruction();
        }
    }
}
