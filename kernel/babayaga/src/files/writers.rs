//! Which files somebody has open for writing, and which ones run as programs, in all containers.
//!
//! As on Linux, nobody can write to a program while it runs, or run a file that somebody else
//! is still writing: ETXTBSY. That is why package managers put a new file in its place.
//!
//! A shared mapping of a file from an image is only a private copy, as in Docker. That ends as
//! soon as somebody opens the file for writing, also if nothing is written after that.

use crate::abi::{ENOMEM, ETXTBSY};
use crate::file_system::Node;
use crate::mounts::Location;
use crate::sync::Lock;
use crate::{Error, Result};
use alloc::vec::Vec;

/// What an open file does with its file.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Reads,
    Writes,
    /// It writes, and it is what `memfd_create` has returned. Such a file can still run.
    Made,
    /// A process runs it.
    Runs,
}

#[repr(C)]
struct Uses {
    /// The number of the file system.
    device: u64,
    node: Node,
    /// How many open files there are for each role.
    writing: u32,
    made: u32,
    running: u32,
    /// Somebody has opened it for writing.
    is_touched: bool,
}

/// Sorted by file system and file.
static USES: Lock<Vec<Uses>> = Lock::new(Vec::new());

fn place_of(uses: &[Uses], file: &Location) -> core::result::Result<usize, usize> {
    let key = (file.device(), file.node);
    uses.binary_search_by_key(&key, |uses| (uses.device, uses.node))
}

fn look<T>(file: &Location, at: impl FnOnce(&Uses) -> T) -> Option<T> {
    let uses = USES.lock();
    place_of(&uses, file).ok().map(|place| at(&uses[place]))
}

/// Somebody opens a file.
pub fn add(file: &Location, role: Role) -> Result<()> {
    if role == Role::Reads {
        return Ok(());
    }
    let mut uses = USES.lock();
    let place = match place_of(&uses, file) {
        Ok(place) => place,
        Err(place) => {
            uses.try_reserve(1).map_err(|_| Error(ENOMEM))?;
            let (device, node) = (file.device(), file.node);
            uses.insert(place, Uses { device, node, writing: 0, made: 0, running: 0, is_touched: false });
            place
        }
    };
    let uses = &mut uses[place];
    match role {
        // Then there was an entry already, so nothing is left behind.
        Role::Writes if uses.running > 0 => return Err(Error(ETXTBSY)),
        Role::Runs if uses.writing > 0 => return Err(Error(ETXTBSY)),
        Role::Runs => uses.running += 1,
        Role::Writes => uses.writing += 1,
        Role::Made => uses.made += 1,
        Role::Reads => {}
    }
    uses.is_touched |= role != Role::Runs;
    Ok(())
}

/// Somebody closes a file.
pub fn remove(file: &Location, role: Role) {
    if role == Role::Reads {
        return;
    }
    // Otherwise, `is_from_image` says it from now on.
    let has_to_stay = file.is_from_image(file.node);
    let mut uses = USES.lock();
    let Ok(place) = place_of(&uses, file) else { return };
    let this = &mut uses[place];
    match role {
        Role::Writes => this.writing -= 1,
        Role::Made => this.made -= 1,
        Role::Runs => this.running -= 1,
        Role::Reads => {}
    }
    let is_used = this.writing + this.made + this.running > 0;
    if !is_used && !(this.is_touched && has_to_stay) {
        uses.remove(place);
    }
}

/// How many open files there are for writing to this file.
pub fn count(file: &Location) -> u32 {
    look(file, |uses| uses.writing + uses.made).unwrap_or(0)
}

/// Fails if a process runs the file.
pub fn check_writable(file: &Location) -> Result<()> {
    if look(file, |uses| uses.running > 0) == Some(true) { Err(Error(ETXTBSY)) } else { Ok(()) }
}

/// Fails if somebody has the file open for writing.
pub fn check_runnable(file: &Location) -> Result<()> {
    if look(file, |uses| uses.writing > 0) == Some(true) { Err(Error(ETXTBSY)) } else { Ok(()) }
}

/// Has the file still the data of an image, and nobody has ever opened it for writing?
pub fn is_untouched(file: &Location) -> bool {
    file.is_from_image(file.node) && look(file, |uses| uses.is_touched) != Some(true)
}

/// A file system goes away.
pub fn forget(device: u64) {
    USES.lock().retain(|uses| uses.device != device);
}
