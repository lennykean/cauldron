//! Stands between a client and the engine, and writes down what they say.

use crate::exchange::{Exchange, Piece, Request};
use crate::socket::{Socket, listen};
use std::io::{Read, Write};
use std::net::Shutdown;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Shorter ones are only the time that the engine needs.
const PAUSE: Duration = Duration::from_millis(700);

pub struct Relay {
    /// For `DOCKER_HOST`.
    pub address: String,
    ended: Arc<AtomicBool>,
    seen: Arc<Mutex<Vec<Connection>>>,
}

#[derive(Default)]
struct Connection {
    request: Request,
    /// All bytes after the head.
    sent: Vec<u8>,
    is_chunked: bool,
    closed: bool,
    left: bool,
    answer: Vec<Piece>,
    last: Option<Instant>,
    ended: bool,
}

impl Relay {
    /// `host` is that of the engine, as in `DOCKER_HOST`. With a path, the relay itself has a Unix
    /// socket there.
    pub fn start(host: &str, path: Option<&Path>) -> Relay {
        let (listener, address) = listen(path);
        let engine = host.to_owned();
        let ended = Arc::new(AtomicBool::new(false));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let relay = Relay { address, ended: ended.clone(), seen: seen.clone() };
        std::thread::spawn(move || {
            loop {
                let client = listener.accept();
                if ended.load(Ordering::SeqCst) {
                    break;
                }
                let (seen, engine) = (seen.clone(), engine.clone());
                std::thread::spawn(move || serve(client, &engine, &seen));
            }
        });
        relay
    }

    /// What was said. Connections that are still open have ended for the client.
    pub fn end(&self) -> Vec<Exchange> {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(2)
            && !self.seen.lock().unwrap().iter().all(|connection| connection.ended)
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        self.ended.store(true, Ordering::SeqCst);
        // The thread that accepts connections notices the end with one more.
        let _ = Socket::connect(&self.address);
        let mut seen = self.seen.lock().unwrap();
        seen.drain(..)
            .map(|mut connection| {
                let sent = &connection.sent;
                if !connection.request.is_upgraded {
                    let body = if connection.is_chunked { unchunk(sent) } else { sent.clone() };
                    connection.request.set_body(&body);
                }
                let Connection { request, answer, left, .. } = connection;
                Exchange { request, answer, left }
            })
            .collect()
    }
}

/// Reads the head of a request. The second part is what came after it.
pub fn read_head(client: &mut Socket) -> Option<(String, Vec<u8>)> {
    let mut data = Vec::new();
    let mut space = [0; 65536];
    loop {
        if let Some(end) = data.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            let rest = data.split_off(end + 4);
            data.truncate(end);
            return Some((String::from_utf8_lossy(&data).into(), rest));
        }
        match client.read(&mut space) {
            Ok(0) | Err(_) => return None,
            Ok(count) => data.extend_from_slice(&space[..count]),
        }
    }
}

fn serve(mut client: Socket, engine: &str, seen: &Arc<Mutex<Vec<Connection>>>) {
    let Some((head, rest)) = read_head(&mut client) else { return };
    let request = Request::from_head(&head);
    let is_upgraded = request.is_upgraded;
    let is_chunked = head.to_lowercase().contains("transfer-encoding: chunked");
    let id = {
        let mut seen = seen.lock().unwrap();
        seen.push(Connection { request, is_chunked, sent: rest.clone(), ..Connection::default() });
        seen.len() - 1
    };
    let mut server = Socket::connect(engine).unwrap();
    // Go asks for compressed answers by itself, and the command does not.
    let wants = |line: &&str| !line.to_lowercase().starts_with("accept-encoding:");
    let head = head.split("\r\n").filter(wants).collect::<Vec<_>>().join("\r\n");
    // One request for each connection, so that the end of an answer is the end of it.
    let close = if is_upgraded { "" } else { "\r\nConnection: close" };
    server.write_all(format!("{head}{close}\r\n\r\n").as_bytes()).unwrap();
    server.write_all(&rest).unwrap();

    let (mut from, mut to, up) =
        (client.try_clone().unwrap(), server.try_clone().unwrap(), seen.clone());
    std::thread::spawn(move || {
        let mut space = [0; 65536];
        loop {
            let count = from.read(&mut space).unwrap_or(0);
            // Written down first, because the answer can be very fast.
            if let Some(connection) = up.lock().unwrap().get_mut(id) {
                connection.sent.extend_from_slice(&space[..count]);
                connection.closed |= count == 0;
            }
            if count == 0 || to.write_all(&space[..count]).is_err() {
                break;
            }
        }
        let _ = to.shutdown(Shutdown::Write);
    });

    let mut space = [0; 65536];
    loop {
        let count = server.read(&mut space).unwrap_or(0);
        {
            let mut seen = seen.lock().unwrap();
            let requests = seen.len();
            let Some(connection) = seen.get_mut(id) else { break };
            connection.ended |= count == 0;
            add(connection, requests, &space[..count]);
        }
        if count == 0 || client.write_all(&space[..count]).is_err() {
            break;
        }
    }
    if let Some(connection) = seen.lock().unwrap().get_mut(id) {
        connection.ended = true;
    }
    let _ = client.shutdown(Shutdown::Both);
}

/// The end of an answer is a piece without data, if something else has happened before it.
fn add(connection: &mut Connection, requests: usize, data: &[u8]) {
    if connection.closed && !connection.request.is_upgraded {
        connection.left |= !data.is_empty();
        return;
    }
    let last = connection.last.replace(Instant::now());
    let paused = !data.is_empty() && last.is_some_and(|last| last.elapsed() > PAUSE);
    let (input, closed) = if connection.request.is_upgraded {
        (connection.sent.len(), connection.closed)
    } else {
        (0, false)
    };
    match connection.answer.last_mut() {
        Some(last)
            if !paused && (last.requests, last.input, last.closed) == (requests, input, closed) =>
        {
            last.data.extend_from_slice(data);
        }
        Some(last) if data.is_empty() && (last.input, last.closed) == (input, closed) => {}
        _ => {
            connection.answer.push(Piece {
                requests,
                input,
                closed,
                paused,
                busy: 0,
                data: data.into(),
            });
        }
    }
}

pub fn unchunk(data: &[u8]) -> Vec<u8> {
    chunks(data, false).into_iter().flat_map(|range| &data[range]).copied().collect()
}

/// Byte ranges of the payload, without the chunk sizes and line breaks.
/// A recording can stop before the last chunk ends. Requests need complete chunks.
pub fn chunks(data: &[u8], partial: bool) -> Vec<std::ops::Range<usize>> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(end) = data[at..].windows(2).position(|bytes| bytes == b"\r\n") {
        let size = std::str::from_utf8(&data[at..at + end]).ok();
        let Some(size) = size.and_then(|size| usize::from_str_radix(size, 16).ok()) else { break };
        at += end + 2;
        let remaining = data.len() - at;
        if size == 0 || size > remaining && !partial {
            break;
        }
        out.push(at..at + size.min(remaining));
        if remaining.saturating_sub(size) < 2 {
            break;
        }
        at += size + 2;
    }
    out
}
