//! What threads do for other processes.
//!
//! Each process has a memory of its own that only its workers can reach, and only its
//! emulator knows the registers and what is mapped where. So whoever wants to see or change
//! something there leaves a [`Request`] with one of its threads, and sleeps until it is
//! answered. The thread finds it in attention.rs, as if there was a pause: a call that it
//! waits in is made again afterwards. A thread that rests does it too, and rests again.
//!
//! The kernel reads and writes memory by itself. Everything else is for the emulator:
//! `take_signal` says that there is something, `linux_1.take_request` says what, and
//! `linux_1.answer` ends it.

use super::*;
use crate::attention;
use crate::program::{Input, Output, with_page_checks};
use crate::thread::Life;
use alloc::vec::Vec;
use core::ptr;

/// The most that one request reads or writes. During that time, nobody else can use the
/// table of processes.
const MOST_AT_ONCE: usize = 64 << 10;
/// The most that an emulator can answer. The map of a process with 65,000 parts is smaller.
const LONGEST_ANSWER: u32 = 16 << 20;
/// The most data that goes to the emulator together with a request: the registers for
/// floating point.
pub const MOST_DATA: usize = 544;

const PAGE: u32 = 4096;
// What a program may do with a page, as in `mmap`.
const WRITE: u32 = 2;
const EXECUTE: u32 = 4;
const ANYTHING: u32 = 7;

/// What somebody wants. The emulator knows these numbers, see docs/machine.md.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Wish {
    /// Only for the kernel: the bytes from an address on.
    Read = 0,
    /// Other bytes there. The emulator only hears about it afterwards, and only if the program
    /// can run them.
    Write = 1,
    /// One of the files in `/proc` that only the emulator can write, see [`OwnFile`].
    File = 2,
    /// The registers of this very thread, which is stopped for whoever asks.
    GetRegisters = 3,
    /// Other values for them.
    SetRegisters = 4,
}

/// The answer of an emulator if the call that was interrupted is not made again, because the
/// thread goes on somewhere else now.
pub const CALL_IS_OVER: i32 = 1;

/// The files that an emulator writes for other processes.
#[derive(Clone, Copy)]
#[repr(u32)]
pub enum OwnFile {
    Maps = 0,
    Smaps = 1,
    Auxv = 2,
}

/// Where a request is.
#[derive(Clone, Copy)]
enum Place {
    /// Nobody has it, or whoever had it is gone.
    Nowhere,
    With(&'static Thread),
    /// With the number of bytes, if it is about any.
    Answered(Result<u32>),
}

/// It is on the stack of whoever sleeps. Others only use it with the process table locked, and
/// nobody has it any more when [`ask`] returns.
struct Request {
    from: &'static Thread,
    wish: Wish,
    /// Which file, or which set of registers.
    number: u32,
    start: Address,
    len: u32,
    /// What a page has to allow for this. One of these is enough.
    rights: u32,
    /// What to write, or the answer.
    data: Lock<Vec<u8>>,
    place: Field<Place>,
    /// The next one that the same thread has.
    next: Field<*const Request>,
}

/// What others want from a thread, the oldest first. All zeros is an empty list.
pub struct Requests {
    first: Field<*const Request>,
    /// The one that the emulator is busy with. It is always the first one.
    taken: Field<*const Request>,
    /// Where the thread itself has changed code of its program with a call, from the first
    /// address to the last one + 1. The emulator has to know before the code runs.
    changed: Field<[u32; 2]>,
}

impl Requests {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self =
        Self { first: Field::new(ptr::null()), taken: Field::new(ptr::null()), changed: Field::new([0; 2]) };

    pub fn is_empty(&self) -> bool {
        self.first.get().is_null() && !self.has_changed_code()
    }

    fn has_changed_code(&self) -> bool {
        self.changed.get() != [0; 2]
    }

    /// With the process table locked, for as long as somebody uses it.
    fn first(&self) -> Option<&Request> {
        unsafe { self.first.get().as_ref() }
    }

    /// The thread ends, or gets another memory. Whoever wants something looks again who can do
    /// it. With the process table locked.
    pub fn give_back_all(&self) {
        while let Some(request) = self.first() {
            request.take_back();
            request.from.wake();
        }
        self.changed.set([0; 2]);
    }
}

impl Request {
    fn new(wish: Wish, number: u32, start: Address, len: u32) -> Self {
        Self {
            from: thread::current(),
            wish,
            number,
            start,
            len,
            rights: ANYTHING,
            data: Lock::new(Vec::new()),
            place: Field::new(Place::Nowhere),
            next: Field::new(ptr::null()),
        }
    }

    // --- With the process table locked

    fn leave_with(&self, thread: &'static Thread) {
        let mut end = thread.requests.first.address();
        unsafe {
            while let Some(request) = (*end).as_ref() {
                end = request.next.address();
            }
            *end = self;
        }
        self.place.set(Place::With(thread));
        thread.raise();
    }

    fn take_back(&self) {
        let Place::With(thread) = self.place.replace(Place::Nowhere) else { return };
        let requests = &thread.requests;
        if ptr::eq(requests.taken.get(), self) {
            requests.taken.set(ptr::null());
        }
        let mut place = requests.first.address();
        unsafe {
            while !ptr::eq(*place, self) {
                place = (**place).next.address();
            }
            *place = self.next.replace(ptr::null());
        }
    }

    fn answer(&self, result: Result<u32>) {
        self.take_back();
        self.place.set(Place::Answered(result));
        self.from.wake();
    }

    /// How many of its bytes the current thread can reach without a gap.
    fn reach(&self, thread: &Thread) -> u32 {
        let (process, is_write) = (thread.process(), self.wish == Wish::Write);
        let mut done = 0;
        while done < self.len {
            let (here, left) = (self.start.add(done), self.len - done);
            if let Ok(Some(_)) = here.in_shared() {
                let shared = &process.container().shared;
                return done + shared.mapped_from(process.memory(), here, left, is_write);
            }
            if !here.allows(self.rights) {
                break;
            }
            done += (PAGE - here.0 % PAGE).min(left);
        }
        done
    }

    fn write_here(&self, thread: &Thread) -> u32 {
        let count = self.reach(thread);
        let data = self.data.lock();
        let bytes = &data[..count as usize];
        with_page_checks(false, || self.start.write_bytes(bytes)).map_or(0, |()| count)
    }

    /// Does the program run what this changes?
    fn is_about_code(&self, thread: &Thread) -> bool {
        let end = self.start.0 as u64 + self.reach(thread) as u64;
        let mut pages = (self.start.0 as u64..end).step_by(PAGE as usize).chain([end.saturating_sub(1)]);
        end > self.start.0 as u64 && pages.any(|address| Address(address as u32).allows(EXECUTE))
    }
}

// --- Asking -------------------------------------------------------------------------------

/// Has a thread carry out a request, and waits for the answer. `find` says which one can do it,
/// with the process table locked. Signals do not interrupt this, because no such call ends with
/// EINTR on Linux. But if this thread has to rest or has something to do itself, the call is
/// made again after that.
fn ask(request: &Request, find: impl Fn() -> Result<&'static Thread>) -> Result<u32> {
    let thread = request.from;
    if ptr::eq(thread, thread::HOST) {
        return Err(Error(EAGAIN)); // It cannot sleep.
    }
    let mut table = lock();
    loop {
        if let Place::Answered(result) = request.place.get() {
            return result;
        }
        // Before anybody else has the request. So two threads that want something from each other
        // never both give up for the other one.
        if attention::is_wanted_elsewhere(thread) {
            request.take_back();
            return Err(Error(EINTR));
        }
        if let Place::Nowhere = request.place.get() {
            request.leave_with(find()?);
        }
        // The other thread can want the same from this one.
        if serve(&mut table, thread) == Served::Done {
            continue;
        }
        let seen = thread.wakeups();
        drop(table);
        thread.sleep_through(seen, None);
        table = lock();
    }
}

/// The memory of a process, for others. With another program, a process gets another memory, and
/// this one is gone. So nobody can look into a program that has more rights than the one before.
#[derive(Clone, Copy)]
pub struct Contents {
    process: Handle,
    /// How many programs the process had started before.
    programs: u32,
}

impl Contents {
    pub fn of(process: &Process) -> Self {
        Self { process: process.handle(), programs: process.programs.get() }
    }

    /// With the process table locked.
    fn process(&self) -> Result<&'static Process> {
        let process = self.process.process().ok_or(Error(ESRCH))?;
        let is_there = process.state.get() == State::Running && process.programs.get() == self.programs;
        if is_there { Ok(process) } else { Err(Error(ESRCH)) }
    }

    /// Another thread that can reach this memory, preferably one that rests anyway. A child after
    /// `vfork` uses the memory of its parent. With the process table locked.
    fn find_helper(&self) -> Result<&'static Thread> {
        let process = self.process()?;
        if !process.is_emulated() {
            return Err(Error(EIO));
        }
        let can_help = |thread: &&Thread| {
            let is_near = thread.process.get() != 0 && thread.process().memory() == process.memory();
            is_near && !ptr::eq(*thread, thread::current())
        };
        thread::all().filter(can_help).min_by_key(|thread| thread.life() != Life::Held).ok_or(Error(ESRCH))
    }

    /// Does the current thread use this memory itself?
    fn is_own(&self) -> bool {
        let thread = thread::current();
        if ptr::eq(thread, thread::HOST) {
            return false;
        }
        let _table = lock();
        let is_same = |process: &'static Process| process.memory() == thread.process().memory();
        thread.process().is_emulated() && self.process().is_ok_and(is_same)
    }

    /// Reads from an address on, up to the first page that is not mapped. It can also be less than
    /// that, but never nothing if there is something.
    pub fn read(&self, start: u64, len: usize) -> Result<Vec<u8>> {
        let (start, len) = range(start, len);
        let request = Request::new(Wish::Read, 0, start, len);
        if self.is_own() {
            read_here(&request, request.from);
        } else {
            ask(&request, || self.find_helper())?;
        }
        Ok(request.data.replace(Vec::new()))
    }

    /// Writes from an address on, up to the first page that is not mapped. Returns how much that
    /// was, as for `read`. If it is not `forced`, the program has to be able to write there itself.
    pub fn write(&self, start: u64, from: &mut Input, is_forced: bool) -> Result<usize> {
        let (start, len) = range(start, from.left());
        let mut data = Vec::new();
        data.try_reserve_exact(len as usize).map_err(|_| Error(ENOMEM))?;
        data.resize(len as usize, 0);
        from.peek(&mut data)?;
        let rights = if is_forced { ANYTHING } else { WRITE };
        let request = Request { rights, data: Lock::new(data), ..Request::new(Wish::Write, 0, start, len) };
        let count = if self.is_own() {
            write_own(&request, request.from)
        } else {
            ask(&request, || self.find_helper())?
        };
        from.skip(count as usize);
        Ok(count as usize)
    }

    /// The same as reading a file whose positions are the addresses: until `to` is full, and
    /// nothing if the program is gone.
    pub fn read_at(&self, start: u64, to: &mut Output) -> Result<()> {
        let before = to.written();
        while to.room() > 0 {
            let done = to.written() - before;
            match self.read(start + done as u64, to.room()) {
                Ok(bytes) if !bytes.is_empty() => to.write(&bytes)?,
                Err(Error(ESRCH)) => break,
                _ if done > 0 => break,
                other => return Err(other.err().unwrap_or(Error(EIO))),
            }
        }
        Ok(())
    }

    /// The same for writing. As on Linux, this also changes what the program cannot write.
    pub fn write_at(&self, start: u64, from: &mut Input) -> Result<()> {
        let before = from.taken();
        while from.left() > 0 {
            let done = from.taken() - before;
            match self.write(start + done as u64, from, true) {
                Ok(1..) => {}
                Err(Error(ESRCH)) => break,
                _ if done > 0 => break,
                other => return Err(other.err().unwrap_or(Error(EIO))),
            }
        }
        Ok(())
    }

    /// One of the files that only the emulator of the process can write.
    pub fn own_file(&self, file: OwnFile) -> Result<Vec<u8>> {
        let request = Request::new(Wish::File, file as u32, Address::NULL, 0);
        ask(&request, || self.find_helper())?;
        Ok(request.data.replace(Vec::new()))
    }
}

// --- Registers ----------------------------------------------------------------------------

/// Reads the first part of one set of registers of a thread that is stopped for the current
/// process, see linux/ptrace.rs.
pub fn read_registers(tid: i32, set: u32, to: &mut [u8]) -> Result<()> {
    let request = Request::new(Wish::GetRegisters, set, Address::NULL, 0);
    ask(&request, || with_registers(tid))?;
    let found = request.data.replace(Vec::new());
    to.copy_from_slice(found.get(..to.len()).ok_or(Error(EIO))?);
    Ok(())
}

/// Changes the first part of a set. The rest stays as it is.
pub fn set_registers(tid: i32, set: u32, new: &[u8]) -> Result<()> {
    let mut data = Vec::new();
    data.try_reserve_exact(new.len()).map_err(|_| Error(ENOMEM))?;
    data.extend_from_slice(new);
    let empty = Request::new(Wish::SetRegisters, set, Address::NULL, new.len() as u32);
    ask(&Request { data: Lock::new(data), ..empty }, || with_registers(tid)).map(|_| ())
}

/// A program for wasm has none that anybody could see. A thread that somebody debugs can start one.
fn with_registers(tid: i32) -> Result<&'static Thread> {
    let thread = find_stopped(tid)?;
    if thread.process().is_emulated() { Ok(thread) } else { Err(Error(EIO)) }
}

/// The part of a range that one request is about. Programs have nothing above 4 GB.
fn range(start: u64, len: usize) -> (Address, u32) {
    match u32::try_from(start) {
        Ok(start) => (Address(start), len.min(MOST_AT_ONCE).min((u32::MAX - start) as usize) as u32),
        Err(_) => (Address::NULL, 0),
    }
}

// --- Answering ------------------------------------------------------------------------------

#[derive(PartialEq, Eq)]
pub enum Served {
    /// There is nothing to do.
    Nothing,
    /// There can be more.
    Done,
    ByEmulator,
}

/// Does the next thing that somebody wants from the current thread, if the kernel can.
pub fn serve(_table: &mut Table, thread: &'static Thread) -> Served {
    if needs_emulator(thread) {
        return Served::ByEmulator;
    }
    let Some(request) = thread.requests.first() else { return Served::Nothing };
    let count = match request.wish {
        Wish::Read => read_here(request, thread),
        _ => request.write_here(thread),
    };
    request.answer(Ok(count));
    Served::Done
}

/// Is there something that only the emulator of the current thread can do? With the table locked.
pub fn needs_emulator(thread: &Thread) -> bool {
    let next = thread.requests.first();
    thread.requests.has_changed_code()
        || next.is_some_and(|request| match request.wish {
            Wish::Read => false,
            Wish::Write => request.is_about_code(thread),
            _ => true,
        })
}

/// A thread writes to the memory of its own process, but not with its own instructions.
fn write_own(request: &Request, thread: &Thread) -> u32 {
    let count = request.write_here(thread);
    if request.is_about_code(thread) {
        // Its next instructions can be there.
        let _table = lock();
        let [start, end] = [request.start.0, request.start.0 + count];
        let changed = match thread.requests.changed.get() {
            [0, 0] => [start, end],
            [first, last] => [first.min(start), last.max(end)],
        };
        thread.requests.changed.set(changed);
        thread.raise();
    }
    count
}

fn read_here(request: &Request, thread: &Thread) -> u32 {
    let count = request.reach(thread);
    let mut data = request.data.lock();
    if data.try_reserve_exact(count as usize).is_err() {
        return 0;
    }
    data.resize(count as usize, 0);
    if with_page_checks(false, || request.start.read_bytes(&mut data)).is_err() {
        data.clear();
    }
    data.len() as u32
}

/// What the emulator of a thread is to do.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Task {
    pub wish: u32,
    pub number: u32,
    pub start: u32,
    /// How many bytes from there on, or how much there is in `data`.
    pub len: u32,
    pub data: [u8; MOST_DATA],
}

/// Hands the next request to the emulator of the current thread.
pub fn take(thread: &'static Thread) -> Option<Task> {
    let _table = lock();
    if !needs_emulator(thread) {
        return None;
    }
    let mut data = [0; MOST_DATA];
    if thread.requests.has_changed_code() {
        let [start, end] = thread.requests.changed.replace([0; 2]);
        return Some(Task { wish: Wish::Write as u32, number: 0, start, len: end - start, data });
    }
    let request = thread.requests.first()?;
    thread.requests.taken.set(request);
    let len = if request.wish == Wish::Write { request.write_here(thread) } else { request.len };
    if request.wish == Wish::SetRegisters {
        let new = request.data.lock();
        data[..new.len()].copy_from_slice(&new);
    }
    let (wish, start) = (request.wish as u32, request.start.0);
    Some(Task { wish, number: request.number, start, len, data })
}

/// The emulator of the current thread has done what it took, and this is what it has found out.
/// Whoever wanted that gets an answer in any case, because otherwise it would sleep forever.
pub fn answer(thread: &'static Thread, result: Result<i32>, from: Address, len: u32) {
    if result == Ok(CALL_IS_OVER) {
        thread.forget_call();
    }
    let found = result.and_then(|_| read_answer(from, len));
    let _table = lock();
    // Whoever has asked can be gone.
    let Some(request) = (unsafe { thread.requests.taken.get().as_ref() }) else { return };
    let count = if request.wish == Wish::Write { request.reach(thread) } else { len };
    request.answer(found.map(|data| {
        request.data.replace(data);
        count
    }));
}

fn read_answer(from: Address, len: u32) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    if len > LONGEST_ANSWER || data.try_reserve_exact(len as usize).is_err() {
        return Err(Error(ENOMEM));
    }
    data.resize(len as usize, 0);
    from.read_bytes(&mut data)?;
    Ok(data)
}
