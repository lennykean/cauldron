//! What happens to processes, for the live view: they begin, get a program, and end.
//!
//! A process can be over before anybody has looked at the table. So everything is noted at
//! the moment when it happens, but only while the host watches. It collects the notes a few
//! times per second.

use super::*;
use crate::clock;
use alloc::vec::Vec;
use core::slice::from_raw_parts;
use core::sync::atomic::AtomicBool;

/// The rest of a longer command is cut off.
const MAX_COMMAND: usize = 256;

/// How many bytes of notes to keep for the host. This is enough for some 10,000 events.
const MAX_NOTES: usize = 1 << 20;

#[derive(Clone, Copy)]
#[repr(u32)]
enum What {
    Fork = 1,
    Exec,
    Exit,
}

/// Its command follows, for `Exec`. The next event begins at a multiple of 8 after that.
#[repr(C)]
struct Event {
    /// Nanoseconds since 1970.
    time: Time,
    container: u32,
    pid: i32,
    what: What,
    /// The parent for `Fork`, or 0 if the host has started it. The status for `Exit`.
    value: i32,
    command_len: u32,
    reserved: u32,
    name: [u8; 16],
}

/// The host counts on this size.
const _: () = assert!(size_of::<Event>() == 48);

struct Notes {
    bytes: Vec<u8>,
    count: u32,
    /// How many were thrown away because the host did not come.
    missed: u32,
}

/// Only locked while the process table is, or by the host.
static NOTES: Lock<Notes> = Lock::new(Notes::NONE);
static IS_WATCHED: AtomicBool = AtomicBool::new(false);

impl Notes {
    const NONE: Self = Self { bytes: Vec::new(), count: 0, missed: 0 };

    fn add(&mut self, event: &Event, command: &[u8]) {
        let size = size_of::<Event>() + command.len().next_multiple_of(8);
        if self.bytes.len() + size > MAX_NOTES {
            // The latest ones are worth more than the oldest.
            self.missed += self.count;
            self.count = 0;
            self.bytes.clear();
        }
        if self.bytes.try_reserve(size).is_err() {
            self.missed += 1;
            return;
        }
        let end = self.bytes.len() + size;
        // It has no bytes between its fields.
        let event = unsafe { from_raw_parts((&raw const *event).cast(), size_of::<Event>()) };
        self.bytes.extend_from_slice(event);
        self.bytes.extend_from_slice(command);
        self.bytes.resize(end, 0);
        self.count += 1;
    }
}

/// From now on, everything is noted, or nothing any more.
pub fn watch(is_on: bool) {
    IS_WATCHED.store(is_on, SeqCst);
    // One can still have come in after the last time that somebody stopped to watch.
    drop(NOTES.replace(Notes::NONE));
}

fn note(process: &Process, time: Time, what: What, value: i32, name: [u8; 16], command: &[u8]) {
    let (container, pid) = (process.container.get(), process.pid.get());
    let command_len = command.len() as u32;
    NOTES.lock().add(&Event { time, container, pid, what, value, command_len, reserved: 0, name }, command);
}

// The next three are called with the table locked, so the notes are in the right order.

pub(super) fn note_fork(process: &Process) {
    if IS_WATCHED.load(SeqCst) {
        note(process, process.created.get(), What::Fork, process.parent_pid(), [0; 16], &[]);
    }
}

/// `settings` are those of the thread that runs the new program.
pub(super) fn note_exec(process: &Process, settings: &ThreadSettings) {
    if IS_WATCHED.load(SeqCst) {
        let args = process.args.lock();
        let command = &args.args()[..args.args().len().min(MAX_COMMAND)];
        note(process, clock::date(), What::Exec, 0, settings.name, command);
    }
}

pub(super) fn note_exit(process: &Process) {
    if IS_WATCHED.load(SeqCst) {
        note(process, clock::date(), What::Exit, process.status.get(), [0; 16], &[]);
    }
}

/// What the host gets. See docs/machine.md.
#[repr(C)]
pub struct Batch {
    /// When this was true, in nanoseconds since 1970.
    time: Time,
    address: *const u8,
    size: usize,
    missed: u32,
    reserved: u32,
}

impl Batch {
    /// Everything since the last call. The host can read it until the next one. With the
    /// table locked.
    pub(super) fn take(&mut self) {
        static TAKEN: Lock<Vec<u8>> = Lock::new(Vec::new());
        let Notes { bytes, missed, .. } = NOTES.replace(Notes::NONE);
        *self = Self { time: clock::date(), address: bytes.as_ptr(), size: bytes.len(), missed, reserved: 0 };
        drop(TAKEN.replace(bytes));
    }
}
