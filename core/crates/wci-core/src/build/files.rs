//! The files that steps take: from the folder that somebody builds, or from an earlier step.

use super::layer::Changes;
use crate::api::{ApiError, Result};
use crate::host::{Bytes, FileInfo, FolderEntry, Place, Runtime};
use crate::tar::{Entry, Kind, Reader};
use crate::{Engine, Host};
use futures::future::LocalBoxFuture;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use wci_dockerfile::go::clean;
use wci_dockerfile::mode::Mode;
use wci_dockerfile::pattern::{Found, Patterns, has_wildcards, matches};

/// Linux gives up after this many links, too.
const MOST_LINKS: usize = 255;
/// Linux has no longer paths. We remember every folder on the way.
const LONGEST_PATH: usize = 4095;

const KIND: u32 = 0o170_000;
const FOLDER: u32 = 0o040_000;
const FILE: u32 = 0o100_000;

pub(super) fn is_folder(info: &FileInfo) -> bool {
    info.mode & KIND == FOLDER
}

/// A folder in a container or a volume. Paths in it are absolute and start here: as in BuildKit, no
/// link leads out of it.
pub(crate) struct Files<H: Host> {
    engine: Engine<H>,
    place: Place,
    /// Without a slash at the end.
    root: String,
    /// What `.dockerignore` leaves out.
    ignored: Patterns,
    /// Somebody builds it. Its files belong to root then, because the users of another PC mean
    /// nothing in an image.
    is_context: bool,
    /// Nobody changes the files during a build.
    known: RefCell<HashMap<String, Option<FileInfo>>>,
}

impl<H: Host> Files<H> {
    /// What a step has made.
    pub fn of_step(engine: Engine<H>, container: &str) -> Rc<Self> {
        Rc::new(Files {
            engine,
            place: Place::Container(container.into()),
            root: String::new(),
            ignored: Patterns::default(),
            is_context: false,
            known: RefCell::default(),
        })
    }

    /// A folder that somebody builds.
    pub fn context(engine: Engine<H>, place: Place, folder: &str) -> Self {
        Files {
            engine,
            place,
            root: folder.trim_end_matches('/').into(),
            ignored: Patterns::default(),
            is_context: true,
            known: RefCell::default(),
        }
    }

    pub fn ignore(self, patterns: Patterns) -> Self {
        // What is known does not count any more.
        Files { ignored: patterns, known: RefCell::default(), ..self }
    }

    fn real(&self, path: &str) -> String {
        match path {
            "/" if self.root.is_empty() => "/".into(),
            "/" => self.root.clone(),
            path => format!("{}{path}", self.root),
        }
    }

    /// What is at a path. The folders on the way are no links.
    pub async fn stat(&self, path: &str) -> Result<Option<FileInfo>> {
        if let Some(info) = self.known.borrow().get(path) {
            return Ok(info.clone());
        }
        let info = self.engine.host.runtime().stat(&self.place, &self.real(path)).await?;
        let is_there = match &info {
            Some(info) => self.is_there(path, info).await?,
            None => false,
        };
        let info = info.filter(|_| is_there);
        self.known.borrow_mut().insert(path.into(), info.clone());
        Ok(info)
    }

    /// Whether `.dockerignore` leaves this in. An ignored folder is there if something in it is.
    async fn is_there(&self, path: &str, info: &FileInfo) -> Result<bool> {
        let ignored = self.verdict(path);
        if !ignored.is_found {
            return Ok(true);
        }
        if !is_folder(info) || !self.ignored.take_back() {
            return Ok(false);
        }
        let search = Search { files: self, excludes: None, includes: None };
        let verdicts = Verdicts { ignored, ..Verdicts::default() };
        Ok(!search.walk(path.into(), String::new(), verdicts).await?.0.is_empty())
    }

    /// What `.dockerignore` says about a path. That also counts for what is in it.
    fn verdict(&self, path: &str) -> Found {
        let folders = path.match_indices('/').skip(1).map(|(at, _)| &path[1..at]);
        let all = folders.chain(Some(&path[1..]).filter(|path| !path.is_empty()));
        all.fold(Found::default(), |found, path| self.ignored.find_in(&found, path))
    }

    /// Where a path leads, through all links.
    pub async fn resolve(&self, path: &str) -> Result<String> {
        let target = async |path: &str| Ok(self.stat(path).await?.and_then(|info| info.target));
        follow(path, target).await
    }

    async fn list(&self, path: &str) -> Result<Vec<FolderEntry>> {
        let mut list = self.engine.host.runtime().list_files(&self.place, &self.real(path)).await?;
        list.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(list)
    }

    async fn read(&self, path: &str) -> Result<Reader> {
        let runtime = self.engine.host.runtime();
        Ok(Reader::new(runtime.read_files(&self.place, &self.real(path), TOP).await?))
    }

    /// A file that has to be in the memory, or `None` if there is no such file.
    pub async fn text(&self, path: &str) -> Result<Option<Vec<u8>>> {
        const LONGEST: u64 = 16 << 20;
        let path = self.resolve(path).await?;
        if self.stat(&path).await?.is_none_or(|info| info.mode & KIND != FILE) {
            return Ok(None);
        }
        let mut reader = self.read(&path).await?;
        if reader.next().await.map_err(ApiError::internal)?.is_none() {
            return Ok(None);
        }
        reader.all(LONGEST).await.map(Some).map_err(ApiError::invalid)
    }

    /// The text of a file that somebody names from this folder on, although it can be anywhere in
    /// the same container or volume.
    pub async fn outer_text(&self, path: &str) -> Result<Option<String>> {
        let path = if path.starts_with('/') { path.into() } else { join(&self.root, path) };
        let all = Files::context(self.engine.clone(), self.place.clone(), "/");
        let text = all.text(&clean(&path)).await?;
        Ok(text.map(|text| String::from_utf8_lossy(&text).into_owned()))
    }

    /// Finds what `COPY` means by a path. With `inside`, only the files in it that fit this pattern
    /// count.
    pub async fn pick(
        self: &Rc<Self>,
        path: &str,
        inside: Option<&str>,
        excludes: &[String],
    ) -> Result<Vec<Picked<H>>> {
        let patterns = |list: &[String]| match list {
            [] => Ok(None),
            list => Patterns::new(list).map(|it| Some(Rc::new(it))).map_err(ApiError::invalid),
        };
        let excludes = patterns(excludes)?;
        let includes = patterns(&inside.map(String::from).into_iter().collect::<Vec<_>>())?;
        if let Some(inside) = inside.filter(|inside| !has_wildcards(inside)) {
            let path = format!("{}/{inside}", path.trim_end_matches('/'));
            let is_there = self.stat(&self.resolve(&path).await?).await?.is_some();
            if !is_there {
                return Err(missing(&path));
            }
        }
        let mut all = Vec::new();
        for path in self.expand(path).await? {
            let picked = self.take(&path).await?;
            let (excludes, includes) = (excludes.clone(), includes.clone());
            all.push(Picked { excludes, includes, ..picked });
        }
        Ok(all)
    }

    /// Exactly what is at a path.
    pub async fn take(self: &Rc<Self>, path: &str) -> Result<Picked<H>> {
        let real = self.resolve(path).await?;
        Ok(Picked {
            info: self.stat(&real).await?.ok_or_else(|| missing(path))?,
            files: self.clone(),
            path: real,
            name: path.rsplit('/').next().unwrap_or_default().into(),
            excludes: None,
            includes: None,
        })
    }

    /// The paths that fit a pattern. Without wildcards, it is the path itself.
    async fn expand(&self, path: &str) -> Result<Vec<String>> {
        let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
        let Some(first) = parts.iter().position(|part| has_wildcards(part)) else {
            return Ok(vec![path.into()]);
        };
        let start = self.resolve(&format!("/{}", parts[..first].join("/"))).await?;
        let mut found = vec![start];
        for (index, part) in parts.iter().enumerate().skip(first) {
            let mut next = Vec::new();
            for folder in found {
                // The last part can be anything, but the others have to be folders.
                match self.stat(&folder).await? {
                    Some(info) if is_folder(&info) => {}
                    _ => continue,
                }
                for entry in self.list(&folder).await? {
                    let path = join(&folder, &entry.name);
                    let fits = matches(part, &entry.name).map_err(ApiError::invalid)?;
                    let is_possible = index + 1 == parts.len() || is_folder(&entry.info);
                    if fits && is_possible && self.stat(&path).await?.is_some() {
                        next.push(path);
                    }
                }
            }
            found = next;
        }
        Ok(found)
    }
}

fn missing(path: &str) -> ApiError {
    ApiError::not_found(format!("failed to calculate checksum: \"{path}\": not found"))
}

pub(super) fn join(folder: &str, name: &str) -> String {
    match (folder.trim_end_matches('/'), name) {
        ("", "") => "/".into(),
        (folder, "") => folder.into(),
        (folder, name) => format!("{folder}/{name}"),
    }
}

/// The folder that something is in.
pub(super) fn parent(path: &str) -> &str {
    match path.rfind('/') {
        None | Some(0) => "/",
        Some(at) => &path[..at],
    }
}

/// Follows all links in an absolute path. `target` says where a link leads, and `None` if there is
/// something else.
pub(super) async fn follow(
    path: &str,
    target: impl AsyncFn(&str) -> Result<Option<String>>,
) -> Result<String> {
    let mut current = String::from("/");
    let mut rest: Vec<String> = path.split('/').rev().map(str::to_owned).collect();
    let mut links = 0;
    while let Some(part) = rest.pop() {
        match part.as_str() {
            "" | "." => {}
            ".." => current = parent(&current).into(),
            part => {
                let next = join(&current, part);
                if next.len() > LONGEST_PATH {
                    return Err(ApiError::invalid("file name too long"));
                }
                match target(&next).await? {
                    None => current = next,
                    Some(_) if links == MOST_LINKS => {
                        return Err(ApiError::invalid(format!("{path}: too many links")));
                    }
                    Some(target) => {
                        links += 1;
                        if target.starts_with('/') {
                            current = "/".into();
                        }
                        rest.extend(target.split('/').rev().map(str::to_owned));
                    }
                }
            }
        }
    }
    Ok(current)
}

/// Something that a step takes: a file, or a folder with what is in it.
pub(super) struct Picked<H: Host> {
    files: Rc<Files<H>>,
    /// Without links.
    pub path: String,
    /// The end of the path in the Dockerfile. If that is a link, this is the link's name.
    pub name: String,
    pub info: FileInfo,
    /// Both are about paths from here on.
    excludes: Option<Rc<Patterns>>,
    includes: Option<Rc<Patterns>>,
}

/// What the patterns say about a folder.
#[derive(Clone, Default)]
struct Verdicts {
    ignored: Found,
    excluded: Found,
    included: Found,
}

/// What to read at once.
enum Part {
    /// A folder without the files in it.
    Folder(String, FileInfo),
    /// A file, or a folder with everything in it.
    Whole(String),
}

/// Finds out which parts of a folder are wanted, so that nobody reads the others.
struct Search<'a, H: Host> {
    files: &'a Files<H>,
    excludes: Option<&'a Patterns>,
    includes: Option<&'a Patterns>,
}

impl<H: Host> Search<'_, H> {
    /// `inner` is the path from the picked folder on. Also returns whether everything is wanted.
    fn walk<'a>(
        &'a self,
        folder: String,
        inner: String,
        verdicts: Verdicts,
    ) -> LocalBoxFuture<'a, Result<(Vec<Part>, bool)>> {
        Box::pin(async move {
            let (mut parts, mut has_everything) = (Vec::new(), true);
            for FolderEntry { name, info, .. } in self.files.list(&folder).await? {
                let path = join(&folder, &name);
                let inner = if inner.is_empty() { name } else { format!("{inner}/{name}") };
                let verdicts = self.look(&verdicts, &path, &inner);
                let is_included = self.includes.is_none() || verdicts.included.is_found;
                let is_out = verdicts.ignored.is_found || verdicts.excluded.is_found;
                let is_wanted = is_included && !is_out;
                if !is_folder(&info) {
                    has_everything &= is_wanted;
                    if is_wanted {
                        parts.push(Part::Whole(inner));
                    }
                    continue;
                }
                let takes_back =
                    |patterns: &Patterns, found: &Found| !found.is_found || patterns.take_back();
                let can_enter = takes_back(&self.files.ignored, &verdicts.ignored)
                    && self.excludes.is_none_or(|it| takes_back(it, &verdicts.excluded));
                if !can_enter {
                    has_everything = false;
                    continue;
                }
                let (more, is_whole) = self.walk(path, inner.clone(), verdicts).await?;
                if is_wanted && is_whole {
                    parts.push(Part::Whole(inner));
                    continue;
                }
                has_everything = false;
                // Without any file in it, a folder that nobody wants is not there, either.
                if is_wanted || !more.is_empty() {
                    parts.push(Part::Folder(inner, info));
                    parts.extend(more);
                }
            }
            Ok((parts, has_everything))
        })
    }

    fn look(&self, folder: &Verdicts, path: &str, inner: &str) -> Verdicts {
        let find = |patterns: Option<&Patterns>, folder: &Found, path: &str| {
            patterns.map_or(Found::default(), |patterns| patterns.find_in(folder, path))
        };
        Verdicts {
            ignored: find(Some(&self.files.ignored), &folder.ignored, &path[1..]),
            excluded: find(self.excludes, &folder.excluded, inner),
            included: find(self.includes, &folder.included, inner),
        }
    }
}

/// How files are called in the archives that the machine makes for this.
const TOP: &str = "x";

/// Reads what was picked, one file after the other. A folder comes before what is in it.
pub(super) struct Contents<H: Host> {
    files: Rc<Files<H>>,
    path: String,
    parts: VecDeque<Part>,
    /// An archive, and where it belongs.
    reader: Option<(Reader, String)>,
}

impl<H: Host> Picked<H> {
    pub fn is_folder(&self) -> bool {
        is_folder(&self.info)
    }

    pub fn is_file(&self) -> bool {
        self.info.mode & KIND == FILE
    }

    /// The owner and the permissions that it has.
    pub fn as_it_is(&self) -> Changes {
        let owner = if self.files.is_context { (0, 0) } else { (self.info.uid, self.info.gid) };
        Changes { owner: Some(owner), mode: Some(Mode::Number(self.info.mode & 0o7777)) }
    }

    pub async fn contents(&self) -> Result<Contents<H>> {
        let mut parts = VecDeque::from([Part::Whole(String::new())]);
        let has_patterns =
            !self.files.ignored.is_empty() || self.excludes.is_some() || self.includes.is_some();
        if self.is_folder() && has_patterns {
            let (excludes, includes) = (self.excludes.as_deref(), self.includes.as_deref());
            let search = Search { files: &self.files, excludes, includes };
            let ignored = self.files.verdict(&self.path);
            let verdicts = Verdicts { ignored, ..Verdicts::default() };
            let (more, is_whole) = search.walk(self.path.clone(), String::new(), verdicts).await?;
            if !is_whole {
                parts = VecDeque::from([Part::Folder(String::new(), self.info.clone())]);
                parts.extend(more);
            }
        }
        let (files, path) = (self.files.clone(), self.path.clone());
        Ok(Contents { files, path, parts, reader: None })
    }

    /// The bytes of a file.
    pub async fn bytes(&self) -> Result<Bytes> {
        use futures::StreamExt;
        let mut reader = self.files.read(&self.path).await?;
        reader.next().await.map_err(ApiError::internal)?;
        let pieces = futures::stream::try_unfold(reader, |mut reader| async move {
            Ok(reader.data().await?.map(|piece| (piece, reader)))
        });
        Ok(pieces.boxed_local())
    }

    /// Everything about the files except their times. The same digest means the same files.
    pub async fn digest(&self) -> Result<String> {
        let mut contents = self.contents().await?;
        let mut files = Vec::new();
        while let Some(entry) = contents.next().await? {
            let mut data = Sha256::new();
            while let Some(piece) = contents.data().await? {
                data.update(&piece);
            }
            let Entry { path, kind, mode, uid, gid, size, target, device, attributes, .. } = entry;
            let about =
                format!("{path:?} {kind:?} {mode:o} {uid} {gid} {size} {target:?} {device:?}");
            files.push((path, format!("{about} {attributes:?} {}\n", hex(&data.finalize()))));
        }
        // The machine does not promise any order.
        files.sort();
        let mut all = Sha256::new();
        for (_, line) in files {
            all.update(line);
        }
        Ok(hex(&all.finalize()))
    }
}

impl<H: Host> Contents<H> {
    /// The next file. Its path starts at what was picked, so it is empty for that itself. The same
    /// is true for the target of a hard link.
    pub async fn next(&mut self) -> Result<Option<Entry>> {
        loop {
            if let Some((reader, inner)) = &mut self.reader {
                let Some(mut entry) = reader.next().await.map_err(ApiError::internal)? else {
                    self.reader = None;
                    continue;
                };
                let place = |path: &str| {
                    let rest = path.strip_prefix(TOP).unwrap_or(path).trim_matches('/');
                    join(&format!("/{inner}"), rest)[1..].to_owned()
                };
                entry.path = place(&entry.path);
                if entry.kind == Kind::HardLink {
                    entry.target = place(&entry.target);
                }
                return Ok(Some(self.owned(entry)));
            }
            match self.parts.pop_front() {
                None => return Ok(None),
                Some(Part::Folder(path, info)) => {
                    let FileInfo { mode, uid, gid, modified, .. } = info;
                    let modified = modified.saturating_mul(1_000_000);
                    let (kind, mode) = (Kind::Folder, mode & 0o7777);
                    let entry = Entry { path, kind, mode, uid, gid, modified, ..Entry::default() };
                    return Ok(Some(self.owned(entry)));
                }
                Some(Part::Whole(inner)) => {
                    let path = join(&self.path, &inner);
                    self.reader = Some((self.files.read(&path).await?, inner));
                }
            }
        }
    }

    fn owned(&self, entry: Entry) -> Entry {
        if self.files.is_context { Entry { uid: 0, gid: 0, ..entry } } else { entry }
    }

    /// The next bytes of the current file.
    pub async fn data(&mut self) -> Result<Option<Vec<u8>>> {
        match &mut self.reader {
            Some((reader, _)) => reader.data().await.map_err(ApiError::internal),
            None => Ok(None),
        }
    }
}

pub(super) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn digest(text: &str) -> String {
    hex(&Sha256::digest(text))
}
