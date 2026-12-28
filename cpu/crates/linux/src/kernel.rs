//! The calls into the kernel and into the worker around us. See docs/machine.md.
//!
//! Addresses are those of the process's memory, which is where the emulator's own
//! structures are too.

use crate::memory::MappedCode;

/// Linux's error numbers, as far as the emulator needs them.
pub mod errno {
    pub const EPERM: i32 = 1;
    pub const ENOENT: i32 = 2;
    pub const EINTR: i32 = 4;
    pub const ENOEXEC: i32 = 8;
    pub const EBADF: i32 = 9;
    pub const ENOMEM: i32 = 12;
    pub const EACCES: i32 = 13;
    pub const EFAULT: i32 = 14;
    pub const EEXIST: i32 = 17;
    pub const ENODEV: i32 = 19;
    pub const EINVAL: i32 = 22;
    pub const ENOSYS: i32 = 38;
    pub const EOVERFLOW: i32 = 75;
    pub const EOPNOTSUPP: i32 = 95;
}

/// A Linux error number.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Error(pub i32);
pub type Result<T> = core::result::Result<T, Error>;

/// Turns Linux's way to return errors into Rust's.
pub fn check(value: i64) -> Result<i64> {
    if (-4095..0).contains(&value) { Err(Error(-value as i32)) } else { Ok(value) }
}

/// The numbers of Linux's calls, from `asm-generic/unistd.h`.
pub mod number {
    pub const IO_SETUP: u32 = 0;
    pub const IO_DESTROY: u32 = 1;
    pub const IO_GETEVENTS: u32 = 4;
    pub const GETCWD: u32 = 17;
    pub const EVENTFD2: u32 = 19;
    pub const EPOLL_CREATE1: u32 = 20;
    pub const EPOLL_PWAIT: u32 = 22;
    pub const DUP3: u32 = 24;
    pub const FCNTL: u32 = 25;
    pub const INOTIFY_INIT1: u32 = 26;
    pub const IOCTL: u32 = 29;
    pub const MKNODAT: u32 = 33;
    pub const MKDIRAT: u32 = 34;
    pub const UNLINKAT: u32 = 35;
    pub const SYMLINKAT: u32 = 36;
    pub const LINKAT: u32 = 37;
    pub const RENAMEAT: u32 = 38;
    pub const FACCESSAT: u32 = 48;
    pub const FCHMODAT: u32 = 53;
    pub const FCHOWNAT: u32 = 54;
    pub const OPENAT: u32 = 56;
    pub const CLOSE: u32 = 57;
    pub const PIPE2: u32 = 59;
    pub const GETDENTS64: u32 = 61;
    pub const LSEEK: u32 = 62;
    pub const READ: u32 = 63;
    pub const WRITE: u32 = 64;
    pub const READV: u32 = 65;
    pub const WRITEV: u32 = 66;
    pub const PREAD64: u32 = 67;
    pub const PWRITE64: u32 = 68;
    pub const PREADV: u32 = 69;
    pub const PWRITEV: u32 = 70;
    pub const SENDFILE: u32 = 71;
    pub const PSELECT6: u32 = 72;
    pub const PPOLL: u32 = 73;
    pub const SIGNALFD4: u32 = 74;
    pub const VMSPLICE: u32 = 75;
    pub const SPLICE: u32 = 76;
    pub const TEE: u32 = 77;
    pub const READLINKAT: u32 = 78;
    pub const NEWFSTATAT: u32 = 79;
    pub const UTIMENSAT: u32 = 88;
    pub const EXIT: u32 = 93;
    pub const EXIT_GROUP: u32 = 94;
    pub const WAITID: u32 = 95;
    pub const SET_TID_ADDRESS: u32 = 96;
    pub const FUTEX: u32 = 98;
    pub const NANOSLEEP: u32 = 101;
    pub const SETITIMER: u32 = 103;
    pub const CLOCK_GETTIME: u32 = 113;
    pub const CLOCK_NANOSLEEP: u32 = 115;
    pub const RESTART_SYSCALL: u32 = 128;
    pub const SIGALTSTACK: u32 = 132;
    pub const RT_SIGSUSPEND: u32 = 133;
    pub const RT_SIGACTION: u32 = 134;
    pub const RT_SIGPROCMASK: u32 = 135;
    pub const RT_SIGTIMEDWAIT: u32 = 137;
    pub const RT_SIGRETURN: u32 = 139;
    pub const GETPGID: u32 = 155;
    pub const GETPID: u32 = 172;
    pub const GETUID: u32 = 174;
    pub const GETEUID: u32 = 175;
    pub const GETGID: u32 = 176;
    pub const GETEGID: u32 = 177;
    pub const GETTID: u32 = 178;
    pub const MQ_TIMEDSEND: u32 = 182;
    pub const MQ_TIMEDRECEIVE: u32 = 183;
    pub const MSGRCV: u32 = 188;
    pub const MSGSND: u32 = 189;
    pub const SEMTIMEDOP: u32 = 192;
    pub const SEMOP: u32 = 193;
    pub const SHMCTL: u32 = 195;
    pub const SHMAT: u32 = 196;
    pub const SHMDT: u32 = 197;
    pub const BRK: u32 = 214;
    pub const MUNMAP: u32 = 215;
    pub const MREMAP: u32 = 216;
    pub const CLONE: u32 = 220;
    pub const EXECVE: u32 = 221;
    pub const MMAP: u32 = 222;
    pub const MPROTECT: u32 = 226;
    pub const MSYNC: u32 = 227;
    pub const MLOCK: u32 = 228;
    pub const MUNLOCK: u32 = 229;
    pub const MLOCKALL: u32 = 230;
    pub const MUNLOCKALL: u32 = 231;
    pub const MINCORE: u32 = 232;
    pub const MADVISE: u32 = 233;
    pub const REMAP_FILE_PAGES: u32 = 234;
    pub const SETRLIMIT: u32 = 164;
    pub const PRLIMIT64: u32 = 261;
    pub const GETRANDOM: u32 = 278;
    pub const MEMFD_CREATE: u32 = 279;
    pub const EXECVEAT: u32 = 281;
    pub const MEMBARRIER: u32 = 283;
    pub const MLOCK2: u32 = 284;
    pub const PKEY_MPROTECT: u32 = 288;
    pub const IO_PGETEVENTS: u32 = 292;
    pub const PIDFD_OPEN: u32 = 434;
    pub const CLONE3: u32 = 435;
    pub const OPENAT2: u32 = 437;
    pub const EPOLL_PWAIT2: u32 = 441;

    /// Calls that only x86-64 has get this one plus their number there. The kernel does not
    /// know them.
    pub const OLD: u32 = 1 << 16;
}

/// What the kernel says about a signal that has a handler. Signal 0 means that the child of
/// a `vfork` was killed, with the number in `pid`, and that this thread is the parent again.
/// If `pid` is 0 too, the process was stopped, and that has ended the call: only `done` counts.
/// See also `REQUEST`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct Delivery {
    pub signal: i32,
    pub code: i32,
    pub pid: i32,
    pub uid: u32,
    pub status: i32,
    pub reserved: u32,
    pub value: u64,
    pub address: u64,
    pub handler: u64,
    pub flags: u64,
    pub restorer: u64,
    /// What the signal frame has to restore.
    pub old_mask: u64,
    /// The part of the interrupted call that is already done, such as the bytes that a
    /// `write` has written, or `-EINTR` for a call that never restarts. If it is not 0, it
    /// becomes the result of the call.
    pub done: u64,
}

const _: () = assert!(size_of::<Delivery>() == 80);

impl Delivery {
    /// Instead of a signal: there is something for `take_request`.
    pub const REQUEST: i32 = -1;
}

/// What another process wants from this one.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Task {
    pub wish: u32,
    /// Which file, or which set of registers.
    pub number: u32,
    /// An address and how many bytes there, for `CODE_CHANGED`.
    pub start: u32,
    pub length: u32,
    /// For `SET_REGISTERS`: `length` bytes.
    pub data: [u8; 544],
}

impl Task {
    const NONE: Self = Self { wish: 0, number: 0, start: 0, length: 0, data: [0; 544] };

    /// The kernel has written to code of the program.
    pub const CODE_CHANGED: u32 = 1;
    /// One of the files in `/proc`, see proc_files.rs.
    pub const FILE: u32 = 2;
    /// A set of registers of this very thread, see `Linux::registers`.
    pub const GET_REGISTERS: u32 = 3;
    /// Other values for the first `length` bytes of such a set.
    pub const SET_REGISTERS: u32 = 4;
}

#[cfg(target_family = "wasm")]
mod imports {
    #[link(wasm_import_module = "linux_1")]
    unsafe extern "C" {
        pub fn call(number: u32, a0: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64) -> i64;
        pub fn attach(cpu: u32);
        pub fn check_in() -> i32;
        pub fn take_signal(to: u32) -> i32;
        pub fn take_request(to: u32) -> i32;
        pub fn answer(result: i32, data: u32, length: u32);
        pub fn fault(signal: i32, code: i32, address: i64);
        pub fn stop_at_call(what: i32, status: i32) -> i32;
        pub fn exec_info(to: u32, length: u32) -> i32;
        pub fn is_secure() -> i32;
        pub fn program_fd() -> i32;
        pub fn file_id(fd: i32, to: u32) -> i32;
        pub fn file_path(fd: i32, to: u32, size: u32) -> i32;
        pub fn start_thread(cpu: u32, tid_address: u32) -> i32;
        pub fn exit_thread(status: i32, release: u32);
        pub fn hold_others(is_held: i32) -> i32;
        pub fn fork(cpu: u32, ranges: u32, count: u32) -> i32;
        pub fn vfork() -> i32;
        pub fn poke(tid: i32);
        pub fn reserve_memory(bytes: u32) -> i32;
        pub fn shared_map(fd: i32, offset: i64, length: u32, flags: u32) -> i32;
        pub fn shared_unmap(address: u32, length: u32) -> i32;
    }

    pub mod host {
        #[link(wasm_import_module = "host")]
        unsafe extern "C" {
            pub fn log(text: u32, length: u32);
            pub fn enlarge(needed: u32, good: u32) -> i32;
            pub fn trace(number: u32, arguments: u32, result: i64);
            pub fn call(number: u32, a0: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64) -> i64;
        }
    }

    pub mod jit {
        #[link(wasm_import_module = "jit")]
        unsafe extern "C" {
            pub fn map(start: u32, length: u32, key: i64, file: u32, offset: i64, mode: i32);
        }
    }
}

/// On the PC there is no kernel. The tests there only use what does not need one.
#[cfg(not(target_family = "wasm"))]
#[allow(clippy::too_many_arguments, clippy::missing_safety_doc)]
mod imports {
    macro_rules! only_in_a_worker {
        ($($name:ident($($argument:ident: $type:ty),*) $(-> $result:ty)?;)*) => {
            $(pub unsafe fn $name($(_: $type),*) $(-> $result)? {
                panic!("there is no kernel here")
            })*
        };
    }
    only_in_a_worker! {
        call(number: u32, a0: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64) -> i64;
        attach(cpu: u32);
        check_in() -> i32;
        take_signal(to: u32) -> i32;
        take_request(to: u32) -> i32;
        answer(result: i32, data: u32, length: u32);
        fault(signal: i32, code: i32, address: i64);
        stop_at_call(what: i32, status: i32) -> i32;
        exec_info(to: u32, length: u32) -> i32;
        is_secure() -> i32;
        program_fd() -> i32;
        file_id(fd: i32, to: u32) -> i32;
        file_path(fd: i32, to: u32, size: u32) -> i32;
        start_thread(cpu: u32, tid_address: u32) -> i32;
        exit_thread(status: i32, release: u32);
        hold_others(is_held: i32) -> i32;
        fork(cpu: u32, ranges: u32, count: u32) -> i32;
        vfork() -> i32;
        poke(tid: i32);
        reserve_memory(bytes: u32) -> i32;
        shared_map(fd: i32, offset: i64, length: u32, flags: u32) -> i32;
        shared_unmap(address: u32, length: u32) -> i32;
    }
    pub mod host {
        only_in_a_worker! {
            log(text: u32, length: u32);
            enlarge(needed: u32, good: u32) -> i32;
            trace(number: u32, arguments: u32, result: i64);
            call(number: u32, a0: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64) -> i64;
        }
    }
    pub mod jit {
        only_in_a_worker! {
            map(start: u32, length: u32, key: i64, file: u32, offset: i64, mode: i32);
        }
    }
}

/// The address of one of our own structures.
pub fn address_of<T: ?Sized>(value: &T) -> u32 {
    (value as *const T).cast::<u8>() as usize as u32
}

/// Makes a Linux call. Returns what Linux returns: errors are negative.
#[inline]
pub fn call(number: u32, a: [u64; 6]) -> i64 {
    unsafe {
        imports::call(
            number,
            a[0] as i64,
            a[1] as i64,
            a[2] as i64,
            a[3] as i64,
            a[4] as i64,
            a[5] as i64,
        )
    }
}

/// A call that the emulator makes for itself, with fewer arguments. It goes to the same
/// function of the kernel, but `--strace` does not show it.
pub fn call_with(number: u32, arguments: &[u64]) -> Result<i64> {
    let mut a = [0; 6];
    for (to, &argument) in a.iter_mut().zip(arguments) {
        *to = argument as i64;
    }
    check(unsafe { imports::host::call(number, a[0], a[1], a[2], a[3], a[4], a[5]) })
}

/// Tells the kernel where the state of this thread is. The kernel fills in the flag
/// and the thread's number.
pub fn attach(cpu: u32) {
    unsafe { imports::attach(cpu) }
}

/// Only call this without any lock, because the kernel can hold the thread here.
pub fn check_in() -> bool {
    unsafe { imports::check_in() != 0 }
}

/// What a debugger wants from the thread.
pub struct Wanted {
    /// It only runs its next instruction, and says so with `fault`.
    pub steps: bool,
    /// It stops before and after each call, see `stop_at_call`.
    pub stops_at_calls: bool,
}

/// Only call this without any lock, because the kernel can hold the thread here.
pub fn take_signal() -> (Option<Delivery>, Wanted) {
    const IS_FOUND: i32 = 1;
    const STEPS: i32 = 2;
    const STOPS_AT_CALLS: i32 = 4;
    let mut delivery = Delivery::default();
    let to = (&raw mut delivery).cast::<u8>() as usize as u32;
    let news = unsafe { imports::take_signal(to) };
    let wanted = Wanted { steps: news & STEPS != 0, stops_at_calls: news & STOPS_AT_CALLS != 0 };
    ((news & IS_FOUND != 0).then_some(delivery), wanted)
}

/// What `take_signal` was about, if it still counts.
pub fn take_request() -> Option<Task> {
    let mut task = Task::NONE;
    (unsafe { imports::take_request((&raw mut task).cast::<u8>() as usize as u32) } != 0)
        .then_some(task)
}

/// The end of a request. If a call of the program was interrupted, it is not made again.
pub fn answer_without_call() {
    unsafe { imports::answer(1, 0, 0) }
}

/// The end of a request, with what the other process gets.
pub fn answer(result: Result<&[u8]>) {
    match result {
        Ok(data) => unsafe { imports::answer(0, address_of(data), data.len() as u32) },
        Err(Error(error)) => unsafe { imports::answer(-error, 0, 0) },
    }
}

/// What a debugger may want to stop the thread for.
pub enum Doing {
    /// It is going to make a call. If that was interrupted, it does not count again.
    Call,
    CallIsOver,
    /// It is going to end, with this status.
    Exit(i32),
}

/// Returns whether the thread has to stop, with `take_signal`.
pub fn announce(doing: Doing) -> bool {
    let (what, status) = match doing {
        Doing::Call => (0, 0),
        Doing::CallIsOver => (1, 0),
        Doing::Exit(status) => (2, status),
    };
    unsafe { imports::stop_at_call(what, status) != 0 }
}

pub fn fault(signal: i32, code: i32, address: u64) {
    unsafe { imports::fault(signal, code, address as i64) }
}

/// Copies the arguments, the environment and the file name of the new program, if
/// there is enough room. Returns how much room they need.
pub fn exec_info(to: &mut [u8]) -> usize {
    unsafe { imports::exec_info(to.as_mut_ptr() as usize as u32, to.len() as u32) as usize }
}

/// Does the program have other rights than its caller?
pub fn is_secure() -> bool {
    unsafe { imports::is_secure() != 0 }
}

pub fn program_file() -> Result<i32> {
    check(unsafe { imports::program_fd() } as i64).map(|fd| fd as i32)
}

/// What a file has in it, and which one it is.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub struct FileId {
    /// Files with the same numbers have the same contents.
    pub contents: [u64; 4],
    /// Both as `stat` shows them.
    pub device: u64,
    pub node: u64,
}

impl FileId {
    /// Is this the same file, perhaps with other contents by now? When a container changes a file
    /// of its image, it gets a copy, and mappings stay with the old one.
    pub fn is_same_file(&self, other: &FileId) -> bool {
        let file = |id: &FileId| (id.device, id.node, id.contents[0] >> 63);
        file(self) == file(other)
    }
}

/// Fails for anything that cannot be mapped. `None` means `/dev/zero`.
pub fn file_id(fd: i32) -> Result<Option<FileId>> {
    let mut id = FileId::default();
    let to = &raw mut id as usize as u32;
    let is_zero = check(unsafe { imports::file_id(fd, to) } as i64)? == 1;
    Ok((!is_zero).then_some(id))
}

/// Writes the path of an open file, or as much of it as there is room for. Returns the length.
pub fn file_path(fd: i32, to: &mut [u8]) -> Result<usize> {
    let length =
        unsafe { imports::file_path(fd, to.as_mut_ptr() as usize as u32, to.len() as u32) };
    check(length as i64).map(|length| length as usize)
}

/// Starts a worker for a thread. Its number is at `tid_address` before it runs.
pub fn start_thread(cpu: u32, tid_address: u32) -> Result<i32> {
    check(unsafe { imports::start_thread(cpu, tid_address) } as i64).map(|tid| tid as i32)
}

/// Does not return. The kernel sets the number at `release` to 0 when the worker has
/// left the emulator's stack.
pub fn exit_thread(status: i32, release: u32) -> ! {
    unsafe { imports::exit_thread(status, release) };
    stop()
}

/// Lets all other threads in this memory rest, each at a check-in or in a place where it does not
/// use the memory. Only for a thread that has no locks: another one can need them to get there.
pub fn hold_others() -> Result<()> {
    check(unsafe { imports::hold_others(1) } as i64).map(|_| ())
}

/// The end of what `hold_others` has begun.
pub fn let_others_go() {
    unsafe { imports::hold_others(0) };
}

/// Makes the memory of the process at least as large as `needed`, or better `good`, in units of 64 KB. The
/// host waits a while if there is no room. Returns false if there still is none.
pub fn enlarge(needed: u32, good: u32) -> bool {
    unsafe { imports::host::enlarge(needed, good) != 0 }
}

/// Copies the process. The ranges are pairs of a start and a length.
pub fn fork(cpu: u32, ranges: &[[u32; 2]]) -> Result<i32> {
    check(unsafe { imports::fork(cpu, address_of(ranges), ranges.len() as u32) } as i64)
        .map(|pid| pid as i32)
}

pub fn vfork() -> Result<()> {
    check(unsafe { imports::vfork() } as i64).map(|_| ())
}

/// Sets the check-in flag of another thread of this process.
pub fn poke(tid: i32) {
    unsafe { imports::poke(tid) }
}

/// Checks the container's limit before making more private memory writable.
pub fn reserve_memory(bytes: u32) -> Result<()> {
    check(unsafe { imports::reserve_memory(bytes) } as i64).map(|_| ())
}

/// Maps shared memory into the window, and returns its address there.
/// If a copy of the file is enough, this is an error, unless `has_no_room` says that there is none.
pub fn shared_map(
    file: Option<i32>,
    offset: u64,
    length: u32,
    protection: u8,
    has_no_room: bool,
) -> Result<u32> {
    const NO_ROOM_FOR_COPY: u32 = 8;
    let fd = file.unwrap_or(-1);
    let flags = protection as u32 | if has_no_room { NO_ROOM_FOR_COPY } else { 0 };
    let result = unsafe { imports::shared_map(fd, offset as i64, length, flags) };
    check(result as i64).map(|address| address as u32)
}

pub fn shared_unmap(address: u32, length: u32) -> Result<()> {
    check(unsafe { imports::shared_unmap(address, length) } as i64).map(|_| ())
}

/// Ends all threads of the process.
pub fn exit_process(status: i32) -> ! {
    call(number::EXIT_GROUP, [status as u64, 0, 0, 0, 0, 0]);
    stop()
}

/// Shows a line to the developer.
pub fn log(text: &[u8]) {
    unsafe { imports::host::log(address_of(text), text.len() as u32) }
}

/// Tells `--strace` about a call that the kernel does not see.
pub fn trace(number: u32, arguments: &[u64; 6], result: i64) {
    unsafe { imports::host::trace(number, address_of(arguments), result) }
}

/// Says what code is in a range from now on. The key is 0 if nobody else can have the
/// same code. See docs/machine.md.
pub fn map_code(code: &MappedCode) {
    let MappedCode { range, key, file, offset, mode } = code;
    let length = range.end - range.start;
    let file = file.map_or(0, address_of);
    let (key, offset, mode) = (*key as i64, *offset as i64, *mode as i32);
    unsafe { imports::jit::map(range.start, length, key, file, offset, mode) }
}

/// Ends this thread's use of the worker, as all programs here end: by a trap.
pub fn stop() -> ! {
    #[cfg(target_family = "wasm")]
    core::arch::wasm32::unreachable();
    #[cfg(not(target_family = "wasm"))]
    panic!("the program has ended")
}
