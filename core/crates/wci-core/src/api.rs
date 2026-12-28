//! Requests and responses. They have the same parts as in HTTP, but nothing here depends on it.

use crate::host::{Bytes, RuntimeError};
use futures::channel::mpsc;
use futures::stream::{self, StreamExt};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fmt;
use wci_api::ErrorMessage;

#[derive(Debug, Default)]
pub struct Request {
    /// In upper case.
    pub method: String,
    /// With the parameters, for example `/v1.45/containers/json?all=1`. The version is optional.
    pub path: String,
    /// Names are in lower case.
    pub headers: BTreeMap<String, String>,
    pub body: RequestBody,
    /// The client wants a connection that goes both ways.
    pub upgrade: bool,
}

/// What comes with a request: often JSON, sometimes an archive, and mostly nothing.
pub enum RequestBody {
    Text(String),
    Stream(Bytes),
}

/// No JSON that makes sense is longer than this, in bytes.
const LONGEST_TEXT: usize = 16 << 20;

impl RequestBody {
    /// Waits for everything. Fails if it is too long.
    pub async fn text(self) -> Result<String> {
        let mut stream = match self {
            RequestBody::Text(text) => return Ok(text),
            RequestBody::Stream(stream) => stream,
        };
        let mut bytes = Vec::new();
        while let Some(piece) = stream.next().await {
            bytes.extend(piece.map_err(ApiError::invalid)?);
            if bytes.len() > LONGEST_TEXT {
                return Err(ApiError { status: 413, message: "The body is too long".into() });
            }
        }
        String::from_utf8(bytes).map_err(|_| ApiError::invalid("The body is not text"))
    }

    pub(crate) fn stream(self) -> Bytes {
        match self {
            RequestBody::Text(text) => stream::iter([Ok(text.into_bytes())]).boxed_local(),
            RequestBody::Stream(stream) => stream,
        }
    }
}

impl Default for RequestBody {
    fn default() -> Self {
        RequestBody::Text(String::new())
    }
}

impl From<String> for RequestBody {
    fn from(text: String) -> Self {
        RequestBody::Text(text)
    }
}

impl From<&str> for RequestBody {
    fn from(text: &str) -> Self {
        RequestBody::Text(text.into())
    }
}

impl fmt::Debug for RequestBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RequestBody::Text(text) => write!(f, "{text:?}"),
            RequestBody::Stream(_) => write!(f, "(a stream)"),
        }
    }
}

/// A version of Docker's API. A few answers depend on it, because newer clients expect less.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Version(pub u16, pub u16);

impl Version {
    /// Reads a version such as `1.45`.
    pub fn parse(text: &str) -> Option<Self> {
        let (major, minor) = text.split_once('.')?;
        let number = |text: &str| {
            let is_number = text.bytes().all(|byte| byte.is_ascii_digit());
            text.parse().ok().filter(|_| is_number)
        };
        Some(Version(number(major)?, number(minor)?))
    }
}

pub struct Response {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Body,
    /// Only for a connection that goes both ways: what the client sends goes in here. Dropping it
    /// means that the client sends no more.
    pub input: Option<Input>,
}

/// Arrives piece by piece. An error means that the answer broke off.
pub type Body = Bytes;
pub type Input = mpsc::Sender<Vec<u8>>;

pub(crate) const JSON: &str = "application/json";

/// One line of an answer that goes on.
pub(crate) fn json_line(value: &impl Serialize) -> Vec<u8> {
    let mut line = serde_json::to_vec(value).expect("answers are always valid JSON");
    line.push(b'\n');
    line
}

impl Response {
    pub(crate) fn stream(status: u16, content_type: &str, body: Body) -> Self {
        let headers = BTreeMap::from([("content-type".into(), content_type.into())]);
        Response { status, headers, body, input: None }
    }

    pub(crate) fn json(status: u16, value: &impl Serialize) -> Self {
        // Docker ends its answers with a new line, too.
        Self::stream(status, JSON, stream::iter([Ok(json_line(value))]).boxed_local())
    }

    pub(crate) fn empty(status: u16) -> Self {
        let body = stream::empty().boxed_local();
        Response { status, headers: BTreeMap::new(), body, input: None }
    }

    /// Puts what people should know, although nothing has failed, into a header: for answers that
    /// have no other place for it. Docker's clients do not see it.
    pub fn with_warnings(mut self, warnings: &[String]) -> Self {
        let mut space = MOST_WARNINGS;
        let mut fits = |warning: &&String| {
            space = space.saturating_sub(warning.len());
            space > 0
        };
        let mut list: Vec<String> = warnings.iter().take_while(|it| fits(it)).cloned().collect();
        if list.len() < warnings.len() {
            list.push(format!("There are {} more warnings", warnings.len() - list.len()));
        }
        if !list.is_empty() {
            self.headers.insert(WARNINGS.into(), ascii(&list));
        }
        self
    }

    /// What [`Response::with_warnings`] has put there.
    pub fn warnings(&self) -> Vec<String> {
        let list = self.headers.get(WARNINGS).map_or("[]", String::as_str);
        serde_json::from_str(list).unwrap_or_default()
    }
}

const WARNINGS: &str = "x-cauldron-warnings";

/// How much space the warnings have in a header. Clients refuse answers with long ones.
const MOST_WARNINGS: usize = 4000;

/// JSON with only what a header can have.
fn ascii(value: &impl Serialize) -> String {
    let text = serde_json::to_string(value).expect("answers are always valid JSON");
    let mut result = String::new();
    for character in text.chars() {
        if matches!(character, ' '..='~') {
            result.push(character);
        } else {
            for unit in character.encode_utf16(&mut [0; 2]) {
                result += &format!("\\u{unit:04x}");
            }
        }
    }
    result
}

/// Why a request failed. It becomes an answer in Docker's format, `{"message": "..."}`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

pub(crate) type Result<T, E = ApiError> = std::result::Result<T, E>;

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    /// The request makes no sense, or asks for something that wci does not support.
    pub fn invalid(message: impl Into<String>) -> Self {
        ApiError { status: 400, message: message.into() }
    }

    /// A registry does not accept the user.
    pub fn unauthorized(message: impl Into<String>) -> Self {
        ApiError { status: 401, message: message.into() }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        ApiError { status: 403, message: message.into() }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        ApiError { status: 404, message: message.into() }
    }

    /// The object is in a state that does not allow this.
    pub fn conflict(message: impl Into<String>) -> Self {
        ApiError { status: 409, message: message.into() }
    }

    /// The machine cannot do this yet.
    pub fn unsupported(message: impl Into<String>) -> Self {
        ApiError { status: 501, message: message.into() }
    }

    /// This only works together with something that wci does not have.
    pub fn unavailable(message: impl Into<String>) -> Self {
        ApiError { status: 503, message: message.into() }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        ApiError { status: 500, message: message.into() }
    }
}

impl From<ApiError> for Response {
    fn from(error: ApiError) -> Self {
        Response::json(error.status, &ErrorMessage { message: error.message })
    }
}

/// For everything except starting programs. See `start_error` in lifecycle.rs for that.
impl From<RuntimeError> for ApiError {
    fn from(error: RuntimeError) -> Self {
        let status = match error {
            RuntimeError::NotFound(_) => 404,
            RuntimeError::NotDirectory(_) => 400,
            RuntimeError::ReadOnly(_) => 403,
            RuntimeError::Unsupported(_) => 501,
            RuntimeError::Refused(_) => 502,
            RuntimeError::Taken(_) | RuntimeError::Checkpoint(_) => 409,
            RuntimeError::ProgramNotFound(_)
            | RuntimeError::CannotRun(_)
            | RuntimeError::PortInUse { .. }
            | RuntimeError::Failed(_) => 500,
        };
        ApiError { status, message: error.message() }
    }
}

impl From<crate::host::StorageError> for ApiError {
    fn from(error: crate::host::StorageError) -> Self {
        ApiError::internal(error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_warnings_into_a_header() {
        let with = |warnings: &[String]| Response::empty(204).with_warnings(warnings);
        assert!(with(&[]).headers.is_empty());
        let texts = ["\"A\" is not set".to_string(), "Größe\u{7f}\n🦀".into()];
        let answer = with(&texts);
        let text = &answer.headers[WARNINGS];
        assert!(text.bytes().all(|byte| (b' '..=b'~').contains(&byte)), "{text}");
        assert_eq!(answer.warnings(), texts);

        let many: Vec<String> = (0..1000).map(|number| format!("Warning {number}")).collect();
        let answer = with(&many);
        let list = answer.warnings();
        assert!(answer.headers[WARNINGS].len() < 2 * MOST_WARNINGS);
        assert_eq!(*list.last().unwrap(), format!("There are {} more warnings", 1001 - list.len()));
    }
}
