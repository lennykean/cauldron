//! Groups and sessions, and their terminals.

use super::*;
use crate::signals::{FROM_KERNEL, Reaction, bit};
use crate::terminal;

pub fn parent_of(process: &Process) -> i32 {
    let _table = lock();
    process.parent_pid()
}

impl Process {
    /// The number of its parent, or 0 if the host has started it. With the table locked.
    pub(super) fn parent_pid(&self) -> i32 {
        if self.parent.get() == 0 { 0 } else { at(self.parent.get()).pid.get() }
    }
}

pub fn group_of(caller: &'static Process, pid: i32) -> Result<i32> {
    let _table = lock();
    find(caller, pid).map(|process| process.group.get())
}

pub fn session_of(caller: &'static Process, pid: i32) -> Result<i32> {
    let _table = lock();
    find(caller, pid).map(|process| process.session.get())
}

/// Is there a group with this number in the session? With the table locked.
pub(super) fn group_exists(container: &Container, group: i32, session: i32) -> bool {
    all_in(container).any(|process| process.group.get() == group && process.session.get() == session)
}

pub fn set_group(caller: &'static Process, pid: i32, group: i32) -> Result<()> {
    if group < 0 {
        return Err(Error(EINVAL));
    }
    let _table = lock();
    let process = find(caller, pid)?;
    if process.number() != caller.number() {
        if process.parent.get() != caller.number() {
            return Err(Error(ESRCH));
        }
        if process.session.get() != caller.session.get() {
            return Err(Error(EPERM));
        }
        if process.has_own_program.get() {
            return Err(Error(EACCES));
        }
    }
    let session = process.session.get();
    if session == process.pid.get() {
        return Err(Error(EPERM));
    }
    let group = if group == 0 { process.pid.get() } else { group };
    if group != process.pid.get() && !group_exists(process.container(), group, session) {
        return Err(Error(EPERM));
    }
    process.group.set(group);
    Ok(())
}

pub fn start_session(process: &Process) -> Result<i32> {
    let _table = lock();
    let pid = process.pid.get();
    if all_in(process.container()).any(|other| other.group.get() == pid) {
        return Err(Error(EPERM));
    }
    process.session.set(pid);
    process.group.set(pid);
    process.terminal.set(0);
    Ok(pid)
}

// --- Terminals of sessions ------------------------------------------------------------
//
// terminal.rs knows which session a terminal controls, and which of its groups is in
// the foreground. Here, each process knows its terminal. Both change one after the
// other, never with both locks held.

/// The number of a process's controlling terminal.
pub fn terminal_of(process: &Process) -> Option<u32> {
    let _table = lock();
    process.terminal.get().checked_sub(1)
}

/// Gives the leader of a session a terminal, if it has none. Returns the session, and
/// the group that comes to the foreground.
pub fn claim_terminal(process: &Process, number: u32) -> Result<(i32, i32)> {
    let _table = lock();
    if !process.is_leader() || process.terminal.get() != 0 {
        return Err(Error(EPERM));
    }
    process.terminal.set(number + 1);
    Ok((process.session.get(), process.group.get()))
}

/// Takes the terminal from a single process.
pub fn forget_terminal(process: &Process) {
    let _table = lock();
    process.terminal.set(0);
}

/// TIOCNOTTY. If the leader of a session gives up its terminal, the others lose it
/// too.
pub fn leave_terminal(process: &Process) {
    if process.is_leader() { release_terminal(process, false) } else { forget_terminal(process) }
}

/// Everybody in the session of `leader` loses the terminal, and the programs in the
/// foreground are told.
pub(super) fn release_terminal(leader: &Process, is_end: bool) {
    let container = leader.container();
    let session = leader.session.get();
    let (terminal, mut foreground) = {
        let _table = lock();
        let terminal = leader.terminal.get();
        forget_terminals(container, session);
        (terminal, leader.old_foreground.replace(0))
    };
    // Linux only wakes them up as well if the leader is still there, or if the
    // terminal was gone before.
    let continues = !is_end || terminal == 0;
    if terminal != 0 {
        foreground = terminal::release(container, terminal - 1, session);
    }
    if foreground != 0 {
        signal_group(container, foreground, SIGHUP);
        if continues {
            signal_group(container, foreground, SIGCONT);
        }
    }
}

/// With the table locked.
fn forget_terminals(container: &Container, session: i32) {
    // This includes processes that are still being created.
    let is_member = |process: &&Process| process.is_in(container) && process.session.get() == session;
    for process in all().filter(is_member) {
        process.terminal.set(0);
    }
}

/// A terminal is gone, because the window that showed it was closed. The leader of its
/// session has to deal with that. `foreground` is the group that was in the foreground.
pub fn hang_up(container: &Container, session: i32, foreground: i32) {
    let mut table = lock();
    forget_terminals(container, session);
    let leader = all_in(container).find(|process| process.pid.get() == session);
    if let Some(leader) = leader {
        leader.old_foreground.set(foreground);
        for signal in [SIGHUP, SIGCONT] {
            let _ = table.send(leader, None, signal, FROM_KERNEL);
        }
    }
}

/// May a process use a terminal now? If that is its controlling terminal and another
/// group is in the foreground, its own group gets a signal, SIGTTIN or SIGTTOU. That
/// usually stops it, and the call is made again when it continues.
pub fn check_foreground(process: &Process, terminal: u32, foreground: i32, signal: i32) -> Result<()> {
    let group;
    {
        let _table = lock();
        group = process.group.get();
        if process.terminal.get() != terminal + 1 || foreground == 0 || group == foreground {
            return Ok(());
        }
        let is_blocked = thread::current().blocked() & bit(signal) != 0;
        if is_blocked || process.signals.reaction(signal) == Reaction::Ignore {
            return if signal == SIGTTIN { Err(Error(EIO)) } else { Ok(()) };
        }
        if is_orphaned(process.container(), group) {
            return Err(Error(EIO));
        }
    }
    signal_group(process.container(), group, signal);
    Err(Error(EINTR))
}

/// Is there nobody who would continue the processes of this group? That could be a
/// parent in another group of the same session, like a shell. With the table locked.
pub(super) fn is_orphaned(container: &Container, group: i32) -> bool {
    let has_guardian = |process: &Process| {
        process.state.get() == State::Running && process.parent.get() != 0 && {
            let parent = at(process.parent.get());
            parent.group.get() != group && parent.session.get() == process.session.get()
        }
    };
    !all_in(container).any(|process| process.group.get() == group && has_guardian(process))
}

/// Can this group come to the foreground of a process's terminal?
pub fn check_new_foreground(process: &Process, group: i32) -> Result<()> {
    if group < 0 {
        return Err(Error(EINVAL));
    }
    let _table = lock();
    let container = process.container();
    if group_exists(container, group, process.session.get()) {
        return Ok(());
    }
    let is_elsewhere = all_in(container).any(|other| other.group.get() == group);
    Err(Error(if is_elsewhere { EPERM } else { ESRCH }))
}
