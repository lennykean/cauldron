//! Platforms of images, such as `linux/arm64`.

use crate::go::print::quote;
use crate::json::{Json, json};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Platform {
    pub os: String,
    pub architecture: String,
    pub variant: String,
}

const SYSTEMS: &[&str] = &[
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

const ARCHITECTURES: &[&str] = &[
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
    "sparc",
    "sparc64",
    "wasm",
];

impl Platform {
    /// A system alone gets an architecture, and an architecture alone gets the system Linux.
    pub fn parse(text: &str) -> Result<Platform, String> {
        let invalid = |message: String| Err(format!("{message}: invalid argument"));
        if text.contains('*') {
            return invalid(format!("{}: wildcards not yet supported", quote(text)));
        }
        let parts: Vec<&str> = text.splitn(4, '/').collect();
        let is_plain = |part: &str, more: &[u8]| {
            !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || more.contains(&b))
        };
        if !is_plain(parts[0], b"_-") {
            return invalid(format!(
                "{} is an invalid OS component of {}: OSAndVersion specifier component must match {}",
                quote(parts[0]),
                quote(text),
                quote(r"^([A-Za-z0-9_-]+)(?:\(([A-Za-z0-9_.%-]*)((?:\+[A-Za-z0-9_.%-]+)*)\))?$"),
            ));
        }
        if let Some(part) = parts[1..].iter().find(|part| !is_plain(part, b"_.-")) {
            return invalid(format!(
                "{} is an invalid component of {}: platform specifier component must match {}",
                quote(part),
                quote(text),
                quote("^[A-Za-z0-9_.-]+$"),
            ));
        }
        let mut os = parts[0].to_lowercase();
        if os == "macos" {
            os = "darwin".into();
        }
        let (architecture, variant) = match parts.as_slice() {
            [_] if SYSTEMS.contains(&os.as_str()) => (own_architecture().into(), String::new()),
            [architecture] => {
                let known = normalized(architecture, "");
                if !ARCHITECTURES.contains(&known.0.as_str()) {
                    let text = quote(text);
                    return invalid(format!("{text}: unknown operating system or architecture"));
                }
                os = "linux".into();
                without_default(known)
            }
            [_, architecture] => without_default(normalized(architecture, "")),
            [_, architecture, variant] => match normalized(architecture, variant) {
                (architecture, variant) if architecture == "arm64" && variant.is_empty() => {
                    (architecture, "v8".into())
                }
                known => known,
            },
            _ => {
                return invalid(format!("{}: cannot parse platform specifier", quote(text)));
            }
        };
        Ok(Platform { os, architecture, variant })
    }

    /// For the parameters of requests that want an object.
    pub fn json(&self) -> Json {
        let mut platform = json!({ "architecture": self.architecture, "os": self.os });
        if !self.variant.is_empty() {
            platform["variant"] = self.variant.as_str().into();
        }
        platform
    }
}

impl std::fmt::Display for Platform {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "{}/{}", self.os, self.architecture)?;
        if self.variant.is_empty() { Ok(()) } else { write!(f, "/{}", self.variant) }
    }
}

/// `v7` is what everybody means by `arm`.
fn without_default((architecture, variant): (String, String)) -> (String, String) {
    let default = architecture == "arm" && variant == "v7";
    (architecture, if default { String::new() } else { variant })
}

fn normalized(architecture: &str, variant: &str) -> (String, String) {
    let (architecture, variant) = (architecture.to_lowercase(), variant.to_lowercase());
    let (architecture, variant) = match (architecture.as_str(), variant.as_str()) {
        ("i386", _) => ("386", ""),
        ("x86_64" | "x86-64" | "amd64", "v1") => ("amd64", ""),
        ("x86_64" | "x86-64" | "amd64", variant) => ("amd64", variant),
        ("aarch64" | "arm64", "8" | "v8" | "v8.0") => ("arm64", ""),
        ("aarch64" | "arm64", "9" | "9.0" | "v9.0") => ("arm64", "v9"),
        ("aarch64" | "arm64", variant) => ("arm64", variant),
        ("armhf", _) => ("arm", "v7"),
        ("armel", _) => ("arm", "v6"),
        ("arm", "" | "7") => ("arm", "v7"),
        ("arm", "5") => ("arm", "v5"),
        ("arm", "6") => ("arm", "v6"),
        ("arm", "8") => ("arm", "v8"),
        other => other,
    };
    (architecture.into(), variant.into())
}

/// The architecture of images that run best here. In a browser that is what wci prefers.
fn own_architecture() -> &'static str {
    if cfg!(target_arch = "x86_64") { "amd64" } else { "arm64" }
}

#[cfg(test)]
mod tests {
    use super::Platform;

    #[test]
    fn reads_what_people_write() {
        for (text, expected) in [
            ("linux/amd64", "linux/amd64"),
            ("linux/x86_64", "linux/amd64"),
            ("Linux/arm64/v8", "linux/arm64/v8"),
            ("linux/arm/v7", "linux/arm/v7"),
            ("linux/arm", "linux/arm"),
            ("aarch64", "linux/arm64"),
            ("linux/armel", "linux/arm/v6"),
        ] {
            assert_eq!(Platform::parse(text).unwrap().to_string(), expected, "{text}");
        }
        for (text, expected) in [
            ("foo", "\"foo\": unknown operating system or architecture: invalid argument"),
            ("a/b/c/d", "\"a/b/c/d\": cannot parse platform specifier: invalid argument"),
        ] {
            assert_eq!(Platform::parse(text).unwrap_err(), expected);
        }
    }
}
