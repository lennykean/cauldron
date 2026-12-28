//! Whether the files in a table fit together.
//!
//! Checksums only say that the index is as somebody has written it. If a mistake in this program wrote
//! nonsense, they are right as well. Whoever used such files would lose more of them, or would look
//! for the top of a directory for ever. So this comes first, each time when files are opened.

use crate::extents::{BLOCK, Run};
use crate::table::{Content, Data, File, Table};
use crate::tree::{Damaged, ROOT, Tree};
use alloc::collections::BTreeMap;
use alloc::collections::btree_map::Entry;
use alloc::vec::Vec;
use wci_file_system::{Kind, Node};

/// The files of the image are not all in the table, and neither are all of their names. So this knows
/// less about them than about new files.
pub fn verify(table: &Table, image: Option<&Tree>) -> Result<(), Damaged> {
    let in_image = image.map_or(0, Tree::count);
    if image.is_none() && table.directory(ROOT).is_none() {
        return Err(Damaged("has no top directory"));
    }

    // Which file has names in which directories, sorted by file like the table.
    let mut names = Vec::new();
    for (node, file) in table.files() {
        if let Content::Directory(directory) = &file.content {
            names.extend(directory.entries.values().flatten().map(|&named| (named, node)));
        }
    }
    names.sort_unstable();
    let mut rest = names.as_slice();
    let mut take_up_to = |node| {
        let count = rest.iter().take_while(|&&(named, _)| named <= node).count();
        rest.split_off(..count).unwrap_or_default()
    };
    let check_unknown =
        |names: &[(Node, Node)]| match names.iter().all(|&(node, _)| node <= in_image) {
            true => Ok(()),
            false => Err(Damaged("has names that lead to nothing")),
        };

    let mut subdirectories: BTreeMap<Node, u32> = BTreeMap::new();
    for (node, File { header, content, .. }) in table.files() {
        check_unknown(take_up_to(node.saturating_sub(1)))?;
        let places = take_up_to(node);
        let has_right_content = match content {
            Content::Directory(_) => header.kind == Kind::Directory,
            Content::Target(_) => header.kind == Kind::Symlink,
            Content::Data(_) => header.kind == Kind::File,
            Content::Nothing => {
                !matches!(header.kind, Kind::Directory | Kind::Symlink | Kind::File)
            }
        };
        if !has_right_content {
            return Err(Damaged("has a file with the contents of another kind"));
        }
        let is_new = node > in_image;
        match content {
            Content::Directory(directory) => {
                let fits = match places {
                    [] => !is_new || node == ROOT || header.links == 0,
                    [(_, above)] => {
                        *subdirectories.entry(*above).or_insert(0) += 1;
                        node != ROOT && *above == directory.parent
                    }
                    _ => false,
                };
                if !fits {
                    return Err(Damaged("has a directory in the wrong place"));
                }
            }
            _ if is_new && header.links as usize != places.len() => {
                return Err(Damaged("has a file with the wrong number of names"));
            }
            Content::Data(data) if !ends_in_time(data, header.size) => {
                return Err(Damaged("has data behind the end of a file"));
            }
            Content::Data(data) if data.held.keys().any(|&at| has_block(data, at)) => {
                return Err(Damaged("has two blocks for one place"));
            }
            _ => {}
        }
    }
    check_unknown(take_up_to(Node::MAX))?;

    // Every way up ends at the top.
    let parent = |node| match table.directory(node) {
        Some(directory) => Some(directory.parent),
        None => image?.record(node).map(|record| record.data),
    };
    let mut seen = BTreeMap::from([(ROOT, ROOT)]);
    for (node, file) in table.files() {
        let Content::Directory(_) = file.content else { continue };
        if node > in_image && file.header.links > 0 {
            let expected = 2 + subdirectories.get(&node).copied().unwrap_or(0);
            if file.header.links != expected {
                return Err(Damaged("has a directory with the wrong number of links"));
            }
        }
        let mut next = node;
        while next != ROOT {
            match seen.entry(next) {
                Entry::Occupied(start) if *start.get() == node => {
                    return Err(Damaged("has a directory inside of itself"));
                }
                Entry::Occupied(_) => break,
                Entry::Vacant(place) => place.insert(node),
            };
            next = parent(next).ok_or(Damaged("has a directory without a parent"))?;
        }
    }
    Ok(())
}

/// Whether there is a block in the data store. One that is held as well is newer.
pub fn has_block(data: &Data, at: u32) -> bool {
    matches!(data.blocks.find(at), Run::Blocks { .. })
}

fn ends_in_time(data: &Data, size: u64) -> bool {
    let end = size.div_ceil(BLOCK);
    data.image <= size
        && data.blocks.iter().all(|extent| u64::from(extent.end()) <= end)
        && data.held.last_key_value().is_none_or(|(&at, _)| u64::from(at) < end)
}
