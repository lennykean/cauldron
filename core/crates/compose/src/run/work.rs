//! Carries out a plan: everything at the same time that does not have to wait for something else.

use super::create::{Containers, Creator, Purpose};
use super::images;
use super::labels::{self, Labelled, Row};
use super::plan::{Action, Group, Id, Phase, Plan, Step, Target};
use super::state::Found;
use super::waits::Waiting;
use super::{build, hooks, inject};
use crate::docker::{Removal, Result, is_conflict};
use crate::project::Texts;
use futures::stream::{FuturesUnordered, StreamExt};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::Duration;
use wci_api::projects::Kind;

pub struct Worker<'a> {
    creator: Creator<'a>,
    plan: &'a Plan,
    /// How many seconds a container has to stop. Without it, its own time counts.
    pub stop_timeout: Option<i64>,
    /// For each wait on its own.
    pub wait_timeout: Option<Duration>,
    /// Whether nobody wants to see the layers of images.
    pub is_quiet: bool,
    /// Whether somebody sees the output of hooks.
    pub shows_output: Cell<bool>,
    /// As they are now, and not as they were when the plan was made.
    containers: RefCell<Containers>,
    /// The containers that steps have created.
    created: RefCell<BTreeMap<Id, Found>>,
    done: RefCell<BTreeSet<Id>>,
    groups: RefCell<BTreeMap<Group, Part>>,
}

/// How far a group of steps is.
#[derive(Clone, Debug, Default)]
struct Part {
    /// The container that has been there before. A new one only gets its name in the end.
    container: Option<Found>,
    left: usize,
    is_shown: bool,
    has_ended: bool,
}

impl<'a> Worker<'a> {
    pub fn new(creator: Creator<'a>, plan: &'a Plan, containers: Containers) -> Worker<'a> {
        let mut groups: BTreeMap<Group, Part> = BTreeMap::new();
        for step in &plan.steps {
            let Some(group) = &step.group else { continue };
            let part = groups.entry(group.clone()).or_default();
            part.left += 1;
            part.container = part.container.take().or_else(|| step.action.container().cloned());
        }
        Worker {
            creator,
            plan,
            stop_timeout: None,
            wait_timeout: None,
            is_quiet: false,
            shows_output: Cell::new(false),
            containers: RefCell::new(containers),
            created: RefCell::default(),
            done: RefCell::default(),
            groups: RefCell::new(groups),
        }
    }

    /// Carries out all steps of some phases. The first failure ends it, and with it all other steps
    /// that have not ended yet.
    pub async fn run(&self, phases: &[Phase]) -> Result<()> {
        let context = self.creator.context;
        let steps = self.plan.steps.iter().enumerate();
        let steps = steps.filter(|(id, step)| phases.contains(&step.phase) && !self.is_done(*id));
        let mut waiting: Vec<Id> = steps.map(|(id, _)| id).collect();
        let mut running = FuturesUnordered::new();
        let mut busy: BTreeSet<Id> = BTreeSet::new();
        loop {
            waiting.retain(|id| {
                let id = *id;
                // Somebody who only waits does not keep others from working.
                let has_room = self.is_wait(id)
                    || busy.iter().filter(|id| !self.is_wait(**id)).count() < context.parallel;
                let is_ready = has_room && self.is_ready(id);
                if is_ready {
                    self.show_begin(id);
                    busy.insert(id);
                    running.push(async move { (id, self.carry_out(id).await) });
                }
                !is_ready
            });
            let Some((id, result)) = running.next().await else { break };
            busy.remove(&id);
            if let Err(error) = result {
                self.show_failure(id, &error.message);
                if phases.contains(&Phase::Start) {
                    busy.iter().chain(&waiting).for_each(|other| self.show_given_up(*other, id));
                }
                return Err(error);
            }
            self.done.borrow_mut().insert(id);
            self.show_end(id);
        }
        debug_assert!(waiting.is_empty(), "these steps wait for each other: {waiting:?}");
        Ok(())
    }

    /// The containers of a service, or an empty list.
    fn containers_of(&self, service: &str) -> Vec<Found> {
        let containers = self.containers.borrow();
        let containers = containers.get(service).into_iter().flatten();
        containers.filter(|it| !it.is_one_off() && !it.is_hook()).cloned().collect()
    }

    fn step(&self, id: Id) -> &Step {
        &self.plan.steps[id]
    }

    fn is_wait(&self, id: Id) -> bool {
        matches!(self.step(id).action, Action::Wait { .. })
    }

    fn is_done(&self, id: Id) -> bool {
        self.done.borrow().contains(&id)
    }

    fn is_ready(&self, id: Id) -> bool {
        self.step(id).after.iter().all(|before| self.is_done(*before))
    }

    fn target(&self, target: &Target) -> Found {
        match target {
            Target::Existing(container) => container.clone(),
            Target::Created(id) => {
                self.created.borrow().get(id).cloned().expect("the plan creates containers first")
            }
        }
    }

    // --- Work

    async fn carry_out(&self, id: Id) -> Result<()> {
        let Creator { context, project, .. } = self.creator;
        let docker = &context.docker;
        let step = self.step(id);
        match &step.action {
            Action::Pull { need } => {
                images::pull(context, need, self.is_quiet).await?;
                self.has_images([need.image.clone()].into()).await
            }
            Action::Build { services } => {
                build::build(context, project, services, &build::Options::default()).await?;
                self.has_images(build::images_of(project, services)).await
            }
            Action::CreateNetwork { key } => self.creator.network(key).await,
            Action::RemoveNetwork { name } => match docker.remove_network(name).await {
                Err(error) if step.is_optional && is_conflict(&error) => {
                    context.warn(format!(
                        "network {name} is still in use and was left in place; remove it manually \
                         once no container is attached"
                    ));
                    Ok(())
                }
                result => result,
            },
            Action::Disconnect { container, network } => {
                docker.disconnect(network, &container.id).await
            }
            Action::Connect { container, network } => {
                docker.connect(network, &container.id, &[]).await
            }
            Action::CreateVolume { key } => self.creator.volume(key).await,
            Action::RemoveVolume { name } => docker.remove_volume(name).await,
            Action::CreateContainer { service, number, name, inherits } => {
                self.create(id, service, *number, name, inherits.as_ref()).await
            }
            Action::CreateHook { service, index } => {
                let containers = self.containers.borrow().clone();
                self.creator.hook(service, *index, &containers).await
            }
            Action::Start { target, service } => {
                let container = self.target(target);
                if let Some(name) = service {
                    let service = &project.services[name];
                    inject::inject(context, project, name, service, &container.id).await?;
                }
                for warning in docker.start(&container.id).await? {
                    context.warn(format!("{}: {warning}", container.name()));
                }
                Ok(())
            }
            Action::Stop { container } => docker.stop(&container.id, self.stop_timeout).await,
            Action::Remove { container, volumes } => {
                self.remove(container, *volumes, step.is_optional).await
            }
            Action::Rename { created, service, name } => self.rename(*created, service, name).await,
            Action::Wait { service, condition } => {
                self.wait(service, condition, !step.is_optional).await
            }
            Action::PreStart { service } => {
                // Somebody else can have started a container in the meantime.
                let filters = labels::containers_of_service(&project.name, service);
                let running = docker.containers(&filters, false).await?;
                if running.iter().any(|container| !container.is_one_off()) {
                    return Ok(());
                }
                hooks::pre_start(context, project, service, self.shows_output.get()).await
            }
            Action::PostStart { service, target } => {
                let container = self.target(target);
                for hook in &project.services[service].post_start {
                    hooks::run(context, &container, hook, self.shows_output.get()).await?;
                }
                Ok(())
            }
            Action::PreStop { service, container } => {
                let service = project.services.get(service);
                let is_shown = self.shows_output.get();
                hooks::pre_stop(context, container, service, is_shown).await.map(drop)
            }
        }
    }

    /// The containers that have waited for these images say from which ones they are.
    async fn has_images(&self, images: BTreeSet<String>) -> Result<()> {
        let Creator { context, project, labels } = self.creator;
        for (service, own) in images::labels_of(context, project, images).await? {
            labels.borrow_mut().entry(service).or_default().extend(own);
        }
        Ok(())
    }

    async fn create(
        &self,
        id: Id,
        name: &str,
        number: u32,
        container_name: &str,
        inherits: Option<&Found>,
    ) -> Result<()> {
        let service = &self.creator.project.services[name];
        let replaces = inherits.map(|_| {
            let usual = format!("{name}{}{number}", self.creator.project.separator());
            let own = &service.container_name;
            (labels::REPLACE.into(), if own.is_empty() { usual } else { own.clone() })
        });
        let purpose = Purpose {
            name: container_name.into(),
            number,
            labels: Texts::from_iter(replaces),
            has_aliases: true,
            ..Purpose::default()
        };
        let containers = self.containers.borrow().clone();
        let container =
            self.creator.container(name, service, purpose, inherits, &containers).await?;
        self.created.borrow_mut().insert(id, container.clone());
        self.containers.borrow_mut().entry(name.into()).or_default().push(container);
        Ok(())
    }

    async fn remove(&self, container: &Found, volumes: bool, is_optional: bool) -> Result<()> {
        let context = self.creator.context;
        let how = Removal { force: true, volumes };
        if let Err(error) = context.docker.remove(&container.id, how).await {
            if is_optional {
                let name = container.name();
                context.warn(format!("failed to remove {name}: {}", error.message));
                return Ok(());
            }
            return Err(error);
        }
        // Others must not refer to a container that is gone.
        if let Some(containers) = self.containers.borrow_mut().get_mut(container.service()) {
            containers.retain(|other| other.id != container.id);
        }
        Ok(())
    }

    async fn rename(&self, created: Id, service: &str, name: &str) -> Result<()> {
        let mut container = (*self.target(&Target::Created(created))).clone();
        self.creator.context.docker.rename(&container.id, name).await?;
        container.names = vec![format!("/{name}")];
        let container = Rc::new(container);
        self.created.borrow_mut().insert(created, container.clone());
        let mut containers = self.containers.borrow_mut();
        for other in containers.get_mut(service).into_iter().flatten() {
            if other.id == container.id {
                *other = container.clone();
            }
        }
        Ok(())
    }

    async fn wait(&self, service: &str, condition: &str, is_required: bool) -> Result<()> {
        let context = self.creator.context;
        let containers = self.containers_of(service);
        if containers.is_empty() {
            let message = format!("missing dependency {service}");
            if is_required {
                return Err(crate::docker::failure(message));
            }
            context.warn(message);
            return Ok(());
        }
        let waiting = Waiting { context, service, condition, is_required, containers };
        waiting.show("Waiting");
        waiting.run(self.wait_timeout).await
    }

    // --- Progress

    /// What a step changes.
    fn row(&self, id: Id) -> Row {
        let project = self.creator.project;
        let step = self.step(id);
        if let Some(group) = &step.group
            && let Some(container) = &self.groups.borrow()[group].container
        {
            return container.row();
        }
        match &step.action {
            Action::Pull { need } => need.row(),
            Action::Build { services } => {
                let images = build::images_of(project, services);
                Row::new(Kind::Image, images.into_iter().next().unwrap_or_default())
            }
            Action::CreateNetwork { key } => Row::new(Kind::Network, &project.networks[key].name),
            Action::RemoveNetwork { name } => Row::new(Kind::Network, name),
            Action::CreateVolume { key } => Row::new(Kind::Volume, &project.volumes[key].name),
            Action::RemoveVolume { name } => Row::new(Kind::Volume, name),
            Action::CreateContainer { service, name, .. } => Row::container(name, service),
            Action::CreateHook { service, index } => {
                Row::container(project.hook_name(service, *index), service)
            }
            Action::Start { target, .. } | Action::PostStart { target, .. } => match target {
                Target::Existing(container) => container.row(),
                // It can still be missing.
                Target::Created(id) => self.row(*id),
            },
            Action::Rename { created, .. } => self.row(*created),
            Action::Disconnect { container, .. }
            | Action::Connect { container, .. }
            | Action::Stop { container }
            | Action::Remove { container, .. }
            | Action::PreStop { container, .. } => container.row(),
            Action::PreStart { service } => self.row_of_service(service),
            Action::Wait { service, .. } => Row::new(Kind::Project, service),
        }
    }

    /// The container that `pre_start` hooks are for.
    fn row_of_service(&self, service: &str) -> Row {
        let containers = self.containers_of(service);
        let first = containers.iter().min_by_key(|container| container.number());
        first.map_or_else(|| Row::new(Kind::Project, service), |container| container.row())
    }

    fn show_begin(&self, id: Id) {
        let step = self.step(id);
        let context = self.creator.context;
        if let Some(group) = &step.group {
            // The hooks before a start are silent.
            if !matches!(step.action, Action::PreStart { .. }) {
                self.show_group(group, id);
            }
            return;
        }
        let text = match &step.action {
            Action::CreateContainer { .. }
            | Action::CreateNetwork { .. }
            | Action::CreateVolume { .. } => "Creating",
            Action::Start { .. } => "Starting",
            Action::PreStop { .. } => "Stopping",
            Action::Stop { .. } if !self.follows_hooks(step) => "Stopping",
            Action::Remove { .. } | Action::RemoveNetwork { .. } | Action::RemoveVolume { .. } => {
                "Removing"
            }
            _ => return,
        };
        context.working(&self.row(id), text);
    }

    fn follows_hooks(&self, stop: &Step) -> bool {
        stop.after.iter().any(|id| matches!(self.step(*id).action, Action::PreStop { .. }))
    }

    /// Says once that the work on a group has begun.
    fn show_group(&self, group: &Group, id: Id) {
        let was_shown = {
            let mut groups = self.groups.borrow_mut();
            let part = groups.get_mut(group).expect("all groups are known");
            std::mem::replace(&mut part.is_shown, true)
        };
        if !was_shown {
            let text = match group {
                Group::Replace(..) => "Recreate",
                Group::Start(..) => "Starting",
            };
            self.creator.context.working(&self.row(id), text);
        }
    }

    fn show_end(&self, id: Id) {
        let step = self.step(id);
        let context = self.creator.context;
        if let Some(group) = &step.group {
            let is_last = {
                let mut groups = self.groups.borrow_mut();
                let part = groups.get_mut(group).expect("all groups are known");
                part.left -= 1;
                part.has_ended = part.left == 0;
                part.has_ended
            };
            if is_last {
                let text = match group {
                    Group::Replace(..) => "Recreated",
                    Group::Start(..) => "Started",
                };
                context.done(&self.row(id), text);
            }
            return;
        }
        let text = match &step.action {
            Action::CreateContainer { .. }
            | Action::CreateNetwork { .. }
            | Action::CreateVolume { .. } => "Created",
            Action::Start { .. } => "Started",
            Action::Stop { .. } => "Stopped",
            Action::Remove { .. } | Action::RemoveNetwork { .. } | Action::RemoveVolume { .. } => {
                "Removed"
            }
            _ => return,
        };
        context.done(&self.row(id), text);
    }

    fn show_failure(&self, id: Id, message: &str) {
        if let Some(group) = &self.step(id).group {
            self.show_group(group, id);
            self.end_group(group);
        } else if matches!(
            self.step(id).action,
            Action::Wait { .. } | Action::Pull { .. } | Action::Build { .. }
        ) {
            // The rows of the containers and of the images say it already.
            return;
        }
        self.creator.context.failed(&self.row(id), message);
    }

    /// Returns whether the group had not ended before.
    fn end_group(&self, group: &Group) -> bool {
        let mut groups = self.groups.borrow_mut();
        let part = groups.get_mut(group).expect("all groups are known");
        !std::mem::replace(&mut part.has_ended, true)
    }

    /// Says why a step does not go on, so that nobody waits for it.
    fn show_given_up(&self, id: Id, failed: Id) {
        let step = self.step(id);
        let context = self.creator.context;
        if let Action::Wait { service, condition } = &step.action {
            if self.is_ready(id) {
                let reason = format!(
                    "{} not reached: {}",
                    unmet(service, condition),
                    self.interruption(failed)
                );
                for container in self.containers_of(service) {
                    context.skipped(&container.row(), &reason);
                }
            }
            return;
        }
        let Some(group) = &step.group else { return };
        if self.end_group(group) {
            let reason = self.reason(id, failed);
            let was_shown = self.groups.borrow()[group].is_shown;
            let prefix = if was_shown { "" } else { "not started: " };
            context.given_up(&self.row(id), format!("{prefix}{reason}"));
        }
    }

    fn interruption(&self, failed: Id) -> String {
        match &self.step(failed).action {
            Action::Wait { service, condition } => {
                format!("interrupted by the unmet {}", unmet(service, condition))
            }
            _ => format!("interrupted by the failure of {}", self.row(failed).id()),
        }
    }

    fn reason(&self, id: Id, failed: Id) -> String {
        let interruption = self.interruption(failed);
        let step = self.step(id);
        if let Some(wait) = self.wait_before(id, failed)
            && let Action::Wait { service, condition } = &self.step(wait).action
        {
            let unmet = unmet(service, condition);
            if wait == failed {
                return format!("{unmet} not met");
            }
            return format!("{unmet} not reached: {interruption}");
        }
        let was_started = step.after.iter().any(|before| {
            self.is_done(*before) && matches!(self.step(*before).action, Action::Start { .. })
        });
        if was_started && matches!(step.action, Action::PostStart { .. }) {
            return format!("started, post_start hooks {interruption}");
        }
        interruption
    }

    /// The wait that holds a step up. The one that has failed counts more than others.
    fn wait_before(&self, id: Id, failed: Id) -> Option<Id> {
        let mut first = None;
        let mut seen = BTreeSet::new();
        let mut open = vec![id];
        while let Some(id) = open.pop() {
            for before in self.step(id).after.iter().rev() {
                if !self.is_done(*before) && seen.insert(*before) {
                    open.push(*before);
                }
            }
            if self.is_wait(id) && first.is_none() {
                first = Some(id);
            }
        }
        if seen.contains(&failed) && self.is_wait(failed) { Some(failed) } else { first }
    }
}

fn unmet(service: &str, condition: &str) -> String {
    format!("condition {condition:?} of service {service:?}")
}
