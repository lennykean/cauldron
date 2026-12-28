//! Keys for SSH. The agent of a container where people work is here: programs in there find it at
//! `SSH_AUTH_SOCK`, and have something signed without ever seeing the key.

use super::Who;
use crate::api::{ApiError, Result};
use crate::container::Container;
use crate::host::{Connection, Mount, SshKey, Vault};
use crate::{Engine, Host};
use futures::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use wci_api::base64;
use wci_api::environments::{CLONES, LABEL};
use wci_api::logins::{Add, Kind, Login, PublicKey, Want};
use wci_logins::agent::{self, Purpose, Request};
use wci_logins::ask::Granted;
use wci_logins::store::{New, Secret};
use wci_logins::words;

/// Not in `/tmp`, where a container can have something of its own.
const SOCKET: &str = "/run/cauldron-ssh.sock";
const VARIABLE: &str = "SSH_AUTH_SOCK";

/// Of a commit or a tag.
const SIGNATURE: Want =
    Want::Ssh { site: None, server_key: None, account: None, is_signature: true };

/// A server that the program has proved to be connected with.
struct Bound {
    session: Vec<u8>,
    server_key: Vec<u8>,
}

impl<H: Host> Engine<H> {
    // --- In the container

    /// Whether people work in this one. All others have what somebody gives them, as in Docker.
    pub(crate) fn is_workplace(&self, container: &Container<H>) -> bool {
        let definition = container.definition();
        let labels = &definition.config.labels;
        let is_theirs = labels.contains_key(LABEL) || labels.contains_key(CLONES);
        definition.project.is_some() && is_theirs || self.is_own_terminal(container)
    }

    pub(crate) fn ssh_agent(&self, container: &Container<H>) -> Option<Mount> {
        self.is_workplace(container).then(|| Mount::SshAgent { target: SOCKET.into() })
    }

    /// Unless the container brings an agent of its own.
    pub(super) fn ssh_variable(&self, container: &Container<H>, env: &[String]) -> Option<String> {
        let has_one = env.iter().any(|entry| crate::config::variable(entry) == VARIABLE);
        (!has_one && self.is_workplace(container)).then(|| format!("{VARIABLE}={SOCKET}"))
    }

    // --- The agent

    /// Answers a program until it ends the connection.
    pub(crate) async fn serve_ssh_agent(&self, Connection { mut input, mut output }: Connection) {
        let mut waiting: Vec<u8> = Vec::new();
        let mut bound = Vec::new();
        let mut is_forwarded = false;
        while let Some(Ok(piece)) = input.next().await {
            waiting.extend(piece);
            while let Some(length) = waiting.first_chunk().map(|it| u32::from_be_bytes(*it)) {
                let length = length as usize;
                if length > agent::LONGEST {
                    return;
                }
                if waiting.len() < 4 + length {
                    break;
                }
                let message: Vec<u8> = waiting.drain(..4 + length).skip(4).collect();
                // With `ssh -A`, a program at the other server speaks from here on. OpenSSH says so
                // first, and does not mind that the answer is no.
                is_forwarded |=
                    matches!(agent::read(&message), Some(Request::Bind { is_forwarded: true, .. }));
                let answer = match is_forwarded {
                    true => agent::done(false),
                    false => self.answer_ssh(&message, &mut bound).await,
                };
                if output.send(agent::text(&answer)).await.is_err() {
                    return;
                }
            }
        }
    }

    async fn answer_ssh(&self, message: &[u8], bound: &mut Vec<Bound>) -> Vec<u8> {
        match agent::read(message) {
            Some(Request::ListKeys) => agent::keys(&self.ssh_keys(bound).await),
            Some(Request::Bind { server_key, session, signature, .. }) => {
                let is_right =
                    self.host.vault().is_ssh_signature(server_key, signature, session).await;
                if is_right {
                    let (session, server_key) = (session.to_vec(), server_key.to_vec());
                    bound.push(Bound { session, server_key });
                }
                agent::done(is_right)
            }
            Some(Request::Sign { key, data, flags }) => {
                match self.sign_for_ssh(key, data, flags, bound).await {
                    Some(signature) => agent::signature(&signature),
                    None => agent::done(false),
                }
            }
            Some(Request::Other) | None => agent::done(false),
        }
    }

    /// Programs only learn about a key that they may use: its name says who somebody is. So this is
    /// where the question is. After a no, SSH goes on with what it finds in the container.
    async fn ssh_keys(&self, bound: &[Bound]) -> Vec<(Vec<u8>, String)> {
        let who = self.who_asks().await;
        if self.unlocked(&who, false).await.is_err() {
            return Vec::new();
        }
        let mut found = self.known_ssh_keys(&who);
        let has_key = self.logins.store.borrow().list().iter().any(|it| it.kind == Kind::Ssh);
        if let Some(Bound { server_key, .. }) = bound.last() {
            // Without a key, this is only a question if Git wants to sign in: people also try SSH
            // between containers, with a password.
            let is_git = who.asker.started_by.as_deref().is_some_and(|it| it.starts_with("git "));
            if !has_key && !is_git {
                return Vec::new();
            }
            let want = signs_in(Some(server_key), None);
            let granted = self.ask_for(&who, &want, false).await;
            let Ok(Granted::Login(id)) = granted else { return Vec::new() };
            found = self.logins.store.borrow().get(&id).cloned().into_iter().collect();
        }
        // `git commit -S` looks for its key before it asks for a signature.
        let is_commit = who.asker.command.starts_with("ssh-keygen -Y sign -n git ");
        if bound.is_empty()
            && has_key
            && is_commit
            && let Ok(Granted::Login(id)) = self.ask_for(&who, &SIGNATURE, false).await
        {
            found = self.logins.store.borrow().get(&id).cloned().into_iter().collect();
        }
        let of_login = |login: Login| Some((public_key(&login)?, login.name));
        found.into_iter().filter_map(of_login).collect()
    }

    /// Those that this project may use anywhere.
    fn known_ssh_keys(&self, who: &Who) -> Vec<Login> {
        let all = self.logins.store.borrow().list().into_iter();
        let all = all.filter(|login| login.kind == Kind::Ssh);
        let Some(project) = &who.asker.project else { return all.collect() };
        all.filter(|it| it.permissions.iter().any(|it| it.project.id == project.id)).collect()
    }

    async fn sign_for_ssh(
        &self,
        key: &[u8],
        data: &[u8],
        flags: u32,
        bound: &[Bound],
    ) -> Option<Vec<u8>> {
        let want = match agent::purpose(data)? {
            Purpose::Git => SIGNATURE,
            Purpose::SignIn { session, account, key: signed, server_key } => {
                if signed != key {
                    return None;
                }
                let known = bound.iter().find(|it| it.session == session);
                let known = known.map(|it| it.server_key.as_slice());
                // If the server itself checks this, it cannot be another one.
                if known.is_some() && server_key.is_some() && known != server_key {
                    return None;
                }
                signs_in(known.or(server_key), Some(account))
            }
        };
        let who = self.who_asks().await;
        self.unlocked(&who, false).await.ok()?;
        let id = {
            let all = self.logins.store.borrow().list().into_iter();
            let mut fitting = all.filter(|it| it.kind == Kind::Ssh);
            fitting.find(|login| public_key(login).as_deref() == Some(key))?.id
        };
        if !self.may_use_ssh_key(&who, &want, &id) {
            let granted = self.ask_for(&who, &want, false).await.ok()?;
            if granted != Granted::Login(id.clone()) {
                return None;
            }
        }
        let secret = self.take_login(&who, &want, &id)?.secret;
        match self.host.vault().sign_ssh(&secret.0, data, flags).await {
            Ok(signature) => Some(signature),
            Err(error) => {
                self.host.warn(&format!("A key for SSH could not sign: {error}"));
                None
            }
        }
    }

    /// If a project may use several keys at a server, the first one is not always the one it means.
    fn may_use_ssh_key(&self, who: &Who, want: &Want, id: &str) -> bool {
        match &who.asker.project {
            None => true,
            Some(project) => self.logins.store.borrow().may_use(id, &project.id, want),
        }
    }

    // --- The keys

    /// Reads one that somebody has, or makes a new one.
    pub(super) async fn new_ssh_key(&self, add: Add) -> Result<New> {
        let vault = self.host.vault();
        let made = match add.secret.as_deref().map(str::trim).filter(|it| !it.is_empty()) {
            Some(text) => vault.read_ssh_key(text).await,
            None => vault.new_ssh_key().await,
        };
        let SshKey { secret, public, comment } = made.map_err(ApiError::invalid)?;
        let kind = agent::kind_of(&public).ok_or_else(|| ApiError::invalid("This is no key"))?;
        let name = [add.name.trim(), &words::plain(&comment, 60), "id_ed25519"];
        let name = name.into_iter().find(|name| !name.is_empty()).unwrap_or_default().to_owned();
        let is_there = |it: &Login| it.kind == Kind::Ssh && it.name == name;
        if self.logins.store.borrow().list().iter().any(is_there) {
            // Nobody could get the old one back.
            return Err(ApiError::conflict(format!("There is a key with the name {name} already")));
        }
        let text = format!("{kind} {} {name}", base64::encode(&public));
        let key = PublicKey { text, fingerprint: fingerprint(&public) };
        Ok(New { kind: Kind::Ssh, name, secret: Secret(secret), key: Some(key), ..New::default() })
    }
}

fn signs_in(server_key: Option<&[u8]>, account: Option<String>) -> Want {
    let account = account.map(|name| words::plain(&name, 60));
    let server_key = server_key.map(fingerprint);
    Want::Ssh { site: None, server_key, account, is_signature: false }
}

fn public_key(login: &Login) -> Option<Vec<u8>> {
    base64::decode(login.key.as_ref()?.text.split(' ').nth(1)?)
}

/// As `ssh-keygen -l` shows it.
fn fingerprint(key: &[u8]) -> String {
    let sum = base64::encode(&Sha256::digest(key));
    format!("SHA256:{}", sum.trim_end_matches('='))
}

/// Nobody knows where this goes, so nobody can allow it for good.
pub(super) fn is_for_one(want: &Want) -> bool {
    matches!(want, Want::Ssh { .. }) && wci_logins::store::at(want).is_none()
}
