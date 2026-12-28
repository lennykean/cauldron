//! `docker login`.

use crate::api::{ApiError, Response, Result};
use crate::{Engine, Host};
use serde_json::{Map, Value, json};
use wci_api::base64;

impl<H: Host> Engine<H> {
    /// Asks the registry whether it accepts the user. Only then the client keeps the password. If the
    /// registry has a token to use instead, the client keeps that.
    pub(crate) async fn check_login(&self, body: &str) -> Result<Response> {
        let login: Map<String, Value> = serde_json::from_str(body)
            .map_err(|error| ApiError::invalid(format!("the login is not valid: {error}")))?;
        let address = login.get("serveraddress").and_then(Value::as_str).unwrap_or_default();
        let checked = self.log_in(address, &base64::encode(body.as_bytes())).await?;
        let mut answer = json!({ "Status": "Login Succeeded" });
        if !checked.identity_token.is_empty() {
            answer["IdentityToken"] = checked.identity_token.into();
        }
        Ok(Response::json(200, &answer))
    }
}
