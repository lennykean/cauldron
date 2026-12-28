//! Keeps one text for the next start, for the parts of wci that have a list of their own.

use crate::host::{Access, Storage, StorageError, Store};
use crate::{Engine, Host};
use futures::future::LocalBoxFuture;
use std::rc::Rc;

pub trait Keep {
    fn read(&self) -> LocalBoxFuture<'_, Option<Vec<u8>>>;
    fn write(&self, data: Vec<u8>) -> LocalBoxFuture<'_, ()>;
}

struct InEngine<H: Host> {
    engine: Engine<H>,
    store: &'static str,
}

/// The store begins with the length of the text, because what comes after it can be older.
const LENGTH: usize = size_of::<u64>();

impl<H: Host> Engine<H> {
    /// A place in the storage of the engine. `store` is its name there.
    pub fn keeper(&self, store: &'static str) -> Rc<dyn Keep> {
        Rc::new(InEngine { engine: self.clone(), store })
    }
}

impl<H: Host> InEngine<H> {
    async fn try_to_read(&self) -> Result<Vec<u8>, StorageError> {
        let store = self.engine.host().storage().open(self.store, Access::Read).await?;
        let mut length = [0; LENGTH];
        store.read(0, &mut length)?;
        let length = u64::from_le_bytes(length).min(store.size()?);
        let mut data = vec![0; length as usize];
        let count = store.read(LENGTH as u64, &mut data)?;
        data.truncate(count);
        Ok(data)
    }

    async fn try_to_write(&self, data: &[u8]) -> Result<(), StorageError> {
        let store = self.engine.host().storage().open(self.store, Access::Write).await?;
        let length = (data.len() as u64).to_le_bytes();
        store.write(0, &[&length, data].concat())?;
        store.resize((LENGTH + data.len()) as u64)
    }
}

impl<H: Host> Keep for InEngine<H> {
    fn read(&self) -> LocalBoxFuture<'_, Option<Vec<u8>>> {
        // Without the store, nothing has been written yet.
        Box::pin(async { self.try_to_read().await.ok() })
    }

    fn write(&self, data: Vec<u8>) -> LocalBoxFuture<'_, ()> {
        Box::pin(async move {
            if let Err(error) = self.try_to_write(&data).await {
                self.engine.host().warn(&format!("The state of the {}: {error}", self.store));
            }
        })
    }
}
