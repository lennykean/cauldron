//! Sending signals, and what a process sets about them.
//!
//! Signals that end or stop a process, or that it ignores, never wait: whoever sends
//! them carries them out. So a thread only comes in for a signal that has a handler,
//! or that all its threads blocked when it was sent.

use super::*;
use crate::alarms;
use crate::signals::{self, Action, FROM_KERNEL, Origin, Reaction, SI_USER, STOPPING, UNSTOPPABLE, bit};
use crate::signals::{CLD_CONTINUED, CLD_STOPPED, TRAP_BRKPT, TRAP_TRACE};
use crate::thread::Life;
use core::ptr;

impl Table {
    /// Sends a signal to one thread of a process, or to whichever can take it. Only
    /// fails if every single one counts, and too many wait already.
    pub fn send(
        &mut self,
        process: &'static Process,
        thread: Option<&'static Thread>,
        signal: i32,
        origin: Origin,
    ) -> Result<()> {
        self.deliver(process, thread, signal, origin).map(drop)
    }

    /// Like `send`. Returns whether the signal waits now until somebody takes it. If not,
    /// it is over: the process ignores it, or was stopped or ended by it.
    pub fn deliver(
        &mut self,
        process: &'static Process,
        thread: Option<&'static Thread>,
        signal: i32,
        origin: Origin,
    ) -> Result<bool> {
        if process.state.get() != State::Running {
            return Ok(false);
        }
        if bit(signal) & STOPPING != 0 {
            process.forget_signals(bit(SIGCONT));
        } else if signal == SIGCONT {
            process.forget_signals(STOPPING);
            process.go_on(self);
        }
        let taker = process.taker(thread, signal);
        let is_blocked = taker.is_none_or(|taker| taker.blocked() & bit(signal) != 0);
        let reaction = process.signals.reaction(signal);
        // Whoever debugs the thread decides first what comes of it.
        let is_traced = signal != SIGKILL && thread.or(taker).is_some_and(Thread::is_traced);
        // A blocked signal always waits, because the program may still change its mind
        // about it.
        if !is_traced && (!is_blocked || bit(signal) & UNSTOPPABLE != 0) {
            match reaction {
                Reaction::Ignore | Reaction::Default(DefaultAction::Ignore | DefaultAction::Continue) => {
                    return Ok(false);
                }
                Reaction::Default(_) if process.is_protected() => return Ok(false),
                // Only this one also ends a process that is stopped.
                Reaction::Default(DefaultAction::End) if signal == SIGKILL || !process.is_stopped() => {
                    process.begin_end(self, signal);
                    return Ok(false);
                }
                Reaction::Default(DefaultAction::Stop) if !process.is_stopped() => {
                    process.stop_by_default(self, signal);
                    return Ok(false);
                }
                _ => {}
            }
        }
        let queue = thread.map_or(&process.signals.pending, |thread| &thread.pending);
        if queue.add(signal, origin)? {
            process.signals.watchers.notify(POLLIN);
        }
        process.call_taker(thread, signal);
        Ok(true)
    }

    /// The host can also end and stop process 1.
    fn send_from_host(&mut self, process: &'static Process, signal: i32) {
        match signal {
            SIGKILL => drop(process.begin_end(self, signal)),
            SIGSTOP => process.stop(self, signal),
            _ => drop(self.send(process, None, signal, FROM_KERNEL)),
        }
    }

    /// Tells the parent that its child was stopped, or goes on.
    fn tell_parent(&mut self, process: &Process, code: i32, signal: i32) {
        // Whoever debugs the child hears of it in another way.
        if process.parent.get() != 0 && !process.is_traced_by_parent() {
            let uid = process.user.lock().uid;
            let origin = Origin { code, pid: process.pid.get(), uid, status: signal, ..Origin::NONE };
            self.tell_of_stop(at(process.parent.get()), origin);
        }
    }

    /// Tells a parent, or whoever debugs a thread, that something has stopped or goes on.
    pub(super) fn tell_of_stop(&mut self, parent: &'static Process, origin: Origin) {
        if !parent.signals.action(SIGCHLD).is_ok_and(|action| action.has(SA_NOCLDSTOP)) {
            let _ = self.send(parent, None, SIGCHLD, origin);
        }
        self.wake_parent(parent);
    }
}

/// Takes a signal that `signals::next` has found, with the process table locked. Everybody
/// who takes one has to do it here, because a timer may wait for that.
pub fn take_signal(thread: &Thread, process: &Process, signal: i32) -> Origin {
    let mut origin = signals::take(&thread.pending, &process.signals.pending, signal);
    alarms::signal_taken(process, signal, &mut origin);
    origin
}

/// All of these need the process table to be locked.
impl Process {
    /// The thread that has this number in the process, also while it stands in for the
    /// child of a `vfork`. Signals for it wait until it is back.
    pub fn thread(&self, tid: i32) -> Option<&'static Thread> {
        self.threads().find(|thread| thread.tid.get() == tid).or_else(|| {
            let is_meant = |lender: Lender| lender.process == self.number() && lender.tid == tid;
            all().find(|child| is_meant(child.lender.get()))?.threads().next()
        })
    }

    /// The thread that takes a signal, if there is one that does not block it, or that
    /// waits for it in `sigtimedwait`.
    fn taker(&self, only: Option<&'static Thread>, signal: i32) -> Option<&'static Thread> {
        let takes = |thread: &&'static Thread| (!thread.blocked() | thread.awaited.get()) & bit(signal) != 0;
        // As on Linux, preferably the first one. One that is stopped by a debugger can take long.
        let rank = |thread: &&'static Thread| {
            let is_first = thread.tid.get() == self.pid.get();
            (thread.trace.is_stopped(), !is_first, thread.awaited.get() & bit(signal) == 0)
        };
        match only {
            Some(_) => only.filter(takes),
            None => self.threads().filter(takes).min_by_key(rank),
        }
    }

    /// Tells a thread about a signal, if there is one that takes it. The signal has to be
    /// in the queue before: whoever stops blocking it at this moment either sees it there,
    /// or is found here. See `Thread::block`.
    fn call_taker(&self, only: Option<&'static Thread>, signal: i32) {
        match self.taker(only, signal) {
            None => {}
            Some(taker) if taker.awaited.get() & bit(signal) != 0 => taker.wake(),
            // If it blocks the signal in the meantime, it passes it on when it comes in.
            Some(taker) => taker.raise(),
        }
    }

    /// Lets other threads take those signals that one thread has left. It may be the only
    /// one that was told about them, before it has ended or blocked them.
    pub fn pass_on_signals(&self, left: u64) {
        let waiting = self.signals.pending.set() & left;
        for signal in (1..=signals::COUNT).filter(|&signal| waiting & bit(signal) != 0) {
            self.call_taker(None, signal);
        }
    }

    fn forget_signals(&self, signals: u64) {
        self.signals.pending.remove(signals);
        for thread in self.threads() {
            thread.pending.remove(signals);
        }
    }

    /// Makes all threads rest until SIGCONT comes.
    pub fn stop(&self, table: &mut Table, signal: i32) {
        if self.state.get() != State::Running {
            return;
        }
        // Threads that somebody debugs can run while the process is stopped, and stop again.
        self.threads().for_each(|thread| thread.forget_stop());
        if self.is_stopped() {
            return;
        }
        self.stopped_by.set(signal);
        self.news.set(News::Stopping);
        for thread in self.threads() {
            if thread.life() != Life::Running {
                // It counts as stopped from now on. SIGCONT can come before it has a worker.
                thread.was_stopped.set(true);
            }
            thread.raise();
        }
        self.report_stop(table);
    }

    /// Tells the parent that the process has stopped, if that is complete now. A shell
    /// reads its next command then, and no thread that still runs may take that away.
    pub fn report_stop(&self, table: &mut Table) {
        if self.news.get() != News::Stopping || self.state.get() != State::Running {
            return;
        }
        // A wasm program only comes to rest with its next call, and that can take forever.
        let rests = |thread: &&Thread| thread.life() != Life::Running || !self.is_emulated();
        let resting = self.threads().filter(rests).count();
        // One that stands in for a child is not among them, and has to come back first.
        if resting == self.threads.get() as usize {
            self.news.set(News::Stopped);
            table.tell_parent(self, CLD_STOPPED, self.stopped_by.get());
        }
    }

    /// Like `stop`, but not if nobody would continue the process: then only SIGSTOP
    /// stops it.
    pub fn stop_by_default(&self, table: &mut Table, signal: i32) {
        if signal == SIGSTOP || !is_orphaned(self.container(), self.group.get()) {
            self.stop(table, signal);
        }
    }

    fn go_on(&self, table: &mut Table) {
        if !self.is_stopped() {
            return;
        }
        let signal = self.stopped_by.replace(0);
        let was_stopping = self.news.replace(News::Continued) == News::Stopping;
        for thread in self.threads() {
            thread.forget_stop();
            thread.wake();
        }
        // As Linux does it, the parent gets one signal in any case.
        let (code, signal) = if was_stopping { (CLD_STOPPED, signal) } else { (CLD_CONTINUED, SIGCONT) };
        table.tell_parent(self, code, signal);
    }
}

fn check_number(signal: i32) -> Result<()> {
    if (0..=signals::COUNT).contains(&signal) { Ok(()) } else { Err(Error(EINVAL)) }
}

/// May a process send this signal to another one?
fn may_signal(sender: &Process, process: &Process, signal: i32) -> bool {
    // One lock at a time: both may be the same process.
    let user = sender.user.get();
    user.may_signal(&process.user.lock())
        || signal == SIGCONT && process.session.get() == sender.session.get()
}

/// Sends a signal to one process, with everything that the sender says about it.
pub fn queue(sender: &'static Process, receiver: Which, signal: i32, origin: Origin) -> Result<()> {
    let mut table = lock();
    let process = all_in(sender.container()).find(|it| receiver.includes(it)).ok_or(Error(ESRCH))?;
    check_number(signal)?;
    match may_signal(sender, process, signal) {
        false => Err(Error(EPERM)),
        true if signal == 0 => Ok(()),
        true => table.send(process, None, signal, origin),
    }
}

/// Sends a signal to one thread, of any process or of this one. Signal 0 only checks
/// whether that is possible.
pub fn kill_thread(
    sender: &'static Process,
    pid: Option<i32>,
    tid: i32,
    signal: i32,
    origin: Origin,
) -> Result<()> {
    let mut table = lock();
    let find = |process: &'static Process| {
        let thread = process.thread(tid);
        // A process keeps its number when its first thread has ended.
        (thread.is_some() || process.pid.get() == tid).then_some((process, thread))
    };
    let mut processes = all_in(sender.container());
    let (process, thread) = match pid {
        Some(pid) => processes.find(|process| process.pid.get() == pid).and_then(find),
        None => processes.find_map(find),
    }
    .ok_or(Error(ESRCH))?;
    check_number(signal)?;
    if !may_signal(sender, process, signal) {
        return Err(Error(EPERM));
    }
    match thread {
        // The number of a child after `vfork`. The thread keeps its own signals for the parent.
        Some(_) if signal != 0 && process.is_borrowing() => table.send(process, None, signal, origin),
        Some(_) if signal != 0 => table.send(process, thread, signal, origin),
        _ => Ok(()),
    }
}

/// Sends a signal as `kill` does. Signal 0 only checks whether that is possible.
pub fn kill(sender: &'static Process, pid: i32, signal: i32) -> Result<()> {
    let uid = sender.user.lock().uid;
    let origin = Origin { code: SI_USER, pid: sender.pid.get(), uid, ..Origin::default() };
    let is_meant = |process: &&Process| match pid {
        -1 => !process.is_protected() && !ptr::eq(*process, sender),
        0 => process.group.get() == sender.group.get(),
        // The number of any thread stands for its process, as on Linux.
        1.. => process.pid.get() == pid || process.thread(pid).is_some(),
        _ => process.group.get() == pid.wrapping_neg(),
    };
    let mut result = Err(Error(ESRCH));
    let mut table = lock();
    for process in all_in(sender.container()).filter(is_meant) {
        check_number(signal)?;
        if !may_signal(sender, process, signal) {
            // It is enough if one of them gets it.
            result = result.or(Err(Error(EPERM)));
        } else if signal == 0 {
            result = Ok(());
        } else {
            result = result.or(Ok(())).and(table.send(process, None, signal, origin));
        }
    }
    result
}

/// Sends a signal to all processes of a group, as Ctrl-C does.
pub fn signal_group(container: &Container, group: i32, signal: i32) {
    let mut table = lock();
    for process in all_in(container).filter(|process| process.group.get() == group) {
        let _ = table.send(process, None, signal, FROM_KERNEL);
    }
}

/// Sends a signal to the owner of a file, as F_SETOWN has set it: a process, minus a group,
/// or a thread. Nobody checks whether whoever set it may do that, because the only signal is
/// SIGURG, which does nothing to a program that did not ask for it.
pub fn signal_owner(container: &Container, owner: i32, is_thread: bool, signal: i32) {
    if owner == 0 {
        return;
    }
    let mut table = lock();
    for process in all_in(container) {
        let thread = if is_thread { process.thread(owner) } else { None };
        let is_meant = match owner {
            _ if is_thread => thread.is_some(),
            1.. => process.pid.get() == owner,
            _ => process.group.get() == owner.wrapping_neg(),
        };
        if is_meant {
            let _ = table.send(process, thread, signal, FROM_KERNEL);
        }
    }
}

/// For `docker kill` and `docker stop`. Returns whether there is such a process.
pub fn signal_from_host(container: &Container, pid: i32, signal: i32) -> bool {
    let mut table = lock();
    let Some(process) = all_in(container).find(|process| process.pid.get() == pid) else { return false };
    if check_number(signal).is_ok() && signal != 0 {
        table.send_from_host(process, signal);
    }
    true
}

/// For a call of this thread that cannot do what it should, such as writing to a pipe that
/// nobody reads. No other thread of the process gets the signal.
pub fn signal_caller(thread: &'static Thread, signal: i32) {
    let process = thread.process();
    let (pid, uid) = (process.pid.get(), process.user.get().uid);
    let origin = Origin { code: SI_USER, pid, uid, ..Origin::default() };
    let _ = lock().send(process, Some(thread), signal, origin);
}

/// The program did something wrong, and gets a signal for it. If it blocks or ignores
/// that signal, it ends. So does the child of a `vfork`, which takes no signals.
pub fn fault(thread: &'static Thread, signal: i32, origin: Origin) -> Result<()> {
    if !(1..signals::COUNT).contains(&signal) {
        return Err(Error(EINVAL));
    }
    let mut table = lock();
    let process = thread.process();
    let is_traced = thread.is_traced();
    if signal == SIGTRAP && is_step(process, origin.code) {
        if !is_traced {
            return Ok(()); // Whoever wanted this step is gone.
        }
        if origin.code == TRAP_HANDLER {
            thread.trace_handler();
            return Ok(());
        }
    }
    let reaction = process.signals.reaction(signal);
    let is_possible = reaction != Reaction::Ignore && thread.blocked() & bit(signal) == 0;
    if is_traced && !is_possible {
        // The debugger hears of it in any case. If it changes nothing, the program ends.
        process.signals.stop_ignoring(bit(signal));
        thread.block(thread.blocked() & !bit(signal));
    }
    if is_traced || is_possible && reaction == Reaction::Handle && !process.is_borrowing() {
        thread.pending.add(signal, origin)?;
        thread.raise();
    } else {
        process.begin_end(&mut table, signal);
    }
    Ok(())
}

/// The code of SIGTRAP when a thread that was told to run one instruction has got to a handler.
const TRAP_HANDLER: i32 = SIGTRAP;

/// Does the emulator say that a thread has run one instruction, as somebody has told it to? After
/// a call of the kernel, the code is not the same for all processors.
fn is_step(process: &Process, code: i32) -> bool {
    matches!(code, SI_USER | TRAP_TRACE | TRAP_HANDLER) || code == TRAP_BRKPT && process.is_x86()
}

/// Makes another thread of the process look at its flag soon.
pub fn poke(process: &Process, tid: i32) {
    let _table = lock();
    if let Some(thread) = process.threads().find(|thread| thread.tid.get() == tid) {
        thread.raise();
    }
}

/// Reads and changes what a process does with a signal.
pub fn change_action(process: &Process, signal: i32, new: Option<Action>) -> Result<Action> {
    let _table = lock();
    let old = process.signals.action(signal)?;
    if let Some(new) = new {
        process.signals.set_action(signal, new)?;
        // As POSIX says, those that were waiting are gone.
        if process.signals.reaction(signal) == Reaction::Ignore {
            process.forget_signals(bit(signal));
        }
    }
    Ok(old)
}
