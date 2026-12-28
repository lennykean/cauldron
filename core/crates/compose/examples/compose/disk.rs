//! The files of this computer. The real Docker sees them under the same paths.

use futures::future::{FutureExt, LocalBoxFuture, ready};
use std::fs::DirEntry;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::rc::Rc;
use wci_api::files::{FileEntry, FileType};
use wci_api::projects::Reference;
use wci_compose::api::{Origin, Place, Places};
use wci_compose::docker::{Client, Result};
use wci_compose::files::{Files, Kind};

pub struct Disk;

impl Files for Disk {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
        ready(std::fs::read(path)).boxed_local()
    }

    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
        let kind = std::fs::metadata(path).ok().map(|details| match () {
            () if details.is_dir() => Kind::Folder,
            () if details.is_file() => Kind::File,
            () => Kind::Other,
        });
        ready(kind).boxed_local()
    }

    fn entries<'a>(&'a self, folder: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<FileEntry>>> {
        ready(entries(folder)).boxed_local()
    }
}

fn entries(folder: &str) -> io::Result<Vec<FileEntry>> {
    let read = |entry: io::Result<DirEntry>| {
        let entry = entry?;
        // This does not follow links.
        let details = entry.metadata()?;
        let target = std::fs::read_link(entry.path()).ok();
        let at_target = || std::fs::metadata(entry.path()).ok().map(|it| kind_of(it.file_type()));
        Ok(FileEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            kind: kind_of(details.file_type()),
            size: details.size(),
            mode: details.mode() & 0o7777,
            user: details.uid(),
            group: details.gid(),
            modified: details.mtime() * 1000 + details.mtime_nsec() / 1_000_000,
            ino: Some(details.ino()),
            target_type: target.is_some().then(at_target),
            target: target.map(|path| path.to_string_lossy().into_owned()),
        })
    };
    std::fs::read_dir(folder)?.map(read).collect()
}

fn kind_of(kind: std::fs::FileType) -> FileType {
    match () {
        () if kind.is_dir() => FileType::Directory,
        () if kind.is_symlink() => FileType::Symlink,
        () if kind.is_file() => FileType::File,
        () if kind.is_socket() => FileType::Socket,
        () if kind.is_fifo() => FileType::Pipe,
        () => FileType::Device,
    }
}

impl Place for Disk {}

impl Places for Disk {
    fn place(
        &self,
        _docker: &Client,
        _reference: &Reference,
    ) -> LocalBoxFuture<'static, Result<Rc<dyn Place>>> {
        ready(Ok(Rc::new(Disk) as Rc<dyn Place>)).boxed_local()
    }

    fn describe(&self, origin: &Origin) -> Option<Reference> {
        Some(Reference {
            folder: origin.folder.clone(),
            directory: Some(origin.folder.clone()),
            files: origin.files.clone(),
            env_files: origin.env_files.clone(),
            ..Reference::default()
        })
    }
}
