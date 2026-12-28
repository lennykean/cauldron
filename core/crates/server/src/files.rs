//! Stores as ordinary files in a folder.

use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use wci_core::host::{Access, Storage, StorageError, Store};
use wci_stand_ins::{MemoryStorage, MemoryStore};

pub struct FileStorage(PathBuf);

/// Files, or only memory.
pub enum AnyStorage {
    Files(FileStorage),
    Memory(MemoryStorage),
}

pub enum AnyStore {
    File(File),
    Memory(MemoryStore),
}

fn failed(error: std::io::Error) -> StorageError {
    StorageError(error.to_string())
}

impl FileStorage {
    pub fn new(folder: &Path) -> Result<Self, String> {
        fs::create_dir_all(folder).map_err(|error| format!("{}: {error}", folder.display()))?;
        Ok(FileStorage(folder.into()))
    }
}

impl Storage for AnyStorage {
    type Store = AnyStore;

    async fn open(&self, name: &str, access: Access) -> Result<AnyStore, StorageError> {
        let FileStorage(folder) = match self {
            AnyStorage::Files(files) => files,
            AnyStorage::Memory(memory) => {
                return memory.open(name, access).await.map(AnyStore::Memory);
            }
        };
        let is_writable = access == Access::Write;
        let mut options = File::options();
        let options = options.read(true).write(is_writable).create(is_writable).truncate(false);
        let file = options.open(folder.join(name)).map_err(failed)?;
        // So that two engines never use the same folder.
        if is_writable {
            file.try_lock().map_err(|error| StorageError(format!("{name} is in use: {error}")))?;
        }
        Ok(AnyStore::File(file))
    }

    async fn delete(&self, name: &str) -> Result<(), StorageError> {
        match self {
            AnyStorage::Memory(memory) => memory.delete(name).await,
            AnyStorage::Files(FileStorage(folder)) => match fs::remove_file(folder.join(name)) {
                Err(error) if error.kind() != ErrorKind::NotFound => Err(failed(error)),
                _ => Ok(()),
            },
        }
    }

    async fn list(&self) -> Result<Vec<String>, StorageError> {
        match self {
            AnyStorage::Memory(memory) => memory.list().await,
            AnyStorage::Files(FileStorage(folder)) => fs::read_dir(folder)
                .and_then(|entries| {
                    let name = |entry: fs::DirEntry| entry.file_name().to_string_lossy().into();
                    entries.map(|entry| entry.map(name)).collect()
                })
                .map_err(failed),
        }
    }

    async fn used(&self) -> Result<u64, StorageError> {
        match self {
            AnyStorage::Memory(memory) => memory.used().await,
            AnyStorage::Files(FileStorage(folder)) => fs::read_dir(folder)
                .and_then(|entries| {
                    entries.map(|entry| entry?.metadata().map(|about| about.len())).sum()
                })
                .map_err(failed),
        }
    }
}

impl Store for AnyStore {
    fn read(&self, position: u64, buffer: &mut [u8]) -> Result<usize, StorageError> {
        let mut file = match self {
            AnyStore::File(file) => file,
            AnyStore::Memory(memory) => return memory.read(position, buffer),
        };
        file.seek(SeekFrom::Start(position)).map_err(failed)?;
        let mut length = 0;
        while length < buffer.len() {
            match file.read(&mut buffer[length..]).map_err(failed)? {
                0 => break,
                count => length += count,
            }
        }
        Ok(length)
    }

    fn write(&self, position: u64, data: &[u8]) -> Result<(), StorageError> {
        let mut file = match self {
            AnyStore::File(file) => file,
            AnyStore::Memory(memory) => return memory.write(position, data),
        };
        file.seek(SeekFrom::Start(position)).and_then(|_| file.write_all(data)).map_err(failed)
    }

    fn size(&self) -> Result<u64, StorageError> {
        match self {
            AnyStore::File(file) => file.metadata().map(|data| data.len()).map_err(failed),
            AnyStore::Memory(memory) => memory.size(),
        }
    }

    fn resize(&self, size: u64) -> Result<(), StorageError> {
        match self {
            AnyStore::File(file) => file.set_len(size).map_err(failed),
            AnyStore::Memory(memory) => memory.resize(size),
        }
    }

    fn flush(&self) -> Result<(), StorageError> {
        match self {
            AnyStore::File(file) => file.sync_data().map_err(failed),
            AnyStore::Memory(memory) => memory.flush(),
        }
    }
}
