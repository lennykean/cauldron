//! Finds out which files have changed. wci does not say when that happens, so this looks again and
//! again.

use crate::files::{Files, folder_of, name_of};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, ErrorKind};
use wci_api::files::{FileEntry, FileType};

/// What was there at one moment, by path.
pub type Snapshot = BTreeMap<String, FileEntry>;

/// The part of a path below a folder. It is empty for the folder itself.
pub fn inside<'p>(folder: &str, path: &'p str) -> Option<&'p str> {
    let rest = path.strip_prefix(folder.trim_end_matches('/'))?;
    if rest.is_empty() { Some(rest) } else { rest.strip_prefix('/') }
}

/// The files at these paths, and everything below them. It does not follow links, and it does not
/// look into the folders that `skips` finds.
pub async fn look(
    files: &dyn Files,
    paths: &[String],
    skips: impl Fn(&str) -> bool,
) -> io::Result<Snapshot> {
    let mut found = Snapshot::new();
    let mut open = paths.to_vec();
    while let Some(path) = open.pop() {
        for (path, entry) in list(files, &path).await? {
            if entry.kind == FileType::Directory && !skips(&path) {
                open.push(path.clone());
            }
            found.insert(path, entry);
        }
    }
    Ok(found)
}

/// What is in a folder, by path. If there is a file at this path, it is only this file.
async fn list(files: &dyn Files, path: &str) -> io::Result<Vec<(String, FileEntry)>> {
    let mut folder = path.to_string();
    let mut result = files.entries(path).await;
    if result.as_ref().is_err_and(|error| error.kind() == ErrorKind::NotADirectory) {
        folder = folder_of(path);
        result = files.entries(&folder).await;
        if let Ok(entries) = &mut result {
            entries.retain(|entry| entry.name == name_of(path));
        }
    }
    let entries = match result {
        // It can go at any time.
        Err(error) if error.kind() == ErrorKind::NotFound => Vec::new(),
        result => result?,
    };
    let folder = folder.trim_end_matches('/');
    Ok(entries.into_iter().map(|entry| (format!("{folder}/{}", entry.name), entry)).collect())
}

/// The paths of everything that is new, different or gone.
pub fn changes(old: &Snapshot, new: &Snapshot) -> BTreeSet<String> {
    let is_known = |path: &String, entry: &FileEntry| {
        old.get(path).is_some_and(|old| fingerprint(old) == fingerprint(entry))
    };
    let changed = new.iter().filter(|(path, entry)| !is_known(path, entry)).map(|(path, _)| path);
    let gone = old.keys().filter(|path| !new.contains_key(*path));
    changed.chain(gone).cloned().collect()
}

/// What is different when something has changed. The size and time of a folder only say that
/// something in it has.
fn fingerprint(entry: &FileEntry) -> impl PartialEq {
    let contents = (entry.kind != FileType::Directory).then_some((entry.size, entry.modified));
    (entry.kind, entry.mode, entry.user, entry.group, entry.target.clone(), contents)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::files::Kind;
    use futures::executor::block_on;
    use futures::future::{FutureExt, LocalBoxFuture, ready};

    /// Files with a text. Folders are there because of the files in them.
    #[derive(Clone, Default)]
    pub struct Texts(pub BTreeMap<String, String>);

    impl Texts {
        pub fn new(files: &[(&str, &str)]) -> Texts {
            Texts(files.iter().map(|(path, text)| (path.to_string(), text.to_string())).collect())
        }
    }

    impl Files for Texts {
        fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
            let text = self.0.get(path).map(|text| text.clone().into_bytes());
            ready(text.ok_or(ErrorKind::NotFound.into())).boxed_local()
        }

        fn kind<'a>(&'a self, _path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
            ready(None).boxed_local()
        }

        fn entries<'a>(
            &'a self,
            folder: &'a str,
        ) -> LocalBoxFuture<'a, io::Result<Vec<FileEntry>>> {
            if self.0.contains_key(folder) {
                return ready(Err(ErrorKind::NotADirectory.into())).boxed_local();
            }
            let mut found = BTreeMap::new();
            for (path, text) in &self.0 {
                let Some(rest) = inside(folder, path) else { continue };
                let (name, kind) = match rest.split_once('/') {
                    Some((name, _)) => (name, FileType::Directory),
                    None => (rest, FileType::File),
                };
                let entry = FileEntry {
                    name: name.into(),
                    kind,
                    size: text.len() as u64,
                    mode: 0o644,
                    user: 0,
                    group: 0,
                    modified: 0,
                    ino: None,
                    target: None,
                    target_type: None,
                };
                found.insert(name, entry);
            }
            let result = if found.is_empty() {
                Err(ErrorKind::NotFound.into())
            } else {
                Ok(found.into_values().collect())
            };
            ready(result).boxed_local()
        }
    }

    fn paths(files: &Texts, paths: &[&str], skipped: &str) -> Vec<String> {
        let paths: Vec<String> = paths.iter().map(|path| path.to_string()).collect();
        let found = block_on(look(files, &paths, |path| path == skipped)).unwrap();
        found.into_keys().collect()
    }

    #[test]
    fn knows_what_is_inside() {
        assert_eq!(inside("/a", "/a/b/c"), Some("b/c"));
        assert_eq!(inside("/a/", "/a"), Some(""));
        assert_eq!(inside("/a", "/ab"), None);
        assert_eq!(inside("/", "/ab"), Some("ab"));
    }

    #[test]
    fn looks_into_folders() {
        let files = Texts::new(&[("/p/a", ""), ("/p/src/b", ""), ("/p/big/c", ""), ("/q", "")]);
        assert_eq!(paths(&files, &["/p"], "/p/big"), ["/p/a", "/p/big", "/p/src", "/p/src/b"]);
        assert_eq!(paths(&files, &["/p/a", "/p/none", "/p/src"], ""), ["/p/a", "/p/src/b"]);
    }

    #[test]
    fn finds_changes() {
        let look = |files: &[(&str, &str)]| {
            block_on(look(&Texts::new(files), &["/p".into()], |_| false)).unwrap()
        };
        let old = look(&[("/p/same", "1"), ("/p/other", "1"), ("/p/old/gone", "1")]);
        let new = look(&[("/p/same", "1"), ("/p/other", "12"), ("/p/new/more", "1")]);
        let changed: Vec<String> = changes(&old, &new).into_iter().collect();
        assert_eq!(changed, ["/p/new", "/p/new/more", "/p/old", "/p/old/gone", "/p/other"]);
    }
}
