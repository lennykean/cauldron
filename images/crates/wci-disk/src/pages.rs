//! Which pages of a store are in memory.

use crate::frames::FrameRef;
use alloc::boxed::Box;
use alloc::vec::Vec;

/// A table for this many pages in a row, which is 4 MB of a store.
const LEAF: usize = 1024;

type Leaf = [Option<FrameRef>; LEAF];

/// Two steps from the number of a page to its memory. Parts of the store that nobody has read take
/// up next to nothing.
#[derive(Default)]
pub struct Pages(Vec<Option<Box<Leaf>>>);

fn place(page: u32) -> (usize, usize) {
    (page as usize / LEAF, page as usize % LEAF)
}

impl Pages {
    pub fn get(&self, page: u32) -> Option<FrameRef> {
        let (leaf, index) = place(page);
        self.0.get(leaf)?.as_ref()?[index]
    }

    /// Adds a page, or replaces it.
    pub fn set(&mut self, page: u32, frame: FrameRef) {
        let (leaf, index) = place(page);
        if leaf >= self.0.len() {
            self.0.resize_with(leaf + 1, || None);
        }
        self.0[leaf].get_or_insert_with(|| Box::new([None; LEAF]))[index] = Some(frame);
    }

    pub fn remove(&mut self, page: u32) -> Option<FrameRef> {
        let (leaf, index) = place(page);
        self.0.get_mut(leaf)?.as_mut()?[index].take()
    }

    /// All pages that are there, in order.
    pub fn iter(&self) -> impl Iterator<Item = FrameRef> {
        self.0.iter().flatten().flat_map(|leaf| leaf.iter().copied().flatten())
    }
}
