//! What there is of a project before a command changes something.

use super::labels::{self, Labelled};
use crate::docker::{Client, Result, failure, is_missing};
use crate::project::Project;
use serde_json::json;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::Labels;
use wci_api::containers::{ContainerState, ContainerSummary};

pub type Found = Rc<ContainerSummary>;

#[derive(Clone, Debug, Default)]
pub struct State {
    /// By service. Every service of the project has an entry.
    pub containers: BTreeMap<String, Vec<Found>>,
    /// Containers of services that are no longer in the files, and what `run` has left behind.
    pub orphans: Vec<Found>,
    /// Containers that run `pre_start` hooks, by service.
    pub hooks: BTreeMap<String, Vec<Found>>,
    /// By the name in the files, as everything here.
    pub networks: BTreeMap<String, Existing>,
    pub volumes: BTreeMap<String, Existing>,
    /// Networks and volumes with labels that fit, but others fit better.
    pub leftovers: Vec<String>,
}

/// A network or a volume.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Existing {
    /// Only for networks.
    pub id: String,
    pub name: String,
    /// Empty if somebody else has made it, or an old Docker Compose.
    pub hash: String,
    /// The project that it belongs to, if there is one.
    pub project: String,
}

impl Existing {
    fn new(id: &str, name: &str, labels: &Labels) -> Existing {
        let label = |name: &str| labels.get(name).cloned().unwrap_or_default();
        Existing {
            id: id.into(),
            name: name.into(),
            hash: label(labels::HASH),
            project: label(labels::PROJECT),
        }
    }

    /// Something that was found by its name. Only the project that it belongs to can change it.
    fn by_name(mut self, project: &str) -> Existing {
        if self.project != project {
            self.hash = String::new();
        }
        self
    }
}

/// Finds everything that belongs to a project. Commands that only start containers do not need the
/// networks and volumes.
pub async fn observe(docker: &Client, project: &Project, everything: bool) -> Result<State> {
    let mut state = State::default();
    let mut containers = docker.containers(&labels::containers_of(&project.name), true).await?;
    let has_hooks = project.services.values().any(|service| !service.pre_start.is_empty());
    if everything && has_hooks {
        let filters =
            [(labels::PROJECT, project.name.clone()), (labels::HOOK, labels::PRE_START.into())];
        for hook in docker.containers(&filters, true).await? {
            if !containers.iter().any(|known| known.id == hook.id) {
                containers.push(hook);
            }
        }
    }
    for name in project.services.keys() {
        state.containers.insert(name.clone(), Vec::new());
    }
    for container in containers {
        state.sort_in(project, Rc::new(container));
    }
    if everything {
        state.networks = networks(docker, project, &mut state.leftovers).await?;
        state.volumes = volumes(docker, project, &mut state.leftovers).await?;
    }
    Ok(state)
}

impl State {
    fn sort_in(&mut self, project: &Project, container: Found) {
        let service = container.service().to_string();
        let is_known = project.services.contains_key(&service)
            || project.disabled_services.contains_key(&service);
        if container.is_hook() && is_known {
            self.hooks.entry(service).or_default().push(container);
        } else if !container.is_one_off() && is_known {
            self.containers.entry(service).or_default().push(container);
        } else if !is_busy(&container) {
            self.orphans.push(container);
        }
    }

    /// Whether the project has any container at all.
    pub fn has_containers(&self) -> bool {
        !self.orphans.is_empty() || self.containers.values().any(|found| !found.is_empty())
    }
}

/// A command from `run` that still goes on belongs to somebody, and so does the run of a job.
fn is_busy(container: &ContainerSummary) -> bool {
    let has_ended = matches!(container.state, ContainerState::Exited | ContainerState::Dead);
    !has_ended && (container.is_one_off() || !container.label(labels::JOB_RUN).is_empty())
}

async fn networks(
    docker: &Client,
    project: &Project,
    leftovers: &mut Vec<String>,
) -> Result<BTreeMap<String, Existing>> {
    let labels = format!("{}={}", labels::PROJECT, project.name);
    let mut by_key: BTreeMap<String, Vec<Existing>> = BTreeMap::new();
    for network in docker.networks(json!({"label": [labels]})).await? {
        if let Some(key) = network.labels.get(labels::NETWORK) {
            let existing = Existing::new(&network.id, &network.name, &network.labels);
            by_key.entry(key.clone()).or_default().push(existing);
        }
    }
    let mut networks = BTreeMap::new();
    for (key, wanted) in &project.networks {
        let mut found = by_key.remove(key).unwrap_or_default();
        if wanted.external {
            found = vec![external_network(docker, &wanted.name).await?];
        } else if found.is_empty() {
            match docker.network(&wanted.name).await {
                // Docker also finds networks by the start of their ID.
                Ok(network) if network.name == wanted.name || network.id == wanted.name => {
                    let existing = Existing::new(&network.id, &network.name, &network.labels);
                    found.push(existing.by_name(&project.name));
                }
                Err(error) if !is_missing(&error) => return Err(error),
                _ => {}
            }
        }
        if let Some((selected, others)) = select(found, &wanted.name) {
            leftovers.extend(others.iter().map(|other| {
                let other = format!("network {:?} (id {})", other.name, other.id);
                leftover(&other, key, &selected.name)
            }));
            networks.insert(key.clone(), selected);
        }
    }
    Ok(networks)
}

async fn volumes(
    docker: &Client,
    project: &Project,
    leftovers: &mut Vec<String>,
) -> Result<BTreeMap<String, Existing>> {
    let mut by_key: BTreeMap<String, Vec<Existing>> = BTreeMap::new();
    for volume in docker.volumes(&labels::of_project(&project.name)).await? {
        let labels = volume.labels.unwrap_or_default();
        if let Some(key) = labels.get(labels::VOLUME) {
            let existing = Existing::new("", &volume.name, &labels);
            by_key.entry(key.clone()).or_default().push(existing);
        }
    }
    let mut volumes = BTreeMap::new();
    for (key, wanted) in &project.volumes {
        let mut found = by_key.remove(key).unwrap_or_default();
        if wanted.external || found.is_empty() {
            match docker.volume(&wanted.name).await {
                Ok(volume) => {
                    let labels = volume.labels.unwrap_or_default();
                    let existing = Existing::new("", &volume.name, &labels);
                    found = vec![existing.by_name(&project.name)];
                }
                Err(error) if !is_missing(&error) => return Err(error),
                Err(_) if wanted.external => {
                    return Err(failure(format!("external volume {:?} not found", wanted.name)));
                }
                Err(_) => {}
            }
        }
        if let Some((selected, others)) = select(found, &wanted.name) {
            leftovers.extend(
                others.iter().map(|other| {
                    leftover(&format!("volume {:?}", other.name), key, &selected.name)
                }),
            );
            volumes.insert(key.clone(), selected);
        }
    }
    Ok(volumes)
}

/// The one with the right name, or else the first one. Then the others.
fn select(mut found: Vec<Existing>, name: &str) -> Option<(Existing, Vec<Existing>)> {
    found.sort_by(|a, b| a.name.cmp(&b.name));
    let position = found.iter().position(|it| it.name == name).unwrap_or(0);
    let selected = (position < found.len()).then(|| found.remove(position))?;
    found.retain(|other| other.name != selected.name);
    Some((selected, found))
}

fn leftover(what: &str, key: &str, selected: &str) -> String {
    format!(
        "{what} carries the compose label {key:?} but does not match the compose file (using \
         {selected:?}); it is left untouched — remove it manually if it is no longer needed"
    )
}

async fn external_network(docker: &Client, name: &str) -> Result<Existing> {
    let mut found = docker.networks(json!({"name": [name]})).await?;
    if found.is_empty() {
        // The name can be an ID.
        match docker.network(name).await {
            Ok(network) => found.push(network),
            Err(error) if !is_missing(&error) => return Err(error),
            Err(_) => {}
        }
    }
    found.retain(|network| network.name == name || network.id == name);
    match &found[..] {
        [network] => {
            Ok(Existing { id: network.id.clone(), name: name.into(), ..Existing::default() })
        }
        [] => Err(failure(format!("network {name} declared as external, but could not be found"))),
        _ => Err(failure(format!(
            "multiple networks with name {name:?} were found. Use network ID as `name` to avoid \
             ambiguity"
        ))),
    }
}

/// What people should know about networks and volumes that others have made.
pub fn warnings(project: &Project, state: &State) -> Vec<String> {
    let mut warnings = Vec::new();
    for (key, network) in project.networks.iter().filter(|(_, network)| !network.external) {
        let Some(existing) = state.networks.get(key) else { continue };
        if existing.project != project.name {
            let whose = if existing.project.is_empty() {
                "by compose".into()
            } else {
                format!("for project {:?}", project.name)
            };
            warnings.push(format!(
                "a network with name {} exists but was not created {whose}.\n\
                 Set `external: true` to use an existing network",
                network.name
            ));
        }
    }
    for (key, volume) in project.volumes.iter().filter(|(_, volume)| !volume.external) {
        let Some(existing) = state.volumes.get(key) else { continue };
        if existing.project != project.name {
            let whose = if existing.project.is_empty() {
                "was not created by Docker Compose".into()
            } else {
                format!(
                    "was created for project {:?} (expected {:?})",
                    existing.project, project.name
                )
            };
            warnings.push(format!(
                "volume {:?} already exists but {whose}. Use `external: true` to use an existing \
                 volume",
                volume.name
            ));
        }
    }
    warnings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_the_right_name() {
        let named = |name: &str| Existing { name: name.into(), ..Existing::default() };
        let (selected, others) = select(vec![named("c"), named("a"), named("b")], "b").unwrap();
        assert_eq!((selected, others), (named("b"), vec![named("a"), named("c")]));
        assert_eq!(select(vec![named("c"), named("a")], "b").unwrap().0, named("a"));
        assert_eq!(select(Vec::new(), "b"), None);
    }
}
