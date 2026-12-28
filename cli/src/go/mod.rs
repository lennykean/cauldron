//! What Docker's client gets from Go: templates, tables, and how values look as text. People see
//! these in the output of nearly every command, so they have to be the same here.

pub mod print;
pub mod schema;
pub mod table;
pub mod template;
pub mod time;
pub mod units;
pub mod value;
