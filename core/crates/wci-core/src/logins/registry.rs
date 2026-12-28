//! Logins for registries of images. The engine pulls and pushes itself, so no container ever has to
//! see one: `docker login` in a project leaves the login here, and gets a word that stands for it.

use crate::api::{ApiError, Result};
use crate::host::{ImageError, ImageStore, LoginCheck};
use crate::image_names::is_public;
use crate::images::failed;
use crate::{Engine, Host};
use serde_json::{Value, json};
use wci_api::base64;
use wci_api::image_name::ImageName;

use wci_api::logins::{Kind, Permission, Want};
use wci_logins::ask::Granted;
use wci_logins::store::{Found, New, Secret, registry};

/// What `docker` keeps in its configuration in place of the password. It is no secret: whoever
/// sends it gets what their project may use anyway.
const STANDS_FOR: &str = "kept-by-cauldron";

/// How often somebody can sign in for the same image.
const TRIES: usize = 3;

/// More logins from the same project would only be there to fill the list.
const MOST: usize = 20;

/// Who does something with a registry, and for what.
pub(crate) struct ForImage<'a> {
    pub name: &'a ImageName,
    pub write: bool,
    /// The header `X-Registry-Auth`: a login that the client has itself.
    pub given: Option<String>,
    /// Nobody waits for it, so nobody is asked.
    pub is_silent: bool,
}

impl<H: Host> Engine<H> {
    /// Pulls or pushes something. `attempt` gets the login. The first attempt is as in Docker, so
    /// nobody is asked about images that everybody can have. `waits` hears that somebody is asked.
    pub(crate) async fn with_login<T>(
        &self,
        image: ForImage<'_>,
        waits: &dyn Fn(String),
        attempt: impl AsyncFn(Option<String>) -> Result<T, ImageError>,
    ) -> Result<T, ImageError> {
        let ForImage { name, write, given, is_silent } = image;
        let given = given.filter(|login| !stands_for_one(login));
        let has_own = given.is_some();
        let denied = match attempt(given).await {
            Err(ImageError::Denied(message)) => message,
            other => return other,
        };
        let as_docker = |message| match write {
            true => ImageError::Failed(message),
            false => ImageError::NotFound(message),
        };
        let (site, repository) = name.repository.split_once('/').unwrap_or_default();
        if has_own || is_local(site) {
            return Err(as_docker(denied));
        }
        let (site, repository) = (site.to_owned(), repository.to_owned());
        let want = Want::Registry { site: site.clone(), repository, write };
        let who = self.who_asks().await;
        if self.unlocked(&who, is_silent).await.is_err() {
            return Err(as_docker(denied));
        }
        for _ in 0..TRIES {
            let is_known = self.known(&who, &want).is_some();
            // They say the same about an image that does not exist. A wrong name is no reason to sign
            // in somewhere.
            let is_guess = !write && is_public(&site) && !self.has_login(&want);
            if !is_known && (is_silent || is_guess || !self.can_ask()) {
                break;
            }
            if !is_known {
                waits(format!("Waiting for an answer in Cauldron: the login for {site}"));
            }
            let granted = self.ask_for(&who, &want, is_silent).await;
            let granted = granted.map_err(|refused| ImageError::Failed(refused.message))?;
            let Granted::Login(id) = granted else { break };
            let Some(login) = self.take_login(&who, &want, &id) else { break };
            let login = header(&login.account, &login.secret.0);
            let again = match attempt(Some(login.clone())).await {
                Err(ImageError::Denied(message)) => message,
                other => return other,
            };
            // The login can be right, and may not do this. Then nobody has to sign in again.
            match self.host.images().check_login(&site, &login).await {
                Err(ImageError::Denied(_)) => self.login_refused(&id),
                _ => return Err(as_docker(again)),
            }
        }
        Err(as_docker(denied))
    }

    fn has_login(&self, want: &Want) -> bool {
        let found = self.logins.store.borrow().find("", want);
        !matches!(found, Found::Fitting { ids, .. } if ids.is_empty())
    }

    /// `docker login` in a container. If the registry accepts the login, it is kept here, and this
    /// project may use it from now on: whoever has typed it there has it anyway. Returns what `docker`
    /// should keep instead.
    pub(crate) async fn log_in(&self, address: &str, login: &str) -> Result<LoginCheck> {
        let site = registry(address);
        let site =
            site.ok_or_else(|| ApiError::invalid("This is not the address of a registry"))?;
        let check = async |login: &str| self.host.images().check_login(&site, login).await;
        let is_kept = self.asker().container.is_some() && !is_local(&site);
        if stands_for_one(login) {
            // `docker login` tries what it has before it asks for a name and a password.
            let known = self.login_for_all_of(&site).await;
            let known =
                known.ok_or_else(|| ApiError::unauthorized("Cauldron has no such login"))?;
            check(&known).await.map_err(failed)?;
            return Ok(LoginCheck { identity_token: STANDS_FOR.into() });
        }
        let checked = check(login).await.map_err(failed)?;
        let (account, secret) = account_in(login);
        if !is_kept || account.is_empty() || secret.is_empty() {
            return Ok(checked);
        }
        let who = self.who_asks().await;
        self.unlocked(&who, false).await?;
        let by = |login: &wci_api::logins::Login| {
            let by = login.created_by.as_ref().and_then(|by| by.project.as_ref());
            by.is_some() && by == who.asker.project.as_ref() && login.kind == Kind::Registry
        };
        if self.logins.store.borrow().list().iter().filter(|login| by(login)).count() >= MOST {
            return Ok(checked);
        }
        let id = self.keep(New {
            kind: Kind::Registry,
            site: Some(site),
            name: account,
            secret: Secret(secret),
            created_by: Some(who.asker.clone()),
            ..New::default()
        })?;
        if let Some(project) = who.asker.project {
            let since = self.milliseconds();
            let everywhere =
                Permission { project, may_write: true, since, ..Permission::default() };
            self.logins.store.borrow_mut().allow(&id, everywhere);
            self.logins_changed();
        }
        self.keep_logins().await?;
        Ok(LoginCheck { identity_token: STANDS_FOR.into() })
    }

    /// The login that whoever asks has signed in with, for the whole registry.
    async fn login_for_all_of(&self, site: &str) -> Option<String> {
        let who = self.who_asks().await;
        self.unlocked(&who, false).await.ok()?;
        let project = who.asker.project.as_ref().map_or("", |project| &project.id);
        let want = Want::Registry { site: site.into(), repository: String::new(), write: false };
        let found = self.logins.store.borrow().find(project, &want);
        let id = match found {
            Found::Allowed(id) => id,
            Found::Fitting { ids, is_refused: false } if project.is_empty() => ids.first()?.clone(),
            Found::Fitting { .. } => return None,
        };
        let store = self.logins.store.borrow();
        Some(header(&store.get(&id)?.name, &store.secret(&id)?.0))
    }
}

/// Any project can publish such a port, so a login for it stays in the project, as in Docker.
fn is_local(site: &str) -> bool {
    let host = site.rsplit_once(':').map_or(site, |(host, port)| {
        if port.bytes().all(|b| b.is_ascii_digit()) { host } else { site }
    });
    host == "localhost"
        || host.ends_with(".localhost")
        || host.starts_with("127.")
        || host == "[::1]"
}

/// As in the header `X-Registry-Auth`.
fn header(account: &str, secret: &str) -> String {
    base64::encode(json!({ "username": account, "password": secret }).to_string().as_bytes())
}

fn read(login: &str) -> Value {
    let text = base64::decode(login).unwrap_or_default();
    serde_json::from_slice(&text).unwrap_or_default()
}

fn account_in(login: &str) -> (String, String) {
    let login = read(login);
    let text = |name: &str| login[name].as_str().unwrap_or_default().to_owned();
    (text("username"), text("password"))
}

/// Whether a client only sends back what it has got from here.
pub(crate) fn stands_for_one(login: &str) -> bool {
    read(login)["identitytoken"] == STANDS_FOR
}

#[cfg(test)]
mod tests {
    use super::is_local;

    #[test]
    fn knows_registries_that_a_container_can_be() {
        for site in
            ["localhost", "localhost:5000", "127.0.0.1:5000", "127.1.2.3", "[::1]:5000", "[::1]"]
        {
            assert!(is_local(site), "{site}");
        }
        for site in ["docker.io", "ghcr.io", "registry.test:5000", "localhost.evil.test"] {
            assert!(!is_local(site), "{site}");
        }
    }
}
