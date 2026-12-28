//! `run`: makes a container for a single command. The services that it depends on start first.

use super::create::{Containers, Creator, Purpose};
use super::images;
use super::inject::inject;
use super::labels::{self, Labelled, Row};
use super::mounts;
use super::plan::Phase;
use super::report::Context;
use super::subject::{Subject, Which};
use super::up::{self, Creation};
use super::{hooks, waits};
use crate::docker::{Events, Result, failure};
use crate::env_file::Variables;
use crate::load;
use crate::project::{Command, Follow, Project, Service, ServiceVolume, words};
use futures::stream::StreamExt;
use serde_json::json;
use std::cell::RefCell;
use std::collections::BTreeSet;
use wci_api::projects::{Kind, Run, What};

/// How many letters of its number are in the name of a container.
const SHORT: usize = 12;

/// Makes the service what the flags say. `volumes` are those of `--volume`, and `variables` those
/// of `--env-from-file`.
pub fn adapt(
    project: &mut Project,
    request: &Run,
    volumes: Vec<ServiceVolume>,
    variables: Variables,
) -> Result<()> {
    let name = &request.service;
    if request.no_deps {
        project.select(std::slice::from_ref(name), Follow::Nothing)?;
    }
    project.service(name)?;
    let environment = variables_of(request, variables, &project.environment);
    let service = project.services.get_mut(name).expect("it is there");
    service.set_count(1);
    service.restart.clear();
    if let Some(deploy) = &mut service.deploy {
        deploy.restart_policy = None;
    }
    service.workload.tty = request.tty.unwrap_or(true);
    service.workload.stdin_open = request.interactive.unwrap_or(true);
    if request.service_ports && !request.publish.is_empty() {
        return Err(failure("--service-ports and --publish are incompatible"));
    }
    if !request.service_ports {
        service.workload.ports.clear();
        for text in &request.publish {
            service.workload.ports.extend(load::ports(text).map_err(failure)?);
        }
    }

    let container = &mut service.container;
    container.volumes.extend(volumes);
    if let Some(entrypoint) = &request.entrypoint {
        let (words, _) = words::split(entrypoint).map_err(failure)?;
        container.entrypoint = Command(Some(words));
        container.command = Command(Some(Vec::new()));
    }
    if !request.command.is_empty() {
        container.command = Command(Some(request.command.clone()));
    }
    for (new, own) in
        [(&request.user, &mut container.user), (&request.workdir, &mut container.working_dir)]
    {
        if let Some(new) = new.as_ref().filter(|new| !new.is_empty()) {
            *own = new.clone();
        }
    }
    container.cap_add.extend(request.cap_add.iter().cloned());
    container.cap_drop.retain(|name| !request.cap_add.contains(name));
    container.cap_drop.extend(request.cap_drop.iter().cloned());
    container.cap_add.retain(|name| !request.cap_drop.contains(name));
    for label in &request.label {
        let (key, value) =
            label.split_once('=').ok_or_else(|| failure("label must be set as KEY=VALUE"))?;
        container.labels.insert(key.into(), value.into());
    }
    for (name, value) in environment {
        container.environment.0.insert(name, Some(value));
    }
    Ok(())
}

/// The variables of `--env`, and then those of the files. A name alone takes the value of the shell.
fn variables_of(request: &Run, files: Variables, shell: &Variables) -> Variables {
    let mut found = given(request, shell);
    load::add_missing(&mut found, files);
    found
}

/// The variables of `--env`.
pub fn given(request: &Run, shell: &Variables) -> Variables {
    let pairs = request.env.iter().filter_map(|text| match text.split_once('=') {
        Some((name, value)) => Some((name.to_string(), value.to_string())),
        None => Some((text.clone(), shell.get(text)?.clone())),
    });
    pairs.collect()
}

/// `project` has been adapted.
pub async fn run(context: &Context, mut project: Project, request: &Run) -> Result<i64> {
    let name = &request.service;
    if project.jobs.contains_key(name) || project.disabled_jobs.contains_key(name) {
        let version = context.docker.version().await?.api_version;
        context.warn(format!(
            "jobs are not supported by the engine: this version of the engine (API version \
             {version}) predates jobs: running {name:?} as a one-off service"
        ));
    }
    let creation = Creation::from(request);
    start_dependencies(context, &project, name, &creation).await?;
    up::apply(&mut project, &creation)?;
    up::mount_api_socket(&mut project);
    // The images of the others are there by now.
    for (_, other) in project.services.iter_mut().filter(|(other, _)| *other != name) {
        other.container.pull_policy.clear();
    }
    let labels = RefCell::new(images::prepare(context, &mut project, &creation).await?.labels);

    let slug = context.docker.random_id(32);
    let own = request.name.clone().filter(|name| !name.is_empty());
    let container_name = own.unwrap_or_else(|| {
        project.usual_name(name, &format!("run{}{}", project.separator(), &slug[..SHORT]))
    });
    let subject = Subject::new(context, &project, &[]);
    let service = &Service { container_name, ..project.services[name].clone() };
    let container_name = &service.container_name;
    let containers = subject.containers(Which::WithoutOneOffs, true, &[]).await?;
    if !request.no_deps {
        waits::dependencies(context, &project, name, service.dependencies(), &containers).await?;
    }
    for warning in mounts::warnings(&project, name, service) {
        context.warn(warning);
    }
    let mut others = Containers::new();
    for container in containers {
        others.entry(container.service().into()).or_default().push(container);
    }

    let purpose = Purpose {
        name: container_name.clone(),
        labels: [(labels::SLUG.into(), slug)].into(),
        is_one_off: true,
        has_input: request.interactive.unwrap_or(true),
        removes_itself: request.rm,
        has_aliases: request.use_aliases,
        ..Purpose::default()
    };
    let creator = Creator { context, project: &project, labels: &labels };
    let row = Row { service: Some(name.clone()), ..Row::new(Kind::Container, container_name) };
    context.working(&row, "Creating");
    let created = creator.container(name, service, purpose, None, &others).await;
    let container = created.inspect_err(|error| context.failed(&row, &error.message))?;
    context.done(&row, "Created");
    inject(context, &project, name, service, &container.id).await?;

    // Nobody waits for the client, so that others can go on.
    context.finish_changes();
    let news = match service.post_start.is_empty() {
        true => None,
        false => Some(starts_of(context, &container.id).await?),
    };
    context.tell(What::Ready { container: container.id.clone(), name: container_name.clone() });
    if request.detach {
        context.docker.start(&container.id).await?;
    }
    if let Some(news) = news
        && has_started(news).await?
    {
        for hook in &service.post_start {
            hooks::run(context, &container, hook, false).await?;
        }
    }
    Ok(0)
}

/// Starts all other services of the project. That also creates its networks and volumes.
async fn start_dependencies(
    context: &Context,
    project: &Project,
    name: &str,
    creation: &Creation,
) -> Result<()> {
    let mut others = project.clone();
    let names: BTreeSet<String> =
        project.services.keys().filter(|other| *other != name).cloned().collect();
    others.keep(&names);
    let prepared = up::prepare(context, others, creation).await?;
    let worker = prepared.worker(context);
    worker.run(&[Phase::Create]).await?;
    worker.run(&[Phase::Start]).await
}

/// The events that say whether a container starts, from now on.
async fn starts_of(context: &Context, container: &str) -> Result<Events> {
    let since = context.docker.time().await?;
    let filters = json!({
        "type": ["container"],
        "container": [container],
        "event": ["start", "destroy"],
    });
    context.docker.events(filters, Some(since), None).await
}

async fn has_started(mut news: Events) -> Result<bool> {
    let first = news.next().await.transpose()?;
    Ok(first.is_some_and(|event| event.action == "start"))
}

impl From<&Run> for Creation {
    fn from(run: &Run) -> Creation {
        let replace = up::replace(false, run.no_recreate);
        Creation {
            starts: true,
            builds: run.build,
            pull: run.pull.clone().filter(|policy| !policy.is_empty()),
            is_quiet: run.quiet_pull,
            replace,
            replace_others: replace,
            removes_orphans: run.remove_orphans,
            ..Creation::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapted(request: Run) -> Service {
        let mut project = Project::default();
        project.environment.insert("SHELL_NAME".into(), "from the shell".into());
        let mut service = Service { restart: "always".into(), ..Service::default() };
        service.container.command = Command(Some(vec!["serve".into()]));
        service.container.cap_drop = vec!["ALL".into(), "CHOWN".into()];
        service.workload.ports = load::ports("80:80").unwrap();
        project.services.insert("web".into(), service);
        let request = Run { service: "web".into(), ..request };
        let files = [("A".to_string(), "file".to_string()), ("B".into(), "file".into())];
        adapt(&mut project, &request, Vec::new(), files.into()).unwrap();
        project.services.remove("web").unwrap()
    }

    #[test]
    fn has_no_ports_and_no_restarts() {
        let service = adapted(Run::default());
        assert_eq!((service.workload.ports.len(), service.restart.as_str()), (0, ""));
        assert_eq!(service.container.command.0.unwrap(), ["serve"]);
        assert!(service.workload.tty && service.workload.stdin_open);
        let service = adapted(Run { publish: vec!["8080-8081:80-81".into()], ..Run::default() });
        assert_eq!(service.workload.ports.len(), 2);
        assert_eq!(service.workload.ports[1].published, "8081");
        let service = adapted(Run { service_ports: true, ..Run::default() });
        assert_eq!(service.workload.ports.len(), 1);
    }

    #[test]
    fn a_new_entry_point_forgets_the_old_command() {
        let entrypoint = Some("sh -c 'echo 1'".to_string());
        let service = adapted(Run { entrypoint: entrypoint.clone(), ..Run::default() });
        assert_eq!(service.container.entrypoint.0.unwrap(), ["sh", "-c", "echo 1"]);
        assert_eq!(service.container.command.0.unwrap(), Vec::<String>::new());
        let command = vec!["x".to_string()];
        let service = adapted(Run { entrypoint, command: command.clone(), ..Run::default() });
        assert_eq!(service.container.command.0.unwrap(), command);
    }

    #[test]
    fn variables_have_an_order() {
        let env = ["A=flag", "SHELL_NAME", "NOT_THERE"].map(String::from).to_vec();
        let service = adapted(Run { env, ..Run::default() });
        let found: Vec<_> = service.container.environment.0.into_iter().collect();
        let pair = |name: &str, value: &str| (name.to_string(), Some(value.to_string()));
        assert_eq!(
            found,
            [pair("A", "flag"), pair("B", "file"), pair("SHELL_NAME", "from the shell")]
        );
    }

    #[test]
    fn capabilities_are_in_one_list_only() {
        let service = adapted(Run {
            cap_add: vec!["CHOWN".into(), "KILL".into()],
            cap_drop: vec!["KILL".into()],
            ..Run::default()
        });
        assert_eq!(service.container.cap_add, ["CHOWN"]);
        assert_eq!(service.container.cap_drop, ["ALL", "KILL"]);
    }
}
