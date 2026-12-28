//! Processes, threads and signals.

use super::events::pidfd;
use super::files::Text;
use super::limits::Usage;
use super::{Args, ENOSYS};
use crate::abi::*;
use crate::attention::{self, News, Taken};
use crate::host;
use crate::names::{self, Path};
use crate::process::{self, CONTINUED, Doing, Program, STOPPED, Texts, WEXITED, WNOWAIT, Which};
use crate::program::Address;
use crate::signals::{self, Action, Origin};
use crate::thread::{Thread, enter, leave, leave_with_flag};
use crate::{Error, Result, reply};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let process = thread.process();
    match number {
        // exit is for a thread. The emulator does it itself, with `exit_thread`.
        93 => process::exit_thread(thread, args.int(0)),
        94 => Ok(process::exit(thread, args.int(0)) as i64),
        95 => waitid(thread, args),
        // Only Linux itself needs restart_syscall, to go on with a call after a signal.
        128 => Err(Error(EINTR)),
        129 => done(process::kill(process, args.int(0), args.int(1))),
        134 => sigaction(thread, args),
        135 => sigprocmask(thread, args),
        154 => done(process::set_group(process, args.int(0), args.int(1))),
        155 => process::group_of(process, args.int(0)).map(i64::from),
        156 => process::session_of(process, args.int(0)).map(i64::from),
        157 => process::start_session(process).map(i64::from),
        172 => Ok(thread.pid.get() as i64),
        173 => Ok(process::parent_of(process) as i64),
        178 => Ok(thread.tid.get() as i64),
        221 => execute(thread, AT_FDCWD, [args.address(0)?, args.address(1)?, args.address(2)?], 0),
        260 => wait4(thread, args),
        281 => execveat(thread, args),
        _ => Err(Error(ENOSYS)),
    }
}

fn done(result: Result<()>) -> Result<i64> {
    result.map(|()| 0)
}

// --- Programs -----------------------------------------------------------------------------

fn execveat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(4);
    names::check_flags(flags, AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW)?;
    execute(thread, args.int(0), [args.address(1)?, args.address(2)?, args.address(3)?], flags)
}

fn execute(thread: &'static Thread, dirfd: i32, texts: [Address; 3], flags: u32) -> Result<i64> {
    let program = open_program(thread, dirfd, texts, flags)?;
    process::exec(thread, program)
}

/// Not part of `execute`, because that never returns and frees nothing.
fn open_program(
    thread: &'static Thread,
    dirfd: i32,
    [path, args, env]: [Address; 3],
    flags: u32,
) -> Result<Program> {
    let mut text = Text::new();
    let path = Path { dirfd, text: text.read_for(path, flags) };
    let mut args = Texts::from_pointers(args)?;
    args.add_empty_if_none()?;
    Program::open_at(thread.process(), path, flags, &args, &Texts::from_pointers(env)?)
}

// --- Waiting --------------------------------------------------------------------------------

/// The size of a `siginfo_t`, as 32-bit numbers.
const INFO_SIZE: usize = 32;

fn wait4(thread: &'static Thread, args: &Args) -> Result<i64> {
    // __WNOTHREAD, __WALL and __WCLONE make no difference here.
    const IGNORED: u32 = 0xe000_0000;
    let options = args.uint(2);
    if options & !(WNOHANG | WUNTRACED | WCONTINUED | IGNORED) != 0 {
        return Err(Error(EINVAL));
    }
    let which = Which::from_number(thread.process(), args.int(0));
    let (status, usage) = (args.address(1)?, args.address(3)?);
    let Some(report) = process::wait(thread, which, options | WEXITED, |_| Ok(()))? else { return Ok(0) };
    // As on Linux, the child is gone even if one of the addresses is wrong.
    status.write_optional(&report.status)?;
    usage.write_optional(&Usage::new(report.run_time))?;
    Ok(report.pid as i64)
}

fn waitid(thread: &'static Thread, args: &Args) -> Result<i64> {
    const IGNORED: u32 = 0xe000_0000;
    let options = args.uint(3);
    let asks_for = WEXITED | WUNTRACED | WCONTINUED;
    if options & !(asks_for | WNOHANG | WNOWAIT | IGNORED) != 0 || options & asks_for == 0 {
        return Err(Error(EINVAL));
    }
    let id = args.int(1);
    let mut may_wait = true;
    let which = match args.int(0) {
        0 => Which::Any,
        1 if id > 0 => Which::Process(id),
        2 if id > 0 => Which::Group(id),
        2 if id == 0 => Which::from_number(thread.process(), 0),
        3 if id >= 0 => {
            let (process, waits) = pidfd::get(thread, id)?;
            may_wait = waits;
            Which::Exactly(process)
        }
        _ => return Err(Error(EINVAL)),
    };
    let fails = !may_wait && options & WNOHANG == 0;
    let options = if fails { options | WNOHANG } else { options };
    let (to, usage) = (args.address(2)?, args.address(4)?);
    // As on Linux, all fields are zero if there is nothing to tell.
    let mut info = [0i32; INFO_SIZE];
    if let Some(report) = process::wait(thread, which, options, |_| Ok(()))? {
        let (code, status) = match report.status {
            CONTINUED => (signals::CLD_CONTINUED, SIGCONT),
            status if status & 0xff == STOPPED && report.is_traced => (signals::CLD_TRAPPED, status >> 8),
            status if status & 0xff == STOPPED => (signals::CLD_STOPPED, status >> 8),
            status if status & 0x7f == 0 => (signals::CLD_EXITED, status >> 8),
            status => (signals::CLD_KILLED, status & 0x7f),
        };
        info[0] = SIGCHLD;
        info[2] = code;
        info[4] = report.pid;
        info[5] = report.uid as i32;
        info[6] = status;
        usage.write_optional(&Usage::new(report.run_time))?;
    } else if fails {
        return Err(Error(EAGAIN));
    }
    to.write_optional(&info)?;
    Ok(0)
}

// --- Signals ----------------------------------------------------------------------------------

/// The size of a set of signals, which every call with one passes.
const SET_SIZE: i64 = 8;

pub fn check_size(size: i64) -> Result<()> {
    if size == SET_SIZE { Ok(()) } else { Err(Error(EINVAL)) }
}

fn sigaction(thread: &'static Thread, args: &Args) -> Result<i64> {
    check_size(args.long(3))?;
    let new = args.address(1)?.read_optional::<Action>()?;
    let old = process::change_action(thread.process(), args.int(0), new)?;
    args.address(2)?.write_optional(&old)?;
    Ok(0)
}

fn sigprocmask(thread: &'static Thread, args: &Args) -> Result<i64> {
    check_size(args.long(3))?;
    let blocked = thread.blocked();
    if let Some(set) = args.address(1)?.read_optional::<u64>()? {
        thread.block(match args.int(0) {
            SIG_BLOCK => blocked | set,
            SIG_UNBLOCK => blocked & !set,
            SIG_SETMASK => set,
            _ => return Err(Error(EINVAL)),
        });
    }
    args.address(2)?.write_optional(&blocked)?;
    Ok(0)
}

// --- Special calls. See docs/machine.md --------------------------------------------------------
//
// Each one first makes sure that the thread may use the kernel, and does the rest in a
// function that is not inlined.

/// What the emulator keeps for each thread. The kernel fills in two of its fields.
const FLAG: u32 = 16;
const TID: u32 = 32;
const CONTROL_SIZE: u32 = 64;

#[unsafe(export_name = "linux_1.attach")]
pub extern "C" fn attach(cpu: Address) {
    #[inline(never)]
    fn act(thread: &Thread, cpu: Address) {
        thread.cpu.set(cpu.0);
        // If this is no address at all, the emulator is broken. It will notice.
        if cpu.0.is_multiple_of(4) && cpu.0.checked_add(CONTROL_SIZE).is_some() {
            let _ = cpu.add(FLAG).write(&(thread.index() as u32 * 64));
            let _ = cpu.add(TID).write(&thread.tid.get());
        }
    }
    let thread = enter();
    act(thread, cpu);
    leave(thread, ());
}

#[unsafe(export_name = "linux_1.check_in")]
pub extern "C" fn check_in() -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread) -> i32 {
        attention::check_in(thread) as i32
    }
    let thread = enter();
    leave(thread, act(thread))
}

/// What the emulator needs to run a handler. Signal 0 says instead that the child of a
/// `vfork` was killed, and that this thread is the parent again. `pid` is the child then. If
/// that is 0 too, the process was stopped, and this has ended the call.
/// Signal -1 says that there is something for `take_request`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Delivery {
    signal: i32,
    code: i32,
    pid: i32,
    uid: u32,
    status: i32,
    reserved: u32,
    value: u64,
    address: u64,
    handler: u64,
    flags: u64,
    restorer: u64,
    old_mask: u64,
    done: u64,
}

const _: () = assert!(size_of::<Delivery>() == 80);

impl Delivery {
    fn of(taken: &Taken) -> Self {
        let (origin, action) = (taken.origin, taken.action);
        let done = if taken.never_restarts { result(taken.progress) } else { taken.progress as i32 };
        Self {
            signal: taken.signal,
            code: origin.code,
            pid: origin.pid,
            uid: origin.uid,
            status: origin.status,
            reserved: 0,
            value: origin.value,
            address: origin.address,
            handler: action.handler,
            flags: action.flags,
            restorer: action.restorer,
            old_mask: taken.blocked,
            done: done as u64,
        }
    }
}

/// Of a call that does not go on.
fn result(done: u32) -> i32 {
    if done > 0 { done as i32 } else { -EINTR }
}

/// What `take_signal` returns: there is a `Delivery`.
const IS_FOUND: i32 = 1;
/// The thread runs only its next instruction, and then says so with `fault`.
const STEPS: i32 = 2;
/// The thread calls `stop_at_call` before and after each call.
const STOPS_AT_CALLS: i32 = 4;

#[unsafe(export_name = "linux_1.take_signal")]
pub extern "C" fn take_signal(to: Address) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, to: Address) -> i32 {
        let news = attention::take_signal(thread);
        let steps = if thread.steps() { STEPS } else { 0 };
        let steps = if thread.stops_at_calls() { steps | STOPS_AT_CALLS } else { steps };
        let delivery = match news {
            None => return steps,
            Some(News::Signal(taken)) => Delivery::of(&taken),
            Some(News::ChildEnded(pid)) => Delivery { pid, ..Delivery::default() },
            Some(News::Request) => Delivery { signal: -1, ..Delivery::default() },
            Some(News::CallEnded(done)) => Delivery { done: result(done) as u64, ..Delivery::default() },
        };
        match to.write(&delivery) {
            Ok(()) => IS_FOUND | steps,
            // The emulator is broken, and so is the program.
            Err(_) => process::exit_broken(thread, SIGSEGV),
        }
    }
    let thread = enter();
    leave(thread, act(thread, to))
}

#[unsafe(export_name = "linux_1.fault")]
pub extern "C" fn fault(signal: i32, code: i32, address: i64) {
    #[inline(never)]
    fn act(thread: &'static Thread, signal: i32, code: i32, address: u64) {
        let origin = Origin { code, address, ..Origin::default() };
        if process::fault(thread, signal, origin).is_err() {
            process::exit_broken(thread, SIGSEGV);
        }
    }
    let thread = enter();
    act(thread, signal, code, address as u64);
    leave(thread, ());
}

/// The thread is going to make a call (0), has made it (1), or is going to end with a status (2).
/// Returns whether its debugger wants to stop it there. Then `take_signal` does that.
#[unsafe(export_name = "linux_1.stop_at_call")]
pub extern "C" fn stop_at_call(what: i32, status: i32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, what: i32, status: i32) -> i32 {
        let doing = match what {
            0 => Doing::Call,
            1 => Doing::CallIsOver,
            _ => Doing::Exit((status & 0xff) << 8),
        };
        process::announce(thread, doing) as i32
    }
    let thread = enter();
    leave(thread, act(thread, what, status))
}

/// What another process wants from the emulator, see process/requests.rs. Returns 0 if it does
/// not want it any more.
#[unsafe(export_name = "linux_1.take_request")]
pub extern "C" fn take_request(to: Address) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, to: Address) -> i32 {
        let Some(task) = process::take(thread) else { return 0 };
        match to.write(&task) {
            Ok(()) => 1,
            Err(_) => process::exit_broken(thread, SIGSEGV),
        }
    }
    let thread = enter();
    leave(thread, act(thread, to))
}

/// The emulator has done that, or could not. `result` is 0 or minus an error, and the data is
/// what the other process gets.
#[unsafe(export_name = "linux_1.answer")]
pub extern "C" fn answer(result: i32, data: Address, len: u32) {
    #[inline(never)]
    fn act(thread: &'static Thread, result: i32, data: Address, len: u32) {
        let result = match result {
            0.. => Ok(result),
            -4095..0 => Err(Error(-result)),
            _ => Err(Error(EIO)),
        };
        process::answer(thread, result, data, len);
    }
    let thread = enter();
    act(thread, result, data, len);
    leave(thread, ());
}

#[unsafe(export_name = "linux_1.exec_info")]
pub extern "C" fn exec_info(to: Address, len: u32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, to: Address, len: u32) -> i32 {
        let mut args = thread.process().args.lock();
        let size = args.with_file().len();
        let copied = if (len as usize) < size { Ok(()) } else { args.give(to) };
        reply(copied.map(|()| size as i32))
    }
    let thread = enter();
    leave(thread, act(thread, to, len))
}

/// For AT_SECURE: C libraries do not trust the environment then.
#[unsafe(export_name = "linux_1.is_secure")]
pub extern "C" fn is_secure() -> i32 {
    let thread = enter();
    let is_secure = thread.process().args.lock().is_secure;
    leave(thread, is_secure as i32)
}

#[unsafe(export_name = "linux_1.program_fd")]
pub extern "C" fn program_fd() -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread) -> i32 {
        let process = thread.process();
        let Some(file) = process.program() else { return -ENOENT };
        let file = file.keep();
        reply(process.files.add(file, true, 0).inspect_err(|_| file.release()))
    }
    let thread = enter();
    leave(thread, act(thread))
}

/// What a file has in it, and which one it is.
#[repr(C)]
#[derive(Clone, Copy)]
struct FileId {
    contents: host::Identity,
    device: u64,
    node: u64,
}

#[unsafe(export_name = "linux_1.file_id")]
pub extern "C" fn file_id(fd: i32, to: Address) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, fd: i32, to: Address) -> i32 {
        let identify = || {
            let file = thread.process().files.get(fd)?;
            if file.is_zero_device() {
                return Ok(1);
            }
            // As on Linux, nothing else can be mapped.
            let place = file.location().filter(|_| file.is_file()).ok_or(Error(ENODEV))?;
            let contents = host::identify(&file)?;
            to.write(&FileId { contents, device: place.device(), node: place.node }).map(|()| 0)
        };
        reply(identify())
    }
    let thread = enter();
    leave(thread, act(thread, fd, to))
}

/// Where an open file is, as `/proc/self/fd` says it. The emulator needs that for
/// `/proc/self/maps`, also where nobody has mounted `/proc`.
#[unsafe(export_name = "linux_1.file_path")]
pub extern "C" fn file_path(fd: i32, to: Address, size: u32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, fd: i32, to: Address, size: u32) -> i32 {
        let write = || {
            let process = thread.process();
            let mut buffer = [0; PATH_MAX as usize];
            let file = process.files.get(fd)?;
            let start = file.describe(&process.root(&process.directory().file), &mut buffer)?;
            let path = &buffer[start..];
            let path = &path[..path.len().min(size as usize)];
            to.write_bytes(path)?;
            Ok(path.len() as i32)
        };
        reply(write())
    }
    let thread = enter();
    leave(thread, act(thread, fd, to, size))
}

/// This always returns, also if the current thread has to end. The worker has counted the new
/// one before, and has to hear if there is none.
#[unsafe(export_name = "linux_1.start_thread")]
pub extern "C" fn start_thread(cpu: Address, tid_address: Address) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, cpu: Address, tid_address: Address) -> i32 {
        reply(process::start_thread(thread, cpu, tid_address))
    }
    let thread = enter();
    let result = act(thread, cpu, tid_address);
    leave_with_flag(thread);
    result
}

#[unsafe(export_name = "linux_1.exit_thread")]
pub extern "C" fn exit_thread(status: i32, release: Address) {
    #[inline(never)]
    fn act(thread: &'static Thread, status: i32, release: Address) -> ! {
        // Nothing uses the emulator's stack from here on.
        let _ = release.write(&0u32);
        process::exit_thread(thread, status)
    }
    act(enter(), status, release)
}

#[unsafe(export_name = "linux_1.hold_others")]
pub extern "C" fn hold_others(is_held: i32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, is_held: bool) -> i32 {
        if !is_held {
            process::let_others_go(thread);
            return 0;
        }
        reply(process::hold_others(thread).map(|()| 0))
    }
    let thread = enter();
    leave(thread, act(thread, is_held != 0))
}

#[unsafe(export_name = "linux_1.fork")]
pub extern "C" fn fork(cpu: Address, ranges: Address, count: u32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, cpu: Address, ranges: Address, count: u32) -> i32 {
        reply(process::fork(thread, cpu, ranges, count))
    }
    let thread = enter();
    leave(thread, act(thread, cpu, ranges, count))
}

#[unsafe(export_name = "linux_1.vfork")]
pub extern "C" fn vfork() -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread) -> i32 {
        reply(process::vfork(thread).map(|()| 0))
    }
    let thread = enter();
    leave(thread, act(thread))
}

#[unsafe(export_name = "linux_1.poke")]
pub extern "C" fn poke(tid: i32) {
    #[inline(never)]
    fn act(thread: &'static Thread, tid: i32) {
        process::poke(thread.process(), tid);
    }
    let thread = enter();
    act(thread, tid);
    leave(thread, ());
}
