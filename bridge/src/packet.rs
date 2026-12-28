//! Reads the client's IPv4 packets and builds the ones that smoltcp's TCP sockets do not build.

use std::net::{Ipv4Addr, SocketAddrV4};

use smoltcp::phy::ChecksumCapabilities;
use smoltcp::wire::{
    Icmpv4Message, Icmpv4Packet, Icmpv4Repr, IpAddress, IpProtocol, Ipv4Packet, Ipv4Repr,
    TcpControl, TcpPacket, TcpRepr, TcpSeqNumber, UdpPacket, UdpRepr,
};

const IP_HEADER: usize = 20;
const UDP_HEADER: usize = 8;
const ICMP_HEADER: usize = 8;

/// ICMP "destination unreachable" codes.
pub mod unreachable {
    pub const NETWORK: u8 = 0;
    pub const HOST: u8 = 1;
    pub const PROTOCOL: u8 = 2;
    pub const PORT: u8 = 3;
    /// "Administratively prohibited": the bridge's own policy refused it.
    pub const PROHIBITED: u8 = 13;
}

/// What a packet from the client asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Request<'a> {
    Tcp {
        dst: SocketAddrV4,
        client_port: u16,
        /// The packet opens a new connection.
        opens: bool,
        /// The packet ends a connection at once, so it must never be answered.
        resets: bool,
    },
    Udp {
        dst: SocketAddrV4,
        client_port: u16,
        payload: &'a [u8],
    },
    Ping {
        dst: Ipv4Addr,
        ident: u16,
        seq: u16,
        ttl: u8,
        payload: &'a [u8],
    },
    /// Valid, but nothing the bridge acts on, such as an ICMP error from the client.
    Ignore,
    /// A protocol that the bridge does not forward.
    Unsupported { dst: Ipv4Addr },
}

/// Checks a message from the client and says what it asks for.
pub fn read(message: &[u8], client: Ipv4Addr) -> Result<Request<'_>, &'static str> {
    if message.first().map(|b| b >> 4) != Some(4) {
        return Err("not an IPv4 packet");
    }
    let ip = Ipv4Packet::new_checked(message).map_err(|_| "a damaged IPv4 header")?;
    if usize::from(ip.header_len()) < IP_HEADER {
        return Err("a damaged IPv4 header");
    }
    if usize::from(ip.total_len()) != message.len() {
        return Err("a message that is not exactly one packet");
    }
    if !ip.verify_checksum() {
        return Err("a wrong IPv4 checksum");
    }
    if ip.src_addr() != client {
        return Err("a source address that is not the client's");
    }
    if ip.more_frags() || ip.frag_offset() != 0 {
        return Err("a fragment");
    }
    let dst = ip.dst_addr();
    let (from, to) = (IpAddress::Ipv4(client), IpAddress::Ipv4(dst));
    match ip.next_header() {
        IpProtocol::Tcp => {
            // smoltcp checks the TCP checksum when the packet reaches its connection.
            let tcp = TcpPacket::new_checked(ip.payload()).map_err(|_| "a damaged TCP header")?;
            if tcp.dst_port() == 0 || tcp.src_port() == 0 {
                return Err("TCP port 0");
            }
            Ok(Request::Tcp {
                dst: SocketAddrV4::new(dst, tcp.dst_port()),
                client_port: tcp.src_port(),
                opens: tcp.syn() && !tcp.ack() && !tcp.rst() && !tcp.fin(),
                resets: tcp.rst(),
            })
        }
        IpProtocol::Udp => {
            let udp = UdpPacket::new_checked(ip.payload()).map_err(|_| "a damaged UDP header")?;
            if udp.dst_port() == 0 || udp.src_port() == 0 {
                return Err("UDP port 0");
            }
            // A checksum of zero means that the sender did not compute one.
            if udp.checksum() != 0 && !udp.verify_checksum(&from, &to) {
                return Err("a wrong UDP checksum");
            }
            Ok(Request::Udp {
                dst: SocketAddrV4::new(dst, udp.dst_port()),
                client_port: udp.src_port(),
                payload: udp.payload(),
            })
        }
        IpProtocol::Icmp => {
            let icmp =
                Icmpv4Packet::new_checked(ip.payload()).map_err(|_| "a damaged ICMP header")?;
            if !icmp.verify_checksum() {
                return Err("a wrong ICMP checksum");
            }
            if icmp.msg_type() != Icmpv4Message::EchoRequest || icmp.msg_code() != 0 {
                return Ok(Request::Ignore);
            }
            Ok(Request::Ping {
                dst,
                ident: icmp.echo_ident(),
                seq: icmp.echo_seq_no(),
                ttl: ip.hop_limit(),
                payload: icmp.data(),
            })
        }
        _ => Ok(Request::Unsupported { dst }),
    }
}

/// The data of a UDP packet that [`read`] has already accepted.
pub fn udp_payload(message: &[u8]) -> &[u8] {
    let header = usize::from(message[0] & 0x0f) * 4 + UDP_HEADER;
    let end = header - UDP_HEADER
        + usize::from(u16::from_be_bytes([
            message[header - 4],
            message[header - 3],
        ]));
    &message[header..end]
}

fn build(src: Ipv4Addr, dst: Ipv4Addr, protocol: IpProtocol, payload: usize) -> Vec<u8> {
    let mut packet = vec![0; IP_HEADER + payload];
    Ipv4Repr {
        src_addr: src,
        dst_addr: dst,
        next_header: protocol,
        payload_len: payload,
        hop_limit: 64,
    }
    .emit(
        &mut Ipv4Packet::new_unchecked(&mut packet[..]),
        &ChecksumCapabilities::default(),
    );
    packet
}

/// The largest UDP payload that fits in one packet.
pub fn max_udp_payload(mtu: usize) -> usize {
    mtu - IP_HEADER - UDP_HEADER
}

/// The largest ping payload that fits in one packet.
pub fn max_ping_payload(mtu: usize) -> usize {
    mtu - IP_HEADER - ICMP_HEADER
}

pub fn udp(src: SocketAddrV4, dst: SocketAddrV4, payload: &[u8]) -> Vec<u8> {
    let mut packet = build(
        *src.ip(),
        *dst.ip(),
        IpProtocol::Udp,
        UDP_HEADER + payload.len(),
    );
    UdpRepr {
        src_port: src.port(),
        dst_port: dst.port(),
    }
    .emit(
        &mut UdpPacket::new_unchecked(&mut packet[IP_HEADER..]),
        &IpAddress::Ipv4(*src.ip()),
        &IpAddress::Ipv4(*dst.ip()),
        payload.len(),
        |buffer| buffer.copy_from_slice(payload),
        &ChecksumCapabilities::default(),
    );
    packet
}

/// A ping without an IP header, which the system adds.
#[cfg(unix)]
pub fn ping_request(ident: u16, seq: u16, payload: &[u8]) -> Vec<u8> {
    let mut message = vec![0; ICMP_HEADER + payload.len()];
    Icmpv4Repr::EchoRequest {
        ident,
        seq_no: seq,
        data: payload,
    }
    .emit(
        &mut Icmpv4Packet::new_unchecked(&mut message[..]),
        &ChecksumCapabilities::default(),
    );
    message
}

pub fn ping_reply(src: Ipv4Addr, dst: Ipv4Addr, ident: u16, seq: u16, payload: &[u8]) -> Vec<u8> {
    let mut packet = build(src, dst, IpProtocol::Icmp, ICMP_HEADER + payload.len());
    Icmpv4Repr::EchoReply {
        ident,
        seq_no: seq,
        data: payload,
    }
    .emit(
        &mut Icmpv4Packet::new_unchecked(&mut packet[IP_HEADER..]),
        &ChecksumCapabilities::default(),
    );
    packet
}

/// Tells the client that a packet it sent cannot be delivered.
pub fn icmp_unreachable(src: Ipv4Addr, original: &[u8], code: u8) -> Vec<u8> {
    // The original header and the start of its data let the client find the program that sent it.
    let quoted = &original[..original.len().min(548)];
    let client = Ipv4Packet::new_unchecked(original).src_addr();
    let mut packet = build(src, client, IpProtocol::Icmp, ICMP_HEADER + quoted.len());
    let mut icmp = Icmpv4Packet::new_unchecked(&mut packet[IP_HEADER..]);
    icmp.set_msg_type(Icmpv4Message::DstUnreachable);
    icmp.set_msg_code(code);
    icmp.data_mut().copy_from_slice(quoted);
    icmp.fill_checksum();
    packet
}

/// Refuses a TCP packet that belongs to no connection, the way a closed port does.
pub fn tcp_reset(original: &[u8]) -> Option<Vec<u8>> {
    let ip = Ipv4Packet::new_checked(original).ok()?;
    let tcp = TcpPacket::new_checked(ip.payload()).ok()?;
    if tcp.rst() {
        return None;
    }
    let (seq, ack) = if tcp.ack() {
        (tcp.ack_number(), None)
    } else {
        (TcpSeqNumber(0), Some(tcp.seq_number() + tcp.segment_len()))
    };
    let reset = TcpRepr {
        src_port: tcp.dst_port(),
        dst_port: tcp.src_port(),
        control: TcpControl::Rst,
        seq_number: seq,
        ack_number: ack,
        window_len: 0,
        window_scale: None,
        max_seg_size: None,
        sack_permitted: false,
        sack_ranges: [None; 3],
        timestamp: None,
        payload: &[],
    };
    let mut packet = build(
        ip.dst_addr(),
        ip.src_addr(),
        IpProtocol::Tcp,
        reset.buffer_len(),
    );
    reset.emit(
        &mut TcpPacket::new_unchecked(&mut packet[IP_HEADER..]),
        &IpAddress::Ipv4(ip.dst_addr()),
        &IpAddress::Ipv4(ip.src_addr()),
        &ChecksumCapabilities::default(),
    );
    Some(packet)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLIENT: Ipv4Addr = Ipv4Addr::new(10, 228, 53, 2);
    const SERVER: Ipv4Addr = Ipv4Addr::new(1, 1, 1, 1);

    fn udp_from_client(payload: &[u8]) -> Vec<u8> {
        udp(
            SocketAddrV4::new(CLIENT, 5000),
            SocketAddrV4::new(SERVER, 53),
            payload,
        )
    }

    fn syn() -> Vec<u8> {
        let repr = TcpRepr {
            src_port: 5000,
            dst_port: 443,
            control: TcpControl::Syn,
            seq_number: TcpSeqNumber(1000),
            ack_number: None,
            window_len: 1024,
            window_scale: None,
            max_seg_size: Some(1460),
            sack_permitted: false,
            sack_ranges: [None; 3],
            timestamp: None,
            payload: &[],
        };
        let mut packet = build(CLIENT, SERVER, IpProtocol::Tcp, repr.buffer_len());
        repr.emit(
            &mut TcpPacket::new_unchecked(&mut packet[IP_HEADER..]),
            &IpAddress::Ipv4(CLIENT),
            &IpAddress::Ipv4(SERVER),
            &ChecksumCapabilities::default(),
        );
        packet
    }

    #[test]
    fn reads_udp() {
        let packet = udp_from_client(b"hello");
        assert_eq!(
            read(&packet, CLIENT),
            Ok(Request::Udp {
                dst: SocketAddrV4::new(SERVER, 53),
                client_port: 5000,
                payload: b"hello",
            })
        );
        assert_eq!(udp_payload(&packet), b"hello");
    }

    #[test]
    fn rejects_bad_messages() {
        let good = udp_from_client(b"hello");
        assert_eq!(read(&[], CLIENT), Err("not an IPv4 packet"));
        assert_eq!(read(&[0x60; 40], CLIENT), Err("not an IPv4 packet"));
        assert!(read(&good[..10], CLIENT).is_err());
        assert!(read(&good[..good.len() - 1], CLIENT).is_err());

        let mut two = good.clone();
        two.extend_from_slice(&good);
        assert_eq!(
            read(&two, CLIENT),
            Err("a message that is not exactly one packet")
        );

        let mut damaged = good.clone();
        damaged[10] ^= 1;
        assert_eq!(read(&damaged, CLIENT), Err("a wrong IPv4 checksum"));

        let mut damaged = good.clone();
        *damaged.last_mut().unwrap() ^= 1;
        assert_eq!(read(&damaged, CLIENT), Err("a wrong UDP checksum"));

        assert_eq!(
            read(&good, SERVER),
            Err("a source address that is not the client's")
        );

        let mut fragment = good;
        let mut ip = Ipv4Packet::new_unchecked(&mut fragment[..]);
        ip.set_more_frags(true);
        ip.fill_checksum();
        assert_eq!(read(&fragment, CLIENT), Err("a fragment"));
    }

    #[test]
    fn never_panics_on_damaged_packets() {
        // Every single-byte change and every truncation must be handled without a panic.
        for packet in [
            udp_from_client(b"hello"),
            syn(),
            ping_reply(CLIENT, SERVER, 1, 2, b"x"),
        ] {
            for at in 0..packet.len() {
                for value in 0..=255 {
                    let mut changed = packet.clone();
                    changed[at] = value;
                    let mut ip = Ipv4Packet::new_unchecked(&mut changed[..]);
                    if ip.header_len() as usize >= IP_HEADER
                        && ip.header_len() as usize <= packet.len()
                    {
                        ip.fill_checksum();
                    }
                    let _ = read(&changed, CLIENT);
                    let _ = tcp_reset(&changed);
                }
                let _ = read(&packet[..at], CLIENT);
            }
        }
    }

    #[test]
    fn refuses_a_connection_like_a_closed_port() {
        let packet = syn();
        assert!(matches!(
            read(&packet, CLIENT),
            Ok(Request::Tcp {
                opens: true,
                resets: false,
                client_port: 5000,
                ..
            })
        ));
        let reply = tcp_reset(&packet).unwrap();
        let ip = Ipv4Packet::new_checked(&reply[..]).unwrap();
        assert!(ip.verify_checksum());
        assert_eq!((ip.src_addr(), ip.dst_addr()), (SERVER, CLIENT));
        let tcp = TcpPacket::new_checked(ip.payload()).unwrap();
        assert!(tcp.rst() && tcp.ack());
        assert_eq!(tcp.ack_number(), TcpSeqNumber(1001));
        assert_eq!((tcp.src_port(), tcp.dst_port()), (443, 5000));
        // A reset must never be answered with a reset.
        assert_eq!(tcp_reset(&reply), None);
    }

    #[test]
    fn builds_unreachable_errors() {
        let packet = udp_from_client(&[7; 2000]);
        let error = icmp_unreachable(SERVER, &packet, unreachable::PROHIBITED);
        assert!(error.len() <= 576);
        let ip = Ipv4Packet::new_checked(&error[..]).unwrap();
        assert_eq!((ip.src_addr(), ip.dst_addr()), (SERVER, CLIENT));
        let icmp = Icmpv4Packet::new_checked(ip.payload()).unwrap();
        assert!(icmp.verify_checksum());
        assert_eq!(
            (icmp.msg_type(), icmp.msg_code()),
            (Icmpv4Message::DstUnreachable, 13)
        );
        assert_eq!(&icmp.data()[..28], &packet[..28]);
    }
}
