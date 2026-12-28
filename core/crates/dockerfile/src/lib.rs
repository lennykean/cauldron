//! Reads Dockerfiles, and plans what has to happen to build them. This crate runs nothing: the
//! engine in `wci-core` carries out the steps of a [`Plan`](plan::Plan).
//!
//! It does what BuildKit does, down to the text of its errors and warnings, because people know
//! those. The comments name BuildKit where that explains something that looks odd.
//!
//! 1. [`Dockerfile::parse`] reads the text: [`parser`] splits it into statements, and
//!    [`instruction`] gives them a meaning. Variables keep their names.
//! 2. [`Planner`] finds out which images the build needs, and asks for their configs.
//! 3. [`Planner::finish`] fills in the variables, and returns the steps and the image's config.
#![forbid(unsafe_code)]

mod change;
mod error;
mod expose;
pub mod go;
pub mod image;
pub mod instruction;
pub mod lint;
pub mod mode;
pub mod mount;
pub mod parser;
pub mod pattern;
pub mod plan;
pub mod planner;
pub mod platform;
pub mod shell;
mod stage;

pub use change::change;
pub use error::{Error, Lines, Result};
pub use instruction::Dockerfile;
pub use planner::Planner;
