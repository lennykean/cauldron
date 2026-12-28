//! The names of images: users write `nginx`, and the complete name is
//! `docker.io/library/nginx:latest`.

use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reference {
    /// For example `docker.io`.
    pub domain: String,
    /// For example `library/nginx`.
    pub path: String,
    pub tag: String,
    /// For example `sha256:...`.
    pub digest: String,
}

const HUB: &str = "docker.io";
const OFFICIAL: &str = "library/";

impl Reference {
    pub fn parse(text: &str) -> Result<Reference, String> {
        if text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(format!(
                "invalid repository name ({text}), cannot specify 64-byte hexadecimal strings"
            ));
        }
        let (domain, rest) = split_domain(text);
        let name = rest.split(':').next().unwrap_or_default();
        if name.to_lowercase() != name {
            return Err(format!(
                "invalid reference format: repository name ({name}) must be lowercase"
            ));
        }
        let invalid = || "invalid reference format".to_owned();
        let (rest, digest) = match rest.split_once('@') {
            Some((rest, digest)) => (rest.to_owned(), digest),
            None => (rest, ""),
        };
        let (path, tag) = match rest.split_once(':') {
            Some((path, tag)) => (path, tag),
            None => (rest.as_str(), ""),
        };
        let has_tag = rest.contains(':');
        let has_digest = text.contains('@');
        if !is_domain(&domain)
            || !path.split('/').all(is_component)
            || (has_tag && !is_tag(tag))
            || (has_digest && !is_digest(digest))
        {
            return Err(invalid());
        }
        if path.len() > 255 {
            return Err("repository name must not be more than 255 characters".into());
        }
        if let Some((algorithm, hex)) = digest.split_once(':') {
            let length = match algorithm {
                "sha256" => 64,
                "sha384" => 96,
                "sha512" => 128,
                _ => return Err("unsupported digest algorithm".into()),
            };
            if hex.len() != length {
                return Err("invalid checksum digest length".into());
            }
        }
        Ok(Reference { domain, path: path.into(), tag: tag.into(), digest: digest.into() })
    }

    /// With the tag `latest` if there is neither a tag nor a digest.
    pub fn or_latest(mut self) -> Reference {
        if self.tag.is_empty() && self.digest.is_empty() {
            self.tag = "latest".into();
        }
        self
    }

    /// The short name without tag and digest: `nginx`.
    pub fn familiar_name(&self) -> String {
        if self.domain != HUB {
            return format!("{}/{}", self.domain, self.path);
        }
        let short = self.path.strip_prefix(OFFICIAL).filter(|rest| !rest.contains('/'));
        short.unwrap_or(&self.path).into()
    }

    /// As users write it: `nginx:1`.
    pub fn familiar(&self) -> String {
        self.familiar_name() + &self.suffix()
    }

    /// The complete name without tag and digest.
    pub fn name(&self) -> String {
        format!("{}/{}", self.domain, self.path)
    }

    fn suffix(&self) -> String {
        let mut suffix = String::new();
        if !self.tag.is_empty() {
            suffix = format!(":{}", self.tag);
        }
        if !self.digest.is_empty() {
            suffix += &format!("@{}", self.digest);
        }
        suffix
    }
}

impl fmt::Display for Reference {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}{}", self.name(), self.suffix())
    }
}

/// The first part is a registry only if it looks like one.
fn split_domain(text: &str) -> (String, String) {
    let (domain, rest) = match text.split_once('/') {
        Some(("index.docker.io", rest)) => (HUB, rest),
        Some((first, rest))
            if first == "localhost"
                || first.contains(['.', ':'])
                || first.to_lowercase() != first =>
        {
            (first, rest)
        }
        _ => (HUB, text),
    };
    let official = domain == HUB && !rest.contains('/');
    (domain.into(), if official { format!("{OFFICIAL}{rest}") } else { rest.into() })
}

fn is_domain(domain: &str) -> bool {
    let (host, port) = match domain.rsplit_once(':') {
        Some((host, port)) if !port.contains(']') => (host, Some(port)),
        _ => (domain, None),
    };
    let is_part = |part: &str| {
        !part.is_empty()
            && !part.starts_with('-')
            && !part.ends_with('-')
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    let is_host = match host.strip_prefix('[').and_then(|host| host.strip_suffix(']')) {
        Some(address) => address.bytes().all(|b| b.is_ascii_hexdigit() || b == b':'),
        None => host.split('.').all(is_part),
    };
    let is_port = |port: &str| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    is_host && port.is_none_or(is_port)
}

/// Letters and digits, with `.`, `_`, `__` or any number of `-` between them.
fn is_component(part: &str) -> bool {
    let is_plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    if !part.starts_with(is_plain) || !part.ends_with(is_plain) {
        return false;
    }
    part.split(is_plain).all(|between| {
        matches!(between, "" | "." | "_" | "__") || between.bytes().all(|b| b == b'-')
    })
}

fn is_tag(tag: &str) -> bool {
    tag.len() <= 128
        && !tag.starts_with(['.', '-'])
        && !tag.is_empty()
        && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn is_digest(digest: &str) -> bool {
    let Some((algorithm, hex)) = digest.split_once(':') else { return false };
    let is_word = |word: &str| {
        word.starts_with(|c: char| c.is_ascii_alphabetic())
            && word.bytes().all(|b| b.is_ascii_alphanumeric())
    };
    algorithm.split(['-', '_', '+', '.']).all(is_word)
        && hex.len() >= 32
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The first twelve characters of an ID.
pub fn short_id(id: &str) -> &str {
    let id = id.split_once(':').map_or(id, |(_, id)| id);
    id.get(..12).unwrap_or(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_names() {
        for (text, complete, familiar) in [
            ("nginx", "docker.io/library/nginx", "nginx"),
            ("nginx:1.27", "docker.io/library/nginx:1.27", "nginx:1.27"),
            ("me/web", "docker.io/me/web", "me/web"),
            ("localhost/web:x", "localhost/web:x", "localhost/web:x"),
            (
                "127.0.0.1:5001/library/alpine",
                "127.0.0.1:5001/library/alpine",
                "127.0.0.1:5001/library/alpine",
            ),
            ("docker.io/library/a__b-c", "docker.io/library/a__b-c", "a__b-c"),
            ("index.docker.io/x", "docker.io/library/x", "x"),
        ] {
            let name = Reference::parse(text).unwrap();
            assert_eq!((name.to_string(), name.familiar()), (complete.into(), familiar.into()));
        }
        assert_eq!(Reference::parse("nginx").unwrap().or_latest().familiar(), "nginx:latest");
    }

    #[test]
    fn refuses_what_is_no_name() {
        for (text, message) in [
            ("", "invalid reference format"),
            (
                "Nginx",
                "invalid reference format: repository name (library/Nginx) must be lowercase",
            ),
            ("a//b", "invalid reference format"),
            ("a:", "invalid reference format"),
            ("a@sha256:12", "invalid reference format"),
            ("-a", "invalid reference format"),
        ] {
            assert_eq!(Reference::parse(text).unwrap_err(), message, "{text}");
        }
    }
}
