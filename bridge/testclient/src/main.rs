//! Plays the part of the browser in the tests of cauldron-bridge.
//!
//! - `relay` gives a Linux container a network device whose packets go through the bridge.
//! - `dial` lets a container without a network reach a bridge that only listens on 127.0.0.1.
//! - `probe` connects once and prints what the bridge says.
//! - `packet` sends one packet and prints the answer.
//! - `fetch` downloads a file with smoltcp on this side too, as the browser will.
//! - `direct` downloads it without the bridge, to compare.
//! - `ping` measures round trips through the bridge.
//! - `flood` sends messages as fast as a browser takes them. It does not use the bridge.

mod fetch;
mod packet;
#[cfg(target_os = "linux")]
mod relay;

use std::error::Error;
use std::process::ExitCode;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use socket2::SockRef;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{self, Message};

pub type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;
pub type Socket = WebSocketStream<TcpStream>;

#[derive(Default)]
pub struct Options {
    /// The bridge's address, such as 127.0.0.1:22853.
    pub to: String,
    /// A socket file where `dial` listens. Without it, connect directly.
    pub socket: Option<String>,
    pub origin: Option<String>,
    pub host: Option<String>,
    pub token: Option<String>,
    /// The first message, in place of a proper hello.
    pub first: Option<String>,
    /// A message to send after the welcome.
    pub then: Option<String>,
    pub publish: Vec<Value>,
    /// What is left over, such as an address.
    pub rest: Vec<String>,
}

fn options(mut args: lexopt::Parser) -> Result<Options> {
    use lexopt::prelude::*;
    let mut options = Options {
        to: "127.0.0.1:22853".into(),
        ..Options::default()
    };
    while let Some(arg) = args.next()? {
        match arg {
            Long("to") => options.to = args.value()?.string()?,
            Long("socket") => options.socket = Some(args.value()?.string()?),
            Long("origin") => options.origin = Some(args.value()?.string()?),
            Long("host") => options.host = Some(args.value()?.string()?),
            Long("token") => options.token = Some(args.value()?.string()?),
            Long("first") => options.first = Some(args.value()?.string()?),
            Long("then") => options.then = Some(args.value()?.string()?),
            // As in Docker: 8080:80 or 5353:53/udp
            Long("publish") => {
                let text = args.value()?.string()?;
                let (ports, protocol) = text.split_once('/').unwrap_or((&text, "tcp"));
                let (host, client) = ports.split_once(':').ok_or("expected <host>:<client>")?;
                options.publish.push(json!({
                    "protocol": protocol,
                    "host_port": host.parse::<u16>()?,
                    "client_port": client.parse::<u16>()?,
                }));
            }
            Value(value) => options.rest.push(value.string()?),
            _ => return Err(arg.unexpected().into()),
        }
    }
    Ok(options)
}

/// Opens the WebSocket.
pub async fn connect(options: &Options) -> Result<Socket> {
    let stream = match &options.socket {
        #[cfg(target_os = "linux")]
        Some(path) => relay::receive_connection(path)?,
        #[cfg(not(target_os = "linux"))]
        Some(_) => return Err("--socket only works on Linux".into()),
        None => TcpStream::connect(&options.to).await?,
    };
    stream.set_nodelay(true)?;
    let mut request = format!("ws://{}/", options.to).into_client_request()?;
    let headers = request.headers_mut();
    if let Some(origin) = &options.origin {
        headers.insert("Origin", HeaderValue::from_str(origin)?);
    }
    if let Some(host) = &options.host {
        headers.insert("Host", HeaderValue::from_str(host)?);
    }
    Ok(tokio_tungstenite::client_async(request, stream).await?.0)
}

/// Opens the link, and returns the bridge's welcome message.
pub async fn open(options: &Options) -> Result<(Socket, Value)> {
    let mut socket = connect(options).await?;
    let hello = json!({
        "type": "hello",
        "version": 1,
        "token": options.token,
        "publish": options.publish,
    });
    socket.send(Message::Text(hello.to_string().into())).await?;
    match socket.next().await {
        Some(Ok(Message::Text(text))) => Ok((socket, serde_json::from_str(&text)?)),
        other => Err(format!("no welcome: {other:?}").into()),
    }
}

/// Connects once, and prints what happens as one line of JSON.
async fn probe(options: &Options) -> Result<()> {
    let mut socket = match connect(options).await {
        Ok(socket) => socket,
        Err(error) => {
            let status = match error.downcast_ref() {
                Some(tungstenite::Error::Http(response)) => response.status().as_u16(),
                _ => return Err(error),
            };
            println!("{}", json!({ "http": status }));
            return Ok(());
        }
    };
    let first = options.first.clone().unwrap_or_else(|| {
        let mut hello = json!({ "type": "hello", "version": 1, "publish": options.publish });
        if let Some(token) = &options.token {
            hello["token"] = json!(token);
        }
        hello.to_string()
    });
    socket.send(Message::Text(first.into())).await?;
    let mut then = options.then.clone();
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => {
                println!("{text}");
                match then.take() {
                    Some(text) => socket.send(Message::Text(text.into())).await?,
                    None => return Ok(()),
                }
            }
            Some(Ok(Message::Close(Some(frame)))) => {
                let code = u16::from(frame.code);
                println!(
                    "{}",
                    json!({ "close": code, "reason": frame.reason.as_str() })
                );
                return Ok(());
            }
            other => return Err(format!("unexpected: {other:?}").into()),
        }
    }
}

/// Serves a WebSocket on a free port of 127.0.0.1, and prints the port. Each client names a size,
/// and gets messages of that size until it leaves.
async fn flood() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    println!("{}", listener.local_addr()?.port());
    loop {
        let (stream, _) = listener.accept().await?;
        tokio::spawn(async move {
            // The bridge does both of these too. See `buffer_more` there.
            stream.set_nodelay(true)?;
            SockRef::from(&stream).set_send_buffer_size(1024 * 1024)?;
            let mut socket = tokio_tungstenite::accept_async(stream).await?;
            let Some(Ok(Message::Text(size))) = socket.next().await else {
                return Err("expected a size".into());
            };
            let data = Bytes::from(vec![0; size.parse()?]);
            // With size 0, the client sends and this side only reads.
            while data.is_empty() {
                socket.next().await.ok_or("the client left")??;
            }
            loop {
                socket.feed(Message::Binary(data.clone())).await?;
            }
            #[allow(unreachable_code)]
            Result::Ok(())
        });
    }
}

async fn run() -> Result<()> {
    let mut args = lexopt::Parser::from_env();
    let Some(lexopt::Arg::Value(command)) = args.next()? else {
        return Err(
            "name a command: relay, dial, probe, packet, ping, fetch, direct or flood".into(),
        );
    };
    let options = options(args)?;
    match command.to_str() {
        #[cfg(target_os = "linux")]
        Some("relay") => relay::relay(&options).await,
        #[cfg(target_os = "linux")]
        Some("dial") => relay::dial(&options).await,
        Some("probe") => probe(&options).await,
        Some("packet") => packet::packet(&options).await,
        Some("ping") => packet::ping(&options).await,
        Some("flood") => flood().await,
        Some("fetch") => fetch::fetch(&options).await,
        Some("direct") => fetch::direct(&options).await,
        _ => Err("unknown command".into()),
    }
}

#[tokio::main(worker_threads = 4)]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
