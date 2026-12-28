//! What a container has changed, compared with its image. `docker diff` shows this, and
//! `docker commit` makes a layer out of it.

use super::*;
use crate::tree::{Record, Tree};
use alloc::vec::IntoIter;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Difference {
    Changed,
    Added,
    Deleted,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Change {
    pub what: Difference,
    /// Begins with a slash.
    pub path: Vec<u8>,
    /// The file as it is now. If it is gone, the one in the image.
    pub node: Node,
    pub kind: Kind,
}

/// Says whether every container has this file in this way, although its image does not. Is only
/// asked about new files. Gets the path, the attributes, and the target if it is a symlink.
pub type IsUsual<'a> = &'a dyn Fn(&[u8], &Attributes, &[u8]) -> bool;

/// A name, and which file has it in the image and now.
struct Name {
    name: Box<[u8]>,
    old: Option<Node>,
    new: Option<Node>,
}

/// A directory whose entries are being compared.
struct Level {
    names: IntoIter<Name>,
    /// The length of its path.
    path: usize,
    /// What to report as soon as there is a change inside of it.
    itself: Option<Change>,
}

impl<S: Store> State<S> {
    /// Everything that is different from the image, sorted by path. As in Docker, a directory
    /// counts as changed if something in it has changed, and what was in a deleted one is not
    /// mentioned.
    pub(super) fn changes(&self, is_usual: IsUsual) -> Result<Vec<Change>> {
        let image = self.image()?;
        let touched = self.touched(image.tree());
        let mut changes = Vec::new();
        let mut path = Vec::new();
        let names = self.names(Some(&image.record(ROOT)?), ROOT)?;
        let mut levels = Vec::from([Level { names, path: 0, itself: None }]);
        while let Some(level) = levels.last_mut() {
            let Some(Name { name, old, new }) = level.names.next() else {
                levels.pop();
                continue;
            };
            path.truncate(level.path);
            path.push(b'/');
            path.extend_from_slice(&name);
            let record = old.map(|old| image.record(old)).transpose()?;
            let change = |what, node, kind| Change { what, path: path.clone(), node, kind };
            let Some(node) = new else {
                let gone = old
                    .zip(record)
                    .map(|(old, record)| change(Difference::Deleted, old, record.kind()));
                report(gone, &mut levels, &mut changes);
                continue;
            };
            let kind = self.kind(node)?;
            let what = match &record {
                _ if old == new && self.table.get(node).is_none() => None,
                _ if old != new && is_usual(&path, &self.attributes(node)?, self.target(node)?) => {
                    None
                }
                Some(record) => self.differs(node, record)?.then_some(Difference::Changed),
                None => Some(Difference::Added),
            };
            report(what.map(|what| change(what, node, kind)), &mut levels, &mut changes);
            let is_same = old == new && self.table.get(node).is_none() && !touched.contains(&node);
            if kind.is_directory() && !is_same {
                let before = record.filter(|record| record.kind().is_directory());
                let itself = what.is_none().then(|| change(Difference::Changed, node, kind));
                levels.push(Level {
                    names: self.names(before.as_ref(), node)?,
                    path: path.len(),
                    itself,
                });
            }
        }
        changes.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        Ok(changes)
    }

    /// The same for a layer. Files with several names only stay one file if all of these names are
    /// in the same layer. So if a file of the image has a new name, the old ones are here as well.
    pub(super) fn layer(&self, is_usual: IsUsual) -> Result<Vec<Change>> {
        let mut changes = self.changes(is_usual)?;
        let is_linked = |change: &&Change| {
            change.what == Difference::Added
                && !change.kind.is_directory()
                && change.node <= self.image().map_or(0, |image| image.tree().count())
        };
        let linked: BTreeSet<Node> =
            changes.iter().filter(is_linked).map(|change| change.node).collect();
        if linked.is_empty() {
            return Ok(changes);
        }
        let tree = self.image()?.tree();
        for directory in ROOT..=tree.count() {
            let is_directory = |record: &Record| record.kind().is_directory();
            let Some(record) = tree.record(directory).filter(is_directory) else { continue };
            for entry in tree.entries(&record, None) {
                if linked.contains(&entry.node.into()) {
                    self.add_name(tree, directory, entry.name, entry.node.into(), &mut changes)?;
                }
            }
        }
        // What was there before comes first.
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        changes.dedup_by(|a, b| a.path == b.path);
        Ok(changes)
    }

    /// Adds a name that a file has in the image, with the directories above it. Does nothing if the
    /// file does not have this name any more.
    fn add_name(
        &self,
        tree: &Tree,
        directory: Node,
        name: &[u8],
        node: Node,
        changes: &mut Vec<Change>,
    ) -> Result<()> {
        let mut names = Vec::from([name]);
        let mut at = directory;
        while at != ROOT {
            let above = tree.record(at).ok_or(Error::STALE)?.data;
            let record = tree.record(above).ok_or(Error::STALE)?;
            let mut entries = tree.entries(&record, None);
            names.push(entries.find(|entry| u64::from(entry.node) == at).ok_or(Error::STALE)?.name);
            at = above;
        }
        let (count, mut path) = (changes.len(), Vec::new());
        for name in names.into_iter().rev() {
            let found = if self.kind(at)?.is_directory() { self.find(at, name)? } else { None };
            let Some(found) = found else {
                changes.truncate(count);
                return Ok(());
            };
            at = found;
            path.push(b'/');
            path.extend_from_slice(name);
            let (path, kind) = (path.clone(), self.kind(at)?);
            changes.push(Change { what: Difference::Changed, path, node: at, kind });
        }
        if at != node {
            changes.truncate(count);
        }
        Ok(())
    }

    /// The directories of the image with something below them that is in the table. All others are
    /// still as in the image, with everything in them.
    fn touched(&self, tree: &Tree) -> BTreeSet<Node> {
        let mut touched = BTreeSet::new();
        let directory = |node| tree.record(node).filter(|record| record.kind().is_directory());
        for (node, record) in
            (ROOT..=tree.count()).filter_map(|node| Some((node, directory(node)?)))
        {
            if tree.entries(&record, None).any(|entry| self.table.get(entry.node.into()).is_some())
            {
                let mut above = node;
                while touched.insert(above) {
                    above = directory(above).map_or(ROOT, |record| record.data);
                }
            }
        }
        touched
    }

    /// All names that a directory of the image had, or that a directory has now.
    fn names(&self, old: Option<&Record>, new: Node) -> Result<IntoIter<Name>> {
        let mut now: Vec<(Box<[u8]>, Node)> = Vec::new();
        self.list(new, b"", &mut |entry| {
            now.push((entry.name.into(), entry.node));
            true
        })?;
        let tree = self.image()?.tree();
        let mut before = old.into_iter().flat_map(|old| tree.entries(old, None)).peekable();
        let mut names = Vec::with_capacity(now.len());
        for (name, node) in now {
            while let Some(gone) = before.next_if(|entry| entry.name < &name[..]) {
                names.push(Name { name: gone.name.into(), old: Some(gone.node.into()), new: None });
            }
            let old =
                before.next_if(|entry| entry.name == &name[..]).map(|entry| entry.node.into());
            names.push(Name { name, old, new: Some(node) });
        }
        names.extend(before.map(|gone| Name {
            name: gone.name.into(),
            old: Some(gone.node.into()),
            new: None,
        }));
        Ok(names.into_iter())
    }

    /// Whether a file is different from one of the image. Like Docker, this ignores what is in a
    /// directory, and when that has changed.
    fn differs(&self, node: Node, record: &Record) -> Result<bool> {
        let (new, old) = (self.header(node)?, record.attributes());
        let has_same_owner = (new.kind, new.permissions, new.owner, new.group, new.device)
            == (old.kind, old.permissions, old.owner, old.group, old.device);
        let has_same_extended = self.has_same_extended(node, record)?;
        let has_same_contents = || match self.table.get(node).map(|file| &file.content) {
            Some(Content::Data(data)) => {
                data.image == old.size && data.held.is_empty() && data.blocks.count() == 0
            }
            Some(Content::Target(target)) => {
                self.image().is_ok_and(|image| **target == *image.tree().link_target(record))
            }
            _ => true,
        };
        let is_same = has_same_owner
            && has_same_extended
            && (new.kind.is_directory()
                || (new.modified, new.size) == (old.modified, old.size) && has_same_contents());
        Ok(!is_same)
    }

    fn has_same_extended(&self, node: Node, record: &Record) -> Result<bool> {
        let (new, old) = (self.extended(node)?, self.image()?.tree().xattrs(record));
        // The order does not matter.
        let sorted = |row| extended::all(row).collect::<BTreeMap<_, _>>();
        Ok(new == old || sorted(new) == sorted(old))
    }

    /// The target of a symlink, or nothing.
    fn target(&self, node: Node) -> Result<&[u8]> {
        match self.table.get(node) {
            Some(File { content: Content::Target(target), .. }) => Ok(target),
            Some(_) => Ok(b""),
            None => {
                let image = self.image()?;
                let record = image.record(node)?;
                let is_link = record.kind() == Kind::Symlink;
                Ok(if is_link { image.tree().link_target(&record) } else { b"" })
            }
        }
    }

    /// The size of all files that are new, or whose data is not that of the image any more.
    pub(super) fn size(&self) -> u64 {
        let is_new = |(node, file): &(Node, &File)| {
            matches!(file.content, Content::Data(_))
                && file.header.links > 0
                && self.origin(*node).is_none()
        };
        self.table.files().filter(is_new).map(|(_, file)| file.header.size).sum()
    }
}

/// Adds a change, and those of the directories above it that were not mentioned yet.
fn report(change: Option<Change>, levels: &mut [Level], changes: &mut Vec<Change>) {
    if let Some(change) = change {
        changes.extend(levels.iter_mut().filter_map(|level| level.itself.take()));
        changes.push(change);
    }
}
