//! A tree of many small files, similar to what `npm install` leaves behind.

use crate::release;
use wci_files::file_system::{Error, FileSystem, New, Owner, Position, Result, Time};

const FILES_PER_DIRECTORY: u32 = 20;

fn owner(permissions: u32) -> Owner {
    Owner { permissions, owner: 1000, group: 1000 }
}

/// Most files are small, a few are large. On average, they have about 4 KB.
fn size(file: u32) -> usize {
    match file % 50 {
        0 => 60_000 + (file % 7) as usize * 1000,
        1..10 => 5000 + (file % 13) as usize * 300,
        _ => 200 + (file % 37) as usize * 50,
    }
}

fn content(file: u32, buffer: &mut [u8]) {
    let mut number = file.wrapping_mul(0x9e37_79b9) | 1;
    for bytes in buffer.chunks_mut(4) {
        number ^= number << 13;
        number ^= number >> 17;
        number ^= number << 5;
        bytes.copy_from_slice(&number.to_le_bytes()[..bytes.len()]);
    }
}

fn names(directory: u32) -> (String, String) {
    (format!("package-{}", directory / 10), format!("lib-{}", directory % 10))
}

/// Creates this many files, 20 in each directory, the way programs do: every path is looked up from
/// the top, and data is written in pieces of at most 16 KB. Returns the number of bytes.
pub fn write(fs: &dyn FileSystem, files: u32, now: Time) -> Result<u64> {
    let mut buffer = vec![0; 80_000];
    let mut total = 0;
    for directory in 0..files.div_ceil(FILES_PER_DIRECTORY) {
        let (package, lib) = names(directory);
        for (name, above) in [(&package, None), (&lib, Some(&package))] {
            let parent = match above {
                Some(above) => fs.lookup(fs.root(), above.as_bytes())?.0,
                None => fs.root(),
            };
            match fs.create(parent, name.as_bytes(), New::Directory, owner(0o755), now) {
                Ok(node) => fs.release(node),
                Err(Error::EXISTS) => {}
                Err(error) => return Err(error),
            }
            release(fs, parent);
        }
        let first = directory * FILES_PER_DIRECTORY;
        for file in first..files.min(first + FILES_PER_DIRECTORY) {
            let parent = open(fs, directory)?;
            let data = &mut buffer[..size(file)];
            content(file, data);
            let name = format!("file-{file}.js");
            let node = fs.create(parent, name.as_bytes(), New::File, owner(0o644), now)?;
            for (index, piece) in data.chunks(16 * 1024).enumerate() {
                let position = Position::At(index as u64 * 16 * 1024);
                fs.write(node, position, &mut &*piece, now)?;
            }
            fs.release(node);
            fs.release(parent);
            total += data.len() as u64;
        }
    }
    Ok(total)
}

fn open(fs: &dyn FileSystem, directory: u32) -> Result<u64> {
    let (package, lib) = names(directory);
    let (package, _) = fs.lookup(fs.root(), package.as_bytes())?;
    let found = fs.lookup(package, lib.as_bytes());
    fs.release(package);
    Ok(found?.0)
}

/// Reads all files back, and checks every byte. Returns the number of bytes.
pub fn read(fs: &dyn FileSystem, files: u32) -> Result<u64> {
    let (mut buffer, mut expected) = (vec![0; 80_000], vec![0; 80_000]);
    let mut total = 0;
    for file in 0..files {
        let parent = open(fs, file / FILES_PER_DIRECTORY)?;
        let found = fs.lookup(parent, format!("file-{file}.js").as_bytes());
        fs.release(parent);
        let (node, _) = found?;
        let size = fs.attributes(node)?.size as usize;
        let mut rest = &mut buffer[..size];
        fs.read(node, 0, &mut rest)?;
        fs.release(node);
        let expected = &mut expected[..self::size(file)];
        content(file, expected);
        if buffer[..size] != *expected {
            return Err(Error::IO);
        }
        total += size as u64;
    }
    Ok(total)
}
