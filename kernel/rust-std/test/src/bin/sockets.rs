//! Unix, TCP and UDP sockets, in one process and between two. Port numbers differ each time,
//! so the program does not print them.
#![feature(peer_credentials_unix_socket)]

use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::{self as unix, UnixDatagram, UnixListener, UnixStream};
use std::process::{self, Child, Command, Stdio};
use std::time::{Duration, Instant};

const ME: &str = "/p/sockets";
const HOME: &str = "127.0.0.1:0";
const SHORT: Option<Duration> = Some(Duration::from_millis(50));
const LARGE: usize = 5_000_000;

fn main() -> io::Result<()> {
    let arguments: Vec<String> = env::args().collect();
    match arguments.get(1).map(String::as_str) {
        None => {}
        Some("tcp client") => return tcp_client(&arguments[2]),
        Some("unix client") => return unix_client(&arguments[2]),
        Some("names") => return name_server(),
        Some(_) => return print_input(),
    }
    println!("[a pair]");
    pair()?;
    println!("[a path]");
    path()?;
    println!("[messages over a path]");
    messages_over_a_path()?;
    println!("[tcp]");
    tcp()?;
    println!("[tcp errors]");
    tcp_errors()?;
    println!("[two processes]");
    two_processes()?;
    println!("[udp]");
    udp()?;
    println!("[names]");
    names()
}

fn pair() -> io::Result<()> {
    let (mut one, mut two) = UnixStream::pair()?;
    println!("{:?} {:?}", one.local_addr()?, two.peer_addr()?);
    one.write_all(b"hello\nand more")?;
    let mut lines = BufReader::new(two.try_clone()?);
    let mut line = String::new();
    lines.read_line(&mut line)?;
    println!("{line:?} {:?}", String::from_utf8_lossy(lines.buffer()));

    two.set_read_timeout(SHORT)?;
    println!("{:?} {:?}", two.read_timeout()?, two.write_timeout()?);
    let start = Instant::now();
    print("nothing comes", two.read(&mut [0; 10]));
    println!("waited: {}", start.elapsed() >= Duration::from_millis(45));
    two.set_read_timeout(None)?;
    two.set_nonblocking(true)?;
    print("no waiting", two.read(&mut [0; 10]));
    let full = loop {
        if let Err(error) = two.write(&[0; 10_000]) {
            break error;
        }
    };
    println!("full: {full}");
    two.set_nonblocking(false)?;
    print("a timeout of 0", two.set_read_timeout(Some(Duration::ZERO)));

    one.shutdown(Shutdown::Write)?;
    print("the end", two.read(&mut [0; 10]));
    print("after the end", one.write(b"x"));
    drop(one);
    print("nobody there", two.write(b"x"));
    println!("{:?}", two.take_error()?);
    Ok(())
}

fn path() -> io::Result<()> {
    let listener = UnixListener::bind("/t/socket")?;
    println!("{:?} {}", listener.local_addr()?, fs::metadata("/t/socket")?.file_type().is_socket());
    print("used", UnixListener::bind("/t/socket"));
    let mut client = UnixStream::connect("/t/socket")?;
    println!("{:?} {:?}", client.peer_addr()?, client.local_addr()?);
    let (mut server, address) = listener.accept()?;
    println!("{address:?} {}", address.is_unnamed());
    let credentials = server.peer_cred()?;
    println!("{} {} {}", credentials.pid == Some(process::id() as i32), credentials.uid, credentials.gid);
    client.write_all(b"over a path")?;
    let mut buffer = [0; 100];
    let count = server.read(&mut buffer)?;
    println!("{:?}", String::from_utf8_lossy(&buffer[..count]));

    listener.set_nonblocking(true)?;
    print("nobody", listener.accept());
    print("open", File::open("/t/socket"));
    drop(listener);
    print("nobody listens", UnixStream::connect("/t/socket"));
    fs::remove_file("/t/socket")?;
    print("not there", UnixStream::connect("/t/socket"));
    fs::write("/t/file", "")?;
    print("a file", UnixStream::connect("/t/file"));
    print("too long", UnixStream::connect(format!("/t/{}", "x".repeat(200))));
    print("no such folder", UnixListener::bind("/none/socket"));

    let name = unix::SocketAddr::from_abstract_name("a name without a file")?;
    let listener = UnixListener::bind_addr(&name)?;
    let client = UnixStream::connect_addr(&name)?;
    println!("{:?} {:?}", listener.local_addr()?, client.peer_addr()?.as_abstract_name().map(<[u8]>::len));
    Ok(())
}

fn messages_over_a_path() -> io::Result<()> {
    let server = UnixDatagram::bind("/t/server")?;
    let client = UnixDatagram::bind("/t/client")?;
    client.send_to(b"first", "/t/server")?;
    client.connect("/t/server")?;
    client.send(b"")?;
    client.send(b"the third one is longer")?;
    let mut buffer = [0; 10];
    for _ in 0..3 {
        let (count, from) = server.recv_from(&mut buffer)?;
        println!("{:?} from {:?}", String::from_utf8_lossy(&buffer[..count]), from.as_pathname());
    }
    server.set_read_timeout(SHORT)?;
    print("no more", server.recv(&mut buffer));
    drop(server);
    print("gone", client.send(b"x"));
    print("without a name", UnixDatagram::unbound()?.send_to(b"x", "/t/client"));
    println!("{:?}", client.recv_from(&mut buffer)?);
    Ok(())
}

fn tcp() -> io::Result<()> {
    let listener = TcpListener::bind(HOME)?;
    let address = listener.local_addr()?;
    println!("{} {}", address.ip(), address.port() > 0);
    let mut client = TcpStream::connect(address)?;
    let (mut server, from) = listener.accept()?;
    println!("{} {}", from == client.local_addr()?, server.local_addr()? == client.peer_addr()?);

    println!("{} {}", client.nodelay()?, client.ttl()?);
    client.set_nodelay(true)?;
    client.set_ttl(20)?;
    println!("{} {}", client.nodelay()?, client.ttl()?);

    client.write_all(b"a few words")?;
    let mut buffer = [0; 5];
    println!("{} {buffer:?}", server.peek(&mut buffer)?);
    let mut rest = String::new();
    client.shutdown(Shutdown::Write)?;
    server.read_to_string(&mut rest)?;
    println!("{rest:?}");
    server.write_all(b"an answer after the end")?;
    drop(server);
    rest.clear();
    client.read_to_string(&mut rest)?;
    println!("{rest:?}");

    client.set_read_timeout(SHORT)?;
    println!("{:?} {:?}", client.read_timeout()?, client.take_error()?);
    listener.set_nonblocking(true)?;
    print("nobody", listener.accept());

    for host in ["0.0.0.0:0", "[::]:0", "[::1]:0"] {
        let listener = TcpListener::bind(host)?;
        let mut address = listener.local_addr()?;
        println!("{}", address.ip());
        if address.ip().is_unspecified() {
            address.set_ip(Ipv4Addr::LOCALHOST.into());
        }
        let client = TcpStream::connect(address)?;
        println!("{} {}", client.peer_addr()?.ip(), listener.accept()?.1.ip());
    }
    Ok(())
}

fn tcp_errors() -> io::Result<()> {
    let listener = TcpListener::bind(HOME)?;
    let address = listener.local_addr()?;
    print("used", TcpListener::bind(address));
    print("not ours", TcpListener::bind("1.2.3.4:0"));

    // With data that nobody has read, closing is a reset.
    let mut client = TcpStream::connect(address)?;
    client.write_all(b"unread")?;
    let server = listener.accept()?.0;
    server.peek(&mut [0; 6])?;
    drop(server);
    print("reset", client.read(&mut [0; 10]));

    drop(listener);
    print("refused", TcpStream::connect(address));
    print("refused with a limit", TcpStream::connect_timeout(&address, Duration::from_secs(5)));
    print("no way out", TcpStream::connect("10.1.2.3:80"));
    print("any of these", TcpStream::connect(&[address, address][..]));
    let listener = TcpListener::bind(address)?;
    println!("again: {}", listener.local_addr()? == address);
    println!("{:?}", TcpStream::connect_timeout(&address, Duration::from_secs(5))?.peer_addr()? == address);
    Ok(())
}

fn two_processes() -> io::Result<()> {
    let listener = TcpListener::bind(HOME)?;
    let mut child = me(&["tcp client", &listener.local_addr()?.to_string()]).spawn()?;
    let mut server = listener.accept()?.0;
    let sent: Vec<u8> = (0..LARGE).map(|i| (i % 253) as u8).collect();
    server.write_all(&sent)?;
    server.shutdown(Shutdown::Write)?;
    let mut answer = String::new();
    server.read_to_string(&mut answer)?;
    println!("{answer:?} {}", child.wait()?);

    let listener = UnixListener::bind("/t/two")?;
    let mut child = me(&["unix client", "/t/two"]).spawn()?;
    let mut server = listener.accept()?.0;
    println!("{}", server.peer_cred()?.pid == Some(child.id() as i32));
    server.write_all(&sent)?;
    server.shutdown(Shutdown::Write)?;
    answer.clear();
    server.read_to_string(&mut answer)?;
    println!("{answer:?} {}", child.wait()?);

    // A socket as the input of a program.
    let (mut one, two) = UnixStream::pair()?;
    let mut child = me(&["input"]).stdin(Stdio::from(OwnedFd::from(two))).spawn()?;
    one.write_all(b"through a socket")?;
    drop(one);
    println!("{}", child.wait()?);

    // Two sources at once.
    let (mut one, two) = UnixStream::pair()?;
    let udp = UdpSocket::bind(HOME)?;
    let mut files = [&two as &dyn AsRawFd, &udp].map(|file| libc::pollfd {
        fd: file.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    });
    for step in 0..3 {
        // SAFETY: there are two of them.
        let ready = unsafe { libc::poll(files.as_mut_ptr(), 2, 20) };
        println!("{ready} {:?}", files.map(|file| file.revents));
        match step {
            0 => one.write_all(b"x")?,
            _ => _ = udp.send_to(b"x", udp.local_addr()?)?,
        }
    }
    Ok(())
}

fn udp() -> io::Result<()> {
    let (one, two) = (UdpSocket::bind(HOME)?, UdpSocket::bind(HOME)?);
    one.send_to(b"a message", two.local_addr()?)?;
    let mut buffer = vec![0; 65_536];
    let (count, from) = two.recv_from(&mut buffer)?;
    println!("{:?} {}", String::from_utf8_lossy(&buffer[..count]), from == one.local_addr()?);

    two.connect(one.local_addr()?)?;
    println!("{}", two.peer_addr()? == one.local_addr()?);
    println!("{}", two.send(&vec![7; 60_000])?);
    println!("{} {}", one.peek(&mut [0; 10])?, one.recv(&mut buffer)?);
    print("too large", two.send(&vec![7; 70_000]));
    two.send(b"")?;
    println!("{}", one.recv(&mut buffer)?);
    one.set_read_timeout(SHORT)?;
    print("no more", one.recv(&mut buffer));
    drop(one);
    two.send(b"x")?;
    print("nobody there", two.recv(&mut buffer));

    println!("{} {}", two.broadcast()?, two.ttl()?);
    two.set_broadcast(true)?;
    println!("{} {}", two.broadcast()?, two.multicast_loop_v4()?);
    Ok(())
}

fn names() -> io::Result<()> {
    fs::write("/etc/hosts", "127.0.0.1 localhost\n10.0.0.7 seven also-seven\n")?;
    fs::write("/etc/resolv.conf", "nameserver 127.0.0.1\noptions timeout:1 attempts:1\n")?;
    let mut server = me(&["names"]).stdout(Stdio::piped()).spawn()?;
    BufReader::new(server.stdout.take().unwrap()).read_line(&mut String::new())?;
    for name in [
        "localhost:80",
        "also-seven:1",
        "10.0.0.1:2",
        "[::1]:3",
        "cauldron.example:443",
        "missing.example:443",
    ] {
        match name.to_socket_addrs() {
            Ok(addresses) => println!("{name}: {:?}", addresses.collect::<Vec<SocketAddr>>()),
            Err(error) => println!("{name}: {error}, {:?}", error.kind()),
        }
    }
    println!("{:?}", "localhost".to_socket_addrs().map_err(|error| error.kind()).err());
    end(&mut server)
}

/// Answers questions about cauldron.example, and says that there is nothing else.
fn name_server() -> io::Result<()> {
    let socket = UdpSocket::bind("127.0.0.1:53")?;
    println!("ready");
    let mut buffer = [0; 512];
    loop {
        let (count, from) = socket.recv_from(&mut buffer)?;
        let mut answer = buffer[..count].to_vec();
        let known = answer[12..].starts_with(b"\x08cauldron\x07example\x00");
        let ipv4 = answer[count - 4..] == [0, 1, 0, 1];
        // A response, and the error "there is no such name".
        answer[2..4].copy_from_slice(&[0x81, if known { 0x80 } else { 0x83 }]);
        if known && ipv4 {
            answer[7] = 1;
            // The name of the question, an address, for 60 seconds, 4 bytes.
            answer.extend([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 55]);
        }
        socket.send_to(&answer, from)?;
    }
}

fn tcp_client(address: &str) -> io::Result<()> {
    answer(TcpStream::connect(address)?)
}

fn unix_client(path: &str) -> io::Result<()> {
    answer(UnixStream::connect(path)?)
}

/// Checks everything that arrives, then says how much it was.
fn answer(mut stream: impl Read + Write) -> io::Result<()> {
    let mut buffer = vec![0; 100_000];
    let mut total = 0;
    let mut correct = true;
    loop {
        let count = match stream.read(&mut buffer) {
            Ok(0) => break,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            result => result?,
        };
        correct &= (total..).zip(&buffer[..count]).all(|(i, &byte)| byte == (i % 253) as u8);
        total += count;
    }
    write!(stream, "{total} bytes, {}", if correct { "all correct" } else { "wrong" })
}

fn print_input() -> io::Result<()> {
    let mut text = String::new();
    io::stdin().read_to_string(&mut text)?;
    println!("{text:?}");
    Ok(())
}

fn me(arguments: &[&str]) -> Command {
    let mut command = Command::new(ME);
    command.args(arguments);
    command
}

fn end(child: &mut Child) -> io::Result<()> {
    child.kill()?;
    child.wait().map(drop)
}

fn print<T>(what: &str, result: io::Result<T>) {
    match result {
        Ok(_) => println!("{what}: fine"),
        Err(error) => println!("{what}: {error}, {:?}", error.kind()),
    }
}
