//! Packs the files of a build for engines that cannot read them here.

use crate::engine::describe;
use crate::failure::{Failure, Result};
use crate::go::print::quote;
use crate::tar::{self, Source};
use std::ffi::OsString;
use std::fs;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::{self, Read};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use wci_dockerfile::pattern::{Found, Patterns};

const IGNORED: &str = ".dockerignore";

/// Whether these bytes are the start of an archive, compressed or not. Otherwise they are the text
/// of a Dockerfile.
pub fn is_archive(data: &[u8]) -> bool {
    const COMPRESSED: [&[u8]; 4] = [b"\x1f\x8b\x08", b"BZh", b"\xfd7zXZ\0", b"\x28\xb5\x2f\xfd"];
    COMPRESSED.iter().any(|start| data.starts_with(start)) || data.get(257..262) == Some(b"ustar")
}

/// An archive with a folder, and the name of the Dockerfile in it.
pub struct Packed {
    pub archive: Box<dyn Read>,
    pub dockerfile: String,
}

/// An archive with nothing but a Dockerfile.
pub fn only(dockerfile: &str) -> Packed {
    let archive = tar::with_file("Dockerfile", 0o644, dockerfile.as_bytes());
    Packed { archive: Box::new(io::Cursor::new(archive)), dockerfile: "Dockerfile".into() }
}

/// Packs a folder without what its `.dockerignore` leaves out. `file` is the path of the
/// Dockerfile, and `text` a Dockerfile that comes from somewhere else.
pub fn pack(folder: &str, file: Option<&str>, text: Option<&str>) -> Result<Packed> {
    let prepare = |problem: String| Failure::new(format!("unable to prepare context: {problem}"));
    let real = fs::canonicalize(folder)
        .map_err(|_| prepare(format!("path {} not found", quote(folder))))?;
    if !real.is_dir() {
        return Err(prepare(format!("context must be a directory: {}", real.display())));
    }
    let mut ignored = match fs::read_to_string(real.join(IGNORED)) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("open {IGNORED}: {}", describe(&error)).into()),
    };
    let mut text = text.map(str::to_owned);
    let mut dockerfile = String::new();
    if text.is_none() {
        let file = file.map_or_else(|| usual_file(&real), PathBuf::from);
        let found = fs::canonicalize(&file).map_err(|error| {
            let (file, error) = (file.display(), describe(&error));
            prepare(format!(
                "unable to evaluate symlinks in Dockerfile path: lstat {file}: {error}"
            ))
        })?;
        match found.strip_prefix(&real) {
            Ok(inside) => dockerfile = inside.to_string_lossy().into(),
            Err(_) => {
                let read = fs::read_to_string(&found);
                text =
                    Some(read.map_err(|error| {
                        format!("unable to open Dockerfile: {}", describe(&error))
                    })?);
            }
        }
    }
    let mut more = Vec::new();
    if let Some(text) = text {
        // A name that no file of the user has, and that no step copies.
        dockerfile = random_name();
        more.push((dockerfile.clone(), text.into_bytes()));
        let ignored = if ignored.is_empty() { IGNORED } else { &ignored };
        more.push((IGNORED.into(), format!("{ignored}\n{dockerfile}\n").into_bytes()));
    }
    // The engine needs these two, even if no step can copy them.
    for name in [IGNORED, &dockerfile] {
        if patterns(&ignored)?.find(name) {
            ignored += &format!("\n!{name}");
        }
    }
    let ignored = patterns(&ignored)?;
    let mut walk = Walk { ignored: &ignored, found: Vec::new() };
    walk.folder(&real, "", &Found::default())?;
    let mut files = Vec::new();
    for (path, name) in walk.found {
        let source = match more.iter().position(|(other, _)| *other == name) {
            Some(at) => {
                let info = fs::metadata(&path)?;
                Source::Made(info.permissions().mode() & 0o777, more.remove(at).1)
            }
            None => Source::Disk(path),
        };
        files.push((source, name));
    }
    files.extend(more.into_iter().map(|(name, contents)| (Source::Made(0o600, contents), name)));
    Ok(Packed { archive: Box::new(tar::Archive::of(files)), dockerfile })
}

fn random_name() -> String {
    let random = || RandomState::new().build_hasher().finish();
    format!(".dockerfile.{:016x}{:04x}", random(), random() & 0xffff)
}

fn patterns(text: &str) -> Result<Patterns> {
    Patterns::from_file(text).map_err(|error| format!("error reading {IGNORED}: {error}").into())
}

/// `dockerfile` works, too, if there is no other one.
fn usual_file(folder: &Path) -> PathBuf {
    let (usual, other) = (folder.join("Dockerfile"), folder.join("dockerfile"));
    if fs::symlink_metadata(&usual).is_err() && fs::symlink_metadata(&other).is_ok() {
        return other;
    }
    usual
}

struct Walk<'a> {
    ignored: &'a Patterns,
    /// The files, and their names in the archive.
    found: Vec<(PathBuf, String)>,
}

impl Walk<'_> {
    /// `verdict` is what the patterns say about the folder itself.
    fn folder(&mut self, path: &Path, name: &str, verdict: &Found) -> Result {
        let failed = |error: io::Error| {
            Failure::new(format!("open {}: {}", path.display(), describe(&error)))
        };
        let children = fs::read_dir(path).map_err(failed)?;
        let mut children: Vec<OsString> = children
            .map(|child| child.map(|child| child.file_name()))
            .collect::<io::Result<_>>()
            .map_err(failed)?;
        children.sort();
        for child in children {
            let path = path.join(&child);
            let child = child.to_string_lossy();
            let name = if name.is_empty() { child.into() } else { format!("{name}/{child}") };
            let verdict = self.ignored.find_in(verdict, &name);
            let is_folder = fs::symlink_metadata(&path).is_ok_and(|info| info.is_dir());
            if !verdict.is_found {
                self.found.push((path.clone(), name.clone()));
            }
            if is_folder && (!verdict.is_found || self.ignored.take_back()) {
                self.folder(&path, &name, &verdict)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The names and contents in an archive.
    fn contents(packed: Packed) -> Vec<(String, String)> {
        let mut reader = tar::Reader::new(packed.archive);
        let mut all = Vec::new();
        while let Some(entry) = reader.next().unwrap() {
            assert_eq!((entry.user, entry.group), (0, 0));
            let mut text = String::new();
            reader.read_to_string(&mut text).unwrap();
            all.push((entry.name, text));
        }
        all
    }

    #[test]
    fn packs_what_a_build_needs() {
        let name = format!("cauldron-context-{}", std::process::id());
        let folder = std::env::temp_dir().join(name);
        for path in ["src/deep", "node_modules/x", "logs"] {
            fs::create_dir_all(folder.join(path)).unwrap();
        }
        let write = |name: &str, text: &str| fs::write(folder.join(name), text).unwrap();
        write("Dockerfile", "FROM scratch\n");
        write("Other", "FROM alpine\n");
        write("src/a.txt", "a");
        write("src/deep/b.txt", "b");
        write("node_modules/x/x.js", "x");
        write("logs/old.log", "old");
        write("logs/keep.log", "keep");
        write(IGNORED, "node_modules\nDockerfile\n.dockerignore\nlogs\n!logs/keep.log\n");
        let path = folder.to_str().unwrap();

        let packed = pack(path, None, None).unwrap();
        assert_eq!(packed.dockerfile, "Dockerfile");
        let names: Vec<_> = contents(packed).into_iter().map(|(name, _)| name).collect();
        let expected = [
            ".dockerignore",
            "Dockerfile",
            "Other",
            "logs/keep.log",
            "src/",
            "src/a.txt",
            "src/deep/",
            "src/deep/b.txt",
        ];
        assert_eq!(names, expected);

        // A Dockerfile from outside does not disturb the one that is there.
        let packed = pack(path, None, Some("FROM busybox\n")).unwrap();
        let name = packed.dockerfile.clone();
        let files = contents(packed);
        let find = |name: &str| &files.iter().find(|(other, _)| other == name).unwrap().1;
        assert_eq!(find(&name), "FROM busybox\n");
        assert!(find(IGNORED).ends_with(&format!("!logs/keep.log\n\n{name}\n")));
        assert!(!files.iter().any(|(name, _)| name == "Dockerfile"));

        assert_eq!(pack(path, Some(&format!("{path}/Other")), None).unwrap().dockerfile, "Other");
        let missing = pack(path, Some("/nothing"), None).err().unwrap().message;
        assert!(missing.ends_with("lstat /nothing: no such file or directory"), "{missing}");
        fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn knows_archives() {
        assert!(is_archive(&tar::with_file("Dockerfile", 0o644, b"FROM scratch")));
        assert!(is_archive(b"\x1f\x8b\x08rest"));
        assert!(!is_archive(b"FROM scratch\n") && !is_archive(b""));
    }
}
