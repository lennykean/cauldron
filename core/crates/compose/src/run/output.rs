//! Cuts the output of programs into lines.

use std::collections::VecDeque;
use wci_api::Time;

/// Output comes in pieces of any size.
#[derive(Clone, Debug, Default)]
pub struct Lines(Vec<u8>);

/// A line that does not end is cut here.
const LONGEST_LINE: usize = 1 << 20;

impl Lines {
    /// Returns the lines that are complete now, without their ends.
    pub fn add(&mut self, piece: &[u8]) -> Vec<Vec<u8>> {
        let mut lines = Vec::new();
        let mut parts = piece.split(|byte| *byte == b'\n').peekable();
        while let Some(part) = parts.next() {
            self.0.extend(part);
            if parts.peek().is_some() || self.0.len() > LONGEST_LINE {
                lines.push(std::mem::take(&mut self.0));
            }
        }
        lines
    }

    /// What comes after the end of the last line, if there is anything.
    pub fn rest(&mut self) -> Option<Vec<u8>> {
        (!self.0.is_empty()).then(|| std::mem::take(&mut self.0))
    }
}

/// Docker writes long lines in several parts, and each one gets a time in front.
const LONGEST_PART: usize = 16 * 1024;

/// Takes the times out of a line from the logs. Returns the time of its last part, too.
pub fn without_times(line: Vec<u8>) -> (Vec<u8>, Option<Time>) {
    let mut text = Vec::new();
    let mut last = None;
    let mut rest = &line[..];
    while let Some((time, after)) = time_in_front(rest) {
        last = Some(time);
        let has_more = after.get(LONGEST_PART..).is_some_and(|it| time_in_front(it).is_some());
        let end = if has_more { LONGEST_PART } else { after.len() };
        text.extend(&after[..end]);
        rest = &after[end..];
    }
    match last {
        Some(time) => (text, Some(time)),
        None => (line, None),
    }
}

/// `2026-01-02T13:23:37.123456789Z text`
fn time_in_front(line: &[u8]) -> Option<(Time, &[u8])> {
    let end = line.iter().take(40).position(|byte| *byte == b' ')?;
    let time = Time::parse_date(std::str::from_utf8(&line[..end]).ok()?)?;
    Some((time, &line[end + 1..]))
}

pub fn text(line: Vec<u8>) -> String {
    match String::from_utf8(line) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    }
}

/// The end of an output, for the message about a failure.
#[derive(Clone, Debug, Default)]
pub struct Tail(VecDeque<String>);

impl Tail {
    const LINES: usize = 10;
    const BYTES: usize = 2048;

    pub fn add(&mut self, line: &str) {
        // Programs that draw a progress bar go back to the start of the line. The last one counts.
        let line = line.trim_end_matches('\r');
        let line = line.rsplit('\r').next().unwrap_or(line);
        if line.trim().is_empty() {
            return;
        }
        let end = (0..=line.len().min(Self::BYTES)).rev().find(|end| line.is_char_boundary(*end));
        self.0.push_back(line[..end.unwrap_or(0)].into());
        if self.0.len() > Self::LINES {
            self.0.pop_front();
        }
    }

    pub fn text(&self) -> String {
        let lines: Vec<&str> = self.0.iter().map(String::as_str).collect();
        let text = lines.join("\n");
        let text = text.trim();
        let start = text.len().saturating_sub(Self::BYTES);
        let start = (start..=text.len()).find(|start| text.is_char_boundary(*start));
        text[start.unwrap_or(0)..].into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_lines() {
        let mut lines = Lines::default();
        assert_eq!(lines.add(b"a"), Vec::<Vec<u8>>::new());
        assert_eq!(lines.add(b"b\n\nc\nd"), [&b"ab"[..], b"", b"c"]);
        assert_eq!(lines.rest(), Some(b"d".to_vec()));
        assert_eq!(lines.rest(), None);
    }

    #[test]
    fn takes_times_out_of_lines() {
        let first = "2026-01-02T13:23:37.000000001Z";
        let second = "2026-01-02T13:23:37.000000002Z";
        let time = |text| Time::parse_date(text);
        assert_eq!(without_times(format!("{first} a b").into()), (b"a b".to_vec(), time(first)));
        assert_eq!(without_times(format!("{first} ").into()), (Vec::new(), time(first)));
        assert_eq!(without_times(b"a b".to_vec()), (b"a b".to_vec(), None));
        let long = "x".repeat(LONGEST_PART);
        let line = format!("{first} {long}{second} yz");
        assert_eq!(without_times(line.into()), (format!("{long}yz").into(), time(second)));
    }

    #[test]
    fn keeps_the_end_of_an_output() {
        let mut tail = Tail::default();
        for number in 0..12 {
            tail.add(&format!("line {number}"));
        }
        tail.add("10%\r50%\r100%\r");
        tail.add("  ");
        let text = tail.text();
        assert!(text.starts_with("line 3\n"), "{text}");
        assert!(text.ends_with("line 11\n100%"), "{text}");

        tail.add(&"ä".repeat(3000));
        assert_eq!(tail.text().len(), 2048);
    }
}
