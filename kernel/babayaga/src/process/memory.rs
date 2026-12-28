//! How much memory processes use.
//!
//! Only the host can see the memory of all processes, so it counts what is in use there. That
//! takes a while, so it only does so when somebody wants to know. A program that reads such a
//! file in `/proc` or `/sys/fs/cgroup` asks for new numbers, and waits a moment for them.

use super::*;
use crate::clock;
use crate::host;
use crate::thread::HOST;
use crate::watchers::Watchers;
use alloc::vec::Vec;
use core::ptr;
use core::sync::atomic::{AtomicBool, AtomicU64};

/// How old numbers can be. `ps` and `top` read three files for each process. One that asks about itself
/// may have used more memory just now, so it always gets new ones.
const OLDEST: Time = clock::SECOND / 5;
/// The same for `getrusage`, which programs call often, and for other numbers.
const OLDEST_MOST: Time = clock::SECOND;
/// If the host is busy, the old numbers have to do.
const LONGEST_WAIT: Time = clock::SECOND / 10;

/// How much memory a process uses, in bytes. The host fills this in, see docs/machine.md.
#[derive(Clone, Copy, Default)]
#[repr(C)]
pub struct Memory {
    /// All that it has mapped.
    pub size: u32,
    /// What really takes up memory. How much of that is from files, and how much is shared
    /// with other processes.
    pub resident: u32,
    pub files: u32,
    pub shared: u32,
    /// Parts of what it has mapped.
    pub code: u32,
    pub libraries: u32,
    pub data: u32,
    pub stack: u32,
}

impl Memory {
    /// A guess for programs that nobody has counted yet: a small heap and stack, and half of
    /// the program file.
    fn for_program(program: &OpenFile) -> Self {
        const STACK: u32 = 132 << 10;
        const DATA: u32 = 256 << 10;
        let file = program.attributes().map_or(0, |attributes| attributes.size.min(1 << 30) as u32);
        let files = (file / 2).next_multiple_of(4096);
        let size = file + DATA + STACK;
        Self { size, resident: files + DATA, files, code: file, data: DATA, stack: STACK, ..Self::default() }
    }

    /// What nobody else has: neither other processes, nor files.
    pub fn own(&self) -> u32 {
        self.resident.saturating_sub(self.files + self.shared)
    }
}

/// Monotonic identifier for a process's address lineage (fresh on creation and `execve`).
static NEXT_LINEAGE: AtomicU64 = AtomicU64::new(1);

/// What is known about the memory of a process. Only used with the table locked.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct Count {
    /// When the host counted. 0 if it never has.
    at: Time,
    memory: Memory,
    /// The largest `size` and `resident` so far, as far as somebody has looked.
    largest: u32,
    most_resident: u32,
    /// Unique lineage ID of this address space (fresh on start and `execve`).
    lineage: u64,
    /// Lineage ID of the process this one was forked from, or 0 for a root / after `execve`.
    fork_parent: u64,
    /// Parent's `own` bytes at `fork`, or `u32::MAX` until measured at copy or first count.
    inherited: u32,
    has_forked: bool,
    is_wanted: bool,
}

impl Count {
    /// In its first second, a machine has no time before.
    fn is_older(&self, than: Time) -> bool {
        self.at == 0 || self.at < than
    }

    pub const NONE: Self = Self {
        at: 0,
        memory: Memory {
            size: 0,
            resident: 0,
            files: 0,
            shared: 0,
            code: 0,
            libraries: 0,
            data: 0,
            stack: 0,
        },
        largest: 0,
        most_resident: 0,
        lineage: 0,
        fork_parent: 0,
        inherited: 0,
        has_forked: false,
        is_wanted: false,
    };

    /// Fresh address lineage for a new process or after `execve`.
    pub fn fresh() -> Self {
        Self { lineage: NEXT_LINEAGE.fetch_add(1, SeqCst), ..Self::NONE }
    }

    pub fn lineage(&self) -> u64 {
        self.lineage
    }

    pub fn fork_parent(&self) -> u64 {
        self.fork_parent
    }

    pub fn set_has_forked(&mut self) {
        self.has_forked = true;
    }

    /// A child shares its parent's pages copy-on-write on Linux until `execve`.
    pub fn for_child(fork_parent: u64) -> Self {
        Self { lineage: NEXT_LINEAGE.fetch_add(1, SeqCst), fork_parent, inherited: u32::MAX, ..Self::NONE }
    }
}

/// Hears about every answer of the host.
static COUNTED: Watchers = Watchers::NEW;
/// Does the host answer at all? Otherwise, nobody waits for it.
static IS_ANSWERED: AtomicBool = AtomicBool::new(false);
/// Set when a process in a limited container grows its Wasm memory past the container's limit.
static GROWTH_CHECK: AtomicBool = AtomicBool::new(false);

/// Has the host count the memory of these processes, unless the numbers are younger than `oldest`.
fn refresh(oldest: Time, is_wanted: impl Fn(&Process) -> bool) {
    if ptr::eq(thread::current(), HOST) {
        return;
    }
    let now = clock::now();
    let is_old = |process: &&'static Process| {
        // A child of `vfork` is in the memory of its parent, and has none to count.
        process.state.get() == State::Running
            && process.memory() == process.number()
            && process.count.get().is_older(now - oldest)
            && is_wanted(process)
    };
    let is_any = {
        let _table = lock();
        let mark =
            |process: &'static Process| process.count.set(Count { is_wanted: true, ..process.count.get() });
        all().filter(is_old).map(mark).count() > 0
    };
    if !is_any {
        return;
    }
    host::ring(host::MEMORY);
    if IS_ANSWERED.load(SeqCst) {
        // This also ends when a signal comes in. The call is almost done then.
        let _ = COUNTED.wait(POLLIN, Some(now + LONGEST_WAIT), || {
            let _table = lock();
            Ok(all().find(is_old).is_none().then_some(()))
        });
    }
}

impl Process {
    /// The largest `size` and `resident` that anybody has seen.
    pub fn most_memory(&'static self) -> [u32; 2] {
        refresh(OLDEST_MOST, |process| ptr::eq(process, self));
        let _table = lock();
        let count = self.count.get();
        [count.largest, count.most_resident]
    }

    /// With the table locked.
    fn memory_now(&self) -> Option<Memory> {
        let count = self.count.get();
        if count.at == 0 && count.memory.size == 0 { None } else { Some(count.memory) }
    }

    /// Remembers this process as a dead fork ancestor if it has at least two forked children,
    /// or splices it out into its single child so `fork_ancestors` never grows on chains.
    /// Must be called with the process table locked.
    pub(super) fn archive_fork_ancestor(&self) {
        let mut count = self.count.get();
        if !count.has_forked {
            return;
        }
        count.has_forked = false;
        self.count.set(count);
        let container = self.container();
        let mut ancestors = container.fork_ancestors.lock();
        let mut live_child: Option<&'static Process> = None;
        let mut dead_child: Option<usize> = None;
        let mut children = 0usize;
        for other in all() {
            if other.state.get() == State::Running
                && other.is_in(container)
                && other.count.get().fork_parent == count.lineage
            {
                live_child = Some(other);
                children += 1;
                if children >= 2 {
                    break;
                }
            }
        }
        if children < 2 {
            for (i, other) in ancestors.iter().enumerate() {
                if other.parent == count.lineage {
                    dead_child = Some(i);
                    children += 1;
                    if children >= 2 {
                        break;
                    }
                }
            }
        }
        if children == 0 {
            return;
        }
        let inherited = inherited_u64(count.fork_parent, count.inherited);
        if children == 1 {
            let keep_parent = count.fork_parent != 0
                && (ancestors.iter().any(|ancestor| ancestor.id == count.fork_parent)
                    || all().any(|other| {
                        other.state.get() == State::Running
                            && other.is_in(container)
                            && other.count.get().lineage == count.fork_parent
                    }));
            if let Some(child) = live_child {
                let mut child_count = child.count.get();
                if keep_parent {
                    let child_inherited = inherited_u64(child_count.fork_parent, child_count.inherited);
                    child_count.fork_parent = count.fork_parent;
                    child_count.inherited = inherited_u32(inherited.min(child_inherited));
                } else {
                    child_count.fork_parent = 0;
                    child_count.inherited = 0;
                }
                child.count.set(child_count);
            } else if let Some(i) = dead_child {
                if keep_parent {
                    ancestors[i].parent = count.fork_parent;
                    ancestors[i].inherited = inherited.min(ancestors[i].inherited);
                } else {
                    ancestors[i].parent = 0;
                    ancestors[i].inherited = 0;
                }
            }
            return;
        }
        ancestors.push(ForkAncestor { id: count.lineage, parent: count.fork_parent, inherited });
    }

    /// Compresses ended fork ancestors of this container once a forked child leaves `Running`
    /// or calls `execve`, dropping ancestors with zero children and splicing out any with one.
    /// Must be called with the process table locked, after `self` has left `Running` or called `execve`.
    pub(super) fn prune_fork_ancestors(&self, old_fork_parent: u64) {
        if old_fork_parent == 0 {
            return;
        }
        let container = self.container();
        let mut ancestors = container.fork_ancestors.lock();
        if ancestors.is_empty() {
            return;
        }
        let mut live_procs: Vec<&'static Process> = Vec::new();
        let mut live_nodes: Vec<ForkNode> = Vec::new();
        for other in all() {
            if other.state.get() == State::Running && other.is_in(container) {
                let count = other.count.get();
                live_procs.push(other);
                live_nodes.push(ForkNode {
                    id: count.lineage,
                    parent: count.fork_parent,
                    inherited: inherited_u64(count.fork_parent, count.inherited),
                    own: 0,
                });
            }
        }
        compress_ancestors(&mut ancestors, &mut live_nodes);
        for (proc, node) in live_procs.into_iter().zip(live_nodes.into_iter()) {
            let mut count = proc.count.get();
            let new_inherited = if node.parent == 0 { 0 } else { inherited_u32(node.inherited) };
            if count.fork_parent != node.parent || count.inherited != new_inherited {
                count.fork_parent = node.parent;
                count.inherited = new_inherited;
                proc.count.set(count);
            }
        }
    }
}

fn inherited_u64(fork_parent: u64, inherited: u32) -> u64 {
    if fork_parent == 0 {
        0
    } else if inherited == u32::MAX {
        u64::MAX
    } else {
        inherited as u64
    }
}

fn inherited_u32(inherited: u64) -> u32 {
    if inherited >= u32::MAX as u64 { u32::MAX } else { inherited as u32 }
}

/// Records the parent's exact `own` bytes measured at the moment `fork` copied its memory.
pub fn note_fork_memory(process: &Process, own: u32) {
    let _table = lock();
    let mut count = process.count.get();
    if count.fork_parent != 0 {
        count.inherited = count.inherited.min(own);
        process.count.set(count);
    }
}

impl Look {
    pub fn memory(&self) -> Memory {
        let own = self.process;
        if self.has_ended() {
            return Memory::default();
        }
        if self.is_current() {
            refresh(0, |process| ptr::eq(process, own));
        } else {
            // Whoever asks about others, asks about all of them.
            let container = own.container();
            refresh(OLDEST, |process| process.is_in(container));
        }
        let known = {
            let _table = lock();
            own.memory_now()
        };
        known.or_else(|| self.program().ok().map(|program| Memory::for_program(&program))).unwrap_or_default()
    }

    pub fn most_memory(&self) -> [u32; 2] {
        self.process.most_memory()
    }
}

/// What the processes of a container use together, in bytes.
#[derive(Default)]
pub struct MemoryOfAll {
    /// What each of them has for itself (counting copy-on-write pages across `fork` once).
    pub own: u64,
    /// From disk-backed files. Processes of a container usually have the same ones, and on Linux
    /// they exist only once. So this is what the process has that uses most of them, plus mapped
    /// disk files in shared memory.
    pub files: u64,
    /// Anonymous shared memory (`MAP_SHARED`, SysV shm).
    pub shared: u64,
    /// Mapped pages of in-memory file systems (`tmpfs` / `/dev/shm`), reconciled with mount usage
    /// so mapped `/dev/shm` files are counted once.
    pub memory_files: u64,
}

/// For the processes of one container, or for all of them.
pub fn memory_in(container: Option<&Container>) -> MemoryOfAll {
    let is_wanted = |process: &Process| container.is_none_or(|container| process.is_in(container));
    refresh(OLDEST, is_wanted);
    let mut total = MemoryOfAll::default();
    let mut unknown = Vec::new();
    let mut nodes: Vec<ForkNode> = Vec::new();
    {
        let _table = lock();
        for process in all().filter(|process| {
            process.state.get() == State::Running
                && process.memory() == process.number()
                && is_wanted(process)
        }) {
            let count = process.count.get();
            let inherited = if count.fork_parent == 0 {
                0
            } else if count.inherited == u32::MAX {
                u64::MAX
            } else {
                count.inherited as u64
            };
            match process.memory_now() {
                Some(memory) => {
                    total.files = total.files.max(memory.files as u64);
                    nodes.push(ForkNode {
                        id: count.lineage,
                        parent: count.fork_parent,
                        inherited,
                        own: memory.own() as u64,
                    });
                }
                None if count.fork_parent != 0 => {
                    // Freshly forked child not counted yet: assume it still matches what it inherited.
                    let own = if inherited == u64::MAX { 0 } else { inherited };
                    nodes.push(ForkNode { id: count.lineage, parent: count.fork_parent, inherited, own });
                }
                None => {
                    if let Some(program) = process.program() {
                        unknown.push((program, count.lineage));
                    }
                }
            }
        }
        let live_end = nodes.len();
        match container {
            Some(container) => {
                let mut ancestors = container.fork_ancestors.lock();
                let live = nodes[..live_end].to_vec();
                take_live_ancestors(&mut ancestors, &live, &mut nodes);
            }
            None => {
                let live = nodes[..live_end].to_vec();
                for container in container::all() {
                    let mut ancestors = container.fork_ancestors.lock();
                    take_live_ancestors(&mut ancestors, &live, &mut nodes);
                }
            }
        }
    }
    for (program, lineage) in unknown {
        let memory = Memory::for_program(&program);
        total.files = total.files.max(memory.files as u64);
        nodes.push(ForkNode { id: lineage, parent: 0, inherited: 0, own: memory.own() as u64 });
    }
    total.own = fork_tree_own(&nodes);
    match container {
        Some(container) => {
            total.shared = container.shared.in_use();
            total.files += container.shared.files_in_use();
            total.memory_files = container.shared.memory_files_in_use();
        }
        None => {
            for container in container::all() {
                total.shared += container.shared.in_use();
                total.files += container.shared.files_in_use();
                total.memory_files += container.shared.memory_files_in_use();
            }
        }
    }
    total
}

// --- For the host -----------------------------------------------------------------------

/// The number of a process whose memory somebody wants to know, or 0. The host answers with
/// `counted`. Until it has called this once, nobody waits for its answers.
#[unsafe(export_name = "host.next_count")]
extern "C" fn next_count() -> u32 {
    IS_ANSWERED.store(true, SeqCst);
    let _table = lock();
    let Some(process) = all().find(|process| process.count.get().is_wanted) else { return 0 };
    process.count.set(Count { is_wanted: false, ..process.count.get() });
    process.number()
}

/// How much memory a process uses. The host can count without being asked.
#[unsafe(export_name = "host.counted")]
unsafe extern "C" fn counted(process: u32, memory: *const Memory) {
    let memory = unsafe { ptr::read_unaligned(memory) };
    {
        let _table = lock();
        let process = at(process);
        let count = process.count.get();
        let inherited = if count.fork_parent != 0 && count.inherited == u32::MAX {
            memory.own()
        } else {
            count.inherited
        };
        process.count.set(Count {
            at: clock::now(),
            memory,
            largest: count.largest.max(memory.size),
            most_resident: count.most_resident.max(memory.resident),
            inherited,
            is_wanted: false,
            ..count
        });
    }
    COUNTED.notify(POLLIN);
}

/// Fills in which parts of a container's shared memory belong to somebody, as pairs of start and
/// length in bytes. `kind`: 0 = anonymous shared / SysV shm, 1 = disk-backed `MAP_SHARED` files,
/// 2 = `tmpfs` / `/dev/shm` `MAP_SHARED` files.
#[unsafe(export_name = "host.shared_ranges")]
unsafe extern "C" fn shared_ranges(container: u32, to: *mut [u32; 2], limit: usize, kind: u32) -> i32 {
    use crate::shared_memory::RangeKind;
    let range_kind = match kind {
        0 => RangeKind::Anonymous,
        1 => RangeKind::DiskFile,
        2 => RangeKind::MemoryFile,
        _ => return -crate::abi::EINVAL,
    };
    let list = || {
        let mut count = 0;
        container::find(container)?.shared.each_range(range_kind, |start, length| {
            if count < limit {
                unsafe { to.add(count).write_unaligned([start, length]) };
            }
            count += 1;
        });
        Ok(count as i32)
    };
    crate::reply(list())
}

/// How many bytes of a container's shared memory really take up memory (anonymous, disk files,
/// and mapped `tmpfs`/`/dev/shm` files).
#[unsafe(export_name = "host.counted_shared")]
extern "C" fn counted_shared(container: u32, bytes: f64, files: f64, memory_files: f64) -> i32 {
    crate::reply(container::find(container).map(|container| {
        container.shared.set_in_use(bytes as u64, files as u64, memory_files as u64);
        0
    }))
}

/// Returns 1 if the container currently has a finite memory limit.
#[unsafe(export_name = "host.has_memory_limit")]
extern "C" fn has_memory_limit(container: u32) -> i32 {
    i32::from(container::find(container).is_ok_and(|c| c.limits.lock().memory() != u64::MAX))
}

/// Tells the host when a process grows its Wasm memory past the container's limit so the
/// limit check runs promptly even during a fast allocation burst.
#[unsafe(export_name = "host.note_memory_growth")]
extern "C" fn note_memory_growth(container: u32, bytes: f64) {
    let Ok(container) = container::find(container) else { return };
    let limit = container.limits.lock().memory();
    if limit != u64::MAX && (bytes as u64) > limit {
        GROWTH_CHECK.store(true, SeqCst);
        host::ring(host::MEMORY);
    }
}

/// Returns 1 if a process in a limited container grew past its limit since the last check.
#[unsafe(export_name = "host.take_growth_check")]
extern "C" fn take_growth_check() -> i32 {
    i32::from(GROWTH_CHECK.swap(false, SeqCst))
}

/// Checks a container's unreclaimable memory (`own + shared + tmpfs/shm`) against its memory limit.
/// Kills the process with the highest OOM score (honoring `oom_score_adj`, `-1000` = never) when
/// over the limit. Returns the counted unreclaimable bytes, or minus an error if the container is gone.
#[unsafe(export_name = "host.check_memory_limit")]
extern "C" fn check_memory_limit(container: u32) -> f64 {
    let Ok(container) = container::find(container) else {
        return -(crate::abi::EINVAL as f64);
    };
    let limit = container.limits.lock().memory();
    if limit == u64::MAX {
        return 0.0;
    }
    let used = crate::sys::groups::unreclaimable_of(container);
    if used <= limit {
        return used as f64;
    }
    let outcome = {
        let mut table = lock();
        // Wait while a victim in this container is already ending so we never kill twice or double-count oom_kill.
        if all().any(|process| process.is_in(container) && process.is_ending()) {
            return used as f64;
        }
        let victim = all()
            .filter(|process| process.state.get() == State::Running && process.is_in(container))
            .filter_map(|process| {
                let adj = process.settings.lock().victim_value;
                if adj <= -1000 {
                    return None;
                }
                let own = process.memory_now().map_or(0, |memory| memory.own() as u64);
                let base = (own.saturating_mul(1000) / limit.max(1)) as i64;
                let score = (base + adj as i64).max(1);
                Some(((score, own, process.pid.get()), process))
            })
            .max_by_key(|(rank, _)| *rank)
            .map(|(_, process)| process);
        match victim {
            Some(victim) => victim.begin_end(&mut table, crate::abi::SIGKILL).then_some(true),
            None => Some(false),
        }
    };
    if let Some(killed) = outcome {
        container.limits.lock().record_oom(killed);
    }
    used as f64
}
