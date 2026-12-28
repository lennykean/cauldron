//! Compose projects: reads their files, and runs them on a Docker.

#![forbid(unsafe_code)]

pub mod accounts;
pub mod api;
pub mod config;
pub mod docker;
pub mod env_file;
pub mod files;
mod go;
pub mod json;
pub mod load;
pub mod out;
pub mod path;
mod problem;
pub mod project;
mod room;
pub mod run;
mod template;
pub mod value;
pub mod yaml;

pub use problem::{Problem, Problems, Result, Severity};
