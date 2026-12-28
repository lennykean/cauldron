//! Lines on a terminal that stay where they are while they change.

use crate::go::table::{char_width, width};
use crate::style::END;

/// Escape codes before the text. None means that the text stays as it is.
pub type Color = &'static [&'static str];

/// What is on the screen, line by line. The cursor is below it.
#[derive(Default)]
pub struct Canvas {
    painted: Vec<String>,
    columns: usize,
}

impl Canvas {
    /// From now on, everything is below what is on the screen.
    pub fn leave(&mut self) {
        *self = Canvas::default();
    }

    /// Takes the lines off the screen again, so that something else can come before them.
    pub fn erase(&mut self) -> String {
        let count = self.painted.len();
        self.leave();
        if count == 0 { String::new() } else { format!("\x1b[{count}A\x1b[0G\x1b[J") }
    }

    /// What to write so that the screen shows these lines. Nothing if it shows them already.
    pub fn paint(&mut self, lines: Vec<String>, columns: usize) -> String {
        if columns < self.columns {
            // The terminal has broken the long lines, so nobody knows where they are.
            self.leave();
        }
        let is_new = columns != self.columns;
        if !is_new && lines == self.painted {
            return String::new();
        }
        const HIDE_CURSOR: &str = "\x1b[?25l";
        const SHOW_CURSOR: &str = "\x1b[?25h";
        const FIRST_COLUMN: &str = "\x1b[0G";
        const CLEAR_LINE: &str = "\x1b[2K";
        let mut out = String::from(HIDE_CURSOR);
        if !self.painted.is_empty() {
            out += &format!("\x1b[{}A", self.painted.len());
        }
        out += FIRST_COLUMN;
        for (index, line) in lines.iter().enumerate() {
            if is_new || self.painted.get(index) != Some(line) {
                out += CLEAR_LINE;
                out += line;
            }
            out.push('\n');
        }
        let too_many = self.painted.len().saturating_sub(lines.len());
        if too_many > 0 {
            out += &format!("{CLEAR_LINE}\n").repeat(too_many);
            out += &format!("\x1b[{too_many}A");
        }
        out += SHOW_CURSOR;
        self.painted = lines;
        self.columns = columns;
        out
    }
}

/// A line that never gets longer than the terminal is wide.
pub struct Line {
    out: String,
    pub used: usize,
    columns: usize,
    has_colors: bool,
}

impl Line {
    pub fn new(columns: usize, has_colors: bool) -> Line {
        Line { out: String::new(), used: 0, columns, has_colors }
    }

    pub fn add(&mut self, text: &str, color: Color) {
        let text = cut(text, self.columns - self.used);
        if text.is_empty() {
            return;
        }
        self.used += width(text);
        if color.is_empty() || !self.has_colors {
            self.out += text;
        } else {
            self.out += &format!("{}{text}{END}", color.concat());
        }
    }

    /// Adds spaces up to this column.
    pub fn fill(&mut self, column: usize) {
        self.add(&" ".repeat(column.saturating_sub(self.used)), &[]);
    }

    pub fn end(self) -> String {
        self.out
    }
}

/// As much of a text as fits.
pub fn cut(text: &str, columns: usize) -> &str {
    let mut used = 0;
    for (at, char) in text.char_indices() {
        used += char_width(char);
        if used > columns {
            return &text[..at];
        }
    }
    text
}

pub fn shortened(text: &str, columns: usize) -> String {
    if width(text) <= columns {
        return text.into();
    }
    if columns <= 3 {
        return cut(text, columns).into();
    }
    cut(text, columns - 3).to_owned() + "..."
}
