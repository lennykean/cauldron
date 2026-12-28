//! What the engine needs from the place where it runs. Other tracks implement these traits.
//!
//! | Trait | What it does | Who provides it |
//! |---|---|---|
//! | [`Runtime`] and [`Process`] | Runs containers and keeps their files | Kernel, with the files from Images |
//! | [`ImageStore`] | Downloads and keeps images | Images |
//! | [`Storage`] and [`Store`] | Keeps bytes | The extension or the web page |
//! | [`Vault`] | Encrypts logins, and uses them outside of containers | The extension or the web page |
//! | [`Clock`] | Time | The extension or the web page |
//! | [`Host`] | Puts all of them together | Whoever starts the engine |
//!
//! The engine runs on one thread, so nothing here has to be `Send`. It calls `async` functions
//! while others are still waiting, so an implementation must not hold a `RefCell` borrow across an
//! `await`.

mod images;
mod runtime;
mod storage;
mod vault;

pub use images::*;
pub use runtime::*;
pub use storage::*;
pub use vault::*;

use crate::Time;
use futures::future::LocalBoxFuture;
use futures::stream::LocalBoxStream;
use std::time::Duration;

/// Data that arrives piece by piece, such as an archive. An error means that it broke off. Dropping
/// the stream tells the other side that nobody wants the rest.
pub type Bytes = LocalBoxStream<'static, Result<Vec<u8>, String>>;

/// Everything that the engine does not own.
pub trait Host: 'static {
    type Runtime: Runtime;
    type Images: ImageStore;
    type Storage: Storage;
    type Vault: Vault;
    type Clock: Clock;

    fn runtime(&self) -> &Self::Runtime;
    fn images(&self) -> &Self::Images;
    fn storage(&self) -> &Self::Storage;
    fn vault(&self) -> &Self::Vault;
    fn clock(&self) -> &Self::Clock;

    /// Runs a task on the engine's thread, next to everything else.
    fn spawn(&self, task: LocalBoxFuture<'static, ()>);

    /// Fills the buffer with random bytes. The engine makes its IDs from them.
    fn random(&self, buffer: &mut [u8]);

    /// Something went wrong that belongs to no request, so no client can be told.
    fn warn(&self, message: &str);
}

#[allow(async_fn_in_trait)]
pub trait Clock {
    /// The time of day. It may jump when the user changes the PC's clock.
    fn now(&self) -> Time;

    /// Returns after this much time. Dropping the future cancels it.
    async fn sleep(&self, time: Duration);
}
