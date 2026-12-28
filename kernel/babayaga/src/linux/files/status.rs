//! What files and file systems are like.

use super::*;
use crate::file_system::{Kind, Time, device_parts};
use crate::files::OpenFile;
use crate::mounts::{Location, Type};
use crate::names::{self, Path};

const AT_NO_AUTOMOUNT: u32 = 0x800;
/// Whether to ask a server for the newest state. There is none.
const AT_STATX_SYNC: u32 = 0x6000;

/// How the kernel describes a file to programs that use wosix. It has everything that
/// Linux's structures have, in another order.
type Description = Stat;

fn describe_open(file: &OpenFile) -> Result<Description> {
    let mut description = names::describe(&file.attributes()?, &file.file);
    if !file.has_kind() {
        description.mode &= 0o7777;
    }
    Ok(description)
}

/// Finds a file and passes it on with its description. An empty path can mean an open
/// file.
fn with_file(
    thread: &'static Thread,
    args: &Args,
    flags: u32,
    report: impl FnOnce(&Description, &Location) -> Result<()>,
) -> Result<i64> {
    check_flags(flags, AT_SYMLINK_NOFOLLOW | AT_NO_AUTOMOUNT | AT_EMPTY_PATH | AT_STATX_SYNC)?;
    let process = thread.process();
    let dirfd = args.int(0);
    let mut text = Text::new();
    let text = text.read_any(args.address(1)?)?;
    if text.is_empty() && flags & AT_EMPTY_PATH == 0 {
        return Err(Error(ENOENT));
    }
    if text.is_empty() && dirfd != AT_FDCWD {
        let file = process.files.get_any(dirfd)?;
        report(&describe_open(&file)?, &file.file)?;
    } else {
        let file = names::find(process, Path { dirfd, text: Ok(text) }, flags)?;
        report(&names::describe(&file.attributes(file.node)?, &file), &file)?;
    }
    DONE
}

// --- stat -------------------------------------------------------------------------------

pub fn fstat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let file = thread.process().files.get_any(args.int(0))?;
    write_stat(thread, &describe_open(&file)?, args.address(1)?)?;
    DONE
}

pub fn newfstatat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let to = args.address(2)?;
    with_file(thread, args, args.uint(3), |description, _| write_stat(thread, description, to))
}

#[repr(C)]
#[derive(Clone, Copy)]
struct StatOfArm64 {
    dev: u64,
    ino: u64,
    mode: u32,
    nlink: u32,
    uid: u32,
    gid: u32,
    rdev: u64,
    reserved: u64,
    size: i64,
    block_size: i32,
    reserved_too: i32,
    blocks: i64,
    times: [Timespec; 3],
    unused: [u32; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct StatOfX86 {
    dev: u64,
    ino: u64,
    nlink: u64,
    mode: u32,
    uid: u32,
    gid: u32,
    reserved: u32,
    rdev: u64,
    size: i64,
    block_size: i64,
    blocks: i64,
    times: [Timespec; 3],
    unused: [i64; 3],
}

const _: () = assert!(size_of::<StatOfArm64>() == 128 && size_of::<StatOfX86>() == 144);

fn write_stat(thread: &Thread, from: &Description, to: Address) -> Result<()> {
    let &Stat { dev, ino, mode, nlink, uid, gid, rdev, size, blocks, block_size, atim, mtim, ctim, .. } =
        from;
    let times = [atim, mtim, ctim];
    if thread.process().is_x86() {
        let (nlink, block_size) = (nlink as u64, block_size as i64);
        #[rustfmt::skip]
        let stat = StatOfX86 {
            dev, ino, nlink, mode, uid, gid, reserved: 0, rdev, size, block_size, blocks, times, unused: [0; 3],
        };
        return to.write(&stat);
    }
    #[rustfmt::skip]
    let stat = StatOfArm64 {
        dev, ino, mode, nlink, uid, gid, rdev, reserved: 0, size, block_size: block_size as i32, reserved_too: 0,
        blocks, times, unused: [0; 2],
    };
    to.write(&stat)
}

// --- statx --------------------------------------------------------------------------------

/// Everything that `stat` has too.
const BASIC: u32 = 0x7ff;
const BIRTH: u32 = 0x800;
const MOUNT_NUMBER: u32 = 0x1000;
/// The number of a mount that is never used again. Ours never are.
const UNIQUE_MOUNT_NUMBER: u32 = 0x4000;
const RESERVED: u32 = 0x8000_0000;
const IS_MOUNT_ROOT: u64 = 0x2000;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct StatxTime {
    sec: i64,
    nsec: u32,
    reserved: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Statx {
    mask: u32,
    block_size: u32,
    attributes: u64,
    nlink: u32,
    uid: u32,
    gid: u32,
    mode: u16,
    reserved: u16,
    ino: u64,
    size: u64,
    blocks: u64,
    known_attributes: u64,
    read: StatxTime,
    created: StatxTime,
    changed: StatxTime,
    modified: StatxTime,
    rdev: [u32; 2],
    dev: [u32; 2],
    mount: u64,
    more: [u64; 13],
}

const _: () = assert!(size_of::<Statx>() == 256);

pub fn statx(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (flags, mask, to) = (args.uint(2), args.uint(3), args.address(4)?);
    if mask & RESERVED != 0 || flags & AT_STATX_SYNC == AT_STATX_SYNC {
        return Err(Error(EINVAL));
    }
    let time = |time: Timespec| StatxTime { sec: time.sec, nsec: time.nsec as u32, reserved: 0 };
    let parts = |device| {
        let (major, minor) = device_parts(device);
        [major, minor]
    };
    with_file(thread, args, flags, |from, file| {
        let mount_number = if mask & UNIQUE_MOUNT_NUMBER != 0 { UNIQUE_MOUNT_NUMBER } else { MOUNT_NUMBER };
        let created = if mask & BIRTH != 0 { birth_of(file)? } else { 0 };
        to.write(&Statx {
            mask: BASIC | mount_number | if created != 0 { BIRTH } else { 0 },
            created: time(names::in_parts(created)),
            block_size: from.block_size as u32,
            attributes: if file.is_mount_root() { IS_MOUNT_ROOT } else { 0 },
            nlink: from.nlink,
            uid: from.uid,
            gid: from.gid,
            mode: from.mode as u16,
            ino: from.ino,
            size: from.size as u64,
            blocks: from.blocks as u64,
            known_attributes: IS_MOUNT_ROOT,
            read: time(from.atim),
            changed: time(from.ctim),
            modified: time(from.mtim),
            rdev: parts(from.rdev),
            dev: parts(from.dev),
            mount: file.mount.number as u64,
            ..Statx::default()
        })
    })
}

/// When a file was created, or 0 for one that does not say so.
fn birth_of(file: &Location) -> Result<Time> {
    if file.kind != Kind::File && file.mount.is_internal() {
        return Ok(0); // What only the kernel knows, such as a pipe.
    }
    let attributes = file.attributes(file.node)?;
    Ok(match file.mount.instance.kind {
        // Images do not know it. In Docker, both times are when the image was unpacked.
        Type::LAYERS | Type::VOLUME if attributes.created == 0 => attributes.changed,
        _ => attributes.created,
    })
}

// --- statfs --------------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct StatOfFiles {
    kind: i64,
    block_size: i64,
    blocks: u64,
    free: u64,
    /// For everybody but the administrator.
    available: u64,
    files: u64,
    free_files: u64,
    id: [u32; 2],
    longest_name: i64,
    fragment_size: i64,
    flags: i64,
    spare: [i64; 4],
}

const _: () = assert!(size_of::<StatOfFiles>() == 120);

pub fn statfs(thread: &'static Thread, args: &Args) -> Result<i64> {
    let mut text = Text::new();
    let path = Path { dirfd: AT_FDCWD, text: text.read(args.address(0)) };
    write_storage(&names::find(thread.process(), path, 0)?, args.address(1)?)
}

pub fn fstatfs(thread: &'static Thread, args: &Args) -> Result<i64> {
    write_storage(&thread.process().files.get_any(args.int(0))?.file, args.address(1)?)
}

fn write_storage(file: &Location, to: Address) -> Result<i64> {
    let from = names::describe_storage(file);
    to.write(&StatOfFiles {
        kind: from.kind as i64,
        block_size: from.block_size as i64,
        blocks: from.blocks,
        free: from.free,
        available: from.available,
        files: from.files,
        free_files: from.free_files,
        id: [from.id as u32, (from.id >> 32) as u32],
        longest_name: from.longest_name as i64,
        fragment_size: from.fragment_size as i64,
        flags: from.flags as i64,
        spare: [0; 4],
    })?;
    DONE
}

// --- Directories -------------------------------------------------------------------------

pub fn getdents64(thread: &'static Thread, args: &Args) -> Result<i64> {
    let process = thread.process();
    let file = process.files.get(args.int(0))?;
    file.list(&process.root(&file.file), args.address(1)?, args.uint(2)).map(i64::from)
}
