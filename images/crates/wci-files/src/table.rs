//! All files that are new or that differ from the image.

use crate::extents::{BLOCK, Extent, Extents, Run};
use crate::tree::Damaged;
use crate::update::{Header, Start, Update};
use alloc::boxed::Box;
use alloc::collections::BTreeMap;
use wci_file_system::{Changes, Node};

/// The table is kept in memory. It only changes through [`Table::apply`], so that reading the
/// journal gives the same result as the operations did.
#[derive(Default)]
pub struct Table {
    files: BTreeMap<Node, File>,
    next_node: Node,
    /// How many blocks are held, in all files together.
    held: usize,
}

pub struct File {
    pub header: Header,
    pub content: Content,
    /// All extended attributes, as in [`crate::extended`]. Nothing means that nobody has changed
    /// them: a file of the image has those from there.
    pub extended: Option<Box<[u8]>>,
}

pub enum Content {
    /// For devices, pipes and sockets.
    Nothing,
    /// For a symlink.
    Target(Box<[u8]>),
    Data(Data),
    Directory(Directory),
}

pub struct Data {
    /// This many bytes at the start come from the image, except where there are blocks.
    pub image: u64,
    /// Blocks in the data store.
    pub blocks: Extents,
    /// Blocks that are held in memory. Besides that, their data is only in the journal. Behind the
    /// end of the file, they contain zeros.
    pub held: BTreeMap<u32, Box<Block>>,
}

pub type Block = [u8; BLOCK as usize];

/// What a file has at some place, and for how many blocks.
pub enum Part<'a> {
    Held(&'a Block),
    Stored {
        block: u32,
        count: u32,
    },
    /// In the last of these blocks, the data can end before the block does.
    Image {
        count: u32,
    },
    /// This reads as zeros.
    Nothing {
        count: u32,
    },
}

impl Data {
    pub fn part(&self, at: u32) -> Part<'_> {
        let next_held = self.held.range(at..).next();
        if let Some((_, block)) = next_held.filter(|(held, _)| **held == at) {
            return Part::Held(block);
        }
        match self.blocks.find(at) {
            Run::Blocks { block, count } => Part::Stored { block, count },
            Run::Nothing { count } => {
                let count = next_held.map_or(count, |(&held, _)| count.min(held - at));
                match self.image_blocks().checked_sub(at) {
                    None | Some(0) => Part::Nothing { count },
                    Some(left) => Part::Image { count: count.min(left) },
                }
            }
        }
    }

    /// How many blocks have something from the image, if nothing covers it.
    pub fn image_blocks(&self) -> u32 {
        self.image.div_ceil(BLOCK) as u32
    }
}

pub struct Directory {
    pub parent: Node,
    /// Whether the entries of the image's directory are in it, too.
    pub image: bool,
    /// Entries that the image does not have, or that it has differently. A name without a node hides
    /// the image's entry.
    pub entries: BTreeMap<Box<[u8]>, Option<Node>>,
    /// How many of the names have no node.
    pub hidden: usize,
}

impl Table {
    pub fn get(&self, node: Node) -> Option<&File> {
        self.files.get(&node)
    }

    pub fn files(&self) -> impl Iterator<Item = (Node, &File)> {
        self.files.iter().map(|(&node, file)| (node, file))
    }

    pub fn directory(&self, node: Node) -> Option<&Directory> {
        match &self.get(node)?.content {
            Content::Directory(directory) => Some(directory),
            _ => None,
        }
    }

    pub fn data(&self, node: Node) -> Option<&Data> {
        match &self.get(node)?.content {
            Content::Data(data) => Some(data),
            _ => None,
        }
    }

    pub fn next_node(&self) -> Node {
        self.next_node
    }

    pub fn held(&self) -> usize {
        self.held
    }

    /// Makes one change. `freed` gets the blocks that nobody needs any more. An update that does not
    /// fit the table can only come from a damaged index.
    pub fn apply(&mut self, update: &Update, freed: &mut dyn FnMut(Extent)) -> Result<(), Damaged> {
        const NO_FILE: Damaged = Damaged("mentions a file that does not exist");
        const TOO_LONG: Damaged = Damaged("has data that does not fit into a block");
        match *update {
            Update::File { node, header, start } => {
                let content = match start {
                    Start::Nothing => Content::Nothing,
                    Start::Target(target) => Content::Target(target.into()),
                    Start::Data { image } => {
                        let (blocks, held) = (Extents::default(), BTreeMap::new());
                        Content::Data(Data { image, blocks, held })
                    }
                    Start::Directory { parent, image } => Content::Directory(Directory {
                        parent,
                        image,
                        entries: BTreeMap::new(),
                        hidden: 0,
                    }),
                };
                if self.files.insert(node, File { header, content, extended: None }).is_some() {
                    return Err(Damaged("creates a file twice"));
                }
                self.next_node = self.next_node.max(node + 1);
            }
            Update::Attributes { node, changes, links } => {
                let File { header, content, .. } = self.files.get_mut(&node).ok_or(NO_FILE)?;
                if let (Content::Data(data), Some(size)) = (content, changes.size)
                    && let Some(block) = data.held.get_mut(&((size / BLOCK) as u32))
                {
                    block[(size % BLOCK) as usize..].fill(0);
                }
                let Changes { permissions, owner, group, size, read, modified, changed } = changes;
                header.permissions = permissions.unwrap_or(header.permissions);
                header.owner = owner.unwrap_or(header.owner);
                header.group = group.unwrap_or(header.group);
                header.size = size.unwrap_or(header.size);
                header.read = read.unwrap_or(header.read);
                header.modified = modified.unwrap_or(header.modified);
                header.changed = changed.unwrap_or(header.changed);
                header.links = links.unwrap_or(header.links);
            }
            Update::Entry { directory, name, node } => {
                let directory = self.directory_mut(directory)?;
                let old = directory.entries.insert(name.into(), node);
                directory.hidden += usize::from(node.is_none());
                directory.hidden -= usize::from(old == Some(None));
            }
            Update::NoEntry { directory, name } => {
                let directory = self.directory_mut(directory)?;
                match directory.entries.remove(name) {
                    Some(node) => directory.hidden -= usize::from(node.is_none()),
                    None => return Err(Damaged("removes a name that does not exist")),
                }
            }
            Update::Parent { directory, parent } => self.directory_mut(directory)?.parent = parent,
            Update::Blocks { node, extent } => {
                let data = self.data_mut(node)?;
                if !data.blocks.insert(extent) {
                    return Err(Damaged("gives a file two blocks for one place"));
                }
                let replaced = data.held.extract_if(extent.at..extent.end(), |_, _| true).count();
                self.held -= replaced;
            }
            Update::Hold { node, at, data: new } => {
                let mut block = Box::new([0; BLOCK as usize]);
                block.get_mut(..new.len()).ok_or(TOO_LONG)?.copy_from_slice(new);
                if self.data_mut(node)?.held.insert(at, block).is_none() {
                    self.held += 1;
                }
            }
            Update::Bytes { node, at, offset, data: new } => {
                const NOT_HELD: Damaged = Damaged("changes a block that is not held");
                let block = self.data_mut(node)?.held.get_mut(&at).ok_or(NOT_HELD)?;
                let rest = block.get_mut(offset as usize..).ok_or(TOO_LONG)?;
                rest.get_mut(..new.len()).ok_or(TOO_LONG)?.copy_from_slice(new);
            }
            Update::Cut { node, from, image } => {
                let data = self.data_mut(node)?;
                data.image = image;
                data.blocks.cut(from, freed);
                self.held -= data.held.split_off(&from).len();
            }
            Update::Hole { node, at, count, image } => {
                let places = at..at.saturating_add(count);
                let data = self.data_mut(node)?;
                data.image = image;
                data.blocks.remove(places.clone(), freed);
                let gone = data.held.extract_if(places, |_, _| true).count();
                self.held -= gone;
            }
            Update::Extended { node, all } => {
                self.files.get_mut(&node).ok_or(NO_FILE)?.extended = Some(all.into());
            }
            Update::Gone { node } => {
                let file = self.files.remove(&node).ok_or(NO_FILE)?;
                if let Content::Data(mut data) = file.content {
                    data.blocks.cut(0, freed);
                    self.held -= data.held.len();
                }
            }
            Update::NextNode { node } => self.next_node = node,
            Update::Opened { .. } => {}
        }
        Ok(())
    }

    fn directory_mut(&mut self, node: Node) -> Result<&mut Directory, Damaged> {
        match self.files.get_mut(&node).map(|file| &mut file.content) {
            Some(Content::Directory(directory)) => Ok(directory),
            _ => Err(Damaged("mentions a directory that does not exist")),
        }
    }

    fn data_mut(&mut self, node: Node) -> Result<&mut Data, Damaged> {
        match self.files.get_mut(&node).map(|file| &mut file.content) {
            Some(Content::Data(data)) => Ok(data),
            _ => Err(Damaged("mentions a file without data")),
        }
    }

    /// Calls `each` with updates that turn an empty table into this one.
    pub fn describe(&self, each: &mut dyn FnMut(Update)) {
        each(Update::NextNode { node: self.next_node });
        for (&node, File { header, content, extended }) in &self.files {
            let start = match content {
                Content::Nothing => Start::Nothing,
                Content::Target(target) => Start::Target(target),
                Content::Data(data) => Start::Data { image: data.image },
                Content::Directory(directory) => {
                    Start::Directory { parent: directory.parent, image: directory.image }
                }
            };
            each(Update::File { node, header: *header, start });
            if let Some(all) = extended {
                each(Update::Extended { node, all });
            }
            match content {
                Content::Data(data) => {
                    data.blocks.iter().for_each(|&extent| each(Update::Blocks { node, extent }));
                    for (&at, block) in &data.held {
                        each(Update::Hold { node, at, data: &block[..] });
                    }
                }
                Content::Directory(directory) => {
                    for (name, &entry) in &directory.entries {
                        each(Update::Entry { directory: node, name, node: entry });
                    }
                }
                _ => {}
            }
        }
    }
}
