//! What a container mounts: its volumes, and the files behind its secrets and configs.

use super::settings::{Fields, Mounts};
use crate::docker::{Result, failure};
use crate::project::{
    Bind, FileMount, FileObject, OnByDefault, Project, Service, ServiceVolume, VolumeOptions,
};
use std::collections::{BTreeMap, BTreeSet};
use wci_api::containers::MountPoint;
use wci_api::volumes::split_path;

/// The anonymous volumes that a container takes over from the one that it replaces.
#[derive(Clone, Debug, Default)]
pub struct Inherited {
    pub mounts: Vec<MountPoint>,
    /// Where the image wants volumes.
    pub image_volumes: BTreeSet<String>,
}

/// One entry of `Mounts` before it is clear in which way the Docker gets it.
struct Mount {
    kind: String,
    source: String,
    target: String,
    read_only: bool,
    consistency: String,
    /// The options of its kind, with the name that Docker has for them.
    options: Option<(&'static str, Fields)>,
}

/// Finds everything that a container of a service mounts, sorted by the path in the container.
pub fn mounts(project: &Project, service: &Service, inherited: &Inherited) -> Result<Mounts> {
    let mut volumes: Vec<&ServiceVolume> = service.container.volumes.iter().collect();
    let mut found: BTreeMap<String, Mount> = BTreeMap::new();
    for old in inherited.mounts.iter().filter(|old| old.kind != "tmpfs") {
        let is_same =
            |volume: &ServiceVolume| volume.target == old.destination && volume.source.is_empty();
        let is_wanted = volumes.iter().any(|volume| is_same(volume));
        if is_wanted || inherited.image_volumes.contains(&old.destination) {
            volumes.retain(|volume| !is_same(volume));
            // wci says about a path inside of a volume that it is that volume.
            let is_path = split_path(&old.source).is_some_and(|(_, path)| !path.is_empty());
            let (kind, source) = match old.kind.as_str() {
                "volume" if is_path => ("bind", &old.source),
                "volume" => ("volume", &old.name),
                kind => (kind, &old.source),
            };
            let mount = Mount {
                kind: kind.into(),
                source: source.clone(),
                target: old.destination.clone(),
                read_only: !old.rw,
                consistency: String::new(),
                options: None,
            };
            found.insert(old.destination.clone(), mount);
        }
    }
    for volume in volumes {
        found.insert(volume.target.clone(), mount(project, volume));
    }
    for (kind, uses, objects) in [
        ("secret", &service.container.secrets, &project.secrets),
        ("config", &service.container.configs, &project.configs),
    ] {
        for volume in files(kind, uses, objects)? {
            found.entry(volume.target.clone()).or_insert_with(|| mount(project, &volume));
        }
    }

    let mut mounts = Mounts::default();
    for mount in found.into_values() {
        match short_form(project, service, &mount) {
            Some(bind) => mounts.binds.push(bind),
            None => mounts.mounts.push(mount.settings()),
        }
    }
    Ok(mounts)
}

/// Where a config or a secret is in the container.
pub fn target(kind: &str, mount: &FileMount) -> String {
    let folder = if kind == "secret" { "/run/secrets/" } else { "/" };
    match mount.target.as_str() {
        "" => format!("{folder}{}", mount.source),
        target if is_absolute(target) => target.into(),
        target => format!("{folder}{target}"),
    }
}

/// On Linux or on Windows.
fn is_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    let is_drive = bytes.len() > 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\');
    path.starts_with('/') || path.starts_with("\\\\") || is_drive
}

/// Whether a config or a secret gets mounted.
fn is_file(object: &FileObject) -> bool {
    !object.external
        && [&object.driver, &object.template_driver, &object.content, &object.environment]
            .into_iter()
            .all(String::is_empty)
}

/// The configs or secrets that are files. The others are copied into the container later.
fn files(
    kind: &str,
    uses: &[FileMount],
    objects: &BTreeMap<String, FileObject>,
) -> Result<Vec<ServiceVolume>> {
    let mut volumes: Vec<ServiceVolume> = Vec::new();
    for mount in uses {
        let object = objects.get(&mount.source).cloned().unwrap_or_default();
        if object.external {
            return Err(failure(format!("unsupported external {kind} {}", object.name)));
        }
        for (value, field) in
            [(&object.driver, "driver"), (&object.template_driver, "template_driver")]
        {
            if !value.is_empty() {
                let message = format!("Docker Compose does not support {kind}s.*.{field}");
                return Err(failure(message));
            }
        }
        if !object.environment.is_empty() || !object.content.is_empty() {
            continue;
        }
        // A missing file must not become a folder. Docker Compose only thinks of this for secrets.
        let bind = Bind { create_host_path: OnByDefault(false), ..Bind::default() };
        let volume = ServiceVolume {
            kind: "bind".into(),
            source: object.file,
            target: target(kind, mount),
            read_only: true,
            bind: (kind == "secret").then_some(bind),
            ..ServiceVolume::default()
        };
        volumes.retain(|other| other.target != volume.target);
        volumes.push(volume);
    }
    Ok(volumes)
}

fn mount(project: &Project, volume: &ServiceVolume) -> Mount {
    let declared = project.volumes.get(&volume.source).filter(|_| volume.kind == "volume");
    Mount {
        kind: volume.kind.clone(),
        source: declared.map_or(&volume.source, |declared| &declared.name).clone(),
        target: volume.target.clone(),
        read_only: volume.read_only,
        consistency: volume.consistency.clone(),
        options: options(volume),
    }
}

fn options(volume: &ServiceVolume) -> Option<(&'static str, Fields)> {
    let mut options = Fields::default();
    match volume.kind.as_str() {
        "bind" => {
            let bind = volume.bind.as_ref()?;
            options.set("Propagation", &bind.propagation);
            options.set("CreateMountpoint", bind.create_host_path.0);
            match bind.recursive.as_str() {
                "disabled" => options.set("NonRecursive", true),
                "writable" => options.set("ReadOnlyNonRecursive", true),
                "readonly" => options.set("ReadOnlyForceRecursive", true),
                _ => {}
            }
            Some(("BindOptions", options))
        }
        "volume" => {
            let volume = volume.volume.as_ref()?;
            options.set("NoCopy", volume.nocopy);
            options.set("Subpath", &volume.subpath);
            options.set("Labels", &volume.labels);
            Some(("VolumeOptions", options))
        }
        "tmpfs" => {
            let tmpfs = volume.tmpfs.as_ref()?;
            options.set("SizeBytes", tmpfs.size.0);
            options.set("Mode", tmpfs.mode);
            Some(("TmpfsOptions", options))
        }
        "image" => {
            options.set("Subpath", &volume.image.as_ref()?.subpath);
            Some(("ImageOptions", options))
        }
        _ => None,
    }
}

impl Mount {
    fn settings(&self) -> Fields {
        let mut settings = Fields::default();
        settings.set("Type", &self.kind);
        settings.set("Source", &self.source);
        settings.set("Target", &self.target);
        settings.set("ReadOnly", self.read_only);
        settings.set("Consistency", &self.consistency);
        if let Some((name, options)) = &self.options {
            settings.set_some(name, Some(options));
        }
        settings
    }
}

/// The mount as `source:target:rw`, if this form can say everything. Docker only creates missing
/// folders for this one.
fn short_form(project: &Project, service: &Service, mount: &Mount) -> Option<String> {
    let volume = service.container.volumes.iter().find(|it| it.target == mount.target)?;
    match mount.kind.as_str() {
        "bind" if !needs_long_bind(volume.bind.as_ref()) => {}
        "volume" if !needs_long_volume(volume.volume.as_ref()) => {
            project.volumes.values().find(|declared| declared.name == mount.source)?;
        }
        _ => return None,
    }
    let mut options = vec![if volume.read_only { "ro" } else { "rw" }];
    if let Some(bind) = &volume.bind {
        options.extend(
            [bind.selinux.as_str(), &bind.propagation].into_iter().filter(|it| !it.is_empty()),
        );
    }
    if volume.volume.as_ref().is_some_and(|volume| volume.nocopy) {
        options.push("nocopy");
    }
    Some(format!("{}:{}:{}", mount.source, volume.target, options.join(",")))
}

fn needs_long_bind(bind: Option<&Bind>) -> bool {
    bind.is_some_and(|bind| {
        !bind.create_host_path.0 || !bind.propagation.is_empty() || !bind.recursive.is_empty()
    })
}

fn needs_long_volume(volume: Option<&VolumeOptions>) -> bool {
    volume.is_some_and(|it| !it.labels.is_empty() || !it.subpath.is_empty() || it.nocopy)
}

/// What is strange about the volumes, configs and secrets of a service.
pub fn warnings(project: &Project, name: &str, service: &Service) -> Vec<String> {
    let mut warnings = Vec::new();
    for (kind, uses, objects) in [
        ("configs", &service.container.configs, &project.configs),
        ("secrets", &service.container.secrets, &project.secrets),
    ] {
        // The others are copied into the container, so they can belong to anybody.
        for mount in uses.iter().filter(|it| objects.get(&it.source).is_none_or(is_file)) {
            let source = if mount.source.is_empty() { "(anonymous)" } else { &mount.source };
            let fields = [
                ("uid", !mount.uid.is_empty()),
                ("gid", !mount.gid.is_empty()),
                ("mode", mount.mode.is_some()),
            ];
            for (field, _) in fields.into_iter().filter(|(_, is_there)| *is_there) {
                warnings.push(format!(
                    "service {name:?}: {kind}.{source}.{field}: {field} is not supported outside \
                     Swarm mode and will be ignored"
                ));
            }
        }
    }
    for volume in &service.container.volumes {
        for (option, is_there) in [
            ("bind", volume.bind.is_some()),
            ("volume", volume.volume.is_some()),
            ("tmpfs", volume.tmpfs.is_some()),
            ("image", volume.image.is_some()),
        ] {
            if is_there && volume.kind != option {
                let kind = &volume.kind;
                warnings
                    .push(format!("mount of type `{kind}` should not define `{option}` option"));
            }
        }
    }
    warnings
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::Volume;
    use serde_json::{Value, json};
    use wci_api::volumes::path_in;

    fn service(volumes: Vec<ServiceVolume>) -> Service {
        let mut service = Service::default();
        service.container.volumes = volumes;
        service
    }

    fn volume(kind: &str, source: &str, target: &str) -> ServiceVolume {
        ServiceVolume {
            kind: kind.into(),
            source: source.into(),
            target: target.into(),
            ..ServiceVolume::default()
        }
    }

    fn project() -> Project {
        let data = Volume { name: "p_data".into(), ..Volume::default() };
        Project { volumes: BTreeMap::from([("data".into(), data)]), ..Project::default() }
    }

    #[test]
    fn prefers_the_short_form() {
        let read_only = ServiceVolume { read_only: true, ..volume("volume", "data", "/data") };
        let strict = Bind { create_host_path: OnByDefault(false), ..Bind::default() };
        let strict = ServiceVolume { bind: Some(strict), ..volume("bind", "/c", "/strict") };
        let service = service(vec![
            volume("bind", "/src", "/app"),
            read_only,
            volume("volume", "", "/anonymous"),
            strict,
        ]);
        let mounts = mounts(&project(), &service, &Inherited::default()).unwrap();
        assert_eq!(mounts.binds, ["/src:/app:rw", "p_data:/data:ro"]);
        let long: Vec<Value> = mounts.mounts.into_iter().map(Value::from).collect();
        assert_eq!(
            long,
            [
                json!({"Type": "volume", "Target": "/anonymous"}),
                json!({"Type": "bind", "Source": "/c", "Target": "/strict", "BindOptions": {}}),
            ]
        );
    }

    #[test]
    fn takes_over_anonymous_volumes() {
        let old = |name: &str, destination: &str| MountPoint {
            kind: "volume".into(),
            name: name.into(),
            destination: destination.into(),
            rw: true,
            ..MountPoint::default()
        };
        let inherited = Inherited {
            mounts: vec![old("a", "/anonymous"), old("b", "/image"), old("c", "/gone")],
            image_volumes: BTreeSet::from(["/image".into()]),
        };
        let service = service(vec![volume("volume", "", "/anonymous")]);
        let mounts = mounts(&project(), &service, &inherited).unwrap();
        let long: Vec<Value> = mounts.mounts.into_iter().map(Value::from).collect();
        let volume = |source: &str, target: &str| json!({"Type": "volume", "Source": source, "Target": target});
        assert_eq!(long, [volume("a", "/anonymous"), volume("b", "/image")]);

        // This was a folder in a volume before.
        let source = path_in("files", "src");
        let mut folder = old("files", "/anonymous");
        folder.source = source.clone();
        let inherited = Inherited { mounts: vec![folder], ..Inherited::default() };
        let mounts = super::mounts(&project(), &service, &inherited).unwrap();
        assert_eq!(mounts.binds, [format!("{source}:/anonymous:rw")]);
    }

    #[test]
    fn mounts_the_files_of_secrets_and_configs() {
        let mut project = project();
        let file = FileObject { file: "/s.txt".into(), ..FileObject::default() };
        let inline = FileObject { content: "x".into(), ..FileObject::default() };
        project.secrets = BTreeMap::from([("s".into(), file.clone())]);
        project.configs = BTreeMap::from([("c".into(), file), ("inline".into(), inline)]);
        let mut service = service(Vec::new());
        let uses = |source: &str, target: &str| FileMount {
            source: source.into(),
            target: target.into(),
            ..FileMount::default()
        };
        service.container.secrets = vec![uses("s", ""), uses("s", "other")];
        service.container.configs = vec![uses("c", "/etc/c"), uses("inline", "")];
        let mounts = mounts(&project, &service, &Inherited::default()).unwrap();
        assert!(mounts.binds.is_empty());
        let targets: Vec<_> =
            mounts.mounts.iter().map(|mount| mount.get("Target").unwrap().clone()).collect();
        assert_eq!(targets, ["/etc/c", "/run/secrets/other", "/run/secrets/s"]);
    }
}
