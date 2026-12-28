//! The threads that programs run on: entering the kernel, leaving it, sleeping
//! in it, and being stopped.
//!
//! The browser can stop a worker at any moment. That is how a wasm program that is
//! stuck in a loop gets killed. But a worker that is stopped halfway through a
//! kernel call would leave locks held and lists half changed. So a thread says
//! when it enters and leaves the kernel, in its `state`:
//!
//! - Outside the kernel, another thread may condemn it. A condemned thread can
//!   never enter the kernel again, so whoever condemned it can clean up after it
//!   right away, without waiting for the browser to stop the worker.
//! - Inside the kernel, it is only told that there is a signal. It deals with
//!   the signal itself when it leaves, or when it would go to sleep.
//!
//! Both sides change `state` with one atomic operation, so there is no gap
//! between looking and acting.
//!
//! Emulated programs look at a flag in the shared memory all the time. So nobody
//! has to condemn them: they come in by themselves, see attention.rs.

use crate::abi::{EAGAIN, EINTR, SIGKILL};
use crate::clock::{self, RunTime};
use crate::file_system::Time;
use crate::linux::seccomp::Filters;
use crate::parking::Parking;
use crate::process::{self, Process, Requests, Trace};
use crate::settings::ThreadSettings;
use crate::signals::{Pending, UNSTOPPABLE, bit};
use crate::sync::{Field, Guard, Lock, gap, sleep_while, wake_one};
use crate::{Error, Result, attention, heap, host, program};
use core::arch::wasm32::unreachable;
use core::arch::{asm, global_asm};
use core::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering::SeqCst};

/// Threads of all programs in the machine together. Slot 0 stands for the host,
/// see [`HOST`].
pub const MAX_THREADS: usize = 512;

/// The stack for Rust code of the kernel. The largest calls need 20 to 30 KB of it, because
/// paths have 4 KB each.
pub const STACK_SIZE: usize = 65536;

/// How much of it a call has to find when it begins. The rest is for signal handlers, which run
/// in the middle of a call and make calls as well. Each keeps up to 144 bytes, so there is
/// enough for more than one handler for each of the 64 signals.
const STACK_FOR_CALL: usize = 48 << 10;

/// How often to look for a wakeup before really going to sleep. Falling asleep and being
/// woken takes ten microseconds or more, and the most looks take about as long. Programs
/// that pass data back and forth often do not have to sleep at all this way.
const MOST_LOOKS: u32 = 16_000;
/// Threads that wait for longer do not waste their time with looking.
const FEWEST_LOOKS: u32 = 500;
/// If somebody woke the thread this soon, it would have been enough to look for longer.
const SHORT_WAIT: Time = 15_000;

// Flags in `Thread::state`. The rest of the number is the pass.
const IN_KERNEL: u32 = 1;
/// There is something that the thread has to look at, see attention.rs.
const SIGNAL: u32 = 2;
const CONDEMNED: u32 = 4;
const PASS: u32 = 1 << 8;

/// A thread of a program, from its start to its end. All zeros is an empty slot.
#[repr(C, align(64))]
pub struct Thread {
    /// Flags, plus the number of the pass that the worker must have. A thread can
    /// get another worker while the old one is still being stopped. The old one has
    /// an old pass, so it can never enter the kernel through this slot.
    state: AtomicU32,
    /// Goes up every time the thread is woken. A sleeping thread waits for that.
    wakeups: AtomicU32,
    /// Index + 1 of the process that this thread belongs to, or 0. Only changed
    /// with the process table locked. The thread itself can read it without.
    pub process: Field<u32>,
    /// The process number, or 0. Changes together with `process`.
    pub pid: Field<i32>,
    /// The thread's own number. For the first thread, that is the process number.
    pub tid: Field<i32>,
    /// The number of the container. It stays when the process is gone, because the flag
    /// of this thread is in the shared memory of its container.
    container: Field<u32>,
    /// Where the emulator keeps the state of this thread, or 0.
    pub cpu: Field<u32>,
    pub settings: Lock<ThreadSettings>,
    /// Which calls it may make.
    pub filters: Filters,

    // Only used by the thread itself. A call that waits keeps here what it has to
    // know if it is interrupted by a pause and made again. The end of every call
    // that is not interrupted clears all of it, and so does a signal for a handler.
    /// How much of a call is already done, such as the bytes of a large write. A
    /// call that is interrupted halfway sets this and returns EINTR.
    pub progress: Field<u32>,
    /// The call fails with EINTR after every handler, also after one with SA_RESTART, and even
    /// without a handler if the process was stopped. In Linux, this is so for a socket with a
    /// time limit, and for some calls.
    pub never_restarts: Field<bool>,
    /// Was the process stopped since the thread came in to look what there is?
    pub was_stopped: Field<bool>,
    /// For a call that sends or receives a list of messages: how many bytes of the last one are
    /// done, if that is not all of it. `progress` has the number of messages, with this one.
    pub part: Field<u32>,
    /// When the wait ends, or 0. Use `deadline_after`.
    deadline: Field<Time>,
    /// How long it has run its program. Others may look at this.
    pub run_time: RunTime,
    /// How it waits without a worker, see parking.rs.
    pub parking: Parking,

    /// How often it looks before its next sleep. Only used by the thread itself.
    looks: Field<u32>,
    /// When somebody woke it last.
    woken: AtomicI64,
    /// Is the thread asleep in `wait`? If so, the value that `wakeups` had.
    asleep: AtomicBool,
    asleep_since: AtomicU32,

    /// What it blocks. Only the thread itself changes this, others read it.
    blocked: AtomicU64,
    /// While `sigsuspend` or `ppoll` waits with other signals blocked: what to block
    /// again after that, plus SIGKILL. Nobody can block that, so this is 0 at all other
    /// times. Only used by the thread itself.
    blocked_before: Field<u64>,

    // Only used with the process table locked, except for the last step of a thread,
    // see `retire`.
    life: AtomicU32,
    /// How its next worker starts it.
    pub kind: Field<Kind>,
    /// Signals for this thread only.
    pub pending: Pending,
    /// The signals that it waits for in `sigtimedwait`, although it blocks them.
    pub awaited: Field<u64>,
    /// Another thread of the process calls `execve`, so this one has to end.
    pub must_end: Field<bool>,
    /// While it rests: it has to save the memory of its process, see attention.rs.
    pub must_save: AtomicBool,
    /// When the host stops the worker, because the thread did not end by itself.
    pub overdue: Field<Time>,
    /// What other processes want from it.
    pub requests: Requests,
    /// Who debugs it.
    pub trace: Trace,
    /// For the first thread of a child after `fork`: which memory to copy.
    pub copy: Field<Copy>,
    /// For the thread that called `fork`.
    pub copied: Field<Copied>,

    // Only used by the thread itself.
    /// What the worker has to do next, for the time between the end of the program
    /// and `host.stopped`.
    pub then: Field<Then>,
    /// Index + 1 of the first process that it has to clean up after, and whether it is
    /// doing that already. See `process::finish_all`.
    pub to_finish: Field<u32>,
    pub is_finishing: Field<bool>,
    /// The start of the kernel stack. The slot keeps it when the thread ends.
    pub stack: Field<*mut u8>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Life {
    /// The slot is empty.
    Free = 0,
    /// It needs a worker.
    Waiting,
    /// The host has looked for a worker, which did not begin yet.
    Starting,
    /// It runs, or carries out a call.
    Running,
    /// It rests in `attention::rest`, with everything about it in memory.
    Held,
    /// Like `Held`, but its worker has left. The next one goes on from memory.
    Saved,
    /// It has ended, and the host has to stop its worker.
    Condemned,
    /// It sleeps in a call, and its worker has left. See parking.rs.
    Parked,
}

/// How a worker starts a thread, as in docs/machine.md.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Kind {
    None = 0,
    /// A new program in an empty memory.
    Program = 1,
    /// The child of a `fork`, in a copy of its parent's memory.
    Fork = 2,
    /// Another thread in a memory that exists.
    Thread = 3,
    /// A thread that was held.
    Saved = 4,
}

/// What a child of `fork` starts with.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Copy {
    /// The slot of the thread that called `fork` and waits, or 0 if the copy is done.
    pub waiting: u32,
    /// The number of the memory, and the list of ranges in it.
    pub memory: u32,
    pub ranges: u32,
    pub count: u32,
}

impl Copy {
    pub const NONE: Self = Self { waiting: 0, memory: 0, ranges: 0, count: 0 };
}

/// What became of the copy of a thread's memory that a child gets.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Copied {
    NotYet = 0,
    Done,
    /// There was no worker for the child.
    Failed,
    /// There was no room for its memory.
    NoMemory,
}

/// What a worker has to do after its program stopped running, as in docs/machine.md.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Then {
    /// It is free for something else.
    Free = 0,
    /// Nothing: the thread is condemned, and the host will stop the worker.
    Leave = 1,
    /// Report that the kernel itself broke.
    Report = 2,
    /// Start the new program of the process.
    Program = 3,
    /// It is free. The thread goes on later, with another worker.
    Held = 4,
    /// The same, but the thread goes on as soon as somebody wakes it. The host only hears `Held`.
    Parked = 5,
}

pub static THREADS: [Thread; MAX_THREADS] = [const { Thread::NEW }; MAX_THREADS];

/// The kernel thread as somebody who waits. It cannot sleep in a call, so waking
/// it rings the doorbell instead. That way, `poll` works for JavaScript in the
/// same way as for a program.
pub static HOST: &Thread = &THREADS[0];

/// All slots that a thread can have.
pub fn all() -> impl Iterator<Item = &'static Thread> {
    THREADS[1..].iter()
}

/// An empty slot, for `Thread::begin`. With the process table locked.
pub fn find_free() -> Result<&'static Thread> {
    let thread = all().find(|thread| thread.life() == Life::Free).ok_or(Error(EAGAIN))?;
    if thread.stack.get().is_null() {
        thread.stack.set(heap::allocate(STACK_SIZE)?);
    }
    Ok(thread)
}

// The only kernel state outside the shared memory: which thread this instance
// belongs to, its pass, and its stack. The host sets them with `host.attach`.
global_asm!(
    ".globaltype current_thread, i32",
    ".globl current_thread",
    "current_thread:",
    ".globaltype current_pass, i32",
    ".globl current_pass",
    "current_pass:",
    ".globaltype __stack_pointer, i32",
    ".globl attach",
    ".export_name attach, host.attach",
    ".type attach,@function",
    "attach:",
    ".functype attach (i32, i32, i32) -> ()",
    "local.get 0",
    "global.set current_thread",
    "local.get 1",
    "global.set current_pass",
    "local.get 2",
    "global.set __stack_pointer",
    "end_function",
    // For the kernel thread, which nobody attaches. It keeps the stack that the linker
    // set up.
    ".globl become_thread",
    ".type become_thread,@function",
    "become_thread:",
    ".functype become_thread (i32) -> ()",
    "local.get 0",
    "global.set current_thread",
    "end_function",
    // For the host, when a program jumps out of a signal handler. The jump also
    // skips the kernel code that called the handler.
    ".globl stack_pointer",
    ".export_name stack_pointer, host.stack_pointer",
    ".type stack_pointer,@function",
    "stack_pointer:",
    ".functype stack_pointer () -> (i32)",
    "global.get __stack_pointer",
    "end_function",
    ".globl set_stack_pointer",
    ".export_name set_stack_pointer, host.set_stack_pointer",
    ".type set_stack_pointer,@function",
    "set_stack_pointer:",
    ".functype set_stack_pointer (i32) -> ()",
    "local.get 0",
    "global.set __stack_pointer",
    "end_function",
);

#[allow(improper_ctypes)] // Only the address matters.
unsafe extern "C" {
    fn become_thread(thread: *const Thread);
}

/// The kernel thread says who it is, before it does anything else.
pub fn become_host() {
    unsafe { become_thread(HOST) };
}

#[inline(always)]
pub fn current() -> &'static Thread {
    unsafe {
        let thread: *const Thread;
        asm!(
            // Quick builds divide the crate into several objects, and each has to know the type.
            ".globaltype current_thread, i32",
            "global.get current_thread",
            "local.set {}",
            out(local) thread,
            options(pure, nomem, nostack),
        );
        &*thread
    }
}

#[inline(always)]
fn current_pass() -> u32 {
    let pass: u32;
    unsafe {
        asm!(
            ".globaltype current_pass, i32",
            "global.get current_pass",
            "local.set {}",
            out(local) pass,
            options(pure, nomem, nostack),
        );
    }
    pass
}

/// The start of every call that uses kernel state. Until this returns, the
/// caller must not touch the kernel's memory, not even its stack: they may
/// belong to another worker by now.
///
/// It also makes sure that there is enough room for the whole call, on the native stack and
/// on the kernel's own. Otherwise the program breaks here, before anything has changed.
#[inline(always)]
pub fn enter() -> &'static Thread {
    // A condemned thread must not go on. The trap ends its program, so that the
    // worker becomes free for the browser to stop.
    try_enter().unwrap_or_else(|| unreachable())
}

/// Like `enter`, but returns `None` if the thread is condemned.
#[inline(always)]
pub fn try_enter() -> Option<&'static Thread> {
    let thread = current();
    let pass = current_pass();
    program::check_stack(thread);
    check_own_stack(thread);
    program::check_pages(false);
    let is_allowed = thread.state.compare_exchange(pass, pass | IN_KERNEL, SeqCst, SeqCst).is_ok()
        || enter_with_signal(thread, pass);
    is_allowed.then_some(thread)
}

/// Traps if there is too little left of the thread's kernel stack. Behind its end is memory of
/// others. A program gets there with signal handlers that interrupt each other, because every
/// one of them runs in the middle of a call. The native stack has room for more of them.
#[inline(always)]
fn check_own_stack(thread: &Thread) {
    let pointer: usize;
    unsafe {
        asm!(
            ".globaltype __stack_pointer, i32",
            "global.get __stack_pointer",
            "local.set {}",
            out(local) pointer,
            options(nomem, nostack),
        );
    }
    if pointer < thread.stack.get() as usize + STACK_FOR_CALL {
        unreachable();
    }
}

/// A signal came in while the program was running. The end of this call will deal
/// with it. This must not touch the kernel's stack either.
#[cold]
#[inline(never)]
fn enter_with_signal(thread: &Thread, pass: u32) -> bool {
    let state = pass | SIGNAL;
    thread.state.compare_exchange(state, state | IN_KERNEL, SeqCst, SeqCst).is_ok()
}

/// What happened at the end of a call of a wasm program.
#[derive(Clone, Copy)]
pub struct Interruption {
    /// Did a signal handler run?
    pub handled: bool,
    /// Do all handlers that ran want an interrupted call to go on?
    pub goes_on: bool,
    /// How much of the call was done before that.
    pub progress: u32,
}

impl Interruption {
    const NONE: Self = Self { handled: false, goes_on: true, progress: 0 };
}

/// The end of every call. Does not return if a signal ends the process.
#[inline(always)]
pub fn leave<T>(thread: &'static Thread, reply: T) -> T {
    let pass = current_pass();
    // Wasm programs check in when a call ends. An emulator can still hold locks here.
    if thread.cpu.get() == 0 && crate::machine_limits::throttled() && !thread.process().is_emulated() {
        crate::machine_limits::wait_for_cpu(thread);
    }
    if thread.state.compare_exchange(pass | IN_KERNEL, pass, SeqCst, SeqCst).is_err() {
        leave_with_signal(thread, pass);
    }
    reply
}

/// When a call that signals have interrupted is made again, after their handlers ran.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Restarts {
    Never,
    /// If all of the handlers have SA_RESTART.
    IfWanted,
    Always,
}

/// The end of a call that can wait. Returns `None` if the call has to be made again:
/// because it was only interrupted by a pause, or because it `restarts` after signal
/// handlers.
#[inline(always)]
pub fn leave_or_repeat(thread: &'static Thread, reply: i32, restarts: Restarts) -> Option<i32> {
    if reply == -EINTR {
        return leave_interrupted(thread, restarts);
    }
    thread.forget_call();
    Some(leave(thread, reply))
}

#[cold]
#[inline(never)]
fn leave_interrupted(thread: &'static Thread, restarts: Restarts) -> Option<i32> {
    let interruption = leave_with_signal(thread, current_pass());
    match interruption {
        Interruption { handled: false, .. } => None,
        _ if restarts == Restarts::Always => None,
        // As on Linux, a write that has already written something says so.
        Interruption { progress: 1.., .. } => Some(interruption.progress as i32),
        Interruption { goes_on: true, .. } if restarts == Restarts::IfWanted => None,
        _ => Some(-EINTR),
    }
}

/// Runs signal handlers, or ends the thread.
#[cold]
#[inline(never)]
fn leave_with_signal(thread: &'static Thread, pass: u32) -> Interruption {
    let mut interruption = Interruption::NONE;
    loop {
        if thread.process().is_emulated() {
            // It has a flag as well, and comes in to look at it. It does not even end here:
            // the emulator may hold a lock now, and the child of a `vfork` can need that.
            let state = pass | SIGNAL;
            if thread.state.compare_exchange(state | IN_KERNEL, state, SeqCst, SeqCst).is_ok() {
                return interruption;
            }
        } else {
            attention::handle_signals(thread, &mut interruption);
        }
        if thread.state.compare_exchange(pass | IN_KERNEL, pass, SeqCst, SeqCst).is_ok() {
            return interruption;
        }
    }
}

/// The end of what must not end the thread: the preparations of a worker, or a call that has
/// to return. If there is a signal, the thread of an emulated program will come in for it.
pub fn leave_with_flag(thread: &Thread) {
    thread.state.fetch_and(!IN_KERNEL, SeqCst);
}

/// Is the current thread carrying out a call? It is after a program ended by a
/// call, but not after it broke. This does not touch the kernel's stack.
#[inline(always)]
pub fn is_inside() -> bool {
    current().state.load(SeqCst) & !SIGNAL == current_pass() | IN_KERNEL
}

/// For workers that are not running a program yet. They begin inside the kernel, so
/// nobody can have condemned them.
pub fn confirm() -> &'static Thread {
    assert!(is_inside());
    current()
}

/// How often a thread was stopped during a call, and in its program. For tests.
static STOPPED_INSIDE: AtomicU32 = AtomicU32::new(0);
static STOPPED_OUTSIDE: AtomicU32 = AtomicU32::new(0);

/// How many slots have a stack. For tests, because these are never released.
pub fn stacks() -> usize {
    THREADS.iter().filter(|thread| !thread.stack.get().is_null()).count()
}

/// The highest pass that any worker has had.
pub fn last_pass() -> u32 {
    all().map(Thread::pass).max().unwrap_or(0)
}

pub fn stopped() -> [usize; 2] {
    [STOPPED_INSIDE.load(SeqCst) as usize, STOPPED_OUTSIDE.load(SeqCst) as usize]
}

impl Thread {
    /// An empty slot. The disk worker has one of its own.
    #[allow(clippy::declare_interior_mutable_const)] // Only used for statics.
    pub const NEW: Self = Self {
        state: AtomicU32::new(0),
        wakeups: AtomicU32::new(0),
        process: Field::new(0),
        pid: Field::new(0),
        tid: Field::new(0),
        container: Field::new(0),
        cpu: Field::new(0),
        settings: Lock::new(ThreadSettings::EMPTY),
        filters: Filters::NONE,
        progress: Field::new(0),
        never_restarts: Field::new(false),
        was_stopped: Field::new(false),
        part: Field::new(0),
        deadline: Field::new(0),
        run_time: RunTime::NEW,
        parking: Parking::NONE,
        looks: Field::new(0),
        woken: AtomicI64::new(0),
        asleep: AtomicBool::new(false),
        asleep_since: AtomicU32::new(0),
        blocked: AtomicU64::new(0),
        blocked_before: Field::new(0),
        life: AtomicU32::new(0),
        kind: Field::new(Kind::None),
        pending: Pending::NEW,
        awaited: Field::new(0),
        must_end: Field::new(false),
        must_save: AtomicBool::new(false),
        overdue: Field::new(0),
        requests: Requests::NONE,
        trace: Trace::NONE,
        copy: Field::new(Copy::NONE),
        copied: Field::new(Copied::NotYet),
        then: Field::new(Then::Free),
        to_finish: Field::new(0),
        is_finishing: Field::new(false),
        stack: Field::new(core::ptr::null_mut()),
    };

    pub fn index(&self) -> usize {
        (self as *const Self as usize - THREADS.as_ptr() as usize) / size_of::<Self>()
    }

    #[inline(always)]
    pub fn process(&self) -> &'static Process {
        process::at(self.process.get())
    }

    // --- Its life

    pub fn life(&self) -> Life {
        // Only `set_life` writes it.
        unsafe { core::mem::transmute::<u32, Life>(self.life.load(SeqCst)) }
    }

    #[inline(always)]
    pub fn set_life(&self, life: Life) {
        self.life.store(life as u32, SeqCst);
    }

    /// Returns false if it is not as expected.
    #[inline(always)]
    pub fn change_life(&self, from: Life, to: Life) -> bool {
        self.life.load(SeqCst) == from as u32
            && self.life.compare_exchange(from as u32, to as u32, SeqCst, SeqCst).is_ok()
    }

    /// Prepares an empty slot for a new thread of a process, and asks for a worker. Only
    /// with the process table locked.
    pub fn begin(&self, process: &'static Process, tid: i32, kind: Kind, blocked: u64) {
        self.forget_call();
        self.assign(process, tid);
        self.run_time.reset();
        self.filters.copy_from(&current().filters);
        self.cpu.set(0);
        self.blocked.store(blocked, SeqCst);
        self.blocked_before.set(0);
        self.kind.set(kind);
        self.pending.remove(!0);
        self.trace.end();
        self.awaited.set(0);
        self.must_end.set(false);
        self.overdue.set(0);
        self.copy.set(Copy::NONE);
        self.then.set(Then::Report);
        self.begin_parking();
        self.set_life(Life::Waiting);
        host::ring(host::WORKERS);
    }

    /// Does it wait for a worker in a memory that exists already? Then it was counted among those
    /// that use the memory, for example by the thread that has created it, see `start_thread` in
    /// program-worker.ts. Only its own worker takes it from there again. So it has to begin,
    /// even if there is nothing left for it to do but end.
    pub fn has_to_begin(&self) -> bool {
        let is_counted = match self.kind.get() {
            Kind::Thread => true,
            // Only the emulator can go on in the memory from before. See `end_wasm_programs`.
            Kind::Saved => self.process().is_emulated(),
            _ => false,
        };
        self.life() == Life::Waiting && is_counted
    }

    /// Connects the thread to a process. Only with the process table locked.
    pub fn assign(&self, process: &'static Process, tid: i32) {
        self.process.set(process.number());
        self.pid.set(process.pid.get());
        self.tid.set(tid);
        self.container.set(process.container.get());
    }

    /// Separates the thread from its process, so that nobody can find it there. A
    /// signal that came in just before was meant for that process.
    pub fn forget_process(&self) {
        attention::tell_copier(self);
        self.requests.give_back_all();
        self.trace.end();
        self.pending.remove(!0);
        self.filters.clear();
        self.process.set(0);
        self.pid.set(0);
        self.tid.set(0);
        self.lower();
    }

    /// Prepares the slot for a new worker, and returns its pass. From here on, an
    /// older worker of this slot is locked out. The new one starts inside the
    /// kernel, because it begins with preparations.
    pub fn new_pass(&self) -> u32 {
        let pass = self.pass().wrapping_add(PASS);
        self.asleep.store(false, SeqCst);
        self.state.store(pass | IN_KERNEL, SeqCst);
        pass
    }

    pub fn pass(&self) -> u32 {
        self.state.load(SeqCst) & !(PASS - 1)
    }

    /// Makes sure that no worker with this pass or an earlier one can enter the kernel. Only
    /// while nobody runs the thread.
    pub fn lock_out(&self, last_pass: u32) {
        self.state.store(self.pass().max(last_pass).wrapping_add(PASS), SeqCst);
    }

    /// Does a worker with this pass still belong to the thread?
    pub fn has_pass(&self, pass: u32) -> bool {
        self.pass() == pass
    }

    // --- What a call remembers

    /// When a wait of this length ends, on the monotonic clock. If the call was
    /// interrupted and is made again, that is the same moment as the first time.
    /// Every call that waits for a limited time has to use this.
    pub fn deadline_after(&self, timeout: Option<Time>) -> Option<Time> {
        timeout.map(|timeout| self.deadline(|| clock::now().saturating_add(timeout)))
    }

    /// Like `deadline_after`, for any clock.
    pub fn deadline(&self, find: impl FnOnce() -> Time) -> Time {
        if self.deadline.get() == 0 {
            // 0 means that there is none. As a moment on any clock, it is long past.
            self.deadline.set(find().max(1));
        }
        self.deadline.get()
    }

    /// Forgets what an interrupted call left behind.
    #[inline(always)]
    pub fn forget_call(&self) {
        self.progress.set(0);
        self.never_restarts.set(false);
        self.part.set(0);
        self.deadline.set(0);
        self.parking.was_woken.set(false);
    }

    // --- Blocked signals

    pub fn blocked(&self) -> u64 {
        self.blocked.load(SeqCst)
    }

    /// Blocks exactly these signals. Only the thread itself may do this.
    ///
    /// Whoever sends a signal first adds it to a queue, and then looks at what is
    /// blocked. This does it the other way around, so one of both notices if a
    /// signal can be taken now. No lock is needed.
    pub fn block(&self, signals: u64) {
        self.blocked.store(signals & !UNSTOPPABLE, SeqCst);
        let waiting = self.pending.set() | self.process().signals.pending.set();
        if waiting & !signals != 0 && !self.process().is_borrowing() {
            self.raise();
        }
    }

    /// Blocks other signals until the current call ends.
    pub fn block_for_now(&self, signals: u64) {
        if self.blocked_before.get() == 0 {
            self.blocked_before.set(self.blocked() | bit(SIGKILL));
        }
        self.block(signals);
    }

    /// Ends what `block_for_now` began, if it did.
    pub fn block_as_before(&self) {
        let before = self.blocked_before.replace(0);
        if before != 0 {
            self.block(before);
        }
    }

    /// Blocks more signals for a handler. Returns what to block again after it.
    pub fn block_for_handler(&self, more: u64) -> u64 {
        let now = self.blocked();
        self.blocked.store((now | more) & !UNSTOPPABLE, SeqCst);
        match self.blocked_before.replace(0) {
            0 => now,
            before => before & !UNSTOPPABLE,
        }
    }

    /// What it blocks when it is not in a call that blocks something else for a moment. Others may
    /// only use this and the next one while the thread is stopped for them, see trace.rs.
    pub fn blocked_between_calls(&self) -> u64 {
        match self.blocked_before.get() {
            0 => self.blocked(),
            before => before & !UNSTOPPABLE,
        }
    }

    pub fn block_from_outside(&self, signals: u64) {
        self.blocked_before.set(0);
        self.blocked.store(signals & !UNSTOPPABLE, SeqCst);
    }

    // --- Being told something

    /// Is the thread asleep, and will it stay so until somebody wakes it? A
    /// thread that was just woken does not count, even if it is not running yet.
    pub fn is_asleep(&self) -> bool {
        self.asleep.load(SeqCst) && self.wakeups.load(SeqCst) == self.asleep_since.load(SeqCst)
    }

    /// Has it lain down, even if somebody has woken it since?
    pub fn is_lying(&self) -> bool {
        self.asleep.load(SeqCst)
    }

    /// Makes the thread look at what there is to do, see attention.rs: at the end of
    /// its current call, which stops waiting, or as soon as it looks at its flag.
    pub fn raise(&self) {
        self.state.fetch_or(SIGNAL, SeqCst);
        program::set_check_in_flag(self.container.get(), self.index(), true);
        self.wake();
    }

    /// There is nothing to do any more. Only with the process table locked.
    pub fn lower(&self) {
        self.state.fetch_and(!SIGNAL, SeqCst);
        program::set_check_in_flag(self.container.get(), self.index(), false);
    }

    /// Runs a part of the program, like a signal handler, in the middle of a call.
    /// During that time the thread is outside the kernel, so it can be condemned.
    pub fn outside(&self, run: impl FnOnce()) {
        self.state.fetch_and(!IN_KERNEL, SeqCst);
        run();
        enter();
    }

    /// Locks the thread out of the kernel for good. Returns false if it is inside
    /// at the moment. Then the caller has to `raise` it, and it ends itself.
    pub fn condemn(&self) -> bool {
        let mut state = self.state.load(SeqCst);
        while state & IN_KERNEL == 0 {
            match self.state.compare_exchange(state, state | CONDEMNED, SeqCst, SeqCst) {
                Ok(_) => {
                    STOPPED_OUTSIDE.fetch_add(1, SeqCst);
                    return true;
                }
                Err(now) => state = now,
            }
        }
        STOPPED_INSIDE.fetch_add(1, SeqCst);
        false
    }

    pub fn wake(&self) {
        if core::ptr::eq(self, HOST) {
            host::ring(host::OUTPUT);
            return;
        }
        gap();
        self.wakeups.fetch_add(1, SeqCst);
        // If it is not asleep yet, then it will see the new number.
        if self.asleep.load(SeqCst) {
            self.woken.store(clock::now(), SeqCst);
            wake_one(&self.wakeups);
            self.unpark();
        }
    }

    // --- Sleeping

    /// A number to pass to `sleep`. Read it before anybody can see that this
    /// thread waits. A wakeup that comes before the thread is asleep then changes
    /// the number, and the sleep ends at once.
    pub fn wakeups(&self) -> u32 {
        self.wakeups.load(SeqCst)
    }

    /// Sleeps until `wakeups` is no longer `seen`, there is a signal, or the time
    /// is up. That is a moment on the monotonic clock.
    pub fn sleep(&self, seen: u32, until: Option<Time>) {
        if !self.has_signal() {
            self.sleep_through(seen, until);
        }
    }

    /// Like `sleep`, but a signal does not end it. Only for waits that are short and
    /// always end, such as for the disk: the thread cannot be paused or killed.
    pub fn sleep_through(&self, seen: u32, until: Option<Time>) {
        let looks = self.looks.get().max(FEWEST_LOOKS);
        if (0..looks).any(|_| self.wakeups.load(SeqCst) != seen) {
            return;
        }
        let timeout = match until {
            None => -1,
            Some(until) => match until.saturating_sub(clock::now()) {
                left @ 1.. => left,
                _ => return,
            },
        };
        if let Some(mut args) = self.process().args.try_lock() {
            args.look_again();
        }
        self.asleep_since.store(seen, SeqCst);
        self.asleep.store(true, SeqCst);
        let start = self.run_time.pause();
        gap();
        sleep_while(&self.wakeups, seen, timeout);
        self.run_time.go_on();
        self.asleep.store(false, SeqCst);
        // Being woken can take long too, but then that is no reason to look for less.
        let was_short = (0..SHORT_WAIT).contains(&(self.woken.load(SeqCst) - start));
        self.looks.set(if was_short { MOST_LOOKS } else { looks / 2 });
    }

    /// Prepares a rest, see attention.rs. From here on, the thread counts as asleep until
    /// somebody wakes it. Returns what to pass to `stay_asleep`.
    pub fn lie_down(&self) -> u32 {
        let seen = self.wakeups();
        self.lie_down_since(seen);
        seen
    }

    /// The same, but whoever has woken the thread since then counts as well.
    pub fn lie_down_since(&self, seen: u32) {
        self.run_time.pause();
        self.turn_over(seen);
        self.asleep.store(true, SeqCst);
    }

    /// Goes on with the rest, in spite of some wakeups.
    pub fn turn_over(&self, seen: u32) {
        self.asleep_since.store(seen, SeqCst);
    }

    /// Sleeps until `wakeups` is no longer `seen`. This changes nothing.
    pub fn stay_asleep(&self, seen: u32) {
        while self.wakeups.load(SeqCst) == seen {
            sleep_while(&self.wakeups, seen, -1);
        }
    }

    /// The end of a rest.
    pub fn get_up(&self) {
        self.asleep.store(false, SeqCst);
        self.run_time.go_on();
    }

    /// Does the thread have to look at something? A call that waits then ends with
    /// EINTR, in a state where it can be made again.
    pub fn has_signal(&self) -> bool {
        self.state.load(SeqCst) & SIGNAL != 0
    }
}

/// A set of threads. As a field of something with a lock, it is the list of
/// threads that wait for that thing to change.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ThreadSet([u64; MAX_THREADS / 64]);

impl ThreadSet {
    pub const EMPTY: Self = Self([0; MAX_THREADS / 64]);

    pub fn insert(&mut self, thread: &Thread) {
        let index = thread.index();
        self.0[index / 64] |= 1 << (index % 64);
    }

    pub fn insert_all(&mut self, others: Self) {
        for (word, other) in self.0.iter_mut().zip(others.0) {
            *word |= other;
        }
    }

    pub fn remove(&mut self, thread: &Thread) {
        let index = thread.index();
        self.0[index / 64] &= !(1 << (index % 64));
    }

    /// Empties the set, and returns what was in it. Call `wake` on the result
    /// after releasing the lock, so that nobody wakes up just to wait for it.
    #[must_use]
    #[inline(always)]
    pub fn take(&mut self) -> Self {
        let taken = *self;
        if !taken.is_empty() {
            *self = Self::EMPTY;
        }
        taken
    }

    /// Removes one thread. If there is one that has not fallen asleep yet, it takes
    /// that, because waking it costs nothing. One that has no worker takes the longest.
    pub fn take_any(&mut self) -> Option<&'static Thread> {
        let cost = |thread: &&Thread| (thread.life() == Life::Parked, thread.is_asleep());
        let thread = self.iter().min_by_key(cost)?;
        self.remove(thread);
        Some(thread)
    }

    pub fn first(&self) -> Option<&'static Thread> {
        self.iter().next()
    }

    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        self.0.iter().all(|&word| word == 0)
    }

    pub fn iter(&self) -> impl Iterator<Item = &'static Thread> {
        self.0.into_iter().enumerate().flat_map(|(index, mut word)| {
            core::iter::from_fn(move || {
                let bit = word.trailing_zeros() as usize;
                // This is 64 for a word without bits.
                let thread = THREADS.get(index * 64 + bit).filter(|_| bit < 64)?;
                word &= word - 1;
                Some(thread)
            })
        })
    }

    #[inline(always)]
    pub fn wake(self) {
        if !self.is_empty() {
            self.wake_all();
        }
    }

    #[inline(never)]
    fn wake_all(self) {
        for thread in self.iter() {
            thread.wake();
        }
    }
}

/// Releases the lock, wakes `others`, sleeps until another thread wakes the set
/// that `waiting` returns, and takes the lock again. It can also wake up for no
/// reason, or because a signal came in, so the caller has to look again whether
/// it can go on: often both happen at once, as when a child ends. If not, it calls
/// this again, and that fails with EINTR.
pub fn wait<'a, T>(
    guard: Guard<'a, T>,
    others: ThreadSet,
    waiting: impl Fn(&mut T) -> &mut ThreadSet,
) -> Result<Guard<'a, T>> {
    wait_until(guard, others, waiting, None)
}

/// Like `wait`, but also returns at a moment on the monotonic clock.
pub fn wait_until<'a, T>(
    mut guard: Guard<'a, T>,
    others: ThreadSet,
    waiting: impl Fn(&mut T) -> &mut ThreadSet,
    until: Option<Time>,
) -> Result<Guard<'a, T>> {
    let thread = current();
    let seen = thread.wakeups();
    if thread.has_signal() {
        drop(guard);
        others.wake();
        return Err(Error(EINTR));
    }
    waiting(&mut guard).insert(thread);
    let lock = guard.owner();
    drop(guard);
    others.wake();
    thread.sleep(seen, until);
    let mut guard = lock.lock();
    waiting(&mut guard).remove(thread);
    Ok(guard)
}

/// Like `wait`, but signals do not end it. See `Thread::sleep_through`.
#[allow(dead_code)] // For the disk.
pub fn wait_through<'a, T>(
    mut guard: Guard<'a, T>,
    others: ThreadSet,
    waiting: impl Fn(&mut T) -> &mut ThreadSet,
) -> Guard<'a, T> {
    let thread = current();
    let seen = thread.wakeups();
    waiting(&mut guard).insert(thread);
    let lock = guard.owner();
    drop(guard);
    others.wake();
    thread.sleep_through(seen, None);
    let mut guard = lock.lock();
    waiting(&mut guard).remove(thread);
    guard
}
