//! Files in storage that can change: the root of a container, and volumes.
//!
//! Every operation works in the same order. First it checks whether it can be done. Then it writes
//! data to blocks that nobody uses yet. Then it changes the table, and puts that into the journal as
//! one record. If Chrome is killed in between, the record is missing, and the old state is complete.
//!
//! Small amounts of data take another way: they are part of the record. This is faster, because
//! there is only one write. It is also safer. A block that is only partly written contains old data
//! as well, and that must not be lost if the power fails before the new block is on the disk. The
//! block stays in memory until the next snapshot is written, and then gets a place in the data store.

use crate::budget::Budget;
use crate::extended;
use crate::extents::{BLOCK, Extent, Run};
use crate::image::{DIRECTORY_SIZE, ImageFs, check_file, copy_target};
use crate::journal::{Journal, OpenError, Safety, Stores};
use crate::lock::Lock;
use crate::space::{Reading, Space};
use crate::store::{Store, read_to, write_from};
use crate::table::{Block, Content, File, Part, Table};
use crate::tree::{Damaged, ROOT};
use crate::update::{Header, Start, Update};
use crate::verify::verify;
use crate::watch::{EntryChange, Listener, Watches};
use alloc::boxed::Box;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::sync::Arc;
use alloc::vec;
use alloc::vec::Vec;
use core::cmp::Reverse;
use core::ops::{Bound, Range};
use core::sync::atomic::{AtomicBool, Ordering::*};
use wci_file_system::{
    Attributes, CAPABILITY, Changes, Entry, Error, FileSystem, Input, Kind, NAME_MAX, New, Node,
    Origin, Output, Owner, Position, Region, Result, Rule, Time, Watch, What, Zeros,
};

mod changes;
mod rescue;

pub use changes::{Change, Difference, IsUsual};
pub use rescue::{Gap, Loss, Rescued};

/// Files have at most this many bytes, because blocks have 32-bit numbers.
const MAX_SIZE: u64 = u32::MAX as u64 * BLOCK;

/// A write of at most this many bytes goes into the journal, if it does not end behind this place in
/// the file. For larger files, writing everything twice would take too long.
const SMALL_WRITE: u64 = 4 * BLOCK;
const SMALL_FILE: u64 = 16 * BLOCK;

/// Held blocks are written to the data store in pieces of at most this many.
const PIECE: usize = 64;

/// After writing a snapshot has failed, the next attempt comes this many operations later.
const OPERATIONS_BEFORE_RETRY: u64 = 1000;

/// When this much of the journal is not written yet, it is not worth waiting for more.
const MUCH_UNWRITTEN: usize = 64 * 1024;

/// Room in the journal that every operation needs, besides names and targets.
const RECORD_ROOM: usize = 1024;

/// How many bytes to overwrite with zeros at once.
const CLEARED: u64 = 1 << 20;

/// How many blocks of 4 KB to move to the front of the data store at once, and in one sync.
const MOVED_AT_ONCE: u32 = 64;
const MOST_MOVED: u32 = 2048;

/// When to write a snapshot. That takes a moment, and afterwards everything is safe on disk.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// When the journal has this many bytes, including the data of small writes. It is always allowed
    /// to be as long as the last snapshot.
    pub journal: u64,
    /// When this many blocks of 4 KB are held in memory.
    pub held: usize,
    /// When this many blocks were freed since the last time, because they cannot be used again
    /// before.
    pub freed: u64,
    /// When this many bytes at the end of the data store are free, the host gets them back.
    pub unused: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { journal: 8 << 20, held: 2048, freed: 16 * 1024, unused: 32 << 20 }
    }
}

/// How to open files in storage.
pub struct Options<S> {
    /// The image below, for the root of a container. Several containers can share it.
    pub image: Option<Arc<ImageFs<S>>>,
    /// Who the top directory belongs to, if it has to be created.
    pub owner: Owner,
    /// The number of the first file, if the file system has to be created. Otherwise it is the first
    /// one that is free.
    pub first_node: Option<Node>,
    /// The time. Two openings of the same store must not have the same one.
    pub now: Time,
    /// Gets the events of `watch`.
    pub listener: Option<Box<dyn Listener>>,
    pub limits: Limits,
    /// What all file systems of the host may take together.
    pub budget: Option<&'static Budget>,
    /// Whether the journal can wait for `write_out`, which the host then has to call when nothing
    /// else is going on. This saves many small writes. If Chrome is killed before that, the last
    /// changes are lost, but never only some of them.
    pub write_later: bool,
    /// What to call when the kernel does not use the file system any more, and with which number.
    /// After that, another thread can drop it at any moment.
    pub when_unused: Option<(fn(u32), u32)>,
}

impl<S: Store> Options<S> {
    /// Says which image is below. 0 means that there is none.
    fn checksum(&self) -> u32 {
        self.image.as_ref().map_or(0, |image| image.tree().checksum().max(1))
    }
}

impl<S> Default for Options<S> {
    fn default() -> Self {
        let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
        let limits = Limits::default();
        Options {
            image: None,
            owner,
            first_node: None,
            now: 0,
            listener: None,
            limits,
            budget: None,
            write_later: false,
            when_unused: None,
        }
    }
}

/// A file system in storage, with or without an image below.
///
/// A file from the image keeps its node number when it changes. Its other names therefore change
/// with it, and a directory can move without its contents.
///
/// `L` is the lock around everything that can change. It is not held while the storage makes data
/// safe, or while data is read from a store.
pub struct StoredFiles<S, L> {
    stores: Arc<Stores<S>>,
    image: Option<Arc<ImageFs<S>>>,
    state: L,
    /// Changes should go to the stores as soon as possible. See `try_write_out`.
    is_due: AtomicBool,
    when_unused: Option<(fn(u32), u32)>,
}

pub struct State<S> {
    stores: Arc<Stores<S>>,
    image: Option<Arc<ImageFs<S>>>,
    table: Table,
    journal: Journal<S>,
    space: Space,
    watches: Watches,
    limits: Limits,
    write_later: bool,
    /// How often the kernel uses each file. A directory that was removed also counts as a user of the
    /// one above: programs in there can still go up.
    uses: BTreeMap<Node, u32>,
    /// Files that have no name yet, but may get one.
    can_get_name: BTreeSet<Node>,
    /// Files whose new times are not in the journal yet. Writing to existing blocks changes nothing
    /// else, so it does not need a record of its own.
    stale: BTreeSet<Node>,
    /// Files that have become shorter in a record that is not written yet. Until it is, the store
    /// still says that they have their old contents.
    shortened: BTreeSet<Node>,
    /// No attempts to write a snapshot before this many operations.
    no_snapshot_before: u64,
    /// Counts writes to both stores, and up to which one they are safe.
    data_writes: Progress,
    index_writes: Progress,
}

#[derive(Default)]
struct Progress {
    written: u64,
    safe: u64,
}

/// What has to be made safe now. See [`State::begin_sync`].
struct Sync {
    round: u64,
    data: Option<u64>,
    index: Option<u64>,
}

/// What comes next for somebody who reads a file.
enum Piece {
    /// Some bytes of the data store.
    Stored {
        place: u64,
        len: usize,
        reading: Reading,
    },
    /// Some bytes that are still as in the image.
    Image {
        len: usize,
    },
    /// All the rest, because the file is not in the table.
    Everything,
    End,
}

/// What a check has found.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Summary {
    /// Everything that has a name.
    pub files: u64,
    /// Files without a name that are still in use.
    pub nameless: u64,
    /// Files that are new or differ from the image.
    pub changed: u64,
    /// Blocks with data.
    pub blocks: u64,
}

impl<S: Store> State<S> {
    fn open(stores: Arc<Stores<S>>, options: Options<S>) -> core::result::Result<Self, OpenError> {
        let Options { ref image, owner, first_node, now, .. } = options;
        let checksum = options.checksum();
        let first_free = image.as_ref().map_or(ROOT, |image| image.tree().count()) + 1;
        let first_node = first_node.unwrap_or(first_free).max(first_free);
        let (journal, table) = Journal::open(stores.clone(), checksum, now, |table| {
            let mut add = |update| table.apply(&update, &mut |_| {}).expect("the table is empty");
            add(Update::NextNode { node: first_node });
            if checksum == 0 {
                let Owner { permissions, owner, group } = owner;
                let kind = Kind::Directory;
                let (read, modified, changed, created) = (now, now, now, now);
                let (links, size, device) = (2, 0, 0);
                let header = Header {
                    kind,
                    permissions,
                    owner,
                    group,
                    links,
                    size,
                    device,
                    read,
                    modified,
                    changed,
                    created,
                };
                let start = Start::Directory { parent: ROOT, image: false };
                add(Update::File { node: ROOT, header, start });
            }
        })?;
        State::new(stores, options, journal, table)
    }

    fn new(
        stores: Arc<Stores<S>>,
        options: Options<S>,
        journal: Journal<S>,
        table: Table,
    ) -> core::result::Result<Self, OpenError> {
        let Options { image, listener, limits, budget, write_later, .. } = options;
        verify(&table, image.as_ref().map(|image| image.tree()))?;
        let mut state = State {
            stores,
            image,
            space: Space::default(),
            table,
            journal,
            watches: Watches::new(listener),
            limits,
            write_later,
            uses: BTreeMap::new(),
            can_get_name: BTreeSet::new(),
            stale: BTreeSet::new(),
            shortened: BTreeSet::new(),
            no_snapshot_before: 0,
            data_writes: Progress::default(),
            index_writes: Progress::default(),
        };
        // Whoever used a file without a name is gone now.
        let nameless = state.table.files().filter(|(_, file)| file.header.links == 0);
        for node in nameless.map(|(node, _)| node).collect::<Vec<_>>() {
            state.change(Update::Gone { node });
        }
        state.space =
            rescue::space_of(&state.table).ok_or(Damaged("gives the same block to two files"))?;
        if let Some(budget) = budget {
            state.space.join(budget);
        }
        // After a power failure, the end of the data can be missing.
        let end = u64::from(state.space.end()) * BLOCK;
        if state.stores.data.size()? < end {
            state.stores.data.resize(end)?;
        }
        state.finish();
        Ok(state)
    }

    // --- Looking things up --------------------------------------------------------

    fn header(&self, node: Node) -> Result<Header> {
        if let Some(file) = self.table.get(node) {
            return Ok(file.header);
        }
        let attributes = self.image()?.record(node)?.attributes();
        Ok(Header {
            kind: attributes.kind,
            permissions: attributes.permissions,
            owner: attributes.owner,
            group: attributes.group,
            links: attributes.links,
            size: attributes.size,
            device: attributes.device,
            read: attributes.read,
            modified: attributes.modified,
            changed: attributes.changed,
            created: attributes.created,
        })
    }

    fn image(&self) -> Result<&Arc<ImageFs<S>>> {
        self.image.as_ref().ok_or(Error::STALE)
    }

    fn kind(&self, node: Node) -> Result<Kind> {
        match self.table.get(node) {
            Some(file) => Ok(file.header.kind),
            None => Ok(self.image()?.record(node)?.kind()),
        }
    }

    fn check_directory(&self, node: Node) -> Result<()> {
        if self.kind(node)?.is_directory() { Ok(()) } else { Err(Error::NOT_A_DIRECTORY) }
    }

    /// Finds an ordinary name in a directory.
    fn find(&self, directory: Node, name: &[u8]) -> Result<Option<Node>> {
        if let Some(file) = self.table.get(directory) {
            let Content::Directory(content) = &file.content else {
                return Err(Error::NOT_A_DIRECTORY);
            };
            if let Some(&node) = content.entries.get(name) {
                return Ok(node);
            }
            if !content.image {
                return Ok(None);
            }
        }
        self.image()?.find(directory, name)
    }

    fn parent(&self, directory: Node) -> Result<Node> {
        match self.table.get(directory) {
            Some(File { content: Content::Directory(content), .. }) => Ok(content.parent),
            Some(_) => Err(Error::NOT_A_DIRECTORY),
            None => Ok(self.image()?.directory(directory)?.data),
        }
    }

    /// Calls `each` for the entries of the image and of the table, in one sorted list.
    fn list(
        &self,
        directory: Node,
        after: &[u8],
        each: &mut dyn FnMut(Entry) -> bool,
    ) -> Result<()> {
        self.check_directory(directory)?;
        let after = (!after.is_empty()).then_some(after);
        let content = self.table.directory(directory);
        let record = match content.is_none_or(|content| content.image) {
            true => Some(self.image()?.directory(directory)?),
            false => None,
        };
        let image = self.image.as_ref();
        let from_image = image.zip(record.as_ref()).into_iter().flat_map(|(image, record)| {
            image.tree().entries(record, after).map(|entry| (entry.name, Some(entry.node.into())))
        });
        let range = (after.map_or(Bound::Unbounded, Bound::Excluded), Bound::Unbounded);
        let from_table = content.into_iter().flat_map(|content| {
            content.entries.range::<[u8], _>(range).map(|(name, &node)| (&**name, node))
        });

        let (mut from_image, mut from_table) = (from_image.peekable(), from_table.peekable());
        loop {
            // For the same name, the table wins.
            let next = match (from_image.peek(), from_table.peek()) {
                (Some((a, _)), Some((b, _))) if a < b => from_image.next(),
                (Some((a, _)), Some((b, _))) if a == b => {
                    from_image.next();
                    from_table.next()
                }
                (Some(_), None) => from_image.next(),
                _ => from_table.next(),
            };
            match next {
                None => return Ok(()),
                Some((_, None)) => {}
                Some((name, Some(node))) => {
                    if !each(Entry { name, node, kind: self.kind(node)? }) {
                        return Ok(());
                    }
                }
            }
        }
    }

    fn is_empty(&self, directory: Node) -> Result<bool> {
        let mut is_empty = true;
        self.list(directory, b"", &mut |_| {
            is_empty = false;
            false
        })?;
        Ok(is_empty)
    }

    // --- Uses -----------------------------------------------------------------------

    fn begin_use(&mut self, node: Node) {
        if node != ROOT {
            *self.uses.entry(node).or_insert(0) += 1;
        }
    }

    fn lookup(&mut self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        self.check_directory(directory)?;
        let node = match name {
            b"." => directory,
            b".." => self.parent(directory)?,
            _ if name.len() > NAME_MAX => return Err(Error::NAME_TOO_LONG),
            _ => self.find(directory, name)?.ok_or(Error::NOT_FOUND)?,
        };
        let kind = self.kind(node)?;
        self.begin_use(node);
        Ok((node, kind))
    }

    fn release(&mut self, node: Node) {
        let mut next = Some(node);
        while let Some(node) = next {
            let Some(uses) = self.uses.get_mut(&node) else { return };
            *uses -= 1;
            if *uses > 0 {
                return;
            }
            self.uses.remove(&node);
            if self.table.get(node).is_none_or(|file| file.header.links > 0) {
                return;
            }
            next = self.table.directory(node).map(|directory| directory.parent);
            self.delete(node);
            self.finish();
        }
    }

    /// Deletes a file that has no names and no users left.
    fn delete(&mut self, node: Node) {
        if self.watches.is_watched(node) {
            let is_directory = self.kind(node).is_ok_and(Kind::is_directory);
            self.watches.itself(node, What::SelfRemoved, is_directory);
            self.watches.forget(node);
        }
        if self.table.get(node).is_some() {
            self.change(Update::Gone { node });
        }
        self.stale.remove(&node);
        self.shortened.remove(&node);
        self.can_get_name.remove(&node);
    }

    // --- Changing the table -----------------------------------------------------------

    /// Has to come first in every operation that changes something. It fails if the storage is full.
    fn prepare(&mut self, len: usize) -> Result<()> {
        if self.table.held() > 4 * self.limits.held {
            return Err(Error::NO_SPACE); // They could not move to the data store.
        }
        self.journal.make_room(RECORD_ROOM + len)
    }

    /// Changes the table, and adds the change to the current record.
    fn change(&mut self, update: Update) {
        self.journal.add(&update);
        self.change_without_record(update);
    }

    fn change_without_record(&mut self, update: Update) {
        let space = &mut self.space;
        self.table
            .apply(&update, &mut |freed| space.give_back_later(freed.block, freed.count))
            .expect("operations only make changes that fit the table");
    }

    /// Gives a file of the image its own place in the table, so that it can differ from the image. As
    /// in Docker, which copies the file, it is a new one from then on.
    fn adopt(&mut self, node: Node, now: Time) -> Result<()> {
        if self.table.get(node).is_some() {
            return Ok(());
        }
        let image = self.image()?.clone();
        let record = image.record(node)?;
        let header = Header { size: record.size, created: now, ..self.header(node)? };
        let start = match header.kind {
            Kind::File => Start::Data { image: record.size },
            Kind::Directory => Start::Directory { parent: record.data, image: true },
            Kind::Symlink => Start::Target(image.tree().link_target(&record)),
            _ => Start::Nothing,
        };
        self.change(Update::File { node, header, start });
        Ok(())
    }

    /// A directory got or lost an entry.
    fn touch(&mut self, directory: Node, now: Time, more_links: i32) -> Result<()> {
        self.adopt(directory, now)?;
        let links = self.header(directory)?.links.wrapping_add_signed(more_links);
        let changes = Changes { modified: Some(now), changed: Some(now), ..Changes::default() };
        let links = (more_links != 0).then_some(links);
        self.change(Update::Attributes { node: directory, changes, links });
        Ok(())
    }

    /// Ends an operation: everything since `prepare` becomes one record.
    fn finish(&mut self) {
        self.journal.finish_record();
        if !self.write_later || self.journal.unwritten() > MUCH_UNWRITTEN {
            // If this fails, the records stay in memory, and the next operation tries again. Only
            // `sync` promises that they are in the store.
            let _ = self.write_out();
        }
        let is_time = self.table.held() > self.limits.held
            || self.space.waiting_blocks() > self.limits.freed
            || self.journal.is_longer_than(self.limits.journal);
        let operations = self.journal.operations();
        if is_time && operations >= self.no_snapshot_before && self.write_snapshot().is_err() {
            self.no_snapshot_before = operations + OPERATIONS_BEFORE_RETRY;
        }
    }

    /// Writes the journal to the store, and what the data store has not written yet.
    fn write_out(&mut self) -> Result<()> {
        let has_records = self.journal.has_unwritten();
        self.journal.write_out()?;
        self.index_writes.written += u64::from(has_records);
        self.shortened.clear();
        Ok(())
    }

    /// Puts times into the journal that are only in memory so far.
    fn record_times(&mut self) {
        for node in core::mem::take(&mut self.stale) {
            let Some(File { header, .. }) = self.table.get(node) else { continue };
            let changes = Changes {
                read: Some(header.read),
                modified: Some(header.modified),
                changed: Some(header.changed),
                ..Changes::default()
            };
            self.journal.add(&Update::Attributes { node, changes, links: None });
        }
        self.journal.finish_record();
    }

    /// Gives all held blocks a place in the data store, and returns what has changed. No record says
    /// so yet. If this fails, nothing has changed.
    fn store_held(&mut self) -> Result<Vec<(Node, Extent)>> {
        let mut extents = Vec::new();
        let result = self.copy_held(&mut extents);
        for &(node, extent) in &extents {
            match result {
                Ok(()) => self.change_without_record(Update::Blocks { node, extent }),
                Err(_) => self.space.give_back(extent.block, extent.count),
            }
        }
        result.map(|()| extents)
    }

    /// Writes the held blocks to new places in the data store.
    fn copy_held(&mut self, extents: &mut Vec<(Node, Extent)>) -> Result<()> {
        let mut pieces: Vec<(Node, u32, Vec<u8>)> = Vec::new();
        for (node, file) in self.table.files() {
            let Content::Data(data) = &file.content else { continue };
            for (&at, block) in &data.held {
                match pieces.last_mut() {
                    Some((last, start, piece))
                        if *last == node
                            && *start + (piece.len() / block.len()) as u32 == at
                            && piece.len() < PIECE * block.len() =>
                    {
                        piece.extend_from_slice(&block[..]);
                    }
                    _ => pieces.push((node, at, block.to_vec())),
                }
            }
        }
        for (node, mut at, piece) in pieces {
            let mut piece = &piece[..];
            while !piece.is_empty() {
                let wanted = (piece.len() as u64 / BLOCK) as u32;
                let (block, count) = self.space.take_promised(wanted).ok_or(Error::NO_SPACE)?;
                extents.push((node, Extent { at, block, count }));
                let (now, rest) = piece.split_at((u64::from(count) * BLOCK) as usize);
                self.stores.data.write(u64::from(block) * BLOCK, now)?;
                self.data_writes.written += 1;
                at += count;
                piece = rest;
            }
        }
        Ok(())
    }

    fn write_snapshot(&mut self) -> Result<()> {
        self.end_row()?;
        let (data, index) = (self.data_writes.written, self.index_writes.written);
        let round = self.space.begin_round();
        let safety = self.journal.write_snapshot(&self.table)?;
        // It is enough if the snapshot becomes safe before anything is written to these blocks.
        if safety != Safety::Unknown {
            self.finish_round(round);
        }
        self.stale.clear();
        self.shortened.clear();
        if safety == Safety::Safe {
            (self.data_writes.safe, self.index_writes.safe) = (data, index);
        } else {
            self.index_writes.written += 1;
        }
        Ok(())
    }

    /// Brings the journal to where a new snapshot begins. If that one is damaged later, this row and the
    /// changes after the snapshot still say everything (see [`rescue`]). And if it cannot be written,
    /// the journal goes on, and has to know where the held blocks are now.
    fn end_row(&mut self) -> Result<()> {
        let moved = self.store_held()?;
        self.record_times();
        // The row can already have promised what is in these blocks. So they have to be safe first.
        let result = self.stores.data.fence();
        for &(node, extent) in &moved {
            self.journal.add(&Update::Blocks { node, extent });
        }
        self.journal.finish_record();
        result?;
        // The snapshot itself does not need this, and it may find room where the row does not.
        let _ = self.journal.make_room(0).and_then(|()| self.write_out());
        Ok(())
    }

    /// Returns what has to be made safe, which happens without the lock.
    fn begin_sync(&mut self) -> Result<Sync> {
        self.write_out()?;
        let what =
            |progress: &Progress| (progress.written > progress.safe).then_some(progress.written);
        let (data, index) = (what(&self.data_writes), what(&self.index_writes));
        Ok(Sync { round: self.space.begin_round(), data, index })
    }

    fn finish_sync(&mut self, sync: Sync) {
        for (progress, done) in
            [(&mut self.data_writes, sync.data), (&mut self.index_writes, sync.index)]
        {
            progress.safe = progress.safe.max(done.unwrap_or(0));
        }
        self.finish_round(sync.round);
    }

    /// Moves what is at the end of the data store into free places before it, so that the store can become
    /// shorter. After `rm -rf node_modules`, some small files that are newer would keep all of the room
    /// otherwise. This does only a part of it, because nobody else can use the files in the meantime. Its
    /// changes lead to another sync, which goes on.
    fn move_down(&mut self) -> Result<()> {
        let (end, free) = (self.space.end(), self.space.free_blocks());
        if u64::from(free) * BLOCK < self.limits.unused || free < end / 8 {
            return Ok(());
        }
        // There is a free place before this for everything that is behind it.
        let top = end - free;
        let mut behind: Vec<(Node, Extent)> = Vec::new();
        for (node, file) in self.table.files() {
            let Content::Data(data) = &file.content else { continue };
            for extent in data.blocks.iter().filter(|extent| extent.block + extent.count > top) {
                let skipped = top.saturating_sub(extent.block);
                behind.push((
                    node,
                    Extent {
                        at: extent.at + skipped,
                        block: extent.block + skipped,
                        count: extent.count - skipped,
                    },
                ));
            }
        }
        behind.sort_unstable_by_key(|(_, extent)| Reverse(extent.block));

        let mut moved: Vec<(Node, Extent)> = Vec::new();
        let result = self.copy_down(&behind, top, &mut moved);
        // A power failure must not leave the index with the new places and the disk without the data.
        if let Err(error) = result.and_then(|()| self.stores.data.fence().map(|_| ())) {
            moved.iter().for_each(|(_, extent)| self.space.give_back(extent.block, extent.count));
            return Err(error);
        }
        for (index, &(node, extent)) in moved.iter().enumerate() {
            if let Err(error) = self.prepare(0) {
                let rest = &moved[index..];
                rest.iter()
                    .for_each(|(_, extent)| self.space.give_back(extent.block, extent.count));
                self.finish();
                return Err(error);
            }
            let image = self.table.data(node).map_or(0, |data| data.image);
            // Both are in one record, so there is no moment without the data.
            self.change(Update::Hole { node, at: extent.at, count: extent.count, image });
            self.change(Update::Blocks { node, extent });
            self.journal.finish_record();
        }
        self.finish();
        Ok(())
    }

    /// Copies some of these to the first free places, and adds to `moved` where they are now.
    fn copy_down(
        &mut self,
        behind: &[(Node, Extent)],
        top: u32,
        moved: &mut Vec<(Node, Extent)>,
    ) -> Result<()> {
        let mut buffer = vec![0; MOVED_AT_ONCE as usize * BLOCK as usize];
        let mut left = MOST_MOVED;
        for &(node, Extent { at, block, count }) in behind {
            let mut done = 0;
            while done < count && left > 0 {
                let wanted = (count - done).min(MOVED_AT_ONCE).min(left);
                let Some((to, taken)) = self.space.take_first(wanted, top) else { return Ok(()) };
                moved.push((node, Extent { at: at + done, block: to, count: taken }));
                let piece = &mut buffer[..taken as usize * BLOCK as usize];
                let read = self.stores.data.read(u64::from(block + done) * BLOCK, piece)?;
                piece[read..].fill(0);
                self.stores.data.write(u64::from(to) * BLOCK, piece)?;
                self.data_writes.written += 1;
                (done, left) = (done + taken, left - taken);
            }
        }
        Ok(())
    }

    /// Gives room back to the host behind the last block of all files. The changes that have freed it have
    /// to be on their way to the disk, with a fence behind them.
    fn give_room_back(&mut self) {
        let end = u64::from(self.space.end()) * BLOCK;
        let is_worth_it = |size: u64| size.saturating_sub(end) >= self.limits.unused;
        if self.stores.data.size().is_ok_and(is_worth_it) {
            self.stores.data.shrink(end);
        }
    }

    /// Makes blocks usable again that were freed up to this round.
    fn finish_round(&mut self, round: u64) {
        let data = &self.stores.data;
        self.space.finish_round(round, |block, count| {
            data.discard(u64::from(block) * BLOCK, u64::from(count) * BLOCK);
        });
    }

    // --- Names ------------------------------------------------------------------------

    fn check_name(name: &[u8]) -> Result<()> {
        if name.len() > NAME_MAX {
            return Err(Error::NAME_TOO_LONG);
        }
        if matches!(name, b"" | b"." | b"..") || name.contains(&b'/') || name.contains(&0) {
            return Err(Error::INVALID);
        }
        Ok(())
    }

    /// Fails unless a directory can get a new entry with this name.
    fn check_free(&self, directory: Node, name: &[u8]) -> Result<()> {
        Self::check_name(name)?;
        if self.find(directory, name)?.is_some() {
            return Err(Error::EXISTS);
        }
        self.check_alive(directory)
    }

    /// A directory that was removed can still be in use, but it cannot get new entries.
    fn check_alive(&self, directory: Node) -> Result<()> {
        if self.header(directory)?.links == 0 { Err(Error::NOT_FOUND) } else { Ok(()) }
    }

    /// Takes a name out of a directory that is in the table.
    fn remove_name(&mut self, directory: Node, name: &[u8]) -> Result<()> {
        let content = self.table.directory(directory).ok_or(Error::NOT_A_DIRECTORY)?;
        if content.image && self.image()?.find(directory, name)?.is_some() {
            self.change(Update::Entry { directory, name, node: None });
        } else {
            self.change(Update::NoEntry { directory, name });
        }
        Ok(())
    }

    /// A file has lost one of its names.
    fn lose_name(&mut self, node: Node, now: Time) -> Result<()> {
        let Header { kind, links, .. } = self.header(node)?;
        // A directory has only one name, and its other links come from inside.
        let links = if kind.is_directory() { 0 } else { links - 1 };
        if links == 0 && !self.uses.contains_key(&node) {
            self.delete(node);
            return Ok(());
        }
        if kind.is_directory() {
            self.begin_use(self.parent(node)?);
        }
        self.adopt(node, now)?;
        let changes = Changes { changed: Some(now), ..Changes::default() };
        self.change(Update::Attributes { node, changes, links: Some(links) });
        Ok(())
    }

    fn create(
        &mut self,
        directory: Node,
        name: &[u8],
        new: New,
        owner: Owner,
        now: Time,
    ) -> Result<Node> {
        self.check_free(directory, name)?;
        let target = if let New::Symlink(target) = new { target } else { b"" };
        self.prepare(name.len() + target.len())?;

        let is_directory = new.kind().is_directory();
        let start = match new {
            New::File => Start::Data { image: 0 },
            New::Directory => Start::Directory { parent: directory, image: false },
            New::Symlink(target) => Start::Target(target),
            _ => Start::Nothing,
        };
        self.touch(directory, now, is_directory.into())?;
        let node = self.add_file(new, start, if is_directory { 2 } else { 1 }, owner, now);
        self.change(Update::Entry { directory, name, node: Some(node) });
        self.finish();

        self.watches.add_place(directory, name, node);
        self.watches.entry(directory, name, What::Created, 0, is_directory);
        Ok(node)
    }

    /// Adds a new file to the table, and begins a use of it.
    fn add_file(&mut self, new: New, start: Start, links: u32, owner: Owner, now: Time) -> Node {
        let node = self.table.next_node();
        let header = Header {
            kind: new.kind(),
            permissions: owner.permissions & 0o7777,
            owner: owner.owner,
            group: owner.group,
            links,
            size: if let New::Symlink(target) = new { target.len() as u64 } else { 0 },
            device: match new {
                New::CharDevice(device) | New::BlockDevice(device) => device,
                _ => 0,
            },
            read: now,
            modified: now,
            changed: now,
            created: now,
        };
        self.change(Update::File { node, header, start });
        self.begin_use(node);
        node
    }

    fn create_nameless(
        &mut self,
        directory: Node,
        owner: Owner,
        can_get_name: bool,
        now: Time,
    ) -> Result<Node> {
        if self.image.is_some() {
            return Err(Error::NOT_SUPPORTED); // As in the root of Docker's containers.
        }
        self.check_directory(directory)?;
        self.stage(owner, can_get_name, now)
    }

    fn stage(&mut self, owner: Owner, can_get_name: bool, now: Time) -> Result<Node> {
        self.prepare(0)?;
        let node = self.add_file(New::File, Start::Data { image: 0 }, 0, owner, now);
        if can_get_name {
            self.can_get_name.insert(node);
        }
        self.finish();
        Ok(node)
    }

    fn link(&mut self, node: Node, directory: Node, name: &[u8], now: Time) -> Result<()> {
        let Header { kind, links, .. } = self.header(node)?;
        if kind.is_directory() {
            return Err(Error::NOT_PERMITTED);
        }
        self.check_free(directory, name)?;
        if links == 0 && !self.can_get_name.contains(&node) {
            return Err(Error::NOT_FOUND);
        }
        self.prepare(name.len())?;
        self.can_get_name.remove(&node);
        self.touch(directory, now, 0)?;
        self.adopt(node, now)?;
        let changes = Changes { changed: Some(now), ..Changes::default() };
        self.change(Update::Attributes { node, changes, links: Some(links + 1) });
        self.change(Update::Entry { directory, name, node: Some(node) });
        self.finish();

        self.watches.itself(node, What::Attributes, false);
        self.watches.add_place(directory, name, node);
        self.watches.entry(directory, name, What::Created, 0, false);
        Ok(())
    }

    fn remove(
        &mut self,
        directory: Node,
        name: &[u8],
        is_directory: bool,
        now: Time,
    ) -> Result<()> {
        Self::check_name(name)?;
        let node = self.find(directory, name)?.ok_or(Error::NOT_FOUND)?;
        match (is_directory, self.kind(node)?.is_directory()) {
            (true, false) => return Err(Error::NOT_A_DIRECTORY),
            (false, true) => return Err(Error::IS_A_DIRECTORY),
            (true, true) if !self.is_empty(node)? => return Err(Error::NOT_EMPTY),
            _ => {}
        }
        // Even if the storage is full, it must be possible to delete something.
        let _ = self.prepare(name.len());
        self.touch(directory, now, -i32::from(is_directory))?;
        self.remove_name(directory, name)?;
        self.watches.remove_place(directory, name, node);
        if !is_directory {
            self.watches.itself(node, What::Attributes, false);
        }
        self.lose_name(node, now)?;
        // As on Linux, whoever watches the file itself hears first that it is gone.
        self.watches.entry_with(EntryChange {
            directory,
            name,
            what: What::Removed,
            cookie: 0,
            is_directory,
            replaced: false,
            child: Some(node),
        });
        self.finish();
        Ok(())
    }

    fn rename(
        &mut self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
        must_be_new: bool,
    ) -> Result<()> {
        Self::check_name(from)?;
        Self::check_name(to)?;
        let node = self.find(from_directory, from)?.ok_or(Error::NOT_FOUND)?;
        let replaced = self.find(to_directory, to)?;
        self.check_alive(to_directory)?;
        self.check_not_inside(to_directory, node)?;
        let is_directory = self.kind(node)?.is_directory();
        if let Some(replaced) = replaced {
            if must_be_new {
                return Err(Error::EXISTS);
            }
            if replaced == node {
                return Ok(()); // Two names of the same file: nothing to do.
            }
            match (is_directory, self.kind(replaced)?.is_directory()) {
                (true, false) => return Err(Error::NOT_A_DIRECTORY),
                (false, true) => return Err(Error::IS_A_DIRECTORY),
                (true, true) if !self.is_empty(replaced)? => return Err(Error::NOT_EMPTY),
                _ => {}
            }
        }
        self.prepare(from.len() + to.len())?;

        // The number of directories in each directory.
        let moves = is_directory && from_directory != to_directory;
        let from_links = -i32::from(is_directory && (moves || replaced.is_some()));
        self.touch(from_directory, now, from_links)?;
        if from_directory != to_directory {
            self.touch(to_directory, now, i32::from(is_directory && replaced.is_none()))?;
        }
        self.remove_name(from_directory, from)?;
        self.put_at((to_directory, to), node, now)?;
        self.report_move(node, (from_directory, from), (to_directory, to), replaced);
        if let Some(replaced) = replaced {
            self.lose_name(replaced, now)?;
        }
        self.finish();
        Ok(())
    }

    /// Two entries change places.
    fn exchange(
        &mut self,
        (from_directory, from): (Node, &[u8]),
        (to_directory, to): (Node, &[u8]),
        now: Time,
    ) -> Result<()> {
        Self::check_name(from)?;
        Self::check_name(to)?;
        let first = self.find(from_directory, from)?.ok_or(Error::NOT_FOUND)?;
        let second = self.find(to_directory, to)?.ok_or(Error::NOT_FOUND)?;
        if first == second {
            return Ok(());
        }
        self.check_not_inside(to_directory, first)?;
        self.check_not_inside(from_directory, second)?;
        self.prepare(from.len() + to.len())?;

        let directories = |node| self.kind(node).map(|kind| i32::from(kind.is_directory()));
        let more = directories(second)? - directories(first)?;
        if from_directory == to_directory {
            self.touch(from_directory, now, 0)?;
        } else {
            self.touch(from_directory, now, more)?;
            self.touch(to_directory, now, -more)?;
        }
        self.put_at((to_directory, to), first, now)?;
        self.put_at((from_directory, from), second, now)?;
        self.report_move(first, (from_directory, from), (to_directory, to), None);
        self.report_move(second, (to_directory, to), (from_directory, from), None);
        self.finish();
        Ok(())
    }

    /// Fails if a directory would move into itself.
    fn check_not_inside(&self, directory: Node, moved: Node) -> Result<()> {
        let mut above = directory;
        while above != ROOT && self.kind(moved)?.is_directory() {
            if above == moved {
                return Err(Error::INVALID);
            }
            above = self.parent(above)?;
        }
        Ok(())
    }

    /// Gives a file that has moved its new place. The directory is in the table already.
    fn put_at(&mut self, (directory, name): (Node, &[u8]), node: Node, now: Time) -> Result<()> {
        self.change(Update::Entry { directory, name, node: Some(node) });
        self.adopt(node, now)?;
        let changes = Changes { changed: Some(now), ..Changes::default() };
        self.change(Update::Attributes { node, changes, links: None });
        if self.table.directory(node).is_some_and(|moved| moved.parent != directory) {
            self.change(Update::Parent { directory: node, parent: directory });
        }
        Ok(())
    }

    /// Tells the watches that a file has moved, and maybe taken the place of another one.
    fn report_move(
        &mut self,
        node: Node,
        (from_directory, from): (Node, &[u8]),
        (to_directory, to): (Node, &[u8]),
        replaced: Option<Node>,
    ) {
        if !self.watches.has_listener() {
            return;
        }
        let is_directory = self.kind(node).is_ok_and(Kind::is_directory);
        self.watches.remove_place(from_directory, from, node);
        if let Some(replaced) = replaced {
            self.watches.remove_place(to_directory, to, replaced);
        }
        self.watches.add_place(to_directory, to, node);
        let cookie = self.watches.new_cookie();
        self.watches.entry_with(EntryChange {
            directory: from_directory,
            name: from,
            what: What::MovedFrom,
            cookie,
            is_directory,
            replaced: false,
            child: Some(node),
        });
        self.watches.entry_with(EntryChange {
            directory: to_directory,
            name: to,
            what: What::MovedTo,
            cookie,
            is_directory,
            replaced: replaced.is_some(),
            child: Some(node),
        });
        if let Some(replaced) = replaced {
            self.watches.itself(replaced, What::Attributes, is_directory);
        }
        self.watches.itself(node, What::SelfMoved, is_directory);
    }

    // --- Attributes and data --------------------------------------------------------------

    fn attributes(&self, node: Node) -> Result<Attributes> {
        let Some(File { header, content, .. }) = self.table.get(node) else {
            return Ok(self.image()?.record(node)?.attributes());
        };
        let blocks = match content {
            Content::Data(data) => {
                data.blocks.count() + data.held.len() as u64 + data.blocks_from_image()
            }
            Content::Directory(_) => 1,
            _ => 0,
        };
        Ok(Attributes {
            kind: header.kind,
            permissions: header.permissions,
            owner: header.owner,
            group: header.group,
            links: header.links,
            size: if header.kind.is_directory() { DIRECTORY_SIZE } else { header.size },
            blocks: blocks * (BLOCK / 512),
            device: header.device,
            read: header.read,
            modified: header.modified,
            changed: header.changed,
            created: header.created,
        })
    }

    fn origin(&self, node: Node) -> Option<Origin> {
        let image = self.image().ok()?;
        let record = image.data_of(node)?;
        let size = record.size;
        let is_same = match self.table.get(node) {
            None => true,
            Some(File { header, content: Content::Data(data), .. }) => {
                let is_whole = data.image == size && header.size == size;
                is_whole && data.held.is_empty() && data.blocks.count() == 0
            }
            Some(_) => false,
        };
        is_same.then(|| image.origin_of(&record)).flatten()
    }

    fn set_attributes(&mut self, node: Node, changes: &Changes) -> Result<()> {
        let mut changes = *changes;
        changes.permissions = changes.permissions.map(|permissions| permissions & 0o7777);
        let only_read = Changes { read: changes.read, ..Changes::default() } == changes;
        if only_read {
            // Reading a file must not write to storage every time. If the file is as in the image,
            // the time is not even remembered. Docker does the same.
            if self.table.get(node).is_some() {
                self.change_without_record(Update::Attributes { node, changes, links: None });
                self.stale.insert(node);
            }
            return self.header(node).map(drop);
        }
        self.change_attributes(node, changes)?;
        let what = if changes.size.is_some() { What::Written } else { What::Attributes };
        let is_directory = self.kind(node)?.is_directory();
        self.watches.file(node, what, is_directory);
        Ok(())
    }

    fn change_attributes(&mut self, node: Node, changes: Changes) -> Result<()> {
        let result = self.update_attributes(node, changes);
        self.finish();
        result
    }

    /// One step of an operation that ends with `finish`, also if this fails.
    fn update_attributes(&mut self, node: Node, changes: Changes) -> Result<()> {
        let Header { kind, size, .. } = self.header(node)?;
        if changes.size.is_some() {
            check_file(kind)?;
        }
        if changes.size.is_some_and(|new| new > MAX_SIZE) {
            return Err(Error::TOO_LARGE);
        }
        self.prepare(0)?;
        self.adopt(node, changes.changed.unwrap_or(0))?;
        if changes.size.is_some() || changes.owner.is_some() || changes.group.is_some() {
            self.remove_capability(node)?;
        }
        if let Some(new) = changes.size {
            if new > size {
                self.clear_behind_end(node, size, new)?;
            } else if new < size {
                let image = self.table.data(node).map_or(0, |data| data.image).min(new);
                let from = new.div_ceil(BLOCK) as u32;
                self.change(Update::Cut { node, from, image });
                self.shortened.insert(node);
            }
        }
        self.change(Update::Attributes { node, changes, links: None });
        Ok(())
    }

    /// Whatever is behind the end of a file in its last block does not count, until the file
    /// becomes longer. Then it has to be zeros.
    fn clear_behind_end(&mut self, node: Node, size: u64, until: u64) -> Result<()> {
        let offset = size % BLOCK;
        let Some(data) = self.table.data(node).filter(|_| offset > 0) else { return Ok(()) };
        if let Run::Blocks { block, .. } = data.blocks.find((size / BLOCK) as u32) {
            let len = (until - size).min(BLOCK - offset) as usize;
            self.prepare_overwrite(node)?;
            self.stores
                .data
                .write(u64::from(block) * BLOCK + offset, &[0; BLOCK as usize][..len])?;
            self.data_writes.written += 1;
        }
        Ok(())
    }

    /// Has to come before every write to a block that a file already has. If the file was longer, and
    /// the store does not know yet that it no longer is, then the store must learn that first.
    fn prepare_overwrite(&mut self, node: Node) -> Result<()> {
        if self.shortened.contains(&node) { self.write_out() } else { Ok(()) }
    }

    /// Reads what is in memory, and says where to read the next piece. After that, `position` is where
    /// this piece begins.
    fn read(&mut self, node: Node, position: &mut u64, to: &mut dyn Output) -> Result<Piece> {
        let Some(File { header, content, .. }) = self.table.get(node) else {
            return Ok(Piece::Everything);
        };
        check_file(header.kind)?;
        let Content::Data(data) = content else { return Err(Error::INVALID) };
        let end = header.size.min(position.saturating_add(to.room() as u64));
        while *position < end {
            let offset = *position % BLOCK;
            let up_to = |count: u32| (end - *position).min(u64::from(count) * BLOCK - offset);
            let len = match data.part((*position / BLOCK) as u32) {
                Part::Held(block) => {
                    let len = up_to(1);
                    to.write(&block[offset as usize..][..len as usize])?;
                    len
                }
                Part::Stored { block, count } => {
                    let place = u64::from(block) * BLOCK + offset;
                    let (len, reading) = (up_to(count) as usize, self.space.begin_to_read());
                    return Ok(Piece::Stored { place, len, reading });
                }
                Part::Image { count } if *position < data.image => {
                    let len = up_to(count).min(data.image - *position) as usize;
                    return Ok(Piece::Image { len });
                }
                Part::Image { count } | Part::Nothing { count } => {
                    let len = up_to(count);
                    to.write_zeros(len as usize)?;
                    len
                }
            };
            *position += len;
        }
        Ok(Piece::End)
    }

    fn write(
        &mut self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
    ) -> Result<Range<u64>> {
        let result = self.write_data(node, position, from, now);
        self.finish();
        if result.as_ref().is_ok_and(|written| !written.is_empty()) {
            self.watches.file(node, What::Written, false);
        }
        result
    }

    /// Everything about this is in one record, and none of the old data is overwritten. So a crash
    /// leaves the old contents or the new ones. If the storage is full, the old ones stay.
    fn replace(&mut self, node: Node, from: &mut dyn Input, now: Time) -> Result<()> {
        let result = self.replace_data(node, from, now);
        self.finish();
        result?;
        self.watches.file(node, What::Written, false);
        Ok(())
    }

    fn replace_data(&mut self, node: Node, from: &mut dyn Input, now: Time) -> Result<()> {
        check_file(self.header(node)?.kind)?;
        let size = from.left() as u64;
        if size > MAX_SIZE {
            return Err(Error::TOO_LARGE);
        }
        self.prepare(0)?;
        self.adopt(node, now)?;
        self.remove_capability(node)?;
        let mut updates: Vec<(u32, Box<Block>)> = Vec::new();
        let mut new = Vec::new();
        if size <= SMALL_WRITE {
            self.prepare((size.div_ceil(BLOCK) * (BLOCK + 32)) as usize)?;
            if !self.space.may_take(self.table.held() + size.div_ceil(BLOCK) as usize) {
                return Err(Error::NO_SPACE);
            }
            for at in 0..size.div_ceil(BLOCK) as u32 {
                let mut block = Box::new([0; BLOCK as usize]);
                from.read(&mut block[..(size - u64::from(at) * BLOCK).min(BLOCK) as usize])?;
                updates.push((at, block));
            }
        } else {
            // How many pieces there will be depends on what is free. Each has a small update.
            self.prepare(size.div_ceil(BLOCK) as usize * 32)?;
            if let Err(error) = self.store_new(size, from, &mut new) {
                for extent in new {
                    self.space.give_back(extent.block, extent.count);
                }
                return Err(error);
            }
        }
        self.install_data(node, size, updates, new, now);
        Ok(())
    }

    fn replace_from(&mut self, node: Node, staged: Node, now: Time) -> Result<()> {
        check_file(self.header(node)?.kind)?;
        let Header { size, links, .. } = self.header(staged)?;
        let data = self.table.data(staged).ok_or(Error::INVALID)?;
        if node == staged || links != 0 || data.image != 0 {
            return Err(Error::INVALID);
        }
        let held = data.held.iter().map(|(&at, block)| (at, block.clone())).collect::<Vec<_>>();
        let count = data.blocks.iter().count();
        let room = count * 32 + held.len() * (BLOCK as usize + 32);
        self.prepare(room + self.extended(node)?.len())?;
        self.adopt(node, now)?;
        self.remove_capability(node)?;

        // Record the transfer as a cut and a replacement in the same record. The blocks of
        // the staging file stay in use, so they must not go back to the free list.
        let cut = Update::Cut { node: staged, from: 0, image: 0 };
        let mut blocks = Vec::with_capacity(count);
        self.journal.add(&cut);
        self.table.apply(&cut, &mut |extent| blocks.push(extent)).expect("a staged file");
        let changes = Changes { size: Some(0), ..Changes::default() };
        self.change(Update::Attributes { node: staged, changes, links: None });
        self.install_data(node, size, held, blocks, now);
        Ok(())
    }

    fn install_data(
        &mut self,
        node: Node,
        size: u64,
        updates: Vec<(u32, Box<Block>)>,
        new: Vec<Extent>,
        now: Time,
    ) {
        self.change(Update::Cut { node, from: 0, image: 0 });
        for (at, block) in &updates {
            self.change(Update::Hold { node, at: *at, data: &block[..] });
        }
        for extent in new {
            self.change(Update::Blocks { node, extent });
        }
        let changes = Changes {
            size: Some(size),
            modified: Some(now),
            changed: Some(now),
            ..Changes::default()
        };
        self.change(Update::Attributes { node, changes, links: None });
    }

    /// Writes data to blocks that no file has. The end of the last one gets zeros.
    fn store_new(&mut self, size: u64, from: &mut dyn Input, new: &mut Vec<Extent>) -> Result<()> {
        let mut at = 0;
        while u64::from(at) * BLOCK < size {
            let left = size - u64::from(at) * BLOCK;
            let wanted = left.div_ceil(BLOCK) as u32;
            let goal = new.last().map(|last| last.block + last.count);
            let (block, count) = self.space.take(wanted, goal).ok_or(Error::NO_SPACE)?;
            new.push(Extent { at, block, count });
            let (place, len) = (u64::from(block) * BLOCK, left.min(u64::from(count) * BLOCK));
            if (write_from(&self.stores.data, place, from, len as usize)? as u64) < len {
                return Err(Error::NO_SPACE);
            }
            let rest = u64::from(count) * BLOCK - len;
            if rest > 0 {
                self.stores.data.write(place + len, &[0; BLOCK as usize][..rest as usize])?;
            }
            self.data_writes.written += 1;
            at += count;
        }
        Ok(())
    }

    /// One step of an operation that ends with `finish`, also if this fails.
    fn write_data(
        &mut self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
    ) -> Result<Range<u64>> {
        let Header { kind, size, .. } = self.header(node)?;
        check_file(kind)?;
        let start = match position {
            Position::At(position) => position,
            Position::End => size,
        };
        let all = from.left() as u64;
        if all == 0 {
            return Ok(start..start);
        }
        if start >= MAX_SIZE {
            return Err(Error::TOO_LARGE);
        }
        let end = start.saturating_add(all).min(MAX_SIZE);
        self.prepare(0)?;
        self.adopt(node, now)?;
        self.remove_capability(node)?;
        if start > size {
            self.clear_behind_end(node, size, start)?;
        }

        let is_small = end - start <= SMALL_WRITE && end <= SMALL_FILE;
        let mut new = Vec::new();
        let mut has_held = false;
        let mut position = start;
        while position < end {
            let data = self.table.data(node).ok_or(Error::INVALID)?;
            let holds = match data.part((position / BLOCK) as u32) {
                Part::Held(_) => true,
                Part::Stored { .. } => false,
                // The rest of a block that is written only partly has to come from somewhere.
                _ => is_small || !position.is_multiple_of(BLOCK) || end - position < BLOCK,
            };
            has_held |= holds;
            let piece = match holds {
                true => self.hold_piece(node, size, position, end, from),
                false => self.write_piece(node, position, end, from, &mut new),
            };
            match piece {
                Ok(len) => position += len,
                // What was written up to here counts.
                Err(_) if position > start => break,
                Err(error) => return Err(error),
            }
            if all - from.left() as u64 > position - start {
                break; // The storage is full. What it did not take is missing from `from` now.
            }
        }

        let grows = position > size;
        let changes = Changes {
            size: grows.then_some(position),
            modified: Some(now),
            changed: Some(now),
            ..Changes::default()
        };
        let update = Update::Attributes { node, changes, links: None };
        if new.is_empty() && !has_held && !grows {
            self.change_without_record(update);
            self.stale.insert(node);
        } else {
            new.into_iter().for_each(|extent| self.change(Update::Blocks { node, extent }));
            self.change(update);
        }
        Ok(start..position)
    }

    /// Writes up to the end of a block, and keeps the block in memory. Its data goes into the journal.
    fn hold_piece(
        &mut self,
        node: Node,
        size: u64,
        position: u64,
        end: u64,
        from: &mut dyn Input,
    ) -> Result<u64> {
        let at = (position / BLOCK) as u32;
        let offset = position % BLOCK;
        let start = position - offset;
        let len = (end - position).min(BLOCK - offset);
        // This has to fail before it takes anything from the program.
        self.journal.make_room(RECORD_ROOM + BLOCK as usize)?;
        let data = self.table.data(node).ok_or(Error::INVALID)?;
        let from_image = data.image;
        let is_held = data.held.contains_key(&at);
        // Held blocks have no place yet, but they will need one.
        if !is_held && !self.space.may_take(self.table.held() + 1) {
            return Err(Error::NO_SPACE);
        }

        let mut block = [0; BLOCK as usize];
        if !is_held && len < BLOCK && start < from_image {
            // The rest of the block is what the file had there before.
            let old = (from_image - start).min(BLOCK) as usize;
            let image = self.image()?;
            image.read_data(&image.record(node)?, start, &mut &mut block[..old], old)?;
        }
        let new = offset as usize..(offset + len) as usize;
        from.read(&mut block[new.clone()])?;
        if is_held {
            self.change(Update::Bytes { node, at, offset: offset as u32, data: &block[new] });
        } else {
            let used = size.max(position + len).min(start + BLOCK) - start;
            self.change(Update::Hold { node, at, data: &block[..used as usize] });
        }
        Ok(len)
    }

    /// Writes as many whole blocks as fit into one place in the data store, or to blocks that the
    /// file already has there. New blocks go to `new`. Returns how many bytes that was.
    fn write_piece(
        &mut self,
        node: Node,
        position: u64,
        end: u64,
        from: &mut dyn Input,
        new: &mut Vec<Extent>,
    ) -> Result<u64> {
        let at = (position / BLOCK) as u32;
        let offset = position % BLOCK;
        let data = self.table.data(node).ok_or(Error::INVALID)?;
        let free = match data.part(at) {
            Part::Stored { block, count } => {
                let len = (end - position).min(u64::from(count) * BLOCK - offset);
                self.prepare_overwrite(node)?;
                let place = u64::from(block) * BLOCK + offset;
                let written = write_from(&self.stores.data, place, from, len as usize)?;
                self.data_writes.written += 1;
                return Ok(written as u64);
            }
            Part::Image { count } | Part::Nothing { count } => count,
            Part::Held(_) => return Err(Error::INVALID),
        };
        // If possible, a file continues where it ended.
        let goal = match (new.last(), at.checked_sub(1).map(|before| data.blocks.find(before))) {
            (Some(last), _) if last.end() == at => Some(last.block + last.count),
            (_, Some(Run::Blocks { block, .. })) => Some(block + 1),
            _ => None,
        };
        let wanted = ((end - position) / BLOCK).min(free.into()) as u32;
        let (block, count) = self.space.take(wanted, goal).ok_or(Error::NO_SPACE)?;
        let (place, len) = (u64::from(block) * BLOCK, u64::from(count) * BLOCK);
        let result = write_from(&self.stores.data, place, from, len as usize);
        // If the storage took only a part, the last block may be incomplete, and does not count.
        let taken = result.map_or(0, |written| (written as u64 / BLOCK) as u32);
        if taken < count {
            self.space.give_back(block + taken, count - taken);
        }
        if taken == 0 {
            return Err(result.err().unwrap_or(Error::NO_SPACE));
        }
        self.data_writes.written += 1;
        new.push(Extent { at, block, count: taken });
        Ok(u64::from(taken) * BLOCK)
    }

    /// Makes a part of a file read as zeros, and gives back its blocks.
    fn punch(&mut self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        let Header { kind, size, .. } = self.header(node)?;
        check_file(kind)?;
        if start < end.min(size) {
            let result = self.make_hole(node, start, end.min(size), now);
            self.finish();
            result?;
        }
        self.watches.file(node, What::Written, false);
        Ok(())
    }

    fn make_hole(&mut self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        self.prepare(0)?;
        self.adopt(node, now)?;
        self.remove_capability(node)?;
        // Behind the end there are only zeros, so the last block can go as a whole.
        let is_last = end == self.header(node)?.size;
        let last = if is_last { end.div_ceil(BLOCK) } else { end / BLOCK };
        let first = start.div_ceil(BLOCK);
        if first < last {
            self.clear(node, start, first * BLOCK, now)?;
            self.clear(node, last * BLOCK, end, now)?;
            self.drop_blocks(node, first as u32..last as u32, now)?;
        } else {
            self.clear(node, start, end, now)?;
        }
        let changes = Changes { modified: Some(now), changed: Some(now), ..Changes::default() };
        self.change(Update::Attributes { node, changes, links: None });
        Ok(())
    }

    /// Writes zeros, but only where there is something else.
    fn clear(&mut self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        let mut position = start;
        while position < end {
            let (region, next) = self.region(node, position);
            if region == Region::Data {
                let mut zeros = Zeros((next.min(end) - position).min(CLEARED) as usize);
                position = self.write_data(node, Position::At(position), &mut zeros, now)?.end;
            } else {
                position = next;
            }
        }
        Ok(())
    }

    /// Takes these blocks away from a file, so that they read as zeros.
    fn drop_blocks(&mut self, node: Node, places: Range<u32>, now: Time) -> Result<()> {
        let data = self.table.data(node).ok_or(Error::INVALID)?;
        if places.end < data.image_blocks() {
            // Without them, the image's data would be there. So they stay, and get zeros.
            let (start, end) = (u64::from(places.start) * BLOCK, u64::from(places.end) * BLOCK);
            return self.clear(node, start, end, now);
        }
        let image = data.image.min(u64::from(places.start) * BLOCK);
        let count = places.end - places.start;
        self.change(Update::Hole { node, at: places.start, count, image });
        Ok(())
    }

    /// Whether there is data at this position, and where that changes.
    fn region(&self, node: Node, position: u64) -> (Region, u64) {
        let at = position / BLOCK;
        let (region, count) = match self.table.data(node).map(|data| data.part(at as u32)) {
            Some(Part::Nothing { count }) => (Region::Hole, count),
            Some(Part::Held(_)) => (Region::Data, 1),
            Some(Part::Stored { count, .. } | Part::Image { count }) => (Region::Data, count),
            None => (Region::Data, u32::MAX), // Everything is as in the image.
        };
        (region, (at + u64::from(count)) * BLOCK)
    }

    fn find_region(&self, node: Node, position: u64, wanted: Region) -> Result<Option<u64>> {
        let Header { kind, size, .. } = self.header(node)?;
        check_file(kind)?;
        let mut position = position;
        while position < size {
            let (region, next) = self.region(node, position);
            if region == wanted {
                return Ok(Some(position));
            }
            position = next;
        }
        Ok((wanted == Region::Hole).then_some(size))
    }

    /// There is no way to set room aside, so this only changes the size.
    fn allocate(&mut self, node: Node, end: u64, grows: bool, now: Time) -> Result<()> {
        let Header { kind, size, .. } = self.header(node)?;
        check_file(kind)?;
        // Also without a new size, this counts as a change of the contents.
        let size = Some(if grows { size.max(end) } else { size });
        let changes =
            Changes { size, modified: Some(now), changed: Some(now), ..Changes::default() };
        self.change_attributes(node, changes)?;
        self.watches.file(node, What::Written, false);
        Ok(())
    }

    // --- Extended attributes ----------------------------------------------------------------

    /// All of them, as in [`extended`].
    fn extended(&self, node: Node) -> Result<&[u8]> {
        let file = self.table.get(node);
        if let Some(File { extended: Some(all), .. }) = file {
            return Ok(all);
        }
        let image = self.image.as_ref().and_then(|image| Some((image, image.record(node).ok()?)));
        match image {
            Some((image, record)) => Ok(image.tree().xattrs(&record)),
            None if file.is_some() => Ok(b""),
            None => Err(Error::STALE),
        }
    }

    fn change_extended(
        &mut self,
        node: Node,
        name: &[u8],
        value: Option<&[u8]>,
        rule: Rule,
        now: Time,
    ) -> Result<()> {
        let all = extended::change(self.extended(node)?, name, value, rule)?;
        self.prepare(all.len())?;
        self.adopt(node, now)?;
        self.change(Update::Extended { node, all: &all });
        let changes = Changes { changed: Some(now), ..Changes::default() };
        self.change(Update::Attributes { node, changes, links: None });
        self.finish();
        let is_directory = self.kind(node)?.is_directory();
        self.watches.file(node, What::Attributes, is_directory);
        Ok(())
    }

    /// What `setcap` has allowed a program does not hold for other contents, or for another owner.
    fn remove_capability(&mut self, node: Node) -> Result<()> {
        let all = self.extended(node)?;
        if extended::find(all, CAPABILITY).is_some() {
            let all = extended::change(all, CAPABILITY, None, Rule::Always)?;
            self.journal.make_room(RECORD_ROOM + all.len())?;
            self.change(Update::Extended { node, all: &all });
        }
        Ok(())
    }

    fn watch(&mut self, node: Node, watch: Watch) -> Result<()> {
        if !self.watches.has_listener() {
            return Err(Error::NOT_SUPPORTED);
        }
        if self.kind(node)?.is_directory() && !self.watches.is_watched(node) {
            let mut entries: Vec<(Box<[u8]>, Node)> = Vec::new();
            self.list(node, b"", &mut |entry| {
                entries.push((entry.name.into(), entry.node));
                true
            })?;
            self.watches.add(node, watch);
            entries.iter().for_each(|(name, entry)| self.watches.add_place(node, name, *entry));
        } else {
            self.watches.add(node, watch);
        }
        Ok(())
    }

    // --- Checking ---------------------------------------------------------------------------

    /// Looks for anything that does not fit together. This reads the whole tree.
    fn check(&self) -> core::result::Result<Summary, Damaged> {
        let mut summary = Summary::default();
        let mut names: BTreeMap<Node, u32> = BTreeMap::new();
        let mut directories = Vec::from([ROOT]);
        while let Some(directory) = directories.pop() {
            let mut below = Vec::new();
            let mut wrong = None;
            self.list(directory, b"", &mut |entry| {
                summary.files += 1;
                *names.entry(entry.node).or_insert(0) += 1;
                if entry.kind.is_directory() {
                    below.push(entry.node);
                }
                true
            })
            .map_err(|_| Damaged("a name leads to nothing"))?;
            let links = below.len() as u32 + 2;
            if self.header(directory).map(|header| header.links) != Ok(links) {
                wrong = Some(Damaged("a directory has the wrong number of links"));
            }
            for node in &below {
                if self.parent(*node) != Ok(directory) {
                    wrong = Some(Damaged("a directory has the wrong parent"));
                }
                if names[node] != 1 {
                    return Err(Damaged("a directory has two names"));
                }
            }
            wrong.map_or(Ok(()), Err)?;
            directories.extend(below);
        }

        let mut used = Vec::new();
        let mut held = 0;
        for (node, File { header, content, .. }) in self.table.files() {
            summary.changed += 1;
            let names = names.get(&node).copied().unwrap_or(0);
            if header.links == 0 {
                summary.nameless += 1;
                if names > 0 || !self.uses.contains_key(&node) {
                    return Err(Damaged("a file without a name is not in use"));
                }
            } else if names == 0 && node != ROOT {
                return Err(Damaged("a file has lost its name"));
            } else if !header.kind.is_directory() && header.links != names {
                return Err(Damaged("a file has the wrong number of links"));
            }
            match content {
                Content::Data(data) => {
                    let end = header.size.div_ceil(BLOCK);
                    if data.image > header.size
                        || data.blocks.iter().any(|extent| u64::from(extent.end()) > end)
                        || data.held.keys().any(|&at| u64::from(at) >= end)
                    {
                        return Err(Damaged("a file has data behind its end"));
                    }
                    if data
                        .held
                        .keys()
                        .any(|&at| !matches!(data.blocks.find(at), Run::Nothing { .. }))
                    {
                        return Err(Damaged("a block is held and stored at the same time"));
                    }
                    held += data.held.len();
                    summary.blocks += data.blocks.count();
                    used.extend(data.blocks.iter().copied());
                }
                Content::Directory(directory) => {
                    let hidden = directory.entries.iter().filter(|(_, node)| node.is_none());
                    let has_all = hidden.clone().all(|(name, _)| {
                        directory.image
                            && self
                                .image()
                                .and_then(|image| image.find(node, name))
                                .is_ok_and(|found| found.is_some())
                    });
                    if !has_all || hidden.count() != directory.hidden {
                        return Err(Damaged("a directory hides a name that is not there"));
                    }
                }
                _ => {}
            }
        }

        if held != self.table.held() {
            return Err(Damaged("the number of held blocks is wrong"));
        }

        // Every block belongs to exactly one file, or is free.
        used.extend(self.space.unused().map(|(block, count)| Extent { at: 0, block, count }));
        let total: u64 = used.iter().map(|extent| u64::from(extent.count)).sum();
        let all = Space::around(used).ok_or(Damaged("a block is used twice"))?;
        if all.end() != self.space.end() || total != u64::from(all.end()) {
            return Err(Damaged("a block is neither used nor free"));
        }
        if self.stores.data.size().is_err() {
            return Err(Damaged("the data store cannot be read"));
        }
        Ok(summary)
    }
}

impl crate::table::Data {
    /// How many blocks still come from the image.
    fn blocks_from_image(&self) -> u64 {
        let all = self.image.div_ceil(BLOCK);
        let replaced = self
            .blocks
            .iter()
            .map(|extent| u64::from(extent.end()).min(all).saturating_sub(extent.at.into()));
        let held = self.held.keys().filter(|&&at| u64::from(at) < all).count() as u64;
        if all == 0 { 0 } else { all - replaced.sum::<u64>() - held }
    }
}

impl<S: Store, L: Lock<State<S>>> StoredFiles<S, L> {
    /// Opens a file system, or creates it if the stores are empty. If Chrome was killed the last
    /// time, this is where everything is put in order.
    pub fn open(stores: Stores<S>, options: Options<S>) -> core::result::Result<Self, OpenError> {
        let when_unused = options.when_unused;
        let state = State::open(Arc::new(stores), options)?;
        let (stores, image) = (state.stores.clone(), state.image.clone());
        let is_due = AtomicBool::new(false);
        Ok(StoredFiles { stores, image, state: L::new(state), is_due, when_unused })
    }

    /// Opens files that `open` calls damaged, as far as they can still be read, and says how far that
    /// is. It writes to their stores, so do this with a copy of them.
    pub fn rescue(
        stores: Stores<S>,
        options: Options<S>,
    ) -> core::result::Result<(Self, Rescued), OpenError> {
        let when_unused = options.when_unused;
        let (state, rescued) = State::rescue(Arc::new(stores), options)?;
        let (stores, image) = (state.stores.clone(), state.image.clone());
        let is_due = AtomicBool::new(false);
        Ok((StoredFiles { stores, image, state: L::new(state), is_due, when_unused }, rescued))
    }

    /// The lock around everything that can change.
    pub fn lock(&self) -> &L {
        &self.state
    }

    /// Forgets everything, and reads it from the stores, because they have other contents now. That
    /// happens when the memory of the whole machine is one from before. Nobody may be in the middle
    /// of reading or writing.
    ///
    /// Files that are still there stay in use. No number is ever used for two files, so it is enough
    /// to recognize them. For all others, everything fails with `ESTALE` from now on. Whoever watches
    /// something has to look at it again.
    pub fn read_again(&self, options: Options<S>) -> core::result::Result<(), OpenError> {
        self.state.with(|state| {
            let new = State::open(self.stores.clone(), options)?;
            let State { mut uses, watches, table, .. } = core::mem::replace(state, new);
            // Removed directories are gone now, and with them their uses of those above.
            for (_, file) in table.files().filter(|(_, file)| file.header.links == 0) {
                if let Content::Directory(directory) = &file.content
                    && let Some(count) = uses.get_mut(&directory.parent)
                {
                    *count -= 1;
                }
            }
            uses.retain(|&node, count| *count > 0 && state.kind(node).is_ok());
            state.uses = uses;
            for (node, watch) in watches.all() {
                match state.watch(node, watch) {
                    Ok(()) => state.watches.lost(watch),
                    Err(_) => state.watches.over(watch),
                }
            }
            Ok(())
        })
    }

    /// Writes changes to the store that are only in memory so far. After this, they survive if
    /// Chrome is killed. See [`Options::write_later`].
    pub fn write_out(&self) -> Result<()> {
        self.state.with(|state| state.write_out())
    }

    /// Makes everything safe, also if the PC loses power. The host should do this every few seconds
    /// if something has changed, and before it closes the file system. This also makes the space of
    /// deleted files usable again.
    pub fn sync_all(&self) -> Result<()> {
        self.state.with(|state| state.record_times());
        self.sync_data()
    }

    pub fn stores(&self) -> &Stores<S> {
        &self.stores
    }

    /// How many blocks of 4 KB the files need. The data store can be longer: it has places for new files.
    pub fn used_blocks(&self) -> u32 {
        self.state.with(|state| state.space.used_blocks())
    }

    /// The same, except for times of writes to existing blocks. A database syncs very often, and
    /// writing these times would double the work.
    fn sync_data(&self) -> Result<()> {
        let sync = self.state.with(|state| state.begin_sync())?;
        match (sync.data, sync.index) {
            (None, None) => {}
            (Some(_), None) => self.stores.data.flush()?,
            (None, Some(_)) => self.stores.index.flush()?,
            (Some(_), Some(_)) => {
                self.stores.data.fence()?;
                self.stores.index.flush()?;
            }
        }
        self.state.with(|state| {
            state.finish_sync(sync);
            state.give_room_back();
        });
        Ok(())
    }

    /// Like `sync_all`, but it does not wait for anything: not for the storage, if the stores can
    /// write later, and not for another thread that is using the file system. Returns whether it
    /// worked.
    pub fn sync_soon(&self) -> bool {
        let result = self.state.try_with(|state| {
            state.record_times();
            let sync = state.begin_sync()?;
            let mut is_safe = true;
            if sync.data.is_some() {
                is_safe &= self.stores.data.fence()?;
            }
            if sync.index.is_some() {
                is_safe &= self.stores.index.fence()?;
            }
            if is_safe {
                state.finish_sync(sync);
            } else {
                state.finish_round(sync.round);
            }
            state.give_room_back();
            // If there is no room for the copies, the store only stays as long as it is.
            let _ = state.move_down();
            Ok::<_, Error>(())
        });
        matches!(result, Some(Ok(())))
    }

    /// Like `write_out`, but it does not wait if another thread is using the file system. The next
    /// change does it then. There may be none, so the host has to try again. Returns whether it worked.
    pub fn try_write_out(&self) -> bool {
        self.is_due.store(true, SeqCst);
        let write_out = |state: &mut State<S>| {
            self.is_due.store(false, SeqCst);
            state.write_out()
        };
        matches!(self.state.try_with(write_out), Some(Ok(())))
    }

    /// What a container has changed, compared with its image. [`Change`]s are sorted by path. This
    /// does not list what `is_usual` knows.
    pub fn changes(&self, is_usual: IsUsual) -> Result<Vec<Change>> {
        self.state.with(|state| state.changes(is_usual))
    }

    /// The same as a layer for a new image. This also has the old names of files that were not
    /// changed, but have a new one.
    pub fn layer(&self, is_usual: IsUsual) -> Result<Vec<Change>> {
        self.state.with(|state| state.layer(is_usual))
    }

    /// How many bytes there are in files whose data is not from the image.
    pub fn size(&self) -> u64 {
        self.state.with(|state| state.size())
    }

    /// Does something that changes the files.
    fn change<R>(&self, act: impl FnOnce(&mut State<S>) -> Result<R>) -> Result<R> {
        self.stores.data.prepare()?;
        self.state.with(|state| {
            let result = act(state);
            if self.is_due.load(Relaxed) && self.is_due.swap(false, SeqCst) {
                // If this fails, the records stay in memory. See `State::finish`.
                let _ = state.write_out();
            }
            result
        })
    }

    /// Checks that everything fits together.
    pub fn check(&self) -> core::result::Result<Summary, Damaged> {
        self.state.with(|state| state.check())
    }

    /// How many operations have changed this file system since it was created. For tests.
    pub fn operations(&self) -> u64 {
        self.state.with(|state| state.journal.operations())
    }

    /// The number that the next new file gets. For tests.
    pub fn next_node(&self) -> Node {
        self.state.with(|state| state.table.next_node())
    }

    pub fn image(&self) -> Option<&ImageFs<S>> {
        self.image.as_deref()
    }
}

impl<S: Store + Send + core::marker::Sync, L: Lock<State<S>> + core::marker::Sync> FileSystem
    for StoredFiles<S, L>
{
    fn root(&self) -> Node {
        ROOT
    }

    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        self.state.with(|state| state.lookup(directory, name))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        self.state.with(|state| state.attributes(node))
    }

    fn origin(&self, node: Node) -> Option<Origin> {
        self.state.with(|state| state.origin(node))
    }

    fn read(&self, node: Node, mut position: u64, to: &mut dyn Output) -> Result<()> {
        loop {
            let piece = self.state.with(|state| state.read(node, &mut position, to))?;
            let image = || self.image.as_ref().ok_or(Error::STALE);
            let len = match piece {
                Piece::End => return Ok(()),
                Piece::Everything => return image()?.read(node, position, to),
                Piece::Image { len } => {
                    image()?.read_data(&image()?.record(node)?, position, to, len)?;
                    len
                }
                Piece::Stored { place, len, reading } => {
                    let read = read_to(&self.stores.data, place, to, len)?;
                    drop(reading);
                    // The store can only end here after a power failure.
                    to.write_zeros(len - read)?;
                    len
                }
            };
            if to.room() == 0 {
                return Ok(());
            }
            position += len as u64;
        }
    }

    fn list(
        &self,
        directory: Node,
        after: &[u8],
        each: &mut dyn FnMut(Entry) -> bool,
    ) -> Result<()> {
        self.state.with(|state| state.list(directory, after, each))
    }

    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize> {
        self.state.with(|state| match state.table.get(node) {
            Some(File { content: Content::Target(target), .. }) => Ok(copy_target(target, to)),
            Some(_) => Err(Error::INVALID),
            None => {
                let image = state.image()?;
                let record = image.record(node)?;
                match record.kind() {
                    Kind::Symlink => Ok(copy_target(image.tree().link_target(&record), to)),
                    _ => Err(Error::INVALID),
                }
            }
        })
    }

    fn release(&self, node: Node) {
        self.state.with(|state| state.release(node));
    }

    fn retain(&self, node: Node) {
        self.state.with(|state| state.begin_use(node));
    }

    fn set_attributes(&self, node: Node, changes: &Changes) -> Result<()> {
        self.change(|state| state.set_attributes(node, changes))
    }

    fn write(
        &self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
    ) -> Result<Range<u64>> {
        self.change(|state| state.write(node, position, from, now))
    }

    fn replace(&self, node: Node, from: &mut dyn Input, now: Time) -> Result<()> {
        self.change(|state| state.replace(node, from, now))
    }

    fn stage(&self, owner: Owner, now: Time) -> Result<Node> {
        self.change(|state| state.stage(owner, true, now))
    }

    fn replace_from(&self, node: Node, staged: Node, now: Time) -> Result<()> {
        self.change(|state| {
            let result = state.replace_from(node, staged, now);
            state.finish();
            result?;
            state.watches.file(node, What::Written, false);
            Ok(())
        })
    }

    fn create(
        &self,
        directory: Node,
        name: &[u8],
        new: New,
        owner: Owner,
        now: Time,
    ) -> Result<Node> {
        self.change(|state| state.create(directory, name, new, owner, now))
    }

    fn link(&self, node: Node, directory: Node, name: &[u8], now: Time) -> Result<()> {
        self.change(|state| state.link(node, directory, name, now))
    }

    fn remove(&self, directory: Node, name: &[u8], is_directory: bool, now: Time) -> Result<()> {
        // Even if the storage is full, it must be possible to delete something.
        let _ = self.stores.data.prepare();
        self.state.with(|state| state.remove(directory, name, is_directory, now))
    }

    fn rename(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        self.change(|state| state.rename(from_directory, from, to_directory, to, now, false))
    }

    fn rename_new(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        self.change(|state| state.rename(from_directory, from, to_directory, to, now, true))
    }

    fn exchange(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        self.change(|state| state.exchange((from_directory, from), (to_directory, to), now))
    }

    fn create_nameless(
        &self,
        directory: Node,
        owner: Owner,
        can_get_name: bool,
        now: Time,
    ) -> Result<Node> {
        self.change(|state| state.create_nameless(directory, owner, can_get_name, now))
    }

    fn allocate(&self, node: Node, _start: u64, end: u64, grows: bool, now: Time) -> Result<()> {
        self.change(|state| state.allocate(node, end, grows, now))
    }

    fn punch(&self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        self.change(|state| state.punch(node, start, end, now))
    }

    fn find(&self, node: Node, position: u64, wanted: Region) -> Result<Option<u64>> {
        self.state.with(|state| state.find_region(node, position, wanted))
    }

    fn read_extended(&self, node: Node, name: &[u8], to: &mut [u8]) -> Result<usize> {
        self.state.with(|state| extended::read(state.extended(node)?, name, to))
    }

    fn list_extended(&self, node: Node, each: &mut dyn FnMut(&[u8])) -> Result<()> {
        self.state.with(|state| {
            extended::all(state.extended(node)?).for_each(|(name, _)| each(name));
            Ok(())
        })
    }

    fn change_extended(
        &self,
        node: Node,
        name: &[u8],
        value: Option<&[u8]>,
        rule: Rule,
        now: Time,
    ) -> Result<()> {
        self.change(|state| state.change_extended(node, name, value, rule, now))
    }

    fn close(&self) {
        if let Some((tell, number)) = self.when_unused {
            tell(number);
        }
    }

    fn sync(&self, _node: Node) -> Result<()> {
        self.sync_data()
    }

    fn watch(&self, node: Node, watch: Watch) -> Result<()> {
        self.state.with(|state| state.watch(node, watch))
    }

    fn stop_watching(&self, node: Node, watch: Watch) {
        self.state.with(|state| state.watches.remove(node, watch));
    }
}
