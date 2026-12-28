//! `/proc`: what the kernel tells programs about processes and about the machine.
//!
//! The texts have Linux's format down to the spaces, because programs take them apart by
//! columns. What the kernel does not know has the value that it has on an idle machine.
//! docs/linux-calls.md says which files are only there for their format.

pub mod machine;
mod network;
mod process;
mod sysctl;

use crate::abi::*;
use crate::clock::{self, SECOND};
use crate::container::Container;
use crate::file_system::{Attributes, Time};
use crate::generated::*;
use crate::mounts::{self, How, Instance, NO_DEVICES, NO_PROGRAMS, NO_SET_ID, READ_ONLY, STRICT_TIMES, Type};
use crate::process::{Look, count_in, next_process};
use crate::system_v::listing;
use crate::thread::{HOST, current};
use crate::{Error, Result, paths};
use core::ptr;

// The tables. Processes and their threads share the lines of one.
const ROOT: usize = 0;
const PROCESS: usize = 1;
const THREAD: usize = 2;
const SETTINGS: usize = 3;
const NETWORK: usize = 4;

static TREE: Tree = Tree {
    tables: &[LINES, process::LINES, process::LINES, sysctl::LINES, network::LINES],
    exists,
    above,
    may_open: process::may_open,
    describe,
    poll,
};

const LINES: &[Line] = &[
    Line::new("", 0o555, Content::Numbered(&Processes)),
    Line::new("*", 0o555, Content::Table(PROCESS)),
    Line::directory("acpi"),
    Line::text("buddyinfo", machine::free_blocks),
    Line::directory("bus"),
    Line::fixed("cgroups", machine::CONTROLLERS),
    Line::fixed("cmdline", "console=hvc0\n"),
    Line::fixed("consoles", "hvc0                 -W- (EC p  )  229:0\n"),
    Line::text("cpuinfo", machine::processors),
    Line::fixed("crypto", ""),
    Line::fixed("devices", machine::DEVICES),
    Line::fixed("diskstats", " 253       0 vda 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n"),
    Line::directory("driver"),
    Line::fixed("execdomains", "0-0\tLinux           \t[kernel]\n"),
    Line::fixed("fb", ""),
    Line::fixed("filesystems", machine::FILE_SYSTEMS),
    Line::directory("fs"),
    Line::fixed("interrupts", ""),
    Line::fixed("iomem", ""),
    Line::fixed("ioports", ""),
    Line::directory("irq"),
    Line::fixed("kallsyms", ""),
    Line::fixed("kcore", "").with(0o400),
    Line::fixed("key-users", "    0:     1 0/0 0/1000000 0/25000000\n"),
    Line::fixed("keys", ""),
    Line::text("kmsg", refuse).with(0o400),
    Line::text("loadavg", machine::load),
    Line::fixed("locks", ""),
    Line::text("meminfo", machine::memory),
    Line::fixed("misc", "183 hw_random\n"),
    Line::fixed("modules", ""),
    Line::symlink("mounts", "self/mounts"),
    Line::symlink("net", "self/net"),
    Line::fixed("pagetypeinfo", "Page block order: 9\nPages per block:  512\n\n").with(0o400),
    Line::fixed("partitions", "major minor  #blocks  name\n\n 253        0  268435456 vda\n"),
    Line::directory("pressure"),
    Line::fixed("pressure/cpu", machine::NO_PRESSURE).with(0o666),
    Line::fixed("pressure/io", machine::NO_PRESSURE).with(0o666),
    Line::fixed("pressure/memory", machine::NO_PRESSURE).with(0o666),
    Line::fixed("schedstat", "version 15\ntimestamp 4294937296\n"),
    Line::directory("scsi"),
    Line::link("self", |about, text| {
        put!(text, "{}", current_in(about)?.pid.get());
        Ok(())
    }),
    Line::fixed("slabinfo", machine::NO_SLABS).with(0o400),
    Line::text("softirqs", machine::soft_interrupts),
    Line::text("stat", machine::statistics),
    Line::fixed("swaps", "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n"),
    Line::new("sys", 0o555, Content::Table(SETTINGS)),
    Line::new("sysrq-trigger", 0o200, Content::Setting(refuse, |_, _| Err(Error(EPERM)))),
    Line::directory("sysvipc"),
    Line::text("sysvipc/msg", listing::queues),
    Line::text("sysvipc/sem", listing::semaphores),
    Line::text("sysvipc/shm", listing::segments),
    Line::link("thread-self", |about, text| {
        let process = current_in(about)?;
        put!(text, "{}/task/{}", process.pid.get(), current().tid.get());
        Ok(())
    }),
    Line::fixed("timer_list", "").with(0o400),
    Line::directory("tty"),
    Line::directory("tty/driver").with(0o500),
    Line::fixed("tty/drivers", machine::TERMINAL_DRIVERS),
    Line::directory("tty/ldisc"),
    Line::fixed("tty/ldiscs", "n_tty       0\n"),
    Line::text("uptime", machine::uptime),
    Line::text("version", machine::version),
    Line::fixed("vmallocinfo", "").with(0o400),
    Line::text("vmstat", machine::memory_statistics),
    Line::text("zoneinfo", machine::zones),
];
const _: () = assert!(is_valid(LINES));

/// What Docker lets nobody change, not even an administrator.
const READ_ONLY_PARTS: [&[u8]; 5] = [b"bus", b"fs", b"irq", b"sys", b"sysrq-trigger"];

/// What Docker hides, because it says something about the computer.
/// In the order in which Docker hides them, and whether it is a directory.
const HIDDEN: [(&[u8], bool); 6] = [
    (b"acpi", true),
    (b"interrupts", false),
    (b"kcore", false),
    (b"keys", false),
    (b"scsi", true),
    (b"timer_list", false),
];

/// Mounts `/proc` in a container. The directory has to exist, and `/dev` has to be there.
pub fn mount(container: &'static Container) -> Result<()> {
    let files = Generated::create(container, &TREE);
    let flags = NO_SET_ID | NO_DEVICES | NO_PROGRAMS;
    mounts::mount(
        container,
        Instance::generated(files, Type::PROCESSES),
        b"/proc",
        How { flags, ..How::default() },
    )
}

/// Protects parts of `/proc` as Docker does. After that, nobody can write to `/proc/sys`.
pub fn protect(container: &'static Container) -> Result<()> {
    let root = container.mounts.root();
    let path = |name: &[u8]| [b"/proc/", name].concat();
    let flags = NO_SET_ID | NO_DEVICES | NO_PROGRAMS | READ_ONLY;
    for name in READ_ONLY_PARTS {
        let part = paths::find(&crate::process::HOST, &root, &path(name))?;
        let how = How { flags, source: b"proc", part: &[b"/", name].concat(), ..How::default() };
        mounts::bind(container, part, &path(name), how)?;
    }
    for (name, is_directory) in HIDDEN {
        if is_directory {
            mounts::hide(container, &path(name))?;
            continue;
        }
        let nothing = paths::find(&crate::process::HOST, &root, b"/dev/null")?;
        let flags = NO_SET_ID | STRICT_TIMES;
        let how = How { flags, source: b"tmpfs", part: b"/null", ..How::default() };
        mounts::bind(container, nothing, &path(name), how)?;
    }
    Ok(())
}

/// For what only an administrator with more rights than Docker gives can read.
fn refuse(_about: &About, _text: &mut Text) -> Result<()> {
    Err(Error(EPERM))
}

struct Processes;

impl Numbers for Processes {
    fn next(&self, about: &About, from: u32) -> Option<u32> {
        next_process(about.container, from as i32).map(|pid| pid as u32)
    }

    /// The number of a thread leads to its process too, although it is in no list. Java looks for
    /// its own memory like this when it breaks.
    fn has(&self, about: &About, number: u32) -> bool {
        Look::at(about.container, number as i32).is_some()
    }
}

/// The process that asks. `/proc/self` does not exist for somebody from elsewhere.
fn current_in(about: &About) -> Result<&'static crate::process::Process> {
    let thread = current();
    if ptr::eq(thread, HOST) || !ptr::eq(thread.process().container(), about.container) {
        return Err(Error(ENOENT));
    }
    Ok(thread.process())
}

fn exists(about: &About) -> bool {
    about.id == 0 || Look::at(about.container, about.id).is_some()
}

/// As on Linux, a program can wait for new mounts, but for nothing else about a process.
fn poll(table: usize, path: &str, _: bool) -> Option<i32> {
    match (table, path) {
        (PROCESS | THREAD, "mounts" | "mountinfo") => Some(POLLIN),
        (PROCESS | THREAD, _) => None,
        _ => Some(POLLIN | POLLOUT),
    }
}

fn above(about: &About) -> Result<(usize, &'static str, i32)> {
    match about.table {
        THREAD => {
            let look = Look::at(about.container, about.id).ok_or(Error(ENOENT))?;
            Ok((PROCESS, "task", look.pid))
        }
        NETWORK => Ok((PROCESS, "", about.id)),
        _ => Ok((ROOT, "", 0)),
    }
}

fn describe(about: &About, line: &Line, attributes: &mut Attributes) -> Result<()> {
    match about.table {
        PROCESS | THREAD => process::describe(about, line, attributes),
        ROOT if line.path.is_empty() => {
            attributes.links += count_in(Some(about.container)).processes;
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Times in `/proc` are in hundredths of a second.
fn ticks(time: Time) -> i64 {
    time / (SECOND / 100)
}

/// A moment on the monotonic clock as a date.
fn date_of(moment: Time) -> Time {
    clock::date() - clock::now() + moment
}
