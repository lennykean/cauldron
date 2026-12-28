//! `/dev/pts`: the terminals of a container, as files. Each container has its own,
//! which is its list of terminals.

use crate::container::Container;
use crate::file_system::*;
use crate::terminal::{self, Terminals};
use crate::{Error, Result, abi::*};
use core::fmt::Write;

const ROOT: Node = 1;
/// Opening it creates a terminal.
const PTMX: Node = 2;
/// Terminal 0 has this number, and so on.
const FIRST: Node = 3;

/// The name of a terminal: its number.
pub struct Name {
    text: [u8; 10],
    len: usize,
}

impl Name {
    pub fn new(number: u32) -> Self {
        let mut name = Self { text: [0; 10], len: 0 };
        let _ = write!(name, "{number}");
        name
    }

    pub fn bytes(&self) -> &[u8] {
        &self.text[..self.len]
    }
}

impl Write for Name {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        self.text[self.len..self.len + text.len()].copy_from_slice(text.as_bytes());
        self.len += text.len();
        Ok(())
    }
}

/// The file of a terminal.
pub fn node_of(number: u32) -> Node {
    FIRST + number as Node
}

/// Where that file is.
pub fn path(number: u32, buffer: &mut [u8; 32]) -> &[u8] {
    const DIRECTORY: &[u8] = b"/dev/pts/";
    let name = Name::new(number);
    let end = DIRECTORY.len() + name.bytes().len();
    buffer[..DIRECTORY.len()].copy_from_slice(DIRECTORY);
    buffer[DIRECTORY.len()..end].copy_from_slice(name.bytes());
    &buffer[..end]
}

fn number_of(node: Node) -> Result<u32> {
    node.checked_sub(FIRST).map(|number| number as u32).ok_or(Error(ESTALE))
}

fn parse(name: &[u8]) -> Option<u32> {
    let has_extra_zero = name.len() > 1 && name[0] == b'0';
    if name.is_empty() || name.len() > 7 || has_extra_zero || !name.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some(name.iter().fold(0, |number, digit| number * 10 + (digit - b'0') as u32))
}

/// The directory, and `ptmx`.
fn fixed(container: &Container, kind: Kind) -> Attributes {
    let created = container.created.get();
    let is_directory = kind == Kind::Directory;
    Attributes {
        kind,
        permissions: if is_directory { 0o755 } else { 0o666 },
        owner: 0,
        group: 0,
        links: if is_directory { 2 } else { 1 },
        size: 0,
        blocks: 0,
        device: if is_directory { 0 } else { terminal::PTMX },
        read: created,
        modified: created,
        changed: created,
        created: 0,
    }
}

impl FileSystem for Terminals {
    fn root(&self) -> Node {
        ROOT
    }

    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        if directory != ROOT {
            return Err(Error(ENOTDIR));
        }
        match name {
            b"." | b".." => return Ok((ROOT, Kind::Directory)),
            b"ptmx" => return Ok((PTMX, Kind::CharDevice)),
            _ => {}
        }
        let number = parse(name).ok_or(Error(ENOENT))?;
        if !self.with(number, |terminal| Ok(terminal.has_name()))? {
            return Err(Error(ENOENT));
        }
        Ok((node_of(number), Kind::CharDevice))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        match node {
            ROOT => Ok(fixed(self.container(), Kind::Directory)),
            PTMX => Ok(fixed(self.container(), Kind::CharDevice)),
            _ => self.with(number_of(node)?, |terminal| Ok(terminal.attributes())),
        }
    }

    fn set_attributes(&self, node: Node, changes: &Changes) -> Result<()> {
        if node < FIRST {
            return Err(Error(EPERM));
        }
        self.with(number_of(node)?, |terminal| {
            terminal.set_attributes(|attributes| {
                attributes.permissions = changes.permissions.unwrap_or(attributes.permissions);
                attributes.owner = changes.owner.unwrap_or(attributes.owner);
                attributes.group = changes.group.unwrap_or(attributes.group);
                attributes.read = changes.read.unwrap_or(attributes.read);
                attributes.modified = changes.modified.unwrap_or(attributes.modified);
                attributes.changed = changes.changed.unwrap_or(attributes.changed);
            });
            Ok(())
        })
    }

    fn read(&self, _node: Node, _position: u64, _to: &mut dyn Output) -> Result<()> {
        // Reading a device never gets here.
        Err(Error(EINVAL))
    }

    /// Sorted by the bytes of the names, so 10 comes before 2, and `ptmx` is last.
    fn list(&self, directory: Node, after: &[u8], each: &mut dyn FnMut(Entry) -> bool) -> Result<()> {
        if directory != ROOT {
            return Err(Error(ENOTDIR));
        }
        // There are only a few terminals, so looking at all of them for each entry is
        // fine.
        let next_after = |after: &[u8]| {
            let mut next: Option<Name> = None;
            self.for_each(|number| {
                let name = Name::new(number);
                if name.bytes() > after && next.as_ref().is_none_or(|next| name.bytes() < next.bytes()) {
                    next = Some(name);
                }
            });
            next
        };
        let mut next = next_after(after);
        while let Some(name) = next {
            let node = node_of(parse(name.bytes()).unwrap_or(0));
            if !each(Entry { name: name.bytes(), node, kind: Kind::CharDevice }) {
                return Ok(());
            }
            next = next_after(name.bytes());
        }
        if after < &b"ptmx"[..] {
            each(Entry { name: b"ptmx", node: PTMX, kind: Kind::CharDevice });
        }
        Ok(())
    }

    fn read_link(&self, _node: Node, _to: &mut [u8]) -> Result<usize> {
        Err(Error(EINVAL))
    }

    /// A terminal exists for as long as an open file leads to it. That is counted
    /// there, and not here.
    fn release(&self, _node: Node) {}

    fn retain(&self, _node: Node) {}

    fn create(&self, _directory: Node, _name: &[u8], _new: New, _owner: Owner, _now: Time) -> Result<Node> {
        Err(Error(EACCES))
    }

    fn remove(&self, _directory: Node, _name: &[u8], _is_directory: bool, _now: Time) -> Result<()> {
        Err(Error(EPERM))
    }
}
