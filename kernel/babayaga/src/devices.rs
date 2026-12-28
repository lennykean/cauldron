//! `/dev`, and what the devices in it do.
//!
//! `/dev` is a file system in memory, with the same files that Docker puts there. What
//! a device does depends on its number and not on where its file is. So programs can
//! also create device files elsewhere with `mknod`, and one in an image layer works as
//! well. Terminals have numbers too, see terminal.rs.

use crate::abi::*;
use crate::container::Container;
use crate::file_system::*;
use crate::memory_files::{Limits, MemoryFiles};
use crate::mounts::{self, How, Instance, NO_DEVICES, NO_PROGRAMS, NO_SET_ID, STRICT_TIMES, Type};
use crate::process::HOST;
use crate::program::{Input, Output};
use crate::{Error, Result, host, names, paths, pts, terminal};

/// A device that the kernel knows.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Device {
    Null,
    Zero,
    Full,
    Random,
}

/// The major number of the devices for memory.
const MEMORY: u32 = 1;

const NULL: u64 = device_number(MEMORY, 3);
const ZERO: u64 = device_number(MEMORY, 5);
const FULL: u64 = device_number(MEMORY, 7);
const RANDOM: u64 = device_number(MEMORY, 8);
const URANDOM: u64 = device_number(MEMORY, 9);

impl Device {
    pub fn with_number(number: u64) -> Option<Device> {
        Some(match number {
            NULL => Device::Null,
            ZERO => Device::Zero,
            FULL => Device::Full,
            RANDOM | URANDOM => Device::Random,
            _ => return None,
        })
    }
}

/// Does Docker let a container use this device? Everybody may create a file for any
/// device, but only for these can they open it.
pub fn is_allowed(file: &Attributes) -> bool {
    const TERMINALS: u32 = 5;
    const TUNNELS: u32 = 10;
    const PSEUDO_TERMINALS: u32 = 136;
    let (major, minor) = device_parts(file.device);
    file.kind == Kind::CharDevice
        && match major {
            MEMORY => matches!(minor, 3 | 5 | 7 | 8 | 9),
            TERMINALS => minor <= 2,
            TUNNELS => minor == 200,
            PSEUDO_TERMINALS => true,
            _ => false,
        }
}

pub fn read(device: Device, to: &mut Output) -> Result<()> {
    match device {
        Device::Null => Ok(()),
        Device::Random => {
            let mut block = [0; 256];
            while to.room() > 0 {
                let count = to.room().min(block.len());
                host::random(&mut block[..count]);
                to.write(&block[..count])?;
            }
            Ok(())
        }
        _ => to.write_zeros(to.room()),
    }
}

pub fn write(device: Device, from: &mut Input) -> Result<()> {
    if device == Device::Full {
        return Err(Error(ENOSPC));
    }
    from.skip(from.left());
    Ok(())
}

// --- /dev -------------------------------------------------------------------------

const DEVICES: [(&[u8], u64); 6] = [
    (b"full", FULL),
    (b"null", NULL),
    (b"random", RANDOM),
    (b"tty", terminal::TTY),
    (b"urandom", URANDOM),
    (b"zero", ZERO),
];
const LINKS: [(&[u8], &[u8]); 6] = [
    (b"core", b"/proc/kcore"),
    (b"fd", b"/proc/self/fd"),
    (b"ptmx", b"pts/ptmx"),
    (b"stderr", b"/proc/self/fd/2"),
    (b"stdin", b"/proc/self/fd/0"),
    (b"stdout", b"/proc/self/fd/1"),
];
const DIRECTORIES: [&[u8]; 3] = [b"mqueue", b"pts", b"shm"];

const CONSOLE: &[u8] = b"/dev/console";
const QUEUES: &[u8] = b"/dev/mqueue";

/// How much fits into `/dev`, and into `/dev/shm` if nobody says anything else, as in Docker.
const LIMITS: Limits = Limits { size: 64 << 20, files: 0 };

fn owner(permissions: u32) -> Owner {
    Owner { permissions, owner: 0, group: 0 }
}

/// Mounts `/dev` in a container, with everything in it. The directory has to exist.
pub fn mount(container: &'static Container) -> Result<()> {
    let now = container.created.get();
    let files = MemoryFiles::create(owner(0o755), LIMITS, false, now)?;
    let instance = Instance::in_memory(files, Type::MEMORY);
    let create = |name, new, permissions| {
        let node = files.create(files.root(), name, new, owner(permissions), now)?;
        files.release(node);
        Ok(())
    };
    DEVICES.iter().try_for_each(|&(name, device)| create(name, New::CharDevice(device), 0o666))?;
    LINKS.iter().try_for_each(|&(name, target)| create(name, New::Symlink(target), 0o777))?;
    DIRECTORIES.iter().try_for_each(|name| create(name, New::Directory, 0o755))?;
    let flags = NO_SET_ID | STRICT_TIMES;
    mounts::mount(container, instance, b"/dev", How { flags, ..How::default() })?;

    let terminals = Instance::new(&container.terminals, Type::TERMINALS);
    let flags = NO_SET_ID | NO_PROGRAMS;
    mounts::mount(container, terminals, b"/dev/pts", How { flags, ..How::default() })
}

/// Mounts what programs share in `/dev`: queues for messages, and memory of this many bytes.
/// With 0, it is as much as Docker gives.
pub fn mount_shared(container: &'static Container, size: u64) -> Result<()> {
    let memory = |path: &[u8], kind, limits, source| {
        let files = MemoryFiles::create(owner(0o1777), limits, false, container.created.get())?;
        let flags = NO_SET_ID | NO_DEVICES | NO_PROGRAMS;
        mounts::mount(container, Instance::in_memory(files, kind), path, How { flags, source, ..How::default() })
    };
    memory(QUEUES, Type::QUEUES, Limits::NONE, b"mqueue")?;
    container.queues.set_directory(paths::find(&HOST, &container.mounts.root(), QUEUES)?);
    let limits = if size == 0 { LIMITS } else { Limits { size, ..LIMITS } };
    memory(b"/dev/shm", Type::MEMORY, limits, b"shm")
}

/// Shows a terminal as `/dev/console`, for a container that is started with one.
/// Nothing happens if the container has no `/dev`.
pub fn mount_console(container: &'static Container, terminal: u32) -> Result<()> {
    match names::create_for_host(&container.mounts.root(), CONSOLE, New::File, owner(0o600), container.created.get()) {
        Ok(file) => drop(file),
        Err(Error(ENOENT)) => return Ok(()),
        Err(error) => return Err(error),
    }
    let mut buffer = [0; 32];
    let path = pts::path(terminal, &mut buffer);
    let source = paths::find(&HOST, &container.mounts.root(), path)?;
    let part = &path[b"/dev/pts".len()..];
    let how = How { flags: NO_SET_ID | NO_PROGRAMS, source: b"devpts", part, ..How::default() };
    mounts::bind(container, source, CONSOLE, how)
}
