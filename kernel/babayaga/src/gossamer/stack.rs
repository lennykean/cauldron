//! What belongs to one network, as a program sees it: addresses, `localhost`, ports and
//! sockets. Linux calls this a network namespace.
//!
//! Usually, every container has one of its own. With `docker run --network container:NAME`,
//! or `network_mode: service:NAME` in a Compose file, it uses that of another container.

use super::chain::Chain;
use super::garbage::Collector;
use super::groups::Groups;
use super::ports::Ports;
use super::socket::All;
use super::traffic::Traffic;
use super::{interfaces, outside, unix};
use crate::abi::EAGAIN;
use crate::container::{Container, MAX_CONTAINERS};
use crate::sync::{Field, Lock};
use crate::{Error, Result};
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};

/// More than there can be containers. One whose container is gone is not free as long as a
/// program elsewhere still has a socket of it.
const MOST: usize = MAX_CONTAINERS + 16;

/// The first one is for the host's ends of connections, which are not in any container.
static STACKS: [Stack; 1 + MOST] = [const { Stack::NEW }; 1 + MOST];

/// Besides what is here, it can have interfaces, see interfaces.rs.
#[repr(C)]
pub struct Stack {
    /// How many containers have it. Only the kernel thread uses this.
    users: Field<u32>,
    /// The number of the container that it was created for, or 0 if that is gone.
    owner: AtomicU32,
    pub tcp: Lock<Ports>,
    pub udp: Lock<Ports>,
    pub groups: Groups,
    /// Unix sockets with names that are not files.
    pub names: unix::Names,
    pub sockets: All,
    pub garbage: Collector,
    /// What went through the loopback interface, without the connections that are open.
    /// Whoever adds up all traffic holds this.
    pub loopback: Lock<Traffic>,
    /// Somebody works in this container. `localhost` then also has what the PC has there: a
    /// connection to a port where nobody listens goes outside, and the host decides.
    pub shares_loopback: AtomicBool,
}

impl Stack {
    #[allow(clippy::declare_interior_mutable_const)] // Only used for the static above.
    const NEW: Self = Self {
        users: Field::new(0),
        owner: AtomicU32::new(0),
        tcp: Lock::new(Ports::NEW),
        udp: Lock::new(Ports::NEW),
        groups: Groups::NONE,
        names: unix::Names::NONE,
        sockets: All(Lock::new(Chain::EMPTY)),
        garbage: Collector::NEW,
        loopback: Lock::new(Traffic::NONE),
        shares_loopback: AtomicBool::new(false),
    };

    /// 0 is that of the host.
    pub fn number(&self) -> u32 {
        ((self as *const Self as usize - STACKS.as_ptr() as usize) / size_of::<Self>()) as u32
    }

    /// The number of the container that has the addresses. 0 if it is gone.
    pub fn owner(&self) -> u32 {
        self.owner.load(SeqCst)
    }

    pub fn is(&self, other: &Stack) -> bool {
        core::ptr::eq(self, other)
    }

    fn has_sockets(&self) -> bool {
        !self.sockets.0.lock().is_empty()
    }

    fn clear(&self) {
        self.tcp.lock().clear();
        self.udp.lock().clear();
        self.groups.clear();
        *self.loopback.lock() = Traffic::NONE;
        self.shares_loopback.store(false, SeqCst);
    }

    /// One container less has it.
    fn release(&self, container: &Container) {
        // The next container can get the same number.
        let _ = self.owner.compare_exchange(container.number(), 0, SeqCst, SeqCst);
        self.users.set(self.users.get() - 1);
        if self.users.get() == 0 {
            interfaces::leave_all(self);
            if !self.has_sockets() {
                self.clear();
            }
        }
    }
}

/// The one with this number.
pub fn at(number: u32) -> &'static Stack {
    &STACKS[number as usize]
}

pub fn of_host() -> &'static Stack {
    &STACKS[0]
}

pub fn all() -> impl Iterator<Item = &'static Stack> {
    STACKS.iter()
}

/// Returns the number of a new one for a container that has none.
pub fn create(container: &Container) -> Result<u32> {
    let is_free = |stack: &&Stack| stack.users.get() == 0 && !stack.has_sockets();
    let stack = STACKS[1..].iter().find(is_free).ok_or(Error(EAGAIN))?;
    // A program elsewhere may have had its last socket for longer than its container was there.
    stack.clear();
    stack.users.set(1);
    stack.owner.store(container.number(), SeqCst);
    Ok(stack.number())
}

/// From now on, the container uses the network of another one, or one of its own if `other` is
/// the same. None of its programs may run.
pub fn share(container: &'static Container, other: &'static Container) -> Result<()> {
    let is_own = core::ptr::eq(container, other);
    let old = container.stack();
    let is_done = if is_own { old.owner() == container.number() } else { old.is(other.stack()) };
    if is_done {
        return Ok(());
    }
    let new = if is_own { at(create(container)?) } else { other.stack() };
    if !is_own {
        new.users.set(new.users.get() + 1);
    }
    container.stack.set(new.number());
    old.release(container);
    Ok(())
}

/// Is there a socket that this container has created? Programs in others can still have it when the
/// container is gone, and it leads back there.
pub fn has_sockets_of(container: &Container) -> bool {
    all().any(|stack| {
        let mut last = None;
        while let Some(socket) = stack.sockets.next(last.as_deref()) {
            if core::ptr::eq(socket.container, container) {
                return true;
            }
            last = Some(socket);
        }
        false
    })
}

/// Ends all that is left of a container's network. Its programs have ended.
pub fn remove(container: &'static Container) {
    outside::close_all_of(container);
    let stack = container.stack();
    // Only sockets that were sent to each other and never received can be left. Each
    // keeps the others open, so somebody has to throw away what they wait for.
    let mut last = None;
    while let Some(socket) = stack.sockets.next(last.as_deref()) {
        if core::ptr::eq(socket.container, container) {
            socket.empty();
        }
        last = Some(socket);
    }
    drop(last);
    container.stack.set(0);
    stack.release(container);
}
