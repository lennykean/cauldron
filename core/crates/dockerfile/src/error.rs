//! What is wrong with a Dockerfile, and where.

use std::fmt;

/// Lines of the Dockerfile, which count from 1.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Lines {
    pub first: usize,
    pub last: usize,
}

impl Lines {
    pub fn one(line: usize) -> Self {
        Lines { first: line, last: line }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error {
    pub message: String,
    /// Missing if it is about the whole build, for example its target.
    pub lines: Option<Lines>,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Error { message: message.into(), lines: None }
    }

    pub fn at(message: impl Into<String>, lines: Lines) -> Self {
        Error { message: message.into(), lines: Some(lines) }
    }

    /// An error that already knows its place keeps it.
    pub fn or_at(mut self, lines: Lines) -> Self {
        self.lines.get_or_insert(lines);
        self
    }

    /// The lines around the place, with their numbers, as `docker build` shows them. Empty if the
    /// error has no place.
    pub fn excerpt(&self, file: &str, dockerfile: &str) -> String {
        let lines: Vec<&str> = dockerfile.split('\n').collect();
        let Some(place) = self.lines.filter(|place| (1..=lines.len()).contains(&place.first))
        else {
            return String::new();
        };
        let mut first = place.first;
        let mut last = place.last.clamp(first, lines.len());
        for _ in 0..if first == last { 2 } else { 1 } {
            first = first.saturating_sub(1).max(1);
            last = (last + 1).min(lines.len());
        }
        let mut text = format!("{file}:{}\n--------------------\n", place.first);
        for number in first..=last {
            let mark = if (place.first..=place.last).contains(&number) { ">>>" } else { "   " };
            let line = lines[number - 1].trim_end_matches('\r');
            text.push_str(&format!(" {number:3} | {mark} {line}\n"));
        }
        text + "--------------------\n"
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Error::new(message)
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Error::new(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_the_lines_around_an_error() {
        let file = "FROM alpine\n\nFOO bar\n";
        let excerpt = Error::at("", Lines::one(3)).excerpt("Dockerfile", file);
        let lines = ["   1 |     FROM alpine", "   2 |     ", "   3 | >>> FOO bar", "   4 |     "];
        let rule = "-".repeat(20);
        assert_eq!(excerpt, format!("Dockerfile:3\n{rule}\n{}\n{rule}\n", lines.join("\n")));

        let several = Error::at("", Lines { first: 2, last: 3 }).excerpt("a/b", "1\n2\n3\n4\n5");
        assert_eq!(several.lines().nth(3), Some("   2 | >>> 2"));
        assert_eq!(several.lines().count(), 7);
        assert_eq!(Error::new("").excerpt("Dockerfile", file), "");
        assert_eq!(Error::at("", Lines::one(9)).excerpt("Dockerfile", file), "");
    }
}
