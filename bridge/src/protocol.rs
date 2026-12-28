//! The JSON messages on the link. README.md describes the format.

use serde::{Deserialize, Serialize};

pub const VERSION: u64 = 1;

/// Reasons for the bridge to close the connection. WebSocket leaves 4000 to 4999 to applications.
/// The last three digits follow the HTTP status codes.
pub mod close {
    pub const BAD_MESSAGE: u16 = 4400;
    pub const WRONG_TOKEN: u16 = 4401;
    pub const NO_HELLO: u16 = 4408;
    pub const WRONG_VERSION: u16 = 4426;
    pub const TOO_MANY_CLIENTS: u16 = 4429;
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FromClient {
    /// [`parse`] has already checked its version.
    Hello {
        #[serde(default)]
        token: String,
        #[serde(default)]
        publish: Vec<Port>,
    },
    Publish {
        ports: Vec<Port>,
    },
    Unpublish {
        ports: Vec<Port>,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToClient {
    Welcome {
        version: u64,
        address: String,
        gateway: String,
        dns: String,
        mtu: usize,
        ports: Vec<PortResult>,
    },
    Published {
        ports: Vec<PortResult>,
    },
    Unpublished {
        ports: Vec<PortResult>,
    },
}

impl ToClient {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("these types always serialize")
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    #[default]
    Tcp,
    Udp,
}

/// A port on the PC that leads to a port on the client.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Port {
    #[serde(default)]
    pub protocol: Transport,
    /// 0 asks for any free port.
    pub host_port: u16,
    pub client_port: u16,
}

#[derive(Debug, Serialize)]
pub struct PortResult {
    #[serde(flatten)]
    pub port: Port,
    /// Absent when it worked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Reads a message. The error says what is wrong and which close code to use.
pub fn parse(text: &str) -> Result<FromClient, (u16, String)> {
    // Look at the version first. A later version may change everything else.
    #[derive(Deserialize)]
    struct Head {
        #[serde(rename = "type")]
        kind: String,
        version: Option<u64>,
    }
    let bad = |error: serde_json::Error| (close::BAD_MESSAGE, format!("bad message: {error}"));
    let head: Head = serde_json::from_str(text).map_err(bad)?;
    if head.kind == "hello" {
        match head.version {
            Some(VERSION) => {}
            Some(version) => {
                let reason = format!("this bridge speaks version {VERSION}, not {version}");
                return Err((close::WRONG_VERSION, reason));
            }
            None => return Err((close::BAD_MESSAGE, "hello has no version".into())),
        }
    }
    serde_json::from_str(text).map_err(bad)
}

/// Compares tokens in a time that does not depend on where they differ.
pub fn same_token(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// A WebSocket close reason can hold 123 bytes.
pub fn short_reason(reason: &str) -> &str {
    let mut end = reason.len().min(123);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    &reason[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_hello() {
        let text = r#"{"type":"hello","version":1,"token":"t","publish":[{"host_port":8080,"client_port":80}]}"#;
        match parse(text).unwrap() {
            FromClient::Hello { token, publish } => {
                assert_eq!(token, "t");
                assert_eq!(
                    publish,
                    [Port {
                        protocol: Transport::Tcp,
                        host_port: 8080,
                        client_port: 80
                    }]
                );
            }
            other => panic!("{other:?}"),
        }
        // A missing token counts as a wrong token, so that the client gets that reason.
        assert!(matches!(
            parse(r#"{"type":"hello","version":1}"#),
            Ok(FromClient::Hello { token, .. }) if token.is_empty()
        ));
    }

    #[test]
    fn says_what_is_wrong() {
        assert_eq!(parse("hi").unwrap_err().0, close::BAD_MESSAGE);
        assert_eq!(
            parse(r#"{"type":"other"}"#).unwrap_err().0,
            close::BAD_MESSAGE
        );
        assert_eq!(
            parse(r#"{"type":"hello"}"#).unwrap_err().0,
            close::BAD_MESSAGE
        );
        assert_eq!(
            parse(r#"{"type":"hello","version":2,"something":"new"}"#)
                .unwrap_err()
                .0,
            close::WRONG_VERSION
        );
        let port_too_big =
            r#"{"type":"hello","version":1,"publish":[{"host_port":70000,"client_port":80}]}"#;
        assert_eq!(parse(port_too_big).unwrap_err().0, close::BAD_MESSAGE);
    }

    #[test]
    fn compares_tokens() {
        assert!(same_token("abc", "abc"));
        assert!(!same_token("abc", "abd"));
        assert!(!same_token("abc", "ab"));
        assert!(!same_token("", "abc"));
    }

    #[test]
    fn shortens_reasons_at_a_character() {
        let long = "é".repeat(100);
        assert_eq!(short_reason(&long).len(), 122);
        assert_eq!(short_reason("short"), "short");
    }
}
