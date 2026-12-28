//! Addresses of sockets, as programs pass them: Linux's `struct sockaddr`.

use super::has_both;
use crate::abi::*;
use crate::gossamer::address::{Endpoint, Ip};
use crate::gossamer::socket::{Family, Protocol, Socket};
use crate::gossamer::unix;
use crate::program::Address;
use crate::{Error, Result};

/// The family of an address that says nothing: AF_UNSPEC.
pub const NONE: u32 = 0;
pub const IP4: u32 = 2;

/// The longest address, `struct sockaddr_storage`.
pub const MAX_LEN: usize = 128;

/// The sizes of the addresses of IPv4 and IPv6. The second one had no `scope_id` at
/// first.
const SIZE4: usize = 16;
const SIZE6: usize = 28;
const MIN_SIZE6: usize = 24;

/// An address as the program wrote it.
pub struct Raw {
    bytes: [u8; MAX_LEN],
    len: usize,
}

impl Raw {
    pub fn read(from: Address, len: u32) -> Result<Self> {
        let len = len as usize;
        let mut raw = Self { bytes: [0; MAX_LEN], len };
        let bytes = raw.bytes.get_mut(..len).ok_or(Error(EINVAL))?;
        if from == Address::NULL && len > 0 {
            return Err(Error(EFAULT));
        }
        from.read_bytes(bytes)?;
        Ok(raw)
    }

    pub fn family(&self) -> Result<u32> {
        if self.len < 2 {
            Err(Error(EINVAL))
        } else {
            Ok(u16::from_ne_bytes([self.bytes[0], self.bytes[1]]) as u32)
        }
    }

    fn port(&self) -> u16 {
        u16::from_be_bytes([self.bytes[2], self.bytes[3]])
    }

    fn endpoint4(&self) -> Endpoint {
        let [a, b, c, d] = [4, 5, 6, 7].map(|at| self.bytes[at]);
        Endpoint::new(Ip::v4([a, b, c, d]), self.port())
    }

    fn endpoint6(&self) -> Endpoint {
        let mut ip = [0; 16];
        ip.copy_from_slice(&self.bytes[8..24]);
        Endpoint::new(Ip(ip), self.port())
    }

    /// The address in the family of the socket.
    fn own_family(&self, socket: &Socket) -> Result<Endpoint> {
        let (size, family) = if socket.family == Family::Ip6 { (MIN_SIZE6, 10) } else { (SIZE4, 2) };
        if self.len < size {
            return Err(Error(EINVAL));
        }
        if self.family()? != family {
            return Err(Error(EAFNOSUPPORT));
        }
        Ok(if family == 10 { self.endpoint6() } else { self.endpoint4() })
    }

    pub fn ip_to_bind(&self, socket: &Socket) -> Result<Endpoint> {
        match self.own_family(socket) {
            // Old programs forget the family.
            Err(Error(EAFNOSUPPORT))
                if socket.family == Family::Ip4 && self.family()? == NONE && self.endpoint4().ip.is_any() =>
            {
                Ok(self.endpoint4())
            }
            Ok(name) if socket.family == Family::Ip6 && name.ip.is_v4() && !has_both(socket) => {
                Err(Error(EINVAL))
            }
            name => name,
        }
    }

    /// Where to connect to or send to.
    pub fn ip(&self, socket: &Socket) -> Result<Endpoint> {
        let is_packet = socket.protocol != Protocol::Tcp;
        let is_four = match socket.family {
            Family::Ip6 => is_packet && self.family()? == IP4,
            // Old programs forget the family.
            _ => is_packet && self.family()? == NONE,
        };
        let to = if is_four && self.len >= SIZE4 { self.endpoint4() } else { self.own_family(socket)? };
        if socket.family == Family::Ip6 && to.ip.is_v4() && !has_both(socket) {
            return Err(Error(ENETUNREACH));
        }
        Ok(to)
    }

    /// `None` means that the kernel can choose any name.
    pub fn unix(&self) -> Result<Option<unix::Address>> {
        if self.len > 2 + unix::MAX_NAME || self.family()? != 1 {
            return Err(Error(EINVAL));
        }
        if self.len == 2 { Ok(None) } else { unix::Address::new(&self.bytes[2..self.len]).map(Some) }
    }

    /// The number of a netlink socket, and its groups.
    pub fn netlink(&self) -> Result<(u32, u32)> {
        if self.len < 12 || self.family()? != 16 {
            return Err(Error(EINVAL));
        }
        let number = |at: usize| u32::from_ne_bytes([0, 1, 2, 3].map(|offset| self.bytes[at + offset]));
        Ok((number(4), number(8)))
    }
}

/// Can this IPv6 socket not be used for IPv4? That is also so if it is bound to an IPv6
/// address.
pub fn is_only_ipv6(socket: &Socket) -> bool {
    let own = socket.seat.ip.get();
    socket.family == Family::Ip6 && (!has_both(socket) || !own.is_v4() && !own.is_any())
}

/// An address that a program asks for.
pub enum Name {
    /// Nothing, not even a family.
    Unknown,
    /// The family of the socket decides about the form.
    Ip(Family, Endpoint),
    Unix(Option<unix::Address>),
    Netlink {
        number: u32,
        groups: u32,
    },
}

/// Writes an address to `to`, where there is room for as many bytes as the number at
/// `len` says. That number becomes the real length, which can be larger.
pub fn write(name: &Name, to: Address, len: Address) -> Result<()> {
    let room = usize::try_from(len.read::<i32>()?).map_err(|_| Error(EINVAL))?;
    let written = write_at(name, to, room)?;
    len.write(&(written as u32))
}

/// Writes as much as there is room for. Returns the real length.
pub fn write_at(name: &Name, to: Address, room: usize) -> Result<usize> {
    let mut bytes = [0; MAX_LEN];
    let len = name.encode(&mut bytes);
    to.write_bytes(&bytes[..len.min(room)])?;
    Ok(len)
}

impl Name {
    /// Turns it into Linux's `struct sockaddr`, in memory full of zeroes. Returns the
    /// length.
    pub fn encode(&self, bytes: &mut [u8]) -> usize {
        match self {
            Name::Unknown => 0,
            Name::Ip(Family::Ip6, Endpoint { ip, port }) => {
                bytes[..2].copy_from_slice(&10u16.to_ne_bytes());
                bytes[2..4].copy_from_slice(&port.to_be_bytes());
                // A socket that is bound to nothing yet can have the IPv4 form of that.
                let ip = if *ip == Ip::ANY4 { Ip::ANY6 } else { *ip };
                bytes[8..24].copy_from_slice(&ip.0);
                SIZE6
            }
            Name::Ip(_, Endpoint { ip, port }) => {
                bytes[..2].copy_from_slice(&2u16.to_ne_bytes());
                bytes[2..4].copy_from_slice(&port.to_be_bytes());
                bytes[4..8].copy_from_slice(&ip.v4_bytes());
                SIZE4
            }
            Name::Unix(address) => {
                bytes[..2].copy_from_slice(&1u16.to_ne_bytes());
                let text = address.as_ref().map_or(&[][..], |address| address.text());
                bytes[2..2 + text.len()].copy_from_slice(text);
                // A path is followed by a zero byte.
                2 + text.len() + address.as_ref().is_some_and(|address| address.is_path()) as usize
            }
            Name::Netlink { number, groups } => {
                bytes[..2].copy_from_slice(&16u16.to_ne_bytes());
                bytes[4..8].copy_from_slice(&number.to_ne_bytes());
                bytes[8..12].copy_from_slice(&groups.to_ne_bytes());
                12
            }
        }
    }
}
