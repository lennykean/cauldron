//! One decoded instruction, for the interpreter and for the translator.

use crate::state::{END, FS, TEMP, ZERO};
use core::mem::transmute;

/// What an instruction does. Several instructions of the manual have the same name here if
/// they do the same: `movaps`, `movups`, `movdqa` and `movntps` are all [`Operation::MovVector`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u16)]
pub enum Operation {
    // Arithmetic, in the order of the opcodes.
    Add,
    Or,
    Adc,
    Sbb,
    And,
    Sub,
    Xor,
    Cmp,
    // Shifts, in the order of the opcodes. `Sal` is another encoding of `Shl`.
    Rol,
    Ror,
    Rcl,
    Rcr,
    Shl,
    Shr,
    Sal,
    Sar,
    Bt,
    Bts,
    Btr,
    Btc,
    Not,
    Neg,
    Inc,
    Dec,
    /// `rdx:rax = rax * rm`
    Mul,
    ImulWide,
    Div,
    Idiv,
    Test,
    /// `reg = rm * reg`, or `reg = rm * imm`.
    Imul,
    /// `reg` moves in from the side, by a constant or by `cl`.
    Shld,
    Shrd,
    ShldCl,
    ShrdCl,
    Bsf,
    Bsr,
    Popcnt,
    Bswap,
    Crc32Byte,
    /// The size is that of the source, 2 to 8 bytes.
    Crc32,

    Mov,
    /// A 64-bit constant in `disp` and `imm`.
    MovWide,
    // The size is that of the result.
    MovzxByte,
    MovzxWord,
    MovsxByte,
    MovsxWord,
    MovsxDword,
    Lea,
    Xchg,
    Xadd,
    Cmpxchg,
    /// `cmpxchg8b` and `cmpxchg16b`: the size is that of both halves together.
    CmpxchgPair,
    /// The condition is in `imm`.
    Cmov,
    Set,
    /// `cbw`, `cwde`, `cdqe`
    ExtendA,
    /// `cwd`, `cdq`, `cqo`
    ExtendDa,
    Push,
    PushConstant,
    Pop,
    PushFlags,
    PopFlags,
    Lahf,
    Sahf,
    Clc,
    Stc,
    Cmc,
    Cld,
    Std,
    Enter,
    Leave,
    Xlat,
    MovFromSegment,
    MovToSegment,

    // String instructions. `imm` has the prefix: 0, or [`REPEAT`] or [`REPEAT_NOT_EQUAL`].
    // `base` is the segment of the source, or [`ZERO`].
    Movs,
    Cmps,
    Stos,
    Lods,
    Scas,

    // Jumps. The target is in `imm`, and what follows the instruction is at `disp`.
    Jmp,
    /// The condition is in `reg`.
    Jcc,
    Call,
    /// `loopne`, `loope`, `loop`, `jrcxz`: 0 to 3 in `reg`. The size is that of the counter.
    Loop,
    /// The target is an operand. For a call, `imm` is what follows.
    JmpTo,
    CallTo,
    /// `imm` is how many bytes to take from the stack in addition.
    Ret,

    /// `disp` is what follows.
    Syscall,
    /// `int3`
    Breakpoint,
    /// Instructions that only the system may use, and `int`.
    Privileged,
    Undefined,
    Nop,
    /// `mfence`. The others need nothing.
    Fence,
    Cpuid,
    Rdtsc,
    Rdtscp,

    /// `imm` has the lower 3 bits of the opcode, then the byte behind it.
    X87,
    Emms,
    Fxsave,
    Fxrstor,
    Ldmxcsr,
    Stmxcsr,

    // Moves of vectors. Loads and stores have the same name.
    MovVector,
    /// Loads clear the rest. Between registers, the rest stays.
    Movss,
    Movsd,
    /// From a general register or memory. The size is 4 or 8 bytes. Clears the rest.
    MovdLoad,
    /// To a general register or memory.
    MovdStore,
    MovdLoadMmx,
    MovdStoreMmx,
    /// The lower half, from a register or memory. Clears the rest.
    MovqLoad,
    MovqStore,
    /// The lower half from memory, or from the upper half of a register.
    Movlps,
    /// The upper half from memory, or from the lower half of a register.
    Movhps,
    Movddup,
    Movsldup,
    Movshdup,
    Movq2dq,
    Movdq2q,
    Movmskps,
    Movmskpd,
    Pmovmskb,
    PmovmskbMmx,
    Maskmov,

    // Floating point: in the order `ps`, `pd`, `ss`, `sd`.
    Addps,
    Addpd,
    Addss,
    Addsd,
    Mulps,
    Mulpd,
    Mulss,
    Mulsd,
    Subps,
    Subpd,
    Subss,
    Subsd,
    Minps,
    Minpd,
    Minss,
    Minsd,
    Divps,
    Divpd,
    Divss,
    Divsd,
    Maxps,
    Maxpd,
    Maxss,
    Maxsd,
    Sqrtps,
    Sqrtpd,
    Sqrtss,
    Sqrtsd,
    Cmpps,
    Cmppd,
    Cmpss,
    Cmpsd,
    Roundps,
    Roundpd,
    Roundss,
    Roundsd,
    Rsqrtps,
    Rsqrtss,
    Rcpps,
    Rcpss,
    Ucomiss,
    Ucomisd,
    Comiss,
    Comisd,
    Haddps,
    Haddpd,
    Hsubps,
    Hsubpd,
    Addsubps,
    Addsubpd,
    Dpps,
    Dppd,

    // Conversions. The size is that of the general register, if there is one.
    Cvtsi2ss,
    Cvtsi2sd,
    Cvttss2si,
    Cvttsd2si,
    Cvtss2si,
    Cvtsd2si,
    Cvtps2pd,
    Cvtpd2ps,
    Cvtss2sd,
    Cvtsd2ss,
    Cvtdq2ps,
    Cvtps2dq,
    Cvttps2dq,
    Cvtdq2pd,
    Cvtpd2dq,
    Cvttpd2dq,
    Cvtpi2ps,
    Cvtpi2pd,
    Cvtps2pi,
    Cvtpd2pi,
    Cvttps2pi,
    Cvttpd2pi,

    // Logic, for all kinds of vectors.
    Pand,
    Pandn,
    Por,
    Pxor,
    Ptest,

    // Integers in vectors. The size is 8 for MMX registers and 16 for the others.
    Punpcklbw,
    Punpcklwd,
    Punpckldq,
    Punpcklqdq,
    Punpckhbw,
    Punpckhwd,
    Punpckhdq,
    Punpckhqdq,
    Packsswb,
    Packssdw,
    Packuswb,
    Packusdw,
    Pcmpeqb,
    Pcmpeqw,
    Pcmpeqd,
    Pcmpeqq,
    Pcmpgtb,
    Pcmpgtw,
    Pcmpgtd,
    Pcmpgtq,
    Paddb,
    Paddw,
    Paddd,
    Paddq,
    Paddsb,
    Paddsw,
    Paddusb,
    Paddusw,
    Psubb,
    Psubw,
    Psubd,
    Psubq,
    Psubsb,
    Psubsw,
    Psubusb,
    Psubusw,
    Pmullw,
    Pmulld,
    Pmulhw,
    Pmulhuw,
    Pmulhrsw,
    Pmuludq,
    Pmuldq,
    Pmaddwd,
    Pmaddubsw,
    Pminub,
    Pminuw,
    Pminud,
    Pminsb,
    Pminsw,
    Pminsd,
    Pmaxub,
    Pmaxuw,
    Pmaxud,
    Pmaxsb,
    Pmaxsw,
    Pmaxsd,
    Pavgb,
    Pavgw,
    Psadbw,
    Pabsb,
    Pabsw,
    Pabsd,
    Psignb,
    Psignw,
    Psignd,
    Phaddw,
    Phaddd,
    Phaddsw,
    Phsubw,
    Phsubd,
    Phsubsw,
    Phminposuw,
    Mpsadbw,
    // Shifts. The count is `imm`, or in a register or memory.
    Psrlw,
    Psrld,
    Psrlq,
    Psraw,
    Psrad,
    Psllw,
    Pslld,
    Psllq,
    Psrldq,
    Pslldq,
    // Order.
    Pshufb,
    Pshufw,
    Pshufd,
    Pshufhw,
    Pshuflw,
    Shufps,
    Shufpd,
    Palignr,
    Pblendvb,
    Blendvps,
    Blendvpd,
    Blendps,
    Blendpd,
    Pblendw,
    Insertps,
    Pinsrb,
    Pinsrw,
    PinsrwMmx,
    /// The size is 4 or 8 bytes. `extractps` is `Pextrd` with 4.
    Pinsrd,
    Pextrb,
    Pextrw,
    PextrwMmx,
    Pextrd,
    Pmovsxbw,
    Pmovsxbd,
    Pmovsxbq,
    Pmovsxwd,
    Pmovsxwq,
    Pmovsxdq,
    Pmovzxbw,
    Pmovzxbd,
    Pmovzxbq,
    Pmovzxwd,
    Pmovzxwq,
    Pmovzxdq,
    // Text. The size is that of the registers with the lengths, for the first two.
    Pcmpestrm,
    Pcmpestri,
    Pcmpistrm,
    Pcmpistri,

    // Only the interpreter has these.
    /// Goes on at `imm`, because a block is full.
    Continue,
    /// `regs[TEMP] = regs[base] + regs[index]`, for an address with a segment, a base and an
    /// index.
    AddSegment,
    /// `regs[TEMP]` is the lower half of the address, plus `regs[reg]`.
    ShortenAddress,
    /// Compares the bytes of the code with those that were decoded.
    Verify,

    Last,
}

impl Operation {
    /// The operation `number` places behind this one.
    #[inline(always)]
    pub const fn plus(self, number: u8) -> Operation {
        let code = self as u16 + number as u16;
        debug_assert!(code < Operation::Last as u16);
        unsafe { transmute::<u16, Operation>(code) }
    }
}

/// `rep` or `repe` before a string instruction.
pub const REPEAT: u32 = 1;
/// `repne`
pub const REPEAT_NOT_EQUAL: u32 = 2;
/// The string instruction uses only the lower halves of its registers.
pub const SHORT_ADDRESS: u32 = 4;

/// Which operand is changed, and what the other one is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Form {
    /// The register or memory operand is changed, and `reg` is the source.
    RmReg = 0,
    /// `reg` is changed, and the register or memory operand is the source.
    RegRm = 1,
    /// The register or memory operand is changed, and the source is a constant.
    RmImm = 2,
    /// The register or memory operand is changed, and `cl` is the source.
    RmCl = 3,
}

/// The numbers of `ah`, `ch`, `dh` and `bh` as registers of 1 byte.
pub const HIGH: u8 = 20;

/// 16 bytes, so that the interpreter's memory of decoded code stays small.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Instruction {
    /// An [`Operation`]. The interpreter also has numbers of its own.
    pub(crate) code: u16,
    /// The register operand.
    pub reg: u8,
    /// The other register, or the base register of the address.
    pub base: u8,
    pub index: u8,
    pub scale: u8,
    pub length: u8,
    flags: u8,
    pub disp: u32,
    pub imm: u32,
}

const _: () = assert!(size_of::<Instruction>() == 16);

const SIZE: u8 = 7;
const MEMORY: u8 = 8;
const FORM: u32 = 4;
const LOCK: u8 = 1 << 6;
const SEGMENT: u8 = 1 << 7;
/// In `scale`, whose highest bit chooses between `fs` and `gs`.
const SHORT: u8 = 1 << 6;

impl Instruction {
    pub const fn new(operation: Operation) -> Self {
        Instruction {
            code: operation as u16,
            reg: 0,
            base: ZERO,
            index: ZERO,
            scale: 0,
            length: 0,
            flags: 0,
            disp: 0,
            imm: 0,
        }
    }

    #[inline(always)]
    pub fn operation(&self) -> Operation {
        debug_assert!(self.code < Operation::Last as u16);
        unsafe { transmute::<u16, Operation>(self.code) }
    }

    /// The size of the operands: 0 for 1 byte, 3 for 8 bytes, 4 for 16 bytes.
    #[inline(always)]
    pub fn size(&self) -> u32 {
        (self.flags & SIZE) as u32
    }

    pub fn set_size(&mut self, size: u32) {
        self.flags = self.flags & !SIZE | size as u8;
    }

    /// Is the second operand in memory? Otherwise it is the register `base`.
    #[inline(always)]
    pub fn is_memory(&self) -> bool {
        self.flags & MEMORY != 0
    }

    pub fn set_memory(&mut self) {
        self.flags |= MEMORY;
    }

    #[inline(always)]
    pub fn form(&self) -> Form {
        unsafe { transmute::<u8, Form>(self.flags >> FORM & 3) }
    }

    pub fn set_form(&mut self, form: Form) {
        self.flags = self.flags & !(3 << FORM) | (form as u8) << FORM;
    }

    /// Is there a `lock` prefix?
    #[inline(always)]
    pub fn is_locked(&self) -> bool {
        self.flags & LOCK != 0
    }

    pub fn set_locked(&mut self) {
        self.flags |= LOCK;
    }

    /// The segment register to add to the address, if the address has no room for it: it has
    /// a base and an index already. All other addresses name the segment as one of the two.
    #[inline(always)]
    pub fn segment(&self) -> Option<u8> {
        (self.flags & SEGMENT != 0).then_some(FS + (self.scale >> 7))
    }

    pub(crate) fn set_segment(&mut self, segment: u8) {
        if self.index == ZERO && !self.has_short_address() {
            self.index = segment;
            self.scale = 0;
        } else if self.base == ZERO && !self.has_short_address() {
            self.base = segment;
        } else {
            self.flags |= SEGMENT;
            self.scale |= (segment - FS) << 7;
        }
    }

    /// Does the address have only 32 bits, before the segment is added? That is what the
    /// prefix 67 means.
    pub fn has_short_address(&self) -> bool {
        self.scale & SHORT != 0
    }

    pub(crate) fn set_short_address(&mut self) {
        self.scale |= SHORT;
    }

    /// Makes this an instruction for an address that is known already.
    pub(crate) fn set_fixed_address(&mut self, address: u64) {
        self.index = ZERO;
        self.scale = 0;
        self.disp = address as u32;
        self.base = if address < 1 << 31 { ZERO } else { END };
        if address > u32::MAX as u64 {
            // Any address that no program can use.
            self.disp &= u32::MAX >> 1;
        }
    }

    /// Changes an address with more parts than `base + (index << scale) + disp`. Returns the
    /// instruction that has to come first: it leaves some of them in the register [`TEMP`].
    pub(crate) fn split_address(&mut self) -> Option<Instruction> {
        let segment = self.segment();
        let mut first;
        if self.has_short_address() {
            first = Instruction { flags: 0, imm: 0, length: 0, ..*self };
            first.code = Operation::ShortenAddress as u16;
            first.reg = segment.unwrap_or(ZERO);
            first.scale &= 3;
            (self.index, self.scale, self.disp) = (ZERO, 0, 0);
        } else {
            first = Instruction::new(Operation::AddSegment);
            first.base = self.base;
            first.index = segment?;
            self.scale &= 3;
        }
        self.base = TEMP;
        self.flags &= !SEGMENT;
        Some(first)
    }

    /// The constant, with its sign.
    #[inline(always)]
    pub fn constant(&self) -> u64 {
        self.imm as i32 as u64
    }

    /// The constant of [`Operation::MovWide`].
    #[inline(always)]
    pub fn wide_constant(&self) -> u64 {
        self.imm as u64 | (self.disp as u64) << 32
    }

    pub(crate) fn set_wide_constant(&mut self, value: u64) {
        self.imm = value as u32;
        self.disp = (value >> 32) as u32;
    }
}

impl core::fmt::Debug for Instruction {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        if self.code >= Operation::Last as u16 {
            return write!(f, "fast {}", self.code);
        }
        write!(
            f,
            "{:?}.{} {:?} reg {}",
            self.operation(),
            1 << self.size(),
            self.form(),
            self.reg
        )?;
        if self.is_memory() {
            write!(f, " [{} + {} << {} + {:#x}]", self.base, self.index, self.scale, self.disp)?;
        } else {
            write!(f, " base {} disp {:#x}", self.base, self.disp)?;
        }
        write!(f, " imm {:#x} length {}", self.imm, self.length)?;
        if self.is_locked() { write!(f, " lock") } else { Ok(()) }
    }
}
