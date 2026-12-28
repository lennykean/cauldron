//! Passes the bytes of a connection to the engine, which understands HTTP. Only the first request is
//! read here, to find out whether it wants a WebSocket.

use crate::Server;
use futures::StreamExt;
use futures::channel::mpsc;
use futures::stream;
use std::collections::BTreeMap;
use std::io::{ErrorKind, Result};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use wci_core::Access;

/// The longest head of a request.
const LIMIT: usize = 64 << 10;

pub struct Request {
    pub path: String,
    /// Names are in lower case.
    pub headers: BTreeMap<String, String>,
    /// All bytes that have arrived.
    pub bytes: Vec<u8>,
    /// Where the head ends.
    pub end: usize,
}

impl Request {
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", String::as_str)
    }

    pub fn is_websocket(&self) -> bool {
        self.header("upgrade").eq_ignore_ascii_case("websocket")
    }
}

/// Reads the head of a request. Returns `None` if the client leaves without sending one.
pub async fn read(stream: &mut TcpStream) -> Result<Option<Request>> {
    let mut bytes = Vec::new();
    let end = loop {
        if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break end + 4;
        }
        if bytes.len() > LIMIT {
            return Err(ErrorKind::InvalidData.into());
        }
        if stream.read_buf(&mut bytes).await? == 0 {
            return Ok(None);
        }
    };
    let head = String::from_utf8_lossy(&bytes[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let path = lines.next().and_then(|first| first.split(' ').nth(1)).unwrap_or_default();
    let headers = lines.filter_map(|line| line.split_once(':'));
    let headers =
        headers.map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().into()));
    Ok(Some(Request { path: path.into(), headers: headers.collect(), bytes, end }))
}

pub async fn serve(server: &Server, request: Request, stream: TcpStream) -> Result<()> {
    let (from_client, mut to_client) = stream.into_split();
    let start = stream::iter([Ok(request.bytes)]);
    let input = start.chain(stream::unfold(from_client, |mut stream| async move {
        let mut data = Vec::with_capacity(64 << 10);
        match stream.read_buf(&mut data).await {
            Ok(0) => None,
            Ok(_) => Some((Ok(data), stream)),
            Err(error) => Some((Err(error.to_string()), stream)),
        }
    }));
    let (output, mut pieces) = mpsc::channel(0);
    let access = Access { token: Some(server.token.clone()), hosts: Vec::new() };
    let serve = async {
        server.engine.serve_http(input.boxed_local(), output, &access).await;
        // The output can still be on its way.
        std::future::pending().await
    };
    let write = async {
        while let Some(piece) = pieces.next().await {
            to_client.write_all(&piece).await?;
        }
        to_client.shutdown().await
    };
    tokio::select! { () = serve => Ok(()), result = write => result }
}

pub async fn refuse(stream: &mut TcpStream) -> Result<()> {
    let body = r#"{"message":"The access token is missing or wrong. The engine creates a new one each time it starts"}"#;
    let head = format!(
        "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(format!("{head}{body}").as_bytes()).await?;
    stream.shutdown().await
}
