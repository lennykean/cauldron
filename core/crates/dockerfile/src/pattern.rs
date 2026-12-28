//! Patterns for files: in the sources of `COPY`, and in `.dockerignore`.

use crate::go::clean;
use regex_lite::Regex;
pub use wci_api::pattern::matches;

/// Every file of a context is compared with every pattern.
const MOST: usize = 10_000;
/// All patterns together.
const LONGEST: usize = 256 << 10;

/// Whether a path has characters that make it a pattern.
pub fn has_wildcards(path: &str) -> bool {
    let mut rest = path.chars();
    while let Some(c) = rest.next() {
        match c {
            '*' | '?' | '[' => return true,
            '\\' => drop(rest.next()),
            _ => {}
        }
    }
    false
}

/// Patterns where `**` stands for any number of folders, and `!` takes back what an earlier pattern
/// has found: the lines of `.dockerignore`, and the values of `--exclude`.
#[derive(Clone, Debug, Default)]
pub struct Patterns(Vec<Pattern>);

#[derive(Clone, Debug)]
struct Pattern {
    /// It starts with `!`.
    takes_back: bool,
    kind: Kind,
}

#[derive(Clone, Debug)]
enum Kind {
    Equal(String),
    Start(String),
    End(String),
    Regex(Regex),
}

impl Patterns {
    /// Reads the text of a `.dockerignore`.
    pub fn from_file(text: &str) -> Result<Self, String> {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let mut patterns = Vec::new();
        for line in text.lines().filter(|line| !line.starts_with('#')) {
            let line = line.trim();
            let (sign, pattern) = match line.strip_prefix('!') {
                Some(pattern) => ("!", pattern.trim()),
                None => ("", line),
            };
            if line.is_empty() {
                continue;
            }
            let pattern = if pattern.is_empty() { String::new() } else { clean(pattern) };
            let pattern =
                pattern.strip_prefix('/').filter(|rest| !rest.is_empty()).unwrap_or(&pattern);
            patterns.push(format!("{sign}{pattern}"));
        }
        Self::new(&patterns)
    }

    pub fn new(patterns: &[String]) -> Result<Self, String> {
        if patterns.len() > MOST || patterns.iter().map(String::len).sum::<usize>() > LONGEST {
            return Err("there are too many patterns".into());
        }
        let mut read = Vec::new();
        for pattern in patterns {
            let pattern = pattern.trim();
            if pattern.is_empty() {
                continue;
            }
            let pattern = clean(pattern);
            let (takes_back, pattern) = match pattern.strip_prefix('!') {
                Some("") => return Err("illegal exclusion pattern: \"!\"".into()),
                Some(pattern) => (true, pattern),
                None => (false, pattern.as_str()),
            };
            matches(pattern, ".")?;
            read.push(Pattern { takes_back, kind: kind(pattern)? });
        }
        Ok(Patterns(read))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether a pattern can take back what is in a folder that another one has found.
    pub fn take_back(&self) -> bool {
        self.0.iter().any(|pattern| pattern.takes_back)
    }

    /// Whether the patterns find a file or folder.
    pub fn find(&self, path: &str) -> bool {
        let folders = path.match_indices('/').map(|(position, _)| &path[..position]);
        let mut found = Found::default();
        for path in folders.chain([path]) {
            found = self.find_in(&found, path);
        }
        found.is_found
    }

    /// The same for somebody who goes through a folder, and already knows what the patterns say
    /// about the folder itself.
    pub fn find_in(&self, folder: &Found, path: &str) -> Found {
        let mut found = Found { is_found: false, by: vec![false; self.0.len()] };
        for (index, pattern) in self.0.iter().enumerate() {
            let has_folder = folder.by.get(index) == Some(&true);
            // The others would not change anything.
            if has_folder || (pattern.takes_back == found.is_found && pattern.kind.fits(path)) {
                found.by[index] = true;
                found.is_found = !pattern.takes_back;
            }
        }
        found
    }
}

/// What patterns say about a path.
#[derive(Clone, Debug, Default)]
pub struct Found {
    pub is_found: bool,
    /// Which patterns fit. They also count for everything in the folder.
    by: Vec<bool>,
}

impl Kind {
    fn fits(&self, path: &str) -> bool {
        match self {
            Kind::Equal(text) => path == text,
            Kind::Start(text) => path.starts_with(text.as_str()),
            Kind::End(text) => {
                path.ends_with(text.as_str()) || text.strip_prefix('/') == Some(path)
            }
            Kind::Regex(regex) => regex.is_match(path),
        }
    }
}

fn kind(pattern: &str) -> Result<Kind, String> {
    let is_special = |text: &str| text.contains(['*', '?', '[', ']', '\\']);
    if !is_special(pattern) {
        return Ok(Kind::Equal(pattern.into()));
    }
    if let Some(start) = pattern.strip_suffix("**").filter(|start| !is_special(start)) {
        return Ok(Kind::Start(start.into()));
    }
    if let Some(end) = pattern.strip_prefix("**").filter(|end| !is_special(end)) {
        return Ok(Kind::End(end.into()));
    }
    let mut regex = String::from("^");
    let mut rest = pattern.chars().peekable();
    while let Some(c) = rest.next() {
        match c {
            '*' if rest.next_if_eq(&'*').is_some() => {
                // `**/` is the same as `**`.
                rest.next_if_eq(&'/');
                regex.push_str(if rest.peek().is_none() { ".*" } else { "(.*/)?" });
            }
            '*' => regex.push_str("[^/]*"),
            '?' => regex.push_str("[^/]"),
            '\\' => {
                let c = rest.next().unwrap_or('\\');
                regex.push_str(&regex_lite::escape(&c.to_string()));
            }
            '[' | ']' | '-' | '^' => regex.push(c),
            c => regex.push_str(&regex_lite::escape(&c.to_string())),
        }
    }
    regex.push('$');
    Regex::new(&regex).map(Kind::Regex).map_err(|_| "syntax error in pattern".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_ignored_files() {
        for (lines, path, is_ignored) in [
            ("node_modules", "node_modules/a/b", true),
            ("node_modules", "x/node_modules", false),
            ("**/node_modules", "x/y/node_modules/z", true),
            ("**/node_modules", "node_modules", true),
            ("*.md\n!README.md", "README.md", false),
            ("*.md\n!README.md", "a.md", true),
            ("*.md\n!README*.md\nREADME-secret.md", "README-secret.md", true),
            ("/a", "a", true),
            ("# a\n\n  b  ", "b", true),
            ("#a", "a", false),
            ("docs\n!docs/keep.txt", "docs/keep.txt", false),
            ("docs\n!docs/keep.txt", "docs/other.txt", true),
            ("*", "a/b", true),
            ("*\n!src", "src/main.c", false),
            ("a/**", "a/b", true),
            ("a/**", "a", false),
            ("a/**/b", "a/b", true),
            ("a/**/b", "a/x/y/b", true),
            ("a.c", "abc", false),
            ("**", "a", true),
            ("[a-c]x", "bx", true),
            ("\u{feff}a", "a", true),
            ("./a/", "a", true),
            // BuildKit does not ask again whether `a` fits when it gets to `a/x`.
            ("*/x\n!a", "a/x", true),
            ("*/x\n!a/*", "a/x", false),
        ] {
            let patterns = Patterns::from_file(lines).unwrap();
            assert_eq!(patterns.find(path), is_ignored, "{lines:?} {path}");
        }
        assert!(Patterns::from_file("!").unwrap_err().contains("illegal exclusion"));
        assert!(Patterns::from_file("a[").is_err());
        assert!(Patterns::from_file("a\n!b").unwrap().take_back());
        assert!(Patterns::from_file("\n# x\n").unwrap().is_empty());
    }
}
