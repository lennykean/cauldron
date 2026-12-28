//! `RUN --mount=type=cache,target=/root/.cache`

use crate::go::{fields, parse_bool, quote, size, suggest, with_suggestion};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MountKind {
    #[default]
    Bind,
    Cache,
    Tmpfs,
    Secret,
    Ssh,
}

/// What happens if two steps use the same cache at the same time.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Sharing {
    #[default]
    Shared,
    /// Each of them gets its own.
    Private,
    /// One waits for the other.
    Locked,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Mount {
    pub kind: MountKind,
    /// A stage or an image, instead of the context.
    pub from: Option<String>,
    pub source: String,
    pub target: String,
    pub is_read_only: bool,
    /// Of a `tmpfs`, in bytes.
    pub size: Option<i64>,
    pub id: String,
    pub sharing: Option<Sharing>,
    /// The build fails if there is no such secret.
    pub is_required: bool,
    /// The variable that gets the secret, instead of a file.
    pub variable: Option<String>,
    pub mode: Option<u32>,
    pub user: Option<u32>,
    pub group: Option<u32>,
}

const KINDS: [(&str, MountKind); 5] = [
    ("bind", MountKind::Bind),
    ("cache", MountKind::Cache),
    ("tmpfs", MountKind::Tmpfs),
    ("secret", MountKind::Secret),
    ("ssh", MountKind::Ssh),
];
const SHARING: [(&str, Sharing); 3] =
    [("shared", Sharing::Shared), ("private", Sharing::Private), ("locked", Sharing::Locked)];
const FIELDS: [&str; 19] = [
    "type",
    "from",
    "source",
    "target",
    "readonly",
    "id",
    "sharing",
    "required",
    "size",
    "mode",
    "uid",
    "gid",
    "src",
    "dst",
    "destination",
    "ro",
    "rw",
    "readwrite",
    "env",
];

impl MountKind {
    pub fn name(self) -> &'static str {
        KINDS.iter().find(|(_, kind)| *kind == self).map_or("", |(name, _)| name)
    }
}

/// The stage or image that a mount needs. The plan depends on it, before any variable has a value.
/// So it cannot use one.
pub fn source(text: &str) -> Result<Option<String>, String> {
    let mut source = None;
    for field in split(text)? {
        let Some((name, value)) = field.split_once('=') else { continue };
        if !name.eq_ignore_ascii_case("from") {
            continue;
        }
        if value.strip_suffix('$').unwrap_or(value).contains('$') {
            let name = name.to_lowercase();
            return Err(format!(
                "'{name}' doesn't support variable expansion, define alias stage instead"
            ));
        }
        source = Some(value.to_owned()).filter(|value| !value.is_empty());
    }
    Ok(source)
}

fn split(text: &str) -> Result<Vec<String>, String> {
    fields(text).map_err(|error| format!("failed to parse csv mounts: {error}"))
}

/// Reads everything. `expand` fills in the variables of a value.
pub fn read(
    text: &str,
    mut expand: impl FnMut(&str) -> Result<String, String>,
) -> Result<Mount, String> {
    let mut mount = Mount::default();
    let mut read_only = None;
    for field in split(text)? {
        let (name, value) = match field.split_once('=') {
            Some((name, value)) => (name.to_lowercase(), Some(expand(value)?)),
            None => (field.to_lowercase(), None),
        };
        let kind = mount.kind;
        let can_be_required = matches!(kind, MountKind::Secret | MountKind::Ssh);
        let unexpected = || format!("unexpected key '{name}' for mount type '{}'", kind.name());
        let Some(value) = value else {
            match name.as_str() {
                "readonly" | "ro" => read_only = Some(true),
                "readwrite" | "rw" => read_only = Some(false),
                "required" if can_be_required => mount.is_required = true,
                "required" => return Err(unexpected()),
                _ => return Err(format!("invalid field '{field}' must be a key=value pair")),
            }
            continue;
        };
        let invalid = || format!("invalid value for {name}: {value}");
        let number = |radix| {
            u32::from_str_radix(&value, radix)
                .map_err(|_| format!("invalid value {value} for {name}"))
        };
        match name.as_str() {
            "type" => mount.kind = choose(&KINDS, "mount type", &value)?,
            "from" => mount.from = Some(value).filter(|value| !value.is_empty()),
            "source" | "src" => mount.source = value,
            "target" | "dst" | "destination" => mount.target = value,
            "readonly" | "ro" => read_only = Some(parse_bool(&value).ok_or_else(invalid)?),
            "readwrite" | "rw" => read_only = Some(!parse_bool(&value).ok_or_else(invalid)?),
            "required" if can_be_required => {
                mount.is_required = parse_bool(&value).ok_or_else(invalid)?;
            }
            "size" if kind == MountKind::Tmpfs => {
                mount.size = Some(size(&value).ok_or_else(invalid)?);
            }
            "required" | "size" => return Err(unexpected()),
            "id" => mount.id = value,
            "sharing" => mount.sharing = Some(choose(&SHARING, "sharing value", &value)?),
            "mode" => mount.mode = Some(number(8)?),
            "uid" => mount.user = Some(number(10)?),
            "gid" => mount.group = Some(number(10)?),
            "env" => mount.variable = Some(value),
            _ => {
                let message = format!("unexpected key '{name}' in '{field}'");
                return Err(with_suggestion(message, suggest(&name, FIELDS, true)));
            }
        }
    }
    // Programs can change what is there for them. The rest belongs to somebody else.
    let is_for_programs = matches!(mount.kind, MountKind::Cache | MountKind::Tmpfs);
    mount.is_read_only = read_only.unwrap_or(!is_for_programs);
    check(&mount)?;
    Ok(mount)
}

fn choose<T: Copy>(options: &[(&str, T)], what: &str, value: &str) -> Result<T, String> {
    let wanted = value.to_lowercase();
    options.iter().find(|(name, _)| *name == wanted).map(|(_, option)| *option).ok_or_else(|| {
        let message = format!("unsupported {what} {}", quote(value));
        with_suggestion(message, suggest(value, options.iter().map(|(name, _)| *name), true))
    })
}

/// Whether everything that is set makes sense together.
fn check(mount: &Mount) -> Result<(), String> {
    let kind = mount.kind.name();
    if matches!(mount.kind, MountKind::Bind | MountKind::Tmpfs) {
        let set = [("mode", mount.mode), ("uid", mount.user), ("gid", mount.group)];
        if let Some((name, _)) = set.iter().find(|(_, value)| value.is_some()) {
            return Err(format!("{name} not allowed for \"{kind}\" type mounts"));
        }
    }
    if mount.kind == MountKind::Secret {
        if mount.from.is_some() {
            return Err("secret mount should not have a from".into());
        }
        if mount.sharing.is_some() {
            return Err("secret mount should not define sharing".into());
        }
        if mount.source.is_empty() && mount.target.is_empty() && mount.id.is_empty() {
            return Err("invalid secret mount. one of source, target required".into());
        }
        if !mount.source.is_empty() && !mount.id.is_empty() {
            return Err("both source and id can't be set".into());
        }
    }
    if mount.sharing.is_some() && mount.kind != MountKind::Cache {
        return Err(format!("invalid cache sharing set for {kind} mount"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(text: &str) -> Result<Mount, String> {
        super::read(text, |value| Ok(value.replace("$X", "x")))
    }

    #[test]
    fn reads_mounts() {
        let bind = read("from=build,source=/a$X,target=/b").unwrap();
        assert_eq!((bind.kind, bind.from.as_deref()), (MountKind::Bind, Some("build")));
        assert_eq!((bind.source.as_str(), bind.target.as_str()), ("/ax", "/b"));
        assert!(bind.is_read_only);
        assert!(!read("target=/b,rw").unwrap().is_read_only);
        assert!(!read("target=/b,readonly=false").unwrap().is_read_only);

        let cache = read("type=Cache,dst=/c,id=$X,sharing=locked,uid=5,gid=6,mode=0700").unwrap();
        assert_eq!((cache.kind, cache.sharing), (MountKind::Cache, Some(Sharing::Locked)));
        assert_eq!((cache.user, cache.group, cache.mode), (Some(5), Some(6), Some(0o700)));
        assert!(!cache.is_read_only && cache.id == "x");

        assert_eq!(read("type=tmpfs,target=/t,size=1m").unwrap().size, Some(1 << 20));
        let secret = read("type=secret,id=key,env=KEY,required").unwrap();
        assert!(secret.is_required && secret.variable.as_deref() == Some("KEY"));
    }

    #[test]
    fn finds_what_a_mount_needs() {
        assert_eq!(source("type=$X,from=build,target=/"), Ok(Some("build".into())));
        assert_eq!(source("target=/"), Ok(None));
        assert_eq!(source("from="), Ok(None));
        assert!(source("from=$X").unwrap_err().contains("doesn't support variable expansion"));
        assert!(source("a\"b").unwrap_err().starts_with("failed to parse csv mounts"));
    }

    #[test]
    fn says_what_is_wrong() {
        for (text, message) in [
            ("type=cach", "unsupported mount type \"cach\" (did you mean cache?)"),
            ("typ=cache", "unexpected key 'typ' in 'typ=cache' (did you mean type?)"),
            ("target", "invalid field 'target' must be a key=value pair"),
            ("ro=maybe", "invalid value for ro: maybe"),
            ("size=1", "unexpected key 'size' for mount type 'bind'"),
            ("required", "unexpected key 'required' for mount type 'bind'"),
            ("mode=0700", "mode not allowed for \"bind\" type mounts"),
            ("type=cache,mode=x", "invalid value x for mode"),
            ("type=cache,sharing=no", "unsupported sharing value \"no\""),
            ("type=tmpfs,sharing=shared", "invalid cache sharing set for tmpfs mount"),
            ("type=secret", "invalid secret mount. one of source, target required"),
            ("type=secret,src=a,id=b", "both source and id can't be set"),
            ("type=secret,from=a,id=b", "secret mount should not have a from"),
        ] {
            assert_eq!(read(text).unwrap_err(), message, "{text}");
        }
    }
}
