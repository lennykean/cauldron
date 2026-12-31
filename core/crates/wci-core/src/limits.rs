//! What the programs of a project can use: what belongs to it, and what somebody has allowed. This is
//! why people can open the repository of a stranger, and let an agent work without watching it.
//!
//! - **Requests:** there is a list of those that a project can send. Whatever is new is not on it,
//!   until somebody has thought about it. See [`Engine::check_request`].
//! - **Things:** every lookup asks [`Engine::sees`]. What belongs to others does not exist, with the
//!   words that Docker has for that. Only a name that is taken shows that there is something.
//! - **Refusals:** if the request itself is not allowed, the error says that this comes from the
//!   project's limits, and where people can lift them. `history.rs` keeps all of them.
//!
//! Compose and builds send their requests through the same handle, so all of this counts for them too.

use crate::api::{ApiError, Result};
use crate::container::{Container, Definition};
use crate::mounts::MountPoint;
use crate::project::Project;
use crate::{Engine, Host, router};
use std::rc::Rc;
use wci_api::environments::LABEL as ENVIRONMENT;
use wci_api::{Labels, OWN_LABELS};

/// How those requests of Docker's API begin that a project can send. Each of them looks things up
/// with [`Engine::sees`], or is about nothing that belongs to anybody.
const DOCKERS: [&str; 23] = [
    "_ping",
    "auth",
    "build",
    "commit",
    "configs",
    "containers",
    "distribution",
    "events",
    "exec",
    "grpc",
    "images",
    "info",
    "networks",
    "nodes",
    "plugins",
    "secrets",
    "services",
    "session",
    "swarm",
    "system",
    "tasks",
    "version",
    "volumes",
];

/// The same for what comes after `/cauldron/v1`. `logins` has rules of its own, and extensions say it
/// themselves.
const OURS: [&str; 7] = ["artifact", "build", "connect", "exec", "files", "listen", "logins"];

/// Something that belongs to others.
pub(crate) struct Foreign {
    pub kind: &'static str,
    pub name: String,
    pub owner: Option<String>,
}

impl<H: Host> Engine<H> {
    /// The project that limits whoever asks. `None` for people, and for projects that may use
    /// everything.
    pub fn limit(&self) -> Option<&Rc<Project>> {
        self.asker().project.as_ref().filter(|project| !project.reach.borrow().everything)
    }

    /// Whether something exists for whoever asks. `owner` is the project that it belongs to.
    pub fn sees(&self, owner: &Option<String>) -> bool {
        let Some(project) = self.limit() else { return true };
        owner.as_ref().is_some_and(|owner| {
            *owner == project.id || project.reach.borrow().projects.contains(owner)
        })
    }

    /// Whether the programs of a project can send this at all. `parts` are those of its path.
    pub(crate) fn check_request(&self, method: &str, parts: &[&str]) -> Result<()> {
        if self.limit().is_none() {
            return Ok(());
        }
        let path = parts.join("/");
        let is_open = match parts {
            // Whoever may do this is up to a person.
            ["cauldron", "v1", "access", "ask" | "port"] => method == "POST",
            ["cauldron", "v1", name, rest @ ..] => match self.extension(name) {
                Some(extension) => extension.is_for_projects(method, rest),
                None => OURS.contains(name),
            },
            ["cauldron", ..] => false,
            // As for everybody else, if there is no such request.
            [first, ..] if !DOCKERS.contains(first) => {
                return Err(router::unknown(&format!("{method} /{path}")));
            }
            _ => true,
        };
        if is_open { Ok(()) } else { Err(self.not_for_projects(&format!("use /{path}"), "")) }
    }

    /// Refuses something that belongs to all of Cauldron. `action` is what cannot happen, such as
    /// `mount /etc`. `detail` is the part of the command that asks for it, such as `-v /etc:/x`.
    pub(crate) fn not_for_projects(&self, action: &str, detail: &str) -> ApiError {
        let name = self.asker().project.as_ref().map_or(String::new(), |project| project.name());
        let problem = format!("cannot {action}: it belongs to Cauldron and not to {name}");
        self.note_refusal(detail, &problem);
        let way = format!("To allow more, click {name} at the top left, then Access.");
        ApiError::forbidden(format!("{problem}. {way}"))
    }

    /// The files of the host belong to the person: there can be logins in them, and settings that make
    /// Git run a program. A project only gets those that somebody has allowed, and those that
    /// Cauldron gives to its environment.
    pub(crate) fn check_own_files(
        &self,
        source: &str,
        target: &str,
        read_only: bool,
    ) -> Result<()> {
        if self.limit().is_none()
            || (self.asker().makes_environment && read_only)
            || self.may_have_file(source, !read_only)
        {
            return Ok(());
        }
        Err(self.not_for_projects(&format!("mount {source}"), &format!("-v {source}:{target}")))
    }

    /// People work in an environment, and agents do. A program in a project must not end one by
    /// mistake, mostly together with itself, and it could not make it again as it was. No permission
    /// changes this.
    pub(crate) fn check_environment(&self, container: &Container<H>, action: &str) -> Result<()> {
        let asker = self.asker();
        let (Some(own), Some(_)) = (&asker.container, &asker.project) else { return Ok(()) };
        let definition = container.definition();
        if !definition.config.labels.contains_key(ENVIRONMENT) {
            return Ok(());
        }
        let why =
            if *own == container.id { "this command runs in it" } else { "people work in it" };
        let problem = format!("cannot {action} {}: {why}", definition.name);
        self.note_refusal("", &problem);
        let project = definition.project.as_deref().map(|id| self.project_of(id));
        let project = project.map_or(String::new(), |project| project.name());
        Err(ApiError::forbidden(format!(
            "{problem}. Stop or rebuild it from the page of {project}."
        )))
    }

    /// Somebody can have taken back what the project could use when the container was made.
    pub(crate) fn check_start(&self, definition: &Definition) -> Result<()> {
        let Some(Foreign { kind, name, .. }) = self.foreign_things(definition).into_iter().next()
        else {
            return Ok(());
        };
        Err(ApiError::forbidden(format!(
            "cannot start {}: the {kind} {name} belongs to another environment",
            definition.name
        )))
    }

    /// What a container uses although its project cannot use it any more.
    pub(crate) fn foreign_things(&self, definition: &Definition) -> Vec<Foreign> {
        let Some(project) = &definition.project else { return Vec::new() };
        let engine = self.for_itself().for_project(&self.project_of(project));
        let (volumes, networks) = (self.volumes.borrow(), self.networks.borrow());
        let names = definition.mounts.iter().filter_map(MountPoint::volume_name);
        let volumes = names.filter_map(|name| volumes.get(name)).filter(|volume| {
            !engine.sees(&volume.definition.project) && !self.is_shared(&volume.name)
        });
        let volumes = volumes.map(|volume| Foreign {
            kind: "volume",
            name: volume.name.clone(),
            owner: volume.definition.project.clone(),
        });
        let networks = definition.networks.iter().filter_map(|it| networks.get(&it.id));
        let networks = networks.filter(|network| !engine.sees_network(network));
        let networks = networks.map(|network| Foreign {
            kind: "network",
            name: network.name().into(),
            owner: network.definition.project.clone(),
        });
        volumes.chain(networks).collect()
    }

    /// Takes out the labels that only Cauldron can give, and returns their names. Files and programs
    /// of a project could claim to be something else with them.
    pub(crate) fn take_own_labels(&self, labels: &mut Labels) -> Vec<String> {
        let asker = self.asker();
        if asker.project.is_none() || asker.makes_environment {
            return Vec::new();
        }
        let is_ours = |name: &String| name.starts_with(OWN_LABELS);
        let ours = labels.keys().filter(|name| is_ours(name)).cloned().collect();
        labels.retain(|name, _| !is_ours(name));
        ours
    }
}

/// Names are for all of Cauldron, as in Docker. This is all that a project learns about the others.
pub(crate) fn name_taken(kind: &str, name: &str) -> ApiError {
    ApiError::conflict(format!(
        "The {kind} name \"{name}\" is already in use by another environment. Choose another one."
    ))
}
