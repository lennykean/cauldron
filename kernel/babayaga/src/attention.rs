//! What a thread does when somebody wants something from it: take a signal, stop,
//! rest during a pause, or end.
//!
//! `Thread::raise` tells it. A thread of a wasm program then comes here at the end of
//! its call. One of an emulated program sees its flag, and calls `check_in` or
//! `take_signal`. At that moment everything about it is in the program's memory, and
//! its emulator holds no lock. So these two are the only places where it can rest, or
//! end because somebody else wants that. See docs/saving.md.
//!
//! Reasons to raise a thread come and go with the process table locked, and only the
//! thread itself lowers its flag, when it finds no reason any more.

use crate::abi::*;
use crate::clock;
use crate::container::{self, Container};
use crate::host;
use crate::parking;
use crate::process::{self, Process, Served};
use crate::signals::{self, Action, Origin, Reaction};
use crate::sync::{Field, sleep_while, wake_one};
use crate::thread::{self, Interruption, Kind, Life, Then, Thread};
use core::ptr;
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};

/// A signal that a thread has taken, with everything that its handler has to know.
pub struct Taken {
    pub signal: i32,
    pub origin: Origin,
    pub action: Action,
    /// What to block again after the handler.
    pub blocked: u64,
    /// How much was already done of the call that the signal has interrupted.
    pub progress: u32,
    /// That call fails with EINTR, whatever the handler's SA_RESTART says.
    pub never_restarts: bool,
}

enum Next {
    Nothing,
    /// The thread stood in for a child that was killed, with this number. Now it is the
    /// parent again.
    ChildEnded(i32),
    /// There is something for `take_signal`.
    Waiting,
    /// Somebody wants something that only the emulator can do.
    Request,
    Handler(Taken),
    /// There is no handler, but the process was stopped, and that has ended the call. With how
    /// much of it was done.
    CallEnded(u32),
}

/// Does everything that there is to do for the current thread. Does not return if
/// that is to end. Stops at the first signal that has a handler.
fn attend(thread: &'static Thread, takes_signals: bool) -> Next {
    loop {
        let mut table = process::lock();
        let process = thread.process();
        if thread.is_parking() {
            if !has_reason(thread) {
                table = parking::leave(table, thread);
            }
            drop(table);
            thread.stop_parking();
            continue;
        }
        if must_end(thread, process) {
            drop(table);
            process::end_thread(thread);
        }
        if has_killed_child(process) {
            // The emulator has to know at once, because it keeps the state of the parent.
            if !takes_signals {
                return Next::Waiting;
            }
            let pid = process::leave_killed_child(&mut table, thread);
            return pid.map_or(Next::Nothing, Next::ChildEnded);
        }
        if is_being_copied(thread) {
            // Before anything else that could change the memory.
            rest(table, thread);
            continue;
        }
        match process::serve(&mut table, thread) {
            Served::Nothing => {}
            Served::Done => continue,
            Served::ByEmulator => return if takes_signals { Next::Request } else { Next::Waiting },
        }
        let is_traced = thread.is_traced();
        if is_traced && !takes_signals {
            // Only `take_signal` can say that the thread goes on one step at a time.
            return Next::Waiting;
        }
        if must_rest(thread) {
            if thread.trace.is_stopped() || process.is_stopped() {
                thread.was_stopped.set(true);
            }
            rest(table, thread);
            continue;
        }
        if is_traced && table.stop_for_event(thread) {
            continue;
        }
        if let Some(signal) = thread.takes_death() {
            process.begin_end(&mut table, signal);
            continue;
        }
        if thread.waits_for_child() {
            rest(table, thread);
            continue;
        }
        if is_traced && thread.trace.has_event() {
            continue; // It does not wait any more, and its tracer wants to know that.
        }
        if is_traced && thread.begins_call() {
            // Whatever else there is waits until the call is over, or interrupts it.
            thread.was_stopped.set(false);
            if !has_reason(thread) {
                thread.lower();
            }
            return Next::Nothing;
        }
        let has_signal = next_signal(thread, process).is_some();
        if is_traced && (table.stop_at_call(thread, has_signal) || table.stop_with_all(thread)) {
            continue;
        }
        let passed = thread.take_passed_signal();
        let Some(signal) = passed.map(|(signal, _)| signal).or_else(|| next_signal(thread, process)) else {
            thread.block_as_before();
            if !has_reason(thread) {
                thread.lower();
                process.pass_on_signals(thread.blocked());
                if crate::machine_limits::throttled() {
                    drop(table);
                    crate::machine_limits::wait_for_cpu(thread);
                    if thread.has_signal() {
                        continue;
                    }
                }
                return if thread.was_stopped.replace(false) { after_stop(thread) } else { Next::Nothing };
            }
            continue;
        };
        let reaction = process.signals.reaction(signal);
        if reaction == Reaction::Handle && !takes_signals {
            return Next::Waiting;
        }
        let origin = match passed {
            Some((_, origin)) => origin,
            None => process::take_signal(thread, process, signal),
        };
        if is_traced && passed.is_none() {
            table.stop_for_signal(thread, signal, origin);
            continue;
        }
        match reaction {
            Reaction::Handle => {
                let taken = begin_handler(thread, signal, origin);
                if !has_reason(thread) {
                    thread.lower();
                }
                process.pass_on_signals(thread.blocked());
                return Next::Handler(taken);
            }
            // These were blocked until now, or else whoever sent them has done this.
            // Process 1 only gets signals that it has a handler for.
            Reaction::Default(DefaultAction::End) if !process.is_first() => {
                if thread.defers_death(signal) {
                    continue;
                }
                process.begin_end(&mut table, signal);
            }
            Reaction::Default(DefaultAction::Stop) if !process.is_first() => {
                process.stop_by_default(&mut table, signal);
            }
            _ => {}
        }
    }
}

/// The next signal that the thread could take. While it stands in for the child of a
/// `vfork`, there is none: signals wait until the child has a program of its own.
fn next_signal(thread: &Thread, process: &Process) -> Option<i32> {
    if process.is_borrowing() {
        return None;
    }
    signals::next(&thread.pending, &process.signals.pending, !thread.blocked())
}

/// The process goes on after a stop. Most calls do as well, but as in Linux, some do not, and none
/// that has done a part of its work.
fn after_stop(thread: &Thread) -> Next {
    let (progress, never_restarts) = (thread.progress.get(), thread.never_restarts.get());
    if progress == 0 && !never_restarts {
        return Next::Nothing;
    }
    thread.forget_call();
    Next::CallEnded(progress)
}

fn begin_handler(thread: &Thread, signal: i32, origin: Origin) -> Taken {
    let action = thread.process().signals.begin_handler(signal);
    let own = if action.has(SA_NODEFER) { 0 } else { signals::bit(signal) };
    let (progress, never_restarts) = (thread.progress.get(), thread.never_restarts.get());
    thread.forget_call();
    let blocked = thread.block_for_handler(action.mask | own);
    Taken { signal, origin, action, blocked, progress, never_restarts }
}

/// Does the thread have to end? If it stands in for a child, it belongs to the parent and
/// only ends together with that. With the process table locked.
pub fn must_end(thread: &Thread, process: &Process) -> bool {
    match process.lender() {
        Some(lender) => process.is_ending() && must_end(thread, lender),
        None => process.is_ending() || thread.must_end.get(),
    }
}

/// The same for the current thread, in the middle of a call that does a lot at once.
pub fn is_told_to_end(thread: &Thread) -> bool {
    thread.has_signal() && {
        let _table = process::lock();
        must_end(thread, thread.process())
    }
}

/// Does the thread stand in for a child that was killed? A wasm program cannot leave its
/// child at any place, only when that calls `exec` or `exit`.
fn has_killed_child(process: &Process) -> bool {
    process.is_ending() && process.is_borrowing() && process.is_emulated()
}

/// Is there anything that the thread has to come in for? With the process table
/// locked.
pub fn has_reason(thread: &Thread) -> bool {
    let process = thread.process();
    must_end(thread, process)
        || has_killed_child(process)
        || must_rest(thread)
        || !thread.requests.is_empty()
        || thread.has_to_stop()
        || thread.waits_for_child()
        || next_signal(thread, process).is_some()
}

/// Does the thread have to stop waiting for something that only takes a moment? A signal is no
/// reason for that. With the process table locked.
pub fn is_wanted_elsewhere(thread: &Thread) -> bool {
    let process = thread.process();
    must_end(thread, process)
        || has_killed_child(process)
        || must_rest(thread)
        || process::needs_emulator(thread)
}

/// Has a signal interrupted the current thread, or was that only a pause? After a pause the
/// call is made again, so what it has got until then must not become its result.
pub fn has_news(thread: &Thread) -> bool {
    let _table = process::lock();
    let process = thread.process();
    must_end(thread, process)
        || has_killed_child(process)
        || process.is_stopped()
        || next_signal(thread, process).is_some()
}

// --- For wasm programs -----------------------------------------------------------------

/// The end of a call for a thread that has a signal: runs all handlers, right here.
pub fn handle_signals(thread: &'static Thread, interruption: &mut Interruption) {
    loop {
        let next = attend(thread, true);
        let (progress, goes_on) = match &next {
            Next::Handler(taken) => (taken.progress, taken.action.has(SA_RESTART) && !taken.never_restarts),
            Next::CallEnded(progress) => (*progress, false),
            _ => return,
        };
        if !interruption.handled {
            interruption.handled = true;
            interruption.progress = progress;
        }
        interruption.goes_on &= goes_on;
        if let Next::Handler(taken) = next {
            thread.outside(|| host::run_handler(&taken));
            thread.block(taken.blocked);
        }
    }
}

// --- For emulated programs ----------------------------------------------------------------

/// Returns whether there is a signal to take.
pub fn check_in(thread: &'static Thread) -> bool {
    matches!(attend(thread, false), Next::Waiting)
}

/// What `take_signal` can bring.
pub enum News {
    Signal(Taken),
    /// The child with this number was killed, which the thread stood in for after `vfork`.
    ChildEnded(i32),
    /// Another process wants something that only the emulator can do, see `process::take`.
    Request,
    /// No signal, but the call has ended with this much done, because the process was stopped.
    CallEnded(u32),
}

/// Takes the next signal that has a handler.
pub fn take_signal(thread: &'static Thread) -> Option<News> {
    match attend(thread, true) {
        Next::Handler(taken) => Some(News::Signal(taken)),
        Next::ChildEnded(pid) => Some(News::ChildEnded(pid)),
        Next::Request => Some(News::Request),
        Next::CallEnded(progress) => Some(News::CallEnded(progress)),
        _ => None,
    }
}

// --- Resting ------------------------------------------------------------------------------

/// Is the whole machine paused? Only changed with the process table locked.
static IS_PAUSED: Field<bool> = Field::new(false);
/// Do held threads have to leave their workers? Then their state is put back from a
/// copy, or never used again.
static IS_LEAVING: AtomicBool = AtomicBool::new(false);
/// Does the host want to know when threads come to rest?
static IS_WATCHED: AtomicBool = AtomicBool::new(false);
/// How many threads have not saved the memory of their process yet, see `save_memories`.
static SAVING: AtomicU32 = AtomicU32::new(0);

fn is_paused(process: &Process) -> bool {
    IS_PAUSED.get() || process.container().is_paused.get()
}

/// Does the thread have to stay as it is for now? If somebody debugs it, they decide what
/// becomes of it while its process is stopped.
fn must_rest(thread: &Thread) -> bool {
    let process = thread.process();
    let is_stopped = if thread.is_traced() { is_held(thread) } else { process.is_stopped() };
    is_stopped || is_paused(process) || is_being_copied(thread)
}

/// Does another thread copy the memory for `fork`? See `process::hold_others`.
fn is_being_copied(thread: &Thread) -> bool {
    thread.process().copier().is_some_and(|copier| !ptr::eq(copier, thread))
}

/// Does the thread write nothing into its memory until somebody lets it? With the process table
/// locked, and while another one copies the memory. So one that is woken comes to rest again.
pub fn leaves_memory_alone(thread: &'static Thread) -> bool {
    match thread.life() {
        Life::Running => thread.is_leaving(),
        // Its worker prepares the memory for it.
        Life::Starting => false,
        // The others have no worker, or rest in `attend`.
        _ => true,
    }
}

/// The thread has come to rest, or has ended. With the process table locked.
pub fn tell_copier(thread: &Thread) {
    if let Some(copier) = thread.process().copier() {
        copier.wake();
    }
}

/// Lets these threads go on after another one has copied the memory. With the process table locked.
pub fn go_on_after_copy(threads: impl Iterator<Item = &'static Thread>) {
    let mut needs_workers = false;
    for thread in threads {
        match thread.life() {
            Life::Held if !must_rest(thread) => thread.wake(),
            Life::Waiting => needs_workers = true,
            _ => {}
        }
    }
    if needs_workers {
        host::ring(host::WORKERS);
    }
}

fn is_held(thread: &Thread) -> bool {
    thread.trace.is_stopped() || thread.trace.listens()
}

/// Holds the current thread until there is something to do. The caller has to look
/// at everything again.
///
/// From the moment when others can see that the thread rests until somebody wakes it, it
/// changes nothing that matters. So the host can copy the memory without waiting for it to
/// fall asleep.
fn rest(mut table: process::Table, thread: &'static Thread) {
    let mut seen = thread.lie_down();
    thread.set_life(Life::Held);
    thread.process().report_stop(&mut table);
    tell_copier(thread);
    drop(table);
    report_rest();
    while !IS_LEAVING.load(SeqCst) {
        thread.stay_asleep(seen);
        if !thread.must_save.swap(false, SeqCst) {
            break;
        }
        host::save_memory();
        // Only one wakeup was for this. If there was another one, the thread gets up now.
        seen = seen.wrapping_add(1);
        thread.turn_over(seen);
        if SAVING.fetch_sub(1, SeqCst) == 1 {
            wake_one(&SAVING);
        }
    }
    if IS_LEAVING.load(SeqCst) {
        process::leave_program(thread, Then::Held);
    }
    let _table = process::lock();
    thread.get_up();
    thread.set_life(Life::Running);
}

/// Says that a thread has come to rest, has ended, or has left its worker. The host
/// looks for itself whether that was the last one. This uses no stack, because it is
/// also the last thing that a thread does in the kernel.
#[inline(always)]
pub fn report_rest() {
    if IS_WATCHED.load(SeqCst) {
        host::ring(host::PAUSED);
    }
}

fn set_paused(container: Option<&'static Container>, is_paused: bool) {
    match container {
        Some(container) => container.is_paused.set(is_paused),
        None => IS_PAUSED.set(is_paused),
    }
    update_watched();
}

fn update_watched() {
    let is_watched = IS_PAUSED.get() || container::CONTAINERS.iter().any(|container| container.is_paused.get());
    IS_WATCHED.store(is_watched, SeqCst);
}

/// Pauses all threads of a container, or of the whole machine.
pub fn pause(container: Option<&'static Container>) {
    let _table = process::lock();
    set_paused(container, true);
    for thread in in_scope(container) {
        if thread.life() == Life::Running && thread.process.get() != 0 {
            thread.raise();
        }
    }
    host::ring(host::PAUSED);
}

/// Can somebody save the memory of a parked thread, when the whole machine is paused? If not,
/// this one has to come back for that. With the process table locked.
fn has_saver(parked: &Thread) -> bool {
    let shares = |other: &&Thread| {
        !matches!(other.life(), Life::Free | Life::Condemned | Life::Parked)
            && other.process.get() != 0
            && other.process().memory() == parked.process().memory()
    };
    let is_there = thread::all().any(|other| shares(&other));
    if !is_there {
        parked.raise();
    }
    is_there
}

/// Do all threads rest? One that is ending closes files, and does not. Neither does one
/// that was woken a moment ago, even if it is about to rest again.
pub fn is_at_rest(container: Option<&'static Container>) -> bool {
    let _table = process::lock();
    let is_paused = container.map_or(IS_PAUSED.get(), |container| container.is_paused.get());
    is_paused
        && in_scope(container).all(|thread| match thread.life() {
            Life::Waiting => !may_start(thread),
            Life::Held => thread.is_asleep(),
            // One that was woken as it left gets another worker at once.
            Life::Parked => thread.is_asleep() && (container.is_some() || has_saver(thread)),
            life => matches!(life, Life::Saved | Life::Condemned),
        })
}

pub fn go_on(container: Option<&'static Container>) {
    let _table = process::lock();
    set_paused(container, false);
    for thread in in_scope(container) {
        if thread.life() == Life::Held && !must_rest(thread) {
            thread.wake();
        }
    }
    // Some may have been waiting for a worker.
    host::ring(host::WORKERS);
}

/// The threads that a pause is about. One that is ending has no process any more, so
/// it counts for every container.
fn in_scope(container: Option<&'static Container>) -> impl Iterator<Item = &'static Thread> {
    thread::all().filter(move |thread| {
        thread.life() != Life::Free
            && container
                .is_none_or(|container| thread.process.get() == 0 || thread.process().is_in(container))
    })
}

/// May the host start a worker for this thread now? During a pause, only new programs have
/// to wait. All others already have something in their memory, and come to rest as soon as
/// they have a worker. The parent waits for a child of `fork` anyway, and for the rest it
/// means that every memory has a thread that can save it. While another thread copies the memory
/// for `fork`, all of them wait.
pub fn may_start(thread: &Thread) -> bool {
    // What wakes a parked thread now is forgotten in a moment, like the thread itself.
    if IS_LEAVING.load(SeqCst) {
        return false;
    }
    !is_being_copied(thread) && (!is_paused(thread.process()) || thread.kind.get() != Kind::Program)
}

// --- Saving and setting back, see docs/saving.md --------------------------------------------

/// Has one thread of each process save the memory, while all of them rest. They do that at
/// the same time. Returns how many memories there are. That of a wasm program is not saved,
/// because it is of no use without the stack.
pub fn save_memories() -> usize {
    let _table = process::lock();
    clock::now(); // The clock goes on from here.
    let mut last = 0;
    for count in 0.. {
        // The next higher number, because a thread can stand in for a child, and more than
        // one process use the same memory.
        let held = thread::all().filter(|thread| {
            thread.life() == Life::Held && thread.process().is_emulated() && thread.process().memory() > last
        });
        let Some(thread) = held.min_by_key(|thread| thread.process().memory()) else { return count };
        last = thread.process().memory();
        SAVING.fetch_add(1, SeqCst);
        thread.must_save.store(true, SeqCst);
        thread.wake();
    }
    unreachable!()
}

/// Waits until all of them are done. The kernel thread does nothing else in the meantime,
/// because nothing may change.
pub fn wait_for_memories() {
    loop {
        match SAVING.load(SeqCst) {
            0 => return,
            left => sleep_while(&SAVING, left, -1),
        }
    }
}

/// For setting the machine back, while everything rests: all threads leave their workers.
pub fn leave_all() {
    let _table = process::lock();
    IS_LEAVING.store(true, SeqCst);
    thread::all().filter(|thread| thread.life() == Life::Held).for_each(Thread::wake);
}

/// After the memories have been replaced: every thread needs a new worker, and goes
/// on from what is in its memory. `last_pass` is the highest one that any worker has had,
/// so that none from before can ever enter the kernel again.
pub fn restart(last_pass: u32) {
    clock::go_on();
    let mut table = process::lock();
    IS_LEAVING.store(false, SeqCst);
    SAVING.store(0, SeqCst);
    set_paused(None, false);
    for thread in thread::all() {
        thread.lock_out(last_pass);
        thread.must_save.store(false, SeqCst);
        if thread.process.get() == 0 {
            // It had ended. Only its worker was left.
            thread.set_life(Life::Free);
        } else if matches!(thread.life(), Life::Held | Life::Saved) {
            thread.kind.set(Kind::Saved);
            thread.then.set(Then::Report);
            thread.set_life(Life::Waiting);
        }
    }
    process::end_wasm_programs(&mut table);
    drop(table);
    host::ring_anew();
}
