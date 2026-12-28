//! Questions about projects. They change nothing.

use super::answer::{Failure, Result, json};
use super::list::list;
use super::open::{Needs, Opened, open, open_name, read, warnings};
use super::operations::Operations;
use super::{World, digests};
use crate::config::{self, Only};
use crate::docker::{self, is_missing};
use crate::load::Loaded;
use crate::project::Project;
use crate::run::images::repository_and_tag;
use crate::run::labels::{self, Labelled};
use crate::run::report::Context;
use crate::run::state::Found;
use crate::run::subject::{Subject, Which};
use crate::value::{Map, Node};
use futures::future::try_join_all;
use serde::Serialize;
use serde_json::json;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::Time;
use wci_api::containers::ContainerState;
use wci_api::exec::ExecOptions;
use wci_api::projects::{
    Address, Config, Configuration, Container, Exec, Image, Images, OpenPort, Port, Processes, Ps,
    Ready, Reference, Summary, Top, Volumes,
};
use wci_core::{ApiError, Response};

/// `config`
pub async fn config(world: &World, request: Config) -> Result<Response> {
    let named = !request.services.is_empty();
    let only = match (&request.hash, request.only.as_deref()) {
        (Some(names), _) => {
            let names = names.split(',').filter(|name| *name != "*");
            Some(Only::Hashes(names.map(Into::into).collect()))
        }
        (None, None) => None,
        (None, Some(only)) => Some(match only {
            "services" => Only::Services,
            "volumes" => Only::Volumes,
            "networks" => Only::Networks,
            "models" => Only::Models,
            "images" => Only::Images,
            "profiles" => Only::Profiles,
            "environment" => Only::Environment,
            "variables" => Only::Variables,
            other => return Err(Failure::invalid(format!("There is no list of {other:?}"))),
        }),
    };
    let uses_services =
        matches!(only, None | Some(Only::Images | Only::Profiles | Only::Environment));
    let services = if uses_services { &request.services[..] } else { &[] };
    let mut loaded = read(world, &request.project, services, |options| {
        let lists_variables = only == Some(Only::Variables);
        options.interpolate = !request.no_interpolate && !lists_variables;
        options.validate = !lists_variables;
        options.normalize = !request.no_normalize && !request.project.compatibility;
        options.resolve_paths = !request.no_path_resolution;
        options.check_consistency = !request.no_consistency;
        options.resolve_environment = !request.no_env_resolution;
    })
    .await?;
    let failure = || Failure::of_files(&loaded.problems, &loaded.sources);
    if !loaded.is_good() {
        return Err(failure());
    }
    let mut warnings = warnings(&loaded);
    if named && only == Some(Only::Variables) {
        warnings.push(
            "service filtering is not applied when --variables is set, variables from the full \
             model will be rendered"
                .into(),
        );
    } else if named && only.is_none() && request.no_interpolate {
        warnings.push(
            "service filtering is not applied when --no-interpolate is set, the full model will be \
             rendered"
                .into(),
        );
    }
    let locks = request.lock_image_digests && only.is_none();
    if locks || request.resolve_image_digests && only.is_none() {
        digests::pin(&world.docker, &mut loaded).await?;
    }
    if locks {
        warnings.extend(services_with_hook_images(&loaded).map(|name| {
            format!(
                "service {name:?}: pre_start hook images are not pinned in the override file \
                 produced by --lock-image-digests, use the full --resolve-image-digests output to \
                 pin them"
            )
        }));
    }
    let options = config::Options { format: request.format, only, lock_images: locks };
    let text = config::show(&loaded, &options)
        .map_err(|problems| Failure::invalid(problems.to_string()))?;
    Ok(json(200, &Configuration { text, warnings }))
}

/// The services with a `pre_start` hook that has an image of its own.
fn services_with_hook_images(loaded: &Loaded) -> impl Iterator<Item = &str> {
    let services = loaded.model.as_ref().and_then(|model| model.root.get("services")?.map());
    let has_images = |service: &Node| {
        let hooks = service.get("pre_start").and_then(Node::list);
        hooks
            .into_iter()
            .flatten()
            .any(|hook| hook.text_of("image").is_some_and(|it| !it.is_empty()))
    };
    let services = services.into_iter().flat_map(Map::iter);
    services.filter(move |(_, service)| has_images(service)).map(|(name, _)| name)
}

/// What a question is about, with nobody who watches.
struct Question {
    context: Context,
    opened: Opened,
    services: Vec<String>,
}

impl Question {
    fn new(world: &World, opened: Opened, services: Vec<String>) -> Question {
        Question { context: Context::silent(world.docker.clone()), opened, services }
    }

    fn subject(&self) -> Subject<'_> {
        Subject {
            context: &self.context,
            name: &self.opened.name,
            project: self.opened.project.as_ref(),
            services: &self.services,
        }
    }

    async fn containers(&self, which: Which, all: bool) -> docker::Result<Vec<Found>> {
        self.subject().containers(which, all, &self.services).await
    }

    fn answer(&self, value: &impl Serialize) -> Response {
        json(200, value).with_warnings(&self.opened.warnings)
    }
}

/// `ps`
pub async fn ps(world: &World, request: Ps) -> Result<Response> {
    let opened = open(world, &request.project, &request.services, Needs::Little).await?;
    let mut services = request.services;
    if services.is_empty() && request.orphans == Some(false) {
        let names = opened.project.iter().flat_map(|project: &Project| project.services.keys());
        services = names.cloned().collect();
    }
    let which = if request.all { Which::WithOneOffs } else { Which::WithoutOneOffs };
    let question = Question::new(world, opened, services);
    let found = question.containers(which, request.all).await?;
    Ok(question.answer(&describe(world, &found).await?))
}

/// The containers as the answers have them, by name.
async fn describe(world: &World, containers: &[Found]) -> docker::Result<Vec<Container>> {
    let described = try_join_all(containers.iter().map(|found| container(world, found))).await?;
    let mut containers: Vec<Container> = described.into_iter().flatten().collect();
    containers.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(containers)
}

/// Nothing if it is gone in the meantime.
async fn container(world: &World, found: &Found) -> docker::Result<Option<Container>> {
    let state = match world.docker.container(&found.id).await {
        Ok(details) => details.state,
        Err(error) if is_missing(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    let has_ended = matches!(state.status, ContainerState::Exited | ContainerState::Dead);
    let health = state.health.filter(|_| state.status == ContainerState::Running);
    let mounts = found.mounts.iter().map(|mount| match mount.name.is_empty() {
        true => mount.source.clone(),
        false => mount.name.clone(),
    });
    Ok(Some(Container {
        id: found.id.clone(),
        name: found.name(),
        short_name: found.short_name(),
        service: found.service().into(),
        number: Some(found.number()).filter(|number| *number > 0),
        image: found.image.clone(),
        command: found.command.clone(),
        created: u64::try_from(found.created).unwrap_or(0) * 1000,
        state: found.state.name().into(),
        status: found.status.clone(),
        health: health.map(|health| health.status.name().into()),
        exit_code: if has_ended { state.exit_code.into() } else { 0 },
        ports: ports(found),
        networks: found.network_settings.networks.keys().cloned().collect(),
        mounts: mounts.collect(),
        labels: found.labels.clone(),
    }))
}

fn ports(container: &Found) -> Vec<OpenPort> {
    let mut ports: Vec<OpenPort> = container
        .ports
        .iter()
        .map(|port| OpenPort {
            address: port.ip.clone(),
            published: port.public_port,
            target: port.private_port,
            protocol: port.kind.clone(),
        })
        .collect();
    ports.sort_by_key(|port| port.target);
    ports
}

/// `images`
pub async fn images(world: &World, request: Images) -> Result<Response> {
    let opened = open_name(world, &request.project).await?;
    let filters = labels::of_project(&opened.name);
    let mut containers = world.docker.containers(&filters, true).await?;
    let is_wanted = |service: &str| {
        request.services.is_empty() || request.services.iter().any(|name| name == service)
    };
    containers.retain(|container| is_wanted(container.service()));
    containers.sort_by_key(|container| container.name());
    let images = containers.iter().map(|container| async move {
        let (repository, tag) = repository_and_tag(&container.image);
        let image = Image { container: container.name(), repository, tag, ..Image::default() };
        let details = match world.docker.image(&container.image).await {
            Ok(image) => image.details,
            // Somebody has removed it, although the container still uses it.
            Err(error) if is_missing(&error) => {
                return Ok(Image { id: container.image_id.clone(), ..image });
            }
            Err(error) => return Err(error),
        };
        let platform = [&details.os, &details.architecture, &details.variant];
        let platform = platform.into_iter().filter(|part| !part.is_empty()).cloned();
        Ok(Image {
            platform: platform.collect::<Vec<_>>().join("/"),
            created: Time::parse_date(&details.created).map(Time::milliseconds),
            last_tag_time: Some(details.metadata.last_tag_time)
                .filter(|time| *time != Time::NEVER)
                .map(Time::milliseconds),
            size: details.size,
            id: details.id,
            ..image
        })
    });
    Ok(json(200, &try_join_all(images).await?).with_warnings(&opened.warnings))
}

/// `volumes`
pub async fn volumes(world: &World, request: Volumes) -> Result<Response> {
    let opened = open(world, &request.project, &request.services, Needs::Little).await?;
    let filters = labels::of_project(&opened.name);
    let mut volumes = world.docker.volumes(&filters).await?;
    if !request.services.is_empty() {
        let containers = world.docker.containers(&filters, false).await?;
        let own = containers
            .iter()
            .filter(|container| request.services.iter().any(|name| name == container.service()));
        let used: Vec<&str> =
            own.flat_map(|container| &container.mounts).map(|mount| mount.name.as_str()).collect();
        volumes.retain(|volume| used.contains(&volume.name.as_str()));
    }
    Ok(json(200, &volumes).with_warnings(&opened.warnings))
}

/// `top`
pub async fn top(world: &World, request: Top) -> Result<Response> {
    let opened = open_name(world, &request.project).await?;
    let question = Question::new(world, opened, request.services);
    let mut containers = question.containers(Which::WithOneOffs, false).await?;
    containers.sort_by_key(|container| container.name());
    let lists = containers.iter().map(|container| async move {
        let list = world.docker.processes(&container.id).await?;
        let (name, service) = (container.name(), container.service());
        Ok::<_, ApiError>(Processes {
            container: container.id.clone(),
            service: if service.is_empty() { name.clone() } else { service.into() },
            name,
            titles: list.titles,
            processes: list.processes,
        })
    });
    Ok(question.answer(&try_join_all(lists).await?))
}

/// `port`
pub async fn port(world: &World, request: Port) -> Result<Response> {
    let opened = open_name(world, &request.project).await?;
    let question = Question::new(world, opened, Vec::new());
    let subject = question.subject();
    let which = Which::WithOneOffs;
    let container = subject.container(&request.service, which, false, request.index).await?;
    let protocol = request.protocol.unwrap_or_else(|| "tcp".into()).to_lowercase();
    let ports = ports(&container);
    let fits = |port: &&OpenPort| port.target == request.port && port.protocol == protocol;
    let Some(port) = ports.iter().find(fits) else {
        let all: Vec<String> =
            ports.iter().map(|port| format!("{}/{}", port.target, port.protocol)).collect();
        return Err(Failure::invalid(format!(
            "no port {}/{protocol} for container {}: {}",
            request.port,
            container.name(),
            all.join(", ")
        )));
    };
    let port = Address { address: port.address.clone(), port: port.published.unwrap_or(0) };
    Ok(question.answer(&port))
}

/// `exec`: prepares it. The client starts it, because it has the terminal.
pub async fn exec(world: &World, request: Exec) -> Result<Response> {
    if request.command.is_empty() {
        return Err(Failure::invalid("There is no command to run"));
    }
    let opened = open_name(world, &request.project).await?;
    let question = Question::new(world, opened, Vec::new());
    let which = Which::WithOneOffs;
    let container =
        question.subject().container(&request.service, which, false, request.index).await?;
    let env = resolved(&request.env, &request.project.environment);
    let options = ExecOptions {
        user: request.user.unwrap_or_default(),
        privileged: request.privileged,
        tty: request.tty,
        attach_stdin: !request.detach,
        attach_stdout: !request.detach,
        attach_stderr: !request.detach,
        env,
        working_dir: request.workdir.unwrap_or_default(),
        cmd: Some(request.command),
        ..ExecOptions::default()
    };
    let exec = world.docker.create_exec(&container.id, &options).await?;
    Ok(question.answer(&Ready { exec, container: container.id.clone() }))
}

/// Variables that have only a name get the value from the shell. Without one, a container does not
/// have them either.
pub fn resolved(variables: &[String], environment: &BTreeMap<String, String>) -> Vec<String> {
    let resolve = |variable: &String| match variable.contains('=') {
        true => variable.clone(),
        false => match environment.get(variable) {
            Some(value) => format!("{variable}={value}"),
            None => variable.clone(),
        },
    };
    variables.iter().map(resolve).collect()
}

/// All projects, with everything that people want to see at once. If this `goes_on`, there is a new
/// list after each change.
pub async fn projects(world: World, operations: Rc<Operations>, goes_on: bool) -> Result<Response> {
    let filters = json!({"type": ["container"], "label": [labels::PROJECT]});
    let docker = world.docker.clone();
    let all = operations.clone();
    let make = move || {
        let (world, operations) = (world.clone(), operations.clone());
        async move { summaries(&world, &operations).await }
    };
    list(docker, all, filters, goes_on, make).await
}

async fn summaries(world: &World, operations: &Operations) -> docker::Result<Vec<Summary>> {
    let mut projects: BTreeMap<String, Vec<Found>> = BTreeMap::new();
    let filters = [(labels::PROJECT, String::new()), (labels::HASH, String::new())];
    for container in world.docker.containers(&filters, true).await? {
        let name = container.label(labels::PROJECT).to_string();
        projects.entry(name).or_default().push(Rc::new(container));
    }
    // A project whose containers do not exist yet is on its way.
    for name in operations.projects(&world.docker) {
        projects.entry(name).or_default();
    }
    let summaries = projects.iter().map(|(name, containers)| async move {
        Ok(Summary {
            name: name.clone(),
            status: status(containers),
            // Its name can be another one than the files say.
            files: files(containers)
                .and_then(|files| world.places.describe(&files))
                .map(|files| Reference { name: Some(name.clone()), ..files }),
            containers: describe(world, containers).await?,
            operations: operations.of_project(&world.docker, name),
        })
    });
    try_join_all(summaries).await
}

/// `exited(1), running(2)`
fn status(containers: &[Found]) -> String {
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for container in containers {
        *counts.entry(container.state_name()).or_default() += 1;
    }
    let counts = counts.iter().map(|(state, count)| format!("{state}({count})"));
    counts.collect::<Vec<_>>().join(", ")
}

/// Where a project comes from, as its containers say. The newest one knows best.
pub struct Origin {
    pub folder: String,
    pub files: Vec<String>,
    pub env_files: Vec<String>,
}

fn files(containers: &[Found]) -> Option<Origin> {
    let newest = containers.iter().max_by_key(|container| container.created)?;
    let list = |label: &str| -> Vec<String> {
        let files = newest.label(label).split(',').filter(|file| !file.is_empty());
        files.map(Into::into).collect()
    };
    let folder = newest.label(labels::FOLDER).to_string();
    let files = list(labels::FILES);
    (!folder.is_empty() && !files.is_empty()).then(|| Origin {
        folder,
        files,
        env_files: list(labels::ENVIRONMENT_FILE),
    })
}
