//! Changes to containers that exist: their name, their limits, their networks, and whether they are
//! paused.

use crate::api::{ApiError, Response, Result};
use crate::container::{Container, Definition, NetworkUse, Phase};
use crate::host::{NetworkConnection, Runtime};
use crate::networks::{NONE, Network};
use crate::{Engine, Host, config, options};
use std::rc::Rc;
use wci_api::containers::{ContainerUpdated, PolicyName, UpdateContainer};
use wci_api::logins::ThingKind;
use wci_api::networks::{ConnectNetwork, DisconnectNetwork};

impl<H: Host> Engine<H> {
    /// Replaces what the user has asked for, and saves it.
    pub(crate) fn redefine(&self, container: &Container<H>, definition: Definition) -> Result<()> {
        self.save("container", &container.id, &definition)?;
        container.redefine(definition);
        Ok(())
    }

    // --- Pause

    /// Holds all programs of a container, or lets them go on.
    pub(crate) async fn pause(&self, container: &Container<H>, pauses: bool) -> Result<()> {
        let _lock = container.lock.lock().await;
        let id = &container.id;
        if !pauses {
            return match container.phase() {
                Phase::Paused => self.resume(container).await,
                // As in Docker, although it is the client's mistake.
                _ => Err(ApiError::internal(format!("Container {id} is not paused"))),
            };
        }
        match container.phase() {
            Phase::Running => {}
            Phase::Paused => {
                return Err(ApiError::conflict(format!("container {id} is already paused")));
            }
            Phase::Restarting => {
                return Err(ApiError::conflict(format!(
                    "container {id} is restarting, wait until the container is running"
                )));
            }
            _ => return Err(ApiError::conflict(format!("container {id} is not running"))),
        }
        self.host.runtime().pause(id).await?;
        self.set_paused(container, Phase::Running, Phase::Paused, "pause");
        Ok(())
    }

    /// Lets the programs of a paused container go on.
    pub(crate) async fn resume(&self, container: &Container<H>) -> Result<()> {
        self.host.runtime().unpause(&container.id).await?;
        self.set_paused(container, Phase::Paused, Phase::Running, "unpause");
        Ok(())
    }

    fn set_paused(&self, container: &Container<H>, from: Phase, to: Phase, action: &str) {
        // It can have ended in the meantime.
        if container.phase() != from {
            return;
        }
        container.state.borrow_mut().phase = to;
        self.save_state(container);
        container.changed.notify();
        self.emit_container(container, action, []);
    }

    // --- Name

    pub(crate) async fn rename(&self, container: &Rc<Container<H>>, name: &str) -> Result<()> {
        let _lock = container.lock.lock().await;
        let (old, new) = (container.name(), name.strip_prefix('/').unwrap_or(name));
        if new.is_empty() {
            return Err(ApiError::invalid("Neither old nor new names may be empty"));
        }
        if new == old {
            return Err(ApiError::invalid(
                "Renaming a container with the same name as its current name",
            ));
        }
        self.check_name(new).map_err(|error| ApiError {
            message: format!("Error when allocating new name: {}", error.message),
            ..error
        })?;
        let mut definition = (*container.definition()).clone();
        // The other containers in its networks find it by its new name from now on.
        for network in self.networks_of(container) {
            let place = definition.networks.iter().find(|place| place.id == network.id);
            let Some(place) = place.filter(|_| !network.is_predefined()) else { continue };
            let names = network.names_of(container, new, place);
            let endpoint = network.endpoints.borrow().get(&container.id).cloned();
            let Some(mut endpoint) = endpoint else { continue };
            endpoint.names = names;
            if let Some(connection) = network.connection(&endpoint) {
                self.host.runtime().join_network(&container.id, &connection).await?;
            }
            network.endpoints.borrow_mut().insert(container.id.clone(), endpoint);
        }
        definition.name = new.into();
        self.redefine(container, definition)?;
        self.emit_container(container, "rename", [("oldName".into(), format!("/{old}"))]);
        Ok(())
    }

    // --- Limits and the restart policy

    pub(crate) async fn update(
        &self,
        container: &Rc<Container<H>>,
        body: &str,
    ) -> Result<Response> {
        let (wanted, mut warnings) = options::parse::<UpdateContainer>(options::UPDATE, body)?;
        let _lock = container.lock.lock().await;
        let mut definition = (*container.definition()).clone();
        let host = &mut definition.host_config;
        let conflict = |problem: &str| {
            Err(ApiError::conflict(format!("Cannot update container {}: {problem}", container.id)))
        };
        // First whatever makes no sense by itself, for example a limit of a few bytes.
        let mut alone = wci_api::containers::HostConfig {
            memory: wanted.memory,
            memory_swap: wanted.memory_swap,
            memory_reservation: wanted.memory_reservation,
            nano_cpus: wanted.nano_cpus,
            cpu_period: wanted.cpu_period,
            cpu_quota: wanted.cpu_quota,
            cpu_shares: wanted.cpu_shares,
            cpuset_cpus: wanted.cpuset_cpus.clone(),
            ..<_>::default()
        };
        alone.memory = if alone.memory == 0 { host.memory } else { alone.memory };
        config::check_limits(&mut alone, &self.machine)?;
        if wanted.memory_swap > 0 {
            warnings.push(config::NO_SWAP_WARNING.into());
        }

        for (new, old, problem) in [
            (
                wanted.nano_cpus,
                host.cpu_period,
                "Nano CPUs cannot be updated as CPU Period has already been set",
            ),
            (
                wanted.nano_cpus,
                host.cpu_quota,
                "Nano CPUs cannot be updated as CPU Quota has already been set",
            ),
            (
                wanted.cpu_period,
                host.nano_cpus,
                "CPU Period cannot be updated as NanoCPUs has already been set",
            ),
            (
                wanted.cpu_quota,
                host.nano_cpus,
                "CPU Quota cannot be updated as NanoCPUs has already been set",
            ),
        ] {
            if new > 0 && old > 0 {
                return conflict(&format!("Conflicting options: {problem}"));
            }
        }
        if wanted.memory > host.memory_swap && host.memory_swap > 0 && wanted.memory_swap == 0 {
            return conflict(
                "Memory limit should be smaller than already set memoryswap limit, update the memoryswap at the same time",
            );
        }
        for (old, new) in [
            (&mut host.cpu_shares, wanted.cpu_shares),
            (&mut host.nano_cpus, wanted.nano_cpus),
            (&mut host.cpu_period, wanted.cpu_period),
            (&mut host.cpu_quota, wanted.cpu_quota),
            (&mut host.memory, wanted.memory),
            (&mut host.memory_swap, wanted.memory_swap),
            (&mut host.memory_reservation, wanted.memory_reservation),
        ] {
            if new != 0 {
                *old = new;
            }
        }
        if host.memory > 0 && host.memory_swap == 0 {
            host.memory_swap = -1;
        }
        if !wanted.cpuset_cpus.is_empty() {
            host.cpuset_cpus = wanted.cpuset_cpus;
        }
        if let Some(limit) = wanted.pids_limit {
            host.pids_limit = Some(limit.max(0));
        }
        if let Some(policy) = wanted.restart_policy {
            if host.auto_remove && policy.name != PolicyName::No {
                return conflict(
                    "Restart policy cannot be updated because AutoRemove is enabled for the container",
                );
            }
            host.restart_policy = policy;
            config::check_restart_policy(host)?;
        }

        let previous = container.definition();
        let limits = config::limits(host);
        let has_new_limits = limits != config::limits(&previous.host_config);
        // A lower memory limit can kill a process immediately. Save first so even that
        // exit sees the matching restart policy.
        self.journal.put(&format!("container/{}", container.id), &definition)?;
        if let Err(error) = self.journal.flush() {
            return Err(self.undo_update(container, error.into()));
        }
        container.redefine(definition);
        if has_new_limits
            && container.phase().is_active()
            && let Err(error) = self.host.runtime().update(&container.id, &limits).await
        {
            let mut restored = (*container.definition()).clone();
            restored.host_config = previous.host_config.clone();
            container.redefine(restored);
            return Err(self.undo_update(container, error.into()));
        }
        self.note_engine_change();
        self.emit_container(container, "update", []);
        let warnings = (!warnings.is_empty()).then_some(warnings);
        Ok(Response::json(200, &ContainerUpdated { warnings }))
    }

    fn undo_update(&self, container: &Container<H>, error: ApiError) -> ApiError {
        // Even a failed flush can leave the new definition on disk.
        if let Err(undo) = self.save("container", &container.id, &*container.definition()) {
            self.host.warn(&format!(
                "Cannot restore settings for {} after {error}: {undo}",
                container.id
            ));
            return ApiError::internal("Container settings may change after restart.");
        }
        error
    }

    // --- Networks

    pub(crate) async fn connect_network(&self, name: &str, body: &str) -> Result<Response> {
        let (wanted, _) = options::parse::<ConnectNetwork>(options::CONNECT, body)?;
        let network = self.network(name)?;
        self.ask_for_thing(ThingKind::Container, &wanted.container).await;
        let container = self.container_in_body(&wanted.container)?;
        let _lock = container.lock.lock().await;
        let mut definition = (*container.definition()).clone();
        let is_active = container.phase().is_active();
        if definition.network_owner().is_some() {
            return Err(ApiError::invalid(
                "container sharing network namespace with another container or host cannot be connected to any other network",
            ));
        }
        if network.name() == NONE || definition.networks.iter().any(|it| it.name == NONE) {
            return Err(ApiError::invalid(
                "container cannot be connected to multiple networks with one of the networks in private (none) mode",
            ));
        }
        let place = network.place(wanted.endpoint_config.unwrap_or_default())?;
        if is_active && network.has(&container.id) {
            return Err(ApiError::forbidden(format!(
                "endpoint with name {} already exists in network {}",
                container.name(),
                network.name()
            )));
        }
        let is_running = matches!(container.phase(), Phase::Running | Phase::Paused);
        if is_running {
            self.join_now(&container, &network, &place).await?;
        }
        definition.networks.retain(|other| other.id != network.id);
        definition.networks.push(place);
        self.redefine(&container, definition)?;
        if is_running {
            self.emit_network("connect", &network, &container.id);
        }
        Ok(Response::empty(200))
    }

    async fn join_now(
        &self,
        container: &Container<H>,
        network: &Network,
        place: &NetworkUse,
    ) -> Result<()> {
        let endpoint = self.find_place(container, network, place)?;
        let connection: Option<NetworkConnection> = network.connection(&endpoint);
        // Nobody else can take the address while the machine is at work.
        network.endpoints.borrow_mut().insert(container.id.clone(), endpoint);
        if let Some(connection) = connection
            && let Err(error) = self.host.runtime().join_network(&container.id, &connection).await
        {
            network.endpoints.borrow_mut().remove(&container.id);
            return Err(error.into());
        }
        Ok(())
    }

    pub(crate) async fn disconnect_network(&self, name: &str, body: &str) -> Result<Response> {
        let (wanted, _) = options::parse::<DisconnectNetwork>(options::DISCONNECT, body)?;
        // Docker also looks for connections that are left over from containers that are gone. There
        // are none here, so `force` changes nothing.
        let network = self.network(name)?;
        self.ask_for_thing(ThingKind::Container, &wanted.container).await;
        let container = self.container_in_body(&wanted.container)?;
        let _lock = container.lock.lock().await;
        let mut definition = (*container.definition()).clone();
        if !definition.networks.iter().any(|place| place.id == network.id) {
            return Err(ApiError::internal(format!(
                "container {} is not connected to network {}",
                container.id,
                network.name()
            )));
        }
        let endpoint = network.endpoints.borrow().get(&container.id).cloned();
        if let Some(endpoint) = endpoint {
            self.host.runtime().leave_network(&container.id, &endpoint.wire).await?;
        }
        definition.networks.retain(|place| place.id != network.id);
        self.redefine(&container, definition)?;
        if network.endpoints.borrow_mut().remove(&container.id).is_some() {
            self.emit_network("disconnect", &network, &container.id);
        }
        Ok(Response::empty(200))
    }

    fn container_in_body(&self, text: &str) -> Result<Rc<Container<H>>> {
        if text.is_empty() {
            return Err(ApiError::invalid("invalid name or ID supplied: \"\""));
        }
        self.container(text)
    }
}
