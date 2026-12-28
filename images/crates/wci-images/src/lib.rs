//! What a Docker image consists of, turned into files.
//!
//! 1. An [`Unpacker`] takes a layer apart while it arrives. What comes out is the layer's tar
//!    archive, and an index of the files in it.
//! 2. A [`Merger`] combines the indexes of an image's layers into the index of the image.
//! 3. [`open`] returns an [`ImageFs`], which looks up, lists and reads the files.
//! 4. [`open_container`] and [`open_volume`] return files that can change.
//!
//! The library does no input or output of its own. In the finished product, `machine/src/images`
//! does the first two steps, and the kernel the others. The host for tests passes in a [`Storage`].

#![forbid(unsafe_code)]

mod decompress;
mod digest;
mod error;
mod image;
mod layer;
mod storage;
mod tree_builder;

pub use decompress::Compression;
pub use digest::{Digest, Hasher};
pub use error::{Error, Result};
pub use image::{StoredFiles, archive_name, index_name, open, open_container, open_volume};
pub use layer::{Merger, Unpacked, Unpacker};
pub use storage::{Access, Memory, Storage};
pub use wci_files::{ImageFs, Store};
