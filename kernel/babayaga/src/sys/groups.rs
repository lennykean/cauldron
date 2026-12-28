//! `/sys/fs/cgroup`: the limits of a container and what it uses, as version 2 of Linux's
//! control groups shows them. A container only sees its own group, as in Docker.
//!
//! Language runtimes read `cpu.max` and `memory.max` here to choose the size of their heap
//! and how many threads they start.

use super::folder;
use crate::abi::{EAGAIN, EINVAL};
use crate::clock;
use crate::container::Container;
use crate::file_system::Attributes;
use crate::generated::*;
use crate::mounts::Type;
use crate::proc::machine::NO_PRESSURE;
use crate::process::{MemoryOfAll, count_in, memory_in, next_process, next_thread};
use crate::settings::PROCESSORS;
use crate::{Error, Result};

/// What a container may use, from the options of `docker run`. The host sets these.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Limits {
    /// In bytes. `u64::MAX` in any of these means that there is no limit.
    memory: u64,
    /// What it should always get.
    memory_kept: u64,
    swap: u64,
    /// Microseconds of processor time in each tenth of a second.
    run_time: u64,
    /// Its part of the processors when others want them too. The usual is 100.
    weight: u64,
    /// Processes and threads together, and how often a program wanted more than that.
    threads: u64,
    refused_threads: u64,
    /// How often the container went over its memory limit, and how many processes were killed for it.
    oom: u64,
    oom_kill: u64,
    /// The processors that it can use, with one bit for each. 0 means all.
    processors: u32,
}

/// The number of the limit that also changes programs that run already.
pub const PROCESSORS_LIMIT: u32 = 6;

impl Limits {
    pub const NONE: Self = Self {
        memory: u64::MAX,
        memory_kept: 0,
        swap: u64::MAX,
        run_time: u64::MAX,
        weight: 100,
        threads: u64::MAX,
        refused_threads: 0,
        oom: 0,
        oom_kill: 0,
        processors: 0,
    };

    pub fn memory(&self) -> u64 {
        self.memory
    }

    pub fn clear_events(&mut self) {
        self.refused_threads = 0;
        self.oom = 0;
        self.oom_kill = 0;
    }

    pub fn record_oom(&mut self, killed: bool) {
        self.oom += 1;
        if killed {
            self.oom_kill += 1;
        }
    }

    pub fn has_oom_kill(&self) -> bool {
        self.oom_kill > 0
    }

    /// Sets one of them, by the number that the host uses.
    pub fn set(&mut self, which: u32, value: u64) -> Result<()> {
        let limit = match which {
            0 => &mut self.memory,
            1 => &mut self.memory_kept,
            2 => &mut self.swap,
            3 => &mut self.run_time,
            4 => &mut self.weight,
            5 => &mut self.threads,
            PROCESSORS_LIMIT => {
                self.processors = value as u32;
                return Ok(());
            }
            _ => return Err(Error(EINVAL)),
        };
        *limit = value;
        Ok(())
    }

    /// Fails if there is no room for another thread.
    pub fn take_thread(&mut self, count: u64) -> Result<()> {
        if count < self.threads {
            return Ok(());
        }
        self.refused_threads += 1;
        Err(Error(EAGAIN))
    }

    pub fn processors(&self) -> u32 {
        const ALL: u32 = (1 << PROCESSORS) - 1;
        if self.processors & ALL == 0 { ALL } else { self.processors & ALL }
    }
}

pub static TREE: Tree = Tree {
    tables: &[LINES],
    exists: |_| true,
    above: |_| Ok((0, "", 0)),
    may_open: |_| Ok(()),
    describe,
    poll: poll_news,
};

/// The files are the same as in Docker, except for those about huge pages and RDMA.
const LINES: &[Line] = &[
    folder(""),
    Line::fixed("cgroup.controllers", "cpuset cpu io memory pids\n"),
    Line::fixed("cgroup.events", "populated 1\nfrozen 0\n"),
    Line::kept("cgroup.freeze", "0\n"),
    Line::new("cgroup.kill", 0o200, Content::Setting(|_, _| Err(Error(EINVAL)), |_, _| Err(Error(EINVAL)))),
    Line::fixed("cgroup.max.depth", MAX).with(0o644),
    Line::fixed("cgroup.max.descendants", MAX).with(0o644),
    Line::kept("cgroup.pressure", "1\n"),
    Line::text("cgroup.procs", processes).with(0o644),
    Line::fixed("cgroup.stat", "nr_descendants 0\nnr_dying_descendants 0\n"),
    Line::fixed("cgroup.subtree_control", "").with(0o644),
    Line::text("cgroup.threads", threads).with(0o644),
    Line::fixed("cgroup.type", "domain\n").with(0o644),
    Line::kept("cpu.idle", "0\n"),
    Line::text("cpu.max", |about, text| {
        match limits(about).run_time {
            u64::MAX => text.add(b"max 100000\n"),
            run_time => put!(text, "{run_time} 100000\n"),
        }
        Ok(())
    })
    .with(0o644),
    Line::kept("cpu.max.burst", "0\n"),
    Line::fixed("cpu.pressure", NO_PRESSURE).with(0o644),
    Line::text("cpu.stat", run_time),
    Line::fixed("cpu.stat.local", "throttled_usec 0\n"),
    Line::kept("cpu.uclamp.max", MAX),
    Line::kept("cpu.uclamp.min", "0.00\n"),
    Line::text("cpu.weight", |about, text| add(limits(about).weight, text)).with(0o644),
    Line::text("cpu.weight.nice", |about, text| {
        put!(text, "{}\n", nice_for(limits(about).weight));
        Ok(())
    })
    .with(0o644),
    Line::text("cpuset.cpus", |about, text| match limits(about).processors {
        0 => text.put_str("\n"),
        processors => add_set(processors, text),
    })
    .with(0o644),
    Line::text("cpuset.cpus.effective", |about, text| add_set(limits(about).processors(), text)),
    Line::kept("cpuset.cpus.exclusive", "\n"),
    Line::fixed("cpuset.cpus.exclusive.effective", "\n"),
    Line::kept("cpuset.cpus.partition", "member\n"),
    Line::kept("cpuset.mems", "\n"),
    Line::fixed("cpuset.mems.effective", "0\n"),
    Line::fixed("io.max", "").with(0o644),
    Line::fixed("io.pressure", NO_PRESSURE).with(0o644),
    Line::kept("io.prio.class", "no-change\n"),
    Line::fixed("io.stat", ""),
    Line::kept("io.weight", "default 100\n"),
    Line::text("memory.current", |about, text| add(Used::now(about.container).total(), text)),
    Line::text("memory.events", memory_events),
    Line::text("memory.events.local", memory_events),
    Line::fixed("memory.high", MAX).with(0o644),
    Line::text("memory.low", |about, text| add(limits(about).memory_kept, text)).with(0o644),
    Line::text("memory.max", |about, text| add(limits(about).memory, text)).with(0o644),
    Line::fixed("memory.min", "0\n").with(0o644),
    Line::text("memory.numa_stat", |about, text| {
        Used::now(about.container).each(|name, bytes| {
            let is_whole = ["kernel", "slab"].contains(&name);
            if !is_whole && !NOT_PER_NODE.iter().any(|start| name.starts_with(start)) {
                put!(text, "{name} N0={bytes}\n");
            }
        });
        Ok(())
    }),
    Line::kept("memory.oom.group", "0\n"),
    Line::text("memory.peak", |about, text| add(Used::now(about.container).total(), text)),
    Line::fixed("memory.pressure", NO_PRESSURE).with(0o644),
    Line::new("memory.reclaim", 0o200, Content::Setting(|_, _| Err(Error(EINVAL)), |_, _| Ok(()))),
    Line::text("memory.stat", |about, text| {
        Used::now(about.container).each(|name, bytes| put!(text, "{name} {bytes}\n"));
        Ok(())
    }),
    Line::fixed("memory.swap.current", "0\n"),
    Line::fixed("memory.swap.events", "high 0\nmax 0\nfail 0\n"),
    Line::fixed("memory.swap.high", MAX).with(0o644),
    Line::text("memory.swap.max", |about, text| add(limits(about).swap, text)).with(0o644),
    Line::fixed("memory.swap.peak", "0\n"),
    Line::fixed("memory.zswap.current", "0\n"),
    Line::fixed("memory.zswap.max", MAX).with(0o644),
    Line::text("pids.current", |about, text| add(count_in(Some(about.container)).threads as u64, text)),
    Line::text("pids.events", |about, text| {
        put!(text, "max {}\n", limits(about).refused_threads);
        Ok(())
    }),
    Line::text("pids.max", |about, text| add(limits(about).threads, text)).with(0o644),
    Line::text("pids.peak", |about, text| add(count_in(Some(about.container)).threads as u64, text)),
];
const _: () = assert!(is_valid(LINES));

const MAX: &str = "max\n";
/// Lines of `memory.stat` that begin like this are not in `memory.numa_stat`.
const NOT_PER_NODE: [&str; 6] = ["percpu", "sock", "vmalloc", "zsw", "pg", "thp_"];

fn memory_events(about: &About, text: &mut Text) -> Result<()> {
    let l = limits(about);
    put!(text, "low 0\nhigh 0\nmax 0\noom {}\noom_kill {}\noom_group_kill 0\n", l.oom, l.oom_kill);
    Ok(())
}

fn describe(_about: &About, _line: &Line, _attributes: &mut Attributes) -> Result<()> {
    Ok(())
}

fn limits(about: &About) -> Limits {
    *about.container.limits.lock()
}

/// Adds a number, or `max` if there is no limit.
fn add(number: u64, text: &mut Text) -> Result<()> {
    match number {
        u64::MAX => text.add(MAX.as_bytes()),
        _ => put!(text, "{number}\n"),
    }
    Ok(())
}

/// Writes a set of processors as ranges, such as `0,2-3`.
fn add_set(set: u32, text: &mut Text) -> Result<()> {
    add_ranges(set, text);
    text.put_str("\n")
}

/// Every step of `nice` changes the weight by a quarter. This finds the step that is closest.
fn nice_for(weight: u64) -> i32 {
    let wanted = weight as f64;
    let mut best = (f64::MAX, 0);
    let mut weight = 8673.6; // What `nice -20` gives.
    for nice in -20..20 {
        let distance = if weight > wanted { weight - wanted } else { wanted - weight };
        if distance < best.0 {
            best = (distance, nice);
        }
        weight /= 1.25;
    }
    best.1
}

// --- Processes --------------------------------------------------------------------------

fn processes(about: &About, text: &mut Text) -> Result<()> {
    let mut from = 1;
    while let Some(pid) = next_process(about.container, from) {
        put!(text, "{pid}\n");
        from = pid + 1;
    }
    Ok(())
}

fn threads(about: &About, text: &mut Text) -> Result<()> {
    let mut from = 1;
    while let Some(pid) = next_process(about.container, from) {
        let mut thread = 1;
        while let Some(tid) = next_thread(about.container, pid, thread) {
            put!(text, "{tid}\n");
            thread = tid + 1;
        }
        from = pid + 1;
    }
    Ok(())
}

/// Nobody can tell apart what a program and the kernel did, so all of it is the program's.
fn run_time(about: &About, text: &mut Text) -> Result<()> {
    let microseconds = count_in(Some(about.container)).run_time / (clock::SECOND / 1_000_000);
    put!(text, "usage_usec {microseconds}\nuser_usec {microseconds}\nsystem_usec 0\n");
    text.put_str(
        "core_sched.force_idle_usec 0\nnr_periods 0\nnr_throttled 0\nthrottled_usec 0\nnr_bursts 0\nburst_usec 0\n",
    )
}

// --- Memory -----------------------------------------------------------------------------

/// The memory of a container, as in its `memory.current`.
pub fn memory_of(container: &Container) -> u64 {
    Used::now(container).total()
}

/// What cannot be given back: own anonymous memory plus shared memory and tmpfs/shm files.
/// Clean file pages stay in `memory.current` and `docker stats`, and never trigger an OOM kill.
pub fn unreclaimable_of(container: &Container) -> u64 {
    Used::now(container).unreclaimable()
}

/// What the container uses, in bytes.
struct Used {
    programs: MemoryOfAll,
    /// Files in `/dev/shm`, `--tmpfs` and so on.
    in_memory: u64,
    /// The container's memory limit (`u64::MAX` when unlimited).
    limit: u64,
}

impl Used {
    fn now(container: &Container) -> Self {
        let usage = |mount: &crate::mounts::Mount| match mount.instance.files.usage() {
            Ok(usage) if mount.instance.kind == Type::MEMORY && *mount.part == *b"/" => {
                (usage.blocks - usage.free_blocks) * usage.block_size as u64
            }
            _ => 0,
        };
        Self {
            programs: memory_in(Some(container)),
            in_memory: container.mounts.all().iter().map(|(mount, _)| usage(mount)).sum(),
            limit: container.limits.lock().memory(),
        }
    }

    fn files(&self) -> u64 {
        match self.limit {
            u64::MAX => self.programs.files,
            limit => self.programs.files.min(limit.saturating_sub(self.unreclaimable())),
        }
    }

    fn total(&self) -> u64 {
        self.unreclaimable() + self.files()
    }

    fn unreclaimable(&self) -> u64 {
        self.programs.own + self.shared()
    }

    /// Memory that processes share, and files in memory. Mapped `/dev/shm` pages exist in both
    /// `in_memory` and `memory_files`, so take the larger of the two instead of counting twice.
    fn shared(&self) -> u64 {
        self.programs.shared + self.in_memory.max(self.programs.memory_files)
    }

    /// The lines of `memory.stat`, as far as anything here can change them.
    fn each(&self, mut add: impl FnMut(&str, u64)) {
        let names = "anon file kernel kernel_stack pagetables sec_pagetables percpu sock vmalloc shmem \
                     zswap zswapped file_mapped file_dirty file_writeback swapcached anon_thp file_thp \
                     shmem_thp inactive_anon active_anon inactive_file active_file unevictable \
                     slab_reclaimable slab_unreclaimable slab workingset_refault_anon \
                     workingset_refault_file workingset_activate_anon workingset_activate_file \
                     workingset_restore_anon workingset_restore_file workingset_nodereclaim pgscan pgsteal \
                     pgscan_kswapd pgscan_direct pgscan_khugepaged pgsteal_kswapd pgsteal_direct \
                     pgsteal_khugepaged pgfault pgmajfault pgrefill pgactivate pgdeactivate pglazyfree \
                     pglazyfreed zswpin zswpout zswpwb thp_fault_alloc thp_collapse_alloc thp_swpout \
                     thp_swpout_fallback";
        let files = self.files();
        for name in names.split(' ') {
            add(
                name,
                match name {
                    "anon" | "active_anon" => self.programs.own,
                    "file" => files + self.shared(),
                    "file_mapped" => files + self.programs.shared + self.programs.memory_files,
                    "active_file" => files,
                    "shmem" | "inactive_anon" => self.shared(),
                    _ => 0,
                },
            );
        }
    }
}
