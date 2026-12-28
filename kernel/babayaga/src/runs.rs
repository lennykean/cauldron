//! Runs: programs that the host started. That is the first process of a container, or
//! one from `docker exec`.
//!
//! A run holds the host's ends of the program's standard files. They are in the file
//! table of `process::HOST`, and the kernel thread waits for them like a program does
//! with `poll`: when there is something to do, the doorbell rings.

use crate::abi::*;
use crate::container::{self, Container};
use crate::file_system::Changes;
use crate::files::{OpenFile, OpenHow};
use crate::process::{self, Draft, HOST, Process, Program, Texts};
use crate::program::{Address, Input, Output};
use crate::settings::{Limit, ThreadSettings, limit};
use crate::sync::Field;
use crate::terminal::{self, Terminal};
use crate::thread;
use crate::users::{self, MAX_GROUPS, User};
use crate::{Error, Result, devices, host};
use alloc::vec::Vec;
use core::slice::{from_raw_parts, from_raw_parts_mut};

const MAX_RUNS: usize = 256;

/// What `host.start` gets. See docs/machine.md.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Options {
    container: u32,
    flags: u32,
    args: u32,
    args_count: u32,
    env: u32,
    env_count: u32,
    directory: u32,
    directory_len: u32,
    uid: u32,
    gid: u32,
    groups: u32,
    groups_count: u32,
    rows: u16,
    columns: u16,
    limits: u32,
    limits_count: u32,
    last_pid: u32,
    capabilities: u64,
}

const _: () = assert!(size_of::<Options>() == 72);

/// An entry in the list of limits. `which` is one of those in settings.rs.
#[repr(C)]
#[derive(Clone, Copy)]
struct ChosenLimit {
    which: u32,
    reserved: u32,
    limit: Limit,
}

/// The standard files are a terminal, and not three pipes.
const TERMINAL: u32 = 1;
/// There will be input.
const INPUT: u32 = 2;
/// The kernel cleans up in this container. Only for process 1. See `Container::has_init`.
const INIT: u32 = 4;

/// Nobody gets more rights by starting a program with the set-user-ID bit.
const NO_NEW_PRIVILEGES: u32 = 8;
/// Marks a pipe that is closed, or was never there.
const NONE: i32 = -1;

/// The status of a program that is there, but cannot run, as in Docker.
const CANNOT_RUN: i32 = 255 << 8;

/// What the host wants to run.
enum Found {
    Program(Program),
    /// It cannot run. This is what Docker says about it, in the output of the program.
    Broken(Vec<u8>),
}

#[repr(C)]
struct Run {
    // Only used with the process table locked.
    state: Field<State>,
    status: Field<i32>,

    // Only used by the kernel thread.
    container: Field<u32>,
    pid: Field<i32>,
    /// The number + 1 of its terminal, whose master is the host, or 0.
    terminal: Field<u32>,
    /// Numbers in the file table of the host: where input goes, and where output comes
    /// from.
    input: Field<i32>,
    output: Field<[i32; 2]>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
enum State {
    Free = 0,
    Running,
    Ended,
}

static RUNS: [Run; MAX_RUNS] = [const {
    Run {
        state: Field::new(State::Free),
        status: Field::new(0),
        container: Field::new(0),
        pid: Field::new(0),
        terminal: Field::new(0),
        input: Field::new(0),
        output: Field::new([0; 2]),
    }
}; MAX_RUNS];

/// Numbers begin with 1.
fn find(number: u32) -> Result<&'static Run> {
    let run = RUNS.get(number.wrapping_sub(1) as usize).ok_or(Error(EINVAL))?;
    if run.state.get() == State::Free { Err(Error(EINVAL)) } else { Ok(run) }
}

impl Run {
    /// Creates a pipe between the host and a process that is being created. Returns the
    /// host's end. `fd` is the number that the other one gets.
    fn connect(&self, process: &Draft, fd: i32) -> Result<i32> {
        let [reader, writer] = HOST.files.create_pipe(0)?;
        let (own, other) = if fd == 0 { (writer, reader) } else { (reader, writer) };
        let result = HOST.files.get(other).and_then(|file| {
            // Docker gives the pipe to the user, but not to its group.
            let owner = Changes { owner: Some(process.user.get().uid), ..Changes::default() };
            file.file.set_attributes(&owner)?;
            let file = file.keep();
            process.files.add(file, false, fd as usize).inspect_err(|_| file.release())
        });
        HOST.files.close(other)?;
        // The kernel thread never waits in a call.
        let result = result.and(HOST.files.get(own).and_then(|file| file.change_flags(O_NONBLOCK)));
        if result.is_err() {
            HOST.files.close(own)?;
        }
        result.map(|_| own)
    }

    fn open_files(&self, process: &Draft, options: &Options) -> Result<()> {
        let container = process.container();
        if options.flags & TERMINAL != 0 {
            let terminal = terminal::create_for_host(container, options.uid)?;
            self.terminal.set(terminal.number + 1);
            terminal.resize(size_of_terminal(options.rows, options.columns));
            if process.is_first() {
                devices::mount_console(container, terminal.number)?;
            }
            return terminal.give_to(process);
        }
        if options.flags & INPUT != 0 {
            self.input.set(self.connect(process, 0)?);
        } else {
            process.open(AT_FDCWD, b"/dev/null", OpenHow { flags: O_RDONLY, mode: 0, rules: 0 })?;
        }
        self.output.set([self.connect(process, 1)?, NONE]);
        self.output.set([self.output.get()[0], self.connect(process, 2)?]);
        Ok(())
    }

    fn close(&self, end: &Field<i32>) {
        if end.get() != NONE {
            if let Ok(file) = HOST.files.get(end.get())
                && let Some(watchers) = file.watchers()
            {
                watchers.remove(thread::HOST);
            }
            let _ = HOST.files.close(end.replace(NONE));
        }
    }

    /// Calls `use_it` with its terminal, if it has one.
    fn with_terminal<T>(&self, use_it: impl FnOnce(&'static Terminal) -> T) -> Option<T> {
        let number = self.terminal.get().checked_sub(1)?;
        container::at(self.container.get()).terminals.with(number, Ok).ok().map(use_it)
    }

    fn close_all(&self) {
        self.with_terminal(Terminal::hang_up);
        self.terminal.set(0);
        self.close(&self.input);
        for fd in self.output.get() {
            self.close(&Field::new(fd));
        }
        self.output.set([NONE; 2]);
    }
}

fn size_of_terminal(rows: u16, columns: u16) -> Winsize {
    Winsize { row: rows, col: columns, xpixel: 0, ypixel: 0 }
}

/// Tries something with one end of a pipe, which has nothing to do with waiting. If it
/// is not possible now, the doorbell rings when it may be.
fn attempt(fd: i32, events: i32, mut act: impl FnMut() -> Result<u32>) -> Result<u32> {
    let result = act();
    if result != Err(Error(EAGAIN)) {
        return result;
    }
    if let Some(watchers) = HOST.files.get(fd)?.watchers() {
        watchers.add(thread::HOST, events);
    }
    act()
}

/// Starts a program for the host. Returns the number of the run.
pub fn start(options: Address, size: u32) -> Result<i32> {
    if size < size_of::<Options>() as u32 {
        return Err(Error(EINVAL));
    }
    let options: Options = options.read()?;
    let container = container::find(options.container)?;
    let index = RUNS.iter().position(|run| run.state.get() == State::Free).ok_or(Error(EAGAIN))?;
    let run = &RUNS[index];
    run.container.set(options.container);
    run.terminal.set(0);
    run.input.set(NONE);
    run.output.set([NONE; 2]);
    let result = prepare(run, container, &options).and_then(|(process, found)| {
        process.run.set(index as u32 + 1);
        run.pid.set(process.pid.get());
        // This comes first: another process can end it before `start` returns.
        run.state.set(State::Running);
        let begin = || match found {
            Found::Program(program) => {
                let processors = container.limits.lock().processors();
                let settings = ThreadSettings { processors, ..ThreadSettings::NEW };
                process.start(program, &settings, 0).map(|_| ())
            }
            Found::Broken(message) => {
                process.files.get(2)?.write(&process, &mut Input::from_kernel(&message))?;
                process.end_at_once(CANNOT_RUN)
            }
        };
        begin().inspect_err(|_| run.state.set(State::Free))?;
        Ok(index as i32 + 1)
    });
    result.inspect_err(|_| run.close_all())
}

fn prepare(run: &Run, container: &'static Container, options: &Options) -> Result<(Draft, Found)> {
    let process = Draft::new(container)?;
    if process.is_first() {
        container.has_init.set(options.flags & INIT != 0);
        // Everything after process 1 gets its number from here on.
        container.last_pid.set(options.last_pid.clamp(1, process::LAST_NUMBER as u32) as i32);
    }
    let mut groups = [0; MAX_GROUPS];
    let count = MAX_GROUPS.min(options.groups_count as usize);
    for (index, group) in groups[..count].iter_mut().enumerate() {
        *group = Address(options.groups).add(index as u32 * 4).read()?;
    }
    let mut user = User::new(options.uid, options.gid, &groups[..count], options.capabilities & users::ALL);
    user.no_new_privileges = options.flags & NO_NEW_PRIVILEGES != 0;
    process.user.set(user);
    set_limits(&process, Address(options.limits), options.limits_count)?;
    process.set_directory(OpenFile::for_directory(container.mounts.root())?);
    if options.directory_len > 0 {
        let mut path = [0; PATH_MAX as usize];
        let path = process::read_path(Address(options.directory), options.directory_len, &mut path)?;
        process::change_directory(&process, path)?;
    }
    run.open_files(&process, options)?;
    let args = Texts::from_pairs(Address(options.args), options.args_count)?;
    let env = Texts::from_pairs(Address(options.env), options.env_count)?;
    let found = find_program(&process, &args, &env)?;
    Ok((process, found))
}

/// What the user of `docker run --ulimit` has chosen instead of the usual limits.
fn set_limits(process: &Process, list: Address, count: u32) -> Result<()> {
    let mut settings = process.settings.lock();
    for index in 0..count {
        let chosen: ChosenLimit = list.add(index * size_of::<ChosenLimit>() as u32).read()?;
        *settings.limits.get_mut(chosen.which as usize).ok_or(Error(EINVAL))? = chosen.limit;
    }
    process.files.set_limit(settings.limits[limit::FILES].soft);
    Ok(())
}

/// The program is the first argument. A name without a slash is searched for, in the
/// directories of the program's own `PATH`.
fn find_program(process: &Draft, args: &Texts, env: &Texts) -> Result<Found> {
    let name = args.iter().next().ok_or(Error(EINVAL))?;
    if name.contains(&b'/') {
        return open_program(process, name, args, env);
    }
    let path = env.iter().find_map(|variable| variable.strip_prefix(b"PATH="));
    for directory in path.unwrap_or(&[]).split(|&byte| byte == b':') {
        let mut buffer = [0; PATH_MAX as usize];
        let directory: &[u8] = if directory.is_empty() { b"." } else { directory };
        let len = directory.len() + 1 + name.len();
        if name.is_empty() || len >= buffer.len() {
            continue;
        }
        buffer[..directory.len()].copy_from_slice(directory);
        buffer[directory.len()] = b'/';
        buffer[directory.len() + 1..len].copy_from_slice(name);
        match open_program(process, &buffer[..len], args, env) {
            // Another directory may have one that works.
            Err(Error(ENOENT | ENOTDIR | EACCES)) => {}
            result => return result,
        }
    }
    Err(Error(ENOENT))
}

/// An error means that there is nothing at this path that the user may run.
fn open_program(process: &Draft, path: &[u8], args: &Texts, env: &Texts) -> Result<Found> {
    let error = match Program::open(process, path, args, env) {
        Ok(program) => return Ok(Found::Program(program)),
        Err(error) => error,
    };
    let reason: &[u8] = match error.0 {
        // This can also be the program that is named after `#!`.
        ENOENT => b"no such file or directory",
        EACCES => b"permission denied",
        ENOEXEC => b"exec format error",
        E2BIG => b"argument list too long",
        ELOOP => b"too many levels of symbolic links",
        _ => return Err(error),
    };
    if !Program::is_there(process, path) {
        return Err(error);
    }
    Ok(Found::Broken([b"exec ", path, b": ", reason, b"\n"].concat()))
}

/// Calls `visit` with the number of each run, its container, the process that it began with,
/// and how that has ended, or -1.
pub fn each(mut visit: impl FnMut(u32, u32, i32, i32)) {
    let _table = process::lock();
    for (index, run) in RUNS.iter().enumerate() {
        let status = match run.state.get() {
            State::Free => continue,
            State::Running => -1,
            State::Ended => run.status.get(),
        };
        visit(index as u32 + 1, run.container.get(), run.pid.get(), status);
    }
}

/// The process of a run has ended. With the process table locked. Number 0 means that
/// the host did not start it.
pub fn ended(number: u32, status: i32) {
    let Some(run) = RUNS.get(number.wrapping_sub(1) as usize) else { return };
    run.status.set(status);
    run.state.set(State::Ended);
    host::ring(host::ENDED);
}

pub fn pid(number: u32) -> Result<i32> {
    Ok(find(number)?.pid.get())
}

/// How it ended, or -1 while it runs.
pub fn status(number: u32) -> Result<i32> {
    let run = find(number)?;
    let _table = process::lock();
    Ok(if run.state.get() == State::Ended { run.status.get() } else { -1 })
}

/// Passes input on. Returns how much there was room for.
pub fn write_input(number: u32, from: Address, len: u32) -> Result<u32> {
    let run = find(number)?;
    // The host passes addresses in the kernel's memory.
    let bytes = unsafe { from_raw_parts(from.0 as *const u8, len as usize) };
    if let Some(count) = run.with_terminal(|terminal| terminal.input_from_host(bytes)) {
        return Ok(count as u32);
    }
    let fd = run.input.get();
    if fd == NONE {
        return Err(Error(EPIPE));
    }
    let write = || {
        let mut from = Input::from_kernel(bytes);
        let result = HOST.files.get(fd)?.write(&HOST, &mut from);
        if from.taken() > 0 { Ok(from.taken()) } else { result.map(|()| 0) }
    };
    match attempt(fd, POLLOUT, write) {
        Err(Error(EAGAIN)) => Ok(0),
        result => result,
    }
}

/// There will be no more input.
pub fn end_input(number: u32) -> Result<()> {
    let run = find(number)?;
    run.close(&run.input);
    Ok(())
}

/// Takes output of stream 1 or 2. Returns 0 if there is none at the moment, and -1 if
/// there will never be any more.
pub fn read_output(number: u32, stream: u32, to: Address, len: u32) -> Result<i32> {
    let run = find(number)?;
    // Whoever has written before the end has to be asked for first.
    let is_over = status(number)? >= 0;
    let bytes = unsafe { from_raw_parts_mut(to.0 as *mut u8, len as usize) };
    if let Some(count) = run.with_terminal(|terminal| terminal.output_for_host(bytes)) {
        return Ok(if count == 0 && is_over { -1 } else { count as i32 });
    }
    let fd = *run.output.get().get(stream.wrapping_sub(1) as usize).ok_or(Error(EINVAL))?;
    if fd == NONE {
        return Ok(-1);
    }
    let read = || {
        let mut to = Output::to_kernel(bytes);
        HOST.files.get(fd)?.read(&mut to).map(|()| to.written())
    };
    match attempt(fd, POLLIN, read) {
        Ok(0) if len > 0 => Ok(-1),
        Ok(count) => Ok(count as i32),
        Err(Error(EAGAIN)) => Ok(0),
        Err(error) => Err(error),
    }
}

pub fn resize(number: u32, rows: u16, columns: u16) -> Result<()> {
    find(number)?.with_terminal(|terminal| terminal.resize(size_of_terminal(rows, columns)));
    Ok(())
}

pub fn signal(number: u32, signal: i32) -> Result<()> {
    let run = find(number)?;
    let container = container::find(run.container.get())?;
    if status(number)? < 0 {
        process::signal_from_host(container, run.pid.get(), signal);
    }
    Ok(())
}

/// The host does not need it any more. The program can go on.
pub fn close(number: u32) -> Result<()> {
    let run = find(number)?;
    run.close_all();
    let _table = process::lock();
    for process in process::all().filter(|process| process.run.get() == number) {
        process.run.set(0);
    }
    run.state.set(State::Free);
    Ok(())
}
