//! Keeps the definitions of containers, networks and volumes in storage.
//!
//! The journal is a text file. Each line is one change, with a checksum in front. To restore the
//! definitions, all changes are read again from the start. If Chrome is killed while it writes a
//! line, that line is incomplete, and only this last change is lost. A line that is damaged in any other
//! way costs only itself, because no line needs another one. One that a newer version has written stays
//! as it is, so that this version does not take it away from the next one.
//!
//! From time to time, the current definitions are written to a second file. The new file only counts
//! once its `ready` line is there, and the old one is emptied after that. So at any moment, at least
//! one of the two files is complete.

use crate::host::{Access, Storage, StorageError, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::BTreeMap;

const FILES: [&str; 2] = ["engine-0", "engine-1"];
/// How long all definitions together can be, in bytes. The engine reads all of them when it starts, and
/// if they were too much for its memory, it could never start again.
const LONGEST: usize = if cfg!(test) { 64 << 10 } else { 32 << 20 };

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Line {
    /// The first line. The file with the highest number is the newest one.
    Start(u64),
    Put(String, Value),
    Remove(String),
    /// Everything from the old file is in this one.
    Ready,
}

pub(crate) struct Journal<S: Store> {
    files: [S; 2],
    state: RefCell<State>,
}

struct State {
    /// Which file is in use.
    current: usize,
    number: u64,
    /// Where the next line goes.
    end: u64,
    /// The newest line for each key.
    lines: BTreeMap<String, String>,
    /// Lines that are complete, but that this version does not know.
    unknown: Vec<String>,
    /// How many lines are damaged.
    damaged: usize,
    is_ready: bool,
}

impl State {
    fn new(current: usize) -> Self {
        let (lines, unknown) = (BTreeMap::new(), Vec::new());
        State { current, number: 0, end: 0, lines, unknown, damaged: 0, is_ready: false }
    }
}

impl<S: Store> Journal<S> {
    /// Opens the journal, or creates it. Returns all definitions in the order of their keys.
    pub async fn open<A: Storage<Store = S>>(
        storage: &A,
    ) -> Result<(Self, Vec<(String, Value)>), StorageError> {
        let files = [
            storage.open(FILES[0], Access::Write).await?,
            storage.open(FILES[1], Access::Write).await?,
        ];
        let states = [read(&files[0], 0)?, read(&files[1], 1)?];
        // Usually only one is ready. If damage has made that impossible to say, it is the one with the most.
        let rank = |state: &State| {
            let number = if state.is_ready { state.number } else { 0 };
            (state.is_ready, number, state.lines.len())
        };
        let newest = states.into_iter().max_by_key(rank).filter(|state| state.end > 0);
        let is_new = newest.is_none();
        let mut state = newest.unwrap_or_else(|| State::new(1));
        if !state.is_ready {
            state.damaged += usize::from(!state.lines.is_empty());
        }
        // Removes an incomplete line at the end, so that the next one does not continue it.
        files[state.current].resize(state.end)?;
        let has_nothing = is_new || state.lines.is_empty() && !state.is_ready;
        let journal = Journal { files, state: RefCell::new(state) };
        if has_nothing {
            journal.compact()?;
        }
        let entries = (journal.state.borrow().lines.iter())
            .filter_map(|(key, line)| match parse(line.trim_end())? {
                Line::Put(_, value) => Some((key.clone(), value)),
                _ => None,
            })
            .collect();
        Ok((journal, entries))
    }

    /// How many changes could not be read, because they are damaged.
    pub fn damaged(&self) -> usize {
        self.state.borrow().damaged
    }

    /// Writes everything anew. From then on, nothing is damaged any more.
    pub fn leave_damage(&self) -> Result<(), StorageError> {
        self.compact()?;
        self.state.borrow_mut().damaged = 0;
        Ok(())
    }

    /// Writes a definition. If Chrome is killed after this, the definition is still there.
    pub fn put(&self, key: &str, value: &impl Serialize) -> Result<(), StorageError> {
        let value = serde_json::to_value(value).expect("definitions are always valid JSON");
        let line = format(&Line::Put(key.into(), value));
        let old = self.state.borrow().lines.get(key).map_or(0, String::len);
        if self.needed() - old + line.len() > LONGEST {
            let message = "containers, networks, volumes and the build cache have too many \
                           settings all together";
            return Err(StorageError(message.into()));
        }
        self.append(&line)?;
        self.state.borrow_mut().lines.insert(key.into(), line);
        self.compact_if_large();
        Ok(())
    }

    pub fn remove(&self, key: &str) -> Result<(), StorageError> {
        self.append(&format(&Line::Remove(key.into())))?;
        self.state.borrow_mut().lines.remove(key);
        self.compact_if_large();
        Ok(())
    }

    /// Replaces all entries of `kinds` with `entries` and compacts atomically into the alternate
    /// journal file. Entries of other kinds and unknown future lines are preserved untouched.
    pub fn replace(
        &self,
        kinds: &[&str],
        entries: Vec<(String, Value)>,
    ) -> Result<(), StorageError> {
        {
            let mut state = self.state.borrow_mut();
            state.lines.retain(|key, _| {
                !key.split_once('/').is_some_and(|(kind, _)| kinds.contains(&kind))
            });
            for (key, value) in entries {
                let line = format(&Line::Put(key.clone(), value));
                state.lines.insert(key, line);
            }
        }
        self.compact()
    }

    /// Returns when everything is safe, even if the PC loses power.
    pub fn flush(&self) -> Result<(), StorageError> {
        self.files[self.state.borrow().current].flush()
    }

    fn append(&self, line: &str) -> Result<(), StorageError> {
        let mut state = self.state.borrow_mut();
        self.files[state.current].write(state.end, line.as_bytes())?;
        state.end += line.len() as u64;
        Ok(())
    }

    /// How long the current definitions are, in bytes.
    fn needed(&self) -> usize {
        self.state.borrow().lines.values().map(String::len).sum()
    }

    fn compact_if_large(&self) {
        const SMALL: u64 = 256 << 10;
        let end = self.state.borrow().end;
        if end > SMALL && end > 4 * self.needed() as u64 {
            // Without space for the new file, the old one still has everything.
            let _ = self.compact();
        }
    }

    /// Starts the other file with only the current definitions.
    fn compact(&self) -> Result<(), StorageError> {
        let mut state = self.state.borrow_mut();
        let (old, new) = (state.current, 1 - state.current);
        let mut text = format(&Line::Start(state.number + 1));
        text.extend(state.lines.values().chain(&state.unknown).map(String::as_str));
        text += &format(&Line::Ready);

        self.files[new].resize(0)?;
        self.files[new].write(0, text.as_bytes())?;
        self.files[new].flush()?;
        (state.current, state.number, state.end) = (new, state.number + 1, text.len() as u64);
        self.files[old].resize(0)
    }
}

fn format(line: &Line) -> String {
    let json = serde_json::to_string(line).expect("a line is always valid JSON");
    format!("{:08x} {json}\n", crc32fast::hash(json.as_bytes()))
}

fn parse(line: &str) -> Option<Line> {
    serde_json::from_str(content(line)?).ok()
}

/// Returns nothing if the checksum is wrong.
fn content(line: &str) -> Option<&str> {
    let (checksum, json) = line.split_once(' ')?;
    let checksum = u32::from_str_radix(checksum, 16).ok()?;
    (checksum == crc32fast::hash(json.as_bytes())).then_some(json)
}

/// Reads all complete lines of a file.
fn read(file: &impl Store, current: usize) -> Result<State, StorageError> {
    let mut bytes = vec![0; file.size()? as usize];
    let length = file.read(0, &mut bytes)?;
    let mut state = State::new(current);
    for line in bytes[..length].split_inclusive(|byte| *byte == b'\n') {
        let Some(text) = line.strip_suffix(b"\n") else { break };
        let text = str::from_utf8(text).unwrap_or_default();
        match parse(text) {
            Some(Line::Start(number)) => state.number = number,
            Some(Line::Put(key, _)) => drop(state.lines.insert(key, format!("{text}\n"))),
            Some(Line::Remove(key)) => drop(state.lines.remove(&key)),
            Some(Line::Ready) => state.is_ready = true,
            None if content(text).is_some() => state.unknown.push(format!("{text}\n")),
            None => state.damaged += 1,
        }
        state.end += line.len() as u64;
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// A file in memory.
    struct File {
        bytes: RefCell<Vec<u8>>,
        /// Longer writes fail, as if there was only this much space left.
        space: Cell<usize>,
    }

    impl Store for File {
        fn read(&self, position: u64, buffer: &mut [u8]) -> Result<usize, StorageError> {
            let bytes = &self.bytes.borrow()[position as usize..];
            buffer[..bytes.len()].copy_from_slice(bytes);
            Ok(bytes.len())
        }

        fn write(&self, position: u64, data: &[u8]) -> Result<(), StorageError> {
            if data.len() > self.space.get() {
                return Err(StorageError("there is no space left".into()));
            }
            let mut bytes = self.bytes.borrow_mut();
            bytes.truncate(position as usize);
            bytes.extend(data);
            Ok(())
        }

        fn size(&self) -> Result<u64, StorageError> {
            Ok(self.bytes.borrow().len() as u64)
        }

        fn resize(&self, size: u64) -> Result<(), StorageError> {
            self.bytes.borrow_mut().resize(size as usize, 0);
            Ok(())
        }

        fn flush(&self) -> Result<(), StorageError> {
            Ok(())
        }
    }

    fn journal() -> Journal<File> {
        let file = || File { bytes: RefCell::default(), space: Cell::new(usize::MAX) };
        let state = State::new(1);
        let journal = Journal { files: [file(), file()], state: RefCell::new(state) };
        journal.compact().unwrap();
        journal
    }

    /// The file that is in use, as it would be read after a restart.
    fn saved(journal: &Journal<File>) -> Vec<String> {
        let current = journal.state.borrow().current;
        let state = read(&journal.files[current], current).unwrap();
        state.lines.into_keys().collect()
    }

    #[test]
    fn goes_on_without_space_for_a_new_file() {
        let journal = journal();
        let text = "x".repeat(10_000);
        for key in ["a", "b", "c"] {
            journal.put(key, &text).unwrap();
        }
        // Enough for one definition, but not for all of them.
        journal.files.iter().for_each(|file| file.space.set(20_000));
        for _ in 0..40 {
            journal.put("a", &text).unwrap();
        }
        journal.remove("b").unwrap();
        assert_eq!((journal.state.borrow().number, saved(&journal).join(" ")), (1, "a c".into()));
        journal.files.iter().for_each(|file| file.space.set(usize::MAX));
        journal.put("a", &text).unwrap();
        assert_eq!((journal.state.borrow().number, saved(&journal).join(" ")), (2, "a c".into()));
    }

    /// What somebody reads who opens the same files again.
    fn read_again(journal: &Journal<File>) -> State {
        let states = [0, 1].map(|index| read(&journal.files[index], index).unwrap());
        states.into_iter().max_by_key(|state| (state.is_ready, state.number)).unwrap()
    }

    #[test]
    fn a_damaged_line_costs_only_itself() {
        let journal = journal();
        for key in ["a", "b", "c", "d"] {
            journal.put(key, &key).unwrap();
        }
        let file = &journal.files[journal.state.borrow().current];
        let text = String::from_utf8(file.bytes.borrow().clone()).unwrap();
        let at = text.find("[\"b\"").unwrap();
        file.bytes.borrow_mut()[at..at + 4].fill(0);
        let state = read_again(&journal);
        let keys: Vec<_> = state.lines.keys().map(String::as_str).collect();
        assert_eq!(
            (keys.join(" "), state.damaged, state.end),
            ("a c d".into(), 1, text.len() as u64)
        );

        // After it is written anew, nobody hears of it again.
        *journal.state.borrow_mut() = state;
        journal.leave_damage().unwrap();
        let state = read_again(&journal);
        assert_eq!((state.lines.len(), state.damaged, state.is_ready), (3, 0, true));
    }

    #[test]
    fn keeps_what_a_newer_version_has_written() {
        let journal = journal();
        journal.put("a", &1).unwrap();
        let json = r#"{"rename":["a","b"]}"#;
        journal.append(&format!("{:08x} {json}\n", crc32fast::hash(json.as_bytes()))).unwrap();
        journal.put("c", &1).unwrap();
        *journal.state.borrow_mut() = read_again(&journal);
        journal.compact().unwrap();
        let state = read_again(&journal);
        assert_eq!((state.lines.len(), state.unknown.len(), state.damaged), (2, 1, 0));
        assert!(state.unknown[0].contains(json));
    }

    #[test]
    fn never_has_more_than_fits_into_memory() {
        let journal = journal();
        let text = "x".repeat(LONGEST / 2 + 1);
        journal.put("a", &text).unwrap();
        journal.put("a", &text).unwrap();
        assert!(journal.put("b", &text).is_err());
        assert_eq!(saved(&journal), ["a"]);
        journal.remove("a").unwrap();
        journal.put("b", &text).unwrap();
    }
}
