//! Buffers in several pieces, as `struct iovec` describes them.

use super::messages::Words;
use crate::abi::*;
use crate::file_system::{Input, Output, Place};
use crate::program::Address;
use crate::{Error, Result};

/// The most pieces that a call can have: Linux's UIO_MAXIOV.
pub const MAX_PIECES: u32 = 1024;

/// How far a call has come in its buffers. The list stays in the program's memory.
pub struct Pieces {
    /// What is left of the current piece.
    address: Address,
    left: u32,
    /// The description of the next one, and how large each is.
    next: Address,
    words: Words,
    /// All that is left, with the current piece.
    total: usize,
}

impl Pieces {
    pub fn one(address: Address, len: u32) -> Self {
        // A result must fit into 31 bits, so a call never does more than this.
        let len = len.min(MAX_TRANSFER);
        Self { address, left: len, next: Address::NULL, words: Words::Short, total: len as usize }
    }

    pub fn new(list: Address, count: u32, words: Words) -> Result<Self> {
        if count > MAX_PIECES {
            return Err(Error(EMSGSIZE));
        }
        let mut total = 0;
        for index in 0..count {
            let len = words.piece(list.add(index * words.piece_size()))?.1;
            total = (total + len as usize).min(MAX_TRANSFER as usize);
        }
        Ok(Self { address: Address::NULL, left: 0, next: list, words, total })
    }

    /// The part of the current piece that can be used, up to `most` bytes.
    fn current(&mut self, most: usize) -> Result<(Address, u32)> {
        while self.left == 0 && self.total > 0 {
            (self.address, self.left) = self.words.piece(self.next)?;
            self.next = self.next.add(self.words.piece_size());
        }
        Ok((self.address, (self.left as usize).min(most).min(self.total) as u32))
    }

    /// Where the next bytes are, and how many of them there are in one piece.
    fn here(&self) -> (u32, usize) {
        // The list was readable before.
        Self { ..*self }.current(usize::MAX).map_or((0, 0), |(address, len)| (address.0, len as usize))
    }

    fn pass(&mut self, len: u32) {
        self.address = self.address.add(len);
        self.left -= len;
        self.total -= len as usize;
    }

    fn skip(&mut self, mut len: usize) {
        while len > 0 {
            // The list was readable before.
            let Ok((_, count)) = self.current(len) else { return };
            if count == 0 {
                return;
            }
            self.pass(count);
            len -= count as usize;
        }
    }
}

impl Input for Pieces {
    fn left(&self) -> usize {
        self.total
    }

    fn read(&mut self, to: &mut [u8]) -> Result<()> {
        let mut done = 0;
        while done < to.len() {
            let (address, len) = self.current(to.len() - done)?;
            address.read_bytes(&mut to[done..done + len as usize])?;
            self.pass(len);
            done += len as usize;
        }
        Ok(())
    }

    fn place(&self) -> Place<&[u8]> {
        let (address, len) = self.here();
        Place::Elsewhere { address, len }
    }

    fn advance(&mut self, len: usize) {
        self.skip(len);
    }
}

impl Output for Pieces {
    fn room(&self) -> usize {
        self.total
    }

    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        let mut done = 0;
        while done < bytes.len() {
            let (address, len) = self.current(bytes.len() - done)?;
            address.write_bytes(&bytes[done..done + len as usize])?;
            self.pass(len);
            done += len as usize;
        }
        Ok(())
    }

    fn write_zeros(&mut self, mut len: usize) -> Result<()> {
        while len > 0 {
            let count = len.min(256);
            Output::write(self, &[0; 256][..count])?;
            len -= count;
        }
        Ok(())
    }

    fn place(&mut self) -> Place<&mut [u8]> {
        let (address, len) = self.here();
        Place::Elsewhere { address, len }
    }

    fn advance(&mut self, len: usize) {
        self.skip(len);
    }
}

/// Throws data away: `recv` with MSG_TRUNC on a TCP socket.
pub struct Nowhere(pub usize);

impl Output for Nowhere {
    fn room(&self) -> usize {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.0 -= bytes.len();
        Ok(())
    }

    fn write_zeros(&mut self, len: usize) -> Result<()> {
        self.0 -= len;
        Ok(())
    }

    fn place(&mut self) -> Place<&mut [u8]> {
        Place::Here(&mut [])
    }

    fn advance(&mut self, len: usize) {
        self.0 -= len;
    }
}

/// How much one call reads or writes at most, as on Linux.
pub const MAX_TRANSFER: u32 = 0x7fff_f000;
