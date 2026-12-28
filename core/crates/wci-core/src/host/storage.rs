use std::fmt;

/// Named stores of bytes. These are the operations from `docs/file-systems.md`, and the images
/// track uses the same ones, so a host needs only one implementation for both.
///
/// Opening is asynchronous because the browser's private file system leaves no choice. An open store
/// is synchronous. The browser only offers that in a worker, so the engine has to run in one.
///
/// Chrome can be killed at any moment. The engine expects that everything it has written until then
/// is still there, and that only the last write can be incomplete.
#[allow(async_fn_in_trait)]
pub trait Storage {
    type Store: Store;

    /// Opens a store. The engine opens each store only once at a time.
    async fn open(&self, name: &str, access: Access) -> Result<Self::Store, StorageError>;

    /// Deletes a store that is not open. If it does not exist, that is fine.
    async fn delete(&self, name: &str) -> Result<(), StorageError>;

    async fn list(&self) -> Result<Vec<String>, StorageError>;

    /// How large all stores are together, in bytes. They can be open.
    async fn used(&self) -> Result<u64, StorageError>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Fails if the store does not exist.
    Read,
    /// Creates the store if it does not exist. Nobody else can have it open.
    Write,
}

/// An open store. It closes when it is dropped.
pub trait Store {
    /// Fills the buffer. Returns fewer bytes only at the end of the store.
    fn read(&self, position: u64, buffer: &mut [u8]) -> Result<usize, StorageError>;
    fn write(&self, position: u64, data: &[u8]) -> Result<(), StorageError>;
    fn size(&self) -> Result<u64, StorageError>;
    fn resize(&self, size: u64) -> Result<(), StorageError>;
    /// Returns when everything that was written is safe, even if the PC loses power.
    fn flush(&self) -> Result<(), StorageError>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StorageError(pub String);

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "storage failed: {}", self.0)
    }
}

impl std::error::Error for StorageError {}
