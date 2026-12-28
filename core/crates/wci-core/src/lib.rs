//! wci's engine. It keeps track of containers, images, networks and volumes, and answers a subset of
//! Docker's API. `docs/docker-api.md` describes the subset.
//!
//! The engine does no input or output of its own. Whoever starts it passes in a [`host::Host`],
//! which knows how to run programs, download images, store bytes and tell the time. The engine
//! decides everything else: names, states, logs, events, restarts and health checks.
//!
//! ```text
//! editor, panel          cauldron command
//!    |  messages            |  HTTP            connection.rs, message.rs, http.rs
//! Engine::request           |                  router.rs, for whoever asks: asker.rs, project.rs
//!    |                                    \        what a project can use: limits.rs
//!    |                  extensions             extension.rs: Compose, for example
//! containers, exec, images, ...                lifecycle.rs, exec.rs, images.rs, networks.rs, ...
//!    |
//! host traits                                  host/
//! ```
//!
//! Everything runs on one thread. State is in `RefCell`s, and no borrow is ever held across an
//! `await`. Each change is made in one go, in this order: change the state, save it, tell everybody.

#![forbid(unsafe_code)]

mod access;
mod api;
mod archive;
mod asker;
mod attach;
mod belongings;
mod build;
mod change;
mod commit;
pub mod compression;
mod config;
mod connection;
mod container;
mod describe;
mod engine;
mod events;
mod exec;
mod extension;
mod files;
mod health;
mod history;
pub mod host;
mod http;
mod image_archive;
mod image_file;
mod image_names;
mod images;
mod journal;
mod keep;
mod kept;
mod life;
mod lifecycle;
mod limits;
mod log;
mod login;
mod logins;
mod look;
mod machine;
mod merge;
mod message;
mod mounts;
mod names;
mod networks;
mod options;
mod others;
mod own;
mod ports;
mod progress;
mod project;
mod prune;
mod pulls;
mod push;
mod query;
mod repairs;
mod returns;
mod router;
mod running;
mod search;
mod security;
mod sharing;
mod socket;
mod stats;
mod suspend;
pub mod tar;
mod terminals;
mod update;
mod users;
mod volumes;
mod watch;

pub use api::{ApiError, Body, Input, Request, RequestBody, Response};
pub use asker::Asker;
pub use belongings::{VolumeEntryMeta, build_project_changes, folder_copy_mark};
pub use connection::Connection;
pub use engine::{Engine, Settings};
pub use extension::Extension;
pub use host::Host;
pub use http::Access;
pub use keep::Keep;
pub use logins::{Credentials, Secret};
pub use message::{Message, ProtocolError};
pub use project::Project;
pub use returns::{Returns, Trial};
pub use suspend::{
    ENGINE_CHECKPOINT_FORMAT_VERSION, KeptEditorBackups, KeptEditorCopy, KeptEditorView,
    OpenOutcome, StartMode,
};
pub use users::home;
pub use volumes::{NewName, RemovalClaim};
pub use watch::Watch;
pub use wci_api::{API_VERSION, Time};
