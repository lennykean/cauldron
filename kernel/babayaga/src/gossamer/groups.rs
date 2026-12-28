//! Multicast: which sockets have joined which groups, and where.
//!
//! A packet for a group reaches a container if any of its sockets has joined the group
//! on the interface that it comes through. All sockets with the right port get it then,
//! also those that have not joined, unless they turn IP_MULTICAST_ALL off.

use super::address::Ip;
use super::socket::Socket;
use crate::abi::*;
use crate::sync::Lock;
use crate::{Error, Result};
use alloc::vec::Vec;

/// For one socket: `net.ipv4.igmp_max_memberships`.
const MOST: usize = 20;

/// Everybody is in this group, 224.0.0.1.
const ALL_HOSTS: Ip = Ip::v4([224, 0, 0, 1]);

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct Membership {
    /// The number of the socket.
    socket: u32,
    group: Ip,
    interface: u32,
}

/// The memberships of all sockets in a container.
#[repr(transparent)]
pub struct Groups(Lock<Vec<Membership>>);

impl Groups {
    #[allow(clippy::declare_interior_mutable_const)] // Only used to create the containers.
    pub const NONE: Self = Self(Lock::new(Vec::new()));

    pub fn join(&self, socket: &Socket, group: Ip, interface: u32) -> Result<()> {
        if !group.is_multicast() {
            return Err(Error(EINVAL));
        }
        let mut all = self.0.lock();
        let new = Membership { socket: socket.number, group, interface };
        if all.contains(&new) {
            return Err(Error(EADDRINUSE));
        }
        if all.iter().filter(|one| one.socket == socket.number).count() >= MOST {
            return Err(Error(ENOBUFS));
        }
        all.try_reserve(1).map_err(|_| Error(ENOMEM))?;
        all.push(new);
        Ok(())
    }

    pub fn leave(&self, socket: &Socket, group: Ip, interface: u32) -> Result<()> {
        let mut all = self.0.lock();
        let old = Membership { socket: socket.number, group, interface };
        let place = all.iter().position(|one| *one == old).ok_or(Error(EADDRNOTAVAIL))?;
        all.swap_remove(place);
        Ok(())
    }

    /// The socket is closed.
    pub fn forget(&self, socket: &Socket) {
        self.0.lock().retain(|one| one.socket != socket.number);
    }

    /// The container has left a network.
    pub fn forget_interface(&self, interface: u32) {
        self.0.lock().retain(|one| one.interface != interface);
    }

    /// Does a packet for the group reach the container through this interface?
    pub fn reaches(&self, group: Ip, interface: u32) -> bool {
        group == ALL_HOSTS || self.0.lock().iter().any(|one| one.group == group && one.interface == interface)
    }

    /// The groups that somebody has joined on an interface, the oldest first, and how many
    /// sockets have. The one that everybody is in is not among them.
    pub fn on(&self, interface: u32) -> Vec<(Ip, u32)> {
        let mut found: Vec<(Ip, u32)> = Vec::new();
        for one in self.0.lock().iter().filter(|one| one.interface == interface) {
            match found.iter_mut().find(|(group, _)| *group == one.group) {
                Some((_, count)) => *count += 1,
                None => found.push((one.group, 1)),
            }
        }
        found
    }

    pub fn has(&self, socket: &Socket, group: Ip, interface: u32) -> bool {
        self.0.lock().contains(&Membership { socket: socket.number, group, interface })
    }

    pub fn clear(&self) {
        let old = core::mem::take(&mut *self.0.lock());
        drop(old);
    }
}
