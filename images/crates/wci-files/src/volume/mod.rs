//! Volumes: files that several containers use at the same time.
//!
//! One worker owns the files. The containers send it requests through memory that all of them share.
//! It is divided into slots. A thread takes a free slot, writes its request into it, rings the bell,
//! and sleeps until the answer is there. The worker sleeps on the bell.
//!
//! The worker never has to return to the browser's event loop, not even when another container
//! starts to use the volume. That container only needs the same memory.

mod client;
mod server;
#[cfg(feature = "std")]
mod threads;

pub use client::{Incoming, VolumeClient};
pub use server::{VolumeServer, deliver};
#[cfg(feature = "std")]
pub use threads::ThreadMemory;

use wci_file_system::{Error, Input, Output, Result};

/// The memory that a volume's worker shares with its containers, provided by the host. In a browser,
/// this is a `SharedArrayBuffer`. All of it has to be zeros at first.
///
/// Words have 4 bytes, and are counted from the start of the memory. Everything about them is atomic.
pub trait SharedMemory {
    fn load(&self, word: u32) -> u32;
    fn store(&self, word: u32, value: u32);
    /// Adds a number. Returns what was there before.
    fn add(&self, word: u32, number: u32) -> u32;
    /// Sets some bits.
    fn set_bits(&self, word: u32, bits: u32);
    /// Replaces a word. Returns what was there before.
    fn swap(&self, word: u32, value: u32) -> u32;
    /// Replaces a word if it has the expected value. Returns whether that was the case.
    fn replace(&self, word: u32, expected: u32, value: u32) -> bool;
    /// Sleeps while a word has this value, but not longer than this.
    fn sleep(&self, word: u32, value: u32, milliseconds: Option<u32>);
    /// Wakes everybody who sleeps on a word.
    fn wake(&self, word: u32);
    /// Copies bytes out of the shared memory, and into it.
    fn read(&self, address: u32, to: &mut [u8]);
    fn write(&self, address: u32, from: &[u8]);
    /// Any clock that only goes forward.
    fn milliseconds(&self) -> u64;

    /// Copies bytes to wherever they belong. A host that can do this directly should.
    fn copy_out(&self, mut address: u32, to: &mut dyn Output, mut len: usize) -> Result<()> {
        let mut buffer = [0; 4096];
        while len > 0 {
            let part = &mut buffer[..len.min(4096)];
            self.read(address, part);
            to.write(part)?;
            address += part.len() as u32;
            len -= part.len();
        }
        Ok(())
    }

    /// The same in the other direction.
    fn copy_in(&self, mut address: u32, from: &mut dyn Input, mut len: usize) -> Result<()> {
        let mut buffer = [0; 4096];
        while len > 0 {
            let part = &mut buffer[..len.min(4096)];
            from.read(part)?;
            self.write(address, part);
            address += part.len() as u32;
            len -= part.len();
        }
        Ok(())
    }
}

// --- How the memory is divided --------------------------------------------------------

/// How many requests there can be at the same time. A page has at most about 120 processes.
const SLOTS: u32 = 64;
/// How many containers can use a volume at the same time.
const CLIENTS: u32 = 32;
/// Data in one request. Larger reads and writes take several.
const DATA: u32 = 64 * 1024;
/// Events that a container has not looked at yet.
const EVENTS: u32 = 64;

/// Goes up with every request. The worker sleeps on this word.
const BELL: u32 = 0;
/// Goes up when a slot becomes free, if somebody waits for that.
const FREED: u32 = 1;
/// How many threads wait for a free slot.
const WAITING: u32 = 2;
/// Whether the worker can still answer. See the constants below.
const WORKER: u32 = 3;
/// One bit for each slot with a new request.
const NEW: u32 = 4;
/// One word for each container: whether this number is taken.
const CLIENT_TABLE: u32 = 16;
/// The rings of events, one for each container.
const RINGS: u32 = CLIENT_TABLE + CLIENTS;

const STOPPED: u32 = 1;

/// A ring begins with these words. After them come the events.
const RING_WRITTEN: u32 = 0;
const RING_READ: u32 = 1;
const RING_LOST: u32 = 2;
const RING_HEADER: u32 = 4;
/// What happened, to which watch, the cookie, whether it is a directory, and the length of the name.
const EVENT_HEADER: u32 = 5;
const EVENT: u32 = EVENT_HEADER + 64;
const RING: u32 = RING_HEADER + EVENTS * EVENT;

/// Where the slots begin, in bytes.
const FIRST_SLOT: u32 = ((RINGS + CLIENTS * RING) * 4).next_multiple_of(4096);

/// A slot begins with these words. After them come numbers of 64 bits, and then the data.
///
/// The state is one of the constants below, plus the container's number times 256. Both are in one
/// word, so that a slot never belongs to nobody, even if a container is killed at any moment.
const SLOT_STATE: u32 = 0;
const SLOT_OPERATION: u32 = 1;
/// 0, or an error number.
const SLOT_ERROR: u32 = 3;
const SLOT_NUMBERS: u32 = 4;
const NUMBERS: usize = 10;
const SLOT_HEADER: u32 = 128;
const SLOT: u32 = (SLOT_HEADER + DATA).next_multiple_of(4096);

const FREE: u32 = 0;
/// A container's thread is writing its request.
const TAKEN: u32 = 1;
const SENT: u32 = 2;
const ANSWERED: u32 = 3;

fn state(state: u32, client: u32) -> u32 {
    state | client << 8
}

/// Tells all containers that nobody answers any more. The host has to call this if the worker was
/// killed. Otherwise they would wait forever.
pub fn worker_has_stopped(memory: &impl SharedMemory) {
    memory.store(WORKER, STOPPED);
    (0..SLOTS).for_each(|index| memory.wake(slot(index) + SLOT_STATE));
}

/// How much memory a volume needs, in bytes.
pub const MEMORY: u32 = FIRST_SLOT + SLOTS * SLOT;

/// The first word of a slot.
fn slot(index: u32) -> u32 {
    (FIRST_SLOT + index * SLOT) / 4
}

/// The address of a slot's data.
fn data(index: u32) -> u32 {
    FIRST_SLOT + index * SLOT + SLOT_HEADER
}

/// The first word of a container's ring.
fn ring(client: u32) -> u32 {
    RINGS + client * RING
}

/// What a request is about. The numbers are explained where the client sends them.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
enum Operation {
    Lookup = 1,
    Attributes,
    Read,
    List,
    ReadLink,
    Release,
    SetAttributes,
    Write,
    Create,
    Link,
    Remove,
    Rename,
    Sync,
    Watch,
    StopWatching,
    Disconnect,
    Stop,
    Retain,
}

impl Operation {
    const ALL: [Operation; 18] = [
        Operation::Lookup,
        Operation::Attributes,
        Operation::Read,
        Operation::List,
        Operation::ReadLink,
        Operation::Release,
        Operation::SetAttributes,
        Operation::Write,
        Operation::Create,
        Operation::Link,
        Operation::Remove,
        Operation::Rename,
        Operation::Sync,
        Operation::Watch,
        Operation::StopWatching,
        Operation::Disconnect,
        Operation::Stop,
        Operation::Retain,
    ];

    fn of(number: u32) -> Option<Operation> {
        Self::ALL.get(number.wrapping_sub(1) as usize).copied()
    }
}

type Numbers = [u64; NUMBERS];

/// Reads the numbers of a slot, or writes them.
fn numbers(memory: &impl SharedMemory, slot: u32) -> Numbers {
    let mut bytes = [0; NUMBERS * 8];
    memory.read((slot + SLOT_NUMBERS) * 4, &mut bytes);
    core::array::from_fn(|index| u64::from_le_bytes(bytes[index * 8..][..8].try_into().unwrap()))
}

fn set_numbers(memory: &impl SharedMemory, slot: u32, numbers: &[u64]) {
    let mut bytes = [0; NUMBERS * 8];
    for (index, number) in numbers.iter().enumerate() {
        bytes[index * 8..][..8].copy_from_slice(&number.to_le_bytes());
    }
    memory.write((slot + SLOT_NUMBERS) * 4, &bytes[..numbers.len() * 8]);
}

/// A position that means "at the end of the file".
const END: u64 = u64::MAX;

/// The number of a watch, as the files know it: which container, and its own number.
const WATCH_BITS: u32 = 24;

fn check_watch(watch: u32) -> Result<()> {
    if watch >> WATCH_BITS == 0 { Ok(()) } else { Err(Error::INVALID) }
}
