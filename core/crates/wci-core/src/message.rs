//! The messages between a client and the engine. `docs/docker-api.md` describes them.
//!
//! How they travel depends on the channel. Over a `MessagePort` they are JavaScript objects. Over a
//! WebSocket, `data` is a binary message that starts with the id in 4 bytes, and all others are
//! JSON.

use crate::api::{Request, RequestBody};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;

/// Every message belongs to one request. The client chooses the `id`.
#[derive(Debug)]
pub enum Message {
    // From the client
    Request {
        id: u32,
        request: Request,
        /// The body follows as data, and then `End`.
        upload: bool,
    },
    /// The client does not want the answer any more.
    Cancel {
        id: u32,
    },

    // From the engine
    Response {
        id: u32,
        status: u16,
        headers: BTreeMap<String, String>,
        input: bool,
    },
    /// There is no answer, or it broke off.
    Error {
        id: u32,
        message: String,
    },

    // In both directions
    Data {
        id: u32,
        data: Vec<u8>,
    },
    /// No more `data` from this side.
    End {
        id: u32,
    },
    /// This side has read so many bytes, and the other side can send as many more.
    More {
        id: u32,
        bytes: u64,
    },
}

/// The other side sent something that makes no sense. The connection should be closed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProtocolError(pub String);

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "not a valid message: {}", self.0)
    }
}

impl std::error::Error for ProtocolError {}

/// All messages except `data`.
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Json {
    Request {
        id: u32,
        method: String,
        path: String,
        #[serde(default)]
        headers: Option<BTreeMap<String, String>>,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        upgrade: Option<bool>,
        #[serde(default)]
        upload: Option<bool>,
    },
    Cancel {
        id: u32,
    },
    Response {
        id: u32,
        status: u16,
        headers: BTreeMap<String, String>,
        input: bool,
    },
    Error {
        id: u32,
        message: String,
    },
    End {
        id: u32,
    },
    More {
        id: u32,
        bytes: u64,
    },
}

impl Message {
    /// Reads any message except `data`.
    pub fn from_json(text: &str) -> Result<Self, ProtocolError> {
        let json = serde_json::from_str(text).map_err(|error| ProtocolError(error.to_string()))?;
        Ok(match json {
            Json::Request { id, method, path, headers, body, upgrade, upload } => {
                let request = Request {
                    method,
                    path,
                    headers: headers.unwrap_or_default(),
                    body: body.unwrap_or_default().into(),
                    upgrade: upgrade.unwrap_or_default(),
                };
                Message::Request { id, request, upload: upload.unwrap_or_default() }
            }
            Json::Cancel { id } => Message::Cancel { id },
            Json::Response { id, status, headers, input } => {
                Message::Response { id, status, headers, input }
            }
            Json::Error { id, message } => Message::Error { id, message },
            Json::End { id } => Message::End { id },
            Json::More { id, bytes } => Message::More { id, bytes },
        })
    }

    /// Turns a message into JSON. For `data`, it returns the id and the data instead.
    pub fn into_json(self) -> Result<String, (u32, Vec<u8>)> {
        let json = match self {
            Message::Data { id, data } => return Err((id, data)),
            Message::Request { id, request, upload } => {
                let Request { method, path, headers, body, upgrade } = request;
                let body = match body {
                    RequestBody::Text(text) => text,
                    RequestBody::Stream(_) => panic!("this body has to be sent as data"),
                };
                Json::Request {
                    id,
                    method,
                    path,
                    headers: Some(headers),
                    body: Some(body),
                    upgrade: Some(upgrade),
                    upload: Some(upload),
                }
            }
            Message::Cancel { id } => Json::Cancel { id },
            Message::Response { id, status, headers, input } => {
                Json::Response { id, status, headers, input }
            }
            Message::Error { id, message } => Json::Error { id, message },
            Message::End { id } => Json::End { id },
            Message::More { id, bytes } => Json::More { id, bytes },
        };
        Ok(serde_json::to_string(&json).expect("a message is always valid JSON"))
    }

    /// Reads a `data` message from a WebSocket.
    pub fn from_frame(frame: &[u8]) -> Result<Self, ProtocolError> {
        match frame.split_first_chunk::<4>() {
            Some((id, data)) if !data.is_empty() => {
                Ok(Message::Data { id: u32::from_be_bytes(*id), data: data.to_vec() })
            }
            _ => Err(ProtocolError("there is no data in it".into())),
        }
    }

    /// Writes a `data` message for a WebSocket.
    pub fn frame(id: u32, data: &[u8]) -> Vec<u8> {
        [&id.to_be_bytes(), data].concat()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_client_sends() {
        let text = r#"{"type":"request","id":1,"method":"GET","path":"/_ping"}"#;
        let message = Message::from_json(text);
        let Ok(Message::Request { id: 1, request, upload: false }) = message else { panic!() };
        assert_eq!((request.method.as_str(), request.path.as_str()), ("GET", "/_ping"));
        assert!(!request.upgrade && request.headers.is_empty());
        assert!(matches!(request.body, RequestBody::Text(text) if text.is_empty()));

        let text = r#"{"type":"more","id":7,"bytes":65536}"#;
        assert!(matches!(Message::from_json(text), Ok(Message::More { id: 7, bytes: 65536 })));
        for bad in ["", "{}", r#"{"type":"foo","id":1}"#, r#"{"type":"end","id":-1}"#] {
            assert!(Message::from_json(bad).is_err(), "{bad} was accepted");
        }
    }

    #[test]
    fn data_is_binary() {
        let frame = Message::frame(258, b"hi");
        assert_eq!(frame, [0, 0, 1, 2, b'h', b'i']);
        let Ok(Message::Data { id: 258, data }) = Message::from_frame(&frame) else { panic!() };
        assert_eq!(data, b"hi");
        assert!(Message::from_frame(&[0, 0, 0, 1]).is_err());
        let message = Message::Data { id: 1, data: vec![5] };
        assert_eq!(message.into_json(), Err((1, vec![5])));
    }
}
