//! What the engine and the stand-ins need from JavaScript: calls, streams of bytes, and the time.

pub mod bytes;
mod calls;
mod clock;

pub use calls::*;
pub use clock::JsClock;
