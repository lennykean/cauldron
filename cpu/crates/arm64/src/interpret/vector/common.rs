//! What the fast loop contains.
//!
//! It is one function, and V8 needs a lot of memory for a large one. With all vector
//! instructions it had 400 KB, V8 ran out of memory, and that ends the whole tab. So only
//! the most frequent ones are in there: 90 percent of the vector instructions in the
//! programs of twelve images from Docker Hub. The rest is mostly for video and encryption.
//!
//! None of these may call a function, not even in a rare case. Then they have to return
//! false instead.

/// Three registers of the same kind.
pub const fn three_same(single: bool, unsigned: bool, size: u32, opcode: u32) -> bool {
    let is_double = size & 1 != 0;
    match (opcode >> 1, unsigned) {
        // ADD, SUB, FABD
        (0b10000, _) if single => true,
        (0b11010, true) if single => size >= 2,
        _ if single => false,
        // AND, BIC, ORR, ORN, EOR, BSL, BIT, BIF
        (0b00011, _) => true,
        // ADD, SUB, CMEQ, CMTST, CMGT, CMHI, CMGE, CMHS
        (0b10000 | 0b10001 | 0b00110 | 0b00111, _) => true,
        // SMAX, UMAX, SMIN, UMIN
        (0b01100 | 0b01101, _) => true,
        // MLA, MUL, ADDP, UMAXP
        (0b10010 | 0b10011 | 0b10111, false) => true,
        (0b10100, true) => true,
        // FADD, FSUB, FMLA, FMLS
        (0b11010 | 0b11001, false) => true,
        // FMUL, FDIV, FADDP
        (0b11011 | 0b11111 | 0b11010, true) => size < 2,
        // FCMGE, FCMGT, FCMEQ
        (0b11100, _) => is_double || size < 2 || unsigned,
        _ => false,
    }
}

/// Lanes that become longer: SADDL, UADDL, SADDW, UADDW, SMLAL, UMLAL, SMULL, UMULL.
pub const fn three_different(single: bool, opcode: u32) -> bool {
    !single && matches!(opcode >> 2, 0b0000 | 0b0001 | 0b1000 | 0b1100)
}

/// One register. `upper` is bit 16.
pub const fn one_source(single: bool, unsigned: bool, size: u32, opcode: u32, upper: bool) -> bool {
    match (upper, opcode >> 2) {
        // SCVTF, UCVTF
        (true, 0b1101) => size < 2,
        // FCVTZS, FCVTZU
        (true, 0b1011) => size >= 2,
        _ if single => false,
        // REV64, REV32, REV16, UADDLP
        (false, 0b0000 | 0b0001) => true,
        (false, 0b0010) => unsigned,
        // CNT, NOT, RBIT
        (false, 0b0101) => true,
        // CMGT, CMGE, CMEQ, CMLE, CMLT with 0, NEG, ABS
        (false, 0b1000..=0b1011) => true,
        // FNEG, FABS
        (false, 0b1111) => true,
        // XTN
        (true, 0b0010) => !unsigned,
        _ => false,
    }
}

/// All lanes of one register: ADDV, UMAXV, UMINV and UADDLV, and ADDP and FADDP with only
/// two lanes.
pub const fn across(single: bool, unsigned: bool, size: u32, opcode: u32, upper: bool) -> bool {
    match (upper, opcode >> 2) {
        (true, 0b1011) => true,
        (false, 0b1101) => single && unsigned && size < 2,
        (false, 0b1010) | (true, 0b1010) => !single && unsigned,
        (false, 0b0011) => !single && unsigned && size == 0,
        _ => false,
    }
}

/// Everything in `vector::moves`: DUP, INS, SMOV, UMOV, EXT, ZIP, UZP and TRN, but TBL only
/// with one or two registers, and no TBX.
pub const fn moves(unsigned: bool, opcode: u32) -> bool {
    match opcode & 0b11 {
        _ if opcode & 0b100000 != 0 => false,
        0b00 => unsigned || opcode == 0 || opcode == 0b001000,
        _ => true,
    }
}

/// Shifts by a constant.
pub const fn shift(single: bool, unsigned: bool, opcode: u32) -> bool {
    match opcode >> 1 {
        // SSHR, USHR, SHL, SLI
        0b00000 | 0b01010 => true,
        _ if single => false,
        // SSRA, USRA, SSHLL, USHLL
        0b00010 | 0b10100 => true,
        // SRI
        0b01000 => unsigned,
        // SHRN
        0b10000 => !unsigned,
        _ => false,
    }
}

/// The second operand is one lane: FMUL, FMLA, FMLS, MUL, MLA.
pub const fn with_lane(single: bool, unsigned: bool, opcode: u32) -> bool {
    match (opcode >> 2, unsigned) {
        (0b1001 | 0b0001 | 0b0101, false) => true,
        (0b1000, false) | (0b0000, true) => !single,
        _ => false,
    }
}
