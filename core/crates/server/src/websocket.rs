//! The message channel over a WebSocket.

use crate::Server;
use crate::http::{Request, refuse};
use futures::{SinkExt, StreamExt};
use std::io::Result;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;
use wci_core::Message;

const PATH: &str = "/cauldron/v1/channel";
/// The name of the message format.
const PROTOCOL: &str = "cauldron.v1";

pub async fn serve(server: &Server, request: Request, mut stream: TcpStream) -> Result<()> {
    // A browser cannot add headers to a WebSocket, so the token travels as a protocol name.
    let expected = format!("token.{}", server.token);
    let mut protocols = request.header("sec-websocket-protocol").split(',').map(str::trim);
    if request.path != PATH || !protocols.any(|protocol| protocol == expected) {
        return refuse(&mut stream).await;
    }
    let key = derive_accept_key(request.header("sec-websocket-key").as_bytes());
    let head = format!(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {key}\r\nsec-websocket-protocol: {PROTOCOL}\r\n\r\n"
    );
    stream.write_all(head.as_bytes()).await?;
    let rest = request.bytes[request.end..].to_vec();
    let socket = WebSocketStream::from_partially_read(stream, rest, Role::Server, None);
    let (mut to_client, mut from_client) = socket.await.split();

    // The engine stops when the client does not read, so this queue cannot grow without end.
    let (sender, mut waiting) = mpsc::unbounded_channel::<Message>();
    let connection = server.engine.connect(move |message| {
        let _ = sender.send(message);
    });
    let write = async {
        while let Some(message) = waiting.recv().await {
            let frame = match message.into_json() {
                Ok(text) => Frame::text(text),
                Err((id, data)) => Frame::binary(Message::frame(id, &data)),
            };
            if to_client.send(frame).await.is_err() {
                break;
            }
        }
    };
    let read = async {
        while let Some(Ok(frame)) = from_client.next().await {
            let message = match &frame {
                Frame::Text(text) => Message::from_json(text),
                Frame::Binary(data) => Message::from_frame(data),
                Frame::Close(_) => break,
                _ => continue,
            };
            if message.and_then(|message| connection.receive(message)).is_err() {
                break;
            }
        }
    };
    tokio::select! { () = write => {}, () = read => {} }
    Ok(())
}
