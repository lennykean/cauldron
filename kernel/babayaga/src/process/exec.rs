//! Program files, the texts that programs start with, and giving a process a new program.

use super::events::note_exec;
use super::*;
use crate::file_system::CAPABILITY;
use crate::files::ShortText;
use crate::mounts::NO_SET_ID;
use crate::names::{self, Path, SET_USER};
use crate::paths::{Found, LastLink};
use crate::program::Output;
use crate::thread::{Life, Then};
use crate::users::FileCapabilities;
use crate::{attention, futex, settings};
use alloc::boxed::Box;
use alloc::vec::Vec;
use core::fmt::Write;
use core::ptr;

/// Linux's limits: for one text, and for all arguments and the environment together,
/// with a pointer to each.
const MAX_TEXT: usize = 128 << 10;
const MAX_TEXTS: usize = 2 << 20;
/// Programs can show this much with `ps` instead of their arguments.
const MAX_TITLE: usize = 4096;
const POINTER: usize = 8;

/// How much of a file Linux looks at to find out what kind of program it is.
const START: usize = 256;

/// How many programs can be the interpreter of each other.
const MAX_SCRIPTS: usize = 5;

// --- Arguments ----------------------------------------------------------------------

/// Arguments, or an environment. Each text ends with a zero.
#[derive(Default)]
pub struct Texts {
    bytes: Vec<u8>,
    count: u32,
}

impl Texts {
    /// Reads a list of addresses and lengths, as wosix and the host pass it.
    pub fn from_pairs(list: Address, count: u32) -> Result<Self> {
        let mut texts = Self::default();
        for index in 0..count {
            let text: String = list.add(index * size_of::<String>() as u32).read()?;
            texts.begin((text.len as usize).saturating_add(1))?;
            let at = texts.bytes.len();
            texts.bytes.resize(at + text.len as usize, 0);
            text.ptr.read_bytes(&mut texts.bytes[at..])?;
            if texts.bytes[at..].contains(&0) {
                return Err(Error(EINVAL));
            }
            texts.bytes.push(0);
        }
        Ok(texts)
    }

    /// Reads a list of 64-bit addresses that ends with a zero, as Linux programs pass it.
    /// The address of the list itself can be zero as well.
    pub fn from_pointers(list: Address) -> Result<Self> {
        let mut texts = Self::default();
        if list == Address::NULL {
            return Ok(texts);
        }
        loop {
            let pointer: u64 = list.add(texts.count * POINTER as u32).read()?;
            if pointer == 0 {
                return Ok(texts);
            }
            texts.begin(0)?;
            texts.read_to_zero(Address::of(pointer)?)?;
        }
    }

    /// As on Linux, every program gets at least one argument, for its name.
    pub fn add_empty_if_none(&mut self) -> Result<()> {
        if self.count == 0 { self.add(b"") } else { Ok(()) }
    }

    fn add(&mut self, text: &[u8]) -> Result<()> {
        self.begin(text.len() + 1)?;
        self.bytes.extend_from_slice(text);
        self.bytes.push(0);
        Ok(())
    }

    /// Makes room for one more text of this size, with the zero.
    fn begin(&mut self, size: usize) -> Result<()> {
        self.count += 1;
        if size > MAX_TEXT || self.size() + size > MAX_TEXTS {
            return Err(Error(E2BIG));
        }
        self.reserve(size)
    }

    fn reserve(&mut self, size: usize) -> Result<()> {
        self.bytes.try_reserve(size).map_err(|_| Error(ENOMEM))
    }

    /// How much of `MAX_TEXTS` this takes.
    fn size(&self) -> usize {
        self.bytes.len() + self.count as usize * POINTER
    }

    /// Reads a text that ends with a zero. Nobody knows how long it is, so this never
    /// reads across the end of a page, behind which there may be no memory.
    fn read_to_zero(&mut self, mut from: Address) -> Result<()> {
        const PAGE: u32 = 4096;
        const STEP: u32 = 256;
        let start = self.bytes.len();
        loop {
            let len = STEP.min(PAGE - from.0 % PAGE) as usize;
            self.reserve(len)?;
            let at = self.bytes.len();
            self.bytes.resize(at + len, 0);
            from.read_bytes(&mut self.bytes[at..])?;
            let end = self.bytes[at..].iter().position(|&byte| byte == 0);
            if let Some(end) = end {
                self.bytes.truncate(at + end + 1);
            }
            if self.bytes.len() - start > MAX_TEXT || self.size() > MAX_TEXTS {
                return Err(Error(E2BIG));
            }
            if end.is_some() {
                return Ok(());
            }
            from = from.add(len as u32);
        }
    }

    /// The texts, without the zeros.
    pub fn iter(&self) -> impl Iterator<Item = &[u8]> {
        // There is nothing after the last zero.
        self.bytes.split(|&byte| byte == 0).take(self.count as usize)
    }

    fn after_first(&self) -> &[u8] {
        let first = self.iter().next().map_or(0, |text| text.len() + 1);
        &self.bytes[first..]
    }
}

/// What a program gets at its start, in one block: the numbers of arguments and of
/// variables, all of them as texts that end with a zero, and the name of its file.
pub struct Args {
    block: Option<Box<[u8]>>,
    /// Where the environment begins, after the last argument.
    env_start: usize,
    /// The size without the name of the file.
    size: usize,
    /// Where the program has the same block in its memory.
    place: Option<Address>,
    /// The program has other rights than its caller, so it must not trust its environment.
    pub is_secure: bool,
}

/// The beginning of the block.
const COUNTS: usize = size_of::<ArgsHeader>();

impl Args {
    pub const NONE: Self = Self { block: None, env_start: 0, size: 0, place: None, is_secure: false };

    /// `script` replaces the first argument, unless it is empty.
    fn new(script: &Texts, args: &Texts, env: &Texts, file: &[u8], is_secure: bool) -> Result<Self> {
        let (count, args) = match script.count {
            0 => (args.count, &args.bytes[..]),
            count => (count + args.count.saturating_sub(1), args.after_first()),
        };
        // This is the structure `ArgsHeader`.
        let counts = [count.to_le_bytes(), env.count.to_le_bytes()];
        let parts: [&[u8]; 4] = [counts.as_flattened(), &script.bytes, args, &env.bytes];
        let size: usize = parts.iter().map(|part| part.len()).sum();
        let env_start = size - env.bytes.len();
        if size + (count + env.count) as usize * POINTER > MAX_TEXTS {
            return Err(Error(E2BIG));
        }
        let mut block = Vec::new();
        block.try_reserve_exact(size + file.len() + 1).map_err(|_| Error(ENOMEM))?;
        parts.iter().for_each(|part| block.extend_from_slice(part));
        block.extend_from_slice(file);
        block.push(0);
        Ok(Self { block: Some(block.into_boxed_slice()), env_start, size, place: None, is_secure })
    }

    /// For the child of a `fork`.
    pub fn copy(&self) -> Result<Self> {
        let mut block = Vec::new();
        block.try_reserve_exact(self.with_file().len()).map_err(|_| Error(ENOMEM))?;
        block.extend_from_slice(self.with_file());
        Ok(Self { block: Some(block.into_boxed_slice()), ..*self })
    }

    /// The layout of wosix's `getargs`.
    pub fn bytes(&self) -> &[u8] {
        &self.with_file()[..self.size]
    }

    /// Everything: what `bytes` has, the name of the program file, and a zero.
    pub fn with_file(&self) -> &[u8] {
        self.block.as_deref().unwrap_or(&[])
    }

    /// The name of the program file, as the caller of `execve` wrote it.
    fn file(&self) -> &[u8] {
        let file = &self.with_file()[self.size..];
        file.strip_suffix(b"\0").unwrap_or(file)
    }

    /// Writes the block to where the program will have it.
    pub fn give(&mut self, to: Address) -> Result<()> {
        to.write_bytes(self.with_file())?;
        self.place = Some(to);
        Ok(())
    }

    /// Programs such as nginx and Postgres write what they do over their arguments, for `ps`.
    /// They tell nobody, so every thread looks before it goes to sleep. Only for a process
    /// whose memory this is.
    pub fn look_again(&mut self) {
        let (Some(place), Some(block)) = (self.place, &mut self.block) else { return };
        let end = block.len().min(COUNTS + MAX_TITLE);
        // Without its memory, the process keeps the arguments that it had.
        let _ = place.add(COUNTS as u32).read_bytes(&mut block[COUNTS..end]);
    }

    /// The arguments, with a zero after each. Or a title, which may be longer than the
    /// arguments were, and go on where the environment was. As on Linux, one can tell by the last
    /// byte.
    pub fn args(&self) -> &[u8] {
        let Some(block) = &self.block else { return &[] };
        let args = &block[COUNTS..self.env_start];
        if args.last().is_none_or(|&last| last == 0) {
            return args;
        }
        let texts = &block[COUNTS..self.size.min(COUNTS + MAX_TITLE)];
        let end = texts.iter().position(|&byte| byte == 0);
        &texts[..end.map_or(texts.len(), |end| end + 1)]
    }

    /// The environment, with a zero after each variable.
    pub fn env(&self) -> &[u8] {
        &self.with_file()[self.env_start..self.size]
    }

    /// Where the program has its arguments and its environment, and where that ends.
    pub fn places(&self) -> Option<[u64; 3]> {
        self.place.map(|place| [COUNTS, self.env_start, self.size].map(|at| place.0 as u64 + at as u64))
    }
}

// --- Program files --------------------------------------------------------------------

/// A program that is ready to be started.
pub struct Program {
    file: InUse,
    machine: u32,
    end: u32,
    args: Args,
    rights: Rights,
}

/// What a program may do that a process starts.
struct Rights {
    user: User,
    /// It has other rights than its caller, so it must not trust its environment.
    is_secure: bool,
    /// The process may also read the program, and not only run it.
    is_readable: bool,
}

impl Rights {
    /// The set-user-ID bit of a file gives a program the rights of its owner.
    fn of(process: &Process, file: &Location) -> Result<Self> {
        let attributes = file.attributes(file.node)?;
        // A mount can say that these bits count for nothing in it.
        let bits = if file.mount.flags() & NO_SET_ID != 0 { 0 } else { attributes.permissions };
        let set_user = (bits & SET_USER != 0).then_some(attributes.owner);
        let gives_group = bits & (SET_GROUP | GROUP_MAY_RUN) == SET_GROUP | GROUP_MAY_RUN;
        let before = process.user.get();
        let is_readable = before.allows(&attributes, R_OK);
        let set_group = gives_group.then_some(attributes.group);
        let mut limits = before;
        limits.no_new_privileges |= process.is_watched();
        let (mut user, is_secure) = limits.for_program(set_user, set_group, capabilities_of(file))?;
        user.no_new_privileges = before.no_new_privileges;
        Ok(Self { user, is_secure, is_readable })
    }
}

fn capabilities_of(file: &Location) -> Option<FileCapabilities> {
    if file.mount.flags() & NO_SET_ID != 0 {
        return None;
    }
    let mut value = [0; FileCapabilities::SIZE];
    let size = file.read_extended(file.node, CAPABILITY, &mut value).ok()?;
    FileCapabilities::parse(value.get(..size)?)
}

impl Program {
    /// Finds a program file, and checks that it can run. If it is a script, the program is
    /// its interpreter, and gets the script as an argument.
    pub fn open(who: &Process, path: &[u8], args: &Texts, env: &Texts) -> Result<Self> {
        Self::open_at(who, Path { dirfd: AT_FDCWD, text: Ok(path) }, 0, args, env)
    }

    /// Whether there is a file at this path that the process may run. It can still be no program,
    /// or need another one that is missing.
    pub fn is_there(who: &Process, path: &[u8]) -> bool {
        let may_run = |found: Found| check_may_run(who, found.file.as_ref().ok_or(Error(ENOENT))?);
        find_program(who, path).and_then(may_run).is_ok()
    }

    /// The same for a path that begins at an open directory. With AT_EMPTY_PATH, it can be
    /// empty: then the program is the open file itself.
    pub fn open_at(who: &Process, path: Path, flags: u32, args: &Texts, env: &Texts) -> Result<Self> {
        let found = names::find_with(who, path, flags, 0)?;
        if found.file.as_ref().is_some_and(|file| file.kind == Kind::Symlink) {
            return Err(Error(ELOOP));
        }
        let text = path.text?;
        if path.dirfd == AT_FDCWD || text.starts_with(b"/") {
            return Self::from_file(who, found, text, true, args, env);
        }
        // The program has to find the file as well, if it is a script. So it gets a name
        // that is only right for this process, and only as long as the directory is open.
        let mut name = ShortText::new();
        write!(name, "/dev/fd/{}", path.dirfd).map_err(|_| Error(EINVAL))?;
        let mut name = name.bytes().to_vec();
        if !text.is_empty() {
            name.push(b'/');
            name.extend_from_slice(text);
        }
        Self::from_file(who, found, &name, !who.files.closes_on_exec(path.dirfd)?, args, env)
    }

    /// `path` is what the program is told about its file. If it does not `stay`, the path
    /// leads nowhere once the program runs.
    fn from_file(
        who: &Process,
        mut found: Found,
        path: &[u8],
        stays: bool,
        args: &Texts,
        env: &Texts,
    ) -> Result<Self> {
        let mut script = Texts::default();
        for _ in 0..=MAX_SCRIPTS {
            let file = found.file.as_ref().ok_or(Error(ENOENT))?;
            check_may_run(who, file)?;
            let mut start = [0; START];
            read(file, 0, &mut start)?;
            if start[..2] != *b"#!" {
                let machine = machine_of(&start)?;
                let end = check_segments(who, file, &start)?;
                // Those of a script do not count.
                let rights = Rights::of(who, file)?;
                let args = Args::new(&script, args, env, path, rights.is_secure)?;
                let file = InUse::new(files::open_program(found)?);
                return Ok(Self { file, machine, end, args, rights });
            }
            let (interpreter, argument) = read_script(&start)?;
            if !stays {
                return Err(Error(ENOENT));
            }
            if script.count == 0 {
                script.add(path)?;
            }
            let mut longer = Texts::default();
            longer.add(interpreter)?;
            if let Some(argument) = argument {
                longer.add(argument)?;
            }
            longer.reserve(script.bytes.len())?;
            longer.bytes.extend_from_slice(&script.bytes);
            longer.count += script.count;
            script = longer;
            found = find_program(who, interpreter)?;
        }
        Err(Error(ELOOP))
    }
}

fn find_program(who: &Process, path: &[u8]) -> Result<Found> {
    names::walk(who, Path { dirfd: AT_FDCWD, text: Ok(path) }, LastLink::Follow)
}

fn check_may_run(who: &Process, file: &Location) -> Result<()> {
    if file.kind != Kind::File {
        return Err(Error(EACCES));
    }
    who.may(file, X_OK)?;
    files::writers::check_runnable(file)
}

/// Reads what there is at a position. The rest stays as it was.
fn read(file: &Location, position: u64, to: &mut [u8]) -> Result<usize> {
    let mut output = Output::to_kernel(to);
    file.read(position, &mut output)?;
    Ok(output.written() as usize)
}

fn read_exactly(file: &Location, position: u64, to: &mut [u8]) -> Result<()> {
    if read(file, position, to)? == to.len() { Ok(()) } else { Err(Error(ENOEXEC)) }
}

fn short(bytes: &[u8], at: usize) -> u32 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]]) as u32
}

fn long(bytes: &[u8], at: usize) -> u64 {
    let mut value = [0; 8];
    value.copy_from_slice(&bytes[at..at + 8]);
    u64::from_le_bytes(value)
}

/// Which processor a program is for, or 0 for wasm. Everything else cannot run.
fn machine_of(start: &[u8; START]) -> Result<u32> {
    if start.starts_with(b"\0asm") {
        return Ok(0);
    }
    // 64 bits, lower bytes first, and a program that can or cannot be moved.
    let is_program = start.starts_with(b"\x7fELF\x02\x01") && matches!(short(start, 16), 2 | 3);
    match short(start, 18) {
        machine @ (ARM64 | X86_64) if is_program => Ok(machine),
        _ => Err(Error(ENOEXEC)),
    }
}

/// Looks at what a program file is made of. Returns where its last part ends in memory, or 0 for
/// wasm.
fn check_segments(who: &Process, file: &Location, start: &[u8; START]) -> Result<u32> {
    const LOAD: u32 = 1;
    const INTERPRETER: u32 = 3;
    const ENTRY: usize = 56;
    const MOVABLE: u32 = 3;
    /// The emulator puts a program that can be moved here. Its own addresses begin near 0.
    const PLACE: u64 = 0x40_0000;
    if !start.starts_with(b"\x7fELF") {
        return Ok(0);
    }
    if short(start, 54) != ENTRY as u32 {
        return Err(Error(ENOEXEC));
    }
    let place = if short(start, 16) == MOVABLE { PLACE } else { 0 };
    let mut end = 0u64;
    let mut has_interpreter = false;
    for index in 0..short(start, 56) as u64 {
        let mut entry = [0; ENTRY];
        read_exactly(file, long(start, 32).wrapping_add(index * ENTRY as u64), &mut entry)?;
        match short(&entry, 0) {
            LOAD => end = end.max(long(&entry, 16).saturating_add(long(&entry, 40))),
            // Linux takes the first one.
            INTERPRETER if !has_interpreter => {
                check_interpreter(who, file, long(&entry, 8), long(&entry, 32))?;
                has_interpreter = true;
            }
            _ => {}
        }
    }
    Ok(u32::try_from(end.saturating_add(place)).unwrap_or(u32::MAX))
}

/// Most programs name another one that loads them, together with their libraries. If that
/// is missing, Linux tells whoever wanted to start them. Our emulator only finds out when
/// it is too late for that.
fn check_interpreter(who: &Process, file: &Location, position: u64, size: u64) -> Result<()> {
    if !(2..=PATH_MAX as u64).contains(&size) {
        return Err(Error(ENOEXEC));
    }
    let mut buffer = [0; PATH_MAX as usize];
    let path = &mut buffer[..size as usize];
    read_exactly(file, position, path)?;
    let len = path.iter().position(|&byte| byte == 0).ok_or(Error(ENOEXEC))?;
    let path = &path[..len];
    check_may_run(who, &paths::find(who, &*who.start_of(AT_FDCWD, path)?, path)?)
}

fn is_blank(byte: &u8) -> bool {
    matches!(byte, b' ' | b'\t')
}

fn skip_blanks(text: &[u8]) -> &[u8] {
    &text[text.iter().position(|byte| !is_blank(byte)).unwrap_or(text.len())..]
}

/// The interpreter in the first line of a script, and the one argument that can follow
/// it. This does what Linux's `load_script` does.
fn read_script(start: &[u8; START]) -> Result<(&[u8], Option<&[u8]>)> {
    let is_end = |byte: &u8| is_blank(byte) || *byte == 0;
    let text = &start[2..];
    let line = match text.iter().position(|&byte| byte == b'\n' || byte == 0) {
        Some(end) if text[end] == b'\n' => &text[..end],
        // The line goes on after what we have read, or the file ends without a new line.
        // That is fine if at least the name is complete.
        _ if skip_blanks(text).iter().any(is_end) => &text[..text.len() - 1],
        _ => return Err(Error(ENOEXEC)),
    };
    let line = &line[..line.iter().rposition(|byte| !is_blank(byte)).map_or(0, |last| last + 1)];
    let line = skip_blanks(line);
    let Some(end) = line.iter().position(is_end) else {
        return if line.is_empty() { Err(Error(ENOEXEC)) } else { Ok((line, None)) };
    };
    let rest = skip_blanks(&line[end..]);
    let argument = if line[end] == 0 { None } else { rest.split(|&byte| byte == 0).next() };
    Ok((&line[..end], argument))
}

// --- Taking over ------------------------------------------------------------------------

impl Process {
    /// Gives a process another program. Only while none of its threads runs one. `thread`
    /// is what the thread has set that will run it. This returns what is left of that.
    pub(super) fn set_program(&self, program: Program, thread: &ThreadSettings) -> ThreadSettings {
        let Program { file, machine, end, args, rights } = program;
        let before = self.user.replace(rights.user);
        let has_changed = settings::is_change_of_rights(&before, &rights.user);
        let is_private = has_changed || before.has_borrowed_rights() || !rights.is_readable;
        self.settings.set(self.settings.get().for_program(is_private));
        let thread = thread.for_program(args.file(), has_changed || rights.is_secure);
        self.machine.set(machine);
        self.program_end.set(end);
        drop(self.args.replace(args));
        replace(&self.program, Some(file.keep()));
        self.files.close_on_exec();
        thread
    }

    /// The other program begins now. With the process table locked.
    fn begin_program(&self, thread: &ThreadSettings) {
        self.signals.forget_handlers();
        let old_parent = self.count.get().fork_parent();
        self.archive_fork_ancestor();
        self.count.set(Count::fresh());
        self.prune_fork_ancestors(old_parent);
        self.has_own_program.set(true);
        self.programs.set(self.programs.get() + 1);
        self.tracer_of_first.set(0); // The first thread is there again.
        wake_parent_of(self);
        note_exec(self, thread);
    }
}

/// Gives the current process another program. Only returns if that is not possible, or if
/// the thread stood in for the child of a `vfork`. Then this is the child's number.
pub fn exec(thread: &'static Thread, program: Program) -> Result<i64> {
    let process = thread.process();
    if process.is_borrowing() {
        return exec_as_child(thread, process, program);
    }
    if !end_others(thread, process) {
        drop(program);
        end_thread(thread);
    }
    futex::leave_locks(thread);
    alarms::end_all(process, true);
    process.contexts.end();
    process.release_shared_memory();
    let is_secure = program.rights.is_secure;
    let settings = process.set_program(program, &thread.settings.get());
    thread.settings.set(settings);
    thread.cpu.set(0);
    thread.forget_call();
    {
        let mut table = lock();
        thread.requests.give_back_all();
        process.begin_program(&settings);
        let tid = thread.tid.get();
        thread.assign(process, process.pid.get());
        table.check_tracer(thread, is_secure);
        thread.trace_exec(tid);
        thread.kind.set(thread::Kind::Program);
    }
    leave_program(thread, Then::Program)
}

/// The program of a child gets a thread and a memory of its own. The current thread stood in
/// for that, and goes back to the parent.
fn exec_as_child(thread: &'static Thread, child: &'static Process, program: Program) -> Result<i64> {
    let new = {
        let _table = lock();
        let new = thread::find_free()?;
        new.set_life(Life::Running); // Now nobody else gets it.
        new
    };
    let is_secure = program.rights.is_secure;
    let settings = child.set_program(program, &thread.settings.get());
    let mut table = lock();
    let pid = child.pid.get();
    if child.is_ending() {
        // Somebody has killed it.
        new.set_life(Life::Free);
        table.give_back(thread);
        return Ok(pid as i64);
    }
    child.memory.set(child.number());
    child.begin_program(&settings);
    new.settings.set(settings);
    new.begin(child, pid, thread::Kind::Program, thread.blocked());
    table.trace_child(new, is_secure);
    table.leave_child(thread, child);
    Ok(pid as i64)
}

/// Ends all other threads of the process, and waits until they are gone. Returns false if
/// this one has to end as well.
fn end_others(thread: &'static Thread, process: &'static Process) -> bool {
    let mut table = lock();
    if !attention::must_end(thread, process) && process.threads.get() > 1 {
        process.exec.set(thread.index() as u32);
        for other in process.threads().filter(|other| !ptr::eq(*other, thread)) {
            other.must_end.set(true);
            table.tell_to_end(other);
        }
        while process.threads.get() > 1 {
            let seen = thread.wakeups();
            drop(table);
            thread.sleep_through(seen, None);
            table = lock();
        }
        process.exec.set(0);
    }
    !attention::must_end(thread, process)
}

/// The current worker cannot go on with the new program, so that needs another one. The
/// caller must not touch the stack after this, because the new worker uses it.
#[inline(always)]
pub fn hand_over(thread: &'static Thread) {
    thread.set_life(Life::Waiting);
    crate::host::ring(crate::host::WORKERS);
}
