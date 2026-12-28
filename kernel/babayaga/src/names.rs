//! Calls that work on names: creating, removing, renaming and describing files.

use crate::abi::*;
use crate::file_system::*;
use crate::heap::Buffer;
use crate::mounts::{NO_PROGRAMS, STRICT_TIMES, Type};
use crate::paths::{self, Found, LastLink, Location, rule};
use crate::process::{self, Process};
use crate::program::{self, Address};
use crate::users::{self, User};
use crate::{Error, Result, files, host, storage};
use alloc::format;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// Bits in the permissions. A program with one of the first two runs with the
/// rights of its owner or its group. In a directory, the second one makes new
/// files belong to its group, and the third one protects files from others.
pub const SET_USER: u32 = 0o4000;
pub const SET_GROUP: u32 = 0o2000;
const STICKY: u32 = 0o1000;
const GROUP_MAY_WRITE: u32 = 0o020;
pub const GROUP_MAY_RUN: u32 = 0o010;
const OTHERS_MAY_WRITE: u32 = 0o002;

/// A path, with the number of the directory where it begins.
#[derive(Clone, Copy)]
pub struct Path<'a> {
    pub dirfd: i32,
    /// Or why it could not be read. A call with two paths follows the first one before
    /// it cares about that.
    pub text: Result<&'a [u8]>,
}

fn now() -> Time {
    host::now(CLOCK_REALTIME)
}

pub fn walk(who: &Process, path: Path, last_link: LastLink) -> Result<Found> {
    let text = path.text?;
    paths::walk(who, &*who.start_of(path.dirfd, text)?, text, last_link)
}

/// Finds the file that a path leads to. With AT_EMPTY_PATH and an empty path, that is
/// what `dirfd` refers to.
pub fn find(who: &Process, path: Path, flags: u32) -> Result<Location> {
    find_with(who, path, flags, 0)?.file.ok_or(Error(ENOENT))
}

/// The same for somebody who wants to know the file's name as well, or has `rules` for the way.
pub fn find_with(who: &Process, path: Path, flags: u32, rules: u32) -> Result<Found> {
    if path.text?.is_empty() && flags & AT_EMPTY_PATH != 0 {
        let file = if path.dirfd == AT_FDCWD { who.directory() } else { who.files.get_any(path.dirfd)? };
        return Ok(Found::through(file));
    }
    let last_link = if flags & AT_SYMLINK_NOFOLLOW != 0 { LastLink::Keep } else { LastLink::Follow };
    let text = path.text?;
    paths::walk_with(who, &*who.start_of(path.dirfd, text)?, text, last_link, rules)
}

pub fn check_flags(flags: u32, known: u32) -> Result<()> {
    if flags & !known != 0 { Err(Error(EINVAL)) } else { Ok(()) }
}

pub fn describe(attributes: &Attributes, file: &Location) -> Stat {
    Stat {
        dev: file.device(),
        ino: file.number(),
        mode: attributes.kind as u32 | attributes.permissions,
        nlink: attributes.links,
        uid: attributes.owner,
        gid: attributes.group,
        rdev: attributes.device,
        size: attributes.size as i64,
        blocks: attributes.blocks as i64,
        block_size: file.mount.instance.kind.block_size(),
        reserved: 0,
        atim: in_parts(attributes.read),
        mtim: in_parts(attributes.modified),
        ctim: in_parts(attributes.changed),
    }
}

/// The file system that a file is in.
pub fn describe_storage(file: &Location) -> Statvfs {
    const IS_VALID: u32 = 0x20;
    const RELATIVE_TIMES: u32 = 0x1000;
    /// As long as nobody has asked the browser. Programs only want to know whether there is enough.
    const PLENTY: Usage = Usage {
        block_size: 4096,
        blocks: 1 << 24,
        free_blocks: 1 << 23,
        files: 1 << 22,
        free_files: 1 << 21,
    };
    const NOTHING: Usage = Usage { block_size: 4096, blocks: 0, free_blocks: 0, files: 0, free_files: 0 };
    let kind = file.mount.instance.kind;
    let is_storage = matches!(kind, Type::LAYERS | Type::VOLUME | Type::MEMORY);
    let from_storage = || if is_storage { storage::space().unwrap_or(PLENTY) } else { NOTHING };
    let usage = file.usage().unwrap_or_else(|_| from_storage());
    let flags = match file.mount.flags() {
        flags if flags & STRICT_TIMES != 0 || file.mount.is_internal() => flags & !STRICT_TIMES,
        flags => flags | RELATIVE_TIMES,
    };
    Statvfs {
        kind: kind.magic,
        block_size: usage.block_size,
        blocks: usage.blocks,
        free: usage.free_blocks,
        available: usage.free_blocks,
        files: usage.files,
        free_files: usage.free_files,
        id: file.device(),
        longest_name: NAME_MAX as u32,
        fragment_size: usage.block_size,
        flags: flags | IS_VALID,
        reserved: [0; 5],
    }
}

/// How programs see the time of a file.
pub fn in_parts(time: Time) -> Timespec {
    Timespec { sec: time.div_euclid(1_000_000_000), nsec: time.rem_euclid(1_000_000_000) }
}

/// Fails if the user behind the program may not read, write or run a file. AT_EACCESS asks about
/// the rights of the program itself.
pub fn check_access(who: &Process, path: Path, access: i32, flags: u32) -> Result<()> {
    let (user, rules) = match flags & AT_EACCESS {
        0 => (who.user.get().behind(), rule::AS_USER_BEHIND),
        _ => (who.user.get(), 0),
    };
    let file = &find_with(who, path, flags, rules)?.file.ok_or(Error(ENOENT))?;
    if access == F_OK {
        return Ok(());
    }
    let attributes = file.attributes_for(file.node, &user)?;
    if file.kind == Kind::File && access & X_OK != 0 && file.mount.flags() & NO_PROGRAMS != 0 {
        return Err(Error(EACCES));
    }
    if !user.allows(&attributes, access) {
        return Err(Error(EACCES));
    }
    // Pipes, sockets and devices only have their names on the file system.
    let is_part = matches!(file.kind, Kind::File | Kind::Directory | Kind::Symlink);
    if access & W_OK != 0 && is_part { file.check_writable() } else { Ok(()) }
}

/// Creates something, unless its name is taken. `mode` is what the program asks for.
pub fn create(who: &Process, path: Path, new: New, mode: u32) -> Result<()> {
    let found = walk(who, path, LastLink::Name)?;
    if found.file.is_some() {
        return Err(Error(EEXIST));
    }
    if found.wants_directory && !matches!(new, New::Directory) {
        return Err(Error(ENOENT));
    }
    let directory = &found.directory;
    directory.check_writable()?;
    who.may_change(directory)?;
    // Device 0 is what layered file systems use to say that a file was deleted. It opens
    // nothing, so everybody may create it.
    let is_device = matches!(new, New::BlockDevice(_) | New::CharDevice(1..));
    if is_device && !who.can(users::MKNOD) {
        return Err(Error(EPERM));
    }
    let mut owner = who.owner(directory, mode, matches!(new, New::Directory))?;
    if matches!(new, New::Symlink(_)) {
        owner.permissions = 0o777; // A symlink has none of its own.
    }
    let node = directory.create(directory.node, found.name(), new, owner, now())?;
    directory.release(node);
    Ok(())
}

/// Creates what the file type in `mode` says. The other bits are the permissions.
pub fn create_node(who: &Process, path: Path, mode: u32, device: u64) -> Result<()> {
    let new = match mode & S_IFMT {
        0 | S_IFREG => New::File,
        S_IFCHR => New::CharDevice(device),
        S_IFBLK => New::BlockDevice(device),
        S_IFIFO => New::Pipe,
        S_IFSOCK => New::Socket,
        S_IFDIR => return Err(Error(EPERM)),
        _ => return Err(Error(EINVAL)),
    };
    create(who, path, new, mode & 0o7777)
}

pub fn create_directory(who: &Process, path: Path, mode: u32) -> Result<()> {
    // The other two bits only work with chmod, as on Linux.
    create(who, path, New::Directory, mode & 0o1777)
}

pub fn create_symlink(who: &Process, target: &[u8], path: Path) -> Result<()> {
    if target.is_empty() { Err(Error(ENOENT)) } else { create(who, path, New::Symlink(target), 0) }
}

pub fn read_link(file: &Location, to: Address, len: u32) -> Result<u32> {
    if len == 0 {
        return Err(Error(EINVAL));
    }
    let mut target = [0; PATH_MAX as usize];
    let size = file.read_link(file.node, &mut target)?;
    let count = size.min(target.len()).min(len as usize);
    to.write_bytes(&target[..count])?;
    Ok(count as u32)
}

/// In a directory with the sticky bit, like `/tmp`, only the owner of a file may
/// remove it.
fn may_remove(who: &Process, directory: &Location, file: &Location) -> Result<()> {
    who.may_change(directory)?;
    if who.can(users::FOWNER) {
        return Ok(());
    }
    let user = who.user.lock().fsuid;
    let above = directory.attributes(directory.node)?;
    if above.permissions & STICKY == 0 || above.owner == user || file.attributes(file.node)?.owner == user {
        Ok(())
    } else {
        Err(Error(EPERM))
    }
}

pub fn remove(who: &Process, path: Path, flags: u32) -> Result<()> {
    check_flags(flags, AT_REMOVEDIR)?;
    remove_found(who, walk(who, path, LastLink::Name)?, flags & AT_REMOVEDIR != 0)
}

/// Removes a file by its name in a directory.
pub fn remove_from(who: &Process, directory: &Location, name: &[u8]) -> Result<()> {
    remove_found(who, paths::walk(who, directory, name, LastLink::Name)?, false)
}

fn remove_found(who: &Process, mut found: Found, is_directory: bool) -> Result<()> {
    match found.name() {
        b"" | b"." | b".." if !is_directory => return Err(Error(EISDIR)),
        b"" => return Err(Error(EBUSY)),
        b"." => return Err(Error(EINVAL)),
        b".." => return Err(Error(ENOTEMPTY)),
        _ => {}
    }
    found.directory.check_writable()?;
    let file = found.file.take().ok_or(Error(ENOENT))?;
    if found.wants_directory && !is_directory {
        return Err(Error(if file.kind == Kind::Directory { EISDIR } else { ENOTDIR }));
    }
    may_remove(who, &found.directory, &file)?;
    match (is_directory, file.kind == Kind::Directory) {
        (true, false) => return Err(Error(ENOTDIR)),
        (false, true) => return Err(Error(EISDIR)),
        _ if file.is_mount_point() => return Err(Error(EBUSY)),
        _ => {}
    }
    // If nobody uses it, it goes away together with its last name.
    drop(file);
    found.directory.remove(found.directory.node, found.name(), is_directory, now())
}

/// Linking to somebody else's file needs the right to read and write it. The one
/// who made it could not delete it for good otherwise. This is a setting of Linux
/// that most systems turn on.
fn may_link(who: &Process, file: &Location) -> Result<()> {
    let attributes = file.attributes(file.node)?;
    let bits = attributes.permissions;
    let has_rights = bits & SET_USER != 0 || bits & (SET_GROUP | GROUP_MAY_RUN) == SET_GROUP | GROUP_MAY_RUN;
    let is_harmless = file.kind == Kind::File && !has_rights;
    match may_configure(who, &attributes) {
        Err(_) if is_harmless && who.user.get().allows(&attributes, R_OK | W_OK) => Ok(()),
        result => result,
    }
}

/// In a directory for everybody, such as `/tmp`, others can prepare something with the name that a
/// program is going to use. Linux has rules against that, which also hold for the administrator.
/// `/proc/sys/fs/protected_*` says that they are on, as in most distributions.
fn check_trust(user: u32, above: &Attributes, file: &Location) -> Result<()> {
    let owner = file.attributes(file.node)?.owner;
    if owner == above.owner || owner == user { Ok(()) } else { Err(Error(EACCES)) }
}

/// May this user follow the symlink that a path ends with?
pub fn may_follow(user: u32, directory: &Location, link: &Location) -> Result<()> {
    const SHARED: u32 = STICKY | OTHERS_MAY_WRITE;
    let above = directory.attributes(directory.node)?;
    if above.permissions & SHARED == SHARED { check_trust(user, &above, link) } else { Ok(()) }
}

/// May the process open this file with O_CREAT, although it is there already?
pub fn may_find_instead(who: &Process, directory: &Location, file: &Location) -> Result<()> {
    let above = directory.attributes(directory.node)?;
    let group = if file.kind == Kind::File { GROUP_MAY_WRITE } else { 0 };
    let is_shared = above.permissions & STICKY != 0 && above.permissions & (group | OTHERS_MAY_WRITE) != 0;
    if is_shared { check_trust(who.user.lock().fsuid, &above, file) } else { Ok(()) }
}

pub fn link(who: &Process, from: Path, to: Path, flags: u32) -> Result<()> {
    check_flags(flags, AT_SYMLINK_FOLLOW)?;
    let last_link = if flags & AT_SYMLINK_FOLLOW != 0 { LastLink::Follow } else { LastLink::Keep };
    let source = walk(who, from, last_link)?;
    let source = source.file.ok_or(Error(ENOENT))?;
    let target = walk(who, to, LastLink::Name)?;
    if target.file.is_some() {
        return Err(Error(EEXIST));
    }
    if target.wants_directory {
        return Err(Error(ENOENT));
    }
    target.directory.check_writable()?;
    if !source.is_same_mount(&target.directory) {
        return Err(Error(EXDEV));
    }
    may_link(who, &source)?;
    who.may_change(&target.directory)?;
    if source.kind == Kind::Directory {
        return Err(Error(EPERM));
    }
    source.link(source.node, target.directory.node, target.name(), now())
}

/// What `rename` does if there is something with the new name.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Existing {
    Replace,
    Refuse,
    /// The two change places. There has to be something.
    Exchange,
}

pub fn rename(who: &Process, from: Path, to: Path, existing: Existing) -> Result<()> {
    let source = walk(who, from, LastLink::Name)?;
    let target = walk(who, to, LastLink::Name)?;
    rename_found(who, &source, &target, existing)
}

pub fn rename_found(who: &Process, source: &Found, target: &Found, existing: Existing) -> Result<()> {
    let (from, to) = (&source.directory, &target.directory);
    // With a mount that shows a name, the two are in different file systems, but for the program they
    // are in the same directory. Then the file is copied.
    let is_other = !from.is_same_mount(to);
    if is_other && (existing == Existing::Exchange || !from.mount.is_by_name() && !to.mount.is_by_name()) {
        return Err(Error(EXDEV));
    }
    if !source.is_ordinary() {
        return Err(Error(EBUSY));
    }
    if !target.is_ordinary() {
        return Err(Error(if existing == Existing::Refuse { EEXIST } else { EBUSY }));
    }
    from.check_writable()?;
    to.check_writable()?;
    let file = source.file.as_ref().ok_or(Error(ENOENT))?;
    if is_other && file.kind != Kind::File {
        return Err(Error(EXDEV));
    }
    let is_directory = |file: &Location| file.kind == Kind::Directory;
    match (existing, &target.file) {
        (Existing::Refuse, Some(_)) => return Err(Error(EEXIST)),
        (Existing::Exchange, None) => return Err(Error(ENOENT)),
        (Existing::Exchange, Some(old)) if target.wants_directory && !is_directory(old) => {
            return Err(Error(ENOTDIR));
        }
        _ => {}
    }
    let wants_directory = source.wants_directory || target.wants_directory && existing != Existing::Exchange;
    if wants_directory && !is_directory(file) {
        return Err(Error(ENOTDIR));
    }
    if is_directory(file) && is_above(file, to)? {
        return Err(Error(EINVAL));
    }
    if let Some(old) = &target.file
        && is_directory(old)
        && is_above(old, from)?
    {
        return Err(Error(if existing == Existing::Exchange { EINVAL } else { ENOTEMPTY }));
    }
    if target.file.as_ref().is_some_and(|old| old.is_same_file(file)) {
        return Ok(()); // Two names of the same file: nothing to do.
    }
    may_remove(who, from, file)?;
    match &target.file {
        Some(old) => {
            may_remove(who, to, old)?;
            match (is_directory(file), is_directory(old)) {
                _ if existing == Existing::Exchange => {}
                (true, false) => return Err(Error(ENOTDIR)),
                (false, true) => return Err(Error(EISDIR)),
                _ => {}
            }
        }
        None => who.may_change(to)?,
    }
    // A directory that moves elsewhere gets another `..`, so that is a change to it.
    if !from.is_same_file(to) {
        if is_directory(file) {
            who.may(file, W_OK)?;
        }
        if let Some(old) =
            target.file.as_ref().filter(|old| existing == Existing::Exchange && is_directory(old))
        {
            who.may(old, W_OK)?;
        }
    }
    if file.is_mount_point() || target.file.as_ref().is_some_and(Location::is_mount_point) {
        return Err(Error(EBUSY));
    }
    let (old, new) = (source.name(), target.name());
    if is_other {
        copy_to(file, to, new, existing)?;
        return match from.remove(from.node, old, false, now()) {
            // Somebody else has removed it meanwhile. The copy is there.
            Err(Error(ENOENT)) => Ok(()),
            result => result,
        };
    }
    match existing {
        Existing::Replace => from.rename(from.node, old, to.node, new, now()),
        Existing::Refuse => from.rename_new(from.node, old, to.node, new, now()),
        Existing::Exchange => from.exchange(from.node, old, to.node, new, now()),
    }
}

/// Gives a copy of a file this name in the directory of another file system. As with `rename`, nobody
/// ever sees only a part of it there.
fn copy_to(file: &Location, directory: &Location, name: &[u8], existing: Existing) -> Result<()> {
    /// Nothing can stop a thread in the middle of this. `mv` copies larger ones by itself.
    const LARGEST: u64 = 16 << 20;
    static LAST_NUMBER: AtomicU32 = AtomicU32::new(0);
    let attributes = file.attributes(file.node)?;
    if attributes.size > LARGEST {
        return Err(Error(EXDEV));
    }
    let Attributes { permissions, owner, group, read, modified, .. } = attributes;
    let number = LAST_NUMBER.fetch_add(1, SeqCst);
    let draft = format!(".cauldron-{:x}-{number}", now() as u64);
    let owner = Owner { permissions, owner, group };
    let node = directory.create(directory.node, draft.as_bytes(), New::File, owner, now())?;
    let copy = directory.sibling(node, Kind::File);
    let result = copy_contents(file, &copy).and_then(|()| {
        copy.set_attributes(&Changes { read: Some(read), modified: Some(modified), ..Changes::default() })?;
        match existing {
            Existing::Refuse => {
                directory.rename_new(directory.node, draft.as_bytes(), directory.node, name, now())
            }
            _ => directory.rename(directory.node, draft.as_bytes(), directory.node, name, now()),
        }
    });
    if result.is_err() {
        let _ = directory.remove(directory.node, draft.as_bytes(), false, now());
    }
    result
}

fn copy_contents(from: &Location, to: &Location) -> Result<()> {
    let mut buffer = Buffer::new(64 << 10)?;
    let mut position = 0;
    loop {
        let mut piece = program::Output::to_kernel(&mut buffer);
        from.read(position, &mut piece)?;
        let count = piece.written() as usize;
        if count == 0 {
            return Ok(());
        }
        let mut piece = program::Input::from_kernel(&buffer[..count]);
        while piece.left() > 0 {
            position = to.write(Position::At(position), &mut piece, now())?;
        }
    }
}

/// Is a directory the same as another one in the same file system, or above it?
pub(crate) fn is_above(directory: &Location, other: &Location) -> Result<bool> {
    if directory.device() != other.device() {
        return Ok(false); // It is mounted on an entry of the other file system.
    }
    let top = other.root();
    let mut current = other.clone();
    loop {
        if current.node == directory.node {
            return Ok(true);
        }
        if current.node == top {
            return Ok(false);
        }
        let (node, kind) = current.lookup(current.node, b"..")?;
        current = current.sibling(node, kind);
    }
}

/// Fails unless the caller owns the file.
pub fn may_configure(who: &Process, attributes: &Attributes) -> Result<()> {
    let user = who.user.lock();
    if user.fsuid == attributes.owner || user.can(users::FOWNER) { Ok(()) } else { Err(Error(EPERM)) }
}

pub fn change_mode(who: &Process, file: &Location, mode: u32) -> Result<()> {
    file.check_writable()?;
    if file.kind == Kind::Symlink {
        return Err(Error(EOPNOTSUPP));
    }
    let attributes = file.attributes(file.node)?;
    may_configure(who, &attributes)?;
    // Nobody can give a program the rights of a group that they are not in.
    let forbidden = if who.user.get().is_in_group(attributes.group) { 0 } else { SET_GROUP };
    let permissions = Some(mode & 0o7777 & !forbidden);
    let changes = Changes { permissions, changed: Some(now()), ..Changes::default() };
    file.set_attributes(&changes)
}

/// The permissions of a file that somebody changes, without the rights that it
/// would give to whoever runs it. Without the right for the group to run it, the
/// second bit means something else.
fn without_rights(attributes: &Attributes, user: &User) -> u32 {
    let bits = attributes.permissions & !SET_USER;
    let keeps_group = bits & GROUP_MAY_RUN == 0 && user.is_in_group(attributes.group);
    if keeps_group { bits } else { bits & !SET_GROUP }
}

/// For a file whose contents somebody is about to change: otherwise they could
/// put a program of their own in place of one that has more rights than they do.
#[inline(always)]
pub fn remove_rights(who: &Process, file: &Location) -> Result<()> {
    if who.can(users::FSETID) { Ok(()) } else { remove_rights_of_others(who, file) }
}

#[inline(never)]
fn remove_rights_of_others(who: &Process, file: &Location) -> Result<()> {
    let attributes = file.attributes(file.node)?;
    let permissions = without_rights(&attributes, &who.user.get());
    if permissions == attributes.permissions {
        return Ok(());
    }
    file.set_attributes(&Changes { permissions: Some(permissions), ..Changes::default() })
}

pub fn change_owner(who: &Process, file: &Location, owner: u32, group: u32) -> Result<()> {
    file.check_writable()?;
    let attributes = file.attributes(file.node)?;
    let user = who.user.get();
    let [owner, group] = [owner, group].map(|id| if id == u32::MAX { None } else { Some(id) });
    // A program that runs with its owner's rights must not keep them when it
    // changes hands.
    let permissions = if file.kind == Kind::Directory {
        attributes.permissions
    } else {
        without_rights(&attributes, &user)
    };
    let has_new_permissions = permissions != attributes.permissions;
    // Others can only give their own files to one of their own groups.
    let is_owner = user.fsuid == attributes.owner;
    let keeps_owner = owner.is_none_or(|owner| is_owner && owner == attributes.owner);
    let keeps_group =
        group.is_none_or(|group| is_owner && (group == attributes.group || user.has_group(group)));
    if !user.can(users::CHOWN) && !(keeps_owner && keeps_group) {
        return Err(Error(EPERM));
    }
    if has_new_permissions {
        may_configure(who, &attributes)?;
    }
    let changes = Changes {
        permissions: has_new_permissions.then_some(permissions),
        owner,
        group,
        changed: Some(now()),
        ..Changes::default()
    };
    file.set_attributes(&changes)
}

/// `find` is only called if there is something to do.
pub fn change_times(
    who: &Process,
    times: Option<[Timespec; 2]>,
    find: impl FnOnce() -> Result<Location>,
) -> Result<()> {
    let are_all = |special| move |times: [Timespec; 2]| times.iter().all(|time| time.nsec == special);
    if times.is_some_and(are_all(UTIME_OMIT)) {
        return Ok(());
    }
    let file = find()?;
    let now = now();
    let is_touch = times.is_none_or(are_all(UTIME_NOW));
    let mut chosen = [Some(now); 2];
    for (chosen, time) in chosen.iter_mut().zip(times.into_iter().flatten()) {
        *chosen = match time.nsec {
            UTIME_NOW => Some(now),
            UTIME_OMIT => None,
            0..1_000_000_000 => Some(time.sec.saturating_mul(1_000_000_000).saturating_add(time.nsec)),
            _ => return Err(Error(EINVAL)),
        };
    }
    file.check_writable()?;
    match may_configure(who, &file.attributes(file.node)?) {
        // Whoever may write to a file may also say that it changed just now.
        Err(_) if is_touch => who.may(&file, W_OK)?,
        result => result?,
    }
    let changes = Changes { read: chosen[0], modified: chosen[1], changed: Some(now), ..Changes::default() };
    file.set_attributes(&changes)
}

/// Whom a directory belongs to that the host creates because a path needs it.
#[derive(Clone, Copy, PartialEq)]
pub enum Above {
    /// As in Docker.
    OfRoot,
    OfTheOneAbove,
}

/// For the host: creates the directories above a path that are missing.
pub fn create_above(start: &Location, path: &[u8], whose: Above, time: Time) -> Result<()> {
    for at in 1..path.len() {
        if path[at] != b'/' {
            continue;
        }
        let found = paths::walk(&process::HOST, start, &path[..at], LastLink::Follow)?;
        if found.file.is_none() {
            let directory = &found.directory;
            let (owner, group) = match whose {
                Above::OfRoot => (0, 0),
                Above::OfTheOneAbove => {
                    let Attributes { owner, group, .. } = directory.attributes(directory.node)?;
                    (owner, group)
                }
            };
            let owner = Owner { permissions: 0o755, owner, group };
            let node = directory.create(directory.node, found.name(), New::Directory, owner, time)?;
            directory.release(node);
        }
    }
    Ok(())
}

/// For the host: finds the place for a new file, and creates the directories above it.
fn prepare_for_host(root: &Location, path: &[u8], time: Time) -> Result<Found> {
    create_above(root, path, Above::OfRoot, time)?;
    paths::walk(&process::HOST, root, path, LastLink::Keep)
}

/// For the host: gives a file that exists another name.
pub fn link_for_host(root: &Location, path: &[u8], target: &[u8], time: Time) -> Result<()> {
    let found = prepare_for_host(root, path, time)?;
    if found.file.is_some() {
        return Err(Error(EEXIST));
    }
    let source = paths::walk(&process::HOST, root, target, LastLink::Keep)?;
    let source = source.file.ok_or(Error(ENOENT))?;
    source.link(source.node, found.directory.node, found.name(), time)
}

/// For the host: creates a file with all its attributes, and the directories
/// above it. A directory can also be described after something was put in it.
pub fn create_for_host(root: &Location, path: &[u8], new: New, owner: Owner, time: Time) -> Result<Location> {
    let found = prepare_for_host(root, path, time)?;
    let directory = &found.directory;
    let kind = new.kind();
    // Whatever an archive says, nobody asks a symlink for its permissions.
    let owner = if kind == Kind::Symlink { Owner { permissions: 0o777, ..owner } } else { owner };
    let existed = found.file.is_some();
    let file = match found.file.as_ref() {
        Some(file) if file.kind == kind && kind != Kind::Symlink => file.clone(),
        Some(_) => return Err(Error(EEXIST)),
        None => directory.sibling(directory.create(directory.node, found.name(), new, owner, time)?, kind),
    };
    if kind == Kind::File {
        files::resize(&file, 0)?;
        if existed {
            crate::followers::note_write(directory, file.node, found.name());
        }
    }
    set_all(&file, owner, time)?;
    Ok(file)
}

/// For the host: sets the owner, the permissions, and the same time everywhere.
pub fn set_all(file: &Location, owner: Owner, time: Time) -> Result<()> {
    let changes = Changes {
        permissions: Some(owner.permissions),
        owner: Some(owner.owner),
        group: Some(owner.group),
        size: None,
        read: Some(time),
        modified: Some(time),
        changed: Some(time),
    };
    file.set_attributes(&changes)
}
