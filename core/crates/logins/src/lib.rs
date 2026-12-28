//! Logins, keys and variables that belong to a person, and the rules for which project may use them.
//! `docs/logins.md` describes the rules.
//!
//! This crate only decides. It knows neither containers nor a network, and does not wait for anything.
//! `wci-core` asks it, and does what it says.

#![forbid(unsafe_code)]

pub mod agent;
pub mod ask;
pub mod asker;
pub mod credential;
pub mod env;
pub mod place;
pub mod programs;
pub mod store;
pub mod words;
