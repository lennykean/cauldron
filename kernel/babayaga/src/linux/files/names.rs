//! Calls with paths, and calls that change what a file is called or who may use it.

use super::*;
use crate::file_system::Kind;
use crate::files::{self, OpenFile};
use crate::mounts::Location;
use crate::names::{self, Existing, Path};
use crate::paths::{self, LastLink};
use crate::process::{self, Process};
use crate::{followers, users};

/// The two that `renameat2` knows. RENAME_WHITEOUT leaves something behind that only
/// layered file systems use. Those of Docker do not allow it either.
const RENAME_NOREPLACE: u32 = 1;
const RENAME_EXCHANGE: u32 = 2;

/// Finds the file for a call that gets a directory, a path and flags.
fn find(who: &Process, dirfd: i32, path: Address, flags: u32) -> Result<Location> {
    let mut text = Text::new();
    names::find(who, Path { dirfd, text: text.read_for(path, flags) }, flags)
}

// --- The current directory and the root ---------------------------------------------

pub fn getcwd(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (to, size) = (args.address(0)?, args.long(1) as u64);
    let process = thread.process();
    let directory = process.directory();
    let mut buffer = [0; PATH_MAX as usize];
    // The last byte stays 0.
    let end = buffer.len() - 1;
    let root = process.root(&directory.file);
    let (mut start, is_below) = directory.file.path(&root, &mut buffer, end)?;
    if !is_below {
        const OUTSIDE: &[u8] = b"(unreachable)";
        start = start.checked_sub(OUTSIDE.len()).ok_or(Error(ENAMETOOLONG))?;
        buffer[start..start + OUTSIDE.len()].copy_from_slice(OUTSIDE);
    }
    let path = &buffer[start..];
    if path.len() as u64 > size {
        return Err(Error(ERANGE));
    }
    to.write_bytes(path)?;
    Ok(path.len() as i64)
}

pub fn chdir(thread: &'static Thread, args: &Args) -> Result<i64> {
    let mut text = Text::new();
    process::change_directory(thread.process(), text.read(args.address(0))?)?;
    DONE
}

pub fn fchdir(thread: &'static Thread, args: &Args) -> Result<i64> {
    process::change_to_open_directory(thread.process(), args.int(0))?;
    DONE
}

pub fn chroot(thread: &'static Thread, args: &Args) -> Result<i64> {
    let process = thread.process();
    let mut text = Text::new();
    let path = text.read(args.address(0))?;
    let directory = paths::find(process, &*process.start_of(AT_FDCWD, path)?, path)?;
    if directory.kind != Kind::Directory {
        return Err(Error(ENOTDIR));
    }
    process.may_search(&directory)?;
    if !process.can(users::SYS_CHROOT) {
        return Err(Error(EPERM));
    }
    process.set_root(OpenFile::for_directory(directory)?);
    DONE
}

// --- Creating and removing ------------------------------------------------------------

pub fn mknodat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let mut text = Text::new();
    let path = Path { dirfd: args.int(0), text: text.read(args.address(1)) };
    names::create_node(thread.process(), path, args.uint(2), args.uint(3) as u64)?;
    DONE
}

pub fn mkdirat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let mut text = Text::new();
    let path = Path { dirfd: args.int(0), text: text.read(args.address(1)) };
    names::create_directory(thread.process(), path, args.uint(2))?;
    DONE
}

pub fn symlinkat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (mut target, mut text) = (Text::new(), Text::new());
    let target = target.read(args.address(0))?;
    let path = Path { dirfd: args.int(1), text: text.read(args.address(2)) };
    names::create_symlink(thread.process(), target, path)?;
    DONE
}

pub fn unlinkat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(2);
    check_flags(flags, AT_REMOVEDIR)?;
    let mut text = Text::new();
    let path = Path { dirfd: args.int(0), text: text.read(args.address(1)) };
    names::remove(thread.process(), path, flags)?;
    DONE
}

pub fn linkat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(4);
    // Linux only allows an empty path with a right that Docker takes away. Without
    // it, it looks for a file with that name.
    check_flags(flags, AT_SYMLINK_FOLLOW | AT_EMPTY_PATH)?;
    let (mut from, mut to) = (Text::new(), Text::new());
    let from = Path { dirfd: args.int(0), text: from.read(args.address(1)) };
    let to = Path { dirfd: args.int(2), text: to.read(args.address(3)) };
    names::link(thread.process(), from, to, flags & AT_SYMLINK_FOLLOW)?;
    DONE
}

pub fn renameat(thread: &'static Thread, args: &Args) -> Result<i64> {
    rename(thread, args, Existing::Replace)
}

pub fn renameat2(thread: &'static Thread, args: &Args) -> Result<i64> {
    rename(
        thread,
        args,
        match args.uint(4) {
            0 => Existing::Replace,
            RENAME_NOREPLACE => Existing::Refuse,
            RENAME_EXCHANGE => Existing::Exchange,
            _ => return Err(Error(EINVAL)),
        },
    )
}

fn rename(thread: &'static Thread, args: &Args, existing: Existing) -> Result<i64> {
    let (mut from, mut to) = (Text::new(), Text::new());
    let from = Path { dirfd: args.int(0), text: from.read(args.address(1)) };
    let to = Path { dirfd: args.int(2), text: to.read(args.address(3)) };
    names::rename(thread.process(), from, to, existing)?;
    DONE
}

// --- Symlinks -------------------------------------------------------------------------

pub fn readlinkat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (path, to, size) = (args.address(1)?, args.address(2)?, args.int(3));
    if size <= 0 {
        return Err(Error(EINVAL));
    }
    let flags = AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH;
    let mut text = Text::new();
    let text = text.read_any(path)?;
    let file = names::find(thread.process(), Path { dirfd: args.int(0), text: Ok(text) }, flags)?;
    if file.kind != Kind::Symlink {
        // An empty path means an open symlink. Without one, there is no such file.
        return Err(Error(if text.is_empty() { ENOENT } else { EINVAL }));
    }
    names::read_link(&file, to, size as u32).map(i64::from)
}

// --- Permissions ------------------------------------------------------------------------

pub fn faccessat(thread: &'static Thread, args: &Args) -> Result<i64> {
    check_access(thread, args, 0)
}

pub fn faccessat2(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(3);
    check_flags(flags, AT_EACCESS | AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)?;
    check_access(thread, args, flags)
}

fn check_access(thread: &'static Thread, args: &Args, flags: u32) -> Result<i64> {
    let access = args.int(2);
    if access & !(R_OK | W_OK | X_OK) != 0 {
        return Err(Error(EINVAL));
    }
    let mut text = Text::new();
    let path = args.address(1)?;
    let text = if flags & AT_EMPTY_PATH != 0 { text.read_any(path) } else { text.read(Ok(path)) };
    names::check_access(thread.process(), Path { dirfd: args.int(0), text }, access, flags)?;
    DONE
}

pub fn fchmod(thread: &'static Thread, args: &Args) -> Result<i64> {
    let process = thread.process();
    names::change_mode(process, &process.files.get(args.int(0))?.file, args.uint(1))?;
    DONE
}

pub fn fchmodat(thread: &'static Thread, args: &Args) -> Result<i64> {
    change_mode(thread, args, 0)
}

pub fn fchmodat2(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(3);
    check_flags(flags, AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)?;
    change_mode(thread, args, flags)
}

fn change_mode(thread: &'static Thread, args: &Args, flags: u32) -> Result<i64> {
    let process = thread.process();
    let file = find(process, args.int(0), args.address(1)?, flags)?;
    names::change_mode(process, &file, args.uint(2))?;
    DONE
}

pub fn fchown(thread: &'static Thread, args: &Args) -> Result<i64> {
    let process = thread.process();
    names::change_owner(process, &process.files.get(args.int(0))?.file, args.uint(1), args.uint(2))?;
    DONE
}

pub fn fchownat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(4);
    check_flags(flags, AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)?;
    let process = thread.process();
    let file = find(process, args.int(0), args.address(1)?, flags)?;
    names::change_owner(process, &file, args.uint(2), args.uint(3))?;
    DONE
}

pub fn umask(thread: &'static Thread, args: &Args) -> Result<i64> {
    Ok(thread.process().umask.replace(args.uint(0) & 0o777) as i64)
}

// --- Times and sizes ----------------------------------------------------------------------

pub fn utimensat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (dirfd, path, flags) = (args.int(0), args.address(1)?, args.uint(3));
    let times: Option<[Timespec; 2]> = args.address(2)?.read_optional()?;
    let process = thread.process();
    names::change_times(process, times, || {
        // No path at all means the open file.
        if path == Address::NULL && dirfd != AT_FDCWD {
            check_flags(flags, 0)?;
            return Ok(process.files.get(dirfd)?.file.clone());
        }
        check_flags(flags, AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)?;
        find(process, dirfd, path, flags)
    })?;
    DONE
}

pub fn truncate(thread: &'static Thread, args: &Args) -> Result<i64> {
    let size = u64::try_from(args.long(1)).map_err(|_| Error(EINVAL))?;
    let process = thread.process();
    let mut text = Text::new();
    let path = Path { dirfd: AT_FDCWD, text: text.read(args.address(0)) };
    let found = names::walk(process, path, LastLink::Follow)?;
    let file = found.file.as_ref().ok_or(Error(ENOENT))?;
    match file.kind {
        Kind::File => {}
        Kind::Directory => return Err(Error(EISDIR)),
        _ => return Err(Error(EINVAL)),
    }
    file.check_writable()?;
    process.may(file, W_OK)?;
    files::writers::check_writable(file)?;
    files::check_growth(process, file, size)?;
    names::remove_rights(process, file)?;
    // It counts as a change even if the file has the size already.
    files::resize(file, size)?;
    followers::note_write(&found.directory, file.node, found.name());
    DONE
}

pub fn ftruncate(thread: &'static Thread, args: &Args) -> Result<i64> {
    let size = args.long(1);
    if size < 0 {
        return Err(Error(EINVAL));
    }
    let process = thread.process();
    process.files.get(args.int(0))?.truncate(process, size)?;
    DONE
}
