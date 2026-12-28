//! How Go reads and writes numbers, dates, durations and sizes. Docker Compose's normal form, and
//! with it the hashes that it compares, depend on this down to the last digit.

mod date;
pub mod duration;
pub mod float;
pub mod size;

pub use date::Date;
