//! Colours and notes, for people who look at a terminal.

use crate::output;
use crate::sys;
use std::os::fd::RawFd;

pub const BOLD: &str = "\x1b[1m";
pub const FAINT: &str = "\x1b[2m";
pub const ITALIC: &str = "\x1b[3m";
pub const UNDERLINE: &str = "\x1b[4m";
pub const BLACK: &str = "\x1b[30m";
pub const RED: &str = "\x1b[31m";
pub const GREEN: &str = "\x1b[32m";
pub const YELLOW: &str = "\x1b[33m";
pub const BLUE: &str = "\x1b[34m";
pub const DEFAULT: &str = "\x1b[39m";
pub const LIGHT_YELLOW: &str = "\x1b[93m";
pub const LIGHT_CYAN: &str = "\x1b[96m";
pub const ON_LIGHT_YELLOW: &str = "\x1b[103m";
pub const ON_LIGHT_CYAN: &str = "\x1b[106m";
pub const END: &str = "\x1b[0m";

/// Users can turn colours off for all programs with `NO_COLOR`.
pub fn is_unwanted() -> bool {
    std::env::var("NO_COLOR").is_ok_and(|value| !value.is_empty())
}

/// Whether there are colours, for one of the standard files.
#[derive(Clone, Copy)]
pub struct Style {
    file: RawFd,
    on: bool,
}

impl Style {
    pub fn of(file: RawFd) -> Style {
        Style { file, on: sys::is_terminal(file) && !is_unwanted() }
    }

    pub fn is_on(self) -> bool {
        self.on
    }

    pub fn paint(self, codes: &[&str], text: &str) -> String {
        if self.on { format!("{}{text}{END}", codes.concat()) } else { text.into() }
    }

    /// Something that is good to know.
    pub fn info(self, text: &str) {
        self.message(&self.info_header(), text);
    }

    pub fn info_header(self) -> String {
        self.header("i", "Info", LIGHT_CYAN, ON_LIGHT_CYAN)
    }

    pub fn warning(self, text: &str) {
        self.message(&self.header("w", "Warn", LIGHT_YELLOW, ON_LIGHT_YELLOW), text);
    }

    fn header(self, letter: &str, word: &str, color: &str, background: &str) -> String {
        if !self.on {
            return format!(" {word} -> ");
        }
        let letter = self.paint(&[background], &self.paint(&[BLACK], letter));
        self.paint(&[BOLD], &format!("{letter} {}", self.paint(&[color], &format!("{word} → "))))
    }

    /// All lines begin under the first word of the text.
    fn message(self, header: &str, text: &str) {
        let mut out = format!("\n{header}");
        for (index, line) in text.split('\n').enumerate() {
            if index > 0 {
                out += &" ".repeat(9);
            }
            out += &self.paint(&[ITALIC], line);
            out.push('\n');
        }
        output::write(self.file, out.as_bytes());
    }
}
