//! Works around a mistake in smoltcp 0.14. Both ends of the link use this file.
//!
//! A receiver tells the sender how far it may go. For large buffers, TCP counts that in steps, of 32
//! bytes for 1 MB, and smoltcp rounds down. So when a few bytes arrive, the limit can move back by a
//! part of a step. smoltcp then throws away what was sent up to the old limit, and the sender only
//! repeats it after a second or more. As long as the buffer is full, smoltcp also ignores everything
//! that comes after the lost bytes, with the acknowledgements in it. If the program reads no more
//! before it has written something, as in an echo, the connection then hangs forever.
//!
//! So each end offers one step less than smoltcp thinks. Nobody then sends up to a limit that can
//! move back.

const IP_HEADER: usize = 20;
const TCP: u8 = 6;
const SYN: u8 = 2;

/// Offers one step less in a packet that smoltcp has built. Leaves everything but TCP alone.
pub fn hold_back(packet: &mut [u8]) {
    if packet[9] != TCP {
        return;
    }
    let tcp = &mut packet[IP_HEADER..];
    let window = u16::from_be_bytes([tcp[14], tcp[15]]);
    // The first packet of a connection does not count in steps yet.
    if tcp[13] & SYN != 0 || window == 0 {
        return;
    }
    tcp[14..16].copy_from_slice(&(window - 1).to_be_bytes());
    // The checksum is the complement of a sum, so it gets one more. A carry comes back at the end.
    let (checksum, carry) = u16::from_be_bytes([tcp[16], tcp[17]]).overflowing_add(1);
    tcp[16..18].copy_from_slice(&(checksum + u16::from(carry)).to_be_bytes());
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use smoltcp::phy::ChecksumCapabilities;
    use smoltcp::wire::{IpAddress, TcpControl, TcpPacket, TcpRepr, TcpSeqNumber};

    use super::*;

    const FROM: IpAddress = IpAddress::Ipv4(Ipv4Addr::new(10, 228, 53, 2));
    const TO: IpAddress = IpAddress::Ipv4(Ipv4Addr::new(192, 0, 2, 1));

    fn packet(control: TcpControl, window: u16) -> Vec<u8> {
        let tcp = TcpRepr {
            src_port: 40000,
            dst_port: 80,
            control,
            seq_number: TcpSeqNumber(1),
            ack_number: Some(TcpSeqNumber(2)),
            window_len: window,
            window_scale: None,
            max_seg_size: None,
            sack_permitted: false,
            sack_ranges: [None; 3],
            timestamp: None,
            payload: b"hello",
        };
        let mut packet = vec![0; IP_HEADER + tcp.buffer_len()];
        packet[9] = TCP;
        tcp.emit(
            &mut TcpPacket::new_unchecked(&mut packet[IP_HEADER..]),
            &FROM,
            &TO,
            &ChecksumCapabilities::default(),
        );
        packet
    }

    #[test]
    fn the_checksum_stays_correct() {
        for window in 0..=u16::MAX {
            let mut packet = packet(TcpControl::None, window);
            hold_back(&mut packet);
            let tcp = TcpPacket::new_checked(&packet[IP_HEADER..]).unwrap();
            assert_eq!(tcp.window_len(), window.saturating_sub(1));
            assert!(tcp.verify_checksum(&FROM, &TO), "window {window}");
        }
    }

    #[test]
    fn first_packets_and_other_protocols_stay_as_they_are() {
        let mut first = packet(TcpControl::Syn, 1000);
        let before = first.clone();
        hold_back(&mut first);
        assert_eq!(first, before);
        let mut other = packet(TcpControl::None, 1000);
        other[9] = 17;
        let before = other.clone();
        hold_back(&mut other);
        assert_eq!(other, before);
    }
}
