//! The API over HTTP/1.1, for programs that find it at `/var/run/docker.sock`, such as the
//! `cauldron` command. The bytes can come from anywhere: from a socket in a container, or from one on
//! the PC.
//!
//! It has what clients of Docker use: several requests on one connection, bodies with a length or in
//! chunks, and connections that turn into plain bytes in both directions. `attach` and `exec` do that.

use crate::api::{ApiError, Input, Request, RequestBody, Response, Result};
use crate::{Engine, Host};
use futures::channel::mpsc;
use futures::future::{Either, FutureExt, LocalBoxFuture, select};
use futures::stream::{self, StreamExt};
use futures::{SinkExt, pin_mut};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::task::Poll;
use std::time::Duration;
use wci_api::API_VERSION;

/// What comes before the body cannot be longer than this, in bytes.
const LONGEST_HEAD: usize = 64 << 10;
/// An answer that is ready can have this many bytes to be sent in one piece.
const LONGEST_READY: usize = 1 << 20;
/// How long an answer can go on after the client has closed its side, because it can still read. And
/// how long a client may take to send the rest of a body that nobody reads.
const PATIENCE: Duration = Duration::from_secs(1);

/// Who may send requests. By default, everyone who can open a connection.
#[derive(Clone, Debug, Default)]
pub struct Access {
    /// Each request needs this in its `Authorization` header, after `Bearer`.
    pub token: Option<String>,
    /// For a port on the PC, which the pages in a browser can reach, too. Each request has to name
    /// one of these hosts and must not come from a page. Empty means that no page can get here.
    pub hosts: Vec<String>,
}

impl Access {
    fn check(&self, headers: &BTreeMap<String, String>) -> Result<()> {
        let header = |name: &str| headers.get(name).map_or("", String::as_str);
        if self.token.as_ref().is_some_and(|it| header("authorization") != format!("Bearer {it}")) {
            let message = "The access token is missing or wrong. The engine creates a new one each time it starts";
            return Err(ApiError { status: 401, message: message.into() });
        }
        if !self.hosts.is_empty() {
            let host = header("host");
            // The port can be another one, for example after `docker run -p`.
            let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
            if headers.contains_key("origin") || !self.hosts.iter().any(|it| it == name) {
                return Err(ApiError::forbidden("Web pages have no access to the engine"));
            }
        }
        Ok(())
    }
}

/// The connection is over, because the client has left or has sent nonsense.
struct Over;

/// What a request says before its body.
#[derive(Debug, PartialEq, Eq)]
struct Head {
    method: String,
    path: String,
    /// HTTP/1.1 and not 1.0.
    is_new: bool,
    headers: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Length {
    Bytes(u64),
    Chunked,
}

impl<H: Host> Engine<H> {
    /// Answers everything that a client sends on one connection, until one of both ends it. If the
    /// client is gone, drop the future: then everything stops that goes on for it.
    pub async fn serve_http(
        &self,
        input: crate::host::Bytes,
        output: mpsc::Sender<Vec<u8>>,
        access: &Access,
    ) {
        let mut reader = Reader::new(input);
        let mut writer = Writer { output };
        while let Ok(true) = self.answer_http(&mut reader, &mut writer, access).await {}
    }

    /// The same for a client that sends the bytes as the input of a request, and gets them as its
    /// answer.
    pub(crate) fn http_over_request(&self, access: Access) -> Response {
        let (input, from_client) = mpsc::channel(0);
        let (sender, to_client) = mpsc::channel(0);
        let engine = self.clone();
        let from_client = from_client.map(Ok).boxed_local();
        let serve = async move { engine.serve_http(from_client, sender, &access).await };
        // The work is a part of the answer, so it stops together with it.
        let work = serve.into_stream().filter_map(async |()| None);
        let body = stream::select(to_client.map(Ok), work).boxed_local();
        let headers = BTreeMap::from([("content-type".into(), "application/http".into())]);
        Response { status: 101, headers, body, input: Some(input) }
    }

    /// Returns whether there can be another request after this one.
    async fn answer_http(
        &self,
        reader: &mut Reader,
        writer: &mut Writer,
        access: &Access,
    ) -> Result<bool, Over> {
        let text = match reader.head().await {
            Ok(Some(text)) => text,
            Ok(None) => return Ok(false),
            Err(error) => return writer.refuse(error).await,
        };
        let checked = Head::parse(&text).and_then(|head| {
            access.check(&head.headers)?;
            Ok((head.length()?, head))
        });
        let (length, head) = match checked {
            Ok(checked) => checked,
            Err(error) => return writer.refuse(error).await,
        };
        let stays_open = head.stays_open();
        let (asks_for_upgrade, goes_both_ways) = (head.asks_for_upgrade(), head.goes_both_ways());
        let answer = Answer { is_head: head.method == "HEAD", is_new: head.is_new, stays_open };
        let is_patient = head.headers.get("expect").is_some_and(|it| it == "100-continue");

        let (sender, body) = body_channel();
        let request = Request {
            method: head.method,
            path: head.path,
            headers: head.headers,
            body: RequestBody::Stream(body),
            upgrade: asks_for_upgrade || goes_both_ways,
        };
        if is_patient && length != Length::Bytes(0) {
            writer.send(b"HTTP/1.1 100 Continue\r\n\r\n".to_vec()).await?;
        }

        let response = {
            let has_read_all = Cell::new(false);
            // The client can still be sending when the answer begins, or even when it has ended.
            let listen = async {
                if reader.pass_on_body(length, sender).await.is_ok() {
                    has_read_all.set(true);
                    reader.wait_for_end().await;
                }
            };
            // In a box, because the compiler does not know that this never comes back here.
            let answered: LocalBoxFuture<'_, _> = Box::pin(self.request_over_http(request));
            let respond = async {
                let mut response = answered.await;
                if response.input.is_none() && response.status != 101 {
                    writer.answer(response, answer).await?;
                    return Ok(None);
                }
                if !asks_for_upgrade && response.status == 101 {
                    response.status = 200;
                }
                writer.begin(&response).await?;
                Ok(Some(response))
            };
            pin_mut!(listen, respond);
            match select(respond, listen).await {
                Either::Left((result, listen)) => match result? {
                    Some(response) => response,
                    None if !stays_open => return Ok(false),
                    None if has_read_all.get() => return Ok(true),
                    None => {
                        self.within(PATIENCE, until(listen, || has_read_all.get())).await;
                        return Ok(has_read_all.get());
                    }
                },
                Either::Right(((), respond)) => match self.within(PATIENCE, respond).await {
                    Some(Ok(Some(response))) => response,
                    _ => return Ok(false),
                },
            }
        };
        let Response { mut body, input, .. } = response;
        let output = async {
            while let Some(Ok(piece)) = body.next().await {
                writer.send(piece).await?;
            }
            Ok(())
        };
        let input = async {
            if let Some(input) = input {
                reader.pass_on(input).await;
            }
            // The output can go on after the input has ended.
            futures::future::pending::<()>().await;
        };
        pin_mut!(output, input);
        match select(output, input).await {
            Either::Left((result, _)) => result.map(|()| false),
            Either::Right(_) => Ok(false),
        }
    }
}

/// Lets a task go on until it is done, or until something is true.
async fn until(task: impl Future<Output = ()>, is_enough: impl Fn() -> bool) {
    pin_mut!(task);
    futures::future::poll_fn(|context| {
        let is_done = task.as_mut().poll(context).is_ready();
        if is_done || is_enough() { Poll::Ready(()) } else { Poll::Pending }
    })
    .await;
}

impl Head {
    fn parse(text: &str) -> Result<Self> {
        let invalid = || ApiError::invalid("This is not a valid HTTP request");
        let mut lines = text.lines();
        let first: Vec<&str> = lines.next().unwrap_or_default().split(' ').collect();
        let [method, target, version] = first[..] else { return Err(invalid()) };
        let is_new = match version {
            "HTTP/1.1" => true,
            "HTTP/1.0" => false,
            _ => return Err(invalid()),
        };
        // `http://docker/info` is as good as `/info`.
        let path = match target.strip_prefix("http://") {
            Some(rest) => rest.find('/').map_or("/", |start| &rest[start..]),
            None => target,
        };
        if method.is_empty() || !path.starts_with('/') {
            return Err(invalid());
        }
        let mut headers: BTreeMap<String, String> = BTreeMap::new();
        for line in lines {
            let (name, value) = line.split_once(':').ok_or_else(invalid)?;
            if name.is_empty() || name.contains(|c: char| c.is_whitespace()) {
                return Err(invalid());
            }
            let value = value.trim();
            headers
                .entry(name.to_ascii_lowercase())
                .and_modify(|all| *all += &format!(", {value}"))
                .or_insert_with(|| value.into());
        }
        Ok(Head { method: method.into(), path: path.into(), is_new, headers })
    }

    fn length(&self) -> Result<Length> {
        let encoding = self.headers.get("transfer-encoding").map(String::as_str);
        match (encoding, self.headers.get("content-length")) {
            (Some(encoding), None) if encoding.eq_ignore_ascii_case("chunked") => {
                Ok(Length::Chunked)
            }
            (Some(_), _) => Err(ApiError::invalid("The length of the body is not clear")),
            (None, None) => Ok(Length::Bytes(0)),
            (None, Some(length)) => {
                let length = length.parse().map(Length::Bytes);
                length.map_err(|_| ApiError::invalid("The length of the body is not a number"))
            }
        }
    }

    fn has_option(&self, option: &str) -> bool {
        let options = self.headers.get("connection").map_or("", String::as_str);
        options.split(',').any(|it| it.trim().eq_ignore_ascii_case(option))
    }

    fn stays_open(&self) -> bool {
        self.is_new && !self.has_option("close")
    }

    fn asks_for_upgrade(&self) -> bool {
        self.headers.contains_key("upgrade") && self.has_option("upgrade")
    }

    /// Docker lets the client of these go both ways even if it has not asked for it.
    fn goes_both_ways(&self) -> bool {
        let path = self.path.split('?').next().unwrap_or_default();
        let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        self.method == "POST"
            && matches!(parts[..], [.., "containers", _, "attach"] | [.., "exec", _, "start"])
    }
}

/// The client's side of a body that arrives piece by piece.
pub(crate) struct BodySender(mpsc::Sender<Option<Vec<u8>>>);

impl BodySender {
    /// Returns false if nobody wants the rest.
    pub async fn send(&mut self, data: Vec<u8>) -> bool {
        self.0.send(Some(data)).await.is_ok()
    }

    /// This was everything. Does not wait until somebody has read it: nobody reads the empty body of a
    /// request that waits for a person, and the engine has to notice when its program ends.
    pub async fn finish(mut self) {
        let _ = self.0.feed(None).await;
    }
}

/// A body that arrives piece by piece. If the sender goes away without finishing it, the body ends
/// with an error, so that nobody takes the half of an archive for a whole one.
pub(crate) fn body_channel() -> (BodySender, crate::host::Bytes) {
    let (sender, receiver) = mpsc::channel(0);
    let body = stream::unfold(Some(receiver), |receiver| async move {
        let mut receiver: mpsc::Receiver<Option<Vec<u8>>> = receiver?;
        match receiver.next().await {
            Some(Some(data)) => Some((Ok(data), Some(receiver))),
            Some(None) => None,
            None => Some((Err("The client left before it had sent everything".into()), None)),
        }
    });
    // Whoever collects the start of a body may ask again after the end. Without this, that is a panic,
    // and everything stops.
    (BodySender(sender), body.fuse().boxed_local())
}

struct Reader {
    input: crate::host::Bytes,
    waiting: Vec<u8>,
    /// How much of `waiting` was read. Removing every line at once would take too long.
    start: usize,
}

impl Reader {
    fn new(input: crate::host::Bytes) -> Self {
        Reader { input, waiting: Vec::new(), start: 0 }
    }

    /// What has arrived, and nobody has read yet.
    fn rest(&self) -> &[u8] {
        &self.waiting[self.start..]
    }

    fn take(&mut self, length: usize) -> Vec<u8> {
        if self.start == 0 && length == self.waiting.len() {
            return std::mem::take(&mut self.waiting);
        }
        let bytes = self.rest()[..length].to_vec();
        self.start += length;
        bytes
    }

    /// Waits for more. Returns false if there is no more.
    async fn wait(&mut self) -> bool {
        match self.input.next().await {
            Some(Ok(data)) => {
                self.waiting.drain(..std::mem::take(&mut self.start));
                self.waiting.extend(data);
            }
            _ => return false,
        }
        true
    }

    /// Reads everything before an empty line. `None` means that the client has nothing more to say.
    async fn head(&mut self) -> Result<Option<String>> {
        let mut searched = 0;
        loop {
            // Some clients send an empty line after a body.
            while self.rest().starts_with(b"\r\n") {
                self.start += 2;
            }
            let from = searched.min(self.rest().len());
            let found = self.rest()[from..].windows(4).position(|end| end == b"\r\n\r\n");
            if let Some(end) = found.map(|at| at + from) {
                let head = String::from_utf8(self.take(end));
                self.start += 4;
                return head.map(Some).map_err(|_| ApiError::invalid("A header is not text"));
            }
            if self.rest().len() > LONGEST_HEAD {
                return Err(ApiError { status: 431, message: "The headers are too long".into() });
            }
            searched = self.rest().len().saturating_sub(3);
            if !self.wait().await {
                return Ok(None);
            }
        }
    }

    /// Reads at most `limit` bytes. `None` means that there is no more.
    async fn piece(&mut self, limit: u64) -> Option<Vec<u8>> {
        if self.rest().is_empty() && !self.wait().await {
            return None;
        }
        let length = usize::try_from(limit).unwrap_or(usize::MAX).min(self.rest().len());
        Some(self.take(length))
    }

    async fn line(&mut self) -> Result<String, Over> {
        loop {
            if let Some(end) = self.rest().windows(2).position(|end| end == b"\r\n") {
                let line = String::from_utf8(self.take(end));
                self.start += 2;
                return line.map_err(|_| Over);
            }
            if self.rest().len() > LONGEST_HEAD || !self.wait().await {
                return Err(Over);
            }
        }
    }

    /// Passes on `length` bytes of a body. If nobody wants them, they are thrown away, because the
    /// next request comes after them.
    async fn pass_on_bytes(&mut self, mut length: u64, body: &mut BodySender) -> Result<(), Over> {
        while length > 0 {
            let piece = self.piece(length).await.ok_or(Over)?;
            length -= piece.len() as u64;
            if !piece.is_empty() {
                body.send(piece).await;
            }
        }
        Ok(())
    }

    async fn pass_on_body(&mut self, length: Length, mut body: BodySender) -> Result<(), Over> {
        match length {
            Length::Bytes(length) => self.pass_on_bytes(length, &mut body).await?,
            Length::Chunked => loop {
                let line = self.line().await?;
                let size = line.split(';').next().unwrap_or_default().trim();
                let size = u64::from_str_radix(size, 16).map_err(|_| Over)?;
                if size == 0 {
                    // There can be more headers here. Nobody uses them.
                    while !self.line().await?.is_empty() {}
                    break;
                }
                self.pass_on_bytes(size, &mut body).await?;
                if !self.line().await?.is_empty() {
                    return Err(Over);
                }
            },
        }
        body.finish().await;
        Ok(())
    }

    /// Waits until the client sends no more. What it sends until then is for the next request, or
    /// for the program that gets the connection.
    async fn wait_for_end(&mut self) {
        while self.wait().await {
            if self.rest().len() > LONGEST_HEAD {
                // Everything else can wait at the client.
                futures::future::pending::<()>().await;
            }
        }
    }

    /// Passes on everything until the client sends no more.
    async fn pass_on(&mut self, mut input: Input) {
        while let Some(piece) = self.piece(u64::MAX).await {
            // If the program does not read any more, the data is lost, but the client can go on.
            let _ = input.send(piece).await;
        }
    }
}

struct Writer {
    output: mpsc::Sender<Vec<u8>>,
}

/// How the client wants its answer.
#[derive(Clone, Copy)]
struct Answer {
    /// Only the headers.
    is_head: bool,
    is_new: bool,
    stays_open: bool,
}

impl Writer {
    async fn send(&mut self, data: Vec<u8>) -> Result<(), Over> {
        self.output.send(data).await.map_err(|_| Over)
    }

    async fn refuse(&mut self, error: ApiError) -> Result<bool, Over> {
        let answer = Answer { is_head: false, is_new: true, stays_open: false };
        self.answer(error.into(), answer).await.map(|()| false)
    }

    /// The headers of a connection that goes both ways from now on.
    async fn begin(&mut self, response: &Response) -> Result<(), Over> {
        let mut more = String::new();
        if response.status == 101 && !response.headers.contains_key("upgrade") {
            more += "Connection: Upgrade\r\nUpgrade: tcp\r\n";
        }
        self.send(head(response.status, &response.headers, &more)).await
    }

    async fn answer(&mut self, response: Response, how: Answer) -> Result<(), Over> {
        let Response { status, headers, mut body, .. } = response;
        let close = if how.stays_open { "" } else { "Connection: close\r\n" };
        if how.is_head || matches!(status, 204 | 304) {
            return self.send(head(status, &headers, close)).await;
        }
        // Most answers are complete right away, and the client learns how long they are. With all
        // others, it has to see now that they have begun: `docker run` waits for that before it
        // starts the container.
        let (mut ready, mut has_ended) = (Vec::new(), false);
        while let Some(next) = body.next().now_or_never() {
            match next {
                Some(piece) => ready.extend(piece.map_err(|_| Over)?),
                None => has_ended = true,
            }
            if has_ended || ready.len() > LONGEST_READY {
                break;
            }
        }
        // For some, the engine says how long they will be.
        let expected: Option<u64> = headers.get("content-length").and_then(|it| it.parse().ok());
        let length = match (has_ended, how.is_new) {
            _ if expected.is_some() => String::new(),
            (true, _) => format!("Content-Length: {}\r\n", ready.len()),
            (false, true) => "Transfer-Encoding: chunked\r\n".into(),
            // The end of the connection is the end of the answer.
            (false, false) => String::new(),
        };
        let mut start = head(status, &headers, &format!("{length}{close}"));
        let mut sent = ready.len() as u64;
        // Without its proper end, the client knows that this is not the whole answer.
        let is_complete = |sent| expected.is_none_or(|expected| sent == expected);
        if has_ended {
            start.extend(ready);
            self.send(start).await?;
            return if is_complete(sent) { Ok(()) } else { Err(Over) };
        }
        let in_chunks = how.is_new && expected.is_none();
        let piece = |piece: Vec<u8>| match in_chunks {
            _ if piece.is_empty() => Vec::new(),
            true => [format!("{:x}\r\n", piece.len()).as_bytes(), &piece, b"\r\n"].concat(),
            false => piece,
        };
        start.extend(piece(ready));
        self.send(start).await?;
        while let Some(next) = body.next().await {
            let next = next.map_err(|_| Over)?;
            sent += next.len() as u64;
            if !next.is_empty() {
                self.send(piece(next)).await?;
            }
        }
        if !is_complete(sent) {
            return Err(Over);
        }
        if in_chunks { self.send(b"0\r\n\r\n".to_vec()).await } else { Ok(()) }
    }
}

/// Everything before the body. `more` are complete lines.
fn head(status: u16, headers: &BTreeMap<String, String>, more: &str) -> Vec<u8> {
    let version = env!("CARGO_PKG_VERSION");
    let mut text = format!(
        "HTTP/1.1 {status} {}\r\nApi-Version: {API_VERSION}\r\nDocker-Experimental: false\r\nOstype: linux\r\nServer: Cauldron/{version} (linux)\r\n",
        reason(status)
    );
    for (name, value) in headers {
        // These are in every answer.
        if !["api-version", "ostype"].contains(&name.as_str()) {
            text += &format!("{}: {value}\r\n", capitalize(name));
        }
    }
    text += more;
    text += "\r\n";
    text.into_bytes()
}

/// `content-type` becomes `Content-Type`. To clients, both are the same, and people read this one
/// more easily.
fn capitalize(name: &str) -> String {
    let words = name.split('-').map(|word| {
        let mut letters = word.chars();
        letters.next().map_or(String::new(), |first| {
            format!("{}{}", first.to_ascii_uppercase(), letters.as_str())
        })
    });
    words.collect::<Vec<_>>().join("-")
}

fn reason(status: u16) -> &'static str {
    match status {
        // This is how Docker writes it.
        101 => "UPGRADED",
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Request Entity Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;

    fn reader(pieces: &[&str]) -> Reader {
        let pieces: Vec<_> = pieces.iter().map(|piece| Ok(piece.as_bytes().to_vec())).collect();
        Reader::new(stream::iter(pieces).boxed_local())
    }

    fn head_of(text: &str) -> Head {
        Head::parse(text).unwrap()
    }

    #[test]
    fn reads_the_head_wherever_it_is_cut() {
        let text = "GET /info HTTP/1.1\r\nHost: docker\r\nA:  b \r\nA: c\r\n\r\nrest";
        for size in 1..text.len() {
            let pieces: Vec<&str> = (0..text.len())
                .step_by(size)
                .map(|at| &text[at..text.len().min(at + size)])
                .collect();
            let mut reader = reader(&pieces);
            let head = head_of(&block_on(reader.head()).unwrap().unwrap());
            assert_eq!((head.method.as_str(), head.path.as_str()), ("GET", "/info"));
            assert_eq!(head.headers["a"], "b, c");
            let mut rest = Vec::new();
            while let Some(piece) = block_on(reader.piece(2)) {
                rest.extend(piece);
            }
            assert_eq!(rest, b"rest", "in pieces of {size}");
        }
        assert_eq!(block_on(reader(&[""]).head()), Ok(None));
        assert_eq!(block_on(reader(&["GET / HT"]).head()), Ok(None));
        let long = "a".repeat(LONGEST_HEAD + 1);
        assert_eq!(block_on(reader(&[&long]).head()).unwrap_err().status, 431);
    }

    #[test]
    fn understands_what_clients_ask_for() {
        let head = head_of("GET http://docker/v1.45/info?a=b HTTP/1.1\r\n");
        assert_eq!(head.path, "/v1.45/info?a=b");
        assert!(head.stays_open());
        assert!(!head_of("GET / HTTP/1.0\r\n").stays_open());
        assert!(!head_of("GET / HTTP/1.1\r\nConnection: Close\r\n").stays_open());
        let head = head_of("POST /a HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n");
        assert!(head.asks_for_upgrade() && !head.goes_both_ways());
        let head = head_of("POST /v1.45/containers/a/attach?stream=1 HTTP/1.1\r\n");
        assert!(!head.asks_for_upgrade() && head.goes_both_ways());
        for bad in ["", "GET", "GET /", "GET / HTTP/2", "GET a HTTP/1.1", "GET / HTTP/1.1\r\nab c"]
        {
            assert!(Head::parse(bad).is_err(), "{bad:?} was accepted");
        }
    }

    #[test]
    fn keeps_web_pages_out() {
        let check = |access: &Access, headers: &[(&str, &str)]| {
            let headers = headers.iter().map(|(name, value)| (name.to_string(), value.to_string()));
            access.check(&headers.collect()).map_err(|error| error.status)
        };
        let everyone = Access::default();
        assert_eq!(check(&everyone, &[("host", "docker")]), Ok(()));
        let token = Access { token: Some("abc".into()), hosts: Vec::new() };
        assert_eq!(check(&token, &[("authorization", "Bearer abc")]), Ok(()));
        assert_eq!(check(&token, &[("authorization", "Bearer abd")]), Err(401));
        assert_eq!(check(&token, &[]), Err(401));
        let port = Access { token: None, hosts: vec!["localhost".into(), "127.0.0.1".into()] };
        assert_eq!(check(&port, &[("host", "localhost:2375")]), Ok(()));
        assert_eq!(check(&port, &[("host", "127.0.0.1")]), Ok(()));
        assert_eq!(check(&port, &[("host", "evil.example:2375")]), Err(403), "a name of its own");
        let page = [("host", "localhost:2375"), ("origin", "https://evil.example")];
        assert_eq!(check(&port, &page), Err(403));
    }

    #[test]
    fn knows_how_long_a_body_is() {
        let length = |headers: &str| head_of(&format!("GET / HTTP/1.1\r\n{headers}")).length();
        assert_eq!(length(""), Ok(Length::Bytes(0)));
        assert_eq!(length("Content-Length: 12\r\n"), Ok(Length::Bytes(12)));
        assert_eq!(length("Transfer-Encoding: Chunked\r\n"), Ok(Length::Chunked));
        assert!(length("Content-Length: 12\r\nTransfer-Encoding: chunked\r\n").is_err());
        assert!(length("Content-Length: 1, 2\r\n").is_err());
        assert!(length("Content-Length: x\r\n").is_err());
    }

    /// Reads a body, and what comes after it.
    fn body(length: Length, text: &str, size: usize) -> (Vec<u8>, bool, Vec<u8>) {
        let pieces: Vec<&str> =
            (0..text.len()).step_by(size).map(|at| &text[at..text.len().min(at + size)]).collect();
        let mut reader = reader(&pieces);
        let (sender, mut body) = body_channel();
        let read = async {
            let (mut bytes, mut is_whole) = (Vec::new(), true);
            while let Some(piece) = body.next().await {
                match piece {
                    Ok(piece) => bytes.extend(piece),
                    Err(_) => is_whole = false,
                }
            }
            (bytes, is_whole)
        };
        let (_, (bytes, is_whole)) =
            block_on(futures::future::join(reader.pass_on_body(length, sender), read));
        (bytes, is_whole, reader.rest().to_vec())
    }

    #[test]
    fn reads_bodies() {
        for size in 1..10 {
            let (bytes, is_whole, _) = body(Length::Bytes(5), "hello", size);
            assert_eq!((bytes, is_whole), (b"hello".to_vec(), true));
            let chunks = "5\r\nhello\r\n1;a=b\r\n!\r\n0\r\nA: b\r\n\r\n";
            let (bytes, is_whole, _) = body(Length::Chunked, chunks, size);
            assert_eq!((bytes, is_whole), (b"hello!".to_vec(), true));
        }
        let (bytes, is_whole, rest) = body(Length::Bytes(5), "hello, world", 100);
        assert_eq!((bytes, is_whole, rest), (b"hello".to_vec(), true, b", world".to_vec()));
        assert!(!body(Length::Bytes(5), "hell", 100).1, "it is not complete");
        assert!(!body(Length::Chunked, "5\r\nhello\r\n", 100).1, "it is not complete");
    }
}
