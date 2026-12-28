//! What the programs of a project have done with what does not belong to it, and what they have tried
//! in vain. People ask for this later: what was this agent up to, and does anybody still need this?

use crate::access::{EVERYTHING, ONE};
use crate::host::Clock;
use crate::project::Project;
use crate::{Engine, Host};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::Duration;
use wci_api::access::{Refusal, Use};
use wci_api::logins;

/// The kind of the entry in the journal, for each project.
const KIND: &str = "history";
/// How many refusals there are for each project.
const MOST: usize = 200;
/// How long a text can be, in letters.
const LONGEST: usize = 300;
/// How long the journal can wait. A program can try a thousand things in a second.
const PAUSE: Duration = Duration::from_secs(5);

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct History {
    /// The newest one comes first.
    pub refused: Vec<Refusal>,
    /// The last time for each line in the list of what the project may use, by the ID of the line.
    pub used: BTreeMap<String, Use>,
    /// The journal gets this in a moment.
    #[serde(skip)]
    is_changed: bool,
}

impl History {
    fn refuse(&mut self, mut new: Refusal) {
        let is_same = |old: &Refusal| {
            (&old.request, &old.reason, &old.by) == (&new.request, &new.reason, &new.by)
        };
        if let Some(at) = self.refused.iter().position(is_same) {
            new.count = self.refused.remove(at).count.saturating_add(1);
        }
        self.refused.insert(0, new);
        self.refused.truncate(MOST);
    }
}

impl<H: Host> Engine<H> {
    /// Takes note of something that whoever asks may not do. `detail` is the part of the request that
    /// it is about, if the request alone does not say it.
    pub(crate) fn note_refusal(&self, detail: &str, reason: &str) {
        let Some(project) = &self.asker().project else { return };
        let request = self.asker().request.as_deref().unwrap_or_default();
        let request =
            if detail.is_empty() { request.into() } else { format!("{request} {detail} …") };
        project.history.borrow_mut().refuse(Refusal {
            request: shorten(&request),
            reason: shorten(reason),
            by: self.describe_asker(),
            time: self.now().milliseconds(),
            count: 1,
        });
        self.save_history_soon(project);
    }

    /// Something has the name that somebody asks for, but it belongs to others.
    pub(crate) fn note_hidden(&self, kind: &str, name: &str) {
        let project = self.asker().project.as_ref().map_or(String::new(), |project| project.name());
        let reason = format!("there is a {kind} {name}, but it does not belong to {project}");
        self.note_refusal("", &reason);
    }

    /// Somebody has got something. `owner` is the project that it belongs to.
    pub(crate) fn note_use(&self, owner: &Option<String>) {
        let Some(project) = &self.asker().project else { return };
        if owner.as_ref() == Some(&project.id) {
            return;
        }
        let one = owner.as_ref().filter(|id| project.reach.borrow().projects.contains(*id));
        let line = one.map_or(EVERYTHING.into(), |id| format!("{ONE}{id}"));
        let new = Use { time: self.now().milliseconds(), by: self.describe_asker() };
        project.history.borrow_mut().used.insert(line, new);
        self.save_history_soon(project);
    }

    /// An agent has got what `line` is about, or some program.
    pub(crate) fn note_agent(&self, line: &str, agent: Option<&str>) {
        let Some(project) = &self.asker().project else { return };
        let by = logins::Asker { agent: agent.map(str::to_owned), ..self.describe_asker() };
        let new = Use { time: self.now().milliseconds(), by };
        project.history.borrow_mut().used.insert(line.into(), new);
        self.save_history_soon(project);
    }

    fn describe_asker(&self) -> logins::Asker {
        let id = self.asker().container.as_deref().unwrap_or_default();
        let container = self.containers.borrow().get(id).map(|container| container.name());
        let is_build = self.building.borrow().contains_key(id);
        let build = if is_build { "docker build" } else { "" };
        let container = container.unwrap_or_else(|| build.into());
        logins::Asker { container, ..logins::Asker::default() }
    }

    fn save_history_soon(&self, project: &Rc<Project>) {
        if std::mem::replace(&mut project.history.borrow_mut().is_changed, true) {
            return;
        }
        let (engine, project) = (self.clone(), project.clone());
        self.spawn(async move {
            engine.host.clock().sleep(PAUSE).await;
            project.history.borrow_mut().is_changed = false;
            if engine.projects.borrow().contains_key(&project.id) {
                let key = format!("{KIND}/{}", project.id);
                engine.warn_if_failed(engine.journal.put(&key, &*project.history.borrow()));
            }
        });
    }

    pub(crate) fn forget_history(&self, project: &str) {
        self.forget(KIND, project);
    }
}

/// A request in the words of the `docker` command, because people know those.
pub(crate) fn in_words(method: &str, parts: &[&str], search: &str) -> String {
    let words = match (method, parts) {
        (_, ["containers", "create"]) => "docker run".into(),
        (_, ["containers", "prune"]) => "docker container prune".into(),
        ("DELETE", ["containers", id]) => format!("docker rm {id}"),
        (_, ["containers", id, action]) => {
            let command = match *action {
                "json" => "inspect",
                "changes" => "diff",
                "archive" => "cp",
                action => action,
            };
            format!("docker {command} {id}")
        }
        (_, ["images", "create"]) => "docker pull".into(),
        (_, ["images", "get"]) => "docker save".into(),
        (_, ["images", "prune"]) => "docker image prune".into(),
        ("DELETE", ["images", name @ ..]) => format!("docker rmi {}", name.join("/")),
        (_, ["images", name @ .., "json"]) => format!("docker inspect {}", name.join("/")),
        (_, ["images", name @ .., "get"]) => format!("docker save {}", name.join("/")),
        (_, ["images", name @ .., action]) => format!("docker {action} {}", name.join("/")),
        (_, ["networks", action @ ("create" | "prune")]) => format!("docker network {action}"),
        ("DELETE", ["networks", name]) => format!("docker network rm {name}"),
        (_, ["networks", name]) => format!("docker network inspect {name}"),
        (_, ["networks", name, action]) => format!("docker network {action} {name}"),
        (_, ["volumes", action @ ("create" | "prune")]) => format!("docker volume {action}"),
        ("DELETE", ["volumes", name]) => format!("docker volume rm {name}"),
        (_, ["volumes", name]) => format!("docker volume inspect {name}"),
        (_, ["commit"]) => "docker commit".into(),
        (_, ["build"] | ["cauldron", "v1", "build"]) => "docker build".into(),
        (_, ["cauldron", "v1", "projects", command]) => format!("docker compose {command}"),
        // The rest says whose files it is about.
        (_, ["cauldron", "v1", "files", ..]) => format!("{method} /{}?{search}", parts.join("/")),
        _ => format!("{method} /{}", parts.join("/")),
    };
    shorten(&words)
}

/// Strangers write these texts, so nothing in them should do anything on a screen.
fn shorten(text: &str) -> String {
    let plain = |letter: char| if letter.is_control() { ' ' } else { letter };
    let mut letters = text.chars().map(plain);
    let mut short: String = letters.by_ref().take(LONGEST).collect();
    if letters.next().is_some() {
        short.push('…');
    }
    short
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_become_commands() {
        for (request, expected) in [
            ("POST /containers/create", "docker run"),
            ("DELETE /containers/db", "docker rm db"),
            ("GET /containers/db/json", "docker inspect db"),
            ("PUT /containers/db/archive", "docker cp db"),
            ("POST /containers/db/exec", "docker exec db"),
            ("DELETE /images/ghcr.io/a/b:1", "docker rmi ghcr.io/a/b:1"),
            ("GET /images/a/b/json", "docker inspect a/b"),
            ("POST /images/a/b/push", "docker push a/b"),
            ("GET /volumes/data", "docker volume inspect data"),
            ("POST /networks/net/connect", "docker network connect net"),
            ("POST /cauldron/v1/projects/up", "docker compose up"),
            ("POST /cauldron/v1/network/bridge-on", "POST /cauldron/v1/network/bridge-on"),
        ] {
            let (method, path) = request.split_once(" /").unwrap();
            let parts: Vec<&str> = path.split('/').collect();
            assert_eq!(in_words(method, &parts, ""), expected, "{request}");
        }
        let words = in_words("GET", &["cauldron", "v1", "files"], "container=db&path=/etc");
        assert_eq!(words, "GET /cauldron/v1/files?container=db&path=/etc");
    }

    #[test]
    fn texts_are_short_and_plain() {
        assert_eq!(shorten("a\x1b[2Jb\nc"), "a [2Jb c");
        assert_eq!(shorten(&"ä".repeat(1000)).chars().count(), LONGEST + 1);
    }
}
