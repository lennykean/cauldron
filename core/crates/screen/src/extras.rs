//! Some cells have more in them than one character: letters with accents, and the marks of a shell.
//! `avt` has no room for that. So it gets another character for all of it, one that nobody uses, and
//! this knows what that stands for.

use std::collections::{HashMap, HashSet};
use unicode_width::UnicodeWidthChar;

/// A space that a program has written, if one can see it: underlined, or in other colors. Those that
/// `avt` puts where something was erased have the same look, but there, only the background counts.
pub const SPACE: char = '\u{10f000}';

/// Unicode has these for private use. They are one column wide.
const NARROW: u32 = 0x10e000;
/// These have no meaning yet, but it is clear that they will be two columns wide.
const WIDE: u32 = 0x3e000;
/// How many of each there can be at once.
const MOST: u32 = 4096;

#[derive(Default)]
pub struct Extras {
    texts: HashMap<char, String>,
    names: HashMap<String, char>,
}

impl Extras {
    /// The character for this text. `base` is the one in it that has a width. If there are too
    /// many, `used` says which ones are still on the screen.
    pub fn stand_in(&mut self, text: String, base: char, used: impl Iterator<Item = char>) -> char {
        if let Some(known) = self.names.get(&text) {
            return *known;
        }
        let first = if base.width() == Some(2) { WIDE } else { NARROW };
        if self.texts.len() >= MOST as usize {
            let used: HashSet<char> = used.collect();
            self.texts.retain(|char, _| used.contains(char));
            self.names.retain(|_, char| used.contains(char));
        }
        let free = (first..first + MOST)
            .filter_map(char::from_u32)
            .find(|char| !self.texts.contains_key(char));
        // The screen is full of them. Then only the letter is there.
        let Some(char) = free else { return base };
        self.texts.insert(char, text.clone());
        self.names.insert(text, char);
        char
    }

    pub fn text(&self, char: char) -> Option<&str> {
        if char == SPACE { Some(" ") } else { self.texts.get(&char).map(String::as_str) }
    }
}

/// Whether it can stand for something else. Then programs must not write it themselves.
pub fn is_stand_in(char: char) -> bool {
    let is_after = |first| (first..first + MOST).contains(&u32::from(char));
    char == SPACE || is_after(NARROW) || is_after(WIDE)
}
