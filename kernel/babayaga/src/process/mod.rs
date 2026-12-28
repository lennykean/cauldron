//! Processes: what the kernel knows about each program that runs.
//!
//! - start.rs: new processes and threads
//! - exec.rs: program files, and a process that gets a new program
//! - end.rs: how threads and processes end
//! - wait.rs: what parents learn about their children
//! - family.rs: groups, sessions and their terminals
//! - events.rs: what happens to processes, for the live view
//! - look.rs: what others can learn about a process, for `/proc`
//! - requests.rs: what a thread does for other processes, such as reading its memory
//! - signal.rs: sending signals, and taking them without a handler
//! - trace.rs: debugging, where one process decides when the threads of another go on
//!
//! The process table has one lock. It protects what others than a thread itself may
//! change about it: which processes and threads there are, whose child a process is,
//! its signals, and whether it is stopped or has to end. It is only held for short
//! steps, never while files are opened or closed or programs are copied.

mod end;
mod events;
mod exec;
mod family;
mod fork_tree;
mod handle;
mod look;
mod memory;
mod requests;
mod signal;
mod start;
mod trace;
mod wait;

pub use end::*;
pub use events::{Batch, watch};
pub use exec::*;
pub use family::*;
pub use fork_tree::*;
pub use handle::*;
pub use look::*;
pub use memory::*;
pub use requests::*;
pub use signal::*;
pub use start::*;
pub use trace::*;
pub use wait::*;

use crate::abi::*;
use crate::aio::Contexts;
use crate::alarms::{self, Alarms};
use crate::container::{self, Container};
use crate::file_system::{Kind, Owner, Time};
use crate::files::{self, FileTable, InUse, OpenFile, OpenHow};
use crate::linux::seccomp::Filters;
use crate::names::{GROUP_MAY_RUN, SET_GROUP};
use crate::paths::{self, LastLink, Location};
use crate::program::Address;
use crate::settings::{ProcessSettings, ThreadSettings};
use crate::signals::Signals;
use crate::sync::{Field, Guard, Lock};
use crate::system_v::semaphores::Caller;
use crate::thread::{self, Thread, ThreadSet};
use crate::users::{self, User};
use crate::watchers::Watchers;
use crate::{Error, Result, devices};
use core::mem::ManuallyDrop;
use core::ops::Deref;
use core::sync::atomic::{AtomicUsize, Ordering::SeqCst};

pub const MAX_PROCESSES: usize = 512;

/// The processor that a program is for: `e_machine` in its file, or 0 for wasm.
pub const ARM64: u32 = 183;
pub const X86_64: u32 = 62;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum State {
    Free = 0,
    /// Being filled in by whoever starts it.
    Creating,
    Running,
    /// Its threads have to end. After the last one, its files are closed.
    Ending,
    /// Only the status is left, for the parent.
    Ended,
}

/// What happened to a process that its parent can still ask about.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum News {
    None = 0,
    /// It has to stop, but not all its threads rest yet. The parent cannot see this.
    Stopping,
    Stopped,
    Continued,
}

/// After `vfork`, a thread of the parent stands in for the child, until the child has
/// a program of its own or ends. This is what the thread goes back to.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Lender {
    /// Index + 1 of the process that the thread belongs to, or 0. It exists for at least
    /// as long, because the thread still counts there.
    pub process: u32,
    pub tid: i32,
    /// The signals that it had blocked.
    pub blocked: u64,
    pub settings: ThreadSettings,
}

impl Lender {
    pub const NONE: Self = Self { process: 0, tid: 0, blocked: 0, settings: ThreadSettings::EMPTY };
}

/// All zeros is an empty slot.
#[repr(C)]
pub struct Process {
    // Set while the process is created, and constant after that.
    /// On the monotonic clock.
    started: Field<Time>,
    /// The same as nanoseconds since 1970. Together with its number and its container, this
    /// says for the host which process it is.
    created: Field<Time>,
    pub pid: Field<i32>,
    /// The number of its container.
    pub container: Field<u32>,

    // Only used with the process table locked.
    pub state: Field<State>,
    /// Index + 1 of the parent, or 0 if the host has started it.
    pub parent: Field<u32>,
    /// Its parent has ended, and it was given to process 1, which does not have to know about
    /// it. See `Container::has_init`.
    pub is_left_to_init: Field<bool>,
    pub group: Field<i32>,
    pub session: Field<i32>,
    /// Its controlling terminal: the number + 1, or 0. The whole session shares it,
    /// but a process can also give it up for itself alone.
    terminal: Field<u32>,
    /// For the leader of a session whose terminal is gone: the process group that was
    /// in the foreground. It gets signals when the leader ends.
    old_foreground: Field<i32>,
    /// How many threads it has, from the moment that they are created until they have
    /// left the process. One that stands in for a child counts too.
    pub threads: Field<u32>,
    /// As returned by `wait`. Set when it begins to end.
    pub status: Field<i32>,
    /// The name of the thread that ended last. `ps` shows it until somebody has waited.
    last_name: Field<[u8; 16]>,
    /// What the first thread said when it ended. If all others end by themselves, this
    /// is the status.
    first_status: Field<i32>,
    /// The signal that has stopped it, or 0.
    pub stopped_by: Field<i32>,
    news: Field<News>,
    /// The slot of the thread that called `execve` and waits for all others to end.
    exec: Field<u32>,
    /// While it has no thread of its own after `vfork`: its parent debugs it from its next
    /// program on.
    wants_tracer: Field<bool>,
    /// Who debugs the first thread, if that has ended before the others: index + 1. Only if it is
    /// not the parent.
    tracer_of_first: Field<u32>,
    /// The threads that have ended which this process has debugged.
    ends: Field<*mut End>,
    lender: Field<Lender>,
    /// Goes back to the lender's thread as well.
    filters_of_lender: Filters,
    /// Has it called `execve`? After that, its parent cannot change its group.
    has_own_program: Field<bool>,
    /// How often it has called that, see `Contents`.
    programs: Field<u32>,
    /// The number of the run that began with this process, or 0. See runs.rs.
    pub run: Field<u32>,
    /// The next one in a list of processes to clean up after, see `Table`.
    next: Field<u32>,
    /// Those who wait for its end through a file, see `Handle`. Some may still wait for
    /// the process that had this place before: they look, and see that it is gone.
    watchers: Watchers,
    pub signals: Signals,
    /// Its timers that send signals.
    pub alarms: Alarms,
    /// How much memory it uses.
    count: Field<Count>,
    /// How long the threads have run that have ended.
    pub earlier_run_time: Field<Time>,
    /// How long the children have run that it has waited for.
    pub run_time_of_children: Field<Time>,

    // Only changed by a thread of the process while it is the only one, or by whoever
    // creates or ends the process.
    /// See `ARM64`.
    machine: Field<u32>,
    /// Where the program ends, or 0 for wasm. The host puts its emulator further up.
    program_end: Field<u32>,
    /// Index + 1 of the process whose memory it uses. That is its own, except while
    /// a thread of the parent stands in.
    pub memory: Field<u32>,
    /// The slot of the thread that copies this process's memory for `fork`, or 0. Until it is done, all
    /// others in this memory rest. Only used with the process table locked.
    copier: Field<u32>,

    // Used by all its threads, and by others that look at it.
    program: Lock<Option<&'static OpenFile>>,
    pub args: Lock<Args>,
    /// The current directory.
    directory: Lock<Option<&'static OpenFile>>,
    /// `/`, if `chroot` has changed it.
    root: Lock<Option<&'static OpenFile>>,
    /// Permissions that new files do not get.
    pub umask: Field<u32>,
    pub user: Lock<User>,
    pub settings: Lock<ProcessSettings>,
    pub files: FileTable,
    /// What `io_setup` has made.
    pub contexts: Contexts,
}

static PROCESSES: [Process; MAX_PROCESSES] = [const { Process::NEW }; MAX_PROCESSES];

/// How many slots of the table were ever in use. Nobody has to look at the others.
pub static USED: AtomicUsize = AtomicUsize::new(0);

/// Stands for the host when it creates files, and holds its ends of pipes. It is not in
/// the table, and may do everything.
pub static HOST: Process = Process::NEW;

// --- The table ---------------------------------------------------------------------

/// What the lock protects besides the processes themselves.
#[repr(C)]
pub struct Waiting {
    /// Threads that wait for news about a child.
    parents: ThreadSet,
}

static TABLE: Lock<Waiting> = Lock::new(Waiting { parents: ThreadSet::EMPTY });

/// The process table, locked. With it, the state of all containers.
///
/// Whoever ends the last thread of a process has to clean up after it, which is not
/// possible with the table locked. So this happens as soon as the lock is released.
pub struct Table {
    guard: ManuallyDrop<Guard<'static, Waiting>>,
    /// Index + 1 of the first process to clean up after, or 0. The others follow
    /// through `Process::next`.
    left: u32,
}

pub fn lock() -> Table {
    Table { guard: ManuallyDrop::new(TABLE.lock()), left: 0 }
}

impl Table {
    /// Has somebody clean up after a process that has no threads any more.
    fn finish_later(&mut self, process: &Process) {
        process.next.set(self.left);
        self.left = process.number();
    }

    /// Releases the lock until there is news about a child. It can also return for no reason.
    fn wait_for_children(mut self, thread: &'static Thread) -> Result<Table> {
        debug_assert!(self.left == 0);
        let seen = thread.wakeups();
        self.guard.parents.insert(thread);
        drop(self);
        if thread.sleep_or_park(seen, None) {
            return Err(Error(EINTR));
        }
        let mut table = lock();
        table.guard.parents.remove(thread);
        if thread.has_signal() { Err(Error(EINTR)) } else { Ok(table) }
    }

    /// Wakes those threads of a process that wait for news about a child.
    fn wake_parent(&mut self, parent: &Process) {
        let waiting = self.guard.parents;
        for thread in waiting.iter().filter(|thread| thread.process.get() == parent.number()) {
            self.guard.parents.remove(thread);
            thread.wake();
        }
    }
}

impl Drop for Table {
    #[inline(always)]
    fn drop(&mut self) {
        unsafe { ManuallyDrop::drop(&mut self.guard) };
        if self.left != 0 {
            end::finish_all(self.left);
        }
    }
}

pub fn is_locked() -> bool {
    TABLE.is_held()
}

/// The process with this index + 1.
#[inline(always)]
pub fn at(number: u32) -> &'static Process {
    &PROCESSES[(number - 1) as usize]
}

/// Who carries out the current call: the process of the current thread, or the host.
pub fn current() -> &'static Process {
    let number = thread::current().process.get();
    if number == 0 { &HOST } else { at(number) }
}

/// Every process that exists or is being created. With the table locked.
pub fn all() -> impl Iterator<Item = &'static Process> {
    PROCESSES[..USED.load(SeqCst)].iter().filter(|process| process.state.get() != State::Free)
}

/// The processes of a container that exist. With the table locked.
pub fn all_in(container: &Container) -> impl Iterator<Item = &'static Process> {
    all().filter(move |process| process.is_in(container) && process.state.get() != State::Creating)
}

/// Does the container have any processes, including those that have ended but were
/// not waited for?
pub fn any_in(container: &Container) -> bool {
    let _table = lock();
    all().any(|process| process.is_in(container))
}

/// Lets all threads of a container use the processors that it has now.
pub fn use_processors(container: &Container) {
    let _table = lock();
    let processors = container.limits.lock().processors();
    for thread in all_in(container).flat_map(|process| process.threads()) {
        thread.settings.lock().processors = processors;
    }
}

/// Finds a process by its number. 0 is the caller. With the table locked.
fn find(caller: &'static Process, pid: i32) -> Result<&'static Process> {
    if pid == 0 {
        return Ok(caller);
    }
    all_in(caller.container()).find(|process| process.pid.get() == pid).ok_or(Error(ESRCH))
}

/// Finds a process in the same container.
pub fn find_process(thread: &Thread, pid: i32) -> Option<&'static Process> {
    let _table = lock();
    all_in(thread.process().container()).find(|process| process.pid.get() == pid)
}

/// Calls `visit` with every thread of the container and its number, with the table
/// locked.
pub fn each_thread(
    container: &Container,
    mut visit: impl FnMut(&'static Process, i32, &'static Lock<ThreadSettings>),
) {
    let _table = lock();
    for process in all_in(container) {
        for thread in process.threads() {
            visit(process, thread.tid.get(), &thread.settings);
        }
    }
}

/// Looks at a process with the table locked. 0 is the caller, and any other number can be
/// that of any of its threads.
pub fn with_process<T>(
    caller: &'static Process,
    pid: i32,
    look: impl FnOnce(&'static Process) -> T,
) -> Result<T> {
    let _table = lock();
    let process = find(caller, pid).or_else(|error| {
        let mut threads = all_in(caller.container()).flat_map(Process::threads);
        threads.find(|thread| thread.tid.get() == pid).map(Thread::process).ok_or(error)
    })?;
    Ok(look(process))
}

/// Finds a thread of the same process.
pub fn find_thread(thread: &Thread, tid: i32) -> Option<&'static Thread> {
    let _table = lock();
    thread.process().threads().find(|other| other.tid.get() == tid)
}

impl Process {
    #[allow(clippy::declare_interior_mutable_const)] // Only used for the two statics above.
    const NEW: Self = Self {
        started: Field::new(0),
        created: Field::new(0),
        pid: Field::new(0),
        container: Field::new(0),
        state: Field::new(State::Free),
        parent: Field::new(0),
        group: Field::new(0),
        session: Field::new(0),
        terminal: Field::new(0),
        old_foreground: Field::new(0),
        threads: Field::new(0),
        status: Field::new(0),
        last_name: Field::new([0; 16]),
        first_status: Field::new(0),
        is_left_to_init: Field::new(false),
        stopped_by: Field::new(0),
        news: Field::new(News::None),
        exec: Field::new(0),
        wants_tracer: Field::new(false),
        tracer_of_first: Field::new(0),
        ends: Field::new(core::ptr::null_mut()),
        lender: Field::new(Lender::NONE),
        filters_of_lender: Filters::NONE,
        has_own_program: Field::new(false),
        programs: Field::new(0),
        run: Field::new(0),
        next: Field::new(0),
        watchers: Watchers::NEW,
        signals: Signals::NEW,
        alarms: Alarms::NEW,
        count: Field::new(Count::NONE),
        earlier_run_time: Field::new(0),
        run_time_of_children: Field::new(0),
        machine: Field::new(0),
        program_end: Field::new(0),
        memory: Field::new(0),
        copier: Field::new(0),
        program: Lock::new(None),
        args: Lock::new(Args::NONE),
        directory: Lock::new(None),
        root: Lock::new(None),
        umask: Field::new(0),
        user: Lock::new(users::NOBODY),
        settings: Lock::new(ProcessSettings::EMPTY),
        files: FileTable::EMPTY,
        contexts: Contexts::NEW,
    };

    pub fn number(&self) -> u32 {
        ((self as *const Self as usize - PROCESSES.as_ptr() as usize) / size_of::<Self>()) as u32 + 1
    }

    #[inline(always)]
    pub fn container(&self) -> &'static Container {
        container::at(self.container.get())
    }

    pub fn is_in(&self, container: &Container) -> bool {
        self.container.get() == container.number()
    }

    /// Process 1 of a container is special: everything ends with it.
    pub fn is_first(&self) -> bool {
        self.pid.get() == 1
    }

    /// Do signals only reach it if it has a handler?
    pub fn is_protected(&self) -> bool {
        self.is_first() && !self.container().has_init.get()
    }

    /// Did it start its session?
    pub fn is_leader(&self) -> bool {
        self.session.get() == self.pid.get()
    }

    pub fn machine(&self) -> u32 {
        self.machine.get()
    }

    pub fn program_end(&self) -> u32 {
        self.program_end.get()
    }

    /// Does it run in the emulator? If not, it is a wasm program.
    #[inline(always)]
    pub fn is_emulated(&self) -> bool {
        self.machine.get() != 0
    }

    /// Is it a program for x86-64? Some structures differ from those of arm64.
    pub fn is_x86(&self) -> bool {
        self.machine.get() == X86_64
    }

    /// A number for the memory that its threads run in. Two processes with the same
    /// one see the same addresses.
    #[inline(always)]
    pub fn memory(&self) -> u32 {
        self.memory.get()
    }

    // --- With the table locked

    /// The thread that copies the memory for `fork`, if there is one.
    pub fn copier(&self) -> Option<&'static Thread> {
        match at(self.memory()).copier.get() {
            0 => None,
            slot => Some(&thread::THREADS[slot as usize]),
        }
    }

    pub fn is_ending(&self) -> bool {
        self.state.get() == State::Ending
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped_by.get() != 0
    }

    /// Is this the child of a `vfork` that has no thread of its own yet? Its threads
    /// may ask without the lock, because only they change it.
    pub fn is_borrowing(&self) -> bool {
        self.lender.get().process != 0
    }

    /// The process whose thread stands in for this one.
    pub fn lender(&self) -> Option<&'static Process> {
        let number = self.lender.get().process;
        (number != 0).then(|| at(number))
    }

    /// The same, and then the one whose thread stands in for that, and so on: the child of
    /// a `vfork` can call `vfork` itself.
    fn lenders(&self) -> impl Iterator<Item = &'static Process> + use<> {
        core::iter::successors(self.lender(), |process| process.lender())
    }

    /// Its threads, without those that stand in for a child at the moment.
    pub fn threads(&self) -> impl Iterator<Item = &'static Thread> {
        let number = self.number();
        thread::all().filter(move |thread| thread.process.get() == number)
    }

    /// The number and the filters of each thread, also of those that stand in for a child at
    /// the moment.
    pub fn filters(&self) -> impl Iterator<Item = (i32, &'static Filters)> {
        let number = self.number();
        let lent = all().filter(move |child| child.lender.get().process == number);
        let lent = lent.map(|child| (child.lender.get().tid, &child.filters_of_lender));
        self.threads().map(|thread| (thread.tid.get(), &thread.filters)).chain(lent)
    }

    // --- Its files

    /// The program file. It cannot go away while the caller uses it. Every process that
    /// exists has one, until it has ended.
    pub fn program(&self) -> Option<InUse> {
        self.program.lock().map(|file| InUse::new(file.share()))
    }

    /// The current directory.
    pub fn directory(&self) -> InUse {
        let directory = self.directory.lock();
        // Every process that runs has one, and `HOST` never asks.
        InUse::new(unsafe { directory.unwrap_unchecked() }.share())
    }

    /// Takes over the caller's use of the directory.
    pub fn set_directory(&self, directory: &'static OpenFile) {
        replace(&self.directory, Some(directory));
    }

    /// `/`, for a path that begins at `start`. The host has none of its own: it uses
    /// that of the container that the path is about.
    pub fn root(&self, start: &Location) -> Location {
        self.own_root().unwrap_or_else(|| start.container_root())
    }

    /// The directory of the last `chroot`, or `/` of the container. That is also where paths
    /// lead that begin in a directory of another container. `None` for the host.
    pub fn own_root(&self) -> Option<Location> {
        if let Some(root) = *self.root.lock() {
            return Some(root.file.clone());
        }
        let container = self.container.get();
        if container == 0 { None } else { container::at(container).mounts.first() }
    }

    /// Takes over the caller's use of the directory.
    pub fn set_root(&self, root: &'static OpenFile) {
        replace(&self.root, Some(root));
    }

    /// Gives a new process the directories and the umask of its parent.
    pub fn inherit_places(&self, parent: &Process) {
        self.umask.set(parent.umask.get());
        self.set_directory(parent.directory().keep());
        let root = parent.root.lock().map(OpenFile::share);
        replace(&self.root, root);
    }

    /// Where a path begins: at an open directory, or at the current one. For an
    /// absolute path, it does not matter what `dirfd` is.
    pub fn start_of(&self, dirfd: i32, path: &[u8]) -> Result<Start> {
        let is_absolute = path.first() == Some(&b'/');
        let directory =
            if dirfd == AT_FDCWD || is_absolute { self.directory() } else { self.files.get_any(dirfd)? };
        directory.directory()?;
        Ok(Start(directory))
    }

    /// Opens a file, and returns its number.
    pub fn open(&self, dirfd: i32, path: &[u8], how: OpenHow) -> Result<i32> {
        self.files.check_room()?;
        // With this rule, `/` is the directory where the path begins.
        let has_own_root = how.rules & paths::rule::IN_ROOT != 0;
        let start = self.start_of(dirfd, if has_own_root { b"" } else { path })?;
        let file = files::open(self, &start, path, how)?;
        self.files.insert(file, how.flags & O_CLOEXEC != 0)
    }

    /// Nobody in the process uses its memory any more, so it does not share anything either.
    fn release_shared_memory(&self) {
        self.container().shared.release(self.memory(), self.pid.get());
    }

    /// Lets go of everything that a process holds on to.
    fn release_all(&self) {
        alarms::end_all(self, false);
        // The child of a `vfork` that ends without a program of its own only borrowed the
        // memory of its parent.
        if self.memory() == self.number() {
            self.release_shared_memory();
        }
        let caller = Caller { process: self.number(), pid: self.pid.get() };
        self.container().semaphores.release(caller);
        self.contexts.end();
        self.files.close_all();
        // An epoll set that another process has as well may still wait for its signals.
        self.signals.watchers.end();
        drop(self.args.replace(Args::NONE));
        replace(&self.program, None);
        replace(&self.directory, None);
        replace(&self.root, None);
    }

    // --- Permissions

    /// Who a new file in this directory belongs to. Some directories pass on
    /// their group, and new directories in them do the same.
    pub fn owner(&self, directory: &Location, mode: u32, is_directory: bool) -> Result<Owner> {
        let user = self.user.get();
        let above = directory.attributes(directory.node)?;
        let mut permissions = mode & 0o7777 & !self.umask.get();
        if above.permissions & SET_GROUP == 0 {
            return Ok(Owner { permissions, owner: user.fsuid, group: user.fsgid });
        }
        if is_directory {
            permissions |= SET_GROUP;
        } else if permissions & GROUP_MAY_RUN != 0 && !user.is_in_group(above.group) {
            permissions &= !SET_GROUP;
        }
        Ok(Owner { permissions, owner: user.fsuid, group: above.group })
    }

    /// Checks whether the process may read (R_OK), write (W_OK) or run (X_OK) a
    /// file. For a directory, X_OK means to use the files in it.
    pub fn may(&self, location: &Location, access: i32) -> Result<()> {
        let is_device = matches!(location.kind, Kind::CharDevice | Kind::BlockDevice);
        if access & X_OK == 0 && !is_device && self.can(users::DAC_OVERRIDE) {
            return Ok(());
        }
        let attributes = location.attributes(location.node)?;
        if !self.user.lock().allows(&attributes, access) {
            return Err(Error(EACCES));
        }
        if is_device && !devices::is_allowed(&attributes) { Err(Error(EPERM)) } else { Ok(()) }
    }

    pub fn may_search(&self, directory: &Location) -> Result<()> {
        if self.can(users::DAC_OVERRIDE) { Ok(()) } else { self.may(directory, X_OK) }
    }

    /// May the process add and remove names in a directory?
    pub fn may_change(&self, directory: &Location) -> Result<()> {
        if self.can(users::DAC_OVERRIDE) { Ok(()) } else { self.may(directory, W_OK | X_OK) }
    }

    /// Does it have one of the powers in [`users`]?
    #[inline(always)]
    pub fn can(&self, capability: u32) -> bool {
        self.user.lock().can(capability)
    }
}

/// Puts another file in a place, or none, and closes the one that was there.
fn replace(place: &Lock<Option<&'static OpenFile>>, new: Option<&'static OpenFile>) {
    // The lock is free again when the file is closed.
    let old = place.replace(new);
    if let Some(old) = old {
        old.release();
    }
}

/// The directory that a path begins in. It stays open for as long as this exists.
pub struct Start(InUse);

impl Deref for Start {
    type Target = Location;

    fn deref(&self) -> &Location {
        // `start_of` has checked it.
        self.0.directory().unwrap_or_else(|_| unreachable!())
    }
}

pub fn change_directory(process: &Process, path: &[u8]) -> Result<()> {
    let found = paths::walk(process, &*process.start_of(AT_FDCWD, path)?, path, LastLink::Follow)?;
    let directory = InUse::new(files::open_directory(found)?);
    process.may_search(&directory.file)?;
    process.set_directory(directory.keep());
    Ok(())
}

pub fn change_to_open_directory(process: &Process, fd: i32) -> Result<()> {
    let directory = process.files.get_any(fd)?;
    process.may_search(directory.directory()?)?;
    process.set_directory(directory.keep());
    Ok(())
}

/// Reads a path that has a length, as wosix passes them.
pub fn read_path(path: Address, len: u32, to: &mut [u8; PATH_MAX as usize]) -> Result<&[u8]> {
    if len >= PATH_MAX as u32 {
        return Err(Error(ENAMETOOLONG));
    }
    let to = &mut to[..len as usize];
    path.read_bytes(to)?;
    if to.contains(&0) { Err(Error(EINVAL)) } else { Ok(to) }
}

/// Numbers for tests: processes, threads that run, those that sleep in a call, and
/// those that rest.
pub fn count() -> [usize; 4] {
    use thread::Life;
    let _table = lock();
    let living = |life: Life| thread::all().filter(move |thread| thread.life() == life);
    [
        all().count(),
        living(Life::Running).count() + living(Life::Parked).count(),
        living(Life::Running).filter(|thread| thread.is_asleep()).count() + living(Life::Parked).count(),
        living(Life::Held).count(),
    ]
}
