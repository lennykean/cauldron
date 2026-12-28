//! Random numbers, with more of those that find mistakes.

pub struct Random(u64);

impl Random {
    pub fn new(seed: u64) -> Self {
        Random(seed)
    }

    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    pub fn below(&mut self, limit: u64) -> u64 {
        ((self.next() as u128 * limit as u128) >> 64) as u64
    }

    pub fn one_in(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }

    /// A value for a register of up to 64 bits.
    pub fn value(&mut self) -> u64 {
        let r = self.next();
        let n = r >> 58;
        match r & 31 {
            0 | 1 => 0,
            2 => 1,
            3 | 4 => u64::MAX,
            5 => 1 << 63,
            6 => i64::MAX as u64,
            7 => 1 << 31,
            8 => i32::MAX as u64,
            9 => u32::MAX as u64,
            10 => i32::MIN as u64,
            11..=13 => (r >> 8) as i8 as u64,
            14 => 1 << n,
            15 => (1 << n) - 1,
            16 => !(1 << n),
            17 => u64::MAX << n,
            18 | 19 => (r >> 16) as u32 as u64,
            20 => (r >> 16) as i32 as u64,
            // The halves of two such numbers: the upper one must not matter for 32 bits.
            21 | 22 => (self.value() << 32) | self.value() as u32 as u64,
            // Every size has a part with a special value.
            23 => {
                let part = [0, 0x7F, 0x80, 0xFF, 0x7FFF, 0x8000, 0xFFFF][((r >> 8) % 7) as usize];
                self.next() & !0xFFFF | part
            }
            _ => self.next(),
        }
    }

    /// A value for a vector register: lanes of any size, as integers or as floats.
    pub fn vector(&mut self) -> u128 {
        let r = self.next();
        let lane = 8u32 << (r & 3);
        match r >> 8 & 7 {
            0 => (self.next() as u128) << 64 | self.next() as u128,
            // All lanes are the same.
            1 => {
                let value = self.lane(lane, r >> 16 & 1 != 0);
                (0..128 / lane).fold(0, |all, _| all << lane | value)
            }
            _ => (0..128 / lane).fold(0, |all, _| all << lane | self.lane(lane, r >> 16 & 1 != 0)),
        }
    }

    /// A vector of floats with 32 or 64 bits.
    pub fn floats(&mut self, lane: u32) -> u128 {
        (0..128 / lane).fold(0, |all, _| all << lane | self.float(lane) as u128)
    }

    /// Text with few different letters, and often an end.
    pub fn text(&mut self) -> u128 {
        let r = self.next();
        let is_wide = r & 1 != 0;
        let letters = 2 + (r >> 8 & 3);
        let count = if is_wide { 8 } else { 16 };
        let mut all = 0;
        for _ in 0..count {
            let letter = match self.next() & 15 {
                0 => 0,
                1 => self.next() as u16 as u128,
                n => 0x41 + (n as u128 % letters as u128),
            };
            all = if is_wide { all << 16 | letter } else { all << 8 | letter & 0xFF };
        }
        all
    }

    /// One lane of a vector.
    pub fn lane(&mut self, size: u32, is_float: bool) -> u128 {
        let mask = u128::MAX >> (128 - size);
        let value = if is_float && size > 16 { self.float(size) } else { self.integer(size) };
        value as u128 & mask
    }

    fn integer(&mut self, size: u32) -> u64 {
        let r = self.next();
        match r & 15 {
            0 => 0,
            1 => 1,
            2 => u64::MAX,
            3 => 1 << (size - 1),
            4 => (1 << (size - 1)) - 1,
            5 | 6 => (r >> 8) as i8 as u64,
            7 => 1 << (r >> 32) % size as u64,
            _ => r >> 4 | r << 60,
        }
    }

    /// A float in the lower `size` bits.
    pub fn float(&mut self, size: u32) -> u64 {
        // How many bits the fraction has.
        let fraction = if size == 32 { 23 } else { 52 };
        let exponent_ones = (1u64 << (size - 1 - fraction)) - 1;
        let bias = exponent_ones >> 1;
        let infinity = exponent_ones << fraction;
        let r = self.next();
        let sign = (r >> 63) << (size - 1);
        let noise = self.next() & ((1 << fraction) - 1);
        let small = noise & 7;
        let number = match r & 31 {
            0 | 1 => 0,
            2 => small + 1,           // tiny
            3 => noise,               // denormal
            4 => (1 << fraction) - 1, // the largest denormal
            5 => 1 << fraction,       // the smallest normal number
            6 => infinity - 1,        // the largest number
            7 => infinity,
            8 => ((bias >> 1) << fraction).wrapping_add(noise), // its square is tiny
            9 => infinity | 1 << (fraction - 1),                // the default NaN, or with a sign
            10 => infinity | 1 << (fraction - 1) | noise,
            11 => infinity | (noise & !(1 << (fraction - 1))).max(1), // signals
            12 | 13 => bias << fraction,                              // 1.0
            14 => (bias << fraction) + small,
            15 => (bias << fraction) - 1 - small,
            16 => (bias - 1) << fraction,                 // 0.5
            17 => bias << fraction | 1 << (fraction - 1), // 1.5
            // Around the limits of integers, and halves of small integers.
            18 | 19 => {
                let power =
                    [7, 8, 15, 16, 23, 24, 31, 32, 52, 53, 63, 64][((r >> 8) % 12) as usize];
                let number = (bias + power) << fraction;
                number.min(infinity).wrapping_add(small).wrapping_sub(3)
            }
            20..=22 => {
                let power = (r >> 8) % 12;
                (bias + power) << fraction | (noise >> (fraction - 4) << (fraction - 4))
            }
            // Numbers of similar size, so that additions are interesting.
            23..=26 => (bias + (r >> 8) % 8).wrapping_sub(4) << fraction | noise,
            _ => self.next() & (u64::MAX >> (65 - size)),
        };
        number | sign
    }

    /// A float with 80 bits. Sometimes one of those that only software can make.
    pub fn extended(&mut self) -> u128 {
        const ONE: u64 = 1 << 63;
        let r = self.next();
        let sign = (r >> 63) << 15;
        let noise = self.next();
        let small = noise & 7;
        let (exponent, significand) = match r & 31 {
            0 | 1 => (0, 0),
            2 => (0, small + 1),
            3 => (0, noise & !ONE),
            4 => (0, noise | ONE), // not quite denormal
            5 => (1, ONE),
            6 => (0x7FFE, u64::MAX),
            7 | 8 => (0x7FFF, ONE), // infinity
            9 => (0x7FFF, ONE | 1 << 62),
            10 => (0x7FFF, noise | ONE | 1 << 62),
            11 => (0x7FFF, (noise | ONE) & !(1 << 62) | 1),
            12 => (r >> 8 & 0x7FFF, noise), // often without the first bit
            13 | 14 => (0x3FFF, ONE),
            15 => (0x3FFF, ONE + small),
            16 => (0x3FFE, u64::MAX - small),
            17 => (0x3FFE, ONE),
            18 | 19 => {
                let power = [15, 16, 31, 32, 52, 53, 62, 63, 64][((r >> 8) % 9) as usize];
                if small < 4 {
                    (0x3FFF + power, ONE + small)
                } else {
                    (0x3FFE + power, small.wrapping_sub(8))
                }
            }
            20..=22 => (0x3FFF + (r >> 8) % 12, ONE | noise >> 59 << 59),
            23..=27 => (0x3FFB + (r >> 8) % 8, ONE | noise),
            // The exponents of smaller formats.
            28 => ([0x3F81, 0x3C01, 0x407E, 0x43FE][((r >> 8) % 4) as usize], ONE | noise),
            _ => (r >> 8 & 0x7FFF, ONE | noise),
        };
        ((sign | exponent) as u128) << 64 | significand as u128
    }
}
