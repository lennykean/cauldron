//! Dev environments: makes containers that people work in, and finds them again by their labels.
//! See `docs/docker-api.md#environments` for the labels and requests.

#![forbid(unsafe_code)]

mod api;
mod asking;
mod cache;
mod change;
mod changes;
mod commands;
mod create;
mod features;
mod first;
mod git;
mod helper;
mod left;
mod list;
mod login;
mod names;
mod needs;
mod owner;
mod owners;
mod programs;
mod records;
mod rename;
mod replaced;
mod rows;
mod services;
mod states;
mod steps;
mod templates;
mod words;
mod work;

pub use api::Environments;
