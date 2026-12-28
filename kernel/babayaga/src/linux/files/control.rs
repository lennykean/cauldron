//! `fcntl` and `flock`.

use super::*;
use crate::files::{OpenFile, Signals, reads, writes};
use crate::locks::{self, LAST, Owner, Range};
use crate::memory_files::seal;
use crate::process;

const F_GETLK: i32 = 5;
const F_SETLK: i32 = 6;
const F_SETLKW: i32 = 7;
const F_SETOWN: i32 = 8;
const F_GETOWN: i32 = 9;
const F_SETSIG: i32 = 10;
const F_GETSIG: i32 = 11;
const F_SETOWN_EX: i32 = 15;
const F_GETOWN_EX: i32 = 16;
/// Locks that belong to the open file, and not to the process.
const F_OFD_GETLK: i32 = 36;
const F_OFD_SETLK: i32 = 37;
const F_OFD_SETLKW: i32 = 38;
const F_SETLEASE: i32 = 1024;
const F_GETLEASE: i32 = 1025;
const F_NOTIFY: i32 = 1026;
const F_SETPIPE_SZ: i32 = 1031;
const F_GETPIPE_SZ: i32 = 1032;
const F_ADD_SEALS: i32 = 1033;
const F_GET_SEALS: i32 = 1034;
const F_GET_RW_HINT: i32 = 1035;
const F_SET_RW_HINT: i32 = 1036;
/// The highest one, for data that is never overwritten.
const LAST_HINT: u64 = 5;
/// For F_NOTIFY: tell me more than once.
const DN_MULTISHOT: u32 = 1 << 31;

const F_RDLCK: i16 = 0;
const F_WRLCK: i16 = 1;
const F_UNLCK: i16 = 2;

const LAST_SIGNAL: i32 = 64;

pub fn fcntl(thread: &'static Thread, args: &Args) -> Result<i64> {
    let files = &thread.process().files;
    let (fd, command, argument) = (args.int(0), args.int(1), args.int(2));
    // These are about the number, so they also work for places (O_PATH).
    match command {
        F_DUPFD | F_DUPFD_CLOEXEC => {
            return files.duplicate_from(fd, argument, command == F_DUPFD_CLOEXEC).map(i64::from);
        }
        F_GETFD => return files.closes_on_exec(fd).map(i64::from),
        F_SETFD => {
            files.set_close_on_exec(fd, argument & FD_CLOEXEC != 0)?;
            return DONE;
        }
        F_GETFL => return files.get_any(fd).map(|file| opening::flags_for_program(thread, &file)),
        _ => {}
    }
    let file = &*files.get(fd)?;
    match command {
        F_SETFL => {
            file.change_flags(opening::check_new_flags(thread, file, args.uint(2))?)?;
            DONE
        }
        F_GETLK | F_OFD_GETLK => find_lock(thread, file, command, args.address(2)?),
        F_SETLK | F_SETLKW | F_OFD_SETLK | F_OFD_SETLKW => {
            change_lock(thread, file, command, args.address(2)?)
        }
        F_SETOWN => {
            // A negative number is a group. The smallest one has no opposite.
            if argument == i32::MIN {
                return Err(Error(EINVAL));
            }
            set_owner(thread, file, argument, false)
        }
        F_GETOWN => Ok(file.signals.lock().owner as i64),
        F_SETOWN_EX => {
            let [kind, id]: [i32; 2] = args.address(2)?.read()?;
            match kind {
                0 | 1 => set_owner(thread, file, id, kind == 0),
                2 => set_owner(thread, file, id.wrapping_neg(), false),
                _ => Err(Error(EINVAL)),
            }
        }
        F_GETOWN_EX => {
            let Signals { owner, is_thread, .. } = *file.signals.lock();
            let kind = if owner < 0 { 2 } else { i32::from(!is_thread) };
            args.address(2)?.write(&[kind, owner.abs()])?;
            DONE
        }
        F_SETSIG if (0..=LAST_SIGNAL).contains(&argument) => {
            file.signals.lock().signal = argument;
            DONE
        }
        F_GETSIG => Ok(file.signals.lock().signal as i64),
        // Nobody gets a lease, so nobody has one, and nobody can give it back.
        F_GETLEASE => Ok(F_UNLCK as i64),
        F_SETLEASE if (F_RDLCK as i32..=F_UNLCK as i32).contains(&argument) => Err(Error(EAGAIN)),
        // It can only be switched off. Programs use inotify.
        F_NOTIFY if args.uint(2) & !DN_MULTISHOT == 0 => DONE,
        // How long the data will live. Linux keeps it with the file, and we only with the
        // open one, because nothing depends on it.
        F_GET_RW_HINT => {
            args.address(2)?.write(&file.write_hint.get())?;
            DONE
        }
        F_SET_RW_HINT => {
            let hint: u64 = args.address(2)?.read()?;
            if hint > LAST_HINT {
                return Err(Error(EINVAL));
            }
            file.write_hint.set(hint);
            DONE
        }
        F_SETPIPE_SZ => Ok(file.pipe().ok_or(Error(EBADF))?.pipe.set_capacity(args.uint(2))? as i64),
        F_GETPIPE_SZ => Ok(file.pipe().ok_or(Error(EBADF))?.pipe.capacity() as i64),
        F_ADD_SEALS => {
            let files = file.file.memory_files().ok_or(Error(EINVAL))?;
            if !writes(file.flags()) {
                return Err(Error(EPERM));
            }
            let (node, seals) = (file.file.node, args.uint(2));
            let is_new = files.seals(node) & (seal::WRITE | seal::SEAL) == 0;
            if seals & seal::WRITE != 0 && is_new && file.file.is_mapped_to_store() {
                return Err(Error(EBUSY));
            }
            files.add_seals(node, seals)?;
            DONE
        }
        F_GET_SEALS => Ok(file.file.memory_files().ok_or(Error(EINVAL))?.seals(file.file.node) as i64),
        _ => Err(Error(EINVAL)),
    }
}

/// Who gets signals about the file. Only sockets send one, for urgent data. For all others,
/// this is only remembered.
pub fn set_owner(thread: &'static Thread, file: &OpenFile, owner: i32, is_thread: bool) -> Result<i64> {
    if owner > 0 && !is_thread {
        process::group_of(thread.process(), owner)?;
    }
    let mut signals = file.signals.lock();
    signals.owner = owner;
    signals.is_thread = is_thread;
    if let Some(special) = file.special() {
        special.set_owner(*signals);
    }
    DONE
}

/// Linux's `struct flock`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Flock {
    kind: i16,
    whence: i16,
    reserved: i32,
    start: i64,
    len: i64,
    pid: i32,
    reserved_too: i32,
}

/// The first and the last byte that a lock is about.
fn range_of(file: &OpenFile, lock: &Flock) -> Result<(u64, u64)> {
    let base = match lock.whence as i32 {
        SEEK_SET => 0,
        SEEK_CUR => file.position() as i64,
        SEEK_END => file.attributes()?.size as i64,
        _ => return Err(Error(EINVAL)),
    };
    let start = base.checked_add(lock.start).ok_or(Error(EOVERFLOW))?;
    if start < 0 {
        return Err(Error(EINVAL));
    }
    let (start, end) = match lock.len {
        0 => (start, LAST as i64),
        // The bytes before the start.
        ..0 => (start + lock.len, start - 1),
        len => (start, start.checked_add(len - 1).ok_or(Error(EOVERFLOW))?),
    };
    if start < 0 { Err(Error(EINVAL)) } else { Ok((start as u64, end as u64)) }
}

fn read_lock(
    thread: &'static Thread,
    file: &OpenFile,
    command: i32,
    from: Address,
) -> Result<(Flock, Range)> {
    let lock: Flock = from.read()?;
    if command == F_GETLK && lock.kind != F_RDLCK && lock.kind != F_WRLCK {
        return Err(Error(EINVAL));
    }
    let (start, end) = range_of(file, &lock)?;
    if !(F_RDLCK..=F_UNLCK).contains(&lock.kind) {
        return Err(Error(EINVAL));
    }
    let is_for_file = command >= F_OFD_GETLK;
    if is_for_file && lock.pid != 0 {
        return Err(Error(EINVAL));
    }
    let process = thread.process();
    let (owner, pid) = if is_for_file {
        (Owner::file(file), -1)
    } else {
        (Owner::process(&process.files), process.pid.get())
    };
    Ok((lock, Range { owner, pid, is_exclusive: lock.kind == F_WRLCK, start, end }))
}

fn find_lock(thread: &'static Thread, file: &OpenFile, command: i32, at: Address) -> Result<i64> {
    let (mut lock, wanted) = read_lock(thread, file, command, at)?;
    // F_UNLCK asks for the locks of the open file itself.
    let found = locks::find(&file.file, &wanted, lock.kind == F_UNLCK)?;
    lock.kind = F_UNLCK;
    if let Some(found) = found {
        let len = if found.end == LAST { 0 } else { found.end - found.start + 1 };
        lock = Flock {
            kind: if found.is_exclusive { F_WRLCK } else { F_RDLCK },
            whence: SEEK_SET as i16,
            start: found.start as i64,
            len: len as i64,
            pid: found.pid,
            ..lock
        };
    }
    at.write(&lock)?;
    DONE
}

fn change_lock(thread: &'static Thread, file: &OpenFile, command: i32, from: Address) -> Result<i64> {
    let (lock, range) = read_lock(thread, file, command, from)?;
    let flags = file.flags();
    let is_allowed = match lock.kind {
        F_RDLCK => reads(flags),
        F_WRLCK => writes(flags),
        _ => {
            locks::unlock(&file.file, range.owner, range.start, range.end)?;
            return DONE;
        }
    };
    if !is_allowed {
        return Err(Error(EBADF));
    }
    if range.pid < 0 {
        file.has_locks.store(true, core::sync::atomic::Ordering::SeqCst);
    }
    locks::lock(&file.file, range, matches!(command, F_SETLKW | F_OFD_SETLKW))?;
    // Another thread may have closed the file while this one waited. Then nobody would
    // ever remove the lock.
    if range.pid >= 0 && !thread.process().files.has(file) {
        locks::unlock(&file.file, range.owner, range.start, range.end)?;
    }
    DONE
}

pub fn flock(thread: &'static Thread, args: &Args) -> Result<i64> {
    const SHARED: u32 = 1;
    const EXCLUSIVE: u32 = 2;
    const DO_NOT_WAIT: u32 = 4;
    const UNLOCK: u32 = 8;
    const MANDATORY: u32 = 32;
    let operation = args.uint(1);
    if operation & MANDATORY != 0 {
        return DONE; // Linux ignores this too.
    }
    let is_exclusive = match operation & !DO_NOT_WAIT {
        SHARED => Some(false),
        EXCLUSIVE => Some(true),
        UNLOCK => None,
        _ => return Err(Error(EINVAL)),
    };
    let file = &*thread.process().files.get(args.int(0))?;
    if is_exclusive.is_some() && !reads(file.flags()) && !writes(file.flags()) {
        return Err(Error(EBADF));
    }
    if is_exclusive.is_some() {
        file.has_locks.store(true, core::sync::atomic::Ordering::SeqCst);
    }
    locks::lock_whole(&file.file, Owner::file(file), is_exclusive, operation & DO_NOT_WAIT == 0)?;
    DONE
}
