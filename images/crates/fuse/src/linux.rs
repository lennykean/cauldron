use fuser::{
    Config, Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo,
    LockOwner, Mode, MountOption, OpenFlags, RenameFlags, ReplyAttr, ReplyCreate, ReplyData,
    ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, Request,
    SecurityContext, SessionACL, SetAttr, TimeOrNow, WriteFlags,
};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::spawn;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use wci_files::Options;
use wci_files::file_system::{
    Attributes, Changes, FileSystem, Kind, New, Node, Owner, Position, Result, Time,
};
use wci_files::volume::{ThreadMemory, VolumeClient, VolumeServer, deliver};
use wci_images::{Digest, StoredFiles, open_container, open_volume};
use wci_native_host::{Folder, now};

const HELP: &str = "\
Usage: wci-fuse <folder> <mount point> [--image <name>] [--worker]

Mounts the volume `test` in the folder. With an image, which has to be in the folder already, it
mounts the container `test` instead. With --worker, requests go through a volume's worker.";

pub fn main() {
    let mut words = Vec::new();
    let (mut image, mut worker) = (None, false);
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--image" => image = arguments.next(),
            "--worker" => worker = true,
            _ => words.push(argument),
        }
    }
    let [folder, mount_point] = &words[..] else {
        eprintln!("{HELP}");
        std::process::exit(2);
    };
    if let Err(error) = run(Path::new(folder), Path::new(mount_point), image, worker) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run(
    folder: &Path,
    mount_point: &Path,
    image: Option<String>,
    worker: bool,
) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let storage = Folder::new(folder)?;
    let mut options = Options { now: time(SystemTime::now()), ..Options::default() };
    let memory = ThreadMemory::new();
    if worker {
        let events = memory.clone();
        options.write_later = true;
        options.listener = Some(Box::new(move |event: wci_files::file_system::Event| {
            deliver(&events, &event);
        }));
    }
    let files = match image {
        Some(name) => {
            let image: Digest = name.parse()?;
            now(open_container(&storage, "test", &image, options))?
        }
        None => now(open_volume(&storage, "test", options))?,
    };

    let config = {
        let mut config = Config::default();
        config.mount_options = vec![
            MountOption::FSName("wci".into()),
            MountOption::DefaultPermissions,
            MountOption::Dev,
            MountOption::Suid,
        ];
        config.acl = SessionACL::All;
        config.n_threads = Some(4);
        config
    };
    if worker {
        let shared = memory.clone();
        let server = spawn(move || {
            let server = VolumeServer::new(files, shared);
            server.run().expect("the last sync failed");
            server
        });
        let client: &VolumeClient<_> = Box::leak(Box::new(VolumeClient::connect(memory)?));
        fuser::mount(Fuse::new(client), mount_point, &config)?;
        client.disconnect(client.number())?;
        client.stop_worker()?;
        let server = server.join().expect("the worker has crashed");
        report(server.files().check());
    } else {
        // The kernel never lets go of a file system either.
        let files: &StoredFiles<_> = Box::leak(Box::new(files));
        fuser::mount(Fuse::new(files), mount_point, &config)?;
        files.sync_all()?;
        report(files.check());
    }
    Ok(())
}

fn report(check: std::result::Result<wci_files::Summary, wci_files::Damaged>) {
    match check {
        Ok(summary) => println!("no damage: {summary:?}"),
        Err(wci_files::Damaged(why)) => {
            println!("DAMAGED: {why}");
            std::process::exit(1);
        }
    }
}

/// Does what a kernel has to do: sets times, passes on groups, and remembers positions in
/// directories.
struct Fuse {
    files: &'static dyn FileSystem,
    /// For each open directory: the entries at the moment when it was opened.
    directories: Mutex<HashMap<u64, Vec<Listed>>>,
    next: AtomicU64,
}

struct Listed {
    name: Vec<u8>,
    node: Node,
    kind: Kind,
}

/// Linux does not remember anything, so that every request really arrives here.
const REMEMBER: Duration = Duration::ZERO;

fn time(time: SystemTime) -> Time {
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_nanos() as Time,
        Err(before) => -(before.duration().as_nanos() as Time),
    }
}

fn system_time(time: Time) -> SystemTime {
    let duration = Duration::from_nanos(time.unsigned_abs());
    if time < 0 { UNIX_EPOCH - duration } else { UNIX_EPOCH + duration }
}

fn this_moment() -> Time {
    time(SystemTime::now())
}

fn errno(error: wci_files::file_system::Error) -> Errno {
    Errno::from_i32(error.0)
}

fn file_type(kind: Kind) -> FileType {
    match kind {
        Kind::Pipe => FileType::NamedPipe,
        Kind::CharDevice => FileType::CharDevice,
        Kind::Directory => FileType::Directory,
        Kind::BlockDevice => FileType::BlockDevice,
        Kind::File => FileType::RegularFile,
        Kind::Symlink => FileType::Symlink,
        Kind::Socket => FileType::Socket,
    }
}

fn describe(node: Node, a: &Attributes) -> FileAttr {
    FileAttr {
        ino: INodeNo(node),
        size: a.size,
        blocks: a.blocks,
        atime: system_time(a.read),
        mtime: system_time(a.modified),
        ctime: system_time(a.changed),
        crtime: UNIX_EPOCH,
        kind: file_type(a.kind),
        perm: a.permissions as u16,
        nlink: a.links,
        uid: a.owner,
        gid: a.group,
        rdev: a.device as u32,
        blksize: 4096,
        flags: 0,
    }
}

impl Fuse {
    fn new(files: &'static dyn FileSystem) -> Self {
        Fuse { files, directories: Mutex::default(), next: AtomicU64::new(1) }
    }

    /// Who a new file belongs to. In a directory with the setgid bit, that is the directory's
    /// group, and new directories get the bit, too.
    fn owner(
        &self,
        request: &Request,
        parent: Node,
        mode: Mode,
        is_directory: bool,
    ) -> Result<Owner> {
        const SETGID: u32 = 0o2000;
        let above = self.files.attributes(parent)?;
        let inherits = above.permissions & SETGID != 0;
        let mut permissions = u32::from(mode.bits()) & 0o7777;
        if inherits && is_directory {
            permissions |= SETGID;
        }
        let group = if inherits { above.group } else { request.gid().unwrap_or(0) };
        Ok(Owner { permissions, owner: request.uid().unwrap_or(0), group })
    }

    fn create_any(
        &self,
        request: &Request,
        parent: INodeNo,
        name: &OsStr,
        new: New,
        mode: Mode,
    ) -> Result<FileAttr> {
        let owner = self.owner(request, parent.0, mode, new == New::Directory)?;
        let node = self.files.create(parent.0, name.as_bytes(), new, owner, this_moment())?;
        Ok(describe(node, &self.files.attributes(node)?))
    }

    fn entry(&self, reply: ReplyEntry, result: Result<FileAttr>) {
        match result {
            Ok(attr) => reply.entry(&REMEMBER, &attr, Generation(0)),
            Err(error) => reply.error(errno(error)),
        }
    }

    fn find(&self, parent: INodeNo, name: &OsStr) -> Result<FileAttr> {
        let (node, _) = self.files.lookup(parent.0, name.as_bytes())?;
        Ok(describe(node, &self.files.attributes(node)?))
    }

    /// Linux updates the time of the last read only if the file has changed since then.
    fn note_read(&self, node: Node) {
        let Ok(a) = self.files.attributes(node) else { return };
        if a.read <= a.modified || a.read <= a.changed {
            let changes = Changes { read: Some(this_moment()), ..Changes::default() };
            let _ = self.files.set_attributes(node, &changes);
        }
    }
}

fn empty(reply: ReplyEmpty, result: Result<()>) {
    match result {
        Ok(()) => reply.ok(),
        Err(error) => reply.error(errno(error)),
    }
}

impl Filesystem for Fuse {
    fn lookup(&self, _: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        self.entry(reply, self.find(parent, name));
    }

    fn forget(&self, _: &Request, node: INodeNo, uses: u64) {
        if node.0 != self.files.root() {
            (0..uses).for_each(|_| self.files.release(node.0));
        }
    }

    fn getattr(&self, _: &Request, node: INodeNo, _: Option<FileHandle>, reply: ReplyAttr) {
        match self.files.attributes(node.0) {
            Ok(attributes) => reply.attr(&REMEMBER, &describe(node.0, &attributes)),
            Err(error) => reply.error(errno(error)),
        }
    }

    fn setattr(
        &self,
        _: &Request,
        node: INodeNo,
        changes: SetAttr,
        _: Option<FileHandle>,
        _: bool,
        reply: ReplyAttr,
    ) {
        let now = this_moment();
        let chosen = |given: Option<TimeOrNow>| match given? {
            TimeOrNow::SpecificTime(given) => Some(time(given)),
            TimeOrNow::Now => Some(now),
        };
        let changes = Changes {
            permissions: changes.mode.map(|mode| u32::from(mode.bits()) & 0o7777),
            owner: changes.uid,
            group: changes.gid,
            size: changes.size,
            read: chosen(changes.atime),
            modified: chosen(changes.mtime).or(changes.size.map(|_| now)),
            changed: Some(now),
        };
        let result = self.files.set_attributes(node.0, &changes);
        match result.and_then(|()| self.files.attributes(node.0)) {
            Ok(attributes) => reply.attr(&REMEMBER, &describe(node.0, &attributes)),
            Err(error) => reply.error(errno(error)),
        }
    }

    fn readlink(&self, _: &Request, node: INodeNo, reply: ReplyData) {
        let mut target = [0; 4096];
        match self.files.read_link(node.0, &mut target) {
            Ok(len) => reply.data(&target[..len.min(target.len())]),
            Err(error) => reply.error(errno(error)),
        }
    }

    fn mknod(
        &self,
        request: &Request,
        parent: INodeNo,
        name: &OsStr,
        kind: FileType,
        mode: Mode,
        _: Mode,
        device: u32,
        _: fuser::Owner,
        _: &[SecurityContext<'_>],
        reply: ReplyEntry,
    ) {
        let new = match kind {
            FileType::NamedPipe => New::Pipe,
            FileType::Socket => New::Socket,
            FileType::CharDevice => New::CharDevice(device.into()),
            FileType::BlockDevice => New::BlockDevice(device.into()),
            _ => New::File,
        };
        self.entry(reply, self.create_any(request, parent, name, new, mode));
    }

    fn mkdir(
        &self,
        request: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: Mode,
        _: Mode,
        _: fuser::Owner,
        _: &[SecurityContext<'_>],
        reply: ReplyEntry,
    ) {
        self.entry(reply, self.create_any(request, parent, name, New::Directory, mode));
    }

    fn unlink(&self, _: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        empty(reply, self.files.remove(parent.0, name.as_bytes(), false, this_moment()));
    }

    fn rmdir(&self, _: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        empty(reply, self.files.remove(parent.0, name.as_bytes(), true, this_moment()));
    }

    fn symlink(
        &self,
        request: &Request,
        parent: INodeNo,
        name: &OsStr,
        target: &Path,
        _: fuser::Owner,
        _: &[SecurityContext<'_>],
        reply: ReplyEntry,
    ) {
        let new = New::Symlink(target.as_os_str().as_bytes());
        let mode = Mode::from_bits_truncate(0o777);
        self.entry(reply, self.create_any(request, parent, name, new, mode));
    }

    fn rename(
        &self,
        _: &Request,
        from_parent: INodeNo,
        from: &OsStr,
        to_parent: INodeNo,
        to: &OsStr,
        flags: RenameFlags,
        _: Option<fuser::Owner>,
        reply: ReplyEmpty,
    ) {
        // Linux itself checks that the target does not exist if a program asks for that.
        if flags.bits() & libc::RENAME_EXCHANGE != 0 {
            return reply.error(Errno::EINVAL);
        }
        let (from, to) = (from.as_bytes(), to.as_bytes());
        empty(reply, self.files.rename(from_parent.0, from, to_parent.0, to, this_moment()));
    }

    fn link(&self, _: &Request, node: INodeNo, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let linked = self.files.link(node.0, parent.0, name.as_bytes(), this_moment());
        // The answer counts as one more use of the file.
        self.entry(reply, linked.and_then(|()| self.find(parent, name)));
    }

    fn read(
        &self,
        _: &Request,
        node: INodeNo,
        _: FileHandle,
        position: u64,
        size: u32,
        _: OpenFlags,
        _: Option<LockOwner>,
        reply: ReplyData,
    ) {
        let mut data = vec![0; size as usize];
        let mut rest = &mut data[..];
        match self.files.read(node.0, position, &mut rest) {
            Ok(()) => {
                let len = size as usize - rest.len();
                self.note_read(node.0);
                reply.data(&data[..len]);
            }
            Err(error) => reply.error(errno(error)),
        }
    }

    fn write(
        &self,
        _: &Request,
        node: INodeNo,
        _: FileHandle,
        position: u64,
        mut data: &[u8],
        _: WriteFlags,
        _: OpenFlags,
        _: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        let written = self.files.write(node.0, Position::At(position), &mut data, this_moment());
        match written {
            Ok(written) => reply.written((written.end - written.start) as u32),
            Err(error) => reply.error(errno(error)),
        }
    }

    fn flush(&self, _: &Request, _: INodeNo, _: FileHandle, _: LockOwner, reply: ReplyEmpty) {
        reply.ok();
    }

    fn fsync(&self, _: &Request, node: INodeNo, _: FileHandle, _: bool, reply: ReplyEmpty) {
        empty(reply, self.files.sync(node.0));
    }

    fn fsyncdir(&self, _: &Request, node: INodeNo, _: FileHandle, _: bool, reply: ReplyEmpty) {
        empty(reply, self.files.sync(node.0));
    }

    fn opendir(&self, _: &Request, _: INodeNo, _: OpenFlags, reply: ReplyOpen) {
        reply.opened(FileHandle(self.next.fetch_add(1, Ordering::Relaxed)), FopenFlags::empty());
    }

    fn readdir(
        &self,
        _: &Request,
        node: INodeNo,
        handle: FileHandle,
        position: u64,
        mut reply: ReplyDirectory,
    ) {
        let mut directories = self.directories.lock().unwrap();
        if position == 0 {
            let mut entries = Vec::new();
            for name in [".", ".."] {
                match self.files.lookup(node.0, name.as_bytes()) {
                    Ok((node, kind)) => {
                        if node != self.files.root() {
                            self.files.release(node);
                        }
                        entries.push(Listed { name: name.into(), node, kind });
                    }
                    // The directory was removed. Linux then shows nothing at all.
                    Err(_) => return reply.ok(),
                }
            }
            let result = self.files.list(node.0, b"", &mut |entry| {
                let (name, node, kind) = (entry.name.to_vec(), entry.node, entry.kind);
                entries.push(Listed { name, node, kind });
                true
            });
            if let Err(error) = result {
                return reply.error(errno(error));
            }
            directories.insert(handle.0, entries);
        }
        let entries = directories.get(&handle.0).map(Vec::as_slice).unwrap_or_default();
        for (index, entry) in entries.iter().enumerate().skip(position as usize) {
            let (node, kind) = (INodeNo(entry.node), file_type(entry.kind));
            if reply.add(node, index as u64 + 1, kind, OsStr::from_bytes(&entry.name)) {
                break;
            }
        }
        reply.ok();
    }

    fn releasedir(
        &self,
        _: &Request,
        _: INodeNo,
        handle: FileHandle,
        _: OpenFlags,
        reply: ReplyEmpty,
    ) {
        self.directories.lock().unwrap().remove(&handle.0);
        reply.ok();
    }

    fn statfs(&self, _: &Request, _: INodeNo, reply: ReplyStatfs) {
        let blocks = 1 << 28; // 1 TB. The library does not know how much space there is.
        reply.statfs(blocks, blocks, blocks, 1 << 32, 1 << 32, 4096, 255, 4096);
    }

    fn create(
        &self,
        request: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: Mode,
        _: Mode,
        _: OpenFlags,
        _: bool,
        _: fuser::Owner,
        _: &[SecurityContext<'_>],
        reply: ReplyCreate,
    ) {
        match self.create_any(request, parent, name, New::File, mode) {
            Ok(attr) => {
                let handle = FileHandle(0);
                reply.created(&REMEMBER, &attr, Generation(0), handle, FopenFlags::empty());
            }
            Err(error) => reply.error(errno(error)),
        }
    }
}
