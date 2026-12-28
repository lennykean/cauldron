//! `create` and `up`: make a project as its files say.

use super::create::Creator;
use super::images::{self, Images};
use super::labels::{JOB_RUN, Labelled};
use super::mounts;
use super::plan::{self, Action, Group, Phase, Plan, Replace, ServiceLabels, outdated_volumes};
use super::report::{Context, INTERRUPTED};
use super::session::{self, OnExit};
use super::state::{self, State};
use super::subject::{Subject, Which};
use super::waits;
use super::watch::Watcher;
use super::work::Worker;
use crate::docker::{Result, failure};
use crate::env_file::Variables;
use crate::load::is_on;
use crate::project::{Follow, Job, Project, Service, ServiceVolume};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use wci_api::containers::ContainerState;
use wci_api::projects::{Create, Up};

/// What `up` says if there is nothing to watch.
const SEE: &str = "see https://docs.docker.com/compose/how-tos/file-watch/";

/// How to make the containers. `create`, `up` and `scale` have this in common.
#[derive(Clone, Debug, Default)]
pub struct Creation {
    /// The services that somebody has named. All if there are none.
    pub services: Vec<String>,
    pub starts: bool,
    pub builds: bool,
    pub never_builds: bool,
    /// Instead of the `pull_policy` of the services.
    pub pull: Option<String>,
    pub is_quiet: bool,
    pub replace: Replace,
    pub replace_others: Replace,
    /// Whether new containers get empty anonymous volumes.
    pub renews_volumes: bool,
    pub removes_orphans: bool,
    /// How many containers a service gets.
    pub scale: BTreeMap<String, i64>,
    /// Whether a new service only waits for its own image, and not for those of all others.
    pub is_early: bool,
}

impl From<&Create> for Creation {
    fn from(create: &Create) -> Creation {
        Creation {
            services: create.services.clone(),
            builds: create.build,
            never_builds: create.no_build,
            pull: create.pull.clone(),
            is_quiet: create.quiet_pull,
            replace: replace(create.force_recreate, create.no_recreate),
            replace_others: replace(false, create.no_recreate),
            removes_orphans: create.remove_orphans,
            scale: create.scale.clone(),
            ..Creation::default()
        }
    }
}

impl From<&Up> for Creation {
    fn from(up: &Up) -> Creation {
        Creation {
            services: up.services.clone(),
            starts: !up.no_start,
            builds: up.build,
            never_builds: up.no_build,
            pull: up.pull.clone(),
            is_quiet: up.quiet_pull,
            replace: replace(up.force_recreate || up.renew_anon_volumes, up.no_recreate),
            replace_others: replace(up.always_recreate_deps, up.no_recreate),
            renews_volumes: up.renew_anon_volumes,
            removes_orphans: up.remove_orphans,
            scale: up.scale.clone(),
            is_early: up.early,
        }
    }
}

pub fn replace(all: bool, nothing: bool) -> Replace {
    match (nothing, all) {
        (true, _) => Replace::Nothing,
        (false, true) => Replace::All,
        (false, false) => Replace::Changed,
    }
}

/// Everything that is known before something changes.
pub struct Prepared {
    pub project: Project,
    pub labels: RefCell<ServiceLabels>,
    pub state: State,
    pub plan: Plan,
}

/// Downloads images, looks at what is there, and makes a plan.
pub async fn prepare(
    context: &Context,
    mut project: Project,
    creation: &Creation,
) -> Result<Prepared> {
    refuse_unsupported(&project)?;
    let removes_orphans =
        creation.removes_orphans || is_on(&project.environment, "COMPOSE_REMOVE_ORPHANS");
    let ignores_orphans = is_on(&project.environment, "COMPOSE_IGNORE_ORPHANS");
    if removes_orphans && ignores_orphans {
        return Err(failure("cannot combine COMPOSE_IGNORE_ORPHANS and --remove-orphans"));
    }
    apply(&mut project, creation)?;
    let Images { labels, later } = images::prepare(context, &mut project, creation).await?;
    mount_api_socket(&mut project);

    let state = state::observe(&context.docker, &project, true).await?;
    let services = project.services.iter().filter(|(_, service)| service.count() > 0);
    let warnings = services.flat_map(|(name, service)| mounts::warnings(&project, name, service));
    for warning in state::warnings(&project, &state).into_iter().chain(warnings) {
        context.warn(warning);
    }
    if !removes_orphans && !ignores_orphans {
        warn_about_orphans(context, &state);
    }

    let mut replaced_volumes = BTreeSet::new();
    for key in outdated_volumes(&project, &state) {
        let name = &project.volumes[&key].name;
        let question = format!(
            "Volume {name:?} exists but doesn't match configuration in compose file. Recreate \
             (data will be lost)?"
        );
        if context.ask(question, false).await {
            replaced_volumes.insert(key);
        }
    }
    let options = plan::Options {
        creates: true,
        starts: creation.starts,
        services: creation.services.clone(),
        replace: creation.replace,
        replace_others: creation.replace_others,
        keeps_volumes: !creation.renews_volumes,
        removes_orphans,
        replaced_volumes,
        later,
    };
    let plan = plan::plan(&project, &labels, &state, &options)?;
    for warning in &plan.warnings {
        context.warn(warning);
    }
    if creation.starts {
        keep_what_has_no_port(context, &project, &plan)?;
    }
    show_running(context, &project, &state, &plan);
    Ok(Prepared { project, labels: RefCell::new(labels), state, plan })
}

/// Refuses to replace a container that runs with one that could not start, because somebody else has
/// its port. Docker Compose finds out when the old one is gone. This way, everything stays as it is.
fn keep_what_has_no_port(context: &Context, project: &Project, plan: &Plan) -> Result<()> {
    let stops = plan.steps.iter().filter_map(|step| match &step.action {
        Action::Stop { container } => Some(container),
        _ => None,
    });
    let leaving: Vec<String> = stops.map(|container| container.id.clone()).collect();
    let mut first = None;
    for step in &plan.steps {
        let (Some(Group::Replace(name, _)), Action::Stop { container }) =
            (&step.group, &step.action)
        else {
            continue;
        };
        let Some(service) = project.services.get(name) else { continue };
        if container.state != ContainerState::Running {
            continue;
        }
        let taken = service.workload.ports.iter().find_map(|port| {
            // Of a range, any free one will do.
            let number = port.published.parse().ok().filter(|number| *number > 0)?;
            let address = if port.host_ip.is_empty() { "0.0.0.0" } else { &port.host_ip };
            context.docker.why_port_is_taken(&port.protocol, address, number, &leaving)
        });
        if let Some(reason) = taken {
            let reason = format!("failed to set up container networking: {reason}");
            context.kept(&container.row(), &reason);
            first.get_or_insert(reason);
        }
    }
    first.map_or(Ok(()), |reason| Err(failure(reason)))
}

/// Says so instead of leaving out what the files ask for.
fn refuse_unsupported(project: &Project) -> Result<()> {
    if let Some((name, _)) = project.services.iter().find(|(_, it)| it.provider.is_some()) {
        return Err(failure(format!(
            "service {name:?} has a provider, and that is a program for the PC. This is not \
             supported"
        )));
    }
    if !project.models.is_empty() {
        return Err(failure("models are not supported"));
    }
    Ok(())
}

/// Only `run` starts jobs.
fn look_at_jobs(context: &Context, project: &Project) -> Result<()> {
    let has_schedule =
        |job: &Job| job.triggers.as_ref().is_some_and(|triggers| !triggers.schedule.is_empty());
    let is_manual =
        |job: &Job| job.triggers.as_ref().is_none_or(|triggers| triggers.manual != Some(false));
    let names = |is_wanted: &dyn Fn(&Job) -> bool| {
        let jobs = project.jobs.iter().filter(|(_, job)| is_wanted(job));
        jobs.map(|(name, _)| name.as_str()).collect::<Vec<_>>().join(", ")
    };
    let scheduled = names(&has_schedule);
    if !scheduled.is_empty() {
        return Err(failure(format!("scheduled jobs are not supported: {scheduled}")));
    }
    let manual = names(&is_manual);
    if !manual.is_empty() {
        context
            .warn(format!("jobs are not started by up; trigger them with `compose run`: {manual}"));
    }
    Ok(())
}

/// Changes the project in the ways that the flags ask for.
pub fn apply(project: &mut Project, creation: &Creation) -> Result<()> {
    if let Some(pull) = &creation.pull {
        if !["always", "never", "build", "missing", "if_not_present"].contains(&pull.as_str()) {
            return Err(failure(format!("invalid --pull option {pull:?}")));
        }
        for service in project.services.values_mut() {
            service.container.pull_policy = pull.clone();
        }
    }
    for service in project.services.values_mut() {
        if creation.builds && service.workload.build.is_some() {
            service.container.pull_policy = "build".into();
        }
    }
    set_platforms(project)?;
    for (name, count) in &creation.scale {
        project.service(name)?;
        if let Some(service) = project.services.get_mut(name) {
            service.set_count(*count);
        }
    }
    forget_unresolved(project);
    Ok(())
}

/// Forgets about dependencies that do not matter and that are not there.
pub fn forget_unresolved(project: &mut Project) {
    let names: BTreeSet<String> = project.services.keys().cloned().collect();
    for service in project.services.values_mut() {
        let dependencies = service.dependencies_mut();
        dependencies.retain(|name, dependency| dependency.required.0 || names.contains(name));
    }
}

pub fn set_platforms(project: &mut Project) -> Result<()> {
    for (name, service) in &mut project.services {
        set_platform(name, service, &project.environment)?;
    }
    Ok(())
}

/// An image is built for the platform that it runs on.
fn set_platform(name: &str, service: &mut Service, environment: &Variables) -> Result<()> {
    let Some(build) = &mut service.workload.build else { return Ok(()) };
    let platform = &mut service.container.platform;
    let can_build = |platform: &String| {
        build.platforms.is_empty() || build.platforms.iter().any(|it| it == platform)
    };
    let default = environment.get("DOCKER_DEFAULT_PLATFORM").filter(|it| !it.is_empty());
    if let Some(default) = default
        && platform.is_empty()
    {
        if !can_build(default) {
            return Err(failure(format!(
                "service {name:?} build.platforms does not support value set by \
                 DOCKER_DEFAULT_PLATFORM: {default}"
            )));
        }
        *platform = default.clone();
    }
    if !platform.is_empty() && !can_build(platform) {
        return Err(failure(format!(
            "service {name:?} build configuration does not support platform: {platform}"
        )));
    }
    Ok(())
}

/// `use_api_socket` lets a container use this Docker.
pub fn mount_api_socket(project: &mut Project) {
    const SOCKET: &str = "/var/run/docker.sock";
    for service in project.services.values_mut() {
        let volumes = &mut service.container.volumes;
        if service.container.use_api_socket && !volumes.iter().any(|it| it.target == SOCKET) {
            volumes.push(ServiceVolume {
                kind: "bind".into(),
                source: SOCKET.into(),
                target: SOCKET.into(),
                ..ServiceVolume::default()
            });
        }
    }
}

fn warn_about_orphans(context: &Context, state: &State) {
    // Nobody has forgotten the container of a job.
    let orphans = state.orphans.iter().filter(|orphan| orphan.label(JOB_RUN).is_empty());
    let names: Vec<String> = orphans.map(|orphan| orphan.name()).collect();
    if !names.is_empty() {
        context.warn(format!(
            "Found orphan containers ({}) for this project. If you removed or renamed this service \
             in your compose file, you can run this command with the --remove-orphans flag to clean \
             it up.",
            names.join(", ")
        ));
    }
}

/// Names the containers that run already, and that the plan leaves alone.
fn show_running(context: &Context, project: &Project, state: &State, plan: &Plan) {
    let changed = plan.steps.iter().filter_map(|step| step.action.container());
    let changed: BTreeSet<&str> = changed.map(|container| container.id.as_str()).collect();
    let containers = project.services.keys().filter_map(|name| state.containers.get(name));
    for container in containers.flatten() {
        if container.state == ContainerState::Running && !changed.contains(container.id.as_str()) {
            context.done(&container.row(), "Running");
        }
    }
}

/// `create`, and `up` or `scale` if nobody waits for anything.
pub async fn create(context: &Context, project: Project, creation: &Creation) -> Result<()> {
    let prepared = prepare(context, project, creation).await?;
    let worker = prepared.worker(context);
    worker.run(&[Phase::Create]).await?;
    worker.run(&[Phase::Start]).await
}

impl Prepared {
    pub fn worker<'a>(&'a self, context: &'a Context) -> Worker<'a> {
        let creator = Creator { context, project: &self.project, labels: &self.labels };
        Worker::new(creator, &self.plan, self.state.containers.clone())
    }
}

/// `up`. Returns the exit code of the command.
pub async fn up(context: &Context, mut project: Project, up: &Up) -> Result<i64> {
    check_flags(up)?;
    if project.services.is_empty() && !up.project.all_resources {
        return Err(failure("no service selected"));
    }
    if up.no_deps {
        project.select(&up.services, Follow::Nothing)?;
    }
    if let Some(name) = &up.exit_code_from {
        project.service(name)?;
    }
    look_at_jobs(context, &project)?;
    let creation = Creation::from(up);
    let attach = attached(&project, up)?;
    let wait_timeout = up.wait_timeout.filter(|it| *it > 0).map(Duration::from_secs);
    let mut watched = up.watch.then(|| project.clone());
    if let Some(project) = &mut watched {
        apply(project, &creation)?;
    }

    let prepare = prepare(context, project, &creation);
    let Some(prepared) = context.unless_interrupted(prepare).await else {
        return Ok(INTERRUPTED);
    };
    let prepared = prepared?;
    let mut worker = prepared.worker(context);
    worker.stop_timeout = up.timeout;
    worker.wait_timeout = wait_timeout;
    worker.is_quiet = up.quiet_pull;
    let phases: &[Phase] = match up.early && !up.no_start {
        true => &[Phase::Create, Phase::Start],
        false => &[Phase::Create],
    };
    let Some(result) = context.unless_interrupted(worker.run(phases)).await else {
        return Ok(INTERRUPTED);
    };
    result?;
    if up.no_start {
        return Ok(0);
    }
    if !up.detach {
        let options = session::Options {
            services: up.services.clone(),
            attach,
            on_exit: match () {
                () if up.abort_on_container_failure => OnExit::StopIfFailed,
                () if up.abort_on_container_exit || up.exit_code_from.is_some() => OnExit::Stop,
                () => OnExit::GoOn,
            },
            exit_code_from: up.exit_code_from.clone(),
            waits: up.wait,
            wait_timeout,
            stop_timeout: up.timeout,
        };
        let watcher = match watched {
            Some(project) => {
                let watcher = Watcher::new(context, project, false, SEE);
                let Some(watcher) = context.unless_interrupted(watcher).await else {
                    return Ok(INTERRUPTED);
                };
                Some(watcher?)
            }
            None => None,
        };
        return session::run(context, &prepared.project, &worker, &options, watcher).await;
    }
    let start = async {
        worker.run(&[Phase::Start]).await?;
        context.finish_changes();
        if up.wait { wait(context, &prepared.project, wait_timeout).await } else { Ok(()) }
    };
    match context.unless_interrupted(start).await {
        Some(result) => result.map(|()| 0),
        None => Ok(INTERRUPTED),
    }
}

/// Waits until all services are ready.
pub async fn wait(context: &Context, project: &Project, timeout: Option<Duration>) -> Result<()> {
    let subject = Subject::new(context, project, &[]);
    let containers = subject.containers(Which::WithoutOneOffs, true, &[]).await?;
    waits::everything(context, project, &containers, timeout).await
}

/// The services whose output `up` shows.
fn attached(project: &Project, up: &Up) -> Result<BTreeSet<String>> {
    let mut services: BTreeSet<String> = up.attach.iter().cloned().collect();
    if services.is_empty() {
        let follow = match up.attach_dependencies {
            true => Follow::Dependencies,
            false => Follow::Nothing,
        };
        services = project.with_related(&up.services, follow)?;
        services.retain(|name| project.services[name].attach != Some(false));
    } else {
        let unknown: Vec<&str> = services
            .iter()
            .filter(|name| !project.services.contains_key(*name))
            .map(String::as_str)
            .collect();
        if !unknown.is_empty() {
            return Err(failure(format!(
                "cannot attach to services not included in up: {}",
                unknown.join(", ")
            )));
        }
    }
    services.retain(|name| !up.no_attach.contains(name));
    Ok(services)
}

/// Refuses flags of `create` that contradict each other.
pub fn check_creation(create: &Create) -> Result<()> {
    if create.build && create.no_build {
        return Err(failure("--build and --no-build are incompatible"));
    }
    if create.force_recreate && create.no_recreate {
        return Err(failure("--force-recreate and --no-recreate are incompatible"));
    }
    Ok(())
}

/// The same for `up`.
fn check_flags(up: &Up) -> Result<()> {
    let aborts =
        up.abort_on_container_exit || up.exit_code_from.is_some() && !up.abort_on_container_failure;
    if aborts && up.abort_on_container_failure {
        return Err(failure(
            "--abort-on-container-failure cannot be combined with --abort-on-container-exit",
        ));
    }
    let stays = up.attach_dependencies
        || aborts
        || up.abort_on_container_failure
        || !up.attach.is_empty()
        || up.watch;
    for (is_set, flag) in [(up.wait, "--wait"), (up.detach, "--detach")] {
        if is_set && stays {
            return Err(failure(format!(
                "{flag} cannot be combined with --abort-on-container-exit, \
                 --abort-on-container-failure, --attach, --attach-dependencies or --watch"
            )));
        }
    }
    for (first, second, message) in [
        (up.build, up.no_build, "--build and --no-build are incompatible"),
        (
            up.renew_anon_volumes,
            up.no_recreate,
            "--no-recreate and --renew-anon-volumes are incompatible",
        ),
        (up.force_recreate, up.no_recreate, "--force-recreate and --no-recreate are incompatible"),
        (
            up.always_recreate_deps,
            up.no_recreate,
            "--always-recreate-deps and --no-recreate are incompatible",
        ),
        (up.no_build, up.watch, "--no-build and --watch are incompatible"),
        (
            !up.attach.is_empty(),
            up.attach_dependencies,
            "cannot combine --attach and --attach-dependencies",
        ),
        (up.early, !up.detach, "early only works with detach"),
    ] {
        if first && second {
            return Err(failure(message));
        }
    }
    Ok(())
}
