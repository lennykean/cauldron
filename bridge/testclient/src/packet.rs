//! Sends single packets and looks at the answers.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use smoltcp::phy::ChecksumCapabilities;
use smoltcp::wire::{
    Icmpv4Packet, Icmpv4Repr, IpAddress, IpProtocol, Ipv4Packet, Ipv4Repr, TcpControl, TcpPacket,
    TcpRepr, TcpSeqNumber,
};
use tokio_tungstenite::tungstenite::Message;

use crate::{Options, Result, open};

/// Tries to open a TCP connection to each address, such as 127.0.0.1:80, and prints how the
/// bridge answers.
pub async fn packet(options: &Options) -> Result<()> {
    let (mut socket, welcome) = open(options).await?;
    let client: Ipv4Addr = welcome["address"].as_str().unwrap_or_default().parse()?;
    for (index, target) in options.rest.iter().enumerate() {
        let target: SocketAddrV4 = target.parse()?;
        let syn = syn(SocketAddrV4::new(client, 40000 + index as u16), target);
        socket.send(Message::Binary(syn.into())).await?;
        let answer = tokio::time::timeout(Duration::from_secs(3), socket.next()).await;
        let text = match answer {
            Err(_) => "no answer".to_string(),
            Ok(Some(Ok(Message::Binary(answer)))) => describe(&answer)?,
            Ok(other) => return Err(format!("unexpected: {other:?}").into()),
        };
        println!("{target} {text}");
    }
    Ok(())
}

/// Pings an address a number of times, and prints each round trip in milliseconds, or "lost".
pub async fn ping(options: &Options) -> Result<()> {
    let [target, count, pause] = &options.rest[..] else {
        return Err("expected an address, a count and a pause in milliseconds".into());
    };
    let pause = Duration::from_millis(pause.parse()?);
    let target: Ipv4Addr = target.parse()?;
    let (mut socket, welcome) = open(options).await?;
    let client: Ipv4Addr = welcome["address"].as_str().unwrap_or_default().parse()?;
    for seq in 0..count.parse()? {
        let start = Instant::now();
        let request = echo_request(client, target, seq);
        socket.send(Message::Binary(request.into())).await?;
        match tokio::time::timeout(Duration::from_secs(3), socket.next()).await {
            Ok(Some(Ok(Message::Binary(answer)))) if describe(&answer)? == "icmp 0/0" => {
                println!("{:.3}", start.elapsed().as_secs_f64() * 1000.0);
            }
            Err(_) => println!("lost"),
            other => return Err(format!("unexpected: {other:?}").into()),
        }
        tokio::time::sleep(pause.saturating_sub(start.elapsed())).await;
    }
    Ok(())
}

fn echo_request(from: Ipv4Addr, to: Ipv4Addr, seq: u16) -> Vec<u8> {
    let icmp = Icmpv4Repr::EchoRequest {
        ident: 1,
        seq_no: seq,
        data: &[0; 56],
    };
    let checksums = ChecksumCapabilities::default();
    let ip = Ipv4Repr {
        src_addr: from,
        dst_addr: to,
        next_header: IpProtocol::Icmp,
        payload_len: icmp.buffer_len(),
        hop_limit: 64,
    };
    let mut packet = vec![0; 20 + icmp.buffer_len()];
    ip.emit(&mut Ipv4Packet::new_unchecked(&mut packet[..]), &checksums);
    icmp.emit(
        &mut Icmpv4Packet::new_unchecked(&mut packet[20..]),
        &checksums,
    );
    packet
}

fn syn(from: SocketAddrV4, to: SocketAddrV4) -> Vec<u8> {
    let tcp = TcpRepr {
        src_port: from.port(),
        dst_port: to.port(),
        control: TcpControl::Syn,
        seq_number: TcpSeqNumber(1),
        ack_number: None,
        window_len: 65535,
        window_scale: None,
        max_seg_size: Some(1460),
        sack_permitted: false,
        sack_ranges: [None; 3],
        timestamp: None,
        payload: &[],
    };
    let checksums = ChecksumCapabilities::default();
    let ip = Ipv4Repr {
        src_addr: *from.ip(),
        dst_addr: *to.ip(),
        next_header: IpProtocol::Tcp,
        payload_len: tcp.buffer_len(),
        hop_limit: 64,
    };
    let mut packet = vec![0; 20 + tcp.buffer_len()];
    ip.emit(&mut Ipv4Packet::new_unchecked(&mut packet[..]), &checksums);
    tcp.emit(
        &mut TcpPacket::new_unchecked(&mut packet[20..]),
        &IpAddress::Ipv4(*from.ip()),
        &IpAddress::Ipv4(*to.ip()),
        &checksums,
    );
    packet
}

fn describe(packet: &[u8]) -> Result<String> {
    let ip = Ipv4Packet::new_checked(packet).map_err(|_| "a damaged packet")?;
    Ok(match ip.next_header() {
        IpProtocol::Tcp => {
            let tcp = TcpPacket::new_checked(ip.payload()).map_err(|_| "a damaged packet")?;
            match (tcp.syn(), tcp.rst()) {
                (true, false) => "open".into(),
                (false, true) => "refused".into(),
                _ => "another TCP packet".into(),
            }
        }
        IpProtocol::Icmp => {
            let icmp = Icmpv4Packet::new_checked(ip.payload()).map_err(|_| "a damaged packet")?;
            format!("icmp {}/{}", u8::from(icmp.msg_type()), icmp.msg_code())
        }
        other => format!("a packet with protocol {other}"),
    })
}
