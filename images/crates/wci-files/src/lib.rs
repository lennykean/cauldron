//! The files of images, containers and volumes.
//!
//! - [`ImageFs`] shows the files of an image. They never change.
//! - [`StoredFiles`] can change. With an image below, it is the root of a container. Without one, it
//!   is a volume.
//! - [`VolumeClient`](volume::VolumeClient) is how a container sees a volume that a worker owns.
//!
//! All of them implement [`FileSystem`](wci_file_system::FileSystem), so the kernel does not need to
//! know which is which. The host passes in [`Store`]s, which hold the data.

#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;
#[cfg(feature = "std")]
extern crate std;

mod budget;
pub mod extended;
mod extents;
mod fill;
mod image;
mod journal;
mod lock;
mod space;
mod store;
mod stored;
mod table;
pub mod tree;
mod update;
mod verify;
pub mod volume;
mod walk;
mod watch;

pub use budget::Budget;
pub use fill::fill;
pub use image::ImageFs;
pub use journal::{OpenError, Stores};
pub use lock::Lock;
pub use store::Store;
pub use stored::{
    Change, Difference, Gap, IsUsual, Limits, Loss, Options, Rescued, State, StoredFiles, Summary,
};
pub use tree::{Damaged, ROOT, Tree};
pub use watch::{EntryChange, Listener, Watches};
pub use wci_file_system as file_system;
