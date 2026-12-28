//! What environments are called. The container and the volume have the same name.

use crate::git;
use std::collections::BTreeSet;
use wci_api::environments::Source;

/// Long enough for people, and as a name of a computer it still is not too long.
const LONGEST: usize = 60;

/// Whether Docker accepts it for containers and volumes.
pub fn is_valid(name: &str) -> bool {
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric();
    name.len() > 1
        && name.len() <= LONGEST
        && name.bytes().next().is_some_and(is_plain)
        && name.bytes().all(|byte| is_plain(byte) || matches!(byte, b'_' | b'.' | b'-'))
}

/// How somebody would call an environment from this source.
pub fn suggest(source: &Source) -> String {
    let last = |path: &str| path.trim_end_matches('/').rsplit(['/', ':']).next().map(String::from);
    let name = if let Some(path) = &source.path {
        last(path)
    } else if let Some(address) = &source.git {
        last(git::without_ending(address))
    } else if let Some(image) = &source.image {
        let image = image.split('@').next().unwrap_or(image);
        let name = image.rsplit('/').next().unwrap_or(image);
        name.split(':').next().map(String::from)
    } else {
        source.folder.clone().or(source.template.clone()).or(source.volume.clone())
    };
    clean(&name.unwrap_or_default())
}

/// Makes a valid name of any text.
fn clean(text: &str) -> String {
    let mut name = String::new();
    for character in text.chars() {
        match character {
            'a'..='z' | 'A'..='Z' | '0'..='9' => name.push(character),
            '_' | '.' | '-' if !name.is_empty() => name.push(character),
            // One for each group of the others.
            _ if !name.is_empty() && !name.ends_with('-') => name.push('-'),
            _ => {}
        }
    }
    name.truncate(LONGEST - 5);
    let name = name.trim_end_matches(['_', '.', '-']);
    match name.len() {
        0 => "environment".into(),
        1 => format!("{name}-environment"),
        _ => name.into(),
    }
}

/// `shop` and 2 for `shop-2`.
fn numbered(name: &str) -> Option<(&str, u32)> {
    let (name, end) = name.rsplit_once('-')?;
    let number = end.parse().ok().filter(|number| (1..1000).contains(number))?;
    Some((name, number))
}

pub fn without_number(name: &str) -> &str {
    numbered(name).map_or(name, |(name, _)| name)
}

/// The name, or the next one with a number if somebody has it already.
pub fn free(name: &str, taken: &BTreeSet<String>) -> String {
    let (start, last) = numbered(name).unwrap_or((name, 1));
    let others = (last + 1..).map(|number| format!("{start}-{number}"));
    let mut names = std::iter::once(name.to_string()).chain(others);
    names.find(|name| !taken.contains(name)).expect("there is always another number")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_names_for_sources() {
        let git = |address: &str| Source { git: Some(address.into()), ..Source::default() };
        let image = |name: &str| Source { image: Some(name.into()), ..Source::default() };
        let folder = |name: &str| Source { folder: Some(name.into()), ..Source::default() };
        for (source, name) in [
            (git("https://github.com/acme/shop"), "shop"),
            (git("https://github.com/acme/shop.git/"), "shop"),
            (Source { path: Some("samples/web".into()), ..git("acme/shop") }, "web"),
            (git("git@github.com:acme/shop.git"), "shop"),
            (git("git@example.com:shop.git"), "shop"),
            (git("https://example.com/~me/My%20App.git"), "My-20App"),
            (image("node:24-slim"), "node"),
            (image("localhost:5000/acme/shop:dev"), "shop"),
            (image("ghcr.io/acme/shop@sha256:12"), "shop"),
            (folder("Größe 1"), "Gr-e-1"),
            (folder("..."), "environment"),
            (folder("x"), "x-environment"),
            (folder(&"long".repeat(100)), &"long".repeat(14)[..55]),
        ] {
            assert_eq!(suggest(&source), name, "{source:?}");
            assert!(is_valid(name), "{name}");
        }
    }

    #[test]
    fn counts_if_a_name_is_taken() {
        let taken = ["shop", "shop-2", "other"].map(String::from).into();
        for (name, new) in [
            ("shop", "shop-3"),
            ("shop-2", "shop-3"),
            ("other", "other-2"),
            ("new", "new"),
            ("new-7", "new-7"),
        ] {
            assert_eq!(free(name, &taken), new, "{name}");
        }
        assert_eq!(free("api-2026", &["api-2026".to_string()].into()), "api-2026-2");
    }

    #[test]
    fn knows_what_docker_accepts() {
        for name in ["shop", "a1", "My_app-1.2"] {
            assert!(is_valid(name), "{name}");
        }
        for name in ["", "a", "-shop", ".shop", "my shop", "größe", "a/b", &"a".repeat(61)] {
            assert!(!is_valid(name), "{name}");
        }
    }
}
