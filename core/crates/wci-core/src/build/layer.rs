//! Writes the layer of a step that only puts files somewhere: `COPY`, `ADD` and `WORKDIR`. It never
//! has to run anything. What it needs to know about the files that are there, it asks the machine.

use super::files::{Files, Picked, follow, is_folder, join, parent};
use crate::Host;
use crate::api::{ApiError, Result};
use crate::compression::{decompress, unreadable};
use crate::host::Bytes;
use crate::tar::{self, Entry, Kind, Reader};
use futures::SinkExt;
use futures::channel::mpsc;
use std::collections::HashMap;
use std::rc::Rc;
use wci_api::room::Room;
use wci_dockerfile::go::clean;
use wci_dockerfile::mode::Mode;

/// The permissions of folders that nobody has described.
const NEW_FOLDER: u32 = 0o755;
/// So many bytes go out at once.
const PIECE: usize = 64 << 10;
/// About how many bytes a file takes up in `written` besides its path.
const FILE: usize = 100;
/// The error if nobody takes the archive any more. Whoever takes it knows a better one.
pub(super) const REFUSED: &str = "nobody takes the layer";

pub(super) struct Layer<H: Host> {
    /// The files below. `None` if there are none, or if the layer must not depend on them.
    base: Option<Rc<Files<H>>>,
    /// What is in the layer until now, by its absolute path.
    written: HashMap<String, What>,
    /// For `written`. A small archive can have millions of files.
    room: Room,
    output: mpsc::Sender<Result<Vec<u8>, String>>,
    waiting: Vec<u8>,
    /// Nanoseconds since 1970.
    now: i64,
}

/// Who gets the files, and what they may do with them.
#[derive(Clone, Default)]
pub(super) struct Changes {
    /// `--chown`
    pub owner: Option<(u32, u32)>,
    /// `--chmod`
    pub mode: Option<Mode>,
}

/// What is at a path.
#[derive(Clone, Debug, PartialEq, Eq)]
enum What {
    /// With what is needed to write it again: permissions and owners.
    Folder(u32, u32, u32),
    Link(String),
    Other,
}

impl Changes {
    fn apply(&self, entry: &mut Entry) {
        if let Some((uid, gid)) = self.owner {
            (entry.uid, entry.gid) = (uid, gid);
        }
        if let Some(mode) = &self.mode
            && entry.kind != Kind::Link
        {
            entry.mode = mode.apply(entry.mode, entry.kind == Kind::Folder);
        }
    }

    /// The permissions of folders that have to be there first.
    fn folder_mode(&self) -> u32 {
        match self.mode {
            Some(Mode::Number(mode)) => mode,
            _ => NEW_FOLDER,
        }
    }
}

impl<H: Host> Layer<H> {
    /// The archive comes out of `output` while something writes it.
    pub fn new(
        base: Option<Rc<Files<H>>>,
        output: mpsc::Sender<Result<Vec<u8>, String>>,
        now: crate::Time,
    ) -> Self {
        let (written, waiting) = (HashMap::new(), Vec::new());
        let room = Room::new(512 << 20, "a layer has too many files");
        Layer { base, written, room, output, waiting, now: now.0 as i64 }
    }

    pub async fn finish(mut self) -> Result<()> {
        self.send(&tar::END).await?;
        self.flush().await
    }

    async fn send(&mut self, piece: &[u8]) -> Result<()> {
        self.waiting.extend(piece);
        if self.waiting.len() < PIECE { Ok(()) } else { self.flush().await }
    }

    async fn flush(&mut self) -> Result<()> {
        let piece = std::mem::take(&mut self.waiting);
        self.output.send(Ok(piece)).await.map_err(|_| ApiError::internal(REFUSED))
    }

    async fn what(&self, path: &str) -> Result<Option<What>> {
        if path == "/" {
            return Ok(Some(What::Folder(NEW_FOLDER, 0, 0)));
        }
        if let Some(what) = self.written.get(path) {
            return Ok(Some(what.clone()));
        }
        let Some(base) = &self.base else { return Ok(None) };
        Ok(base.stat(path).await?.map(|info| match info.target {
            Some(target) => What::Link(target),
            None if is_folder(&info) => What::Folder(info.mode & 0o7777, info.uid, info.gid),
            None => What::Other,
        }))
    }

    async fn resolve(&self, path: &str) -> Result<String> {
        let target = async |path: &str| {
            Ok(match self.what(path).await? {
                Some(What::Link(target)) => Some(target),
                _ => None,
            })
        };
        follow(path, target).await
    }

    /// Writes the header of a file. Its path is the one in the image.
    async fn write(&mut self, entry: Entry) -> Result<()> {
        let what = match entry.kind {
            Kind::Folder => What::Folder(entry.mode, entry.uid, entry.gid),
            Kind::Link => What::Link(entry.target.clone()),
            _ => What::Other,
        };
        let bytes = FILE + entry.path.len() + entry.target.len();
        self.room.take(bytes).map_err(ApiError::invalid)?;
        self.written.insert(entry.path.clone(), what);
        let mut entry = entry;
        entry.path.remove(0);
        if entry.kind == Kind::HardLink {
            entry.target.remove(0);
        }
        if entry.kind == Kind::Folder {
            entry.path.push('/');
        }
        self.send(&tar::header(&entry)).await
    }

    /// Creates a folder and the ones above it. The ones that are there are in the layer, too,
    /// because something in them changes.
    pub async fn folders(
        &mut self,
        path: &str,
        changes: &Changes,
        modified: Option<i64>,
    ) -> Result<()> {
        if path == "/" {
            return Ok(());
        }
        let ends = path.match_indices('/').skip(1).map(|(at, _)| at).chain([path.len()]);
        for end in ends {
            let folder = &path[..end];
            if matches!(self.written.get(folder), Some(What::Folder(..))) {
                continue;
            }
            let (uid, gid) = changes.owner.unwrap_or_default();
            let (mode, uid, gid) = match self.what(folder).await? {
                None => (changes.folder_mode(), uid, gid),
                Some(What::Folder(mode, uid, gid)) => (mode, uid, gid),
                Some(_) => {
                    return Err(ApiError::invalid(format!("mkdir {folder}: not a directory")));
                }
            };
            let modified = modified.filter(|_| end == path.len()).unwrap_or(self.now);
            let (path, kind) = (folder.to_owned(), Kind::Folder);
            self.write(Entry { path, kind, mode, uid, gid, modified, ..Entry::default() }).await?;
        }
        Ok(())
    }

    /// `WORKDIR`. If the folder is there, nothing changes.
    pub async fn make_folder(&mut self, path: &str, owner: (u32, u32)) -> Result<()> {
        let path = self.resolve(path).await?;
        if matches!(self.what(&path).await?, Some(What::Folder(..))) {
            return Ok(());
        }
        let changes = Changes { owner: Some(owner), mode: None };
        self.folders(&path, &changes, None).await
    }

    /// Creates the folder that a destination is in, or the destination itself if it ends with `/` or
    /// `/.`, because then it has to be one. Returns where the destination is without links.
    async fn prepare(
        &mut self,
        destination: &str,
        changes: &Changes,
        modified: Option<i64>,
    ) -> Result<String> {
        let is_folder = destination.ends_with('/') || destination.ends_with("/.");
        let path = clean(destination);
        let folder = self.resolve(if is_folder { &path } else { parent(&path) }).await?;
        self.folders(&folder, changes, modified.filter(|_| is_folder)).await?;
        self.resolve(&path).await
    }

    /// Does what BuildKit does, step by step: `Copy` in `fsutil/copy/copy.go`.
    pub async fn copy(
        &mut self,
        picked: &Picked<H>,
        destination: &str,
        changes: &Changes,
    ) -> Result<()> {
        // A folder keeps the time of the one that it is a copy of.
        let time = picked.is_folder().then(|| picked.info.modified.saturating_mul(1_000_000));
        let mut to = self.prepare(destination, changes, time).await?;
        match (self.what(&to).await?, picked.is_folder()) {
            (Some(What::Folder(..)), false) => to = join(&to, &picked.name),
            (None | Some(What::Folder(..)), true) => self.folders(&to, changes, time).await?,
            (Some(_), true) => return Err(not_a_folder(&to)),
            (_, false) => {}
        }

        let mut contents = picked.contents().await?;
        while let Some(mut entry) = contents.next().await? {
            if entry.path.is_empty() && entry.kind == Kind::Folder {
                continue;
            }
            entry.path = join(&to, &entry.path);
            if entry.kind == Kind::HardLink {
                entry.target = join(&to, &entry.target);
            }
            let there = self.what(&entry.path).await?;
            match (there, entry.kind == Kind::Folder) {
                (None | Some(What::Folder(..)), true) => {}
                (Some(_), true) => return Err(not_a_folder(&entry.path)),
                (Some(What::Folder(..)), false) => {
                    let path = &entry.path;
                    let message = format!("cannot replace to directory {path} with file");
                    return Err(ApiError::invalid(message));
                }
                (_, false) => {}
            }
            changes.apply(&mut entry);
            let size = entry.size;
            self.write(entry).await?;
            while let Some(piece) = contents.data().await? {
                self.send(&piece).await?;
            }
            self.send(&tar::fill_up(size)).await?;
        }
        Ok(())
    }

    /// Writes the files in an archive. Returns false if it is none.
    pub async fn unpack(
        &mut self,
        archive: Bytes,
        destination: &str,
        changes: &Changes,
    ) -> Result<bool> {
        let (format, archive) = unreadable(archive).await.map_err(ApiError::internal)?;
        if let Some(format) = format {
            return Err(ApiError::unsupported(format!(
                "ADD cannot unpack files that are compressed with {format} yet. Use gzip, or COPY"
            )));
        }
        let mut reader = Reader::new(decompress(archive));
        let Ok(Some(first)) = reader.next().await else { return Ok(false) };
        let folder = self.resolve(destination).await?;
        self.folders(&folder, &Changes { owner: changes.owner, mode: None }, None).await?;
        let place = |path: &str| {
            let path = clean(path.trim_start_matches('/'));
            match path.split('/').next() {
                Some("..") => Err(ApiError::invalid(format!(
                    "the archive has a file that is outside of its folder: {path}"
                ))),
                _ => Ok(join(&folder, if path == "." { "" } else { &path })),
            }
        };
        let mut next = Some(first);
        while let Some(mut entry) = next {
            entry.path = place(&entry.path)?;
            if entry.path == folder {
                next = reader.next().await.map_err(ApiError::invalid)?;
                continue;
            }
            // Other than for `COPY`, a link in the archive can lead to where a file goes.
            let above = self.resolve(parent(&entry.path)).await?;
            self.folders(&above, &Changes::default(), None).await?;
            entry.path = join(&above, entry.path.rsplit('/').next().unwrap_or_default());
            if entry.kind == Kind::HardLink {
                entry.target = place(&entry.target)?;
            }
            if let Some((uid, gid)) = changes.owner {
                (entry.uid, entry.gid) = (uid, gid);
            }
            let size = entry.size;
            self.write(entry).await?;
            while let Some(piece) = reader.data().await.map_err(ApiError::invalid)? {
                self.send(&piece).await?;
            }
            self.send(&tar::fill_up(size)).await?;
            next = reader.next().await.map_err(ApiError::invalid)?;
        }
        Ok(true)
    }

    /// Writes a file that is not from any folder, but from a here-document.
    pub async fn put(
        &mut self,
        name: &str,
        data: Vec<u8>,
        destination: &str,
        changes: &Changes,
    ) -> Result<()> {
        let mut to = self.prepare(destination, changes, None).await?;
        if matches!(self.what(&to).await?, Some(What::Folder(..))) {
            to = join(&to, name);
        }
        if matches!(self.what(&to).await?, Some(What::Folder(..))) {
            return Err(ApiError::invalid(format!("cannot replace to directory {to} with file")));
        }
        let (size, modified) = (data.len() as u64, self.now);
        let mut entry = Entry { path: to, mode: 0o644, size, modified, ..Entry::default() };
        changes.apply(&mut entry);
        self.write(entry).await?;
        self.send(&data).await?;
        self.send(&tar::fill_up(size)).await
    }
}

fn not_a_folder(path: &str) -> ApiError {
    ApiError::invalid(format!("cannot copy to non-directory: {path}"))
}
