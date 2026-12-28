//! A file system that is as simple as possible, to compare the real one with. It keeps everything in
//! memory and copies far too much.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::sync::Mutex;
use wci_files::file_system::*;

#[derive(Clone, Default)]
pub struct State {
    pub files: BTreeMap<Node, ModelFile>,
    pub next: Node,
    pub uses: BTreeMap<Node, u32>,
    /// Whether there can be files that never had a name. That is so in volumes.
    pub has_nameless: bool,
    /// Those that may get one.
    pub can_get_name: BTreeSet<Node>,
}

#[derive(Clone, PartialEq)]
pub struct ModelFile {
    pub attributes: Attributes,
    pub content: Content,
    pub extended: Extended,
}

pub type Extended = BTreeMap<Vec<u8>, Vec<u8>>;

#[derive(Clone, PartialEq, Debug)]
pub enum Content {
    Data(Vec<u8>),
    Entries { parent: Node, entries: BTreeMap<Vec<u8>, Node> },
    Target(Vec<u8>),
    Nothing,
}

#[derive(Default)]
pub struct Model(pub Mutex<State>);

const ROOT: Node = 1;

/// When a volume has to be created that is compared with the model. 0 would mean that nobody knows.
pub const START: Time = 1;

impl ModelFile {
    /// Something about the file has changed. A file of the image is a new one from then on.
    fn touch(&mut self, now: Time) {
        self.attributes.changed = now;
        if self.attributes.created == 0 {
            self.attributes.created = now;
        }
    }

    /// The contents have changed.
    fn touch_data(&mut self, now: Time) {
        self.touch(now);
        self.attributes.modified = now;
        self.extended.remove(CAPABILITY);
    }
}

impl State {
    /// An empty volume.
    pub fn new() -> State {
        let mut state = State { next: ROOT, has_nameless: true, ..State::default() };
        let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
        state.add(New::Directory, owner, ROOT, START);
        state
    }

    /// The same files as another file system.
    pub fn copy(fs: &dyn FileSystem) -> State {
        let mut state = State::default();
        let mut directories = vec![(fs.root(), fs.root())];
        while let Some((node, parent)) = directories.pop() {
            let mut entries = BTreeMap::new();
            fs.list(node, b"", &mut |entry| {
                entries.insert(entry.name.to_vec(), entry.node);
                true
            })
            .unwrap();
            for &entry in entries.values() {
                let attributes = fs.attributes(entry).unwrap();
                let content = match attributes.kind {
                    Kind::Directory => {
                        directories.push((entry, node));
                        continue;
                    }
                    Kind::File => {
                        let mut data = vec![0; attributes.size as usize];
                        fs.read(entry, 0, &mut &mut data[..]).unwrap();
                        Content::Data(data)
                    }
                    Kind::Symlink => {
                        let mut target = vec![0; attributes.size as usize];
                        fs.read_link(entry, &mut target).unwrap();
                        Content::Target(target)
                    }
                    _ => Content::Nothing,
                };
                let extended = crate::extended(fs, entry).unwrap();
                state.files.insert(entry, ModelFile { attributes, content, extended });
            }
            let attributes = fs.attributes(node).unwrap();
            let content = Content::Entries { parent, entries };
            let extended = crate::extended(fs, node).unwrap();
            state.files.insert(node, ModelFile { attributes, content, extended });
        }
        state.next = state.files.keys().max().unwrap() + 1;
        state
    }

    /// Everybody who used files is gone.
    pub fn forget_uses(&mut self) {
        self.uses.clear();
        self.can_get_name.clear();
        self.files.retain(|_, file| file.attributes.links > 0);
    }

    fn add(&mut self, new: New, owner: Owner, parent: Node, now: Time) -> Node {
        let content = match new {
            New::File => Content::Data(Vec::new()),
            New::Directory => Content::Entries { parent, entries: BTreeMap::new() },
            New::Symlink(target) => Content::Target(target.to_vec()),
            _ => Content::Nothing,
        };
        let attributes = Attributes {
            kind: new.kind(),
            permissions: owner.permissions,
            owner: owner.owner,
            group: owner.group,
            links: if new == New::Directory { 2 } else { 1 },
            size: match new {
                New::Symlink(target) => target.len() as u64,
                New::Directory => 4096,
                _ => 0,
            },
            blocks: 0,
            device: match new {
                New::CharDevice(device) | New::BlockDevice(device) => device,
                _ => 0,
            },
            read: now,
            modified: now,
            changed: now,
            created: now,
        };
        self.files.insert(self.next, ModelFile { attributes, content, extended: Extended::new() });
        self.next += 1;
        self.next - 1
    }

    fn file(&mut self, node: Node) -> Result<&mut ModelFile> {
        self.files.get_mut(&node).ok_or(Error::STALE)
    }

    fn entries(&mut self, node: Node) -> Result<&mut BTreeMap<Vec<u8>, Node>> {
        match &mut self.file(node)?.content {
            Content::Entries { entries, .. } => Ok(entries),
            _ => Err(Error::NOT_A_DIRECTORY),
        }
    }

    fn data(&mut self, node: Node) -> Result<&mut Vec<u8>> {
        match &mut self.file(node)?.content {
            Content::Data(data) => Ok(data),
            Content::Entries { .. } => Err(Error::IS_A_DIRECTORY),
            _ => Err(Error::INVALID),
        }
    }

    fn is_directory(&self, node: Node) -> bool {
        self.files[&node].attributes.kind == Kind::Directory
    }

    fn begin_use(&mut self, node: Node) {
        if node != ROOT {
            *self.uses.entry(node).or_insert(0) += 1;
        }
    }

    /// An entry was added or removed.
    fn touch(&mut self, directory: Node, now: Time) {
        let subdirectories = self.entries(directory).unwrap().values().copied().collect::<Vec<_>>();
        let count = subdirectories.iter().filter(|&&node| self.is_directory(node)).count();
        let file = self.file(directory).unwrap();
        file.touch(now);
        (file.attributes.modified, file.attributes.links) = (now, count as u32 + 2);
    }

    fn lose_name(&mut self, node: Node, now: Time) {
        let file = self.file(node).unwrap();
        file.touch(now);
        let attributes = &mut file.attributes;
        attributes.links =
            if attributes.kind == Kind::Directory { 0 } else { attributes.links - 1 };
        self.remove_if_unused(node);
    }

    /// The directory above a removed one stays as long as that one is in use. So it may be next.
    fn remove_if_unused(&mut self, node: Node) {
        let is_below = |file: &ModelFile| {
            matches!(file.content, Content::Entries { parent, .. } if parent == node)
                && file.attributes.links == 0
        };
        if self.files[&node].attributes.links > 0
            || self.uses.contains_key(&node)
            || self.files.values().any(is_below)
        {
            return;
        }
        self.can_get_name.remove(&node);
        if let Content::Entries { parent, .. } = self.files.remove(&node).unwrap().content {
            self.remove_if_unused(parent);
        }
    }

    /// Fails if a directory would move into itself.
    fn check_not_inside(&self, directory: Node, moved: Node) -> Result<()> {
        let mut above = directory;
        loop {
            if above == moved {
                return Err(Error::INVALID);
            }
            let Content::Entries { parent, .. } = &self.files[&above].content else { panic!() };
            if above == *parent {
                return Ok(());
            }
            above = *parent;
        }
    }

    fn rename(
        &mut self,
        (from_directory, from): (Node, &[u8]),
        (to_directory, to): (Node, &[u8]),
        now: Time,
        must_be_new: bool,
    ) -> Result<()> {
        let node = *self.entries(from_directory)?.get(from).ok_or(Error::NOT_FOUND)?;
        let replaced = self.entries(to_directory)?.get(to).copied();
        if self.file(to_directory)?.attributes.links == 0 {
            return Err(Error::NOT_FOUND);
        }
        self.check_not_inside(to_directory, node)?;
        if must_be_new && replaced.is_some() {
            return Err(Error::EXISTS);
        }
        if replaced == Some(node) {
            return Ok(());
        }
        if let Some(replaced) = replaced {
            self.check_replace(self.is_directory(node), replaced)?;
        }
        self.entries(from_directory)?.remove(from);
        self.put_at((to_directory, to), node, now)?;
        self.touch(from_directory, now);
        self.touch(to_directory, now);
        if let Some(replaced) = replaced {
            self.lose_name(replaced, now);
        }
        Ok(())
    }

    fn put_at(&mut self, (directory, name): (Node, &[u8]), node: Node, now: Time) -> Result<()> {
        self.entries(directory)?.insert(name.to_vec(), node);
        let file = self.file(node)?;
        file.touch(now);
        if let Content::Entries { parent, .. } = &mut file.content {
            *parent = directory;
        }
        Ok(())
    }

    fn check_new(&mut self, directory: Node, name: &[u8]) -> Result<()> {
        if self.entries(directory)?.contains_key(name) {
            return Err(Error::EXISTS);
        }
        if self.file(directory)?.attributes.links == 0 {
            return Err(Error::NOT_FOUND);
        }
        Ok(())
    }

    fn check_replace(&mut self, directory: bool, node: Node) -> Result<()> {
        match (directory, self.is_directory(node)) {
            (true, false) => Err(Error::NOT_A_DIRECTORY),
            (false, true) => Err(Error::IS_A_DIRECTORY),
            (true, true) if !self.entries(node)?.is_empty() => Err(Error::NOT_EMPTY),
            _ => Ok(()),
        }
    }
}

impl FileSystem for Model {
    fn root(&self) -> Node {
        ROOT
    }

    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        let mut state = self.0.lock().unwrap();
        state.entries(directory)?;
        let node = match (name, &state.files[&directory]) {
            (b".", _) => directory,
            (b"..", ModelFile { content: Content::Entries { parent, .. }, .. }) => *parent,
            _ => *state.entries(directory)?.get(name).ok_or(Error::NOT_FOUND)?,
        };
        state.begin_use(node);
        Ok((node, state.files[&node].attributes.kind))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        Ok(self.0.lock().unwrap().file(node)?.attributes)
    }

    fn read(&self, node: Node, position: u64, to: &mut dyn Output) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        let data = state.data(node)?;
        let rest = data.get(position.min(1 << 40) as usize..).unwrap_or_default();
        to.write(&rest[..rest.len().min(to.room())])
    }

    fn list(
        &self,
        directory: Node,
        after: &[u8],
        each: &mut dyn FnMut(Entry) -> bool,
    ) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        for (name, node) in state.entries(directory)?.clone() {
            let kind = state.files[&node].attributes.kind;
            if *name > *after && !each(Entry { name: &name, node, kind }) {
                break;
            }
        }
        Ok(())
    }

    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize> {
        match &self.0.lock().unwrap().file(node)?.content {
            Content::Target(target) => {
                let len = target.len().min(to.len());
                to[..len].copy_from_slice(&target[..len]);
                Ok(target.len())
            }
            _ => Err(Error::INVALID),
        }
    }

    fn release(&self, node: Node) {
        let mut state = self.0.lock().unwrap();
        let uses = state.uses.get_mut(&node).unwrap();
        *uses -= 1;
        if *uses == 0 {
            state.uses.remove(&node);
            state.remove_if_unused(node);
        }
    }

    fn retain(&self, node: Node) {
        self.0.lock().unwrap().begin_use(node);
    }

    fn set_attributes(&self, node: Node, changes: &Changes) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        if let Some(size) = changes.size {
            state.data(node)?.resize(size as usize, 0);
        }
        let file = state.file(node)?;
        if changes.size.is_some() || changes.owner.is_some() || changes.group.is_some() {
            file.extended.remove(CAPABILITY);
        }
        if let Some(now) = changes.changed {
            file.touch(now);
        }
        let a = &mut file.attributes;
        a.permissions = changes.permissions.unwrap_or(a.permissions);
        a.owner = changes.owner.unwrap_or(a.owner);
        a.group = changes.group.unwrap_or(a.group);
        a.size = changes.size.unwrap_or(a.size);
        a.read = changes.read.unwrap_or(a.read);
        a.modified = changes.modified.unwrap_or(a.modified);
        Ok(())
    }

    fn write(
        &self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
    ) -> Result<Range<u64>> {
        let mut state = self.0.lock().unwrap();
        let data = state.data(node)?;
        let start = match position {
            Position::At(position) => position as usize,
            Position::End => data.len(),
        };
        let end = start + from.left();
        if start == end {
            return Ok(start as u64..start as u64);
        }
        if data.len() < end {
            data.resize(end, 0);
        }
        from.read(&mut data[start..end])?;
        let size = data.len() as u64;
        let file = state.file(node)?;
        file.touch_data(now);
        file.attributes.size = size;
        Ok(start as u64..end as u64)
    }

    fn create(
        &self,
        directory: Node,
        name: &[u8],
        new: New,
        owner: Owner,
        now: Time,
    ) -> Result<Node> {
        let mut state = self.0.lock().unwrap();
        state.check_new(directory, name)?;
        let node = state.add(new, owner, directory, now);
        state.entries(directory)?.insert(name.to_vec(), node);
        state.touch(directory, now);
        state.begin_use(node);
        Ok(node)
    }

    fn link(&self, node: Node, directory: Node, name: &[u8], now: Time) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        if state.file(node)?.attributes.kind == Kind::Directory {
            return Err(Error::NOT_PERMITTED);
        }
        state.check_new(directory, name)?;
        if state.file(node)?.attributes.links == 0 && !state.can_get_name.remove(&node) {
            return Err(Error::NOT_FOUND);
        }
        let file = state.file(node)?;
        file.attributes.links += 1;
        file.touch(now);
        state.entries(directory)?.insert(name.to_vec(), node);
        state.touch(directory, now);
        Ok(())
    }

    fn remove(&self, directory: Node, name: &[u8], is_directory: bool, now: Time) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        let node = *state.entries(directory)?.get(name).ok_or(Error::NOT_FOUND)?;
        state.check_replace(is_directory, node)?;
        state.entries(directory)?.remove(name);
        state.touch(directory, now);
        state.lose_name(node, now);
        Ok(())
    }

    fn rename(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        state.rename((from_directory, from), (to_directory, to), now, false)
    }

    fn rename_new(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        state.rename((from_directory, from), (to_directory, to), now, true)
    }

    fn exchange(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        let first = *state.entries(from_directory)?.get(from).ok_or(Error::NOT_FOUND)?;
        let second = *state.entries(to_directory)?.get(to).ok_or(Error::NOT_FOUND)?;
        if first == second {
            return Ok(());
        }
        state.check_not_inside(to_directory, first)?;
        state.check_not_inside(from_directory, second)?;
        state.put_at((to_directory, to), first, now)?;
        state.put_at((from_directory, from), second, now)?;
        state.touch(from_directory, now);
        state.touch(to_directory, now);
        Ok(())
    }

    fn create_nameless(
        &self,
        directory: Node,
        owner: Owner,
        can_get_name: bool,
        now: Time,
    ) -> Result<Node> {
        let mut state = self.0.lock().unwrap();
        state.entries(directory)?;
        let node = state.add(New::File, owner, directory, now);
        state.file(node)?.attributes.links = 0;
        state.begin_use(node);
        if can_get_name {
            state.can_get_name.insert(node);
        }
        Ok(node)
    }

    fn allocate(&self, node: Node, _start: u64, end: u64, grows: bool, now: Time) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        let data = state.data(node)?;
        if grows && (data.len() as u64) < end {
            data.resize(end as usize, 0);
        }
        let size = data.len() as u64;
        let file = state.file(node)?;
        file.touch_data(now);
        file.attributes.size = size;
        Ok(())
    }

    fn punch(&self, node: Node, start: u64, end: u64, now: Time) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        let data = state.data(node)?;
        if start < end.min(data.len() as u64) {
            let end = end.min(data.len() as u64);
            data[start as usize..end as usize].fill(0);
            state.file(node)?.touch_data(now);
        }
        Ok(())
    }

    fn read_extended(&self, node: Node, name: &[u8], to: &mut [u8]) -> Result<usize> {
        let mut state = self.0.lock().unwrap();
        let value = state.file(node)?.extended.get(name).ok_or(Error::NO_DATA)?;
        if let Some(to) = to.get_mut(..value.len()) {
            to.copy_from_slice(value);
        }
        Ok(value.len())
    }

    fn list_extended(&self, node: Node, each: &mut dyn FnMut(&[u8])) -> Result<()> {
        self.0.lock().unwrap().file(node)?.extended.keys().for_each(|name| each(name));
        Ok(())
    }

    fn change_extended(
        &self,
        node: Node,
        name: &[u8],
        value: Option<&[u8]>,
        rule: Rule,
        now: Time,
    ) -> Result<()> {
        let mut state = self.0.lock().unwrap();
        let file = state.file(node)?;
        let is_there = file.extended.contains_key(name);
        let mut all = file.extended.clone();
        match (value, rule) {
            (Some(_), Rule::IfNew) if is_there => return Err(Error::EXISTS),
            (None, _) | (_, Rule::IfThere) if !is_there => return Err(Error::NO_DATA),
            (None, _) => drop(all.remove(name)),
            (Some(value), _) => drop(all.insert(name.to_vec(), value.to_vec())),
        }
        // Each of them takes 8 bytes more than its name and its value.
        if all.iter().map(|(name, value)| name.len() + value.len() + 8).sum::<usize>() > 4096 {
            return Err(Error::NO_SPACE);
        }
        file.extended = all;
        file.touch(now);
        Ok(())
    }
}
