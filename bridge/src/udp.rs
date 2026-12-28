//! Relays UDP. There is no connection to end, so this works on packets directly.

use std::collections::HashMap;
use std::io;
use std::net::{SocketAddr, SocketAddrV4};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until};

use crate::link::Link;
use crate::packet::{self, unreachable};
use crate::{net, session};

/// How long to keep a quiet flow. RFC 4787 asks for at least two minutes.
const IDLE: Duration = Duration::from_secs(120);
/// A DNS exchange is over after one answer.
const IDLE_DNS: Duration = Duration::from_secs(10);

/// How many packets may wait for one flow. When more arrive, they are dropped.
pub const QUEUE: usize = 256;

/// Relays between a port on the client and one address outside.
pub async fn outgoing(
    client: SocketAddrV4,
    dst: SocketAddrV4,
    mut packets: mpsc::Receiver<Bytes>,
    link: Link,
) {
    let socket = match net::udp_to(dst.into()) {
        Ok(socket) => socket,
        Err(error) => {
            crate::detail!("udp {dst}: {error}");
            if let Some(packet) = packets.recv().await {
                let error = packet::icmp_unreachable(link.gateway, &packet, unreachable::NETWORK);
                link.send(error).await;
            }
            return;
        }
    };
    let idle = if dst.port() == 53 { IDLE_DNS } else { IDLE };
    let mut deadline = Instant::now() + idle;
    let mut buffer = vec![0; 65535];
    let mut last = Bytes::new();
    loop {
        let result = tokio::select! {
            packet = packets.recv() => {
                let Some(packet) = packet else { return };
                last = packet;
                socket.send(packet::udp_payload(&last)).await.map(|_| ())
            }
            result = socket.recv(&mut buffer) => match result {
                Ok(length) => {
                    if length <= packet::max_udp_payload(link.mtu) {
                        link.send(packet::udp(dst, client, &buffer[..length])).await;
                    }
                    Ok(())
                }
                Err(error) => Err(error),
            },
            () = sleep_until(deadline) => return,
        };
        match result {
            Ok(()) => deadline = Instant::now() + idle,
            // An earlier packet reached a closed port. Pass that on. Windows calls this a reset.
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionReset
                ) =>
            {
                if !last.is_empty() {
                    let error = packet::icmp_unreachable(*dst.ip(), &last, unreachable::PORT);
                    link.send(error).await;
                }
            }
            Err(error) if net::is_unreachable(&error) && !last.is_empty() => {
                let error = packet::icmp_unreachable(link.gateway, &last, unreachable::HOST);
                link.send(error).await;
            }
            Err(error) => crate::detail!("udp {dst}: {error}"),
        }
    }
}

/// A program on the PC that sent its first packet to a published port.
pub struct Arrival {
    pub client_port: u16,
    pub socket: Arc<UdpSocket>,
    pub peer: SocketAddr,
    /// Everything that the program sends, starting with the first packet.
    pub data: mpsc::Receiver<Vec<u8>>,
}

/// Receives packets at a published port, and reports each new sender.
pub async fn listen(socket: UdpSocket, client_port: u16, arrivals: mpsc::Sender<session::Arrival>) {
    let socket = Arc::new(socket);
    let mut senders: HashMap<SocketAddr, mpsc::Sender<Vec<u8>>> = HashMap::new();
    let mut buffer = vec![0; 65535];
    loop {
        // An error here belongs to an earlier reply that found a closed port.
        let Ok((length, peer)) = socket.recv_from(&mut buffer).await else {
            tokio::task::yield_now().await;
            continue;
        };
        let mut data = buffer[..length].to_vec();
        if let Some(sender) = senders.get(&peer) {
            match sender.try_send(data) {
                Err(mpsc::error::TrySendError::Closed(unsent)) => data = unsent,
                _ => continue,
            }
        }
        senders.retain(|_, sender| !sender.is_closed());
        let (sender, receiver) = mpsc::channel(QUEUE);
        let _ = sender.try_send(data);
        senders.insert(peer, sender);
        let arrival = Arrival {
            client_port,
            socket: socket.clone(),
            peer,
            data: receiver,
        };
        let _ = arrivals.send(session::Arrival::Udp(arrival)).await;
    }
}

/// Relays between a program on the PC and the client, through a published port.
pub async fn incoming(
    mut arrival: Arrival,
    gateway: SocketAddrV4,
    client: SocketAddrV4,
    mut packets: mpsc::Receiver<Bytes>,
    link: Link,
) {
    let mut deadline = Instant::now() + IDLE;
    loop {
        tokio::select! {
            data = arrival.data.recv() => {
                let Some(data) = data else { return };
                if data.len() <= packet::max_udp_payload(link.mtu) {
                    link.send(packet::udp(gateway, client, &data)).await;
                }
            }
            packet = packets.recv() => {
                let Some(packet) = packet else { return };
                let _ = arrival.socket.send_to(packet::udp_payload(&packet), arrival.peer).await;
            }
            () = sleep_until(deadline) => return,
        }
        deadline = Instant::now() + IDLE;
    }
}
