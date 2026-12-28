//! Changes the variables and ports of a container that exists. Docker cannot do that: people have to remove
//! the container and make another one, and lose what is only in there. Here, it stays the same container.
//!
//! The old values stay beside the new ones until the container has run well with these. Both are in one
//! record, so there is a way back whenever the engine ends.

use crate::api::{ApiError, Response, Result};
use crate::container::{Container, Definition, Phase};
use crate::{Engine, Host, config, options};
use futures::lock::MutexGuard;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::Duration;
use wci_api::containers::{ChangeContainer, Changed, Config, PortBinding};
use wci_api::environments::LABEL as ENVIRONMENT;
use wci_api::runs::{Answer, MADE_UP, is_standalone};

const COMPOSE_PROJECT: &str = "com.docker.compose.project";

/// A program that cannot work with the new values mostly ends sooner.
const GOOD_RUN: Duration = Duration::from_secs(10);

/// What a container had before somebody changed it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Before {
    env: Vec<String>,
    port_bindings: BTreeMap<String, Option<Vec<PortBinding>>>,
    exposed_ports: BTreeSet<String>,
    /// Somebody has started it since the change.
    pub is_tried: bool,
}

impl Definition {
    /// Since it has run well for the last time. Nothing until somebody has tried whether it runs now.
    pub(crate) fn changed(&self) -> Option<Changed> {
        let before = self.before.as_ref().filter(|before| before.is_tried)?;
        let (old, new) = (&before.env, &self.config.env);
        let env = differences(new, old).chain(differences(old, new)).map(|it| config::variable(it));
        let (old, new) = (outside(&before.port_bindings), outside(&self.host_config.port_bindings));
        // Whoever gives it another port thinks of the new one.
        let mut ports: Vec<_> = differences(&new, &old).cloned().collect();
        if ports.is_empty() {
            ports = differences(&old, &new).cloned().collect();
        }
        let env: BTreeSet<_> = env.map(String::from).collect();
        Some(Changed { env: env.into_iter().collect(), ports })
    }
}

fn differences<'a>(these: &'a [String], those: &'a [String]) -> impl Iterator<Item = &'a String> {
    these.iter().filter(|it| !those.contains(it))
}

/// The ports on the PC that somebody has asked for.
fn outside(bindings: &BTreeMap<String, Option<Vec<PortBinding>>>) -> Vec<String> {
    let all = bindings.values().flatten().flatten().map(|it| it.host_port.clone());
    all.filter(|port| !port.is_empty()).collect()
}

impl<H: Host> Engine<H> {
    /// Fills in a failed run's missing variables and starts that same container once.
    pub async fn answer_run(&self, answer: &Answer) -> Result<String> {
        let (engine, answer) = (self.clone(), answer.clone());
        self.complete(async move {
            let _change = engine.enter_change().await;
            let container = engine.container(&answer.name)?;
            let lock = container.lock.lock().await;
            let mut definition = (*container.definition()).clone();
            let stale = {
                let state = container.state.borrow();
                state.phase != Phase::Exited
                    || state.finished != answer.finished_at
                    || state.ended_by().is_some()
                    || !state.error.is_empty()
            };
            if answer.container.as_ref() != Some(&container.id)
                || definition.name != answer.name
                || container.is_being_removed.get()
                || container.doing.get().is_some()
                || stale
            {
                return Err(ApiError::conflict("Original container changed."));
            }
            if definition.project.is_some() || !is_standalone(&definition.config.labels) {
                return Err(ApiError::invalid("A standalone container is required."));
            }
            engine.can_change(&definition)?;
            let config = &mut definition.config;
            config.env.retain(|entry| !answer.variables.contains_key(config::variable(entry)));
            config.env.extend(answer.variables.iter().map(|(key, value)| format!("{key}={value}")));
            config::check(config)?;
            engine.reserve_ports(&container, &definition, &BTreeMap::new())?;
            if !answer.made_up.is_empty() {
                let label = definition.config.labels.entry(MADE_UP.into()).or_default();
                *label = answer.made_up_label(label);
                engine.keep_made_up(&definition.config, &definition.mounts, &[]).await?;
            }
            let image = definition.config.image.clone();
            engine.redefine(&container, definition)?;
            engine.emit_container(&container, "update", []);
            engine.start_locked(&container, lock).await?;
            Ok(image)
        })
        .await
    }

    /// Gives a container other variables and ports, and restarts it if it runs.
    pub(crate) async fn change(
        &self,
        container: &Rc<Container<H>>,
        body: &str,
    ) -> Result<Response> {
        let (wanted, _) = options::parse::<ChangeContainer>(options::CHANGE, body)?;
        // Nobody else changes the record between here and the end.
        let lock = container.lock.lock().await;
        self.can_change(&container.definition())?;
        let mut definition = (*container.definition()).clone();
        let before = definition.before.take().unwrap_or(Before {
            env: definition.config.env.clone(),
            port_bindings: definition.host_config.port_bindings.clone(),
            exposed_ports: definition.config.exposed_ports.clone(),
            is_tried: false,
        });

        let images = self.images.borrow().clone();
        let image = images.iter().find(|image| image.image.id == definition.image);
        let image = image.ok_or_else(|| {
            ApiError::conflict(format!("The image {} is gone", definition.config.image))
        })?;
        let theirs = &image.file.config;
        // The values of the image are not the person's, so they are not in the request.
        let mut values = Config { env: wanted.env, ..Config::default() };
        config::add_variables(&mut values, theirs);
        definition.config.env = values.env;
        config::check(&mut definition.config)?;

        let old =
            std::mem::replace(&mut definition.host_config.port_bindings, wanted.port_bindings);
        config::check_ports(&mut definition.host_config)?;
        let new = &definition.host_config.port_bindings;
        if !new.is_empty() && definition.network_owner().is_some() {
            return Err(ApiError::invalid(
                "The container uses the network of another one, so that one has to publish its ports",
            ));
        }
        let ports = &mut definition.config.exposed_ports;
        ports.retain(|port| theirs.exposed_ports.contains(port) || !old.contains_key(port));
        ports.extend(new.keys().cloned());

        let is_as_before = before.env == definition.config.env
            && before.port_bindings == definition.host_config.port_bindings;
        definition.before = (!is_as_before).then_some(before);
        // Nothing stops for a port that the container cannot have.
        self.reserve_ports(container, &definition, &BTreeMap::new())?;
        self.apply(container, lock, definition).await
    }

    /// Gives a container the values back that it had before the change.
    pub(crate) async fn change_back(&self, container: &Rc<Container<H>>) -> Result<Response> {
        let lock = container.lock.lock().await;
        let mut definition = (*container.definition()).clone();
        let before = definition.before.take().ok_or_else(|| {
            ApiError::conflict(format!("{} has no older values", definition.name))
        })?;
        definition.config.env = before.env;
        definition.config.exposed_ports = before.exposed_ports;
        definition.host_config.port_bindings = before.port_bindings;
        self.apply(container, lock, definition).await
    }

    fn can_change(&self, definition: &Definition) -> Result<()> {
        let labels = &definition.config.labels;
        let name = &definition.name;
        let why = if let Some(project) = labels.get(COMPOSE_PROJECT) {
            format!("{name} belongs to {project}, and its Compose file says what it gets")
        } else if labels.contains_key(ENVIRONMENT) {
            format!("{name} is a dev environment, and its file .cauldron says what it gets")
        } else if definition.host_config.auto_remove {
            format!(
                "{name} is removed as soon as it stops, so it cannot start again with other values"
            )
        } else {
            return Ok(());
        };
        Err(ApiError::conflict(why))
    }

    async fn apply(
        &self,
        container: &Rc<Container<H>>,
        lock: MutexGuard<'_, ()>,
        mut definition: Definition,
    ) -> Result<Response> {
        let runs = container.phase().is_active();
        // If it has failed with the last values, whoever changes them wants it to run.
        let has_failed = !runs
            && !container.state.borrow().stopped_by_user
            && container.definition().before.as_ref().is_some_and(|before| before.is_tried);
        let starts = runs || has_failed;
        if let Some(before) = &mut definition.before {
            before.is_tried = false;
        }
        self.redefine(container, definition)?;
        drop(lock);
        if starts {
            self.restart(container, None, None).await?;
        } else {
            // What the last start complained about does not have to be true any more.
            container.state.borrow_mut().error.clear();
            self.save_state(container);
        }
        self.emit_container(container, "update", []);
        Ok(Response::empty(204))
    }

    /// Somebody starts it. From now on, its new values can be the reason why it does not run.
    pub(crate) fn note_try(&self, container: &Container<H>) {
        if container.definition().before.as_ref().is_some_and(|before| !before.is_tried) {
            self.change_before(container, |before| {
                before.map(|before| Before { is_tried: true, ..before })
            });
        }
    }

    /// The container has just started. If it runs for a while, nobody needs the way back any more.
    pub(crate) fn forget_before_in_background(&self, container: &Rc<Container<H>>) {
        if container.definition().before.is_none() {
            return;
        }
        let (engine, container) = (self.clone(), container.clone());
        // It can end before the wait begins.
        let exits = container.exits.get();
        self.spawn(async move {
            let exited = container.exit_after(exits);
            if engine.within(GOOD_RUN, exited).await.is_none() {
                engine.forget_before(&container);
            }
        });
    }

    /// It works with its new values.
    pub(crate) fn forget_before(&self, container: &Container<H>) {
        if container.definition().before.is_some() {
            self.change_before(container, |_| None);
            self.emit_doing(container);
        }
    }

    fn change_before(
        &self,
        container: &Container<H>,
        change: impl FnOnce(Option<Before>) -> Option<Before>,
    ) {
        // Somebody can have removed it meanwhile, and then its record must not come back.
        if !self.containers.borrow().contains_key(&container.id) {
            return;
        }
        let mut definition = (*container.definition()).clone();
        definition.before = change(definition.before.take());
        // If this cannot be saved, the way back only stays for longer than it has to.
        let _ = self.redefine(container, definition);
    }
}
