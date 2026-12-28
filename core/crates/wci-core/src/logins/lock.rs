//! A lock that somebody can put on their logins, variables and files. The page finds the key, from a
//! password, a passkey or a cookie, and the engine only gets the key. `docs/logins.md` says what each
//! of them protects against.
//!
//! The list with the logins is locked with this key. It has another key in it, for the files.

use super::{Lock, Refused, Who};
use crate::api::{ApiError, Result};
use crate::container::Container;
use crate::host::{Mount, Runtime, RuntimeError, Vault};
use crate::{Engine, Host, own};
use wci_api::base64;
use wci_api::environments::LABEL;
use wci_api::logins::{GIVEN_FILES, Protect, Protection, Want};
use wci_api::references;
use wci_logins::ask::Reason;
use wci_logins::store::{Secret, Store};

/// Before a list that is locked. Any other begins with a brace.
const MARK: &[u8] = b"locked 1\n";
/// In bytes, for the list and for the files.
const KEY: usize = 32;
const FILES_KEY: usize = 64;

/// A list that nobody has opened yet.
pub(super) struct Closed {
    pub protection: Protection,
    data: Vec<u8>,
}

/// What a list is locked with from now on.
pub(super) struct Key {
    pub protection: Protection,
    key: Vec<u8>,
}

/// What was in the storage.
pub(super) enum Found {
    Open(Store),
    Closed(Closed),
}

pub(super) fn read(data: Vec<u8>) -> Result<Found, String> {
    let Some(rest) = data.strip_prefix(MARK) else {
        let text = String::from_utf8(data).map_err(|error| error.to_string())?;
        return Store::read(&text).map(Found::Open);
    };
    let end = rest.iter().position(|byte| *byte == b'\n').ok_or("it is not complete")?;
    let protection = serde_json::from_slice(&rest[..end]).map_err(|error| error.to_string())?;
    Ok(Found::Closed(Closed { protection, data: rest[end + 1..].to_vec() }))
}

impl<H: Host> Engine<H> {
    /// The list, as it goes to the storage.
    pub(super) async fn locked_list(&self) -> Result<Vec<u8>, String> {
        let text = self.logins.store.borrow().write().into_bytes();
        let copy = |it: &Key| (it.protection.clone(), it.key.clone());
        let key = self.logins.key.borrow().as_ref().map(copy);
        let Some((protection, key)) = key else { return Ok(text) };
        let locked = self.host.vault().lock(&key, text).await?;
        let head = serde_json::to_vec(&protection).expect("everything in here has names");
        Ok([MARK, &head, b"\n", &locked].concat())
    }

    pub(super) fn protection(&self) -> Option<Protection> {
        let closed = self.logins.closed.borrow().as_ref().map(|it| it.protection.clone());
        closed.or_else(|| self.logins.key.borrow().as_ref().map(|it| it.protection.clone()))
    }

    pub(super) fn is_locked(&self) -> bool {
        self.logins.closed.borrow().is_some()
    }

    /// Returns when the logins can be used. If they are locked, the person is asked, once for everybody
    /// who waits.
    pub(crate) async fn unlocked(&self, who: &Who, is_silent: bool) -> Result<(), Refused> {
        if !self.is_locked() {
            return Ok(());
        }
        let Some(by) = self.protection() else { return Ok(()) };
        // The question is not about a project. But it ends together with the command.
        let who = Who { command: who.command, ..Who::default() };
        self.wait_for_answer(&who, &Want::Unlock { by }, is_silent).await.map(drop)
    }

    /// Before a container starts: it can have variables and files of the person.
    pub(crate) async fn unlocked_for(&self, container: &Container<H>) -> Result<()> {
        if self.is_locked() && uses_secrets(container) {
            self.unlocked(&self.who_asks().await, false).await?;
        }
        Ok(())
    }

    /// The same for one that Cauldron starts by itself. Perhaps there is no window yet, and nobody has
    /// to be in a hurry. Somebody who says no does not want it to start.
    pub(crate) async fn unlocked_in_time_for(&self, container: &Container<H>) -> Result<()> {
        while self.is_locked() && uses_secrets(container) {
            match self.unlocked(&Who::default(), false).await {
                Err(refused) if matches!(refused.reason, Reason::Nobody | Reason::Late) => {
                    let has_changed = || (!self.is_locked() || self.can_ask()).then_some(());
                    self.logins.changed.until(has_changed).await;
                }
                other => return Ok(other?),
            }
        }
        Ok(())
    }

    /// `POST logins/unlock`
    pub(super) async fn unlock(&self, key: &str) -> Result<()> {
        let key = read_key(key)?;
        let Some(data) = self.logins.closed.borrow().as_ref().map(|it| it.data.clone()) else {
            // It is open already. A page still wants to know whether this is the key.
            let is_other = self.logins.key.borrow().as_ref().is_some_and(|it| it.key != key);
            return if is_other { Err(wrong_key()) } else { Ok(()) };
        };
        let opened = self.host.vault().unlock(&key, data).await;
        let text = opened.map_err(|_| wrong_key())?;
        let store = String::from_utf8(text).map_err(|error| error.to_string());
        let store = store.and_then(|text| Store::read(&text)).map_err(ApiError::internal)?;
        // Another window can have been faster.
        let Some(Closed { protection, .. }) = self.logins.closed.borrow_mut().take() else {
            return Ok(());
        };
        *self.logins.store.borrow_mut() = store;
        *self.logins.key.borrow_mut() = Some(Key { protection, key });
        self.logins.lock.set(Lock::Open);
        self.logins.changed.notify();
        Ok(())
    }

    /// `PUT logins/protection`
    pub(super) async fn protect(&self, wanted: Protect) -> Result<()> {
        let Protect { protection, key } = wanted;
        let key = match protection {
            Some(protection) => Some(Key { protection, key: read_key(&key)? }),
            None => None,
        };
        self.unlocked(&self.who_asks().await, false).await?;
        let _turn = self.logins.protecting.lock().await;
        // The files first get their key into the list, and lose it at last. So it is never missing.
        if key.is_some() && self.logins.store.borrow().files_key().is_none() {
            let new = base64::encode(&self.random::<FILES_KEY>());
            self.logins.store.borrow_mut().set_files_key(Some(Secret(new)));
        }
        if key.is_none() {
            self.seal_files(None).await?;
            self.logins.store.borrow_mut().set_files_key(None);
        }
        let is_open = key.is_some();
        *self.logins.key.borrow_mut() = key;
        self.logins.lock.set(if is_open { Lock::Open } else { Lock::None });
        // Once for each place: the older version there has the old protection.
        for _ in 0..2 {
            self.logins_changed();
            self.keep_logins().await?;
        }
        if is_open {
            self.open_files().await?;
        }
        Ok(())
    }

    /// `DELETE logins/protection`: nobody has the key any more, so all of it goes.
    pub(super) async fn start_again(&self) -> Result<()> {
        if self.logins.closed.borrow_mut().take().is_none() {
            return Err(ApiError::conflict("The logins are not locked"));
        }
        self.logins.lock.set(Lock::None);
        for _ in 0..2 {
            self.logins_changed();
            self.keep_logins().await?;
        }
        let removed = self.host.runtime().remove_volume(own::FILES).await;
        removed.map_err(|error| ApiError::internal(error.message()))
    }

    /// Gives the machine the key for the files, if they have one.
    pub(crate) async fn open_files(&self) -> Result<()> {
        if self.logins.was_lost && self.logins.store.borrow().files_key().is_none() {
            return self.forget_locked_files().await;
        }
        let key = self.logins.store.borrow().files_key().map(|key| base64::decode(&key.0));
        let Some(key) = key else { return Ok(()) };
        let key = key.ok_or_else(|| ApiError::internal("The key of the files is damaged"))?;
        self.seal_files(Some(&key)).await
    }

    /// The list is gone, and if the files were encrypted, their key was in it.
    async fn forget_locked_files(&self) -> Result<()> {
        let runtime = self.host.runtime();
        match runtime.seal_volume(own::FILES, None).await {
            // They are as they were.
            Ok(()) | Err(RuntimeError::Unsupported(_)) => Ok(()),
            Err(error) => {
                self.host.warn(&format!("The person's files are lost: {}", error.message()));
                let removed = runtime.remove_volume(own::FILES).await;
                removed.map_err(|error| ApiError::internal(error.message()))
            }
        }
    }

    async fn seal_files(&self, key: Option<&[u8]>) -> Result<()> {
        let sealed = self.host.runtime().seal_volume(own::FILES, key).await;
        sealed.map_err(|error| ApiError::internal(error.message()))
    }
}

fn wrong_key() -> ApiError {
    ApiError::forbidden("This is not the right key")
}

fn read_key(key: &str) -> Result<Vec<u8>> {
    let key = base64::decode(key).filter(|key| key.len() == KEY);
    key.ok_or_else(|| ApiError::invalid(format!("A key has {KEY} bytes, in base64")))
}

/// Whether a container can get variables or files of the person.
fn uses_secrets<H: Host>(container: &Container<H>) -> bool {
    let definition = container.definition();
    let config = &definition.config;
    let has_place = |text: &String| !references::names(text).is_empty();
    let is_own = |mount: &Mount| matches!(mount, Mount::Volume { name, .. } if name == own::FILES);
    [LABEL, GIVEN_FILES].iter().any(|label| config.labels.contains_key(*label))
        || config.env.iter().any(|entry| !entry.contains('=') || has_place(entry))
        || config.command().iter().any(has_place)
        || definition.mounts.iter().any(|point| is_own(&point.mount))
}
