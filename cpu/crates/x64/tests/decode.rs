//! Compares the decoder with another one, `iced-x86`: for random bytes, both have to agree on
//! what is an instruction, how long it is, and what its operands are.

use iced_x86::{
    Code, CpuidFeature, Decoder, DecoderOptions, Formatter, GasFormatter, Instruction as Iced,
    Mnemonic, OpCodeOperandKind as Kind, OpKind, Register,
};
use std::collections::BTreeMap;
use x64::decode::decode;
use x64::instruction::{HIGH, Instruction, Operation};
use x64::state::{END, FS, GS, ZERO};

const PC: u64 = 0x1234_5678;

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.next() % n == 0
    }

    /// Random bytes that are more often an instruction than others.
    fn code(&mut self) -> [u8; 16] {
        let mut bytes = (self.next() as u128 | (self.next() as u128) << 64).to_le_bytes();
        let mut at = 0;
        while self.one_in(3) && at < 4 {
            let prefixes = [0x66, 0x66, 0xF2, 0xF3, 0x67, 0x64, 0x65, 0x2E, 0x3E, 0xF0];
            bytes[at] = prefixes[self.next() as usize % prefixes.len()];
            at += 1;
        }
        if self.one_in(2) {
            bytes[at] = 0x40 | self.next() as u8 & 15;
            at += 1;
        }
        match self.next() % 8 {
            0..=2 => {}
            3..=5 => bytes[at] = 0x0F,
            6 => (bytes[at], bytes[at + 1]) = (0x0F, 0x38),
            _ => (bytes[at], bytes[at + 1]) = (0x0F, 0x3A),
        }
        bytes
    }
}

/// Is this something that our CPU has?
fn is_known(i: &Iced) -> bool {
    use CpuidFeature::*;
    let is_known_feature = i.cpuid_features().iter().all(|feature| {
        matches!(
            feature,
            INTEL8086
                | INTEL186
                | INTEL286
                | INTEL386
                | INTEL486
                | X64
                | CMOV
                | CPUID
                | CX8
                | CMPXCHG16B
                | CLFSH
                | FPU
                | FPU287
                | FPU387
                | FXSR
                | MMX
                | MULTIBYTENOP
                | PAUSE
                | POPCNT
                | PREFETCHW
                | RDTSCP
                | SSE
                | SSE2
                | SSE3
                | SSSE3
                | SSE4_1
                | SSE4_2
                | SYSCALL
                | TSC
                | WBNOINVD
                | CET_IBT
        )
    });
    is_known_feature
}

/// Instructions where we differ on purpose.
fn is_excepted(i: &Iced) -> bool {
    use Mnemonic::*;
    // For the system only, or useless. Undefined here, although they exist.
    matches!(
        i.mnemonic(),
        Lar | Lsl
            | Lfs
            | Lgs
            | Lss
            | Sgdt
            | Sidt
            | Lgdt
            | Lidt
            | Smsw
            | Lmsw
            | Sldt
            | Str
            | Lldt
            | Ltr
            | Verr
            | Verw
            | Invlpg
            | Swapgs
            | Rdpmc
            | Sysret
            | Sysretq
            | Sysexit
            | Sysexitq
            | Sysenter
            | Ud0
            | Ud1
            | Reservednop
            | Mov
            | Rsm
    ) && (i.mnemonic() != Mov || is_control_register(i))
}

fn is_control_register(i: &Iced) -> bool {
    (0..2).any(|n| {
        i.op_kind(n) == OpKind::Register && {
            let r = i.op_register(n);
            r.is_cr() || r.is_dr() || r.is_tr()
        }
    })
}

fn general_number(register: Register) -> u8 {
    match register {
        Register::AH => HIGH,
        Register::CH => HIGH + 1,
        Register::DH => HIGH + 2,
        Register::BH => HIGH + 3,
        _ => {
            if register.is_gpr() {
                register.full_register().number() as u8
            } else {
                register.number() as u8
            }
        }
    }
}

fn slot(register: Register) -> u8 {
    match register {
        Register::None | Register::RIP | Register::EIP => ZERO,
        _ => register.number() as u8,
    }
}

/// What is different, if anything is.
fn compare(theirs: &Iced, ours: &Instruction) -> Result<(), String> {
    let same = |what: &str, a: u64, b: u64| {
        if a == b { Ok(()) } else { Err(format!("{what}: {a:#x}, not {b:#x}")) }
    };
    same("length", theirs.len() as u64, ours.length as u64)?;
    let info = theirs.op_code();
    let is_string = matches!(
        ours.operation(),
        Operation::Movs | Operation::Cmps | Operation::Stos | Operation::Lods | Operation::Scas
    );
    let is_undefined = matches!(ours.operation(), Operation::Privileged | Operation::Undefined);
    if is_string || is_undefined {
        return Ok(());
    }
    for n in 0..theirs.op_count() {
        let kind = info.op_kind(n);
        let name = format!("{kind:?}");
        match theirs.op_kind(n) {
            OpKind::Register => {
                let expected = general_number(theirs.op_register(n));
                let actual = if name.ends_with("_reg") || name.ends_with("_reg_mem") {
                    ours.reg
                } else if name.ends_with("_rm")
                    || name.contains("_or_mem")
                    || name.contains("_opcode")
                    || kind == Kind::sti_opcode
                {
                    ours.base
                } else {
                    // Always the same register, such as `cl`.
                    continue;
                };
                same(&name, expected as u64, actual as u64)?;
            }
            OpKind::Memory => {
                if theirs.is_ip_rel_memory_operand() && ours.operation() == Operation::MovWide {
                    same("address", theirs.ip_rel_memory_address(), ours.wide_constant())?;
                    continue;
                }
                if ours.operation() == Operation::MovWide {
                    same("address", theirs.memory_displacement64(), ours.wide_constant())?;
                    continue;
                }
                if ours.operation() == Operation::Xlat {
                    continue;
                }
                if !ours.is_memory() {
                    return Err("no memory operand".into());
                }
                let mut parts = Vec::new();
                if theirs.memory_base() != Register::None {
                    parts.push((slot(theirs.memory_base()), 0));
                }
                if theirs.memory_index() != Register::None {
                    let scale = theirs.memory_index_scale().trailing_zeros();
                    parts.push((slot(theirs.memory_index()), scale));
                }
                if ours.operation() != Operation::Lea {
                    match theirs.segment_prefix() {
                        Register::FS => parts.push((FS, 0)),
                        Register::GS => parts.push((GS, 0)),
                        _ => {}
                    }
                }
                let mut actual = vec![(ours.base, 0), (ours.index, ours.scale as u32 & 3)];
                actual.extend(ours.segment().map(|s| (s, 0)));
                let start = if actual[0].0 == END { 1 << 32 } else { 0 };
                parts.retain(|p| p.0 != ZERO);
                actual.retain(|p| ![ZERO, END].contains(&p.0));
                parts.sort();
                actual.sort();
                if parts != actual {
                    return Err(format!("address: {parts:?}, not {actual:?}"));
                }
                let registers = [theirs.memory_base(), theirs.memory_index()];
                let actual = ours.disp as i32 as i64 + start;
                if registers.iter().all(|r| *r == Register::None || r.is_ip()) {
                    // Whatever is not in the lower 4 GB does not exist.
                    let expected = theirs.memory_displacement64();
                    if ours.operation() == Operation::Lea {
                        // The result has no more bits.
                        same("address", expected as u32 as u64, actual as u32 as u64)?;
                    } else if expected <= u32::MAX as u64 {
                        same("address", expected, actual as u64)?;
                    } else if (0..1 << 32).contains(&actual) {
                        return Err(format!("address: {expected:x}, not {actual:x}"));
                    }
                } else {
                    same(
                        "displacement",
                        theirs.memory_displacement64() as u32 as u64,
                        ours.disp as u64,
                    )?;
                    let is_short = registers.iter().any(|r| r.is_gpr32());
                    if ours.operation() != Operation::Lea {
                        same("short", is_short as u64, ours.has_short_address() as u64)?;
                    }
                }
            }
            OpKind::NearBranch64 => {
                same("target", theirs.near_branch64() as u32 as u64, ours.imm as u64)?;
                same("next", theirs.next_ip() as u32 as u64, ours.disp as u64)?;
            }
            OpKind::Immediate64 => same("constant", theirs.immediate64(), ours.wide_constant())?,
            OpKind::Immediate8
            | OpKind::Immediate16
            | OpKind::Immediate32
            | OpKind::Immediate8to16
            | OpKind::Immediate8to32
            | OpKind::Immediate8to64
            | OpKind::Immediate32to64 => {
                if ours.operation() == Operation::Enter {
                    continue;
                }
                let bits = match theirs.op_kind(n) {
                    OpKind::Immediate8 => 8,
                    OpKind::Immediate16 | OpKind::Immediate8to16 => 16,
                    OpKind::Immediate32 | OpKind::Immediate8to32 => 32,
                    _ => 64,
                };
                let mask = u64::MAX >> (64 - bits);
                same("constant", theirs.immediate(n) & mask, ours.constant() & mask)?;
            }
            _ => {}
        }
    }
    same("lock", theirs.has_lock_prefix() as u64, ours.is_locked() as u64)
}

#[test]
fn agrees_with_iced() {
    let runs = std::env::var("RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(3_000_000);
    let mut random = Random(1);
    let mut formatter = GasFormatter::new();
    let mut problems: BTreeMap<String, (u32, String)> = BTreeMap::new();
    let mut found = [0u32; 2];
    for _ in 0..runs {
        let bytes = random.code();
        let theirs = Decoder::with_ip(64, &bytes[..15], PC, DecoderOptions::NONE).decode();
        let ours = decode(&bytes, PC);
        let exists = theirs.code() != Code::INVALID && is_known(&theirs);
        found[exists as usize] += 1;
        let problem = match (exists, &ours) {
            (false, None) => continue,
            (_, None) if is_excepted(&theirs) => continue,
            // Only the FPU itself knows which of its instructions exist. And later CPUs have
            // given a meaning to instructions that do nothing, or to a prefix.
            (false, Some(ours))
                if matches!(
                    ours.operation(),
                    Operation::X87
                        | Operation::Privileged
                        | Operation::Undefined
                        | Operation::Nop
                        | Operation::Bsf
                        | Operation::Bsr
                ) =>
            {
                continue;
            }
            (_, Some(ours))
                if is_excepted(&theirs) && ours.operation() == Operation::Privileged =>
            {
                continue;
            }
            (true, None) => "missing".into(),
            (false, Some(ours)) => format!("should not exist: {:?}", ours.operation()),
            (true, Some(ours)) => match compare(&theirs, ours) {
                Ok(()) => continue,
                Err(problem) => problem,
            },
        };
        let mut text = String::new();
        formatter.format(&theirs, &mut text);
        let key = format!("{:?} {}", theirs.code(), problem.split(':').next().unwrap());
        let detail = format!("{problem}\n    {bytes:02x?}\n    {text}\n    {ours:?}");
        problems.entry(key).or_insert((0, detail)).0 += 1;
    }
    println!("{} instructions, {} others", found[1], found[0]);
    let mut text = String::new();
    for (key, (count, detail)) in problems.iter().take(60) {
        text += &format!("{count} times {key}\n    {detail}\n");
    }
    assert!(problems.is_empty(), "{} kinds of problems\n{text}", problems.len());
}
