//! Terminals. As on Linux, each one is a pair of two ends:
//!
//! - The slave is what programs use like a screen with a keyboard: `/dev/pts/0`.
//! - The master is for whoever shows the terminal. That is the host for
//!   `docker run -t`, or a program such as tmux, which opens `/dev/ptmx`.
//!
//! discipline.rs has what happens to the bytes on their way. This module knows who
//! uses a terminal, who waits for it, and which processes get its signals.
//!
//! Terminals belong to a container. Locks are taken in this order: the container's
//! list, the state of one terminal, the lists of `Watchers`. The process table is
//! never locked together with any of them. So a function that needs something about
//! processes finds it out before or after, and processes may have changed by then.
//! The same can happen on Linux, and it does no harm.

use crate::abi::*;
use crate::container::{self, Container};
use crate::discipline::Discipline;
use crate::file_system::{Attributes, Kind, Time, device_number, device_parts};
use crate::files::{OpenFile, OpenHow, Special, SpecialKind};
use crate::process::{self, Process};
use crate::program::{Address, Input, Output};
use crate::sync::{Field, Guard, Lock};
use crate::thread::{HOST, current};
use crate::watchers::Watchers;
use crate::{Error, Result, attention, heap, host, pts};
use core::mem::{offset_of, replace};
use core::ptr;

/// How many bytes at a time move between a program and the terminal.
const CHUNK: usize = 4096;

/// The group `tty`. It owns all terminals, so that programs like `write` can be
/// allowed to use those of other users.
const TTY_GROUP: u32 = 5;

/// The major numbers of `/dev/tty`, `/dev/console` and `/dev/ptmx`, and of what is
/// in `/dev/pts`.
const OTHERS: u32 = 5;
const SLAVES: u32 = 136;

pub const TTY: u64 = device_number(OTHERS, 0);
pub const PTMX: u64 = device_number(OTHERS, 2);

/// Linux only notes to within 8 seconds when a terminal was used, so that nobody
/// can learn about passwords from the time between two keys.
const TIME_STEP: Time = 8_000_000_000;

#[repr(C)]
pub struct Terminal {
    master: Master,
    slave: Slave,
    /// The N of `/dev/pts/N`.
    pub number: u32,
    container: u32,
    /// The container's next one, by number. Only used with the list locked.
    next: Field<Option<&'static Terminal>>,
    state: Lock<State>,
}

/// The two ends, as open files know them. Each has the list of those who wait for
/// something to happen there.
#[repr(transparent)]
struct Master(Watchers);
#[repr(transparent)]
struct Slave(Watchers);

#[repr(C)]
struct State {
    discipline: Discipline,
    size: Winsize,
    /// For TCGETS2. The speed has no effect.
    speeds: [u32; 2],

    /// Which session it controls, and which process group is in the foreground. 0
    /// if there is none.
    session: i32,
    foreground: i32,

    /// Without a master, the terminal is dead for those who still have it open.
    has_master: bool,
    /// How many open files lead to the slave, and whether there ever was one.
    slaves: u32,
    was_used: bool,
    /// The thread that is writing to the slave, or 0. The output of two programs does
    /// not mix within one `write`, also not if they have to wait.
    writer: i32,
    /// Whoever opened the master has to allow others to open the slave.
    is_locked: bool,
    is_exclusive: bool,
    /// Whether each `read` on the master begins with a byte that says what follows.
    has_packets: bool,

    /// The attributes of its file in `/dev/pts`.
    file: Attributes,
}

/// The terminals of a container, sorted by number. This is also the file system in
/// `/dev/pts`, see pts.rs.
#[repr(C)]
pub struct Terminals(Lock<Option<&'static Terminal>>);

impl Terminals {
    #[allow(clippy::declare_interior_mutable_const)] // Only used to create the containers.
    pub const NEW: Self = Self(Lock::new(None));

    pub fn container(&self) -> &'static Container {
        // This is a field of a container.
        unsafe { &*ptr::from_ref(self).byte_sub(offset_of!(Container, terminals)).cast() }
    }

    /// Calls `use_it` with the terminal of that number, which cannot go away in the
    /// meantime.
    pub fn with<T>(&self, number: u32, use_it: impl FnOnce(&'static Terminal) -> Result<T>) -> Result<T> {
        let first = self.0.lock();
        use_it(each(*first).find(|terminal| terminal.number == number).ok_or(Error(ENOENT))?)
    }

    /// Calls `use_it` with the numbers of all terminals that have a name.
    pub fn for_each(&self, mut use_it: impl FnMut(u32)) {
        let first = self.0.lock();
        each(*first).filter(|terminal| terminal.has_name()).for_each(|terminal| use_it(terminal.number));
    }

    pub fn is_empty(&self) -> bool {
        self.0.lock().is_none()
    }

    pub fn is_locked(&self) -> bool {
        self.0.is_held()
    }
}

fn each(first: Option<&'static Terminal>) -> impl Iterator<Item = &'static Terminal> {
    core::iter::successors(first, |terminal| terminal.next.get())
}

// --- Opening and closing ----------------------------------------------------------

/// Creates a terminal, with the master open. `owner` is the user that the slave
/// belongs to.
pub fn create(container: &'static Container, owner: u32) -> Result<&'static Terminal> {
    let discipline = Discipline::create()?;
    let block = heap::allocate(size_of::<Terminal>()).inspect_err(|_| discipline.release())?;
    let mut first = container.terminals.0.lock();
    // Its place is where the numbers have a gap.
    let mut number = 0;
    let mut before = None;
    for terminal in each(*first).take_while(|terminal| {
        let has_gap = terminal.number != number;
        number += !has_gap as u32;
        !has_gap
    }) {
        before = Some(terminal);
    }
    let now = host::now(CLOCK_REALTIME);
    let file = Attributes {
        kind: Kind::CharDevice,
        permissions: 0o620,
        owner,
        group: TTY_GROUP,
        links: 1,
        size: 0,
        blocks: 0,
        device: device_number(SLAVES, number),
        read: now,
        modified: now,
        changed: now,
        created: 0,
    };
    let state = State {
        discipline,
        size: Winsize { row: 0, col: 0, xpixel: 0, ypixel: 0 },
        speeds: [38400; 2],
        session: 0,
        foreground: 0,
        has_master: true,
        slaves: 0,
        was_used: false,
        writer: 0,
        is_locked: false,
        is_exclusive: false,
        has_packets: false,
        file,
    };
    let after = before.map_or(*first, |before: &Terminal| before.next.get());
    let terminal = Terminal {
        master: Master(Watchers::NEW),
        slave: Slave(Watchers::NEW),
        number,
        container: container.number(),
        next: Field::new(after),
        state: Lock::new(state),
    };
    let terminal: &'static Terminal = unsafe {
        block.cast::<Terminal>().write(terminal);
        &*block.cast()
    };
    match before {
        Some(before) => before.next.set(Some(terminal)),
        None => *first = Some(terminal),
    }
    Ok(terminal)
}

/// Creates a terminal whose master is the host, for `docker run -t`. The doorbell rings
/// when there is output. The host closes it with `hang_up`.
pub fn create_for_host(container: &'static Container, owner: u32) -> Result<&'static Terminal> {
    let terminal = create(container, owner)?;
    terminal.master.0.add(HOST, POLLIN);
    Ok(terminal)
}

/// Opens the terminal that a device file stands for, if it is one of a terminal.
pub fn open(who: &Process, device: u64, flags: u32) -> Result<Option<&'static dyn Special>> {
    let container = who.container();
    let slave = |number| container.terminals.with(number, Terminal::add_slave);
    match device_parts(device) {
        (OTHERS, 0) => {
            // `/dev/tty` is the terminal of the session, whichever that is.
            let number = process::terminal_of(who).ok_or(Error(ENXIO))?;
            Ok(Some(slave(number).map_err(|error| if error.0 == ENOENT { Error(ENXIO) } else { error })?))
        }
        (OTHERS, 1) => Ok(Some(slave(0)?)),
        (OTHERS, 2) => {
            let terminal = create(container, who.user.get().euid)?;
            terminal.state.lock().is_locked = true;
            Ok(Some(&terminal.master))
        }
        (SLAVES, number) => {
            let slave = slave(number)?;
            if flags & O_NOCTTY == 0 && flags & O_ACCMODE != O_WRONLY {
                // For the leader of a session without a terminal, opening it is enough.
                let _ = slave.terminal().take_control(who);
            }
            Ok(Some(slave))
        }
        _ => Ok(None),
    }
}

impl Terminal {
    fn container(&self) -> &'static Container {
        container::at(self.container)
    }

    /// Counts one more open file for the slave.
    fn add_slave(&'static self) -> Result<&'static Slave> {
        let mut state = self.state.lock();
        if state.is_locked || !state.has_master {
            return Err(Error(EIO));
        }
        if state.is_exclusive {
            return Err(Error(EBUSY));
        }
        state.slaves += 1;
        state.was_used = true;
        Ok(&self.slave)
    }

    /// Frees the terminal if that was the last user. Needs the container's list, so
    /// that nobody finds it any more.
    fn remove_if_unused(&'static self, first: &mut Option<&'static Terminal>, state: Guard<State>) {
        if state.has_master || state.slaves > 0 {
            return;
        }
        match each(*first).find(|other| other.next.get().is_some_and(|next| ptr::eq(next, self))) {
            Some(before) => before.next.set(self.next.get()),
            None => *first = self.next.get(),
        }
        state.discipline.release();
        drop(state);
        heap::release(ptr::from_ref(self).cast_mut().cast(), size_of::<Self>());
    }

    /// Gives a new process this terminal: as its files 0 to 2, and to control its
    /// session.
    pub fn give_to(&self, process: &Process) -> Result<()> {
        let mut path = [0; 32];
        let path = pts::path(self.number, &mut path);
        // One open file with three numbers, as Docker does it. So O_NONBLOCK counts for
        // all of them.
        let fd = process.open(AT_FDCWD, path, OpenHow { flags: O_RDWR, mode: 0, rules: 0 })?;
        for other in (0..3).filter(|&other| other != fd) {
            process.files.duplicate(fd, other, false)?;
        }
        Ok(())
    }

    /// The master has been closed. The slave cannot be used any more, and whoever
    /// had it as the terminal of their session is told.
    pub fn hang_up(&'static self) {
        let container = self.container();
        let mut first = container.terminals.0.lock();
        let mut state = self.state.lock();
        state.has_master = false;
        state.file.links = 0;
        state.discipline.drop_input();
        state.discipline.start();
        let (session, foreground) = (replace(&mut state.session, 0), replace(&mut state.foreground, 0));
        self.slave.0.notify(POLLIN | POLLOUT | POLLERR | POLLHUP);
        self.remove_if_unused(&mut first, state);
        drop(first);
        if session != 0 {
            process::hang_up(container, session, foreground);
        }
    }
}

/// The process group in the foreground of a terminal, or -1.
pub fn foreground(container: &Container, number: u32) -> i32 {
    let find = |terminal: &'static Terminal| Ok(terminal.state.lock().foreground);
    container.terminals.with(number, find).ok().filter(|&group| group != 0).unwrap_or(-1)
}

/// The number of a terminal's device, for `/proc`.
pub fn device(number: u32) -> u64 {
    device_number(SLAVES, number)
}

/// A terminal does not control a session any more. Returns the process group that was
/// in the foreground, or 0.
pub fn release(container: &Container, number: u32, session: i32) -> i32 {
    let release = |terminal: &'static Terminal| {
        let mut state = terminal.state.lock();
        if state.session != session {
            return Ok(0);
        }
        state.session = 0;
        Ok(replace(&mut state.foreground, 0))
    };
    container.terminals.with(number, release).unwrap_or(0)
}

// --- The slave --------------------------------------------------------------------

/// Writes everything, in chunks. `accept` takes as many bytes as it can now, and 0
/// means that there is no room. See `Special::write` for what happens if a signal comes
/// in between.
fn write_all(
    watchers: &Watchers,
    from: &mut Input,
    can_wait: bool,
    mut accept: impl FnMut(&[u8]) -> Result<usize>,
) -> Result<()> {
    let progress = &current().progress;
    from.skip(progress.replace(0) as usize);
    let mut chunk = [0; CHUNK];
    let (mut at, mut len) = (0, 0);
    let result = watchers.wait(POLLOUT, None, || {
        loop {
            if at == len {
                (at, len) = (0, from.left().min(CHUNK));
                if len == 0 {
                    return Ok(Some(()));
                }
                from.peek(&mut chunk[..len])?;
            }
            let count = accept(&chunk[at..len])?;
            at += count;
            from.skip(count);
            if count == 0 {
                return if can_wait { Ok(None) } else { Err(Error(EAGAIN)) };
            }
        }
    });
    if result == Err(Error(EINTR)) {
        progress.set(from.taken());
        return Err(Error(EINTR));
    }
    if from.taken() > 0 { Ok(()) } else { result.map(|_| ()) }
}

impl Terminal {
    /// Makes sure that the current process may use the terminal now. One in the
    /// background gets a signal instead, which usually stops it.
    fn check_foreground(&self, signal: i32) -> Result<()> {
        let foreground = self.state.lock().foreground;
        process::check_foreground(current().process(), self.number, foreground, signal)
    }

    fn read_input(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        self.check_foreground(SIGTTIN)?;
        if to.room() == 0 {
            return Ok(());
        }
        // For VTIME: how much there was when the time began to run, and when it is up.
        let (mut seen, mut until) = (0, None);
        let mut has_waited = false;
        loop {
            let mut time = 0;
            let found = self.slave.0.wait(POLLIN, until, || {
                let mut state = self.state.lock();
                if !state.has_master {
                    // Linux makes a difference between a read that was already waiting
                    // and one that comes too late.
                    return if has_waited { Err(Error(EIO)) } else { Ok(Some(true)) };
                }
                let wanted = state.discipline.wanted(to.room());
                if wanted.is_met || !can_wait && wanted.count > 0 {
                    self.take_input(&mut state, to)?;
                    return Ok(Some(true));
                }
                if !can_wait {
                    return Err(Error(EAGAIN));
                }
                has_waited = true;
                // Without a minimum, the time runs right away. Otherwise it begins with
                // the first byte, and again with each one.
                let begins = if wanted.least == 0 { until.is_none() } else { wanted.count > seen };
                if wanted.time == 0 || !begins {
                    return Ok(None);
                }
                (seen, time) = (wanted.count, wanted.time);
                Ok(Some(false))
            });
            match found {
                Ok(Some(true)) => return Ok(()),
                Ok(Some(false)) => {
                    let time = Time::from(time) * 100_000_000;
                    until = if seen == 0 {
                        current().deadline_after(Some(time))
                    } else {
                        Some(host::now(CLOCK_MONOTONIC) + time)
                    };
                }
                // The time is up, or there is a signal. Then what there is counts, unless
                // it is a line that has not ended.
                Ok(None) | Err(Error(EINTR)) => {
                    if found.is_err() && !attention::has_news(current()) {
                        // It was only a pause. The next attempt wants just as much.
                        return Err(Error(EINTR));
                    }
                    let mut state = self.state.lock();
                    if !state.discipline.is_by_line() {
                        self.take_input(&mut state, to)?;
                    }
                    if to.written() == 0 && found.is_err() {
                        return Err(Error(EINTR));
                    }
                    if to.written() > 0 || seen == 0 {
                        return Ok(());
                    }
                    // Another thread was faster.
                    (seen, until) = (0, None);
                }
                Err(error) => return Err(error),
            }
        }
    }

    fn take_input(&self, state: &mut State, to: &mut Output) -> Result<()> {
        if !state.has_master {
            return Ok(());
        }
        let was_full = !state.discipline.has_input_room();
        state.discipline.read(to)?;
        state.note_use(true);
        if was_full && state.discipline.has_input_room() {
            self.master.0.notify(POLLOUT);
        }
        Ok(())
    }

    fn write_output(&self, from: &mut Input, can_wait: bool) -> Result<()> {
        if self.state.lock().discipline.settings().lflag & TOSTOP != 0 {
            self.check_foreground(SIGTTOU)?;
        }
        let own = current().tid.get();
        let result = write_all(&self.slave.0, from, can_wait, |bytes| {
            let mut state = self.state.lock();
            if !state.has_master {
                return Err(Error(EIO));
            }
            if state.writer != 0 && state.writer != own {
                return Ok(0);
            }
            let count = state.discipline.write(bytes);
            // Until the end of the call, in which somebody else could come in between.
            state.writer = own;
            drop(state);
            if count > 0 {
                self.master.0.notify(POLLIN);
            }
            Ok(count)
        });
        let mut state = self.state.lock();
        if state.writer == own {
            state.writer = 0;
            drop(state);
            self.slave.0.notify(POLLOUT);
        }
        result
    }

    fn poll_slave(&self) -> i32 {
        let state = self.state.lock();
        if !state.has_master {
            return POLLIN | POLLOUT | POLLERR | POLLHUP;
        }
        let input = if state.discipline.is_ready() { POLLIN } else { 0 };
        let room = if state.discipline.has_much_output_room() { POLLOUT } else { 0 };
        input | room
    }
}

impl State {
    /// Notes the time for the file in `/dev/pts`.
    fn note_use(&mut self, is_input: bool) {
        let time = if is_input { &mut self.file.read } else { &mut self.file.modified };
        let now = host::now(CLOCK_REALTIME);
        if now / TIME_STEP != *time / TIME_STEP {
            *time = now;
        }
    }
}

// --- The master -------------------------------------------------------------------

impl Terminal {
    /// Takes what was typed, as far as there is room for it. Returns how many bytes
    /// that was.
    pub fn receive(&self, bytes: &[u8]) -> usize {
        let mut done = 0;
        loop {
            let mut state = self.state.lock();
            let had_room = state.discipline.has_much_output_room();
            let received = state.discipline.receive(&bytes[done..]);
            let foreground = state.foreground;
            let has_input = state.discipline.has_input();
            let has_output = state.has_news();
            // Ctrl-Q lets programs write again.
            let has_room = !had_room && state.discipline.has_much_output_room();
            drop(state);
            done += received.count;
            if has_input {
                self.slave.0.notify(POLLIN);
            }
            if has_room {
                self.slave.0.notify(POLLOUT);
            }
            if has_output {
                self.master.0.notify(POLLIN | POLLPRI);
            }
            if received.signal == 0 {
                return done;
            }
            self.signal_foreground(foreground, received.signal);
        }
    }

    fn signal_foreground(&self, foreground: i32, signal: i32) {
        if foreground != 0 {
            process::signal_group(self.container(), foreground, signal);
        }
    }

    fn write_input(&self, from: &mut Input, can_wait: bool) -> Result<()> {
        write_all(&self.master.0, from, can_wait, |bytes| Ok(self.receive(bytes)))
    }

    fn read_output(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        if to.room() == 0 {
            return Ok(());
        }
        let attempt = || {
            if self.take_output(to)? {
                return Ok(Some(()));
            }
            match () {
                _ if self.is_abandoned() => Err(Error(EIO)),
                _ if !can_wait => Err(Error(EAGAIN)),
                _ => Ok(None),
            }
        };
        self.master.0.wait(POLLIN, None, attempt).map(|_| ())
    }

    /// Moves output to whoever shows the terminal. Returns false if there is none.
    pub fn take_output(&self, to: &mut Output) -> Result<bool> {
        let mut state = self.state.lock();
        if state.has_packets {
            let events = state.discipline.take_events();
            if events != 0 {
                to.write(&[events])?;
                return Ok(true);
            }
        }
        if !state.discipline.has_output() {
            return Ok(false);
        }
        if state.has_packets {
            to.write(&[0])?;
        }
        let had_room = state.discipline.has_much_output_room();
        state.discipline.take_output(to)?;
        state.note_use(false);
        let has_room = state.discipline.has_much_output_room();
        drop(state);
        if has_room && !had_room {
            self.slave.0.notify(POLLOUT);
        }
        Ok(true)
    }

    /// Did all programs close the slave?
    pub fn is_abandoned(&self) -> bool {
        let state = self.state.lock();
        state.was_used && state.slaves == 0
    }

    fn poll_master(&self) -> i32 {
        let state = self.state.lock();
        let events = if state.has_packets && state.discipline.has_events() { POLLPRI | POLLIN } else { 0 };
        let output = if state.discipline.has_output() { POLLIN } else { 0 };
        let room = if state.discipline.has_input_room() { POLLOUT } else { 0 };
        let end = if state.was_used && state.slaves == 0 { POLLHUP } else { 0 };
        events | output | room | end
    }
}

impl State {
    /// Is there something to read for the master?
    fn has_news(&self) -> bool {
        self.discipline.has_output() || self.has_packets && self.discipline.has_events()
    }
}

/// For the host, which has the master of `docker run -t`. It cannot wait in a call.
/// When there is something new, the doorbell rings instead.
impl Terminal {
    /// Returns how many bytes it took. If that is not all, the doorbell rings once
    /// there is room again.
    pub fn input_from_host(&self, bytes: &[u8]) -> usize {
        let done = self.receive(bytes);
        if done == bytes.len() {
            return done;
        }
        self.master.0.add(HOST, POLLOUT);
        done + self.receive(&bytes[done..])
    }

    /// Returns how many bytes there were. If that is 0, the doorbell rings when
    /// there is more.
    pub fn output_for_host(&self, to: &mut [u8]) -> usize {
        self.master.0.add(HOST, POLLIN);
        let mut output = Output::to_kernel(to);
        // Writing to the kernel's own memory does not fail.
        let _ = self.take_output(&mut output);
        output.written() as usize
    }

    pub fn resize(&self, size: Winsize) {
        let mut state = self.state.lock();
        let old = replace(&mut state.size, size);
        let foreground = state.foreground;
        drop(state);
        if (old.row, old.col, old.xpixel, old.ypixel) != (size.row, size.col, size.xpixel, size.ypixel) {
            self.signal_foreground(foreground, SIGWINCH);
        }
    }
}

// --- Sessions ---------------------------------------------------------------------

impl Terminal {
    /// Makes this the terminal of a session. Only its leader can do that.
    fn take_control(&self, leader: &Process) -> Result<()> {
        if self.is_terminal_of(leader) {
            return if leader.is_leader() { Ok(()) } else { Err(Error(EPERM)) };
        }
        let (session, group) = process::claim_terminal(leader, self.number)?;
        let mut state = self.state.lock();
        // A container does not have the right to take it from another session.
        if state.session == 0 && state.has_master {
            state.session = session;
            state.foreground = group;
            return Ok(());
        }
        drop(state);
        process::forget_terminal(leader);
        Err(Error(EPERM))
    }

    fn is_terminal_of(&self, process: &Process) -> bool {
        process::terminal_of(process) == Some(self.number)
    }

    /// The master may always ask about the session, others only about their own
    /// terminal.
    fn check_own(&self, is_master: bool) -> Result<()> {
        if is_master || self.is_terminal_of(current().process()) { Ok(()) } else { Err(Error(ENOTTY)) }
    }

    /// Which process group is in the foreground.
    pub fn foreground(&self, is_master: bool) -> Result<i32> {
        self.check_own(is_master)?;
        Ok(self.state.lock().foreground)
    }

    pub fn set_foreground(&self, group: i32) -> Result<()> {
        // For Linux, somebody whom nobody could continue has no terminal here.
        let own = |error: Error| if error.0 == EIO { Error(ENOTTY) } else { error };
        self.check_foreground(SIGTTOU).map_err(own)?;
        self.check_own(false)?;
        process::check_new_foreground(current().process(), group)?;
        self.state.lock().foreground = group;
        Ok(())
    }

    /// Without a master, the slave can only be closed.
    pub fn check_alive(&self, is_master: bool) -> Result<()> {
        if is_master || self.state.lock().has_master { Ok(()) } else { Err(Error(EIO)) }
    }
}

// --- As open files ----------------------------------------------------------------

impl Master {
    fn terminal(&self) -> &'static Terminal {
        unsafe { &*ptr::from_ref(self).byte_sub(offset_of!(Terminal, master)).cast() }
    }
}

impl Slave {
    fn terminal(&self) -> &'static Terminal {
        unsafe { &*ptr::from_ref(self).byte_sub(offset_of!(Terminal, slave)).cast() }
    }
}

/// The terminal that an open file leads to, and whether the file is its master.
pub fn of(file: &OpenFile) -> Result<(&'static Terminal, bool)> {
    let special = file.special().ok_or(Error(ENOTTY))?;
    let end = ptr::from_ref(special);
    match special.kind() {
        SpecialKind::TerminalMaster => Ok((unsafe { &*end.cast::<Master>() }.terminal(), true)),
        SpecialKind::Terminal => Ok((unsafe { &*end.cast::<Slave>() }.terminal(), false)),
        _ => Err(Error(ENOTTY)),
    }
}

impl Special for Master {
    fn kind(&self) -> SpecialKind {
        SpecialKind::TerminalMaster
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        self.terminal().read_output(to, can_wait)
    }

    fn write(&self, from: &mut Input, can_wait: bool) -> Result<()> {
        self.terminal().write_input(from, can_wait)
    }

    fn poll(&self) -> i32 {
        self.terminal().poll_master()
    }

    fn watchers(&self) -> &Watchers {
        &self.0
    }

    fn control(&self, request: u32, argument: i64) -> Result<i64> {
        self.terminal().control(true, request, argument)
    }

    fn close(&'static self) {
        self.terminal().hang_up();
    }
}

impl Special for Slave {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Terminal
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        self.terminal().read_input(to, can_wait)
    }

    fn write(&self, from: &mut Input, can_wait: bool) -> Result<()> {
        self.terminal().write_output(from, can_wait)
    }

    fn poll(&self) -> i32 {
        self.terminal().poll_slave()
    }

    fn watchers(&self) -> &Watchers {
        &self.0
    }

    fn control(&self, request: u32, argument: i64) -> Result<i64> {
        let terminal = self.terminal();
        let is_alive = terminal.check_alive(false);
        is_alive.map_err(|error| if request == TIOCSPGRP { Error(ENOTTY) } else { error })?;
        terminal.control(false, request, argument)
    }

    fn close(&'static self) {
        let terminal = self.terminal();
        // The list first, because this may be the end of the terminal.
        let mut first = terminal.container().terminals.0.lock();
        let mut state = terminal.state.lock();
        state.slaves -= 1;
        if state.slaves == 0 {
            terminal.master.0.notify(POLLHUP);
        }
        terminal.remove_if_unused(&mut first, state);
    }
}

// --- ioctl ------------------------------------------------------------------------

// Linux's numbers. The other calls that a terminal knows are for modems.
const TCGETS: u32 = 0x5401;
const TCSETS: u32 = 0x5402;
const TCSETSF: u32 = 0x5404;
const TCGETA: u32 = 0x5405;
const TCSETA: u32 = 0x5406;
const TCSETAF: u32 = 0x5408;
const TCSBRK: u32 = 0x5409;
const TCXONC: u32 = 0x540A;
const TCFLSH: u32 = 0x540B;
const TIOCEXCL: u32 = 0x540C;
const TIOCNXCL: u32 = 0x540D;
const TIOCSCTTY: u32 = 0x540E;
const TIOCGPGRP: u32 = 0x540F;
const TIOCSPGRP: u32 = 0x5410;
const TIOCOUTQ: u32 = 0x5411;
const TIOCSTI: u32 = 0x5412;
const TIOCGWINSZ: u32 = 0x5413;
const TIOCSWINSZ: u32 = 0x5414;
const TIOCGSOFTCAR: u32 = 0x5419;
const TIOCSSOFTCAR: u32 = 0x541A;
const FIONREAD: u32 = 0x541B;
const TIOCCONS: u32 = 0x541D;
const TIOCPKT: u32 = 0x5420;
const TIOCNOTTY: u32 = 0x5422;
const TIOCSETD: u32 = 0x5423;
const TIOCGETD: u32 = 0x5424;
const TCSBRKP: u32 = 0x5425;
const TIOCSBRK: u32 = 0x5427;
const TIOCCBRK: u32 = 0x5428;
const TIOCGSID: u32 = 0x5429;
const TIOCVHANGUP: u32 = 0x5437;
const TIOCGLCKTRMIOS: u32 = 0x5456;
const TIOCSLCKTRMIOS: u32 = 0x5457;
const TCSETS2: u32 = 0x402C_542B;
const TCSETSF2: u32 = 0x402C_542D;
const TCGETS2: u32 = 0x802C_542A;
const TIOCGPTN: u32 = 0x8004_5430;
const TIOCSPTLCK: u32 = 0x4004_5431;
const TIOCGDEV: u32 = 0x8004_5432;
const TIOCSIG: u32 = 0x4004_5436;
const TIOCGPKT: u32 = 0x8004_5438;
const TIOCGPTLCK: u32 = 0x8004_5439;
const TIOCGEXCL: u32 = 0x8004_5440;

/// Linux's `termios2`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Termios2 {
    settings: Termios,
    speeds: [u32; 2],
}

/// Linux's `termio`, which is even older than `termios`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Termio {
    flags: [u16; 4],
    line: u8,
    cc: [u8; 8],
}

/// Which structure a call uses for the settings.
#[derive(Clone, Copy)]
enum Layout {
    Termios,
    Termios2,
    Termio,
}

impl Terminal {
    /// Linux's `ioctl`. `argument` is a number or an address.
    fn control(&self, is_master: bool, request: u32, argument: i64) -> Result<i64> {
        let number = argument as i32;
        let address = || Address::of(argument as u64);
        let read = || address()?.read::<i32>();
        let write = |value: i32| address()?.write(&value);
        let discipline = |change: &dyn Fn(&mut Discipline)| self.change(change);
        if matches!(request, TIOCSETD | TIOCSBRK | TIOCCBRK | TCSBRK | TCSBRKP | TCXONC | TCFLSH)
            && !is_master
        {
            self.check_foreground(SIGTTOU)?;
        }
        match request {
            TCGETS => self.get_settings(Layout::Termios, address()?)?,
            TCGETS2 => self.get_settings(Layout::Termios2, address()?)?,
            TCGETA => self.get_settings(Layout::Termio, address()?)?,
            TCSETS..=TCSETSF => {
                self.set_settings(is_master, Layout::Termios, address()?, request == TCSETSF)?
            }
            TCSETS2..=TCSETSF2 => {
                self.set_settings(is_master, Layout::Termios2, address()?, request == TCSETSF2)?
            }
            TCSETA..=TCSETAF => {
                self.set_settings(is_master, Layout::Termio, address()?, request == TCSETAF)?
            }
            TIOCGWINSZ => {
                let size = self.state.lock().size;
                address()?.write(&size)?;
            }
            TIOCSWINSZ => self.resize(address()?.read()?),
            FIONREAD => {
                let state = self.state.lock();
                let count =
                    if is_master { state.discipline.output_len() } else { state.discipline.readable() };
                drop(state);
                write(count as i32)?;
            }
            // Output is with the reader at once, as far as programs can tell.
            TIOCOUTQ => write(0)?,

            TIOCSCTTY => self.take_control(current().process())?,
            TIOCNOTTY if is_master => return Err(Error(ENOTTY)),
            TIOCNOTTY => {
                self.check_own(false)?;
                process::leave_terminal(current().process());
            }
            TIOCGPGRP => write(self.foreground(is_master)?)?,
            TIOCSPGRP => self.set_foreground(read()?)?,
            TIOCGSID => {
                self.check_own(is_master)?;
                let session = self.state.lock().session;
                if session == 0 {
                    return Err(Error(ENOTTY));
                }
                write(session)?;
            }

            // Which part, from TCIFLUSH to TCIOFLUSH. The input of one end is the
            // output of the other.
            TCFLSH if !(0..=2).contains(&number) => return Err(Error(EINVAL)),
            TCFLSH if is_master => {
                if number != 1 {
                    discipline(&|discipline| discipline.drop_all_output());
                }
            }
            TCFLSH => discipline(&|discipline| {
                if number != 1 {
                    discipline.drop_input();
                }
                if number != 0 {
                    discipline.drop_output();
                }
            }),
            // TCOOFF, TCOON, and the two that send the characters for it.
            TCXONC if !(0..=3).contains(&number) => return Err(Error(EINVAL)),
            TCXONC if number < 2 => {
                if !is_master {
                    discipline(&|discipline| discipline.hold(number == 0));
                }
            }
            TCXONC => {
                let index = if number == 2 { VSTOP } else { VSTART };
                let byte = self.state.lock().discipline.settings().cc[index as usize];
                if byte != 0 && is_master {
                    self.receive(&[byte]);
                } else if byte != 0 {
                    discipline(&|discipline| discipline.send(byte));
                }
            }
            TCSBRK | TCSBRKP | TIOCSBRK | TIOCCBRK => {}

            TIOCEXCL => self.state.lock().is_exclusive = true,
            TIOCNXCL => self.state.lock().is_exclusive = false,
            TIOCGEXCL => {
                let is_exclusive = self.state.lock().is_exclusive;
                write(is_exclusive as i32)?;
            }
            TIOCGETD => write(0)?,
            TIOCSETD if read()? != 0 => return Err(Error(EINVAL)),
            TIOCSETD => {}
            TIOCGDEV => write(device_number(SLAVES, self.number) as i32)?,
            TIOCGSOFTCAR => write(0)?,
            TIOCSSOFTCAR => {
                read()?;
            }
            TIOCGLCKTRMIOS => address()?.write(&[0u8; size_of::<Termios>()])?,

            // What only a process outside of the container may do.
            TIOCSTI => return Err(Error(EIO)),
            TIOCCONS if is_master => return Err(Error(EINVAL)),
            TIOCCONS | TIOCVHANGUP | TIOCSLCKTRMIOS => return Err(Error(EPERM)),

            _ if !is_master => return Err(Error(ENOTTY)),
            TIOCGPTN => write(self.number as i32)?,
            TIOCSPTLCK => {
                let is_locked = read()? != 0;
                self.state.lock().is_locked = is_locked;
            }
            TIOCGPTLCK => {
                let is_locked = self.state.lock().is_locked;
                write(is_locked as i32)?;
            }
            TIOCPKT => {
                let has_packets = read()? != 0;
                let mut state = self.state.lock();
                let had_packets = replace(&mut state.has_packets, has_packets);
                if has_packets && !had_packets {
                    state.discipline.take_events();
                }
            }
            TIOCGPKT => {
                let has_packets = self.state.lock().has_packets;
                write(has_packets as i32)?;
            }
            TIOCSIG if matches!(number, SIGINT | SIGQUIT | SIGTSTP) => {
                let foreground = self.state.lock().foreground;
                self.signal_foreground(foreground, number);
            }
            TIOCSIG => return Err(Error(EINVAL)),
            _ => return Err(Error(ENOTTY)),
        }
        Ok(0)
    }

    /// Changes something about what waits in the terminal, and tells both ends.
    fn change(&self, change: impl FnOnce(&mut Discipline)) {
        let mut state = self.state.lock();
        change(&mut state.discipline);
        let has_news = state.has_news();
        drop(state);
        if has_news {
            self.master.0.notify(POLLIN | POLLPRI);
        }
        self.master.0.notify(POLLOUT);
        self.slave.0.notify(POLLIN | POLLOUT);
    }

    fn get_settings(&self, layout: Layout, to: Address) -> Result<()> {
        let state = self.state.lock();
        let (settings, speeds) = (state.discipline.settings(), state.speeds);
        drop(state);
        match layout {
            Layout::Termios => to.write(&settings),
            Layout::Termios2 => to.write(&Termios2 { settings, speeds }),
            Layout::Termio => {
                let Termios { iflag, oflag, cflag, lflag, line, cc } = settings;
                let mut old = Termio {
                    flags: [iflag, oflag, cflag, lflag].map(|flags| flags as u16),
                    line,
                    cc: [0; 8],
                };
                old.cc.copy_from_slice(&cc[..8]);
                to.write(&old)
            }
        }
    }

    fn set_settings(&self, is_master: bool, layout: Layout, from: Address, drops_input: bool) -> Result<()> {
        if !is_master {
            self.check_foreground(SIGTTOU)?;
        }
        let (new, speeds) = match layout {
            Layout::Termios => (from.read()?, None),
            Layout::Termios2 => {
                let new: Termios2 = from.read()?;
                (new.settings, Some(new.speeds))
            }
            Layout::Termio => {
                let new: Termio = from.read()?;
                let mut settings = self.state.lock().discipline.settings();
                let parts =
                    [&mut settings.iflag, &mut settings.oflag, &mut settings.cflag, &mut settings.lflag];
                for (flags, new) in parts.into_iter().zip(new.flags) {
                    *flags = *flags & 0xffff_0000 | new as u32;
                }
                settings.line = new.line;
                settings.cc[..8].copy_from_slice(&new.cc);
                (settings, None)
            }
        };
        self.change_settings(new, speeds, drops_input);
        Ok(())
    }

    fn change_settings(&self, new: Termios, speeds: Option<[u32; 2]>, drops_input: bool) {
        let mut state = self.state.lock();
        let speeds = speeds.unwrap_or(state.speeds);
        state.speeds = speeds_of(new.cflag, speeds);
        drop(state);
        self.change(|discipline| {
            if drops_input {
                discipline.drop_input();
            }
            discipline.change_settings(new);
        });
    }
}

/// For wosix, whose calls have the same meaning.
impl Terminal {
    pub fn settings(&self) -> Termios {
        self.state.lock().discipline.settings()
    }

    pub fn size(&self) -> Winsize {
        self.state.lock().size
    }

    pub fn change_settings_as(&self, is_master: bool, action: i32, new: Termios) -> Result<()> {
        if !matches!(action, TCSANOW | TCSADRAIN | TCSAFLUSH) {
            return Err(Error(EINVAL));
        }
        if !is_master {
            self.check_foreground(SIGTTOU)?;
        }
        self.change_settings(new, None, action == TCSAFLUSH);
        Ok(())
    }

    /// Puts a new process in the foreground, before its program starts.
    pub fn start_in_foreground(&self, group: i32) {
        self.state.lock().foreground = group;
    }
}

/// The input and the output speed that these settings stand for. `given` is for
/// settings that do not name one of the usual speeds.
fn speeds_of(cflag: u32, given: [u32; 2]) -> [u32; 2] {
    const USUAL: [u32; 31] = [
        0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400, 57600, 115200,
        230400, 460800, 500000, 576000, 921600, 1000000, 1152000, 1500000, 2000000, 2500000, 3000000,
        3500000, 4000000,
    ];
    const OTHER: u32 = 0o10000;
    let speed = |code: u32, given: u32| match code & 0o10017 {
        OTHER => given,
        code => USUAL[(code & 0o17) as usize + if code & OTHER != 0 { 15 } else { 0 }],
    };
    let output = speed(cflag, given[1]);
    let input = cflag >> 16 & 0o10017;
    [if input == 0 { output } else { speed(input, given[0]) }, output]
}

// --- As files in /dev/pts ---------------------------------------------------------

impl Terminal {
    pub fn attributes(&self) -> Attributes {
        self.state.lock().file
    }

    pub fn set_attributes(&self, change: impl FnOnce(&mut Attributes)) {
        change(&mut self.state.lock().file);
    }

    /// Without a master, it has no name any more.
    pub fn has_name(&self) -> bool {
        self.state.lock().has_master
    }
}
