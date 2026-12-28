//! Shared memory for volumes in a browser, backed by a `SharedArrayBuffer`.

use js_sys::{Atomics, Int32Array, SharedArrayBuffer, Uint8Array};
use wasm_bindgen::prelude::*;
use wci_files::volume::{MEMORY, SharedMemory};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance, js_name = now)]
    fn performance_now() -> f64;
}

/// Wraps a `SharedArrayBuffer` for [`wci_files::volume`].
#[derive(Clone)]
pub struct JsSharedMemory {
    words: Int32Array,
    bytes: Uint8Array,
}

// Each wasm instance runs on a single Web Worker thread; cross-worker synchronization happens
// exclusively through `Atomics` on the underlying `SharedArrayBuffer`.
unsafe impl Send for JsSharedMemory {}
unsafe impl Sync for JsSharedMemory {}

impl JsSharedMemory {
    pub fn new(buffer: SharedArrayBuffer) -> Result<Self, JsError> {
        if buffer.byte_length() < MEMORY {
            return Err(JsError::new(&format!(
                "SharedArrayBuffer is too small: {} < {MEMORY}",
                buffer.byte_length()
            )));
        }
        let words = Int32Array::new(&buffer);
        let bytes = Uint8Array::new(&buffer);
        Ok(JsSharedMemory { words, bytes })
    }
}

impl SharedMemory for JsSharedMemory {
    fn load(&self, word: u32) -> u32 {
        Atomics::load(&self.words, word).expect("Atomics.load") as u32
    }

    fn store(&self, word: u32, value: u32) {
        let _ = Atomics::store(&self.words, word, value as i32).expect("Atomics.store");
    }

    fn add(&self, word: u32, number: u32) -> u32 {
        Atomics::add(&self.words, word, number as i32).expect("Atomics.add") as u32
    }

    fn set_bits(&self, word: u32, bits: u32) {
        let _ = Atomics::or(&self.words, word, bits as i32).expect("Atomics.or");
    }

    fn swap(&self, word: u32, value: u32) -> u32 {
        Atomics::exchange(&self.words, word, value as i32).expect("Atomics.exchange") as u32
    }

    fn replace(&self, word: u32, expected: u32, value: u32) -> bool {
        let prev = Atomics::compare_exchange(&self.words, word, expected as i32, value as i32)
            .expect("Atomics.compareExchange") as u32;
        prev == expected
    }

    fn sleep(&self, word: u32, value: u32, milliseconds: Option<u32>) {
        match milliseconds {
            None => {
                let _ = Atomics::wait(&self.words, word, value as i32);
            }
            Some(ms) => {
                let _ = Atomics::wait_with_timeout(&self.words, word, value as i32, ms as f64);
            }
        }
    }

    fn wake(&self, word: u32) {
        let _ = Atomics::notify(&self.words, word);
    }

    fn read(&self, address: u32, to: &mut [u8]) {
        if !to.is_empty() {
            self.bytes.subarray(address, address + to.len() as u32).copy_to(to);
        }
    }

    fn write(&self, address: u32, from: &[u8]) {
        if !from.is_empty() {
            self.bytes.subarray(address, address + from.len() as u32).copy_from(from);
        }
    }

    fn milliseconds(&self) -> u64 {
        performance_now() as u64
    }
}
