//! Finds the records on the other side of damage.
//!
//! A row of records ends at the first one whose checksum is wrong. Usually that is where somebody
//! stopped in the middle of a write. But if a disk has damaged a record in the middle of the row,
//! everything behind it is still there, and may be the work of many days.

use crate::journal::{RECORD_HEADER, checksum};
use crate::update::Update;
use alloc::vec::Vec;
use core::ops::Range;
use wci_file_system::{Node, Time};

/// No record that is worth looking for is longer than this.
const LONGEST: usize = 1 << 20;

/// All that was written is safe after 5 seconds, also if the PC loses its power. This leaves room for a
/// slow disk. So if something from this long ago is missing, then nobody was in the middle of writing it.
pub const SAFE_AFTER: Time = 60 * 1_000_000_000;

/// Goes through a row, and jumps over what is damaged before `end`.
pub struct Walk {
    pub at: usize,
    /// Where the snapshot ends. Behind that, there can be records of older rows.
    pub end: usize,
    /// The checksum of the record before, if it is known.
    pub chain: Option<u32>,
}

/// What is at the next place.
pub enum Step<'a> {
    Record(&'a [u8]),
    /// Has the length of a record, but is damaged somewhere. This may help to say what is missing.
    Suspect(&'a [u8]),
    Nothing,
}

impl Walk {
    /// Returns nothing at the end of the row.
    pub fn step<'a>(&mut self, bytes: &'a [u8]) -> Option<Step<'a>> {
        if let Some((content, sum)) = record_at(bytes, self.at) {
            let next = self.at + RECORD_HEADER + content.len();
            let is_right = self.chain.is_some_and(|chain| checksum(chain, content) == sum);
            if is_right || has_next(bytes, next, sum) {
                (self.at, self.chain) = (next, Some(sum));
                return Some(if is_right { Step::Record(content) } else { Step::Suspect(content) });
            }
        }
        if self.at + 1 >= self.end {
            return None;
        }
        (self.at, self.chain) = (self.at + 1, None);
        Some(Step::Nothing)
    }
}

/// What can be a record at this place: its contents, and its checksum.
pub fn record_at(bytes: &[u8], at: usize) -> Option<(&[u8], u32)> {
    let (header, rest) = bytes.get(at..)?.split_first_chunk::<RECORD_HEADER>()?;
    let [len, sum] = [0, 4].map(|at| u32::from_le_bytes(header[at..][..4].try_into().unwrap()));
    let content = rest.get(..len as usize)?;
    (1..=LONGEST).contains(&content.len()).then_some((content, sum))
}

/// Whether the record at `next` comes after one with this checksum. The checksum of a record is also in
/// the next one, so then that one is right.
fn has_next(bytes: &[u8], next: usize, sum: u32) -> bool {
    // Reading it is much faster than its checksum, and most bytes are not a record.
    record_at(bytes, next).is_some_and(|(after, own)| {
        Update::decode(&mut &*after).is_some() && checksum(sum, after) == own
    })
}

/// Records that follow each other, on the other side of damage.
pub struct Later {
    pub records: Range<usize>,
    /// The checksum before them.
    chain: u32,
    /// What can be left of the damaged record right before them.
    suspect: Range<usize>,
    /// The first time that they mention.
    pub first: Time,
}

impl Later {
    pub fn suspect<'a>(&self, bytes: &'a [u8]) -> &'a [u8] {
        &bytes[self.suspect.clone()]
    }

    /// The first number of a file here that is at least `expected`.
    pub fn first_new(&self, bytes: &[u8], expected: Node) -> Option<Node> {
        let mut walk = self.walk();
        while let Some(Step::Record(mut record)) = walk.step(bytes) {
            while let Some(update) = Update::decode(&mut record) {
                if let Update::File { node, .. } = update
                    && node >= expected
                {
                    return Some(node);
                }
                if record.is_empty() {
                    break;
                }
            }
        }
        None
    }

    /// The last time that they mention.
    pub fn newest(&self, bytes: &[u8]) -> Option<Time> {
        let (mut walk, mut newest) = (self.walk(), None);
        while let Some(Step::Record(record)) = walk.step(bytes) {
            newest = newest.max(time_of(record));
        }
        newest
    }

    pub fn walk(&self) -> Walk {
        let Range { start, end } = self.records;
        Walk { at: start, end, chain: Some(self.chain) }
    }
}

/// Looks for records behind a row that are newer than `newest`, its last change. `bytes` begin where the
/// row ends. After this many bytes without any, there are none.
///
/// Older ones are left from an earlier row in the same place. And if the newer ones are all from about
/// the same time, then the PC has lost its power while they were written, in any order. Then the end of
/// the row is right where it is, and this returns nothing.
pub fn after_damage(bytes: &[u8], newest: Time, most: usize) -> Vec<Later> {
    let mut found = Vec::new();
    let mut times: Option<(Time, Time)> = None;
    let (mut newest, mut at, mut last) = (newest, 0, 0);
    while at < bytes.len() && at - last <= most {
        let Some((content, chain)) = record_at(bytes, at) else {
            at += 1;
            continue;
        };
        let start = at + RECORD_HEADER + content.len();
        if !has_next(bytes, start, chain) {
            at += 1;
            continue;
        }
        let mut later =
            Later { records: start..start, chain, suspect: at + RECORD_HEADER..start, first: 0 };
        let mut walk = Walk { at: start, end: 0, chain: Some(chain) };
        let mut span: Option<(Time, Time)> = None;
        while let Some(Step::Record(record)) = walk.step(bytes) {
            later.records.end = walk.at;
            if let Some(time) = time_of(record) {
                span = Some((span.map_or(time, |(first, _)| first), time));
            }
        }
        (at, last) = (later.records.end, later.records.end);
        let Some((first, end)) = span.filter(|&(first, _)| first >= newest) else { continue };
        (newest, later.first) = (end, first);
        times = Some((times.map_or(first, |(first, _)| first), end));
        found.push(later);
    }
    if times.is_none_or(|(first, last)| last.saturating_sub(first) <= SAFE_AFTER) {
        found.clear();
    }
    found
}

/// When this was done, if the record says so.
pub fn time_of(mut record: &[u8]) -> Option<Time> {
    let mut newest = None;
    while !record.is_empty() {
        newest = newest.max(Update::decode(&mut record)?.time());
    }
    newest
}
