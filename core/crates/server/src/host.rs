use crate::files::{AnyStorage, FileStorage};
use futures::future::LocalBoxFuture;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use wci_core::Time;
use wci_core::host::{Clock, Host};
use wci_stand_ins::{MemoryStorage, Shelf, StandInImages, StandInRuntime, StandInVault};

/// The images that are there from the start. Others have to be pulled.
const PRESENT: [&str; 1] = ["docker.io/library/alpine:3.20.5"];

/// What a PC offers to the engine.
pub struct PcHost {
    runtime: StandInRuntime<PcClock>,
    images: StandInImages<PcClock>,
    storage: AnyStorage,
    vault: StandInVault,
}

#[derive(Clone)]
pub struct PcClock;

impl Clock for PcClock {
    fn now(&self) -> Time {
        let time = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        Time(time.as_nanos() as u64)
    }

    async fn sleep(&self, time: Duration) {
        tokio::time::sleep(time).await;
    }
}

impl PcHost {
    pub fn new(folder: Option<&Path>) -> Result<Self, String> {
        let storage = match folder {
            None => AnyStorage::Memory(MemoryStorage::default()),
            Some(folder) => AnyStorage::Files(FileStorage::new(folder)?),
        };
        let shelf = Shelf::default();
        Ok(PcHost {
            runtime: StandInRuntime::new(PcClock, shelf.clone(), |task| {
                tokio::task::spawn_local(task);
            }),
            images: StandInImages::new(PcClock, shelf, &PRESENT),
            storage,
            vault: StandInVault::default(),
        })
    }
}

impl Host for PcHost {
    type Runtime = StandInRuntime<PcClock>;
    type Images = StandInImages<PcClock>;
    type Storage = AnyStorage;
    type Vault = StandInVault;
    type Clock = PcClock;

    fn runtime(&self) -> &Self::Runtime {
        &self.runtime
    }

    fn images(&self) -> &Self::Images {
        &self.images
    }

    fn storage(&self) -> &Self::Storage {
        &self.storage
    }

    fn vault(&self) -> &Self::Vault {
        &self.vault
    }

    fn clock(&self) -> &Self::Clock {
        &PcClock
    }

    fn spawn(&self, task: LocalBoxFuture<'static, ()>) {
        tokio::task::spawn_local(task);
    }

    fn random(&self, buffer: &mut [u8]) {
        getrandom::fill(buffer).expect("the operating system always has random numbers");
    }

    fn warn(&self, message: &str) {
        eprintln!("{message}");
    }
}

pub fn random_token() -> String {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).expect("the operating system always has random numbers");
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
