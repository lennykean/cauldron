//! IP addresses and ports.

use core::fmt;

/// An IPv4 address is kept as ::ffff:a.b.c.d. That is also how IPv6 sockets see
/// it, so there is only one kind of address in the kernel.
#[repr(transparent)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Ip(pub [u8; 16]);

impl Ip {
    /// `0.0.0.0` and `::`. As the address of a socket, they mean all addresses.
    pub const ANY4: Ip = Ip::v4([0, 0, 0, 0]);
    pub const ANY6: Ip = Ip([0; 16]);
    pub const LOOPBACK4: Ip = Ip::v4([127, 0, 0, 1]);
    /// The broadcast address of the loopback network.
    pub const LOOPBACK_ALL: Ip = Ip::v4([127, 255, 255, 255]);
    pub const LOOPBACK6: Ip = Ip([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    /// Where Docker has its server for name lookups. Ours is outside.
    pub const NAME_SERVER: Ip = Ip::v4([127, 0, 0, 11]);

    pub const fn v4([a, b, c, d]: [u8; 4]) -> Ip {
        Ip([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, a, b, c, d])
    }

    pub fn is_v4(&self) -> bool {
        matches!(self.0, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ..])
    }

    /// The four bytes of an IPv4 address. They mean nothing for others.
    pub fn v4_bytes(&self) -> [u8; 4] {
        [self.0[12], self.0[13], self.0[14], self.0[15]]
    }

    /// An IPv4 address as a number, to compare it with a network's.
    pub fn v4_number(&self) -> u32 {
        u32::from_be_bytes(self.v4_bytes())
    }

    pub fn is_any(&self) -> bool {
        *self == Ip::ANY4 || *self == Ip::ANY6
    }

    pub fn is_loopback(&self) -> bool {
        *self == Ip::LOOPBACK6 || self.is_v4() && self.0[12] == 127
    }

    pub fn is_multicast(&self) -> bool {
        if self.is_v4() { self.0[12] & 0xf0 == 0xe0 } else { self.0[0] == 0xff }
    }

    /// 255.255.255.255. The broadcast address of a network depends on its size.
    pub fn is_broadcast(&self) -> bool {
        *self == Ip::v4([255; 4])
    }
}

/// As in `/proc/net/tcp6`, for messages.
impl fmt::Debug for Ip {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        if self.is_v4() {
            let [a, b, c, d] = self.v4_bytes();
            return write!(f, "{a}.{b}.{c}.{d}");
        }
        self.0.iter().try_for_each(|byte| write!(f, "{byte:02x}"))
    }
}

/// One end of a connection, or of the way of a packet.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Endpoint {
    pub ip: Ip,
    /// 0 means none.
    pub port: u16,
}

impl Endpoint {
    pub const NONE4: Endpoint = Endpoint { ip: Ip::ANY4, port: 0 };
    pub const NONE6: Endpoint = Endpoint { ip: Ip::ANY6, port: 0 };

    pub fn new(ip: Ip, port: u16) -> Self {
        Self { ip, port }
    }
}
