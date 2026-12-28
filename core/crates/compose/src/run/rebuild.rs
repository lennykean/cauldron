//! Makes a project from what its containers say, for commands that do not have its files.

use super::labels::{self, Labelled};
use super::state::Found;
use super::waits::READY;
use crate::docker::{Client, Result};
use crate::project::{Always, Dependency, Network, Project, Service, Volume};
use serde_json::json;
use std::collections::BTreeMap;

/// The services of the containers, with what they depend on.
pub fn project_of(name: &str, containers: &[Found]) -> Project {
    let mut services: BTreeMap<String, Service> = BTreeMap::new();
    for container in containers {
        let service = match container.service() {
            "" => container.name(),
            service => service.into(),
        };
        let service = services.entry(service).or_insert_with(|| {
            let mut service = Service::default();
            service.container.image = container.image.clone();
            service.container.labels = container.labels.clone();
            *service.dependencies_mut() = dependencies(container.label(labels::DEPENDS_ON));
            service
        });
        service.scale = Some(service.scale.unwrap_or(0) + 1);
    }
    Project { name: name.into(), services, ..Project::default() }
}

/// The same with the networks and volumes that belong to the project. Containers can be gone while
/// others still depend on them.
pub async fn with_resources(docker: &Client, name: &str, containers: &[Found]) -> Result<Project> {
    let containers: Vec<Found> =
        containers.iter().filter(|container| !container.is_one_off()).cloned().collect();
    let mut project = project_of(name, &containers);
    for service in project.services.values_mut() {
        for dependency in service.dependencies_mut().values_mut() {
            dependency.required = Always(false);
        }
    }
    for volume in docker.volumes(&labels::of_project(name)).await? {
        let key = volume.labels.unwrap_or_default().get(labels::VOLUME).cloned();
        let name = volume.name;
        let volume = Volume { name, driver: volume.driver, ..Volume::default() };
        project.volumes.insert(key.unwrap_or_default(), volume);
    }
    let label = format!("{}={name}", labels::PROJECT);
    for network in docker.networks(json!({"label": [label]})).await? {
        let key = network.labels.get(labels::NETWORK).cloned();
        let name = network.name;
        let network = Network { name, driver: network.driver, ..Network::default() };
        project.networks.insert(key.unwrap_or_default(), network);
    }
    Ok(project)
}

/// Reads `db:service_healthy:true,cache:service_started:false`. Old versions of Docker Compose have
/// only written the names.
fn dependencies(label: &str) -> BTreeMap<String, Dependency> {
    let entries = label.split(',').filter(|entry| !entry.is_empty());
    let read = |entry: &str| {
        let mut parts = entry.split(':');
        let name = parts.next().unwrap_or_default().to_string();
        let condition = parts.next();
        let restart = parts.next().is_none_or(|text| matches!(text, "true" | "1" | "t"));
        let dependency = Dependency {
            condition: condition.unwrap_or(READY).into(),
            restart,
            required: Always(true),
            ..Dependency::default()
        };
        (name, dependency)
    };
    entries.map(read).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Rc;
    use wci_api::containers::ContainerSummary;

    #[test]
    fn finds_services_and_what_they_depend_on() {
        let container = |service: &str, depends_on: &str| {
            Rc::new(ContainerSummary {
                labels: BTreeMap::from([
                    (labels::SERVICE.into(), service.into()),
                    (labels::DEPENDS_ON.into(), depends_on.into()),
                ]),
                ..ContainerSummary::default()
            })
        };
        let containers = [
            container("web", "db:service_healthy:false,cache"),
            container("web", ""),
            container("db", ""),
        ];
        let project = project_of("p", &containers);
        assert_eq!(project.services["web"].count(), 2);
        let found: Vec<_> = project.services["web"]
            .dependencies()
            .iter()
            .map(|(name, it)| (name.as_str(), it.condition.as_str(), it.restart))
            .collect();
        assert_eq!(found, [("cache", READY, true), ("db", "service_healthy", false)]);
        assert!(project.services["db"].dependencies().is_empty());
    }
}
