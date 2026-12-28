//! Requests to use another project's resources.
//!
//! Only somebody who names a thing gets a question for the person: a container, network or volume by its
//! name or its whole ID, or a port. Lists leave out what belongs to others, as before, so nobody is
//! asked about projects that a program has only come across. As long as nobody has said yes, a thing of
//! another project does not exist, with the words that Docker has for that.

use crate::access::describe;
use crate::mounts::{self, MountPoint};
use crate::sharing;
use crate::{Engine, Host};
use wci_api::access::State;
use wci_api::containers::{HostConfig, NetworkingConfig};
use wci_api::logins::{Thing, ThingKind, Want};
use wci_logins::ask::Reason;

impl<H: Host> Engine<H> {
    /// What the path of a request names. What is in its body is up to whoever reads that.
    pub(crate) async fn ask_for_path(&self, method: &str, parts: &[&str]) {
        let (kind, name) = match (method, parts) {
            ("DELETE", ["containers", name]) | (_, ["containers", name, _]) => {
                (ThingKind::Container, name)
            }
            ("GET" | "DELETE", ["networks", name])
            | ("POST", ["networks", name, "connect" | "disconnect"]) => (ThingKind::Network, name),
            ("GET" | "DELETE", ["volumes", name]) => (ThingKind::Volume, name),
            _ => return,
        };
        self.ask_for_thing(kind, name).await;
    }

    /// The containers and networks that a new container names.
    pub(crate) async fn ask_for_neighbours(&self, host: &HostConfig, networks: &NetworkingConfig) {
        for entry in host.volumes_from.iter().flatten() {
            if let Ok((name, _)) = mounts::parse_source(entry) {
                self.ask_for_thing(ThingKind::Container, name).await;
            }
        }
        match host.network_mode.strip_prefix(sharing::MODE) {
            Some(name) => self.ask_for_thing(ThingKind::Container, name).await,
            None => self.ask_for_thing(ThingKind::Network, &host.network_mode).await,
        }
        for name in networks.endpoints_config.keys() {
            self.ask_for_thing(ThingKind::Network, name).await;
        }
    }

    pub(crate) async fn ask_for_volumes(&self, mounts: &[MountPoint]) {
        for name in mounts.iter().filter_map(MountPoint::volume_name) {
            self.ask_for_thing(ThingKind::Volume, name).await;
        }
    }

    /// Returns when the person has said whether the project may use the one that this belongs to, or
    /// when nobody has to be asked. What it may use then is up to [`Engine::sees`].
    pub(crate) async fn ask_for_thing(&self, kind: ThingKind, name: &str) {
        let owner = match kind {
            ThingKind::Container => {
                let name = name.trim_start_matches('/');
                let containers = self.containers.borrow();
                let found = containers.values().find(|it| it.id == name || it.name() == name);
                found.and_then(|it| it.definition().project.clone())
            }
            ThingKind::Network => {
                let networks = self.networks.borrow();
                let found = networks.values().find(|it| it.id == name || it.name() == name);
                found.and_then(|it| it.definition.project.clone())
            }
            ThingKind::Volume => {
                self.volumes.borrow().get(name).and_then(|it| it.definition.project.clone())
            }
            // The machine says itself whose it is.
            ThingKind::Port => None,
        };
        self.ask_to_use(owner, Thing { kind, name: name.into() }).await;
    }

    pub(crate) async fn ask_to_use(&self, owner: Option<String>, thing: Thing) {
        let Some(id) = owner else { return };
        while self.has_to_ask_for(&id) {
            let who = self.who_asks().await;
            // Somebody can have said "Never" in the meantime.
            let project = self.projects.borrow().get(&id).map(|it| describe(it));
            let Some(project) = project.filter(|_| self.has_to_ask_for(&id)) else { return };
            let want = Want::Project { project, thing: thing.clone() };
            match self.ask_for(&who, &want, false).await {
                // The next question has the new name.
                Err(refused) if refused.reason == Reason::Changed => {}
                // After a no, or without anybody who could answer, the thing stays hidden. That is all
                // that the program hears.
                _ => return,
            }
        }
    }

    /// Whether the person gets a question before a program of this project can use the other one.
    pub(crate) fn has_to_ask_for(&self, other: &str) -> bool {
        let asker = self.asker();
        let (Some(project), Some(_)) = (self.limit(), &asker.container) else { return false };
        let reach = project.reach.borrow();
        // It cannot use the socket at all then. The machine asks for ports, and not through the socket.
        let is_shut = asker.program.is_some() && !asker.signs_in && reach.docker == State::Never;
        reach.asks.contains(other) && !is_shut
    }

    /// Whether somebody has allowed it while a question was open, on the page Access.
    pub(crate) fn may_use_project(&self, project: &str, other: &str) -> bool {
        let projects = self.projects.borrow();
        let reach = projects.get(project).map(|project| project.reach.borrow());
        reach.is_some_and(|reach| reach.everything || reach.projects.contains(other))
    }

    /// Somebody has said yes to the question.
    pub(crate) fn always_use(&self, project: &str, other: &str) {
        let Some(project) = self.projects.borrow().get(project).cloned() else { return };
        if !project.reach.borrow_mut().asks.remove(other) {
            return;
        }
        project.reach.borrow_mut().projects.insert(other.into());
        // It counts now, and would only be a question again after the next start.
        if let Err(error) = self.save_project(&project) {
            self.host.warn(&error.message);
        }
    }
}
