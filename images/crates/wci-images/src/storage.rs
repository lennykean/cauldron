use crate::{Error, Result};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use wci_files::Store;
use wci_files::file_system;

/// Named stores, provided by the host: the browser's private file system, or ordinary files.
///
/// These calls are asynchronous because the browser's are. Everything on an open [`Store`] is
/// synchronous.
#[allow(async_fn_in_trait)] // Hosts run on one thread per task, so the futures need not be Send.
pub trait Storage {
    type Store: Store;

    /// Opens a store. Fails with [`Error::NotFound`] if it is missing and `access` is
    /// [`Access::Read`].
    async fn open(&self, name: &str, access: Access) -> Result<Self::Store>;
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Access {
    /// For stores that no longer change. Any number of threads can have one open.
    Read,
    /// Creates the store if needed. Only one thread can have it open, and nobody can read it.
    Write,
}

/// Reads a whole store into memory.
pub(crate) fn read_all(store: &impl Store) -> Result<Vec<u8>> {
    let mut data = vec![0; store.size()? as usize];
    let length = store.read(0, &mut data)?;
    data.truncate(length);
    Ok(data)
}

/// Stores that live in memory, for tests.
#[derive(Clone, Default)]
pub struct Memory(Arc<Mutex<BTreeMap<String, MemoryStore>>>);

#[derive(Clone, Default)]
pub struct MemoryStore(Arc<Mutex<Vec<u8>>>);

impl Storage for Memory {
    type Store = MemoryStore;

    async fn open(&self, name: &str, access: Access) -> Result<Self::Store> {
        let mut stores = self.0.lock().unwrap();
        match access {
            Access::Read => stores.get(name).cloned().ok_or(Error::NotFound(name.into())),
            Access::Write => Ok(stores.entry(name.into()).or_default().clone()),
        }
    }
}

impl Store for MemoryStore {
    fn read(&self, position: u64, to: &mut [u8]) -> file_system::Result<usize> {
        let data = self.0.lock().unwrap();
        let rest = data.get(position as usize..).unwrap_or_default();
        let length = rest.len().min(to.len());
        to[..length].copy_from_slice(&rest[..length]);
        Ok(length)
    }

    fn write(&self, position: u64, from: &[u8]) -> file_system::Result<()> {
        let mut data = self.0.lock().unwrap();
        let end = position as usize + from.len();
        if data.len() < end {
            data.resize(end, 0);
        }
        data[position as usize..end].copy_from_slice(from);
        Ok(())
    }

    fn size(&self) -> file_system::Result<u64> {
        Ok(self.0.lock().unwrap().len() as u64)
    }

    fn resize(&self, size: u64) -> file_system::Result<()> {
        self.0.lock().unwrap().resize(size as usize, 0);
        Ok(())
    }

    fn flush(&self) -> file_system::Result<()> {
        Ok(())
    }
}
