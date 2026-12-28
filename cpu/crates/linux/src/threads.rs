//! Threads and processes: what `clone`, `fork`, `vfork` and `exit` need.
//!
//! Each thread has a block of memory: the emulator's stack for it, and right above that
//! a [`Thread`] with its CPU state. Everything about a thread is in there, so another
//! worker can go on with it at any time. See docs/saving.md.

use crate::architecture::*;
use crate::kernel::errno::*;
use crate::kernel::{self, Error, Result, number};
use crate::layout::{self, THREAD_STACK_SIZE};
use crate::lock::{self, Lock};
use crate::memory::{self, CODE_EPOCH, MODE};
use crate::process;
use alloc::boxed::Box;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};
use guest::memory as guest_memory;

/// The part of a thread that is the same for all architectures. The CPU state follows.
#[repr(C, align(64))]
pub struct Common {
    /// 1 while the thread exists. The kernel sets it to 0 when its worker has left the
    /// stack, and then the block can be used for another thread.
    pub state: AtomicU32,
    /// 1 while the thread is not running the program's code. Before it runs code again, it
    /// looks at `CODE_EPOCH`.
    pub is_away: AtomicU32,
    /// The last `CODE_EPOCH` that the thread has seen.
    pub seen_epoch: AtomicU32,
    /// A call was interrupted, and `pc` is at its instruction. Unless a signal handler says
    /// otherwise, it is made again.
    pub was_interrupted: bool,
    /// The last call has made a large area writable. See `Memory::protect`.
    pub has_opened: bool,
    /// How often in a row glibc was told that there is no heap for this thread. See
    /// `Memory::map_for_thread`.
    pub refused_heaps: u8,
    /// Runs one instruction at a time, for a debugger. The kernel says so whenever it is asked
    /// for a signal.
    pub steps: bool,
    /// Stops before and after each call, also for a debugger.
    pub stops_at_calls: bool,
    /// While it is stopped there: `BeforeCall`, or `AfterCall`.
    pub stop_at: Option<Place>,
    /// Has not run yet.
    is_new: bool,
    /// For a child after `vfork`: where the state of the parent is, or 0.
    parent: u32,
    pub alt_stack: AltStack,
    /// Where to write the thread's number before it runs, or 0.
    set_tid: u64,
    /// Where to write 0 when the thread ends, or 0.
    pub clear_tid: u64,
    /// For the emulator: what it uses to run the code of this thread. It belongs to the block,
    /// so the next thread in it has the same. 0 if there is none yet.
    pub engine: u32,
    /// The instruction and the address of the last access that was repeated, in case only this
    /// thread did not know the memory yet. See `run::trapped`.
    pub repeated: [u64; 2],
}

/// How many threads there can be, in all processes together.
const MOST_THREADS: usize = 512;

#[repr(C, align(64))]
pub struct Thread<A: Linux> {
    pub common: Common,
    pub cpu: A::Cpu,
}

/// What `vfork` puts aside: the parent, while its thread is the child.
struct Parent<A: Linux> {
    cpu: A::Cpu,
    steps: bool,
    stops_at_calls: bool,
    alt_stack: AltStack,
    clear_tid: u64,
    tid_address: u64,
    /// Where to write the number of a file that stands for the child, or 0.
    file_address: u64,
    /// If the child calls `vfork` too.
    parent: u32,
}

/// The addresses of all blocks that threads have had. They are never given back, only
/// used again.
struct Blocks {
    threads: [u32; MOST_THREADS],
    count: usize,
}

static BLOCKS: Lock<Blocks> = Lock::new(Blocks { threads: [0; MOST_THREADS], count: 0 });

/// Has the process ever had a second thread?
static HAS_THREADS: AtomicU32 = AtomicU32::new(0);

/// Did the process begin as a copy of its parent, and still runs the same program?
static IS_COPY: AtomicU32 = AtomicU32::new(0);

pub fn is_copy() -> bool {
    IS_COPY.load(SeqCst) != 0
}

// The flags of `clone`.
const CLONE_VM: u64 = 0x100;
const CLONE_SIGHAND: u64 = 0x800;
const CLONE_PIDFD: u64 = 0x1000;
const CLONE_VFORK: u64 = 0x4000;
const CLONE_THREAD: u64 = 0x1_0000;
const CLONE_SETTLS: u64 = 0x8_0000;
const CLONE_PARENT_SETTID: u64 = 0x10_0000;
const CLONE_CHILD_CLEARTID: u64 = 0x20_0000;
const CLONE_DETACHED: u64 = 0x40_0000;
const CLONE_CHILD_SETTID: u64 = 0x100_0000;
/// New namespaces need rights that a container does not have.
const CLONE_NEW: u64 = 0x7E02_0080;

impl Common {
    fn new() -> Self {
        Common {
            state: AtomicU32::new(1),
            is_away: AtomicU32::new(1),
            seen_epoch: AtomicU32::new(0),
            was_interrupted: false,
            has_opened: false,
            refused_heaps: 0,
            steps: false,
            stops_at_calls: false,
            stop_at: None,
            is_new: true,
            parent: 0,
            alt_stack: AltStack::default(),
            set_tid: 0,
            clear_tid: 0,
            engine: 0,
            repeated: [0; 2],
        }
    }
}

/// Creates the first thread of a new program.
pub fn first_thread<A: Linux>(cpu: A::Cpu) -> &'static mut Thread<A> {
    let mut blocks = BLOCKS.lock();
    let place = layout::first_thread();
    blocks.threads[0] = place;
    blocks.count = 1;
    let thread = place as usize as *mut Thread<A>;
    let common = Common { is_new: false, ..Common::new() };
    unsafe {
        thread.write(Thread { common, cpu });
        &mut *thread
    }
}

/// The thread that a CPU state belongs to. Its emulator's stack ends there too.
pub fn thread_of(cpu: u32) -> u32 {
    cpu - size_of::<Common>() as u32
}

impl<A: Linux> Thread<A> {
    /// # Safety
    /// The address of the CPU state of a thread that no other worker runs.
    pub unsafe fn from_cpu(cpu: u32) -> &'static mut Self {
        unsafe { &mut *(thread_of(cpu) as usize as *mut Self) }
    }

    pub fn cpu_address(&self) -> u32 {
        kernel::address_of(&self.cpu)
    }

    pub fn control(&self) -> &guest::Control {
        A::control(&self.cpu)
    }

    pub fn control_mut(&mut self) -> &mut guest::Control {
        A::control_mut(&mut self.cpu)
    }

    /// Tells the kernel about this thread, and learns its flag and its number.
    pub fn attach(&mut self) {
        kernel::attach(self.cpu_address());
        self.control_mut().memory_mode = MODE.load(SeqCst);
    }

    /// Before the thread runs in another worker. What is in the function table there comes from
    /// another program, and the instance may not know how large the memories are by now.
    pub fn enter_worker(&mut self) {
        #[cfg(target_family = "wasm")]
        guest_memory::learn_sizes();
        self.common.seen_epoch.store(CODE_EPOCH.load(SeqCst).wrapping_sub(1), SeqCst);
    }

    /// The first thing that a new thread or process does.
    pub fn arrive(&mut self) {
        self.attach();
        if self.common.is_new {
            self.common.is_new = false;
            if self.common.set_tid != 0 {
                let tid = kernel::call_with(number::GETTID, &[]).unwrap_or(0) as u32;
                guest_memory::write(self.control(), self.common.set_tid, tid);
            }
        }
    }

    /// For a debugger.
    pub fn place(&self) -> Place {
        let usual = if self.common.was_interrupted { Place::Interrupted } else { Place::Code };
        self.common.stop_at.unwrap_or(usual)
    }

    pub fn is_vfork_child(&self) -> bool {
        self.common.parent != 0
    }

    pub fn clone(&mut self, mut request: CloneRequest) -> Result<i64> {
        let flags = request.flags;
        let has = |flag: u64| flags & flag != 0;
        if has(CLONE_THREAD) && !has(CLONE_SIGHAND) || has(CLONE_SIGHAND) && !has(CLONE_VM) {
            return Err(Error(EINVAL));
        }
        if has(CLONE_NEW) {
            return Err(Error(EPERM));
        }
        // The number of the file goes to the same address as that of the thread.
        let file_address = if has(CLONE_PIDFD) { request.parent_tid } else { 0 };
        if has(CLONE_PIDFD) && has(CLONE_PARENT_SETTID | CLONE_THREAD | CLONE_DETACHED) {
            return Err(Error(EINVAL));
        }
        // What was not asked for becomes 0.
        for (flag, value) in [
            (CLONE_PARENT_SETTID, &mut request.parent_tid),
            (CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID, &mut request.child_tid),
        ] {
            if !has(flag) {
                *value = 0;
            }
        }
        if has(CLONE_THREAD) {
            self.start_thread(&request)
        } else if has(CLONE_VM) && has(CLONE_VFORK) {
            self.vfork(&request, file_address)
        } else {
            // A process that shares memory with its parent, and runs at the same time, gets a
            // copy instead. Programs that do this usually call `execve` next.
            let pid = self.fork(&request)?;
            self.open_child(pid, file_address);
            Ok(pid)
        }
    }

    /// The last part of CLONE_PIDFD: writes the number of a file that stands for the child.
    fn open_child(&self, pid: i64, address: u64) {
        /// The child can have ended, and somebody can have waited for it. That is no error.
        const MAY_BE_GONE: u64 = 1 << 31;
        if address != 0 {
            let file = kernel::call_with(number::PIDFD_OPEN, &[pid as u64, MAY_BE_GONE]);
            guest_memory::write(self.control(), address, file.unwrap_or(-1) as u32);
        }
    }

    /// Changes the state of a new thread or process to what `clone` was asked for.
    fn begin_as_child(&mut self, request: &CloneRequest) {
        A::set_result(&mut self.cpu, 0);
        if request.stack != 0 {
            A::set_stack_pointer(&mut self.cpu, request.stack);
        }
        if request.flags & CLONE_SETTLS != 0 {
            A::set_thread_pointer(&mut self.cpu, request.thread_pointer);
        }
        let tid_if = |flag| if request.flags & flag != 0 { request.child_tid } else { 0 };
        self.common.set_tid = tid_if(CLONE_CHILD_SETTID);
        self.common.clear_tid = tid_if(CLONE_CHILD_CLEARTID);
        self.common.is_new = true;
    }

    fn start_thread(&mut self, request: &CloneRequest) -> Result<i64> {
        const EAGAIN: i32 = 11;
        HAS_THREADS.store(1, SeqCst);
        A::shares_memory(&mut self.cpu);
        let address = take_block(size_of::<Self>() as u32).ok_or(Error(EAGAIN))?;
        let child = unsafe {
            let child = address as usize as *mut Self;
            let engine = (*child).common.engine;
            (&raw mut (*child).common).write(Common { engine, ..Common::new() });
            A::copy_cpu(&self.cpu, &raw mut (*child).cpu);
            &mut *child
        };
        child.begin_as_child(request);
        // From here on, the block belongs to the new thread.
        let started =
            kernel::start_thread(child.cpu_address(), guest_memory::place(request.parent_tid));
        if started.is_err() {
            unsafe { (*(address as usize as *const Common)).state.store(0, SeqCst) };
        }
        started.map(|tid| tid as i64)
    }

    /// The child gets the memory as it is at one moment. So the other threads rest until it has it.
    fn fork(&mut self, request: &CloneRequest) -> Result<i64> {
        if HAS_THREADS.load(SeqCst) == 0 {
            return self.copy_process(request);
        }
        kernel::hold_others()?;
        let result = self.copy_process(request);
        kernel::let_others_go();
        result
    }

    fn copy_process(&mut self, request: &CloneRequest) -> Result<i64> {
        let mut ranges: Vec<[u32; 2]> = Vec::with_capacity(count_parts::<A>(self) + 64);
        // The child gets a copy of the memory as it is during the call. So this thread
        // takes all locks, and nothing is half changed in the copy.
        BLOCKS.take();
        process::HEAP.take();
        memory::take();
        let before = unsafe { core::ptr::read(self) };
        self.begin_as_child(request);
        self.common.parent = 0;
        let mut fits = true;
        let stack_pointer = guest_memory::place(A::stack_pointer(&before.cpu));
        // The lock is ours, so there is no `Guard` for it.
        unsafe { memory::without_lock() }.each_part_to_copy(stack_pointer, |part| {
            fits &= ranges.len() < ranges.capacity();
            if fits {
                ranges.push([part.start, part.end - part.start]);
            }
        });
        // An empty range behind everything says how large the memory of the child has to be.
        #[cfg(target_family = "wasm")]
        ranges.push([unsafe { memory::without_lock() }.needed_size(), 0]);
        let result =
            if fits { kernel::fork(self.cpu_address(), &ranges) } else { Err(Error(ENOMEM)) };
        unsafe {
            core::ptr::write(self, before);
            give_back_locks();
        }
        let pid = result?;
        if request.parent_tid != 0 {
            guest_memory::write(self.control(), request.parent_tid, pid as u32);
        }
        Ok(pid as i64)
    }

    /// The child side of `fork`, in its own memory.
    pub fn after_fork(&mut self) {
        unsafe { give_back_locks() };
        let blocks = BLOCKS.lock();
        let own = kernel::address_of(self);
        for &block in blocks.threads[..blocks.count].iter().filter(|&&block| block != own) {
            // Those threads only exist in the parent. The next thread in the block gets a new engine.
            unsafe {
                let common = block as usize as *mut Common;
                (*common).engine = 0;
                (*common).state.store(0, SeqCst);
            }
        }
        drop(blocks);
        HAS_THREADS.store(0, SeqCst);
        IS_COPY.store(1, SeqCst);
        #[cfg(target_family = "wasm")]
        guest_memory::forget_size();
        guest::changes::forget();
        A::after_fork(&mut self.cpu);
        memory::lock().forget_parents();
        self.arrive();
    }

    fn vfork(&mut self, request: &CloneRequest, file_address: u64) -> Result<i64> {
        let parent = Box::new(Parent::<A> {
            cpu: unsafe { core::ptr::read(&self.cpu) },
            // Whoever debugs the parent has nothing to do with the child.
            steps: core::mem::replace(&mut self.common.steps, false),
            stops_at_calls: core::mem::replace(&mut self.common.stops_at_calls, false),
            alt_stack: self.common.alt_stack,
            clear_tid: self.common.clear_tid,
            tid_address: request.parent_tid,
            file_address,
            parent: self.common.parent,
        });
        if let Err(error) = kernel::vfork() {
            self.common.steps = parent.steps;
            self.common.stops_at_calls = parent.stops_at_calls;
            // A debugger wants to follow both, so they need a thread each. The kernel lets the
            // parent wait.
            return if error == Error(ENOSYS) { self.fork(request) } else { Err(error) };
        }
        self.begin_as_child(request);
        self.common.parent = Box::into_raw(parent) as usize as u32;
        self.arrive();
        Ok(0)
    }

    /// The child of a `vfork` has its own program now, or has ended. This thread is the
    /// parent again.
    pub fn end_vfork(&mut self, pid: i64) {
        let parent = unsafe { Box::from_raw(self.common.parent as usize as *mut Parent<A>) };
        let Parent {
            cpu,
            steps,
            stops_at_calls,
            alt_stack,
            clear_tid,
            tid_address,
            file_address,
            parent,
        } = *parent;
        self.cpu = cpu;
        self.common.steps = steps;
        self.common.stops_at_calls = stops_at_calls;
        self.common.alt_stack = alt_stack;
        self.common.clear_tid = clear_tid;
        self.common.parent = parent;
        self.attach();
        if tid_address != 0 {
            guest_memory::write(self.control(), tid_address, pid as u32);
        }
        self.open_child(pid, file_address);
        A::set_result(&mut self.cpu, pid);
    }

    /// Ends this thread, but not the process, unless it is the last one.
    pub fn exit(&mut self, status: i32) -> ! {
        let address = self.common.clear_tid;
        if address != 0 && memory::allows(address..address + 4, crate::mappings::WRITE) {
            guest_memory::atomic::store(self.control(), address, 4, 0);
            wake_one(address);
        }
        kernel::exit_thread(status, kernel::address_of(&self.common.state))
    }
}

fn wake_one(address: u64) {
    const FUTEX_WAKE: u64 = 1;
    let _ = kernel::call_with(number::FUTEX, &[address, FUTEX_WAKE, 1]);
}

fn count_parts<A: Linux>(thread: &Thread<A>) -> usize {
    let mut count = 0;
    let stack_pointer = guest_memory::place(A::stack_pointer(&thread.cpu));
    memory::lock().each_part_to_copy(stack_pointer, |_| count += 1);
    count
}

/// # Safety
/// For the thread that took all locks for `fork`, and for its copy.
unsafe fn give_back_locks() {
    unsafe {
        memory::give_back();
        process::HEAP.give_back();
        BLOCKS.give_back();
    }
}

/// Finds memory for a new thread. Returns the address of its `Thread`.
fn take_block(size: u32) -> Option<u32> {
    let mut blocks = BLOCKS.lock();
    let count = blocks.count;
    for &block in &blocks.threads[1..count] {
        let state = unsafe { &(*(block as usize as *const Common)).state };
        if state.compare_exchange(0, 1, SeqCst, SeqCst).is_ok() {
            return Some(block);
        }
    }
    if count == MOST_THREADS || memory::is_scarce() {
        return None;
    }
    let start = process::HEAP.allocate_pages(THREAD_STACK_SIZE + size);
    if start == 0 {
        return None;
    }
    let block = start + THREAD_STACK_SIZE;
    // The heap may have used these pages for something else before, and does not clear them. The
    // new thread must not take what is left of that for its engine, or for the decoded code of an
    // earlier thread, see `Cpu::copy_to` for x86-64.
    guest_memory::notice_growth();
    unsafe {
        (block as usize as *mut u8).write_bytes(0, size as usize);
        (block as usize as *mut Common).write(Common::new());
    }
    blocks.threads[count] = block;
    blocks.count += 1;
    Some(block)
}

/// Makes sure that no other thread goes on with what it knew about the code or the shared
/// memory. Returns when all others have seen the current `CODE_EPOCH`, or are away and will
/// see it before they run code again.
///
/// This is also a memory barrier for all threads, as `membarrier` promises.
pub fn synchronize<A: Linux>(own: &Thread<A>) {
    if HAS_THREADS.load(SeqCst) == 0 {
        return;
    }
    let epoch = CODE_EPOCH.fetch_add(1, SeqCst).wrapping_add(1);
    let own = kernel::address_of(own);
    let mut index = 0;
    loop {
        let block = {
            let blocks = BLOCKS.lock();
            match blocks.threads[..blocks.count].get(index) {
                Some(&block) => block,
                None => return,
            }
        };
        index += 1;
        if block == own {
            continue;
        }
        let thread = unsafe { &*(block as usize as *const Thread<A>) };
        let is_behind = || {
            thread.common.state.load(SeqCst) != 0
                && thread.common.is_away.load(SeqCst) == 0
                && (thread.common.seen_epoch.load(SeqCst).wrapping_sub(epoch) as i32) < 0
        };
        while is_behind() {
            kernel::poke(A::control(&thread.cpu).tid);
            let seen = thread.common.seen_epoch.load(SeqCst);
            if is_behind() {
                lock::sleep_for(&thread.common.seen_epoch, seen, 1_000_000);
            }
        }
    }
}

/// Before this thread runs code: is there something that it has to know first?
#[inline]
pub fn come_back(common: &Common) -> bool {
    if HAS_THREADS.load(SeqCst) != 0 {
        common.is_away.store(0, SeqCst);
    }
    common.seen_epoch.load(SeqCst) != CODE_EPOCH.load(SeqCst)
}

/// This thread does not run the program's code for now.
#[inline]
pub fn go_away(common: &Common) {
    if HAS_THREADS.load(SeqCst) != 0 {
        common.is_away.store(1, SeqCst);
    }
}
