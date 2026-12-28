//! Ordinary sockets on the PC.

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use socket2::{Domain, Protocol, SockRef, Socket, TcpKeepalive, Type};
use tokio::net::{TcpListener, TcpStream, UdpSocket};

use crate::server::MAX_PACKET;

/// Lets the bridge have thousands of sockets open.
///
/// Unix starts programs with a lower limit, and lets them raise it. In a terminal on macOS, it is
/// 256. When the bridge reaches it, it cannot even read the list of name servers any more.
#[cfg(unix)]
pub fn allow_many_sockets() {
    /// The most that every version of macOS accepts.
    const WANTED: libc::rlim_t = 10240;
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: the system only reads and writes this structure.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 && limit.rlim_cur < WANTED {
            limit.rlim_cur = limit.rlim_max.min(WANTED);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

/// Opens a UDP socket that only exchanges packets with `dst`.
///
/// It connects without binding first. Binding to all addresses would accept packets from anyone,
/// and on Windows it can make the firewall ask the user for permission.
pub fn udp_to(dst: SocketAddr) -> io::Result<UdpSocket> {
    let socket = Socket::new(Domain::for_address(dst), Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_nonblocking(true)?;
    socket.connect(&dst.into())?;
    let socket = UdpSocket::from_std(socket.into())?;
    allow_large_packets(&socket);
    Ok(socket)
}

/// Lets a socket for UDP or pings send and receive packets of every size.
///
/// macOS only sends a packet that fits in the socket's buffer, which has 9 KB for UDP and 8 KB for
/// pings. It drops replies to pings that do not fit either.
pub fn allow_large_packets(socket: &UdpSocket) {
    if cfg!(target_os = "macos") {
        let socket = SockRef::from(socket);
        let _ = socket.set_send_buffer_size(MAX_PACKET);
        let _ = socket.set_recv_buffer_size(1024 * 1024);
    }
}

/// Whether an address belongs to this PC.
///
/// To reach one of its own addresses, the system sends from that same address.
pub fn is_own_address(ip: Ipv4Addr) -> bool {
    matches!(address_towards(ip), Ok(Some(source)) if source.ip() == IpAddr::V4(ip))
}

/// The address from which the system would send to `ip`.
///
/// Connecting a UDP socket sends nothing, but makes the system choose that address.
fn address_towards(ip: Ipv4Addr) -> io::Result<Option<SocketAddr>> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.connect(&SocketAddr::from((ip, 9)).into())?;
    Ok(socket.local_addr()?.as_socket())
}

/// Listens for TCP connections on 127.0.0.1.
pub fn listen(port: u16) -> io::Result<TcpListener> {
    // On macOS, the option for used ports below also lets the bridge listen next to a program that
    // listens on all addresses, and take its connections. So ask for 0.0.0.0 first, which fails if
    // such a program has it.
    #[cfg(target_os = "macos")]
    {
        let all = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
        all.set_reuse_address(true)?;
        all.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)).into())?;
    }
    listen_at(Ipv4Addr::LOCALHOST, port)
}

fn listen_at(address: Ipv4Addr, port: u16) -> io::Result<TcpListener> {
    // How many new connections may wait until the bridge accepts them. When the queue is full,
    // Windows refuses connections. It also cuts the number to 200, unless it is negative. tokio's
    // own function cannot pass a negative number on. macOS cuts it to 128, and only an administrator
    // can change that.
    const WAITING: i32 = if cfg!(windows) { -1024 } else { 1024 };
    let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
    socket.set_nonblocking(true)?;
    // Unix would otherwise block the port for a minute after the bridge stops. On Windows the same
    // option means something else, and would let two programs use the port at once.
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    socket.bind(&SocketAddr::from((address, port)).into())?;
    socket.listen(WAITING)?;
    TcpListener::from_std(socket.into())
}

/// A published port, which only programs on this PC can use.
pub struct Published {
    listener: TcpListener,
    /// Other computers can connect too, and have to be turned away.
    is_for_all: bool,
}

/// Opens a published port.
///
/// macOS only gives the ports below 1024 to administrators, or to everybody at all addresses
/// together. Then other computers see that the port is open, but get nothing from it. The option
/// that ties a socket to the loopback interface would not keep them away: macOS still takes their
/// connections, and makes an exception for this interface when it answers.
pub fn publish(port: u16) -> io::Result<Published> {
    match listen(port) {
        Err(error) if cfg!(target_os = "macos") && is_forbidden(&error) => {
            // Whoever has the port at 127.0.0.1 would get all connections, and this is the only way
            // to notice it.
            let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            match std::net::TcpStream::connect_timeout(&address, Duration::from_secs(1)) {
                Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {}
                _ => return Err(io::ErrorKind::AddrInUse.into()),
            }
            let listener = listen_at(Ipv4Addr::UNSPECIFIED, port)?;
            Ok(Published {
                listener,
                is_for_all: true,
            })
        }
        result => Ok(Published {
            listener: result?,
            is_for_all: false,
        }),
    }
}

fn is_forbidden(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied
}

impl Published {
    pub fn port(&self) -> io::Result<u16> {
        Ok(self.listener.local_addr()?.port())
    }

    /// The next connection of a program on this PC.
    pub async fn accept(&self) -> io::Result<TcpStream> {
        loop {
            let (stream, visitor) = self.listener.accept().await?;
            // Systems drop packets from outside that claim to have such an address.
            if !self.is_for_all || visitor.ip().is_loopback() {
                return Ok(stream);
            }
            reset_on_close(&stream);
        }
    }
}

/// Sets the options that every relayed connection needs.
pub fn prepare(stream: &TcpStream) {
    // The sending program has already decided how to group its data.
    let _ = stream.set_nodelay(true);
    // The program's own keep-alive packets end at the bridge, so the bridge sends its own.
    let _ = SockRef::from(stream)
        .set_tcp_keepalive(&TcpKeepalive::new().with_time(Duration::from_secs(60)));
}

/// Lets the system hold more data for a program on this PC.
///
/// Windows starts with a small buffer and does not grow it for connections inside the PC. A program
/// that reads more slowly than the bridge writes then gets a fraction of its speed. Browsers are
/// such programs: with this, Chrome received at least twice as much in a test. Linux adjusts the
/// buffer itself, and setting it would turn that off.
pub fn buffer_more(stream: &TcpStream) {
    if cfg!(windows) {
        let _ = SockRef::from(stream).set_send_buffer_size(1024 * 1024);
    }
}

/// Makes closing the connection send a reset, so that the other side sees a failure and not a
/// normal end.
pub fn reset_on_close(stream: &TcpStream) {
    let _ = SockRef::from(stream).set_linger(Some(Duration::ZERO));
}

/// Whether a send or connect failed because there is no way to reach the address.
pub fn is_unreachable(error: &io::Error) -> bool {
    // "Host is down". macOS says this about an address on the same network that does not answer.
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::EHOSTDOWN) {
        return true;
    }
    matches!(
        error.kind(),
        io::ErrorKind::NetworkUnreachable
            | io::ErrorKind::HostUnreachable
            | io::ErrorKind::NetworkDown
            | io::ErrorKind::AddrNotAvailable
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn many_connections_can_wait() {
        const NUMBER: usize = if cfg!(target_os = "macos") { 128 } else { 1000 };
        #[cfg(unix)]
        allow_many_sockets();
        let listener = listen(0).unwrap();
        let address = listener.local_addr().unwrap();
        // Nobody accepts these.
        let mut waiting = Vec::new();
        for number in 1..=NUMBER {
            let connection = TcpStream::connect(address);
            match tokio::time::timeout(Duration::from_secs(5), connection).await {
                Ok(Ok(stream)) => waiting.push(stream),
                other => panic!("connection {number}: {other:?}"),
            }
        }
    }

    /// Another program can have a port at 127.0.0.1 or at all addresses.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_port_belongs_to_one_program() {
        for address in [Ipv4Addr::LOCALHOST, Ipv4Addr::UNSPECIFIED] {
            // This does not listen, so that a firewall does not ask.
            let other = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
            other.bind(&SocketAddr::from((address, 0)).into()).unwrap();
            let port = other.local_addr().unwrap().as_socket().unwrap().port();
            let error = listen(port).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::AddrInUse, "{address}");
            drop(other);
            listen(port).unwrap();
        }
    }

    /// A program that uses another address of this PC looks like another computer.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn low_ports_are_only_for_this_pc() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let free = |port| Some((port, publish(port).ok()?));
        let (port, published) = (900..1024).rev().find_map(free).unwrap();
        assert!(published.is_for_all && published.port().unwrap() == port);
        let Err(error) = publish(port) else {
            panic!("two programs have the port");
        };
        assert_eq!(error.kind(), io::ErrorKind::AddrInUse);

        let Ok(Some(own)) = address_towards(Ipv4Addr::new(1, 1, 1, 1)) else {
            return; // Without a network, the PC has no other address.
        };
        let mut stranger = TcpStream::connect((own.ip(), port)).await.unwrap();
        assert!(!stranger.local_addr().unwrap().ip().is_loopback());
        let mut friend = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let mut visitor = published.accept().await.unwrap();
        assert_eq!(visitor.peer_addr().unwrap(), friend.local_addr().unwrap());
        visitor.write_all(b"hello").await.unwrap();
        let mut text = [0; 5];
        friend.read_exact(&mut text).await.unwrap();
        assert_eq!(&text, b"hello");
        let error = stranger.read(&mut text).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::ConnectionReset);
    }

    /// The bridge has to get its port back at once when it starts again.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_port_is_free_after_its_connections_have_closed() {
        let listener = listen(0).unwrap();
        let address = listener.local_addr().unwrap();
        let visitor = TcpStream::connect(address).await.unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        // The side that closes first remembers the connection for a while.
        drop((stream, listener));
        visitor.readable().await.unwrap();
        drop(visitor);
        listen(address.port()).unwrap();
    }

    #[test]
    fn knows_its_own_addresses() {
        assert!(is_own_address(Ipv4Addr::LOCALHOST));
        let outside = Ipv4Addr::new(1, 1, 1, 1);
        assert!(!is_own_address(outside));

        // The PC's address on its network, if it is on one.
        if let Ok(Some(SocketAddr::V4(own))) = address_towards(outside) {
            assert!(is_own_address(*own.ip()), "{own}");
        }
    }
}
