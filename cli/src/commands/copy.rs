//! `cp`: files from the user to a container, and back.
//!
//! What a name means depends on what is there: `cp a c:/b` puts `a` into the folder `/b` if it
//! exists, and otherwise copies `a` under the name `b`. A source that ends with `/.` means the
//! contents of a folder without the folder itself.

use crate::base64;
use crate::cli::Cli;
use crate::engine::{describe, id};
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::go::units::human_size_with;
use crate::http::{Query, Response};
use crate::json::{Get, Json};
use crate::output::write;
use crate::sys::{ERRORS, INPUT, OUTPUT, duplicate, is_terminal};
use crate::tar::{Archive, unpack};
use std::cell::Cell;
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};

pub fn cp(cli: &Cli, flags: &Flags) -> Result {
    let [source, target] = flags.args.as_slice() else { return Ok(()) };
    if source.is_empty() {
        return Err("source can not be empty".into());
    }
    if target.is_empty() {
        return Err("destination can not be empty".into());
    }
    let quiet = if flags.changed("quiet") { flags.on("quiet") } else { !is_terminal(OUTPUT) };
    match (split(source), split(target)) {
        ((Some(container), path), (None, target)) => {
            from_container(cli, flags, container, path, target, quiet)
        }
        ((None, source), (Some(container), path)) => {
            to_container(cli, flags, source, container, path, quiet)
        }
        ((Some(_), _), (Some(_), _)) => Err("copying between containers is not supported".into()),
        _ => Err("must specify at least one container source".into()),
    }
}

/// The container and the path. Local names that contain a colon begin with `/` or `.`.
pub fn split(text: &str) -> (Option<&str>, &str) {
    match text.split_once(':') {
        Some((container, path))
            if !text.starts_with('/') && !container.starts_with('.') && !container.is_empty() =>
        {
            (Some(container), path)
        }
        _ => (None, text),
    }
}

/// The parts of a path that decide what a copy means.
struct Place {
    /// Without `.` and `..`.
    folder: String,
    /// `.` if the path ends with `/.`.
    name: String,
}

impl Place {
    fn of(path: &str) -> Place {
        let mut clean = crate::checks::clean(path);
        if is_current(path) {
            clean += "/.";
        }
        match clean.rsplit_once('/') {
            Some(("", "")) => Place { folder: "/".into(), name: "/".into() },
            Some(("", name)) => Place { folder: "/".into(), name: name.into() },
            Some((folder, name)) => Place { folder: folder.into(), name: name.into() },
            None => Place { folder: ".".into(), name: clean },
        }
    }
}

fn is_current(path: &str) -> bool {
    path.is_empty() || path.trim_end_matches('/').rsplit('/').next() == Some(".")
}

/// Adds the end of a path again that `clean` has removed: `/` and `/.` say that it is a folder.
fn with_end_of(clean: &str, original: &str) -> String {
    let mut path = clean.to_owned();
    let slash = |path: &str| if path.ends_with('/') { "" } else { "/" };
    if is_current(original) && !is_current(clean) {
        path = format!("{path}{}.", slash(&path));
    }
    if original.ends_with('/') {
        path += slash(&path);
    }
    path
}

/// The absolute path of a local file, with the same end.
fn absolute(path: &str) -> Result<String> {
    let folder = std::env::current_dir()?;
    let clean = crate::checks::clean(&folder.join(path).to_string_lossy());
    Ok(with_end_of(&clean, path))
}

/// What a copy has as its target.
#[derive(Default)]
struct Target {
    path: String,
    exists: bool,
    is_folder: bool,
}

impl Target {
    /// Where the archive goes, and the new name for what is in it. Nothing if it keeps its name.
    fn prepare(&self, source_is_folder: bool) -> Result<(String, Option<String>)> {
        if self.exists && self.is_folder {
            return Ok((self.path.clone(), None));
        }
        if self.exists && source_is_folder {
            return Err("cannot copy directory".into());
        }
        if !self.exists && !source_is_folder && (self.path.ends_with('/') || is_current(&self.path))
        {
            return Err("no such directory".into());
        }
        let place = Place::of(&self.path);
        Ok((place.folder, Some(place.name)))
    }
}

/// What the engine knows about a path in a container.
struct Stat {
    size: i64,
    is_folder: bool,
    is_link: bool,
    is_device: bool,
    target: String,
}

impl Stat {
    fn ask(cli: &Cli, container: &str, path: &str) -> Result<Stat> {
        let place = format!("/containers/{}/archive", id("container", container)?);
        Stat::read(&cli.engine()?.head(&place, &path_query(path))?)
    }

    fn read(answer: &Response) -> Result<Stat> {
        let header = answer.header("x-docker-container-path-stat").unwrap_or_default();
        let stat = base64::decode(header).unwrap_or_default();
        let stat: Json = serde_json::from_slice(&stat).map_err(|error| {
            Failure::new(format!("unable to decode container path stat header: {error}"))
        })?;
        // The bits are those of Go, not of Unix.
        let has = |bit: u32| stat.int("mode") >> bit & 1 == 1;
        Ok(Stat {
            size: stat.int("size"),
            is_folder: has(31),
            is_link: has(27),
            is_device: has(26),
            target: stat.text("linkTarget").into(),
        })
    }
}

fn path_query(path: &str) -> Query {
    Query::new().set("path", path)
}

/// Where a link leads that is at `path`.
fn follow(path: &str, target: &str) -> String {
    if target.starts_with('/') {
        return target.into();
    }
    crate::checks::clean(&format!("{}/{target}", Place::of(path).folder))
}

pub fn from_container(
    cli: &Cli,
    flags: &Flags,
    container: &str,
    path: &str,
    target: &str,
    quiet: bool,
) -> Result {
    let to_output = target == "-";
    let target = if to_output { String::new() } else { absolute(target)? };
    if !to_output {
        check_target(&target)?;
    }
    let mut path = path.to_owned();
    // The name that a file had before a link was followed.
    let mut old_name = None;
    if flags.on("follow-link")
        && let Ok(stat) = Stat::ask(cli, container, &path)
        && stat.is_link
    {
        let real = with_end_of(&follow(&path, &stat.target), &path);
        let name = Place::of(&path).name;
        old_name = (Place::of(&real).name != name).then_some(name);
        path = real;
    }
    let place = format!("/containers/{}/archive", id("container", container)?);
    let mut answer = cli.engine()?.get(&place, &path_query(&path))?;
    if to_output {
        while let Some(data) = answer.read()? {
            write(OUTPUT, &data);
        }
        return Ok(());
    }
    let stat = Stat::read(&answer)?;
    let mut name = Place::of(&path).name;
    if name == "/" {
        name = String::new();
    }
    let new_target = local_target(&target)?;
    let (folder, new_name) = new_target.prepare(stat.is_folder)?;
    let new_name = new_name.or(old_name);
    let rename = |entry: &str| match &new_name {
        Some(new) => entry.replacen(&name, new, 1),
        None => entry.to_owned(),
    };
    let mut progress = Progress::new(answer, "Copying from container - ", quiet);
    let result = unpack(&mut progress, Path::new(&folder), rename);
    progress.meter.end();
    if !quiet {
        let copied = progress.meter.count.get();
        let size = if stat.is_folder { copied } else { stat.size as u64 };
        summary(size, copied, &target);
    }
    result
}

/// Follows links at the target, because Docker writes to where they lead.
fn local_target(path: &str) -> Result<Target> {
    let mut path = path.to_owned();
    for _ in 0..10 {
        // With a slash at the end, the system would follow the link itself.
        let Ok(info) = fs::symlink_metadata(path.trim_end_matches('/')) else {
            let folder = PathBuf::from(Place::of(&path).folder);
            let info = fs::metadata(&folder).map_err(|error| {
                Failure::new(format!("stat {}: {}", folder.display(), describe(&error)))
            })?;
            if !info.is_dir() {
                return Err("not a directory".into());
            }
            return Ok(Target { path, ..Target::default() });
        };
        if !info.is_symlink() {
            return Ok(Target { path, exists: true, is_folder: info.is_dir() });
        }
        let target = fs::read_link(path.trim_end_matches('/'))?;
        path = follow(&path, &target.to_string_lossy());
    }
    Err(format!("too many symlinks in {path}").into())
}

fn check_target(path: &str) -> Result {
    let is_missing = |error: &io::Error| error.kind() == io::ErrorKind::NotFound;
    let folder = crate::checks::clean(&format!("{path}/.."));
    if fs::metadata(&folder).is_err_and(|error| is_missing(&error)) {
        return Err(format!("invalid output path: directory \"{folder}\" does not exist").into());
    }
    let kind = match fs::metadata(path) {
        Ok(info) => info.file_type(),
        Err(error) if is_missing(&error) => return Ok(()),
        Err(error) => return Err(format!("stat {path}: {}", describe(&error)).into()),
    };
    if kind.is_block_device() || kind.is_char_device() {
        return Err(format!(
            "invalid output path: \"{path}\" must be a directory or a regular file: got a device"
        )
        .into());
    }
    Ok(())
}

pub fn to_container(
    cli: &Cli,
    flags: &Flags,
    source: &str,
    container: &str,
    path: &str,
    quiet: bool,
) -> Result {
    let source = if source == "-" { source.to_owned() } else { absolute(source)? };
    let mut target = Target { path: path.into(), ..Target::default() };
    if let Ok(mut stat) = Stat::ask(cli, container, path) {
        let mut is_there = true;
        if stat.is_link {
            target.path = follow(path, &stat.target);
            match Stat::ask(cli, container, &target.path) {
                Ok(real) => stat = real,
                Err(_) => is_there = false,
            }
        }
        if is_there && stat.is_device {
            return Err(format!("destination \"{container}:{path}\" must be a directory or a regular file: got a device").into());
        }
        (target.exists, target.is_folder) = (is_there, is_there && stat.is_folder);
    }
    let (folder, content, size): (String, Box<dyn Read>, Option<u64>) = if source == "-" {
        if !target.is_folder {
            return Err(format!("destination \"{container}:{path}\" must be a directory").into());
        }
        (target.path.clone(), Box::new(fs::File::from(duplicate(INPUT)?)), None)
    } else {
        let (real, name) = local_source(&source, flags.on("follow-link"))?;
        let info = fs::symlink_metadata(&real).map_err(|error| no_file(&real, &error))?;
        let (folder, new_name) = target.prepare(info.is_dir())?;
        let archive = Archive::new(Path::new(&real), &new_name.unwrap_or(name));
        (folder, Box::new(archive), Some(size_of(Path::new(&real))))
    };
    let mut query = path_query(&folder).set("noOverwriteDirNonDir", "true");
    if flags.on("archive") {
        query = query.set("copyUIDGID", "true");
    }
    let progress = Progress::new(content, "Copying to container - ", quiet);
    let meter = progress.meter.clone();
    let place = format!("/containers/{}/archive", id("container", container)?);
    let result =
        cli.engine()?.upload("PUT", &place, &query, &[], Box::new(progress), "").map(|_| ());
    meter.end();
    if !quiet {
        let copied = meter.count.get();
        summary(size.unwrap_or(copied), copied, &format!("{container}:{}", target.path));
    }
    result
}

fn no_file(path: &str, error: &io::Error) -> Failure {
    Failure::new(format!("lstat {path}: {}", describe(error)))
}

/// The real path of a local file and its name in the archive. Only the folders above it are
/// followed, unless the user wants more.
fn local_source(path: &str, follow_link: bool) -> Result<(String, String)> {
    let place = Place::of(path);
    if follow_link {
        return Ok((with_end_of(&real_path(path)?, path), place.name));
    }
    let mut folder = real_path(&place.folder)?;
    if !folder.ends_with('/') {
        folder.push('/');
    }
    let real = folder + &place.name;
    if path.ends_with('/') {
        // This is not for a file.
        real_path(&format!("{real}/"))?;
        return Ok((real + "/", place.name));
    }
    Ok((real, place.name))
}

/// The same place without links. If it is not there, the error says which part of the path that is.
fn real_path(path: &str) -> Result<String> {
    const MOST_LINKS: usize = 255;
    let mut real = PathBuf::from("/");
    let mut rest: Vec<String> = path.rsplit('/').map(str::to_owned).collect();
    let mut links = 0;
    while let Some(part) = rest.pop() {
        if part == ".." {
            real.pop();
        }
        if matches!(&*part, "" | "." | "..") {
            continue;
        }
        real.push(part);
        let info = fs::symlink_metadata(&real)
            .map_err(|error| no_file(&real.to_string_lossy(), &error))?;
        if info.is_symlink() {
            links += 1;
            if links > MOST_LINKS {
                return Err("EvalSymlinks: too many links".into());
            }
            let target = fs::read_link(&real)?.to_string_lossy().into_owned();
            real.pop();
            if target.starts_with('/') {
                real = PathBuf::from("/");
            }
            rest.extend(target.rsplit('/').map(str::to_owned));
        } else if !info.is_dir() && !rest.is_empty() {
            return Err("not a directory".into());
        }
    }
    Ok(real.to_string_lossy().into())
}

/// How much is in all files of a folder.
fn size_of(path: &Path) -> u64 {
    let Ok(info) = fs::symlink_metadata(path) else { return 0 };
    if info.is_file() {
        return info.len();
    }
    if !info.is_dir() {
        return 0;
    }
    let children = fs::read_dir(path).into_iter().flatten().flatten();
    children.map(|child| size_of(&child.path())).sum()
}

fn summary(size: u64, copied: u64, target: &str) {
    let shown = |bytes: u64| human_size_with(bytes as f64, 3);
    let more =
        if size == copied { String::new() } else { format!(" (transferred {})", shown(copied)) };
    write(ERRORS, format!("Successfully copied {}{more} to {target}\n", shown(size)).as_bytes());
}

/// How much has been copied, and whether the terminal shows that.
#[derive(Default)]
struct Meter {
    count: Cell<u64>,
    is_shown: Cell<bool>,
}

impl Meter {
    fn end(&self) {
        if self.is_shown.get() {
            write(ERRORS, b"\x1b[?25h\x1b8\x1b[2K");
        }
    }
}

/// Counts what passes through, and shows it on a terminal if it takes a while.
struct Progress<R> {
    source: R,
    meter: Rc<Meter>,
    title: &'static str,
    shows: bool,
    last: Instant,
}

impl<R: Read> Progress<R> {
    fn new(source: R, title: &'static str, quiet: bool) -> Progress<R> {
        let shows = !quiet && is_terminal(ERRORS);
        Progress { source, meter: Rc::default(), title, shows, last: Instant::now() }
    }

    fn show(&mut self) {
        let start = if self.meter.is_shown.replace(true) { "" } else { "\x1b7\x1b[?25l" };
        let size = human_size_with(self.meter.count.get() as f64, 3);
        write(ERRORS, format!("{start}\x1b8\x1b[2K{}{size}", self.title).as_bytes());
        self.last = Instant::now();
    }
}

impl<R: Read> Read for Progress<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.source.read(buffer)?;
        self.meter.count.set(self.meter.count.get() + count as u64);
        let wait = Duration::from_millis(if self.meter.is_shown.get() { 75 } else { 300 });
        if self.shows && self.last.elapsed() > wait {
            self.show();
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_containers_from_files() {
        assert_eq!(split("web:/a"), (Some("web"), "/a"));
        assert_eq!(split("web:a:b"), (Some("web"), "a:b"));
        for local in ["/a:b", "./a:b", "a", "-", "../x:y"] {
            assert_eq!(split(local), (None, local));
        }
    }

    #[test]
    fn decides_where_a_copy_goes() {
        let target =
            |path: &str, exists, is_folder| Target { path: path.into(), exists, is_folder };
        let some = |name: &str| Some(name.to_owned());
        assert_eq!(target("/b", true, true).prepare(false).unwrap(), ("/b".into(), None));
        assert_eq!(target("/b", false, false).prepare(false).unwrap(), ("/".into(), some("b")));
        assert_eq!(target("/a/b", true, false).prepare(false).unwrap(), ("/a".into(), some("b")));
        assert_eq!(target("/a/b/", false, false).prepare(true).unwrap(), ("/a".into(), some("b")));
        assert!(target("/a/b/", false, false).prepare(false).is_err());
        assert!(target("/a/b", true, false).prepare(true).is_err());
    }

    #[test]
    fn keeps_the_end_of_a_path() {
        assert_eq!(with_end_of("/a/b", "b/"), "/a/b/");
        assert_eq!(with_end_of("/a", "."), "/a/.");
        assert_eq!(with_end_of("/a", "./"), "/a/./");
        let place = Place::of("/a/b/.");
        assert_eq!((place.folder.as_str(), place.name.as_str()), ("/a/b", "."));
    }
}
