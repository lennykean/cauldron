//! The classes of instructions that are compared.

use crate::random::Random;
use Operation::*;
use x64::instruction::{Instruction, Operation};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Vectors {
    /// Integers and floats of all sizes.
    Any,
    /// Floats with 32 bits.
    Single,
    /// Floats with 64 bits.
    Double,
    Text,
}

pub struct Class {
    pub name: &'static str,
    pub operations: &'static [Operation],
    /// How many different instructions, and how many states for each.
    pub cases: usize,
    pub runs: usize,
    pub vectors: Vectors,
    /// Is the control part of MXCSR random? In half of all runs.
    pub rounding: bool,
    /// Do the registers of the FPU matter?
    pub x87: bool,
    /// Are they used as MMX registers?
    pub mmx: bool,
    /// Which bits of MXCSR have to be the same.
    pub mxcsr: u32,
    pub is_locked: bool,
    /// A conditional jump follows, and both run as one block.
    pub jumps: bool,
    pub filter: fn(&Instruction) -> bool,
}

impl Class {
    const fn new(name: &'static str, operations: &'static [Operation]) -> Class {
        Class {
            name,
            operations,
            cases: 500,
            runs: 2000,
            vectors: Vectors::Any,
            rounding: false,
            x87: false,
            mmx: false,
            mxcsr: 0xFFFF,
            is_locked: false,
            jumps: false,
            filter: |_| true,
        }
    }

    /// QEMU 10.0 never notes in MXCSR that a number was denormal (DE).
    const fn floats(self, vectors: Vectors) -> Class {
        const DENORMAL: u32 = 2;
        Class { vectors, rounding: true, mxcsr: self.mxcsr & !DENORMAL, ..self }
    }

    const fn x87(self) -> Class {
        Class { x87: true, ..self }
    }

    const fn mmx(self) -> Class {
        Class { x87: true, mmx: true, ..self }
    }

    const fn locked(self) -> Class {
        Class { is_locked: true, ..self }
    }

    const fn jumps(self) -> Class {
        Class { jumps: true, ..self }
    }

    const fn cases(self, cases: usize, runs: usize) -> Class {
        Class { cases, runs, ..self }
    }

    const fn only(self, filter: fn(&Instruction) -> bool) -> Class {
        Class { filter, ..self }
    }

    pub fn vector(&self, random: &mut Random) -> u128 {
        match self.vectors {
            Vectors::Any => random.vector(),
            Vectors::Single => random.floats(32),
            Vectors::Double => random.floats(64),
            Vectors::Text => random.text(),
        }
    }

    pub fn mxcsr(&self, random: &mut Random) -> u32 {
        let r = random.next() as u32;
        let flags = if r & 3 == 0 { r >> 2 & 0x3F } else { 0x20 };
        if self.rounding && r >> 8 & 1 != 0 {
            // Rounding, and what happens with tiny numbers.
            return 0x1F80 | flags | r >> 10 & 0xE040;
        }
        0x1F80 | flags
    }
}

/// Instructions of the FPU, by the lower 3 bits of the opcode and the byte behind it.
fn x87_code(i: &Instruction) -> (u32, u32, bool) {
    (i.imm >> 8, i.imm & 0xFF, i.is_memory())
}

/// Functions such as `fsin`, for which CPUs have different results.
fn is_transcendental(i: &Instruction) -> bool {
    let (opcode, byte, is_memory) = x87_code(i);
    !is_memory && opcode == 1 && matches!(byte, 0xF0..=0xF3 | 0xF9 | 0xFB | 0xFE | 0xFF)
}

pub static CLASSES: &[Class] = &[
    Class::new("arithmetic", &[Add, Or, And, Sub, Xor, Cmp, Test]).cases(1000, 1000),
    Class::new("carry", &[Adc, Sbb]),
    Class::new("rotate", &[Rol, Ror, Rcl, Rcr]),
    Class::new("shift", &[Shl, Shr, Sal, Sar]),
    Class::new("double_shift", &[Shld, Shrd, ShldCl, ShrdCl]),
    Class::new("bits", &[Bt, Bts, Btr, Btc]),
    Class::new("unary", &[Not, Neg, Inc, Dec]),
    Class::new("multiply", &[Mul, ImulWide, Imul]),
    Class::new("divide", &[Div, Idiv]),
    Class::new("scan", &[Bsf, Bsr, Popcnt, Bswap]).only(|i| i.operation() != Bswap || i.size() > 1),
    Class::new("crc32", &[Crc32Byte, Crc32]),
    Class::new(
        "move",
        &[Mov, MovWide, MovzxByte, MovzxWord, MovsxByte, MovsxWord, MovsxDword, Lea],
    )
    .cases(1000, 1000),
    Class::new("exchange", &[Xchg, Xadd, Cmpxchg, CmpxchgPair]),
    Class::new("condition", &[Cmov, Set]),
    Class::new("flags", &[ExtendA, ExtendDa, Lahf, Sahf, Clc, Stc, Cmc, Cld, Std, Nop, Fence]),
    Class::new("stack", &[Push, PushConstant, Pop, PushFlags, PopFlags, Leave, Xlat]),
    Class::new("enter", &[Enter]).only(|i| i.imm >> 16 & 31 < 3).cases(50, 1000),
    Class::new("strings", &[Movs, Cmps, Stos, Lods, Scas]),
    Class::new("jump", &[Jmp, Jcc, Loop, Call, JmpTo, CallTo, Ret]),
    Class::new("locked", &[Add, Or, Adc, Sbb, And, Sub, Xor, Bts, Btr, Btc, Not, Neg, Inc, Dec])
        .locked(),
    Class::new("locked_exchange", &[Xchg, Xadd, Cmpxchg, CmpxchgPair]).locked(),
    Class::new("compare_and_jump", &[Cmp, Test, Sub, Add, And, Dec]).jumps().cases(1000, 1000),
    Class::new("breaks", &[Privileged, Undefined, Breakpoint]).cases(100, 10),
    Class::new(
        "vector_move",
        &[
            MovVector, Movss, Movsd, MovdLoad, MovdStore, MovqLoad, MovqStore, Movlps, Movhps,
            Movddup, Movsldup, Movshdup, Movmskps, Movmskpd, Pmovmskb, Maskmov,
        ],
    )
    .only(is_xmm)
    .cases(1000, 1000),
    Class::new("vector_logic", &[Pand, Pandn, Por, Pxor, Ptest]).only(is_xmm),
    Class::new(
        "vector_pack",
        &[
            Punpcklbw, Punpcklwd, Punpckldq, Punpcklqdq, Punpckhbw, Punpckhwd, Punpckhdq,
            Punpckhqdq, Packsswb, Packssdw, Packuswb, Packusdw,
        ],
    )
    .only(is_xmm),
    Class::new(
        "vector_compare",
        &[
            Pcmpeqb, Pcmpeqw, Pcmpeqd, Pcmpeqq, Pcmpgtb, Pcmpgtw, Pcmpgtd, Pcmpgtq, Pminub, Pminuw,
            Pminud, Pminsb, Pminsw, Pminsd, Pmaxub, Pmaxuw, Pmaxud, Pmaxsb, Pmaxsw, Pmaxsd,
        ],
    )
    .only(is_xmm),
    Class::new(
        "vector_add",
        &[
            Paddb, Paddw, Paddd, Paddq, Paddsb, Paddsw, Paddusb, Paddusw, Psubb, Psubw, Psubd,
            Psubq, Psubsb, Psubsw, Psubusb, Psubusw, Pavgb, Pavgw,
        ],
    )
    .only(is_xmm),
    Class::new(
        "vector_multiply",
        &[Pmullw, Pmulld, Pmulhw, Pmulhuw, Pmulhrsw, Pmuludq, Pmuldq, Pmaddwd, Pmaddubsw, Psadbw],
    )
    .only(is_xmm),
    Class::new(
        "vector_sums",
        &[
            Pabsb, Pabsw, Pabsd, Psignb, Psignw, Psignd, Phaddw, Phaddd, Phaddsw, Phsubw, Phsubd,
            Phsubsw, Phminposuw, Mpsadbw,
        ],
    )
    .only(is_xmm),
    Class::new(
        "vector_shift",
        &[Psrlw, Psrld, Psrlq, Psraw, Psrad, Psllw, Pslld, Psllq, Psrldq, Pslldq],
    )
    .only(is_xmm),
    Class::new(
        "vector_order",
        &[
            Pshufb, Pshufd, Pshufhw, Pshuflw, Shufps, Shufpd, Palignr, Pblendvb, Blendvps,
            Blendvpd, Blendps, Blendpd, Pblendw, Insertps,
        ],
    )
    .only(is_xmm),
    Class::new("vector_insert", &[Pinsrb, Pinsrw, Pinsrd, Pextrb, Pextrw, Pextrd]),
    Class::new(
        "vector_extend",
        &[
            Pmovsxbw, Pmovsxbd, Pmovsxbq, Pmovsxwd, Pmovsxwq, Pmovsxdq, Pmovzxbw, Pmovzxbd,
            Pmovzxbq, Pmovzxwd, Pmovzxwq, Pmovzxdq,
        ],
    ),
    Class {
        vectors: Vectors::Text,
        ..Class::new("text", &[Pcmpestrm, Pcmpestri, Pcmpistrm, Pcmpistri]).cases(1000, 1000)
    },
    Class::new("single", &[Addps, Addss, Mulps, Mulss, Subps, Subss, Divps, Divss])
        .floats(Vectors::Single),
    Class::new("double", &[Addpd, Addsd, Mulpd, Mulsd, Subpd, Subsd, Divpd, Divsd])
        .floats(Vectors::Double),
    Class::new("single_other", &[Minps, Minss, Maxps, Maxss, Sqrtps, Sqrtss])
        .floats(Vectors::Single),
    Class::new("double_other", &[Minpd, Minsd, Maxpd, Maxsd, Sqrtpd, Sqrtsd])
        .floats(Vectors::Double),
    Class::new("single_compare", &[Cmpps, Cmpss, Ucomiss, Comiss]).floats(Vectors::Single),
    Class::new("double_compare", &[Cmppd, Cmpsd, Ucomisd, Comisd]).floats(Vectors::Double),
    Class::new("single_sums", &[Haddps, Hsubps, Addsubps, Dpps]).floats(Vectors::Single),
    Class::new("double_sums", &[Haddpd, Hsubpd, Addsubpd, Dppd]).floats(Vectors::Double),
    Class::new("single_round", &[Roundps, Roundss]).floats(Vectors::Single),
    Class::new("double_round", &[Roundpd, Roundsd]).floats(Vectors::Double),
    Class::new(
        "single_convert",
        &[Cvttss2si, Cvtss2si, Cvtps2pd, Cvtss2sd, Cvtps2dq, Cvttps2dq, Cvtsi2ss],
    )
    .floats(Vectors::Single),
    Class::new(
        "double_convert",
        &[Cvttsd2si, Cvtsd2si, Cvtpd2ps, Cvtsd2ss, Cvtpd2dq, Cvttpd2dq, Cvtsi2sd],
    )
    .floats(Vectors::Double),
    Class { rounding: true, ..Class::new("integer_convert", &[Cvtdq2ps, Cvtdq2pd]) },
    Class::new(
        "mmx",
        &[
            MovVector,
            MovdLoadMmx,
            MovdStoreMmx,
            Movq2dq,
            Movdq2q,
            PmovmskbMmx,
            Maskmov,
            PinsrwMmx,
            PextrwMmx,
            Emms,
            Pand,
            Pandn,
            Por,
            Pxor,
            Pshufw,
            Pshufb,
            Palignr,
        ],
    )
    .only(is_mmx)
    .mmx(),
    Class::new(
        "mmx_arithmetic",
        &[
            Punpcklbw, Punpcklwd, Punpckldq, Punpckhbw, Punpckhwd, Punpckhdq, Packsswb, Packssdw,
            Packuswb, Pcmpeqb, Pcmpeqw, Pcmpeqd, Pcmpgtb, Pcmpgtw, Pcmpgtd, Paddb, Paddw, Paddd,
            Paddq, Paddsb, Paddsw, Paddusb, Paddusw, Psubb, Psubw, Psubd, Psubq, Psubsb, Psubsw,
            Psubusb, Psubusw, Pmullw, Pmulhw, Pmulhuw, Pmulhrsw, Pmuludq, Pmaddwd, Pmaddubsw,
            Pminub, Pminsw, Pmaxub, Pmaxsw, Pavgb, Pavgw, Psadbw, Pabsb, Pabsw, Pabsd, Psignb,
            Psignw, Psignd, Phaddw, Phaddd, Phaddsw, Phsubw, Phsubd, Phsubsw, Psrlw, Psrld, Psrlq,
            Psraw, Psrad, Psllw, Pslld, Psllq,
        ],
    )
    .only(is_mmx)
    .mmx()
    .cases(1000, 1000),
    Class::new("mmx_convert", &[Cvtpi2ps, Cvtpi2pd, Cvtps2pi, Cvtpd2pi, Cvttps2pi, Cvttpd2pi])
        .floats(Vectors::Single)
        .mmx(),
    Class::new("save", &[Fxsave, Fxrstor, Ldmxcsr, Stmxcsr]).x87(),
    Class::new("x87_memory", &[X87]).x87().only(Instruction::is_memory).cases(1000, 2000),
    Class::new("x87_registers", &[X87])
        .x87()
        .only(|i| !i.is_memory() && !is_transcendental(i))
        .cases(1000, 2000),
];

fn is_mmx(i: &Instruction) -> bool {
    i.size() < 4 || matches!(i.operation(), Movq2dq | Movdq2q | PmovmskbMmx | Emms)
}

fn is_xmm(i: &Instruction) -> bool {
    i.size() == 4 || matches!(i.operation(), MovdLoad | MovdStore)
}

pub fn find(name: &str) -> Option<&'static Class> {
    CLASSES.iter().find(|class| class.name == name)
}
