//! Lists of sockets that need no memory of their own: each socket has a place for
//! every list that it can be in. So adding one cannot fail, and removing one takes
//! no search. Whoever has a list also has a lock for it.

use super::socket::Socket;
use crate::sync::Field;
use core::ptr;

// The lists, and the places for them.
/// Those with the same port.
pub const OWNERS: usize = 0;
/// Those that new connections and packets for a port can go to.
pub const RECEIVERS: usize = 1;
/// All that belong to the same network.
pub const ALL: usize = 2;

/// The neighbours of a socket in one list. Only used with the list locked.
#[repr(C)]
pub struct Place {
    next: Field<*const Socket>,
    previous: Field<*const Socket>,
}

impl Place {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self = Self { next: Field::new(ptr::null()), previous: Field::new(ptr::null()) };
}

/// The start of a list.
#[repr(transparent)]
#[derive(Clone, Copy)]
pub struct Chain<const WHICH: usize>(*const Socket);

impl<const WHICH: usize> Chain<WHICH> {
    pub const EMPTY: Self = Self(ptr::null());

    pub fn is_empty(&self) -> bool {
        self.0.is_null()
    }

    /// Adds a socket at the start. It has to be removed before it goes away.
    pub fn insert(&mut self, socket: &Socket) {
        let place = &socket.places[WHICH];
        place.next.set(self.0);
        place.previous.set(ptr::null());
        if let Some(next) = unsafe { self.0.as_ref() } {
            next.places[WHICH].previous.set(socket);
        }
        self.0 = socket;
    }

    pub fn remove(&mut self, socket: &Socket) {
        let Place { next, previous } = &socket.places[WHICH];
        match unsafe { previous.get().as_ref() } {
            Some(previous) => previous.places[WHICH].next.set(next.get()),
            None => self.0 = next.get(),
        }
        if let Some(next) = unsafe { next.get().as_ref() } {
            next.places[WHICH].previous.set(previous.get());
        }
    }

    /// The sockets in the list, for as long as it is locked.
    pub fn iter(&self) -> Sockets<WHICH> {
        Sockets(self.0)
    }

    /// Those behind this one.
    pub fn after(socket: &Socket) -> Sockets<WHICH> {
        Sockets(socket.places[WHICH].next.get())
    }
}

pub struct Sockets<const WHICH: usize>(*const Socket);

impl<const WHICH: usize> Iterator for Sockets<WHICH> {
    type Item = &'static Socket;

    fn next(&mut self) -> Option<&'static Socket> {
        let socket = unsafe { self.0.as_ref() }?;
        self.0 = socket.places[WHICH].next.get();
        Some(socket)
    }
}
