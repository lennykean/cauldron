//! The files of containers: `docker cp`, `docker export` and `docker diff`.

use crate::api::{ApiError, RequestBody, Response, Result};
use crate::container::{Container, Definition};
use crate::host::{ChangeKind, FileInfo, Place, Runtime, RuntimeError};
use crate::mounts::MountPoint;
use crate::query::Query;
use crate::{Engine, Host, Time};
use std::path::Path;
use std::rc::Rc;
use wci_api::containers::{
    ADDED, CHANGED, DELETED, FileChange, GO_DIRECTORY, GO_SYMLINK, PathStat,
};

/// Where `docker cp` finds out what is at a path, before it asks for the files.
const PATH_STAT: &str = "x-docker-container-path-stat";
const TAR: &str = "application/x-tar";
const READ_ONLY_VOLUME: &str = "mounted volume is marked read-only";

/// How many links in a row can lead to a file. Linux has the same limit.
pub(crate) const LONGEST_CHAIN: usize = 40;

// Linux's numbers for the kinds of files, in `st_mode`.
const KIND: u32 = 0o170_000;
const FOLDER: u32 = 0o040_000;
const LINK: u32 = 0o120_000;

impl<H: Host> Container<H> {
    pub(crate) fn place(&self) -> Place {
        Place::Container(self.id.clone())
    }
}

impl FileInfo {
    pub(crate) fn is_folder(&self) -> bool {
        self.mode & KIND == FOLDER
    }

    fn is_link(&self) -> bool {
        self.mode & KIND == LINK
    }
}

impl<H: Host> Engine<H> {
    // --- docker cp

    /// Tells what is at a path. The answer is in a header, and there is no body.
    pub(crate) async fn stat_path(
        &self,
        container: &Container<H>,
        name: &str,
        query: &Query,
    ) -> Result<Response> {
        let path = path_in(query)?;
        let info = self.file(container, name, &path).await?;
        let mut response = Response::empty(200);
        let stat = self.path_stat(container, &path, &info).await?;
        response.headers.insert(PATH_STAT.into(), stat);
        Ok(response)
    }

    pub(crate) async fn read_archive(
        &self,
        container: &Container<H>,
        name: &str,
        query: &Query,
    ) -> Result<Response> {
        let path = path_in(query)?;
        let info = self.file(container, name, &path).await?;
        let stat = self.path_stat(container, &path, &info).await?;
        let files =
            self.host.runtime().read_files(&container.place(), &path, last_part(&path)).await?;
        let mut response = Response::stream(200, TAR, files);
        response.headers.insert(PATH_STAT.into(), stat);
        Ok(response)
    }

    pub(crate) async fn write_archive(
        &self,
        container: &Container<H>,
        name: &str,
        query: &Query,
        body: RequestBody,
    ) -> Result<Response> {
        let path = path_in(query)?;
        // The machine follows a link at the end only if something comes after it.
        let folder = format!("{}/.", path.trim_end_matches('/'));
        let info = match self.host.runtime().stat(&container.place(), &folder).await {
            Ok(Some(info)) => info,
            // It can be a file. Docker's words have the path from the request.
            Ok(None) | Err(RuntimeError::NotDirectory(_)) => {
                self.file(container, name, &path).await?
            }
            Err(error) => return Err(error.into()),
        };
        if !info.is_folder() {
            return Err(ApiError::invalid("extraction point is not a directory"));
        }
        check_is_writable(&container.definition(), &path)?;
        let _working = self.begin_work(format!("Copying files into {}", container.name()));
        let keep_kind = query.flag("noOverwriteDirNonDir");
        let mut archive = crate::compression::decompress(body.stream());
        if query.flag("copyUIDGID") {
            archive = self.for_user_of(container, archive).await?;
        }
        let place = container.place();
        let written =
            self.host.runtime().write_files(&place, &folder, archive, keep_kind, false).await;
        match written {
            Ok(()) => Ok(Response::empty(200)),
            // A link has led to another mount.
            Err(RuntimeError::ReadOnly(_)) => Err(ApiError::invalid(READ_ONLY_VOLUME)),
            Err(error) => Err(error.into()),
        }
    }

    /// What is at a path. If there is nothing, the error is Docker's, with the container's `name`
    /// as the client wrote it.
    async fn file(&self, container: &Container<H>, name: &str, path: &str) -> Result<FileInfo> {
        let found = match self.host.runtime().stat(&container.place(), path).await {
            Err(RuntimeError::NotDirectory(_)) => {
                return Err(ApiError::internal(format!("lstat {path}: not a directory")));
            }
            found => found?,
        };
        let not_found =
            || ApiError::not_found(format!("Could not find the file {path} in container {name}"));
        found.ok_or_else(not_found)
    }

    /// The text of the header.
    async fn path_stat(
        &self,
        container: &Container<H>,
        path: &str,
        info: &FileInfo,
    ) -> Result<String> {
        let mut link_target = String::new();
        let (mut place, mut at) = (path.to_owned(), info.clone());
        for _ in 0..LONGEST_CHAIN {
            let Some(target) = at.target.take().filter(|_| at.is_link()) else { break };
            place = resolve(&place, &target);
            link_target = place.clone();
            match self.host.runtime().stat(&container.place(), &place).await? {
                Some(next) => at = next,
                None => break,
            }
        }
        let stat = PathStat {
            name: last_part(path).into(),
            size: info.size as i64,
            mode: go_mode(info.mode),
            mtime: Time(u64::try_from(info.modified).unwrap_or_default() * 1_000_000),
            link_target,
        };
        let json = serde_json::to_vec(&stat).expect("answers are always valid JSON");
        Ok(wci_api::base64::encode(&json))
    }

    // --- docker export and docker diff

    pub(crate) async fn export(&self, container: &Rc<Container<H>>) -> Result<Response> {
        let files = self.host.runtime().read_files(&container.place(), "/", "").await?;
        self.emit_container(container, "export", []);
        Ok(Response::stream(200, "application/octet-stream", files))
    }

    pub(crate) async fn changes(&self, container: &Container<H>) -> Result<Response> {
        let changes = self.host.runtime().changes(&container.id).await?;
        let changes = changes.into_iter().map(|change| FileChange {
            path: change.path,
            kind: match change.kind {
                ChangeKind::Changed => CHANGED,
                ChangeKind::Added => ADDED,
                ChangeKind::Deleted => DELETED,
            },
        });
        let changes: Vec<_> = changes.collect();
        Ok(Response::json(200, &(!changes.is_empty()).then_some(changes)))
    }
}

/// Nobody can copy files to where programs in the container cannot write either.
fn check_is_writable(definition: &Definition, path: &str) -> Result<()> {
    let path = resolve("/", path);
    let has_path = |point: &&MountPoint| Path::new(&path).starts_with(point.mount.target());
    let mounts = definition.mounts.iter().filter(has_path);
    let innermost = mounts.max_by_key(|point| point.mount.target().len());
    Err(ApiError::invalid(match innermost {
        Some(point) if point.mount.is_read_only() => READ_ONLY_VOLUME,
        None if definition.host_config.readonly_rootfs => "container rootfs is marked read-only",
        _ => return Ok(()),
    }))
}

/// The path in the request. As in Docker, all paths begin at the root. A slash or `/.` at the end
/// stays, because then a link there is followed.
fn path_in(query: &Query) -> Result<String> {
    let path = query.text("path").ok_or_else(|| {
        // Docker's words.
        ApiError::invalid("bad parameter: path cannot be empty")
    })?;
    let mut clean = resolve("/", path);
    let end = [".", "/"].iter().find(|end| path != "/" && path.ends_with(*end));
    match end {
        Some(&".") if path.ends_with("/.") || path == "." => {
            clean = format!("{}/.", clean.trim_end_matches('/'));
        }
        Some(&"/") if clean != "/" => clean.push('/'),
        _ => {}
    }
    Ok(clean)
}

/// The name that Docker gives to the files: `ssl` for `/etc/ssl/`, `.` for `/etc/ssl/.`, and `/` for
/// `/`.
fn last_part(path: &str) -> &str {
    match path.trim_end_matches('/') {
        "" => "/",
        path => path.rsplit('/').next().unwrap_or_default(),
    }
}

/// Where a link at `path` leads. The result has no `.` and no `..`.
pub(crate) fn resolve(path: &str, target: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if !target.starts_with('/') {
        parts.extend(path.split('/'));
        parts.pop();
    }
    let mut clean: Vec<&str> = Vec::new();
    for part in parts.into_iter().chain(target.split('/')) {
        match part {
            "" | "." => {}
            ".." => drop(clean.pop()),
            part => clean.push(part),
        }
    }
    format!("/{}", clean.join("/"))
}

/// Go has its own numbers for everything except the nine lowest bits.
fn go_mode(mode: u32) -> u32 {
    let kind = match mode & KIND {
        FOLDER => GO_DIRECTORY,
        LINK => GO_SYMLINK,
        0o060_000 => 1 << 26,               // A disk.
        0o020_000 => (1 << 26) | (1 << 21), // Any other device.
        0o010_000 => 1 << 25,               // A pipe.
        0o140_000 => 1 << 24,               // A socket.
        _ => 0,
    };
    let special = [(0o4000, 1 << 23), (0o2000, 1 << 22), (0o1000, 1 << 20)];
    let special = special.iter().filter(|(bit, _)| mode & bit != 0).map(|(_, bit)| bit);
    kind | special.sum::<u32>() | mode & 0o777
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(text: &str) -> String {
        path_in(&Query::parse(&format!("path={text}"), "", &["path"]).unwrap()).unwrap()
    }

    #[test]
    fn paths_begin_at_the_root() {
        for (given, expected, name) in [
            ("/etc/ssl", "/etc/ssl", "ssl"),
            ("etc/ssl", "/etc/ssl", "ssl"),
            ("/etc//ssl/", "/etc/ssl/", "ssl"),
            ("/etc/ssl/.", "/etc/ssl/.", "."),
            ("../../etc/../bin", "/bin", "bin"),
            ("/", "/", "/"),
            ("/.", "/.", "."),
            (".", "/.", "."),
            ("/a.", "/a.", "a."),
            ("/a..", "/a..", "a.."),
        ] {
            assert_eq!(
                (path(given).as_str(), last_part(&path(given))),
                (expected, name),
                "{given}"
            );
        }
        assert!(path_in(&Query::default()).is_err());
    }

    #[test]
    fn links_lead_somewhere() {
        assert_eq!(resolve("/bin/sh", "/bin/busybox"), "/bin/busybox");
        assert_eq!(resolve("/etc/ssl/cert.pem", "certs/ca.crt"), "/etc/ssl/certs/ca.crt");
        assert_eq!(resolve("/usr/lib64", "../lib"), "/lib");
        assert_eq!(resolve("/a", "../../../b"), "/b");
    }

    /// The numbers are from Docker.
    #[test]
    fn modes_are_those_of_go() {
        assert_eq!(go_mode(0o040_755), 2_147_484_141);
        assert_eq!(go_mode(0o120_777), 134_218_239);
        assert_eq!(go_mode(0o041_777), 2_148_532_735);
        assert_eq!(go_mode(0o100_644), 420);
    }
}
