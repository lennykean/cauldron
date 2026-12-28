//! Names and passwords for registries. They are in the user's configuration, in the same format as
//! those of Docker.

use crate::base64;
use crate::config::Config;
use crate::failure::Result;
use crate::json::{Get, Json, Map, json};
use crate::output::note;
use crate::reference::Reference;

/// The address under which the account for Docker Hub is stored.
pub const HUB: &str = "https://index.docker.io/v1/";

/// Another place for accounts, for scripts that must not write files.
pub const VARIABLE: &str = "DOCKER_AUTH_CONFIG";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Account {
    pub server: String,
    pub user: String,
    pub password: String,
    /// What some registries give out instead of accepting the password again.
    pub identity: String,
    pub registry: String,
}

impl Account {
    /// As the engine wants it, without what is empty.
    pub fn json(&self) -> Json {
        let mut account = Map::new();
        for (name, value) in [
            ("username", &self.user),
            ("password", &self.password),
            ("serveraddress", &self.server),
            ("identitytoken", &self.identity),
            ("registrytoken", &self.registry),
        ] {
            if !value.is_empty() {
                account.insert(name.into(), value.as_str().into());
            }
        }
        account.into()
    }

    /// The header of requests that need an account.
    pub fn header(&self) -> (String, String) {
        let account = base64::encode_for_address(self.json().to_string().as_bytes());
        ("X-Registry-Auth".into(), account)
    }

    fn read(server: &str, entry: &Json) -> Account {
        let decoded = base64::decode(entry.text("auth")).unwrap_or_default();
        let decoded = String::from_utf8_lossy(&decoded);
        let (user, password) = decoded.split_once(':').unwrap_or((&decoded, ""));
        Account {
            server: server.into(),
            user: user.into(),
            password: password.trim_matches('\0').into(),
            identity: entry.text("identitytoken").into(),
            registry: entry.text("registrytoken").into(),
        }
    }
}

/// The account for the registry of an image. It is empty if there is none.
pub fn for_image(config: &Config, image: &Reference) -> Account {
    find(config, &image.domain)
}

pub fn find(config: &Config, server: &str) -> Account {
    let server = if matches!(server, "docker.io" | "index.docker.io") { HUB } else { server };
    let own = std::env::var(VARIABLE).ok().and_then(|text| serde_json::from_str(&text).ok());
    let own: Json = own.unwrap_or_default();
    if let Some(entry) = own.at("auths").get(server) {
        return Account::read(server, entry);
    }
    let accounts = config.content.entries("auths");
    let exact = accounts.iter().find(|(name, _)| *name == server);
    // Old versions of Docker have stored complete addresses.
    let entry = exact.or_else(|| accounts.iter().find(|(name, _)| host_name(name) == server));
    entry.map(|(name, entry)| Account::read(name, entry)).unwrap_or_default()
}

/// `registry.example.com:5000` of `https://registry.example.com:5000/v2/`
pub fn host_name(address: &str) -> &str {
    let rest = address.split_once("://").map_or(address, |(_, rest)| rest);
    rest.split('/').next().unwrap_or(rest)
}

/// All accounts, for requests that can need several images. Nothing if there are none.
pub fn header_with_all(config: &Config) -> Option<(String, String)> {
    let own = std::env::var(VARIABLE).ok().and_then(|text| serde_json::from_str(&text).ok());
    let own: Json = own.unwrap_or_default();
    let mut all = Map::new();
    for (server, entry) in config.content.entries("auths").into_iter().chain(own.entries("auths")) {
        all.insert(server.into(), Account::read(server, entry).json());
    }
    if all.is_empty() {
        return None;
    }
    let all = base64::encode_for_address(Json::from(all).to_string().as_bytes());
    Some(("X-Registry-Config".into(), all))
}

/// The registries that the user has signed in to.
pub fn servers(config: &Config) -> Vec<String> {
    let auths = config.content.get("auths").and_then(Json::as_object);
    auths.into_iter().flatten().map(|(server, _)| server.clone()).collect()
}

pub fn store(config: &mut Config, account: &Account) -> Result {
    let known = config.content.at("auths").get(&account.server);
    if known.is_some_and(|entry| Account::read(&account.server, entry) == *account) {
        return Ok(());
    }
    let mut entry = Map::new();
    if !account.user.is_empty() || !account.password.is_empty() {
        let both = format!("{}:{}", account.user, account.password);
        entry.insert("auth".into(), base64::encode(both.as_bytes()).into());
    }
    if !account.identity.is_empty() {
        entry.insert("identitytoken".into(), account.identity.as_str().into());
    }
    let accounts = config
        .content
        .as_object_mut()
        .map(|content| content.entry("auths").or_insert_with(|| json!({})));
    if let Some(accounts) = accounts {
        accounts[&account.server] = entry.into();
    }
    config.save().map_err(|failure| {
        failure.map_message(|message| format!("error saving credentials: {message}"))
    })?;
    if account.password.is_empty() {
        return Ok(());
    }
    note(format!(
        "\nWARNING! Your credentials are stored unencrypted in '{}'.\nConfigure a credential helper to remove this warning. See\nhttps://docs.docker.com/go/credential-store/\n",
        config.path()
    ));
    Ok(())
}

pub fn erase(config: &mut Config, servers: &[String]) -> Result {
    let Some(accounts) = config.content.get_mut("auths").and_then(Json::as_object_mut) else {
        return Ok(());
    };
    let before = accounts.len();
    accounts.retain(|name, _| !servers.contains(name));
    if accounts.len() == before { Ok(()) } else { config.save() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_accounts() {
        let content = json!({ "auths": {
            HUB: { "auth": "bWU6c2VjcmV0" },
            "https://old.example.com/v1/": { "auth": "bWU6eA==" },
            "localhost:5000": { "auth": "YTpiOmM=", "identitytoken": "t" },
        }});
        let config = Config::with(content);
        let image = |text: &str| for_image(&config, &Reference::parse(text).unwrap());
        assert_eq!(image("nginx").password, "secret");
        assert_eq!(image("old.example.com/x").password, "x");
        assert_eq!(image("localhost:5000/x").password, "b:c");
        assert_eq!(image("other.example.com/x"), Account::default());
        assert_eq!(Account::default().header().1, "e30=");
    }
}
