//! What `/proc` says about the machine as a whole. All containers see the same, as in
//! Docker.
//!
//! The numbers have to fit together, because programs compare them: `top` divides the time
//! of a process by that of the processors, and `free` subtracts what is in use from all.
//! So each number comes from one place, and the rest is computed from that.

use super::*;
use crate::heap;
use crate::linux::system::{self, RELEASE, VERSION};
use crate::process::{self, MemoryOfAll, count_in};
use crate::settings::PROCESSORS;
use crate::sync::Lock;
use crate::thread::THREADS;
use core::str;
use core::sync::atomic::{AtomicI64, Ordering::SeqCst};

const PAGE: u64 = 4096;

// --- Processors -------------------------------------------------------------------------

/// `/proc/cpuinfo` has the processor that the program is for. It has to say the same as
/// `AT_HWCAP` for arm64, and as `cpuid` for x86-64. See cpu/crates.
pub fn processors(_about: &About, text: &mut Text) -> Result<()> {
    let is_x86 = is_for_x86();
    for number in 0..PROCESSORS {
        if is_x86 {
            put!(text, "processor\t: {number}\n");
            text.add(X86_PROCESSOR.0.as_bytes());
            put!(text, "core id\t\t: {number}\ncpu cores\t: {PROCESSORS}\n");
            put!(text, "apicid\t\t: {number}\ninitial apicid\t: {number}\n");
            text.add(X86_PROCESSOR.1.as_bytes());
        } else {
            put!(text, "processor\t: {number}\n");
            text.add(ARM_PROCESSOR.as_bytes());
        }
    }
    Ok(())
}

/// Is the program that asks for x86-64?
pub fn is_for_x86() -> bool {
    let thread = current();
    !ptr::eq(thread, HOST) && thread.process().is_x86()
}

/// Of a maker that no program has special code for.
const ARM_PROCESSOR: &str = "\
BogoMIPS\t: 48.00
Features\t: fp asimd crc32 atomics
CPU implementer\t: 0x00
CPU architecture: 8
CPU variant\t: 0x0
CPU part\t: 0x000
CPU revision\t: 0

";

/// What comes before and after the number of the core.
const X86_PROCESSOR: (&str, &str) = (
    "\
vendor_id\t: GenuineIntel
cpu family\t: 6
model\t\t: 26
model name\t: Cauldron x86-64-v2 CPU in WebAssembly
stepping\t: 5
cpu MHz\t\t: 1000.000
cache size\t: 8192 KB
physical id\t: 0
siblings\t: 4
",
    "\
fpu\t\t: yes
fpu_exception\t: yes
cpuid level\t: 11
wp\t\t: yes
flags\t\t: fpu tsc cx8 cmov clflush mmx fxsr sse sse2 syscall nx rdtscp lm constant_tsc nopl \
nonstop_tsc cpuid pni ssse3 cx16 sse4_1 sse4_2 popcnt lahf_lm erms fsrm
bugs\t\t:
bogomips\t: 2000.00
clflush size\t: 64
cache_alignment\t: 64
address sizes\t: 40 bits physical, 48 bits virtual
power management:

",
);
const _: () = assert!(PROCESSORS == 4, "the text says 4 siblings");

/// How long all processors together had nothing to do. There can be more threads running than
/// processors that programs know of, so this must not go back when that happens.
fn idle_time(up: Time, run_time: Time) -> Time {
    static LATEST: AtomicI64 = AtomicI64::new(0);
    let idle = up * PROCESSORS as Time - run_time;
    LATEST.fetch_max(idle, SeqCst).max(idle)
}

pub fn uptime(_about: &About, text: &mut Text) -> Result<()> {
    let up = clock::now();
    let idle = idle_time(up, count_in(None).run_time);
    let seconds = |time| (ticks(time) / 100, ticks(time) % 100);
    let ((up, up_rest), (idle, idle_rest)) = (seconds(up), seconds(idle));
    put!(text, "{up}.{up_rest:02} {idle}.{idle_rest:02}\n");
    Ok(())
}

/// All time that programs run counts as their own, also when they are in the kernel. The
/// browser does not say which processor ran them, so each has the same part.
pub fn statistics(_about: &About, text: &mut Text) -> Result<()> {
    let counts = count_in(None);
    let up = clock::now();
    let (run, idle) = (ticks(counts.run_time), ticks(idle_time(up, counts.run_time)));
    put!(text, "cpu  {run} 0 0 {idle} 0 0 0 0 0 0\n");
    let count = PROCESSORS as i64;
    for number in 0..count {
        let part = |all: i64| all / count + (number < all % count) as i64;
        put!(text, "cpu{number} {} 0 0 {} 0 0 0 0 0 0\n", part(run), part(idle));
    }
    let switches = THREADS.iter().fold(0u64, |sum, thread| sum + thread.wakeups() as u64);
    let started = date_of(0) / SECOND;
    put!(text, "intr 0\nctxt {switches}\nbtime {started}\nprocesses {}\n", process::started_so_far());
    put!(text, "procs_running {}\nprocs_blocked 0\n", counts.running);
    text.add(b"softirq 0 0 0 0 0 0 0 0 0 0 0\n");
    Ok(())
}

pub fn soft_interrupts(_about: &About, text: &mut Text) -> Result<()> {
    const NAMES: [&str; 10] =
        ["HI", "TIMER", "NET_TX", "NET_RX", "BLOCK", "IRQ_POLL", "TASKLET", "SCHED", "HRTIMER", "RCU"];
    text.add(b"                    ");
    (0..PROCESSORS).for_each(|number| put!(text, "CPU{number}       "));
    text.add(b"\n");
    for name in NAMES {
        put!(text, "{name:>12}:");
        (0..PROCESSORS).for_each(|_| put!(text, " {:>10}", 0));
        text.add(b"\n");
    }
    Ok(())
}

// --- Load -------------------------------------------------------------------------------

/// How many threads ran on average during the last 1, 5 and 15 minutes, in 1/2048.
#[derive(Clone, Copy)]
struct Load {
    averages: [u64; 3],
    /// When they were computed, and how long all threads had run by then.
    at: Time,
    run_time: Time,
}

static LOAD: Lock<Load> = Lock::new(Load { averages: [0; 3], at: clock::AT_START, run_time: 0 });

/// How often Linux counts the running threads. Here nothing happens every 5 seconds. Whoever
/// asks gets what the counting would have found, from the time that threads ran.
const STEP: Time = 5 * SECOND;

/// Counts now, if nobody has done that for some time. Called whenever a process starts, because
/// everything between two counts is taken as equally busy.
pub fn note_load() {
    if clock::now() - LOAD.lock().at >= STEP {
        load_averages();
    }
}

pub fn load_averages() -> [u64; 3] {
    /// What is left of an average after a step, in 1/2048.
    const DECAY: [u64; 3] = [1884, 2014, 2037];
    /// After so many steps, nothing is left of the old averages.
    const MOST_STEPS: Time = 2000;

    let run_time = count_in(None).run_time;
    let now = clock::now();
    let mut load = LOAD.lock();
    let passed = now - load.at;
    if passed >= STEP {
        let ran = (run_time - load.run_time).max(0) as u128;
        let running = ((ran << 11) / passed as u128) as u64;
        for (average, decay) in load.averages.iter_mut().zip(DECAY) {
            for _ in 0..(passed / STEP).min(MOST_STEPS) {
                *average = (*average * decay + running * (2048 - decay)).div_ceil(2048);
            }
        }
        (load.at, load.run_time) = (now, run_time);
    }
    load.averages
}

pub fn load(about: &About, text: &mut Text) -> Result<()> {
    for average in load_averages() {
        // Rounded as Linux does it.
        let average = average + 2048 / 200;
        put!(text, "{}.{:02} ", average >> 11, ((average & 2047) * 100) >> 11);
    }
    let counts = count_in(None);
    put!(text, "{}/{} {}\n", counts.running, counts.threads, about.container.last_pid.get());
    Ok(())
}

// --- Memory -----------------------------------------------------------------------------

/// Where the machine's memory is, in bytes.
pub struct Memory {
    pub total: u64,
    pub free: u64,
    /// What programs have for themselves.
    pub programs: u64,
    /// Files in memory and the page cache, with everything else in the kernel's memory. And
    /// what programs have from files.
    pub files: u64,
    /// What programs share with each other.
    pub shared: u64,
}

impl Memory {
    pub fn now() -> Self {
        let total = system::total_memory();
        let MemoryOfAll { own: programs, files, shared, memory_files } = process::memory_in(None);
        let shared = shared + memory_files;
        let files = files + heap::used() as u64;
        // The browser decides how much there really is, so programs always see some room.
        let free = total.saturating_sub(programs + files + shared).max(total / 16);
        Self { total, free, programs, files, shared }
    }
}

pub fn memory(_about: &About, text: &mut Text) -> Result<()> {
    let Memory { total, free, programs, files, shared } = Memory::now();
    let mapped = files / 8;
    let mut line = |name: &str, bytes: u64| put!(text, "{name:<15} {:>8} kB\n", bytes >> 10);
    line("MemTotal:", total);
    line("MemFree:", free);
    line("MemAvailable:", free + files);
    line("Buffers:", 0);
    line("Cached:", files + shared);
    line("SwapCached:", 0);
    line("Active:", programs + files / 2);
    line("Inactive:", files / 2 + shared);
    line("Active(anon):", programs);
    line("Inactive(anon):", shared);
    line("Active(file):", files / 2);
    line("Inactive(file):", files / 2);
    for name in
        ["Unevictable:", "Mlocked:", "SwapTotal:", "SwapFree:", "Zswap:", "Zswapped:", "Dirty:", "Writeback:"]
    {
        line(name, 0);
    }
    line("AnonPages:", programs);
    line("Mapped:", mapped);
    line("Shmem:", shared);
    for name in [
        "KReclaimable:",
        "Slab:",
        "SReclaimable:",
        "SUnreclaim:",
        "KernelStack:",
        "ShadowCallStack:",
        "PageTables:",
        "SecPageTables:",
        "NFS_Unstable:",
        "Bounce:",
        "WritebackTmp:",
    ] {
        line(name, 0);
    }
    line("CommitLimit:", total / 2);
    line("Committed_AS:", programs + shared);
    line("VmallocTotal:", 133_141_626_880 << 10);
    line("VmallocUsed:", 0);
    line("VmallocChunk:", 0);
    line("Percpu:", 0);
    text.add(b"HardwareCorrupted:     0 kB\nAnonHugePages:         0 kB\n");
    text.add(b"ShmemHugePages:        0 kB\nShmemPmdMapped:        0 kB\n");
    text.add(b"FileHugePages:         0 kB\nFilePmdMapped:         0 kB\n");
    text.add(b"HugePages_Total:       0\nHugePages_Free:        0\nHugePages_Rsvd:        0\n");
    text.add(b"HugePages_Surp:        0\nHugepagesize:       2048 kB\nHugetlb:               0 kB\n");
    Ok(())
}

/// The same for `/sys`, where all memory belongs to one node.
pub fn memory_of_node(_about: &About, text: &mut Text) -> Result<()> {
    let Memory { total, free, programs, files, shared } = Memory::now();
    let lines = [
        ("MemTotal:", total),
        ("MemFree:", free),
        ("MemUsed:", total - free),
        ("Active:", programs + files / 2),
        ("Inactive:", files / 2 + shared),
        ("FilePages:", files + shared),
        ("AnonPages:", programs),
        ("Shmem:", shared),
    ];
    lines.iter().for_each(|(name, bytes)| put!(text, "Node 0 {name:<15}{:>8} kB\n", bytes >> 10));
    text.put_str(
        "Node 0 HugePages_Total:     0\nNode 0 HugePages_Free:      0\nNode 0 HugePages_Surp:      0\n",
    )
}

pub fn memory_statistics(_about: &About, text: &mut Text) -> Result<()> {
    let Memory { free, programs, files, shared, .. } = Memory::now();
    let pages = [
        ("nr_free_pages", free),
        ("nr_zone_inactive_anon", shared),
        ("nr_zone_active_anon", programs),
        ("nr_zone_inactive_file", files / 2),
        ("nr_zone_active_file", files / 2),
        ("nr_inactive_anon", shared),
        ("nr_active_anon", programs),
        ("nr_inactive_file", files / 2),
        ("nr_active_file", files / 2),
        ("nr_anon_pages", programs),
        ("nr_mapped", files / 8),
        ("nr_file_pages", files + shared),
        ("nr_shmem", shared),
    ];
    pages.iter().for_each(|(name, bytes)| put!(text, "{name} {}\n", bytes / PAGE));
    const NEVER: [&str; 24] = [
        "nr_zone_unevictable",
        "nr_mlock",
        "nr_slab_reclaimable",
        "nr_slab_unreclaimable",
        "nr_dirty",
        "nr_writeback",
        "nr_kernel_stack",
        "nr_page_table_pages",
        "pgpgin",
        "pgpgout",
        "pswpin",
        "pswpout",
        "pgfree",
        "pgactivate",
        "pgdeactivate",
        "pgfault",
        "pgmajfault",
        "pgsteal_kswapd",
        "pgsteal_direct",
        "pgscan_kswapd",
        "pgscan_direct",
        "oom_kill",
        "thp_fault_alloc",
        "thp_collapse_alloc",
    ];
    NEVER.iter().for_each(|name| put!(text, "{name} 0\n"));
    Ok(())
}

/// The free memory, as if it was in blocks as large as possible.
pub fn free_blocks(_about: &About, text: &mut Text) -> Result<()> {
    text.add(b"Node 0, zone   Normal ");
    (0..10).for_each(|_| put!(text, "{:>6} ", 0));
    put!(text, "{:>6} \n", Memory::now().free / (PAGE << 10));
    Ok(())
}

pub fn zones(_about: &About, text: &mut Text) -> Result<()> {
    let Memory { total, free, .. } = Memory::now();
    put!(text, "Node 0, zone   Normal\n  pages free     {}\n", free / PAGE);
    put!(text, "        min      11264\n        low      14080\n        high     16896\n");
    put!(text, "        spanned  {0}\n        present  {0}\n        managed  {0}\n", total / PAGE);
    Ok(())
}

// --- Texts that never change ------------------------------------------------------------

pub fn version(_about: &About, text: &mut Text) -> Result<()> {
    let (release, version) = (str::from_utf8(RELEASE), str::from_utf8(VERSION));
    put!(text, "Linux version {} (cauldron@browser) (rustc) ", release.unwrap_or_default());
    put!(text, "{}\n", version.unwrap_or_default());
    Ok(())
}

/// None of them has a hierarchy of its own, which is how programs notice version 2 of the
/// control groups.
pub const CONTROLLERS: &str = "\
#subsys_name\thierarchy\tnum_cgroups\tenabled
cpuset\t0\t1\t1
cpu\t0\t1\t1
cpuacct\t0\t1\t1
blkio\t0\t1\t1
memory\t0\t1\t1
devices\t0\t1\t1
freezer\t0\t1\t1
net_cls\t0\t1\t1
perf_event\t0\t1\t1
net_prio\t0\t1\t1
hugetlb\t0\t1\t1
pids\t0\t1\t1
rdma\t0\t1\t1
misc\t0\t1\t1
";

pub const DEVICES: &str = "\
Character devices:
  1 mem
  5 /dev/tty
  5 /dev/console
  5 /dev/ptmx
 10 misc
128 ptm
136 pts
229 hvc

Block devices:
253 virtblk
259 blkext
";

pub const FILE_SYSTEMS: &str = "\
nodev\tsysfs
nodev\ttmpfs
nodev\tbdev
nodev\tproc
nodev\tcgroup
nodev\tcgroup2
nodev\tcpuset
nodev\tdevtmpfs
nodev\tsockfs
nodev\tpipefs
nodev\tramfs
nodev\tdevpts
\text4
nodev\tmqueue
nodev\toverlay
";

/// `ps` finds the names of terminals here.
pub const TERMINAL_DRIVERS: &str = "\
/dev/tty             /dev/tty        5       0 system:/dev/tty
/dev/console         /dev/console    5       1 system:console
/dev/ptmx            /dev/ptmx       5       2 system
hvc                  /dev/hvc      229 0-7 system
pty_slave            /dev/pts      136 0-1048575 pty:slave
pty_master           /dev/ptm      128 0-1048575 pty:master
";

pub const NO_PRESSURE: &str = "\
some avg10=0.00 avg60=0.00 avg300=0.00 total=0
full avg10=0.00 avg60=0.00 avg300=0.00 total=0
";

pub const NO_SLABS: &str = "slabinfo - version: 2.1
# name            <active_objs> <num_objs> <objsize> <objperslab> <pagesperslab> : tunables <limit> \
<batchcount> <sharedfactor> : slabdata <active_slabs> <num_slabs> <sharedavail>
";
pub const NO_QUEUES: &str = "       key      msqid perms      cbytes       qnum lspid lrpid   uid   gid  \
cuid  cgid      stime      rtime      ctime\n";
pub const NO_SEMAPHORES: &str =
    "       key      semid perms      nsems   uid   gid  cuid  cgid      otime      ctime\n";
pub const NO_SHARED_MEMORY: &str = "       key      shmid perms                  size  cpid  lpid nattch   \
uid   gid  cuid  cgid      atime      dtime      ctime                   rss                  swap\n";
