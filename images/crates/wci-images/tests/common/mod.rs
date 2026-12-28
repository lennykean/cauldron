//! Builds small images in memory. The archives come from the `tar` crate, not from our own code.

#![allow(dead_code)] // Each test file uses only some of this.

pub mod cached;
pub mod disk;

use flate2::{Compression, write::GzEncoder};
use std::io::Write;
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use wci_files::file_system::{Attributes, Error as Errno, FileSystem, Node};
use wci_images::*;

/// Runs a future that never has to wait, which is the case for everything in memory.
pub fn now<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("the future is waiting for something"),
    }
}

/// The contents of a layer. Each method adds one entry.
pub struct Tar(tar::Builder<Vec<u8>>);

impl Tar {
    pub fn new() -> Self {
        Tar(tar::Builder::new(Vec::new()))
    }

    pub fn header(kind: tar::EntryType, mode: u32) -> tar::Header {
        let mut header = tar::Header::new_ustar();
        header.set_entry_type(kind);
        header.set_mode(mode);
        header.set_uid(0);
        header.set_gid(0);
        header.set_mtime(1_700_000_000);
        header.set_size(0);
        header
    }

    pub fn entry(mut self, mut header: tar::Header, path: &str, data: &[u8]) -> Self {
        header.set_size(data.len() as u64);
        self.0.append_data(&mut header, path, data).unwrap();
        self
    }

    pub fn file(self, path: &str, data: &str) -> Self {
        self.entry(Self::header(tar::EntryType::Regular, 0o644), path, data.as_bytes())
    }

    pub fn directory(self, path: &str, mode: u32) -> Self {
        self.entry(Self::header(tar::EntryType::Directory, mode), path, b"")
    }

    fn link(mut self, kind: tar::EntryType, path: &str, target: &str) -> Self {
        self.0.append_link(&mut Self::header(kind, 0o644), path, target).unwrap();
        self
    }

    pub fn symlink(self, path: &str, target: &str) -> Self {
        self.link(tar::EntryType::Symlink, path, target)
    }

    pub fn hard_link(self, path: &str, target: &str) -> Self {
        self.link(tar::EntryType::Link, path, target)
    }

    /// Puts PAX records in front of the next entry.
    pub fn pax(mut self, records: &[(&str, &[u8])]) -> Self {
        self.0.append_pax_extensions(records.iter().copied()).unwrap();
        self
    }

    pub fn finish(self) -> Vec<u8> {
        self.0.into_inner().unwrap()
    }
}

pub fn gzip(data: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).unwrap();
    encoder.finish().unwrap()
}

/// Unpacks a layer that arrives in pieces of this size, as `machine/src/images/worker.ts` does.
/// Returns its archive, and the index of its files.
pub fn unpack(layer: &[u8], size: usize) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut unpacker = Unpacker::default();
    let mut archive = Vec::new();
    for piece in layer.chunks(size) {
        unpacker.room(piece.len()).copy_from_slice(piece);
        while let Some(data) = unpacker.next(false)? {
            archive.extend_from_slice(data);
        }
    }
    while let Some(data) = unpacker.next(true)? {
        archive.extend_from_slice(data);
    }
    let Unpacked { size, index } = unpacker.finish(Digest::of(&archive))?;
    assert_eq!(size, archive.len() as u64);
    Ok((archive, index))
}

/// Puts an image with these layers into storage, and returns its ID.
pub fn add_image(storage: &impl Storage, layers: &[Vec<u8>]) -> Result<Digest> {
    let mut merger = Merger::default();
    let mut id = Digest::of(b"");
    for layer in layers {
        let (archive, index) = unpack(layer, 1000)?;
        let digest = Digest::of(&archive);
        write(storage, &archive_name(&digest), &archive);
        merger.add(index)?;
        // Any number will do, if it is another one for other layers.
        id = Digest::of(format!("{id} {digest}").as_bytes());
    }
    write(storage, &index_name(&id), &merger.finish()?);
    Ok(id)
}

fn write(storage: &impl Storage, name: &str, data: &[u8]) {
    now(storage.open(name, Access::Write)).unwrap().write(0, data).unwrap();
}

/// The merged files of some layers.
pub fn image(layers: &[Vec<u8>]) -> Result<ImageFs<<Memory as Storage>::Store>> {
    let storage = Memory::default();
    let id = add_image(&storage, layers)?;
    now(open(&storage, &id))
}

pub fn stack(layers: Vec<Tar>) -> ImageFs<<Memory as Storage>::Store> {
    image(&layers.into_iter().map(Tar::finish).collect::<Vec<_>>()).unwrap()
}

/// Puts an image with some layers into storage.
pub fn stack_in<S: Storage>(storage: S, layers: Vec<Tar>) -> (S, Digest) {
    let id = add_image(&storage, &layers.into_iter().map(Tar::finish).collect::<Vec<_>>()).unwrap();
    (storage, id)
}

/// All paths, separated by spaces.
pub fn paths(fs: &dyn FileSystem) -> String {
    let mut out = Vec::new();
    wci_testing::walk(fs, &mut |path, _, _| {
        out.push(String::from_utf8_lossy(path).into_owned());
        Ok(())
    })
    .unwrap();
    out.join(" ")
}

pub fn find(fs: &dyn FileSystem, path: &str) -> Result<Node, Errno> {
    wci_testing::find(fs, path.as_bytes())
}

pub fn attributes(fs: &dyn FileSystem, path: &str) -> Attributes {
    fs.attributes(find(fs, path).unwrap()).unwrap()
}

/// The contents of a file.
pub fn text(fs: &dyn FileSystem, path: &str) -> String {
    let mut out = Vec::new();
    let node = find(fs, path).unwrap();
    wci_testing::read_file(fs, node, &mut [0; 100], &mut |data| out.extend_from_slice(data))
        .unwrap();
    String::from_utf8(out).unwrap()
}

/// The target of a symlink in the top directory.
pub fn target(fs: &dyn FileSystem, name: &str) -> Vec<u8> {
    let (node, _) = fs.lookup(fs.root(), name.as_bytes()).unwrap();
    let mut target = vec![0; 1000];
    let len = fs.read_link(node, &mut target).unwrap();
    target.truncate(len);
    target
}
