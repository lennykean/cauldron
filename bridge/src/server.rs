//! Accepts WebSocket connections, and decides who may use the bridge.

use std::sync::Arc;
use std::time::Duration;

use futures_util::SinkExt;
use futures_util::stream::{SplitSink, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch};
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HOST, HeaderName, ORIGIN};
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error, Message};

use crate::dns::Dns;
use crate::link::{self, Link, Out};
use crate::net;
use crate::policy::Policy;
use crate::protocol::{self, FromClient, ToClient, close, same_token, short_reason};
use crate::session::{CLIENT, GATEWAY, Session};

type Socket = WebSocketStream<TcpStream>;

/// How long a client may take to open the WebSocket, and then to say hello.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// How many connections may be in that phase, so that strangers cannot pile up.
const MAX_HANDSHAKES: usize = 32;
const MAX_CLIENTS: usize = 16;

/// The largest IPv4 packet, and so the largest message.
pub const MAX_PACKET: usize = 65535;

pub struct Bridge {
    /// Pages and extensions that may connect.
    pub origins: Vec<String>,
    pub token: String,
    pub policy: Policy,
    pub dns: Dns,
    pub mtu: usize,
    pub clients: Arc<Semaphore>,
    /// Turns true when the bridge shuts down.
    pub closing: watch::Receiver<bool>,
}

impl Bridge {
    pub fn client_limit() -> Arc<Semaphore> {
        Arc::new(Semaphore::new(MAX_CLIENTS))
    }
}

pub async fn serve(listener: TcpListener, bridge: Arc<Bridge>) {
    let handshakes = Arc::new(Semaphore::new(MAX_HANDSHAKES));
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(error) => {
                crate::say!("could not accept a connection: {error}");
                tokio::time::sleep(crate::RETRY).await;
                continue;
            }
        };
        if let Ok(permit) = handshakes.clone().try_acquire_owned() {
            tokio::spawn(client(stream, bridge.clone(), permit));
        }
    }
}

/// Decides whether a request may open a WebSocket. Returns whether it already has the token.
fn check(request: &Request, bridge: &Bridge) -> Result<bool, String> {
    let header = |name: HeaderName| {
        let mut values = request.headers().get_all(name).iter();
        match (values.next(), values.next()) {
            (Some(value), None) => value.to_str().ok(),
            _ => None,
        }
    };
    // A page can point its own domain at 127.0.0.1. The Host header then still names that domain.
    let host = header(HOST).unwrap_or_default();
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    if name != "127.0.0.1" && !name.eq_ignore_ascii_case("localhost") {
        return Err(format!("refused a connection to the host name {host:?}"));
    }
    // Browsers always send the origin, and pages cannot change it.
    match header(ORIGIN) {
        Some(origin) if bridge.origins.iter().any(|o| o == origin) => {}
        Some(origin) => {
            return Err(format!(
                "refused a connection from {origin}. To allow it, use --origin {origin}"
            ));
        }
        None => return Err("refused a connection that does not name its origin".into()),
    }
    // A page cannot send this. The page's own server does, so that the page needs no token.
    if !request.headers().contains_key(AUTHORIZATION) {
        return Ok(false);
    }
    let given = header(AUTHORIZATION).and_then(|value| value.strip_prefix("Bearer "));
    if given.is_some_and(|token| same_token(token, &bridge.token)) {
        Ok(true)
    } else {
        Err("refused a connection with a wrong token".into())
    }
}

async fn client(stream: TcpStream, bridge: Arc<Bridge>, handshake: OwnedSemaphorePermit) {
    let _ = stream.set_nodelay(true);
    net::buffer_more(&stream);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_PACKET))
        .max_frame_size(Some(MAX_PACKET));
    let mut refusal = None;
    let mut has_token = false;
    #[allow(clippy::result_large_err)] // The library sets this type.
    let callback = |request: &Request, response: Response| match check(request, &bridge) {
        Ok(known) => {
            has_token = known;
            Ok(response)
        }
        Err(reason) => {
            refusal = Some(reason);
            let mut response = ErrorResponse::new(Some("not allowed\n".into()));
            *response.status_mut() = StatusCode::FORBIDDEN;
            Err(response)
        }
    };
    let accepted = tokio_tungstenite::accept_hdr_async_with_config(stream, callback, Some(config));
    let mut socket = match timeout(HANDSHAKE_TIMEOUT, accepted).await {
        Ok(Ok(socket)) => socket,
        Ok(Err(error)) => {
            match refusal {
                Some(reason) => crate::say_once!("{reason}"),
                None => crate::detail!("a connection failed: {error}"),
            }
            return;
        }
        Err(_) => return,
    };

    let ports = match hello(&mut socket, &bridge, has_token).await {
        Ok(ports) => ports,
        Err(None) => return,
        Err(Some((code, reason))) => {
            crate::say!("refused a client: {reason}");
            refuse(socket, code, &reason).await;
            return;
        }
    };
    let Ok(_client) = bridge.clients.clone().try_acquire_owned() else {
        refuse(socket, close::TOO_MANY_CLIENTS, "too many clients").await;
        return;
    };
    drop(handshake);
    crate::say!("a client connected");
    run(socket, bridge, ports).await;
    crate::say!("a client disconnected");
}

/// Reads the first message. `Err(None)` means that the client has already gone.
async fn hello(
    socket: &mut Socket,
    bridge: &Bridge,
    has_token: bool,
) -> Result<Vec<protocol::Port>, Option<(u16, String)>> {
    let message = match timeout(HANDSHAKE_TIMEOUT, socket.next()).await {
        Err(_) => return Err(Some((close::NO_HELLO, "no hello message in time".into()))),
        Ok(Some(Ok(message))) => message,
        Ok(_) => return Err(None),
    };
    let Message::Text(text) = message else {
        let reason = "the first message must be a hello message".into();
        return Err(Some((close::BAD_MESSAGE, reason)));
    };
    match protocol::parse(&text).map_err(Some)? {
        FromClient::Hello { token, publish, .. } => {
            if has_token || same_token(&token, &bridge.token) {
                Ok(publish)
            } else {
                Err(Some((close::WRONG_TOKEN, "wrong token".into())))
            }
        }
        _ => {
            let reason = "the first message must be a hello message".into();
            Err(Some((close::BAD_MESSAGE, reason)))
        }
    }
}

fn close_frame(code: u16, reason: &str) -> CloseFrame {
    CloseFrame {
        code: code.into(),
        reason: short_reason(reason).to_string().into(),
    }
}

async fn refuse(mut socket: Socket, code: u16, reason: &str) {
    let _ = timeout(Duration::from_secs(2), async {
        let _ = socket.close(Some(close_frame(code, reason))).await;
        // Read until the client has closed too, or the reason may never reach it.
        while let Some(Ok(_)) = socket.next().await {}
    })
    .await;
}

async fn run(socket: Socket, bridge: Arc<Bridge>, ports: Vec<protocol::Port>) {
    let (sink, mut messages) = socket.split();
    let (out, queue) = mpsc::channel(link::QUEUE);
    let link = Link {
        out: out.clone(),
        gateway: GATEWAY,
        mtu: bridge.mtu,
        start: std::time::Instant::now(),
    };
    let mut closing = bridge.closing.clone();
    let mut session = Session::new(bridge.clone(), link);
    let welcome = ToClient::Welcome {
        version: protocol::VERSION,
        address: CLIENT.to_string(),
        gateway: GATEWAY.to_string(),
        dns: GATEWAY.to_string(),
        mtu: bridge.mtu,
        ports: session.publish(&ports).await,
    };
    // Writing has its own task, so that a client that does not read cannot stop the bridge from
    // reading. Otherwise both sides could end up waiting for each other.
    let writer = tokio::spawn(write(sink, queue));
    let _ = out.send(Out::Text(welcome.to_json())).await;

    let mut cleanup = tokio::time::interval(Duration::from_secs(30));
    let reason = loop {
        tokio::select! {
            message = messages.next() => match message {
                Some(Ok(Message::Binary(packet))) => session.packet(packet),
                Some(Ok(Message::Text(text))) => {
                    if let Err(reason) = session.control(&text).await {
                        break Some(reason);
                    }
                }
                // The library answers pings.
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                Some(Err(Error::Capacity(_))) => {
                    break Some((close::BAD_MESSAGE, "a message is too large".into()));
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => break None,
            },
            () = session.next_arrival() => {}
            _ = cleanup.tick() => session.forget_finished(),
            _ = closing.changed() => break Some((1001, "the bridge is shutting down".into())),
        }
    };
    // This closes every connection and published port of the client.
    drop(session);
    if let Some((code, reason)) = reason {
        crate::say!("closed a client's connection: {reason}");
        let _ = timeout(Duration::from_secs(2), out.send(Out::Close(code, reason))).await;
    }
    drop(out);
    let abort = writer.abort_handle();
    if timeout(Duration::from_secs(2), writer).await.is_err() {
        abort.abort();
    }
}

/// Sends queued messages to the client. It writes as many as are ready before it flushes.
async fn write(mut sink: SplitSink<Socket, Message>, mut queue: mpsc::Receiver<Out>) {
    let mut batch = Vec::with_capacity(link::QUEUE);
    while queue.recv_many(&mut batch, link::QUEUE).await > 0 {
        for out in batch.drain(..) {
            let message = match out {
                Out::Packet(packet) => Message::Binary(packet.into()),
                Out::Text(text) => Message::Text(text.into()),
                Out::Close(code, reason) => Message::Close(Some(close_frame(code, &reason))),
            };
            if sink.feed(message).await.is_err() {
                return;
            }
        }
        if sink.flush().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = "http://cauldron.localhost:2739";

    /// `Ok` says whether the request had the token.
    fn ask(headers: &[(&str, &str)]) -> Result<bool, String> {
        let bridge = Bridge {
            origins: vec![PAGE.into()],
            token: "0123456789abcdef".into(),
            policy: Policy::default(),
            dns: Dns::new(Policy::default(), None),
            mtu: MAX_PACKET,
            clients: Bridge::client_limit(),
            closing: watch::channel(false).1,
        };
        let mut request = Request::builder().uri("/");
        for &(name, value) in headers {
            request = request.header(name, value);
        }
        check(&request.body(()).unwrap(), &bridge)
    }

    #[test]
    fn checks_who_connects() {
        let (host, page) = (("host", "127.0.0.1:22853"), ("origin", PAGE));
        assert_eq!(ask(&[host, page]), Ok(false));
        assert!(ask(&[host]).is_err());
        assert!(ask(&[page]).is_err());
        assert!(ask(&[("host", "evil.example:22853"), page]).is_err());
        assert!(ask(&[host, ("origin", "http://3000.cauldron.localhost:2739")]).is_err());
        assert!(ask(&[host, page, page]).is_err());
    }

    #[test]
    fn takes_the_token_from_a_header() {
        let (host, page) = (("host", "localhost:22853"), ("origin", PAGE));
        let with = |value| ask(&[host, page, ("authorization", value)]);
        assert_eq!(with("Bearer 0123456789abcdef"), Ok(true));
        for wrong in ["Bearer 0123456789abcdee", "Bearer ", "0123456789abcdef", ""] {
            assert!(with(wrong).is_err(), "{wrong:?}");
        }
        // The token alone is not enough.
        assert!(ask(&[host, ("authorization", "Bearer 0123456789abcdef")]).is_err());
    }
}
