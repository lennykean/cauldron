//! Containers that have the network of another one: `--network container:db`, and
//! `network_mode: service:db` in a Compose file. Both have the same addresses and one `localhost`.

use crate::api::{ApiError, Result};
use crate::container::{Container, Definition, Phase};
use crate::host::NetworkConnection;
use crate::{Engine, Host};
use std::rc::Rc;
use wci_api::containers::{Config, HostConfig, NetworkingConfig};

/// How a network mode begins that names another container.
pub(crate) const MODE: &str = "container:";

impl Definition {
    /// The ID of the container whose network this one has.
    pub fn network_owner(&self) -> Option<&str> {
        self.host_config.network_mode.strip_prefix(MODE)
    }
}

pub(crate) fn is_shared(network_mode: &str) -> bool {
    network_mode.starts_with(MODE)
}

/// Refuses what only the other container can have, with Docker's messages.
fn check(config: &Config, host: &HostConfig) -> Result<()> {
    let has = |list: &Option<Vec<String>>| list.as_ref().is_some_and(|list| !list.is_empty());
    let problem = if host.network_mode == MODE {
        "invalid network mode: invalid container format container:<name|id>"
    } else if !config.hostname.is_empty() {
        "conflicting options: hostname and the network mode"
    } else if has(&host.links) {
        "conflicting options: container type network can't be used with links. This would result in \
         undefined behavior"
    } else if has(&host.extra_hosts) {
        "conflicting options: custom host-to-IP mapping and the network mode"
    } else if host.publish_all_ports || !host.port_bindings.is_empty() {
        "conflicting options: port publishing and the container type network mode"
    } else if !config.exposed_ports.is_empty() {
        "conflicting options: port exposing and the container type network mode"
    } else {
        return Ok(());
    };
    Err(ApiError::invalid(problem))
}

impl<H: Host> Engine<H> {
    /// Finds the container whose network a new one gets, if it does not get its own. From outside,
    /// both are one computer, so they have one name as well.
    pub(crate) fn settle_sharing(
        &self,
        config: &mut Config,
        host: &mut HostConfig,
        networking_config: &mut NetworkingConfig,
        warnings: &mut Vec<String>,
    ) -> Result<()> {
        let Some(name) = host.network_mode.strip_prefix(MODE) else { return Ok(()) };
        check(config, host)?;
        // Docker only looks for it when the new one starts.
        let owner = self.container(name).map_err(|error| {
            // With 404, clients believe that the image is missing.
            ApiError::invalid(format!("joining network namespace of container: {}", error.message))
        })?;
        let definition = owner.definition();
        config.hostname = definition.config.hostname.clone();
        config.domainname = definition.config.domainname.clone();

        let endpoints = std::mem::take(&mut networking_config.endpoints_config);
        let has_other = endpoints.keys().any(|network| *network != host.network_mode);
        let has = |list: &Option<Vec<String>>| list.as_ref().is_some_and(|list| !list.is_empty());
        for (is_there, what) in [
            (has_other, "NetworkingConfig.EndpointsConfig"),
            (has(&host.dns_search), "HostConfig.DnsSearch"),
            (has(&host.dns_options), "HostConfig.DnsOptions"),
        ] {
            if is_there {
                let owner = &definition.name;
                warnings.push(format!(
                    "{what} has no effect, because the container has the network of {owner}"
                ));
            }
        }
        host.network_mode = format!("{MODE}{}", owner.id);
        Ok(())
    }

    /// If a container that starts has the network of another one, that one has to run.
    pub(crate) fn check_network_owner(&self, container: &Container<H>) -> Result<()> {
        let definition = container.definition();
        let Some(id) = definition.network_owner() else { return Ok(()) };
        let owner = self.containers.borrow().get(id).cloned().ok_or_else(|| {
            ApiError::not_found(format!(
                "joining network namespace of container: No such container: {id}"
            ))
        })?;
        match owner.phase() {
            Phase::Running | Phase::Paused => Ok(()),
            Phase::Restarting => Err(ApiError::conflict(format!(
                "container {id} is restarting, wait until the container is running"
            ))),
            phase => Err(ApiError::conflict(format!(
                "cannot join network namespace of a non running container: container {} is {}",
                owner.name(),
                phase.name()
            ))),
        }
    }

    /// The container that has the addresses, if they are not this one's own.
    pub(crate) fn network_owner(&self, container: &Container<H>) -> Option<Rc<Container<H>>> {
        let id = container.definition().network_owner()?.to_owned();
        let owner = self.containers.borrow().get(&id).cloned()?;
        // That one can have the network of a third one. Each has to exist before the next one, so
        // this comes to an end.
        self.network_owner(&owner).or(Some(owner))
    }

    /// The places that a container has in networks at this moment.
    pub(crate) fn connections_of(&self, container: &Container<H>) -> Vec<NetworkConnection> {
        let networks = self.networks.borrow();
        let definition = container.definition();
        let places = definition.networks.iter().filter_map(|place| networks.get(&place.id));
        let connections = places.filter_map(|network| {
            network.connection(network.endpoints.borrow().get(&container.id)?)
        });
        connections.collect()
    }
}
