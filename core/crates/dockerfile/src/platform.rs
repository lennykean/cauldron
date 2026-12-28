//! Platforms such as `linux/arm64`.

use crate::go::quote;
use std::fmt;

#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Platform {
    pub os: String,
    pub architecture: String,
    /// For example `v7`. Mostly empty.
    pub variant: String,
}

const SYSTEMS: [&str; 17] = [
    "aix",
    "android",
    "darwin",
    "dragonfly",
    "freebsd",
    "hurd",
    "illumos",
    "ios",
    "js",
    "linux",
    "nacl",
    "netbsd",
    "openbsd",
    "plan9",
    "solaris",
    "windows",
    "zos",
];
const ARCHITECTURES: [&str; 23] = [
    "386",
    "amd64",
    "amd64p32",
    "arm",
    "armbe",
    "arm64",
    "arm64be",
    "ppc64",
    "ppc64le",
    "loong64",
    "mips",
    "mipsle",
    "mips64",
    "mips64le",
    "mips64p32",
    "mips64p32le",
    "ppc",
    "riscv",
    "riscv64",
    "s390",
    "s390x",
    "sparc64",
    "wasm",
];

impl Platform {
    /// Reads `linux/arm64/v8`, `linux/amd64`, `linux` or `x86_64`. What is missing comes from
    /// `ours`.
    pub fn parse(text: &str, ours: &Platform) -> Result<Self, String> {
        let invalid = |reason: String| format!("{}: {reason}: invalid argument", quote(text));
        if text.contains('*') {
            return Err(invalid("wildcards not yet supported".into()));
        }
        let parts: Vec<&str> = text.split('/').collect();
        let is_part = |part: &&str| {
            !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        };
        if let Some(part) = parts.iter().find(|part| !is_part(part)) {
            return Err(format!(
                "{} is an invalid component of {}: platform specifier component must match \
                 \"^[A-Za-z0-9_.-]+$\": invalid argument",
                quote(part),
                quote(text)
            ));
        }
        let os = parts[0].to_lowercase();
        let os = if os == "macos" { "darwin".into() } else { os };
        let (architecture, variant) = match parts[..] {
            [_] if SYSTEMS.contains(&os.as_str()) => {
                (ours.architecture.clone(), ours.variant.clone())
            }
            [architecture] => {
                let (architecture, variant) = short(architecture, "");
                if !ARCHITECTURES.contains(&architecture.as_str()) {
                    return Err(invalid("unknown operating system or architecture".into()));
                }
                return Ok(Platform { os: ours.os.clone(), architecture, variant });
            }
            [_, architecture] => short(architecture, ""),
            [_, architecture, variant] => match normal(architecture, variant) {
                (architecture, variant) if architecture == "arm64" && variant.is_empty() => {
                    (architecture, "v8".into())
                }
                other => other,
            },
            _ => return Err(invalid("cannot parse platform specifier".into())),
        };
        Ok(Platform { os, architecture, variant })
    }

    /// One way to write platforms that are the same, such as `linux/arm64` and `linux/aarch64/v8`.
    pub fn normal(&self) -> Self {
        let (architecture, variant) = normal(&self.architecture, &self.variant);
        Platform { os: self.os.to_lowercase(), architecture, variant }
    }
}

impl fmt::Display for Platform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.os, self.architecture)?;
        match self.variant.as_str() {
            "" => Ok(()),
            variant => write!(f, "/{variant}"),
        }
    }
}

/// An architecture without a variant means the most common one.
fn short(architecture: &str, variant: &str) -> (String, String) {
    match normal(architecture, variant) {
        (architecture, variant) if architecture == "arm" && variant == "v7" => {
            (architecture, String::new())
        }
        other => other,
    }
}

fn normal(architecture: &str, variant: &str) -> (String, String) {
    let (architecture, variant) = (architecture.to_lowercase(), variant.to_lowercase());
    let (architecture, variant) = match (architecture.as_str(), variant.as_str()) {
        ("i386", _) => ("386", ""),
        ("x86_64" | "x86-64" | "amd64", "v1") => ("amd64", ""),
        ("x86_64" | "x86-64", variant) => ("amd64", variant),
        ("aarch64" | "arm64", "8" | "v8" | "v8.0") => ("arm64", ""),
        ("aarch64" | "arm64", "9" | "9.0" | "v9.0") => ("arm64", "v9"),
        ("aarch64", variant) => ("arm64", variant),
        ("armhf", _) | ("arm", "" | "7") => ("arm", "v7"),
        ("armel", _) | ("arm", "6") => ("arm", "v6"),
        ("arm", "5") => ("arm", "v5"),
        ("arm", "8") => ("arm", "v8"),
        other => other,
    };
    (architecture.into(), variant.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_platforms() {
        let ours = Platform::parse("linux/amd64", &Platform::default()).unwrap();
        for (text, platform) in [
            ("linux/amd64", "linux/amd64"),
            ("Linux/x86_64", "linux/amd64"),
            ("linux", "linux/amd64"),
            ("windows", "windows/amd64"),
            ("arm64", "linux/arm64"),
            ("aarch64", "linux/arm64"),
            ("linux/arm64/v8", "linux/arm64/v8"),
            ("linux/arm64/8", "linux/arm64/v8"),
            ("linux/arm", "linux/arm"),
            ("linux/arm/v6", "linux/arm/v6"),
            ("linux/arm/7", "linux/arm/v7"),
            ("macos/arm64", "darwin/arm64"),
            ("plan8/vax", "plan8/vax"),
        ] {
            assert_eq!(Platform::parse(text, &ours).unwrap().to_string(), platform, "{text}");
        }
        for (text, message) in [
            ("linus", "\"linus\": unknown operating system or architecture: invalid argument"),
            ("linux/*", "\"linux/*\": wildcards not yet supported: invalid argument"),
            ("a/b/c/d", "\"a/b/c/d\": cannot parse platform specifier: invalid argument"),
        ] {
            assert_eq!(Platform::parse(text, &ours).unwrap_err(), message);
        }
        assert!(Platform::parse("linux/", &ours).unwrap_err().starts_with("\"\" is an invalid"));
        assert_eq!(Platform::parse("arm64/v8", &ours).unwrap().to_string(), "arm64/v8");
        let arm = Platform::parse("linux/arm", &ours).unwrap();
        assert_eq!(arm.normal().to_string(), "linux/arm/v7");
    }
}
