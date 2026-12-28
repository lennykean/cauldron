//! Relays pings without administrator rights.

use std::net::Ipv4Addr;
use std::time::Duration;

use bytes::Bytes;
use tokio::sync::mpsc;

use crate::link::Link;
use crate::packet;
use crate::session::CLIENT;

/// How long to wait for the next ping or for a reply. Programs that ping have shorter limits.
const IDLE: Duration = Duration::from_secs(10);

/// How many requests may wait for one flow.
pub const QUEUE: usize = 64;

/// One ping from the client.
#[derive(Debug)]
pub struct Request {
    pub seq: u16,
    pub ttl: u8,
    pub data: Bytes,
}

async fn reply(link: &Link, dst: Ipv4Addr, ident: u16, seq: u16, data: &[u8]) {
    if data.len() <= packet::max_ping_payload(link.mtu) {
        link.send(packet::ping_reply(dst, CLIENT, ident, seq, data))
            .await;
    }
}

/// Relays the pings that one program sends to one address.
///
/// All of them use one socket, and so one identifier. Every new identifier makes each NAT on the
/// way set up a new entry, which took about 3 ms per ping in a test.
#[cfg(unix)]
pub async fn relay(dst: Ipv4Addr, ident: u16, mut requests: mpsc::Receiver<Request>, link: Link) {
    let socket = match open(dst) {
        Ok(socket) => socket,
        Err(error) => {
            crate::detail!("ping {dst}: {error}");
            return;
        }
    };
    // Linux replaces this with a number of its own.
    let own_ident = getrandom::u32().expect("the system has random numbers") as u16;
    let mut ttl = None;
    let mut buffer = vec![0; 65535];
    loop {
        tokio::select! {
            request = requests.recv() => {
                let Some(request) = request else { return };
                if ttl != Some(request.ttl) {
                    ttl = Some(request.ttl);
                    let _ = socket.set_ttl(request.ttl.into());
                }
                let message = packet::ping_request(own_ident, request.seq, &request.data);
                if let Err(error) = socket.send(&message).await {
                    crate::detail!("ping {dst}: {error}");
                }
            }
            length = socket.recv(&mut buffer) => match length {
                Ok(length) => {
                    if let Some((seq, data)) = read_reply(&buffer[..length], own_ident) {
                        reply(&link, dst, ident, seq, data).await;
                    }
                }
                Err(error) => crate::detail!("ping {dst}: {error}"),
            },
            () = tokio::time::sleep(IDLE) => return,
        }
    }
}

/// Opens a socket that sends pings to one address and only receives replies to them.
///
/// This socket type exists for programs without rights. Some Linux systems limit it to certain
/// groups, in `net.ipv4.ping_group_range`.
#[cfg(unix)]
fn open(dst: Ipv4Addr) -> std::io::Result<tokio::net::UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::ICMPV4))?;
    socket.set_nonblocking(true)?;
    socket.connect(&std::net::SocketAddr::from((dst, 0)).into())?;
    // It behaves like a UDP socket, and tokio has no type of its own for it.
    let socket = tokio::net::UdpSocket::from_std(socket.into())?;
    crate::net::allow_large_packets(&socket);
    Ok(socket)
}

/// Returns the sequence number and the data of a reply to this socket.
#[cfg(unix)]
fn read_reply(mut message: &[u8], own_ident: u16) -> Option<(u16, &[u8])> {
    // macOS puts the IP header in front, and Linux does not.
    if message.first()? >> 4 == 4 {
        message = message.get(usize::from(message[0] & 0x0f) * 4..)?;
    }
    let [0, 0, _, _, i1, i2, s1, s2, data @ ..] = message else {
        return None;
    };
    // macOS also delivers the replies to every other program that pings the same address.
    if cfg!(target_os = "macos") && u16::from_be_bytes([*i1, *i2]) != own_ident {
        return None;
    }
    Some((u16::from_be_bytes([*s1, *s2]), data))
}

/// Relays the pings that one program sends to one address.
///
/// Raw sockets need administrator rights on Windows. `IcmpSendEcho` does not. It uses one
/// identifier for the whole system. It also blocks, so each ping needs a thread while it waits.
#[cfg(windows)]
pub async fn relay(dst: Ipv4Addr, ident: u16, mut requests: mpsc::Receiver<Request>, link: Link) {
    /// How many pings may wait for a reply, over all flows and clients.
    static WAITING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);

    let mut pings = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            request = requests.recv() => {
                let Some(Request { seq, ttl, data }) = request else { return };
                let Ok(permit) = WAITING.try_acquire() else { continue };
                pings.spawn_blocking(move || {
                    let _permit = permit;
                    (seq, send_and_wait(dst, ttl, &data))
                });
            }
            Some(Ok((seq, result))) = pings.join_next() => match result {
                Ok(data) => reply(&link, dst, ident, seq, &data).await,
                // No reply is the normal way for a ping to fail, so there is nothing to send.
                Err(error) => crate::detail!("ping {dst}: {error}"),
            },
            () = tokio::time::sleep(IDLE * 2) => return,
        }
    }
}

#[cfg(windows)]
fn send_and_wait(dst: Ipv4Addr, ttl: u8, payload: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io;
    use std::ptr;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        ICMP_ECHO_REPLY, IP_OPTION_INFORMATION, IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho,
    };

    let size = u16::try_from(payload.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let options = IP_OPTION_INFORMATION {
        Ttl: ttl,
        Tos: 0,
        Flags: 0,
        OptionsSize: 0,
        OptionsData: ptr::null_mut(),
    };
    // The reply holds a structure, the data, and room that the system asks for: 8 bytes for an
    // error message and 16 for an I/O status block. u64 gives it the alignment it needs.
    let bytes = size_of::<ICMP_ECHO_REPLY>() + payload.len() + 8 + 16;
    let mut buffer = vec![0u64; bytes.div_ceil(8)];

    // SAFETY: every pointer refers to memory that outlives the call, with its true size. The reply
    // is only read when the call reports one, and its data pointer lies inside `buffer`.
    unsafe {
        let handle = IcmpCreateFile();
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let replies = IcmpSendEcho(
            handle,
            u32::from_ne_bytes(dst.octets()),
            payload.as_ptr().cast(),
            size,
            &options,
            buffer.as_mut_ptr().cast(),
            (buffer.len() * 8) as u32,
            IDLE.as_millis() as u32,
        );
        let error = io::Error::last_os_error();
        IcmpCloseHandle(handle);
        if replies == 0 {
            return Err(error);
        }
        let reply = &*buffer.as_ptr().cast::<ICMP_ECHO_REPLY>();
        if reply.Status != 0 {
            return Err(io::Error::other(format!("ping status {}", reply.Status)));
        }
        let data = std::slice::from_raw_parts(reply.Data.cast::<u8>(), usize::from(reply.DataSize));
        Ok(data.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::Out;
    use crate::server::MAX_PACKET;
    use crate::session::GATEWAY;
    use smoltcp::phy::ChecksumCapabilities;
    use smoltcp::wire::{Icmpv4Packet, Icmpv4Repr, Ipv4Packet};

    /// A program in a container that pings this PC.
    struct Program {
        ident: u16,
        requests: mpsc::Sender<Request>,
        replies: mpsc::Receiver<Out>,
        relay: tokio::task::JoinHandle<()>,
    }

    impl Program {
        fn start(ident: u16) -> Self {
            let (out, replies) = mpsc::channel(8);
            let link = Link {
                out,
                gateway: GATEWAY,
                mtu: MAX_PACKET,
                start: std::time::Instant::now(),
            };
            let (requests, receiver) = mpsc::channel(QUEUE);
            Program {
                ident,
                requests,
                replies,
                relay: tokio::spawn(relay(Ipv4Addr::LOCALHOST, ident, receiver, link)),
            }
        }

        async fn send(&self, seq: u16, data: &[u8]) {
            let request = Request {
                seq,
                ttl: 64,
                data: Bytes::copy_from_slice(data),
            };
            self.requests.send(request).await.unwrap();
        }

        async fn expect_reply(&mut self, seq_no: u16, data: &[u8]) {
            let Some(Out::Packet(packet)) = self.replies.recv().await else {
                panic!("no reply");
            };
            let ip = Ipv4Packet::new_checked(&packet[..]).unwrap();
            assert_eq!(ip.src_addr(), Ipv4Addr::LOCALHOST);
            assert_eq!(ip.dst_addr(), CLIENT);
            let icmp = Icmpv4Packet::new_checked(ip.payload()).unwrap();
            assert_eq!(
                Icmpv4Repr::parse(&icmp, &ChecksumCapabilities::default()).unwrap(),
                Icmpv4Repr::EchoReply {
                    ident: self.ident,
                    seq_no,
                    data
                }
            );
        }
    }

    #[tokio::test]
    async fn pings_this_pc() {
        let mut program = Program::start(77);
        for (seq, size) in [(1, 0), (2, 56), (500, 60_000)] {
            let data = vec![seq as u8; size];
            program.send(seq, &data).await;
            program.expect_reply(seq, &data).await;
        }
        drop(program.requests);
        program.relay.await.unwrap();
    }

    /// Each one only gets the replies to its own pings.
    #[tokio::test]
    async fn two_programs_ping_the_same_address() {
        let mut programs = [Program::start(1), Program::start(2)];
        for seq in 1..=3 {
            for program in &programs {
                program.send(seq, &[program.ident as u8]).await;
            }
            for program in &mut programs {
                program.expect_reply(seq, &[program.ident as u8]).await;
            }
        }
        for program in &mut programs {
            assert!(program.replies.try_recv().is_err(), "one reply too many");
        }
    }
}
