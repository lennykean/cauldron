//! Containers: groups of programs that only see each other.
//!
//! All containers of a machine share this kernel. A process belongs to one of
//! them for good, and everything that looks for other processes, files, names or
//! addresses starts from there: `thread.process().container()`.
//!
//! A module that keeps something for each container adds a field here. Its type
//! needs a `NEW` constant for an empty one, and `clear` has to empty it again,
//! because the next container gets the same slot.

use crate::abi::{EAGAIN, EBUSY, EINVAL, ENAMETOOLONG};
use crate::gossamer::stack::{self, Stack};
use crate::mounts::Mounts;
use crate::queues::Queues;
use crate::shared_memory::SharedMemory;
use crate::sync::{Field, Lock};
use crate::sys::groups::Limits;
use crate::system_v::{messages::Messages, semaphores::Semaphores};
use crate::terminal::Terminals;
use crate::{Error, Result, host, process};
use alloc::vec::Vec;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

pub const MAX_CONTAINERS: usize = 64;

/// The longest host name, as on Linux.
pub const MAX_NAME: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum State {
    Free,
    /// The host sets it up. No program has run yet.
    Created,
    /// Process 1 exists.
    Running,
    /// Process 1 ends. The others are killed, and nothing can start.
    Ending,
    /// All processes are gone.
    Ended,
}

/// A host name or domain name.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Name {
    text: [u8; MAX_NAME],
    len: usize,
}

impl Name {
    pub const EMPTY: Self = Self { text: [0; MAX_NAME], len: 0 };

    pub fn new(text: &[u8]) -> Result<Self> {
        let mut name = Self::EMPTY;
        name.text.get_mut(..text.len()).ok_or(Error(ENAMETOOLONG))?.copy_from_slice(text);
        name.len = text.len();
        Ok(name)
    }

    pub fn bytes(&self) -> &[u8] {
        &self.text[..self.len]
    }
}

#[repr(C)]
pub struct Names {
    pub host: Name,
    pub domain: Name,
}

#[repr(C)]
pub struct Container {
    // Only used with the process table locked.
    pub state: Field<State>,
    /// The number that was given to a process or thread last.
    pub last_pid: Field<i32>,
    /// Index + 1 of process 1, or 0.
    pub first: Field<u32>,
    /// How process 1 ended, as returned by `wait`.
    pub status: Field<i32>,
    /// The kernel does the work of process 1, for `docker run --init`: it cleans up after
    /// orphans. In Docker, this is a program, and the main program is its child. Here, process 1
    /// is still the main program, but it is like any other.
    pub has_init: Field<bool>,
    /// All threads rest, see attention.rs.
    pub is_paused: Field<bool>,
    /// How long all of its threads have run that have ended.
    pub earlier_run_time: Field<crate::file_system::Time>,

    /// Programs can change these with `sethostname`.
    pub names: Lock<Names>,
    /// When it was created, for the times of files that the kernel makes up.
    pub created: Field<crate::file_system::Time>,
    /// Its file systems. The first one is its `/`.
    pub mounts: Mounts,
    /// The number of its network. Changes only while none of its programs runs. See `stack`.
    pub stack: Field<u32>,
    pub terminals: Terminals,
    /// How many files its epoll sets have, all together. Nobody sets it back to 0: a set lives
    /// longer than its container if a program of another one has got it through a socket.
    pub epoll_entries: AtomicU32,
    /// What programs share with each other, see docs/machine.md and system_v.
    pub shared: SharedMemory,
    pub semaphores: Semaphores,
    pub messages: Messages,
    pub queues: Queues,
    /// What it may use.
    pub limits: Lock<Limits>,
    /// Ended parents that forked children, kept while descendants live so COW memory counts once.
    pub fork_ancestors: Lock<Vec<process::ForkAncestor>>,
}

pub static CONTAINERS: [Container; MAX_CONTAINERS] = [const { Container::NEW }; MAX_CONTAINERS];

/// The container with this number. They count from 1.
#[inline(always)]
pub fn at(number: u32) -> &'static Container {
    &CONTAINERS[(number - 1) as usize]
}

/// A container that exists, for numbers that come from the host.
pub fn find(number: u32) -> Result<&'static Container> {
    let container = CONTAINERS.get(number.wrapping_sub(1) as usize).ok_or(Error(EINVAL))?;
    if container.state.get() == State::Free { Err(Error(EINVAL)) } else { Ok(container) }
}

/// Those that exist.
pub fn all() -> impl Iterator<Item = &'static Container> {
    CONTAINERS.iter().filter(|container| container.state.get() != State::Free)
}

impl Container {
    #[allow(clippy::declare_interior_mutable_const)] // Only used for the static above.
    const NEW: Self = Self {
        state: Field::new(State::Free),
        last_pid: Field::new(0),
        first: Field::new(0),
        status: Field::new(0),
        has_init: Field::new(false),
        is_paused: Field::new(false),
        earlier_run_time: Field::new(0),
        names: Lock::new(Names { host: Name::EMPTY, domain: Name::EMPTY }),
        created: Field::new(0),
        mounts: Mounts::NEW,
        stack: Field::new(0),
        terminals: Terminals::NEW,
        epoll_entries: AtomicU32::new(0),
        shared: SharedMemory::NEW,
        semaphores: Semaphores::NEW,
        messages: Messages::NEW,
        queues: Queues::NEW,
        limits: Lock::new(Limits::NONE),
        fork_ancestors: Lock::new(Vec::new()),
    };

    pub fn number(&self) -> u32 {
        self.index() as u32 + 1
    }

    pub fn index(&self) -> usize {
        (self as *const Self as usize - CONTAINERS.as_ptr() as usize) / size_of::<Self>()
    }

    /// Its network. Other containers can have the same one.
    #[inline(always)]
    pub fn stack(&self) -> &'static Stack {
        stack::at(self.stack.get())
    }

    /// Creates one without files or processes. Only the host does this, and removes them.
    pub fn create() -> Result<&'static Container> {
        let container = CONTAINERS.iter().find(|container| container.is_free()).ok_or(Error(EAGAIN))?;
        let _table = process::lock();
        container.is_paused.set(false);
        container.created.set(host::now(crate::abi::CLOCK_REALTIME));
        container.stack.set(stack::create(container)?);
        container.begin_again();
        Ok(container)
    }

    /// Can this place belong to a new container? A program can pass its open files to one in
    /// another container. They still lead here when their own container is gone, so nobody else
    /// may be here as long as there are some.
    fn is_free(&self) -> bool {
        self.state.get() == State::Free
            && self.mounts.are_unused()
            && self.terminals.is_empty()
            && !stack::has_sockets_of(self)
            && self.epoll_entries.load(SeqCst) == 0
    }

    /// Prepares it for another process 1. With the process table locked.
    pub fn begin_again(&self) {
        self.shared.begin_again();
        self.semaphores.clear();
        self.messages.clear();
        self.last_pid.set(0);
        self.first.set(0);
        self.status.set(0);
        self.earlier_run_time.set(0);
        self.limits.lock().clear_events();
        let mut ancestors = self.fork_ancestors.lock();
        ancestors.clear();
        ancestors.shrink_to_fit();
        drop(ancestors);
        self.state.set(State::Created);
    }

    /// Gives back everything that it holds. Its processes must have ended, and the host must
    /// have closed its terminals.
    pub fn remove(&'static self) -> Result<()> {
        if process::any_in(self) {
            return Err(Error(EBUSY));
        }
        // Unix sockets hold on to their files.
        stack::remove(self);
        self.shared.clear();
        self.semaphores.clear();
        self.messages.clear();
        self.queues.clear();
        self.mounts.clear();
        crate::attention::go_on(Some(self));
        *self.names.lock() = Names { host: Name::EMPTY, domain: Name::EMPTY };
        *self.limits.lock() = Limits::NONE;
        let mut ancestors = self.fork_ancestors.lock();
        ancestors.clear();
        ancestors.shrink_to_fit();
        drop(ancestors);
        let _table = process::lock();
        self.state.set(State::Free);
        Ok(())
    }
}
