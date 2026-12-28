//! From the files of a project to its model.

mod canonical;
pub mod cauldron;
mod check;
mod environment;
mod extend;
mod find;
mod include;
mod interpolate;
#[cfg(test)]
mod limits;
mod merge;
mod model;
mod normalize;
mod paths;
mod restart;
mod schema;
mod short;
mod swarm;
mod unique;

pub use environment::seccomp_file;
pub use find::{NAMES, OVERRIDES, Request, add_missing, is_on, load, normalized};
pub use model::{Loaded, Model, Origin, SECRET};
pub use short::ports as short_ports;

use crate::project::fields::{Field, Reader};
use crate::project::{Port, ServiceVolume};
use crate::value::{Node, Span};

/// Reads ports in their short form, for example from a flag.
pub fn ports(text: &str) -> Result<Vec<Port>, String> {
    short::ports(text, Span::NOWHERE)?.iter().map(typed).collect()
}

/// Reads a volume in its short form, for example from a flag.
pub fn volume(text: &str) -> Result<ServiceVolume, String> {
    let mut volume: ServiceVolume =
        typed(&Node::new(short::volume(text, Span::NOWHERE)?, Span::NOWHERE))?;
    volume.target = crate::files::clean(&volume.target);
    Ok(volume)
}

fn typed<T: Field>(node: &Node) -> Result<T, String> {
    let mut reader = Reader::default();
    let value = T::read(node, &mut reader);
    match reader.problems.into_iter().next() {
        Some(problem) => Err(problem.message),
        None => Ok(value),
    }
}
