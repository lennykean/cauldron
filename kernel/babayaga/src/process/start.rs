//! New processes and threads.

use super::events::{note_exec, note_fork};
use super::*;
use crate::attention;
use crate::clock;
use crate::proc::machine;
use crate::settings::limit;
use crate::terminal;
use crate::thread::{Copied, Copy, Kind, Life};

/// The highest number of a process or thread. After it, the numbers begin again, but not with
/// the first ones. Large PCs have more, but some old programs count on this. `kernel/pid_max` in
/// sysctl.rs says the same.
pub const LAST_NUMBER: i32 = 32_767;
const FIRST_AGAIN: i32 = 300;

/// `spawn_options` as it was at first. A program may not know the later fields.
const FIRST_OPTIONS: u32 = 40;

/// The next number for a process or thread in this container. With the table locked.
fn next_number(container: &Container) -> i32 {
    let is_used = |number: i32| {
        let has = |process: &Process| {
            [process.pid.get(), process.group.get(), process.session.get(), process.lender.get().tid]
                .contains(&number)
        };
        all().any(|process| process.is_in(container) && has(process))
            || thread::all().any(|thread| thread.tid.get() == number && thread.process().is_in(container))
    };
    loop {
        let last = container.last_pid.get();
        let number = if last >= LAST_NUMBER { FIRST_AGAIN } else { last + 1 };
        container.last_pid.set(number);
        if !is_used(number) {
            return number;
        }
    }
}

/// A process that is being created. Nobody sees it before it runs. If something goes
/// wrong until then, dropping this makes it as if it had never been there.
pub struct Draft(&'static Process);

impl Deref for Draft {
    type Target = Process;

    fn deref(&self) -> &Process {
        self.0
    }
}

impl Drop for Draft {
    fn drop(&mut self) {
        self.release_all();
        let mut table = lock();
        let container = self.container();
        if self.is_first() {
            container.last_pid.set(0);
        }
        self.forget();
        table.check_container(container);
    }
}

/// Fails if a container already has as many threads as `docker run --pids-limit` allows. With the
/// table locked.
fn check_room(container: &Container) -> Result<()> {
    let count = all_in(container).map(|process| process.threads.get().max(1) as u64).sum();
    container.limits.lock().take_thread(count)
}

impl Draft {
    /// Takes a place in the table, and a number. It has a session of its own, and belongs
    /// to nobody.
    pub fn new(container: &'static Container) -> Result<Self> {
        machine::note_load();
        let _table = lock();
        match container.state.get() {
            // As on Linux, once process 1 is gone.
            container::State::Ending => return Err(Error(ENOMEM)),
            container::State::Ended => container.begin_again(),
            _ => {}
        }
        check_room(container)?;
        let index = PROCESSES.iter().position(|process| process.state.get() == State::Free);
        let index = index.ok_or(Error(EAGAIN))?;
        USED.fetch_max(index + 1, SeqCst);
        let process = &PROCESSES[index];
        look::note_start(process);
        let pid = next_number(container);
        process.pid.set(pid);
        process.container.set(container.number());
        process.parent.set(0);
        process.is_left_to_init.set(false);
        process.group.set(pid);
        process.session.set(pid);
        process.terminal.set(0);
        process.old_foreground.set(0);
        process.count.set(Count::fresh());
        process.earlier_run_time.set(0);
        process.run_time_of_children.set(0);
        process.threads.set(0);
        process.first_status.set(0);
        process.stopped_by.set(0);
        process.news.set(News::None);
        process.exec.set(0);
        process.wants_tracer.set(false);
        process.tracer_of_first.set(0);
        process.lender.set(Lender::NONE);
        process.has_own_program.set(false);
        process.run.set(0);
        process.next.set(0);
        process.signals.reset();
        process.machine.set(0);
        process.memory.set(process.number());
        process.copier.set(0);
        process.umask.set(0o022);
        process.user.set(users::ADMINISTRATOR);
        process.settings.set(ProcessSettings::NEW);
        process.files.set_limit(ProcessSettings::NEW.limits[limit::FILES].soft);
        process.state.set(State::Creating);
        Ok(Self(process))
    }

    /// Takes over what every child gets from its parent.
    fn inherit(&self, parent: &Process) -> Result<()> {
        {
            let _table = lock();
            self.parent.set(parent.number());
            self.group.set(parent.group.get());
            self.session.set(parent.session.get());
            self.terminal.set(parent.terminal.get());
            self.signals.copy_from(&parent.signals);
        }
        self.user.set(parent.user.get());
        self.settings.set(parent.settings.get().for_child());
        self.inherit_places(parent);
        parent.files.copy_to(&self.files)
    }

    /// Takes over the program too, for a child that goes on where its parent is.
    fn copy_program(&self, parent: &Process) -> Result<()> {
        self.machine.set(parent.machine.get());
        {
            let _table = lock();
            let mut parent_count = parent.count.get();
            parent_count.set_has_forked();
            parent.count.set(parent_count);
            self.count.set(Count::for_child(parent_count.lineage()));
        }
        let args = parent.args.lock().copy()?;
        drop(self.args.replace(args));
        replace(&self.program, parent.program().map(InUse::keep));
        Ok(())
    }

    /// Process 1 can have ended since the host asked for this one. With the table locked.
    fn check_container(&self) -> Result<()> {
        let is_running = self.container().state.get() == container::State::Running;
        if self.is_first() || is_running { Ok(()) } else { Err(Error(ENOMEM)) }
    }

    /// From here on, the process exists, and nothing takes it back. With the table locked.
    fn commit(self) -> &'static Process {
        let process = ManuallyDrop::new(self).0;
        if process.is_first() {
            process.container().first.set(process.number());
            process.container().state.set(container::State::Running);
        }
        process.threads.set(1);
        process.created.set(clock::date());
        process.state.set(State::Running);
        note_fork(process);
        process
    }

    /// The process has existed, but there was nothing to run. For everybody else, it is one that
    /// has ended.
    pub fn end_at_once(self, status: i32) -> Result<()> {
        let mut table = lock();
        self.check_container()?;
        let process = self.commit();
        process.first_status.set(status);
        table.count_out(process);
        Ok(())
    }

    /// Lets the process run, with one thread that starts with these settings. Returns its
    /// number.
    pub fn start(self, program: Program, settings: &ThreadSettings, blocked: u64) -> Result<i32> {
        let settings = self.set_program(program, settings);
        let _table = lock();
        self.check_container()?;
        let thread = thread::find_free()?;
        let process = self.commit();
        note_exec(process, &settings);
        thread.settings.set(settings);
        thread.begin(process, process.pid.get(), Kind::Program, blocked);
        Ok(process.pid.get())
    }
}

// --- fork, vfork and threads ----------------------------------------------------------------

/// A thread that has a signal comes back for the rest later, as on Linux. Otherwise, a
/// signal for the whole group, such as from Ctrl-C, could miss the new process or thread.
/// With the table locked.
fn check_may_begin(thread: &Thread) -> Result<()> {
    if attention::has_reason(thread) { Err(Error(EINTR)) } else { check_limit(thread.process()) }
}

/// How many processes and threads a user may have. This does not count for administrators,
/// and Docker sets no limit.
fn check_limit(process: &Process) -> Result<()> {
    let limit = process.settings.lock().limits[limit::PROCESSES].soft;
    if limit >= thread::MAX_THREADS as u64 {
        return Ok(());
    }
    let user = process.user.get();
    if user.uid == 0 || user.can(users::SYS_RESOURCE) || user.can(users::SYS_ADMIN) {
        return Ok(());
    }
    let is_own = |other: &&Process| other.is_in(process.container()) && other.user.lock().uid == user.uid;
    let count: u32 = all().filter(is_own).map(|process| process.threads.get()).sum();
    if count as u64 >= limit { Err(Error(EAGAIN)) } else { Ok(()) }
}

/// Lets all other threads that use the memory of the current one rest, so that `fork` can copy it
/// as it is at one moment. Otherwise a child could have what a thread has written last, but not
/// what it has written before that. They go on after `let_others_go`.
///
/// The emulator calls this before it takes its locks: a thread only rests when it has none.
pub fn hold_others(thread: &'static Thread) -> Result<()> {
    {
        let _table = lock();
        // If another thread copies the memory already, this one rests as well, and asks again.
        if attention::has_reason(thread) {
            return Err(Error(EINTR));
        }
        at(thread.process().memory()).copier.set(thread.index() as u32);
        for other in others_in_memory(thread).filter(|other| other.life() == Life::Running) {
            other.raise();
        }
    }
    loop {
        let seen = thread.wakeups();
        let is_interrupted = {
            let _table = lock();
            if others_in_memory(thread).all(attention::leaves_memory_alone) {
                return Ok(());
            }
            attention::has_reason(thread)
        };
        if is_interrupted {
            let_others_go(thread);
            return Err(Error(EINTR));
        }
        // Whoever comes to rest or ends wakes this one, see `tell_copier`.
        thread.sleep_through(seen, None);
    }
}

/// The end of what `hold_others` has begun.
pub fn let_others_go(thread: &'static Thread) {
    let _table = lock();
    let memory = at(thread.process().memory());
    if memory.copier.get() == thread.index() as u32 {
        memory.copier.set(0);
        attention::go_on_after_copy(others_in_memory(thread));
    }
}

/// With the process table locked. A thread that stands in for the child of a `vfork` is one of them.
fn others_in_memory(thread: &'static Thread) -> impl Iterator<Item = &'static Thread> {
    let memory = thread.process().memory();
    thread::all().filter(move |other| {
        other.life() != Life::Free
            && other.process.get() != 0
            && other.process().memory() == memory
            && !core::ptr::eq(*other, thread)
    })
}

/// Copies the current process, and returns the number of the child. That begins with a
/// copy of some ranges of the memory, which are in a list at `ranges`. What `cpu` means
/// is up to the program: it is how the child goes on.
///
/// The worker of the child makes the copy. This waits until it has, because until then
/// the memory has to stay as it is.
pub fn fork(thread: &'static Thread, cpu: Address, ranges: Address, count: u32) -> Result<i32> {
    let is_vfork = thread.ends_vfork();
    check_ranges(ranges, count)?;
    let parent = thread.process();
    let child = Draft::new(parent.container())?;
    child.inherit(parent)?;
    child.copy_program(parent)?;
    child.container().shared.inherit(parent.memory(), child.memory(), parent.pid.get())?;
    let copy = Copy { waiting: thread.index() as u32, memory: parent.memory(), ranges: ranges.0, count };
    let pid = child.start_copy(thread, cpu, copy, is_vfork)?;
    wait_for_copy(thread).map(|()| pid)
}

/// The worker reads the list, but can only say that the child is broken. The program can
/// still change the list until then, so there is no use in looking at what it says.
fn check_ranges(ranges: Address, count: u32) -> Result<()> {
    const RANGE: u32 = 8;
    // One for every page of the largest memory. The worker makes a copy of the list.
    const MOST: u32 = 1 << 20;
    if !ranges.0.is_multiple_of(4) || count > MOST {
        return Err(Error(EINVAL));
    }
    if count != 0 {
        ranges.read::<u8>()?;
        Address(ranges.0.checked_add(count * RANGE - 1).ok_or(Error(EFAULT))?).read::<u8>()?;
    }
    Ok(())
}

impl Draft {
    /// Lets the process run in a copy of its parent's memory.
    fn start_copy(self, parent: &'static Thread, cpu: Address, copy: Copy, is_vfork: bool) -> Result<i32> {
        let settings = parent.settings.get().for_child();
        let _table = lock();
        check_may_begin(parent)?;
        let thread = thread::find_free()?;
        let process = self.commit();
        parent.copied.set(Copied::NotYet);
        thread.settings.set(settings);
        thread.begin(process, process.pid.get(), Kind::Fork, parent.blocked());
        thread.cpu.set(cpu.0);
        thread.copy.set(copy);
        parent.trace_new(thread, if is_vfork { VFORK } else { FORK });
        if is_vfork {
            parent.wait_for_child(process);
        }
        Ok(process.pid.get())
    }
}

/// Nothing interrupts this, because it only takes as long as the copy. If that is too long for
/// somebody who ends the process, see `stop_overdue`.
fn wait_for_copy(thread: &'static Thread) -> Result<()> {
    loop {
        let seen = thread.wakeups();
        let copied = {
            let _table = lock();
            thread.copied.get()
        };
        match copied {
            Copied::NotYet => thread.sleep_through(seen, None),
            Copied::Done => return Ok(()),
            Copied::Failed => return Err(Error(EAGAIN)),
            Copied::NoMemory => return Err(Error(ENOMEM)),
        }
    }
}

/// The worker of a child has made the copy, or found no room for it.
#[inline(never)] // The caller may not have a stack yet.
pub fn note_copied(child: &Thread, is_complete: bool) {
    let mut table = lock();
    if is_complete {
        table.end_copy(child, Copied::Done);
    } else {
        table.end_copy(child, Copied::NoMemory);
        child.process().parent.set(0);
    }
}

/// Lets the current thread go on as a new process, in the same memory. It is the parent's
/// again as soon as the child has a program of its own, or ends.
pub fn vfork(thread: &'static Thread) -> Result<()> {
    thread.begin_vfork()?;
    let parent = thread.process();
    let child = Draft::new(parent.container())?;
    child.inherit(parent)?;
    child.copy_program(parent)?;
    let settings = thread.settings.get();
    let _table = lock();
    check_may_begin(thread)?;
    let child = child.commit();
    child.memory.set(parent.memory());
    child.lender.set(Lender {
        process: parent.number(),
        tid: thread.tid.get(),
        blocked: thread.blocked(),
        settings,
    });
    child.filters_of_lender.copy_from(&thread.filters);
    thread.move_to(child, child.pid.get());
    thread.settings.set(settings.for_child());
    Ok(())
}

/// Starts another thread of the current process, in the same memory. Its number is also at
/// `tid_address` before it runs, if that is not null.
pub fn start_thread(thread: &'static Thread, cpu: Address, tid_address: Address) -> Result<i32> {
    let process = thread.process();
    let settings = thread.settings.get().for_child();
    let _table = lock();
    check_may_begin(thread)?;
    if process.is_borrowing() {
        // This thread belongs to the parent, so the child has none that could stay.
        return Err(Error(EAGAIN));
    }
    check_room(process.container())?;
    let new = thread::find_free()?;
    let tid = next_number(process.container());
    tid_address.write_optional(&tid)?;
    process.threads.set(process.threads.get() + 1);
    new.settings.set(settings);
    new.begin(process, tid, Kind::Thread, thread.blocked());
    new.cpu.set(cpu.0);
    thread.trace_new(new, CLONE);
    Ok(tid)
}

// --- spawn ------------------------------------------------------------------------------

/// Starts a child of the current process with a program of its own, for wosix.
pub fn spawn(thread: &'static Thread, options: Address, size: u32) -> Result<i32> {
    let options = read_options(options, size)?;
    let known = SPAWN_SETPGROUP | SPAWN_SETSIGDEF | SPAWN_SETSIGMASK | SPAWN_SETSID;
    if options.flags & !known != 0 {
        return Err(Error(EINVAL));
    }
    let parent = thread.process();
    let child = Draft::new(parent.container())?;
    child.inherit(parent)?;
    {
        let _table = lock();
        choose_group(&child, &options)?;
        child.signals.forget_handlers();
        if options.flags & SPAWN_SETSIGDEF != 0 {
            child.signals.stop_ignoring(options.default_signals);
        }
    }
    let foreground = carry_out(&child, &options)?;
    let program = open_program(&child, &options)?;
    if let Some(file) = foreground {
        terminal::of(&file)?.0.start_in_foreground(child.group.get());
    }
    let sets_blocked = options.flags & SPAWN_SETSIGMASK != 0;
    let blocked = if sets_blocked { options.blocked_signals } else { thread.blocked() };
    child.start(program, &thread.settings.get().for_child(), blocked)
}

/// Replaces the program of the current process, for wosix. Only returns if that fails.
pub fn exec_with_options(thread: &'static Thread, options: Address, size: u32) -> Result<i64> {
    let options = read_options(options, size)?;
    if options.flags != 0 || options.actions_count != 0 {
        return Err(Error(EINVAL));
    }
    exec(thread, open_program(thread.process(), &options)?)
}

fn open_program(who: &Process, options: &SpawnOptions) -> Result<Program> {
    let mut path = [0; PATH_MAX as usize];
    let path = read_path(options.path.ptr, options.path.len, &mut path)?;
    let args = Texts::from_pairs(options.args, options.args_count)?;
    let env = Texts::from_pairs(options.env, options.env_count)?;
    Program::open(who, path, &args, &env)
}

/// Puts a new process in its group and session, with the process table locked.
fn choose_group(process: &Process, options: &SpawnOptions) -> Result<()> {
    let pid = process.pid.get();
    if options.flags & SPAWN_SETSID != 0 {
        process.session.set(pid);
        process.group.set(pid);
        process.terminal.set(0);
    } else if options.flags & SPAWN_SETPGROUP != 0 {
        let group = if options.group == 0 { pid } else { options.group };
        if group != pid && !group_exists(process.container(), group, process.session.get()) {
            return Err(Error(EPERM));
        }
        process.group.set(group);
    }
    Ok(())
}

/// Does what the new process has to do before its program starts. Returns the terminal
/// that it is to be in the foreground of, if there is one.
fn carry_out(process: &Process, options: &SpawnOptions) -> Result<Option<InUse>> {
    let mut path = [0; PATH_MAX as usize];
    let mut foreground = None;
    for index in 0..options.actions_count {
        let action: SpawnAction = options.actions.add(index * size_of::<SpawnAction>() as u32).read()?;
        let files = &process.files;
        match action.kind {
            SPAWN_CLOSE => files.close(action.fd)?,
            // With the same number twice, the file just stays open in the program.
            SPAWN_DUP => files.duplicate(action.source, action.fd, false)?,
            SPAWN_OPEN => {
                let name = read_path(action.path.ptr, action.path.len, &mut path)?;
                let how = OpenHow { flags: action.flags, mode: action.mode, rules: 0 };
                let fd = process.open(AT_FDCWD, name, how)?;
                if fd != action.fd {
                    files.duplicate(fd, action.fd, action.flags & O_CLOEXEC != 0)?;
                    files.close(fd)?;
                }
            }
            SPAWN_CHDIR => {
                let name = read_path(action.path.ptr, action.path.len, &mut path)?;
                change_directory(process, name)?;
            }
            SPAWN_FCHDIR => change_to_open_directory(process, action.fd)?,
            SPAWN_FOREGROUND => {
                let file = files.get(action.fd)?;
                let (terminal, _) = terminal::of(&file)?;
                if process.terminal.get() != terminal.number + 1 {
                    return Err(Error(ENOTTY));
                }
                foreground = Some(file);
            }
            _ => return Err(Error(EINVAL)),
        }
    }
    Ok(foreground)
}

/// The program may know an earlier or a later version of the structure. What it
/// does not know counts as zero. What we do not know has to be zero.
fn read_options(from: Address, size: u32) -> Result<SpawnOptions> {
    const KNOWN: u32 = size_of::<SpawnOptions>() as u32;
    if !(FIRST_OPTIONS..=4096).contains(&size) {
        return Err(Error(EINVAL));
    }
    for extra in KNOWN..size {
        if from.add(extra).read::<u8>()? != 0 {
            return Err(Error(EINVAL));
        }
    }
    let mut options = core::mem::MaybeUninit::<SpawnOptions>::zeroed();
    unsafe {
        from.read_to(options.as_mut_ptr().cast(), size.min(KNOWN))?;
        Ok(options.assume_init())
    }
}

// --- Workers ------------------------------------------------------------------------------

/// A thread that needs a worker, with a new pass for it.
pub fn next_to_start() -> Option<(&'static Thread, u32)> {
    let mut table = lock();
    for thread in thread::all().filter(|thread| thread.life() == Life::Waiting) {
        let must_end = attention::must_end(thread, thread.process());
        if must_end && !thread.has_to_begin() {
            table.tell_to_end(thread);
        } else if must_end || attention::may_start(thread) {
            thread.set_life(Life::Starting);
            // Its worker prepares everything for it from now on, such as a copy of the memory.
            thread.run_time.go_on();
            return Some((thread, thread.new_pass()));
        }
    }
    None
}

/// A thread whose worker has to be stopped. Its slot is free again at once, because the
/// worker is locked out of the kernel for good.
pub fn next_to_stop() -> Option<&'static Thread> {
    let _table = lock();
    let thread = thread::all().find(|thread| thread.life() == Life::Condemned)?;
    thread.set_life(Life::Free);
    Some(thread)
}

/// The program of the current thread begins. From here on, its worker can be stopped at
/// any moment.
pub fn begin(thread: &'static Thread) {
    let _table = lock();
    thread.run_time.go_on(); // It has stopped if the thread was saved.
    thread.set_life(Life::Running);
    if attention::has_reason(thread) {
        thread.raise();
    }
}
