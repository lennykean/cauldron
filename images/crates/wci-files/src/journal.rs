//! How the table is stored, so that it survives a crash at any moment.
//!
//! The index store has two headers and one long row of records. A row begins with a snapshot, which
//! describes the whole table, and goes on with every change since then:
//!
//! ```text
//! header 0 | header 1 | ... | snapshot | change | change | change | (room for more)
//! ```
//!
//! - A record is one operation. It has a checksum, so a record that was only partly written does not
//!   count, and neither does anything behind it.
//! - The checksum also covers the checksum of the record before it. Old records that still lie
//!   behind the last one can therefore never be mistaken for new ones.
//! - A power failure can lose a record, but not the ones behind it. They would count again as soon
//!   as the same record is written once more. So the first record after opening a store is never the
//!   same as an old one: it says when that was.
//! - Behind the end there can be records of older rows, and if something in the middle of the row gets
//!   damaged, its own newer ones. A snapshot begins with the time of the newest change so far, so that
//!   nobody mistakes one for the other (see [`crate::walk`]).
//! - When the changes take up more space than the snapshot, a new snapshot is written in another
//!   place. Then the header that is not in use gets the new place. Until that one small write is
//!   complete, everything is still as it was.

use crate::extents::{BLOCK, Extent};
use crate::store::Store;
use crate::table::{Content, Table};
use crate::tree::Damaged;
use crate::update::Update;
use crate::walk::{Later, SAFE_AFTER, after_damage};
use alloc::collections::BTreeMap;
use alloc::sync::Arc;
use alloc::vec;
use alloc::vec::Vec;
use core::cmp::Reverse;
use wci_file_system::{Error, Node, Result, Time};

/// The number at the end is the version. Change it when the format changes.
const FORMAT: &[u8; 8] = b"wcifile1";
const HEADER: usize = 64;
/// Where the second header is. They are far apart, so that one bad write cannot hit both.
pub const SECOND_HEADER: u64 = 4096;
/// Where records can begin.
pub const RECORDS: u64 = 8192;
/// Length and checksum.
pub const RECORD_HEADER: usize = 8;
/// A snapshot is a row of records of about this size.
const SNAPSHOT_RECORD: usize = 60_000;
/// The store grows in steps of this size.
const STEP: u64 = 256 * 1024;
/// No record is larger than this.
const LARGEST_RECORD: usize = 64 * 1024 * 1024;

/// The two stores that a file system needs.
pub struct Stores<S> {
    /// The files' data.
    pub data: S,
    /// Everything else.
    pub index: S,
}

/// Why a file system cannot be opened.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum OpenError {
    /// The storage failed.
    Storage(Error),
    /// The index makes no sense, and why.
    Damaged(&'static str),
    /// The container was created from another image.
    OtherImage,
}

impl From<Error> for OpenError {
    fn from(error: Error) -> Self {
        OpenError::Storage(error)
    }
}

impl From<Damaged> for OpenError {
    fn from(Damaged(why): Damaged) -> Self {
        OpenError::Damaged(why)
    }
}

pub struct Journal<S> {
    stores: Arc<Stores<S>>,
    /// Which image the files are based on.
    image: u32,
    /// Counts the snapshots.
    generation: u64,
    /// Where the snapshot begins, where the changes begin, and where the next record goes.
    snapshot: u64,
    changes: u64,
    end: u64,
    /// The checksum of the last record.
    chain: u32,
    /// When the store was opened, until there is a record that says so.
    opened: Option<Time>,
    /// The time of the newest change that there has ever been.
    newest: Time,
    /// Records that are not in the store yet, and where the current one begins.
    buffer: Vec<u8>,
    current: Option<usize>,
    /// The size of the store.
    size: u64,
    /// How many operations there have been in total. For tests.
    operations: u64,
}

/// Whether a new snapshot survives if the PC loses power.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Safety {
    Safe,
    /// Not yet, but before anything that is written after it.
    InOrder,
    /// The storage could not say so. The next flush has to.
    Unknown,
}

/// What a header says.
#[derive(Clone, Copy)]
pub struct Header {
    pub generation: u64,
    pub snapshot: u64,
    snapshot_size: u64,
    /// How many operations there were before the snapshot.
    pub operations: u64,
    pub image: u32,
}

impl Header {
    /// The headers of an index, the newest one first.
    pub fn all(index: &impl Store) -> Result<Vec<Header>> {
        let mut headers = Vec::new();
        for place in [0, SECOND_HEADER] {
            headers.extend(Header::read(index, place)?);
        }
        headers.sort_unstable_by_key(|header| Reverse(header.generation));
        Ok(headers)
    }

    /// Where the changes after the snapshot begin.
    pub fn changes(&self) -> u64 {
        self.snapshot.saturating_add(self.snapshot_size)
    }

    fn place(generation: u64) -> u64 {
        if generation.is_multiple_of(2) { 0 } else { SECOND_HEADER }
    }

    pub fn chain(&self) -> u32 {
        first_chain(self.generation)
    }

    fn to_bytes(self) -> [u8; HEADER] {
        let mut bytes = [0; HEADER];
        bytes[..8].copy_from_slice(FORMAT);
        let numbers = [self.generation, self.snapshot, self.snapshot_size, self.operations];
        for (index, number) in numbers.iter().enumerate() {
            bytes[8 + index * 8..][..8].copy_from_slice(&number.to_le_bytes());
        }
        bytes[40..44].copy_from_slice(&self.image.to_le_bytes());
        let checksum = crc32fast::hash(&bytes[..HEADER - 4]);
        bytes[HEADER - 4..].copy_from_slice(&checksum.to_le_bytes());
        bytes
    }

    fn read(store: &impl Store, place: u64) -> Result<Option<Header>> {
        let mut bytes = [0; HEADER];
        store.read(place, &mut bytes)?;
        let checksum = u32::from_le_bytes(bytes[HEADER - 4..].try_into().unwrap());
        if &bytes[..8] != FORMAT || checksum != crc32fast::hash(&bytes[..HEADER - 4]) {
            return Ok(None);
        }
        let number =
            |index: usize| u64::from_le_bytes(bytes[8 + index * 8..][..8].try_into().unwrap());
        Ok(Some(Header {
            generation: number(0),
            snapshot: number(1),
            snapshot_size: number(2),
            operations: number(3),
            image: u32::from_le_bytes(bytes[40..44].try_into().unwrap()),
        }))
    }
}

/// Whether an index without a header never had one, because creating it was not finished. Then
/// there can only be the beginning of the first header.
fn is_new(index: &impl Store) -> Result<bool> {
    let mut start = [0; 16];
    start[..8].copy_from_slice(FORMAT);
    start[8..].copy_from_slice(&1u64.to_le_bytes());
    let (mut first, mut other) = ([0; 16], [0; HEADER]);
    index.read(Header::place(1), &mut first)?;
    index.read(Header::place(2), &mut other)?;
    let fits = |(byte, expected): (&u8, &u8)| *byte == 0 || byte == expected;
    Ok(other == [0; HEADER] && first.iter().zip(&start).all(fits))
}

/// What the first record of a snapshot depends on. It is different for every snapshot, so that records
/// of an older one do not fit.
pub fn first_chain(generation: u64) -> u32 {
    crc32fast::hash(&generation.to_le_bytes())
}

/// The checksum of a record, which depends on the record before it.
pub fn checksum(chain: u32, content: &[u8]) -> u32 {
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(&chain.to_le_bytes());
    hasher.update(content);
    hasher.finalize()
}

const MISSING_DATA: OpenError = OpenError::Damaged("has lost data that was safe");

/// Looks for records behind a row that ends at `end`, whose last change was at `newest`. Returns what is
/// there, and where in it they are. See [`after_damage`].
pub fn later_records(index: &impl Store, end: u64, newest: Time) -> Result<(Vec<u8>, Vec<Later>)> {
    /// Records are shorter than that, and so is most damage. In a volume that has had many snapshots,
    /// there are always older ones behind the end, and each start looks through them.
    const FAR: usize = 2 << 20;
    let mut bytes = read_from(index, end, FAR)?;
    // Usually, there has never been anything.
    if bytes.iter().all(|byte| *byte == 0) {
        return Ok((bytes, Vec::new()));
    }
    let mut later = after_damage(&bytes, newest, FAR);
    if !later.is_empty() || bytes.len() == FAR {
        bytes = read_from(index, end, usize::MAX)?;
        later = after_damage(&bytes, newest, FAR);
    }
    Ok((bytes, later))
}

/// Reads up to this many bytes.
pub fn read_from(store: &impl Store, position: u64, most: usize) -> Result<Vec<u8>> {
    let rest = store.size()?.saturating_sub(position);
    let mut bytes = vec![0; usize::try_from(rest).unwrap_or(usize::MAX).min(most)];
    let len = store.read(position, &mut bytes)?;
    bytes.truncate(len);
    Ok(bytes)
}

impl<S: Store> Journal<S> {
    /// Reads the table. If there is none yet, `start` fills an empty one.
    pub fn open(
        stores: Arc<Stores<S>>,
        image: u32,
        now: Time,
        start: impl FnOnce(&mut Table),
    ) -> core::result::Result<(Self, Table), OpenError> {
        let index = &stores.index;
        let size = index.size()?;
        let newest = Header::all(index)?.into_iter().next();
        let mut journal = Journal {
            stores: stores.clone(),
            image,
            generation: 0,
            snapshot: RECORDS,
            changes: RECORDS,
            end: RECORDS,
            chain: 0,
            opened: Some(now),
            newest: 0,
            buffer: Vec::new(),
            current: None,
            size,
            operations: 0,
        };
        let mut table = Table::default();
        match newest {
            Some(header) if header.image != image => return Err(OpenError::OtherImage),
            Some(header) => journal.read(&header, &mut table)?,
            // Creating a file system writes no data before its first header is complete. So if there
            // is data, but no header, then this was a file system once.
            None if stores.data.size()? > 0 || !is_new(index)? => {
                return Err(OpenError::Damaged("has no header"));
            }
            None => {
                start(&mut table);
                if journal.write_snapshot(&table)? != Safety::Safe {
                    stores.index.flush()?;
                }
            }
        }
        Ok((journal, table))
    }

    fn read(&mut self, header: &Header, table: &mut Table) -> core::result::Result<(), OpenError> {
        self.generation = header.generation;
        self.operations = header.operations;
        self.snapshot = header.snapshot;
        self.changes = header.changes();
        let mut row = Row::new(&self.stores.index, header);
        let data = self.stores.data.size()?;
        loop {
            let (is_change, time) = (row.end >= self.changes, row.time);
            if !row.next(table)? {
                break;
            }
            self.operations += u64::from(is_change);
            row.look_for_missing(data, time, is_change);
        }
        (self.end, self.chain, self.newest) = (row.end, row.chain, row.time);
        if self.end < self.changes {
            return Err(OpenError::Damaged("has an incomplete snapshot"));
        }
        if row.missing_since(table).is_some_and(|time| row.time.saturating_sub(time) > SAFE_AFTER) {
            return Err(MISSING_DATA);
        }
        // Whoever opened it now would write over them.
        if row.has_later(&self.stores.index)? {
            return Err(OpenError::Damaged("has a damaged change, and newer ones behind it"));
        }
        Ok(())
    }

    /// For files that were found in a damaged index. The snapshot has to be written next. It goes
    /// behind everything that is there, so until it is complete, nothing has changed.
    pub fn after(
        stores: Arc<Stores<S>>,
        image: u32,
        generation: u64,
        newest: Time,
    ) -> Result<Self> {
        let size = stores.index.size()?;
        Ok(Journal {
            stores,
            image,
            generation,
            snapshot: RECORDS,
            changes: RECORDS,
            end: size.max(RECORDS),
            chain: 0,
            opened: None,
            newest,
            buffer: Vec::new(),
            current: None,
            size,
            operations: 0,
        })
    }

    /// Adds an update to the current record.
    pub fn add(&mut self, update: &Update) {
        if self.current.is_none() {
            self.current = Some(self.buffer.len());
            self.buffer.extend_from_slice(&[0; RECORD_HEADER]);
            if let Some(at) = self.opened.take() {
                self.newest = self.newest.max(at);
                Update::Opened { at }.encode(&mut self.buffer);
            }
        }
        self.newest = self.newest.max(update.time().unwrap_or(0));
        update.encode(&mut self.buffer);
    }

    /// Completes the current record, which is one operation.
    pub fn finish_record(&mut self) {
        let Some(start) = self.current.take() else { return };
        self.chain = seal(self.chain, &mut self.buffer[start..]);
        self.operations += 1;
    }

    pub fn operations(&self) -> u64 {
        self.operations
    }

    pub fn has_unwritten(&self) -> bool {
        !self.buffer.is_empty()
    }

    pub fn unwritten(&self) -> usize {
        self.buffer.len()
    }

    /// Makes sure that the store has room for more records. Call this before an operation, because
    /// this is where it turns out that the storage is full.
    pub fn make_room(&mut self, len: usize) -> Result<()> {
        let needed = self.end + (self.buffer.len() + len) as u64;
        if needed > self.size {
            let size = needed.next_multiple_of(STEP);
            self.stores.index.resize(size)?;
            self.size = size;
        }
        Ok(())
    }

    /// Writes all complete records to the store. This can happen in the middle of an operation, whose
    /// own record then stays here.
    pub fn write_out(&mut self) -> Result<()> {
        // The records mention data, which has to be there first.
        self.stores.data.hand_over()?;
        let complete = self.current.unwrap_or(self.buffer.len());
        if complete > 0 {
            self.stores.index.write(self.end, &self.buffer[..complete])?;
            self.end += complete as u64;
            self.buffer.drain(..complete);
            self.current = self.current.map(|_| 0);
        }
        Ok(())
    }

    /// Whether the changes take up more space than the snapshot, and more than this.
    pub fn is_longer_than(&self, limit: u64) -> bool {
        let changes = self.end + self.buffer.len() as u64 - self.changes;
        changes > limit.max(self.changes - self.snapshot)
    }

    /// Writes the whole table, and forgets the changes that led to it. If this fails, the journal is
    /// still as it was.
    pub fn write_snapshot(&mut self, table: &Table) -> Result<Safety> {
        debug_assert!(self.current.is_none());
        let generation = self.generation + 1;
        let mut header = Header {
            generation,
            snapshot: 0,
            snapshot_size: 0,
            operations: self.operations,
            image: self.image,
        };
        records(table, self.newest, header.chain(), &mut |record| {
            header.snapshot_size += record.len() as u64;
            Ok(())
        })?;

        // Not where the current records are. They have to stay valid until the header is complete.
        // After that, the changes that follow may overwrite them.
        let size = header.snapshot_size + RECORD_HEADER as u64;
        let is_first = self.generation == 0;
        header.snapshot = match is_first || RECORDS + size <= self.snapshot {
            true => RECORDS,
            false => self.end.next_multiple_of(SECOND_HEADER),
        };
        let end = (header.snapshot + size).next_multiple_of(STEP);
        if end > self.size {
            self.stores.index.resize(end)?;
            self.size = end;
        }

        let mut position = header.snapshot;
        let mut chain = header.chain();
        let mut buffer = Vec::new();
        records(table, self.newest, chain, &mut |record| {
            chain = u32::from_le_bytes(record[4..8].try_into().unwrap());
            buffer.extend_from_slice(record);
            if buffer.len() >= 4 * SNAPSHOT_RECORD {
                self.stores.index.write(position, &buffer)?;
                position += buffer.len() as u64;
                buffer.clear();
            }
            Ok(())
        })?;
        // The zeros say that there are no changes yet, whatever was here before.
        buffer.extend_from_slice(&[0; RECORD_HEADER]);
        self.stores.index.write(position, &buffer)?;

        // The new snapshot counts from the moment when the header is there. By then, all data that
        // it mentions has to be safe, and so does the snapshot itself.
        self.stores.data.fence()?;
        self.stores.index.fence()?;
        self.stores.index.write(Header::place(generation), &header.to_bytes())?;
        // From here on, the next start uses this snapshot. So the changes that follow have to go
        // behind it, also if this fence fails.
        let safety = match self.stores.index.fence() {
            Ok(true) => Safety::Safe,
            Ok(false) => Safety::InOrder,
            Err(_) => Safety::Unknown,
        };

        self.generation = generation;
        self.snapshot = header.snapshot;
        self.changes = header.snapshot + header.snapshot_size;
        self.end = self.changes;
        self.chain = chain;
        self.buffer.clear();
        Ok(safety)
    }
}

/// Fills in the length and the checksum of a record. Returns the checksum.
fn seal(chain: u32, record: &mut [u8]) -> u32 {
    let checksum = checksum(chain, &record[RECORD_HEADER..]);
    let len = (record.len() - RECORD_HEADER) as u32;
    record[..4].copy_from_slice(&len.to_le_bytes());
    record[4..8].copy_from_slice(&checksum.to_le_bytes());
    checksum
}

/// Describes a table as a row of records.
fn records(
    table: &Table,
    newest: Time,
    mut chain: u32,
    each: &mut dyn FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    let mut record = vec![0; RECORD_HEADER];
    let mut result = Ok(());
    let mut time = Some(Update::Opened { at: newest });
    table.describe(&mut |update| {
        update.encode(&mut record);
        if let Some(time) = time.take() {
            time.encode(&mut record);
        }
        if record.len() >= SNAPSHOT_RECORD && result.is_ok() {
            chain = seal(chain, &mut record);
            result = each(&record);
            record.truncate(RECORD_HEADER);
        }
    });
    result?;
    if record.len() > RECORD_HEADER {
        seal(chain, &mut record);
        each(&record)?;
    }
    Ok(())
}

/// Whether this is the start of a snapshot that says when the newest change was.
pub fn says_newest(mut record: &[u8]) -> bool {
    matches!(Update::decode(&mut record), Some(Update::NextNode { .. }))
        && matches!(Update::decode(&mut record), Some(Update::Opened { .. }))
}

/// A snapshot and the changes after it, record by record.
pub struct Row<'a, S> {
    reader: Reader<'a, S>,
    /// Where the next record begins.
    pub end: u64,
    /// The checksum of the last one.
    chain: u32,
    /// When something was changed for the last time.
    pub time: Time,
    /// Whether everything older than `time` is from an older row. Versions before December 2026 did not
    /// write down what that needs.
    pub knows_newest: bool,
    /// The file that was written to last.
    pub last_file: Option<Node>,
    /// The blocks that the last record has given to files.
    blocks: Vec<Extent>,
    missing: Missing,
}

impl<'a, S: Store> Row<'a, S> {
    pub fn new(store: &'a S, header: &Header) -> Self {
        // Nothing is older than the first row.
        let knows_newest = header.generation == 1;
        Row { knows_newest, ..Row::at(store, header.snapshot, header.chain()) }
    }

    fn at(store: &'a S, position: u64, chain: u32) -> Self {
        Row {
            reader: Reader { store, position, buffer: Vec::new(), start: 0 },
            end: position,
            chain,
            time: 0,
            knows_newest: false,
            last_file: None,
            blocks: Vec::new(),
            missing: Missing::default(),
        }
    }

    /// The changes after a snapshot. `chain` is the checksum of its last record. `before` is the `time`
    /// and `knows_newest` of a row that leads to the same state.
    pub fn changes(store: &'a S, header: &Header, chain: u32, before: (Time, bool)) -> Self {
        let (time, knows_newest) = before;
        Row { time, knows_newest, ..Row::at(store, header.changes(), chain) }
    }

    /// Makes the changes of the next record. Returns false if there is none. After an error, the table
    /// can have some of the changes.
    pub fn next(&mut self, table: &mut Table) -> core::result::Result<bool, OpenError> {
        let Some((record, chain)) = self.reader.record(self.chain)? else { return Ok(false) };
        let mut rest = record;
        self.blocks.clear();
        self.knows_newest |= says_newest(record);
        while !rest.is_empty() {
            let update = Update::decode(&mut rest).ok_or(Damaged("has an unknown record"))?;
            table.apply(&update, &mut |_| {})?;
            self.time = self.time.max(update.time().unwrap_or(0));
            self.last_file = update.written().or(self.last_file);
            if let Update::Blocks { extent, .. } = update {
                self.blocks.push(extent);
            }
        }
        self.end += (RECORD_HEADER + record.len()) as u64;
        self.chain = chain;
        Ok(true)
    }

    /// Whether the row goes on after some damage.
    fn has_later(&self, index: &impl Store) -> Result<bool> {
        Ok(self.knows_newest && !later_records(index, self.end, self.time)?.1.is_empty())
    }

    /// Notes what the last record needs that is not in the data store. After a power failure, the end of
    /// it can be missing, but only what was written in the last seconds. `time` is the one before it.
    fn look_for_missing(&mut self, size: u64, time: Time, is_change: bool) {
        // New blocks of a file come first, and its new time in a later record.
        if self.time > time {
            self.missing.set_time(self.time);
        }
        // All data that a snapshot mentions was safe before it counted.
        let time = (!is_change).then_some(0);
        let first = (size / BLOCK) as u32;
        for extent in self.blocks.drain(..) {
            let (start, end) = (extent.block.max(first), extent.block + extent.count);
            if start < end {
                self.missing.add(start, end - start, time);
            }
        }
    }

    /// When the first block was written that is missing, and that a file still has. The data store gets
    /// shorter after files were deleted, so for all others that is right.
    fn missing_since(&self, table: &Table) -> Option<Time> {
        if self.missing.pieces.is_empty() {
            return None;
        }
        let extents = table.files().filter_map(|(_, file)| match &file.content {
            Content::Data(data) => Some(data.blocks.iter()),
            _ => None,
        });
        extents.flatten().filter_map(|extent| self.missing.since(extent)).min()
    }
}

/// Blocks behind the end of the data store, and when they were written. Other files can have had the same
/// ones before, and only the last time counts.
#[derive(Default)]
struct Missing {
    /// By the first block: how many there are, and the time. Pieces do not overlap.
    pieces: BTreeMap<u32, (u32, Option<Time>)>,
    /// Those without a time, because no record after them has said it yet.
    open: Vec<u32>,
}

impl Missing {
    fn add(&mut self, block: u32, count: u32, time: Option<Time>) {
        let end = block + count;
        let overlapping: Vec<_> = self.overlapping(block, count).collect();
        for (start, count, time) in overlapping {
            self.pieces.remove(&start);
            if start < block {
                self.pieces.insert(start, (block - start, time));
            }
            if start + count > end {
                self.pieces.insert(end, (start + count - end, time));
                if time.is_none() {
                    self.open.push(end);
                }
            }
        }
        self.pieces.insert(block, (count, time));
        if time.is_none() {
            self.open.push(block);
        }
    }

    fn overlapping(
        &self,
        block: u32,
        count: u32,
    ) -> impl Iterator<Item = (u32, u32, Option<Time>)> {
        let before = self.pieces.range(..block).next_back();
        let before = before.filter(move |&(start, (count, _))| start + count > block);
        let inside = self.pieces.range(block..block + count);
        before.into_iter().chain(inside).map(|(&start, &(count, time))| (start, count, time))
    }

    fn set_time(&mut self, now: Time) {
        for start in self.open.drain(..) {
            if let Some((_, time)) = self.pieces.get_mut(&start) {
                time.get_or_insert(now);
            }
        }
    }

    fn since(&self, extent: &Extent) -> Option<Time> {
        self.overlapping(extent.block, extent.count).filter_map(|(.., time)| time).min()
    }
}

/// Reads records one after the other, but the store in large pieces.
struct Reader<'a, S> {
    store: &'a S,
    /// Where `buffer` ends in the store.
    position: u64,
    buffer: Vec<u8>,
    /// Where the next record begins in the buffer.
    start: usize,
}

impl<S: Store> Reader<'_, S> {
    /// Returns the next record and its checksum, or nothing if there is no valid one.
    fn record(&mut self, chain: u32) -> Result<Option<(&[u8], u32)>> {
        if !self.fill(RECORD_HEADER)? {
            return Ok(None);
        }
        let number =
            |at: usize| u32::from_le_bytes(self.buffer[self.start + at..][..4].try_into().unwrap());
        let (len, expected) = (number(0) as usize, number(4));
        if len == 0 || len > LARGEST_RECORD || !self.fill(RECORD_HEADER + len)? {
            return Ok(None);
        }
        let record = &self.buffer[self.start + RECORD_HEADER..][..len];
        self.start += RECORD_HEADER + len;
        Ok((checksum(chain, record) == expected).then_some((record, expected)))
    }

    /// Makes sure that the next bytes are in the buffer. Returns false if the store ends first.
    fn fill(&mut self, len: usize) -> Result<bool> {
        if self.buffer.len() - self.start < len {
            self.buffer.drain(..self.start);
            self.start = 0;
        }
        while self.buffer.len() < len {
            let old = self.buffer.len();
            self.buffer.resize(len.max(old + STEP as usize), 0);
            let read = self.store.read(self.position, &mut self.buffer[old..])?;
            self.buffer.truncate(old + read);
            self.position += read as u64;
            if read == 0 {
                return Ok(false);
            }
        }
        Ok(true)
    }
}
