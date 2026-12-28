//! The files that mappings came from: to recognize them, and to name them in
//! `/proc/self/maps`. A program can close a file and keep its mapping.

use crate::kernel::{self, FileId};
use crate::layout;
use crate::mappings::Mapping;

const COUNT: usize = 4096;
/// Longer paths are cut off.
pub const LONGEST_PATH: usize = 204;
/// `AT_FDCWD`.
pub const HERE: u64 = -100i64 as u64;

#[repr(C)]
pub struct File {
    pub id: FileId,
    path_length: u32,
    path: [u8; LONGEST_PATH],
}

const _: () = assert!(size_of::<File>() == 256);

impl File {
    pub fn path(&self) -> &[u8] {
        &self.path[..self.path_length as usize]
    }
}

/// File `n` is at index `n - 1`, so that 0 means none.
pub struct Files {
    /// A short hash of what each file has in it, or 0. This is what is searched.
    tags: [u32; COUNT],
}

fn entry(number: u16) -> *mut File {
    (layout::file_table() as usize as *mut File).wrapping_add(number as usize - 1)
}

/// The addresses of the table that are in use, if this many files were known.
pub fn table_length(count: usize) -> u32 {
    (count * size_of::<File>()) as u32
}

impl Files {
    pub const fn new() -> Self {
        Self { tags: [0; COUNT] }
    }

    /// How far the table was used.
    pub fn count(&self) -> usize {
        COUNT - self.tags.iter().rev().take_while(|&&tag| tag == 0).count()
    }

    pub fn get(&self, number: u16) -> Option<&File> {
        (number != 0).then(|| unsafe { &*entry(number) })
    }

    /// The number of an open file. Returns 0 if there are too many.
    pub fn remember(&mut self, id: FileId, fd: i32, mappings: &[Mapping]) -> u16 {
        self.find_or_add(id, mappings, |path| kernel::file_path(fd, path).unwrap_or(0))
    }

    /// The number of a block of shared memory from `shmget`. In Linux, it is a file with this
    /// name too, which nobody can open.
    pub fn remember_block(&mut self, block: u64, key: u32, mappings: &[Mapping]) -> u16 {
        let device = 1;
        // No file was changed at this time.
        let contents = [device, block, u64::MAX, 0];
        self.find_or_add(FileId { contents, device, node: block }, mappings, |path| {
            let mut name = *b"/SYSV00000000 (deleted)";
            for (index, digit) in name[5..13].iter_mut().enumerate() {
                *digit = b"0123456789abcdef"[(key >> (28 - 4 * index) & 15) as usize];
            }
            path[..name.len()].copy_from_slice(&name);
            name.len()
        })
    }

    /// `write_path` writes the path of a new file, and returns its length.
    fn find_or_add(
        &mut self,
        id: FileId,
        mappings: &[Mapping],
        write_path: impl FnOnce(&mut [u8]) -> usize,
    ) -> u16 {
        let tag = hash(&id.contents) as u32 | 1;
        for (index, _) in self.tags.iter().enumerate().filter(|(_, other)| **other == tag) {
            let number = index as u16 + 1;
            if unsafe { (*entry(number)).id } == id {
                return number;
            }
        }
        let free = self.tags.iter().position(|&tag| tag == 0);
        let Some(index) = free.or_else(|| self.forget_unused(mappings)) else { return 0 };
        self.tags[index] = tag;
        let number = index as u16 + 1;
        let file = unsafe { &mut *entry(number) };
        file.id = id;
        file.path_length = 0;
        file.path_length = write_path(&mut file.path) as u32;
        number
    }

    /// Makes room, and returns the first free index.
    fn forget_unused(&mut self, mappings: &[Mapping]) -> Option<usize> {
        let mut is_used = [0u64; COUNT / 64];
        for mapping in mappings.iter().filter(|mapping| mapping.file != 0) {
            let index = mapping.file as usize - 1;
            is_used[index / 64] |= 1 << (index % 64);
        }
        for (index, tag) in self.tags.iter_mut().enumerate() {
            if is_used[index / 64] >> (index % 64) & 1 == 0 {
                *tag = 0;
            }
        }
        self.tags.iter().position(|&tag| tag == 0)
    }
}

/// Writes a number in decimal. Returns how many digits it has.
pub fn write_number(to: &mut [u8], number: u32) -> usize {
    let digits = number.checked_ilog10().unwrap_or(0) as usize + 1;
    let mut left = number;
    for digit in to[..digits].iter_mut().rev() {
        *digit = b'0' + (left % 10) as u8;
        left /= 10;
    }
    digits
}

/// SipHash-2-4 with a fixed key. It names the code of a file for the function tables, and
/// chooses a place for it, so it has to be the same in every process of a container. It is
/// no protection: who knows the key can find two files with the same hash. That is why
/// translated code is never shared between containers.
pub fn hash(words: &[u64]) -> u64 {
    let mut v = [
        0x736f_6d65_7073_6575u64,
        0x646f_7261_6e64_6f6d,
        0x6c79_6765_6e65_7261,
        0x7465_6462_7974_6573,
    ];
    let round = |v: &mut [u64; 4]| {
        v[0] = v[0].wrapping_add(v[1]);
        v[1] = v[1].rotate_left(13) ^ v[0];
        v[0] = v[0].rotate_left(32);
        v[2] = v[2].wrapping_add(v[3]);
        v[3] = v[3].rotate_left(16) ^ v[2];
        v[0] = v[0].wrapping_add(v[3]);
        v[3] = v[3].rotate_left(21) ^ v[0];
        v[2] = v[2].wrapping_add(v[1]);
        v[1] = v[1].rotate_left(17) ^ v[2];
        v[2] = v[2].rotate_left(32);
    };
    let end = (words.len() as u64 * 8) << 56;
    for &word in words.iter().chain([&end]) {
        v[3] ^= word;
        round(&mut v);
        round(&mut v);
        v[0] ^= word;
    }
    v[2] ^= 0xFF;
    for _ in 0..4 {
        round(&mut v);
    }
    v[0] ^ v[1] ^ v[2] ^ v[3]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_like_siphash() {
        // From the reference implementation, for the key 0 and no input.
        assert_eq!(hash(&[]), 0x1e92_4b9d_7377_00d7);
    }

    #[test]
    fn writes_numbers() {
        let mut buffer = [b'-'; 12];
        for (number, text) in [(0, "0"), (7, "7"), (10, "10"), (4_294_967_295, "4294967295")] {
            let digits = write_number(&mut buffer, number);
            assert_eq!(&buffer[..digits], text.as_bytes());
        }
    }
}
