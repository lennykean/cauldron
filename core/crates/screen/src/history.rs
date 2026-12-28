//! The lines that have left the main screen at the top, as text.

use std::collections::VecDeque;

/// What a line needs apart from its text, in bytes.
const LINE: usize = 32;

pub struct History {
    lines: VecDeque<Line>,
    /// In bytes, as `limit`.
    size: usize,
    limit: usize,
}

struct Line {
    /// It begins and ends without colors, so any number of lines before it can go.
    text: Box<str>,
    /// The next line is a part of this one, which was too long for the terminal.
    goes_on: bool,
}

impl History {
    pub fn new(limit: usize) -> Self {
        History { lines: VecDeque::new(), size: 0, limit }
    }

    pub fn push(&mut self, text: String, goes_on: bool) {
        self.size += text.len() + LINE;
        self.lines.push_back(Line { text: text.into(), goes_on });
        while self.size > self.limit
            && let Some(line) = self.lines.pop_front()
        {
            self.size -= line.text.len() + LINE;
        }
    }

    pub fn clear(&mut self) {
        self.lines.clear();
        self.size = 0;
    }

    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }

    /// Whether the last line is not at its end yet.
    pub fn goes_on(&self) -> bool {
        self.lines.back().is_some_and(|line| line.goes_on)
    }

    pub fn write(&self, text: &mut String) {
        text.reserve(self.size);
        for line in &self.lines {
            *text += &line.text;
            if !line.goes_on {
                *text += "\r\n";
            }
        }
    }
}
