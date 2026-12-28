//! The requests and answers of the API that wci offers, as Rust types. The engine and the `cauldron`
//! command share them, so they cannot drift apart. `docs/docker-api.md` lists the requests.
//!
//! - It is a part of Docker's Engine API, with Docker's names in JSON. The types also read what a
//!   real Docker answers: fields that are not here are skipped, and fields that are missing are
//!   empty. The tests compare them with recorded answers.
//! - In requests, everything that is empty counts as not set. Options that wci does not support are
//!   refused by the engine, never ignored. So a client should send what the user has asked for, see
//!   [`HostConfig::others`](containers::HostConfig::others).
//! - [`output`] takes the output of containers apart, and [`Time`], [`ImageName`](image_name) and
//!   [`signals`] read what users type.
//!
//! This crate needs neither the engine nor an operating system.

#![forbid(unsafe_code)]

pub mod access;
pub mod base64;
pub mod build;
pub mod containers;
pub mod environments;
pub mod exec;
pub mod fields;
pub mod files;
pub mod image_name;
pub mod images;
pub mod kept;
pub mod logins;
pub mod machine;
pub mod networks;
pub mod output;
pub mod pattern;
pub mod projects;
pub mod references;
pub mod room;
pub mod runs;
pub mod signals;
pub mod system;
pub mod terminals;
mod time;
pub mod volumes;

pub use time::{Time, in_words};

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The newest version of Docker's API that the engine speaks, and the oldest one.
pub const API_VERSION: &str = "1.53";
pub const OLDEST_API_VERSION: &str = "1.44";

pub type Labels = BTreeMap<String, String>;

/// What all labels of Cauldron itself begin with. They count neither in images nor in what files and
/// programs of a project ask for.
pub const OWN_LABELS: &str = "cauldron.";

/// The label that says which project a container, a network or a volume belongs to, by its name. The
/// engine writes it, and nobody else can, so it is always true.
pub const PROJECT: &str = "cauldron.project";

/// A volume with this label is for all projects, but only to read. It belongs to none of them.
pub const SHARED: &str = "cauldron.shared";

/// Says what could still be read when a volume was made out of a damaged one.
pub const RESCUED: &str = "cauldron.rescued";
/// Which files have lost something, one in each line: `incomplete`, `missing` or `uncertain`, and the path.
/// Before them, a line for each time from which changes are missing: `changes FROM TO FILES`. At most so
/// many new files were made then.
pub const RESCUED_NAMES: &str = "cauldron.rescued.names";

/// Every answer with a status of 400 and more.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorMessage {
    pub message: String,
}

/// The answer to several requests that create something.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Created {
    pub id: String,
}

/// The short form of an ID, as the `docker` command shows it.
pub fn short_id(id: &str) -> &str {
    let digest = id.strip_prefix("sha256:").unwrap_or(id);
    &digest[..digest.len().min(12)]
}
