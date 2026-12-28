//! Says what the files of a project start, and what they need that is not there, before anything runs.
//! A stranger can have written them.

use super::compose::{self, App, Mistake, inside};
use futures::future::{FutureExt, LocalBoxFuture, ready};
use std::collections::BTreeMap;
use std::io::{self, ErrorKind};
use wci_api::environments::{Absent, AbsentKind, Look, LookPort, LookRow};
use wci_api::files::{FileEntry, FileType};
use wci_compose::files::{Files, Kind, name_of};
use wci_compose::project::{Service, ServiceVolume};

/// Where such files seem to be. Compose names a project like its folder.
pub const NOWHERE: &str = "/unnamed-files";

/// Files that are not in the engine, by their paths. Of some, only the place is known.
pub struct Given(BTreeMap<String, Option<String>>);

impl Given {
    /// `files` have their paths from the folder of the project, which is `NOWHERE` here.
    pub fn new(files: BTreeMap<String, Option<String>>) -> Given {
        let files = files.into_iter();
        Given(
            files
                .map(|(path, text)| (format!("{NOWHERE}/{}", path.trim_matches('/')), text))
                .collect(),
        )
    }

    fn is_folder(&self, path: &str) -> bool {
        let start = format!("{}/", path.trim_end_matches('/'));
        self.0.keys().any(|other| other.starts_with(&start))
    }
}

impl Files for Given {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
        let text = match self.0.get(path) {
            Some(Some(text)) => Ok(text.clone().into_bytes()),
            Some(None) => Err(io::Error::other("nobody has read this file")),
            None => Err(ErrorKind::NotFound.into()),
        };
        ready(text).boxed_local()
    }

    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
        let kind = match self.is_folder(path) {
            true => Some(Kind::Folder),
            false => self.0.contains_key(path).then_some(Kind::File),
        };
        ready(kind).boxed_local()
    }

    fn entries<'a>(&'a self, folder: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<FileEntry>>> {
        let start = format!("{}/", folder.trim_end_matches('/'));
        let mut found = BTreeMap::new();
        for (path, text) in &self.0 {
            let Some(rest) = path.strip_prefix(&start) else { continue };
            let (name, kind) = match rest.split_once('/') {
                Some((name, _)) => (name, FileType::Directory),
                None => (rest, FileType::File),
            };
            let entry = FileEntry {
                name: name.into(),
                kind,
                size: text.as_ref().map_or(0, |text| text.len() as u64),
                mode: 0o644,
                user: 0,
                group: 0,
                modified: 0,
                ino: None,
                target: None,
                target_type: None,
            };
            found.insert(name, entry);
        }
        ready(Ok(found.into_values().collect())).boxed_local()
    }
}

/// How often somebody has to say more before the files can be read. Each variable without which they
/// cannot is one time.
const MOST: usize = 50;

/// What the project in a folder starts.
pub async fn look(files: &dyn Files, folder: &str) -> Look {
    let mut required = BTreeMap::new();
    let read = loop {
        match App::read_with(files, folder, &required).await {
            Err(Mistake { needs: Some(variable), .. }) if required.len() < MOST => {
                // Somebody can still say it. Until then, any value shows what else there is.
                required.insert(variable, "1".to_string());
            }
            read => break read,
        }
    };
    let app = match read {
        Ok(app) => app,
        Err(Mistake { text, range, .. }) => {
            return Look { mistake: Some(text), range, ..Look::default() };
        }
    };
    let mut absent: BTreeMap<(AbsentKind, String), Absent> = BTreeMap::new();
    let mut miss = |kind, name: &str, example: Option<&String>, users: Vec<String>, is_required| {
        let known = absent.entry((kind, name.to_string())).or_insert_with(|| Absent {
            kind,
            name: name.into(),
            example: example.cloned(),
            is_required: false,
            containers: Vec::new(),
        });
        known.is_required |= is_required;
        for user in users {
            if !known.containers.contains(&user) {
                known.containers.push(user);
            }
        }
    };
    let mut rows = Vec::new();
    let all = app.project.services.iter().chain(&app.project.disabled_services);
    let written: BTreeMap<&String, &Service> = all.collect();
    for service in &app.services {
        let Some(own) = written.get(&service.name) else { continue };
        let user = || vec![service.name.clone()];
        let build = own.workload.build.as_ref();
        if let Some(build) = build
            && let Some(context) = inside(folder, &build.context)
        {
            // The folder of the project is always there, so its Dockerfile has to say it.
            let dockerfile = service.build.as_ref().and_then(|build| build.dockerfile.as_ref());
            let is_there = match (&*context, dockerfile) {
                ("", Some(file)) => is_there(files, folder, file).await,
                ("", None) => true,
                (context, _) => is_there(files, folder, context).await,
            };
            if !is_there {
                let name = if context.is_empty() { "." } else { &context };
                miss(AbsentKind::Folder, name, None, user(), true);
            }
        }
        if let Some(missing) = &service.missing {
            miss(AbsentKind::Variables, &missing.file, missing.example.as_ref(), user(), true);
        }
        let mut binds = Vec::new();
        for mount in own.container.volumes.iter().filter(|mount| mount.kind == "bind") {
            match inside(folder, &mount.source).filter(|path| !path.is_empty()) {
                Some(path) if !is_there(files, folder, &path).await => {
                    let kind = kind_of(&path);
                    // Compose makes an empty folder, and that is often right, as for `./data`.
                    let is_made = kind == AbsentKind::Folder
                        && mount.bind.as_ref().is_none_or(|bind| bind.create_host_path.0);
                    miss(kind, &path, None, user(), !is_made);
                }
                Some(_) => {}
                None if mount.source.trim_end_matches('/') == folder.trim_end_matches('/') => {}
                None => binds.push(mount.source.clone()),
            }
        }
        rows.push(LookRow {
            name: service.name.clone(),
            image: service.image.clone(),
            build: build.map(|build| match inside(folder, &build.context) {
                Some(path) if path.is_empty() => ".".into(),
                Some(path) => path,
                None => build.context.clone(),
            }),
            starts: service.starts,
            waits_for: service.waits_for.clone(),
            ports: ports_of(own),
            volumes: volumes_of(own),
            outside: binds,
        });
    }
    for object in app.project.configs.values().chain(app.project.secrets.values()) {
        let Some(path) = inside(folder, &object.file).filter(|path| !path.is_empty()) else {
            continue;
        };
        if !is_there(files, folder, &path).await {
            miss(AbsentKind::File, &path, None, Vec::new(), true);
        }
    }
    let mut variables = app.unset.clone();
    let needed: Vec<String> = required.into_keys().collect();
    variables.extend(needed.iter().map(|name| (name.clone(), Default::default())));
    for (name, users) in variables {
        let is_required = needed.contains(&name);
        miss(AbsentKind::Variable, &name, None, users.into_iter().collect(), is_required);
    }
    Look {
        name: Some(app.project.name.clone()).filter(|name| **name != NOWHERE[1..]),
        file: app.file.clone(),
        needs: super::asks_for(&app, true),
        has_work: app.cauldron.as_ref().is_some_and(|own| own.dev.is_some()),
        containers: rows,
        absent: absent.into_values().collect(),
        ..Look::default()
    }
}

async fn is_there(files: &dyn Files, folder: &str, path: &str) -> bool {
    files.kind(&compose::at(folder, path)).await.is_some()
}

/// A guess for something that is not there: `nginx.conf` is a file, and `data` a folder.
fn kind_of(path: &str) -> AbsentKind {
    let has_end = name_of(path).trim_start_matches('.').contains('.');
    if has_end { AbsentKind::File } else { AbsentKind::Folder }
}

fn ports_of(service: &Service) -> Vec<LookPort> {
    let ports = service.workload.ports.iter();
    ports
        .map(|port| LookPort {
            inside: port.target,
            outside: Some(port.published.clone()).filter(|published| !published.is_empty()),
            host_ip: Some(port.host_ip.clone()).filter(|ip| !ip.is_empty()),
            protocol: port.protocol.clone(),
        })
        .collect()
}

/// The names in the file. The volumes have that of the project in front of it.
fn volumes_of(service: &Service) -> Vec<String> {
    let has_name = |mount: &&ServiceVolume| mount.kind == "volume" && !mount.source.is_empty();
    service.container.volumes.iter().filter(has_name).map(|mount| mount.source.clone()).collect()
}
