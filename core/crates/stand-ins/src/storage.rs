use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_core::host::{Access, Storage, StorageError, Store};

/// Stores in memory. Copies share the same stores.
#[derive(Clone, Default)]
pub struct MemoryStorage(Rc<Shared>);

#[derive(Default)]
struct Shared {
    stores: RefCell<BTreeMap<String, Rc<Contents>>>,
    changes: RefCell<Vec<Change>>,
    is_full: Cell<bool>,
    fail_next_flush: Cell<bool>,
}

#[derive(Default)]
struct Contents {
    bytes: RefCell<Vec<u8>>,
    is_open: Cell<bool>,
}

/// Everything that can change a store. A test can stop after any of them, or in the middle.
#[derive(Clone, Debug)]
pub enum Change {
    Create(String),
    Write { name: String, position: u64, data: Vec<u8> },
    Resize { name: String, size: u64 },
    Delete(String),
}

pub struct MemoryStore {
    name: String,
    contents: Rc<Contents>,
    shared: Rc<Shared>,
}

impl MemoryStorage {
    /// All changes since the beginning.
    pub fn changes(&self) -> Vec<Change> {
        self.0.changes.borrow().clone()
    }

    /// A storage in which only these changes have happened. This is what is left if the browser is
    /// killed at that moment.
    pub fn after(changes: &[Change]) -> Self {
        let storage = MemoryStorage::default();
        for change in changes {
            storage.0.apply(change.clone());
        }
        storage
    }

    /// Makes every write fail from now on, or work again.
    pub fn set_full(&self, is_full: bool) {
        self.0.is_full.set(is_full);
    }

    /// The write reaches storage, but the next flush cannot confirm it.
    pub fn fail_next_flush(&self) {
        self.0.fail_next_flush.set(true);
    }

    /// As if the browser had been killed: nobody has a store open any more.
    pub fn close_everything(&self) {
        for contents in self.0.stores.borrow().values() {
            contents.is_open.set(false);
        }
    }

    /// Puts zeros into every line of any store that has this text in it. Returns how many lines that were.
    pub fn damage(&self, text: &str) -> usize {
        let mut count = 0;
        for contents in self.0.stores.borrow().values() {
            for line in contents.bytes.borrow_mut().split_mut(|byte| *byte == b'\n') {
                if line.windows(text.len()).any(|part| part == text.as_bytes()) {
                    line[..10].fill(0);
                    count += 1;
                }
            }
        }
        count
    }

    pub fn names(&self) -> Vec<String> {
        self.0.stores.borrow().keys().cloned().collect()
    }
}

impl Shared {
    fn apply(&self, change: Change) {
        let mut stores = self.stores.borrow_mut();
        match &change {
            Change::Create(name) => drop(stores.entry(name.clone()).or_default()),
            Change::Write { name, position, data } => {
                let mut bytes = stores[name].bytes.borrow_mut();
                let (start, end) = (*position as usize, *position as usize + data.len());
                if bytes.len() < end {
                    bytes.resize(end, 0);
                }
                bytes[start..end].copy_from_slice(data);
            }
            Change::Resize { name, size } => {
                stores[name].bytes.borrow_mut().resize(*size as usize, 0);
            }
            Change::Delete(name) => drop(stores.remove(name)),
        }
        self.changes.borrow_mut().push(change);
    }
}

impl Storage for MemoryStorage {
    type Store = MemoryStore;

    async fn open(&self, name: &str, access: Access) -> Result<MemoryStore, StorageError> {
        if !self.0.stores.borrow().contains_key(name) {
            if access == Access::Read {
                return Err(StorageError(format!("{name} does not exist")));
            }
            self.0.apply(Change::Create(name.into()));
        }
        let contents = self.0.stores.borrow()[name].clone();
        if contents.is_open.replace(true) {
            return Err(StorageError(format!("{name} is already open")));
        }
        Ok(MemoryStore { name: name.into(), contents, shared: self.0.clone() })
    }

    async fn delete(&self, name: &str) -> Result<(), StorageError> {
        let store = self.0.stores.borrow().get(name).cloned();
        match store {
            // The browser does not allow this either.
            Some(store) if store.is_open.get() => Err(StorageError(format!("{name} is open"))),
            Some(_) => {
                self.0.apply(Change::Delete(name.into()));
                Ok(())
            }
            None => Ok(()),
        }
    }

    async fn list(&self) -> Result<Vec<String>, StorageError> {
        Ok(self.names())
    }

    async fn used(&self) -> Result<u64, StorageError> {
        let stores = self.0.stores.borrow();
        Ok(stores.values().map(|contents| contents.bytes.borrow().len() as u64).sum())
    }
}

impl MemoryStore {
    fn change(&self, change: Change) -> Result<(), StorageError> {
        if self.shared.is_full.get() {
            return Err(StorageError("there is no space left".into()));
        }
        self.shared.apply(change);
        Ok(())
    }
}

impl Store for MemoryStore {
    fn read(&self, position: u64, buffer: &mut [u8]) -> Result<usize, StorageError> {
        let bytes = self.contents.bytes.borrow();
        let rest = bytes.get(position as usize..).unwrap_or_default();
        let length = rest.len().min(buffer.len());
        buffer[..length].copy_from_slice(&rest[..length]);
        Ok(length)
    }

    fn write(&self, position: u64, data: &[u8]) -> Result<(), StorageError> {
        self.change(Change::Write { name: self.name.clone(), position, data: data.to_vec() })
    }

    fn size(&self) -> Result<u64, StorageError> {
        Ok(self.contents.bytes.borrow().len() as u64)
    }

    fn resize(&self, size: u64) -> Result<(), StorageError> {
        self.change(Change::Resize { name: self.name.clone(), size })
    }

    fn flush(&self) -> Result<(), StorageError> {
        if self.shared.fail_next_flush.replace(false) {
            return Err(StorageError("flush failed".into()));
        }
        Ok(())
    }
}

impl Drop for MemoryStore {
    fn drop(&mut self) {
        self.contents.is_open.set(false);
    }
}
