//! Files in containers and volumes, for editors: `/cauldron/v1/files`. `docs/docker-api.md`
//! describes the requests.

use crate::api::{ApiError, JSON, RequestBody, Response, Result, json_line};
use crate::archive::{LONGEST_CHAIN, resolve};
use crate::compression::decompress;
use crate::host::{
    Bytes, FileEdit, FileInfo, FileRelation, MoveFile, Owner, Place, Runtime, RuntimeError,
};
use crate::merge::Spot;
use crate::query::Query;
use crate::tar::{self, Entry, Kind, Reader};
use crate::{Engine, Host};
use futures::channel::mpsc;
use futures::future;
use futures::stream::{self, StreamExt};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::rc::Rc;
use wci_api::files::{FileDetails, FileEntry, FileType};
use wci_api::logins::ThingKind;

/// A file up to this size only changes once all of it has arrived. A client that leaves in the
/// middle does no harm then.
const SMALL: usize = 4 << 20;

/// The permissions of a new file, if nobody asks for others.
pub(crate) const ORDINARY: u32 = 0o644;

/// What the bytes of a request are.
#[derive(Clone, Copy)]
enum Contents {
    /// Those of a file. If it is new, it gets these permissions.
    File { mode: u32 },
    /// A tar archive with files for a folder. It can be compressed.
    Archive,
}

impl<H: Host> Engine<H> {
    pub(crate) async fn files_request(
        &self,
        method: &str,
        action: Option<&str>,
        query: impl Fn(&[&str]) -> Result<Query>,
        body: RequestBody,
        upgrade: bool,
    ) -> Result<Response> {
        let names: &[_] = match action {
            Some("move") => &["container", "volume", "host", "path", "to", "overwrite"],
            Some("copy") => &[
                "container",
                "volume",
                "host",
                "path",
                "toContainer",
                "toVolume",
                "toHost",
                "to",
                "overwrite",
                "move",
            ],
            Some("merge") => &[
                "container",
                "volume",
                "host",
                "path",
                "toContainer",
                "toVolume",
                "toHost",
                "to",
                "suffix",
            ],
            Some("content") if method == "POST" => &["container", "volume", "host", "path", "mode"],
            Some("changes") => &["container", "volume", "host", "files"],
            Some("stat") => &["container", "volume", "host", "path", "follow"],
            None if method == "DELETE" => &["container", "volume", "host", "path", "checkMounts"],
            _ => &["container", "volume", "host", "path"],
        };
        let query = query(names)?;
        let place = self.place(&query, ["container", "volume", "host"]).await?;
        if (method, action) == ("GET", Some("changes")) {
            let lines = self
                .host
                .runtime()
                .follow_files(&place, query.flag("files"))
                .await
                .map_err(failed)?;
            // If the files are gone, there is nothing more to say.
            let lines = lines.take_while(|line| std::future::ready(line.is_ok()));
            return Ok(Response::stream(200, JSON, lines.boxed_local()));
        }
        let path = absolute(&query, "path")?;
        let engine = self.clone();
        match (method, action) {
            ("GET", None) => self.list_files(&place, &path).await,
            ("DELETE", None) => {
                let checked = query.flag("checkMounts");
                let remove = async move {
                    if checked {
                        engine.edit_files(&place, &path, FileEdit::Remove).await
                    } else {
                        engine.remove_files(&place, &path).await
                    }
                };
                Ok(done(self.complete(remove).await?))
            }
            ("GET", Some("stat")) => {
                let details = self.describe_file(&place, &path, query.flag("follow")).await?;
                Ok(Response::json(200, &details))
            }
            ("GET", Some("content")) => self.read_file(&place, &path).await,
            ("POST", Some(action @ ("content" | "archive"))) => {
                let contents = match action {
                    "content" => Contents::File { mode: mode(&query)? },
                    _ => Contents::Archive,
                };
                let guard = self.guard_volume_write(&place)?;
                if upgrade {
                    return Ok(self.upload(place, path, contents, guard));
                }
                let working =
                    self.begin_work(format!("Copying files into {}", self.name_of_place(&place)));
                let data = body.stream();
                let write = async move {
                    let _working = working;
                    let _guard = guard;
                    engine.write(&place, &path, contents, data).await
                };
                Ok(done(self.complete(write).await?))
            }
            ("POST", Some("folder")) => {
                let guard = self.guard_volume_write(&place)?;
                let create = async move {
                    let _guard = guard;
                    engine.create_folder(&place, &path, 0o755).await
                };
                Ok(done(self.complete(create).await?))
            }
            ("POST", Some(action @ ("move" | "copy"))) => {
                let target = if action == "move" {
                    place.clone()
                } else {
                    self.place(&query, ["toContainer", "toVolume", "toHost"]).await?
                };
                let to = absolute(&query, "to")?;
                let moving = action == "move" || query.flag("move");
                let overwrite = (action == "copy" || query.text("overwrite").is_some())
                    .then(|| query.flag("overwrite"));
                let guard = self.guard_volume_write(&target)?;
                let working =
                    self.begin_work(format!("Copying files into {}", self.name_of_place(&target)));
                let copy = async move {
                    let _working = working;
                    let _guard = guard;
                    engine.transfer(&place, &path, &target, &to, moving, overwrite).await
                };
                Ok(done(self.complete(copy).await?))
            }
            ("POST", Some("merge")) => {
                let target = self.place(&query, ["toContainer", "toVolume", "toHost"]).await?;
                if place == target {
                    return Err(ApiError::invalid("Only folders of two places can be merged"));
                }
                let to = Spot { place: target, path: absolute(&query, "to")? };
                let suffix = query.text("suffix").unwrap_or("copy").to_owned();
                if suffix.contains('/') {
                    return Err(ApiError::invalid("suffix cannot have a slash"));
                }
                let from = Spot { place, path };
                let guard = self.guard_volume_write(&to.place)?;
                let working = self
                    .begin_work(format!("Copying files into {}", self.name_of_place(&to.place)));
                let merge = async move {
                    let _working = working;
                    let _guard = guard;
                    engine.merge(from, to, &suffix).await
                };
                Ok(Response::json(200, &self.complete(merge).await?))
            }
            ("GET", Some("archive")) => {
                self.describe_file(&place, &path, false).await?;
                let name = path.rsplit('/').next().unwrap_or_default();
                let archive = self.host.runtime().read_files(&place, &path, name).await;
                Ok(Response::stream(200, "application/x-tar", archive.map_err(failed)?))
            }
            _ => Err(ApiError::not_found(format!("There is no {method} for files"))),
        }
    }

    /// Whose files a request means, by the names of its parameters. The container or the volume has to
    /// exist.
    async fn place(&self, query: &Query, [container, volume, host]: [&str; 3]) -> Result<Place> {
        match (query.text(container), query.text(volume), query.flag(host)) {
            (Some(name), None, false) => {
                self.ask_for_thing(ThingKind::Container, name).await;
                Ok(Place::Container(self.container(name)?.id.clone()))
            }
            (None, Some(name), false) => {
                self.ask_for_thing(ThingKind::Volume, name).await;
                if self.is_volume_being_removed(name) {
                    return Err(ApiError::conflict(format!("The volume {name} is being removed")));
                }
                Ok(Place::Volume(self.volume(name)?.name.clone()))
            }
            (None, None, true) if self.limit().is_some() => {
                Err(self.not_for_projects("use the files of the host", ""))
            }
            (None, None, true) => self.own_files().await,
            _ => Err(ApiError::invalid("Files are in a container, in a volume or on the host")),
        }
    }

    async fn list_files(&self, place: &Place, path: &str) -> Result<Response> {
        let (path, info) = self.find_file(place, path).await?;
        if !info.is_folder() {
            return Err(ApiError::conflict(format!("{path} is not a folder")));
        }
        let files = self.entries(place, &path).await?;
        let mut files: Vec<_> = (files.into_iter())
            .map(|file| entry(file.name, file.info, file.target_mode.map(kind_of)))
            .collect();
        files.sort_by(|one, other| one.name.cmp(&other.name));
        Ok(Response::json(200, &files))
    }

    async fn entries(&self, place: &Place, path: &str) -> Result<Vec<crate::host::FolderEntry>> {
        self.host.runtime().list_files(place, path).await.map_err(failed)
    }

    /// The names of what is in a folder.
    pub(crate) async fn file_names(&self, place: &Place, path: &str) -> Result<Vec<String>> {
        Ok(self.entries(place, path).await?.into_iter().map(|file| file.name).collect())
    }

    /// One file or folder. With `follow`, a link stands for what it leads to.
    async fn describe_file(&self, place: &Place, path: &str, follow: bool) -> Result<FileDetails> {
        let name = |path: &str| path.rsplit_once('/').map(|(_, name)| name.to_owned());
        if follow {
            let (path, info) = self.find_real_file(place, path).await?;
            let entry = entry(name(&path).unwrap_or_default(), info, None);
            return Ok(FileDetails { entry, path: Some(path) });
        }
        let found = self.host.runtime().stat(place, path).await.map_err(failed)?;
        let info = found.ok_or_else(|| ApiError::not_found(format!("There is no {path}")))?;
        let target_type = match info.target {
            Some(_) => self.find_file(place, path).await.ok().map(|(_, info)| kind_of(info.mode)),
            None => None,
        };
        Ok(FileDetails {
            entry: entry(name(path).unwrap_or_default(), info, target_type),
            path: None,
        })
    }

    pub(crate) async fn read_file(&self, place: &Place, path: &str) -> Result<Response> {
        let (path, info) = self.find_file(place, path).await?;
        if info.is_folder() {
            return Err(ApiError::conflict(format!("{path} is a folder")));
        }
        if kind_of(info.mode) != FileType::File {
            return Err(ApiError::conflict(format!("{path} is not an ordinary file")));
        }
        let archive = self.host.runtime().read_files(place, &path, "file").await;
        let mut reader = Reader::new(archive.map_err(failed)?);
        let entry = reader.next().await.map_err(ApiError::internal)?;
        let size = entry.map(|entry| entry.size).unwrap_or_default();
        let data = stream::unfold(reader, |mut reader| async move {
            let piece = reader.data().await.transpose()?;
            Some((piece, reader))
        });
        let mut response = Response::stream(200, "application/octet-stream", data.boxed_local());
        response.headers.insert("content-length".into(), size.to_string());
        Ok(response)
    }

    /// Takes the contents as the input of a connection. The status has to be there before them, so
    /// an error is in the text.
    fn upload(
        &self,
        place: Place,
        path: String,
        contents: Contents,
        guard: Option<crate::volumes::VolumeWriteGuard>,
    ) -> Response {
        let (input, data) = mpsc::channel::<Vec<u8>>(1);
        // If the client leaves in the middle, its input ends as if it were complete.
        let has_left = Rc::new(Cell::new(false));
        let left = Left(has_left.clone());
        let end = stream::once(async move {
            has_left.get().then(|| Err::<Vec<u8>, _>("The client has left".to_owned()))
        });
        let data = data.map(Ok).chain(end.filter_map(std::future::ready)).boxed_local();
        let working = self.begin_work(format!("Copying files into {}", self.name_of_place(&place)));
        let engine = self.clone();
        let answer = stream::once(async move {
            let _working = working;
            let _left = left;
            let _guard = guard;
            let write = {
                let engine = engine.clone();
                async move { engine.write(&place, &path, contents, data).await }
            };
            Ok(json_line(&match engine.complete(write).await {
                Ok(()) => json!({}),
                Err(error) => json!({ "error": error.message }),
            }))
        });
        Response { input: Some(input), ..Response::stream(200, JSON, answer.boxed_local()) }
    }

    async fn write(
        &self,
        place: &Place,
        path: &str,
        contents: Contents,
        data: Bytes,
    ) -> Result<()> {
        match contents {
            Contents::File { mode } => self.write_file(place, path, data, mode).await,
            Contents::Archive => self.unpack(place, path, data).await,
        }
    }

    /// Adds what is in an archive to a folder. All of it belongs to the owner of the folder, for the
    /// same reason as a new file.
    async fn unpack(&self, place: &Place, path: &str, archive: Bytes) -> Result<()> {
        self.unpack_archive(place, path, archive, false).await
    }

    /// Transfers use a complete archive from the machine. Every entry must be new, and
    /// unmodified entries created by this call are removed if unpacking fails or breaks off.
    async fn unpack_archive(
        &self,
        place: &Place,
        path: &str,
        archive: Bytes,
        transfer: bool,
    ) -> Result<()> {
        let (path, info) = self.find_file(place, path).await?;
        if !info.is_folder() {
            return Err(ApiError::conflict(format!("{path} is not a folder")));
        }
        let owner = move |entry| Some(Entry { uid: info.uid, gid: info.gid, ..entry });
        let archive = if transfer {
            tar::rewrite_complete(archive, owner)
        } else {
            tar::rewrite(decompress(archive), owner)
        };
        self.host.runtime().write_files(place, &path, archive, true, transfer).await.map_err(failed)
    }

    /// Replaces the contents of a file, or creates it. Only a new one gets `mode`. It belongs to the
    /// owner of its folder, so that programs which can use the folder can use the file.
    pub(crate) async fn write_file(
        &self,
        place: &Place,
        path: &str,
        data: Bytes,
        mode: u32,
    ) -> Result<()> {
        let (path, owner) = match self.find_file(place, path).await {
            Ok((path, info)) if info.is_folder() => {
                return Err(ApiError::conflict(format!("{path} is a folder")));
            }
            Ok((path, info)) => (path, Owner { uid: info.uid, gid: info.gid }),
            Err(error) if error.status == 404 => {
                let (folder, name) = path.rsplit_once('/').unwrap_or_default();
                let (folder, info) = self.find_file(place, &format!("{folder}/")).await?;
                if !info.is_folder() {
                    return Err(ApiError::conflict(format!("{folder} is not a folder")));
                }
                let owner = Owner { uid: info.uid, gid: info.gid };
                if mode != ORDINARY {
                    // Before the contents, so that nobody can read them even for a moment.
                    self.create_empty(place, &folder, name, mode, owner).await?;
                }
                (format!("{}/{name}", folder.trim_end_matches('/')), owner)
            }
            Err(error) => return Err(error),
        };
        let mut start = Vec::new();
        let mut data = data.fuse();
        while start.len() < SMALL
            && let Some(piece) = data.next().await
        {
            start.extend(piece.map_err(ApiError::invalid)?);
        }
        let data = stream::iter([Ok(start)]).chain(data).boxed_local();
        self.host.runtime().write_file(place, &path, data, owner).await.map_err(failed)
    }

    async fn create_empty(
        &self,
        place: &Place,
        folder: &str,
        name: &str,
        mode: u32,
        Owner { uid, gid }: Owner,
    ) -> Result<()> {
        let modified = self.now().0 as i64;
        let entry = Entry { path: name.into(), mode, uid, gid, modified, ..Entry::default() };
        let mut archive = tar::header(&entry);
        archive.extend(tar::END);
        let archive = stream::iter([Ok(archive)]).boxed_local();
        self.host.runtime().write_files(place, folder, archive, true, false).await.map_err(failed)
    }

    /// Creates a folder and those above it, all with the same permissions.
    pub(crate) async fn create_folder(&self, place: &Place, path: &str, mode: u32) -> Result<()> {
        let mut archive = Vec::new();
        let (mut existing, mut info) = self.find_file(place, "/").await?;
        let mut parts = path.split('/').filter(|part| !part.is_empty()).peekable();
        while let Some(part) = parts.peek() {
            let next = format!("{}/{part}", existing.trim_end_matches('/'));
            match self.find_file(place, &next).await {
                Ok((path, next)) if next.is_folder() => (existing, info) = (path, next),
                Ok((path, _)) => return Err(ApiError::conflict(format!("{path} is not a folder"))),
                Err(error) if error.status == 404 => break,
                Err(error) => return Err(error),
            }
            parts.next();
        }
        let mut path = String::new();
        for part in parts {
            path.push_str(part);
            path.push('/');
            archive.extend(tar::header(&Entry {
                path: path.clone(),
                kind: Kind::Folder,
                mode,
                uid: info.uid,
                gid: info.gid,
                modified: self.now().0 as i64,
                ..Entry::default()
            }));
        }
        if archive.is_empty() {
            return Ok(());
        }
        archive.extend(tar::END);
        let archive = stream::iter([Ok(archive)]).boxed_local();
        let runtime = self.host.runtime();
        runtime.write_files(place, &existing, archive, true, false).await.map_err(failed)
    }

    /// Also copies to another place. A folder goes with everything in it, and a link stays a link. All
    /// of it belongs to the owner of the folder that it comes to, like a new file.
    pub(crate) async fn copy_file(
        &self,
        place: &Place,
        path: &str,
        target: &Place,
        to: &str,
    ) -> Result<()> {
        self.transfer(place, path, target, to, false, Some(false)).await
    }

    async fn transfer(
        &self,
        place: &Place,
        path: &str,
        target: &Place,
        to: &str,
        moving: bool,
        overwrite: Option<bool>,
    ) -> Result<()> {
        let runtime = self.host.runtime();
        // An ordinary rename from Node or Git is a single operation on directory
        // entries, even when both entries are links to the same file.
        let Some(overwrite) = overwrite else {
            if path != to
                && format!("{to}/").starts_with(&format!("{}/", path.trim_end_matches('/')))
            {
                return Err(ApiError::invalid(format!("{path} cannot move into itself")));
            }
            return runtime.move_file(place, path, to, MoveFile::Replace).await.map_err(failed);
        };
        let (folder, name) = to.rsplit_once('/').unwrap_or_default();
        if name.is_empty() || path == "/" {
            return Err(ApiError::invalid("The root folder cannot be copied, nor replaced"));
        }
        let (folder, info) = self.find_real_file(target, &format!("{folder}/")).await?;
        if !info.is_folder() {
            return Err(ApiError::conflict(format!("{folder} is not a folder")));
        }
        let to = format!("{}/{name}", folder.trim_end_matches('/'));
        self.describe_file(place, path, false).await?;
        let relation =
            runtime.compare_files(place, path, target, &to, moving).await.map_err(failed)?;
        // Reporting success would make the editor announce that it deleted the source.
        if relation == FileRelation::Same && overwrite {
            return Err(ApiError::invalid("The source and destination are the same file"));
        }
        if relation == FileRelation::Overlap {
            return Err(ApiError::invalid(format!(
                "{path} cannot be copied into itself or replace a parent folder"
            )));
        }
        let existing = runtime.stat(target, &to).await.map_err(failed)?;
        if existing.is_some() && !overwrite {
            return Err(ApiError::conflict(format!("There is already {to}")));
        }
        // A single file can also be mounted. Verify the machine can check the
        // destination even for a free name, before staging any bytes there.
        if moving {
            self.edit_files(place, path, FileEdit::Check).await?;
        }
        if let Err(error) = self.edit_files(target, &to, FileEdit::Check).await
            && (existing.is_some() || error.status != 404)
        {
            return Err(error);
        }
        let old =
            if existing.is_some() { Some(self.checksum(target, &to, "item").await?) } else { None };
        if moving && relation == FileRelation::Rename {
            return self.install(target, path, &to, old, None).await;
        }

        // The temporary name must be on the destination mount, even for a folder. A closed
        // browser then leaves the original names intact until the single rename below.
        let (name, staged) = self.unused_name(target, &folder).await?;
        let sent = Rc::new(Cell::new(None));
        let staged_changed = Cell::new(false);
        let copy = async {
            let archive = runtime.read_files(place, path, &name).await.map_err(failed)?;
            // A running program may be adding to a log. A copy promises the bytes
            // read, not the contents of a later read of the source.
            let archive = record_copy(comparable(archive), sent.clone());
            self.unpack_archive(target, &folder, archive, true).await?;
            let saved = sent
                .get()
                .ok_or_else(|| ApiError::conflict(format!("Incomplete copy of {path}")))?;
            if self.checksum(target, &staged, &name).await? != saved {
                staged_changed.set(true);
                return Err(ApiError::conflict(format!("Incomplete copy of {path}")));
            }
            if moving && self.checksum(place, path, &name).await? != saved {
                return Err(changed(path));
            }
            Ok(saved)
        }
        .await;
        let saved = match copy {
            Ok(saved) => saved,
            Err(error) => {
                let retire_as = (!staged_changed.get()).then(|| sent.get()).flatten();
                return Err(self
                    .cleanup_staged(target, path, &staged, &name, retire_as, error)
                    .await);
            }
        };
        self.install(target, &staged, &to, old, Some((&name, saved))).await?;
        let finish = async {
            if moving {
                if self.checksum(target, &to, &name).await? != saved
                    || self.checksum(place, path, &name).await? != saved
                {
                    return Err(changed(path));
                }
                self.retire(place, path, &name, saved).await?;
            }
            // A mount may have appeared at the source since the copy started.
            // Keep the displaced entry until the source has actually moved.
            if old.is_some() && self.checksum(target, &to, &name).await? != saved {
                return Err(changed(&to));
            }
            Ok(())
        }
        .await;
        match (finish, old) {
            (Err(error), Some(_)) => Err(ApiError::conflict(format!(
                "Check {staged} for the previous contents of {to}. {error}"
            ))),
            // From here on, only retire knows the current name of the displaced entry.
            (Ok(()), Some(old)) => self.retire(target, &staged, "item", old).await,
            (result, None) => result,
        }
    }

    /// A second writer could have added a file or replaced the temporary entry.
    /// `unpack_archive(..., true)` already rolled back partial entries it created; when the
    /// complete archive was sent and not already known to differ, retire it in one pass.
    async fn cleanup_staged(
        &self,
        place: &Place,
        path: &str,
        staged: &str,
        name: &str,
        saved: Option<[u8; 32]>,
        mut error: ApiError,
    ) -> ApiError {
        if let Some(saved) = saved
            && !matches!(self.host.runtime().stat(place, staged).await, Ok(None))
            && let Err(problem) = self.retire(place, staged, name, saved).await
        {
            let text = problem.to_string();
            append_sentence(&mut error.message, &text);
            if text.contains("Check /") {
                return error;
            }
        }
        if matches!(self.host.runtime().stat(place, staged).await, Ok(None)) {
            let prefix = path.trim_end_matches('/');
            error.message = error
                .message
                .replace(&format!("{staged}/"), &format!("{prefix}/"))
                .replace(staged, path);
        } else if !error.message.contains("Check /") {
            append_sentence(&mut error.message, &format!("Check {staged} too"));
        }
        error
    }

    /// Somebody else can have put a new file at a public name since the last check.
    /// Take the entry first and only remove a private name after checking it again.
    async fn retire(&self, place: &Place, path: &str, name: &str, saved: [u8; 32]) -> Result<()> {
        let parent = path.rsplit_once('/').unwrap_or_default().0;
        let (_, retired) = self
            .unused_name(place, parent)
            .await
            .map_err(|error| ApiError::conflict(format!("Check {path}. {error}")))?;
        if let Some(mount) = self
            .try_edit_files(place, path, FileEdit::MoveTo(retired.clone()))
            .await
            .map_err(|error| {
                ApiError::conflict(format!(
                    "Cannot confirm the rename ({error}). Check {path} and {retired}"
                ))
            })?
        {
            return Err(mounted(&mount));
        }
        if !matches!(self.checksum(place, &retired, name).await, Ok(actual) if actual == saved) {
            if self.edit_files(place, &retired, FileEdit::MoveTo(path.into())).await.is_err() {
                return Err(ApiError::conflict(format!("{path} changed. Check {retired} too")));
            }
            return Err(changed(path));
        }
        self.edit_files(place, &retired, FileEdit::Remove)
            .await
            .map_err(|error| ApiError::conflict(format!("Check {retired}. {error}")))
    }

    async fn unused_name(&self, place: &Place, folder: &str) -> Result<(String, String)> {
        let name = format!(".cauldron-{}", self.new_id());
        let path = format!("{}/{name}", folder.trim_end_matches('/'));
        if self.host.runtime().stat(place, &path).await.map_err(failed)?.is_some() {
            return Err(ApiError::conflict(format!("There is already {path}")));
        }
        Ok((name, path))
    }

    /// Exchange also works for non-empty folders. Keep the displaced copy until the rename
    /// has reached disk and we have checked which file it actually displaced.
    async fn install(
        &self,
        place: &Place,
        from: &str,
        to: &str,
        old: Option<[u8; 32]>,
        staged: Option<(&str, [u8; 32])>,
    ) -> Result<()> {
        let ready = match old {
            Some(saved) => self
                .checksum(place, to, "item")
                .await
                .and_then(|now| if now == saved { Ok(()) } else { Err(changed(to)) }),
            None => self.edit_files(place, from, FileEdit::MoveTo(to.into())).await,
        };
        if let Err(error) = ready {
            if let Some((name, saved)) = staged {
                return Err(self.cleanup_staged(place, to, from, name, Some(saved), error).await);
            }
            return Err(error);
        }
        let Some(old) = old else { return Ok(()) };
        // A lost reply may mean the exchange succeeded. Only a returned mount
        // tells us that neither name changed as part of this exchange.
        if let Some(mount) = self
            .try_edit_files(place, from, FileEdit::ExchangeWith(to.into()))
            .await
            .map_err(|error| {
                ApiError::conflict(format!(
                    "Cannot confirm the replacement of {to} ({error}). Check {from} too"
                ))
            })?
        {
            let error = mounted(&mount);
            if let Some((name, saved)) = staged {
                if !matches!(self.checksum(place, to, "item").await, Ok(now) if now == old) {
                    return Err(ApiError::conflict(format!("{error} Check {from} too")));
                }
                return Err(self.cleanup_staged(place, to, from, name, Some(saved), error).await);
            }
            return Err(error);
        }
        let actual = self.checksum(place, from, "item").await.map_err(|error| {
            ApiError::conflict(format!(
                "Cannot verify {from} after replacing {to} ({error}). Check {from} and {to}"
            ))
        })?;
        if actual != old {
            return Err(ApiError::conflict(format!(
                "{to} changed. Its previous contents are at {from}"
            )));
        }
        if staged.is_none() {
            self.retire(place, from, "item", old).await?;
        }
        Ok(())
    }

    /// Use the same archive name on both sides so that even hard links compare.
    async fn checksum(&self, place: &Place, path: &str, name: &str) -> Result<[u8; 32]> {
        let archive = self.host.runtime().read_files(place, path, name).await.map_err(failed)?;
        let mut archive = comparable(archive);
        let mut digest = Sha256::new();
        while let Some(piece) = archive.next().await {
            digest.update(piece.map_err(ApiError::internal)?);
        }
        Ok(digest.finalize().into())
    }

    /// A recursive removal can delete earlier siblings before it reaches a mount.
    /// Check before staging and again in the view that does each rename or removal.
    async fn edit_files(&self, place: &Place, path: &str, edit: FileEdit) -> Result<()> {
        if let Some(name) = self.try_edit_files(place, path, edit).await? {
            return Err(mounted(&name));
        }
        Ok(())
    }

    async fn try_edit_files(
        &self,
        place: &Place,
        path: &str,
        edit: FileEdit,
    ) -> Result<Option<String>> {
        if path == "/" {
            return Err(ApiError::invalid("The root folder has to stay"));
        }
        let runtime = self.host.runtime();
        if matches!(place, Place::Volume(_)) {
            match edit {
                FileEdit::Check => Ok(()),
                FileEdit::Remove => runtime.remove_files(place, path).await,
                FileEdit::MoveTo(to) => runtime.move_file(place, path, &to, MoveFile::Refuse).await,
                FileEdit::ExchangeWith(to) => {
                    runtime.move_file(place, path, &to, MoveFile::Exchange).await
                }
            }
            .map_err(failed)?;
            return Ok(None);
        }
        runtime.edit_files(place, path, edit).await.map_err(failed)
    }

    pub(crate) async fn remove_files(&self, place: &Place, path: &str) -> Result<()> {
        if path == "/" {
            return Err(ApiError::invalid("The root folder has to stay"));
        }
        self.host.runtime().remove_files(place, path).await.map_err(failed)
    }

    /// Where a path leads, through all links, and what is there.
    pub(crate) async fn find_file(&self, place: &Place, path: &str) -> Result<(String, FileInfo)> {
        let path = resolve("/", path);
        let found = self.host.runtime().stat(place, &path).await.map_err(failed)?;
        let info = found.ok_or_else(|| ApiError::not_found(format!("There is no {path}")))?;
        if info.target.is_some() {
            // A relative link starts in its real folder, which may have another name here.
            return self.find_real_file(place, &path).await;
        }
        Ok((path, info))
    }

    /// The same, but the path in the answer has no links on the way either.
    pub(crate) async fn find_real_file(
        &self,
        place: &Place,
        path: &str,
    ) -> Result<(String, FileInfo)> {
        let mut path = resolve("/", path);
        'follow: for _ in 0..LONGEST_CHAIN {
            // Most paths have no links, so asking about all folders at once is enough.
            let ends = path.match_indices('/').skip(1).map(|(at, _)| at).chain([path.len()]);
            let steps = future::join_all(ends.map(|end| {
                let step = path[..end].to_owned();
                async { (self.host.runtime().stat(place, &step).await, step) }
            }))
            .await;
            for (info, step) in steps {
                let info = info.map_err(failed)?;
                let info =
                    info.ok_or_else(|| ApiError::not_found(format!("There is no {path}")))?;
                if let Some(target) = &info.target {
                    // A link inside the target must be followed before a later `..`.
                    let start = if target.starts_with('/') {
                        0
                    } else {
                        step.rfind('/').expect("absolute path") + 1
                    };
                    path.replace_range(start..step.len(), target);
                    continue 'follow;
                }
                if step.len() == path.len() {
                    return Ok((resolve("/", &path), info));
                }
            }
        }
        Err(leads_to_itself(&path))
    }
}

/// The copy inherits the destination owner's IDs. No other changes are expected.
fn comparable(archive: Bytes) -> Bytes {
    tar::rewrite_complete(archive, |entry| Some(Entry { uid: 0, gid: 0, ..entry }))
}

/// Only the successful end of the stream gives us a checksum to use for cleanup.
fn record_copy(archive: Bytes, sent: Rc<Cell<Option<[u8; 32]>>>) -> Bytes {
    let state = (archive, Sha256::new(), sent);
    stream::try_unfold(state, |(mut archive, mut sum, sent)| async move {
        match archive.next().await {
            Some(piece) => {
                let bytes = piece?;
                sum.update(&bytes);
                Ok(Some((bytes, (archive, sum, sent))))
            }
            None => {
                sent.set(Some(sum.finalize().into()));
                Ok(None)
            }
        }
    })
    .boxed_local()
}

fn append_sentence(message: &mut String, sentence: &str) {
    if message.ends_with('.') {
        message.push(' ');
    } else {
        message.push_str(". ");
    }
    message.push_str(sentence);
}

fn mounted(name: &str) -> ApiError {
    ApiError::conflict(format!(
        "{name} includes a mounted file or folder. Choose a folder without mounts."
    ))
}

fn changed(path: &str) -> ApiError {
    ApiError::conflict(format!("{path} changed during the copy"))
}

fn leads_to_itself(path: &str) -> ApiError {
    ApiError::invalid(format!("{path} is a link that leads to itself"))
}

/// `target_type` says what is at the end of a link.
fn entry(name: String, info: FileInfo, target_type: Option<FileType>) -> FileEntry {
    FileEntry {
        name,
        kind: kind_of(info.mode),
        size: info.size,
        mode: info.mode & 0o7777,
        user: info.uid,
        group: info.gid,
        modified: info.modified,
        ino: info.ino,
        target_type: info.target.is_some().then_some(target_type),
        target: info.target,
    }
}

/// Dropped together with the answer, when nobody waits for it any more.
struct Left(Rc<Cell<bool>>);

impl Drop for Left {
    fn drop(&mut self) {
        self.0.set(true);
    }
}

fn done((): ()) -> Response {
    Response::empty(204)
}

/// The permissions for a new file, in octal digits as in `chmod`.
fn mode(query: &Query) -> Result<u32> {
    let Some(text) = query.text("mode") else { return Ok(ORDINARY) };
    let mode = u32::from_str_radix(text, 8).ok().filter(|mode| *mode <= 0o7777);
    mode.ok_or_else(|| ApiError::invalid(format!("mode must be like 600, not {text}")))
}

/// A path without `.`, `..` and links that nobody has asked for.
fn absolute(query: &Query, name: &str) -> Result<String> {
    let path = query.text(name).ok_or_else(|| ApiError::invalid(format!("{name} is missing")))?;
    Ok(resolve("/", path))
}

pub(crate) fn failed(error: RuntimeError) -> ApiError {
    match error {
        // A file is in the way of a folder, or the other way round.
        RuntimeError::NotDirectory(message) => ApiError::conflict(message),
        error => error.into(),
    }
}

pub(crate) fn kind_of(mode: u32) -> FileType {
    match mode & 0o170_000 {
        0o040_000 => FileType::Directory,
        0o120_000 => FileType::Symlink,
        0o060_000 | 0o020_000 => FileType::Device,
        0o010_000 => FileType::Pipe,
        0o140_000 => FileType::Socket,
        _ => FileType::File,
    }
}
