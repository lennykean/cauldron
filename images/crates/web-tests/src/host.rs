//! Connects the library's traits to the objects that the test page passes in.

use wasm_bindgen::prelude::*;
use wci_files::file_system;
use wci_images::{Access, Error, Result, Storage, Store};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "Storage")]
    #[derive(Clone)]
    pub type HostStorage;
    #[wasm_bindgen(method, catch)]
    async fn open(this: &HostStorage, name: &str, access: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn close(this: &HostStorage, store: u32);
    #[wasm_bindgen(method, catch)]
    fn read(this: &HostStorage, store: u32, position: f64, to: &mut [u8]) -> Result<u32, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn write(this: &HostStorage, store: u32, position: f64, data: &[u8]) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn size(this: &HostStorage, store: u32) -> Result<f64, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn resize(this: &HostStorage, store: u32, size: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn flush(this: &HostStorage, store: u32) -> Result<(), JsValue>;
}

/// The name and the text of whatever JavaScript has thrown.
fn describe(error: JsValue) -> (String, String) {
    let error: js_sys::Error = error.unchecked_into();
    let name = String::from(error.name());
    let text = format!("{name}: {}", String::from(error.message()));
    (name, text)
}

fn fs_storage_error(error: JsValue) -> file_system::Error {
    match describe(error).0.as_str() {
        "QuotaExceededError" => file_system::Error::NO_SPACE,
        _ => file_system::Error::IO,
    }
}

impl Storage for HostStorage {
    type Store = Opened;

    async fn open(&self, name: &str, access: Access) -> Result<Opened> {
        let access = match access {
            Access::Read => "read",
            Access::Write => "write",
        };
        match HostStorage::open(self, name, access).await {
            Ok(number) => {
                let number = number.as_f64().ok_or(Error::Storage("open: not a number".into()))?;
                Ok(Opened { storage: self.clone(), number: number as u32 })
            }
            Err(error) => Err(match describe(error) {
                (kind, _) if kind == "NotFoundError" => Error::NotFound(name.into()),
                (_, text) => Error::Storage(format!("{name}: {text}")),
            }),
        }
    }
}

/// An open store.
pub struct Opened {
    storage: HostStorage,
    number: u32,
}

// Each wasm instance runs on a single Web Worker thread (no wasm threads).
unsafe impl Send for Opened {}
unsafe impl Sync for Opened {}

impl Drop for Opened {
    fn drop(&mut self) {
        self.storage.close(self.number);
    }
}

impl Store for Opened {
    fn read(&self, position: u64, buffer: &mut [u8]) -> file_system::Result<usize> {
        let read = self.storage.read(self.number, position as f64, buffer);
        read.map(|length| length as usize).map_err(fs_storage_error)
    }

    fn write(&self, position: u64, data: &[u8]) -> file_system::Result<()> {
        self.storage.write(self.number, position as f64, data).map_err(fs_storage_error)
    }

    fn size(&self) -> file_system::Result<u64> {
        self.storage.size(self.number).map(|size| size as u64).map_err(fs_storage_error)
    }

    fn resize(&self, size: u64) -> file_system::Result<()> {
        self.storage.resize(self.number, size as f64).map_err(fs_storage_error)
    }

    fn flush(&self) -> file_system::Result<()> {
        self.storage.flush(self.number).map_err(fs_storage_error)
    }
}
