//! What belongs to one instance of the module, and is not in the process's memory: its
//! stack pointer, and which thread it runs. All threads of a process share the memory,
//! but each one has an instance of its own.

use core::arch::{asm, global_asm};

global_asm!(".globaltype current_cpu, i32", "current_cpu:", ".globaltype __stack_pointer, i32");

/// Goes on with an empty stack that ends at this address.
///
/// The caller must not use a stack before or after this. What needs one is in a function
/// that is not inlined.
#[inline(always)]
pub fn use_stack(end: u32) {
    unsafe { asm!("local.get {}", "global.set __stack_pointer", in(local) end, options(nostack)) };
}

/// The CPU state of the thread that this instance runs.
#[inline(always)]
pub fn current_cpu() -> u32 {
    let cpu: u32;
    unsafe {
        asm!("global.get current_cpu", "local.set {}", out(local) cpu, options(nomem, nostack))
    };
    cpu
}

pub fn set_current_cpu(cpu: u32) {
    unsafe {
        asm!("local.get {}", "global.set current_cpu", in(local) cpu, options(nomem, nostack))
    };
}

#[link(wasm_import_module = "shared-memory")]
unsafe extern "C" {
    #[link_name = "load_data"]
    fn load_data_again();
    #[link_name = "data_end"]
    fn end_of_data() -> u32;
}

/// Writes the static data as it is in the module. This instance or another one may have run
/// a program before, and then the memory was cleared.
pub fn load_data() {
    unsafe { load_data_again() };
}

/// Where the static data ends.
pub fn data_end() -> u32 {
    unsafe { end_of_data() }
}
