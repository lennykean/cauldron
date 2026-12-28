//! Remembers in which directories or files something changes, for the editor: see `files.follow`
//! and `files.follow_entries`.
//!
//! There are two sources. A file system says where a name is new, gone or moved, whoever does
//! that. It does not know in which directory a file was found that somebody writes to, but an open
//! file does, so writes come from files.rs.
//!
//! [`note_entry`] is called while a file system is locked. So nobody calls a file system while the
//! list is locked.

use crate::file_system::{Node, What};
use crate::mounts::Location;
use crate::sync::Lock;
use alloc::boxed::Box;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::sync::Arc;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicU32, AtomicU64, Ordering::{Acquire, Relaxed, SeqCst}};

/// With more directories than this, whoever asks for folders should look at everything again.
const MAX_DIRECTORIES: usize = 100;
/// Bounded memory for file-level followers, matching Linux inotify's default event queue.
pub const MAX_ENTRIES: usize = 16_384;

pub struct Follower(Arc<Changes>);

struct Changes {
    files: u32,
    device: u64,
    state: Lock<State>,
}

type EntryMap = BTreeMap<Node, BTreeMap<Box<[u8]>, EntryKind>>;
type WriteMap = BTreeMap<Node, BTreeMap<Node, Box<[u8]>>>;
pub type DeletedMap = BTreeMap<Node, BTreeSet<Box<[u8]>>>;

enum State {
    Directories(BTreeSet<Node>),
    Entries {
        entries: EntryMap,
        writes: WriteMap,
        count: usize,
        overflow: bool,
        deleted: DeletedMap,
        deleted_count: usize,
        deleted_overflow: bool,
    },
}

pub enum Changed {
    Nothing,
    In(BTreeSet<Node>),
    TooMuch,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum EntryKind {
    Created,
    MovedDirectory,
    Changed,
    Deleted,
}

pub enum Entries {
    Nothing,
    Some { entries: EntryMap, writes: WriteMap },
    TooMuch { deleted: Option<DeletedMap> },
}

static LIST: Lock<Vec<Arc<Changes>>> = Lock::new(Vec::new());
/// How many are in the list. Usually nobody follows anything, and this has to cost nothing.
static COUNT: AtomicU32 = AtomicU32::new(0);
/// Bumped when a follower begins or drains a batch, so repeated writes to one open file skip locking.
static GENERATION: AtomicU64 = AtomicU64::new(1);

#[inline]
pub fn any() -> bool {
    COUNT.load(Relaxed) != 0
}

#[inline]
pub fn generation() -> u64 {
    GENERATION.load(Acquire)
}

impl Follower {
    pub fn new(files: u32, device: u64) -> Self {
        Self::with_state(files, device, State::Directories(BTreeSet::new()))
    }

    pub fn new_entries(files: u32, device: u64) -> Self {
        let state = State::Entries {
            entries: BTreeMap::new(),
            writes: BTreeMap::new(),
            count: 0,
            overflow: false,
            deleted: BTreeMap::new(),
            deleted_count: 0,
            deleted_overflow: false,
        };
        Self::with_state(files, device, state)
    }

    fn with_state(files: u32, device: u64, state: State) -> Self {
        let changes = Arc::new(Changes { files, device, state: Lock::new(state) });
        LIST.lock().push(changes.clone());
        GENERATION.fetch_add(1, SeqCst);
        COUNT.fetch_add(1, SeqCst);
        Self(changes)
    }

    pub fn take(&self) -> Changed {
        let mut state = self.0.state.lock();
        let State::Directories(ref mut directories) = *state else { return Changed::Nothing };
        if directories.is_empty() {
            return Changed::Nothing;
        }
        // Bump generation before draining so concurrent writes after this point note into the next batch.
        GENERATION.fetch_add(1, SeqCst);
        let directories = core::mem::take(directories);
        match directories.len() {
            0 => Changed::Nothing,
            1..=MAX_DIRECTORIES => Changed::In(directories),
            _ => Changed::TooMuch,
        }
    }

    pub fn take_entries(&self) -> Entries {
        let mut state = self.0.state.lock();
        let State::Entries {
            ref mut entries,
            ref mut writes,
            ref mut count,
            ref mut overflow,
            ref mut deleted,
            ref mut deleted_count,
            ref mut deleted_overflow,
        } = *state
        else {
            return Entries::Nothing;
        };
        if !*overflow && entries.is_empty() && writes.is_empty() {
            return Entries::Nothing;
        }
        GENERATION.fetch_add(1, SeqCst);
        let was_overflow = core::mem::replace(overflow, false);
        let was_deleted_overflow = core::mem::replace(deleted_overflow, false);
        *count = 0;
        *deleted_count = 0;
        let (entries, writes, deleted) =
            (core::mem::take(entries), core::mem::take(writes), core::mem::take(deleted));
        if was_overflow {
            Entries::TooMuch { deleted: (!was_deleted_overflow).then_some(deleted) }
        } else {
            Entries::Some { entries, writes }
        }
    }
}

impl Drop for Follower {
    fn drop(&mut self) {
        LIST.lock().retain(|other| !Arc::ptr_eq(other, &self.0));
        COUNT.fetch_sub(1, SeqCst);
    }
}

fn check_limit(
    entries: &mut EntryMap,
    writes: &mut WriteMap,
    count: &mut usize,
    overflow: &mut bool,
    deleted: &mut DeletedMap,
    deleted_count: &mut usize,
    deleted_overflow: &mut bool,
) {
    if *count > MAX_ENTRIES {
        *overflow = true;
        for (directory, map) in core::mem::take(entries) {
            for (name, kind) in map {
                if kind == EntryKind::Deleted && !*deleted_overflow {
                    if deleted.entry(directory).or_default().insert(name) {
                        *deleted_count += 1;
                        if *deleted_count > MAX_ENTRIES {
                            *deleted_overflow = true;
                            deleted.clear();
                            *deleted_count = 0;
                        }
                    }
                }
            }
        }
        writes.clear();
        *count = 0;
    }
}

fn update_entry(
    state: &mut State,
    directory: Node,
    name: &[u8],
    what: What,
    is_directory: bool,
    replaced: bool,
    child: Option<Node>,
) {
    match state {
        State::Directories(directories) => {
            if directories.len() <= MAX_DIRECTORIES {
                directories.insert(directory);
            }
        }
        State::Entries {
            entries,
            writes,
            count,
            overflow,
            deleted,
            deleted_count,
            deleted_overflow,
        } if !*overflow => {
            if is_directory
                && matches!(what, What::Removed | What::MovedFrom)
                && let Some(child_node) = child
            {
                // When a folder goes, what was noted inside it can go too, leaving one entry in its parent.
                if let Some(removed) = entries.remove(&child_node) {
                    *count -= removed.len();
                }
                if let Some(removed) = writes.remove(&child_node) {
                    *count -= removed.len();
                }
            }
            let map = entries.entry(directory).or_default();
            match (what, map.get_mut(name)) {
                (What::Created, Some(kind)) if *kind == EntryKind::Deleted => *kind = EntryKind::Changed,
                (What::Created, None) => { map.insert(name.into(), EntryKind::Created); *count += 1; }
                (What::MovedTo, slot) => {
                    let next = if is_directory {
                        EntryKind::MovedDirectory
                    } else if replaced {
                        EntryKind::Changed
                    } else {
                        EntryKind::Created
                    };
                    match slot {
                        Some(kind) => {
                            *kind = if is_directory {
                                EntryKind::MovedDirectory
                            } else if *kind == EntryKind::Created {
                                // A new file replaced via a temporary file in the same batch is still new.
                                EntryKind::Created
                            } else if *kind == EntryKind::Deleted {
                                EntryKind::Changed
                            } else {
                                next
                            };
                        }
                        None => {
                            map.insert(name.into(), next);
                            *count += 1;
                        }
                    }
                }
                (What::Removed | What::MovedFrom, Some(EntryKind::Created)) => {
                    // Created and removed before anyone saw it.
                    map.remove(name);
                    *count -= 1;
                    if map.is_empty() { entries.remove(&directory); }
                }
                (What::Removed | What::MovedFrom, Some(kind)) => *kind = EntryKind::Deleted,
                (What::Removed | What::MovedFrom, None) => { map.insert(name.into(), EntryKind::Deleted); *count += 1; }
                (What::Written, None) => { map.insert(name.into(), EntryKind::Changed); *count += 1; }
                _ => return,
            }
            check_limit(entries, writes, count, overflow, deleted, deleted_count, deleted_overflow);
        }
        State::Entries { deleted, deleted_count, deleted_overflow, .. } if !*deleted_overflow => {
            match what {
                What::Removed | What::MovedFrom => {
                    if is_directory
                        && let Some(child_node) = child
                        && let Some(gone) = deleted.remove(&child_node)
                    {
                        *deleted_count -= gone.len();
                    }
                    if deleted.entry(directory).or_default().insert(name.into()) {
                        *deleted_count += 1;
                        if *deleted_count > MAX_ENTRIES {
                            *deleted_overflow = true;
                            deleted.clear();
                            *deleted_count = 0;
                        }
                    }
                }
                What::Created | What::MovedTo => {
                    if let Some(names) = deleted.get_mut(&directory)
                        && names.remove(name)
                    {
                        *deleted_count -= 1;
                        if names.is_empty() {
                            deleted.remove(&directory);
                        }
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
}

/// Something has another name in this directory of a container or volume, or is new or gone.
#[inline]
pub fn note_entry(
    files: u32,
    directory: Node,
    name: &[u8],
    what: What,
    is_directory: bool,
    replaced: bool,
    child: Option<Node>,
) {
    if !any() {
        return;
    }
    for changes in LIST.lock().iter().filter(|changes| changes.files == files) {
        update_entry(&mut changes.state.lock(), directory, name, what, is_directory, replaced, child);
    }
}

/// Somebody has written to a file that was found in this directory.
#[inline]
pub fn note_write(directory: &Location, file: Node, name: &[u8]) {
    if !any() {
        return;
    }
    for changes in LIST.lock().iter().filter(|changes| changes.device == directory.device()) {
        match &mut *changes.state.lock() {
            State::Directories(directories) => {
                if directories.len() <= MAX_DIRECTORIES {
                    directories.insert(directory.node);
                }
            }
            State::Entries {
                entries,
                writes,
                count,
                overflow,
                deleted,
                deleted_count,
                deleted_overflow,
            } if !*overflow => {
                let map = writes.entry(directory.node).or_default();
                if !map.contains_key(&file) {
                    map.insert(file, name.into());
                    *count += 1;
                    check_limit(
                        entries,
                        writes,
                        count,
                        overflow,
                        deleted,
                        deleted_count,
                        deleted_overflow,
                    );
                }
            }
            _ => {}
        }
    }
}
