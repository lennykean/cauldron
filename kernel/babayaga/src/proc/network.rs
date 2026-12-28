//! `/proc/net`: what `netstat`, `ss`, `lsof` and `route` show. Everybody sees the network of
//! the container.
//!
//! Gossamer counts what goes through each interface. It has no packets that could get lost or
//! come twice, so the counters for that are 0.

use super::*;
use crate::gossamer::address::{Endpoint, Ip};
use crate::gossamer::interfaces::{self, Interface};
use crate::gossamer::netlink::each_link;
use crate::gossamer::shared::Shared;
use crate::gossamer::socket::{Family, Protocol, Socket};
use crate::gossamer::traffic::{self, Count};

pub const LINES: &[Line] = &[
    Line::directory(""),
    Line::fixed("arp", "IP address       HW type     Flags       HW address            Mask     Device\n"),
    Line::text("dev", totals),
    Line::text("dev_mcast", groups_of_links),
    Line::text("fib_trie", route_tree),
    Line::fixed("icmp", UDP_HEADER),
    Line::fixed("icmp6", TCP6_HEADER_WITH_DROPS),
    Line::fixed("if_inet6", "00000000000000000000000000000001 01 80 10 80       lo\n"),
    Line::text("igmp", groups),
    Line::fixed("ipv6_route", ROUTES6),
    Line::directory("netfilter").with(0o555),
    Line::text("netlink", netlink),
    Line::fixed("netstat", MORE_COUNTERS),
    Line::fixed("packet", "sk               RefCnt Type Proto  Iface R Rmem   User   Inode\n"),
    Line::fixed("protocols", PROTOCOLS),
    Line::fixed("psched", "000003e8 00000040 000f4240 3b9aca00\n"),
    Line::fixed(
        "ptype",
        "Type Device      Function\n0800          ip_rcv\n0806          arp_rcv\n86dd          ipv6_rcv\n",
    ),
    Line::fixed("raw", RAW_HEADER),
    Line::fixed("raw6", TCP6_HEADER_WITH_DROPS),
    Line::text("route", routes),
    Line::fixed("rt6_stats", "0001 0001 0000 0001 0000 0000 0000\n"),
    Line::text("snmp", counters),
    Line::fixed("snmp6", "Ip6InReceives                   \t0\nIp6OutRequests                  \t0\n"),
    Line::text("sockstat", counts),
    Line::text("sockstat6", counts6),
    Line::text("softnet_stat", soft_interrupts),
    Line::text("tcp", |about, text| connections(about, Family::Ip4, text)),
    Line::text("tcp6", |about, text| connections(about, Family::Ip6, text)),
    Line::text("udp", |about, text| receivers(about, Family::Ip4, text)),
    Line::text("udp6", |about, text| receivers(about, Family::Ip6, text)),
    Line::fixed("udplite", UDP_HEADER),
    Line::fixed("udplite6", TCP6_HEADER_WITH_DROPS),
    Line::text("unix", unix),
];
const _: () = assert!(is_valid(LINES));

/// Every socket of the container, one after the other. New ones may be left out.
fn each_socket(about: &About, mut each: impl FnMut(&Socket)) {
    let sockets = &about.container.stack().sockets;
    let mut last: Option<Shared<Socket>> = None;
    while let Some(socket) = sockets.next(last.as_deref()) {
        each(&socket);
        last = Some(socket);
    }
}

// --- TCP and UDP ------------------------------------------------------------------------

/// The columns are as wide as the longest line can get.
fn pad(text: &mut Text, start: usize, width: usize) {
    let len = text.bytes().len() - start;
    text.add(&[b' '; 160][..width.saturating_sub(len)]);
    text.add(b"\n");
}

/// Addresses are numbers of 32 bits, printed as a PC with this byte order reads them.
fn add_endpoint(endpoint: Endpoint, family: Family, text: &mut Text) {
    let Ip(bytes) = endpoint.ip;
    let words = if family == Family::Ip4 { &bytes[12..] } else { &bytes[..] };
    for word in words.chunks_exact(4) {
        put!(text, "{:08X}", u32::from_le_bytes([word[0], word[1], word[2], word[3]]));
    }
    put!(text, ":{:04X} ", endpoint.port);
}

/// What `0.0.0.0:0` is for a family.
fn nobody(family: Family) -> Endpoint {
    if family == Family::Ip4 { Endpoint::NONE4 } else { Endpoint::NONE6 }
}

/// Linux's numbers for the states of a TCP connection.
const LISTENING: u8 = 10;
const CLOSED: u8 = 7;

/// First those that listen, and then the connections, as on Linux.
fn connections(about: &About, family: Family, text: &mut Text) -> Result<()> {
    const WIDTH: usize = 149;
    if family == Family::Ip4 {
        text.add(b"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode");
        pad(text, 0, WIDTH);
    } else {
        text.add(b"  sl  local_address                         remote_address                        ");
        text.add(b"st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
    }
    let mut number = 0;
    for wants_listening in [true, false] {
        each_socket(about, |socket| {
            if socket.protocol != Protocol::Tcp || socket.family != family {
                return;
            }
            let state = socket.connection_state();
            if state == CLOSED || (state == LISTENING) != wants_listening {
                return;
            }
            let start = text.bytes().len();
            let [sent, received] = socket.waiting_bytes();
            let (local, remote) = socket.endpoints();
            put!(text, "{number:4}: ");
            add_endpoint(local, family, text);
            add_endpoint(remote.unwrap_or(nobody(family)), family, text);
            put!(text, "{state:02X} {sent:08X}:{received:08X} 00:00000000 00000000 ");
            put!(text, "{:5} {:8} {} ", socket.creator.uid, 0, socket.file_number());
            text.add(if wants_listening {
                b"1 0000000000000000 100 0 0 10 0"
            } else {
                b"1 0000000000000000 20 4 30 10 -1"
            });
            if family == Family::Ip4 {
                pad(text, start, WIDTH)
            } else {
                text.add(b"\n")
            }
            number += 1;
        });
    }
    Ok(())
}

const UDP_HEADER: &str = "   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  \
timeout inode ref pointer drops            \n";
const RAW_HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  \
timeout inode ref pointer drops\n";
const TCP6_HEADER_WITH_DROPS: &str = "  sl  local_address                         \
remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref \
pointer drops\n";

/// Sockets for UDP that have a port.
fn receivers(about: &About, family: Family, text: &mut Text) -> Result<()> {
    text.add(if family == Family::Ip4 { UDP_HEADER } else { TCP6_HEADER_WITH_DROPS }.as_bytes());
    each_socket(about, |socket| {
        let (local, remote) = socket.endpoints();
        if socket.protocol != Protocol::Udp || socket.family != family || local.port == 0 {
            return;
        }
        let start = text.bytes().len();
        let [sent, received] = socket.waiting_bytes();
        // Linux shows the place in its table, which depends on the port.
        put!(text, "{:5}: ", local.port % 4096);
        add_endpoint(local, family, text);
        add_endpoint(remote.unwrap_or(nobody(family)), family, text);
        let state = if remote.is_some() { 1 } else { CLOSED };
        put!(text, "{state:02X} {sent:08X}:{received:08X} 00:00000000 00000000 ");
        put!(text, "{:5} {:8} {} ", socket.creator.uid, 0, socket.file_number());
        text.add(b"2 0000000000000000 0");
        if family == Family::Ip4 { pad(text, start, 127) } else { text.add(b"\n") }
    });
    Ok(())
}

fn count(about: &About, is_wanted: impl Fn(&Socket) -> bool) -> u32 {
    let mut count = 0;
    each_socket(about, |socket| count += is_wanted(socket) as u32);
    count
}

fn has_connection(socket: &Socket) -> bool {
    socket.protocol == Protocol::Tcp && ![LISTENING, CLOSED].contains(&socket.connection_state())
}

fn counts(about: &About, text: &mut Text) -> Result<()> {
    let of = |protocol, family| count(about, |socket| socket.protocol == protocol && socket.family == family);
    let tcp = of(Protocol::Tcp, Family::Ip4);
    put!(text, "sockets: used {}\n", count(about, |socket| socket.file_number() != 0));
    put!(
        text,
        "TCP: inuse {tcp} orphan 0 tw 0 alloc {tcp} mem 0\nUDP: inuse {} mem 0\n",
        of(Protocol::Udp, Family::Ip4)
    );
    text.put_str("UDPLITE: inuse 0\nRAW: inuse 0\nFRAG: inuse 0 memory 0\n")
}

fn counts6(about: &About, text: &mut Text) -> Result<()> {
    let of = |protocol| count(about, |socket| socket.protocol == protocol && socket.family == Family::Ip6);
    put!(text, "TCP6: inuse {}\nUDP6: inuse {}\n", of(Protocol::Tcp), of(Protocol::Udp));
    text.put_str("UDPLITE6: inuse 0\nRAW6: inuse 0\nFRAG6: inuse 0 memory 0\n")
}

// --- Other sockets ----------------------------------------------------------------------

fn unix(about: &About, text: &mut Text) -> Result<()> {
    text.add(b"Num       RefCount Protocol Flags    Type St Inode Path\n");
    each_socket(about, |socket| {
        if socket.protocol != Protocol::Unix {
            return;
        }
        let is_connected = socket.side().is_some();
        let flags = if socket.is_listening() { 0x10000 } else { 0 };
        put!(text, "0000000000000000: {:08X} 00000000 {flags:08X} ", 2 + is_connected as u32);
        let state = if is_connected { 3 } else { 1 };
        put!(text, "{:04X} {state:02X} {:5}", socket.style as u32, socket.file_number());
        let name = socket.state.lock().name.clone();
        if let Some(name) = name {
            text.add(b" ");
            // Names that are not files begin with a zero byte, and can have more of them.
            name.address.text().iter().for_each(|&byte| text.add(&[if byte == 0 { b'@' } else { byte }]));
        }
        text.add(b"\n");
    });
    Ok(())
}

fn netlink(about: &About, text: &mut Text) -> Result<()> {
    text.add(b"sk               Eth Pid        Groups   Rmem     Wmem     Dump  Locks    Drops    Inode\n");
    let mut add = |number: u32, groups: u32, received: usize, inode: u32| {
        put!(
            text,
            "0000000000000000 0   {number:<10} {groups:08x} {received:<8} 0        0     2        0        "
        );
        put!(text, "{inode:<8}\n");
    };
    // The one of the kernel, which answers.
    add(0, 0, 0, 0);
    each_socket(about, |socket| {
        if socket.protocol == Protocol::Netlink {
            let [number, groups] = socket.state.lock().netlink;
            add(number, groups, socket.available(), socket.file_number());
        }
    });
    Ok(())
}

// --- Interfaces and routes --------------------------------------------------------------

fn totals(about: &About, text: &mut Text) -> Result<()> {
    text.add(b"Inter-|   Receive                                                |  Transmit\n");
    text.add(b" face |bytes    packets errs drop fifo frame compressed multicast");
    text.add(b"|bytes    packets errs drop fifo colls carrier compressed\n");
    each_link(about.container.stack(), |index, link, _| {
        let name = core::str::from_utf8(link.name()).unwrap_or_default();
        let total = traffic::total(about.container.stack(), index);
        let Count { bytes, packets } = total.received;
        put!(text, "{name:>6}: {bytes:>7} {packets:>7} {0:>4} {0:>4} {0:>4} {0:>5} {0:>10} {0:>9} ", 0);
        let Count { bytes, packets } = total.sent;
        put!(text, "{bytes:>8} {packets:>7} {0:>4} {0:>4} {0:>4} {0:>5} {0:>7} {0:>10}\n", 0);
        Ok(())
    })
}

fn groups_of_links(about: &About, text: &mut Text) -> Result<()> {
    each_link(about.container.stack(), |index, link, interface| {
        if interface.is_some() {
            let name = core::str::from_utf8(link.name()).unwrap_or_default();
            let mut add = |address: core::fmt::Arguments| {
                put!(text, "{index:<4} {name:<15} 1     0     {address}\n");
            };
            add(format_args!("333300000001"));
            add(format_args!("01005e000001"));
            for (group, _) in about.container.stack().groups.on(index) {
                // Ethernet has room for 23 bits of the address.
                add(format_args!("01005e{:06x}", group.v4_number() & 0x7f_ffff));
            }
        }
        Ok(())
    })
}

fn groups(about: &About, text: &mut Text) -> Result<()> {
    text.add(b"Idx\tDevice    : Count Querier\tGroup    Users Timer\tReporter\n");
    each_link(about.container.stack(), |index, link, _| {
        let name = core::str::from_utf8(link.name()).unwrap_or_default();
        let joined = about.container.stack().groups.on(index);
        put!(text, "{index}\t{name:<10}: {:5}      V3\n", joined.len() + 1);
        let mut add = |group: u32, users: u32| {
            put!(text, "\t\t\t\t{:08X} {users:5} 0:00000000\t\t0\n", group.swap_bytes());
        };
        joined.iter().rev().for_each(|(group, users)| add(group.v4_number(), *users));
        // Everybody is in this one.
        add(0xE000_0001, 1);
        Ok(())
    })
}

/// Calls `each` with the name and the data of all interfaces besides loopback.
fn each_interface(about: &About, mut each: impl FnMut(&str, &Interface)) -> Result<()> {
    each_link(about.container.stack(), |_, link, interface| {
        if let Some(interface) = interface {
            each(core::str::from_utf8(link.name()).unwrap_or_default(), interface);
        }
        Ok(())
    })
}

/// First the way out, and then the networks.
fn routes(about: &About, text: &mut Text) -> Result<()> {
    const WIDTH: usize = 127;
    text.add(b"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT");
    pad(text, 0, WIDTH);
    let mut add = |name: &str, to: u32, gateway: u32, flags: u32, mask: u32| {
        let start = text.bytes().len();
        let [to, gateway, mask] = [to, gateway, mask].map(u32::swap_bytes);
        put!(text, "{name}\t{to:08X}\t{gateway:08X}\t{flags:04X}\t0\t0\t0\t{mask:08X}\t0\t0\t0");
        pad(text, start, WIDTH);
    };
    let mut has_default = false;
    each_interface(about, |name, interface| {
        if interface.gateway != 0 && !has_default {
            add(name, 0, interface.gateway, 3, 0);
            has_default = true;
        }
    })?;
    each_interface(about, |name, interface| {
        add(name, interface.address & interface.mask(), 0, 1, interface.mask());
    })
}

/// Scripts look here for the container's own addresses: the lines before `/32 host LOCAL`.
fn route_tree(about: &About, text: &mut Text) -> Result<()> {
    for table in ["Main", "Local"] {
        put!(text, "{table}:\n  +-- 0.0.0.0/0 3 0 5\n");
        let mut has_default = false;
        each_interface(about, |_, interface| has_default |= interface.gateway != 0)?;
        if has_default {
            text.add(b"     |-- 0.0.0.0\n        /0 universe UNICAST\n");
        }
        text.add(b"     +-- 127.0.0.0/8 2 0 2\n        +-- 127.0.0.0/31 1 0 0\n");
        text.add(b"           |-- 127.0.0.0\n              /8 host LOCAL\n");
        text.add(b"           |-- 127.0.0.1\n              /32 host LOCAL\n");
        text.add(b"        |-- 127.255.255.255\n           /32 link BROADCAST\n");
        each_interface(about, |_, interface| {
            let ip = |address: u32| interfaces::ip(address);
            let (network, length) = (interface.address & interface.mask(), interface.prefix_length);
            // How many bits the two addresses have in common.
            let same = (network ^ interface.address).leading_zeros();
            let network = ip(network);
            put!(text, "     +-- {network:?}/{length} 2 0 2\n        +-- {network:?}/{same} 2 0 2\n");
            put!(text, "           |-- {network:?}\n              /{length} link UNICAST\n");
            put!(text, "           |-- {:?}\n              /32 host LOCAL\n", ip(interface.address));
            put!(text, "        |-- {:?}\n           /32 link BROADCAST\n", ip(interface.broadcast()));
        })?;
    }
    Ok(())
}

// --- Counters ---------------------------------------------------------------------------

fn counters(about: &About, text: &mut Text) -> Result<()> {
    text.add(COUNTERS.0.as_bytes());
    put!(text, "Tcp: 1 200 120000 -1 0 0 0 0 {} 0 0 0 0 0 0\n", count(about, has_connection));
    text.put_str(COUNTERS.1)
}

/// Before and after the numbers of TCP.
const COUNTERS: (&str, &str) = (
    "\
Ip: Forwarding DefaultTTL InReceives InHdrErrors InAddrErrors ForwDatagrams InUnknownProtos InDiscards \
InDelivers OutRequests OutDiscards OutNoRoutes ReasmTimeout ReasmReqds ReasmOKs ReasmFails FragOKs \
FragFails FragCreates OutTransmits
Ip: 1 64 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
Icmp: InMsgs InErrors InCsumErrors InDestUnreachs InEchos InEchoReps OutMsgs OutErrors OutDestUnreachs \
OutEchos OutEchoReps
Icmp: 0 0 0 0 0 0 0 0 0 0 0
Tcp: RtoAlgorithm RtoMin RtoMax MaxConn ActiveOpens PassiveOpens AttemptFails EstabResets CurrEstab InSegs \
OutSegs RetransSegs InErrs OutRsts InCsumErrors
",
    "\
Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors InCsumErrors IgnoredMulti MemErrors
Udp: 0 0 0 0 0 0 0 0 0
UdpLite: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors InCsumErrors IgnoredMulti \
MemErrors
UdpLite: 0 0 0 0 0 0 0 0 0
",
);

const MORE_COUNTERS: &str = "\
TcpExt: SyncookiesSent SyncookiesRecv SyncookiesFailed ListenOverflows ListenDrops TCPLostRetransmit \
TCPTimeouts TCPAbortOnData TCPAbortOnClose TCPAbortOnMemory TCPAbortOnTimeout TCPBacklogDrop
TcpExt: 0 0 0 0 0 0 0 0 0 0 0 0
IpExt: InNoRoutes InTruncatedPkts InMcastPkts OutMcastPkts InBcastPkts OutBcastPkts InOctets OutOctets
IpExt: 0 0 0 0 0 0 0 0
";

fn soft_interrupts(_about: &About, text: &mut Text) -> Result<()> {
    for number in 0..crate::settings::PROCESSORS {
        (0..12).for_each(|_| text.add(b"00000000 "));
        put!(text, "{number:08x} 00000000 00000000\n");
    }
    Ok(())
}

const PROTOCOLS: &str = "\
protocol  size sockets  memory press maxhdr  slab module     cl co di ac io in de sh ss gs se re bi br ha uh gp em
UDPv6     1344      0       0   NI       0   yes  kernel      y  y  y  n  y  y  y  n  y  y  y  y  n  n  y  y  y  n
TCPv6     2432      0       0   no     320   yes  kernel      y  y  y  y  y  y  y  y  y  y  y  y  y  n  y  y  y  y
UNIX      1088      0      -1   NI       0   yes  kernel      n  n  n  n  n  n  n  n  n  n  n  n  n  n  n  n  n  n
UDP       1152      0       0   NI       0   yes  kernel      y  y  y  n  y  y  y  n  y  y  y  y  n  n  y  y  y  n
TCP       2272      0       0   no     320   yes  kernel      y  y  y  y  y  y  y  y  y  y  y  y  y  n  y  y  y  y
";

const ROUTES6: &str = "\
00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 \
ffffffff 00000001 00000000 00200200       lo
00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 \
00000000 00000002 00000000 80200001       lo
00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 \
ffffffff 00000001 00000000 00200200       lo
";
