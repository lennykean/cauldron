//! What the engine does with files: `docker cp`, `export`, `diff` and `commit`, and what
//! the editor does.
//!
//! This runs on a worker of its own, the files worker, which can wait for the disk like a
//! program does. It sees files through a [`View`]: those of a container with its volumes, or
//! those of a volume. A view does not depend on whether the container runs. Like in Docker,
//! it does not have what is mounted only while it does, such as `/proc`.
//!
//! JavaScript opens a view, uses one method on it, and closes it. Whatever is long goes in
//! pieces: the method only begins, and `next` and `take` do the rest. Only one thread calls
//! this, so all of it is simple.

mod pack;
mod unpack;

use crate::abi::*;
use crate::file_system::{Attributes, Kind, Node, Owner, Time};
use crate::followers::{Changed, Entries, EntryKind, Follower, MAX_ENTRIES};
use crate::mounts::{self, How, Location, Mount, Mounts};
use crate::names::{self, Existing};
use crate::paths::{self, Found, LastLink};
use crate::process::HOST;
use crate::sync::Lock;
use crate::thread::Thread;
use crate::{Error, Result, heap, host, storage};
use alloc::boxed::Box;
use alloc::string::String;
use alloc::sync::Arc;
use alloc::vec::{IntoIter, Vec};
use core::ptr;
use core::slice::{from_raw_parts, from_raw_parts_mut};
use pack::Pack;
use unpack::{Replace, Unpack};

/// The files of a container or a volume.
struct View {
    /// What JavaScript is doing. It goes away before the mounts, because it uses files.
    job: Job,
    /// The mounts whose changes it wants to hear about.
    followed: Vec<(Arc<Mount>, Follower)>,
    mounts: Tree,
    /// The number of what is at the top, see storage.rs.
    top: u32,
    /// Says more about an error than its number.
    problem: String,
}

enum Job {
    Nothing,
    /// The answer, as far as it was not fetched yet.
    Answer {
        bytes: Vec<u8>,
        at: usize,
    },
    Pack(Box<Pack>),
    Unpack(Box<Unpack>),
    Replace(Replace),
}

/// Mounts that no container has.
struct Tree(&'static Mounts);

impl Tree {
    fn new() -> Self {
        Tree(Box::leak(Box::new(Mounts::NEW)))
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        self.0.clear();
        drop(unsafe { Box::from_raw(ptr::from_ref(self.0).cast_mut()) });
    }
}

impl View {
    fn walk(&self, path: &[u8], last_link: LastLink) -> Result<Found> {
        paths::walk(&HOST, &self.mounts.0.root(), path, last_link)
    }

    /// Finds a file. As in Docker, a symlink at the end is followed only if a slash comes after
    /// it.
    fn find(&self, path: &[u8]) -> Result<Location> {
        self.walk(path, LastLink::Keep)?.file.ok_or(Error(ENOENT))
    }

    /// Finds a directory in which something is going to change.
    fn find_directory(&self, path: &[u8]) -> Result<Location> {
        let found = self.walk(path, LastLink::Follow)?.file.ok_or(Error(ENOENT))?;
        if found.kind != Kind::Directory {
            return Err(Error(ENOTDIR));
        }
        found.check_writable()?;
        Ok(found)
    }

    fn answer(&mut self, bytes: Vec<u8>) {
        self.job = Job::Answer { bytes, at: 0 };
    }

    fn next(&mut self, to: &mut [u8]) -> Result<usize> {
        match &mut self.job {
            Job::Answer { bytes, at } => {
                let rest = &bytes[*at..];
                let count = rest.len().min(to.len());
                to[..count].copy_from_slice(&rest[..count]);
                *at += count;
                Ok(count)
            }
            Job::Pack(pack) => pack.next(to),
            _ => Err(Error(EINVAL)),
        }
    }

    fn take(&mut self, from: &[u8]) -> Result<()> {
        match &mut self.job {
            Job::Unpack(unpack) => unpack.take(from, &mut self.problem),
            Job::Replace(replace) => replace.take(from),
            _ => Err(Error(EINVAL)),
        }
    }

    fn finish(&mut self) -> Result<()> {
        match core::mem::replace(&mut self.job, Job::Nothing) {
            Job::Unpack(unpack) => unpack.finish(&mut self.problem),
            Job::Replace(replace) => replace.finish(&self.mounts.0.root()),
            _ => Err(Error(EINVAL)),
        }
    }
}

fn now() -> Time {
    host::now(CLOCK_REALTIME)
}

/// The names of everything in a directory.
fn names_in(directory: &Location) -> Result<IntoIter<Box<[u8]>>> {
    let mut names: Vec<Box<[u8]>> = Vec::new();
    directory.list(directory.node, b"", &mut |entry| {
        names.push(entry.name.into());
        true
    })?;
    Ok(names.into_iter())
}

/// Removes a file, or a directory with everything in it. `file` is what has the name now.
fn remove_all(directory: &Location, name: &[u8], file: Location) -> Result<()> {
    /// A directory that is being emptied.
    struct Level {
        directory: Location,
        name: Box<[u8]>,
        names: IntoIter<Box<[u8]>>,
    }
    directory.check_writable()?;
    let check = |file: &Location| if file.is_same_mount(directory) { Ok(()) } else { Err(Error(EBUSY)) };
    let remove =
        |from: &Location, name: &[u8], is_directory| from.remove(from.node, name, is_directory, now());
    check(&file)?;
    if file.kind != Kind::Directory {
        return remove(directory, name, false);
    }
    let mut levels = Vec::new();
    levels.push(Level { names: names_in(&file)?, directory: file, name: name.into() });
    while let Some(level) = levels.last_mut() {
        let Some(name) = level.names.next() else {
            let Some(Level { name, .. }) = levels.pop() else { break };
            remove(levels.last().map_or(directory, |above| &above.directory), &name, true)?;
            continue;
        };
        match level.directory.child(&name) {
            // Somebody else was faster.
            Err(Error(ENOENT)) => {}
            Err(error) => return Err(error),
            Ok(file) => {
                check(&file)?;
                if file.kind == Kind::Directory {
                    let names = names_in(&file)?;
                    levels.push(Level { directory: file, name, names });
                } else {
                    remove(&level.directory, &name, false)?;
                }
            }
        }
    }
    Ok(())
}

// --- Views ----------------------------------------------------------------------------

static VIEWS: Lock<Vec<Option<Box<View>>>> = Lock::new(Vec::new());

/// The files worker as a thread. Like that of the disk, it has no process.
static THREAD: Thread = Thread::NEW;
const STACK_SIZE: usize = 256 * 1024;

/// Prepares the thread for `attach`: writes its address there, and the top of its stack.
#[unsafe(export_name = "host.prepare_files")]
extern "C" fn prepare_files(to: &mut [*const u8; 2]) -> i32 {
    if THREAD.stack.get().is_null() {
        match heap::allocate(STACK_SIZE) {
            Ok(stack) => THREAD.stack.set(stack),
            Err(error) => return -error.0,
        }
    }
    *to = [(&raw const THREAD).cast(), unsafe { THREAD.stack.get().add(STACK_SIZE) }];
    0
}

fn with_view<R>(number: u32, act: impl FnOnce(&mut View) -> Result<R>) -> Result<R> {
    let mut views = VIEWS.lock();
    let view = views.get_mut((number as usize).wrapping_sub(1)).and_then(Option::as_mut);
    act(view.ok_or(Error(EINVAL))?)
}

fn reply(number: u32, act: impl FnOnce(&mut View) -> Result<()>) -> i32 {
    crate::reply(with_view(number, act).map(|()| 0))
}

unsafe fn bytes<'a>(address: *const u8, len: usize) -> &'a [u8] {
    unsafe { from_raw_parts(address, len) }
}

/// Makes a view of a file system that is open, see `disk.open_container`. Returns its number.
#[unsafe(export_name = "files.open")]
extern "C" fn open(files: u32) -> i32 {
    let open = || {
        let mounts = Tree::new();
        mounts::mount_in(mounts.0, storage::instance(files)?, b"/", How::default())?;
        let view = Box::new(View {
            job: Job::Nothing,
            followed: Vec::new(),
            mounts,
            top: files,
            problem: String::new(),
        });
        let mut views = VIEWS.lock();
        let index = views.iter().position(Option::is_none).unwrap_or(views.len());
        if index == views.len() {
            views.push(None);
        }
        views[index] = Some(view);
        Ok(index as i32 + 1)
    };
    crate::reply(open())
}

#[unsafe(export_name = "files.close")]
extern "C" fn close(view: u32) {
    let view = VIEWS.lock().get_mut((view as usize).wrapping_sub(1)).and_then(Option::take);
    drop(view);
}

/// Closes all views. When the files worker starts, or when the kernel has got the memory of an earlier
/// moment, nobody knows them any more.
#[unsafe(export_name = "files.close_all")]
extern "C" fn close_all() {
    let views = core::mem::take(&mut *VIEWS.lock());
    drop(views);
}

/// Shows another file system in a view, or a part of it. The text is the path, followed by the
/// path inside of that file system.
#[unsafe(export_name = "files.mount")]
unsafe extern "C" fn mount(
    view: u32,
    files: u32,
    text: *const u8,
    path_len: usize,
    part_len: usize,
    flags: u32,
) -> i32 {
    let (path, part) = unsafe { bytes(text, path_len + part_len) }.split_at(path_len);
    reply(view, |view| {
        let part = storage::find_part(storage::instance(files)?, part, flags)?;
        storage::ensure_place(&view.mounts.0.root(), path, part.kind(), flags)?;
        mounts::bind_in(view.mounts.0, part, path, How { flags, ..How::default() })
    })
}

/// Shows a small file in a view, for example as `/etc/hosts`. The text is the path, followed by
/// the contents.
#[unsafe(export_name = "files.mount_file")]
unsafe extern "C" fn mount_file(view: u32, text: *const u8, path_len: usize, len: usize) -> i32 {
    let (path, content) = unsafe { bytes(text, path_len + len) }.split_at(path_len);
    reply(view, |view| {
        storage::ensure_place(&view.mounts.0.root(), path, Kind::File, 0)?;
        // This copy lasts for one request. A write to it would be lost on closing the view.
        let how = How { flags: mounts::READ_ONLY, ..How::default() };
        mounts::bind_in(view.mounts.0, storage::small_file(content)?, path, how)
    })
}

/// What was wrong, in words. Returns the length, which is 0 if the number of the error says
/// everything.
#[unsafe(export_name = "files.explain")]
unsafe extern "C" fn explain(view: u32, to: *mut u8, len: usize) -> i32 {
    let to = unsafe { from_raw_parts_mut(to, len) };
    let explain = |view: &mut View| {
        let text = view.problem.as_bytes();
        let len = text.len().min(to.len());
        to[..len].copy_from_slice(&text[..len]);
        Ok(len as i32)
    };
    crate::reply(with_view(view, explain))
}

/// Fetches the next part of an answer or an archive. Returns 0 at the end.
#[unsafe(export_name = "files.next")]
unsafe extern "C" fn next(view: u32, to: *mut u8, len: usize) -> i32 {
    let to = unsafe { from_raw_parts_mut(to, len) };
    crate::reply(with_view(view, |view| view.next(to)).map(|count| count as i32))
}

/// Passes the next part of an archive or a file.
#[unsafe(export_name = "files.take")]
unsafe extern "C" fn take(view: u32, from: *const u8, len: usize) -> i32 {
    let from = unsafe { bytes(from, len) };
    reply(view, |view| view.take(from))
}

/// There is no more.
#[unsafe(export_name = "files.finish")]
extern "C" fn finish(view: u32) -> i32 {
    reply(view, View::finish)
}

// --- What there is --------------------------------------------------------------------

/// Describes a file for `readInfos` in files-worker.ts.
fn describe(file: &Location, name: &[u8], target_mode: u32, out: &mut Vec<u8>) -> Result<()> {
    let attributes = file.attributes(file.node)?;
    let mut buffer = [0; PATH_MAX as usize];
    let target = match file.kind {
        Kind::Symlink => {
            let len = file.read_link(file.node, &mut buffer)?;
            &buffer[..len.min(PATH_MAX as usize)]
        }
        _ => &[],
    };
    let Attributes { kind, permissions, owner, group, size, modified, .. } = attributes;
    for number in [kind as u32 | permissions, owner, group, target_mode] {
        out.extend_from_slice(&number.to_le_bytes());
    }
    for number in [size as f64, modified.div_euclid(1_000_000) as f64, file.number() as f64] {
        out.extend_from_slice(&number.to_le_bytes());
    }
    for text in [name, target] {
        out.extend_from_slice(&(text.len() as u32).to_le_bytes());
    }
    out.extend_from_slice(name);
    out.extend_from_slice(target);
    out.resize(out.len().next_multiple_of(8), 0);
    Ok(())
}

/// Describes one file.
#[unsafe(export_name = "files.stat")]
unsafe extern "C" fn stat(view: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { bytes(path, len) };
    reply(view, |view| {
        let mut out = Vec::new();
        describe(&view.find(path)?, b"", 0, &mut out)?;
        view.answer(out);
        Ok(())
    })
}

/// Describes everything in a directory.
#[unsafe(export_name = "files.list")]
unsafe extern "C" fn list(view: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { bytes(path, len) };
    reply(view, |view| {
        let directory = view.walk(path, LastLink::Follow)?.file.ok_or(Error(ENOENT))?;
        if directory.kind != Kind::Directory {
            return Err(Error(ENOTDIR));
        }
        let mut out = Vec::new();
        for name in names_in(&directory)? {
            let file = match directory.child(&name) {
                // Somebody has just removed it, or it is only the place for a name that nothing has now,
                // or no file.
                Err(Error(ENOENT | EACCES)) => continue,
                file => file?,
            };
            let target_mode = match file.kind {
                Kind::Symlink => mode_of_target(&directory, &name).unwrap_or(0),
                _ => 0,
            };
            describe(&file, &name, target_mode, &mut out)?;
        }
        view.answer(out);
        Ok(())
    })
}

fn mode_of_target(directory: &Location, link: &[u8]) -> Result<u32> {
    let file = paths::find(&HOST, directory, link)?;
    let attributes = file.attributes(file.node)?;
    Ok(attributes.kind as u32 | attributes.permissions)
}

/// Begins to pack a file, or a directory with everything in it, into a tar archive. The text is
/// the path, followed by the name that takes its place in the archive. Without a name, the
/// contents of a directory are at the top.
#[unsafe(export_name = "files.read")]
unsafe extern "C" fn read(view: u32, text: *const u8, path_len: usize, name_len: usize) -> i32 {
    let (path, name) = unsafe { bytes(text, path_len + name_len) }.split_at(path_len);
    reply(view, |view| {
        view.job = Job::Pack(Box::new(Pack::new(view.find(path)?, name)?));
        Ok(())
    })
}

/// What a container has changed: for each file what has happened, the length of its path, and
/// the path.
#[unsafe(export_name = "files.changes")]
extern "C" fn changes(view: u32) -> i32 {
    reply(view, |view| {
        let mut out = Vec::new();
        for change in storage::changes(view.top)? {
            out.extend_from_slice(&(change.what as u32).to_le_bytes());
            push_text(&mut out, &change.path);
        }
        view.answer(out);
        Ok(())
    })
}

/// Remembers from now on in which directories something changes.
#[unsafe(export_name = "files.follow")]
extern "C" fn follow(view: u32) -> i32 {
    reply(view, |view| {
        let mounts = view.mounts.0.all().into_iter().map(|(mount, _)| mount);
        view.followed =
            mounts.filter_map(|mount| Some((mount.clone(), storage::follow(&mount.instance)?))).collect();
        Ok(())
    })
}

/// In which directories something has changed since the last time. Returns 0 if there is nothing,
/// 1 with an answer that has the length of each path and the path, and 2 if there are too many.
#[unsafe(export_name = "files.changed")]
extern "C" fn changed(view: u32) -> i32 {
    let find = |view: &mut View| {
        let root = view.mounts.0.root();
        let mut out = Vec::new();
        let mut are_too_many = false;
        for (mount, follower) in &view.followed {
            let directories = match follower.take() {
                Changed::Nothing => continue,
                Changed::In(directories) => directories,
                Changed::TooMuch => {
                    are_too_many = true;
                    continue;
                }
            };
            for directory in directories.into_iter().map(|node| Location::directory(mount, node)) {
                let Some(directory) = directory.where_seen() else { continue };
                let mut buffer = [0; PATH_MAX as usize];
                // It can be gone again, or be outside of the part of a volume that is mounted.
                if let Ok((start, true)) = directory.path(&root, &mut buffer, PATH_MAX as usize) {
                    push_text(&mut out, &buffer[start..]);
                }
            }
        }
        if are_too_many {
            return Ok(2);
        }
        let has_answer = !out.is_empty();
        view.answer(out);
        Ok(i32::from(has_answer))
    };
    crate::reply(with_view(view, find))
}

/// Remembers from now on which files and folders change.
#[unsafe(export_name = "files.follow_entries")]
extern "C" fn follow_entries(view: u32) -> i32 {
    reply(view, |view| {
        let mounts = view.mounts.0.all().into_iter().map(|(mount, _)| mount);
        view.followed = mounts
            .filter_map(|mount| Some((mount.clone(), storage::follow_entries(&mount.instance)?)))
            .collect();
        Ok(())
    })
}

/// Which files and folders have changed since the last time. Returns 0 if there is nothing,
/// 1 with `(kind, len, path)` entries (0=changed, 1=added, 2=deleted, 3=moved directory),
/// 2 if too many entries changed (carrying deleted paths up to `MAX_ENTRIES`),
/// and 3 if deleted paths also exceeded `MAX_ENTRIES`.
#[unsafe(export_name = "files.changed_entries")]
extern "C" fn changed_entries(view: u32) -> i32 {
    let find = |view: &mut View| {
        let root = view.mounts.0.root();
        let mut drained = Vec::new();
        let mut are_too_many = false;
        let mut deleted_overflow = false;
        for (mount, follower) in &view.followed {
            let batch = follower.take_entries();
            match &batch {
                Entries::Nothing => continue,
                Entries::TooMuch { deleted } => {
                    are_too_many = true;
                    if deleted.is_none() {
                        deleted_overflow = true;
                    }
                }
                Entries::Some { .. } => {}
            }
            drained.push((mount, batch));
        }
        if drained.is_empty() {
            return Ok(0);
        }

        let mut out = Vec::new();
        if !are_too_many {
            let mut emitted = 0usize;
            for (mount, batch) in &mut drained {
                let Entries::Some { entries, writes } = batch else { continue };
                for (dir_node, file_writes) in core::mem::take(writes) {
                    let Some(directory) = Location::directory(mount, dir_node).where_seen() else {
                        continue;
                    };
                    for (file_node, hint) in file_writes {
                        if let Some(name) = resolve_written_name(&directory, file_node, hint) {
                            entries.entry(dir_node).or_default().entry(name).or_insert(EntryKind::Changed);
                        }
                    }
                }
                for (&dir_node, names) in entries.iter() {
                    let Some(directory) = Location::directory(mount, dir_node).where_seen() else {
                        continue;
                    };
                    let mut buffer = [0; PATH_MAX as usize];
                    let Ok((start, true)) = directory.path(&root, &mut buffer, PATH_MAX as usize) else {
                        continue;
                    };
                    let dir_path = &buffer[start..];
                    for (name, &kind) in names {
                        let full = join_path(dir_path, name);
                        let code = match kind {
                            EntryKind::Changed => 0u32,
                            EntryKind::Created => 1,
                            EntryKind::Deleted => 2,
                            EntryKind::MovedDirectory => 3,
                        };
                        push_entry(&mut out, code, &full);
                        emitted += 1;
                        if emitted > MAX_ENTRIES {
                            are_too_many = true;
                            break;
                        }
                    }
                    if are_too_many {
                        break;
                    }
                }
                if are_too_many {
                    break;
                }
            }
            if !are_too_many {
                let has_answer = !out.is_empty();
                view.answer(out);
                return Ok(i32::from(has_answer));
            }
        }

        if deleted_overflow {
            return Ok(3);
        }
        out.clear();
        let mut deleted_emitted = 0usize;
        for (mount, batch) in drained {
            let push_dir = |out: &mut Vec<u8>, count: &mut usize, dir_node: Node, names: &[&[u8]]| -> bool {
                let Some(directory) = Location::directory(mount, dir_node).where_seen() else {
                    return true;
                };
                let mut buffer = [0; PATH_MAX as usize];
                let Ok((start, true)) = directory.path(&root, &mut buffer, PATH_MAX as usize) else {
                    return true;
                };
                let dir_path = &buffer[start..];
                for name in names {
                    let full = join_path(dir_path, name);
                    push_text(out, &full);
                    *count += 1;
                    if *count > MAX_ENTRIES {
                        return false;
                    }
                }
                true
            };
            match batch {
                Entries::Nothing => {}
                Entries::TooMuch { deleted: None } => return Ok(3),
                Entries::TooMuch { deleted: Some(deleted) } => {
                    for (dir_node, names) in deleted {
                        let slice: Vec<&[u8]> = names.iter().map(|n| n.as_ref()).collect();
                        if !push_dir(&mut out, &mut deleted_emitted, dir_node, &slice) {
                            return Ok(3);
                        }
                    }
                }
                Entries::Some { entries, .. } => {
                    for (dir_node, names) in entries {
                        let slice: Vec<&[u8]> = names
                            .iter()
                            .filter_map(|(name, &kind)| (kind == EntryKind::Deleted).then_some(name.as_ref()))
                            .collect();
                        if !slice.is_empty() && !push_dir(&mut out, &mut deleted_emitted, dir_node, &slice) {
                            return Ok(3);
                        }
                    }
                }
            }
        }
        view.answer(out);
        Ok(2)
    };
    crate::reply(with_view(view, find))
}

fn push_entry(out: &mut Vec<u8>, kind: u32, path: &[u8]) {
    out.extend_from_slice(&kind.to_le_bytes());
    push_text(out, path);
}

fn join_path(dir: &[u8], name: &[u8]) -> Vec<u8> {
    let mut full = Vec::with_capacity(dir.len() + 1 + name.len());
    if dir != b"/" {
        full.extend_from_slice(dir);
    }
    full.push(b'/');
    full.extend_from_slice(name);
    full
}

/// Checks whether a written file still has its open-time name in `directory`, or finds its current name there.
fn resolve_written_name(directory: &Location, file_node: Node, hint: Box<[u8]>) -> Option<Box<[u8]>> {
    if directory.lookup(directory.node, &hint).is_ok_and(|(node, _)| node == file_node) {
        return Some(hint);
    }
    let mut found = None;
    let _ = directory.list(directory.node, b"", &mut |entry| {
        if entry.node == file_node {
            found = Some(entry.name.into());
        }
        found.is_none()
    });
    found
}

/// The length and the text, and zeros up to a multiple of 4.
fn push_text(out: &mut Vec<u8>, text: &[u8]) {
    out.extend_from_slice(&(text.len() as u32).to_le_bytes());
    out.extend_from_slice(text);
    out.resize(out.len().next_multiple_of(4), 0);
}

/// Begins to pack what a container has changed, as a layer for an image.
#[unsafe(export_name = "files.read_layer")]
extern "C" fn read_layer(view: u32) -> i32 {
    reply(view, |view| {
        let changes = storage::layer(view.top)?;
        view.job = Job::Pack(Box::new(Pack::of_changes(view.mounts.0.root(), changes)));
        Ok(())
    })
}

/// How many bytes a container has written, or how many are in a volume.
#[unsafe(export_name = "files.size")]
extern "C" fn size(view: u32) -> f64 {
    let size = with_view(view, |view| storage::size(view.top));
    size.map_or_else(|error| -f64::from(error.0), |size| size as f64)
}

// --- Changing something ------------------------------------------------------------------

/// Begins to unpack a tar archive in a directory. With `keep_kind`, that fails instead of putting
/// a file in the place of a directory, or the other way round. With `rollback`, every entry must
/// be new and anything this unpack created is removed if it fails or ends early, leaving entries
/// added or modified by others intact.
#[unsafe(export_name = "files.unpack")]
unsafe extern "C" fn unpack(view: u32, path: *const u8, len: usize, keep_kind: bool, rollback: bool) -> i32 {
    let path = unsafe { bytes(path, len) };
    reply(view, |view| {
        view.job = Job::Unpack(Box::new(Unpack::new(view.find_directory(path)?, path, keep_kind, rollback)));
        Ok(())
    })
}

/// Begins to replace the contents of a file. A new file gets its name at finish.
#[unsafe(export_name = "files.replace")]
unsafe extern "C" fn replace(view: u32, path: *const u8, len: usize, owner: u32, group: u32) -> i32 {
    let path = unsafe { bytes(path, len) };
    reply(view, |view| {
        let found = view.walk(path, LastLink::Follow)?;
        view.job = Job::Replace(Replace::new(path, found, Owner { permissions: 0o644, owner, group })?);
        Ok(())
    })
}

/// Check both the tree that is visible and the real parents above a bind mount.
fn above(folder: &Location, parent: &Location, root: &Location) -> Result<bool> {
    let mut here = parent.clone();
    loop {
        if names::is_above(folder, &here)? {
            return Ok(true);
        }
        if here.is_same_mount(root) {
            return Ok(false);
        }
        while !here.is_mount_root() {
            here = here.parent(root)?;
        }
        let next = here.parent(root)?;
        if here.is_same_place(&next) {
            return Ok(false);
        }
        here = next;
    }
}

/// A volume below `folder` can be open on its own too. Its own view cannot see that
/// mount, so check the mounts of the folder's view as well.
fn contains(folder: &Location, mounts: &Mounts, other: &Found, theirs: &Mounts) -> Result<bool> {
    if folder.kind != Kind::Directory {
        return Ok(false);
    }
    if above(folder, &other.directory, &theirs.root())? {
        return Ok(true);
    }
    let root = mounts.root();
    for (mount, _) in mounts.all().into_iter().skip(1) {
        let top = Location::at_root(mount);
        let shows = if let Some(name) = top.shown_name() {
            top.is_same_file(&other.directory) && name == other.name()
        } else {
            other.file.as_ref().is_some_and(|file| top.is_same_file(file))
                || top.kind == Kind::Directory && names::is_above(&top, &other.directory)?
        };
        if shows
            && let Some(parent) = top.mount_parent()
            && above(folder, &parent, &root)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether this name or something below it is a mount in the view. A final
/// link names the link itself, as it does when removing or renaming it.
#[unsafe(export_name = "files.includes_mount")]
unsafe extern "C" fn includes_mount(view: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { bytes(path, len) };
    let check = |view: &mut View| {
        let file = view.walk(path, LastLink::Name)?.file.ok_or(Error(ENOENT))?;
        if file.is_mount_point() {
            return Ok(1);
        }
        if file.kind == Kind::Directory {
            // The first mount below the folder has a parent on the folder's mount.
            for (mount, _) in view.mounts.0.all().into_iter().skip(1) {
                if let Some(parent) = Location::at_root(mount).mount_parent()
                    && file.is_same_mount(&parent)
                    && names::is_above(&file, &parent)?
                {
                    return Ok(1);
                }
            }
        }
        Ok(0)
    };
    crate::reply(with_view(view, check))
}

/// Two views can show the same files under completely different names. No device or inode
/// numbers need to leave the machine. See compareFiles in files-worker.ts.
#[unsafe(export_name = "files.compare")]
unsafe extern "C" fn compare(
    view: u32,
    target: u32,
    text: *const u8,
    from_len: usize,
    to_len: usize,
    moving: u32,
) -> i32 {
    let (from, to) = unsafe { bytes(text, from_len + to_len) }.split_at(from_len);
    let find = |number, path: &[u8]| {
        with_view(number, |view| {
            let found = view.walk(path, LastLink::Name)?;
            let link = if found.file.as_ref().is_some_and(|file| file.kind == Kind::Symlink) {
                match view.walk(path, LastLink::Follow) {
                    Ok(end) => end.file,
                    Err(Error(ENOENT | ELOOP | ENOTDIR)) => None,
                    Err(error) => return Err(error),
                }
            } else {
                None
            };
            Ok((found, link, view.mounts.0))
        })
    };
    let compare = || {
        let (from, source_link, mounts) = find(view, from)?;
        let (to, target_link, other) = find(target, to)?;
        let source = from.file.as_ref().ok_or(Error(ENOENT))?;
        if let Some(old) = &to.file {
            if source.is_same_file(old)
                || source_link.as_ref().is_some_and(|file| file.is_same_file(old))
                || target_link.as_ref().is_some_and(|file| file.is_same_file(source))
                || source_link.as_ref().zip(target_link.as_ref()).is_some_and(|(a, b)| a.is_same_file(b))
            {
                return Ok(1);
            }
            if contains(old, other, &from, mounts)? {
                return Ok(2);
            }
        }
        if contains(source, mounts, &to, other)? {
            return Ok(2);
        }
        if moving != 0 {
            from.directory.check_writable()?;
            if !from.is_ordinary() || !source.is_same_mount(&from.directory) {
                return Err(Error(EBUSY));
            }
        }
        to.directory.check_writable()?;
        Ok(if from.directory.is_same_mount(&to.directory) { 3 } else { 0 })
    };
    crate::reply(compare())
}

/// Gives a file another name. The text is the path, followed by the new one.
#[unsafe(export_name = "files.rename")]
unsafe extern "C" fn rename(view: u32, text: *const u8, from_len: usize, to_len: usize, how: u32) -> i32 {
    let (from, to) = unsafe { bytes(text, from_len + to_len) }.split_at(from_len);
    reply(view, |view| {
        let [from, to] = [from, to].map(|path| view.walk(path, LastLink::Name));
        let existing = match how {
            0 => Existing::Replace,
            1 => Existing::Refuse,
            2 => Existing::Exchange,
            _ => return Err(Error(EINVAL)),
        };
        let (from, to) = (from?, to?);
        // rename(2) succeeds without doing anything for aliases. The caller of an exchange
        // would then remove the very file that was supposed to survive.
        if existing == Existing::Exchange
            && let (Some(file), Some(old)) = (&from.file, &to.file)
            && file.is_same_file(old)
        {
            return Err(Error(EEXIST));
        }
        names::rename_found(&HOST, &from, &to, existing)?;
        to.directory.sync()
    })
}

/// Removes a file, or a directory with everything in it.
#[unsafe(export_name = "files.remove")]
unsafe extern "C" fn remove(view: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { bytes(path, len) };
    reply(view, |view| {
        let found = view.walk(path, LastLink::Name)?;
        if !found.is_ordinary() {
            return Err(Error(EBUSY));
        }
        let name = Box::<[u8]>::from(found.name());
        remove_all(&found.directory, &name, found.file.ok_or(Error(ENOENT))?)?;
        found.directory.sync()
    })
}
