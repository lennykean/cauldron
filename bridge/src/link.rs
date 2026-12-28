//! Outbound queue for one bridge client.

use std::net::Ipv4Addr;

use smoltcp::time::Instant;
use tokio::sync::mpsc;

/// A bounded queue limits memory use when a client reads slowly.
/// Socket tasks can wait for space. When the queue is full, the
/// session's packet handler drops immediate replies.
pub const QUEUE: usize = 64;

/// Packets and control messages share one WebSocket writer.
pub enum Out {
    Packet(Vec<u8>),
    Text(String),
    Close(u16, String),
}

/// TCP and UDP connections share the queue through clones of this link.
#[derive(Clone)]
pub struct Link {
    pub out: mpsc::Sender<Out>,
    pub gateway: Ipv4Addr,
    pub mtu: usize,
    /// smoltcp counts time from here.
    pub start: std::time::Instant,
}

impl Link {
    pub fn now(&self) -> Instant {
        Instant::from_micros(self.start.elapsed().as_micros() as i64)
    }

    /// Waits for queue space in the calling task.
    pub async fn send(&self, packet: Vec<u8>) {
        // A send fails only when the writer has closed the receiver.
        let _ = self.out.send(Out::Packet(packet)).await;
    }

    /// The session handles incoming packets for every connection.
    /// Waiting here would hold up unrelated traffic.
    pub fn send_or_drop(&self, packet: Vec<u8>) {
        let _ = self.out.try_send(Out::Packet(packet));
    }
}
