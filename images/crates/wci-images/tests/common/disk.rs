//! Storage that remembers every write. It can show what would be left if Chrome was killed, or if the
//! PC lost power, at any moment.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use wci_files::Store;
use wci_files::file_system;
use wci_images::{Access, Error, Result, Storage};
use wci_testing::random::Random;

pub type Contents = BTreeMap<String, Vec<u8>>;

#[derive(Clone, Debug)]
pub enum Event {
    Write { store: String, position: usize, data: Vec<u8> },
    Resize { store: String, size: usize },
    Flush { store: String },
}

#[derive(Default)]
struct State {
    contents: Contents,
    log: Vec<Event>,
}

#[derive(Clone, Default)]
pub struct Disk(Arc<Mutex<State>>);

pub struct DiskStore {
    disk: Disk,
    name: String,
}

impl Disk {
    pub fn new(contents: Contents) -> Self {
        Disk(Arc::new(Mutex::new(State { contents, log: Vec::new() })))
    }

    pub fn contents(&self) -> Contents {
        self.0.lock().unwrap().contents.clone()
    }

    /// Everything that happened since this was called the last time.
    pub fn take_log(&self) -> Vec<Event> {
        std::mem::take(&mut self.0.lock().unwrap().log)
    }
}

fn write(contents: &mut Contents, store: &str, position: usize, data: &[u8]) {
    let bytes = contents.get_mut(store).unwrap();
    if bytes.len() < position + data.len() {
        bytes.resize(position + data.len(), 0);
    }
    bytes[position..position + data.len()].copy_from_slice(data);
}

/// Carries out an event completely.
pub fn apply(contents: &mut Contents, event: &Event) {
    match event {
        Event::Write { store, position, data } => write(contents, store, *position, data),
        Event::Resize { store, size } => contents.get_mut(store).unwrap().resize(*size, 0),
        Event::Flush { .. } => {}
    }
}

/// Carries out only the beginning of a write.
pub fn apply_beginning(contents: &mut Contents, event: &Event, random: &mut Random) {
    if let Event::Write { store, position, data } = event {
        write(contents, store, *position, &data[..random.below(data.len() as u64 + 1) as usize]);
    }
}

/// What can be left when the power fails after these events. Whatever was not flushed may or may not
/// have reached the disk, in pieces of 512 bytes, and in any order.
pub fn after_power_failure(before: &Contents, events: &[Event], random: &mut Random) -> Contents {
    let mut contents = before.clone();
    for name in before.keys() {
        let is_flush = |event: &Event| matches!(event, Event::Flush { store } if store == name);
        let safe = events.iter().rposition(is_flush).unwrap_or(0);
        for (index, event) in events.iter().enumerate() {
            match event {
                Event::Write { store, position, data } if store == name => {
                    if index < safe {
                        write(&mut contents, name, *position, data);
                        continue;
                    }
                    let mut at = 0;
                    while at < data.len() {
                        let end = ((position + at) / 512 * 512 + 512 - position).min(data.len());
                        if random.below(2) == 0 {
                            write(&mut contents, name, position + at, &data[at..end]);
                        }
                        at = end;
                    }
                }
                Event::Resize { store, .. }
                    if store == name && (index < safe || random.below(2) == 0) =>
                {
                    apply(&mut contents, event);
                }
                _ => {}
            }
        }
    }
    contents
}

impl Storage for Disk {
    type Store = DiskStore;

    async fn open(&self, name: &str, access: Access) -> Result<DiskStore> {
        let contents = &mut self.0.lock().unwrap().contents;
        if access == Access::Write {
            contents.entry(name.into()).or_default();
        } else if !contents.contains_key(name) {
            return Err(Error::NotFound(name.into()));
        }
        Ok(DiskStore { disk: self.clone(), name: name.into() })
    }
}

impl DiskStore {
    fn record(&self, event: Event) -> file_system::Result<()> {
        let mut state = self.disk.0.lock().unwrap();
        apply(&mut state.contents, &event);
        state.log.push(event);
        Ok(())
    }
}

impl Store for DiskStore {
    fn read(&self, position: u64, to: &mut [u8]) -> file_system::Result<usize> {
        let state = self.disk.0.lock().unwrap();
        let rest = state.contents[&self.name].get(position as usize..).unwrap_or_default();
        let len = rest.len().min(to.len());
        to[..len].copy_from_slice(&rest[..len]);
        Ok(len)
    }

    fn write(&self, position: u64, from: &[u8]) -> file_system::Result<()> {
        let (store, position) = (self.name.clone(), position as usize);
        self.record(Event::Write { store, position, data: from.to_vec() })
    }

    fn size(&self) -> file_system::Result<u64> {
        Ok(self.disk.0.lock().unwrap().contents[&self.name].len() as u64)
    }

    fn resize(&self, size: u64) -> file_system::Result<()> {
        self.record(Event::Resize { store: self.name.clone(), size: size as usize })
    }

    fn shrink(&self, size: u64) {
        self.resize(size).unwrap();
    }

    fn flush(&self) -> file_system::Result<()> {
        self.record(Event::Flush { store: self.name.clone() })
    }
}
