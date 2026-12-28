//! Finds the control sequences in the output of a program.

use std::borrow::Cow;
use std::mem;

/// How much of an unfinished sequence is kept, in bytes. There are longer ones: a picture, or what a
/// program copies to the clipboard. Nothing in them matters here.
const LONGEST: usize = 64 << 10;

/// What comes next in the output.
#[derive(Debug, PartialEq)]
pub enum Piece<'a> {
    Text(&'a str),
    /// From ESC to its end.
    Sequence(Cow<'a, str>),
}

#[derive(Default)]
pub struct Scanner {
    state: State,
    /// The beginning of a sequence, if its end has not arrived yet.
    held: String,
    /// It is longer than what is held.
    is_too_long: bool,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum State {
    #[default]
    Text,
    /// After ESC.
    Escape,
    /// After ESC and one of a few characters that say what the next one means: `ESC ( 0`.
    Selected,
    /// `ESC [`, where a letter is the end.
    Control,
    /// `ESC ]`, which ends with BEL or `ESC \`.
    Command,
    /// `ESC P`, `ESC X`, `ESC ^` and `ESC _`, which end with `ESC \`.
    Data,
    /// After an ESC in one of the last two.
    Closing,
}

enum Step {
    To(State),
    /// The sequence is complete with this byte.
    Ends,
    /// It has broken off, and means nothing. So many of the last bytes belong to what comes next.
    BreaksOff(usize),
}

impl State {
    fn step(self, byte: u8) -> Step {
        use State::*;
        use Step::*;
        match (self, byte) {
            (_, 0x18 | 0x1a) => BreaksOff(0),
            (Command | Data, 0x1b) => To(Closing),
            (Closing, b'\\') => Ends,
            (Closing, _) => BreaksOff(2),
            (_, 0x1b) => BreaksOff(1),
            (Escape, b'[') => To(Control),
            (Escape, b']') => To(Command),
            (Escape, b'P' | b'X' | b'^' | b'_') => To(Data),
            (Escape | Selected, b' '..=b'/') => To(Selected),
            (Escape | Selected, b'0'..=b'~') | (Control, b'@'..=b'~') | (Command, 0x07) => Ends,
            _ => To(self),
        }
    }
}

impl Scanner {
    /// Returns the next piece, and what comes after it. There is none if a sequence is not complete.
    pub fn next<'a>(&mut self, text: &'a str) -> (Option<Piece<'a>>, &'a str) {
        let mut begin = 0;
        if self.state == State::Text {
            match text.find('\x1b') {
                None => return (Some(Piece::Text(text)), ""),
                Some(0) => {
                    self.state = State::Escape;
                    begin = 1;
                }
                Some(at) => return (Some(Piece::Text(&text[..at])), &text[at..]),
            }
        }
        for (at, byte) in text.bytes().enumerate().skip(begin) {
            match self.state.step(byte) {
                Step::To(state) => self.state = state,
                Step::Ends => {
                    self.state = State::Text;
                    return (self.sequence(&text[..=at]), &text[at + 1..]);
                }
                Step::BreaksOff(count) => {
                    self.held.clear();
                    self.is_too_long = false;
                    if count == 2 && at == 0 {
                        // The ESC was the last byte of the text before this one.
                        self.state = State::Escape;
                        self.held.push('\x1b');
                        return (None, text);
                    }
                    self.state = State::Text;
                    return (None, &text[at + 1 - count..]);
                }
            }
        }
        self.hold(text);
        (None, "")
    }

    fn hold(&mut self, text: &str) {
        self.is_too_long |= self.held.len() + text.len() > LONGEST;
        if !self.is_too_long {
            self.held += text;
        } else if self.held.is_empty() {
            // What kind it is.
            self.held = text.chars().take(2).collect();
        }
    }

    fn sequence<'a>(&mut self, end: &'a str) -> Option<Piece<'a>> {
        let begin = mem::take(&mut self.held);
        if mem::take(&mut self.is_too_long) {
            return None;
        }
        Some(Piece::Sequence(if begin.is_empty() { end.into() } else { (begin + end).into() }))
    }

    /// The beginning of a sequence that has not ended, for a terminal that gets the rest.
    pub fn write_unfinished(&self, text: &mut String) {
        if !self.is_too_long {
            *text += &self.held;
            return;
        }
        // The rest goes into a sequence of the same kind that no terminal knows.
        *text += if self.held.starts_with("\x1b]") { "\x1b]99999;" } else { "\x1b_" };
        if self.state == State::Closing {
            text.push('\x1b');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// All pieces of a text that arrives in parts, with sequences in brackets.
    fn pieces(parts: &[&str]) -> Vec<String> {
        let mut scanner = Scanner::default();
        let mut pieces = Vec::new();
        for part in parts {
            let mut rest = *part;
            while !rest.is_empty() {
                let (piece, after) = scanner.next(rest);
                rest = after;
                pieces.extend(piece.map(|piece| match piece {
                    Piece::Text(text) => text.to_owned(),
                    Piece::Sequence(text) => format!("<{}>", text.replace('\x1b', "^")),
                }));
            }
        }
        let mut unfinished = String::new();
        scanner.write_unfinished(&mut unfinished);
        if !unfinished.is_empty() {
            pieces.push(format!("{}…", unfinished.replace('\x1b', "^")));
        }
        pieces
    }

    #[test]
    fn finds_sequences() {
        assert_eq!(pieces(&["a\x1b[1;31mb\x1b(0c"]), ["a", "<^[1;31m>", "b", "<^(0>", "c"]);
        assert_eq!(pieces(&["\x1b]0;an [odd] title\x07x"]), ["<^]0;an [odd] title\x07>", "x"]);
        assert_eq!(pieces(&["\x1b]7;é\x1b\\x"]), ["<^]7;é^\\>", "x"]);
        assert_eq!(pieces(&["\x1bPq\x07\x1b\\x"]), ["<^Pq\x07^\\>", "x"], "BEL is data here");
        assert_eq!(pieces(&["\x1b7\x1b8"]), ["<^7>", "<^8>"]);
    }

    #[test]
    fn a_sequence_can_arrive_in_parts() {
        assert_eq!(pieces(&["a\x1b", "[3", "1mb"]), ["a", "<^[31m>", "b"]);
        assert_eq!(pieces(&["\x1b]0;a", "b\x1b", "\\c"]), ["<^]0;ab^\\>", "c"]);
        assert_eq!(pieces(&["a\x1b[3"]), ["a", "^[3…"]);
    }

    #[test]
    fn a_sequence_can_break_off() {
        assert_eq!(pieces(&["\x1b[31\x1b[32mb"]), ["<^[32m>", "b"]);
        assert_eq!(pieces(&["\x1b]0;a\x1b[1mb"]), ["<^[1m>", "b"]);
        assert_eq!(pieces(&["\x1b]0;a\x1b", "[1mb"]), ["<^[1m>", "b"]);
        assert_eq!(pieces(&["\x1b[31\x18b"]), ["b"]);
    }

    #[test]
    fn very_long_ones_are_not_kept() {
        let long = "x".repeat(LONGEST);
        assert_eq!(pieces(&["\x1b]52;c;", &long, "\x07b"]), ["b"]);
        assert_eq!(pieces(&["\x1b]52;c;", &long]), ["^]99999;…"]);
        assert_eq!(pieces(&[&format!("\x1bP{long}"), "\x1b"]), ["^_^…"]);
        assert_eq!(pieces(&["\x1b]52;c;", &long, "\x1b", "[1m"]), ["<^[1m>"]);
    }
}
