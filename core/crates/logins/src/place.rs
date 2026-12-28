//! Addresses of repositories: which server it is, and which repository there. Permissions are for
//! both, so two spellings of the same place have to become one, and two places never the same.

/// The address of a repository on a web server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Address {
    /// `github.com`, with the port if it is an unusual one, and with `http://` if nothing on the way
    /// is encrypted. A login for the one is never sent to the other.
    pub site: String,
    /// `acme/shop`, without `.git` at the end. Empty if the address is only that of the server.
    pub repository: String,
    /// From `https://ada@github.com/...`.
    pub account: Option<String>,
    /// From `https://ada:password@github.com/...`.
    pub secret: Option<String>,
}

/// These servers do not tell capital letters from small ones.
const IGNORE_CASE: [&str; 4] = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"];

/// How `http://scry/https/github.com/acme/shop` begins, see `docs/networking.md`.
const SCRY: &str = "scry";

impl Address {
    /// Nothing if this is no web address, or if it could mean something else to a server than what it
    /// looks like.
    pub fn parse(text: &str) -> Option<Address> {
        if text.chars().any(|letter| letter.is_control() || letter.is_whitespace()) {
            return None;
        }
        let (scheme, rest) = text.split_once("://")?;
        let is_encrypted = match scheme.to_ascii_lowercase().as_str() {
            "https" => true,
            "http" => false,
            _ => return None,
        };
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let (server, path) = rest.split_at(end);
        // Everything up to the last `@` is the name and the password, as browsers and curl read it.
        let (user, host) = match server.rsplit_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, server),
        };
        if host == SCRY && !is_encrypted {
            let (scheme, rest) = path.strip_prefix('/')?.split_once('/')?;
            return Address::parse(&format!("{scheme}://{rest}"));
        }
        let (account, secret) = match user {
            Some(user) => match user.split_once(':') {
                Some((name, secret)) => (Some(decode(name)?), Some(decode(secret)?)),
                None => (Some(decode(user)?), None),
            },
            None => (None, None),
        };
        let path = path.split(['?', '#']).next().unwrap_or_default();
        Some(Address {
            site: site(host, is_encrypted)?,
            repository: repository(path)?,
            account: account.filter(|name| !name.is_empty()),
            secret: secret.filter(|secret| !secret.is_empty()),
        })
    }

    /// What people see, and what permissions are for: `github.com/acme/shop`.
    pub fn place(&self) -> String {
        place(&self.site, &self.repository)
    }

    /// Without the account: `https://github.com/acme/shop.git`.
    pub fn url(&self) -> String {
        let scheme = if self.site.contains("://") { "" } else { "https://" };
        match self.repository.as_str() {
            "" => format!("{scheme}{}", self.site),
            repository => format!("{scheme}{}/{repository}.git", self.site),
        }
    }
}

pub fn place(site: &str, repository: &str) -> String {
    match repository {
        "" => site.to_owned(),
        _ => format!("{site}/{repository}"),
    }
}

/// Whether a permission for the first place is also one for the second. The wiki of a repository
/// belongs to it, although it is a repository of its own.
pub fn covers(allowed: &str, wanted: &str) -> bool {
    let is_same = |other: &str| match ignores_case(allowed) {
        true => allowed.eq_ignore_ascii_case(other),
        false => allowed == other,
    };
    is_same(wanted) || wanted.strip_suffix(".wiki").is_some_and(is_same)
}

/// Whether `Ada` and `ada` are the same there.
pub fn ignores_case(place: &str) -> bool {
    let site = place.split('/').next().unwrap_or_default();
    IGNORE_CASE.contains(&site)
}

/// A host name as it is in [`Address::site`].
pub fn site(host: &str, is_encrypted: bool) -> Option<String> {
    let host = host.to_ascii_lowercase();
    // `github.com.` is the same server for everybody but not the same text.
    let (name, port) = match host.rsplit_once(':') {
        // An IPv6 address has colons of its own: `[::1]:3000`.
        Some((name, port)) if !port.contains(']') => (name.to_owned(), Some(port.to_owned())),
        _ => (host.clone(), None),
    };
    let name = name.strip_suffix('.').unwrap_or(&name).to_owned();
    let is_ip6 = name.starts_with('[')
        && name.ends_with(']')
        && name[1..name.len() - 1].bytes().all(|b| b.is_ascii_hexdigit() || b":.".contains(&b));
    let is_name = !name.is_empty()
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(&byte));
    if !is_ip6 && !is_name {
        return None;
    }
    let usual = if is_encrypted { 443 } else { 80 };
    let port = match port.as_deref() {
        None | Some("") => usual,
        Some(port) if port.bytes().all(|byte| byte.is_ascii_digit()) => port.parse::<u16>().ok()?,
        Some(_) => return None,
    };
    let port = if port == usual { String::new() } else { format!(":{port}") };
    let scheme = if is_encrypted { "" } else { "http://" };
    Some(format!("{scheme}{name}{port}"))
}

/// The path without what does not matter. Nothing if servers could read it in several ways: a
/// permission for `acme/shop` must not become one for `acme/shop/../secret`.
pub fn repository(path: &str) -> Option<String> {
    let path = decode(path)?;
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let is_plain = |part: &str| {
        !matches!(part, "" | "." | "..")
            && !part.chars().any(|letter| letter.is_control() || "\\?#%;".contains(letter))
    };
    if !path.is_empty() && !path.split('/').all(is_plain) {
        return None;
    }
    Some(path.to_owned())
}

/// Nothing if it is not valid, or if the bytes are no text.
fn decode(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let mut digit = || char::from(rest.next()?).to_digit(16);
        bytes.push((digit()? * 16 + digit()?) as u8);
    }
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place_of(text: &str) -> Option<String> {
        Address::parse(text).map(|address| address.place())
    }

    #[test]
    fn addresses_of_the_same_repository_are_the_same_place() {
        for text in [
            "https://github.com/acme/shop",
            "https://github.com/acme/shop.git",
            "https://github.com/acme/shop/",
            "https://GitHub.com/acme/shop.git",
            "HTTPS://github.com:443/acme/shop",
            "https://github.com./acme/shop",
            "https://ada@github.com/acme/shop.git",
            "https://ada:secret@github.com/acme/shop.git?a=b#c",
            "https://github.com/acme/%73hop",
            "http://scry/https/github.com/acme/shop.git",
        ] {
            assert_eq!(place_of(text).as_deref(), Some("github.com/acme/shop"), "{text}");
        }
    }

    #[test]
    fn other_places_stay_other_places() {
        for (text, place) in [
            ("https://github.com", "github.com"),
            ("http://github.com/acme/shop", "http://github.com/acme/shop"),
            ("https://github.com:8443/acme/shop", "github.com:8443/acme/shop"),
            ("http://localhost:3000/a.git", "http://localhost:3000/a"),
            ("https://github.com@evil.example/acme/shop", "evil.example/acme/shop"),
            ("https://ada:x@y@evil.example/a", "evil.example/a"),
            ("https://github.com.evil.example/a", "github.com.evil.example/a"),
            ("https://[::1]:3000/a", "[::1]:3000/a"),
            ("https://gitlab.com/group/sub/shop.git", "gitlab.com/group/sub/shop"),
            ("https://github.com?/acme/shop", "github.com"),
        ] {
            assert_eq!(place_of(text).as_deref(), Some(place), "{text}");
        }
    }

    #[test]
    fn what_can_be_read_in_two_ways_is_no_address() {
        for text in [
            "",
            "github.com/acme/shop",
            "git@github.com:acme/shop.git",
            "ssh://git@github.com/acme/shop",
            "file:///acme/shop",
            "https:///acme/shop",
            "https://github.com/acme/shop/../secret",
            "https://github.com/acme/shop/%2e%2e/secret",
            "https://github.com/acme//secret",
            "https://github.com/acme/shop%2f..%2fsecret",
            "https://github.com/acme\\secret",
            "https://github.com/acme/shop%0a",
            "https://github.com/acme/shop%00",
            "https://github.com/acme/shop%3fx",
            "https://github.com/acme/sh%op",
            "https://github.com\n/acme/shop",
            "https://github.com:80a/acme/shop",
            "https://github.com:99999/acme/shop",
            "https://git\u{200b}hub.com/acme/shop",
            "https://\u{0261}ithub.com/acme/shop",
            "https://github.com%2eevil.example/a",
            "http://scry/https",
            "http://scry/file/etc/passwd",
        ] {
            assert_eq!(place_of(text), None, "{text:?}");
        }
    }

    #[test]
    fn the_account_can_be_in_the_address() {
        let address = Address::parse("https://ada%40example.com:p%3Aw@git.example.com/a").unwrap();
        assert_eq!(address.account.as_deref(), Some("ada@example.com"));
        assert_eq!(address.secret.as_deref(), Some("p:w"));
        let address = Address::parse("https://:@git.example.com/a").unwrap();
        assert_eq!((address.account, address.secret), (None, None));
    }

    #[test]
    fn has_one_way_to_be_written() {
        for (text, url) in [
            ("https://ada:x@GitHub.com/acme/shop", "https://github.com/acme/shop.git"),
            ("http://localhost:3000/a.git/", "http://localhost:3000/a.git"),
            ("http://scry/https/github.com", "https://github.com"),
        ] {
            assert_eq!(Address::parse(text).unwrap().url(), url);
        }
    }

    #[test]
    fn a_permission_only_covers_its_place() {
        assert!(covers("github.com/acme/shop", "github.com/acme/shop"));
        assert!(covers("github.com/acme/shop", "github.com/Acme/Shop"));
        assert!(covers("github.com/acme/shop", "github.com/acme/shop.wiki"));
        for wanted in [
            "github.com/acme/shop2",
            "github.com/acme",
            "github.com",
            "github.com/acme/shop/more",
            "http://github.com/acme/shop",
            "github.com:8443/acme/shop",
            "gitlab.com/acme/shop",
        ] {
            assert!(!covers("github.com/acme/shop", wanted), "{wanted}");
        }
        assert!(!covers("github.com/acme/shop.wiki", "github.com/acme/shop"));
        // Two repositories, as far as anybody knows.
        assert!(!covers("git.example.com/acme/shop", "git.example.com/acme/Shop"));
    }
}
