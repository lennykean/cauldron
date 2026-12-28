//! Sending signals to one thread or with a value, and waiting for them.

use super::events::pidfd;
use super::processes::check_size;
use super::{Args, ENOSYS};
use crate::abi::*;
use crate::process::{self, Which};
use crate::signals::{Origin, SI_KERNEL, SI_TIMER, SI_TKILL, SI_USER};
use crate::thread::Thread;
use crate::waiting;
use crate::{Error, Result};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        // tkill
        130 => send(thread, None, args.int(0), args.int(1), SI_TKILL),
        // tgkill
        131 => send(thread, Some(args.int(0)), args.int(1), args.int(2), SI_TKILL),
        // rt_sigsuspend
        133 => {
            check_size(args.long(1))?;
            let mask = args.address(0)?.read()?;
            waiting::wait_for_signal(thread, mask).map(i64::from)
        }
        // rt_sigpending. A program may ask for fewer bytes.
        136 => {
            let size = args.long(1) as u64;
            if size > size_of::<u64>() as u64 {
                return Err(Error(EINVAL));
            }
            let waiting = thread.pending.set() | thread.process().signals.pending.set();
            let set = waiting & thread.blocked();
            args.address(0)?.write_bytes(&set.to_ne_bytes()[..size as usize]).map(|()| 0)
        }
        // rt_sigtimedwait
        137 => {
            check_size(args.long(3))?;
            let wanted = args.address(0)?.read()?;
            let timeout = args.address(2)?.read_optional::<Timespec>()?;
            let timeout = timeout.map(|timeout| timeout.nanoseconds()).transpose()?;
            let (signal, origin) = waiting::take_signal(thread, wanted, timeout)?;
            args.address(1)?.write_optional(&Info::new(signal, &origin))?;
            Ok(signal as i64)
        }
        // rt_sigqueueinfo
        138 => {
            let info = args.address(2)?.read::<Info>()?;
            let (pid, signal) = (args.int(0), args.int(1));
            info.check_sender(thread, pid)?;
            process::queue(thread.process(), Which::Process(pid), signal, info.origin(signal)).map(|()| 0)
        }
        // rt_tgsigqueueinfo
        240 => {
            let info = args.address(3)?.read::<Info>()?;
            let (pid, tid, signal) = (args.int(0), args.int(1), args.int(2));
            if pid <= 0 || tid <= 0 {
                return Err(Error(EINVAL));
            }
            info.check_sender(thread, tid)?;
            process::kill_thread(thread.process(), Some(pid), tid, signal, info.origin(signal)).map(|()| 0)
        }
        // pidfd_send_signal
        424 => {
            let signal = args.int(1);
            if args.uint(3) != 0 {
                return Err(Error(EINVAL));
            }
            let (receiver, _) = pidfd::get(thread, args.int(0))?;
            let origin = match args.address(2)?.read_optional::<Info>()? {
                None => Origin { code: SI_USER, ..sender(thread) },
                Some(info) if info.signal != signal => return Err(Error(EINVAL)),
                Some(info) => {
                    info.check_sender(thread, receiver.pid)?;
                    info.origin(signal)
                }
            };
            process::queue(thread.process(), Which::Exactly(receiver), signal, origin).map(|()| 0)
        }
        _ => Err(Error(ENOSYS)),
    }
}

/// What a signal says about the process that has sent it.
fn sender(thread: &Thread) -> Origin {
    let process = thread.process();
    let uid = process.user.lock().uid;
    Origin { pid: process.pid.get(), uid, ..Origin::default() }
}

fn send(thread: &'static Thread, pid: Option<i32>, tid: i32, signal: i32, code: i32) -> Result<i64> {
    if tid <= 0 || pid.is_some_and(|pid| pid <= 0) {
        return Err(Error(EINVAL));
    }
    let origin = Origin { code, ..sender(thread) };
    process::kill_thread(thread.process(), pid, tid, signal, origin).map(|()| 0)
}

/// `siginfo`. What is in it depends on where the signal comes from.
#[repr(C)]
#[derive(Clone, Copy)]
pub(super) struct Info {
    pub signal: i32,
    error: i32,
    code: i32,
    padding: i32,
    /// Usually the numbers of the sending process and its user. For a timer, its own number
    /// and how often it went off again. For a fault, both are the address.
    who: [i32; 2],
    /// The value that came with the signal, or how a child has ended.
    value: u64,
    rest: [u64; 12],
}

const _: () = assert!(size_of::<Info>() == 128);

impl Info {
    pub fn new(signal: i32, origin: &Origin) -> Self {
        let &Origin { code, pid, uid, status, value, address } = origin;
        let (who, value) = match code {
            _ if is_fault(signal, code) => ([address as i32, (address >> 32) as i32], 0),
            SI_TIMER => ([pid, status], value),
            1.. if signal == SIGCHLD => ([pid, uid as i32], status as u32 as u64),
            _ => ([pid, uid as i32], value),
        };
        Self { signal, error: 0, code, padding: 0, who, value, rest: [0; 12] }
    }

    /// The other way around, for a signal that a program describes itself.
    pub fn origin(&self, signal: i32) -> Origin {
        let Self { code, who: [first, second], value, .. } = *self;
        if is_fault(signal, code) {
            let address = first as u32 as u64 | (second as u64) << 32;
            return Origin { code, address, ..Origin::default() };
        }
        let status = if code == SI_TIMER { second } else { value as i32 };
        Origin { code, pid: first, uid: second as u32, status, value, address: 0 }
    }

    /// Only a program itself gets signals from it that seem to come from the kernel, from
    /// `kill` or from `tgkill`.
    fn check_sender(&self, thread: &Thread, receiver: i32) -> Result<()> {
        let is_plain = self.code < 0 && self.code != SI_TKILL;
        if is_plain || receiver == thread.pid.get() { Ok(()) } else { Err(Error(EPERM)) }
    }
}

/// Is it about something that the program did, with an address? Higher codes are from the kernel,
/// and from the events that a debugger hears of.
fn is_fault(signal: i32, code: i32) -> bool {
    (1..SI_KERNEL).contains(&code) && matches!(signal, SIGILL | SIGTRAP | SIGBUS | SIGFPE | SIGSEGV)
}
