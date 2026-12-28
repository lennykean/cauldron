//! Random operations, which are always the same for the same number.

use crate::model::{Content, State};
use std::collections::BTreeMap;
use wci_files::file_system::*;

/// A simple random number generator.
#[derive(Clone)]
pub struct Random(u64);

impl Random {
    pub fn new(seed: u64) -> Self {
        Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 >> 11
    }

    pub fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }

    pub fn pick<'a, T>(&mut self, from: &'a [T]) -> &'a T {
        &from[self.below(from.len() as u64) as usize]
    }
}

#[derive(Clone, Debug)]
pub enum Operation {
    Create { directory: Node, name: Vec<u8>, what: u8, owner: Owner },
    CreateNameless { directory: Node, can_get_name: bool },
    Link { node: Node, directory: Node, name: Vec<u8> },
    Remove { directory: Node, name: Vec<u8>, is_directory: bool },
    Rename { from: (Node, Vec<u8>), to: (Node, Vec<u8>) },
    RenameNew { from: (Node, Vec<u8>), to: (Node, Vec<u8>) },
    Exchange { from: (Node, Vec<u8>), to: (Node, Vec<u8>) },
    Write { node: Node, position: Position, data: Vec<u8> },
    Replace { node: Node, data: Vec<u8> },
    Allocate { node: Node, end: u64, grows: bool },
    Punch { node: Node, start: u64, end: u64 },
    SetAttributes { node: Node, changes: Changes },
    SetExtended { node: Node, name: Vec<u8>, value: Option<Vec<u8>>, rule: Rule },
    Read { node: Node, position: u64, len: usize },
    Lookup { directory: Node, name: Vec<u8> },
    Release { node: Node },
    Retain { node: Node },
}

/// What there is to choose from.
struct Choice<'a> {
    state: &'a State,
    directories: Vec<Node>,
    files: Vec<Node>,
    all: Vec<Node>,
}

impl<'a> Choice<'a> {
    fn new(state: &'a State) -> Self {
        let of_kind = |wanted: &dyn Fn(&Content) -> bool| -> Vec<Node> {
            let files = state.files.iter().filter(|(_, file)| wanted(&file.content));
            files.map(|(node, _)| *node).collect()
        };
        Choice {
            state,
            directories: of_kind(&|content| matches!(content, Content::Entries { .. })),
            files: of_kind(&|content| matches!(content, Content::Data(_))),
            all: of_kind(&|_| true),
        }
    }

    /// Few names, so that they often exist already.
    fn name(&self, random: &mut Random) -> Vec<u8> {
        let names = ["a", "b", "c", "d", "e", "file", "dir", "long name with spaces"];
        random.pick(&names).as_bytes().to_vec()
    }

    /// Some directories are used more than others.
    fn directory(&self, random: &mut Random) -> Node {
        match random.below(4) {
            0 => self.directories[0],
            _ => *random.pick(&self.directories),
        }
    }

    fn entries(&self, directory: Node) -> &'a BTreeMap<Vec<u8>, Node> {
        let Content::Entries { entries, .. } = &self.state.files[&directory].content else {
            panic!("{directory} is not a directory")
        };
        entries
    }

    /// A name that exists, if there is one in the directory.
    fn existing(&self, random: &mut Random) -> (Node, Vec<u8>) {
        let directory = self.directory(random);
        let names: Vec<_> = self.entries(directory).keys().cloned().collect();
        let name = if names.is_empty() { self.name(random) } else { random.pick(&names).clone() };
        (directory, name)
    }

    fn file(&self, random: &mut Random) -> Node {
        *random.pick(if self.files.is_empty() { &self.all } else { &self.files })
    }
}

/// Near the places where blocks begin, and sometimes far away.
fn position(random: &mut Random) -> u64 {
    match random.below(6) {
        0 => 0,
        1 => random.below(30_000),
        2 => random.below(8) * 4096,
        3 => (random.below(8) * 4096 + 4096).saturating_sub(random.below(10)),
        _ => random.below(9_000),
    }
}

fn bytes(random: &mut Random, len: u64) -> Vec<u8> {
    let fill = random.next();
    (0..len).map(|index| (fill.rotate_left(index as u32 % 61) as u8) | 1).collect()
}

/// Chooses something that has a good chance to work, but not always.
pub fn operation(state: &State, random: &mut Random, now: Time) -> Operation {
    if random.below(5) > 0 {
        return simple_operation(state, random, now);
    }
    let choice = Choice::new(state);
    match random.below(12) {
        0 if state.has_nameless => Operation::CreateNameless {
            directory: choice.directory(random),
            can_get_name: random.below(3) > 0,
        },
        0..2 => {
            let to = match random.below(4) {
                0 => choice.existing(random),
                _ => (choice.directory(random), choice.name(random)),
            };
            Operation::RenameNew { from: choice.existing(random), to }
        }
        2..4 => Operation::Exchange { from: choice.existing(random), to: choice.existing(random) },
        4 => Operation::Allocate {
            node: choice.file(random),
            end: position(random) + 1,
            grows: random.below(3) > 0,
        },
        5..7 => {
            let ends = [position(random), position(random), position(random)];
            let (start, end) = (*ends.iter().min().unwrap(), *ends.iter().max().unwrap());
            Operation::Punch { node: choice.file(random), start, end }
        }
        7..9 => {
            let most = *random.pick(&[1, 300, 9_000, 40_000]);
            let len = random.below(most);
            Operation::Replace { node: choice.file(random), data: bytes(random, len) }
        }
        _ => {
            let names: [&[u8]; 4] = [CAPABILITY, b"user.a", b"user.b", b"trusted.overlay"];
            let len = if random.below(10) == 0 { 5_000 } else { 20 };
            let len = random.below(len);
            Operation::SetExtended {
                node: *random.pick(&choice.all),
                name: random.pick(&names).to_vec(),
                value: (random.below(4) > 0).then(|| bytes(random, len)),
                rule: *random.pick(&[Rule::Always, Rule::Always, Rule::IfNew, Rule::IfThere]),
            }
        }
    }
}

/// The same, but only what every file system can do.
pub fn simple_operation(state: &State, random: &mut Random, now: Time) -> Operation {
    let choice = Choice::new(state);
    match random.below(100) {
        0..18 => Operation::Create {
            directory: choice.directory(random),
            name: choice.name(random),
            what: random.below(16) as u8,
            owner: Owner {
                permissions: random.below(0o10000) as u32,
                owner: random.below(3) as u32,
                group: random.below(3) as u32,
            },
        },
        18..23 => Operation::Link {
            node: *random.pick(&choice.all),
            directory: choice.directory(random),
            name: choice.name(random),
        },
        23..35 => {
            let (directory, name) = choice.existing(random);
            let node = choice.entries(directory).get(&name);
            let is_directory = node.is_some_and(|node| choice.directories.contains(node));
            let is_directory = is_directory ^ (random.below(9) == 0);
            Operation::Remove { directory, name, is_directory }
        }
        35..47 => {
            let from = choice.existing(random);
            let to = match random.below(3) {
                0 => choice.existing(random),
                _ => (choice.directory(random), choice.name(random)),
            };
            Operation::Rename { from, to }
        }
        47..70 => {
            let len = match random.below(5) {
                0 => random.below(20_000),
                1 => 4096 * random.below(4),
                _ => random.below(300),
            };
            let position = match random.below(3) {
                0 => Position::End,
                _ => Position::At(position(random)),
            };
            Operation::Write { node: choice.file(random), position, data: bytes(random, len) }
        }
        70..78 => Operation::SetAttributes {
            node: choice.file(random),
            changes: Changes {
                size: Some(position(random)),
                modified: Some(now),
                changed: Some(now),
                ..Changes::default()
            },
        },
        78..84 => {
            let time = |random: &mut Random| (random.below(2) == 0).then_some(now);
            Operation::SetAttributes {
                node: *random.pick(&choice.all),
                changes: Changes {
                    permissions: Some(random.below(0o10000) as u32),
                    owner: Some(random.below(5) as u32),
                    group: None,
                    size: None,
                    read: time(random),
                    modified: time(random),
                    changed: Some(now),
                },
            }
        }
        84..90 => Operation::Read {
            node: choice.file(random),
            position: position(random),
            len: random.below(20_000) as usize,
        },
        90..95 => {
            let (directory, name) = choice.existing(random);
            let name = match random.below(6) {
                0 => b"..".to_vec(),
                1 => b".".to_vec(),
                _ => name,
            };
            Operation::Lookup { directory, name }
        }
        _ => {
            let used: Vec<Node> = state.uses.keys().copied().collect();
            match used.is_empty() {
                true => Operation::Lookup { directory: 1, name: choice.name(random) },
                false if random.below(4) == 0 => Operation::Retain { node: *random.pick(&used) },
                false => Operation::Release { node: *random.pick(&used) },
            }
        }
    }
}

/// Carries out an operation, and describes what the caller sees.
pub fn perform(fs: &dyn FileSystem, operation: &Operation, now: Time) -> String {
    let what = |what: u8| match what {
        0..5 => New::Directory,
        5 => New::Symlink(b"../some/target"),
        6 => New::Pipe,
        7 => New::Socket,
        8 => New::CharDevice(0x103),
        9 => New::BlockDevice(0x800),
        _ => New::File,
    };
    match operation {
        Operation::Create { directory, name, what: kind, owner } => {
            let created = fs.create(*directory, name, what(*kind), *owner, now);
            // Most new files are not used for long.
            if let (Ok(node), 0..4 | 10..15) = (created, kind) {
                fs.release(node);
            }
            format!("{created:?}")
        }
        Operation::CreateNameless { directory, can_get_name } => {
            let owner = Owner { permissions: 0o600, owner: 1, group: 2 };
            format!("{:?}", fs.create_nameless(*directory, owner, *can_get_name, now))
        }
        Operation::Link { node, directory, name } => {
            format!("{:?}", fs.link(*node, *directory, name, now))
        }
        Operation::Remove { directory, name, is_directory } => {
            format!("{:?}", fs.remove(*directory, name, *is_directory, now))
        }
        Operation::Rename { from, to } => {
            format!("{:?}", fs.rename(from.0, &from.1, to.0, &to.1, now))
        }
        Operation::RenameNew { from, to } => {
            format!("{:?}", fs.rename_new(from.0, &from.1, to.0, &to.1, now))
        }
        Operation::Exchange { from, to } => {
            format!("{:?}", fs.exchange(from.0, &from.1, to.0, &to.1, now))
        }
        Operation::Write { node, position, data } => {
            format!("{:?}", fs.write(*node, *position, &mut &data[..], now))
        }
        Operation::Replace { node, data } => {
            format!("{:?}", fs.replace(*node, &mut &data[..], now))
        }
        Operation::Allocate { node, end, grows } => {
            format!("{:?}", fs.allocate(*node, end / 2, *end, *grows, now))
        }
        Operation::Punch { node, start, end } => {
            format!("{:?}", fs.punch(*node, *start, *end, now))
        }
        Operation::SetExtended { node, name, value, rule } => {
            format!("{:?}", fs.change_extended(*node, name, value.as_deref(), *rule, now))
        }
        Operation::SetAttributes { node, changes } => {
            format!("{:?}", fs.set_attributes(*node, changes))
        }
        Operation::Read { node, position, len } => {
            let mut buffer = vec![0xee; *len];
            let mut rest = &mut buffer[..];
            let result = fs.read(*node, *position, &mut rest);
            let read = len - rest.len();
            format!("{result:?} {:?}", &buffer[..read])
        }
        Operation::Lookup { directory, name } => format!("{:?}", fs.lookup(*directory, name)),
        Operation::Release { node } => {
            fs.release(*node);
            String::new()
        }
        Operation::Retain { node } => {
            fs.retain(*node);
            String::new()
        }
    }
}
