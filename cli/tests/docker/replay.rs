//! Plays the engine, with the answers that a real one has given.

use crate::compare::without_place;
use crate::exchange::{Exchange, Request};
use crate::relay::{read_head, unchunk};
use crate::socket::{Socket, listen};
use std::io::{Read, Write};
use std::net::Shutdown;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// How long a pause of the engine is, which was longer in the recording.
const PAUSE: Duration = Duration::from_millis(100);

/// How long an answer waits for what the client does first.
const PATIENCE: Duration = Duration::from_secs(8);

pub struct Server {
    pub address: String,
    state: Arc<(Mutex<State>, Condvar)>,
}

#[derive(Default)]
struct State {
    exchanges: Vec<Exchange>,
    /// Which of them the client has asked for.
    used: Vec<bool>,
    has_input: bool,
    problems: Vec<String>,
    /// Requests that are being served.
    open: usize,
    ended: bool,
}

impl Server {
    /// Without input for the program, it makes no difference if the client says that there is none.
    /// `folder` is where the client runs. With a path, there is a Unix socket.
    pub fn start(
        exchanges: &[Exchange],
        has_input: bool,
        folder: &Path,
        path: Option<&Path>,
    ) -> Server {
        let (listener, address) = listen(path);
        // Every client asks for the version in its own way.
        let used = exchanges.iter().map(|exchange| is_ping(&exchange.request)).collect();
        let state = State { exchanges: exchanges.into(), used, has_input, ..State::default() };
        let state = Arc::new((Mutex::new(state), Condvar::new()));
        let server = Server { address, state: state.clone() };
        let folder = folder.to_owned();
        std::thread::spawn(move || {
            loop {
                let client = listener.accept();
                if state.0.lock().unwrap().ended {
                    break;
                }
                let (state, folder) = (state.clone(), folder.clone());
                std::thread::spawn(move || serve(client, &folder, &state));
            }
        });
        server
    }

    /// What the client did in another way than Docker's.
    pub fn end(&self) -> Vec<String> {
        let (state, changed) = &*self.state;
        let mut state = state.lock().unwrap();
        state.ended = true;
        changed.notify_all();
        let _ = Socket::connect(&self.address);
        // A client may leave before its last request was read.
        let wait = changed.wait_timeout_while(state, PATIENCE, |state| state.open > 0);
        let mut state = wait.unwrap().0;
        let mut problems = std::mem::take(&mut state.problems);
        for (exchange, used) in state.exchanges.iter().zip(&state.used) {
            // Docker's client sometimes asks for more than it shows.
            if !used && !only_reads(exchange) {
                problems.push(format!("missing request: {}", shown(&exchange.request)));
            }
        }
        problems
    }
}

/// Nothing has changed through this request.
fn only_reads(exchange: &Exchange) -> bool {
    let target = &exchange.request.target;
    let read = target.starts_with("GET ") || target.starts_with("HEAD ");
    // How often the client tries to set the size of a terminal is only a question of time.
    let failed = || exchange.answer.first().is_some_and(|answer| !answer.data.starts_with(OK));
    read || target.ends_with("/wait") || target.ends_with("/resize") && failed()
}

const OK: &[u8] = b"HTTP/1.1 2";

fn is_ping(request: &Request) -> bool {
    request.target.ends_with("/_ping")
}

pub fn shown(request: &Request) -> String {
    let plain = request.plain();
    let mut out = plain.target;
    for (name, values) in plain.query {
        out.push_str(&format!("\n      {name}={}", values.join(", ")));
    }
    for (name, value) in plain.headers {
        out.push_str(&format!("\n      {name}: {value}"));
    }
    if !plain.body.is_null() {
        out.push_str(&format!("\n      {}", plain.body));
    }
    out
}

fn serve(mut client: Socket, folder: &Path, state: &Arc<(Mutex<State>, Condvar)>) {
    let (lock, changed) = &**state;
    let Some((head, mut rest)) = read_head(&mut client) else { return };
    lock.lock().unwrap().open += 1;
    let mut request = Request::from_head(&head);
    if !request.is_upgraded {
        read_body(&mut client, &head, &mut rest);
        request.set_body(&rest);
        request.change_body(|text| without_place(text, "", folder));
        rest.clear();
    }
    let found = {
        let mut state = lock.lock().unwrap();
        let found = state.find(&request);
        if found.is_none() {
            state.problems.push(format!("another request: {}", shown(&request)));
        }
        changed.notify_all();
        found
    };
    match found {
        Some((id, exchange)) => answer(client, rest, id, &exchange, state),
        None => {
            let text = r#"{"message":"this request is not in the recording"}"#;
            let head = "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json";
            let _ = write!(client, "{head}\r\nContent-Length: {}\r\n\r\n{text}", text.len());
        }
    }
    lock.lock().unwrap().open -= 1;
    changed.notify_all();
}

impl State {
    /// The answer to a request, or to the one that is the closest to it.
    fn find(&mut self, request: &Request) -> Option<(usize, Exchange)> {
        if is_ping(request) {
            let id = self.exchanges.iter().position(|exchange| is_ping(&exchange.request))?;
            return Some((id, self.exchanges[id].clone()));
        }
        let plain = request.plain();
        let free = |id: &usize| !self.used[*id];
        let same_target = |id: &usize| self.exchanges[*id].request.target == request.target;
        let is_same = |id: &usize| {
            let other = self.exchanges[*id].request.plain();
            (&other.query, &other.headers, &other.body)
                == (&plain.query, &plain.headers, &plain.body)
        };
        let same: Vec<usize> = (0..self.exchanges.len()).filter(same_target).collect();
        // A client can say as often as it likes how large the window is.
        if request.target.ends_with("/resize")
            && !same.iter().any(free)
            && let Some(id) = same.iter().copied().rfind(is_same)
        {
            return Some((id, self.exchanges[id].clone()));
        }
        let candidates: Vec<usize> = same.into_iter().filter(free).collect();
        let exact = candidates.iter().copied().find(is_same);
        let id = exact.or(candidates.first().copied())?;
        self.used[id] = true;
        if exact.is_none() {
            let expected = shown(&self.exchanges[id].request);
            self.problems
                .push(format!("expected request: {expected}\n    but it was: {}", shown(request)));
        }
        Some((id, self.exchanges[id].clone()))
    }
}

fn read_body(client: &mut Socket, head: &str, data: &mut Vec<u8>) {
    let head = head.to_lowercase();
    let chunked = head.contains("transfer-encoding: chunked");
    let length = head.split("content-length: ").nth(1).and_then(|rest| rest.lines().next());
    let length: usize = length.map_or(0, |length| length.trim().parse().unwrap());
    let mut space = [0; 65536];
    while if chunked { !data.ends_with(b"0\r\n\r\n") } else { data.len() < length } {
        match client.read(&mut space) {
            Ok(0) | Err(_) => break,
            Ok(count) => data.extend_from_slice(&space[..count]),
        }
    }
    if chunked {
        *data = unchunk(data);
    }
}

/// Sends an answer. What had to happen before a piece in the recording has to happen here, too.
fn answer(
    mut client: Socket,
    rest: Vec<u8>,
    id: usize,
    exchange: &Exchange,
    state: &Arc<(Mutex<State>, Condvar)>,
) {
    let (lock, changed) = &**state;
    let input = Arc::new((Mutex::new((rest.len(), false)), Condvar::new()));
    let request = &exchange.request;
    let is_deaf = request.target.ends_with("/attach") && !request.query.contains_key("stdin");
    if exchange.request.is_upgraded {
        let (mut client, input) = (client.try_clone().unwrap(), input.clone());
        std::thread::spawn(move || {
            let mut space = [0; 65536];
            loop {
                let count = client.read(&mut space).unwrap_or(0);
                let mut state = input.0.lock().unwrap();
                state.0 += count;
                state.1 |= count == 0;
                input.1.notify_all();
                if count == 0 {
                    break;
                }
            }
        });
    }
    for piece in &exchange.answer {
        let (late, has_input) = {
            let guard = lock.lock().unwrap();
            let waiting = |state: &mut State| {
                let before = state.exchanges.iter().zip(&state.used).take(piece.requests);
                let mut missing = before.filter(|(other, used)| !*used && !only_reads(other));
                !state.ended && missing.next().is_some()
            };
            let (state, end) = changed.wait_timeout_while(guard, PATIENCE, waiting).unwrap();
            (end.timed_out(), state.has_input && !is_deaf)
        };
        let missing = {
            let guard = input.0.lock().unwrap();
            let waiting = |(count, closed): &mut (usize, bool)| {
                *count < piece.input || piece.closed && has_input && !*closed
            };
            input.1.wait_timeout_while(guard, PATIENCE, waiting).unwrap().1.timed_out()
        };
        if late || missing {
            let what = if missing { "input" } else { "other requests" };
            let target = &exchange.request.target;
            let mut state = lock.lock().unwrap();
            state.problems.push(format!("the answer {id} to {target} waited in vain for {what}"));
        }
        if piece.paused {
            std::thread::sleep(PAUSE);
        }
        std::thread::sleep(Duration::from_secs(piece.busy));
        if client.write_all(&piece.data).is_err() {
            return;
        }
    }
    if exchange.left {
        let _ = client.read(&mut [0]);
    }
    let _ = client.shutdown(Shutdown::Both);
}
