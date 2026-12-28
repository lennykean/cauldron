use super::{MEMORY, SharedMemory};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::boxed::Box;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Memory that the threads of an ordinary program share, for tests and for hosts that are not a
/// browser.
#[derive(Clone)]
pub struct ThreadMemory(Arc<Inner>);

struct Inner {
    words: Box<[AtomicU32]>,
    sleepers: Mutex<()>,
    changed: Condvar,
    start: Instant,
}

impl ThreadMemory {
    #[allow(clippy::new_without_default)] // Two of them have nothing in common.
    pub fn new() -> Self {
        ThreadMemory(Arc::new(Inner {
            words: (0..MEMORY / 4).map(|_| AtomicU32::new(0)).collect(),
            sleepers: Mutex::new(()),
            changed: Condvar::new(),
            start: Instant::now(),
        }))
    }

    fn word(&self, word: u32) -> &AtomicU32 {
        &self.0.words[word as usize]
    }
}

impl SharedMemory for ThreadMemory {
    fn load(&self, word: u32) -> u32 {
        self.word(word).load(SeqCst)
    }

    fn store(&self, word: u32, value: u32) {
        self.word(word).store(value, SeqCst);
    }

    fn add(&self, word: u32, number: u32) -> u32 {
        self.word(word).fetch_add(number, SeqCst)
    }

    fn set_bits(&self, word: u32, bits: u32) {
        self.word(word).fetch_or(bits, SeqCst);
    }

    fn swap(&self, word: u32, value: u32) -> u32 {
        self.word(word).swap(value, SeqCst)
    }

    fn replace(&self, word: u32, expected: u32, value: u32) -> bool {
        self.word(word).compare_exchange(expected, value, SeqCst, SeqCst).is_ok()
    }

    fn sleep(&self, word: u32, value: u32, milliseconds: Option<u32>) {
        let guard = self.0.sleepers.lock().unwrap();
        // Whoever changes the word takes the lock before waking, so this cannot miss it.
        if self.load(word) != value {
            return;
        }
        match milliseconds {
            None => drop(self.0.changed.wait(guard).unwrap()),
            Some(milliseconds) => {
                let time = Duration::from_millis(milliseconds.into());
                drop(self.0.changed.wait_timeout(guard, time).unwrap());
            }
        }
    }

    fn wake(&self, _word: u32) {
        let _guard = self.0.sleepers.lock().unwrap();
        self.0.changed.notify_all();
    }

    fn read(&self, address: u32, to: &mut [u8]) {
        for (index, byte) in to.iter_mut().enumerate() {
            let address = address + index as u32;
            *byte = self.load(address / 4).to_le_bytes()[address as usize % 4];
        }
    }

    fn write(&self, address: u32, from: &[u8]) {
        for (index, &byte) in from.iter().enumerate() {
            let address = address + index as u32;
            let shift = address % 4 * 8;
            let change = |word| Some(word & !(0xff << shift) | u32::from(byte) << shift);
            let _ = self.word(address / 4).try_update(SeqCst, SeqCst, change);
        }
    }

    fn milliseconds(&self) -> u64 {
        self.0.start.elapsed().as_millis() as u64
    }
}
