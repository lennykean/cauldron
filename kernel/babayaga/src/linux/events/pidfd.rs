//! Processes as files. Whoever has one can wait for the end of a process together with other
//! things, and can be sure that a signal does not reach another process that has got the
//! same number. Go, Python and systemd use them for their children.

use super::{Args, open, release};
use crate::abi::*;
use crate::files::{Special, SpecialKind};
use crate::generated::{Text, put};
use crate::process::{self, Handle};
use crate::thread::Thread;
use crate::watchers::Watchers;
use crate::{Error, Result};

struct ProcessFile(Handle);

/// `pidfd_open`.
pub fn call(thread: &'static Thread, args: &Args) -> Result<i64> {
    /// Only for the emulator, which carries out CLONE_PIDFD with this call. The child may have
    /// ended by then, and somebody else may have waited for it.
    const MAY_BE_GONE: u32 = 1 << 31;
    let (pid, flags) = (args.int(0), args.uint(1));
    if pid <= 0 || flags & !(O_NONBLOCK | MAY_BE_GONE) != 0 {
        return Err(Error(EINVAL));
    }
    let find = |process: &process::Process| (process.pid.get() == pid).then(|| process.handle());
    let handle = match process::with_process(thread.process(), pid, find) {
        // It is the number of another thread than the first one.
        Ok(None) => return Err(Error(EINVAL)),
        Ok(Some(handle)) => handle,
        Err(_) if flags & MAY_BE_GONE != 0 => Handle::GONE,
        Err(error) => return Err(error),
    };
    open(thread, ProcessFile(handle), flags & O_NONBLOCK | O_CLOEXEC)
}

/// The process that a file stands for, and whether a call may wait for it.
pub fn get(thread: &Thread, fd: i32) -> Result<(Handle, bool)> {
    let file = thread.process().files.get(fd)?;
    let process: &ProcessFile = file.special_of(SpecialKind::Process).ok_or(Error(EBADF))?;
    Ok((process.0, file.flags() & O_NONBLOCK == 0))
}

impl Special for ProcessFile {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Process
    }

    fn poll(&self) -> i32 {
        if self.0.has_ended() { POLLIN } else { 0 }
    }

    fn watchers(&self) -> &Watchers {
        self.0.watchers()
    }

    fn add_details(&self, text: &mut Text) {
        let pid = self.0.process().map_or(-1, |process| process.pid.get());
        put!(text, "Pid:\t{pid}\nNSpid:\t{pid}\n");
    }

    fn close(&'static self) {
        release(self);
    }
}
