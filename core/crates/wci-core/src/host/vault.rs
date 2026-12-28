/// Keeps the logins of the person safe, and does what needs them outside of all containers.
#[allow(async_fn_in_trait)]
pub trait Vault {
    /// Encrypts data for the storage, with a key that is somewhere else.
    async fn seal(&self, data: Vec<u8>) -> Result<Vec<u8>, String>;

    /// Fails if this was sealed with another key, or if something in it has changed.
    async fn unseal(&self, data: Vec<u8>) -> Result<Vec<u8>, String>;

    /// Encrypts something with a key of 32 bytes that comes from the person.
    async fn lock(&self, key: &[u8], data: Vec<u8>) -> Result<Vec<u8>, String>;

    /// Fails if it is another key.
    async fn unlock(&self, key: &[u8], data: Vec<u8>) -> Result<Vec<u8>, String>;

    /// A new key for SSH.
    async fn new_ssh_key(&self) -> Result<SshKey, String>;

    /// Reads a private key as in `id_ed25519`.
    async fn read_ssh_key(&self, text: &str) -> Result<SshKey, String>;

    /// Signs something with [`SshKey::secret`]. `flags` are those of SSH's agent.
    async fn sign_ssh(&self, secret: &str, data: &[u8], flags: u32) -> Result<Vec<u8>, String>;

    /// Whether whoever has the private half of `key` has signed this.
    async fn is_ssh_signature(&self, key: &[u8], signature: &[u8], data: &[u8]) -> bool;

    /// Asks a Git server whether this login opens a repository: `https://github.com/acme/shop.git`.
    async fn try_git(&self, address: &str, write: bool, account: &str, secret: &str) -> Tried;
}

/// A key for SSH. Only the vault can read `secret`.
#[derive(Clone, PartialEq, Eq)]
pub struct SshKey {
    pub secret: String,
    /// As in `id_ed25519.pub`, without the base64.
    pub public: Vec<u8>,
    pub comment: String,
}

/// What a server says about a login.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tried {
    Works,
    /// It does not accept the login.
    Refused,
    /// It accepts the login, but there is no such repository for it. Servers do not say whether it
    /// exists.
    Hidden,
    /// Nobody could be reached.
    Unknown,
}
