//! Accounts for registries. A client sends all that it has in the header `X-Registry-Config`, because
//! it does not know which images a project needs.

use serde_json::Value;
use std::collections::BTreeMap;
use wci_api::base64;
use wci_api::image_name::ImageName;

/// The address under which clients keep the account for Docker Hub.
const HUB: &str = "https://index.docker.io/v1/";

/// By the address of the registry.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Accounts(BTreeMap<String, Value>);

impl Accounts {
    /// Reads the header: base64 of JSON such as `{"registry.example.com": {"username": "me"}}`.
    pub fn read(header: &str) -> Result<Accounts, String> {
        let text = base64::decode(header).ok_or("X-Registry-Config is not base64")?;
        let accounts = serde_json::from_slice(&text);
        accounts.map(Accounts).map_err(|error| format!("X-Registry-Config: {error}"))
    }

    /// The header `X-Registry-Config` again, if there are accounts.
    pub fn all(&self) -> Option<String> {
        let text = serde_json::to_vec(&self.0).expect("this is always valid JSON");
        (!self.0.is_empty()).then(|| base64::encode(&text))
    }

    /// The header `X-Registry-Auth` for an image, if there is an account for its registry.
    pub fn for_image(&self, repository: &str) -> Option<String> {
        let name = ImageName::parse(repository).ok()?;
        let registry = name.repository.split('/').next()?;
        let server = if registry == "docker.io" { HUB } else { registry };
        // Old versions of Docker have kept whole addresses.
        let is_same = |address: &&String| host_of(address) == server;
        let account = self.0.get(server).or_else(|| self.0.get(self.0.keys().find(is_same)?))?;
        // This header is for addresses, where `+` and `/` mean something.
        Some(base64::encode(account.to_string().as_bytes()).replace('+', "-").replace('/', "_"))
    }
}

/// `registry.example.com:5000` of `https://registry.example.com:5000/v2/`
fn host_of(address: &str) -> &str {
    let rest = address.split_once("://").map_or(address, |(_, rest)| rest);
    rest.split('/').next().unwrap_or(rest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_the_account_for_an_image() {
        let all = json!({
            HUB: { "username": "hub" },
            "localhost:5000": { "username": "local" },
            "https://old.example.com/v1/": { "username": "old" },
        });
        let accounts = Accounts::read(&base64::encode(all.to_string().as_bytes())).unwrap();
        let user = |image: &str| {
            let account = base64::decode(&accounts.for_image(image)?).unwrap();
            let account: Value = serde_json::from_slice(&account).unwrap();
            Some(account["username"].as_str().unwrap().to_string())
        };
        for (image, expected) in [
            ("alpine", Some("hub")),
            ("me/app", Some("hub")),
            ("docker.io/me/app", Some("hub")),
            ("localhost:5000/app", Some("local")),
            ("old.example.com/a/b", Some("old")),
            ("other.example.com/a", None),
        ] {
            assert_eq!(user(image).as_deref(), expected, "{image}");
        }
        assert!(Accounts::read("!").is_err());
        assert!(Accounts::read(&base64::encode(b"[]")).is_err());
    }
}
