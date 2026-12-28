//! Paths: which file a path leads to, through symlinks and across mounts.

use crate::abi::*;
use crate::container::Container;
use crate::file_system::*;
use crate::files::InUse;
pub use crate::mounts::Location;
use crate::names;
use crate::process::Process;
use crate::{Error, Result};
use core::cell::OnceCell;

/// How many symlinks one path can go through.
const MAX_LINKS: u32 = 40;

/// What a path must not do. The numbers are those of Linux's `openat2`.
pub mod rule {
    pub const NO_MOUNTS: u32 = 0x01;
    /// Symlinks in `/proc` that stand for an open file.
    pub const NO_OPEN_FILES: u32 = 0x02;
    pub const NO_LINKS: u32 = 0x04;
    /// It has to stay below the directory where it starts.
    pub const BENEATH: u32 = 0x08;
    /// The directory where it starts is its `/`.
    pub const IN_ROOT: u32 = 0x10;
    /// Fail with EAGAIN if it would take long. Nothing does.
    pub const CACHED: u32 = 0x20;
    pub const ALL: u32 = 0x3f;
    /// Not from programs: only the rights of `User::behind` count on the way.
    pub const AS_USER_BEHIND: u32 = 1 << 31;
}

/// What a path leads to.
pub struct Found {
    /// The directory that the last name is in.
    pub directory: Location,
    name: [u8; NAME_MAX as usize],
    name_len: usize,
    /// The file, or `None` if there is none with that name.
    pub file: Option<Location>,
    /// The path ends with a slash, so it can only be a directory.
    pub wants_directory: bool,
    /// The last name was a symlink in `/proc` that stands for this open file.
    pub open: Option<InUse>,
}

impl Found {
    fn new(directory: Location, last: &[u8], file: Option<Location>, wants_directory: bool) -> Self {
        let mut name = [0; NAME_MAX as usize];
        name[..last.len()].copy_from_slice(last);
        Self { directory, name, name_len: last.len(), file, wants_directory, open: None }
    }

    /// What an open file stands for, as if a symlink in `/proc` had led there.
    pub fn through(open: InUse) -> Self {
        let file = open.file.clone();
        Self { open: Some(open), ..Self::new(file.clone(), b"", Some(file), false) }
    }

    /// The last name of the path. It is empty for `/`.
    pub fn name(&self) -> &[u8] {
        &self.name[..self.name_len]
    }

    /// Is the last name one that can be created, removed or changed?
    pub fn is_ordinary(&self) -> bool {
        !matches!(self.name(), b"" | b"." | b"..")
    }
}

/// What to do if the last name of a path is a symlink.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LastLink {
    /// Use what it points to.
    Follow,
    /// Use the symlink itself, unless the path ends with a slash.
    Keep,
    /// Always use the symlink itself. For calls that change names: they work on
    /// the name, whatever comes after it. Linux does this, POSIX does not say so.
    Name,
}

/// What is left of a path. The target of a symlink takes the symlink's place.
struct Rest<'a> {
    path: &'a [u8],
    /// Used once there was a symlink.
    buffer: [u8; PATH_MAX as usize],
    len: usize,
    is_expanded: bool,
    at: usize,
}

impl<'a> Rest<'a> {
    fn new(path: &'a [u8]) -> Self {
        Self { path, buffer: [0; PATH_MAX as usize], len: path.len(), is_expanded: false, at: 0 }
    }

    #[inline(always)]
    fn text(&self) -> &[u8] {
        if self.is_expanded { &self.buffer[..self.len] } else { self.path }
    }

    /// The first position from `at` on that does not have a slash, or that has one.
    #[inline(always)]
    fn skip(&self, at: usize, slashes: bool) -> usize {
        let rest = &self.text()[at..];
        at + rest.iter().position(|&byte| (byte == b'/') != slashes).unwrap_or(rest.len())
    }

    /// Goes on behind the slashes. Returns whether anything is left.
    #[inline(always)]
    fn skip_slashes(&mut self) -> bool {
        self.at = self.skip(self.at, true);
        self.at < self.len
    }

    /// Puts the target of a symlink in place of everything before `end`.
    fn expand(&mut self, link: &Location, end: usize) -> Result<()> {
        // Move the rest to the end of the buffer, to make room for the target.
        let rest = self.len - end;
        let room = self.buffer.len() - rest;
        if self.is_expanded {
            self.buffer.copy_within(end..self.len, room);
        } else {
            self.buffer[room..].copy_from_slice(&self.path[end..]);
        }
        let len = link.read_link(link.node, &mut self.buffer[..room])?;
        if len > room {
            return Err(Error(ENAMETOOLONG));
        }
        if len == 0 {
            return Err(Error(ENOENT));
        }
        self.buffer.copy_within(room.., len);
        self.is_expanded = true;
        self.len = len + rest;
        self.at = 0;
        Ok(())
    }
}

/// Follows a path.
pub fn walk(who: &Process, start: &Location, path: &[u8], last_link: LastLink) -> Result<Found> {
    walk_with(who, start, path, last_link, 0)
}

/// Follows a path that has to obey some rules.
pub fn walk_with(
    who: &Process,
    start: &Location,
    path: &[u8],
    last_link: LastLink,
    rules: u32,
) -> Result<Found> {
    if path.is_empty() {
        return Err(Error(ENOENT));
    }
    if path.len() >= PATH_MAX as usize {
        return Err(Error(ENAMETOOLONG));
    }
    let is_bound = rules & (rule::BENEATH | rule::IN_ROOT) != 0;
    // Most paths can do without it.
    let root = OnceCell::new();
    let root = || root.get_or_init(|| if is_bound { start.clone() } else { who.root(start) });
    let user = if rules & rule::AS_USER_BEHIND != 0 { Some(who.user.get().behind()) } else { None };
    let mut rest = Rest::new(path);
    let mut links = 0;
    let mut current = if path[0] != b'/' {
        start.clone()
    } else if rules & rule::BENEATH != 0 {
        return Err(Error(EXDEV));
    } else {
        root().clone()
    };
    if !rest.skip_slashes() {
        return Ok(Found::new(current.clone(), b"", Some(current), true));
    }
    loop {
        let name_end = rest.skip(rest.at, false);
        let next = rest.skip(name_end, true);
        let is_last = next == rest.len;
        let has_slash = next > name_end;
        let name = &rest.text()[rest.at..name_end];
        if name.len() > NAME_MAX as usize {
            return Err(Error(ENAMETOOLONG));
        }
        match &user {
            None => who.may_search(&current)?,
            Some(user) if user.allows(&current.attributes_for(current.node, user)?, X_OK) => {}
            Some(_) => return Err(Error(EACCES)),
        }
        let found = match name {
            b"." => Ok(current.clone()),
            b".." if rules & rule::BENEATH != 0 && current.is_same_place(root()) => Err(Error(EXDEV)),
            b".." => current.parent(root()),
            _ => current.entry(name),
        };
        let mut found = match found {
            Ok(found) => found,
            Err(Error(ENOENT)) if is_last => return Ok(Found::new(current, name, None, has_slash)),
            Err(error) => return Err(error),
        };
        if rules & rule::NO_MOUNTS != 0 && !found.is_same_mount(&current) {
            return Err(Error(EXDEV));
        }
        let follows = match last_link {
            LastLink::Follow => true,
            LastLink::Keep => !is_last || has_slash,
            LastLink::Name => !is_last,
        };
        if found.shown_name().is_some() {
            return end_at_name(found, is_last, has_slash, follows);
        }
        let mut open = None;
        if found.kind == Kind::Symlink && follows {
            links += 1;
            if links > MAX_LINKS {
                return Err(Error(ELOOP));
            }
            if is_last {
                let user = user.as_ref().map_or_else(|| who.user.lock().fsuid, |user| user.fsuid);
                names::may_follow(user, &current, &found)?;
            }
            if rules & rule::NO_LINKS != 0 {
                return Err(Error(ELOOP));
            }
            open = found.mount.instance.generated.map_or(Ok(None), |files| files.open(found.node))?;
            if let Some(open) = &open {
                if rules & rule::NO_OPEN_FILES != 0 {
                    return Err(Error(ELOOP));
                }
                if is_bound || rules & rule::NO_MOUNTS != 0 && !open.file.is_same_mount(&current) {
                    return Err(Error(EXDEV));
                }
                found = open.file.clone();
            } else {
                rest.expand(&found, name_end)?;
                if rest.text()[0] == b'/' {
                    if rules & rule::BENEATH != 0 {
                        return Err(Error(EXDEV));
                    }
                    if rules & rule::NO_MOUNTS != 0 && !root().is_same_mount(&current) {
                        return Err(Error(EXDEV));
                    }
                    current = root().clone();
                }
                if !rest.skip_slashes() {
                    return Ok(Found::new(current.clone(), b"", Some(current), true));
                }
                continue;
            }
        }
        if found.kind != Kind::Directory && (!is_last || has_slash && last_link != LastLink::Name) {
            return Err(Error(ENOTDIR));
        }
        if is_last {
            return Ok(Found { open, ..Found::new(current, name, Some(found), has_slash) });
        }
        current = found;
        rest.at = next;
    }
}

/// The path leads to a mount that shows a name in this directory of another file system. What it leads
/// to is that name: a new file is created there, and one that is renamed goes there.
fn end_at_name(directory: Location, is_last: bool, has_slash: bool, follows: bool) -> Result<Found> {
    let file = match directory.behind_name() {
        Ok(file) => Some(file),
        Err(Error(ENOENT)) if is_last => None,
        Err(error) => return Err(error),
    };
    match &file {
        // It leads to something that the container was not given.
        Some(file) if file.kind == Kind::Symlink && follows => return Err(Error(ELOOP)),
        Some(_) if !is_last || has_slash => return Err(Error(ENOTDIR)),
        _ => {}
    }
    let mut name = [0; NAME_MAX as usize];
    let text = directory.shown_name().unwrap_or_default();
    let name = &mut name[..text.len()];
    name.copy_from_slice(text);
    Ok(Found::new(directory, name, file, has_slash))
}

/// `/` of a container.
pub fn root(container: &Container) -> Location {
    container.mounts.root()
}

/// Follows a path to a file that has to exist.
pub fn find(who: &Process, start: &Location, path: &[u8]) -> Result<Location> {
    walk(who, start, path, LastLink::Follow)?.file.ok_or(Error(ENOENT))
}
