//! Where the files of projects are in wci. A request sees them as a container does, or as they are in
//! a volume. The engine gets the same paths in both cases: those where Docker keeps volumes. So a
//! project does not change when the editor starts it and not the terminal.

use super::{Origin, Place, Places};
use crate::docker::{Client, Owner, Result, is_conflict, is_missing};
use crate::files::{Files, Kind, clean, folder_of, join, name_of};
use crate::load::{NAMES, cauldron, normalized};
use crate::path::Path;
use crate::problem::Problem;
use crate::project::{Container, Project};
use crate::run::labels::{FOLDER, PROJECT};
use futures::future::{FutureExt, LocalBoxFuture};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::rc::Rc;
use wci_api::containers::ContainerDetails;
use wci_api::environments;
use wci_api::files::{FileEntry, FileType};
use wci_api::logins::HOME;
use wci_api::projects::Reference;
use wci_api::volumes::{VolumeDetails, path_in, split_path};
use wci_core::ApiError;

/// A chain of more links than this never ends.
const LONGEST_CHAIN: usize = 40;

/// Containers mount this to use the Docker. wci has its own one there.
const SOCKETS: [&str; 2] = ["/var/run/docker.sock", "/run/docker.sock"];

/// Containers mount these to have the time zone of the PC.
const TIME_ZONE: [&str; 2] = ["/etc/localtime", "/etc/timezone"];

/// Compose files that mount something from here mean the PC, and not a folder of the project.
const SYSTEM: [&str; 13] = [
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/lib",
    "/proc",
    "/run",
    "/sbin",
    "/sys",
    "/usr",
    "/var/lib/docker",
    "/var/log",
    "/var/run",
];

/// The files in the volumes of wci.
pub struct Volumes;

impl Places for Volumes {
    fn place(
        &self,
        docker: &Client,
        reference: &Reference,
    ) -> LocalBoxFuture<'static, Result<Rc<dyn Place>>> {
        let docker = docker.clone();
        let (container, volume) = (reference.container.clone(), reference.volume.clone());
        async move {
            let view = match (container, volume) {
                (Some(container), None) => View::of_container(docker, &container).await?,
                (None, Some(volume)) => View::of_volume(docker, &volume).await?,
                _ => {
                    return Err(ApiError::invalid(
                        "The files of a project are either in a container or in a volume",
                    ));
                }
            };
            Ok(Rc::new(view) as Rc<dyn Place>)
        }
        .boxed_local()
    }

    /// Nothing if the files are not all in the same volume.
    fn describe(&self, origin: &Origin) -> Option<Reference> {
        let (volume, folder) = split_path(&origin.folder)?;
        let inside = |paths: &[String]| -> Option<Vec<String>> {
            let paths = paths.iter().map(|path| {
                let (_, path) = split_path(path).filter(|(name, _)| *name == volume)?;
                Some(format!("/{path}"))
            });
            paths.collect()
        };
        let files = inside(&origin.files)?;
        let folder = format!("/{folder}");
        let is_usual = files.first().is_some_and(|file| folder_of(file) == folder);
        Some(Reference {
            volume: Some(volume.into()),
            directory: (!is_usual).then(|| folder.clone()),
            folder,
            files,
            env_files: inside(&origin.env_files)?,
            ..Reference::default()
        })
    }
}

/// How one request sees files.
struct View {
    docker: Client,
    owner: Owner,
    mounts: Vec<Mount>,
    /// The environment that they belong to.
    home: Option<Environment>,
    /// The folders that this request has already asked for. Many of its files are next to each other.
    folders: RefCell<BTreeMap<String, Option<Rc<Folder>>>>,
}

/// An environment, and where its folder is for this view.
struct Environment {
    name: String,
    folder: String,
}

/// What is in a folder, by name.
type Folder = BTreeMap<String, FileEntry>;

/// Where the files in a folder come from.
struct Mount {
    target: String,
    /// Nothing if they are only in memory, for example.
    source: Option<Home>,
}

enum Home {
    /// A volume, and the path in it.
    Volume(String, String),
    /// Files of the person, such as `/root/.aws`.
    Person(String),
}

/// What a container gets for a path in a Compose file.
enum Source {
    Path(String),
    /// Nothing, because its own is just as good.
    Own,
    Nowhere,
}

impl View {
    async fn of_volume(docker: Client, volume: &str) -> Result<View> {
        let VolumeDetails { name, labels, .. } = docker.volume(volume).await?;
        let source = Some(Home::Volume(name.clone(), "".into()));
        let mounts = vec![Mount { target: "/".into(), source }];
        let mut labels = labels.unwrap_or_default();
        let home = labels.remove(environments::LABEL).map(|name| {
            // It can be one folder of a repository.
            let source = labels.get(environments::SOURCE);
            let source =
                source.and_then(|text| serde_json::from_str::<environments::Source>(text).ok());
            let path = source.and_then(|source| source.path).unwrap_or_default();
            Environment { name, folder: format!("/{path}") }
        });
        Ok(View { docker, owner: ("volume", name), mounts, home, folders: RefCell::default() })
    }

    async fn of_container(docker: Client, container: &str) -> Result<View> {
        let details = docker.container(container).await?;
        let mounts = mounts(&details);
        let labels = &details.config.labels;
        // Somebody can have written the label into a Compose file. Then that decides about the names.
        let label = |name: &str| labels.get(name).filter(|_| !labels.contains_key(PROJECT));
        let home = label(environments::LABEL).zip(label(environments::FOLDER));
        let home =
            home.map(|(name, folder)| Environment { name: name.clone(), folder: folder.clone() });
        let owner = ("container", details.id);
        Ok(View { docker, owner, mounts, home, folders: RefCell::default() })
    }

    async fn folder(&self, path: &str) -> Option<Rc<Folder>> {
        if let Some(known) = self.folders.borrow().get(path) {
            return known.clone();
        }
        let folder = match self.docker.folder(&self.owner, path).await {
            Ok(entries) => {
                let entries = entries.into_iter().map(|entry| (entry.name.clone(), entry));
                Some(Rc::new(entries.collect()))
            }
            // Something else than a folder can be there, too.
            Err(error) if is_missing(&error) || is_conflict(&error) => None,
            Err(_) => return None,
        };
        self.folders.borrow_mut().insert(path.into(), folder.clone());
        folder
    }

    /// What is at a path. If that is a link, this is the link.
    async fn entry(&self, path: &str) -> Option<FileEntry> {
        self.folder(&folder_of(path)).await?.get(name_of(path)).cloned()
    }

    async fn kind(&self, path: &str) -> Option<Kind> {
        let path = clean(path);
        if path == "/" {
            return Some(Kind::Folder);
        }
        let entry = self.entry(&path).await?;
        Some(match entry.target_type.unwrap_or(Some(entry.kind))? {
            FileType::Directory => Kind::Folder,
            FileType::File => Kind::File,
            _ => Kind::Other,
        })
    }

    /// Where a path is. It can also be one of a project that is about to run. See `settle`.
    fn locate(&self, path: &str) -> (Owner, String) {
        match split_path(path) {
            Some((volume, path)) => (("volume", volume.into()), format!("/{path}")),
            None => (self.owner.clone(), path.into()),
        }
    }

    async fn read(&self, path: &str) -> io::Result<Vec<u8>> {
        let (owner, path) = self.locate(path);
        self.docker.file(&owner, &path).await.map_err(|error| match is_missing(&error) {
            true => io::ErrorKind::NotFound.into(),
            false => io::Error::other(error.message),
        })
    }

    async fn entries(&self, folder: &str) -> io::Result<Vec<FileEntry>> {
        let (owner, path) = self.locate(folder);
        let error = match self.docker.folder(&owner, &path).await {
            Ok(entries) => return Ok(entries),
            Err(error) => error,
        };
        if is_conflict(&error) {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        // If the container or the volume is gone, that does not say anything about its files.
        let is_there = match &owner {
            ("volume", name) => self.docker.volume(name).await.is_ok(),
            (_, id) => self.docker.container(id).await.is_ok(),
        };
        if is_missing(&error) && is_there {
            return Err(io::ErrorKind::NotFound.into());
        }
        Err(io::Error::other(error.message))
    }

    /// Follows all links in a path. Parts that do not exist stay as they are.
    async fn real(&self, path: &str) -> String {
        let mut rest = parts(path);
        let mut done = String::new();
        let mut links = 0;
        while let Some(part) = rest.pop_front() {
            let next = format!("{done}/{part}");
            let entry = self.entry(&next).await;
            match entry.and_then(|entry| entry.target) {
                Some(target) if links < LONGEST_CHAIN => {
                    links += 1;
                    let folder = if done.is_empty() { "/" } else { &done };
                    let mut target = parts(&join(folder, &target));
                    target.append(&mut rest);
                    rest = target;
                    done.clear();
                }
                _ => done = next,
            }
        }
        if done.is_empty() { "/".into() } else { done }
    }

    /// The path where the engine knows what is at a path here.
    async fn origin(&self, path: &str) -> Option<String> {
        let path = self.real(path).await;
        let inside = |mount: &Mount| match path.strip_prefix(mount.target.trim_end_matches('/')) {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => Some(rest.to_string()),
            _ => None,
        };
        let mounts = self.mounts.iter().filter_map(|mount| Some((mount, inside(mount)?)));
        let (mount, rest) = mounts.max_by_key(|(mount, _)| mount.target.len())?;
        Some(match mount.source.as_ref()? {
            Home::Volume(volume, folder) => path_in(volume, &format!("{folder}{rest}")),
            Home::Person(path) => format!("{path}{rest}"),
        })
    }

    /// The same, but only if it is in a volume.
    async fn in_volume(&self, path: &str) -> Option<String> {
        self.origin(path).await.filter(|path| split_path(path).is_some())
    }

    /// The path as containers have it in their settings.
    async fn settled(&self, path: &str) -> String {
        let mut path = path.to_string();
        self.change(&mut path).await;
        path
    }

    async fn is_home(&self, home: &Environment, folder: &str) -> bool {
        self.settled(folder).await == self.settled(&home.folder).await
    }

    /// Whether the environment has containers of its own next to it, as far as its files say.
    async fn has_project(&self, home: &Environment) -> bool {
        for name in NAMES.into_iter().chain([cauldron::NAME]) {
            if self.kind(&join(&home.folder, name)).await == Some(Kind::File) {
                return true;
            }
        }
        false
    }

    /// Whether containers of the environment's project come from this folder. In older ones, all
    /// folders had the same project.
    async fn has_run_as(&self, name: &str, folder: &str) -> bool {
        let folder = self.settled(folder).await;
        let filters = [(PROJECT, name.to_string()), (FOLDER, folder)];
        self.docker.containers(&filters, true).await.is_ok_and(|all| !all.is_empty())
    }

    /// Volumes that the project had when it still had the name of the environment. Nobody can tell
    /// whether they belong to this folder, so they stay, and people hear how to use them.
    async fn left_behind(&self, project: &Project) -> Option<Problem> {
        let home = self.home.as_ref().filter(|home| home.name != project.name)?;
        if self.is_home(home, &project.folder).await || self.has_project(home).await {
            return None;
        }
        let mut names = Vec::new();
        for (key, volume) in &project.volumes {
            let old = format!("{}_{key}", home.name);
            let is_there = async |name: &str| self.docker.volume(name).await.is_ok();
            if volume.name != old && !is_there(&volume.name).await && is_there(&old).await {
                names.push(old);
            }
        }
        (!names.is_empty()).then(|| {
            Problem::warning(format!(
                "This project begins with empty volumes. Before, all folders here shared the name {0}, \
                 and what they had is still in {1}. To go on with that, use: docker compose -p {0} up",
                home.name,
                names.join(", ")
            ))
        })
    }

    async fn source(&self, path: &str, read_only: bool) -> Source {
        if SOCKETS.contains(&path) || split_path(path).is_some() {
            return Source::Path(path.into());
        }
        // In a volume, nobody has a home folder. It is that of the person, and the engine knows whether
        // the project may have it.
        if self.owner.0 == "volume"
            && let Some(rest) = path.strip_prefix("~/")
        {
            return Source::Path(format!("{HOME}/{rest}"));
        }
        let is_system = SYSTEM.iter().any(|folder| {
            path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        });
        // In the view of a volume, every path is in the volume. But nobody means that by `/proc`.
        let is_elsewhere = self.owner.0 == "volume" && is_system && self.kind(path).await.is_none();
        match self.origin(path).await.filter(|_| !is_elsewhere) {
            Some(path) => Source::Path(path),
            None if read_only && TIME_ZONE.contains(&path) => Source::Own,
            None => Source::Nowhere,
        }
    }

    async fn settle(&self, project: &mut Project) -> Vec<Problem> {
        let mut problems: Vec<Problem> = self.left_behind(project).await.into_iter().collect();
        let own = [&mut project.folder].into_iter();
        for path in own.chain(&mut project.files).chain(&mut project.env_files) {
            self.change(path).await;
        }
        for (name, service) in &mut project.services {
            let path = Path::of("services").key(name);
            self.settle_container(&mut service.container, &path, &mut problems).await;
            for (index, hook) in service.pre_start.iter_mut().enumerate() {
                let path = path.key("pre_start").item(index);
                self.settle_container(&mut hook.container, &path, &mut problems).await;
            }
            for watch in service.develop.iter_mut().flat_map(|develop| &mut develop.watch) {
                self.change(&mut watch.path.0).await;
            }
        }
        let services = project.services.values();
        let (mut secrets, mut configs) = (BTreeSet::new(), BTreeSet::new());
        for container in services.map(|service| &service.container) {
            secrets.extend(container.secrets.iter().map(|mount| mount.source.clone()));
            configs.extend(container.configs.iter().map(|mount| mount.source.clone()));
        }
        for (kind, mounted, objects) in
            [("secrets", secrets, &mut project.secrets), ("configs", configs, &mut project.configs)]
        {
            for (name, object) in objects.iter_mut().filter(|(_, object)| !object.file.is_empty()) {
                match self.source(&object.file, false).await {
                    Source::Path(path) => object.file = path,
                    // A build only reads it.
                    Source::Own | Source::Nowhere if !mounted.contains(name) => {}
                    Source::Own | Source::Nowhere => {
                        let path = Path::of(kind).key(name).key("file");
                        problems.push(self.nowhere(&object.file, &path));
                    }
                }
            }
        }
        problems
    }

    /// A path that is not in a volume stays as it is, and so does one of a volume.
    async fn change(&self, path: &mut String) {
        if path.starts_with('/')
            && split_path(path).is_none()
            && let Some(inside) = self.in_volume(path).await
        {
            *path = inside;
        }
    }

    async fn settle_container(
        &self,
        container: &mut Container,
        path: &Path,
        problems: &mut Vec<Problem>,
    ) {
        let mut volumes = Vec::new();
        for (index, mut volume) in std::mem::take(&mut container.volumes).into_iter().enumerate() {
            if volume.kind == "bind" {
                let field = path.key("volumes").item(index);
                match self.source(&volume.source, volume.read_only).await {
                    Source::Path(source) => volume.source = source,
                    Source::Own => {
                        let message = format!(
                            "{field}: {} is not mounted, because there is no time zone to share. \
                             The container keeps the one of its image",
                            volume.source
                        );
                        problems.push(Problem::warning(message).field(&field));
                        continue;
                    }
                    Source::Nowhere => problems.push(self.nowhere(&volume.source, &field)),
                }
            }
            volumes.push(volume);
        }
        container.volumes = volumes;
    }

    fn nowhere(&self, path: &str, field: &Path) -> Problem {
        let reason = match &self.owner {
            ("volume", name) => format!("the volume {name} does not have it"),
            _ => "it is not in a volume, and containers can only share what is in one".into(),
        };
        Problem::error(format!("{field}: cannot mount {path}: {reason}")).field(field)
    }
}

/// Another name for the project in a folder.
fn example(name: &str, folder: &str) -> String {
    match normalized(name_of(folder)) {
        other if other == name || other.is_empty() => format!("{name}-2"),
        other => other,
    }
}

fn parts(path: &str) -> VecDeque<String> {
    clean(path).split('/').filter(|part| !part.is_empty()).map(Into::into).collect()
}

/// What a container has mounted, and from where.
fn mounts(details: &ContainerDetails) -> Vec<Mount> {
    let folder = |target: &str| {
        let mounts = &details.host_config.mounts;
        let mount = mounts.iter().find(|mount| clean(&mount.target) == target)?;
        Some(mount.volume_options.as_ref()?.subpath.as_str())
    };
    let mounts = details.mounts.iter().map(|mount| {
        let target = clean(&mount.destination);
        let of_volume = split_path(&mount.source).map(|(volume, path)| {
            let path = match folder(&target).unwrap_or(path).trim_matches('/') {
                "" => String::new(),
                path => format!("/{path}"),
            };
            Home::Volume(volume.to_string(), path)
        });
        let is_person = mount.kind == "bind" && mount.source.starts_with('/');
        let source = of_volume.or(is_person.then(|| Home::Person(mount.source.clone())));
        Mount { target, source }
    });
    mounts.collect()
}

impl Files for View {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
        View::read(self, path).boxed_local()
    }

    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
        View::kind(self, path).boxed_local()
    }

    /// A project that has a volume for itself is called like the volume, wherever a container has
    /// mounted it.
    fn project_name<'a>(&'a self, folder: &'a str) -> LocalBoxFuture<'a, Option<String>> {
        async move {
            let path = self.in_volume(folder).await?;
            let (volume, path) = split_path(&path)?;
            path.is_empty().then(|| volume.into())
        }
        .boxed_local()
    }

    fn environment(&self) -> Option<String> {
        self.home.as_ref().map(|home| home.name.clone())
    }

    fn own_project<'a>(&'a self, folder: &'a str) -> LocalBoxFuture<'a, Option<String>> {
        async move {
            let home = self.home.as_ref()?;
            let is_own = self.is_home(home, folder).await
                || !self.has_project(home).await && self.has_run_as(&home.name, folder).await;
            is_own.then(|| home.name.clone())
        }
        .boxed_local()
    }

    fn refuses<'a>(&'a self, name: &'a str, folder: &'a str) -> LocalBoxFuture<'a, Option<String>> {
        async move {
            let home = self.home.as_ref().filter(|home| home.name == name)?;
            if self.is_home(home, folder).await || !self.has_project(home).await {
                return None;
            }
            Some(format!(
                "{name} is the project of {}, and the files in {folder} would take over its \
                 containers and volumes. Choose another name: docker compose -p {}",
                home.folder,
                example(name, folder)
            ))
        }
        .boxed_local()
    }

    fn entries<'a>(&'a self, folder: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<FileEntry>>> {
        View::entries(self, folder).boxed_local()
    }

    fn settled<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, String> {
        View::settled(self, path).boxed_local()
    }

    fn owner(&self) -> Option<Owner> {
        Some(self.owner.clone())
    }
}

impl Place for View {
    fn settle<'a>(&'a self, project: &'a mut Project) -> LocalBoxFuture<'a, Vec<Problem>> {
        View::settle(self, project).boxed_local()
    }
}
