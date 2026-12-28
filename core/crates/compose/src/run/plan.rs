//! Decides what has to happen so that a project is as its files say.
//!
//! A plan is a list of small steps. Each one names the steps that have to be done before it, and
//! everything else can happen at the same time. Making a plan changes nothing.

use super::images::{self, Later, Need};
use super::labels::{self, Labelled};
use super::state::{Existing, Found, State};
use super::{build, share};
use crate::docker::{Result, failure};
use crate::project::{Dependency, Project, Service, Texts};
use std::collections::{BTreeMap, BTreeSet};
use wci_api::containers::ContainerState;

/// The number of a step in its plan.
pub type Id = usize;

#[derive(Clone, Debug, Default)]
pub struct Plan {
    pub steps: Vec<Step>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Step {
    pub action: Action,
    pub after: Vec<Id>,
    /// Usually, nothing starts before everything has been created.
    pub phase: Phase,
    pub group: Option<Group>,
    /// Whether the plan goes on if this fails.
    pub is_optional: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Create,
    Start,
}

/// Steps that people see as one: how a container of a service gets replaced, or how it starts.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Group {
    Replace(String, u32),
    Start(String, u32),
}

#[derive(Clone, Debug)]
pub enum Action {
    /// Downloads an image that only new containers wait for.
    Pull {
        need: Need,
    },
    /// Builds the images of services that have no containers yet.
    Build {
        services: BTreeSet<String>,
    },
    /// Networks and volumes have the names from the files here. `name` is the real one.
    CreateNetwork {
        key: String,
    },
    RemoveNetwork {
        name: String,
    },
    Disconnect {
        container: Found,
        network: String,
    },
    Connect {
        container: Found,
        network: String,
    },
    CreateVolume {
        key: String,
    },
    RemoveVolume {
        name: String,
    },
    /// Takes over the anonymous volumes of another container.
    CreateContainer {
        service: String,
        number: u32,
        name: String,
        inherits: Option<Found>,
    },
    /// Creates a container that runs a `pre_start` hook.
    CreateHook {
        service: String,
        index: usize,
    },
    /// With the service, its secrets and configs are put into the container first.
    Start {
        target: Target,
        service: Option<String>,
    },
    Stop {
        container: Found,
    },
    Remove {
        container: Found,
        volumes: bool,
    },
    /// Gives a container that another step has created its final name.
    Rename {
        created: Id,
        service: String,
        name: String,
    },
    Wait {
        service: String,
        condition: String,
    },
    /// The hooks of a service.
    PreStart {
        service: String,
    },
    PostStart {
        service: String,
        target: Target,
    },
    PreStop {
        service: String,
        container: Found,
    },
}

impl Action {
    /// The container that this changes, if it is there already.
    pub fn container(&self) -> Option<&Found> {
        match self {
            Action::Disconnect { container, .. }
            | Action::Connect { container, .. }
            | Action::Stop { container }
            | Action::Remove { container, .. }
            | Action::PreStop { container, .. }
            | Action::Start { target: Target::Existing(container), .. }
            | Action::PostStart { target: Target::Existing(container), .. } => Some(container),
            _ => None,
        }
    }
}

/// A container that is there already, or one that a step creates.
#[derive(Clone, Debug)]
pub enum Target {
    Existing(Found),
    Created(Id),
}

/// Which containers get replaced.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Replace {
    #[default]
    Changed,
    All,
    Nothing,
}

#[derive(Clone, Debug, Default)]
pub struct Options {
    /// Whether to create, replace and remove things.
    pub creates: bool,
    pub starts: bool,
    /// The services that somebody has named. All if there are none.
    pub services: Vec<String>,
    pub replace: Replace,
    /// The same for the services that nobody has named.
    pub replace_others: Replace,
    /// Whether new containers get the anonymous volumes of the old ones.
    pub keeps_volumes: bool,
    pub removes_orphans: bool,
    /// The volumes that people allow to delete, because their settings have changed.
    pub replaced_volumes: BTreeSet<String>,
    /// The images that are not there yet. No service that has containers needs them.
    pub later: Later,
}

/// The labels of each service that are not in its files.
pub type ServiceLabels = BTreeMap<String, Texts>;

/// The volumes that have to be deleted before they can get their new settings.
pub fn outdated_volumes(project: &Project, state: &State) -> Vec<String> {
    let volumes = project.volumes.iter().filter(|(_, volume)| !volume.external);
    let outdated = volumes.filter(|(key, volume)| {
        state.volumes.get(*key).is_some_and(|existing| {
            is_outdated(existing, &volume.hash())
                && existing.name == volume.name
                && held(project, state, &users_of_volume(project, key)).is_empty()
        })
    });
    outdated.map(|(key, _)| key.clone()).collect()
}

/// Without a hash, nobody knows whether something has changed or was made like this on purpose.
fn is_outdated(existing: &Existing, hash: &str) -> bool {
    !existing.hash.is_empty() && existing.hash != hash
}

/// The ones that are not part of this command, but have containers.
fn held(project: &Project, state: &State, services: &BTreeSet<String>) -> Vec<String> {
    let is_held = |name: &&String| {
        project.disabled_services.contains_key(*name)
            && state.containers.get(*name).is_some_and(|containers| !containers.is_empty())
    };
    services.iter().filter(is_held).cloned().collect()
}

fn all_services(project: &Project) -> impl Iterator<Item = (&String, &Service)> {
    project.services.iter().chain(&project.disabled_services)
}

fn users_of_network(project: &Project, key: &str) -> BTreeSet<String> {
    let users =
        all_services(project).filter(|(_, service)| service.container.networks.contains_key(key));
    users.map(|(name, _)| name.clone()).collect()
}

/// The services that mount a volume, also through `volumes_from`.
pub fn users_of_volume(project: &Project, key: &str) -> BTreeSet<String> {
    let mounts = |service: &Service| service.container.volumes.iter().any(|it| it.source == key);
    let direct = all_services(project).filter(|(_, service)| mounts(service));
    let mut users: BTreeSet<String> = direct.map(|(name, _)| name.clone()).collect();
    loop {
        let more: Vec<String> = all_services(project)
            .filter(|(name, service)| {
                !users.contains(*name)
                    && share::volume_services(service).any(|source| users.contains(source))
            })
            .map(|(name, _)| name.clone())
            .collect();
        if more.is_empty() {
            return users;
        }
        users.extend(more);
    }
}

/// Everything in a plan needs memory, and `scale` can be any number.
const MOST_CONTAINERS: i64 = 10_000;

pub fn plan(
    project: &Project,
    labels: &ServiceLabels,
    state: &State,
    options: &Options,
) -> Result<Plan> {
    let mut planner = Planner {
        project,
        labels,
        options,
        before: state,
        containers: state.containers.clone(),
        volume_names: state
            .volumes
            .iter()
            .map(|(key, volume)| (key.clone(), volume.name.clone()))
            .collect(),
        plan: Plan::default(),
        images: BTreeMap::new(),
        networks: BTreeMap::new(),
        volumes: BTreeMap::new(),
        services: BTreeMap::new(),
        made: BTreeMap::new(),
        hooks: BTreeMap::new(),
        ends: BTreeMap::new(),
        waits: BTreeMap::new(),
        stops: BTreeMap::new(),
        connects: BTreeMap::new(),
        removed: BTreeSet::new(),
        replaced: BTreeSet::new(),
    };
    let order = project.in_order();
    if options.creates {
        let counts = project.services.values().map(|service| service.count().max(0));
        let count = counts.fold(0, i64::saturating_add);
        if count > MOST_CONTAINERS {
            let message =
                format!("{count} containers are too many. The limit is {MOST_CONTAINERS}");
            return Err(failure(message));
        }
        planner.plan.warnings.extend(state.leftovers.iter().cloned());
        planner.plan_images();
        planner.plan_networks();
        planner.plan_volumes();
        for name in &order {
            planner.plan_containers(name)?;
        }
        if options.removes_orphans {
            for container in &state.orphans {
                planner.remove(container, false);
            }
        }
    }
    if options.starts {
        let off = stay_off(project, state, &options.services);
        for name in order.iter().filter(|name| !off.contains(**name)) {
            planner.plan_start(name)?;
        }
    }
    Ok(planner.plan)
}

/// The services with `start: on-demand` that nobody needs now. They get containers, but those do not
/// start.
fn stay_off<'a>(project: &'a Project, state: &State, named: &[String]) -> BTreeSet<&'a str> {
    let runs = |name: &str| {
        let containers = state.containers.get(name).into_iter().flatten();
        containers.into_iter().any(|container| container.state == ContainerState::Running)
    };
    let rest = project.on_demand.iter().filter(|name| !named.contains(name) && !runs(name));
    let mut off: BTreeSet<&str> = rest.map(String::as_str).collect();
    loop {
        // Others can wait until one is healthy, for example. That only works if it runs.
        let waiting = project.services.iter().filter(|(name, _)| !off.contains(name.as_str()));
        let wanted: Vec<&str> = waiting
            .flat_map(|(_, service)| service.dependencies())
            .filter(|(name, dependency)| {
                dependency.condition != "service_started" && off.contains(name.as_str())
            })
            .map(|(name, _)| name.as_str())
            .collect();
        if wanted.is_empty() {
            return off;
        }
        off.retain(|name| !wanted.contains(name));
    }
}

struct Planner<'a> {
    project: &'a Project,
    labels: &'a ServiceLabels,
    options: &'a Options,
    before: &'a State,
    /// By service, without those that are removed together with a volume.
    containers: BTreeMap<String, Vec<Found>>,
    volume_names: BTreeMap<String, String>,
    plan: Plan,
    /// The steps that download or build the images of a service.
    images: BTreeMap<String, Vec<Id>>,
    /// The steps that create networks and volumes.
    networks: BTreeMap<String, Id>,
    volumes: BTreeMap<String, Id>,
    /// The last step for the containers of a service, as long as nothing starts.
    services: BTreeMap<String, Id>,
    /// The steps after which a container is there, by service and number.
    made: BTreeMap<String, BTreeMap<u32, Made>>,
    /// The steps that create the containers of `pre_start` hooks.
    hooks: BTreeMap<String, Vec<Id>>,
    /// The steps after which a service has started.
    ends: BTreeMap<String, Vec<Id>>,
    waits: BTreeMap<(String, String), Id>,
    /// By the ID of the container.
    stops: BTreeMap<String, Id>,
    connects: BTreeMap<String, Vec<Id>>,
    removed: BTreeSet<String>,
    /// The services that lose a container, and get another one for it.
    replaced: BTreeSet<String>,
}

#[derive(Clone, Copy)]
struct Made {
    last: Id,
    /// The step that creates the container. Nothing if a step only starts it.
    created: Option<Id>,
}

/// A container that has to start.
struct Start {
    number: u32,
    target: Target,
    after: Option<Id>,
}

impl Planner<'_> {
    fn add(&mut self, action: Action, after: &[Id]) -> Id {
        self.add_to(None, action, after)
    }

    fn add_to(&mut self, group: Option<Group>, action: Action, after: &[Id]) -> Id {
        let mut different: Vec<Id> = Vec::new();
        for id in after {
            if !different.contains(id) {
                different.push(*id);
            }
        }
        let phase = Phase::Create;
        self.plan.steps.push(Step { action, after: different, phase, group, is_optional: false });
        self.plan.steps.len() - 1
    }

    /// Adds a step that belongs to the start of a service.
    fn add_start(&mut self, group: Option<Group>, action: Action, after: &[Id]) -> Id {
        let id = self.add_to(group, action, after);
        self.plan.steps[id].phase = Phase::Start;
        id
    }

    fn warn_about_users(&mut self, kind: &str, name: &str, users: &[String]) {
        self.plan.warnings.push(format!(
            "{kind} {name:?} config has changed but it is still used by {}, outside the current \
             service selection: not recreated. Run the command on the whole project to apply the \
             change",
            users.join(", ")
        ));
    }

    fn containers_of(&self, services: &BTreeSet<String>) -> Vec<Found> {
        let containers = services.iter().filter_map(|name| self.containers.get(name));
        containers.flatten().cloned().collect()
    }

    fn plan_images(&mut self) {
        let (project, options) = (self.project, self.options);
        for need in &options.later.downloads {
            let id = self.add(Action::Pull { need: need.clone() }, &[]);
            self.wait_for_images(id, &[need.image.clone()].into());
        }
        for services in &options.later.builds {
            let id = self.add(Action::Build { services: services.clone() }, &[]);
            self.wait_for_images(id, &build::images_of(project, services));
        }
    }

    /// A step makes these images, so the services that have them come after it.
    fn wait_for_images(&mut self, step: Id, images: &BTreeSet<String>) {
        let project = self.project;
        for (name, service) in &project.services {
            if images.iter().any(|image| images::uses(project, name, service, image)) {
                self.images.entry(name.clone()).or_default().push(step);
            }
        }
    }

    fn plan_networks(&mut self) {
        let project = self.project;
        let mut outdated = Vec::new();
        for (key, network) in project.networks.iter().filter(|(_, network)| !network.external) {
            let Some(existing) = self.before.networks.get(key) else {
                let id = self.add(Action::CreateNetwork { key: key.clone() }, &[]);
                self.networks.insert(key.clone(), id);
                continue;
            };
            if !is_outdated(existing, &network.hash()) {
                continue;
            }
            let users = held(project, self.before, &users_of_network(project, key));
            if existing.name == network.name && !users.is_empty() {
                self.warn_about_users("network", &network.name, &users);
            } else {
                outdated.push((key, existing));
            }
        }
        for (key, existing) in outdated {
            self.replace_network(key, existing);
        }
    }

    /// Networks have no data, so nobody is asked. The containers stay the same ones.
    fn replace_network(&mut self, key: &str, existing: &Existing) {
        let name = &self.project.networks[key].name;
        let is_renamed = existing.name != *name;
        let users = users_of_network(self.project, key);
        let services = self.project.services.keys();
        let users = services.filter(|name| users.contains(*name)).cloned().collect();
        let containers = self.containers_of(&users);
        let mut disconnects = Vec::new();
        for container in &containers {
            let stop = self.stop(container);
            let action =
                Action::Disconnect { container: container.clone(), network: existing.name.clone() };
            disconnects.push(self.add(action, &[stop]));
        }
        let remove = self.add(Action::RemoveNetwork { name: existing.name.clone() }, &disconnects);
        // Under its new name, the network does not need the old one to be gone.
        self.plan.steps[remove].is_optional = is_renamed;
        let after = if is_renamed { vec![] } else { vec![remove] };
        let create = self.add(Action::CreateNetwork { key: key.into() }, &after);
        self.networks.insert(key.into(), create);
        for (container, disconnect) in containers.iter().zip(disconnects) {
            let action = Action::Connect { container: container.clone(), network: name.clone() };
            let after = if is_renamed { vec![create, disconnect] } else { vec![create] };
            let connect = self.add(action, &after);
            self.connects.entry(container.id.clone()).or_default().push(connect);
        }
    }

    fn plan_volumes(&mut self) {
        let project = self.project;
        let mut outdated = Vec::new();
        for (key, volume) in project.volumes.iter().filter(|(_, volume)| !volume.external) {
            let existing = self.before.volumes.get(key);
            if let Some(existing) = existing {
                if !is_outdated(existing, &volume.hash()) {
                    continue;
                }
                if existing.name == volume.name {
                    let users = held(project, self.before, &users_of_volume(project, key));
                    if !users.is_empty() {
                        self.warn_about_users("volume", &volume.name, &users);
                    } else if self.options.replaced_volumes.contains(key) {
                        outdated.push(key.clone());
                    }
                    continue;
                }
                // The old volume keeps its data. With its new name, the containers do not fit.
                self.volume_names.insert(key.clone(), volume.name.clone());
            }
            let id = self.add(Action::CreateVolume { key: key.clone() }, &[]);
            self.volumes.insert(key.clone(), id);
        }
        if !outdated.is_empty() {
            self.replace_volumes(&outdated);
        }
    }

    /// Docker only removes volumes that no container mentions.
    fn replace_volumes(&mut self, keys: &[String]) {
        let project = self.project;
        let users = keys.iter().flat_map(|key| users_of_volume(project, key));
        let users: BTreeSet<String> =
            users.filter(|name| project.services.contains_key(name)).collect();
        let containers = self.containers_of(&users);
        let removes: Vec<Id> = containers.iter().map(|it| self.remove(it, false)).collect();
        for key in keys {
            let name = self.volume_names[key].clone();
            let remove = self.add(Action::RemoveVolume { name }, &removes);
            let create = self.add(Action::CreateVolume { key: key.clone() }, &[remove]);
            self.volumes.insert(key.clone(), create);
        }
        for name in users {
            self.containers.insert(name.clone(), Vec::new());
            self.replaced.insert(name);
        }
    }

    /// Stops a container, after the hooks of its service. This happens only once.
    fn stop(&mut self, container: &Found) -> Id {
        if let Some(stop) = self.stops.get(&container.id) {
            return *stop;
        }
        let hooks = self.pre_stop(None, container, &[]);
        let action = Action::Stop { container: container.clone() };
        let stop = self.add(action, hooks.as_slice());
        self.stops.insert(container.id.clone(), stop);
        stop
    }

    fn pre_stop(&mut self, group: Option<Group>, container: &Found, after: &[Id]) -> Option<Id> {
        let name = container.service().to_string();
        let service = self.project.services.get(&name)?;
        if service.pre_stop.is_empty() {
            return None;
        }
        let action = Action::PreStop { service: name, container: container.clone() };
        Some(self.add_to(group, action, after))
    }

    /// Stops and removes a container.
    fn remove(&mut self, container: &Found, volumes: bool) -> Id {
        let mut before = vec![self.stop(container)];
        // Docker cannot connect it any more after that. Docker Compose does not wait, and fails.
        before.extend(self.connects.get(&container.id).into_iter().flatten());
        self.add(Action::Remove { container: container.clone(), volumes }, &before)
    }

    /// What has to be there before a container of the service can be created.
    fn needs(&self, name: &str, service: &Service) -> Vec<Id> {
        let images = self.images.get(name).into_iter().flatten();
        let networks = service.container.networks.keys().filter_map(|key| self.networks.get(key));
        let volumes = service.container.volumes.iter().filter(|volume| volume.kind == "volume");
        let volumes = volumes.filter_map(|volume| self.volumes.get(&volume.source));
        let others = service.dependencies().keys().filter_map(|name| self.services.get(name));
        images.chain(networks).chain(volumes).chain(others).copied().collect()
    }

    fn plan_containers(&mut self, name: &str) -> Result<()> {
        let project = self.project;
        let service = &project.services[name];
        let wanted = usize::try_from(service.count()).unwrap_or(0);
        if wanted > 1 && !service.container_name.is_empty() {
            return Err(failure(format!(
                "WARNING: The {name:?} service is using the custom container name {:?}. Docker \
                 requires each container to have a unique name. Remove the custom name to scale \
                 the service",
                service.container_name
            )));
        }
        let mut containers = self.containers.get(name).cloned().unwrap_or_default();
        let is_named = self.options.services.is_empty()
            || self.options.services.iter().any(|named| named == name);
        let replace = if is_named { self.options.replace } else { self.options.replace_others };
        let outdated = self.outdated(name, service, &containers, replace);
        let is_outdated = |container: &Found| outdated.contains(&container.id);
        // The first ones stay if there are too many: those that fit, with low numbers.
        containers.sort_by_key(|container| {
            (is_outdated(container), container.number(), std::cmp::Reverse(container.created))
        });
        let needs = self.needs(name, service);
        let mut last = None;
        let mut steps = Vec::new();
        let mut stays_running = false;
        for (index, container) in containers.iter().enumerate() {
            let number = container.number();
            if index >= wanted {
                let remove = self.remove(container, false);
                self.removed.insert(container.id.clone());
                last = Some(remove);
            } else if is_outdated(container) {
                let made = self.replace(name, service, container, &needs);
                self.made.entry(name.into()).or_default().insert(number, made);
                self.replaced.insert(name.into());
                last = Some(made.last);
            } else {
                match container.state {
                    ContainerState::Running => {
                        stays_running |= !self.stops.contains_key(&container.id);
                        continue;
                    }
                    ContainerState::Created
                    | ContainerState::Restarting
                    | ContainerState::Exited => continue,
                    // Such as a paused one.
                    _ => {
                        let target = Target::Existing(container.clone());
                        let start = self.add(Action::Start { target, service: None }, &needs);
                        let made = Made { last: start, created: None };
                        self.made.entry(name.into()).or_default().insert(number, made);
                        stays_running = true;
                        last = Some(start);
                    }
                }
            }
            steps.extend(last);
        }

        let first = self.next_number(name);
        let missing = wanted.saturating_sub(containers.len());
        for number in (first..).take(missing) {
            let action = Action::CreateContainer {
                service: name.into(),
                number,
                name: project.container_name(name, service, number),
                inherits: None,
            };
            let create = self.add(action, &needs);
            let made = Made { last: create, created: Some(create) };
            self.made.entry(name.into()).or_default().insert(number, made);
            last = Some(create);
            steps.push(create);
        }
        if !stays_running {
            steps.extend(needs);
            self.plan_hooks(name, service, wanted, steps);
        }
        if let Some(last) = last {
            self.services.insert(name.into(), last);
        }
        Ok(())
    }

    fn next_number(&mut self, name: &str) -> u32 {
        let mut last = 0;
        for container in self.containers.get(name).into_iter().flatten() {
            let label = container.label(labels::NUMBER);
            match label.parse::<u32>() {
                Ok(number) => last = last.max(number),
                Err(_) => self.plan.warnings.push(format!(
                    "container {} has invalid {} label: {label}",
                    container.id,
                    labels::NUMBER
                )),
            }
        }
        last + 1
    }

    /// The containers that do not fit their service.
    fn outdated(
        &self,
        name: &str,
        service: &Service,
        containers: &[Found],
        replace: Replace,
    ) -> BTreeSet<String> {
        if replace == Replace::Nothing || containers.is_empty() {
            return BTreeSet::new();
        }
        // The hash was made when the other containers were known.
        let mut resolved = service.clone();
        let _ = share::resolve(&mut resolved, &self.before.containers);
        let hash = resolved.hash();
        let own = self.labels.get(name);
        let label = |name: &str| own.and_then(|own| own.get(name)).map_or("", String::as_str);
        let shares = share::services(service).any(|other| self.replaced.contains(other));
        let is_outdated = |container: &&Found| {
            replace == Replace::All
                || shares
                || container.label(labels::HASH) != hash
                || container.label(labels::IMAGE) != label(labels::IMAGE)
                || container.label(labels::IMAGE_VOLUMES) != label(labels::IMAGE_VOLUMES)
                || self.lacks_network(service, container)
                || self.lacks_volume(service, container)
        };
        containers.iter().filter(is_outdated).map(|container| container.id.clone()).collect()
    }

    /// Whether the container is not in all networks of its service, or in older ones of the same
    /// name.
    fn lacks_network(&self, service: &Service, container: &Found) -> bool {
        let connected = &container.network_settings.networks;
        service.container.networks.keys().any(|key| {
            let Some(existing) = self.before.networks.get(key) else {
                let wanted = self.project.networks.get(key).filter(|network| !network.external);
                let old = wanted.and_then(|network| connected.get(&network.name));
                return old.is_some_and(|endpoint| !endpoint.network_id.is_empty());
            };
            // A container that has never run does not know the ID yet.
            let is_connected = connected.iter().any(|(name, endpoint)| {
                endpoint.network_id == existing.id
                    || (endpoint.network_id.is_empty() && *name == existing.name)
            });
            !existing.id.is_empty() && existing.id != "swarm" && !is_connected
        })
    }

    fn lacks_volume(&self, service: &Service, container: &Found) -> bool {
        let volumes = service.container.volumes.iter().filter(|volume| volume.kind == "volume");
        volumes.filter_map(|volume| self.volume_names.get(&volume.source)).any(|name| {
            !container.mounts.iter().any(|mount| mount.kind == "volume" && mount.name == *name)
        })
    }

    /// Creates the new container before the old one goes, so that an error leaves the old one.
    fn replace(&mut self, name: &str, service: &Service, old: &Found, needs: &[Id]) -> Made {
        let number = old.number();
        let group = || Some(Group::Replace(name.into(), number));
        let final_name = self.project.container_name(name, service, number);

        let mut before = needs.to_vec();
        before.extend(self.stop_dependents(name));
        let stop = self.stops.get(&old.id).copied();
        match stop {
            // Its hooks have to be done, too: they can fail.
            Some(stop) => before.extend(self.hooks_before(stop)),
            None => {
                if let Some(hooks) = self.pre_stop(group(), old, &before) {
                    before = vec![hooks];
                }
            }
        }
        let action = Action::CreateContainer {
            service: name.into(),
            number,
            name: format!("{}_{final_name}", wci_api::short_id(&old.id)),
            inherits: self.options.keeps_volumes.then(|| old.clone()),
        };
        let create = self.add_to(group(), action, &before);
        let stop = stop.unwrap_or_else(|| {
            let stop = self.add_to(group(), Action::Stop { container: old.clone() }, &[create]);
            self.stops.insert(old.id.clone(), stop);
            stop
        });
        let mut before = vec![stop, create];
        before.extend(self.connects.get(&old.id).into_iter().flatten());
        let action = Action::Remove { container: old.clone(), volumes: false };
        let remove = self.add_to(group(), action, &before);
        let action = Action::Rename { created: create, service: name.into(), name: final_name };
        let last = self.add_to(group(), action, &[remove]);
        Made { last, created: Some(create) }
    }

    fn hooks_before(&self, stop: Id) -> Option<Id> {
        let is_hook = |id: &&Id| matches!(self.plan.steps[**id].action, Action::PreStop { .. });
        self.plan.steps[stop].after.iter().find(is_hook).copied()
    }

    /// Stops the containers that have to restart together with a service.
    fn stop_dependents(&mut self, name: &str) -> Vec<Id> {
        let services = self.project.services.iter().filter(|(_, service)| {
            service.dependencies().get(name).is_some_and(|dependency| dependency.restart)
        });
        let names: BTreeSet<String> = services.map(|(name, _)| name.clone()).collect();
        let mut stops = Vec::new();
        for container in self.containers_of(&names) {
            if !self.stops.contains_key(&container.id) {
                stops.push(self.stop(&container));
            }
        }
        stops
    }

    /// Removes the containers of earlier `pre_start` hooks, and creates new ones.
    fn plan_hooks(&mut self, name: &str, service: &Service, count: usize, mut after: Vec<Id>) {
        let mut old = self.before.hooks.get(name).cloned().unwrap_or_default();
        old.sort_by(|a, b| a.id.cmp(&b.id));
        for container in old {
            let remove = self.add(Action::Remove { container, volumes: true }, &[]);
            self.plan.steps[remove].is_optional = true;
            after.push(remove);
        }
        // The start says that nobody can run hooks for each replica.
        if count == 0 || service.pre_start.iter().any(|hook| hook.per_replica) {
            return;
        }
        for index in 0..service.pre_start.len() {
            let action = Action::CreateHook { service: name.into(), index };
            let create = self.add(action, &after);
            self.hooks.entry(name.into()).or_default().push(create);
        }
    }

    fn plan_start(&mut self, name: &str) -> Result<()> {
        let service = &self.project.services[name];
        if service.deploy.as_ref().and_then(|deploy| deploy.replicas) == Some(0) {
            return Ok(());
        }
        let (starts, is_running) = self.starts(name);
        let before = self.dependencies(service)?;
        if starts.is_empty() {
            let is_missing = !self.options.creates && !is_running && service.count() > 0;
            if is_missing && !self.before.has_containers() {
                return Err(failure(format!("service {name:?} has no container to start")));
            }
            let mut ends = before;
            let made = self.made.get(name).into_iter().flat_map(BTreeMap::values);
            ends.extend(made.filter(|made| made.created.is_none()).map(|made| made.last));
            if !ends.is_empty() {
                self.ends.insert(name.into(), ends);
            }
            return Ok(());
        }

        let group = |start: &Start| Some(Group::Start(name.into(), start.number));
        let mut before = before;
        let has_hooks = !service.pre_start.is_empty() && !is_running;
        if has_hooks {
            before.extend(starts[0].after);
            before.extend(self.hooks.get(name).into_iter().flatten());
            let action = Action::PreStart { service: name.into() };
            before = vec![self.add_start(group(&starts[0]), action, &before)];
        }
        // One container starts after the other.
        for (index, start) in starts.iter().enumerate() {
            if index > 0 || !has_hooks {
                before.extend(start.after);
            }
            let action = Action::Start { target: start.target.clone(), service: Some(name.into()) };
            before = vec![self.add_start(group(start), action, &before)];
            if !service.post_start.is_empty() {
                let action =
                    Action::PostStart { service: name.into(), target: start.target.clone() };
                before = vec![self.add_start(group(start), action, &before)];
            }
        }
        self.ends.insert(name.into(), before);
        Ok(())
    }

    /// The containers of a service that have to start, and whether another one runs already.
    fn starts(&self, name: &str) -> (Vec<Start>, bool) {
        let made = self.made.get(name).cloned().unwrap_or_default();
        let mut is_running = made.values().any(|made| made.created.is_none());
        let mut starts: Vec<Start> = made
            .iter()
            .filter_map(|(number, made)| {
                let target = Target::Created(made.created?);
                Some(Start { number: *number, target, after: Some(made.last) })
            })
            .collect();
        for container in self.containers.get(name).into_iter().flatten() {
            let number = container.number();
            if self.removed.contains(&container.id) || made.contains_key(&number) {
                continue;
            }
            let stop = self.stops.get(&container.id).copied();
            if container.state == ContainerState::Running && stop.is_none() {
                is_running = true;
                continue;
            }
            let connect = self.connects.get(&container.id).and_then(|connects| connects.last());
            let after = connect.copied().or(stop);
            starts.push(Start { number, target: Target::Existing(container.clone()), after });
        }
        starts.sort_by_key(|start| start.number);
        (starts, is_running)
    }

    /// What has to be done before a service can start.
    fn dependencies(&mut self, service: &Service) -> Result<Vec<Id>> {
        let mut steps = Vec::new();
        for (name, dependency) in service.dependencies() {
            let last = || self.services.get(name).map(|last| vec![*last]);
            let ends = self.ends.get(name).cloned().or_else(last).unwrap_or_default();
            if needs_wait(self.project, name, dependency)? {
                steps.push(self.wait(name, dependency, ends));
            } else {
                steps.extend(ends);
            }
        }
        Ok(steps)
    }

    /// Services that wait for the same thing share the step.
    fn wait(&mut self, name: &str, dependency: &Dependency, after: Vec<Id>) -> Id {
        let key = (name.to_string(), dependency.condition.clone());
        let id = match self.waits.get(&key) {
            Some(id) => *id,
            None => {
                let action = Action::Wait { service: key.0.clone(), condition: key.1.clone() };
                let id = self.add_start(None, action, &after);
                self.plan.steps[id].is_optional = true;
                self.waits.insert(key, id);
                id
            }
        };
        if dependency.required.0 {
            self.plan.steps[id].is_optional = false;
        }
        id
    }
}

/// Whether the order of the steps is not enough for a condition of `depends_on`.
pub fn needs_wait(project: &Project, name: &str, dependency: &Dependency) -> Result<bool> {
    if dependency.condition == "service_started" {
        return Ok(false);
    }
    match project.services.get(name) {
        Some(service) => Ok(service.count() != 0),
        None if project.disabled_services.contains_key(name) => Ok(false),
        None => Err(failure(format!("no such service: {name}"))),
    }
}

#[cfg(test)]
mod tests;
