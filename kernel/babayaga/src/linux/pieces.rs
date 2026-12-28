//! Buffers in several pieces, as Linux's `struct iovec` describes them. For `readv`,
//! `sendmsg` and others.

use crate::abi::{EINVAL, ENOMEM};
use crate::program::{Address, Piece};
use crate::{Error, Result};
use alloc::vec::Vec;
use core::ops::Deref;

/// The most pieces that a list can have.
const MAX_PIECES: u64 = 1024;
/// The most bytes that one call moves.
const MAX_BYTES: u32 = 0x7fff_f000;
/// Lists up to this length need no memory from the heap.
const FEW: usize = 8;

/// A list of pieces from the program's memory, already checked.
pub struct PieceList {
    few: [Piece; FEW],
    many: Vec<Piece>,
    count: usize,
}

impl PieceList {
    /// Reads a list. Everything after the first 2 GB is left out, as on Linux.
    pub fn read(from: Address, count: u64) -> Result<Self> {
        if count > MAX_PIECES {
            return Err(Error(EINVAL));
        }
        let count = count as usize;
        let nothing = Piece { address: Address::NULL, len: 0 };
        let mut list = Self { few: [nothing; FEW], many: Vec::new(), count };
        if count > FEW {
            list.many.try_reserve_exact(count).map_err(|_| Error(ENOMEM))?;
            list.many.resize(count, nothing);
        }
        let pieces = if count > FEW { &mut list.many[..] } else { &mut list.few[..count] };
        let mut room = MAX_BYTES;
        for (index, pieces) in pieces.chunks_mut(FEW).enumerate() {
            let mut raw = [[0u64; 2]; FEW];
            let size = size_of::<[u64; 2]>() * pieces.len();
            let from = from.add((index * size_of_val(&raw)) as u32);
            unsafe { from.read_to(raw.as_mut_ptr().cast(), size as u32)? };
            for (piece, [address, len]) in pieces.iter_mut().zip(raw) {
                if len as i64 > i64::MAX || (len as i64) < 0 {
                    return Err(Error(EINVAL));
                }
                if len == 0 {
                    continue; // Then the address does not matter.
                }
                let len = len.min(room as u64) as u32;
                room -= len;
                *piece = Piece { address: Address::of(address)?, len };
            }
        }
        Ok(list)
    }
}

impl Deref for PieceList {
    type Target = [Piece];

    fn deref(&self) -> &[Piece] {
        if self.many.is_empty() { &self.few[..self.count] } else { &self.many }
    }
}
