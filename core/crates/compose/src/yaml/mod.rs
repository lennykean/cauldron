//! YAML, read and written like the library that Docker Compose uses.

mod read;
mod scalar;
mod write;

pub use read::{Document, SYNTAX, read, read_until};
pub use scalar::integer;
pub use write::write;
