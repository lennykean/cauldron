//! Finds environments. Everything about them is in the labels of their containers and volumes.

use crate::api::Known;
use crate::records::Record;
use crate::{git, names, states, words};
use futures::future::{join, try_join_all};
use std::collections::{BTreeMap, BTreeSet};
use wci_api::containers::{
    ContainerDetails, ContainerState, ContainerSummary, EndedBy, MountPoint,
};
use wci_api::environments::{
    CONFIGURATION, Container, Environment, FOLDER, Home, LABEL, Off, Repository, SOURCE, Source,
    State, Why,
};
use wci_api::volumes::VolumeDetails;
use wci_api::{Labels, PROJECT as OWNER, Time};
use wci_compose::docker::{Client, Owner, Result, is_missing};
use wci_compose::run::labels::{PROJECT, SERVICE};
use wci_core::ApiError;

const RUNNING: Option<ContainerState> = Some(ContainerState::Running);

/// All environments, by name.
pub async fn all(docker: &Client, known: &Known) -> Result<Vec<Environment>> {
    let mut found = loop {
        let before = known.records.turns();
        let found = there(docker, known).await?;
        // Whoever believes that a project is gone closes its windows.
        if known.records.turns() == before {
            break found;
        }
    };
    let mut projects = states::of_projects(docker).await?;
    for environment in without_files(known, &projects) {
        found.entry(environment.name.clone()).or_insert(environment);
    }
    let ids: Vec<String> = projects.values().flatten().map(|details| details.id.clone()).collect();
    known.ends.keep_only(|id| ids.iter().any(|other| other == id));
    for environment in found.values_mut() {
        let record = known.records.get(&environment.name);
        if let Some(operation) = known.operations.newest(&environment.name) {
            environment.operation = Some(operation);
        }
        if environment.container.is_none()
            && let Some(folder) = record.folder.clone()
        {
            environment.folder = folder;
        }
        if environment.service.is_none() {
            let others = projects.remove(&environment.name).unwrap_or_default();
            let start = environment.used.filter(|_| environment.state == RUNNING);
            let rows = states::rows(docker, known, record.containers, &others, start).await;
            environment.runs_only =
                environment.files_gone || (record.runs_only && environment.container.is_none());
            environment.containers = match environment.runs_only {
                true => {
                    (environment.state, environment.used) = together(&others);
                    environment.configuration = record.configuration;
                    environment.applied = record.applied;
                    settled(environment, rows)
                }
                false => with_own(environment, rows),
            };
            if record.has_container && environment.container.is_none() && !goes_on(environment) {
                let own = &mut environment.containers[0];
                (own.state, own.text) = (State::Stopped, words::ONLY_FILES.into());
                own.problem = None;
                // If it cannot be made, the files are what somebody needs to repair that.
                let error = environment.operation.as_ref().and_then(|it| it.error.as_ref());
                if error.is_none() {
                    environment.off = Some(Off { why: Why::Removed, ..Off::default() });
                }
            }
            let has_others = environment.containers.iter().any(|row| !row.is_environment);
            environment.project = has_others.then(|| environment.name.clone());
            (environment.took, environment.ports) = (record.took, record.ports);
            environment.other_ports_attributes = record.other_ports_attributes;
            environment.needs = record.needs;
            environment.features = record.features;
            environment.extensions = record.extensions;
            environment.user_env_probe = record.user_env_probe;
            if environment.container.is_some() {
                environment.left_out = record.left_out;
                environment.image_problem = record.image_problem;
            }
            if environment.state == RUNNING {
                environment.start = record.start;
            }
        }
        environment.was = record.was;
        environment.text = text(environment);
        if goes_on(environment) {
            environment.off = None;
        }
    }
    Ok(found.into_values().collect())
}

/// Those that only their containers and the records know any more. Older versions of Docker's commands
/// here could remove the files of a project that nobody works in.
fn without_files(
    known: &Known,
    projects: &BTreeMap<String, Vec<ContainerDetails>>,
) -> Vec<Environment> {
    let is_own = |name: &String, containers: &[ContainerDetails]| {
        let labels = containers.iter().map(|details| &details.config.labels);
        labels.into_iter().any(|labels| labels.get(OWNER) == Some(name))
            && known.records.get(name) != Record::default()
    };
    let own = projects.iter().filter(|(name, containers)| is_own(name, containers));
    own.map(|(name, containers)| Environment {
        name: name.clone(),
        folder: folder_for(name),
        volume_path: path_of(None),
        created: containers.iter().map(|it| it.created.milliseconds()).min().unwrap_or_default(),
        files_gone: true,
        ..Environment::default()
    })
    .collect()
}

/// The containers, the volumes and the drafts of all environments.
async fn there(docker: &Client, known: &Known) -> Result<BTreeMap<String, Environment>> {
    let filters = [(LABEL, String::new())];
    let (containers, volumes) =
        join(docker.containers(&filters, true), docker.volumes(&filters)).await;
    let (containers, volumes) = (containers?, volumes?);
    let mut found: BTreeMap<String, Environment> = BTreeMap::new();
    let described = containers.iter().map(|container| of_container(docker, &container.id));
    for environment in try_join_all(described).await?.into_iter().flatten() {
        // If somebody has started a service several times, one is as good as the others.
        found.entry(environment.name.clone()).or_insert(environment);
    }
    for volume in volumes {
        let name = label(volume.labels.as_ref(), LABEL).unwrap_or_default();
        match found.get_mut(&name) {
            Some(environment) if environment.volume.as_ref() == Some(&volume.name) => {
                // The container can be a newer one.
                environment.created = environment.created.min(volume.created_at.milliseconds());
            }
            Some(_) => {}
            None => {
                found.insert(name, of_volume(docker, &volume).await);
            }
        }
    }
    for draft in known.records.drafts() {
        // While its files are on their way, there can be a volume, but nobody can use it yet.
        if found.get(&draft.name).is_none_or(|environment| environment.container.is_none()) {
            found.insert(draft.name.clone(), draft);
        }
    }
    Ok(found)
}

fn goes_on(environment: &Environment) -> bool {
    environment.operation.as_ref().is_some_and(|operation| operation.ended.is_none())
}

/// All containers of an environment. The first one is that to work in, as it is now.
fn with_own(environment: &Environment, mut rows: Vec<Container>) -> Vec<Container> {
    let position = rows.iter().position(|row| row.is_environment);
    let mut own = position.map(|index| rows.remove(index)).unwrap_or_else(|| Container {
        name: words::container(&environment.name),
        is_environment: true,
        image: environment.image.clone(),
        text: words::NOT_STARTED.into(),
        since: environment.used.unwrap_or(environment.created),
        ..Container::default()
    });
    own.container = environment.container.clone();
    let runs = environment.state == Some(ContainerState::Running);
    let is_right = match own.state {
        State::Running => runs,
        State::Failed | State::Working | State::Waiting => !runs || goes_on(environment),
        State::Stopped | State::Done => !runs,
    };
    if !is_right {
        (own.state, own.text) = match environment.state {
            Some(ContainerState::Running) => (State::Running, words::RUNS.into()),
            Some(ContainerState::Paused) => (State::Stopped, words::PAUSED.into()),
            Some(_) => (State::Stopped, words::STOPPED.into()),
            None => (State::Stopped, words::NOT_STARTED.into()),
        };
        own.since = environment.used.unwrap_or(environment.created);
    }
    rows.insert(0, own);
    settled(environment, rows)
}

/// What containers do together that nobody works in, and when one of them has started or ended last.
fn together(containers: &[ContainerDetails]) -> (Option<ContainerState>, Option<u64>) {
    let runs = containers.iter().any(|details| details.state.running);
    let state = if runs { ContainerState::Running } else { ContainerState::Exited };
    let last = containers.iter().filter_map(used).max();
    ((!containers.is_empty()).then_some(state), last)
}

/// The rows, if nothing happens to them any more.
fn settled(environment: &Environment, mut rows: Vec<Container>) -> Vec<Container> {
    if goes_on(environment) {
        return rows;
    }
    for row in &mut rows {
        (row.line, row.current, row.total) = (None, None, None);
        row.parts.clear();
        // The engine has stopped in the middle of it, or nobody has started it yet.
        if row.container.is_none() && matches!(row.state, State::Waiting | State::Working) {
            let missing = row.problem.as_ref().and_then(|problem| problem.missing.as_ref());
            let text = missing.map(|missing| words::needs_file(&missing.file));
            let text = text.or((!row.lacks.is_empty()).then(|| words::needs(&row.lacks)));
            (row.state, row.text) = (State::Stopped, text.unwrap_or(words::NOT_STARTED.into()));
        }
    }
    rows
}

/// What people should know first about an environment.
fn text(environment: &Environment) -> Option<String> {
    let rows = &environment.containers;
    let mut problems = rows.iter().filter_map(|row| row.problem.as_ref());
    if let Some(missing) = problems.find_map(|problem| problem.missing.as_ref()) {
        return Some(words::needs_file(&missing.file));
    }
    let lacks: BTreeSet<&String> = rows.iter().flat_map(|row| &row.lacks).collect();
    if !lacks.is_empty() {
        return Some(words::needs(&lacks.into_iter().cloned().collect::<Vec<_>>()));
    }
    if goes_on(environment) {
        let command = environment.operation.as_ref().map(|operation| &*operation.command);
        return Some(match command {
            Some("stop") => words::STOPS.into(),
            Some("rm") => words::IS_REMOVED.into(),
            _ => {
                let working = rows.iter().find(|row| row.state == State::Working);
                words::is_made(working.map(|row| &*row.text))
            }
        });
    }
    if environment.files_gone {
        return Some(words::FILES_GONE.into());
    }
    if environment.container.is_none() && environment.volume.is_none() {
        return environment.operation.as_ref().and_then(|operation| operation.error.clone());
    }
    let failed = rows.iter().find(|row| row.state == State::Failed);
    failed.map(|row| words::of_container(&row.name, &row.text))
}

pub async fn find(docker: &Client, known: &Known, name: &str) -> Result<Environment> {
    let all = all(docker, known).await?;
    let found = all.into_iter().find(|environment| environment.name == name);
    found.ok_or_else(|| ApiError::not_found(words::unknown(name)))
}

/// Nothing if the container is gone in the meantime.
pub async fn of_container(docker: &Client, id: &str) -> Result<Option<Environment>> {
    let details = match docker.container(id).await {
        Ok(details) => details,
        Err(error) if is_missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    let labels = Some(&details.config.labels);
    let folder = label(labels, FOLDER).unwrap_or(match &*details.config.working_dir {
        "" => "/".into(),
        folder => folder.into(),
    });
    let (volume, volume_path) = match volume_at(&folder, &details.mounts) {
        Some((volume, path)) => (Some(volume), path),
        None => (None, "/".into()),
    };
    let root = folder.strip_suffix(volume_path.trim_end_matches('/')).unwrap_or(&folder);
    let git = repository(docker, &("container", details.id.clone()), root).await;
    Ok(Some(Environment {
        name: label(labels, LABEL).unwrap_or_default(),
        state: Some(details.state.status),
        image: Some(details.config.image.clone()),
        volume,
        volume_path,
        project: label(labels, PROJECT),
        service: label(labels, SERVICE),
        source: source(labels),
        home: labels.and_then(Home::from_labels),
        configuration: label(labels, CONFIGURATION),
        git,
        created: details.created.milliseconds(),
        used: used(&details),
        off: off(&details),
        folder,
        container: Some(details.id),
        ..Environment::default()
    }))
}

/// Why it does not run any more. One that has never run is not off, but something has failed.
fn off(details: &ContainerDetails) -> Option<Off> {
    let state = &details.state;
    if !matches!(state.status, ContainerState::Exited | ContainerState::Dead) {
        return None;
    }
    let why = match state.ended_by {
        Some(EndedBy::User) => Why::Stopped,
        Some(EndedBy::Engine) => Why::Engine,
        None if state.oom_killed => Why::Memory,
        None => Why::Ended,
    };
    Some(Off {
        since: Some(state.finished_at.milliseconds()),
        why,
        from: state.stopped_from.clone(),
        exit_code: (why == Why::Ended).then_some(state.exit_code),
        error: Some(state.error.clone()).filter(|error| !error.is_empty()),
    })
}

/// Somebody has removed the container, or there was none yet.
async fn of_volume(docker: &Client, volume: &VolumeDetails) -> Environment {
    let labels = volume.labels.as_ref();
    let name = label(labels, LABEL).unwrap_or_default();
    Environment {
        folder: label(labels, FOLDER).unwrap_or_else(|| folder_for(&name)),
        volume: Some(volume.name.clone()),
        volume_path: path_of(source(labels).as_ref()),
        source: source(labels),
        home: labels.and_then(Home::from_labels),
        git: repository(docker, &("volume", volume.name.clone()), "").await,
        created: volume.created_at.milliseconds(),
        name,
        ..Environment::default()
    }
}

/// Where the files of an environment are, if nobody wants something else.
pub fn folder_for(name: &str) -> String {
    format!("/workspaces/{name}")
}

/// The same for the files from this source. The rest of a repository is around its folder, as after a
/// clone by hand.
pub fn folder_of(name: &str, source: &Source) -> String {
    let Some(path) = &source.path else { return folder_for(name) };
    let whole = Source { path: None, ..source.clone() };
    format!("{}/{path}", folder_for(&names::suggest(&whole)))
}

/// Where that folder is in the volume.
pub fn path_of(source: Option<&Source>) -> String {
    format!("/{}", source.and_then(|source| source.path.as_deref()).unwrap_or_default())
}

fn label(labels: Option<&Labels>, name: &str) -> Option<String> {
    labels?.get(name).filter(|value| !value.is_empty()).cloned()
}

fn source(labels: Option<&Labels>) -> Option<Source> {
    serde_json::from_str(&label(labels, SOURCE)?).ok()
}

/// The volume that a folder is in, and where it is there.
fn volume_at(folder: &str, mounts: &[MountPoint]) -> Option<(String, String)> {
    let has_it = |mount: &&MountPoint| {
        let rest = folder.strip_prefix(mount.destination.trim_end_matches('/'));
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };
    let mount = mounts.iter().filter(has_it).max_by_key(|mount| mount.destination.len())?;
    let rest = &folder[mount.destination.trim_end_matches('/').len()..];
    let path = format!("/{}", rest.trim_matches('/'));
    (!mount.name.is_empty()).then(|| (mount.name.clone(), path))
}

fn used(details: &ContainerDetails) -> Option<u64> {
    let last = details.state.started_at.max(details.state.finished_at);
    (last != Time::NEVER).then(|| last.milliseconds())
}

/// The repository in a folder.
pub async fn repository(docker: &Client, owner: &Owner, folder: &str) -> Option<Repository> {
    let folder = folder.trim_end_matches('/');
    let read = async |file: &str| {
        let text = docker.file(owner, &format!("{folder}/.git/{file}")).await.ok()?;
        String::from_utf8(text).ok()
    };
    let head = read("HEAD").await?;
    Some(git::repository(&head, &read("config").await.unwrap_or_default()))
}

/// The names that a new environment cannot have. `own` is a volume that it can take over.
pub async fn taken(docker: &Client, known: &Known, own: Option<&str>) -> Result<BTreeSet<String>> {
    let (containers, volumes) = join(docker.containers(&[], true), docker.volumes(&[])).await;
    let names = |container: ContainerSummary| {
        let mut names = Vec::new();
        for name in container.names.iter().map(|name| name.trim_start_matches('/')) {
            // Its own container could not have its name.
            names.extend(name.strip_suffix("-dev").map(String::from));
            names.push(name.to_string());
        }
        // Its containers would mix with those of the project.
        let labels = [LABEL, PROJECT].into_iter();
        names.extend(labels.filter_map(|label| container.labels.get(label).cloned()));
        names
    };
    let mut taken: BTreeSet<String> = containers?.into_iter().flat_map(names).collect();
    let volumes = volumes?.into_iter().map(|volume| volume.name);
    taken.extend(volumes.filter(|name| Some(&**name) != own));
    taken.extend(known.records.drafts().into_iter().map(|draft| draft.name));
    Ok(taken)
}
