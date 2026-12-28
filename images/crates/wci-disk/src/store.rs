//! A store as a file system sees it.

use crate::{Cache, Kind, System};
use core::ops::Deref;
use core::ptr::copy_nonoverlapping;
use wci_file_system::Result;
use wci_files::Store;

/// One store in a cache. When this goes away, the cache forgets the store, with everything that was
/// not written yet, and the system closes its file. Only the disk's thread can create one, or be the
/// last to use it.
///
/// `C` is some kind of reference to the cache.
pub struct CachedStore<C: Deref<Target: CloseStore>> {
    cache: C,
    number: u32,
    kind: Kind,
}

/// What a store needs from its cache in the end.
pub trait CloseStore {
    fn close_store(&self, number: u32);
}

impl<S: System> CloseStore for Cache<S> {
    fn close_store(&self, number: u32) {
        self.remove_store(number);
        self.system().close(number);
    }
}

impl<C: Deref<Target: CloseStore>> Drop for CachedStore<C> {
    fn drop(&mut self) {
        self.cache.close_store(self.number);
    }
}

impl<S: System, C: Deref<Target = Cache<S>>> CachedStore<C> {
    /// Puts a store into the cache. The number comes from [`Cache::free_number`], and the system has
    /// its file of this size open under that number. If the store's writes depend on those of another
    /// one, that is its partner.
    pub fn new(cache: C, number: u32, kind: Kind, size: u64, partner: Option<u32>) -> Self {
        cache.add_store(number, kind, size, partner);
        CachedStore { cache, number, kind }
    }

    pub fn number(&self) -> u32 {
        self.number
    }
}

impl<S: System, C: Deref<Target = Cache<S>>> Store for CachedStore<C> {
    fn read(&self, position: u64, to: &mut [u8]) -> Result<usize> {
        match self.kind {
            Kind::Nowhere => return Ok(0),
            Kind::Direct => return self.cache.read_directly(self.number, position, to),
            _ => {}
        }
        let mut next = to.as_mut_ptr();
        self.cache.read(self.number, position, to.len(), |from, len| {
            // The cache never passes more than it was asked for.
            unsafe {
                copy_nonoverlapping(from, next, len);
                next = next.add(len);
            }
            Ok(())
        })
    }

    fn write(&self, position: u64, from: &[u8]) -> Result<()> {
        match self.kind {
            Kind::Nowhere => return Ok(()),
            Kind::Direct => return self.cache.write_directly(self.number, position, from),
            _ => {}
        }
        let mut next = from.as_ptr();
        self.cache.write(self.number, position, from.len(), |to, len| {
            unsafe {
                copy_nonoverlapping(next, to, len);
                next = next.add(len);
            }
            Ok(())
        })
    }

    fn size(&self) -> Result<u64> {
        self.cache.size(self.number)
    }

    /// Only `shrink` makes a store smaller.
    fn resize(&self, size: u64) -> Result<()> {
        self.cache.grow(self.number, size)
    }

    fn flush(&self) -> Result<()> {
        if self.kind.has_file() { self.cache.flush(self.number) } else { Ok(()) }
    }

    fn read_elsewhere(&self, position: u64, mut to: u32, len: usize) -> Result<usize> {
        self.cache.read(self.number, position, len, |from, len| {
            unsafe { self.cache.system().copy_out(to, from, len)? };
            to += len as u32;
            Ok(())
        })
    }

    fn write_elsewhere(&self, position: u64, mut from: u32, len: usize) -> Result<()> {
        self.cache.write(self.number, position, len, |to, len| {
            unsafe { self.cache.system().copy_in(to, from, len)? };
            from += len as u32;
            Ok(())
        })
    }

    fn prepare(&self) -> Result<()> {
        if self.kind.has_file() { self.cache.prepare() } else { Ok(()) }
    }

    fn hand_over(&self) -> Result<()> {
        if self.kind.has_file() { self.cache.hand_over(self.number) } else { Ok(()) }
    }

    fn fence(&self) -> Result<bool> {
        if self.kind.has_file() {
            self.cache.fence(self.number)?;
        }
        Ok(!self.kind.has_file())
    }

    fn shrink(&self, size: u64) {
        // If it does not work, the browser gets the room back later.
        let _ = self.cache.shrink(self.number, size);
    }

    fn discard(&self, position: u64, len: u64) {
        // If it does not work, some memory stays in use for longer.
        let _ = self.cache.discard(self.number, position, len);
    }
}
