//! Connects a Linux container to the bridge through a TUN device.
//!
//! The container runs without any other network. Whatever works in it, works through the bridge.

use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, IoSlice, IoSliceMut, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::OpenOptionsExt;
use std::process::Command;
use std::sync::Arc;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use nix::sys::socket::{ControlMessage, ControlMessageOwned, MsgFlags, UnixAddr, recvmsg, sendmsg};
use tokio::io::unix::AsyncFd;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;

use crate::{Options, Result, open};

/// Waits at a socket file. For each caller, connects to the bridge and hands over the connection.
///
/// The container under test has no network, and the bridge only listens on 127.0.0.1 of another
/// container. An open connection can be passed between them, so the relay talks to the bridge
/// directly and nothing else has to listen.
pub async fn dial(options: &Options) -> Result<()> {
    let path = options.socket.as_deref().ok_or("dial needs --socket")?;
    let _ = std::fs::remove_file(path);
    let listener = tokio::net::UnixListener::bind(path)?;
    loop {
        let (caller, _) = listener.accept().await?;
        let connection = match TcpStream::connect(&options.to).await {
            Ok(connection) => connection,
            Err(error) => {
                eprintln!("cannot connect to {}: {error}", options.to);
                continue;
            }
        };
        let caller = caller.into_std()?;
        let fds = [connection.as_raw_fd()];
        sendmsg::<UnixAddr>(
            caller.as_raw_fd(),
            &[IoSlice::new(b"x")],
            &[ControlMessage::ScmRights(&fds)],
            MsgFlags::empty(),
            None,
        )?;
    }
}

/// Gets a connection to the bridge from [`dial`].
pub fn receive_connection(path: &str) -> Result<TcpStream> {
    let socket = std::os::unix::net::UnixStream::connect(path)?;
    let mut byte = [0];
    let mut parts = [IoSliceMut::new(&mut byte)];
    let mut space = nix::cmsg_space!([i32; 1]);
    let message = recvmsg::<UnixAddr>(
        socket.as_raw_fd(),
        &mut parts,
        Some(&mut space),
        MsgFlags::empty(),
    )?;
    for control in message.cmsgs()? {
        if let ControlMessageOwned::ScmRights(fds) = control
            && let Some(&fd) = fds.first()
        {
            // SAFETY: the kernel has just created this descriptor for us.
            let stream = std::net::TcpStream::from(unsafe { OwnedFd::from_raw_fd(fd) });
            stream.set_nonblocking(true)?;
            return Ok(TcpStream::from_std(stream)?);
        }
    }
    Err("dial could not reach the bridge".into())
}

nix::ioctl_write_ptr_bad!(tunsetiff, 0x4004_54ca, InterfaceRequest);

/// Linux's `struct ifreq`, as far as it matters here.
#[repr(C)]
pub struct InterfaceRequest {
    name: [u8; 16],
    flags: i16,
    padding: [u8; 22],
}

/// Creates the network device `tun0`.
fn create_device() -> Result<File> {
    const IFF_TUN: i16 = 1;
    const IFF_NO_PI: i16 = 0x1000;
    const O_NONBLOCK: i32 = 0o4000;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(O_NONBLOCK)
        .open("/dev/net/tun")?;
    let mut request = InterfaceRequest {
        name: [0; 16],
        flags: IFF_TUN | IFF_NO_PI,
        padding: [0; 22],
    };
    request.name[..4].copy_from_slice(b"tun0");
    // SAFETY: the structure has the layout and size that the kernel expects.
    unsafe { tunsetiff(file.as_raw_fd(), &request)? };
    Ok(file)
}

fn ip(arguments: &str) -> Result<()> {
    let status = Command::new("ip").args(arguments.split(' ')).status()?;
    if !status.success() {
        return Err(format!("ip {arguments} failed").into());
    }
    Ok(())
}

pub async fn relay(options: &Options) -> Result<()> {
    let device = create_device()?;
    let (socket, welcome) = open(options).await?;
    let text = |name: &str| welcome[name].as_str().unwrap_or_default().to_string();

    ip(&format!(
        "addr add {} peer {} dev tun0",
        text("address"),
        text("gateway")
    ))?;
    ip(&format!("link set tun0 mtu {} up", welcome["mtu"]))?;
    ip(&format!("route add default via {}", text("gateway")))?;
    std::fs::write("/etc/resolv.conf", format!("nameserver {}\n", text("dns")))?;
    println!("{welcome}");

    // SAFETY: a `File` keeps the same open descriptor for as long as it exists.
    let device = Arc::new(unsafe { AsyncFd::register(device)? });
    let (mut sink, mut messages) = socket.split();

    let from_device = device.clone();
    let upload = tokio::spawn(async move {
        let mut buffer = vec![0; 65535];
        loop {
            // Send everything that is ready, and then flush once.
            let mut ready = from_device.readable().await?;
            for _ in 0..64 {
                match ready.try_io(|device| device.get_ref().read(&mut buffer)) {
                    Ok(length) => {
                        let packet = Bytes::copy_from_slice(&buffer[..length?]);
                        // Linux also sends IPv6 packets, to look for routers.
                        if packet[0] >> 4 == 4 {
                            sink.feed(Message::Binary(packet)).await?;
                        }
                    }
                    Err(_would_block) => break,
                }
            }
            sink.flush().await?;
        }
        #[allow(unreachable_code)]
        Result::Ok(())
    });

    let download = async {
        while let Some(message) = messages.next().await {
            match message? {
                Message::Binary(packet) => loop {
                    match device.get_ref().write(&packet) {
                        Err(error) if error.kind() == ErrorKind::WouldBlock => {
                            device.writable().await?.clear_ready();
                        }
                        Err(error) => {
                            eprintln!("the kernel refused a packet: {error}");
                            break;
                        }
                        Ok(_) => break,
                    }
                },
                Message::Text(text) => println!("{text}"),
                Message::Close(frame) => println!("closed: {frame:?}"),
                _ => {}
            }
        }
        Result::Ok(())
    };

    tokio::select! {
        result = upload => result?,
        result = download => result,
    }
}
