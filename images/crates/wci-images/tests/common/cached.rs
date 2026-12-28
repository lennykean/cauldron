//! A page cache in front of the simulated disk. The test's thread is also the disk's thread, so it
//! decides how far the disk gets.

use super::disk::{Disk, DiskStore};
use std::collections::BTreeMap;
use std::sync::Mutex;
use wci_disk::threads::{SharedCache, SharedStore, add_store, new_cache};
use wci_disk::{Kind, Limits, PAGE};
use wci_images::{Access, Result, Storage};
use wci_testing::random::Random;

/// A way to use a disk.
pub trait Setup: Storage<Store: Send + Sync> {
    /// Whether changes can still be missing on the disk after an operation has finished.
    const IS_LATE: bool;
    fn new(disk: &Disk) -> Self;
    /// Lets the disk get a bit further, if it is late.
    fn advance(&self, random: &mut Random);
}

impl Setup for Disk {
    const IS_LATE: bool = false;

    fn new(disk: &Disk) -> Self {
        disk.clone()
    }

    fn advance(&self, _: &mut Random) {}
}

pub struct CachedDisk {
    disk: Disk,
    cache: SharedCache<DiskStore>,
    /// The stores that were opened first, by their names without the ending.
    partners: Mutex<BTreeMap<String, u32>>,
}

impl Setup for CachedDisk {
    const IS_LATE: bool = true;

    /// So small that pages have to make room for others all the time.
    fn new(disk: &Disk) -> Self {
        let cache = new_cache(Limits { size: 12 * PAGE, unwritten: 8 * PAGE });
        CachedDisk { disk: disk.clone(), cache, partners: Mutex::default() }
    }

    fn advance(&self, random: &mut Random) {
        for _ in 0..random.below(4) {
            self.cache.work();
        }
    }
}

impl Storage for CachedDisk {
    type Store = SharedStore<DiskStore>;

    async fn open(&self, name: &str, access: Access) -> Result<Self::Store> {
        let store = self.disk.open(name, access).await?;
        let (stem, kind) = match name.rsplit_once('.') {
            Some((stem, "data" | "tar")) => (stem, Kind::Cached { ahead: 2 }),
            Some((stem, _)) => (stem, Kind::Direct),
            None => (name, Kind::Direct),
        };
        let mut partners = self.partners.lock().unwrap();
        let store = add_store(&self.cache, kind, store, partners.get(stem).copied())?;
        partners.entry(stem.into()).or_insert(store.number());
        Ok(store)
    }
}
