//! What other processes want from this one, for example a debugger.
//!
//! The kernel reads and writes the memory for them by itself. But only the emulator knows what
//! is mapped where and which code is translated. The other side of this is in
//! kernel/babayaga/src/process/requests.rs.

use crate::architecture::{Linux, Place};
use crate::kernel::errno::EINVAL;
use crate::kernel::{self, Error, Task};
use crate::threads::{self, Thread};
use crate::{memory, proc_files};

/// Does what somebody wants, if they still do. The thread is where a pause could hold it: it has
/// no locks, and everything about it is in memory.
pub fn carry_out<A: Linux>(thread: &mut Thread<A>) {
    let Some(task) = kernel::take_request() else { return };
    match task.wish {
        Task::CODE_CHANGED => {
            memory::code_was_written(task.start..task.start + task.length);
            // The others must not go on with the old code after this.
            threads::synchronize(thread);
            kernel::answer(Ok(&[]));
        }
        Task::FILE => match proc_files::contents(task.number) {
            Some(bytes) => kernel::answer(Ok(&bytes)),
            None => kernel::answer(Err(Error(EINVAL))),
        },
        Task::GET_REGISTERS => match A::registers(&thread.cpu, task.number, thread.place()) {
            Some(bytes) => kernel::answer(Ok(&bytes)),
            None => kernel::answer(Err(Error(EINVAL))),
        },
        Task::SET_REGISTERS => {
            let was_in_call = thread.common.was_interrupted;
            match set_registers(thread, &task) {
                None => kernel::answer(Err(Error(EINVAL))),
                Some(()) if was_in_call && !thread.common.was_interrupted => {
                    kernel::answer_without_call();
                }
                Some(()) => kernel::answer(Ok(&[])),
            }
        }
        _ => kernel::answer(Err(Error(EINVAL))),
    }
}

/// The debugger can leave out the last registers of a set.
fn set_registers<A: Linux>(thread: &mut Thread<A>, task: &Task) -> Option<()> {
    let place = thread.place();
    let mut bytes = A::registers(&thread.cpu, task.number, place)?;
    let length = task.length as usize;
    bytes.get_mut(..length)?.copy_from_slice(task.data.get(..length)?);
    let is_made_again = A::set_registers(&mut thread.cpu, task.number, &bytes, place);
    if place != Place::BeforeCall {
        thread.common.was_interrupted = is_made_again;
    }
    Some(())
}
