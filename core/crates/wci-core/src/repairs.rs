//! Says what a repair of damaged files has found, and repairs those of containers. `volumes.rs` repairs
//! volumes. What the repair itself does is in docs/machine.md, "Damaged files".

use crate::api::{ApiError, Response, Result};
use crate::host::{Gap, Loss, LostFile, Rescued, Runtime, RuntimeError};
use crate::volumes::{ANONYMOUS, VolumeDefinition};
use crate::{Engine, Host, Time};
use serde_json::json;
use std::collections::BTreeMap;
use wci_api::{Labels, RESCUED, RESCUED_NAMES, environments};

/// By these, Compose finds its volumes.
const COMPOSE_PROJECT: &str = "com.docker.compose.project";
const COMPOSE_VOLUME: &str = "com.docker.compose.volume";

/// More than that would hide the rest of the sentence. All names are in a label of their own.
const NAMES_IN_TEXT: usize = 3;
/// If the newest change is this much later than the last one that was saved, something is lost.
const A_MOMENT: f64 = 60_000.0;

/// Nobody reads a file that has said nothing. So the volume or container itself says what was found.
pub(crate) fn note(labels: &mut Labels, from: &str, found: &Rescued) {
    labels.insert(RESCUED.into(), describe(from, found));
    let line = |name: &LostFile| format!("{} {}\n", name.loss.text(), name.path);
    let gap =
        |gap: &Gap| format!("changes {} {} {}\n", time_of(gap.from), time_of(gap.to), gap.files);
    let names: String = found.gaps.iter().map(gap).chain(found.names.iter().map(line)).collect();
    labels.remove(RESCUED_NAMES);
    if !names.is_empty() {
        labels.insert(RESCUED_NAMES.into(), names);
    }
}

/// To the second.
fn time_of(milliseconds: f64) -> String {
    Time(milliseconds as u64 / 1000 * 1_000_000_000).json()
}

/// Says when changes are missing. Whoever knows what they did at that time knows where to look.
fn describe_gaps(gaps: &[Gap]) -> Option<String> {
    let (first, last) = (gaps.first()?, gaps.last()?);
    let (from, to) = (time_of(first.from), time_of(last.to));
    let when = match () {
        _ if first.from == 0.0 => format!("before {to}"),
        _ if from == to => format!("at {from}"),
        _ => format!("between {from} and {to}"),
    };
    let what = match gaps.len() {
        1 => format!("Something that was changed {when} is missing"),
        count => format!("Something is missing in {count} places, all of them from {when}"),
    };
    let files: u64 = gaps.iter().map(|gap| gap.files).sum();
    Some(match files {
        0 => format!(" {what}."),
        1 => format!(" {what}, maybe with a new file."),
        _ => format!(" {what}, with up to {files} new files."),
    })
}

/// Whether this text says what was found in the volume with this name.
pub(crate) fn is_about(text: &str, name: &str) -> bool {
    let after = |start: &str| text.strip_prefix(start)?.strip_prefix(name);
    let rest = after("All files of ").or_else(|| after("What was left of "));
    rest.is_some_and(|rest| rest.starts_with([' ', ':']))
}

fn describe(from: &str, found: &Rescued) -> String {
    let time = time_of;
    let until = time(found.until);
    let mut text = match found.is_complete {
        true => format!("All files of {from} ({}), as they were at {until}.", found.files),
        false => {
            format!("What was left of {from}: {} files, the newest from {until}.", found.files)
        }
    };
    if found.newest > found.until + A_MOMENT {
        text += &format!(" Changes after that, up to {}, are lost.", time(found.newest));
    }
    text += &describe_gaps(&found.gaps).unwrap_or_default();
    for (count, loss, what) in [
        (found.incomplete, Loss::Incomplete, "with zeros where data is gone"),
        (found.missing, Loss::Missing, "of which only the name was left"),
        (found.uncertain, Loss::Uncertain, "that may have lost a change"),
    ] {
        let names = found.names.iter().filter(|name| name.loss == loss);
        let mut names: Vec<&str> =
            names.take(NAMES_IN_TEXT).map(|name| name.path.as_str()).collect();
        if count > names.len() as u64 {
            names.push("...");
        }
        if count > 0 {
            text += &format!(" {count} {what}: {}.", names.join(", "));
        }
    }
    if found.nameless > 0 {
        text += &format!(" {} in lost+found, because their names are gone.", found.nameless);
    }
    text
}

impl<H: Host> Engine<H> {
    /// The list of volumes is damaged. Nobody would see a volume that is not in it, but its files are
    /// still there. So this puts all of them on the list again.
    pub(crate) async fn find_volumes_again(&self) -> std::result::Result<(), String> {
        let count = self.journal.damaged();
        self.host.warn(&format!("{count} lines of the list of containers and volumes are damaged"));
        let stored = match self.host.runtime().stored_volumes().await {
            Ok(stored) => stored,
            Err(RuntimeError::Unsupported(_)) => return Ok(()),
            Err(error) => return Err(error.message()),
        };
        // Those with a dot are Cauldron's own.
        for name in stored.iter().filter(|name| !name.starts_with('.')) {
            if self.volumes.borrow().contains_key(name) {
                continue;
            }
            let text = "The list of volumes was damaged. This one was not in it any more, and was \
                        found again with all of its files.";
            let (project, mut labels) = self.owner_of_found(name);
            labels.insert(RESCUED.into(), text.into());
            if name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                labels.insert(ANONYMOUS.into(), String::new());
            }
            let definition = VolumeDefinition {
                created: self.now(),
                labels,
                project,
                passwords: BTreeMap::new(),
            };
            self.define_volume(name, definition).map_err(|error| error.message)?;
        }
        self.journal.leave_damage().map_err(|error| error.to_string())
    }

    /// The project that a volume belongs to which is not on the list any more, and the labels by which
    /// that finds it. A container that uses the volume knows both. Without one, only the name is left:
    /// Compose begins it with that of the project.
    fn owner_of_found(&self, name: &str) -> (Option<String>, Labels) {
        let containers = self.containers.borrow();
        let definitions = containers.values().map(|container| container.definition());
        let user = definitions
            .filter(|it| it.mounts.iter().any(|mount| mount.volume_name() == Some(name)))
            // Others can have the files of a project, too, but only its own container has these labels.
            .max_by_key(|it| it.config.labels.contains_key(environments::LABEL));
        let Some(user) = user else {
            let projects = self.projects.borrow();
            let fits = projects.values().filter(|project| {
                let rest = name.strip_prefix(&*project.name());
                rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('_'))
            });
            let owner = fits.max_by_key(|project| project.name().len());
            return (owner.map(|project| project.id.clone()), Labels::new());
        };
        let mut labels = user.config.labels.clone();
        labels.retain(|key, _| key.starts_with(environments::LABEL));
        if let Some(project) = user.config.labels.get(COMPOSE_PROJECT)
            && let Some(key) = name.strip_prefix(&format!("{project}_"))
        {
            labels.insert(COMPOSE_PROJECT.into(), project.clone());
            labels.insert(COMPOSE_VOLUME.into(), key.into());
        }
        (user.project.clone(), labels)
    }

    /// Repairs the files of a container that cannot start because they are damaged. The answer says what
    /// was found, and so does a label of the container from then on.
    pub(crate) async fn repair_container(&self, name: &str) -> Result<Response> {
        let container = self.container(name)?;
        if container.phase().is_active() {
            return Err(ApiError::conflict(format!(
                "The container {name} runs, so its files are not damaged"
            )));
        }
        let found = self.host.runtime().rescue_container(&container.id).await;
        let found = found.map_err(|error| ApiError::internal(error.message()))?;
        let mut definition = container.definition().as_ref().clone();
        note(&mut definition.config.labels, &definition.name.clone(), &found);
        let text = definition.config.labels[RESCUED].clone();
        self.redefine(&container, definition)?;
        Ok(Response::json(200, &json!({ "found": text })))
    }
}
