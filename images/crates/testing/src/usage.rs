//! Writes down everything about the files in a file system, and uses it the way a kernel would.

use std::collections::BTreeMap;
use std::fmt::Write;
use wci_files::file_system::{Error, FileSystem, Kind, Node, Result, device_parts};
use wci_images::Hasher;

/// Gets the path, the node and the type of a file.
pub type Visit<'a> = dyn FnMut(&[u8], Node, Kind) -> Result<()> + 'a;

/// How much [`read_everything`] read.
#[derive(Clone, Copy, Debug, Default)]
pub struct Totals {
    pub files: u64,
    pub bytes: u64,
}

/// Follows a path from the top directory, including symlinks. The caller has to release the node.
pub fn find(fs: &dyn FileSystem, path: &[u8]) -> Result<Node> {
    let mut left: Vec<Vec<u8>> = path.rsplit(|&byte| byte == b'/').map(<[u8]>::to_vec).collect();
    let mut current = fs.root();
    let mut links = 0;
    while let Some(name) = left.pop() {
        if name.is_empty() {
            continue;
        }
        let found = fs.lookup(current, &name);
        let (node, kind) = found.inspect_err(|_| release(fs, current))?;
        if kind != Kind::Symlink {
            release(fs, current);
            current = node;
            continue;
        }
        let mut target = vec![0; 4096];
        let len = fs.read_link(node, &mut target);
        release(fs, node);
        links += 1;
        if links > 40 {
            release(fs, current);
            return Err(Error::TOO_MANY_LINKS);
        }
        target.truncate(len?);
        if target.starts_with(b"/") {
            release(fs, current);
            current = fs.root();
        }
        left.extend(target.rsplit(|&byte| byte == b'/').map(<[u8]>::to_vec));
    }
    Ok(current)
}

/// Ends one use of a file. The top directory is always in use.
pub fn release(fs: &dyn FileSystem, node: Node) {
    if node != fs.root() {
        fs.release(node);
    }
}

/// Calls `visit` with the path and node of everything below the top directory, in a fixed order.
pub fn walk(fs: &dyn FileSystem, visit: &mut Visit) -> Result<()> {
    let mut path = Vec::new();
    // For each open directory: its node, the length of its path, and the last name seen.
    let mut way: Vec<(Node, usize, Vec<u8>)> = vec![(fs.root(), 0, Vec::new())];
    while let Some((directory, length, last)) = way.last_mut() {
        path.truncate(*length);
        let mut next = None;
        fs.list(*directory, last, &mut |entry| {
            next = Some((entry.name.to_vec(), entry.node, entry.kind));
            false
        })?;
        let Some((name, node, kind)) = next else {
            way.pop();
            continue;
        };
        path.push(b'/');
        path.extend_from_slice(&name);
        *last = name;
        visit(&path, node, kind)?;
        if kind == Kind::Directory {
            way.push((node, path.len(), Vec::new()));
        }
    }
    Ok(())
}

/// Reads a file from start to end, and passes its data on.
pub fn read_file(
    fs: &dyn FileSystem,
    node: Node,
    buffer: &mut [u8],
    pass_on: &mut dyn FnMut(&[u8]),
) -> Result<u64> {
    let size = buffer.len();
    let mut position = 0;
    loop {
        let mut rest = &mut *buffer;
        fs.read(node, position, &mut rest)?;
        let len = size - rest.len();
        if len == 0 {
            return Ok(position);
        }
        pass_on(&buffer[..len]);
        position += len as u64;
    }
}

/// Reads every file from start to end, each one once. `pass_on` gets the data.
pub fn read_everything(
    fs: &dyn FileSystem,
    buffer: &mut [u8],
    pass_on: &mut dyn FnMut(&[u8]),
) -> Result<Totals> {
    let mut totals = Totals::default();
    let mut seen = BTreeMap::new();
    walk(fs, &mut |_, node, kind| {
        if kind == Kind::File && seen.insert(node, ()).is_none() {
            totals.files += 1;
            totals.bytes += read_file(fs, node, buffer, pass_on)?;
        }
        Ok(())
    })?;
    Ok(totals)
}

/// Reads small pieces from random files, the way programs do when they start.
pub fn read_randomly(fs: &dyn FileSystem, reads: u32, size: usize) -> Result<()> {
    let mut files = Vec::new();
    walk(fs, &mut |_, node, kind| {
        if kind == Kind::File {
            files.push((node, fs.attributes(node)?.size));
        }
        Ok(())
    })?;
    files.retain(|(_, size)| *size > 0);
    let mut buffer = vec![0; size];
    let mut random = 0x9e37_79b9_7f4a_7c15_u64;
    for _ in 0..reads {
        random ^= random << 13;
        random ^= random >> 7;
        random ^= random << 17;
        let (node, length) = files[(random >> 32) as usize % files.len()];
        // Programs are loaded in pages, which start at multiples of the page size.
        let page = random % length.div_ceil(size as u64);
        fs.read(node, page * size as u64, &mut &mut buffer[..])?;
    }
    Ok(())
}

/// Looks up every path from the top, one name at a time. Returns how many names that were.
pub fn look_up_everything(fs: &dyn FileSystem) -> Result<u64> {
    let mut paths = Vec::new();
    walk(fs, &mut |path, _, _| {
        paths.push(path.to_vec());
        Ok(())
    })?;
    let mut lookups = 0;
    for path in &paths {
        let mut node = fs.root();
        for name in path[1..].split(|&byte| byte == b'/') {
            let (next, _) = fs.lookup(node, name)?;
            release(fs, node);
            node = next;
            lookups += 1;
        }
        release(fs, node);
    }
    Ok(lookups)
}

/// All extended attributes of a file: names and values.
pub fn extended(fs: &dyn FileSystem, node: Node) -> Result<BTreeMap<Vec<u8>, Vec<u8>>> {
    let mut names = Vec::new();
    fs.list_extended(node, &mut |name| names.push(name.to_vec()))?;
    let value = |name: &[u8]| {
        let mut value = vec![0; fs.read_extended(node, name, &mut [])?];
        fs.read_extended(node, name, &mut value).map(|_| value)
    };
    names.into_iter().map(|name| value(&name).map(|value| (name, value))).collect()
}

/// Returns one line of JSON for each path, with everything there is to know about it.
///
/// Paths are bytes, but JSON only has text. Each byte becomes the character with the same number.
pub fn describe(fs: &dyn FileSystem) -> Result<String> {
    let mut out = String::new();
    let mut buffer = vec![0; 1 << 18];
    let mut digests = BTreeMap::new();
    walk(fs, &mut |path, node, kind| {
        let a = fs.attributes(node)?;
        let name = match kind {
            Kind::File => "file",
            Kind::Directory => "directory",
            Kind::Symlink => "symlink",
            Kind::CharDevice => "character device",
            Kind::BlockDevice => "block device",
            Kind::Pipe => "pipe",
            Kind::Socket => "socket",
        };
        let _ = write!(
            out,
            r#"{{"path":{},"node":{node},"type":"{name}","mode":{},"owner":{},"group":{},"links":{},"modified":{}"#,
            quote(path),
            a.permissions,
            a.owner,
            a.group,
            a.links,
            a.modified.div_euclid(1_000_000_000),
        );
        match kind {
            Kind::File => {
                if let std::collections::btree_map::Entry::Vacant(entry) = digests.entry(node) {
                    let mut hasher = Hasher::default();
                    let size = read_file(fs, node, &mut buffer, &mut |data| hasher.update(data))?;
                    if size != a.size {
                        return Err(Error::IO);
                    }
                    entry.insert(hasher.finish().hex());
                }
                let _ = write!(out, r#","size":{},"sha256":"{}""#, a.size, digests[&node]);
            }
            Kind::Symlink => {
                let mut target = vec![0; a.size as usize];
                fs.read_link(node, &mut target)?;
                let _ = write!(out, r#","target":{}"#, quote(&target));
            }
            Kind::CharDevice | Kind::BlockDevice => {
                let (major, minor) = device_parts(a.device);
                let _ = write!(out, r#","device":"{major}:{minor}""#);
            }
            Kind::Directory | Kind::Pipe | Kind::Socket => {}
        }
        let xattrs = extended(fs, node)?;
        if !xattrs.is_empty() {
            let xattrs = xattrs.iter().map(|(name, value)| [quote(name), quote(value)].join(":"));
            let _ = write!(out, r#","xattrs":{{{}}}"#, xattrs.collect::<Vec<_>>().join(","));
        }
        out.push_str("}\n");
        Ok(())
    })?;
    Ok(out)
}

fn quote(bytes: &[u8]) -> String {
    let text: String = bytes.iter().map(|&byte| byte as char).collect();
    serde_json::Value::from(text).to_string()
}
