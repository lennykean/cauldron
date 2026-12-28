use crate::decompress::{Compression, Decompressor};
use crate::tree_builder::TreeBuilder;
use crate::{Digest, Result};
use wci_files::Tree;
use wci_tar::Scanner;

/// Takes a layer apart while it arrives: undoes its compression, and notes which files are in it
/// and where.
///
/// The caller decides when to do how much. Between two steps, it can write the last piece of the
/// archive to the disk, and hand it to somebody who computes the digest.
pub struct Unpacker {
    decompressor: Decompressor,
    /// The layer as it arrived. What is before `used` is done.
    input: Vec<u8>,
    used: usize,
    output: Box<[u8]>,
    filled: usize,
    /// The caller has got the output, so there is room for the next piece.
    is_taken: bool,
    scanner: Scanner,
    files: TreeBuilder,
    size: u64,
}

impl Default for Unpacker {
    fn default() -> Self {
        Unpacker {
            decompressor: Decompressor::Undecided { verify: false },
            input: Vec::new(),
            used: 0,
            output: vec![0; Self::PIECE].into(),
            filled: 0,
            is_taken: false,
            scanner: Scanner::new(),
            files: TreeBuilder::default(),
            size: 0,
        }
    }
}

impl Unpacker {
    /// The size of all pieces but the last. Each write to a browser's storage has a fixed cost, so
    /// they are not small. They should also fit into the CPU's cache.
    pub const PIECE: usize = 1 << 20;

    /// For a layer whose digest nobody knows. Then only the checksums of the compression can tell
    /// that it is damaged.
    pub fn with_checksums() -> Self {
        let decompressor = Decompressor::Undecided { verify: true };
        Unpacker { decompressor, ..Unpacker::default() }
    }

    /// Returns room for the next `size` bytes of the layer. The caller has to fill it.
    pub fn room(&mut self, size: usize) -> &mut [u8] {
        self.input.drain(..self.used);
        self.used = 0;
        let start = self.input.len();
        self.input.resize(start + size, 0);
        &mut self.input[start..]
    }

    /// Returns the next piece of the archive, or nothing if it needs more of the layer first.
    /// `last` means that nothing else will come.
    pub fn next(&mut self, last: bool) -> Result<Option<&[u8]>> {
        if std::mem::take(&mut self.is_taken) {
            self.filled = 0;
        }
        while self.filled < self.output.len() {
            let (input, output) = (&self.input[self.used..], &mut self.output[self.filled..]);
            match self.decompressor.decode(input, output, last)? {
                (0, 0) if last && self.filled > 0 => break,
                (0, 0) => return Ok(None),
                (used, made) => {
                    self.used += used;
                    self.filled += made;
                }
            }
        }
        self.is_taken = true;
        let piece = &self.output[..self.filled];
        self.size += piece.len() as u64;
        self.scanner.read(piece, &mut self.files)?;
        Ok(Some(piece))
    }

    /// What the last call of `next` returned.
    pub fn piece(&self) -> &[u8] {
        &self.output[..self.filled]
    }

    /// How the layer was compressed. Known as soon as there was a piece.
    pub fn compression(&self) -> Compression {
        self.decompressor.compression()
    }

    /// Checks that the layer is complete, and returns the index of its files. `digest` is that of
    /// the archive.
    pub fn finish(mut self, digest: Digest) -> Result<Unpacked> {
        self.decompressor.finish(&self.input[self.used..])?;
        self.scanner.finish()?;
        self.files.remove_leftovers();
        Ok(Unpacked { size: self.size, index: self.files.write(&[digest])? })
    }
}

pub struct Unpacked {
    /// The size of the archive.
    pub size: u64,
    pub index: Vec<u8>,
}

/// Combines the indexes of an image's layers into the index of the image.
#[derive(Default)]
pub struct Merger {
    files: TreeBuilder,
    layers: Vec<Digest>,
}

impl Merger {
    /// Puts the next layer on top. `index` is what [`Unpacker::finish`] returned.
    pub fn add(&mut self, index: Vec<u8>) -> Result<()> {
        let layer = Tree::open(index)?;
        self.files.apply(&layer, self.layers.len() as u32)?;
        // A layer without any data does not say which one it is, and nobody will need to know.
        self.layers.push(layer.layers().first().map_or(Digest([0; 32]), |digest| Digest(*digest)));
        Ok(())
    }

    pub fn finish(&self) -> Result<Vec<u8>> {
        self.files.write(&self.layers)
    }
}
