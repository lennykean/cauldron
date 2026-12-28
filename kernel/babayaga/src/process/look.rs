//! What others can learn about a process, for `/proc` and for the host.
//!
//! A process can end at any time, and its place in the table can then belong to a program of
//! another container. So nobody keeps a pointer to a process that is not its own. A [`Look`]
//! has everything that is a number, all from the same moment. The rest is asked for one at
//! a time, and only counts if the process still exists after that.

use super::*;
use crate::clock;
use crate::settings::Limit;
use crate::users::SYS_PTRACE;
use alloc::vec::Vec;
use core::ptr;
use core::sync::atomic::AtomicU32;

/// Sets of signals, with bit 0 for signal 1.
#[derive(Clone, Copy, Default)]
pub struct SignalSets {
    /// For the thread, and for the whole process.
    pub pending: u64,
    pub shared: u64,
    pub blocked: u64,
    pub ignored: u64,
    pub caught: u64,
}

/// A process at one moment, and one of its threads.
pub struct Look {
    pub(super) process: &'static Process,
    pub pid: i32,
    /// The thread that this is about: usually the first one, with the same number.
    pub tid: i32,
    /// 0 for the first process, and for others that the host has started.
    pub parent: i32,
    pub group: i32,
    pub session: i32,
    /// The letter that `ps` shows: R runs, S waits, T is stopped, t is stopped by a debugger,
    /// Z has ended.
    pub state: u8,
    /// Who debugs the thread, or 0.
    pub tracer: i32,
    pub threads: u32,
    /// How it ended, as `wait` returns it.
    pub status: i32,
    pub terminal: Option<u32>,
    /// On the monotonic clock.
    pub started: Time,
    /// How long all of its threads have run, only this one, and the children that it has
    /// waited for.
    pub run_time: Time,
    pub thread_run_time: Time,
    pub run_time_of_children: Time,
    /// How often the thread was woken.
    pub switches: u32,
    /// The processor that it runs on, as far as programs know.
    pub processor: u32,
    pub user: User,
    pub umask: u32,
    pub signals: SignalSets,
    pub settings: ProcessSettings,
    pub thread: ThreadSettings,
    /// How many filters for calls it has.
    pub filters: u32,
    /// What is in its memory.
    pub contents: Contents,
}

/// Finds a process by its number, or by that of one of its threads. With the table locked.
fn find_any(container: &Container, id: i32) -> Option<(&'static Process, Option<&'static Thread>)> {
    if let Some(process) = all_in(container).find(|process| process.pid.get() == id) {
        // The first thread can end before the others do.
        return Some((process, process.threads().find(|thread| thread.tid.get() == id)));
    }
    let mut threads = all_in(container).flat_map(Process::threads);
    threads.find(|thread| thread.tid.get() == id).map(|thread| (thread.process(), Some(thread)))
}

/// The first process with this number or a higher one.
pub fn next_process(container: &Container, from: i32) -> Option<i32> {
    let _table = lock();
    all_in(container).map(|process| process.pid.get()).filter(|&pid| pid >= from).min()
}

/// The first thread of a process that has this number or a higher one. As on Linux, the first
/// thread is there for as long as the process.
pub fn next_thread(container: &Container, pid: i32, from: i32) -> Option<i32> {
    let _table = lock();
    let process = all_in(container).find(|process| process.pid.get() == pid)?;
    let numbers = process.threads().map(|thread| thread.tid.get()).chain([pid]);
    numbers.filter(|&tid| tid >= from).min()
}

/// The children of a process, in the order of their numbers.
pub fn children(container: &Container, pid: i32) -> Vec<i32> {
    let _table = lock();
    let Some((parent, _)) = find_any(container, pid) else { return Vec::new() };
    let children = all_in(container).filter(|child| child.parent.get() == parent.number());
    let mut children: Vec<_> = children.map(|child| child.pid.get()).collect();
    children.sort_unstable();
    children
}

// --- Totals -----------------------------------------------------------------------------

static STARTED: AtomicU32 = AtomicU32::new(0);

/// A process begins to exist. With the table locked.
pub(super) fn note_start(process: &Process) {
    process.started.set(clock::now());
    STARTED.fetch_add(1, SeqCst);
}

/// How many processes there ever were, in all containers.
pub fn started_so_far() -> u32 {
    STARTED.load(SeqCst)
}

#[derive(Default)]
pub struct Counts {
    pub processes: u32,
    pub threads: u32,
    /// Those that are not asleep.
    pub running: u32,
    /// How long all threads together have run, also those that have ended.
    pub run_time: Time,
}

/// The processes of one container, or of all.
fn each_in(container: Option<&Container>) -> impl Iterator<Item = &'static Process> {
    let is_wanted = move |process: &&Process| container.is_none_or(|container| process.is_in(container));
    all().filter(|process| process.state.get() != State::Creating).filter(is_wanted)
}

pub fn count_in(container: Option<&Container>) -> Counts {
    let _table = lock();
    let earlier = container.map_or(&clock::EARLIER_RUN_TIME, |container| &container.earlier_run_time);
    let mut counts = Counts { run_time: earlier.get(), ..Counts::default() };
    for process in each_in(container) {
        counts.processes += 1;
        // One that has ended still counts as a thread, until somebody has waited for it.
        counts.threads += process.threads.get().max(1);
        for thread in process.threads() {
            counts.running += is_running(process, thread) as u32;
            counts.run_time += clock::thread_time(thread);
        }
    }
    counts
}

/// As on Linux, a thread runs from the moment when somebody wakes it, even if it has not noticed
/// yet. So whoever continues a stopped process never sees it asleep before it has had its turn.
fn is_running(process: &Process, thread: &Thread) -> bool {
    !process.is_stopped() && !thread.is_asleep()
}

// --- One process ------------------------------------------------------------------------

impl Look {
    /// Looks at a process, or at one of its threads.
    pub fn at(container: &Container, id: i32) -> Option<Self> {
        let _table = lock();
        find_any(container, id).map(|(process, thread)| Self::of(process, thread, id))
    }

    /// With the table locked.
    pub(super) fn of(process: &'static Process, thread: Option<&'static Thread>, tid: i32) -> Self {
        let signals = &process.signals;
        let has_handler = |wanted: fn(u64) -> bool| {
            let handlers = (1..=64).map(|signal| signals.action(signal).map_or(0, |action| action.handler));
            handlers.enumerate().fold(0, |set, (index, handler)| set | (wanted(handler) as u64) << index)
        };
        // If this thread has ended, any other one has a name and so on that is good enough.
        let settings = match thread.or_else(|| process.threads().next()) {
            Some(thread) => thread.settings.get(),
            None => ThreadSettings { name: process.last_name.get(), ..ThreadSettings::NEW },
        };
        Self {
            process,
            pid: process.pid.get(),
            tid,
            parent: process.parent_pid(),
            group: process.group.get(),
            session: process.session.get(),
            tracer: thread.map_or(0, |thread| thread.trace.tracer_pid()),
            state: match thread {
                None => b'Z',
                Some(thread) if thread.trace.is_stopped() => b't',
                Some(thread) if process.is_stopped() && !thread.is_traced() => b'T',
                Some(thread) if is_running(process, thread) => b'R',
                _ => b'S',
            },
            threads: process.threads.get().max(1),
            status: process.status.get(),
            terminal: process.terminal.get().checked_sub(1),
            started: process.started.get(),
            run_time: clock::process_time(process),
            thread_run_time: thread.map_or(0, clock::thread_time),
            run_time_of_children: process.run_time_of_children.get(),
            switches: thread.map_or(0, Thread::wakeups),
            processor: thread.map_or(0, |thread| settings.processor(thread.index())),
            user: process.user.get(),
            umask: process.umask.get(),
            signals: SignalSets {
                pending: thread.map_or(0, |thread| thread.pending.set()),
                shared: signals.pending.set(),
                blocked: thread.map_or(0, Thread::blocked),
                ignored: has_handler(|handler| handler == SIG_IGN as u64),
                caught: has_handler(|handler| handler != SIG_IGN as u64 && handler != SIG_DFL as u64),
            },
            settings: process.settings.get(),
            thread: settings,
            filters: thread.map_or(0, |thread| thread.filters.count()),
            contents: Contents::of(process),
        }
    }

    pub fn name(&self) -> &[u8] {
        let name = &self.thread.name;
        &name[..name.iter().position(|&byte| byte == 0).unwrap_or(name.len())]
    }

    pub fn has_ended(&self) -> bool {
        self.state == b'Z'
    }

    /// Is this the process of the current thread? The host has none.
    pub fn is_current(&self) -> bool {
        self.process.number() == thread::current().process.get()
    }

    /// May the current process see what only the process itself and a debugger can see? As on
    /// Linux, that takes the same user and the same group, and no fewer capabilities. Docker does
    /// not give the administrator the right to see more.
    pub fn may_inspect(&self) -> bool {
        ptr::eq(thread::current(), thread::HOST)
            || self.may_be_seen_by(|user| (user.fsuid, user.fsgid, user.effective))
    }

    /// The same for a call that is made for this, like `ptrace`. There it counts who has started
    /// the caller, and not who that acts as.
    pub fn may_trace(&self) -> bool {
        self.may_be_seen_by(|user| (user.uid, user.gid, user.permitted))
    }

    fn may_be_seen_by(&self, identify: impl FnOnce(&User) -> (u32, u32, u64)) -> bool {
        if self.is_current() {
            return true;
        }
        let reader = thread::current().process().user.get();
        let (uid, gid, capabilities) = identify(&reader);
        let user = &self.user;
        let is_same = [user.uid, user.euid, user.suid] == [uid; 3]
            && [user.gid, user.egid, user.sgid] == [gid; 3]
            && user.permitted & !capabilities == 0;
        is_same && self.settings.is_dumpable || reader.can(SYS_PTRACE)
    }

    /// Passes on what somebody has just found out about the process, if it is still the same.
    fn if_exists<T>(&self, found: Result<T>) -> Result<T> {
        let is_same = {
            let _table = lock();
            let process = self.process;
            process.state.get() != State::Free
                && process.pid.get() == self.pid
                && process.started.get() == self.started
        };
        if is_same { found } else { Err(Error(ESRCH)) }
    }

    // --- Files

    pub fn file(&self, fd: i32) -> Result<InUse> {
        self.if_exists(self.process.files.get_any(fd))
    }

    /// The first number of an open file from this one on.
    pub fn next_file(&self, from: u32) -> Option<u32> {
        self.if_exists(Ok(self.process.files.next(from))).ok()?
    }

    pub fn count_files(&self) -> usize {
        let mut count = 0;
        let mut from = 0;
        while let Some(next) = self.next_file(from) {
            count += 1;
            from = next + 1;
        }
        count
    }

    /// How large its table of open files is.
    pub fn files_size(&self) -> usize {
        self.process.files.size()
    }

    pub fn closes_on_exec(&self, fd: i32) -> bool {
        self.process.files.closes_on_exec(fd) == Ok(true)
    }

    /// Fails for a process that has ended.
    pub fn program(&self) -> Result<InUse> {
        self.if_exists(self.process.program().ok_or(Error(ENOENT)))
    }

    pub fn directory(&self) -> Result<InUse> {
        let directory = self.process.directory.lock().map(|file| InUse::new(file.share()));
        self.if_exists(directory.ok_or(Error(ENOENT)))
    }

    /// Its `/`.
    pub fn root(&self) -> Result<Location> {
        if self.has_ended() {
            return Err(Error(ENOENT));
        }
        self.if_exists(self.process.own_root().ok_or(Error(ENOENT)))
    }

    // --- Settings

    pub fn limit(&self, number: usize) -> Limit {
        self.settings.limits[number]
    }

    /// The arguments and the environment, with a zero after each text.
    pub fn args(&self) -> Result<(Vec<u8>, Vec<u8>)> {
        let copy = {
            let mut args = self.process.args.lock();
            if self.is_current() {
                args.look_again();
            }
            (args.args().to_vec(), args.env().to_vec())
        };
        self.if_exists(Ok(copy))
    }

    /// Where they are in the memory of the program, and where they end.
    pub fn places_of_args(&self) -> Option<[u64; 3]> {
        self.process.args.lock().places()
    }

    /// Only for the current process.
    pub fn set_name(&self, name: &[u8]) -> Result<()> {
        let _table = lock();
        let thread = self.process.threads().find(|thread| thread.tid.get() == self.tid);
        thread.map(|thread| thread.settings.lock().set_name(name)).ok_or(Error(ESRCH))
    }

    pub fn set_victim_value(&self, value: i16) -> Result<()> {
        self.process.settings.lock().victim_value = value;
        self.if_exists(Ok(()))
    }
}

// --- For the host -----------------------------------------------------------------------

/// A process, as the host reads it. See docs/machine.md.
#[repr(C)]
pub struct Record {
    /// Nanoseconds since 1970. This never changes.
    created: Time,
    run_time: Time,
    /// In bytes.
    memory: u64,
    number: u32,
    container: u32,
    pid: i32,
    parent: i32,
    /// The number of the process whose memory it uses.
    memory_of: u32,
    machine: u32,
    /// The letter that `ps` shows.
    state: u32,
    threads: u32,
    uid: u32,
    /// The number of its terminal + 1, or 0.
    terminal: u32,
    /// Its arguments are on its stack, at `args_at`, where it can change them. They take
    /// `args_size` bytes, and `texts_size` with the environment and the name of the file. All
    /// of these are 0 if they are not there, or not yet.
    args_size: u32,
    texts_size: u32,
    name: [u8; 16],
    args_at: u32,
    reserved: u32,
}

/// The host counts on this size.
const _: () = assert!(size_of::<Record>() == 96);

impl Record {
    /// With the table locked.
    fn of(process: &'static Process) -> Self {
        let pid = process.pid.get();
        let first = process.threads().find(|thread| thread.tid.get() == pid);
        let look = Look::of(process, first, pid);
        let is_running = process.threads().any(|thread| is_running(process, thread));
        let has_stack = process.is_emulated() && process.threads().any(|thread| thread.cpu.get() != 0);
        let args = process.args.lock();
        let place = args.places().filter(|_| has_stack);
        let size = |texts: &[u8]| if place.is_some() { texts.len() as u32 } else { 0 };
        Self {
            created: process.created.get(),
            run_time: look.run_time,
            memory: 0,
            number: process.number(),
            container: process.container.get(),
            pid,
            parent: look.parent,
            memory_of: process.memory(),
            machine: process.machine(),
            state: match process.state.get() {
                State::Ended => b'Z',
                _ if process.is_stopped() || look.state == b't' => b'T',
                _ if is_running => b'R',
                _ => b'S',
            } as u32,
            threads: look.threads,
            uid: look.user.euid,
            terminal: process.terminal.get(),
            args_size: size(args.args()),
            texts_size: size(args.with_file()),
            name: look.thread.name,
            args_at: place.map_or(0, |[args, ..]| args as u32),
            reserved: 0,
        }
    }
}

/// Describes the processes of one container, or of all, at one moment. Returns how many
/// there are, which can be more than `limit`. If all of them fit, `news` gets what has
/// happened to processes until exactly this moment.
///
/// # Safety
/// There is room for `limit` records.
pub unsafe fn describe(
    container: Option<&Container>,
    to: *mut Record,
    limit: usize,
    news: Option<&mut Batch>,
) -> usize {
    let count = {
        let _table = lock();
        let mut count = 0;
        for record in each_in(container).map(Record::of) {
            if count < limit {
                unsafe { to.add(count).write(record) };
            }
            count += 1;
        }
        if let Some(news) = news.filter(|_| count <= limit) {
            news.take();
        }
        count
    };
    let records = unsafe { core::slice::from_raw_parts_mut(to, count.min(limit)) };
    for record in records {
        let look = Look::at(container::at(record.container), record.pid);
        record.memory = look.map_or(0, |look| look.memory().resident as u64);
    }
    count
}
