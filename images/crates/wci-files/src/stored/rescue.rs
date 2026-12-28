//! What can still be read of files whose index is damaged.
//!
//! The index has two rows of records (see [`crate::journal`]): the newest snapshot with the changes
//! after it, and what was there before it. Each record leads from one state of the files to the next.
//! So usually, this finds the last state in which everything fits together. That is how all files were
//! at some moment.
//!
//! If there are newer records behind the damage, or if no snapshot is complete, this takes every record
//! that is left, and mends what does not fit together any more. Files that have lost their name get a
//! new one in `lost+found`, and [`Rescued`] says which files have lost something.

use super::{Options, State};
use crate::extents::{BLOCK, Extent};
use crate::journal::{Header, Journal, OpenError, RECORDS, Row, SECOND_HEADER, Stores};
use crate::journal::{first_chain, later_records, read_from, says_newest};
use crate::space::Space;
use crate::store::Store;
use crate::table::{Block, Content, File, Table};
use crate::tree::{Damaged, ROOT, Tree};
use crate::update::{Header as FileHeader, Start as FileStart, Update};
use crate::verify::{has_block, verify};
use crate::walk::{Later, Step, Walk, after_damage, record_at, time_of};
use alloc::boxed::Box;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::format;
use alloc::string::String;
use alloc::sync::Arc;
use alloc::vec;
use alloc::vec::Vec;
use crc32fast::Hasher;
use wci_file_system::{Attributes, Changes, Kind, Node, Time};

type Result<T> = core::result::Result<T, OpenError>;

/// For each kind of loss, only this many files are named.
const MOST_NAMES: usize = 200;
/// Only so many gaps are listed one by one. The last one then has all others in it.
const MOST_GAPS: usize = 50;

/// What was found.
#[derive(Clone, Default, PartialEq, Eq, Debug)]
pub struct Rescued {
    /// When something was changed for the last time.
    pub until: Time,
    /// Whether all files are as they were at that moment. If not, the other numbers say what is wrong.
    pub is_complete: bool,
    pub files: u64,
    /// How many of them have lost their names, and are in `lost+found` now.
    pub nameless: u64,
    /// How many of them have lost some of their data. There are zeros in its place.
    pub incomplete: u64,
    /// Files of which only the name was left. They are gone.
    pub missing: u64,
    /// How many files can have lost a change: a damaged record was about them, or they have a hole and
    /// were changed when something is missing, or their changes are right before or after that.
    pub uncertain: u64,
    /// When something is missing. This is all that can be said about changes of which nothing is left.
    pub gaps: Vec<Gap>,
    /// The newest change that was found anywhere. If it is much later than `until`, what came in
    /// between is lost.
    pub newest: Time,
    /// Which files these are, as paths from the top. Those in `lost+found` can be seen there.
    pub names: Vec<(Loss, Vec<u8>)>,
}

/// Changes that cannot be read, between two that can.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Gap {
    /// When the last change before them was made, or 0 if nobody knows.
    pub from: Time,
    /// The first one after them.
    pub to: Time,
    /// At most this many files were made then of which there is no trace.
    pub files: u64,
}

/// What can have happened to a file. See [`Rescued`].
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Loss {
    Incomplete,
    Missing,
    Uncertain,
}

impl<S: Store> State<S> {
    /// Opens files that cannot be opened in the usual way. From then on, they can.
    pub(super) fn rescue(stores: Arc<Stores<S>>, options: Options<S>) -> Result<(Self, Rescued)> {
        let checksum = options.checksum();
        let headers = Header::all(&stores.index)?;
        if headers.iter().any(|header| header.image != checksum) {
            return Err(OpenError::OtherImage);
        }
        let image = options.image.clone();
        let tree = image.as_ref().map(|image| image.tree());
        let data_blocks = (stores.data.size()? / BLOCK).try_into().unwrap_or(u32::MAX);
        let fits = |table: &Table| verify(table, tree).is_ok() && space_of(table).is_some();
        let index = &stores.index;
        let bytes = read_from(index, 0, usize::MAX)?;

        let mut rescued = Rescued { newest: newest_change(&bytes), ..Rescued::default() };
        let mut mend = |table: &mut Table, clues: &Clues| {
            rescued = Rescued { newest: rescued.newest, ..Rescued::default() };
            Mender { table, tree, now: options.now, rescued: &mut rescued, lost: None }
                .mend(clues, data_blocks);
            fits(table)
        };
        let mut found = None;
        for start in starts(&bytes, &headers) {
            let Some(state) = last_state(index, &start, &fits)? else { continue };
            // Behind the older row is the newer snapshot, which begins from nothing.
            let is_newest = !matches!(start, Start::Snapshot(header) if header.generation < headers[0].generation);
            found = Some((start, state, is_newest));
            break;
        }
        let table = match found {
            Some((
                start,
                LastState { mut table, end, time, knows_newest, last_file },
                is_newest,
            )) => {
                let later = match is_newest && knows_newest {
                    true => later_records(index, end, time)?,
                    false => Default::default(),
                };
                let mut clues = Clues { newest: Some(time), last_file, ..Clues::default() };
                go_on(&mut table, &later.0, &later.1, tree, options.now, &mut clues);
                let is_whole = space_of(&table).is_some_and(|space| space.end() <= data_blocks);
                if later.1.is_empty() && is_whole {
                    rescued.is_complete = true;
                } else if !mend(&mut table, &clues) {
                    // What came later does not help. But without it, everything fits together.
                    let state = last_state(index, &start, &fits)?;
                    table = state.ok_or(Damaged("cannot be read twice"))?.table;
                    // It is one long gap then, up to the newest change.
                    let mut clues = Clues { last_file, ..Clues::default() };
                    clues.begin_gap();
                    let to = later.1.iter().filter_map(|it| it.newest(&later.0)).max();
                    clues.add_gap(Gap { from: time, to: to.unwrap_or(time), files: 0 });
                    mend(&mut table, &clues);
                }
                // What is not there can be from files that were deleted.
                let Rescued { nameless, incomplete, missing, .. } = rescued;
                rescued.is_complete |= later.1.is_empty() && nameless + incomplete + missing == 0;
                table
            }
            None => {
                let (mut table, clues) = pieces(&bytes, &headers, tree, options.now);
                // For a container, everything else is in its image.
                if table.files().count() < if tree.is_some() { 1 } else { 2 } {
                    return Err(OpenError::Damaged("has nothing left that can be read"));
                }
                mend(&mut table, &clues);
                table
            }
        };
        rescued.files = table.files().count() as u64;
        rescued.until = table.files().map(|(_, file)| file.header.changed).max().unwrap_or(0);

        let generation = headers.first().map_or(1, |header| header.generation);
        let journal = Journal::after(stores.clone(), checksum, generation, rescued.newest)?;
        let mut state = State::new(stores, options, journal, table)?;
        state.write_snapshot()?;
        Ok((state, rescued))
    }
}

/// The time of the newest change that can still be read, wherever that is.
fn newest_change(bytes: &[u8]) -> Time {
    let mut walk = Walk { at: RECORDS as usize, end: bytes.len(), chain: None };
    let mut newest = 0;
    while let Some(step) = walk.step(bytes) {
        if let Step::Record(record) = step {
            newest = newest.max(time_of(record).unwrap_or(0));
        }
    }
    newest
}

/// Which blocks of the data store are free. Returns nothing if two files have the same one.
pub(super) fn space_of(table: &Table) -> Option<Space> {
    let extents = table.files().filter_map(|(_, file)| match &file.content {
        Content::Data(data) => Some(data.blocks.iter().copied()),
        _ => None,
    });
    Space::around(extents.flatten().collect())
}

// --- Going back to a state that fits together --------------------------------------------

/// Where to begin with reading.
enum Start<'a> {
    Snapshot(&'a Header),
    /// The older row ends where the newest snapshot begins. So if that one is damaged, its changes can
    /// follow the older row. `chain` is the checksum of the last record of the snapshot.
    Around {
        older: &'a Header,
        newest: &'a Header,
        chain: u32,
    },
}

/// Where reading can begin, the best place first.
fn starts<'a>(bytes: &[u8], headers: &'a [Header]) -> Vec<Start<'a>> {
    let mut starts: Vec<_> = headers.iter().map(Start::Snapshot).collect();
    if let [newest, older] = headers {
        let mut walk = along(newest);
        while walk.at < walk.end && walk.step(bytes).is_some() {}
        if let (true, Some(chain)) = (walk.at == walk.end, walk.chain) {
            starts.insert(1, Start::Around { older, newest, chain });
        }
    }
    starts
}

/// The last state in which everything fits together, where its row ends, and when the last change was.
struct LastState {
    table: Table,
    end: u64,
    time: Time,
    /// See [`Row::knows_newest`].
    knows_newest: bool,
    last_file: Option<Node>,
}

fn last_state<S: Store>(
    index: &S,
    start: &Start,
    fits: &dyn Fn(&Table) -> bool,
) -> Result<Option<LastState>> {
    let Some((state, mut bad)) = state_after(index, start, u64::MAX)? else { return Ok(None) };
    if fits(&state.table) {
        return Ok(Some(state));
    }
    drop(state);
    // One of the changes was nonsense. What came before it was not.
    let (mut good, mut best) = (0, None);
    while good < bad {
        let middle = good.midpoint(bad);
        match state_after(index, start, middle)? {
            Some((state, _)) if fits(&state.table) => (good, best) = (middle + 1, Some(state)),
            _ => bad = middle,
        }
    }
    Ok(best)
}

/// Makes at most this many changes, as long as they can be made. Returns how many that were, or nothing
/// if one cannot start here.
fn state_after<S: Store>(index: &S, start: &Start, most: u64) -> Result<Option<(LastState, u64)>> {
    let Some((mut table, mut row)) = begin(index, start)? else { return Ok(None) };
    let mut changes = 0;
    while changes < most {
        match row.next(&mut table) {
            Ok(true) => changes += 1,
            Ok(false) => break,
            // Some of this change is in the table now.
            Err(OpenError::Damaged(_)) => return state_after(index, start, changes),
            Err(error) => return Err(error),
        }
    }
    Ok(Some((
        LastState {
            table,
            end: row.end,
            time: row.time,
            knows_newest: row.knows_newest,
            last_file: row.last_file,
        },
        changes,
    )))
}

/// The files before the first change, and the row of changes.
fn begin<'a, S: Store>(index: &'a S, start: &Start) -> Result<Option<(Table, Row<'a, S>)>> {
    match *start {
        Start::Snapshot(header) => {
            let mut table = Table::default();
            let mut row = Row::new(index, header);
            while row.end < header.changes() {
                match row.next(&mut table) {
                    Ok(true) => {}
                    Ok(false) | Err(OpenError::Damaged(_)) => return Ok(None),
                    Err(error) => return Err(error),
                }
            }
            Ok(Some((table, row)))
        }
        Start::Around { older, newest, chain } => {
            let start = Start::Snapshot(older);
            let Some((LastState { table, time, knows_newest, .. }, changes)) =
                state_after(index, &start, u64::MAX)?
            else {
                return Ok(None);
            };
            let is_all = older.operations + changes == newest.operations;
            Ok(is_all.then(|| (table, Row::changes(index, newest, chain, (time, knows_newest)))))
        }
    }
}

// --- Taking what is left ---------------------------------------------------------------------

/// Reads the newest row of which enough is left.
fn pieces(bytes: &[u8], headers: &[Header], tree: Option<&Tree>, now: Time) -> (Table, Clues) {
    let places = (RECORDS as usize..bytes.len()).step_by(SECOND_HEADER as usize);
    let without_header = places.filter_map(|at| {
        let (generation, chain) = before_snapshot(bytes, at)?;
        Some((generation, Walk { at, end: at, chain: Some(chain) }))
    });
    let known = headers.iter().map(|header| (header.generation, along(header)));
    let mut walks: Vec<_> = known.chain(without_header).collect();
    // Behind the first row, there has never been another one. So what is there belongs to it.
    if walks.iter().all(|(generation, _)| *generation == 1) {
        walks.iter_mut().for_each(|(_, walk)| walk.end = bytes.len());
    }
    let read = |(generation, mut walk): (u64, Walk)| {
        let (mut table, mut clues) = (Table::default(), Clues::default());
        match tree {
            Some(tree) => change(&mut table, Update::NextNode { node: tree.count() + 1 }),
            None => change(&mut table, new_directory(ROOT, now)),
        }
        let is_in_order = walk.end == bytes.len();
        apply_all(&mut table, &mut walk, bytes, tree, now, &mut clues);
        if !is_in_order {
            // A snapshot has the files in any order.
            let is_damaged = !clues.gaps.is_empty() || clues.is_in_gap;
            clues.gaps.clear();
            if is_damaged {
                clues.add_gap(Gap { from: 0, to: clues.newest.unwrap_or(0), files: 0 });
            }
        }
        clues.is_in_gap = false;
        if let Some(newest) = clues.newest.filter(|_| clues.knows_newest || generation == 1) {
            let rest = bytes.get(walk.at..).unwrap_or_default();
            go_on(&mut table, rest, &after_damage(rest, newest, usize::MAX), tree, now, &mut clues);
        }
        (generation, table.files().count(), table, clues)
    };
    let mut found: Vec<_> = walks.into_iter().map(read).collect();
    // What is newer counts more, unless almost nothing of it is left.
    let most = found.iter().map(|&(_, count, ..)| count).max().unwrap_or(0);
    found.retain(|&(_, count, ..)| count * 2 >= most);
    let newest = found.into_iter().max_by_key(|&(generation, count, ..)| (generation, count));
    newest.map(|(_, _, table, clues)| (table, clues)).unwrap_or_default()
}

/// Makes the changes from the other side of the damage.
fn go_on(
    table: &mut Table,
    bytes: &[u8],
    later: &[Later],
    tree: Option<&Tree>,
    now: Time,
    clues: &mut Clues,
) {
    for later in later {
        clues.begin_gap();
        clues.read(later.suspect(bytes));
        // Files get their numbers one after the other.
        let expected = table.next_node();
        let files = later.first_new(bytes, expected).map_or(0, |node| node - expected);
        let from = clues.newest.unwrap_or(0);
        clues.add_gap(Gap { from, to: later.first.max(from), files });
        // Otherwise it would go on behind the next damage, and then all of that would come once more.
        let these = &bytes[..later.records.end];
        apply_all(table, &mut later.walk(), these, tree, now, clues);
    }
}

fn apply_all(
    table: &mut Table,
    walk: &mut Walk,
    bytes: &[u8],
    tree: Option<&Tree>,
    now: Time,
    clues: &mut Clues,
) {
    while let Some(step) = walk.step(bytes) {
        match step {
            Step::Record(record) => {
                clues.knows_newest |= says_newest(record);
                let time = time_of(record);
                if let Some(to) = time.filter(|_| clues.is_in_gap) {
                    let from = clues.newest.unwrap_or(0);
                    clues.add_gap(Gap { from, to: to.max(from), files: 0 });
                    clues.is_in_gap = false;
                }
                clues.newest = clues.newest.max(time);
                clues.follow(record);
                apply_what_fits(table, record, tree, now);
            }
            Step::Suspect(record) => {
                clues.begin_gap();
                clues.read(record);
                clues.is_in_gap = true;
            }
            Step::Nothing => {
                clues.begin_gap();
                clues.is_in_gap = true;
            }
        }
    }
}

/// The way through a snapshot and the changes after it.
fn along(header: &Header) -> Walk {
    let (at, end) = (header.snapshot as usize, header.changes() as usize);
    Walk { at, end, chain: Some(header.chain()) }
}

/// If a snapshot begins here whose header is gone: its number, and the checksum that depends on it.
fn before_snapshot(bytes: &[u8], at: usize) -> Option<(u64, u32)> {
    const MOST_SNAPSHOTS: u64 = 100_000;
    let (content, sum) = record_at(bytes, at)?;
    let Some(Update::NextNode { .. }) = Update::decode(&mut &*content) else { return None };
    let mut end = Hasher::new();
    end.update(content);
    let mut chains = (1..MOST_SNAPSHOTS).map(|generation| (generation, first_chain(generation)));
    chains.find(|(_, chain)| {
        let mut hasher = Hasher::new();
        hasher.update(&chain.to_le_bytes());
        hasher.combine(&end);
        hasher.finalize() == sum
    })
}

fn apply_what_fits(table: &mut Table, mut record: &[u8], tree: Option<&Tree>, now: Time) {
    while !record.is_empty()
        && let Some(update) = Update::decode(&mut record)
    {
        // The record that took this file from the image can be gone, and so can the one that made a
        // directory. Without that, its files would lose their names, too.
        if let Some(node) = update.file()
            && !matches!(update, Update::File { .. } | Update::Gone { .. })
            && table.get(node).is_none()
        {
            match (tree.and_then(|tree| from_image(tree, node, now)), update) {
                (Some(file), _) => change(table, file),
                (None, Update::Entry { .. }) => change(table, new_directory(node, now)),
                _ => {}
            }
        }
        if let Update::File { node, .. } = update
            && table.get(node).is_some()
        {
            change(table, Update::Gone { node });
        }
        let _ = table.apply(&update, &mut |_| {});
    }
}

/// What else the records say.
#[derive(Default)]
struct Clues {
    /// See [`Row::knows_newest`].
    knows_newest: bool,
    newest: Option<Time>,
    /// What damaged records were about. Their contents can be wrong, so this only says where to look.
    files: BTreeSet<Node>,
    names: Vec<(Node, Box<[u8]>, Node)>,
    gaps: Vec<Gap>,
    /// Something was skipped, and no later time is known yet.
    is_in_gap: bool,
    /// The same, but no later file is known.
    is_before_file: bool,
    /// Which file was changed last.
    last_file: Option<Node>,
}

impl Clues {
    /// What was changed right before and right after something that is missing was often a part of the
    /// same thing: a large file is written in many pieces.
    fn begin_gap(&mut self) {
        self.files.extend(self.last_file);
        self.is_before_file = true;
    }

    /// Remembers which file a record that was not damaged has changed.
    fn follow(&mut self, mut record: &[u8]) {
        while !record.is_empty()
            && let Some(update) = Update::decode(&mut record)
        {
            let Some(node) = update.written() else { continue };
            self.last_file = Some(node);
            if core::mem::take(&mut self.is_before_file) {
                self.files.insert(node);
            }
        }
    }

    fn add_gap(&mut self, gap: Gap) {
        let is_full = self.gaps.len() == MOST_GAPS;
        match self.gaps.last_mut() {
            Some(last) if is_full => {
                (last.to, last.files) = (gap.to, last.files + gap.files);
            }
            _ => self.gaps.push(gap),
        }
    }

    fn read(&mut self, mut record: &[u8]) {
        while !record.is_empty()
            && let Some(update) = Update::decode(&mut record)
        {
            match update {
                Update::Entry { directory, name, node: Some(node) } => {
                    self.names.push((directory, name.into(), node));
                }
                _ => self.files.extend(update.file()),
            }
        }
    }
}

// --- Mending ---------------------------------------------------------------------------------

/// Makes files out of records and names that do not all belong together. Whoever uses this checks the
/// result.
struct Mender<'a> {
    table: &'a mut Table,
    /// Of the image below.
    tree: Option<&'a Tree>,
    now: Time,
    rescued: &'a mut Rescued,
    /// The directory for files without a name.
    lost: Option<Node>,
}

/// A name of a file: in which directory, and whether it comes from the image.
type Place = (Node, Box<[u8]>, bool);

impl Mender<'_> {
    fn mend(&mut self, clues: &Clues, data_blocks: u32) {
        if self.tree.is_none() && self.table.directory(ROOT).is_none() {
            change(self.table, Update::Gone { node: ROOT });
            change(self.table, new_directory(ROOT, self.now));
        }
        let mut places = self.places();
        let mut missing = Vec::new();
        for (&node, places) in &mut places {
            match self.kind(node) {
                Some(kind) if node != ROOT => {
                    if kind.is_directory() {
                        self.choose_place(node, places);
                    }
                }
                _ => {
                    for place in places.drain(..) {
                        self.remove_name(&place, true);
                        if node > ROOT {
                            missing.push((place.0, place.1));
                        }
                    }
                }
            }
        }
        self.find_nameless(&mut places);
        self.fix_links();
        let incomplete = self.fix_data(data_blocks);
        self.report(incomplete, missing, clues);
    }

    fn in_image(&self) -> Node {
        self.tree.map_or(0, Tree::count)
    }

    fn kind(&self, node: Node) -> Option<Kind> {
        match self.table.get(node) {
            Some(file) => Some(file.header.kind),
            None => self.tree?.record(node).map(|record| record.kind()),
        }
    }

    fn parent(&self, directory: Node) -> Option<Node> {
        match self.table.directory(directory) {
            Some(directory) => Some(directory.parent),
            None => self.tree?.record(directory).map(|record| record.data),
        }
    }

    /// Calls `each` with everything in a directory, and with whether the name comes from the image.
    fn list(&self, directory: Node, each: &mut dyn FnMut(&[u8], Node, bool)) {
        let changed = self.table.directory(directory);
        let entries = changed.iter().flat_map(|changed| &changed.entries);
        for (name, node) in entries.filter_map(|(name, node)| Some((name, (*node)?))) {
            each(name, node, false);
        }
        let Some(tree) = self.tree.filter(|_| changed.is_none_or(|changed| changed.image)) else {
            return;
        };
        let record = tree.record(directory).filter(|record| record.kind().is_directory());
        for entry in record.iter().flat_map(|record| tree.entries(record, None)) {
            if changed.is_none_or(|changed| !changed.entries.contains_key(entry.name)) {
                each(entry.name, entry.node.into(), true);
            }
        }
    }

    /// Where all files are that differ from the image, or have another name than there.
    fn places(&self) -> BTreeMap<Node, Vec<Place>> {
        let mut places: BTreeMap<Node, Vec<Place>> = BTreeMap::new();
        let new = self.table.files().map(|(node, _)| node).filter(|&node| node > self.in_image());
        let directories: Vec<Node> = (1..=self.in_image()).chain(new).collect();
        for want_image in [false, true] {
            for &directory in &directories {
                self.list(directory, &mut |name, node, is_from_image| {
                    let is_wanted = !is_from_image
                        || places.contains_key(&node)
                        || self.table.get(node).is_some();
                    if is_from_image == want_image && is_wanted {
                        places.entry(node).or_default().push((
                            directory,
                            name.into(),
                            is_from_image,
                        ));
                    }
                });
            }
        }
        places
    }

    /// A directory can only have one name.
    fn choose_place(&mut self, node: Node, places: &mut Vec<Place>) {
        let parent = self.parent(node);
        let right = places.iter().position(|(above, ..)| Some(*above) == parent).unwrap_or(0);
        places.swap(0, right);
        for place in places.drain(1..) {
            self.remove_name(&place, false);
        }
        if let Some(&(above, ..)) = places.first()
            && Some(above) != parent
        {
            self.set_parent(node, above);
        }
    }

    fn set_parent(&mut self, directory: Node, parent: Node) {
        self.take_from_image(directory);
        change(self.table, Update::Parent { directory, parent });
    }

    /// Without the name, the one of the image is there again. Otherwise nothing must be there.
    fn remove_name(&mut self, (directory, name, is_from_image): &Place, can_show_image: bool) {
        let (directory, name) = (*directory, &name[..]);
        self.take_from_image(directory);
        let below = self.in_image_at(directory, name);
        let shows = below.is_some_and(|node| {
            can_show_image && self.kind(node).is_some_and(|kind| !kind.is_directory())
        });
        change(
            self.table,
            match below.is_some() && !shows || *is_from_image {
                true => Update::Entry { directory, name, node: None },
                false => Update::NoEntry { directory, name },
            },
        );
    }

    /// Which file the image has at this place.
    fn in_image_at(&self, directory: Node, name: &[u8]) -> Option<Node> {
        let tree = self.tree?;
        if self.table.directory(directory).is_some_and(|directory| !directory.image) {
            return None;
        }
        let record = tree.record(directory).filter(|record| record.kind().is_directory())?;
        tree.find(&record, name).map(Node::from)
    }

    fn take_from_image(&mut self, node: Node) {
        if self.table.get(node).is_none()
            && let Some(file) = self.tree.and_then(|tree| from_image(tree, node, self.now))
        {
            change(self.table, file);
        }
    }

    /// Directories first, because they have names for others.
    fn find_nameless(&mut self, places: &mut BTreeMap<Node, Vec<Place>>) {
        let mut nodes: Vec<(Kind, Node)> = self
            .table
            .files()
            // What a program had open when it ended. The next start deletes it.
            .filter(|(_, file)| file.header.links > 0)
            .map(|(node, file)| (file.header.kind, node))
            .collect();
        nodes.sort_by_key(|(kind, _)| !kind.is_directory());
        for (kind, node) in nodes {
            let has_name = places.get(&node).is_some_and(|places| !places.is_empty());
            if kind.is_directory() && has_name && self.is_inside_itself(node) {
                let place = places.get_mut(&node).unwrap().remove(0);
                self.remove_name(&place, false);
            } else if has_name || node == ROOT {
                continue;
            }
            self.keep_nameless(node);
            self.rescued.nameless += 1;
        }
    }

    fn is_inside_itself(&self, node: Node) -> bool {
        let mut above = node;
        for _ in 0..self.table.files().count() + self.in_image() as usize {
            match self.parent(above) {
                Some(parent) if above != ROOT => above = parent,
                _ => return false,
            }
            if above == node {
                return true;
            }
        }
        false // It is only below such a directory, which gets another place itself.
    }

    fn keep_nameless(&mut self, node: Node) {
        let directory = match self.lost {
            Some(directory) => directory,
            None => {
                let directory = self.table.next_node();
                change(self.table, new_directory(directory, self.now));
                self.take_from_image(ROOT);
                self.add_name(ROOT, "lost+found", directory);
                *self.lost.insert(directory)
            }
        };
        self.add_name(directory, &format!("#{node}"), node);
        change(self.table, Update::Parent { directory: node, parent: directory });
    }

    /// Adds a name, or a similar one if there is one like it.
    fn add_name(&mut self, directory: Node, name: &str, node: Node) {
        let mut free = String::from(name);
        for number in 2.. {
            if !self.has_name(directory, free.as_bytes()) {
                break;
            }
            free = format!("{name}-{number}");
        }
        change(self.table, Update::Entry { directory, name: free.as_bytes(), node: Some(node) });
    }

    fn has_name(&self, directory: Node, name: &[u8]) -> bool {
        match self.table.directory(directory).and_then(|directory| directory.entries.get(name)) {
            Some(node) => node.is_some(),
            None => self.in_image_at(directory, name).is_some(),
        }
    }

    /// Counts the names of all files. Changes of files in a directory that was deleted go as well: the
    /// record that said so for each of them can be gone. So do files that had no name any more.
    fn fix_links(&mut self) {
        let mut links = BTreeMap::from([(ROOT, 2)]);
        let mut directories = vec![ROOT];
        while let Some(directory) = directories.pop() {
            self.list(directory, &mut |_, node, _| {
                if self.kind(node).is_some_and(|kind| kind.is_directory()) {
                    *links.entry(directory).or_insert(2) += 1;
                    if links.insert(node, 2).is_none() {
                        directories.push(node);
                    }
                } else {
                    *links.entry(node).or_insert(0) += 1;
                }
            });
        }
        let have: Vec<(Node, u32)> =
            self.table.files().map(|(node, file)| (node, file.header.links)).collect();
        for (node, old) in have {
            match links.get(&node) {
                Some(&links) if links != old => {
                    let changes = Changes::default();
                    change(self.table, Update::Attributes { node, changes, links: Some(links) });
                }
                None if node <= self.in_image() || old == 0 => {
                    change(self.table, Update::Gone { node })
                }
                _ => {}
            }
        }
    }

    /// Takes away data behind the end of its file, blocks that another file has as well, and those that
    /// are not in the data store. Returns the files that have lost something.
    fn fix_data(&mut self, data_blocks: u32) -> BTreeSet<Node> {
        self.keep_held();
        let mut cuts: BTreeMap<Node, (u32, u64)> = BTreeMap::new();
        let mut extents: Vec<(Extent, Node)> = Vec::new();
        for (node, File { header, content, .. }) in self.table.files() {
            let Content::Data(data) = content else { continue };
            let end = header.size.div_ceil(BLOCK).min(u32::MAX.into()) as u32;
            cuts.insert(node, (end, data.image.min(header.size)));
            extents.extend(
                data.blocks.iter().filter(|extent| extent.at < end).map(|&extent| (extent, node)),
            );
        }
        extents.sort_unstable_by_key(|(extent, _)| extent.block);
        let mut used = 0;
        let mut incomplete = BTreeSet::new();
        let mut holes = Vec::new();
        for (Extent { at, block, count }, node) in extents {
            let end = block + count;
            let double = used.max(block).min(end) - block;
            let gone = end - data_blocks.max(block).min(end);
            for (at, count) in [(at, double), (at + count - gone, gone)] {
                if count > 0 {
                    holes.push(Update::Hole { node, at, count, image: cuts[&node].1 });
                    incomplete.insert(node);
                }
            }
            used = used.max(end);
        }
        for (node, (from, image)) in cuts {
            change(self.table, Update::Cut { node, from, image });
        }
        holes.into_iter().for_each(|hole| change(self.table, hole));
        incomplete
    }

    /// The record that took a block away can be gone, but not the one with its new contents.
    fn keep_held(&mut self) {
        let mut newer: Vec<(Node, u32, u64, Box<Block>)> = Vec::new();
        for (node, file) in self.table.files() {
            let Content::Data(data) = &file.content else { continue };
            for (&at, block) in data.held.iter().filter(|&(&at, _)| has_block(data, at)) {
                newer.push((node, at, data.image, block.clone()));
            }
        }
        for (node, at, image, data) in newer {
            change(self.table, Update::Hole { node, at, count: 1, image });
            change(self.table, Update::Hold { node, at, data: &data[..] });
        }
    }

    // --- Saying what is gone ---

    fn report(
        &mut self,
        incomplete: BTreeSet<Node>,
        mut missing: Vec<(Node, Box<[u8]>)>,
        clues: &Clues,
    ) {
        for (directory, name, node) in &clues.names {
            let is_place = self.table.directory(*directory).is_some();
            if is_place && self.kind(*node).is_none() && !self.has_name(*directory, name) {
                missing.push((*directory, name.clone()));
            }
        }
        missing.sort();
        missing.dedup();
        let is_file = |node: &&Node| {
            self.table.get(**node).is_some_and(|file| file.header.kind == Kind::File)
        };
        let since = clues.gaps.iter().map(|gap| gap.from).min().unwrap_or(Time::MAX);
        let with_hole = self.table.files().filter(|(_, file)| {
            // Many programs make files with holes. So this is a hint, and no proof.
            file.header.changed >= since && has_hole(file)
        });
        let with_hole: Vec<Node> = with_hole.map(|(node, _)| node).collect();
        let uncertain: BTreeSet<Node> = clues
            .files
            .iter()
            .chain(&with_hole)
            .filter(is_file)
            .filter(|node| !incomplete.contains(node))
            .copied()
            .collect();
        self.rescued.missing = missing.len() as u64;
        self.rescued.incomplete = incomplete.len() as u64;
        self.rescued.uncertain = uncertain.len() as u64;
        self.rescued.gaps = clues.gaps.clone();

        let places = self.places();
        for (loss, nodes) in [(Loss::Incomplete, incomplete), (Loss::Uncertain, uncertain)] {
            for node in nodes.into_iter().take(MOST_NAMES) {
                if let Some((directory, name, _)) = places.get(&node).and_then(|all| all.first()) {
                    self.rescued.names.push((loss, self.path(&places, *directory, name)));
                }
            }
        }
        for (directory, name) in missing.into_iter().take(MOST_NAMES) {
            self.rescued.names.push((Loss::Missing, self.path(&places, directory, &name)));
        }
    }

    /// From the top, without a slash at the beginning.
    fn path(&self, places: &BTreeMap<Node, Vec<Place>>, above: Node, name: &[u8]) -> Vec<u8> {
        const DEEPEST: usize = 100;
        let mut parts: Vec<Vec<u8>> = vec![name.into()];
        let mut directory = above;
        while directory != ROOT && parts.len() < DEEPEST {
            let Some(parent) = self.parent(directory) else { break };
            let part = match places.get(&directory).and_then(|all| all.first()) {
                Some((_, name, _)) => name.to_vec(),
                None => self.name_in_image(parent, directory).unwrap_or_else(|| b"?".into()),
            };
            parts.push(part);
            directory = parent;
        }
        parts.reverse();
        parts.join(&b'/')
    }

    fn name_in_image(&self, directory: Node, node: Node) -> Option<Vec<u8>> {
        let tree = self.tree?;
        let mut entries = tree.entries(&tree.record(directory)?, None);
        entries.find(|entry| Node::from(entry.node) == node).map(|entry| entry.name.into())
    }
}

/// Whether a part of a file has no data, so that programs read zeros there.
fn has_hole(file: &File) -> bool {
    let Content::Data(data) = &file.content else { return false };
    let held = data.held.keys().map(|&at| (u64::from(at), 1));
    let stored = data.blocks.iter().map(|extent| (u64::from(extent.at), u64::from(extent.count)));
    let mut pieces: Vec<(u64, u64)> = held.chain(stored).collect();
    pieces.sort_unstable();
    let mut end = data.image.div_ceil(BLOCK);
    for (at, count) in pieces {
        if at > end {
            break;
        }
        end = end.max(at + count);
    }
    end < file.header.size.div_ceil(BLOCK)
}

/// Everything here fits, because it was looked up before. If not, whoever checks the result sees it.
fn change(table: &mut Table, update: Update) {
    let _ = table.apply(&update, &mut |_| {});
}

fn new_directory(node: Node, now: Time) -> Update<'static> {
    let header = FileHeader {
        kind: Kind::Directory,
        permissions: 0o755,
        owner: 0,
        group: 0,
        links: 2,
        size: 0,
        device: 0,
        read: now,
        modified: now,
        changed: now,
        created: now,
    };
    Update::File { node, header, start: FileStart::Directory { parent: ROOT, image: false } }
}

/// Gives a file of the image its own place in the table, like `State::adopt`.
fn from_image(tree: &Tree, node: Node, now: Time) -> Option<Update<'_>> {
    let record = tree.record(node)?;
    let Attributes { kind, permissions, owner, group, links, device, .. } = record.attributes();
    let time = record.modified as Time;
    let header = FileHeader {
        kind,
        permissions,
        owner,
        group,
        links,
        size: record.size,
        device,
        read: time,
        modified: time,
        changed: time,
        created: now,
    };
    let start = match kind {
        Kind::File => FileStart::Data { image: record.size },
        Kind::Directory => FileStart::Directory { parent: record.data, image: true },
        Kind::Symlink => FileStart::Target(tree.link_target(&record)),
        _ => FileStart::Nothing,
    };
    Some(Update::File { node, header, start })
}
