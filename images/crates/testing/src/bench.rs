//! Small-file and shared-volume benchmarks, identical natively and in Chrome.

use wci_files::file_system::{Error, FileSystem, New, Node, Owner, Position, Result};

const DIR_OWNER: Owner = Owner { permissions: 0o755, owner: 0, group: 0 };
const FILE_OWNER: Owner = Owner { permissions: 0o644, owner: 0, group: 0 };
const DIRS: u32 = 100;

/// Deterministic small payload (256..1024 bytes) unique to `index`.
fn payload(index: u32, out: &mut Vec<u8>) {
    let len = 256 + ((index as usize * 37) % 769);
    out.clear();
    out.reserve(len);
    let mut x = (index as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ 0x55aa_55aa_55aa_55aa;
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.extend_from_slice(&x.to_le_bytes());
    }
    out.truncate(len);
}

/// Writes `count` small files across 100 directories. Returns total bytes written.
pub fn write_small_files(fs: &dyn FileSystem, count: u32) -> Result<u64> {
    let root = fs.root();
    let mut dirs = Vec::with_capacity(DIRS as usize);
    for d in 0..DIRS {
        let name = format!("d{d:02}");
        let dir = fs.create(root, name.as_bytes(), New::Directory, DIR_OWNER, d as i64 + 1)?;
        dirs.push(dir);
    }
    let mut data = Vec::with_capacity(1024);
    let mut total_bytes = 0u64;
    for i in 0..count {
        let dir = dirs[(i % DIRS) as usize];
        let name = format!("f{i:05}");
        let node = fs.create(dir, name.as_bytes(), New::File, FILE_OWNER, i as i64 + 100)?;
        payload(i, &mut data);
        let mut slice = data.as_slice();
        let written = fs.write(node, Position::At(0), &mut slice, i as i64 + 100)?.end;
        if written != data.len() as u64 {
            return Err(Error::IO);
        }
        fs.release(node);
        total_bytes += written;
    }
    for dir in dirs {
        fs.release(dir);
    }
    Ok(total_bytes)
}

/// Looks up, reads back, and verifies every byte of all `count` small files.
pub fn read_small_files(fs: &dyn FileSystem, count: u32) -> Result<u64> {
    let root = fs.root();
    let mut dirs = Vec::with_capacity(DIRS as usize);
    for d in 0..DIRS {
        let name = format!("d{d:02}");
        let (dir, _) = fs.lookup(root, name.as_bytes())?;
        dirs.push(dir);
    }
    let mut expected = Vec::with_capacity(1024);
    let mut buf = vec![0u8; 2048];
    let mut total_bytes = 0u64;
    for i in 0..count {
        let dir = dirs[(i % DIRS) as usize];
        let name = format!("f{i:05}");
        let (node, _) = fs.lookup(dir, name.as_bytes())?;
        let buf_len = buf.len();
        let mut rest = &mut buf[..];
        fs.read(node, 0, &mut rest)?;
        let len = buf_len - rest.len();
        fs.release(node);
        payload(i, &mut expected);
        if &buf[..len] != expected.as_slice() {
            return Err(Error::IO);
        }
        total_bytes += len as u64;
    }
    for dir in dirs {
        fs.release(dir);
    }
    Ok(total_bytes)
}

/// Runs `count` minimal round-trip requests (`attributes(root)`).
pub fn bench_attributes(fs: &dyn FileSystem, count: u32) -> Result<()> {
    let root = fs.root();
    for _ in 0..count {
        let _ = fs.attributes(root)?;
    }
    Ok(())
}

/// Runs `count` reads of `size` bytes from `node` at offset 0.
pub fn bench_read(fs: &dyn FileSystem, node: Node, count: u32, size: usize) -> Result<()> {
    let mut buf = vec![0u8; size];
    for _ in 0..count {
        let mut rest = &mut buf[..];
        fs.read(node, 0, &mut rest)?;
    }
    Ok(())
}
