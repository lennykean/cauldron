use std::cell::{Cell, RefCell};
use wci_core::host::{SshKey, Tried, Vault};

/// Imitates the vault. It protects nothing: a test can only see whether something was sealed.
#[derive(Default)]
pub struct StandInVault {
    key: Cell<u8>,
    servers: RefCell<Vec<Opens>>,
    is_offline: Cell<bool>,
    tried: RefCell<Vec<String>>,
    keys: Cell<u32>,
}

/// This login opens all addresses that begin like this.
struct Opens {
    address: String,
    account: String,
    secret: String,
}

const MARK: &[u8] = b"sealed";

impl StandInVault {
    /// From now on, a server knows this login.
    pub fn open(&self, address: &str, account: &str, secret: &str) {
        let [address, account, secret] = [address, account, secret].map(str::to_owned);
        self.servers.borrow_mut().push(Opens { address, account, secret });
    }

    /// From now on, no server accepts this password.
    pub fn close(&self, secret: &str) {
        self.servers.borrow_mut().retain(|login| login.secret != secret);
    }

    pub fn set_offline(&self, is_offline: bool) {
        self.is_offline.set(is_offline);
    }

    /// As if somebody had deleted the key.
    pub fn lose_key(&self) {
        self.key.set(self.key.get().wrapping_add(1));
    }

    /// The logins that servers were asked about since the last call.
    pub fn take_tried(&self) -> Vec<String> {
        self.tried.take()
    }

    pub fn ssh_key(name: &str) -> SshKey {
        let part = |text: &str| [&(text.len() as u32).to_be_bytes(), text.as_bytes()].concat();
        let public = [part("ssh-ed25519"), part(name)].concat();
        SshKey { secret: format!("PRIVATE {name}"), public, comment: format!("ada@{name}") }
    }

    /// What `sign_ssh` returns. Everybody can make one, so this protects nothing.
    pub fn ssh_signature(public: &[u8], data: &[u8]) -> Vec<u8> {
        [b"signed ", public, b" ", data].concat()
    }

    fn mask(&self) -> u8 {
        0x5a ^ self.key.get()
    }
}

impl Vault for StandInVault {
    async fn seal(&self, data: Vec<u8>) -> Result<Vec<u8>, String> {
        let sealed = data.iter().map(|byte| byte ^ self.mask());
        Ok(MARK.iter().copied().chain([self.key.get()]).chain(sealed).collect())
    }

    async fn unseal(&self, data: Vec<u8>) -> Result<Vec<u8>, String> {
        match data.strip_prefix(MARK).and_then(|rest| rest.split_first()) {
            Some((key, sealed)) if *key == self.key.get() => {
                Ok(sealed.iter().map(|byte| byte ^ self.mask()).collect())
            }
            _ => Err("this was sealed with another key".into()),
        }
    }

    async fn lock(&self, key: &[u8], data: Vec<u8>) -> Result<Vec<u8>, String> {
        let locked = data.iter().map(|byte| byte ^ 0xa5);
        Ok(key.iter().copied().chain(locked).collect())
    }

    async fn unlock(&self, key: &[u8], data: Vec<u8>) -> Result<Vec<u8>, String> {
        let locked = data.strip_prefix(key).ok_or("this was locked with another key")?;
        Ok(locked.iter().map(|byte| byte ^ 0xa5).collect())
    }

    /// The number of the key is in all of its parts.
    async fn new_ssh_key(&self) -> Result<SshKey, String> {
        let number = self.keys.get() + 1;
        self.keys.set(number);
        Ok(StandInVault::ssh_key(&format!("new-{number}")))
    }

    async fn read_ssh_key(&self, text: &str) -> Result<SshKey, String> {
        let name = text.strip_prefix("PRIVATE ").ok_or("This is not a private key")?;
        Ok(StandInVault::ssh_key(name))
    }

    async fn sign_ssh(&self, secret: &str, data: &[u8], _flags: u32) -> Result<Vec<u8>, String> {
        let name = secret.strip_prefix("PRIVATE ").ok_or("This is not a private key")?;
        Ok(StandInVault::ssh_signature(&StandInVault::ssh_key(name).public, data))
    }

    async fn is_ssh_signature(&self, key: &[u8], signature: &[u8], data: &[u8]) -> bool {
        signature == StandInVault::ssh_signature(key, data)
    }

    async fn try_git(&self, address: &str, write: bool, account: &str, secret: &str) -> Tried {
        let action = if write { "write" } else { "read" };
        self.tried.borrow_mut().push(format!("{account} {action} {address}"));
        if self.is_offline.get() {
            return Tried::Unknown;
        }
        let servers = self.servers.borrow();
        let mut known = servers.iter().filter(|it| it.account == account && it.secret == secret);
        match known.clone().next() {
            None => Tried::Refused,
            Some(_) if known.any(|it| address.starts_with(&it.address)) => Tried::Works,
            Some(_) => Tried::Hidden,
        }
    }
}
