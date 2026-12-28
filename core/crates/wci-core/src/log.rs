//! The output of a container's main program.
//!
//! Everything that follows a container reads from here: `logs`, and also `attach`. A client of `logs`
//! that reads slowly never holds up the program or another client. If it is so slow that its place is
//! thrown away, it goes on with the oldest output that is left. Whoever is attached gets everything, as
//! in Docker: the program waits for them, see [`Log::has_room`].
//!
//! The output is kept as it arrives, in records with a time. A line belongs to the moment when it
//! began, also if it arrives in several pieces, or if the other stream writes something in between.
//!
//! There are two files. When the newer one is full, the older one is thrown away and starts again.
//! So the storage keeps the last 8 to 16 MB of each container.

use crate::Time;
use crate::api::Body;
use crate::host::{Access, Storage, StorageError, Store, Stream};
use crate::watch::Watch;
use futures::lock::Mutex;
use futures::stream::{self, StreamExt};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wci_api::output::frame_header;

/// The size of one file.
const LIMIT: u64 = 8 << 20;
/// The same if the storage is full and the output has to stay in memory.
const MEMORY_LIMIT: u64 = 1 << 20;
/// The longest data in a record. Longer output is divided.
const PIECE: usize = 64 << 10;
/// How much is read at once. At least one complete record has to fit.
const BLOCK: usize = 128 << 10;
/// The program has to wait when somebody who is attached has not read so many bytes yet. Much less than
/// a file has, also in memory.
const BEHIND: u64 = 256 << 10;

/// Each file starts with the position of its first record, in 8 bytes.
const FILE_HEADER: u64 = 8;
/// Each record starts with the length of its data (4 bytes), the time (8 bytes) and flags.
const RECORD_HEADER: usize = 13;
const STDERR: u8 = 1;
/// The record starts in the middle of a line.
const CONTINUES: u8 = 2;

pub(crate) struct Log<S: Store> {
    names: [String; 2],
    files: Mutex<Option<Rc<Files<S>>>>,
    progress: Rc<Progress>,
}

/// How far the container has come, for clients that follow it.
#[derive(Default)]
struct Progress {
    changed: Watch,
    /// How often the container has started and stopped since the engine started.
    started: Cell<u64>,
    finished: Cell<u64>,
    /// Everybody who reads the log now.
    places: RefCell<Vec<Rc<Place>>>,
    /// One of them has read something, or is gone.
    has_room: Watch,
}

/// How far somebody has read.
struct Place {
    position: Cell<u64>,
    is_attached: bool,
}

/// Keeps the place of a reader up to date, for as long as they read.
struct Bookmark {
    progress: Rc<Progress>,
    place: Rc<Place>,
}

impl Bookmark {
    fn new(progress: &Rc<Progress>, position: u64, is_attached: bool) -> Self {
        let place = Rc::new(Place { position: Cell::new(position), is_attached });
        progress.places.borrow_mut().push(place.clone());
        Bookmark { progress: progress.clone(), place }
    }

    fn move_to(&self, position: u64) {
        self.place.position.set(position);
        self.progress.has_room.notify();
    }
}

impl Drop for Bookmark {
    fn drop(&mut self) {
        self.progress.places.borrow_mut().retain(|other| !Rc::ptr_eq(other, &self.place));
        self.progress.has_room.notify();
    }
}

pub(crate) struct LogOptions {
    pub stdout: bool,
    pub stderr: bool,
    /// Leaves out lines that began before this.
    pub since: Time,
    pub until: Option<Time>,
    /// Starts with this many lines from the end. As in Docker, lines of both streams count.
    pub tail: Option<u64>,
    /// Puts the time in front of each line.
    pub timestamps: bool,
    /// Whether the answer says for each piece which stream it belongs to.
    pub multiplexed: bool,
    pub start: Start,
    /// Goes on until this run of the container has ended. See [`Log::run`].
    pub follow: Option<u64>,
    /// The program waits for this reader, which gets everything.
    pub is_attached: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Start {
    Beginning,
    /// Only what comes from now on.
    Now,
}

impl<S: Store + 'static> Log<S> {
    pub fn new(container: &str) -> Self {
        Log {
            names: [0, 1].map(|number| format!("log-{container}-{number}")),
            files: Mutex::default(),
            progress: Rc::default(),
        }
    }

    /// The container that a file in the storage belongs to.
    pub fn container_of(name: &str) -> Option<&str> {
        name.strip_prefix("log-")?.rsplit_once('-').map(|(container, _)| container)
    }

    /// Opens the files when they are needed for the first time. They stay open until the container
    /// is removed.
    pub async fn open(&self, storage: &impl Storage<Store = S>) -> Result<(), StorageError> {
        let mut files = self.files.lock().await;
        if files.is_none() {
            let [first, second] = &self.names;
            let stores = [
                storage.open(first, Access::Write).await?,
                storage.open(second, Access::Write).await?,
            ];
            *files = Some(Rc::new(Files::open(stores)?));
        }
        Ok(())
    }

    /// Deletes the files. Whoever still reads the log gets the rest of it, as from a file that is
    /// deleted while somebody has it open. With `--rm`, the last output is often read after this.
    pub async fn delete(&self, storage: &impl Storage<Store = S>) -> Result<(), StorageError> {
        if let Some(files) = self.files.lock().await.take() {
            let places = self.progress.places.borrow();
            let first = places.iter().map(|place| place.position.get()).min();
            files.0.borrow_mut().close(first);
        }
        self.progress.finished.set(u64::MAX);
        self.progress.changed.notify();
        for name in &self.names {
            storage.delete(name).await?;
        }
        Ok(())
    }

    fn files(&self) -> Option<Rc<Files<S>>> {
        self.files.try_lock()?.clone()
    }

    /// The container starts. Its first output begins a new line in any case.
    pub fn start_run(&self) {
        if let Some(files) = self.files() {
            files.0.borrow_mut().line_is_open = [false; 2];
        }
        self.progress.started.set(self.progress.started.get() + 1);
    }

    pub fn finish_run(&self) {
        self.progress.finished.set(self.progress.started.get());
        self.progress.changed.notify();
    }

    /// The run to follow: the current one, or the next one if the container is not running.
    pub fn run(&self) -> u64 {
        self.progress.finished.get().saturating_add(1)
    }

    /// Returns an error if the output now stays in memory because the storage does not work.
    pub fn append(&self, time: Time, stream: Stream, data: &[u8]) -> Result<(), StorageError> {
        let Some(files) = self.files() else { return Ok(()) };
        let mut result = Ok(());
        for piece in data.chunks(PIECE) {
            result = result.and(files.0.borrow_mut().append(time, stream, piece));
        }
        self.progress.changed.notify();
        result
    }

    /// Flushes any open stored log files so log output is durable at a checkpoint boundary.
    pub fn flush(&self) -> Result<(), StorageError> {
        let Some(files) = self.files() else { return Ok(()) };
        let state = files.0.borrow();
        for file in &state.files {
            if let LogFile::Stored(store) = file {
                store.flush()?;
            }
        }
        Ok(())
    }

    /// Waits until everybody who is attached has read enough for the program to go on.
    pub async fn has_room(&self) {
        let Some(files) = self.files() else { return };
        let is_near = || {
            let end = files.0.borrow().end;
            let places = self.progress.places.borrow();
            let mut attached = places.iter().filter(|place| place.is_attached);
            attached.all(|place| end.saturating_sub(place.position.get()) <= BEHIND)
        };
        self.progress.has_room.until(|| is_near().then_some(())).await;
    }

    /// Reads the log as the body of an answer. The log has to be open.
    pub fn read(&self, options: LogOptions) -> Body {
        let Some(files) = self.files() else { return stream::empty().boxed_local() };
        let progress = self.progress.clone();
        let reader = match Reader::new(&files.0.borrow(), &options) {
            Ok(reader) => reader,
            Err(error) => return stream::once(async move { Err(error.to_string()) }).boxed_local(),
        };
        let bookmark = Bookmark::new(&progress, reader.position, options.is_attached);
        let state = (files, progress, reader, options, bookmark);
        stream::unfold(Some(state), |state| async move {
            let (files, progress, mut reader, options, bookmark) = state?;
            loop {
                let next = reader.next(&files.0.borrow(), &options);
                bookmark.move_to(reader.position);
                match next {
                    Err(error) => return Some((Err(error.to_string()), None)),
                    Ok(data) if !data.is_empty() => {
                        return Some((
                            Ok(data),
                            Some((files, progress, reader, options, bookmark)),
                        ));
                    }
                    Ok(_) => {}
                }
                let end = files.0.borrow().end;
                if !reader.is_finished && reader.position < end {
                    continue; // There was something, but the client does not want it.
                }
                let run = options.follow.filter(|_| !reader.is_finished)?;
                if progress.finished.get() >= run {
                    return None;
                }
                progress
                    .changed
                    .until(|| {
                        let has_news = files.0.borrow().end > reader.position;
                        (has_news || progress.finished.get() >= run).then_some(())
                    })
                    .await;
            }
        })
        .boxed_local()
    }
}

struct Files<S>(RefCell<FilesState<S>>);

struct FilesState<S> {
    files: [LogFile<S>; 2],
    /// Which file is the newer one.
    current: usize,
    /// Positions count all bytes of all records since the container was created. Each file contains
    /// the records from its start to the start of the next file.
    starts: [u64; 2],
    end: u64,
    /// Whether the last line of stdout and of stderr goes on.
    line_is_open: [bool; 2],
}

/// A file, or its replacement when the storage is full.
enum LogFile<S> {
    Stored(S),
    Memory(Vec<u8>),
}

impl<S: Store> LogFile<S> {
    fn read(&self, position: u64, buffer: &mut [u8]) -> Result<usize, StorageError> {
        match self {
            LogFile::Stored(store) => store.read(position, buffer),
            LogFile::Memory(bytes) => {
                let rest = bytes.get(position as usize..).unwrap_or_default();
                let length = rest.len().min(buffer.len());
                buffer[..length].copy_from_slice(&rest[..length]);
                Ok(length)
            }
        }
    }

    /// Writes at the end of what is there.
    fn append(&mut self, position: u64, data: &[u8]) -> Result<(), StorageError> {
        match self {
            LogFile::Stored(store) => store.write(position, data),
            LogFile::Memory(bytes) => {
                bytes.extend_from_slice(data);
                Ok(())
            }
        }
    }
}

impl<S: Store> Files<S> {
    fn open(stores: [S; 2]) -> Result<Self, StorageError> {
        // Where each file starts and ends, as far as its header says. An empty file has no header.
        let mut ranges = [None; 2];
        for (range, store) in ranges.iter_mut().zip(&stores) {
            let mut header = [0; FILE_HEADER as usize];
            if store.read(0, &mut header)? == header.len() {
                let start = u64::from_le_bytes(header);
                *range = Some((start, start + store.size()? - FILE_HEADER));
            }
        }
        let current = usize::from(ranges[1] > ranges[0]);
        let older = 1 - current;
        let Some((start, mut end)) = ranges[current] else {
            stores[0].write(0, &0u64.to_le_bytes())?;
            let files = stores.map(LogFile::Stored);
            let (current, starts, end) = (0, [0, 0], 0);
            let state = FilesState { files, current, starts, end, line_is_open: [false; 2] };
            return Ok(Files(RefCell::new(state)));
        };
        // The older file has to end where the newer one starts. Otherwise it is not usable.
        let older_start = ranges[older].filter(|range| range.1 == start).map_or(start, |r| r.0);
        let mut starts = [start; 2];
        starts[older] = older_start;

        // If Chrome was killed, the last record can be incomplete.
        let files = stores.map(LogFile::Stored);
        let mut state = FilesState { files, current, starts, end, line_is_open: [false; 2] };
        let mut position = start;
        loop {
            let (records, next) = state.read(position)?;
            if records.is_empty() {
                break;
            }
            position = next;
        }
        end = position;
        if let LogFile::Stored(store) = &state.files[current] {
            store.resize(FILE_HEADER + end - start)?;
        }
        state.end = end;
        Ok(Files(RefCell::new(state)))
    }
}

struct Record {
    time: Time,
    stream: Stream,
    continues: bool,
    data: Vec<u8>,
}

impl<S: Store> FilesState<S> {
    fn append(&mut self, time: Time, stream: Stream, data: &[u8]) -> Result<(), StorageError> {
        let line_is_open = &mut self.line_is_open[stream as usize];
        let mut flags = if *line_is_open { CONTINUES } else { 0 };
        *line_is_open = !data.ends_with(b"\n");
        if stream == Stream::Stderr {
            flags |= STDERR;
        }
        let mut record = Vec::with_capacity(RECORD_HEADER + data.len());
        record.extend_from_slice(&(data.len() as u32).to_le_bytes());
        record.extend_from_slice(&time.0.to_le_bytes());
        record.push(flags);
        record.extend_from_slice(data);

        let result = self.write(&record);
        if result.is_err() {
            // The storage is full or broken. The program and its clients must not suffer from that,
            // so from now on the output stays in memory.
            self.start_file(LogFile::Memory(Vec::new()))?;
            self.write(&record)?;
        }
        result
    }

    fn write(&mut self, record: &[u8]) -> Result<(), StorageError> {
        let is_stored = matches!(self.files[self.current], LogFile::Stored(_));
        let limit = if is_stored { LIMIT } else { MEMORY_LIMIT };
        if self.end - self.starts[self.current] + record.len() as u64 > limit {
            let older = &mut self.files[1 - self.current];
            let file = match std::mem::replace(older, LogFile::Memory(Vec::new())) {
                LogFile::Stored(store) if is_stored => {
                    store.resize(0)?;
                    LogFile::Stored(store)
                }
                // Once the storage has failed, it is not used again.
                _ => LogFile::Memory(Vec::new()),
            };
            self.start_file(file)?;
        }
        let position = FILE_HEADER + self.end - self.starts[self.current];
        self.files[self.current].append(position, record)?;
        self.end += record.len() as u64;
        Ok(())
    }

    /// Goes on in an empty file, which replaces the older one.
    fn start_file(&mut self, mut file: LogFile<S>) -> Result<(), StorageError> {
        file.append(0, &self.end.to_le_bytes())?;
        self.current = 1 - self.current;
        self.files[self.current] = file;
        self.starts[self.current] = self.end;
        Ok(())
    }

    /// Lets go of the files. What comes from `first` on stays in memory for those who still read it.
    fn close(&mut self, first: Option<u64>) {
        let first = first.map_or(self.end, |first| first.max(self.start()));
        let (rest, start) = match self.copy(first) {
            Ok(rest) => (rest, first),
            Err(_) => (Vec::new(), self.end),
        };
        let file = [start.to_le_bytes().to_vec(), rest].concat();
        self.files = [LogFile::Memory(Vec::new()), LogFile::Memory(Vec::new())];
        self.files[self.current] = LogFile::Memory(file);
        self.starts = [start; 2];
    }

    /// Everything from a position to the end.
    fn copy(&self, position: u64) -> Result<Vec<u8>, StorageError> {
        let newer = self.starts[self.current];
        let mut all = Vec::new();
        for (number, end) in [(1 - self.current, newer), (self.current, self.end)] {
            let from = position.max(self.starts[number]);
            let mut part = vec![0; end.saturating_sub(from) as usize];
            if part.is_empty() {
                continue;
            }
            let length =
                self.files[number].read(FILE_HEADER + from - self.starts[number], &mut part)?;
            if length < part.len() {
                return Err(StorageError("the log is too short".into()));
            }
            all.append(&mut part);
        }
        Ok(all)
    }

    /// The position of the oldest record.
    fn start(&self) -> u64 {
        self.starts[1 - self.current].min(self.starts[self.current])
    }

    /// Reads some records, and returns them with the position of the next one. Returns nothing at
    /// the end.
    fn read(&self, position: u64) -> Result<(Vec<Record>, u64), StorageError> {
        // A reader that is too slow loses what has been thrown away in the meantime.
        let mut position = position.max(self.start());
        let mut records = Vec::new();
        if position >= self.end {
            return Ok((records, position));
        }
        let is_older = position < self.starts[self.current];
        let number = if is_older { 1 - self.current } else { self.current };
        let file_end = if is_older { self.starts[self.current] } else { self.end };
        let wanted = BLOCK.min((file_end - position) as usize);
        let mut block = vec![0; wanted];
        let length =
            self.files[number].read(FILE_HEADER + position - self.starts[number], &mut block)?;

        let mut rest = &block[..length];
        while let Some((header, after)) = rest.split_at_checked(RECORD_HEADER) {
            let (size, header) = header.split_at(4);
            let (time, flags) = header.split_at(8);
            let size = u32::from_le_bytes(size.try_into().unwrap()) as usize;
            let Some((data, after)) = after.split_at_checked(size) else { break };
            records.push(Record {
                time: Time(u64::from_le_bytes(time.try_into().unwrap())),
                stream: if flags[0] & STDERR != 0 { Stream::Stderr } else { Stream::Stdout },
                continues: flags[0] & CONTINUES != 0,
                data: data.to_vec(),
            });
            position += (RECORD_HEADER + size) as u64;
            rest = after;
        }
        Ok((records, position))
    }
}

/// Goes through the log and picks what a client wants.
struct Reader {
    position: u64,
    /// How many lines to leave out before the first one.
    skip: u64,
    /// Whether the client gets the rest of the current line of stdout and stderr.
    wants_line: [bool; 2],
    is_finished: bool,
}

impl Reader {
    fn new<S: Store>(files: &FilesState<S>, options: &LogOptions) -> Result<Self, StorageError> {
        let position = if options.start == Start::Now { files.end } else { files.start() };
        // Whoever starts now also wants the rest of a line that has already begun.
        let mut reader = Reader { position, skip: 0, wants_line: [true; 2], is_finished: false };
        if let Some(tail) = options.tail {
            // Counts the lines first. For each block, it remembers how many came before.
            let mut blocks = Vec::new();
            let mut lines = 0;
            loop {
                let (records, next) = files.read(reader.position)?;
                if records.is_empty() {
                    break;
                }
                blocks.push((reader.position, lines));
                lines += records.iter().map(Record::lines).sum::<u64>();
                reader.position = next;
            }
            let skip = lines.saturating_sub(tail);
            if tail > 0
                && let Some((position, before)) =
                    blocks.into_iter().rev().find(|(_, before)| *before <= skip)
            {
                reader.position = position;
                reader.skip = skip - before;
            }
            reader.wants_line = [lines <= tail; 2];
        }
        Ok(reader)
    }

    /// Returns the next part of the answer. It is empty at the end, and also if the client does not
    /// want anything of what was there.
    fn next<S: Store>(
        &mut self,
        files: &FilesState<S>,
        options: &LogOptions,
    ) -> Result<Vec<u8>, StorageError> {
        let mut answer = Vec::new();
        if self.is_finished {
            return Ok(answer);
        }
        let (records, next) = files.read(self.position)?;
        self.position = next;
        for record in &records {
            let part = self.pick(record, options);
            let is_wanted = match record.stream {
                Stream::Stdout => options.stdout,
                Stream::Stderr => options.stderr,
            };
            if is_wanted && !part.is_empty() {
                if options.multiplexed {
                    answer.extend_from_slice(&frame_header(record.stream, part.len()));
                }
                answer.extend_from_slice(&part);
            }
            if self.is_finished {
                break;
            }
        }
        Ok(answer)
    }

    /// Returns the lines of a record that the client wants.
    fn pick(&mut self, record: &Record, options: &LogOptions) -> Vec<u8> {
        let wants_line = &mut self.wants_line[record.stream as usize];
        let mut picked = Vec::new();
        let mut rest = &record.data[..];
        if record.continues {
            let (line, after) = split_line(rest);
            if *wants_line {
                picked.extend_from_slice(line);
            }
            rest = after;
        }
        while !rest.is_empty() {
            if options.until.is_some_and(|until| record.time > until) {
                self.is_finished = true;
                break;
            }
            *wants_line = self.skip == 0 && record.time >= options.since;
            if *wants_line && !options.timestamps {
                picked.extend_from_slice(rest); // The same goes for all other lines in here.
                break;
            }
            let (line, after) = split_line(rest);
            if *wants_line {
                picked.extend_from_slice(record.time.log().as_bytes());
                picked.push(b' ');
                picked.extend_from_slice(line);
            }
            self.skip = self.skip.saturating_sub(1);
            rest = after;
        }
        picked
    }
}

impl Record {
    /// How many lines begin in this record.
    fn lines(&self) -> u64 {
        let ends = self.data.iter().filter(|byte| **byte == b'\n').count() as u64;
        let is_open = u64::from(!self.data.ends_with(b"\n"));
        ends + is_open - u64::from(self.continues)
    }
}

/// Divides after the first line.
fn split_line(data: &[u8]) -> (&[u8], &[u8]) {
    data.split_at(data.iter().position(|byte| *byte == b'\n').map_or(data.len(), |at| at + 1))
}
