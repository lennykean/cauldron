//! The names of images. Users write `nginx`, and the complete name is
//! `docker.io/library/nginx:latest`.

use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageName {
    /// With the registry, for example `docker.io/library/nginx`.
    pub repository: String,
    pub tag: Option<String>,
    /// For example `sha256:...`.
    pub digest: Option<String>,
}

impl ImageName {
    /// Does not fill in a missing tag. See [`ImageName::or_latest`]. The error is a message for the
    /// user.
    pub fn parse(text: &str) -> Result<Self, String> {
        let invalid = || format!("invalid reference format: \"{text}\"");
        let (rest, digest) = match text.split_once('@') {
            Some((rest, digest)) => (rest, Some(digest)),
            None => (text, None),
        };
        if digest.is_some_and(|digest| !is_digest(digest)) {
            return Err(invalid());
        }
        // A colon before the last slash belongs to the port of a registry.
        let (name, tag) = match rest.rsplit_once(':') {
            Some((name, tag)) if !tag.contains('/') => (name, Some(tag)),
            _ => (rest, None),
        };
        let tag_is_valid = |tag: &str| {
            tag.len() <= 128
                && !tag.starts_with(['.', '-'])
                && !tag.is_empty()
                && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        };
        if tag.is_some_and(|tag| !tag_is_valid(tag)) {
            return Err(invalid());
        }

        // The first part is a registry only if it looks like a host name.
        let (registry, path) = match name.split_once('/') {
            Some((first, rest)) if first.contains(['.', ':']) || first == "localhost" => {
                (first, rest.to_owned())
            }
            Some(_) => ("docker.io", name.to_owned()),
            None => ("docker.io", format!("library/{name}")),
        };
        let registry = if registry == "index.docker.io" { "docker.io" } else { registry };
        let is_host = registry.starts_with(|c: char| c.is_ascii_alphanumeric())
            && registry.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:".contains(&b));
        let is_part = |part: &str| {
            let is_edge = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
            let bytes = part.as_bytes();
            bytes.first().is_some_and(is_edge)
                && bytes.last().is_some_and(is_edge)
                && bytes.iter().all(|b| is_edge(b) || b"._-".contains(b))
        };
        if path.bytes().any(|b| b.is_ascii_uppercase()) {
            return Err(format!(
                "invalid reference format: repository name ({path}) must be lowercase"
            ));
        }
        if !is_host || !path.split('/').all(is_part) {
            return Err(invalid());
        }
        Ok(ImageName {
            repository: format!("{registry}/{path}"),
            tag: tag.map(Into::into),
            digest: digest.map(Into::into),
        })
    }

    /// Fills in `latest` if there is neither a tag nor a digest. If there is a digest, the tag does
    /// not count.
    pub fn or_latest(mut self) -> Self {
        match self.digest {
            Some(_) => self.tag = None,
            None => drop(self.tag.get_or_insert_with(|| "latest".into())),
        }
        self
    }

    /// Without the parts that are the same for all official images: `nginx`.
    pub fn short_repository(&self) -> &str {
        let name = self.repository.strip_prefix("docker.io/").unwrap_or(&self.repository);
        match self.repository.strip_prefix("docker.io/library/") {
            Some(official) if !official.contains('/') => official,
            _ => name,
        }
    }

    /// As users know it, for example `nginx:latest`.
    pub fn short(&self) -> String {
        self.with_version(self.short_repository())
    }

    fn with_version(&self, repository: &str) -> String {
        let tag = self.tag.as_ref().map_or(String::new(), |tag| format!(":{tag}"));
        let digest = self.digest.as_ref().map_or(String::new(), |digest| format!("@{digest}"));
        format!("{repository}{tag}{digest}")
    }
}

/// The complete name.
impl fmt::Display for ImageName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.with_version(&self.repository))
    }
}

/// Turns a complete name from the image store into the one that users know.
pub fn short(complete: &str) -> String {
    ImageName::parse(complete).map_or_else(|_| complete.into(), |name| name.short())
}

pub fn is_digest(text: &str) -> bool {
    text.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn fills_in_what_docker_fills_in() {
        for (short, complete) in [
            ("nginx", "docker.io/library/nginx:latest"),
            ("nginx:alpine", "docker.io/library/nginx:alpine"),
            ("grafana/grafana:1.2", "docker.io/grafana/grafana:1.2"),
            ("ghcr.io/a/b:1", "ghcr.io/a/b:1"),
            ("localhost:5000/x:y", "localhost:5000/x:y"),
        ] {
            let name = ImageName::parse(short).unwrap().or_latest();
            assert_eq!(name.to_string(), complete);
            assert_eq!(name.short(), if short == "nginx" { "nginx:latest" } else { short });
            assert_eq!(super::short(complete), name.short());
        }
        let with_digest = ImageName::parse(&format!("nginx:1.27@{DIGEST}")).unwrap().or_latest();
        assert_eq!(with_digest.short(), format!("nginx@{DIGEST}"), "the tag does not count");
    }

    #[test]
    fn refuses_what_is_not_a_name() {
        for bad in ["", "a b", "nginx:", "nginx:a b", "a//b", "../x", "nginx@sha256:12", "-a", "a/"]
        {
            assert!(ImageName::parse(bad).is_err(), "{bad:?} was accepted");
        }
        assert!(ImageName::parse("Nginx").unwrap_err().contains("must be lowercase"));
    }
}
