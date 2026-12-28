//! How threads and processes end.
//!
//! A process ends when somebody says so: one of its threads, a signal, or the end of
//! its container. From then on it is in `State::Ending`, and its threads have to go.
//! Most of them do it themselves, because only they know when they are done in the
//! kernel. Whoever takes the last one out cleans up after the process, and tells the
//! parent.

use super::*;
use crate::attention;
use crate::clock;
use crate::file_system::Time;
use crate::futex;
use crate::host;
use crate::runs;
use crate::signals::{CLD_EXITED, CLD_KILLED, FROM_KERNEL, Origin, SI_USER};
use crate::storage;
use crate::thread::{Copied, Copy, Kind, Life, THREADS, Then};
use core::ptr;

/// What `wait` reports for a program that could not be started, as a shell does.
const NOT_STARTED: i32 = 127 << 8;

/// How long a thread can take to end after it was told to. One that makes calls, or
/// looks at its flag, needs some microseconds. After this time, its worker is stopped.
const GRACE: Time = 1_000_000_000;

impl Thread {
    /// Lets the thread belong to another process, where it has this number. With the table
    /// locked. The number of threads does not change here.
    pub(super) fn move_to(&self, process: &'static Process, tid: i32) {
        self.leave_traces(|| {
            self.assign(process, tid);
            self.run_time.start();
        });
    }

    /// Takes the thread out of its process with `leave`. The process keeps its name and run time.
    fn leave_traces(&self, leave: impl FnOnce()) {
        self.process().last_name.set(self.settings.lock().name);
        clock::keep_run_time(self, leave);
    }
}

impl Table {
    /// Takes a thread out of its process. If it was the last one, the process has ended.
    /// If it stands in for a child, it is gone from both.
    pub fn take_out(&mut self, thread: &'static Thread) {
        while thread.process().is_borrowing() {
            self.give_back(thread);
        }
        // Whoever called `fork` can go on, because the child needs no copy any more.
        self.end_copy(thread, Copied::Done);
        thread.overdue.set(0);
        let process = thread.process();
        self.tell_tracer_of_end(thread);
        thread.leave_traces(|| thread.forget_process());
        process.pass_on_signals(!0);
        self.count_out(process);
    }

    /// The thread stood in for a child, which has ended, and belongs to the parent again.
    pub(super) fn give_back(&mut self, thread: &'static Thread) {
        let child = thread.process();
        self.leave_child(thread, child);
        self.count_out(child);
    }

    /// The thread stood in for a child, which goes on without it.
    pub(super) fn leave_child(&mut self, thread: &'static Thread, child: &Process) {
        let Lender { process, tid, blocked, settings } = child.lender.replace(Lender::NONE);
        let parent = at(process);
        thread.move_to(parent, tid);
        thread.settings.set(settings);
        thread.filters.copy_from(&child.filters_of_lender);
        child.filters_of_lender.clear();
        thread.block(blocked);
        // Another thread of the parent may have called `execve` in the meantime.
        thread.must_end.set(parent.exec.get() != 0);
        // The caller is the thread itself, which will notice that, or it takes the thread out.
        if attention::has_reason(thread) {
            thread.raise();
        }
    }

    /// Lets the parent go on that waits for a copy of its memory.
    pub(super) fn end_copy(&mut self, child: &Thread, how: Copied) {
        let waiting = child.copy.replace(Copy::NONE).waiting;
        if waiting != 0 {
            let parent = &THREADS[waiting as usize];
            parent.copied.set(how);
            parent.wake();
        }
    }

    /// The process has one thread less.
    pub(super) fn count_out(&mut self, process: &'static Process) {
        let left = process.threads.get() - 1;
        process.threads.set(left);
        if left == 0 {
            // If all threads end by themselves, the first one has said what the status is.
            process.set_ending(process.first_status.get());
            self.finish_later(process);
            return;
        }
        if left == 1 && process.exec.get() != 0 {
            THREADS[process.exec.get() as usize].wake();
        }
        process.report_stop(self);
    }

    /// Makes a thread of an ending process go, or of one that gets another program.
    pub fn tell_to_end(&mut self, thread: &'static Thread) {
        if !attention::must_end(thread, thread.process()) {
            // It stands in for a child, and only one of both processes ends. If that is the
            // child, the thread has to come in and leave it.
            return thread.raise();
        }
        match thread.life() {
            // Nobody runs it.
            Life::Waiting | Life::Saved if !thread.has_to_begin() => {
                self.take_out(thread);
                thread.set_life(Life::Free);
            }
            Life::Running if !thread.process().is_emulated() && thread.condemn() => self.give_up(thread),
            _ => {
                thread.raise();
                thread.overdue.set(clock::now() + GRACE);
                // During a pause, only this lets a new thread begin.
                host::ring(host::TIME | host::WORKERS);
            }
        }
    }

    /// Takes out a thread that is locked out of the kernel. The host stops its worker.
    fn give_up(&mut self, thread: &'static Thread) {
        self.take_out(thread);
        thread.set_life(Life::Condemned);
        host::ring(host::WORKERS);
    }

    /// Finds a new parent for the children of a process that has ended.
    fn give_away_children(&mut self, process: &Process) {
        let heir = process.heir();
        let container = process.container();
        let is_left_to_init = container.has_init.get() && heir == container.first.get();
        let uid = process.user.lock().uid;
        let origin = Origin { code: SI_USER, pid: process.pid.get(), uid, ..Origin::default() };
        for child in all().filter(|child| child.parent.get() == process.number()) {
            child.parent.set(heir);
            child.is_left_to_init.set(is_left_to_init);
            if child.state.get() == State::Ended {
                self.report_end(child);
            }
            for thread in child.threads() {
                let signal = thread.settings.lock().signal_of_parent;
                if signal != 0 {
                    let _ = self.send(child, None, signal, origin);
                }
            }
            self.continue_if_orphaned(process, child);
        }
    }

    /// A process has ended, or its parent has. If that parent was the last one that could
    /// continue the group, such as a shell, a group that is stopped would stay forever. So it
    /// gets SIGHUP, and goes on.
    fn continue_if_orphaned(&mut self, parent: &Process, child: &Process) {
        let (container, group) = (child.container(), child.group.get());
        let was_guardian = parent.group.get() != group && parent.session.get() == child.session.get();
        if !was_guardian || !is_orphaned(container, group) {
            return;
        }
        let members = || all_in(container).filter(|process| process.group.get() == group);
        if members().any(Process::is_stopped) {
            for signal in [SIGHUP, SIGCONT] {
                for process in members() {
                    let _ = self.send(process, None, signal, FROM_KERNEL);
                }
            }
        }
    }

    /// Tells the parent and the host that a process has ended. If nobody wants to know
    /// about it, it is forgotten.
    fn report_end(&mut self, process: &'static Process) {
        let status = process.status.get();
        runs::ended(process.run.replace(0), status);
        let is_wanted = process.container().state.get() == container::State::Running;
        if process.parent.get() == 0 || process.is_left_to_init.get() || !is_wanted {
            return process.forget();
        }
        let parent = at(process.parent.get());
        let by_signal = status & 0x7f;
        let origin = Origin {
            code: if by_signal == 0 { CLD_EXITED } else { CLD_KILLED },
            pid: process.pid.get(),
            uid: process.user.lock().uid,
            status: if by_signal == 0 { status >> 8 } else { by_signal },
            ..Origin::default()
        };
        if parent.signals.ignores_children() {
            process.forget();
        }
        // There is always room for one more of this signal.
        let _ = self.send(parent, None, SIGCHLD, origin);
        self.wake_parent(parent);
    }

    /// A container has ended when nothing but process 1 is left of it.
    pub(super) fn check_container(&mut self, container: &'static Container) {
        if container.state.get() != container::State::Ending {
            return;
        }
        let first = at(container.first.get());
        if first.state.get() != State::Ended
            || all().any(|process| process.is_in(container) && !ptr::eq(process, first))
        {
            return;
        }
        let status = first.status.get();
        container.status.set(status);
        container.first.set(0);
        container.state.set(container::State::Ended);
        let mut ancestors = container.fork_ancestors.lock();
        ancestors.clear();
        ancestors.shrink_to_fit();
        drop(ancestors);
        runs::ended(first.run.replace(0), status);
        first.forget();
        host::ring(host::ENDED);
    }
}

impl Process {
    /// Who takes over its children: the closest one above that wants to, or process 1.
    /// Nobody follows process 1, because everybody ends with it.
    fn heir(&self) -> u32 {
        if self.is_first() {
            return 0;
        }
        let mut number = self.parent.get();
        while number != 0 {
            let above = at(number);
            if above.state.get() == State::Running && above.settings.lock().adopts_orphans {
                return number;
            }
            number = above.parent.get();
        }
        self.container().first.get()
    }

    /// From here on, nothing new begins in this process. Returns whether that is news.
    fn set_ending(&self, status: i32) -> bool {
        let is_new = self.state.get() == State::Running;
        if is_new {
            let old_parent = self.count.get().fork_parent();
            self.archive_fork_ancestor();
            self.state.set(State::Ending);
            self.status.set(status);
            self.prune_fork_ancestors(old_parent);
        }
        is_new
    }

    /// Ends the process, unless it is ending already. `status` is what `wait` returns.
    /// Returns whether this call transitioned the process from running to ending.
    /// If the caller belongs to it, it will notice when its call ends.
    pub fn begin_end(&self, table: &mut Table, status: i32) -> bool {
        if self.set_ending(status) {
            self.tell_threads_to_end(table);
            return true;
        }
        false
    }

    fn tell_threads_to_end(&self, table: &mut Table) {
        for thread in self.threads() {
            table.tell_to_end(thread);
        }
        // Others stand in for children at the moment. They only end if those have to end too.
        for thread in thread::all().filter(|thread| thread.process.get() != 0) {
            let child = thread.process();
            if !child.lenders().any(|lender| ptr::eq(lender, self)) {
                continue;
            }
            if self.is_first() {
                // Nobody goes on without process 1. This cannot wait until that has ended,
                // because it has not as long as its thread stands in for somebody.
                child.set_ending(SIGKILL);
                for lender in child.lenders() {
                    lender.set_ending(SIGKILL);
                }
            }
            if attention::must_end(thread, child) {
                table.tell_to_end(thread);
            }
        }
    }

    /// Makes the place in the table free.
    pub(super) fn forget(&self) {
        self.signals.pending.remove(!0);
        self.parent.set(0);
        self.run.set(0);
        self.state.set(State::Free);
    }
}

/// Ends the program of the current thread for good, by unwinding the whole wasm stack.
/// This is a trap, because a program can catch exceptions but not traps. The worker
/// then calls `host.stopped`, and hears what to do next.
pub fn leave_program(thread: &Thread, then: Then) -> ! {
    thread.then.set(then);
    core::arch::wasm32::unreachable()
}

/// Ends the current thread, because its process ends or gets another program.
pub fn end_thread(thread: &'static Thread) -> ! {
    futex::leave_locks(thread);
    lock().take_out(thread);
    leave_program(thread, Then::Free)
}

/// Ends the current thread by its own wish.
pub fn exit_thread(thread: &'static Thread, status: i32) -> ! {
    futex::leave_locks(thread);
    {
        let mut table = lock();
        let process = thread.process();
        let status = (status & 0xff) << 8;
        if thread.tid.get() == process.pid.get() {
            process.first_status.set(status);
        }
        thread.note_status(status);
        table.take_out(thread);
    }
    leave_program(thread, Then::Free)
}

/// Ends the current process. Only returns if the thread stood in for a child: then the
/// child has ended, and the thread is the parent again. Returns the child's number.
pub fn exit(thread: &'static Thread, status: i32) -> i32 {
    let status = (status & 0xff) << 8;
    let process = thread.process();
    if !process.is_borrowing() {
        end_process(thread, status);
        leave_program(thread, Then::Free);
    }
    let mut table = lock();
    let pid = process.pid.get();
    process.set_ending(status);
    table.give_back(thread);
    pid
}

/// If the thread stands in for a child that was killed, it is the parent again. Returns the
/// child's number.
pub fn leave_killed_child(table: &mut Table, thread: &'static Thread) -> Option<i32> {
    let process = thread.process();
    let is_over = process.is_borrowing() && process.is_ending() && process.is_emulated();
    is_over.then(|| {
        table.give_back(thread);
        process.pid.get()
    })
}

/// The program did something that nobody can go on after, like using an address that does
/// not exist, or it could not be started at all (signal 0). This also ends process 1.
pub fn end_broken(thread: &'static Thread, signal: i32) {
    end_process(thread, if signal == 0 { NOT_STARTED } else { signal });
    thread.then.set(Then::Free);
}

/// The same, but the current call goes on after that. It has to end the thread.
pub fn exit_broken(thread: &'static Thread, signal: i32) -> ! {
    end_process(thread, signal);
    leave_program(thread, Then::Free)
}

/// Ends the process of a thread that needs nobody to tell it. If the thread stands in for
/// a child, both processes end.
fn end_process(thread: &'static Thread, status: i32) {
    // These are in the memory of the program, which nobody but the thread itself reaches.
    if ptr::eq(thread, thread::current()) {
        futex::leave_locks(thread);
    }
    let mut table = lock();
    let process = thread.process();
    // The last one is the process that the thread belongs to. Only that can have others.
    let owner = process.lenders().last().unwrap_or(process);
    let is_new = owner.set_ending(status);
    process.set_ending(status);
    for lender in process.lenders() {
        lender.set_ending(status);
    }
    table.take_out(thread);
    if is_new {
        owner.tell_threads_to_end(&mut table);
    }
}

/// After the machine was set back: what a wasm program was doing is not in its memory, so it
/// cannot go on. It ends as if somebody had killed it. If it began again instead, it would do
/// some things twice.
pub fn end_wasm_programs(table: &mut Table) {
    let is_saved = |thread: &&Thread| thread.life() == Life::Waiting && thread.kind.get() == Kind::Saved;
    for thread in thread::all().filter(is_saved) {
        if !thread.process().is_emulated() {
            thread.process().begin_end(table, SIGKILL);
        }
    }
}

/// Is it of no use to start this thread, except for its end? A thread that stands in for a
/// killed `vfork` child still has to return to a living parent, so only the whole chain ending
/// counts.
pub fn is_thread_ending(thread: &'static Thread, pass: u32) -> bool {
    if !thread.has_pass(pass) {
        return true;
    }
    let _table = lock();
    if !thread.has_pass(pass) || thread.process.get() == 0 {
        return true;
    }
    let process = thread.process();
    process.is_ending() && process.lenders().all(Process::is_ending)
}

/// The host could not start a worker for this thread, so its process cannot go on. One that has run
/// before ends as when Linux has no memory left: that is what its parent may know how to handle.
pub fn start_failed(thread: &'static Thread) {
    // Only the host changes this.
    if thread.life() == Life::Starting {
        {
            let mut table = lock();
            if thread.copy.get().waiting != 0 {
                // `fork` fails, and nobody ever hears of this child.
                table.end_copy(thread, Copied::Failed);
                thread.process().parent.set(0);
            }
        }
        // A parked thread ended without waking a worker still has to leave any futex queue or epoll set.
        thread.stop_parking();
        let has_run = thread.kind.get() == Kind::Saved;
        end_process(thread, if has_run { SIGKILL } else { NOT_STARTED });
        thread.set_life(Life::Free);
    }
}

/// Does another process go on in the memory of this thread? Then it is the child of a `vfork`,
/// whose parent ends. It can need a lock that the emulator of this thread holds.
fn is_needed(thread: &Thread) -> bool {
    let process = thread.process.get();
    let goes_on = |other: &Thread| ![0, process].contains(&other.process.get()) && other.overdue.get() == 0;
    process != 0
        && thread::all().any(|other| goes_on(other) && other.process().memory() == thread.process().memory())
}

/// If the thread is in `fork`: the child, which copies the memory, and which nobody has heard
/// of yet.
fn unborn_child(thread: &Thread) -> Option<&'static Process> {
    let child = thread::all().find(|child| child.copy.get().waiting == thread.index() as u32)?;
    Some(child.process())
}

/// Stops the workers of threads that do not end by themselves. Returns how long it takes
/// until there is more to do.
pub fn stop_overdue() -> Option<Time> {
    let mut table = lock();
    let now = clock::now();
    let mut next = None;
    for thread in thread::all().filter(|thread| thread.overdue.get() != 0) {
        if thread.life() == Life::Free {
            thread.overdue.set(0);
            continue;
        }
        if thread.overdue.get() <= now {
            if thread.life() == Life::Running && !is_needed(thread) && thread.condemn() {
                thread.overdue.set(0);
                table.give_up(thread);
                continue;
            }
            // It is in the kernel at the moment, did not begin yet, or is only slow.
            thread.overdue.set(now + GRACE / 10);
            if let Some(child) = unborn_child(thread) {
                child.parent.set(0);
                child.begin_end(&mut table, SIGKILL);
            }
        }
        let left = thread.overdue.get() - now;
        next = Some(next.map_or(left, |next: Time| next.min(left)));
    }
    next
}

/// Cleans up after the processes of a list, see `Table`. That can end other processes,
/// which end others in turn. They all go on one list, so that this never calls itself:
/// the stack has no room for a long chain.
#[inline(never)]
pub(super) fn finish_all(first: u32) {
    let thread = thread::current();
    let mut last = at(first);
    while last.next.get() != 0 {
        last = at(last.next.get());
    }
    last.next.set(thread.to_finish.get());
    thread.to_finish.set(first);
    if thread.is_finishing.replace(true) {
        return;
    }
    while thread.to_finish.get() != 0 {
        let process = at(thread.to_finish.get());
        thread.to_finish.set(process.next.replace(0));
        finish(process);
    }
    thread.is_finishing.set(false);
}

fn finish(process: &'static Process) {
    process.release_all();
    storage::hurry();
    if process.is_leader() {
        release_terminal(process, true);
    }
    let mut table = lock();
    let container = process.container();
    process.state.set(State::Ended);
    wake_parent_of(process);
    table.end_traces_of(process);
    table.tell_tracer_of_process(process);
    events::note_exit(process);
    process.watchers.notify(POLLIN);
    if process.is_first() {
        container.state.set(container::State::Ending);
        for other in all_in(container) {
            other.begin_end(&mut table, SIGKILL);
        }
    }
    table.give_away_children(process);
    if !process.is_first() {
        if process.parent.get() != 0 {
            table.continue_if_orphaned(at(process.parent.get()), process);
        }
        table.report_end(process);
    }
    table.check_container(container);
}
