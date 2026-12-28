//! Linux's system calls, as far as the emulator has something to do with them: those
//! about the program's memory, its threads and its registers. The kernel does the rest.

use crate::architecture::*;
use crate::kernel::errno::*;
use crate::kernel::{self, Doing, Error, Result, check, number::*};
use crate::mappings::{PAGE, READ, WRITE};
use crate::memory::{self, MODE, Request};
use crate::run::stop_before;
use crate::threads::{self, Thread};
use crate::{far, proc_files, signals, views};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};
use guest::memory_mode;

/// What becomes of a call.
enum Outcome {
    /// The program gets this result.
    Result(i64),
    /// The registers are already what they have to be.
    Done,
}

impl From<Result<i64>> for Outcome {
    fn from(result: Result<i64>) -> Self {
        Outcome::Result(result.unwrap_or_else(|Error(error)| -error as i64))
    }
}

impl From<Result<()>> for Outcome {
    fn from(result: Result<()>) -> Self {
        result.map(|()| 0i64).into()
    }
}

/// A far address is above 4 GB.
impl From<Result<u64>> for Outcome {
    fn from(result: Result<u64>) -> Self {
        result.map(|address| address as i64).into()
    }
}

impl From<Result<u32>> for Outcome {
    fn from(result: Result<u32>) -> Self {
        result.map(|address| address as i64).into()
    }
}

/// What the kernel answers instead of a result, see seccomp.rs there.
const KILLED: i64 = i64::MIN;
/// A filter of the program answers EINTR. No signal has come in, so this does not make the call again.
const ONLY_EINTR: i64 = i64::MIN + 1;

/// Carries out the call that the program has just made. `pc` is behind the instruction. Returns
/// whether it is over: if a signal has interrupted it, it can be made again.
pub fn carry_out<A: Linux>(thread: &mut Thread<A>) -> bool {
    // What traps for good does so again at once. After a call, the same address can be new memory.
    thread.common.repeated = [0; 2];
    let call = A::call(&thread.cpu);
    let outcome = match call.number {
        // The numbers of the calls that the emulator handles, in ranges, so that all others
        // get to the kernel quickly.
        OPENAT | OPENAT2 | EXIT | EXIT_GROUP | SET_TID_ADDRESS => own(thread, &call),
        SIGALTSTACK | RT_SIGRETURN | SHMAT | SHMDT | BRK..=MADVISE => own(thread, &call),
        REMAP_FILE_PAGES | EXECVEAT | MEMBARRIER | MLOCK2 | PKEY_MPROTECT | CLONE3 => {
            own(thread, &call)
        }
        IO_SETUP | IO_DESTROY | SETRLIMIT | PRLIMIT64 => own(thread, &call),
        _ => Outcome::Result(A::kernel_call(&mut thread.cpu, &call)),
    };
    if let (RT_SIGACTION, &Outcome::Result(0)) = (call.number, &outcome) {
        signals::note_handler(thread, call.arguments[0], call.arguments[1]);
    }
    match outcome {
        Outcome::Result(result) if result == -EINTR as i64 => {
            // Until it is clear whether a handler wants to know, the program is still at the
            // instruction. The kernel can hold and save the thread in this state.
            A::control_mut(&mut thread.cpu).pc -= A::CALL_LENGTH;
            thread.common.was_interrupted = true;
            signals::take_signals(thread);
            return false;
        }
        // A filter of the program has ended the thread, but not the process.
        Outcome::Result(KILLED) => thread.exit(signals::SIGSYS),
        Outcome::Result(ONLY_EINTR) => A::set_result(&mut thread.cpu, -EINTR as i64),
        Outcome::Result(result) => A::set_result(&mut thread.cpu, result),
        Outcome::Done => {}
    }
    true
}

fn own<A: Linux>(thread: &mut Thread<A>, call: &Call) -> Outcome {
    let a = &call.arguments;
    let mode_before = MODE.load(SeqCst);
    let outcome: Outcome = match call.number {
        MMAP => {
            let request = Request {
                address: a[0],
                length: a[1],
                protection: a[2] as u32,
                flags: a[3] as u32,
                fd: a[4] as i32,
                offset: a[5],
            };
            memory::lock().map_for_thread(&request, &mut thread.common.refused_heaps).into()
        }
        MUNMAP => unmap(a[0], a[1]).into(),
        // Keys for protection need a CPU that has them.
        PKEY_MPROTECT if a[3] as i32 != -1 => Err::<i64, _>(Error(EINVAL)).into(),
        MPROTECT | PKEY_MPROTECT => {
            let (result, has_taken_rights) = protect(a[0], a[1], a[2] as u32);
            thread.common.has_opened = result == Ok(true);
            if has_taken_rights {
                // No other thread may go on with what it has seen before.
                threads::synchronize(thread);
            }
            result.map(|_| ()).into()
        }
        MREMAP => {
            memory::lock().remap(thread.control(), a[0], a[1], a[2], a[3] as u32, a[4]).into()
        }
        MADVISE => {
            let result = advise(a[0], a[1], a[2] as u32);
            memory::lock().settle();
            result.into()
        }
        SETRLIMIT | PRLIMIT64 => {
            let result = kernel::call(call.number, *a);
            memory::lock().forget_limit();
            Outcome::Result(result)
        }
        BRK => Outcome::Result(memory::lock().set_break(a[0]) as i64),
        MSYNC => sync(call).into(),
        MINCORE => is_in_memory(thread, a[0], a[1], a[2]).into(),
        // Nothing is ever moved out of memory.
        MLOCK | MUNLOCK | MLOCK2 => lock_range(a[0], a[1]).into(),
        MLOCKALL if a[0] == 0 || a[0] > 7 => Err::<i64, _>(Error(EINVAL)).into(),
        MLOCKALL | MUNLOCKALL => Outcome::Result(0),
        SHMAT => attach_shared(call).into(),
        SHMDT => detach_shared(call).into(),
        REMAP_FILE_PAGES => Err::<i64, _>(Error(EINVAL)).into(),

        IO_SETUP => set_up_ring(&call).into(),
        IO_DESTROY => destroy_ring(&call).into(),

        CLONE => {
            let request = A::clone_request(a);
            thread.clone(request).into()
        }
        // Docker does not allow it either, because its filter cannot look at the flags. So
        // every C library can do without it.
        CLONE3 => Err::<i64, _>(Error(ENOSYS)).into(),
        SET_TID_ADDRESS => {
            thread.common.clear_tid = a[0];
            kernel::call_with(GETTID, &[]).into()
        }
        MEMBARRIER => barrier(thread, a[0] as u32, a[1] as u32).into(),
        EXIT | EXIT_GROUP if !stop_before(thread, Doing::Exit(a[0] as i32)) => {
            return Outcome::Done;
        }
        EXIT if !thread.is_vfork_child() => thread.exit(a[0] as i32 & 0xFF),
        // These only return in the child of a `vfork`. Then the thread is the parent again.
        EXIT | EXIT_GROUP => {
            let pid = kernel::call(EXIT_GROUP, *a);
            thread.end_vfork(pid);
            Outcome::Done
        }
        EXECVE | EXECVEAT => match kernel::call(call.number, *a) {
            pid if pid > 0 && thread.is_vfork_child() => {
                thread.end_vfork(pid);
                Outcome::Done
            }
            result => Outcome::Result(result),
        },

        SIGALTSTACK => signals::sigaltstack(thread, a[0], a[1]).into(),
        RT_SIGRETURN => {
            signals::return_from_handler(thread);
            Outcome::Done
        }
        OPENAT => match proc_files::open(thread, a[1], a[2]) {
            Some(result) => result.into(),
            None => return Outcome::Result(kernel::call(call.number, *a)),
        },
        _ => return Outcome::Result(kernel::call(call.number, *a)),
    };
    if let Outcome::Result(result) = outcome {
        kernel::trace(call.number, a, result);
    }
    const NEW_MEMORY: u32 = memory_mode::SHARED | memory_mode::BEHIND | memory_mode::FAR;
    if MODE.load(SeqCst) & !mode_before & NEW_MEMORY != 0 {
        // Another thread can get the address as soon as this call returns, and the code that it
        // runs does not know about such memory yet.
        threads::synchronize(thread);
    }
    outcome
}

/// So many addresses can be in use on Linux.
const ADDRESSES: u64 = 1 << 47;

/// Here, there is never anything behind this one: not in the first 4 GB, as every mapping ends
/// at an address that has 32 bits.
const LAST: u32 = 0xFFFF_F000;

fn unmap(address: u64, length: u64) -> Result<()> {
    let end = address.checked_add(length).filter(|&end| end <= ADDRESSES).ok_or(Error(EINVAL))?;
    if length == 0 || address % PAGE as u64 != 0 {
        return Err(Error(EINVAL));
    }
    let mut memory = memory::lock();
    if views::is_name(address) {
        return memory.unmap_names(address, length);
    }
    if far::has(address) {
        return memory.munmap_far(address, length);
    }
    if address >= LAST as u64 || memory.unmap_heap(address..end)? {
        return Ok(());
    }
    memory.unmap(address as u32..memory::page_up(end.min(LAST as u64)).unwrap_or(LAST))
}

/// Returns the same as `Memory::protect`, and whether this has taken rights away from a process that counts on them.
fn protect(address: u64, length: u64, protection: u32) -> (Result<bool>, bool) {
    let mut memory = memory::lock();
    let result = if far::has(address) {
        memory.protect_far(address, length, protection).map(|()| false)
    } else {
        memory.protect(address, length, protection)
    };
    // Under the same lock, or another thread could take this for its own call, and this one would not wait.
    (result, memory.has_taken_rights())
}

fn advise(address: u64, length: u64, advice: u32) -> Result<()> {
    let mut memory = memory::lock();
    if far::has(address) {
        return memory.advise_far(address, length, advice);
    }
    memory.advise(address, length, advice)
}

fn lock_range(address: u64, length: u64) -> Result<()> {
    let start = address & !(PAGE as u64 - 1);
    memory::lock().require(start, length + (address - start)).map(|_| ())
}

fn sync(call: &Call) -> Result<i64> {
    const ASYNC: u64 = 1;
    const SYNC: u64 = 4;
    let [address, length, flags, ..] = call.arguments;
    if flags & !7 != 0 || flags & (ASYNC | SYNC) == ASYNC | SYNC || address % PAGE as u64 != 0 {
        return Err(Error(EINVAL));
    }
    let range = memory::lock().require(address, length)?;
    // Only shared memory belongs to a file that has to be written.
    if guest::memory::is_shared(range.start as u64) {
        check(kernel::call(MSYNC, call.arguments))
    } else {
        Ok(0)
    }
}

fn is_in_memory<A: Linux>(thread: &Thread<A>, address: u64, length: u64, to: u64) -> Result<()> {
    let range = memory::lock().require(address, length)?;
    let pages = (range.len() / PAGE as usize) as u64;
    if !memory::allows(to..to.saturating_add(pages), WRITE) {
        return Err(Error(EFAULT));
    }
    guest::memory::fill(thread.control(), to, 1, pages as usize);
    Ok(())
}

/// `shmat`. The kernel finds the place, and the mappings have to know about it.
fn attach_shared(call: &Call) -> Result<u64> {
    const READ_ONLY: u64 = 0o10000;
    let is_fixed = call.arguments[1] != 0;
    let address = check(kernel::call(SHMAT, call.arguments))?;
    let protection = if call.arguments[2] & READ_ONLY != 0 { 1 } else { 3 };
    // The size is only known to the kernel, which tells it for a call of its own.
    const IPC_STAT: u64 = 2;
    let mut info = [0u64; 14];
    let to = info.as_mut_ptr() as usize as u64;
    kernel::call_with(SHMCTL, &[call.arguments[0], IPC_STAT, to])?;
    let read = |index: usize| unsafe { core::ptr::read_volatile(&info[index]) };
    let length = memory::page_up(read(6)).ok_or(Error(EINVAL))?;
    let (block, key) = (call.arguments[0], read(0) as u32);
    memory::lock().note_block(address as u32, is_fixed, length, protection, block, key)
}

fn detach_shared(call: &Call) -> Result<i64> {
    let address = call.arguments[0];
    // The kernel only knows one address for each place.
    let place = memory::lock().block_at(address)?;
    let result = kernel::call_with(SHMDT, &[place as u64])?;
    memory::lock().forget_block(address)?;
    Ok(result)
}

/// `io_setup`. The kernel puts the results of this context into a ring in the program's
/// memory, and we find the place for it. See kernel/babayaga/src/aio.rs.
fn set_up_ring(call: &Call) -> Result<i64> {
    const HEADER: u64 = 32;
    const RESULT: u64 = 32;
    const MOST: u64 = 65536;
    const PRIVATE_AND_ANONYMOUS: u32 = 0x22;
    let [count, to, ..] = call.arguments;
    // Linux makes the ring twice as large as the program has asked for, or more.
    let results = 2 * (count as u32 as u64).clamp(16, MOST) + 2;
    let length = (HEADER + results * RESULT).next_multiple_of(PAGE as u64);
    let ring = memory::lock().map(&Request {
        address: 0,
        length,
        protection: (READ | WRITE) as u32,
        flags: PRIVATE_AND_ANONYMOUS,
        fd: -1,
        offset: 0,
    })? as u32;
    let result = kernel::call_with(IO_SETUP, &[count, to, ring as u64, length]);
    if result.is_err() {
        memory::lock().unmap(ring..ring + length as u32)?;
    }
    result
}

/// `io_destroy`. The kernel knows how long the ring is.
fn destroy_ring(call: &Call) -> Result<i64> {
    let ring = call.arguments[0];
    let length = kernel::call_with(IO_DESTROY, &[ring])?;
    memory::lock().unmap(ring as u32..ring as u32 + length as u32)?;
    Ok(0)
}

/// The commands of `membarrier` that this process has said it will use. A child of `fork` has
/// them too, and another program begins without any.
static REGISTERED: AtomicU32 = AtomicU32::new(0);

fn barrier<A: Linux>(thread: &Thread<A>, command: u32, flags: u32) -> Result<i64> {
    const QUERY: u32 = 0;
    const GLOBAL: u32 = 1;
    const PRIVATE: u32 = 8;
    const REGISTER_PRIVATE: u32 = 16;
    const PRIVATE_FOR_CODE: u32 = 32;
    const REGISTER_PRIVATE_FOR_CODE: u32 = 64;
    if flags != 0 {
        return Err(Error(EINVAL));
    }
    match command {
        QUERY => {
            Ok((GLOBAL | PRIVATE | REGISTER_PRIVATE | PRIVATE_FOR_CODE | REGISTER_PRIVATE_FOR_CODE)
                as i64)
        }
        PRIVATE | PRIVATE_FOR_CODE if REGISTERED.load(SeqCst) & command == 0 => Err(Error(EPERM)),
        GLOBAL | PRIVATE | PRIVATE_FOR_CODE => {
            threads::synchronize(thread);
            Ok(0)
        }
        REGISTER_PRIVATE | REGISTER_PRIVATE_FOR_CODE => {
            // Each of them stands right above the command that it is for.
            REGISTERED.fetch_or(command >> 1, SeqCst);
            Ok(0)
        }
        _ => Err(Error(EINVAL)),
    }
}
