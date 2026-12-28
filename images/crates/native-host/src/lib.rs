//! What a host has to provide, for an ordinary computer: stores in files.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use wci_files::Store;
use wci_files::file_system;
use wci_images::{Access, Error, Result, Storage};

/// Runs one of the library's futures. Here, everything waits by blocking its thread, so a future
/// is always ready when it returns.
pub fn now<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => unreachable!("nothing in this program waits asynchronously"),
    }
}

/// Stores are files in one folder.
#[derive(Clone)]
pub struct Folder(PathBuf);

impl Folder {
    pub fn new(path: &Path) -> Result<Self> {
        fs::create_dir_all(path).map_err(|error| failed(path, error))?;
        Ok(Folder(path.to_owned()))
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

fn failed(path: &Path, error: io::Error) -> Error {
    match error.kind() {
        ErrorKind::NotFound => Error::NotFound(path.display().to_string()),
        _ => Error::Storage(format!("{}: {error}", path.display())),
    }
}

impl Storage for Folder {
    type Store = FileStore;

    async fn open(&self, name: &str, access: Access) -> Result<FileStore> {
        let path = self.path(name);
        let mut options = OpenOptions::new();
        options.read(true);
        if access == Access::Write {
            options.write(true).create(true).truncate(false);
        }
        options.open(&path).map(FileStore).map_err(|error| failed(&path, error))
    }
}

pub struct FileStore(File);

impl FileStore {
    #[cfg(unix)]
    fn read_once(&self, position: u64, buffer: &mut [u8]) -> io::Result<usize> {
        std::os::unix::fs::FileExt::read_at(&self.0, buffer, position)
    }

    #[cfg(windows)]
    fn read_once(&self, position: u64, buffer: &mut [u8]) -> io::Result<usize> {
        std::os::windows::fs::FileExt::seek_read(&self.0, buffer, position)
    }

    #[cfg(unix)]
    fn write_once(&self, position: u64, data: &[u8]) -> io::Result<usize> {
        std::os::unix::fs::FileExt::write_at(&self.0, data, position)
    }

    #[cfg(windows)]
    fn write_once(&self, position: u64, data: &[u8]) -> io::Result<usize> {
        std::os::windows::fs::FileExt::seek_write(&self.0, data, position)
    }
}

fn storage_error(error: io::Error) -> file_system::Error {
    match error.kind() {
        ErrorKind::StorageFull => file_system::Error::NO_SPACE,
        _ => file_system::Error::IO,
    }
}

impl Store for FileStore {
    fn read(&self, position: u64, to: &mut [u8]) -> file_system::Result<usize> {
        let mut done = 0;
        while done < to.len() {
            match self.read_once(position + done as u64, &mut to[done..]) {
                Ok(0) => break,
                Ok(length) => done += length,
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) => return Err(storage_error(error)),
            }
        }
        Ok(done)
    }

    fn write(&self, position: u64, from: &[u8]) -> file_system::Result<()> {
        let mut done = 0;
        while done < from.len() {
            done +=
                self.write_once(position + done as u64, &from[done..]).map_err(storage_error)?;
        }
        Ok(())
    }

    fn size(&self) -> file_system::Result<u64> {
        Ok(self.0.metadata().map_err(storage_error)?.len())
    }

    fn resize(&self, size: u64) -> file_system::Result<()> {
        self.0.set_len(size).map_err(storage_error)
    }

    fn flush(&self) -> file_system::Result<()> {
        self.0.sync_data().map_err(storage_error)
    }
}
