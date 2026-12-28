//! Where the results of `io_submit` are, Linux's old way to read and write files without
//! waiting for them. The calls themselves are in linux/aio.rs.
//!
//! Each context has a ring of results in the memory of the program, and the address of the
//! ring is the name of the context. Programs may take results from there themselves: libaio
//! looks whether there are any before it makes a call. So the ring has Linux's layout, and
//! the kernel does not trust what it finds in it.

use crate::abi::*;
use crate::file_system::Time;
use crate::program::Address;
use crate::sync::Lock;
use crate::thread::current;
use crate::watchers::Watchers;
use crate::{Error, Result};
use alloc::boxed::Box;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// The beginning of a ring, which the results follow. Linux calls it `struct aio_ring`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Header {
    number: u32,
    places: u32,
    /// The place of the next result to take.
    head: u32,
    /// The place for the next result. If both are the same, there is none.
    tail: u32,
    magic: u32,
    features: u32,
    missing_features: u32,
    len: u32,
}

const HEADER: u32 = size_of::<Header>() as u32;
const HEAD: u32 = 8;
const TAIL: u32 = 12;
const MAGIC: u32 = 0xa10a_10a1;

/// One result, `struct io_event`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Event {
    /// What the program has put in the request.
    pub data: u64,
    /// The address of the request.
    pub request: u64,
    pub result: i64,
    /// Always 0.
    pub second_result: i64,
}

const EVENT: u32 = size_of::<Event>() as u32;

/// How many requests all contexts together can be made for. As `/proc/sys/fs/aio-max-nr` says.
const MOST: u32 = 65_536;
/// More than this is not even a number that could work.
const TOO_MANY: u32 = 0x1000_0000 / EVENT / 2;

/// The sum for all contexts, for `/proc/sys/fs/aio-nr`.
static PROMISED: AtomicU32 = AtomicU32::new(0);

/// No two contexts have the same number.
static NEXT: AtomicU32 = AtomicU32::new(1);

pub fn promised() -> u32 {
    PROMISED.load(SeqCst)
}

#[derive(Clone, Copy)]
struct Context {
    number: u32,
    ring: Address,
    /// In bytes.
    len: u32,
    places: u32,
    tail: u32,
    /// How many requests the program wanted to make at once.
    promised: u32,
    /// Requests that have no result yet.
    running: u32,
}

impl Context {
    fn place(&self, index: u32) -> Address {
        self.ring.add(HEADER + index * EVENT)
    }

    fn after(&self, index: u32) -> u32 {
        (index + 1) % self.places
    }

    /// The program can have moved it.
    fn head(&self) -> Result<u32> {
        Ok(self.ring.add(HEAD).load()? % self.places)
    }
}

/// `None` if there are none, as in nearly all processes. Not a `Vec`: an empty one is not all
/// zeros, and then the whole table of processes would be a part of the module.
type List = Option<Box<[Context]>>;

/// The contexts of a process.
pub struct Contexts {
    all: Lock<List>,
    /// Threads that wait for results, no matter in which context.
    waiting: Watchers,
}

/// A place in a ring that is kept for the result of a request.
pub struct Reserved {
    ring: Address,
    number: u32,
}

impl Contexts {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self { all: Lock::new(None), waiting: Watchers::NEW };

    /// Makes a ring of a piece of memory that holds nothing but zeros.
    pub fn set_up(&self, requests: u32, ring: Address, len: u32) -> Result<()> {
        if requests == 0 || requests > TOO_MANY {
            return Err(Error(EINVAL));
        }
        // As on Linux, there can be more results than the program has asked for.
        let places = len.saturating_sub(HEADER) / EVENT;
        let mut all = self.all.lock();
        let promise = |sum: u32| sum.checked_add(requests).filter(|&sum| sum <= MOST);
        PROMISED.try_update(SeqCst, SeqCst, promise).map_err(|_| Error(EAGAIN))?;
        let number = NEXT.fetch_add(1, SeqCst);
        let context = Context { number, ring, len, places, tail: 0, promised: requests, running: 0 };
        let header = Header {
            number,
            places,
            head: 0,
            tail: 0,
            magic: MAGIC,
            features: 1,
            missing_features: 0,
            len: HEADER,
        };
        let result = if places <= requests { Err(Error(EINVAL)) } else { ring.write(&header) };
        result.and_then(|()| add(&mut all, context)).inspect_err(|_| {
            PROMISED.fetch_sub(requests, SeqCst);
        })
    }

    /// Forgets a context, also if it has results. Returns the length of its ring.
    pub fn destroy(&self, ring: Address) -> Result<u32> {
        let mut all = self.all.lock();
        let context = *find(&mut all, ring)?;
        let mut others = all.take().map_or_else(Vec::new, Vec::from);
        others.retain(|other| other.ring != ring);
        *all = (!others.is_empty()).then(|| others.into());
        PROMISED.fetch_sub(context.promised, SeqCst);
        drop(all);
        // Whoever waits for its results learns that there will be none.
        self.waiting.notify(POLLIN);
        Ok(context.len)
    }

    /// Forgets all of them, because the process gets another program or ends.
    pub fn end(&self) {
        let all = self.all.lock().take().unwrap_or_default();
        PROMISED.fetch_sub(all.iter().map(|context| context.promised).sum(), SeqCst);
    }

    pub fn exists(&self, ring: Address) -> bool {
        find(&mut self.all.lock(), ring).is_ok()
    }

    /// Keeps a place for one result. Fails if the program has to take some first.
    pub fn reserve(&self, ring: Address) -> Result<Reserved> {
        let mut all = self.all.lock();
        let context = find(&mut all, ring)?;
        let used = (context.tail + context.places - context.head()?) % context.places;
        if used + context.running + 1 >= context.places {
            return Err(Error(EAGAIN));
        }
        context.running += 1;
        Ok(Reserved { ring, number: context.number })
    }

    /// Puts the result in its place. Without one, the place is free again.
    pub fn finish(&self, reserved: Reserved, event: Option<Event>) {
        let mut all = self.all.lock();
        // Another thread may have destroyed it by now, and the ring is not there any more.
        let Ok(context) = find(&mut all, reserved.ring) else { return };
        if context.number != reserved.number {
            return;
        }
        context.running -= 1;
        let Some(event) = event else { return };
        // If the program has unmapped the ring, it gets nothing.
        let _ = context.place(context.tail).write(&event);
        let next = context.after(context.tail);
        // In one step, because the program may be looking.
        let _ = context.ring.add(TAIL).exchange(context.tail, next);
        context.tail = next;
        drop(all);
        self.waiting.notify(POLLIN);
    }

    /// Moves results to the program, if there are any. Returns how many.
    fn take(&self, ring: Address, to: Address, most: u32) -> Result<u32> {
        let mut all = self.all.lock();
        let context = find(&mut all, ring)?;
        let first = context.head()?;
        let mut head = first;
        let mut count = 0;
        while head != context.tail && count < most {
            let event: Event = context.place(head).read()?;
            match to.add(count * EVENT).write(&event) {
                Err(error) if count == 0 => return Err(error),
                Err(_) => break,
                Ok(()) => {}
            }
            head = context.after(head);
            count += 1;
        }
        if count > 0 {
            context.ring.add(HEAD).write(&head)?;
        }
        Ok(count)
    }

    /// Takes results until there are at least `least`, or until a moment on the monotonic clock.
    /// After an interruption, `Thread::progress` says how many there are.
    pub fn wait(
        &self,
        ring: Address,
        least: u32,
        most: u32,
        to: Address,
        until: Option<Time>,
    ) -> Result<u32> {
        let progress = &current().progress;
        let mut done = progress.replace(0);
        let result = self.waiting.wait(POLLIN, until, || {
            match self.take(ring, to.add(done * EVENT), most - done) {
                Ok(count) => done += count,
                Err(error) if done == 0 => return Err(error),
                Err(_) => return Ok(Some(())),
            }
            Ok((done >= least).then_some(()))
        });
        if result == Err(Error(EINTR)) {
            progress.set(done);
        }
        result.map(|_| done)
    }
}

fn find(all: &mut List, ring: Address) -> Result<&mut Context> {
    let all = all.as_deref_mut().unwrap_or_default();
    all.iter_mut().find(|context| context.ring == ring).ok_or(Error(EINVAL))
}

fn add(all: &mut List, context: Context) -> Result<()> {
    let old = all.as_deref().unwrap_or_default();
    let mut new = Vec::new();
    new.try_reserve_exact(old.len() + 1).map_err(|_| Error(ENOMEM))?;
    new.extend_from_slice(old);
    new.push(context);
    *all = Some(new.into());
    Ok(())
}
