//! Debugging: a process decides when threads of other programs go on.
//!
//! This is what `ptrace` is for, see linux/ptrace.rs. Whoever debugs a thread is its tracer.
//! The thread stops whenever something happens to it: before it takes a signal, such as the one
//! from a breakpoint, after it has started another program, or when its whole process is
//! stopped. The tracer hears of that like a parent, with SIGCHLD and from `wait`. Then the
//! thread rests until the tracer lets it go on, see attention.rs. To see and change its memory
//! and its registers, the tracer asks it with requests.rs.
//!
//! On Linux, the tracer is a single thread. Here it is a process, because no debugger counts on
//! its other threads being refused.
//!
//! Everything here is only used with the process table locked.

use super::*;
use crate::heap;
use crate::signals::{CLD_EXITED, CLD_KILLED, CLD_STOPPED, CLD_TRAPPED, FROM_KERNEL, Origin, SI_USER, bit};
use core::ptr;

// What a thread can stop for besides signals. For all but the last one, the tracer has to ask
// with the option `1 << event`.
/// It has started a process with `fork`, one with `vfork`, or a thread.
pub(super) const FORK: i32 = 1;
pub(super) const VFORK: i32 = 2;
pub(super) const CLONE: i32 = 3;
/// It has started another program.
const EXEC: i32 = 4;
/// The child of a `vfork` has got a program of its own or has ended, so the thread goes on.
const VFORK_DONE: i32 = 5;
/// It is going to end.
const EXIT: i32 = 6;
/// The tracer has interrupted it, or its whole process is stopped.
const STOP: i32 = 128;

/// An option: a stop at a call says 0x80 more than SIGTRAP, so that nobody takes it for a signal.
const MARKS_CALLS: u32 = 1;
const CALL_MARK: i32 = 0x80;
/// An option: the thread does not live longer than its tracer.
const EXIT_KILL: u32 = 1 << 20;
/// All options that there are.
pub const TRACE_OPTIONS: u32 = 0xff | EXIT_KILL;

/// How many threads can have ended before their tracer asks for the first one.
const MOST_ENDS: usize = 512;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
enum Reason {
    /// The thread is not stopped.
    None = 0,
    /// It has taken a signal, and nothing has come of that yet.
    Signal,
    /// One of the events above.
    Event,
    /// Its whole process is stopped. This is how those hear of it who have not said that they
    /// want to know about events.
    Group,
    /// It is not stopped any more, and gets the signal now.
    Passed,
}

/// Where the thread is with its call, for tracers that want to stop there.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
enum Call {
    /// It makes none, or nobody wants to know.
    None = 0,
    /// It has to stop before it makes one.
    Begins,
    /// It is stopped for that, or goes on now.
    Begun,
    /// It makes the call, maybe not for the first time: a pause can interrupt it.
    Made,
    /// It has to stop, because the call is over.
    Over,
    /// The same, but a signal has interrupted it.
    Interrupted,
}

/// What a tracer reads about a stop at a call.
#[derive(Clone, Copy)]
pub enum AtCall {
    Before,
    /// If it was interrupted: which error Linux has as the result until it is clear whether the
    /// call is made again.
    After(Option<i32>),
}

/// Why a thread is stopped.
#[derive(Clone, Copy)]
struct Stop {
    reason: Reason,
    /// Every stop has a signal. For an event, that is usually SIGTRAP, and the event is above it:
    /// `signal | event << 8`. `wait` says it like this too.
    code: i32,
    origin: Origin,
    /// What belongs to the event, such as the number of a new process.
    message: u64,
}

impl Stop {
    const NONE: Self = Self { reason: Reason::None, code: 0, origin: Origin::NONE, message: 0 };
}

/// What a thread knows about its tracer. All zeros if it has none.
pub struct Trace {
    /// Index + 1 of the process, or 0.
    tracer: Field<u32>,
    /// The tracer has used PTRACE_SEIZE. So it can interrupt the thread, and hears of a stop of
    /// the whole process as an event.
    is_seized: Field<bool>,
    options: Field<u32>,
    stop: Field<Stop>,
    /// Does `wait` still have to tell of the stop?
    is_news: Field<bool>,
    /// Does it run only one instruction at a time?
    steps: Field<bool>,

    /// Does it stop before and after each call?
    stops_at_calls: Field<bool>,
    call: Field<Call>,
    /// While it is stopped at a call.
    at_call: Field<Option<AtCall>>,
    /// Its whole process is stopped, and the tracer has left it like that with PTRACE_LISTEN.
    listens: Field<bool>,

    /// An event that it did not stop for yet, or 0, as in `Stop::code`, and what belongs to it.
    event: Field<i32>,
    message: Field<u64>,
    /// The tracer wants it to stop, with PTRACE_INTERRUPT.
    is_interrupted: Field<bool>,
    /// The tracer has heard that the whole process is stopped. From then on, it decides
    /// whether this thread runs all the same.
    knows_of_stop: Field<bool>,
    /// What it said when it ended by itself, as `wait` returns it.
    status: Field<i32>,

    /// The signal that it ends with after it has told its tracer, or 0.
    dies_of: Field<i32>,

    /// Its next `fork` stands for a `vfork`, see `begin_vfork`.
    forks_for_vfork: Field<bool>,
    /// The child that it waits for after that: index + 1 and number, or zeros.
    child: Field<(u32, i32)>,
}

/// How far a thread goes on.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum GoOn {
    Freely,
    OneStep,
    /// To the next call, or to the end of the one that it makes.
    ToCall,
}

impl Trace {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self = Self {
        tracer: Field::new(0),
        is_seized: Field::new(false),
        options: Field::new(0),
        stop: Field::new(Stop::NONE),
        is_news: Field::new(false),
        steps: Field::new(false),
        stops_at_calls: Field::new(false),
        call: Field::new(Call::None),
        at_call: Field::new(None),
        listens: Field::new(false),
        event: Field::new(0),
        message: Field::new(0),
        is_interrupted: Field::new(false),
        knows_of_stop: Field::new(false),
        status: Field::new(0),
        dies_of: Field::new(0),
        forks_for_vfork: Field::new(false),
        child: Field::new((0, 0)),
    };

    /// `options` are only for those who use PTRACE_SEIZE.
    fn begin(&self, tracer: &Process, seized_with: Option<u32>) {
        self.end();
        self.tracer.set(tracer.number());
        self.is_seized.set(seized_with.is_some());
        self.options.set(seized_with.unwrap_or(0));
    }

    pub fn end(&self) {
        self.tracer.set(0);
        self.is_seized.set(false);
        self.options.set(0);
        self.stop.set(Stop::NONE);
        self.is_news.set(false);
        self.steps.set(false);
        self.stops_at_calls.set(false);
        self.call.set(Call::None);
        self.at_call.set(None);
        self.listens.set(false);
        self.event.set(0);
        self.message.set(0);
        self.is_interrupted.set(false);
        self.knows_of_stop.set(false);
        self.status.set(0);
        self.dies_of.set(0);
        self.forks_for_vfork.set(false);
    }

    fn wants(&self, event: i32) -> bool {
        self.tracer.get() != 0 && self.options.get() & 1 << event != 0
    }

    fn is_by(&self, tracer: &Process) -> bool {
        self.tracer.get() == tracer.number()
    }

    /// The number of the tracer, as programs know it, or 0.
    pub fn tracer_pid(&self) -> i32 {
        match self.tracer.get() {
            0 => 0,
            tracer => at(tracer).pid.get(),
        }
    }

    /// Is there something that it did not stop for yet?
    pub fn has_event(&self) -> bool {
        self.event.get() != 0
    }

    fn set_event(&self, event: i32, message: i32) {
        self.event.set(SIGTRAP | event << 8);
        self.message.set(message as u64);
    }

    /// Is the whole process stopped, and the tracer does not know it yet?
    fn has_group_news(&self, thread: &Thread) -> bool {
        thread.process().is_stopped() && !self.knows_of_stop.get()
    }

    /// Does the thread rest with its process, because its tracer has said so?
    pub fn listens(&self) -> bool {
        self.listens.get()
    }

    /// Does the thread rest until its tracer lets it go on?
    pub fn is_stopped(&self) -> bool {
        matches!(self.stop.get().reason, Reason::Signal | Reason::Event | Reason::Group)
    }

    /// Lets the thread go on. Only if it was stopped for a signal, it can get one now: the same
    /// one, or another one that the tracer sends in its place.
    fn go_on(&self, signal: i32, how: GoOn) {
        let mut stop = self.stop.get();
        if stop.reason != Reason::Signal || signal == 0 {
            stop = Stop::NONE;
        } else {
            if signal != stop.code {
                let tracer = at(self.tracer.get());
                let uid = tracer.user.lock().uid;
                stop.origin = Origin { code: SI_USER, pid: tracer.pid.get(), uid, ..Origin::NONE };
            }
            (stop.reason, stop.code) = (Reason::Passed, signal);
        }
        self.stop.set(stop);
        self.is_news.set(false);
        self.at_call.set(None);
        self.steps.set(how == GoOn::OneStep);
        self.stops_at_calls.set(how == GoOn::ToCall);
    }
}

// --- What the thread itself does -------------------------------------------------------------

impl Thread {
    /// Does somebody debug it? Not while it stands in for the child of a `vfork`: that is
    /// another process, and the tracer has to wait like the parent does.
    pub fn is_traced(&self) -> bool {
        self.trace.tracer.get() != 0 && !self.process().is_borrowing()
    }

    /// Does it run only one instruction before it asks for the next signal?
    pub fn steps(&self) -> bool {
        self.trace.steps.get() && self.is_traced()
    }

    /// Does it stop before and after each call?
    pub fn stops_at_calls(&self) -> bool {
        self.trace.stops_at_calls.get() && self.is_traced()
    }

    /// The thread has a last call to make, or a signal ends it. Returns whether it has to stop first.
    fn note_exit(&self, status: i32) -> bool {
        let wants = self.is_traced() && self.trace.wants(EXIT);
        if wants {
            self.trace.set_event(EXIT, status);
            self.trace.call.set(Call::Begun);
            self.raise();
        }
        wants
    }

    /// A signal is going to end the process. If the tracer wants to see the thread before that, this
    /// happens later, see `takes_death`.
    pub fn defers_death(&self, signal: i32) -> bool {
        let defers = signal != SIGKILL && self.note_exit(signal);
        if defers {
            self.trace.dies_of.set(signal);
        }
        defers
    }

    /// The signal that the thread has told its tracer about, and that ends the process now.
    pub fn takes_death(&self) -> Option<i32> {
        Some(self.trace.dies_of.replace(0)).filter(|&signal| signal != 0)
    }

    /// The thread is going to make a call, or that is over. Returns whether it has to stop.
    fn note_call(&self, is_over: bool) -> bool {
        let trace = &self.trace;
        if !self.stops_at_calls() || !is_over && trace.call.get() == Call::Made {
            return false;
        }
        trace.call.set(if is_over { Call::Over } else { Call::Begins });
        self.raise();
        true
    }

    /// The thread was stopped before a call. Is it time to make that now?
    pub fn begins_call(&self) -> bool {
        let trace = &self.trace;
        let is_begun = trace.call.get() == Call::Begun;
        if is_begun {
            trace.call.set(if trace.stops_at_calls.get() { Call::Made } else { Call::None });
        }
        is_begun
    }

    /// Does it have to stop for something else than a signal, or did it only just go on?
    pub fn has_to_stop(&self) -> bool {
        let trace = &self.trace;
        let is_reason = trace.event.get() != 0
            || trace.is_interrupted.get()
            || !matches!(trace.call.get(), Call::None | Call::Made)
            || trace.stop.get().reason != Reason::None
            || self.process().is_stopped() && !trace.knows_of_stop.get();
        is_reason && self.is_traced()
    }

    /// The signal that the thread was stopped for, or another one, if the tracer lets it have
    /// that. If the thread blocks it by now, it has to wait again.
    pub fn take_passed_signal(&self) -> Option<(i32, Origin)> {
        let Stop { reason: Reason::Passed, code: signal, origin, .. } = self.trace.stop.get() else {
            return None;
        };
        self.trace.stop.set(Stop::NONE);
        if self.blocked() & bit(signal) == 0 {
            return Some((signal, origin));
        }
        let _ = self.pending.add(signal, origin);
        None
    }

    /// The thread has just started another program. The tracer hears of that before the program
    /// does anything. `tid` is the number that the thread had before.
    pub(super) fn trace_exec(&self, tid: i32) {
        let trace = &self.trace;
        if trace.tracer.get() == 0 {
            return;
        }
        trace.call.set(if trace.stops_at_calls.get() { Call::Over } else { Call::None });
        if trace.wants(EXEC) {
            trace.set_event(EXEC, tid);
        } else if !trace.is_seized.get() {
            let process = self.process();
            let uid = process.user.lock().uid;
            let origin = Origin { code: SI_USER, pid: process.pid.get(), uid, ..Origin::NONE };
            let _ = self.pending.add(SIGTRAP, origin);
        }
    }

    /// The thread has started another one, or a process. If the tracer wants to know about that, it
    /// gets the new one, too, which stops before it does anything.
    pub(super) fn trace_new(&self, new: &Thread, event: i32) {
        let trace = &self.trace;
        if !trace.wants(event) || !self.is_traced() {
            return;
        }
        trace.set_event(event, new.tid.get());
        self.raise();
        new.trace.tracer.set(trace.tracer.get());
        new.trace.is_seized.set(trace.is_seized.get());
        new.trace.options.set(trace.options.get());
        if trace.is_seized.get() {
            new.trace.is_interrupted.set(true);
        } else {
            let _ = new.pending.add(SIGSTOP, Origin::NONE);
        }
    }

    /// After a `vfork`, the thread itself stands in for the child. But if the tracer wants to know
    /// about it, it wants to debug both. So the emulator hears that this is not possible, and
    /// calls `fork`. The thread waits all the same, until the child needs its parent no more.
    pub(super) fn begin_vfork(&self) -> Result<()> {
        let is_followed = self.is_traced() && self.trace.wants(VFORK);
        self.trace.forks_for_vfork.set(is_followed);
        if is_followed { Err(Error(ENOSYS)) } else { Ok(()) }
    }

    /// Is this `fork` one of those? Only asks once.
    pub(super) fn ends_vfork(&self) -> bool {
        self.trace.forks_for_vfork.replace(false)
    }

    pub(super) fn wait_for_child(&self, child: &Process) {
        self.trace.child.set((child.number(), child.pid.get()));
        self.raise();
    }

    /// Does it still have to wait for the child of such a `vfork`?
    pub fn waits_for_child(&self) -> bool {
        let (number, pid) = self.trace.child.get();
        if number == 0 {
            return false;
        }
        let child = at(number);
        if child.pid.get() == pid && child.state.get() == State::Running && !child.has_own_program.get() {
            return true;
        }
        self.trace.child.set((0, 0));
        if self.trace.wants(VFORK_DONE) {
            self.trace.set_event(VFORK_DONE, pid);
        }
        false
    }

    /// The thread was told to do one step, and has got to the first instruction of a handler.
    pub(super) fn trace_handler(&self) {
        self.trace.event.set(SIGTRAP);
        self.raise();
    }

    /// The whole process stops once more, or goes on. The tracer has to hear of the next stop.
    pub(super) fn forget_stop(&self) {
        if self.trace.knows_of_stop.replace(false) {
            self.raise();
        }
        if self.trace.listens.replace(false) {
            self.trace.is_interrupted.set(true);
            self.raise();
        }
    }

    /// What `wait` returns for this thread if it ends by itself.
    pub(super) fn note_status(&self, status: i32) {
        self.trace.status.set(status);
    }
}

impl Table {
    /// Stops the current thread, and tells its tracer.
    fn stop_thread(&mut self, thread: &'static Thread, stop: Stop) {
        thread.trace.stop.set(stop);
        thread.trace.is_news.set(true);
        let with_all = stop.reason == Reason::Group || stop.code >> 8 == STOP;
        let origin = Origin {
            code: if with_all { CLD_STOPPED } else { CLD_TRAPPED },
            pid: thread.tid.get(),
            uid: thread.process().user.lock().uid,
            status: stop.code & 0x7f,
            ..Origin::NONE
        };
        self.tell_of_stop(at(thread.trace.tracer.get()), origin);
    }

    /// Stops the current thread because it has taken a signal.
    pub fn stop_for_signal(&mut self, thread: &'static Thread, signal: i32, origin: Origin) {
        self.stop_thread(thread, Stop { reason: Reason::Signal, code: signal, origin, message: 0 });
    }

    /// Stops the current thread if it has done something that its tracer wants to know.
    pub fn stop_for_event(&mut self, thread: &'static Thread) -> bool {
        let trace = &thread.trace;
        let (code, message) = (trace.event.replace(0), trace.message.replace(0));
        if code != 0 {
            self.stop_with(thread, code, message);
        }
        code != 0
    }

    /// Stops the current thread if it is before or after a call. `has_signal` says whether there is
    /// something that interrupts a call: then that is over for now.
    pub fn stop_at_call(&mut self, thread: &'static Thread, has_signal: bool) -> bool {
        const ERESTARTSYS: i32 = 512;
        /// What Linux has as the message of such a stop.
        const ENTRY: u64 = 1;
        const EXIT: u64 = 2;
        let trace = &thread.trace;
        let interrupts = has_signal || trace.is_interrupted.get() || trace.has_group_news(thread);
        if trace.call.get() == Call::Made && interrupts {
            trace.call.set(Call::Interrupted);
        }
        let (at, next) = match trace.call.get() {
            Call::Begins => (AtCall::Before, Call::Begun),
            Call::Over => (AtCall::After(None), Call::None),
            Call::Interrupted if thread.never_restarts.get() => (AtCall::After(Some(EINTR)), Call::None),
            Call::Interrupted => (AtCall::After(Some(ERESTARTSYS)), Call::None),
            _ => return false,
        };
        trace.call.set(next);
        if !trace.stops_at_calls.get() {
            return true;
        }
        let is_marked = trace.options.get() & MARKS_CALLS != 0;
        let code = if is_marked { SIGTRAP | CALL_MARK } else { SIGTRAP };
        trace.at_call.set(Some(at));
        self.stop_with(thread, code, if matches!(at, AtCall::Before) { ENTRY } else { EXIT });
        true
    }

    /// Stops the current thread if its whole process is stopped, or if the tracer has interrupted
    /// it.
    pub fn stop_with_all(&mut self, thread: &'static Thread) -> bool {
        let (trace, process) = (&thread.trace, thread.process());
        if !trace.has_group_news(thread) && !trace.is_interrupted.get() {
            return false;
        }
        let is_stopped = process.is_stopped();
        trace.knows_of_stop.set(is_stopped);
        trace.is_interrupted.set(false);
        let code = if is_stopped { process.stopped_by.get() } else { SIGTRAP };
        if trace.is_seized.get() {
            self.stop_with(thread, code | STOP << 8, 0);
        } else {
            self.stop_thread(thread, Stop { reason: Reason::Group, code, ..Stop::NONE });
        }
        true
    }

    fn stop_with(&mut self, thread: &'static Thread, code: i32, message: u64) {
        let uid = thread.process().user.lock().uid;
        let origin = Origin { code, pid: thread.tid.get(), uid, ..Origin::NONE };
        self.stop_thread(thread, Stop { reason: Reason::Event, code, origin, message });
    }
}

// --- What the tracer does ----------------------------------------------------------------------

/// The number of a thread, also while it stands in for the child of a `vfork`.
fn own_tid(thread: &Thread) -> i32 {
    let mut tid = thread.tid.get();
    let mut process = thread.process();
    while let Some(lender) = process.lender() {
        tid = process.lender.get().tid;
        process = lender;
    }
    tid
}

/// The process that the thread belongs to, also while it stands in for a child.
fn owner(thread: &Thread) -> &'static Process {
    let process = thread.process();
    process.lenders().last().unwrap_or(process)
}

fn traced_by(tracer: &Process) -> impl Iterator<Item = &'static Thread> {
    let number = tracer.number();
    thread::all().filter(move |thread| thread.trace.tracer.get() == number)
}

/// The process that the current thread belongs to wants its parent to debug it.
pub fn ask_for_tracer(thread: &'static Thread) -> Result<()> {
    let _table = lock();
    let process = thread.process();
    let is_traced = match process.is_borrowing() {
        true => process.wants_tracer.get(),
        false => thread.trace.tracer.get() != 0,
    };
    let parent = process.parent.get();
    if parent == 0 || is_traced || !may_trace_child(at(parent), process) {
        return Err(Error(EPERM));
    }
    if process.is_borrowing() {
        // The thread belongs to the parent itself. The child gets its own with its program.
        process.wants_tracer.set(true);
    } else if at(parent).state.get() == State::Running {
        thread.trace.begin(at(parent), None);
    }
    Ok(())
}

/// A child that can do more than its parent does not become a tool of that.
fn may_trace_child(parent: &Process, child: &Process) -> bool {
    let permitted = child.user.lock().permitted;
    let parent = parent.user.get();
    permitted & !parent.permitted == 0 || parent.can(users::SYS_PTRACE)
}

/// The current process begins to debug a thread. Without PTRACE_SEIZE, the thread stops at once.
pub fn attach(tid: i32, seize_with: Option<u32>) -> Result<()> {
    let mut table = lock();
    let tracer = thread::current().process();
    let found = all_in(tracer.container()).find_map(|process| {
        let thread = process.thread(tid);
        (thread.is_some() || process.pid.get() == tid).then_some((process, thread))
    });
    let (process, thread) = found.ok_or(Error(ESRCH))?;
    let is_free = |thread: &&Thread| {
        thread.trace.tracer.get() == 0 && ptr::eq(owner(thread), process) && process.is_emulated()
    };
    let thread = thread.filter(is_free).ok_or(Error(EPERM))?;
    let is_running = process.state.get() == State::Running && !ptr::eq(process, tracer);
    if !is_running || !Look::of(process, Some(thread), tid).may_trace() {
        return Err(Error(EPERM));
    }
    thread.trace.begin(tracer, seize_with);
    if seize_with.is_none() {
        let _ = table.send(process, Some(thread), SIGSTOP, FROM_KERNEL);
    }
    // If it rests together with its process, the tracer has to hear of that.
    thread.raise();
    Ok(())
}

/// A thread that the current process debugs.
fn find_traced(tid: i32) -> Result<&'static Thread> {
    traced_by(thread::current().process()).find(|thread| own_tid(thread) == tid).ok_or(Error(ESRCH))
}

/// The same, but only while the thread is stopped.
pub(super) fn find_stopped(tid: i32) -> Result<&'static Thread> {
    find_traced(tid).ok().filter(|thread| thread.trace.is_stopped()).ok_or(Error(ESRCH))
}

/// Does something with a thread that the current process debugs, while that is stopped.
pub fn with_stopped<T>(
    tid: i32,
    act: impl FnOnce(&mut Table, &'static Thread) -> Result<T>,
) -> Result<T> {
    let mut table = lock();
    let thread = find_stopped(tid)?;
    act(&mut table, thread)
}

/// Stops a thread that the current process debugs, whatever it does. If it is stopped already, it
/// will stop once more.
pub fn interrupt(tid: i32) -> Result<()> {
    let _table = lock();
    let thread = find_traced(tid)?;
    if !thread.trace.is_seized.get() {
        return Err(Error(EIO));
    }
    thread.trace.is_interrupted.set(true);
    thread.raise();
    Ok(())
}

/// Ends the process of a thread that the current process debugs.
pub fn kill_traced(tid: i32) -> Result<()> {
    let mut table = lock();
    let process = owner(find_traced(tid)?);
    process.begin_end(&mut table, SIGKILL);
    Ok(())
}

/// For whoever has the thread from `with_stopped`.
impl Thread {
    pub fn go_on(&self, signal: i32, how: GoOn) {
        if self.trace.at_call.get().is_some() && signal != 0 {
            // Nothing was taken here that it could get now, so this is a new one.
            let _ = self.pending.add(signal, Origin::NONE);
        }
        self.trace.go_on(signal, how);
        self.raise();
    }

    /// Leaves the thread stopped together with its process, but as if it was not the tracer who
    /// holds it. So SIGCONT can come in, and the tracer hears of that.
    pub fn listen(&self) -> Result<()> {
        let trace = &self.trace;
        if !trace.is_seized.get() || trace.stop.get().code >> 8 != STOP {
            return Err(Error(EIO));
        }
        trace.go_on(0, GoOn::Freely);
        if self.process().is_stopped() {
            trace.listens.set(true);
        } else {
            trace.is_interrupted.set(true);
        }
        self.raise();
        Ok(())
    }

    /// `None` if it is stopped for something else.
    pub fn at_call(&self) -> Option<AtCall> {
        self.trace.at_call.get()
    }

    pub fn set_trace_options(&self, options: u32) {
        self.trace.options.set(options);
    }

    pub fn stop_message(&self) -> u64 {
        self.trace.stop.get().message
    }

    /// The signal that the thread is stopped for, and where it comes from. Nobody knows that if
    /// the whole process is stopped.
    pub fn stop_signal(&self) -> Result<(i32, Origin)> {
        match self.trace.stop.get() {
            Stop { reason: Reason::Group, .. } => Err(Error(EINVAL)),
            stop => Ok((stop.code & 0x7f, stop.origin)),
        }
    }

    pub fn set_stop_signal(&self, signal: i32, origin: Origin) -> Result<()> {
        self.stop_signal()?;
        let stop = self.trace.stop.get();
        let code = if stop.reason == Reason::Signal { signal } else { stop.code };
        self.trace.stop.set(Stop { code, origin, ..stop });
        Ok(())
    }
}

impl Table {
    /// Nobody debugs the thread any more. It goes on by itself, and can get a signal as with
    /// `Trace::go_on`.
    pub fn end_trace(&mut self, thread: &'static Thread, signal: i32) {
        thread.trace.go_on(signal, GoOn::Freely);
        let stop = thread.trace.stop.get();
        thread.trace.end();
        if stop.reason == Reason::Passed {
            let _ = thread.pending.add(stop.code, stop.origin);
        }
        thread.raise();
    }

    /// A process has ended, so it debugs nobody any more.
    pub(super) fn end_traces_of(&mut self, tracer: &Process) {
        for thread in traced_by(tracer) {
            if thread.trace.options.get() & EXIT_KILL != 0 {
                owner(thread).begin_end(self, SIGKILL);
            }
            // The thread can have left already.
            if thread.trace.is_by(tracer) {
                // A signal that the tracer has not heard of is still for the thread.
                let is_news = thread.trace.is_news.get();
                self.end_trace(thread, if is_news { thread.trace.stop.get().code } else { 0 });
            }
        }
        for process in all().filter(|process| process.tracer_of_first.get() == tracer.number()) {
            process.tracer_of_first.set(0);
        }
        tracer.forget_ends();
    }

    /// The thread has just started a program that can do more than the one before. While somebody
    /// debugs a process, that does not happen, see `is_watched`. But they could have begun in
    /// between.
    pub(super) fn check_tracer(&mut self, thread: &'static Thread, is_secure: bool) {
        if is_secure && is_weak(thread.trace.tracer.get()) {
            self.end_trace(thread, 0);
        }
    }

    /// The same for the child of a `vfork`, which gets a thread of its own with its program. It
    /// may have asked for a tracer before.
    pub(super) fn trace_child(&mut self, thread: &'static Thread, is_secure: bool) {
        let child = thread.process();
        let parent = child.parent.get();
        if child.wants_tracer.replace(false) && parent != 0 {
            thread.trace.begin(at(parent), None);
            self.check_tracer(thread, is_secure);
            thread.trace_exec(thread.tid.get());
        }
    }
}

/// This process has a program of its own now, or has ended. If a thread waits for that, it goes on.
/// With the table locked.
pub(super) fn wake_parent_of(process: &Process) {
    let waits = |thread: &&Thread| thread.trace.child.get().0 == process.number();
    if let Some(parent) = thread::all().find(waits) {
        parent.wake();
    }
}

/// Is this a tracer that cannot look into every program?
fn is_weak(tracer: u32) -> bool {
    tracer != 0 && !at(tracer).user.lock().can(users::SYS_PTRACE)
}

impl Process {
    /// Does one of its threads have a tracer that cannot look into every program? Such a process
    /// gets no more rights with another program, because the tracer would have them too.
    pub(super) fn is_watched(&self) -> bool {
        let _table = lock();
        self.threads().any(|thread| is_weak(thread.trace.tracer.get()))
            || self.wants_tracer.get() && is_weak(self.parent.get())
    }

    /// Is a thread of this process debugged by the parent? Then that hears of stops as a tracer,
    /// and not a second time as the parent.
    pub(super) fn is_traced_by_parent(&self) -> bool {
        let parent = self.parent.get();
        parent != 0 && self.threads().any(|thread| thread.trace.tracer.get() == parent)
    }
}

// --- Waiting -------------------------------------------------------------------------------------

/// A debugged thread that has ended, until its tracer asks. Processes that have ended are only
/// here if the tracer is not the parent.
pub struct End {
    next: *mut End,
    tid: i32,
    group: i32,
    uid: u32,
    status: i32,
}

impl Which {
    fn includes_thread(self, thread: &Thread) -> bool {
        let process = owner(thread);
        match self {
            Which::Process(pid) => own_tid(thread) == pid,
            Which::Exactly(_) => own_tid(thread) == process.pid.get() && self.includes(process),
            _ => self.includes(process),
        }
    }

    fn includes_end(self, end: &End) -> bool {
        match self {
            Which::Any => true,
            Which::Process(pid) => end.tid == pid,
            Which::Exactly(_) => false,
            Which::Group(group) => end.group == group,
        }
    }
}

impl Process {
    /// What `wait` can say about threads that this process debugs. The error means that there are
    /// none that it could wait for.
    pub(super) fn report_traced(&self, which: Which, options: u32) -> Result<Option<Report>> {
        let mut is_tracing = false;
        for thread in traced_by(self).filter(|thread| which.includes_thread(thread)) {
            is_tracing = true;
            let trace = &thread.trace;
            if !trace.is_stopped() || !trace.is_news.get() {
                continue;
            }
            trace.is_news.set(options & WNOWAIT != 0);
            let process = thread.process();
            return Ok(Some(Report {
                pid: thread.tid.get(),
                uid: process.user.lock().uid,
                status: trace.stop.get().code << 8 | STOPPED,
                run_time: process.earlier_run_time.get(),
                is_traced: true,
            }));
        }
        let mut place = self.ends.address();
        while let Some(end) = unsafe { (*place).as_ref() } {
            if options & WEXITED != 0 && which.includes_end(end) {
                let &End { tid: pid, uid, status, .. } = end;
                if options & WNOWAIT == 0 {
                    unsafe { release_end(place) };
                }
                return Ok(Some(Report { pid, uid, status, run_time: 0, is_traced: true }));
            }
            is_tracing |= which.includes_end(end);
            place = unsafe { &raw mut (**place).next };
        }
        let mut has_other_threads =
            all().filter(|process| process.tracer_of_first.get() == self.number());
        if is_tracing || has_other_threads.any(|process| which.includes(process)) {
            Ok(None)
        } else {
            Err(Error(ECHILD))
        }
    }

    fn forget_ends(&self) {
        while !self.ends.get().is_null() {
            unsafe { release_end(self.ends.address()) };
        }
    }

    /// Returns whether there was room.
    fn add_end(&self, end: End) -> bool {
        let mut place = self.ends.address();
        for _ in 0..MOST_ENDS {
            if !unsafe { *place }.is_null() {
                place = unsafe { &raw mut (**place).next };
                continue;
            }
            let Ok(block) = heap::allocate(size_of::<End>()) else { return false };
            unsafe {
                block.cast::<End>().write(end);
                *place = block.cast();
            }
            return true;
        }
        false
    }
}

/// # Safety
/// There is one at this place of a list.
unsafe fn release_end(place: *mut *mut End) {
    unsafe {
        let end = *place;
        *place = (*end).next;
        heap::release(end.cast(), size_of::<End>());
    }
}

impl Table {
    /// A thread is about to leave its process for good. As on Linux, the first one only counts as
    /// ended when all others have too.
    pub(super) fn tell_tracer_of_end(&mut self, thread: &Thread) {
        let (tracer, process) = (thread.trace.tracer.get(), thread.process());
        if tracer == 0 {
            return;
        }
        if thread.tid.get() == process.pid.get() {
            // The parent waits for the process anyway.
            let is_parent = tracer == process.parent.get();
            process.tracer_of_first.set(if is_parent { 0 } else { tracer });
            return;
        }
        let status = if process.is_ending() { process.status.get() } else { thread.trace.status.get() };
        self.add_end(at(tracer), process, thread.tid.get(), status);
    }

    /// A process has ended. If its parent does not debug it, whoever does it hears of that too.
    pub(super) fn tell_tracer_of_process(&mut self, process: &Process) {
        let tracer = process.tracer_of_first.replace(0);
        if tracer != 0 {
            self.add_end(at(tracer), process, process.pid.get(), process.status.get());
        }
    }

    fn add_end(&mut self, tracer: &'static Process, process: &Process, tid: i32, status: i32) {
        let uid = process.user.lock().uid;
        if !tracer.signals.ignores_children() {
            tracer.add_end(End { next: ptr::null_mut(), tid, group: process.group.get(), uid, status });
        }
        let by_signal = status & 0x7f;
        let origin = Origin {
            code: if by_signal == 0 { CLD_EXITED } else { CLD_KILLED },
            pid: tid,
            uid,
            status: if by_signal == 0 { status >> 8 } else { by_signal },
            ..Origin::NONE
        };
        let _ = self.send(tracer, None, SIGCHLD, origin);
        self.wake_parent(tracer);
    }
}

/// What the current thread is going to do.
pub enum Doing {
    Call,
    CallIsOver,
    /// The status, as `wait` returns it.
    Exit(i32),
}

/// Returns whether it has to stop first.
pub fn announce(thread: &'static Thread, doing: Doing) -> bool {
    let _table = lock();
    match doing {
        Doing::Call => thread.note_call(false),
        Doing::CallIsOver => thread.note_call(true),
        Doing::Exit(status) => thread.note_exit(status),
    }
}
