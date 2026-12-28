//! Where the logins are on the disk: two stores that take turns. If Chrome is killed while it writes
//! to one of them, the other one still has everything from before.

use crate::host::{Access, Storage, StorageError, Store};

/// Going back in time leaves these alone, see `docs/saving.md`: what somebody has taken back must not
/// come back with an old state of the containers.
const STORES: [&str; 2] = ["logins-0", "logins-1"];

/// Each store begins with this, the number of the version, and the length of what follows.
const MARK: &[u8; 8] = b"wcilogin";
const HEAD: usize = 24;
/// The whole list with all secrets is far below this.
const LONGEST: u64 = 256 << 20;

pub(super) struct Slots<S> {
    stores: [S; 2],
    /// Which one has the newest version.
    current: usize,
    number: u64,
}

impl<S: Store> Slots<S> {
    /// Also returns what is in them, the newest first.
    pub async fn open<A: Storage<Store = S>>(
        storage: &A,
    ) -> Result<(Self, Vec<Vec<u8>>), StorageError> {
        let stores = [
            storage.open(STORES[0], Access::Write).await?,
            storage.open(STORES[1], Access::Write).await?,
        ];
        let mut found = Vec::new();
        for (at, store) in stores.iter().enumerate() {
            found.extend(read(store)?.map(|(number, data)| (number, at, data)));
        }
        found.sort_by_key(|(number, ..)| std::cmp::Reverse(*number));
        let (number, current) = found.first().map_or((0, 1), |(number, at, _)| (*number, *at));
        let slots = Slots { stores, current, number };
        Ok((slots, found.into_iter().map(|(.., data)| data).collect()))
    }

    /// Returns when it is safe, even if the PC loses power.
    pub fn write(&mut self, data: &[u8]) -> Result<(), StorageError> {
        let (next, number) = (1 - self.current, self.number + 1);
        let store = &self.stores[next];
        store.resize((HEAD + data.len()) as u64)?;
        store.write(HEAD as u64, data)?;
        store.flush()?;
        // Only now, this one is the newest.
        let mut head = MARK.to_vec();
        head.extend(number.to_le_bytes());
        head.extend((data.len() as u64).to_le_bytes());
        store.write(0, &head)?;
        store.flush()?;
        (self.current, self.number) = (next, number);
        Ok(())
    }
}

fn read(store: &impl Store) -> Result<Option<(u64, Vec<u8>)>, StorageError> {
    let mut head = [0; HEAD];
    if store.read(0, &mut head)? < HEAD || !head.starts_with(MARK) {
        return Ok(None);
    }
    let number = |at: usize| u64::from_le_bytes(head[at..at + 8].try_into().expect("eight bytes"));
    let length = number(16).min(LONGEST);
    let mut data = vec![0; length as usize];
    let length = store.read(HEAD as u64, &mut data)?;
    data.truncate(length);
    Ok(Some((number(8), data)))
}
