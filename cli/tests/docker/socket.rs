//! Sockets of both kinds that `DOCKER_HOST` can name.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;

pub enum Listener {
    Tcp(TcpListener),
    Unix(UnixListener),
}

pub enum Socket {
    Tcp(TcpStream),
    Unix(UnixStream),
}

/// Listens on a Unix socket if there is a path for it. The second part is for `DOCKER_HOST`.
pub fn listen(path: Option<&Path>) -> (Listener, String) {
    match path {
        Some(path) => {
            let _ = std::fs::remove_file(path);
            let listener = UnixListener::bind(path).unwrap();
            (Listener::Unix(listener), format!("unix://{}", path.display()))
        }
        None => {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = format!("tcp://{}", listener.local_addr().unwrap());
            (Listener::Tcp(listener), address)
        }
    }
}

impl Listener {
    pub fn accept(&self) -> Socket {
        match self {
            Listener::Tcp(listener) => Socket::Tcp(listener.accept().unwrap().0),
            Listener::Unix(listener) => Socket::Unix(listener.accept().unwrap().0),
        }
    }
}

impl Socket {
    pub fn connect(address: &str) -> io::Result<Socket> {
        match address.split_once("://") {
            Some(("unix", path)) => UnixStream::connect(path).map(Socket::Unix),
            Some((_, address)) => TcpStream::connect(address).map(Socket::Tcp),
            None => TcpStream::connect(address).map(Socket::Tcp),
        }
    }

    pub fn try_clone(&self) -> io::Result<Socket> {
        match self {
            Socket::Tcp(socket) => socket.try_clone().map(Socket::Tcp),
            Socket::Unix(socket) => socket.try_clone().map(Socket::Unix),
        }
    }

    pub fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        match self {
            Socket::Tcp(socket) => socket.shutdown(how),
            Socket::Unix(socket) => socket.shutdown(how),
        }
    }
}

impl Read for Socket {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        match self {
            Socket::Tcp(socket) => socket.read(data),
            Socket::Unix(socket) => socket.read(data),
        }
    }
}

impl Write for Socket {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        match self {
            Socket::Tcp(socket) => socket.write(data),
            Socket::Unix(socket) => socket.write(data),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
