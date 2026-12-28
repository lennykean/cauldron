//! Turns the different ways to mount something into one list.

use crate::api::{ApiError, Result};
use crate::host::Mount;
use crate::names::is_name;
use crate::own;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use wci_api::Labels;
use wci_api::containers::{Config, HostConfig, MountOptions};
use wci_api::volumes;

/// Where Docker has its socket. A container that mounts it gets wci's own one, and with it control
/// over every container, or over those of its project.
const SOCKET: &str = "/var/run/docker.sock";

/// A mount as `inspect` shows it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct MountPoint {
    pub mount: Mount,
    /// The options in Docker's words, for example `ro`. Only for `inspect`.
    pub mode: String,
    /// The client gave the volume no name. Its name is empty until the container is created.
    pub anonymous: bool,
    /// The client gave a path, and not the name of a volume.
    #[serde(default)]
    pub is_path: bool,
    /// For a path where nothing is.
    #[serde(default)]
    pub if_missing: IfMissing,
    /// For the volume, if it does not exist yet.
    #[serde(skip)]
    pub labels: Labels,
}

/// What to do if a path does not exist.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum IfMissing {
    #[default]
    Refuse,
    /// Docker does this for `-v`.
    CreateFolder,
    /// For a file that a program in the container is going to create. Docker has nothing like it.
    ExpectFile,
}

impl MountPoint {
    fn volume(name: &str, target: String) -> Self {
        let anonymous = name.is_empty();
        let mount = Mount::Volume {
            name: name.into(),
            target,
            read_only: false,
            subpath: None,
            copy: true,
            file: false,
            fake_owner: false,
        };
        MountPoint { anonymous, ..MountPoint::new(mount, "z") }
    }

    fn new(mount: Mount, mode: &str) -> Self {
        MountPoint {
            mount,
            mode: mode.into(),
            anonymous: false,
            is_path: false,
            if_missing: IfMissing::Refuse,
            labels: Labels::new(),
        }
    }

    pub fn given(mount: Mount) -> Self {
        let mode = if matches!(mount, Mount::Volume { read_only: true, .. }) { "ro" } else { "" };
        MountPoint::new(mount, mode)
    }

    fn api(target: String) -> Self {
        MountPoint::new(Mount::Api { target, open: false }, "")
    }

    /// Something of the host, or in a volume by the path where Docker keeps it. Unlike a volume as a
    /// whole, the image never fills it.
    fn path((name, path): (String, String), target: String) -> Self {
        let mount = Mount::Volume {
            fake_owner: name == own::FILES,
            name,
            target,
            read_only: false,
            subpath: Some(path).filter(|path| !path.is_empty()),
            copy: false,
            file: false,
        };
        let if_missing = IfMissing::CreateFolder;
        MountPoint { is_path: true, if_missing, ..MountPoint::new(mount, "") }
    }

    /// Where the files are, as Docker says it. A client can mount them by this path.
    pub fn source(&self) -> String {
        match &self.mount {
            Mount::Volume { name, subpath, .. } if name == own::FILES => {
                format!("/{}", subpath.as_deref().unwrap_or_default())
            }
            Mount::Volume { name, subpath, .. } => {
                let path = subpath.as_deref().filter(|_| self.is_path);
                volumes::path_in(name, path.unwrap_or_default())
            }
            Mount::Image { image, .. } => image.clone(),
            Mount::Tmpfs { .. } => String::new(),
            Mount::Api { .. } => SOCKET.into(),
            Mount::SshAgent { .. } => String::new(),
        }
    }

    /// In the words of Docker.
    pub fn missing_source(&self) -> ApiError {
        ApiError::invalid(format!(
            "invalid mount config for type \"bind\": bind source path does not exist: {}",
            self.source()
        ))
    }

    /// The same for a container that asks for it with `VolumesFrom`.
    pub fn for_another(&self, only_to_read: bool) -> Self {
        let mut point = self.clone();
        match &mut point.mount {
            Mount::Volume { read_only, copy, .. } => {
                *read_only |= only_to_read;
                *copy = false;
            }
            Mount::Tmpfs { read_only, .. } => *read_only |= only_to_read,
            Mount::Image { .. } | Mount::Api { .. } | Mount::SshAgent { .. } => {}
        }
        point
    }

    /// The name of the volume, if it is one that clients know.
    pub fn volume_name(&self) -> Option<&str> {
        match &self.mount {
            Mount::Volume { name, .. } if name != own::FILES => Some(name),
            _ => None,
        }
    }
}

/// Reads an entry of `VolumesFrom`, for example `web:ro`. Returns the container, and whether its
/// volumes are only to be read.
pub(crate) fn parse_source(entry: &str) -> Result<(&str, bool)> {
    match entry.split_once(':').unwrap_or((entry, "")) {
        (name, "" | "rw" | "z" | "Z") => Ok((name, false)),
        (name, "ro") => Ok((name, true)),
        (_, mode) => Err(ApiError::invalid(format!("invalid mode for volumes-from: {mode}"))),
    }
}

/// Collects all mounts that `inspect` lists, sorted by their place. The ones in `HostConfig.Tmpfs`
/// are not among them, as in Docker. See [`tmpfs`]. `from_others` are those of the containers in
/// `HostConfig.VolumesFrom`.
pub(crate) fn parse(
    config: &Config,
    host: &HostConfig,
    from_others: Vec<MountPoint>,
) -> Result<Vec<MountPoint>> {
    let mut mounts = Vec::new();
    for (at, bind) in host.binds.iter().flatten().enumerate() {
        mounts.push(parse_bind(bind, &format!("HostConfig.Binds[{at}]"))?);
    }
    for (at, options) in host.mounts.iter().enumerate() {
        mounts.push(parse_mount(options, &format!("HostConfig.Mounts[{at}]"))?);
    }

    let mut used = BTreeSet::new();
    for target in mounts.iter().map(|point| point.mount.target().to_owned()) {
        check_target(&target)?;
        if !used.insert(target.clone()) {
            return Err(ApiError::invalid(format!("Duplicate mount point: {target}")));
        }
    }
    for mount in tmpfs(host, &mut Vec::new())? {
        let target = mount.target();
        if !used.insert(target.into()) {
            return Err(ApiError::invalid(format!("Duplicate mount point: {target}")));
        }
    }
    // Of two containers with something at the same place, the last one counts.
    for point in from_others.into_iter().rev() {
        if used.insert(point.mount.target().into()) {
            mounts.push(point);
        }
    }
    // The image or the client only says that there should be a volume. Anything else that is
    // mounted there wins.
    for target in &config.volumes {
        let target = clean(target)?;
        check_target(&target)?;
        if used.insert(target.clone()) {
            mounts.push(MountPoint { mode: String::new(), ..MountPoint::volume("", target) });
        }
    }
    mounts.sort_by(|a, b| a.mount.target().cmp(b.mount.target()));
    Ok(mounts)
}

fn check_target(target: &str) -> Result<()> {
    if target == "/" {
        return Err(ApiError::invalid("invalid specification: destination can't be '/'"));
    }
    Ok(())
}

/// Reads `volume:/path`, `volume:/path:ro` or only `/path`.
fn parse_bind(bind: &str, option: &str) -> Result<MountPoint> {
    let invalid = || ApiError::invalid(format!("invalid volume specification: '{bind}'"));
    let (name, target, mode) = match bind.split(':').collect::<Vec<_>>()[..] {
        [target] => ("", target, ""),
        [name, target] if !name.is_empty() => (name, target, ""),
        [name, target, mode] if !name.is_empty() => (name, target, mode),
        _ => return Err(invalid()),
    };
    if is_socket(name) {
        return Ok(MountPoint::api(clean(target)?));
    }
    let is_path = name.starts_with('/');
    let mut point = match name {
        path if is_path => MountPoint::path(source_of(path, option)?, clean(target)?),
        name if name.is_empty() || is_name(name) => MountPoint::volume(name, clean(target)?),
        name => return Err(not_a_name(name)),
    };
    let Mount::Volume { read_only, copy, file, .. } = &mut point.mount else { unreachable!() };
    for word in mode.split(',').filter(|word| !word.is_empty()) {
        match word {
            "ro" => *read_only = true,
            "nocopy" => *copy = false,
            "file" if is_path => {
                *file = true;
                point.if_missing = IfMissing::ExpectFile;
            }
            // These are for SELinux, and for folders that Docker Desktop shares with the PC. They
            // mean nothing for a volume, in Docker either. The last one is what a path has anyway.
            "rw" | "z" | "Z" | "consistent" | "cached" | "delegated" | "rprivate" => {}
            _ => return Err(ApiError::invalid(format!("invalid mode: {mode}"))),
        }
    }
    if !mode.is_empty() {
        point.mode = mode.into();
    }
    Ok(point)
}

/// The volume that a path of the host leads into, and the file or folder in it. Everything that is
/// not where Docker keeps volumes is in wci's own files.
fn source_of(path: &str, option: &str) -> Result<(String, String)> {
    let path = clean(path)?;
    if let Some((name, inside)) = volumes::split_path(&path).filter(|(name, _)| is_name(name)) {
        return Ok((name.into(), inside.into()));
    }
    // An empty folder in their place would help nobody.
    let folder = path.split('/').nth(1).unwrap_or_default();
    if ["dev", "proc", "sys"].contains(&folder) {
        return Err(ApiError::invalid(format!(
            "{option} is not supported: containers cannot have {path} of the host"
        )));
    }
    Ok((own::FILES.into(), path[1..].into()))
}

/// `/run` and `/var/run` are the same folder.
fn is_socket(path: &str) -> bool {
    path == SOCKET || Some(path) == SOCKET.strip_prefix("/var")
}

/// In the words of Docker.
fn not_a_name(name: &str) -> ApiError {
    ApiError::invalid(format!(
        "create {name}: \"{name}\" includes invalid characters for a local volume name, only \"[a-zA-Z0-9][a-zA-Z0-9_.-]\" are allowed. If you intended to pass a host directory, use absolute path"
    ))
}

fn parse_mount(options: &MountOptions, option: &str) -> Result<MountPoint> {
    let invalid = |why: String| ApiError::invalid(format!("{option} is not valid: {why}"));
    let target = clean(&options.target)?;
    if options.kind != "bind" && options.bind_options.is_some() {
        return Err(invalid(format!("{} has no BindOptions", options.kind)));
    }
    match options.kind.as_str() {
        "volume" => {
            if options.tmpfs_options.is_some() {
                return Err(invalid("a volume has no TmpfsOptions".into()));
            }
            if !options.source.is_empty() && !is_name(&options.source) {
                return Err(not_a_name(&options.source));
            }
            let mut point = MountPoint::volume(&options.source, target);
            let Mount::Volume { read_only, copy, subpath, .. } = &mut point.mount else {
                unreachable!()
            };
            *read_only = options.read_only;
            if let Some(volume) = &options.volume_options {
                *copy = !volume.no_copy;
                if !volume.subpath.is_empty() {
                    if leaves_its_folder(&volume.subpath) {
                        return Err(invalid("Subpath must be a folder inside the volume".into()));
                    }
                    *subpath = Some(volume.subpath.clone());
                }
                point.labels = volume.labels.clone();
            }
            Ok(point)
        }
        "tmpfs" => {
            if options.volume_options.is_some() || !options.source.is_empty() {
                return Err(invalid("tmpfs has no Source and no VolumeOptions".into()));
            }
            let tmpfs = options.tmpfs_options.clone().unwrap_or_default();
            let size = u64::try_from(tmpfs.size_bytes)
                .map_err(|_| invalid("SizeBytes must not be negative".into()))?;
            let mount = Mount::Tmpfs {
                target,
                read_only: options.read_only,
                size: Some(size).filter(|size| *size > 0),
                mode: tmpfs.mode,
                uid: None,
                gid: None,
            };
            Ok(MountPoint::new(mount, ""))
        }
        "bind" if is_socket(&options.source) => Ok(MountPoint::api(target)),
        "bind" => {
            let mut point = MountPoint::path(source_of(&options.source, option)?, target);
            let Mount::Volume { read_only, .. } = &mut point.mount else { unreachable!() };
            *read_only = options.read_only;
            if !options.bind_options.as_ref().is_some_and(|bind| bind.create_mountpoint) {
                point.if_missing = IfMissing::Refuse;
            }
            Ok(point)
        }
        "image" => {
            if options.source.is_empty() {
                return Err(invalid("an image needs a Source".into()));
            }
            let subpath = options.image_options.clone().unwrap_or_default().subpath;
            if leaves_its_folder(&subpath) {
                return Err(invalid("Subpath must be a folder inside the image".into()));
            }
            // Whoever creates the container puts the ID in the place of the name.
            let image = options.source.clone();
            let subpath = Some(subpath).filter(|path| !path.is_empty());
            Ok(MountPoint::new(Mount::Image { image, target, subpath }, ""))
        }
        kind @ ("npipe" | "cluster") => Err(ApiError::invalid(format!(
            "{option}.Type is not supported: only volume, bind, tmpfs and image are, not {kind}"
        ))),
        kind => Err(invalid(format!("Type must be volume, bind or tmpfs, not \"{kind}\""))),
    }
}

fn leaves_its_folder(subpath: &str) -> bool {
    subpath.starts_with('/') || subpath.split('/').any(|part| part == "..")
}

/// The mounts in `HostConfig.Tmpfs`, for example `{"/run": "size=64m,mode=1777"}`.
pub(crate) fn tmpfs(host: &HostConfig, warnings: &mut Vec<String>) -> Result<Vec<Mount>> {
    let mut mounts = Vec::new();
    for (path, text) in &host.tmpfs {
        let option = format!("HostConfig.Tmpfs[\"{path}\"]");
        let (mut size, mut mode, mut uid, mut gid) = (None, None, None, None);
        let mut read_only = false;
        let mut without_effect = Vec::new();
        for word in text.split(',').filter(|word| !word.is_empty()) {
            let refused = || ApiError::invalid(format!("{option} is not supported: {word}"));
            let number = |text: &str| text.parse::<u32>().map_err(|_| refused());
            match word.split_once('=') {
                Some(("size", value)) => size = Some(parse_size(value).ok_or_else(refused)?),
                Some(("mode", value)) => {
                    mode = Some(u32::from_str_radix(value, 8).map_err(|_| refused())?);
                }
                Some(("uid", value)) => uid = Some(number(value)?),
                Some(("gid", value)) => gid = Some(number(value)?),
                Some(_) => return Err(refused()),
                None => match word {
                    "ro" => read_only = true,
                    "rw" | "exec" | "suid" | "dev" => {}
                    "noexec" | "nosuid" | "nodev" => without_effect.push(word),
                    // About when exactly a file's times change.
                    "relatime" | "norelatime" | "noatime" | "atime" | "strictatime"
                    | "nostrictatime" | "diratime" | "nodiratime" => {}
                    _ => return Err(refused()),
                },
            }
        }
        if !without_effect.is_empty() {
            let words = without_effect.join(", ");
            warnings.push(format!("{option}: {words} has no effect in wci"));
        }
        let target = clean(path)?;
        check_target(&target)?;
        mounts.push(Mount::Tmpfs { target, read_only, size, mode, uid, gid });
    }
    Ok(mounts)
}

/// Reads `64m`, `1g` or a number of bytes.
fn parse_size(text: &str) -> Option<u64> {
    let (digits, factor) = match text.to_ascii_lowercase().chars().last()? {
        'k' => (&text[..text.len() - 1], 1 << 10),
        'm' => (&text[..text.len() - 1], 1 << 20),
        'g' => (&text[..text.len() - 1], 1 << 30),
        _ => (text, 1),
    };
    digits.parse::<u64>().ok()?.checked_mul(factor)
}

/// Removes extra slashes and resolves `..`, so that the same place always looks the same.
fn clean(path: &str) -> Result<String> {
    if !path.starts_with('/') {
        return Err(ApiError::invalid(format!(
            "invalid mount path: '{path}' mount path must be absolute"
        )));
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    Ok(format!("/{}", parts.join("/")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config;

    fn mounts(body: &str) -> Result<Vec<MountPoint>> {
        let options = config::parse(body)?.0;
        parse(&options.config, &options.host_config, Vec::new())
    }

    fn describe(point: &MountPoint) -> String {
        match &point.mount {
            Mount::Volume { name, target, read_only, subpath, copy, .. } => {
                let name = if point.anonymous { "(new)" } else { name };
                let subpath = subpath.as_ref().map_or(String::new(), |path| format!("/{path}"));
                let only = if *read_only { " read-only" } else { "" };
                let copy = if *copy { "" } else { " without copy" };
                let missing = match point.if_missing {
                    IfMissing::Refuse => "",
                    IfMissing::CreateFolder => ", a folder if missing",
                    IfMissing::ExpectFile => ", a file if missing",
                };
                format!("{target} = {name}{subpath}{only}{copy}{missing}")
            }
            Mount::Tmpfs { target, size, .. } => format!("{target} = tmpfs {size:?}"),
            Mount::Image { image, target, .. } => format!("{target} = {image}"),
            Mount::Api { target, .. } => format!("{target} = api"),
            Mount::SshAgent { target } => format!("{target} = agent"),
        }
    }

    #[test]
    fn brings_all_kinds_together() {
        let mounts = mounts(
            r#"{"Volumes": {"/data/": {}, "/cache": {}},
                "HostConfig": {
                    "Binds": ["db:/data", "conf:/etc/app:ro,nocopy", "/anon",
                        "/var/lib/docker/volumes/src/_data/a/../b:/part", "/root/.aws/:/aws:ro",
                        "/root/.npmrc:/npm:file"],
                    "Mounts": [
                        {"Type": "volume", "Source": "src", "Target": "/a/../app//",
                         "VolumeOptions": {"Subpath": "web/src"}},
                        {"Type": "tmpfs", "Target": "/tmp", "TmpfsOptions": {"SizeBytes": 5}},
                        {"Type": "bind", "Source": "/var/lib/docker/volumes/src/_data/",
                         "Target": "/whole", "ReadOnly": true},
                        {"Type": "bind", "Source": "/", "Target": "/host"}
                    ]
                }}"#,
        )
        .unwrap();
        assert_eq!(
            mounts.iter().map(describe).collect::<Vec<_>>(),
            [
                "/anon = (new)",
                "/app = src/web/src",
                "/aws = .host/root/.aws read-only without copy, a folder if missing",
                "/cache = (new)",
                "/data = db",
                "/etc/app = conf read-only without copy",
                "/host = .host without copy",
                "/npm = .host/root/.npmrc without copy, a file if missing",
                "/part = src/b without copy, a folder if missing",
                "/tmp = tmpfs Some(5)",
                "/whole = src read-only without copy",
            ]
        );
    }

    #[test]
    fn refuses_mistakes() {
        for (host, expected) in [
            (r#""Binds": ["/proc/1:/x"]"#, "HostConfig.Binds[0] is not supported"),
            (r#""Binds": ["/a/../sys:/x"]"#, "HostConfig.Binds[0] is not supported"),
            (r#""Binds": ["./src:/x"]"#, r#"create ./src: "./src" includes invalid characters"#),
            (r#""Binds": ["C:\\x:/x"]"#, r#"create C: "C" includes invalid characters"#),
            (r#""Binds": ["a1:/x:file"]"#, "invalid mode: file"),
            (r#""Binds": ["a1:/x:rshared"]"#, "invalid mode: rshared"),
            (r#""Binds": ["a1:x"]"#, "invalid mount path: 'x'"),
            (r#""Binds": ["a1:/"]"#, "invalid specification"),
            (r#""Binds": ["a1:/x", "b1:/x/"]"#, "Duplicate mount point: /x"),
            (r#""Binds": ["a1:/x"], "Tmpfs": {"/x": ""}"#, "Duplicate mount point: /x"),
            (
                r#""Mounts": [{"Type": "bind", "Source": "a", "Target": "/x"}]"#,
                "invalid mount path: 'a' mount path must be absolute",
            ),
            (r#""Mounts": [{"Target": "/x"}]"#, "HostConfig.Mounts[0] is not valid"),
            (
                r#""Mounts": [{"Type": "volume", "Source": "/a", "Target": "/x"}]"#,
                r#"create /a: "/a" includes invalid characters"#,
            ),
            (
                r#""Mounts": [{"Type": "volume", "Source": "a1", "Target": "/x",
                    "VolumeOptions": {"Subpath": "../b"}}]"#,
                "HostConfig.Mounts[0] is not valid: Subpath",
            ),
            (r#""Tmpfs": {"/x": "size=50%"}"#, r#"HostConfig.Tmpfs["/x"] is not supported: size"#),
            (r#""Tmpfs": {"/x": "huge=always"}"#, r#"HostConfig.Tmpfs["/x"] is not supported"#),
        ] {
            let error = mounts(&format!(r#"{{"HostConfig": {{{host}}}}}"#)).unwrap_err();
            assert!(error.message.starts_with(expected), "{host}: {}", error.message);
        }
    }

    #[test]
    fn reads_tmpfs_options() {
        let body = r#"{"HostConfig": {"Tmpfs": {"/run": "size=64m,mode=1777,uid=5,noexec"}}}"#;
        let mut warnings = Vec::new();
        let mounts = tmpfs(&config::parse(body).unwrap().0.host_config, &mut warnings).unwrap();
        let (target, read_only, gid) = ("/run".into(), false, None);
        let (size, mode, uid) = (Some(64 << 20), Some(0o1777), Some(5));
        assert_eq!(mounts, [Mount::Tmpfs { target, read_only, size, mode, uid, gid }]);
        assert_eq!(warnings, [r#"HostConfig.Tmpfs["/run"]: noexec has no effect in wci"#]);
    }
}
