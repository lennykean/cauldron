//! Tar archives, as Docker reads and writes them.
//!
//! [`Scanner`] takes an archive in pieces of any size, and [`Header`] writes what comes before each
//! file. Neither of them holds on to the files' data.

#![no_std]

extern crate alloc;

mod read;
mod write;

pub use read::{Entry, Scanner, Sink};
pub use write::{END, Header, padding};

use alloc::string::String;
use core::fmt;

const BLOCK: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    File,
    HardLink,
    Symlink,
    Directory,
    CharDevice,
    BlockDevice,
    Pipe,
}

/// Why an archive cannot be read.
#[derive(Debug)]
pub enum Error {
    /// It is damaged, or it is no tar archive.
    Invalid(String),
    /// It uses something that nobody has needed so far.
    Unsupported(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Error::Invalid(why) => f.write_str(why),
            Error::Unsupported(what) => write!(f, "{what} is not supported"),
        }
    }
}
