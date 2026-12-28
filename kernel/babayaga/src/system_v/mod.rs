//! System V IPC: shared memory, semaphores and message queues that belong to no
//! process, and that others find by a number, the key.
//!
//! This has what the three kinds have in common: keys, IDs and rights. The rules are
//! Linux's, down to the order of the checks (`ipc/` there). kernel/programs/calls/ipc.c
//! compares them. The segments of shared memory are in shared_memory/segments.rs.

use crate::abi::{EACCES, EEXIST, EINVAL, ENOENT, ENOMEM, ENOSPC, EPERM};
use crate::users::{IPC_OWNER, SYS_ADMIN, User};
use crate::{Error, Result};
use alloc::vec::Vec;

pub mod listing;
pub mod messages;
pub mod semaphores;

/// Always makes a new object, which nobody finds by its key.
pub const IPC_PRIVATE: i32 = 0;

// Flags.
pub const IPC_CREAT: i32 = 0o1000;
const IPC_EXCL: i32 = 0o2000;
pub const IPC_NOWAIT: i32 = 0o4000;

// Commands that all three kinds know.
pub const IPC_RMID: i32 = 0;
pub const IPC_SET: i32 = 1;
pub const IPC_STAT: i32 = 2;
pub const IPC_INFO: i32 = 3;

pub const MAY_READ: i32 = 0o444;
pub const MAY_WRITE: i32 = 0o222;
pub const MAY_RUN: i32 = 0o111;

/// `struct ipc64_perm`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Rights {
    pub key: i32,
    pub uid: u32,
    pub gid: u32,
    /// Who created it. Keeps the rights of an owner.
    pub cuid: u32,
    pub cgid: u32,
    pub mode: u32,
    /// The upper part of the ID.
    pub sequence: u16,
    padding: [u16; 3],
    unused: [u64; 2],
}

impl Rights {
    fn new(user: &User, key: i32, flags: i32) -> Self {
        Self {
            key,
            uid: user.euid,
            gid: user.egid,
            cuid: user.euid,
            cgid: user.egid,
            mode: flags as u32 & 0o777,
            sequence: 0,
            padding: [0; 3],
            unused: [0; 2],
        }
    }

    /// May the user do this? As in Linux, it is enough if `wanted` has the bits of one of
    /// the three groups.
    pub fn check(&self, user: &User, wanted: i32) -> Result<()> {
        let wanted = (wanted >> 6 | wanted >> 3 | wanted) as u32;
        let granted = if user.euid == self.cuid || user.euid == self.uid {
            self.mode >> 6
        } else if user.has_group(self.cgid) || user.has_group(self.gid) {
            self.mode >> 3
        } else {
            self.mode
        };
        if wanted & !granted & 7 == 0 || user.can(IPC_OWNER) { Ok(()) } else { Err(Error(EACCES)) }
    }

    /// May the user change or remove the object?
    fn check_owner(&self, user: &User) -> Result<()> {
        let is_owner = user.euid == self.cuid || user.euid == self.uid || user.can(SYS_ADMIN);
        if is_owner { Ok(()) } else { Err(Error(EPERM)) }
    }

    /// For the command `IPC_SET`.
    pub fn change(&mut self, new: &Rights) -> Result<()> {
        if new.uid == u32::MAX || new.gid == u32::MAX {
            return Err(Error(EINVAL));
        }
        self.uid = new.uid;
        self.gid = new.gid;
        self.mode = self.mode & !0o777 | new.mode & 0o777;
        Ok(())
    }
}

#[repr(C)]
pub struct Object<T> {
    pub id: i32,
    pub rights: Rights,
    pub value: T,
}

/// The lower bits of an ID are the index in the table.
const INDEX_BITS: u32 = 15;
const INDEX: i32 = (1 << INDEX_BITS) - 1;
const SEQUENCES: i32 = i32::MAX >> INDEX_BITS;

/// All objects of one kind in a container.
///
/// Programs keep IDs in files, and one that was removed must not mean something else soon
/// after. So the indexes are used in turn, and the upper part of the ID counts the turns.
#[repr(C)]
pub struct Table<T> {
    slots: Vec<Option<Object<T>>>,
    len: usize,
    /// The index after the last one that was given out.
    next: usize,
    sequence: i32,
}

impl<T> Table<T> {
    pub const EMPTY: Self = Self { slots: Vec::new(), len: 0, next: 0, sequence: 0 };

    pub fn len(&self) -> usize {
        self.len
    }

    /// The highest index that is in use, or 0.
    pub fn last_index(&self) -> i64 {
        self.slots.iter().rposition(Option::is_some).unwrap_or(0) as i64
    }

    pub fn iter(&self) -> impl Iterator<Item = &Object<T>> {
        self.slots.iter().flatten()
    }

    /// Finds an object by its ID.
    pub fn get(&mut self, id: i32) -> Result<&mut Object<T>> {
        match self.at(id) {
            Ok(object) if object.id == id => Ok(object),
            _ => Err(Error(EINVAL)),
        }
    }

    /// Finds an object by its index. The upper part of the number does not count.
    pub fn at(&mut self, index: i32) -> Result<&mut Object<T>> {
        let slot = self.slots.get_mut((index & INDEX) as usize).filter(|_| index >= 0);
        slot.and_then(Option::as_mut).ok_or(Error(EINVAL))
    }

    /// Finds an object that the user wants to change or remove.
    pub fn owned(&mut self, id: i32, user: &User) -> Result<&mut Object<T>> {
        let object = self.get(id)?;
        object.rights.check_owner(user)?;
        Ok(object)
    }

    /// Finds an object by its key, or creates one. `fits` says whether the one that is
    /// there is what the caller wants, `create` gets the ID of the new one, and there can
    /// be `limit` of them at most.
    pub fn find_or_create(
        &mut self,
        user: &User,
        key: i32,
        flags: i32,
        limit: usize,
        fits: impl FnOnce(&T) -> Result<()>,
        create: impl FnOnce(i32) -> Result<T>,
    ) -> Result<i32> {
        if key != IPC_PRIVATE {
            if let Some(object) = self.iter().find(|object| object.rights.key == key) {
                if flags & IPC_CREAT != 0 && flags & IPC_EXCL != 0 {
                    return Err(Error(EEXIST));
                }
                fits(&object.value)?;
                object.rights.check(user, flags)?;
                return Ok(object.id);
            }
            if flags & IPC_CREAT == 0 {
                return Err(Error(ENOENT));
            }
        }
        self.add(Rights::new(user, key, flags), limit, create)
    }

    fn add(&mut self, rights: Rights, limit: usize, create: impl FnOnce(i32) -> Result<T>) -> Result<i32> {
        let index = self.new_index().filter(|_| self.len < limit).ok_or(Error(ENOSPC))?;
        let sequence = if index < self.next { (self.sequence + 1) % SEQUENCES } else { self.sequence };
        let id = sequence << INDEX_BITS | index as i32;
        if index >= self.slots.len() {
            self.slots.try_reserve(index + 1 - self.slots.len()).map_err(|_| Error(ENOMEM))?;
            self.slots.resize_with(index + 1, || None);
        }
        let value = create(id)?;
        self.slots[index] =
            Some(Object { id, rights: Rights { sequence: sequence as u16, ..rights }, value });
        self.next = index + 1;
        self.sequence = sequence;
        self.len += 1;
        Ok(id)
    }

    fn new_index(&self) -> Option<usize> {
        /// So many indexes are used before it begins again with the first one.
        const LEAST: usize = 64;
        let end = (self.len * 3 / 2).max(LEAST).min(INDEX as usize + 1);
        let is_free = |index: &usize| self.slots.get(*index).is_none_or(Option::is_none);
        (self.next..end).find(is_free).or_else(|| (0..end).find(is_free))
    }

    pub fn remove(&mut self, id: i32) -> Option<T> {
        let slot = self.slots.get_mut((id & INDEX) as usize)?;
        let object = slot.take_if(|object| object.id == id)?;
        self.len -= 1;
        Some(object.value)
    }
}
