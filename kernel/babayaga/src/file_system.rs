//! The interface between the kernel and a file system, as described in
//! docs/file-systems.md.
//!
//! It is a crate of its own, in images/crates/file-system, because the file
//! systems for images, containers and volumes are built and tested without the
//! kernel. The kernel's buffers for it are in program.rs.

pub use wci_file_system::{
    Attributes, CAPABILITY, Changes, Entry, Event, FileSystem, Input, Kind, New, Node, Origin, Output, Owner,
    Place, Position, Region, Rule, Time, Usage, Watch, What, device_number, device_parts,
};

/// Gets the events that [`FileSystem::watch`] asked for, from all file systems.
/// `Event::watch` is the number that the caller of `watch` chose, so it has to be
/// unique in the whole kernel. This runs while the file system is locked: it must
/// not call the file system, and it should be quick.
pub use crate::inotify::report;
