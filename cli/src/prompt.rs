//! Questions to the user.

use crate::output;
use crate::sys::{self, INPUT, RawMode};

/// Everything but `y` means no.
pub fn confirm(question: &str) -> bool {
    output::show(&format!("{question} [y/N] "));
    read_line().is_some_and(|answer| answer.trim().eq_ignore_ascii_case("y"))
}

/// One line from the standard input, without its end. Nothing if the input has ended.
///
/// It reads one byte at a time, because what follows belongs to somebody else.
pub fn read_line() -> Option<String> {
    let mut text = Vec::new();
    loop {
        match sys::read(INPUT, 1).unwrap_or_default().first() {
            None if text.is_empty() => return None,
            None | Some(b'\n') => break,
            Some(byte) => text.push(*byte),
        }
    }
    if text.last() == Some(&b'\r') {
        text.pop();
    }
    Some(String::from_utf8_lossy(&text).into_owned())
}

/// Asks for a secret, which the terminal does not show.
pub fn password(question: &str) -> Option<String> {
    let hidden = RawMode::hidden(INPUT);
    output::show(question);
    let answer = read_line();
    drop(hidden);
    output::line("");
    answer
}
