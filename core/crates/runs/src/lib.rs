//! Containers that somebody just wants to run, without a project. This pulls the image, asks for what
//! is missing, and starts the container, whoever looks at it meanwhile. `docs/docker-api.md` has the
//! requests.
//!
//! Nothing here knows a single image. What one needs comes from its own configuration, and from what
//! it writes when it ends.

#![forbid(unsafe_code)]

mod api;
mod endings;
mod job;
mod variables;

pub use api::Runs;
