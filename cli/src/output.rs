//! What the user sees. Everything is written at once and without buffers, so that the order of
//! messages, output and answers from containers is right.

use crate::failure::{Failure, Result};
use crate::sys::{self, ERRORS, OUTPUT};
use std::fmt::Display;
use std::io;
use std::os::fd::RawFd;

/// Prints as it is.
pub fn show(text: &str) {
    write(OUTPUT, text.as_bytes());
}

/// Prints one line.
pub fn line(text: impl Display) {
    show(&format!("{text}\n"));
}

/// Prints one line as a message, not as a result.
pub fn note(text: impl Display) {
    write(ERRORS, format!("{text}\n").as_bytes());
}

/// If the reader is gone, as in `cauldron logs web | head`, the program ends like others do.
/// Nobody can be told about other problems.
pub fn write(file: RawFd, data: &[u8]) {
    if try_write(file, data).is_err() {
        sys::end_with_broken_pipe();
    }
}

/// For programs that take signals as news: then the missing reader is an error like others.
pub fn try_write(file: RawFd, data: &[u8]) -> Result {
    match sys::write_all(file, data) {
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
            let name = if file == ERRORS { "stderr" } else { "stdout" };
            Err(Failure::new(format!("write /dev/{name}: broken pipe")))
        }
        _ => Ok(()),
    }
}
