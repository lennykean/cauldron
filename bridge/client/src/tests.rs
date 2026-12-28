//! Tests the link against a second one, which plays the bridge and the servers behind it.

use std::net::{Ipv4Addr, SocketAddrV4};

use smoltcp::time::{Duration, Instant};
use smoltcp::wire::IpProtocol;

use crate::link::{Link, Next, Page};
use crate::packet::{self, Undelivered};
use crate::tcp::{Flow, failure, state};

const CLIENT: Ipv4Addr = Ipv4Addr::new(10, 228, 53, 2);
const SERVER: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 1);
const MTU: usize = 65535;
/// Our end of the ICMP numbers.
const PROHIBITED: u8 = 13;

#[derive(Default)]
struct Notes {
    sent: Vec<Vec<u8>>,
    changed: Vec<u32>,
    accepted: Vec<(u32, Flow)>,
    datagrams: Vec<(SocketAddrV4, u16, Vec<u8>)>,
    pongs: Vec<(Ipv4Addr, u16, u16)>,
    undelivered: Vec<(IpProtocol, u16, SocketAddrV4, u8)>,
}

impl Page for Notes {
    fn send(&mut self, packet: &[u8]) {
        self.sent.push(packet.to_vec());
    }
    fn changed(&mut self, id: u32) {
        self.changed.push(id);
    }
    fn accepted(&mut self, id: u32, flow: Flow) {
        self.accepted.push((id, flow));
    }
    fn datagram(&mut self, from: SocketAddrV4, port: u16, data: &[u8]) {
        self.datagrams.push((from, port, data.to_vec()));
    }
    fn pong(&mut self, from: Ipv4Addr, ident: u16, seq: u16) {
        self.pongs.push((from, ident, seq));
    }
    fn undelivered(&mut self, what: &Undelivered) {
        self.undelivered
            .push((what.protocol, what.port, what.to, what.code));
    }
}

type Side = Link<Notes>;
type Judge = Box<dyn FnMut(&[u8]) -> bool>;

struct Pair {
    client: Side,
    server: Side,
    now: Instant,
    /// Loses every packet to the server for which this returns true.
    loses: Judge,
}

impl Pair {
    fn new() -> Self {
        let now = Instant::from_millis(1000);
        let mut server = Link::new(Notes::default(), SERVER, MTU, 7, now);
        server.open_port(80);
        Pair {
            client: Link::new(Notes::default(), CLIENT, MTU, 3, now),
            server,
            now,
            loses: Box::new(|_| false),
        }
    }

    /// Passes packets back and forth until nobody has anything to say.
    fn run(&mut self) {
        for _ in 0..10_000 {
            self.client.flush(self.now, usize::MAX);
            self.server.flush(self.now, usize::MAX);
            let up = std::mem::take(&mut self.client.page.sent);
            let down = std::mem::take(&mut self.server.page.sent);
            if up.is_empty() && down.is_empty() {
                return;
            }
            // Each packet gets its answer at once, so the other one can already be on its way.
            for packet in up.iter().filter(|packet| !(self.loses)(packet)) {
                self.server.receive(packet, self.now);
                self.server.flush(self.now, usize::MAX);
            }
            for packet in &down {
                self.client.receive(packet, self.now);
                self.client.flush(self.now, usize::MAX);
            }
        }
        panic!("the two sides never stop talking");
    }

    fn wait(&mut self, time: Duration) {
        self.now += time;
        self.run();
    }

    /// Opens a connection. Returns its numbers on both sides.
    fn connect(&mut self) -> (u32, u32) {
        let id = self.client.connect(to(80), self.now).unwrap();
        self.run();
        assert_ne!(self.client.state(id) & state::OPEN, 0);
        let (accepted, (from, port)) = self.server.page.accepted.pop().unwrap();
        assert_eq!((from.port(), port), (self.client.port(id), 80));
        (id, accepted)
    }
}

fn to(port: u16) -> SocketAddrV4 {
    SocketAddrV4::new(SERVER, port)
}

/// Data in which every part looks different.
fn pattern(length: usize) -> Vec<u8> {
    (0..length)
        .map(|i| (i ^ (i >> 8) ^ (i >> 16)) as u8)
        .collect()
}

/// Writes as much as there is room for.
fn write(side: &mut Side, id: u32, data: &[u8]) -> usize {
    let mut position = 0;
    loop {
        let count = side.write(id, |space| {
            let count = space.len().min(data.len() - position);
            space[..count].copy_from_slice(&data[position..position + count]);
            count
        });
        position += count;
        if count == 0 || position == data.len() {
            return position;
        }
    }
}

fn read_all(side: &mut Side, id: u32, into: &mut Vec<u8>) {
    while side.state(id) & state::DATA != 0 {
        side.read(id, usize::MAX, |data| into.extend_from_slice(data));
    }
}

fn failure(side: &Side, id: u32) -> u32 {
    side.state(id) >> state::FAILURE_SHIFT
}

#[test]
fn data_goes_both_ways_at_once() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    let (up, down) = (pattern(5_000_000), pattern(7_000_001));
    let (mut sent, mut answered) = (0, 0);
    let (mut at_server, mut at_client) = (Vec::new(), Vec::new());
    while at_server.len() < up.len() || at_client.len() < down.len() {
        sent += write(&mut pair.client, near, &up[sent..]);
        answered += write(&mut pair.server, far, &down[answered..]);
        pair.run();
        read_all(&mut pair.server, far, &mut at_server);
        read_all(&mut pair.client, near, &mut at_client);
    }
    assert!(at_server == up && at_client == down, "the data changed");
}

#[test]
fn an_echo_never_waits_for_a_timer() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    let data = pattern(20_000_003);
    let (mut sent, mut back) = (0, Vec::new());
    // What the server has read, and not written back yet. It reads nothing else before that.
    let mut held = Vec::new();
    while back.len() < data.len() {
        let before = (sent, back.len());
        sent += write(&mut pair.client, near, &data[sent..]);
        if held.is_empty() {
            pair.server
                .read(far, 100_000, |data| held.extend_from_slice(data));
        }
        let count = write(&mut pair.server, far, &held);
        held.drain(..count);
        // The client is slow, so all buffers fill up.
        pair.client
            .read(near, 77_777, |data| back.extend_from_slice(data));
        pair.run();
        assert_ne!((sent, back.len()), before, "it hangs");
    }
    assert!(back == data, "the data changed");
}

#[test]
fn each_direction_ends_on_its_own() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    write(&mut pair.client, near, b"question");
    pair.client.finish(near);
    pair.run();
    let mut question = Vec::new();
    assert_eq!(pair.server.state(far) & state::END, 0, "there is data");
    read_all(&mut pair.server, far, &mut question);
    assert_eq!(question, b"question");
    assert_ne!(pair.server.state(far) & state::END, 0);
    assert_eq!(pair.client.state(near) & (state::END | state::OVER), 0);

    // Long after that, the other direction still works.
    pair.wait(Duration::from_secs(1000));
    write(&mut pair.server, far, b"answer");
    pair.server.finish(far);
    pair.run();
    let mut answer = Vec::new();
    read_all(&mut pair.client, near, &mut answer);
    assert_eq!(answer, b"answer");
    for (side, id) in [(&mut pair.client, near), (&mut pair.server, far)] {
        assert_eq!(side.state(id), state::OPEN | state::END | state::OVER);
        side.release(id);
        assert_eq!(side.state(id), 0);
    }
    pair.run();
}

#[test]
fn a_connection_can_end_with_data_that_nobody_has_read() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    write(&mut pair.server, far, b"the rest");
    pair.server.finish(far);
    pair.client.finish(near);
    pair.run();
    assert_eq!(
        pair.client.state(near),
        state::OPEN | state::DATA | state::OVER
    );
    // The same ports can be in use again by now.
    let flow = (to(80), pair.client.port(near));
    pair.client.release(near);
    let (again, _) = pair.connect();
    assert_ne!((to(80), pair.client.port(again)), flow);
    assert_eq!(failure(&pair.client, again), 0);
}

#[test]
fn a_closed_port_refuses() {
    let mut pair = Pair::new();
    let id = pair.client.connect(to(81), pair.now).unwrap();
    pair.run();
    assert_eq!(failure(&pair.client, id), failure::REFUSED);
    assert_ne!(pair.client.state(id) & state::OVER, 0);
    assert_eq!(pair.client.page.changed.last(), Some(&id));

    // A port that was open before.
    pair.connect();
    pair.server.close_port(80);
    let id = pair.client.connect(to(80), pair.now).unwrap();
    pair.run();
    assert_eq!(failure(&pair.client, id), failure::REFUSED);
}

#[test]
fn breaking_a_connection_reaches_the_other_side() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    write(&mut pair.client, near, b"last words");
    pair.run();
    pair.client.release(near);
    pair.run();
    assert_eq!(failure(&pair.server, far), failure::RESET);
    // What arrived before can still be read, as on Linux.
    let mut data = Vec::new();
    read_all(&mut pair.server, far, &mut data);
    assert_eq!(data, b"last words");

    let (near, far) = pair.connect();
    pair.server.release(far);
    pair.run();
    assert_eq!(failure(&pair.client, near), failure::RESET);
}

#[test]
fn giving_up_reaches_the_other_side_too() {
    let mut pair = Pair::new();
    let id = pair.client.connect(to(80), pair.now).unwrap();
    pair.client.flush(pair.now, usize::MAX);
    let first = pair.client.page.sent.pop().unwrap();
    pair.client.release(id);
    pair.server.receive(&first, pair.now);
    pair.run();
    assert_eq!(pair.server.page.accepted, []);
    assert_eq!(pair.client.flush(pair.now, usize::MAX), Next::Never);
    assert_eq!(pair.server.flush(pair.now, usize::MAX), Next::Never);
}

#[test]
fn a_reader_that_stops_holds_up_only_its_own_connection() {
    let mut pair = Pair::new();
    let (slow, slow_far) = pair.connect();
    let (quick, quick_far) = pair.connect();
    let data = pattern(3_000_000);
    let mut sent = 0;
    for _ in 0..100 {
        sent += write(&mut pair.server, slow_far, &data[sent..]);
        pair.run();
    }
    // One buffer on each side. TCP counts large windows in steps of 32 bytes.
    let most = (1024 + 512) * 1024;
    assert!((most - 64..=most).contains(&sent), "{sent}");

    write(&mut pair.server, quick_far, b"hello");
    pair.run();
    let mut answer = Vec::new();
    read_all(&mut pair.client, quick, &mut answer);
    assert_eq!(answer, b"hello");

    let mut received = Vec::new();
    while received.len() < data.len() {
        read_all(&mut pair.client, slow, &mut received);
        sent += write(&mut pair.server, slow_far, &data[sent..]);
        // A window that opens is announced, or this would never end.
        pair.run();
    }
    assert!(received == data, "the data changed");
}

#[test]
fn nobody_has_to_read_what_is_ignored() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    write(&mut pair.server, far, b"some");
    pair.run();
    pair.client.ignore(near);
    let data = pattern(5_000_000);
    let mut sent = 0;
    while sent < data.len() {
        sent += write(&mut pair.server, far, &data[sent..]);
        pair.run();
    }
    pair.server.finish(far);
    pair.run();
    assert_eq!(
        pair.client.state(near),
        state::OPEN | state::END | state::ROOM
    );
}

#[test]
fn lost_packets_are_sent_again() {
    let mut pair = Pair::new();
    let mut count = 0;
    pair.loses = Box::new(move |_| {
        count += 1;
        count % 3 == 0
    });
    let id = pair.client.connect(to(80), pair.now).unwrap();
    let data = pattern(3_000_000);
    let (mut sent, mut received) = (0, Vec::new());
    while received.len() < data.len() {
        // The bridge can only lose packets when its queue is full, so waiting is fine.
        pair.wait(Duration::from_millis(500));
        sent += write(&mut pair.client, id, &data[sent..]);
        if let Some(&(far, _)) = pair.server.page.accepted.first() {
            read_all(&mut pair.server, far, &mut received);
        }
        assert!(pair.now < Instant::from_secs(1000), "it takes too long");
    }
    assert!(received == data, "the data changed");
}

#[test]
fn silence_ends_an_attempt() {
    let mut pair = Pair::new();
    pair.loses = Box::new(|_| true);
    let id = pair.client.connect(to(80), pair.now).unwrap();
    pair.run();
    for _ in 0..74 {
        pair.wait(Duration::from_secs(1));
        assert_eq!(pair.client.state(id), 0);
    }
    pair.wait(Duration::from_secs(2));
    assert_eq!(
        pair.client.state(id),
        state::OVER | failure::TIMED_OUT << state::FAILURE_SHIFT
    );
}

/// What the bridge answers when it does not deliver a packet.
fn refusal(packet: &[u8], code: u8) -> Vec<u8> {
    use smoltcp::phy::ChecksumCapabilities;
    use smoltcp::wire::{Icmpv4Message, Icmpv4Packet, Ipv4Packet, Ipv4Repr};
    let quote = &packet[..packet.len().min(548)];
    let mut answer = vec![0; 28 + quote.len()];
    Ipv4Repr {
        src_addr: Ipv4Addr::new(10, 228, 53, 1),
        dst_addr: CLIENT,
        next_header: IpProtocol::Icmp,
        payload_len: 8 + quote.len(),
        hop_limit: 64,
    }
    .emit(
        &mut Ipv4Packet::new_unchecked(&mut answer[..]),
        &ChecksumCapabilities::default(),
    );
    let mut icmp = Icmpv4Packet::new_unchecked(&mut answer[20..]);
    icmp.set_msg_type(Icmpv4Message::DstUnreachable);
    icmp.set_msg_code(code);
    icmp.data_mut().copy_from_slice(quote);
    icmp.fill_checksum();
    answer
}

#[test]
fn a_refusal_says_why() {
    let mut pair = Pair::new();
    let id = pair.client.connect(to(80), pair.now).unwrap();
    pair.client.flush(pair.now, usize::MAX);
    let first = pair.client.page.sent.pop().unwrap();
    pair.client.receive(&refusal(&first, PROHIBITED), pair.now);
    assert_eq!(
        pair.client.state(id),
        state::OVER | (failure::UNREACHABLE + 13) << state::FAILURE_SHIFT
    );
    // Nothing goes on in the background.
    pair.wait(Duration::from_secs(100));
    assert_eq!(pair.client.flush(pair.now, usize::MAX), Next::Never);
    pair.client.release(id);

    // An open connection survives it.
    let (near, _) = pair.connect();
    write(&mut pair.client, near, b"hello");
    pair.client.flush(pair.now, usize::MAX);
    let packet = pair.client.page.sent[0].clone();
    pair.client.receive(&refusal(&packet, 1), pair.now);
    pair.run();
    assert_eq!(pair.client.state(near), state::OPEN | state::ROOM);
}

#[test]
fn datagrams_and_pings() {
    let mut pair = Pair::new();
    let data = pattern(MTU - 28);
    assert!(pair.client.send_datagram(5000, to(53), &data));
    assert!(!pair.client.send_datagram(5000, to(53), &pattern(MTU - 27)));
    pair.run();
    let (from, port, arrived) = pair.server.page.datagrams.pop().unwrap();
    assert_eq!((from, port), (SocketAddrV4::new(CLIENT, 5000), 53));
    assert!(arrived == data, "the data changed");

    // Both kinds of errors name what they are about.
    pair.client.send_datagram(5000, to(53), b"hello");
    pair.client.ping(SERVER, 77, 1);
    for packet in std::mem::take(&mut pair.client.page.sent) {
        pair.client.receive(&refusal(&packet, 3), pair.now);
    }
    assert_eq!(
        pair.client.page.undelivered,
        [
            (IpProtocol::Udp, 5000, to(53), 3),
            (IpProtocol::Icmp, 77, to(0), 3)
        ]
    );

    pair.client.ping(SERVER, 77, 2);
    let mut answer = pair.client.page.sent.pop().unwrap();
    answer[12..16].copy_from_slice(&SERVER.octets());
    answer[16..20].copy_from_slice(&CLIENT.octets());
    answer[20] = 0; // An echo reply.
    pair.client.receive(&answer, pair.now);
    assert_eq!(pair.client.page.pongs, [(SERVER, 77, 2)]);
}

#[test]
fn connections_take_turns_when_there_is_little_room() {
    let mut pair = Pair::new();
    let ids = [pair.connect(), pair.connect(), pair.connect()];
    // The first answer says how much may be on its way. Until then, it is 64 KB.
    for (id, _) in ids {
        write(&mut pair.client, id, b"hello");
    }
    pair.run();
    for (id, _) in ids {
        write(&mut pair.client, id, &pattern(400_000));
    }
    let mut order = Vec::new();
    for _ in 0..9 {
        // Room for a single packet, however large it is.
        assert_eq!(pair.client.flush(pair.now, 1), Next::WithRoom);
        let [packet] = &std::mem::take(&mut pair.client.page.sent)[..] else {
            panic!("not one packet");
        };
        let Some(packet::Received::Tcp { from, .. }) = packet::read(packet) else {
            panic!("not TCP");
        };
        assert_eq!(packet.len(), MTU);
        order.push(from.port());
    }
    assert_eq!(order[..3], order[3..6]);
    assert_eq!(order[..3], order[6..]);
    order.truncate(3);
    order.sort_unstable();
    order.dedup();
    assert_eq!(order.len(), 3);
    assert_eq!(pair.client.flush(pair.now, 0), Next::WithRoom);
    assert!(pair.client.page.sent.is_empty());
}

#[test]
fn idle_connections_need_no_timer() {
    let mut pair = Pair::new();
    let ids: Vec<_> = (0..100).map(|_| pair.connect()).collect();
    for &(near, far) in &ids {
        write(&mut pair.client, near, b"ping");
        write(&mut pair.server, far, b"pong");
    }
    pair.run();
    // The time limits of the exchange above may still run, but nothing follows them.
    pair.wait(Duration::from_secs(100));
    assert_eq!(pair.client.flush(pair.now, usize::MAX), Next::Never);
    assert_eq!(pair.client.state(ids[50].0) & state::OVER, 0);
}

#[test]
fn there_is_a_limit_for_connections() {
    let mut pair = Pair::new();
    let ids: Vec<_> = (0..2048)
        .map(|_| pair.client.connect(to(80), pair.now).unwrap())
        .collect();
    assert_eq!(pair.client.connect(to(80), pair.now), None);
    pair.run();
    assert!(
        ids.iter()
            .all(|&id| pair.client.state(id) & state::OPEN != 0)
    );
    pair.client.release(ids[0]);
    pair.run();
    assert!(pair.client.connect(to(80), pair.now).is_some());
}

/// Every change of a single byte, and every end that is too early.
#[test]
fn damaged_packets_do_no_harm() {
    let mut pair = Pair::new();
    let (near, far) = pair.connect();
    write(&mut pair.server, far, b"data");
    pair.server.flush(pair.now, usize::MAX);
    pair.server
        .send_datagram(80, SocketAddrV4::new(CLIENT, 9), b"x");
    pair.server.ping(CLIENT, 1, 1);
    let mut packets = std::mem::take(&mut pair.server.page.sent);
    packets.push(refusal(&packets[0], 1));
    for packet in packets {
        for at in 0..packet.len() {
            for value in 0..=255 {
                let mut changed = packet.clone();
                changed[at] = value;
                let mut victim = Pair::new();
                victim.client.open_port(80);
                victim.client.receive(&changed, victim.now);
                victim.client.flush(victim.now, usize::MAX);
                pair.client.receive(&changed, pair.now);
            }
            pair.client.receive(&packet[..at], pair.now);
        }
    }
    pair.client.release(near);
    pair.client.flush(pair.now, usize::MAX);
}
