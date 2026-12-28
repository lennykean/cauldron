//! Reading directories.

use super::{OpenFile, Position, Target};
use crate::abi::*;
use crate::file_system::*;
use crate::inotify;
use crate::mounts::Location;
use crate::program::Address;
use crate::{Error, Result, heap};
use core::ptr;

/// The name that a program has read last. The file system goes on after it, also if
/// it is gone by then.
#[repr(C)]
pub struct LastName {
    /// A block of `NAME_MAX` bytes, or null.
    text: *mut u8,
    len: usize,
}

impl LastName {
    pub const NONE: Self = Self { text: ptr::null_mut(), len: 0 };

    fn make_room(&mut self) -> Result<()> {
        if self.text.is_null() {
            self.text = heap::allocate(NAME_MAX as usize)?;
        }
        Ok(())
    }

    fn set(&mut self, name: &[u8]) {
        // No file system has longer names. Without this, a mistake in one of them would write
        // over what other containers have.
        assert!(name.len() <= NAME_MAX as usize);
        unsafe { self.text.copy_from_nonoverlapping(name.as_ptr(), name.len()) };
        self.len = name.len();
    }

    fn copy<'a>(&self, to: &'a mut [u8; NAME_MAX as usize]) -> &'a [u8] {
        unsafe { to.as_mut_ptr().copy_from_nonoverlapping(self.text, self.len) };
        &to[..self.len]
    }
}

impl Drop for LastName {
    fn drop(&mut self) {
        if !self.text.is_null() {
            heap::release(self.text, NAME_MAX as usize);
        }
    }
}

impl Position {
    /// Makes a directory continue at a position. The file system only knows
    /// names, so this counts entries from the start.
    pub fn move_to_entry(&mut self, directory: &Location, offset: u64) -> Result<()> {
        self.after.make_room()?;
        self.after.len = 0;
        let mut left = offset.saturating_sub(2);
        if left > 0 {
            directory.list(directory.node, b"", &mut |entry| {
                self.after.set(entry.name);
                left -= 1;
                left > 0
            })?;
        }
        Ok(())
    }
}

impl OpenFile {
    /// Reads the entries of a directory into the program's memory. `root` is above
    /// itself.
    pub fn list(&self, root: &Location, to: Address, len: u32) -> Result<u32> {
        let directory = match self.target {
            Target::Directory => &self.file,
            Target::Nothing => return Err(Error(EBADF)),
            _ => return Err(Error(ENOTDIR)),
        };
        if directory.attributes(directory.node)?.links == 0 {
            return Err(Error(ENOENT)); // It was deleted.
        }
        let mut position = self.position.lock();
        let mut list = EntryWriter { to, room: len, written: 0, offset: position.offset, error: None };
        // The first two entries are not in the file system.
        while list.offset < 2 {
            let (name, node) = match list.offset {
                0 => (&b"."[..], directory.node),
                _ => (&b".."[..], directory.parent(root)?.node),
            };
            if !list.add(name, node, Kind::Directory) {
                break;
            }
            position.offset = list.offset;
        }
        if list.offset >= 2 && list.error.is_none() {
            position.after.make_room()?;
            let mut after = [0; NAME_MAX as usize];
            let after = position.after.copy(&mut after);
            let empty = directory.empty_places();
            directory.list(directory.node, after, &mut |entry| {
                let added = empty.contains(&entry.node) || list.add(entry.name, entry.node, entry.kind);
                if added {
                    position.after.set(entry.name);
                }
                added
            })?;
            position.offset = list.offset;
        }
        self.tell(inotify::READ);
        if !position.read_noted {
            self.note_read();
            position.read_noted = true;
        }
        match list.error {
            Some(error) if list.written == 0 => Err(error),
            _ => Ok(list.written),
        }
    }
}

/// Writes `directory_entry` structures. Linux's `linux_dirent64` is the same.
struct EntryWriter {
    to: Address,
    room: u32,
    written: u32,
    offset: u64,
    error: Option<Error>,
}

impl EntryWriter {
    /// Returns false if the entry does not fit.
    fn add(&mut self, name: &[u8], node: Node, kind: Kind) -> bool {
        const NAME: usize = core::mem::offset_of!(DirectoryEntry, name);
        let size = (NAME + name.len() + 1).next_multiple_of(8);
        if size as u32 > self.room - self.written {
            // Too small for even one entry.
            self.error = Some(Error(EINVAL));
            return false;
        }
        let mut record = [0u8; (NAME + NAME_MAX as usize + 1).next_multiple_of(8)];
        record[..8].copy_from_slice(&node.to_le_bytes());
        record[8..16].copy_from_slice(&(self.offset + 1).to_le_bytes());
        record[16..18].copy_from_slice(&(size as u16).to_le_bytes());
        record[18] = (kind as u32 >> 12) as u8; // Linux's DT_ numbers are made this way.
        record[NAME..NAME + name.len()].copy_from_slice(name);
        if let Err(error) = self.to.add(self.written).write_bytes(&record[..size]) {
            self.error = Some(error);
            return false;
        }
        self.written += size as u32;
        self.offset += 1;
        true
    }
}
