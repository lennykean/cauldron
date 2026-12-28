//! The border between the kernel and the JavaScript around it.
//!
//! The browser can only be reached from JavaScript. The kernel thread does that
//! for the whole container: it starts and stops workers, and moves terminal
//! input and output. Other threads ask for its attention with `ring`. None of
//! this is part of an ordinary call.

use crate::abi::{CLOCK_MONOTONIC, EINVAL, ESRCH};
use crate::attention::{self, Taken};
use crate::clock;
use crate::container::{self, Container, Name, Names};
use crate::file_system::{self, New, Owner, Position, Time};
use crate::files::{MAX_FILES, OpenFile};
use crate::memory_files::{Limits, MemoryFiles};
use crate::mounts::{self, How, Instance, Type};
use crate::program::{Address, Input, Output};
use crate::signals::Origin;
use crate::sync::{Field, wake_one};
use crate::thread::{self, Kind, Life, STACK_SIZE, Then, Thread};
use crate::{devices, heap, names, overview, parking, paths, proc, process, runs, sys, timers, users};
use core::fmt::Write;
use core::slice::{from_raw_parts, from_raw_parts_mut};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

#[link(wasm_import_module = "host")]
unsafe extern "C" {
    /// Milliseconds: since 1970, or since some moment that is the same for all workers.
    #[link_name = "now"]
    fn host_now(clock: i32) -> f64;
    /// Fills memory with random numbers.
    #[link_name = "random"]
    fn host_random(to: *mut u8, len: usize);
    /// Runs a signal handler of the program.
    #[link_name = "run_handler"]
    fn host_run_handler(handler: u32, signal: i32, flags: u32, code: i32, pid: i32, uid: u32, status: i32);
    /// Copies the memory of the current thread's program to a place where the host can keep
    /// it. The program does not run.
    #[link_name = "save_memory"]
    fn host_save_memory();
    /// Reports that the kernel cannot go on.
    #[link_name = "panic"]
    fn host_panic(message: *const u8, len: usize);
    /// Sets a check-in flag in the shared memory of any container. Only the kernel
    /// thread can do this.
    #[link_name = "set_flag"]
    fn host_set_flag(container: u32, slot: u32, value: u32);
}

/// See `program::set_check_in_flag`.
pub fn set_flag(container: u32, slot: usize, is_set: bool) {
    unsafe { host_set_flag(container, slot as u32, is_set as u32) };
}

/// See `attention::save_memories`.
pub fn save_memory() {
    unsafe { host_save_memory() };
}

// --- The doorbell ---------------------------------------------------------------

// The reasons to ring it. docs/machine.md says what the host does then.
/// A program wrote something that goes to the host, or made room for input.
pub const OUTPUT: u32 = 1;
/// A worker has to be started or stopped.
pub const WORKERS: u32 = 2;
/// Something that the host started has ended.
pub const ENDED: u32 = 4;
/// For connections to the outside.
#[allow(dead_code)]
pub const NETWORK: u32 = 8;
/// There are requests for the disk worker.
#[allow(dead_code)]
pub const DISK: u32 = 16;
/// All threads that had to rest do.
pub const PAUSED: u32 = 32;
/// `host.work` has to be called earlier than it said.
pub const TIME: u32 = 64;
/// Somebody wants to know how much memory processes use, see `host.next_count`.
pub const MEMORY: u32 = 128;

/// What the kernel thread has to look at. It sleeps while this is 0.
static DOORBELL: AtomicU32 = AtomicU32::new(0);

pub fn ring(reason: u32) {
    if DOORBELL.fetch_or(reason, SeqCst) == 0 {
        wake_one(&DOORBELL);
    }
}

/// The host has to look at everything again. Whether it rang before does not matter, because
/// that was in another life of the machine.
pub fn ring_anew() {
    DOORBELL.store(OUTPUT | WORKERS | ENDED | NETWORK | DISK | PAUSED | TIME, SeqCst);
    wake_one(&DOORBELL);
}

#[unsafe(export_name = "host.doorbell")]
extern "C" fn doorbell() -> *const AtomicU32 {
    &DOORBELL
}

#[unsafe(export_name = "host.answer")]
extern "C" fn answer() -> u32 {
    DOORBELL.swap(0, SeqCst)
}

// --- For the kernel thread --------------------------------------------------------

/// When the container started, in nanoseconds since 1970.
static STARTED: Field<Time> = Field::new(0);

pub fn started() -> Time {
    STARTED.get()
}

/// Prepares the kernel, in a memory that is empty.
#[unsafe(export_name = "host.boot")]
extern "C" fn boot() -> i32 {
    thread::become_host();
    process::HOST.files.set_limit(MAX_FILES as u64);
    process::HOST.user.set(users::ADMINISTRATOR);
    STARTED.set(clock::date());
    clock::go_on();
    crate::reply(mounts::prepare().map(|()| 0))
}

/// Does what is due by time. Returns the milliseconds until there is more to do.
#[unsafe(export_name = "host.work")]
extern "C" fn work() -> f64 {
    let next = [timers::run(), process::stop_overdue(), parking::wake_overdue(), crate::machine_limits::work()]
        .into_iter()
        .flatten()
        .min();
    next.map_or(f64::INFINITY, |left| left as f64 / 1e6)
}

// --- Containers -------------------------------------------------------------------

/// Creates a container without files. Returns its number, or minus an error.
#[unsafe(export_name = "host.create_container")]
extern "C" fn create_container() -> i32 {
    crate::reply(Container::create().map(|container| container.number() as i32))
}

/// Frees everything that belongs to a container. All its processes must have
/// ended, and the host must have closed its ends.
#[unsafe(export_name = "host.remove_container")]
extern "C" fn remove_container(container: u32) -> i32 {
    crate::reply(container::find(container).and_then(Container::remove).map(|()| 0))
}

/// Sets the host name and the domain name, which follows it in the text.
#[unsafe(export_name = "host.set_names")]
unsafe extern "C" fn set_names(container: u32, text: *const u8, host_len: usize, domain_len: usize) -> i32 {
    let text = unsafe { from_raw_parts(text, host_len + domain_len) };
    let set = || {
        let container = container::find(container)?;
        let (host, domain) = text.split_at(host_len);
        *container.names.lock() = Names { host: Name::new(host)?, domain: Name::new(domain)? };
        Ok(0)
    };
    crate::reply(set())
}

/// Mounts a file system in memory in a directory that exists. The first mount of
/// a container is its `/`. `flags` are those of mounts.rs. `size` is how many bytes the
/// files can have together. If it is 0 or missing, `Limits` decides. It is a number of
/// JavaScript, because it can be larger than 4 GB.
#[unsafe(export_name = "host.mount_memory")]
unsafe extern "C" fn mount_memory(
    container: u32,
    path: *const u8,
    len: usize,
    permissions: u32,
    owner: u32,
    group: u32,
    flags: u32,
    size: f64,
) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let mount = || {
        let container = container::find(container)?;
        let owner = Owner { permissions, owner, group };
        // Until the layers of images are here, this is what the container's `/` is.
        let is_first = path == b"/";
        let limits = match size as u64 {
            0 if is_first => Limits::NONE,
            0 => Limits::DEFAULT,
            size => Limits { size, ..Limits::DEFAULT },
        };
        let files = MemoryFiles::create(owner, limits, is_first, container.created.get())?;
        let kind = if is_first { Type::LAYERS } else { Type::MEMORY };
        mounts::mount(container, Instance::in_memory(files, kind), path, How { flags, ..How::default() })
    };
    crate::reply(mount().map(|()| 0))
}

/// Mounts `/proc`, `/dev` with everything in it, and `/sys`. The container has to have a
/// directory for each. Without `is_privileged`, some of it is hidden or cannot be changed, as
/// with Docker. `shared_size` is how many bytes fit into `/dev/shm`. 0 stands for 64 MB.
#[unsafe(export_name = "host.mount_devices")]
extern "C" fn mount_devices(container: u32, shared_size: f64) -> i32 {
    let mount = || {
        let container = container::find(container)?;
        // In the order of Docker, because `mount` and `df` show it.
        proc::mount(container)?;
        devices::mount(container)?;
        sys::mount(container)?;
        devices::mount_shared(container, shared_size as u64)
    };
    crate::reply(mount().map(|()| 0))
}

/// Makes parts of /proc and /sys read-only, and hides others, as Docker does without
/// `--privileged`. This comes after all other mounts.
#[unsafe(export_name = "host.protect")]
extern "C" fn protect(container: u32) -> i32 {
    let protect = || {
        let container = container::find(container)?;
        proc::protect(container)?;
        sys::protect(container)
    };
    crate::reply(protect().map(|()| 0))
}

/// Decides whether programs can change the container's own files. As in Docker, this includes
/// those that the host provides, such as `/etc/hosts`, and nothing else that is mounted. The host
/// itself can always write.
#[unsafe(export_name = "host.set_read_only")]
extern "C" fn set_read_only(container: u32, is_read_only: u32) -> i32 {
    crate::reply(container::find(container).map(|container| {
        for (mount, _) in container.mounts.all() {
            if *mount.path == *b"/" || mount.is_own {
                let others = mount.flags() & !mounts::READ_ONLY;
                mount.set_flags(if is_read_only == 0 { others } else { others | mounts::READ_ONLY });
            }
        }
        0
    }))
}

/// Changes a setting of the container in `/proc/sys`, for `docker run --sysctl`. The text is the
/// path of its file, followed by the new value.
#[unsafe(export_name = "host.set_setting")]
unsafe extern "C" fn set_setting(container: u32, text: *const u8, path_len: usize, len: usize) -> i32 {
    let (path, value) = unsafe { from_raw_parts(text, path_len + len) }.split_at(path_len);
    let set = || {
        let root = container::find(container)?.mounts.root();
        let file = paths::find(&process::HOST, &root, path)?;
        file.write(Position::At(0), &mut Input::from_kernel(value), clock::date())
    };
    crate::reply(set().map(|_| 0))
}

/// Whether any process in the container was killed for exceeding its memory limit in this run.
#[unsafe(export_name = "host.container_oom_killed")]
extern "C" fn container_oom_killed(container: u32) -> i32 {
    crate::reply(
        container::find(container).map(|container| i32::from(container.limits.lock().has_oom_kill())),
    )
}

/// Limits what a container can use, for the options of `docker run`. The numbers for `which`
/// are in docs/machine.md. Infinity means that there is no limit.
#[unsafe(export_name = "host.set_limit")]
extern "C" fn set_limit(container: u32, which: u32, value: f64) -> i32 {
    let value = if value.is_finite() { value as u64 } else { u64::MAX };
    let set = || {
        let container = container::find(container)?;
        container.limits.lock().set(which, value)?;
        if which == sys::groups::PROCESSORS_LIMIT {
            process::use_processors(container);
        }
        Ok(0)
    };
    crate::reply(set())
}

/// Memory to pass something to the kernel. Returns 0 if there is none.
#[unsafe(export_name = "host.allocate")]
extern "C" fn allocate(size: usize) -> *mut u8 {
    heap::allocate(size).unwrap_or(core::ptr::null_mut())
}

#[unsafe(export_name = "host.release")]
extern "C" fn release(block: *mut u8, size: usize) {
    heap::release(block, size);
}

/// The kinds of files that the host can create.
const FILE: u32 = 0;
const DIRECTORY: u32 = 1;
const SYMLINK: u32 = 2;
/// Another name for a file that exists.
const LINK: u32 = 3;

/// Creates a file in a container, and the directories above it. The text is the path, followed
/// by the target if it is a link. The time is in milliseconds since 1970.
/// Returns a file for `append_file`, 0 for the other kinds, or minus an error.
#[allow(clippy::too_many_arguments)]
#[unsafe(export_name = "host.create_file")]
unsafe extern "C" fn create_file(
    container: u32,
    text: *const u8,
    path_len: usize,
    target_len: usize,
    kind: u32,
    permissions: u32,
    owner: u32,
    group: u32,
    time: f64,
) -> i32 {
    let path = unsafe { from_raw_parts(text, path_len) };
    let target = unsafe { from_raw_parts(text.add(path_len), target_len) };
    let owner = Owner { permissions, owner, group };
    let time = nanoseconds(time);
    let create = || {
        let container = container::find(container)?;
        let root = container.mounts.root();
        let new = match kind {
            FILE => New::File,
            DIRECTORY => New::Directory,
            SYMLINK => New::Symlink(target),
            LINK => return names::link_for_host(&root, path, target, time).map(|()| 0),
            _ => return Err(crate::Error(EINVAL)),
        };
        let location = names::create_for_host(&root, path, new, owner, time)?;
        Ok(if kind == FILE { OpenFile::for_host(location)? as *const _ as i32 } else { 0 })
    };
    crate::reply(create())
}

#[unsafe(export_name = "host.append_file")]
unsafe extern "C" fn append_file(file: &'static OpenFile, data: *const u8, len: usize) -> i32 {
    let mut input = Input::from_kernel(unsafe { from_raw_parts(data, len) });
    crate::reply(file.append(&mut input).map(|()| 0))
}

/// Closes a file from `create_file`, and sets its time, which writing changed.
#[unsafe(export_name = "host.finish_file")]
extern "C" fn finish_file(
    file: &'static OpenFile,
    permissions: u32,
    owner: u32,
    group: u32,
    time: f64,
) -> i32 {
    let owner = Owner { permissions, owner, group };
    let result = names::set_all(&file.file, owner, nanoseconds(time));
    file.release();
    crate::reply(result.map(|()| 0))
}

/// Opens a file for the host to read, for `docker cp`. Returns a file for
/// `read_file`, or minus an error.
#[unsafe(export_name = "host.open_file")]
unsafe extern "C" fn open_file(container: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let location = container::find(container)
        .and_then(|container| container.mounts.root_for_host())
        .and_then(|root| paths::find(&process::HOST, &root, path));
    crate::reply(location.and_then(OpenFile::for_reading).map(|file| file as *const _ as i32))
}

#[unsafe(export_name = "host.close_file")]
extern "C" fn close_file(file: &'static OpenFile) {
    file.release();
}

// --- Runs, see runs.rs -------------------------------------------------------------

fn done(result: crate::Result<()>) -> i32 {
    crate::reply(result.map(|()| 0))
}

/// The kernel thread's instance has the kernel's memory in place of a program's, so
/// that is where the addresses in the options point.
#[unsafe(export_name = "host.start")]
extern "C" fn start(options: Address, size: u32) -> i32 {
    crate::reply(runs::start(options, size))
}

#[unsafe(export_name = "host.run_pid")]
extern "C" fn run_pid(run: u32) -> i32 {
    crate::reply(runs::pid(run))
}

#[unsafe(export_name = "host.run_status")]
extern "C" fn run_status(run: u32) -> i32 {
    crate::reply(runs::status(run))
}

#[unsafe(export_name = "host.write_input")]
extern "C" fn write_input(run: u32, from: Address, len: u32) -> i32 {
    crate::reply(runs::write_input(run, from, len).map(|count| count as i32))
}

#[unsafe(export_name = "host.end_input")]
extern "C" fn end_input(run: u32) -> i32 {
    done(runs::end_input(run))
}

#[unsafe(export_name = "host.read_output")]
extern "C" fn read_output(run: u32, stream: u32, to: Address, len: u32) -> i32 {
    crate::reply(runs::read_output(run, stream, to, len))
}

#[unsafe(export_name = "host.resize")]
extern "C" fn resize(run: u32, rows: u32, columns: u32) -> i32 {
    done(runs::resize(run, rows as u16, columns as u16))
}

#[unsafe(export_name = "host.signal")]
extern "C" fn signal(run: u32, signal: i32) -> i32 {
    done(runs::signal(run, signal))
}

#[unsafe(export_name = "host.close_run")]
extern "C" fn close_run(run: u32) -> i32 {
    done(runs::close(run))
}

#[unsafe(export_name = "host.kill")]
extern "C" fn kill(container: u32, pid: i32, signal: i32) -> bool {
    container::find(container).is_ok_and(|container| process::signal_from_host(container, pid, signal))
}

/// The status of process 1, or -1 while it runs.
#[unsafe(export_name = "host.container_status")]
extern "C" fn container_status(container: u32) -> i32 {
    container::find(container).ok().and_then(process::container_status).unwrap_or(-1)
}

// --- What runs, see process/look.rs and process/events.rs -------------------------------

/// Describes the processes of a container, or of all with number 0. Returns how many there
/// are, which can be more than `limit`. If all fit, `news` gets what has happened until then
/// since the last time. It can be null.
#[unsafe(export_name = "host.processes")]
unsafe extern "C" fn processes(
    container: u32,
    to: *mut process::Record,
    limit: usize,
    news: Option<&mut process::Batch>,
) -> i32 {
    let container = if container == 0 { Ok(None) } else { container::find(container).map(Some) };
    let describe = |container| unsafe { process::describe(container, to, limit, news) } as i32;
    crate::reply(container.map(describe))
}

/// Copies the arguments of a process, with a zero after each, or the title that it has given
/// itself. Returns how long they are, which can be more than `limit`.
#[unsafe(export_name = "host.arguments")]
unsafe extern "C" fn arguments(container: u32, pid: i32, to: *mut u8, limit: usize) -> i32 {
    let look = container::find(container)
        .and_then(|container| process::Look::at(container, pid).ok_or(crate::Error(ESRCH)));
    let args = look.and_then(|look| look.args());
    crate::reply(args.map(|(args, _)| {
        let count = args.len().min(limit);
        unsafe { from_raw_parts_mut(to, count) }.copy_from_slice(&args[..count]);
        args.len() as i32
    }))
}

/// What a container has used since process 1 started.
#[repr(C)]
struct Usage {
    /// Nanoseconds.
    run_time: Time,
    /// In bytes, at the moment.
    memory: u64,
    processes: u32,
    threads: u32,
}

#[unsafe(export_name = "host.usage")]
extern "C" fn usage(container: u32, to: &mut Usage) -> i32 {
    done(container::find(container).map(|container| {
        let process::Counts { processes, threads, run_time, .. } = process::count_in(Some(container));
        *to = Usage { run_time, memory: sys::groups::memory_of(container), processes, threads };
    }))
}

/// Starts or stops to note what happens to processes.
#[unsafe(export_name = "host.watch_processes")]
extern "C" fn watch_processes(is_on: bool) {
    process::watch(is_on);
}

// --- Pausing, see attention.rs -------------------------------------------------------

/// Calls `act` for a container, or with `None` for all of them, which is number 0.
fn in_scope(container: u32, act: impl FnOnce(Option<&'static Container>)) -> i32 {
    let container = if container == 0 { Ok(None) } else { container::find(container).map(Some) };
    done(container.map(act))
}

#[unsafe(export_name = "host.pause")]
extern "C" fn pause(container: u32) -> i32 {
    in_scope(container, attention::pause)
}

#[unsafe(export_name = "host.is_paused")]
extern "C" fn is_paused(container: u32) -> bool {
    let mut is_at_rest = false;
    in_scope(container, |container| is_at_rest = attention::is_at_rest(container));
    is_at_rest
}

#[unsafe(export_name = "host.go_on")]
extern "C" fn go_on(container: u32) -> i32 {
    in_scope(container, attention::go_on)
}

// --- Saving and setting back, see docs/saving.md --------------------------------------

/// Has the workers copy the memories of all programs, and returns how many there are. Only
/// while the whole machine is at rest, and before the host copies the kernel's own memory.
#[unsafe(export_name = "host.save_memories")]
extern "C" fn save_memories() -> usize {
    attention::save_memories()
}

/// Waits until they are done.
#[unsafe(export_name = "host.wait_for_memories")]
extern "C" fn wait_for_memories() {
    attention::wait_for_memories();
}

/// Lists the parts of the kernel's memory that are in use, as pairs of an address and a
/// size. Returns how many there are, which can be more than `limit`.
#[unsafe(export_name = "host.memory_parts")]
extern "C" fn memory_parts(to: *mut [usize; 2], limit: usize) -> usize {
    let mut count = 0;
    heap::each_used_part(|start, end| {
        if count < limit {
            unsafe { to.add(count).write([start, end - start]) };
        }
        count += 1;
    });
    count
}

#[unsafe(export_name = "host.leave_all")]
extern "C" fn leave_all() {
    attention::leave_all();
}

/// The highest pass that any worker has had, for `restart`.
#[unsafe(export_name = "host.last_pass")]
extern "C" fn last_pass() -> u32 {
    thread::last_pass()
}

/// The first thing to call after the memory was replaced by a copy. In a new instance, no
/// worker has a pass yet, and `last_pass` is 0.
#[unsafe(export_name = "host.restart")]
extern "C" fn restart(last_pass: u32) {
    thread::become_host();
    heap::distrust_empty_pages();
    attention::restart(last_pass);
}

/// Lists what there is, see overview.rs. Returns how many there are, which can be more than
/// `limit`.
#[unsafe(export_name = "host.list")]
extern "C" fn list(what: u32, to: *mut i32, limit: usize) -> i32 {
    crate::reply(overview::list(what, to, limit).map(|count| count as i32))
}

/// Numbers for tests.
#[repr(C)]
struct Count {
    processes: usize,
    /// Threads that run a program, and those among them that sleep in a call.
    busy: usize,
    asleep: usize,
    /// Threads that rest, because they are paused or stopped.
    resting: usize,
    /// Programs that were ended by a signal during a call, and in their own code.
    stopped_inside: usize,
    stopped_outside: usize,
    /// Bytes of the kernel's heap that are in use, without the stacks for
    /// workers. Those are never given back.
    heap: usize,
    /// How many of the three main locks are held.
    locked: usize,
}

#[unsafe(export_name = "host.count")]
extern "C" fn count(to: &mut Count) {
    let has_locked_terminals = container::CONTAINERS.iter().any(|container| container.terminals.is_locked());
    let locks = [process::is_locked(), has_locked_terminals, heap::is_locked()];
    let [processes, busy, asleep, resting] = process::count();
    let [stopped_inside, stopped_outside] = thread::stopped();
    *to = Count {
        processes,
        busy,
        asleep,
        resting,
        stopped_inside,
        stopped_outside,
        heap: heap::used() - thread::stacks() * STACK_SIZE,
        locked: locks.iter().filter(|&&held| held).count(),
    };
}

// --- For the workers that run programs --------------------------------------------

/// Names the contents of a file: two files with the same numbers have the same contents. So what
/// somebody has made out of one, such as translated code, is right for the other one too.
pub type Identity = [u64; 4];

/// In the first number: the file is still as its image has it. Then the numbers say which layer
/// it comes from and where it is in there. They are the same in all images that have the layer,
/// in all containers, and on the next visit.
const FROM_IMAGE: u64 = 1 << 63;

pub fn identify(file: &OpenFile) -> crate::Result<Identity> {
    let file = file.location().ok_or(crate::Error(EINVAL))?;
    if let Some(file_system::Origin { layer, position }) = file.origin(file.node) {
        // 191 bits of the digest are left. Nobody can make two layers that have them in common.
        let part = |index: usize| u64::from_le_bytes(layer.as_chunks().0[index]);
        return Ok([part(0) | FROM_IMAGE, part(1), part(2), position]);
    }
    let attributes = file.attributes(file.node)?;
    Ok([file.device(), file.node, attributes.changed as u64, attributes.size])
}

/// The same for the host, which may only use a translation for the very file that it was made from.
#[unsafe(export_name = "host.identify_file")]
extern "C" fn identify_file(file: &'static OpenFile, to: &mut Identity) -> i32 {
    crate::reply(identify(file).map(|identity| {
        *to = identity;
        0
    }))
}

/// What the host needs to know to start a thread. See docs/machine.md.
#[repr(C)]
struct Start {
    kind: Kind,
    thread: &'static Thread,
    pass: u32,
    stack: *mut u8,
    process: u32,
    memory: u32,
    container: u32,
    pid: i32,
    tid: i32,
    cpu: u32,
    /// For a fork: which memory to copy, and the list of ranges in it.
    parent: u32,
    ranges: u32,
    count: u32,
    machine: u32,
    file: *const OpenFile,
    slot: u32,
    /// Where a new program ends, or 0 for wasm.
    program_end: u32,
    reserved: u32,
    identity: Identity,
}

const _: () = assert!(size_of::<Start>() == 104);

fn describe_start(thread: &'static Thread, pass: u32) -> Start {
    let process = thread.process();
    let copy = thread.copy.get();
    // The file stays open for as long as the thread belongs to the process.
    let file = process.program();
    Start {
        kind: thread.kind.get(),
        thread,
        pass,
        stack: unsafe { thread.stack.get().add(STACK_SIZE) },
        process: process.number(),
        memory: process.memory(),
        container: process.container.get(),
        pid: thread.pid.get(),
        tid: thread.tid.get(),
        cpu: thread.cpu.get(),
        parent: copy.memory,
        ranges: copy.ranges,
        count: copy.count,
        machine: process.machine(),
        file: file.as_deref().map_or(core::ptr::null(), core::ptr::from_ref),
        slot: thread.index() as u32,
        program_end: process.program_end(),
        reserved: 0,
        identity: file.and_then(|file| identify(&file).ok()).unwrap_or_default(),
    }
}

/// Fills in what to start, if a thread needs a worker.
#[unsafe(export_name = "host.next_start")]
extern "C" fn next_start(to: &mut Start) -> bool {
    let Some((thread, pass)) = process::next_to_start() else { return false };
    *to = describe_start(thread, pass);
    true
}

/// The thread of a worker that has to be stopped, or null.
#[unsafe(export_name = "host.next_stop")]
extern "C" fn next_stop() -> Option<&'static Thread> {
    process::next_to_stop()
}

#[unsafe(export_name = "host.start_failed")]
extern "C" fn start_failed(thread: &'static Thread, pass: u32) {
    if thread.has_pass(pass) {
        process::start_failed(thread);
    }
}

/// Is it of no use to start this thread, except for its end?
#[unsafe(export_name = "host.is_ending")]
extern "C" fn is_ending(thread: &'static Thread, pass: u32) -> bool {
    process::is_thread_ending(thread, pass)
}

/// Reads a part of a file. Returns the number of bytes, or minus an error.
#[unsafe(export_name = "host.read_file")]
unsafe extern "C" fn read_file(file: &'static OpenFile, position: u32, to: *mut u8, len: usize) -> i32 {
    let mut output = Output::to_kernel(unsafe { from_raw_parts_mut(to, len) });
    let result = file.file.read(position as u64, &mut output);
    crate::reply(result.map(|()| output.written() as i32))
}

/// Says where the emulator of the process keeps the bytes about its pages. For every instance
/// of the kernel that belongs to the memory of an emulated program.
#[unsafe(export_name = "host.set_page_table")]
extern "C" fn set_page_table(address: u32) {
    crate::program::set_page_table(address);
}

/// The child of a `fork` has its copy of the memory, and the parent can go on. The worker
/// copies after `run`, outside of the kernel, so that it can be stopped: the program says what
/// to copy, and can make that take forever. Returns false if that has happened.
///
/// If the copy is not complete, because the browser gives no more memory, `fork` fails, and nobody
/// ever hears of this child. Its worker then ends it.
#[unsafe(export_name = "host.note_fork_memory")]
extern "C" fn note_fork_memory(own: u32) {
    let Some(thread) = thread::try_enter() else { return };
    process::note_fork_memory(thread.process(), own);
    thread::leave_with_flag(thread);
}

#[unsafe(export_name = "host.fork_copied")]
extern "C" fn fork_copied(is_complete: bool) -> bool {
    let Some(thread) = thread::try_enter() else { return false };
    process::note_copied(thread, is_complete);
    thread::leave_with_flag(thread);
    true
}

/// Leaves the kernel. From here on, the worker can be stopped at any time. If the thread
/// has a signal, or has to end, it comes in for that by itself.
#[unsafe(export_name = "host.run")]
extern "C" fn run() {
    let thread = thread::confirm();
    process::begin(thread);
    thread::leave_with_flag(thread);
}

/// Did the program end in a call? If not, it broke.
#[unsafe(export_name = "host.is_inside")]
extern "C" fn is_inside() -> bool {
    thread::is_inside()
}

/// The program is no longer running: it ended, it broke, or it could not even start
/// (signal 0).
///
/// Another worker can get the slot as soon as the last line but one has run, together
/// with the slot's stack. So this function itself has nothing on the stack.
#[unsafe(export_name = "host.stopped")]
extern "C" fn stopped(signal: i32) -> Then {
    let then = settle(signal);
    match then {
        Then::Free => thread::current().set_life(Life::Free),
        Then::Held => thread::current().set_life(Life::Saved),
        Then::Parked => {
            thread::current().park();
            return Then::Held;
        }
        _ => return then,
    }
    attention::report_rest();
    then
}

#[inline(never)]
fn settle(signal: i32) -> Then {
    if !thread::is_inside() {
        match thread::try_enter() {
            Some(thread) => process::end_broken(thread, signal),
            None => return Then::Leave,
        }
    }
    thread::current().then.replace(Then::Report)
}

/// The worker goes on with the new program of its process. Fills in a `Start`.
#[unsafe(export_name = "host.take_start")]
extern "C" fn take_start(to: &mut Start) -> i32 {
    let thread = thread::confirm();
    *to = describe_start(thread, thread.pass());
    0
}

/// Another worker has to do that. As in `stopped`, nothing may be on the stack.
#[unsafe(export_name = "host.hand_over")]
extern "C" fn hand_over() {
    process::hand_over(thread::current());
}

// --- Services from the host -------------------------------------------------------

fn nanoseconds(milliseconds: f64) -> Time {
    (milliseconds * 1e6) as Time
}

/// One of the host's clocks in nanoseconds. Only for crate::clock.
pub fn clock(clock: i32) -> Time {
    nanoseconds(unsafe { host_now(clock) })
}

/// The time in nanoseconds, for CLOCK_REALTIME or CLOCK_MONOTONIC.
pub fn now(clock: i32) -> Time {
    if clock == CLOCK_MONOTONIC { clock::now() } else { clock::date() }
}

pub fn random(to: &mut [u8]) {
    unsafe { host_random(to.as_mut_ptr(), to.len()) };
}

/// Runs a signal handler of a wasm program. The thread has to be outside the kernel.
pub fn run_handler(taken: &Taken) {
    let Origin { code, pid, uid, status, .. } = taken.origin;
    let action = &taken.action;
    unsafe {
        host_run_handler(action.handler as u32, taken.signal, action.flags as u32, code, pid, uid, status);
    }
}

struct Message {
    text: [u8; 512],
    len: usize,
}

impl Write for Message {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        let count = text.len().min(self.text.len() - self.len);
        self.text[self.len..self.len + count].copy_from_slice(&text.as_bytes()[..count]);
        self.len += count;
        Ok(())
    }
}

#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    let mut message = Message { text: [0; 512], len: 0 };
    let _ = write!(message, "{info}");
    unsafe { host_panic(message.text.as_ptr(), message.len) };
    core::arch::wasm32::unreachable()
}
