//! Finds out what a request wants.

use super::answer::{Failure, Result, read};
use serde::de::DeserializeOwned;
use wci_core::{ApiError, Request, RequestBody};

/// A request, taken apart.
pub struct Route {
    pub method: String,
    path: String,
    query: String,
    body: RequestBody,
}

impl Route {
    /// `part` is what answers it, such as `projects`.
    pub fn new(part: &str, request: Request) -> Route {
        let Request { method, path, body, .. } = request;
        let (path, query) = path.split_once('?').unwrap_or((&path, ""));
        let path = path.trim_matches('/');
        let below = path.strip_prefix("cauldron/v1/").and_then(|path| path.strip_prefix(part));
        Route { method, path: below.unwrap_or(path).into(), query: query.into(), body }
    }

    /// The names in the path, without the first one.
    pub fn parts(&self) -> Vec<&str> {
        self.path.split('/').filter(|part| !part.is_empty()).collect()
    }

    pub fn parameter(&self, name: &str) -> Option<&str> {
        let mut pairs = self.query.split('&').filter_map(|pair| pair.split_once('='));
        pairs.find(|(key, _)| *key == name).map(|(_, value)| value)
    }

    /// Whether the client wants to hear of every change.
    pub fn goes_on(&self) -> bool {
        self.parameter("stream") == Some("1")
    }

    pub async fn read<T: DeserializeOwned>(self) -> Result<T> {
        read(self.body).await
    }

    pub fn into_body(self) -> RequestBody {
        self.body
    }

    /// Nobody knows this request.
    pub fn unknown(&self, part: &str) -> Failure {
        let path = self.path.trim_matches('/');
        ApiError::not_found(format!("There is no {} for {part}/{path}", self.method)).into()
    }
}
