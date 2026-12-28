//! The module that a program worker runs. See docs/machine.md.
//!
//! Every function here that JavaScript calls first changes to the emulator's stack of the
//! right thread. Until then, it must not use any stack: the one that this instance used
//! last may belong to another thread or another program by now.
#![no_std]
#![cfg(target_family = "wasm")]
#![feature(asm_experimental_arch)]

extern crate alloc;

mod engine;
mod instance;

use arm64::Arm64;
use core::fmt::Write;
use engine::Engines;
use guest::Architecture;
use instance::{current_cpu, set_current_cpu, use_stack};
use linux::kernel::{self, Error};
use linux::loader::{self, ProgramFile};
use linux::threads::{self, Thread};
use linux::{layout, lock, memory, process, run};
use x64::X64;

#[global_allocator]
static ALLOCATOR: process::Allocator = process::Allocator;

/// A new program starts in an empty memory.
#[unsafe(export_name = "start")]
pub extern "C" fn start() {
    set_current_cpu(0);
    lock::begin();
    use_stack(layout::first_thread());
    start_program()
}

/// A new thread starts, or one that was held goes on.
#[unsafe(export_name = "resume")]
pub extern "C" fn resume(cpu: u32) {
    set_current_cpu(cpu);
    lock::begin();
    use_stack(threads::thread_of(cpu));
    resume_thread(cpu)
}

/// This is the child of a `fork`, and the memory is a copy.
#[unsafe(export_name = "forked")]
pub extern "C" fn forked(cpu: u32) {
    set_current_cpu(cpu);
    lock::begin();
    use_stack(threads::thread_of(cpu));
    resume_fork(cpu)
}

/// wasm code trapped outside of the kernel. Returns the CPU state to go on with, or 0 if the emulator itself broke, and
/// this process cannot go on.
#[unsafe(export_name = "trapped")]
pub extern "C" fn trapped(signal: i32) -> u32 {
    use_stack(threads::thread_of(current_cpu()));
    report_trap(signal)
}

/// Writes down which parts of the memory are in use. Returns how many there are, which is
/// never more than `limit`.
///
/// This is the only function that keeps the stack as it is. If the instance has not run any
/// thread yet, that is the one of the linker, at the end of the first 64 KB. The list is
/// usually at their beginning, so it cannot be as long as somebody may think.
#[unsafe(export_name = "ranges")]
pub extern "C" fn ranges(to: u32, limit: u32) -> u32 {
    const MOST: u32 = 4096;
    let to = to as usize as *mut [u32; 2];
    let mut count = 0;
    memory::each_used_part(limit.min(MOST), |part| {
        unsafe { to.add(count as usize).write([part.start, part.end - part.start]) };
        count += 1;
    });
    count
}

/// Writes down which parts of the memory are still as in a file of an image, see `memory::FilePart`. Returns how many
/// there are, which is never more than `limit`. As for `ranges`, nothing else may use the first 64 KB.
#[unsafe(export_name = "file_parts")]
pub extern "C" fn file_parts(to: u32, limit: u32) -> u32 {
    let to = to as usize as *mut memory::FilePart;
    let mut count = 0;
    memory::each_file_part(|part| {
        if count < limit {
            unsafe { to.add(count as usize).write(part) };
            count += 1;
        }
    });
    count
}

/// Where the bytes are that say what the program may do with each page. The kernel looks at them, and
/// translated code does too.
#[unsafe(export_name = "pages")]
pub extern "C" fn pages() -> u32 {
    guest::pages()
}

/// The address of some numbers about the thread that has just ended: `translate::Stats`, which
/// is what its engine begins with. 0 if a program could not be started.
#[unsafe(export_name = "counters")]
pub extern "C" fn counters() -> u32 {
    let cpu = current_cpu();
    if cpu == 0 {
        return 0;
    }
    let thread = threads::thread_of(cpu) as usize as *const threads::Common;
    unsafe { (*thread).engine }
}

#[inline(never)]
fn start_program() -> ! {
    instance::load_data();
    memory::set_up(instance::data_end());
    arm64::set_clock(nanoseconds);
    x64::set_clock(nanoseconds);
    let result = open_program().and_then(|program| match program.machine {
        Arm64::MACHINE => start_with::<Arm64>(program),
        X64::MACHINE => start_with::<X64>(program),
        _ => Err(Error(linux::kernel::errno::ENOEXEC)),
    });
    let Err(error) = result else { kernel::stop() };
    log(format_args!("Cannot load the program: Linux error {}", error.0));
    kernel::exit_process(127)
}

fn open_program() -> Result<ProgramFile, Error> {
    ProgramFile::open(kernel::program_file()?)
}

fn start_with<A: Engines>(program: ProgramFile) -> Result<(), Error> {
    process::set_machine(A::MACHINE);
    // The address of this function is in the memory of the process, and is the same in every
    // worker. So this is only necessary once for each program.
    guest::code::set_finder(memory::find_code);
    let cpu = loader::load::<A>(program)?;
    let thread = threads::first_thread::<A>(cpu);
    thread.arrive();
    go_on(thread)
}

#[inline(never)]
fn resume_thread(cpu: u32) -> ! {
    match process::machine() {
        Arm64::MACHINE => resume_with::<Arm64>(cpu, Thread::arrive),
        X64::MACHINE => resume_with::<X64>(cpu, Thread::arrive),
        machine => panic!("no CPU for machine {machine}"),
    }
}

#[inline(never)]
fn resume_fork(cpu: u32) -> ! {
    match process::machine() {
        Arm64::MACHINE => resume_with::<Arm64>(cpu, Thread::after_fork),
        X64::MACHINE => resume_with::<X64>(cpu, Thread::after_fork),
        machine => panic!("no CPU for machine {machine}"),
    }
}

fn resume_with<A: Engines>(cpu: u32, begin: fn(&mut Thread<A>)) -> ! {
    let thread = unsafe { Thread::<A>::from_cpu(cpu) };
    begin(thread);
    go_on(thread)
}

fn go_on<A: Engines>(thread: &mut Thread<A>) -> ! {
    set_current_cpu(thread.cpu_address());
    thread.enter_worker();
    let mut engine = A::engine(&mut thread.common);
    run::run(thread, &mut engine)
}

#[inline(never)]
fn report_trap(signal: i32) -> u32 {
    if lock::is_held() {
        return 0;
    }
    let cpu = current_cpu();
    match process::machine() {
        Arm64::MACHINE => run::trapped(unsafe { Thread::<Arm64>::from_cpu(cpu) }, signal),
        X64::MACHINE => run::trapped(unsafe { Thread::<X64>::from_cpu(cpu) }, signal),
        _ => return 0,
    }
    cpu
}

/// The time for programs that ask the CPU instead of Linux: the same as `CLOCK_MONOTONIC`.
fn nanoseconds() -> u64 {
    const CLOCK_MONOTONIC: u64 = 1;
    let mut time = [0u64; 2];
    let to = kernel::address_of(&mut time) as u64;
    match kernel::call_with(kernel::number::CLOCK_GETTIME, &[CLOCK_MONOTONIC, to]) {
        Ok(_) => time[0] * 1_000_000_000 + time[1],
        Err(_) => 0,
    }
}

/// Shows a line to the developer. Longer ones are cut off.
fn log(message: core::fmt::Arguments) {
    struct Line([u8; 400], usize);
    impl Write for Line {
        fn write_str(&mut self, text: &str) -> core::fmt::Result {
            let count = text.len().min(self.0.len() - self.1);
            self.0[self.1..self.1 + count].copy_from_slice(&text.as_bytes()[..count]);
            self.1 += count;
            Ok(())
        }
    }
    let mut line = Line([0; 400], 0);
    let _ = write!(line, "emulator: {message}");
    kernel::log(&line.0[..line.1]);
}

#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    log(format_args!("{info}"));
    core::arch::wasm32::unreachable()
}
