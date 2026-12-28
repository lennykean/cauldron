//! Who wants to know about which changes.

use alloc::boxed::Box;
use alloc::collections::{BTreeMap, BTreeSet};
use alloc::vec::Vec;
use wci_file_system::{Event, Node, Watch, What};

/// What happened to one entry of a directory.
#[derive(Clone, Copy)]
pub struct EntryChange<'a> {
    pub directory: Node,
    pub name: &'a [u8],
    pub what: What,
    pub cookie: u32,
    pub is_directory: bool,
    pub replaced: bool,
    pub child: Option<Node>,
}

/// Gets the events of a file system. It is called while the file system is locked, so it must not
/// call the file system, and it should be quick.
pub trait Listener: Send + Sync {
    /// Something has happened to a file or directory that is watched.
    fn report(&self, event: Event);

    /// A name in a directory is new, gone or moved. This comes for all directories, whether or not
    /// they are watched.
    fn changed(&self, _directory: Node) {}

    /// The same, with which name changed, whether a move replaced an existing entry, and the
    /// affected child node when known.
    fn changed_entry(
        &self,
        directory: Node,
        _name: &[u8],
        _what: What,
        _is_directory: bool,
        _replaced: bool,
        _child: Option<Node>,
    ) {
        self.changed(directory);
    }

    /// Anything can have happened to a file or directory that is watched.
    fn lost(&self, _watch: Watch) {}
}

impl<F: Fn(Event) + Send + Sync> Listener for F {
    fn report(&self, event: Event) {
        self(event);
    }
}

type Place = (Node, Box<[u8]>);

/// Usually nobody watches anything. All of this is then empty, and costs nothing.
#[derive(Default)]
pub struct Watches {
    listener: Option<Box<dyn Listener>>,
    watches: BTreeMap<Node, Vec<Watch>>,
    /// For each file in a watched directory: which directories, and the name that it has there. A
    /// write only knows the file, but whoever watches the directory wants to hear about it.
    places: BTreeMap<Node, Vec<Place>>,
    /// The files in each watched directory, to find their places when nobody watches it any more. A
    /// program can watch thousands of directories, and stop with all of them at once.
    entries: BTreeMap<Node, BTreeSet<Node>>,
    cookie: u32,
}

impl Watches {
    pub fn new(listener: Option<Box<dyn Listener>>) -> Self {
        Watches { listener, ..Watches::default() }
    }

    pub fn has_listener(&self) -> bool {
        self.listener.is_some()
    }

    pub fn is_watched(&self, node: Node) -> bool {
        self.watches.contains_key(&node)
    }

    pub fn add(&mut self, node: Node, watch: Watch) {
        self.watches.entry(node).or_default().push(watch);
    }

    /// Returns whether there was such a watch.
    pub fn remove(&mut self, node: Node, watch: Watch) -> bool {
        let Some(watches) = self.watches.get_mut(&node) else { return false };
        let before = watches.len();
        watches.retain(|other| *other != watch);
        let is_removed = watches.len() < before;
        if watches.is_empty() {
            self.forget(node);
        }
        is_removed
    }

    /// All of them, with the files that they are for.
    pub fn all(&self) -> impl Iterator<Item = (Node, Watch)> {
        self.watches
            .iter()
            .flat_map(|(&node, watches)| watches.iter().map(move |&watch| (node, watch)))
    }

    /// Nobody knows what has happened to a file that is watched.
    pub fn lost(&self, watch: Watch) {
        if let Some(listener) = &self.listener {
            listener.lost(watch);
        }
    }

    /// The file of a watch has gone away unseen.
    pub fn over(&self, watch: Watch) {
        if let Some(listener) = &self.listener {
            let (what, is_directory) = (What::SelfRemoved, false);
            listener.report(Event { watch, what, name: b"", cookie: 0, is_directory });
        }
    }

    /// Ends all watches of a file. Returns how many there were.
    pub fn forget(&mut self, node: Node) -> usize {
        let Some(watches) = self.watches.remove(&node) else { return 0 };
        for entry in self.entries.remove(&node).unwrap_or_default() {
            self.keep_places(entry, |(directory, _)| *directory != node);
        }
        watches.len()
    }

    fn keep_places(&mut self, node: Node, is_kept: impl FnMut(&Place) -> bool) {
        if let Some(places) = self.places.get_mut(&node) {
            places.retain(is_kept);
            if places.is_empty() {
                self.places.remove(&node);
            }
        }
    }

    /// A directory has a new entry, or begins to be watched.
    pub fn add_place(&mut self, directory: Node, name: &[u8], node: Node) {
        if self.is_watched(directory) {
            self.places.entry(node).or_default().push((directory, name.into()));
            self.entries.entry(directory).or_default().insert(node);
        }
    }

    pub fn remove_place(&mut self, directory: Node, name: &[u8], node: Node) {
        self.keep_places(node, |(other, other_name)| *other != directory || **other_name != *name);
        let mut left = self.places.get(&node).into_iter().flatten();
        if let Some(entries) = self.entries.get_mut(&directory)
            && !left.any(|(other, _)| *other == directory)
        {
            entries.remove(&node);
        }
    }

    /// A number that connects both halves of a rename.
    pub fn new_cookie(&mut self) -> u32 {
        self.cookie = self.cookie.wrapping_add(1).max(1);
        self.cookie
    }

    fn report(&self, node: Node, what: What, name: &[u8], cookie: u32, is_directory: bool) {
        let (Some(listener), Some(watches)) = (&self.listener, self.watches.get(&node)) else {
            return;
        };
        for &watch in watches {
            listener.report(Event { watch, what, name, cookie, is_directory });
        }
    }

    /// Something happened to an entry of a directory.
    pub fn entry(&self, directory: Node, name: &[u8], what: What, cookie: u32, is_directory: bool) {
        self.entry_with(EntryChange {
            directory,
            name,
            what,
            cookie,
            is_directory,
            replaced: false,
            child: None,
        });
    }

    /// Something happened to an entry of a directory, with optional replacement flag and child node.
    pub fn entry_with(&self, change: EntryChange<'_>) {
        if let Some(listener) = &self.listener {
            listener.changed_entry(
                change.directory,
                change.name,
                change.what,
                change.is_directory,
                change.replaced,
                change.child,
            );
        }
        self.report(change.directory, change.what, change.name, change.cookie, change.is_directory);
    }

    /// Something happened to a file itself.
    pub fn itself(&self, node: Node, what: What, is_directory: bool) {
        self.report(node, what, b"", 0, is_directory);
    }

    /// The contents or attributes of a file changed. This also concerns its directories.
    pub fn file(&self, node: Node, what: What, is_directory: bool) {
        if self.watches.is_empty() {
            return;
        }
        // In the same order as Linux.
        for (directory, name) in self.places.get(&node).into_iter().flatten() {
            self.entry(*directory, name, what, 0, is_directory);
        }
        self.itself(node, what, is_directory);
    }
}
