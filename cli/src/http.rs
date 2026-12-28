//! HTTP over a socket, as much of it as Docker's API needs. Every request has its own connection:
//! on a Unix socket that costs next to nothing, and nothing has to be put back in order after an
//! answer that nobody has read to its end.

use crate::sys::{self, Watch};
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

const BUFFER: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Address {
    Unix(PathBuf),
    /// With the port.
    Tcp(String),
}

pub enum Socket {
    Unix(UnixStream),
    Tcp(TcpStream),
}

impl Socket {
    pub fn connect(address: &Address) -> io::Result<Socket> {
        match address {
            Address::Unix(path) => UnixStream::connect(path).map(Socket::Unix),
            Address::Tcp(address) => {
                let socket = TcpStream::connect(address)?;
                // Keys that somebody types should not wait for more.
                let _ = socket.set_nodelay(true);
                Ok(Socket::Tcp(socket))
            }
        }
    }

    pub fn file(&self) -> RawFd {
        match self {
            Socket::Unix(socket) => socket.as_raw_fd(),
            Socket::Tcp(socket) => socket.as_raw_fd(),
        }
    }

    pub fn set_blocking(&self, blocking: bool) {
        let _ = match self {
            Socket::Unix(socket) => socket.set_nonblocking(!blocking),
            Socket::Tcp(socket) => socket.set_nonblocking(!blocking),
        };
    }

    /// Tells the other side that nothing more comes, and still receives.
    pub fn end_input(&self) {
        let _ = match self {
            Socket::Unix(socket) => socket.shutdown(Shutdown::Write),
            Socket::Tcp(socket) => socket.shutdown(Shutdown::Write),
        };
    }
}

impl Read for Socket {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        match self {
            Socket::Unix(socket) => socket.read(data),
            Socket::Tcp(socket) => socket.read(data),
        }
    }
}

impl Write for Socket {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        match self {
            Socket::Unix(socket) => socket.write(data),
            Socket::Tcp(socket) => socket.write(data),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub enum Body<'a> {
    Empty,
    Json(&'a [u8]),
    /// Of any length, and with its content type. The answer can begin before its end.
    Stream(Box<dyn Read>, &'a str),
}

pub struct Request<'a> {
    pub method: &'a str,
    /// With the query.
    pub path: &'a str,
    pub host: &'a str,
    pub headers: &'a [(String, String)],
    pub body: Body<'a>,
}

/// A body that is still being sent.
struct Upload {
    source: Box<dyn Read>,
    pending: Vec<u8>,
    sent: usize,
    ended: bool,
}

/// An answer. Its body arrives while it is read.
pub struct Response {
    pub status: u16,
    /// The text behind the status.
    pub reason: String,
    headers: Vec<(String, String)>,
    socket: Socket,
    upload: Option<Upload>,
    /// What has arrived and was not used yet.
    buffer: Vec<u8>,
    at: usize,
    body: Shape,
}

/// How the end of a body is found.
#[derive(Debug, PartialEq, Eq)]
enum Shape {
    /// So many bytes are left.
    Length(u64),
    /// So many bytes are left of this part. The line with the length of the next one follows.
    Chunks {
        left: u64,
        first: bool,
    },
    UntilClosed,
    Ended,
}

/// Sends a request. Its answer can be waited for later, see [`Response::receive`].
pub fn send(address: &Address, request: Request) -> io::Result<Response> {
    let mut socket = Socket::connect(address)?;
    let mut head =
        format!("{} {} HTTP/1.1\r\nHost: {}\r\n", request.method, request.path, request.host);
    let mut add = |name: &str, value: &str| {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    };
    // Docker's daemon passes this on to registries, so it says nothing about the user.
    add("User-Agent", concat!("Docker-Client/", "29.5.0", " (linux)"));
    let mut upgrades = false;
    for (name, value) in request.headers {
        upgrades |= name.eq_ignore_ascii_case("upgrade");
        add(name, value);
    }
    if !upgrades {
        add("Connection", "close");
    }
    let mut upload = None;
    let mut data: &[u8] = &[];
    match request.body {
        Body::Empty if request.method == "POST" || request.method == "PUT" => {
            add("Content-Length", "0");
        }
        Body::Empty => {}
        Body::Json(json) => {
            add("Content-Type", "application/json");
            add("Content-Length", &json.len().to_string());
            data = json;
        }
        Body::Stream(source, kind) => {
            if !kind.is_empty() {
                add("Content-Type", kind);
            }
            add("Transfer-Encoding", "chunked");
            upload = Some(Upload { source, pending: Vec::new(), sent: 0, ended: false });
        }
    }
    head.push_str("\r\n");
    let mut message = head.into_bytes();
    message.extend_from_slice(data);
    socket.write_all(&message)?;
    if upload.is_some() {
        socket.set_blocking(false);
    }
    let headers = Vec::new();
    let body = match request.method {
        "HEAD" => Shape::Ended,
        _ => Shape::UntilClosed,
    };
    let reason = String::new();
    Ok(Response { status: 0, reason, headers, socket, upload, buffer: Vec::new(), at: 0, body })
}

impl Upload {
    /// Sends what the socket takes. Returns `false` at the end.
    fn send(&mut self, socket: &mut Socket) -> io::Result<bool> {
        if self.sent == self.pending.len() {
            if self.ended {
                return Ok(false);
            }
            let mut data = vec![0; BUFFER];
            let length = self.source.read(&mut data)?;
            self.ended = length == 0;
            self.pending = format!("{length:x}\r\n").into_bytes();
            self.pending.extend_from_slice(&data[..length]);
            self.pending.extend_from_slice(b"\r\n");
            self.sent = 0;
        }
        match socket.write(&self.pending[self.sent..]) {
            Ok(count) => self.sent += count,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(error),
        }
        Ok(!(self.ended && self.sent == self.pending.len()))
    }
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        let mut headers = self.headers.iter();
        headers.find(|(other, _)| other.eq_ignore_ascii_case(name)).map(|(_, value)| &**value)
    }

    /// To wait for more, together with other files. See [`Response::has_more`].
    pub fn file(&self) -> RawFd {
        self.socket.file()
    }

    /// Waits for the answer to begin, but not longer than this. A request with an upload goes on instead.
    pub fn begins_within(&self, limit: Duration) -> bool {
        let watch = Watch { file: self.socket.file(), read: true, write: false };
        self.upload.is_some() || !self.buffer.is_empty() || sys::wait(&[watch], Some(limit))[0].read
    }

    /// Waits for the beginning of the answer, if that was not done yet.
    pub fn receive(mut self) -> io::Result<Response> {
        let end = loop {
            if let Some(end) = find(&self.buffer, b"\r\n\r\n") {
                break end;
            }
            if self.fill()? == 0 {
                let kind = io::ErrorKind::UnexpectedEof;
                return Err(io::Error::new(
                    kind,
                    if self.buffer.is_empty() { "EOF" } else { "unexpected EOF" },
                ));
            }
        };
        self.at = end + 4;
        let head = String::from_utf8_lossy(&self.buffer[..end]).into_owned();
        let mut lines = head.split("\r\n");
        let first = lines.next().unwrap_or_default();
        let mut words = first.splitn(3, ' ');
        let version = words.next().unwrap_or_default();
        let status = words.next().and_then(|word| word.parse().ok());
        let (true, Some(status)) = (version.starts_with("HTTP/1."), status) else {
            let message = format!("malformed HTTP response {}", crate::go::print::quote(first));
            return Err(io::Error::new(io::ErrorKind::InvalidData, message));
        };
        self.status = status;
        self.reason = words.next().unwrap_or_default().into();
        self.headers = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().into(), value.trim().into()))
            .collect();
        if self.body == Shape::Ended || matches!(status, 204 | 304) {
            self.body = Shape::Ended;
        } else if status == 101 {
            self.body = Shape::UntilClosed;
        } else if self.header("transfer-encoding").is_some_and(|value| value.contains("chunked")) {
            self.body = Shape::Chunks { left: 0, first: true };
        } else if let Some(length) = self.header("content-length").and_then(|v| v.parse().ok()) {
            self.body = if length == 0 { Shape::Ended } else { Shape::Length(length) };
        }
        Ok(self)
    }

    /// Reads from the socket once, and goes on with the upload while there is nothing to read.
    fn fill(&mut self) -> io::Result<usize> {
        while let Some(upload) = &mut self.upload {
            let watch = Watch { file: self.socket.file(), read: true, write: true };
            let ready = sys::wait(&[watch], None)[0];
            if ready.read {
                match self.receive_some() {
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    result => return result,
                }
                continue;
            }
            // The answer says why if the engine does not want the rest.
            if ready.write && !upload.send(&mut self.socket).unwrap_or(false) {
                self.upload = None;
                self.socket.set_blocking(true);
            }
        }
        self.receive_some()
    }

    fn receive_some(&mut self) -> io::Result<usize> {
        if self.at > 0 {
            self.buffer.drain(..self.at);
            self.at = 0;
        }
        let length = self.buffer.len();
        self.buffer.resize(length + BUFFER, 0);
        let result = loop {
            match self.socket.read(&mut self.buffer[length..]) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                result => break result,
            }
        };
        self.buffer.truncate(length + *result.as_ref().unwrap_or(&0));
        result
    }

    /// Whether [`Response::read`] returns without waiting for the socket.
    pub fn has_more(&self) -> bool {
        self.body == Shape::Ended || self.next().is_some()
    }

    /// The next piece of the body: where it is in the buffer, and what the body looks like after
    /// it. `None` means that more has to arrive first.
    fn next(&self) -> Option<(std::ops::Range<usize>, Shape)> {
        let rest = &self.buffer[self.at..];
        let part = |left: u64| (rest.len() as u64).min(left) as usize;
        match self.body {
            Shape::Ended => Some((self.at..self.at, Shape::Ended)),
            _ if rest.is_empty() => None,
            Shape::UntilClosed => Some((self.at..self.buffer.len(), Shape::UntilClosed)),
            Shape::Length(left) => {
                let count = part(left);
                let left = left - count as u64;
                let after = if left == 0 { Shape::Ended } else { Shape::Length(left) };
                Some((self.at..self.at + count, after))
            }
            Shape::Chunks { left, .. } if left > 0 => {
                let count = part(left);
                let after = Shape::Chunks { left: left - count as u64, first: false };
                Some((self.at..self.at + count, after))
            }
            Shape::Chunks { first, .. } => {
                // The end of the part before this one is an empty line.
                let skip = if first { 0 } else { 2 };
                let line = rest.get(skip..)?;
                let end = find(line, b"\r\n")?;
                let length = std::str::from_utf8(&line[..end]).unwrap_or_default();
                let length = length.split(';').next().unwrap_or_default().trim();
                let begin = self.at + skip + end + 2;
                match u64::from_str_radix(length, 16) {
                    Ok(0) | Err(_) => Some((begin..begin, Shape::Ended)),
                    Ok(length) => {
                        Some((begin..begin, Shape::Chunks { left: length, first: false }))
                    }
                }
            }
        }
    }

    /// The next piece of the body. Waits for it. `None` is the end.
    pub fn read(&mut self) -> io::Result<Option<Vec<u8>>> {
        loop {
            if self.body == Shape::Ended {
                return Ok(None);
            }
            let Some((range, after)) = self.next() else {
                if self.fill()? > 0 {
                    continue;
                }
                let complete = self.body == Shape::UntilClosed;
                self.body = Shape::Ended;
                if complete {
                    return Ok(None);
                }
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "unexpected EOF"));
            };
            self.at = range.end;
            self.body = after;
            if !range.is_empty() {
                return Ok(Some(self.buffer[range].to_vec()));
            }
        }
    }

    pub fn read_all(&mut self) -> io::Result<Vec<u8>> {
        let mut data = Vec::new();
        while let Some(piece) = self.read()? {
            data.extend(piece);
        }
        Ok(data)
    }

    /// For a connection that both sides now use for something else: the socket, and what has
    /// arrived already.
    pub fn into_socket(self) -> (Socket, Vec<u8>) {
        let rest = self.buffer[self.at..].to_vec();
        (self.socket, rest)
    }
}

/// The body as a file, for example for a tar archive.
impl Read for Response {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        loop {
            let Some((range, after)) = self.next() else {
                if self.fill()? > 0 {
                    continue;
                }
                let complete = self.body == Shape::UntilClosed;
                self.body = Shape::Ended;
                return if complete { Ok(0) } else { Err(io::ErrorKind::UnexpectedEof.into()) };
            };
            if range.is_empty() {
                self.at = range.end;
                self.body = after;
                if self.body == Shape::Ended {
                    return Ok(0);
                }
                continue;
            }
            // `after` belongs to the whole range, so a part of it has to be counted again.
            let count = range.len().min(data.len());
            data[..count].copy_from_slice(&self.buffer[range.start..range.start + count]);
            self.at = range.start + count;
            self.body = match (&self.body, after) {
                (_, after) if count == range.len() => after,
                (Shape::Length(left), _) => Shape::Length(left - count as u64),
                (Shape::Chunks { left, .. }, _) => {
                    Shape::Chunks { left: left - count as u64, first: false }
                }
                (_, after) => after,
            };
            return Ok(count);
        }
    }
}

fn find(data: &[u8], wanted: &[u8]) -> Option<usize> {
    data.windows(wanted.len()).position(|window| window == wanted)
}

/// `a=1&b=two%20words`, in the order of the names.
#[derive(Clone, Debug, Default)]
pub struct Query(Vec<(String, String)>);

impl Query {
    pub fn new() -> Query {
        Query::default()
    }

    pub fn set(mut self, name: &str, value: impl Into<String>) -> Query {
        self.0.push((name.into(), value.into()));
        self
    }

    /// `1` if it is on, and nothing otherwise.
    pub fn flag(self, name: &str, on: bool) -> Query {
        if on { self.set(name, "1") } else { self }
    }

    pub fn text(self, name: &str, value: &str) -> Query {
        if value.is_empty() { self } else { self.set(name, value) }
    }

    /// Behind a path.
    pub fn suffix(&self) -> String {
        let mut entries = self.0.clone();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let mut out = String::new();
        for (name, value) in entries {
            out.push(if out.is_empty() { '?' } else { '&' });
            escape(&mut out, &name, b"-_.~");
            out.push('=');
            escape(&mut out, &value, b"-_.~");
        }
        out
    }
}

/// A part of a path, for example the name of an image. Slashes stay.
pub fn path_part(name: &str) -> String {
    let mut out = String::new();
    escape(&mut out, name, b"-_.~/:@$&+=");
    out
}

fn escape(out: &mut String, text: &str, plain: &[u8]) {
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || plain.contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    /// Answers one request with `answer`, in pieces of `size`. Returns what the server has read.
    fn serve(answer: &'static [u8], size: usize) -> (Address, std::thread::JoinHandle<Vec<u8>>) {
        static NUMBER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let number = NUMBER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("cauldron-http-{}-{number}", std::process::id()));
        let listener = UnixListener::bind(&path).unwrap();
        let address = Address::Unix(path.clone());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut seen = Vec::new();
            let mut data = [0; 1024];
            while find(&seen, b"\r\n\r\n").is_none() {
                let count = socket.read(&mut data).unwrap();
                seen.extend_from_slice(&data[..count]);
            }
            for piece in answer.chunks(size) {
                let _ = socket.write_all(piece);
            }
            let _ = std::fs::remove_file(path);
            seen
        });
        (address, server)
    }

    fn get(answer: &'static [u8], size: usize) -> (Response, Vec<u8>) {
        let (address, server) = serve(answer, size);
        let request =
            Request { method: "GET", path: "/x", host: "h", headers: &[], body: Body::Empty };
        let response = send(&address, request).unwrap().receive().unwrap();
        (response, server.join().unwrap())
    }

    #[test]
    fn reads_all_shapes_of_bodies() {
        let answers: [(&[u8], &[u8]); 4] = [
            (b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello", b"hello"),
            (
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nhel\r\n2\r\nlo\r\n0\r\n\r\n",
                b"hello",
            ),
            (b"HTTP/1.1 200 OK\r\n\r\nhello", b"hello"),
            (b"HTTP/1.1 204 No Content\r\n\r\n", b""),
        ];
        for (answer, body) in answers {
            for size in [1, 2, 7, 1000] {
                let (mut response, _) = get(answer, size);
                assert_eq!(response.read_all().unwrap(), body);
                let (mut response, _) = get(answer, size);
                let mut data = Vec::new();
                let mut two = [0; 2];
                while let count @ 1.. = Read::read(&mut response, &mut two).unwrap() {
                    data.extend_from_slice(&two[..count]);
                }
                assert_eq!(data, body);
            }
        }
    }

    #[test]
    fn notices_when_the_end_is_missing() {
        let (mut response, _) = get(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nhello", 100);
        assert!(response.read_all().is_err());
    }

    #[test]
    fn sorts_and_escapes_queries() {
        let query = Query::new().set("t", "a b").set("all", "1").text("none", "").flag("x", false);
        assert_eq!(query.suffix(), "?all=1&t=a%20b");
        assert_eq!(path_part("lib/web:1@x y"), "lib/web:1@x%20y");
    }
}
