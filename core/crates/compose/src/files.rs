//! The files that belong to a project.

use crate::docker::Owner;
use crate::value::Span;
use futures::future::{FutureExt, LocalBoxFuture, ready};
use std::io;
use wci_api::files::FileEntry;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Folder,
    Other,
}

/// Where the files of projects are. All paths are absolute.
pub trait Files {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>>;

    /// `None` if there is nothing at this place.
    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>>;

    /// What a project in this folder is called, if not like the folder.
    fn project_name<'a>(&'a self, _folder: &'a str) -> LocalBoxFuture<'a, Option<String>> {
        ready(None).boxed_local()
    }

    /// The environment that these files belong to, if somebody works in one.
    fn environment(&self) -> Option<String> {
        None
    }

    /// The project that a folder has for itself, whatever its files call it. In an environment, that
    /// is the one whose containers run next to it.
    fn own_project<'a>(&'a self, _folder: &'a str) -> LocalBoxFuture<'a, Option<String>> {
        ready(None).boxed_local()
    }

    /// Why a project in this folder cannot have this name.
    fn refuses<'a>(
        &'a self,
        _name: &'a str,
        _folder: &'a str,
    ) -> LocalBoxFuture<'a, Option<String>> {
        ready(None).boxed_local()
    }

    /// What is in a folder right now.
    fn entries<'a>(&'a self, _folder: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<FileEntry>>> {
        ready(Err(io::ErrorKind::Unsupported.into())).boxed_local()
    }

    /// The same path as the containers of a project have it in their settings, where it does not
    /// depend on who has read the project.
    fn settled<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, String> {
        ready(path.into()).boxed_local()
    }

    /// Whose files these are, for requests about them. Nothing for the files of this computer.
    fn owner(&self) -> Option<Owner> {
        None
    }
}

/// The files that have been read for a project. A [`Span`] refers to them by number.
#[derive(Clone, Debug, Default)]
pub struct Sources(Vec<Source>);

#[derive(Clone, Debug)]
pub struct Source {
    pub path: String,
    pub text: String,
}

/// A range in a file as editors count: lines and columns start at 1, columns count UTF-16 units.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Range {
    pub file: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

impl Sources {
    /// Remembers a file, and returns its number.
    pub(crate) fn add(&mut self, path: &str, text: String) -> u32 {
        self.0.push(Source { path: path.into(), text });
        self.0.len() as u32
    }

    pub fn get(&self, file: u32) -> Option<&Source> {
        self.0.get((file as usize).checked_sub(1)?)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Source> {
        self.0.iter()
    }

    pub fn range(&self, span: Span) -> Option<Range> {
        let source = self.get(span.file).filter(|_| span.is_known())?;
        let column = |line: u32, column: u32| {
            let line = source.text.split('\n').nth(line as usize - 1).unwrap_or_default();
            let before = line.chars().take(column as usize - 1);
            before.map(|c| c.len_utf16() as u32).sum::<u32>() + 1
        };
        Some(Range {
            file: source.path.clone(),
            line: span.start.line,
            column: column(span.start.line, span.start.column),
            end_line: span.end.line,
            end_column: column(span.end.line, span.end.column),
        })
    }
}

/// Removes `.`, `..` and double slashes from a path. An empty path stays empty.
pub fn clean(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    let is_absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if is_absolute => {}
            part => parts.push(part),
        }
    }
    let path = parts.join("/");
    match (is_absolute, path.is_empty()) {
        (true, _) => format!("/{path}"),
        (false, true) => ".".into(),
        (false, false) => path,
    }
}

/// `path` as seen from `folder`, or `path` if it is absolute.
pub fn join(folder: &str, path: &str) -> String {
    match (path.starts_with('/'), path.is_empty()) {
        (true, _) => clean(path),
        (false, true) => clean(folder),
        (false, false) if folder.is_empty() => clean(path),
        (false, false) => clean(&format!("{folder}/{path}")),
    }
}

/// The folder that something is in.
pub fn folder_of(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".into(),
        Some(end) => clean(&path[..end]),
        None => ".".into(),
    }
}

/// The last part of a path.
pub fn name_of(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or_default()
}

/// How to get from the folder `from` to `to`. Both are absolute.
pub fn relative(from: &str, to: &str) -> String {
    let parts = |path: &str| -> Vec<String> {
        clean(path).split('/').filter(|part| !part.is_empty()).map(String::from).collect()
    };
    let (from, to) = (parts(from), parts(to));
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let up = std::iter::repeat_n("..", from.len() - common);
    let path: Vec<&str> = up.chain(to[common..].iter().map(String::as_str)).collect();
    if path.is_empty() { ".".into() } else { path.join("/") }
}

/// Whether a path is this file, or in this folder.
pub fn is_in(path: &str, folder: &str) -> bool {
    let rest = path.strip_prefix(folder.trim_end_matches('/'));
    rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value::Point;

    #[test]
    fn works_with_paths() {
        assert_eq!(join("/a/b", "../c/./d/"), "/a/c/d");
        assert_eq!(join("sub", "./x"), "sub/x");
        assert_eq!(join(".", "."), ".");
        assert_eq!(join("..", "../x"), "../../x");
        assert_eq!(folder_of("/a/b.yaml"), "/a");
        assert_eq!(folder_of("/b.yaml"), "/");
        assert_eq!(relative("/a/b", "/a/c/d"), "../c/d");
        assert_eq!(relative("/a/b", "/a/b"), ".");
        assert_eq!(relative("/a", "/a/b/c"), "b/c");
    }

    #[test]
    fn counts_columns_like_an_editor() {
        let mut sources = Sources::default();
        let file = sources.add("/a.yaml", "x: 1\nä🦊: b".into());
        let point = |line, column| Point { line, column };
        let range = sources.range(Span { file, start: point(2, 2), end: point(2, 6) }).unwrap();
        assert_eq!((range.line, range.column, range.end_column), (2, 2, 7));
        assert_eq!(sources.range(Span::NOWHERE), None);
    }
}
