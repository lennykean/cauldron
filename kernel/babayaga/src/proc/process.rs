//! The files about one process, or about one of its threads.
//!
//! The process can end at any time. Files that are open then return ESRCH, as on Linux.

use super::*;
use crate::file_system::{Kind, device_parts};
use crate::files::{InUse, O_PATH, OpenFile, reads, writes};
use crate::mounts::Mount;
use crate::process::{self as processes, Memory, OwnFile};
use crate::settings::{Limit, limit};
use crate::terminal;
use crate::users::{LAST_CAPABILITY, SYS_RESOURCE};
use alloc::vec;

/// Processes and their threads share this table.
pub const LINES: &[Line] = &[
    Line::directory(""),
    Line::directory("attr"),
    Line::new("attr/current", 0o666, Content::Setting(no_security, |_, _| Err(Error(EINVAL)))),
    Line::new("attr/exec", 0o666, Content::Setting(no_security, |_, _| Err(Error(EINVAL)))),
    Line::new("attr/fscreate", 0o666, Content::Setting(no_security, |_, _| Err(Error(EINVAL)))),
    Line::new("attr/keycreate", 0o666, Content::Setting(no_security, |_, _| Err(Error(EINVAL)))),
    Line::text("attr/prev", no_security),
    Line::new("attr/sockcreate", 0o666, Content::Setting(no_security, |_, _| Err(Error(EINVAL)))),
    Line::new("autogroup", 0o644, Content::Setting(auto_group, |_, _| Ok(()))).only_in(PROCESS),
    Line::text("auxv", |about, text| add_own_file(about, OwnFile::Auxv, text)).with(0o400).private(),
    Line::fixed("cgroup", "0::/\n"),
    Line::text("children", children).only_in(THREAD),
    Line::new("clear_refs", 0o200, Content::Setting(refuse, |_, _| Ok(()))),
    Line::text("cmdline", arguments),
    Line::new("comm", 0o644, Content::Setting(name, set_name)),
    Line::new(
        "coredump_filter",
        0o644,
        Content::Setting(|_, text| text.put_str("00000033\n"), ignore_change),
    )
    .only_in(PROCESS),
    Line::fixed("cpuset", "/\n"),
    Line::new("cwd", 0o777, Content::File(|about, text| add_path(&*directory(about)?, text), directory)),
    Line::text("environ", environment).with(0o400).private(),
    Line::new("exe", 0o777, Content::File(|about, text| add_path(&*program(about)?, text), program)),
    Line::new("fd", 0o500, Content::Numbered(&Files)),
    Line::new("fd/*", 0o700, Content::File(|about, text| add_path(&*file(about)?, text), file)),
    Line::new("fdinfo", 0o555, Content::Numbered(&Files)),
    Line::text("fdinfo/*", file_details),
    Line::new("gid_map", 0o644, Content::Setting(all_ids, refuse_change)),
    Line::text("io", transfers).with(0o400),
    Line::fixed("latency", "Latency Top version : v0.1\n"),
    Line::text("limits", limits),
    Line::new("loginuid", 0o644, Content::Setting(|_, text| text.put_str("4294967295"), refuse_change)),
    Line::directory("map_files").with(0o500).only_in(PROCESS),
    Line::text("maps", |about, text| add_own_file(about, OwnFile::Maps, text)).private(),
    Line::new("mem", 0o600, Content::Memory(|about| inspect(about).map(|look| look.contents))).private(),
    Line::text("mountinfo", mounts_in_detail),
    Line::text("mounts", mounts),
    Line::text("mountstats", mount_names).with(0o400).only_in(PROCESS),
    Line::new("net", 0o555, Content::Table(NETWORK)),
    Line::directory("ns").with(0o511),
    Line::link("ns/cgroup", |about, text| add_namespace(about, "cgroup", 0, text)),
    Line::link("ns/ipc", |about, text| add_namespace(about, "ipc", 1, text)),
    Line::link("ns/mnt", |about, text| add_namespace(about, "mnt", 2, text)),
    Line::link("ns/net", |about, text| add_namespace(about, "net", 3, text)),
    Line::link("ns/pid", |about, text| add_namespace(about, "pid", 4, text)),
    Line::link("ns/pid_for_children", |about, text| add_namespace(about, "pid", 4, text)),
    // Docker gives these two to no container.
    Line::link("ns/time", |about, text| check_inspection(about, text)?.put_str("time:[4026531834]")),
    Line::link("ns/time_for_children", |about, text| {
        check_inspection(about, text)?.put_str("time:[4026531834]")
    }),
    Line::link("ns/user", |about, text| check_inspection(about, text)?.put_str("user:[4026531837]")),
    Line::link("ns/uts", |about, text| add_namespace(about, "uts", 5, text)),
    Line::fixed("numa_maps", "").private(),
    Line::new("oom_adj", 0o644, Content::Setting(old_victim_value, |_, _| Ok(()))),
    Line::text("oom_score", victim_score),
    Line::new("oom_score_adj", 0o644, Content::Setting(victim_value, set_victim_value)),
    Line::fixed("pagemap", "").with(0o400).private(),
    Line::text("personality", personality).with(0o400).private(),
    Line::new("projid_map", 0o644, Content::Setting(all_ids, refuse_change)),
    Line::new("root", 0o777, Content::File(|about, text| add_path(&*root(about)?, text), root)),
    Line::new("sched", 0o644, Content::Setting(scheduling_in_detail, ignore_change)),
    Line::text("schedstat", scheduling),
    Line::fixed("sessionid", "4294967295"),
    Line::new("setgroups", 0o644, Content::Setting(|_, text| text.put_str("allow\n"), refuse_change)),
    Line::text("smaps", |about, text| add_own_file(about, OwnFile::Smaps, text)).private(),
    Line::text("smaps_rollup", memory_in_detail).private(),
    // Only for an administrator of the whole machine, and there is none in a container.
    Line::text("stack", |_, _| Err(Error(EACCES))).with(0o400).private(),
    Line::text("stat", numbers),
    Line::text("statm", memory),
    Line::text("status", status),
    Line::text("syscall", |about, text| check_inspection(about, text)?.put_str("running\n")).with(0o400),
    Line::new("task", 0o555, Content::Numbered(&Threads)).only_in(PROCESS),
    Line::new("task/*", 0o555, Content::Table(THREAD)).only_in(PROCESS),
    Line::fixed("timens_offsets", "monotonic           0         0\nboottime            0         0\n")
        .with(0o644)
        .only_in(PROCESS),
    Line::fixed("timers", "").only_in(PROCESS),
    Line::new("timerslack_ns", 0o666, Content::Setting(timer_slack, refuse_change)).only_in(PROCESS),
    Line::new("uid_map", 0o644, Content::Setting(all_ids, refuse_change)),
    Line::text("wchan", |about, text| look(about).and_then(|_| text.put_str("0"))),
];
const _: () = assert!(is_valid(LINES));

/// Looks at the process or thread that a file is about.
fn look(about: &About) -> Result<Look> {
    Look::at(about.container, about.id).ok_or(Error(ESRCH))
}

/// The same, for what others must not see.
fn inspect(about: &About) -> Result<Look> {
    let look = look(about)?;
    if look.may_inspect() { Ok(look) } else { Err(Error(EACCES)) }
}

fn check_inspection<'a>(about: &About, text: &'a mut Text) -> Result<&'a mut Text> {
    inspect(about).map(|_| text)
}

/// May the current process open one of the private files?
pub fn may_open(about: &About) -> Result<()> {
    inspect(about).map(|_| ())
}

pub fn describe(about: &About, line: &Line, attributes: &mut Attributes) -> Result<()> {
    let look = look(about).map_err(|_| Error(ENOENT))?;
    // The directories that everybody can read say whose process it is in any case.
    let is_open = attributes.kind == Kind::Directory && attributes.permissions == 0o555;
    if look.settings.is_dumpable || is_open {
        (attributes.owner, attributes.group) = (look.user.euid, look.user.egid);
    }
    let started = date_of(look.started);
    (attributes.read, attributes.modified, attributes.changed) = (started, started, started);
    match line.path {
        "fd" => attributes.size = look.count_files() as u64,
        "task" => attributes.links += look.threads,
        "fd/*" => {
            let flags = look.file(about.number as i32).map_err(|_| Error(ENOENT))?.flags();
            let is_usable = flags & O_PATH == 0;
            let (reads, writes) = (is_usable && reads(flags), is_usable && writes(flags));
            attributes.permissions = [(reads, 0o500), (writes, 0o300)]
                .iter()
                .fold(0, |all, &(has, bits)| if has { all | bits } else { all });
            attributes.size = 64;
        }
        _ => {}
    }
    Ok(())
}

// --- Open files and other links ---------------------------------------------------------

struct Files;

impl Numbers for Files {
    fn next(&self, about: &About, from: u32) -> Option<u32> {
        look(about).ok()?.next_file(from)
    }
}

struct Threads;

impl Numbers for Threads {
    fn next(&self, about: &About, from: u32) -> Option<u32> {
        let pid = look(about).ok()?.pid;
        processes::next_thread(about.container, pid, from as i32).map(|tid| tid as u32)
    }
}

fn file(about: &About) -> Result<InUse> {
    inspect(about)?.file(about.number as i32).map_err(|_| Error(ENOENT))
}

fn program(about: &About) -> Result<InUse> {
    inspect(about)?.program()
}

fn directory(about: &About) -> Result<InUse> {
    inspect(about)?.directory()
}

fn root(about: &About) -> Result<InUse> {
    let root = inspect(about)?.root()?;
    OpenFile::for_directory(root).map(InUse::new)
}

fn add_path(file: &OpenFile, text: &mut Text) -> Result<()> {
    let mut buffer = vec![0; PATH_MAX as usize];
    let start = file.describe(&processes::current().root(&file.file), &mut buffer)?;
    text.add(&buffer[start..]);
    Ok(())
}

fn file_details(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    let fd = about.number as i32;
    let file = look.file(fd).map_err(|_| Error(ENOENT))?;
    let flags = file.flags() | if look.closes_on_exec(fd) { O_CLOEXEC } else { 0 };
    put!(text, "pos:\t{}\nflags:\t0{flags:o}\n", file.position());
    put!(text, "mnt_id:\t{}\nino:\t{}\n", file.file.mount.number, file.file.node as u32);
    if let Some(special) = file.special() {
        special.add_details(text);
    }
    Ok(())
}

/// Every container has its own, except where it has the same as the whole machine.
fn add_namespace(about: &About, name: &str, kind: u32, text: &mut Text) -> Result<()> {
    inspect(about)?;
    // Containers can share a network.
    let number = if name == "net" { about.container.stack().number() } else { about.container.number() };
    put!(text, "{name}:[{}]", 4_026_532_000 + number * 8 + kind);
    Ok(())
}

// --- What only its emulator knows ---------------------------------------------------------

/// The emulator writes these files by itself for its own process. This is for others. Nothing is
/// known about programs in wasm and about those that have ended, and then the file is empty.
fn add_own_file(about: &About, file: OwnFile, text: &mut Text) -> Result<()> {
    match inspect(about)?.contents.own_file(file) {
        Ok(bytes) => text.add(&bytes),
        Err(Error(EINTR)) => return Err(Error(EINTR)),
        Err(_) => {}
    }
    Ok(())
}

// --- What it runs -----------------------------------------------------------------------

fn arguments(about: &About, text: &mut Text) -> Result<()> {
    // Of a process that has ended, there are none.
    text.add(&look(about)?.args().unwrap_or_default().0);
    Ok(())
}

fn environment(about: &About, text: &mut Text) -> Result<()> {
    text.add(&inspect(about)?.args().unwrap_or_default().1);
    Ok(())
}

fn name(about: &About, text: &mut Text) -> Result<()> {
    text.add(look(about)?.name());
    text.add(b"\n");
    Ok(())
}

/// Threads can rename each other, but not those of another process.
fn set_name(about: &About, name: &[u8]) -> Result<()> {
    let look = look(about)?;
    if !look.is_current() {
        return Err(Error(EINVAL));
    }
    look.set_name(name.strip_suffix(b"\n").unwrap_or(name))
}

fn children(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    processes::children(about.container, look.pid).iter().for_each(|pid| put!(text, "{pid} "));
    Ok(())
}

// --- Numbers ----------------------------------------------------------------------------

/// `stat`, which `ps` and `top` read. The addresses are those of docs/machine.md, and only
/// those see them who may look at the process.
fn numbers(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    let foreground = look.terminal.map_or(-1, |number| terminal::foreground(about.container, number));
    let terminal = look.terminal.map_or(0, terminal::device);
    let is_thread = about.table == THREAD;
    let run_time = ticks(if is_thread { look.thread_run_time } else { look.run_time });
    let nice = look.thread.nice as i32;
    let Memory { size, resident, code, data, .. } = look.memory();
    let (code, data) = (code as u64, data as u64);
    let flags = if look.has_ended() { 0x40000c } else { 0x400000 };

    put!(text, "{} (", look.tid);
    text.add(look.name());
    put!(text, ") {} {} {} ", look.state as char, look.parent, look.group);
    put!(text, "{} {terminal} {foreground} {flags} 0 0 0 0 ", look.session);
    put!(text, "{run_time} 0 {} 0 {} {nice} ", ticks(look.run_time_of_children), 20 + nice);
    put!(text, "{} 0 {} {size} {} ", look.threads, ticks(look.started), resident / 4096);
    put!(text, "{} ", u64::MAX);

    let may_inspect = look.may_inspect() && !look.has_ended();
    let [args, env, env_end] = look.places_of_args().unwrap_or([END_OF_STACK; 3]);
    if may_inspect {
        // Where the stack began. Garbage collectors look for pointers up to here, so it must not
        // be too low.
        put!(text, "{PROGRAM} {} {} 0 0 ", PROGRAM + code, args & !15);
    } else {
        text.add(if look.has_ended() { b"0 0 0 0 0 " } else { b"1 1 0 0 0 " });
    }
    let signals = [look.signals.pending, look.signals.blocked, look.signals.ignored, look.signals.caught];
    signals.iter().for_each(|set| put!(text, "{} ", set & 0x7fff_ffff));
    let processor = look.processor;
    put!(text, "0 0 0 17 {processor} 0 {} 0 0 0 ", look.thread.policy);
    if may_inspect {
        let start = PROGRAM + code;
        let end = start + data;
        put!(text, "{start} {end} {end} {args} {env} {env} {env_end} {}\n", look.status);
    } else {
        text.add(b"0 0 0 0 0 0 0 0\n");
    }
    Ok(())
}

/// Where the emulator puts a program that can be anywhere.
const PROGRAM: u64 = 0x40_0000;
/// Of the first thread, before a program has written its arguments there.
const END_OF_STACK: u64 = 0xfff_fff0;

fn memory(about: &About, text: &mut Text) -> Result<()> {
    let Memory { size, resident, files, shared, code, data, stack, .. } = look(about)?.memory();
    let [size, resident, shared, code, data] =
        [size, resident, files + shared, code, data + stack].map(|all| all / 4096);
    put!(text, "{size} {resident} {shared} {code} 0 {data} 0\n");
    Ok(())
}

fn memory_in_detail(about: &About, text: &mut Text) -> Result<()> {
    let memory = inspect(about)?.memory();
    let Memory { resident, files, shared, .. } = memory;
    let own = memory.own();
    put!(text, "00400000-10000000 ---p 00000000 00:00 0 {:>42}\n", "[rollup]");
    let mut line = |name: &str, bytes: u32| put!(text, "{name:<16}{:>8} kB\n", bytes >> 10);
    for (name, bytes) in [
        ("Rss:", resident),
        ("Pss:", resident),
        ("Pss_Dirty:", own + shared),
        ("Pss_Anon:", own),
        ("Pss_File:", files),
        ("Pss_Shmem:", shared),
        ("Shared_Clean:", 0),
        ("Shared_Dirty:", shared),
        ("Private_Clean:", files),
        ("Private_Dirty:", own),
        ("Referenced:", resident),
        ("Anonymous:", own),
        ("KSM:", 0),
        ("LazyFree:", 0),
        ("AnonHugePages:", 0),
        ("ShmemPmdMapped:", 0),
        ("FilePmdMapped:", 0),
        ("Shared_Hugetlb:", 0),
        ("Private_Hugetlb:", 0),
        ("Swap:", 0),
        ("SwapPss:", 0),
        ("Locked:", 0),
    ] {
        line(name, bytes);
    }
    Ok(())
}

fn scheduling(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    put!(text, "{} 0 {}\n", look.thread_run_time, look.switches);
    Ok(())
}

/// Scripts take the first line to find out whether they are in a container: there, process 1
/// is not called `init` or `systemd`.
fn scheduling_in_detail(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    text.add(look.name());
    put!(text, " ({}, #threads: {})\n", look.tid, look.threads);
    text.add(&[b'-'; 67]);
    text.add(b"\n");
    let run_time = look.thread_run_time;
    for (name, time) in [("exec_start", clock::now()), ("vruntime", run_time), ("sum_exec_runtime", run_time)]
    {
        put!(text, "se.{name:<42}:{:>14}.{:06}\n", time / 1_000_000, time % 1_000_000);
    }
    let priority = (120 + look.thread.nice as i64) as u64;
    let numbers = [
        ("se.nr_migrations", 0),
        ("nr_switches", look.switches as u64),
        ("nr_voluntary_switches", look.switches as u64),
        ("nr_involuntary_switches", 0),
        ("policy", look.thread.policy as u64),
        ("prio", priority),
    ];
    numbers.iter().for_each(|(name, number)| put!(text, "{name:<45}:{number:>21}\n"));
    Ok(())
}

/// Nobody counts what a process reads and writes.
fn transfers(about: &About, text: &mut Text) -> Result<()> {
    inspect(about)?;
    text.put_str(
        "rchar: 0\nwchar: 0\nsyscr: 0\nsyscw: 0\nread_bytes: 0\nwrite_bytes: 0\ncancelled_write_bytes: 0\n",
    )
}

/// The same as in `stat`, with names, and what is missing there.
fn status(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    let user = &look.user;
    let state = match look.state {
        b'R' => "R (running)",
        b'T' => "T (stopped)",
        b't' => "t (tracing stop)",
        b'Z' => "Z (zombie)",
        _ => "S (sleeping)",
    };
    text.add(b"Name:\t");
    text.add(look.name());
    if !look.has_ended() {
        put!(text, "\nUmask:\t{:04o}", look.umask);
    }
    put!(text, "\nState:\t{state}\nTgid:\t{}\nNgid:\t0\nPid:\t{}\n", look.pid, look.tid);
    put!(text, "PPid:\t{}\nTracerPid:\t{}\n", look.parent, look.tracer);
    put!(text, "Uid:\t{}\t{}\t{}\t{}\n", user.uid, user.euid, user.suid, user.fsuid);
    put!(text, "Gid:\t{}\t{}\t{}\t{}\n", user.gid, user.egid, user.sgid, user.fsgid);
    put!(text, "FDSize:\t{}\nGroups:\t", look.files_size());
    for (index, group) in user.groups().iter().enumerate() {
        put!(text, "{}{group}", if index == 0 { "" } else { " " });
    }
    put!(text, " \nNStgid:\t{}\nNSpid:\t{}\n", look.pid, look.tid);
    put!(text, "NSpgid:\t{}\nNSsid:\t{}\nKthread:\t0\n", look.group, look.session);
    if !look.has_ended() {
        add_memory(&look, text);
    }
    put!(text, "Threads:\t{}\n", look.threads);
    put!(text, "SigQ:\t0/{}\n", look.settings.limits[limit::PENDING_SIGNALS].soft);
    let signals = &look.signals;
    for (name, set) in [
        ("SigPnd", signals.pending),
        ("ShdPnd", signals.shared),
        ("SigBlk", signals.blocked),
        ("SigIgn", signals.ignored),
        ("SigCgt", signals.caught),
        ("CapInh", user.inheritable),
        ("CapPrm", user.permitted),
        ("CapEff", user.effective),
        ("CapBnd", user.bounding & ((1 << (LAST_CAPABILITY + 1)) - 1)),
        ("CapAmb", user.ambient),
    ] {
        put!(text, "{name}:\t{set:016x}\n");
    }
    // One filter is Docker's.
    let (is_limited, filters) = (user.no_new_privileges as u8, 1 + look.filters);
    put!(text, "NoNewPrivs:\t{is_limited}\nSeccomp:\t2\nSeccomp_filters:\t{filters}\n");
    text.add(b"Speculation_Store_Bypass:\tvulnerable\n");
    text.add(b"SpeculationIndirectBranch:\tunknown\n");
    put!(text, "Cpus_allowed:\t{:x}\nCpus_allowed_list:\t", look.thread.processors);
    add_ranges(look.thread.processors, text);
    text.add(b"\nMems_allowed:\t00000000,00000001\nMems_allowed_list:\t0\n");
    put!(text, "voluntary_ctxt_switches:\t{}\nnonvoluntary_ctxt_switches:\t0\n", look.switches);
    Ok(())
}

fn add_memory(look: &Look, text: &mut Text) {
    let memory = look.memory();
    let Memory { size, resident, files, shared, code, libraries, data, stack } = memory;
    let [largest, most_resident] = look.most_memory();
    for (name, bytes) in [
        ("VmPeak", largest.max(size)),
        ("VmSize", size),
        ("VmLck", 0),
        ("VmPin", 0),
        ("VmHWM", most_resident.max(resident)),
        ("VmRSS", resident),
        ("RssAnon", memory.own()),
        ("RssFile", files),
        ("RssShmem", shared),
        ("VmData", data),
        ("VmStk", stack),
        ("VmExe", code),
        ("VmLib", libraries),
        ("VmPTE", 44 << 10),
        ("VmSwap", 0),
        ("HugetlbPages", 0),
    ] {
        put!(text, "{name}:\t{:>8} kB\n", bytes >> 10);
    }
    text.add(b"CoreDumping:\t0\nTHP_enabled:\t1\nuntag_mask:\t0xffffffffffffff\n");
}

fn limits(about: &About, text: &mut Text) -> Result<()> {
    const NAMES: [(&str, usize, &str); limit::COUNT] = [
        ("Max cpu time", limit::CPU, "seconds"),
        ("Max file size", limit::FILE_SIZE, "bytes"),
        ("Max data size", limit::DATA, "bytes"),
        ("Max stack size", limit::STACK, "bytes"),
        ("Max core file size", limit::CORE, "bytes"),
        ("Max resident set", 5, "bytes"),
        ("Max processes", limit::PROCESSES, "processes"),
        ("Max open files", limit::FILES, "files"),
        ("Max locked memory", limit::LOCKED_MEMORY, "bytes"),
        ("Max address space", limit::ADDRESSES, "bytes"),
        ("Max file locks", 10, "locks"),
        ("Max pending signals", limit::PENDING_SIGNALS, "signals"),
        ("Max msgqueue size", limit::QUEUES, "bytes"),
        ("Max nice priority", limit::NICE, ""),
        ("Max realtime priority", limit::REAL_TIME, ""),
        ("Max realtime timeout", 15, "us"),
    ];
    let look = look(about)?;
    put!(text, "{:<25} {:<20} {:<20} {:<10}\n", "Limit", "Soft Limit", "Hard Limit", "Units");
    for (name, number, unit) in NAMES {
        let Limit { soft, hard } = look.limit(number);
        put!(text, "{name:<25} ");
        for value in [soft, hard] {
            if value == u64::MAX {
                put!(text, "{:<20} ", "unlimited");
            } else {
                put!(text, "{value:<20} ");
            }
        }
        if !unit.is_empty() {
            put!(text, "{unit:<10}");
        }
        text.add(b"\n");
    }
    Ok(())
}

// --- Settings ---------------------------------------------------------------------------

/// Docker without AppArmor and SELinux, as on a Mac.
fn no_security(_about: &About, _text: &mut Text) -> Result<()> {
    Err(Error(EINVAL))
}

fn refuse_change(_about: &About, _new: &[u8]) -> Result<()> {
    Err(Error(EPERM))
}

fn ignore_change(_about: &About, _new: &[u8]) -> Result<()> {
    Ok(())
}

fn auto_group(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "/autogroup-{} nice 0\n", look(about)?.session);
    Ok(())
}

fn personality(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{:08x}\n", inspect(about)?.settings.personality);
    Ok(())
}

fn timer_slack(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", look(about)?.thread.timer_slack);
    Ok(())
}

/// Users and groups have the same numbers everywhere.
fn all_ids(_about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{:>10} {:>10} {:>10}\n", 0, 0, u32::MAX);
    Ok(())
}

/// How likely it is that Linux ends the process when there is not enough memory. Nobody does
/// that here, but servers set the value and read it back.
fn victim_value(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", look(about)?.settings.victim_value);
    Ok(())
}

fn set_victim_value(about: &About, new: &[u8]) -> Result<()> {
    let value = parse_signed(new).filter(|value| (-1000..=1000).contains(value)).ok_or(Error(EINVAL))?;
    let look = look(about)?;
    let least = look.settings.victim_value.min(0) as i32;
    if value < least && !current().process().can(SYS_RESOURCE) {
        return Err(Error(EACCES));
    }
    look.set_victim_value(value as i16)
}

fn old_victim_value(about: &About, text: &mut Text) -> Result<()> {
    let value = look(about)?.settings.victim_value as i32;
    let value = if value == 1000 { 15 } else { value * 17 / 1000 };
    put!(text, "{value}\n");
    Ok(())
}

/// From 0 to 1333. Two thirds are what every process of an administrator has.
fn victim_score(about: &About, text: &mut Text) -> Result<()> {
    let look = look(about)?;
    let total = machine::Memory::now().total;
    let part = (look.memory().resident as u64 * 1000 / total) as i64;
    let points = 1000 + part + look.settings.victim_value as i64;
    let score = if look.settings.victim_value == -1000 { 0 } else { points.max(0) * 2 / 3 };
    put!(text, "{score}\n");
    Ok(())
}

fn parse_signed(text: &[u8]) -> Option<i32> {
    str::from_utf8(text).ok()?.trim().parse().ok()
}

// --- Mounts -----------------------------------------------------------------------------

/// Spaces and the like would end the column.
fn add_escaped(name: &[u8], text: &mut Text) {
    for &byte in name {
        match byte {
            b' ' | b'\t' | b'\n' | b'\\' | b'#' => put!(text, "\\{byte:03o}"),
            _ => text.add(&[byte]),
        }
    }
}

/// Calls `add` with every mount that a process sees, and its path.
fn each_mount(about: &About, mut add: impl FnMut(&Mount, u32, &[u8])) -> Result<()> {
    let mounts = &about.container.mounts;
    let mut buffer = vec![0; PATH_MAX as usize];
    let end = buffer.len();
    let look = look(about)?;
    let top = mounts.first().ok_or(Error(ESRCH))?;
    // A process that has called `chroot` only sees what is inside.
    let (start, _) = look.root()?.path(&top, &mut buffer, end)?;
    let root = buffer[start..].strip_suffix(b"/").unwrap_or(&buffer[start..]);
    for (mount, above) in mounts.all() {
        let Some(path) = mount.path.strip_prefix(root) else { continue };
        match path.first() {
            None => add(&mount, above, b"/"),
            Some(b'/') => add(&mount, above, path),
            Some(_) => {}
        }
    }
    Ok(())
}

fn add_options(mount: &Mount, text: &mut Text) {
    let flags = mount.flags();
    text.add(if flags & mounts::READ_ONLY != 0 { b"ro" } else { b"rw" });
    for (flag, name) in [(NO_SET_ID, ",nosuid"), (NO_DEVICES, ",nodev"), (NO_PROGRAMS, ",noexec")] {
        if flags & flag != 0 {
            text.add(name.as_bytes());
        }
    }
    if flags & mounts::STRICT_TIMES == 0 {
        text.add(b",relatime");
    }
}

/// Docker makes `/sys` and some empty directories read-only as a whole. Everything else is
/// only read-only where it is shown.
fn is_read_only_everywhere(mount: &Mount) -> bool {
    mount.flags() & READ_ONLY != 0 && [Type::SYSTEM, Type::MEMORY].contains(&mount.instance.kind)
}

/// The options of the whole file system, with a comma before each.
fn add_details(mount: &Mount, text: &mut Text) {
    let instance = &mount.instance;
    match instance.kind {
        // Where the layers are is nobody's business, but programs recognize them by this.
        Type::LAYERS => text.add(b",lowerdir=/layers/image,upperdir=/layers/changes,workdir=/layers/work"),
        Type::TERMINALS => text.add(b",gid=5,mode=620,ptmxmode=666"),
        Type::CONTROL_GROUPS => text.add(b",nsdelegate,memory_recursiveprot"),
        Type::MEMORY => {
            let size = instance.files.usage().map_or(0, |usage| usage.blocks * usage.block_size as u64);
            if size != 0 {
                put!(text, ",size={}k", size >> 10);
            }
            let permissions =
                instance.files.attributes(instance.files.root()).map_or(0o1777, |root| root.permissions);
            if permissions != 0o1777 {
                put!(text, ",mode={permissions:o}");
            }
            text.add(b",inode64");
        }
        _ => {}
    }
}

fn mounts(about: &About, text: &mut Text) -> Result<()> {
    each_mount(about, |mount, _, path| {
        add_escaped(&mount.source, text);
        text.add(b" ");
        add_escaped(path, text);
        put!(text, " {} ", mount.instance.kind.name);
        add_options(mount, text);
        add_details(mount, text);
        text.add(b" 0 0\n");
    })
}

fn mounts_in_detail(about: &About, text: &mut Text) -> Result<()> {
    each_mount(about, |mount, above, path| {
        let (major, minor) = device_parts(mount.instance.device);
        put!(text, "{} {above} {major}:{minor} ", mount.number);
        add_escaped(&mount.part, text);
        text.add(b" ");
        add_escaped(path, text);
        text.add(b" ");
        add_options(mount, text);
        put!(text, " - {} ", mount.instance.kind.name);
        add_escaped(&mount.source, text);
        text.add(if is_read_only_everywhere(mount) { b" ro" } else { b" rw" });
        add_details(mount, text);
        text.add(b"\n");
    })
}

fn mount_names(about: &About, text: &mut Text) -> Result<()> {
    each_mount(about, |mount, _, path| {
        text.add(b"device ");
        add_escaped(&mount.source, text);
        text.add(b" mounted on ");
        add_escaped(path, text);
        put!(text, " with fstype {}\n", mount.instance.kind.name);
    })
}
