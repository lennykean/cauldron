//! What a container gets of the person: the values of variables, and files of Cauldron's home folder.
//!
//! Its settings only have the names, see `wci_api::references`. What they stand for comes when a
//! program starts, as far as the project may have it.

use crate::api::{ApiError, Result};
use crate::config::variable;
use crate::container::{Container, Definition, Phase};
use crate::host::{Mount, Place, Runtime};
use crate::lifecycle::environment;
use crate::{Engine, Host, own, users};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::rc::Rc;
use wci_api::environments::{CONFIGURATION, Home, LABEL};
use wci_api::logins::{Asker, GIVEN_FILES, GivenFile, HOME, Kind, Permission, Project, Want};
use wci_api::references;
use wci_logins::store::{Found, New};

/// How often the list says that something was used. Health checks start programs all the time.
const USED_AGAIN: u64 = 10 * 60 * 1000;

enum Origin {
    // Both Run and project files request mounts through cauldron.files.
    Explicit,
    Program,
    Binding,
}

// Git helpers also count as workplaces, but only the work container gets these defaults.
fn work_container(definition: &Definition) -> bool {
    definition.project.is_some() && definition.config.labels.contains_key(LABEL)
}

impl<H: Host> Engine<H> {
    // --- Variables

    /// The variables of a program: those of the container, `extra` ones that win over them, and what
    /// the project has got from the person.
    pub(crate) fn environment_of(
        &self,
        container: &Container<H>,
        extra: &[String],
        has_terminal: bool,
    ) -> Vec<String> {
        let definition = container.definition();
        let config = &definition.config;
        let value = |name: &str| self.variable(container, name);
        let filled = |entry: &String| match entry.split_once('=') {
            None => value(entry).map_or(entry.clone(), |value| format!("{entry}={value}")),
            // Without its value, the variable is not there.
            Some((name, text)) => match references::fill(text, value) {
                Some(text) => format!("{name}={text}"),
                None => name.to_owned(),
            },
        };
        let mut all: Vec<String> = config.env.iter().chain(extra).map(filled).collect();
        // The project, image and command take precedence over the person's defaults.
        if work_container(&definition) {
            let mut more = Vec::new();
            for name in self.variables_of(container) {
                if !all.iter().any(|entry| variable(entry) == name) {
                    more.extend(value(&name).map(|value| format!("{name}={value}")));
                }
            }
            all.extend(more);
        }
        all.extend(self.ssh_variable(container, &all));
        environment(&config.hostname, &all, has_terminal)
    }

    /// A word of a command can have a place for a value, too.
    pub(crate) fn arguments_of(&self, container: &Container<H>, args: &[String]) -> Vec<String> {
        let value = |name: &str| self.variable(container, name);
        args.iter().map(|word| references::fill(word, value).unwrap_or_default()).collect()
    }

    /// Without a selection, keep offering all permitted names to older environments.
    fn variables_of(&self, container: &Container<H>) -> BTreeSet<String> {
        if let Some(home) = Home::from_labels(&container.definition().config.labels) {
            // `variable` checks each grant at the time the program starts.
            return home.variables.into_iter().collect();
        }
        let project = permissions_of(container);
        let store = self.logins.store.borrow();
        let all = store.list().into_iter().filter(|login| login.kind == Kind::Variable);
        let is_theirs = |permission: &Permission| permission.project.id == project;
        let own = all.filter(|it| !it.is_secret || it.permissions.iter().any(is_theirs));
        own.map(|login| login.name).collect()
    }

    fn variable(&self, container: &Container<H>, name: &str) -> Option<String> {
        let want = Want::Variable { name: name.into() };
        let id = self.allowed(&permissions_of(container), &want)?;
        let value = self.logins.store.borrow().secret(&id)?.0.clone();
        self.note_login_use(container, &id, &want);
        Some(value)
    }

    /// Remembers that a container has got this, so that people find what nobody needs any more.
    fn note_login_use(&self, container: &Container<H>, id: &str, want: &Want) {
        let now = self.milliseconds();
        let project = permissions_of(container);
        let is_known = self.logins.store.borrow().get(id).is_none_or(|login| {
            let own = login.permissions.iter().filter(|it| it.project.id == project);
            // A setting has no permissions, because all projects have it.
            let last = if login.is_secret {
                own.filter_map(|it| it.used.as_ref()).max_by_key(|it| it.time)
            } else {
                login.used.as_ref()
            };
            last.is_some_and(|it| now.saturating_sub(it.time) < USED_AGAIN)
        });
        if !is_known {
            self.logins.store.borrow_mut().used(id, want, &self.asker_of(container), now);
            self.logins_changed();
        }
    }

    fn asker_of(&self, container: &Container<H>) -> Asker {
        let project = container.definition().project.clone();
        let project = project.map(|id| super::project(&self.project_of(&id)));
        Asker { project, container: container.name(), ..Default::default() }
    }

    pub(super) fn allowed(&self, project: &str, want: &Want) -> Option<String> {
        match self.logins.store.borrow().find(project, want) {
            Found::Allowed(id) => Some(id),
            Found::Fitting { .. } => None,
        }
    }

    /// Somebody has written `-e STRIPE_KEY` themselves, so this container may have it.
    pub(crate) fn allow_named(&self, container: &Container<H>) {
        if self.asker().project.is_some() {
            return;
        }
        let project = Project { id: container.id.clone(), name: container.name() };
        for name in &container.definition().config.env {
            let want = Want::Variable { name: name.clone() };
            if !name.contains('=')
                && let Some(id) = self.fitting(&want)
            {
                self.allow(&id, &project, &want);
            }
        }
    }

    // --- Files

    /// The files that a container has got, as far as they are there.
    pub(crate) async fn given_files(&self, container: &Container<H>) -> Result<Vec<Mount>> {
        let definition = container.definition();
        // Any image and any file can have this label. It only leads to what the project may have.
        let text = definition.config.labels.get(GIVEN_FILES);
        let requested = text.and_then(|text| serde_json::from_str::<Vec<GivenFile>>(text).ok());
        let requested = requested.unwrap_or_default().into_iter();
        let mut files: Vec<_> = requested.map(|file| (file, Origin::Explicit)).collect();
        let programs = self.files_of_programs(container);
        files.extend(programs.into_iter().map(|file| (file, Origin::Program)));
        // Bindings are defaults. A mount requested by the project or a program keeps its target.
        let is_work_container = work_container(&definition);
        if is_work_container && let Some(home) = Home::from_labels(&definition.config.labels) {
            for binding in home.bindings {
                let file = GivenFile {
                    name: binding.source,
                    to: Some(binding.target),
                    write: !binding.read_only,
                };
                files.push((file, Origin::Binding));
            }
        }
        let from_project =
            is_work_container && definition.config.labels.contains_key(CONFIGURATION);
        let mut mounts = Vec::new();
        let mut origins = BTreeMap::new();
        for (GivenFile { name, to, write }, origin) in files {
            let Some(path) = path_of(&name) else { continue };
            let want = |write| Want::File { path: path.clone(), write, program: None };
            let project = permissions_of(container);
            let may_write = write && self.allowed(&project, &want(true)).is_some();
            let want = want(may_write);
            let Some(login) = self.allowed(&project, &want) else { continue };
            let place = self.own_files().await?;
            let found = match origin {
                // A saved binding must not follow a replacement link to another file.
                Origin::Binding => self.find_real_file(&place, &path).await,
                _ => self.find_file(&place, &path).await,
            };
            let is_folder = match found {
                Ok((real, _)) if matches!(origin, Origin::Binding) && real != path => continue,
                Ok((_, info)) => info.is_folder(),
                // A program can make its file when somebody signs in.
                Err(error) if error.status == 404 && matches!(origin, Origin::Program) => false,
                Err(error) if error.status == 404 => continue,
                Err(error) => return Err(error),
            };
            let target = to.unwrap_or(name);
            let in_home = target.strip_prefix('~');
            let target = match in_home {
                Some(rest) => {
                    let home = self.home_of(container).await?;
                    let home =
                        if rest.starts_with('/') { home.trim_end_matches('/') } else { &home };
                    format!("{home}{rest}")
                }
                None => target.clone(),
            };
            if !target.starts_with('/')
                || definition.mounts.iter().any(|p| p.mount.target() == target)
            {
                continue;
            }
            if let Some((previous, source, requested_write)) = origins.get(&target) {
                // A dev service and needs.files can ask for the same mount once ~ is resolved.
                let conflict = match (previous, &origin) {
                    (Origin::Explicit, Origin::Explicit) => {
                        !from_project || source != &path || requested_write != &write
                    }
                    (Origin::Binding, Origin::Binding) => true,
                    _ => false,
                };
                if conflict {
                    let message = format!("Duplicate Home mount at {target}.");
                    if container.phase() != Phase::Running {
                        return Err(ApiError::invalid(message));
                    }
                    // A running container still needs to reconcile all its other mounts.
                    self.host.warn(&format!("{}: {message}", container.name()));
                }
                continue;
            }
            let subpath = Some(path.trim_start_matches('/').into());
            origins.insert(target.clone(), (origin, path, write));
            if in_home.is_some() {
                let inside = Place::Container(container.id.clone());
                self.make_folder_for(&inside, &target).await?;
            }
            mounts.push(Mount::Volume {
                name: own::FILES.into(),
                target,
                read_only: !may_write,
                subpath,
                copy: false,
                file: !is_folder,
                fake_owner: true,
            });
            self.note_login_use(container, &login, &want);
        }
        Ok(mounts)
    }

    /// The home folder of the user that the programs of a container run as.
    pub(super) async fn home_of(&self, container: &Container<H>) -> Result<String> {
        let user = container.definition().config.user.clone();
        let passwd = self.text_file(container, "/etc/passwd").await?;
        let name = if user.is_empty() { "0" } else { &user };
        Ok(users::home(name, &passwd).unwrap_or_else(|| HOME.into()))
    }

    /// Somebody has allowed something, or has taken it back. Containers that run have it from now on,
    /// or no longer. Programs keep the variables that they have.
    pub(crate) fn give_files(&self) {
        let concerned = |container: &&Rc<Container<H>>| {
            container.state.borrow().phase == Phase::Running
                && (container.definition().config.labels.contains_key(GIVEN_FILES)
                    || self.is_workplace(container))
        };
        let all = self.containers.borrow();
        let own: Vec<Rc<Container<H>>> = all.values().filter(concerned).cloned().collect();
        drop(all);
        for container in own {
            let engine = self.clone();
            self.spawn(async move {
                if let Err(error) = engine.give_files_to(&container).await {
                    engine.host.warn(&format!("{}: {}", container.name(), error.message));
                }
            });
        }
    }

    pub(super) async fn give_files_to(&self, container: &Rc<Container<H>>) -> Result<()> {
        let _turn = container.lock.lock().await;
        if container.state.borrow().phase != Phase::Running {
            return Ok(());
        }
        let mut wanted = self.given_files(container).await?;
        let before = container.given.borrow().clone();
        let runtime = self.host.runtime();
        let mut failure = None;
        for target in unmounts(&before, &wanted) {
            if let Err(error) = runtime.unmount(&container.id, target).await {
                failure = Some(ApiError::from(error));
                break;
            }
            container.given.borrow_mut().retain(|mount| mount.target() != target);
            container.changed.notify();
        }
        wanted.sort_by_key(|mount| Path::new(mount.target()).components().count());
        for mount in wanted {
            // After a failure only put back children detached for a change above them.
            if container.given.borrow().contains(&mount)
                || (failure.is_some() && !before.contains(&mount))
            {
                continue;
            }
            if let Err(error) = runtime.mount(&container.id, &mount).await {
                if let Some(first) = &mut failure {
                    let detail =
                        format!(" (restoring {} failed: {})", mount.target(), error.message());
                    first.message.push_str(&detail);
                } else {
                    failure = Some(ApiError::from(error));
                }
                continue;
            }
            container.given.borrow_mut().push(mount);
            container.changed.notify();
        }
        failure.map_or(Ok(()), Err)
    }

    /// Whether whoever asks may mount something of the person themselves: `-v ~/.aws:/root/.aws`.
    pub(crate) fn may_have_file(&self, path: &str, write: bool) -> bool {
        let Some(project) = &self.asker().project else { return true };
        let path = path_of(path);
        path.is_some_and(|path| {
            self.allowed(&project.id, &Want::File { path, write, program: None }).is_some()
        })
    }

    /// So that there is something to allow.
    pub(super) fn keep_file(&self, path: &str) -> Result<String> {
        let known = self.logins.store.borrow().list().into_iter();
        let mut known = known.filter(|login| login.kind == Kind::File);
        match known.find(|login| login.name == path) {
            Some(login) => Ok(login.id),
            None => self.keep(New { kind: Kind::File, name: path.into(), ..New::default() }),
        }
    }
}

/// A mount inside a changed folder must come off first, even if it goes right back on.
fn unmounts<'a>(current: &'a [Mount], wanted: &[Mount]) -> Vec<&'a str> {
    let removed = current.iter().filter(|mount| !wanted.contains(mount));
    let added = wanted.iter().filter(|mount| !current.contains(mount));
    let changed: Vec<_> = removed.chain(added).map(Mount::target).collect();
    let affected = |target: &&str| changed.iter().any(|path| Path::new(target).starts_with(path));
    let mut remove: Vec<_> = current.iter().map(Mount::target).filter(affected).collect();
    remove.sort_by_key(|target| std::cmp::Reverse(Path::new(target).components().count()));
    remove
}

/// Whoever has the permissions for a container. One without a project only has its own.
fn permissions_of<H: Host>(container: &Container<H>) -> String {
    container.definition().project.clone().unwrap_or_else(|| container.id.clone())
}

/// Where a file is that people call `~/.aws`.
pub(super) fn path_of(name: &str) -> Option<String> {
    wci_logins::store::path(name)
}
