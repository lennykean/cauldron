//! Connects the engine's storage to the object that the page passes in.

use futures::channel::oneshot;
use js_sys::Array;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use wci_core::host::{Access, Storage, StorageError, Store};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "Storage")]
    #[derive(Clone)]
    pub type JsStorage;
    #[wasm_bindgen(method, catch)]
    async fn open(this: &JsStorage, name: &str, access: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn close(this: &JsStorage, store: u32);
    #[wasm_bindgen(method, catch)]
    fn read(this: &JsStorage, store: u32, position: f64, to: &mut [u8]) -> Result<u32, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn write(this: &JsStorage, store: u32, position: f64, data: &[u8]) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn size(this: &JsStorage, store: u32) -> Result<f64, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn resize(this: &JsStorage, store: u32, size: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn flush(this: &JsStorage, store: u32) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = delete)]
    async fn remove(this: &JsStorage, name: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn list(this: &JsStorage) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn used(this: &JsStorage) -> Result<JsValue, JsValue>;
}

pub struct BrowserStorage(pub JsStorage);

pub struct BrowserStore {
    storage: JsStorage,
    number: u32,
}

/// The text of whatever JavaScript has thrown.
fn failed(error: JsValue) -> StorageError {
    let text = match error.dyn_ref::<js_sys::Error>() {
        Some(error) => String::from(error.message()),
        None => format!("{error:?}"),
    };
    StorageError(text)
}

impl Storage for BrowserStorage {
    type Store = BrowserStore;

    async fn open(&self, name: &str, access: Access) -> Result<BrowserStore, StorageError> {
        let access = match access {
            Access::Read => "read",
            Access::Write => "write",
        };
        // The browser opens the file even if the client that needs it leaves in the meantime. Then
        // somebody has to close it, or nobody can ever use it again. So this always waits for the
        // answer, and if nobody takes the store, dropping it closes the file.
        let (sender, receiver) = oneshot::channel();
        let (storage, name) = (self.0.clone(), name.to_owned());
        spawn_local(async move {
            let opened = storage.open(&name, access).await.map_err(failed).and_then(|number| {
                let number = number.as_f64();
                number.ok_or(StorageError("open did not return a number".into()))
            });
            let store = opened.map(|number| BrowserStore { storage, number: number as u32 });
            let _ = sender.send(store);
        });
        receiver.await.expect("the browser always answers")
    }

    async fn delete(&self, name: &str) -> Result<(), StorageError> {
        self.0.remove(name).await.map(|_| ()).map_err(failed)
    }

    async fn list(&self) -> Result<Vec<String>, StorageError> {
        let names = self.0.list().await.map_err(failed)?;
        Ok(Array::from(&names).iter().filter_map(|name| name.as_string()).collect())
    }

    async fn used(&self) -> Result<u64, StorageError> {
        let used = self.0.used().await.map_err(failed)?;
        Ok(used.as_f64().unwrap_or_default() as u64)
    }
}

impl Store for BrowserStore {
    fn read(&self, position: u64, buffer: &mut [u8]) -> Result<usize, StorageError> {
        let length = self.storage.read(self.number, position as f64, buffer);
        length.map(|length| length as usize).map_err(failed)
    }

    fn write(&self, position: u64, data: &[u8]) -> Result<(), StorageError> {
        self.storage.write(self.number, position as f64, data).map_err(failed)
    }

    fn size(&self) -> Result<u64, StorageError> {
        self.storage.size(self.number).map(|size| size as u64).map_err(failed)
    }

    fn resize(&self, size: u64) -> Result<(), StorageError> {
        self.storage.resize(self.number, size as f64).map_err(failed)
    }

    fn flush(&self) -> Result<(), StorageError> {
        self.storage.flush(self.number).map_err(failed)
    }
}

impl Drop for BrowserStore {
    fn drop(&mut self) {
        self.storage.close(self.number);
    }
}
