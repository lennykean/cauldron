//! Opening files.

use super::*;
use crate::paths::{self, Found, LastLink};
use crate::queues::{OpenQueue, Queue, Room};
use crate::terminal;

/// How to open a file, as in `openat2`.
#[derive(Clone, Copy)]
pub struct OpenHow {
    pub flags: u32,
    /// The permissions of a new file.
    pub mode: u32,
    /// What the path must not do. See `paths::rule`.
    pub rules: u32,
}

/// Flags that only matter while a file is being opened.
const FOR_OPENING: u32 = O_CREAT | O_EXCL | O_NOCTTY | O_TRUNC | O_CLOEXEC;

/// Opens or creates a file.
pub fn open(who: &Process, start: &Location, path: &[u8], how: OpenHow) -> Result<InUse> {
    let OpenHow { flags, mode, rules } = how;
    if flags & O_PATH != 0 {
        return open_place(who, start, path, how);
    }
    if flags & O_NAMELESS != 0 {
        return create_nameless(who, start, path, how);
    }
    let creates = flags & O_CREAT != 0;
    let is_exclusive = creates && flags & O_EXCL != 0;
    let last_link = match flags {
        // Whatever is there, it is in the way.
        _ if is_exclusive => LastLink::Name,
        // A slash at the end is an error in any case, but not always the same.
        _ if creates && path.ends_with(b"/") => LastLink::Name,
        _ if flags & O_NOFOLLOW != 0 => LastLink::Keep,
        _ => LastLink::Follow,
    };
    let found = loop {
        let found = paths::walk_with(who, start, path, last_link, rules)?;
        if creates && found.wants_directory && found.is_ordinary() {
            return Err(Error(EISDIR));
        }
        if found.file.is_some() {
            if is_exclusive {
                return Err(Error(EEXIST));
            }
            break found;
        }
        if !creates {
            return Err(Error(ENOENT));
        }
        match create(who, &found, flags, mode, None) {
            // Another program was faster. Use its file.
            Err(Error(EEXIST)) if !is_exclusive => {}
            result => return result,
        }
    };
    if let Some(file) = found.file.as_ref().filter(|_| creates) {
        if file.kind == Kind::Directory {
            return Err(Error(EISDIR));
        }
        names::may_find_instead(who, &found.directory, file)?;
    }
    open_found(who, found, flags)
}

/// `room` is what a message queue has room for, if the caller cares.
fn create(who: &Process, found: &Found, flags: u32, mode: u32, room: Option<Room>) -> Result<InUse> {
    let directory = &found.directory;
    directory.check_writable()?;
    who.may_change(directory)?;
    let owner = who.owner(directory, mode, false)?;
    let node = match directory.queue_files() {
        Some(files) => {
            let queue = Queue::new(who, room)?;
            files.create_queue(directory.node, found.name(), queue, owner, now())?
        }
        None => directory.create(directory.node, found.name(), New::File, owner, now())?,
    };
    let file = directory.sibling(node, Kind::File);
    let name = Name::In(directory.clone(), found.name().into());
    // The new file can be used in any way, whatever its mode says.
    let target = target_of_file(&file)?;
    let open = OpenFile::create_or_close(target, file, name, flags & !FOR_OPENING).map(InUse::new)?;
    open.is_opened.store(true, SeqCst);
    tell_opened(&open.file, &open.name);
    Ok(open)
}

/// `mq_open`. `directory` is the one with the queues, and `flags` are those of `open`.
pub fn open_queue(
    who: &Process,
    directory: &Location,
    name: &[u8],
    flags: u32,
    mode: u32,
    room: Option<Room>,
) -> Result<InUse> {
    let is_exclusive = flags & O_EXCL != 0;
    loop {
        let found = paths::walk(who, directory, name, LastLink::Name)?;
        let kept = flags & (O_ACCMODE | O_NONBLOCK);
        if found.file.is_none() {
            if flags & O_CREAT == 0 {
                return Err(Error(ENOENT));
            }
            match create(who, &found, kept, mode, room) {
                // Another program was faster.
                Err(Error(EEXIST)) if !is_exclusive => continue,
                result => return result,
            }
        }
        if flags & O_CREAT != 0 && is_exclusive {
            return Err(Error(EEXIST));
        }
        if flags & O_ACCMODE == O_ACCMODE {
            return Err(Error(EINVAL));
        }
        return open_found(who, found, kept);
    }
}

/// What an ordinary file in a file system is once it is open.
fn target_of_file(file: &Location) -> Result<Target> {
    if let Some(queue) = file.queue_files().and_then(|files| files.queue(file.node)) {
        return Ok(Target::Special(OpenQueue::new(queue)));
    }
    let memory = file.mount.instance.generated.map_or(Ok(None), |files| files.memory(file.node))?;
    Ok(memory.map_or(Target::File, Target::Memory))
}

fn tell_opened(file: &Location, name: &Name) {
    inotify::tell(file, name, inotify::OPENED, || match name {
        Name::In(_, name) => Some(name.clone()),
        _ => None,
    });
}

/// Opens a file that is there.
fn open_found(who: &Process, mut found: Found, flags: u32) -> Result<InUse> {
    let Some(file) = found.file.take() else { return Err(Error(ENOENT)) };
    let kind = file.kind;
    if flags & O_DIRECTORY != 0 && kind != Kind::Directory {
        return Err(Error(ENOTDIR));
    }
    let truncates = flags & O_TRUNC != 0;
    // O_ACCMODE itself asks for both rights, and gives none.
    let is_special_access = flags & O_ACCMODE == O_ACCMODE;
    let mut wanted = 0;
    if reads(flags) || is_special_access {
        wanted |= R_OK;
    }
    if writes(flags) || is_special_access || truncates && kind == Kind::File {
        wanted |= W_OK;
    }
    match kind {
        Kind::Symlink => return Err(Error(ELOOP)), // Because of O_NOFOLLOW.
        Kind::Directory if wanted & W_OK != 0 || truncates => return Err(Error(EISDIR)),
        Kind::CharDevice | Kind::BlockDevice if file.mount.flags() & mounts::NO_DEVICES != 0 => {
            return Err(Error(EACCES));
        }
        _ => {}
    }
    who.may(&file, wanted)?;
    if let Some(files) = file.mount.instance.generated {
        files.check_open(file.node)?;
    }
    if wanted & W_OK != 0 && kind == Kind::File {
        file.check_writable()?;
    }
    if flags & O_NOATIME != 0 {
        names::may_configure(who, &file.attributes(file.node)?)?;
    }
    if (writes(flags) || truncates) && kind == Kind::File {
        writers::check_writable(&file)?;
    }
    let kept = flags & !FOR_OPENING;
    let can_wait = flags & O_NONBLOCK == 0;
    let name = name_of(&found);
    let target = match kind {
        Kind::Directory | Kind::Pipe if flags & O_DIRECT != 0 => return Err(Error(EINVAL)),
        Kind::Directory => Target::Directory,
        Kind::File => {
            // Before the event for its new size.
            tell_opened(&file, &name);
            if truncates {
                names::remove_rights(who, &file)?;
                resize(&file, 0)?;
                if let Name::In(directory, name) = &name {
                    crate::followers::note_write(directory, file.node, name);
                }
            }
            target_of_file(&file)?
        }
        Kind::Pipe if is_special_access => return Err(Error(EINVAL)),
        Kind::Pipe => Target::Pipe(match found.open.as_ref().and_then(|open| open.pipe()) {
            Some(end) => end.open_again(reads(flags), writes(flags), can_wait)?,
            None => End::open(&file, reads(flags), writes(flags), can_wait)?,
        }),
        Kind::CharDevice if flags & O_DIRECT != 0 => return Err(Error(EINVAL)),
        Kind::CharDevice => target_of_device(who, &file, flags)?,
        Kind::BlockDevice | Kind::Socket | Kind::Symlink => return Err(Error(ENXIO)),
    };
    let open = OpenFile::create_or_close(target, file, name, kept).map(InUse::new)?;
    if kind != Kind::File {
        tell_opened(&open.file, &open.name);
    }
    open.is_opened.store(true, SeqCst);
    Ok(open)
}

/// What a device file stands for.
fn target_of_device(who: &Process, file: &Location, flags: u32) -> Result<Target> {
    let number = file.attributes(file.node)?.device;
    if let Some(end) = terminal::open(who, number, flags)? {
        return Ok(Target::Special(end));
    }
    Device::with_number(number).map(Target::Device).ok_or(Error(ENXIO))
}

/// Opens a device file that nobody gave a path for. `name` is the one that it has in the
/// top directory of its file system. The caller has checked the permissions.
pub fn open_device(who: &Process, file: Location, name: &[u8], flags: u32) -> Result<&'static OpenFile> {
    let target = target_of_device(who, &file, flags)?;
    let name = Name::In(file.sibling(file.root(), Kind::Directory), name.into());
    OpenFile::create_or_close(target, file, name, flags & !FOR_OPENING)
}

/// Opens the file of a program that a process is going to run. The caller has checked the
/// permissions.
pub fn open_program(mut found: Found) -> Result<&'static OpenFile> {
    let file = found.file.take().ok_or(Error(ENOENT))?;
    let name = name_of(&found);
    let open = OpenFile::create_as(Role::Runs, Target::File, file, name, O_RDONLY)?;
    tell_opened(&open.file, &open.name);
    open.is_opened.store(true, SeqCst);
    Ok(open)
}

/// Opens the directory of a process.
pub fn open_directory(mut found: Found) -> Result<&'static OpenFile> {
    let file = found.file.take().ok_or(Error(ENOENT))?;
    if file.kind != Kind::Directory {
        return Err(Error(ENOTDIR));
    }
    let name = name_of(&found);
    OpenFile::create(Target::Directory, file, name, O_RDONLY)
}

/// What to remember about where a file was found.
fn name_of(found: &Found) -> Name {
    match &found.open {
        // The same as for the open file that this came from.
        Some(open) => match &open.name {
            Name::None => Name::None,
            Name::In(directory, name) => Name::In(directory.clone(), name.clone()),
            Name::Fixed(name) => Name::Fixed(name.clone()),
        },
        None if !found.is_ordinary() => Name::None,
        None => Name::In(found.directory.clone(), found.name().into()),
    }
}

/// O_PATH. This needs no rights for the file itself, and works with all kinds.
fn open_place(who: &Process, start: &Location, path: &[u8], how: OpenHow) -> Result<InUse> {
    let last_link = if how.flags & O_NOFOLLOW != 0 { LastLink::Keep } else { LastLink::Follow };
    let mut found = paths::walk_with(who, start, path, last_link, how.rules)?;
    let file = found.file.take().ok_or(Error(ENOENT))?;
    if how.flags & O_DIRECTORY != 0 && file.kind != Kind::Directory {
        return Err(Error(ENOTDIR));
    }
    let name = name_of(&found);
    let flags = how.flags & (O_PATH | O_DIRECTORY | O_NOFOLLOW);
    OpenFile::create(Target::Nothing, file, name, flags).map(InUse::new)
}

/// O_TMPFILE. The path is that of the directory which decides about the file system. The file
/// can get a name later, except with O_EXCL.
fn create_nameless(who: &Process, start: &Location, path: &[u8], how: OpenHow) -> Result<InUse> {
    let found = paths::walk_with(who, start, path, LastLink::Follow, how.rules)?;
    let directory = found.file.ok_or(Error(ENOENT))?;
    if directory.kind != Kind::Directory {
        return Err(Error(ENOTDIR));
    }
    directory.check_writable()?;
    who.may_change(&directory)?;
    let owner = who.owner(&directory, how.mode, false)?;
    let node = directory.create_nameless(directory.node, owner, how.flags & O_EXCL == 0, now())?;
    let file = directory.sibling(node, Kind::File);
    let mut name = ShortText::new();
    write!(name, "#{}", node as u32).map_err(|_| Error(EINVAL))?;
    let name = Name::In(directory, name.bytes().into());
    OpenFile::create(Target::File, file, name, how.flags & !FOR_OPENING).map(InUse::new)
}
