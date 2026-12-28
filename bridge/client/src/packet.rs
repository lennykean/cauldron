//! Reads the bridge's packets, and builds the ones that smoltcp's TCP sockets do not build.

use std::net::{Ipv4Addr, SocketAddrV4};

use smoltcp::phy::ChecksumCapabilities;
use smoltcp::wire::{
    Icmpv4Message, Icmpv4Packet, Icmpv4Repr, IpAddress, IpProtocol, Ipv4Packet, Ipv4Repr,
    TcpPacket, UdpPacket, UdpRepr,
};

const IP_HEADER: usize = 20;
const UDP_HEADER: usize = 8;
const ICMP_HEADER: usize = 8;
/// As much as `ping` sends.
const PING_DATA: [u8; 56] = [0; 56];

/// A packet from the bridge. `port` is the one on our side.
#[derive(Debug, PartialEq, Eq)]
pub enum Received<'a> {
    Tcp {
        from: SocketAddrV4,
        port: u16,
        /// It opens a new connection.
        opens: bool,
        /// It breaks a connection, or refuses to open one.
        resets: bool,
    },
    Udp {
        from: SocketAddrV4,
        port: u16,
        data: &'a [u8],
    },
    Pong {
        from: Ipv4Addr,
        ident: u16,
        seq: u16,
    },
    Undelivered(Undelivered),
}

/// The start of a packet of ours that could not be delivered.
#[derive(Debug, PartialEq, Eq)]
pub struct Undelivered {
    /// The code of the ICMP message "destination unreachable".
    pub code: u8,
    pub protocol: IpProtocol,
    /// Our port, or the identifier of a ping.
    pub port: u16,
    pub to: SocketAddrV4,
}

/// Reads a packet. Returns `None` for everything that this end has no use for.
///
/// It does not look at checksums. The packets come from a program on the same PC, through a
/// connection that already protects them.
pub fn read(packet: &[u8]) -> Option<Received<'_>> {
    let ip = Ipv4Packet::new_checked(packet).ok()?;
    if ip.version() != 4 || usize::from(ip.header_len()) < IP_HEADER || ip.frag_offset() != 0 {
        return None;
    }
    let from = ip.src_addr();
    match ip.next_header() {
        IpProtocol::Tcp => {
            let tcp = TcpPacket::new_checked(ip.payload()).ok()?;
            Some(Received::Tcp {
                from: SocketAddrV4::new(from, tcp.src_port()),
                port: tcp.dst_port(),
                opens: tcp.syn() && !tcp.ack() && !tcp.rst(),
                resets: tcp.rst(),
            })
        }
        IpProtocol::Udp => {
            let udp = UdpPacket::new_checked(ip.payload()).ok()?;
            Some(Received::Udp {
                from: SocketAddrV4::new(from, udp.src_port()),
                port: udp.dst_port(),
                data: udp.payload(),
            })
        }
        IpProtocol::Icmp => {
            let icmp = Icmpv4Packet::new_checked(ip.payload()).ok()?;
            match icmp.msg_type() {
                Icmpv4Message::EchoReply => Some(Received::Pong {
                    from,
                    ident: icmp.echo_ident(),
                    seq: icmp.echo_seq_no(),
                }),
                Icmpv4Message::DstUnreachable => {
                    read_quote(icmp.data(), icmp.msg_code()).map(Received::Undelivered)
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// Reads the start of our own packet, which an error repeats. The rest of it may be missing.
fn read_quote(quote: &[u8], code: u8) -> Option<Undelivered> {
    let header = usize::from(quote.first()? & 0x0f) * 4;
    let address = <[u8; 4]>::try_from(quote.get(16..20)?).ok()?;
    let start = quote.get(header..header + 8)?;
    let number = |at: usize| u16::from_be_bytes([start[at], start[at + 1]]);
    let protocol = IpProtocol::from(*quote.get(9)?);
    let (port, to_port) = match protocol {
        IpProtocol::Tcp | IpProtocol::Udp => (number(0), number(2)),
        IpProtocol::Icmp => (number(4), 0),
        _ => return None,
    };
    Some(Undelivered {
        code,
        protocol,
        port,
        to: SocketAddrV4::new(address.into(), to_port),
    })
}

/// Writes an IPv4 header, and returns the size of the whole packet.
fn start(buffer: &mut [u8], from: Ipv4Addr, to: Ipv4Addr, next: IpProtocol, size: usize) -> usize {
    Ipv4Repr {
        src_addr: from,
        dst_addr: to,
        next_header: next,
        payload_len: size,
        hop_limit: 64,
    }
    .emit(
        &mut Ipv4Packet::new_unchecked(&mut buffer[..IP_HEADER + size]),
        &ChecksumCapabilities::default(),
    );
    IP_HEADER + size
}

/// Writes a UDP packet into `buffer`, and returns its size. Returns `None` if it does not fit.
pub fn udp(buffer: &mut [u8], from: SocketAddrV4, to: SocketAddrV4, data: &[u8]) -> Option<usize> {
    if IP_HEADER + UDP_HEADER + data.len() > buffer.len() {
        return None;
    }
    let size = UDP_HEADER + data.len();
    let end = start(buffer, *from.ip(), *to.ip(), IpProtocol::Udp, size);
    UdpRepr {
        src_port: from.port(),
        dst_port: to.port(),
    }
    .emit(
        &mut UdpPacket::new_unchecked(&mut buffer[IP_HEADER..end]),
        &IpAddress::Ipv4(*from.ip()),
        &IpAddress::Ipv4(*to.ip()),
        data.len(),
        |space| space.copy_from_slice(data),
        &ChecksumCapabilities::default(),
    );
    Some(end)
}

/// Writes a ping into `buffer`, and returns its size.
pub fn ping(buffer: &mut [u8], from: Ipv4Addr, to: Ipv4Addr, ident: u16, seq: u16) -> usize {
    let size = ICMP_HEADER + PING_DATA.len();
    let end = start(buffer, from, to, IpProtocol::Icmp, size);
    Icmpv4Repr::EchoRequest {
        ident,
        seq_no: seq,
        data: &PING_DATA,
    }
    .emit(
        &mut Icmpv4Packet::new_unchecked(&mut buffer[IP_HEADER..end]),
        &ChecksumCapabilities::default(),
    );
    end
}
