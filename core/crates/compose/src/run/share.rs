//! What containers of a project use of each other: volumes, networks, processes, memory and names.

use super::labels::Labelled;
use super::state::Found;
use crate::docker::{Result, failure};
use crate::project::{Project, Service};
use std::collections::BTreeMap;

/// The services whose volumes a service mounts, too.
pub fn volume_services(service: &Service) -> impl Iterator<Item = &str> {
    let sources = service.container.volumes_from.iter().map(String::as_str);
    let services = sources.filter(|source| !source.starts_with("container:"));
    services.map(|source| source.split(':').next().unwrap_or(source))
}

/// The services that a container of this one cannot be without.
pub fn services(service: &Service) -> impl Iterator<Item = &str> {
    let container = &service.container;
    let modes = [&container.network_mode, &container.ipc, &container.pid];
    modes
        .into_iter()
        .filter_map(|mode| mode.strip_prefix("service:"))
        .chain(volume_services(service))
}

/// Replaces services by the IDs of their containers, because a Docker knows only those.
pub fn resolve(service: &mut Service, containers: &BTreeMap<String, Vec<Found>>) -> Result<()> {
    let find = |name: &str, what: &str| {
        let container = first(containers, name).ok_or_else(|| {
            failure(format!("cannot share {what} with service {name}: container missing"))
        })?;
        Ok::<_, wci_core::ApiError>(container.id.clone())
    };
    let container = &mut service.container;
    for source in &mut container.volumes_from {
        *source = match source.strip_prefix("container:") {
            Some(name) => name.split(':').next().unwrap_or(name).into(),
            None => find(source.split(':').next().unwrap_or(source), "volume")?,
        };
    }
    for (mode, what) in [
        (&mut container.network_mode, "network namespace"),
        (&mut container.ipc, "IPC namespace"),
        (&mut container.pid, "PID namespace"),
    ] {
        if let Some(name) = mode.strip_prefix("service:") {
            *mode = format!("container:{}", find(name, what)?);
        }
    }
    Ok(())
}

fn first<'c>(containers: &'c BTreeMap<String, Vec<Found>>, service: &str) -> Option<&'c Found> {
    containers.get(service)?.iter().min_by_key(|container| container.name())
}

/// The names under which the container of a service finds others, as `container:name`.
pub fn links(
    project: &Project,
    service: &Service,
    number: u32,
    containers: &BTreeMap<String, Vec<Found>>,
) -> Vec<String> {
    let mut links = Vec::new();
    let separator = project.separator();
    for link in &service.links {
        let (other, alias) = link.split_once(':').unwrap_or((link, link));
        for container in containers.get(other).into_iter().flatten() {
            let target = container.name();
            links.push(format!("{target}:{alias}"));
            links.push(format!("{target}:{other}{separator}{number}"));
            links.push(format!("{target}:{}", project.usual_name(other, &number.to_string())));
        }
    }
    for link in &service.external_links {
        let (other, alias) = link.split_once(':').unwrap_or((link, link));
        links.push(format!("{other}:{alias}"));
    }
    links
}

/// The same for a command of `run`, which finds the containers of its own service.
pub fn links_to_own(
    project: &Project,
    name: &str,
    containers: &BTreeMap<String, Vec<Found>>,
) -> Vec<String> {
    let prefix = format!("{}{}", project.name, project.separator());
    let mut links = Vec::new();
    for container in containers.get(name).into_iter().flatten() {
        let target = container.name();
        links.push(format!("{target}:{name}"));
        links.push(format!("{target}:{}", target.strip_prefix(&prefix).unwrap_or(&target)));
        links.push(format!("{target}:{target}"));
    }
    links
}
