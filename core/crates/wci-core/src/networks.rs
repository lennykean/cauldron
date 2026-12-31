//! Networks, the addresses in them, and published ports.

use crate::api::{ApiError, Response, Result, Version};
use crate::config::{parse_port, parse_range};
use crate::container::{Container, Definition, NetworkUse};
use crate::engine::find_by_prefix;
use crate::host::{NetworkConnection, Protocol, PublishedPort};
use crate::limits::name_taken;
use crate::project::Project;
use crate::query::Query;
use crate::{Engine, Host, Time, options};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::net::{IpAddr, Ipv4Addr};
use std::rc::Rc;
use wci_api::containers::PortBinding;
use wci_api::networks::{
    CreateNetwork, EndpointSettings, Ipam, IpamConfig, IpamStatus, NetworkContainer,
    NetworkCreated, NetworkDetails, NetworkStatus, SubnetStatus,
};
use wci_api::{Labels, short_id};

/// The network of containers that do not choose one. As in Docker, its containers cannot find each
/// other by name. Each project has a wire of its own in it, see [`Network::wire`].
pub(crate) const DEFAULT: &str = "bridge";
/// Not really a network. Containers in it have none.
pub(crate) const NONE: &str = "none";

/// The first version that says how many addresses are left.
const WITH_STATUS: Version = Version(1, 52);

pub(crate) struct Network {
    pub id: String,
    pub definition: NetworkDefinition,
    /// The containers that are connected now, by ID.
    pub endpoints: RefCell<BTreeMap<String, Endpoint>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct NetworkDefinition {
    pub name: String,
    pub created: Time,
    pub internal: bool,
    pub labels: Labels,
    /// The ID of the project that it belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Missing for `none`.
    pub subnet: Option<Subnet>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Subnet {
    #[serde(flatten)]
    pub all: Range,
    pub gateway: Ipv4Addr,
    /// Where addresses come from that nobody has chosen. Missing if that is the whole subnet.
    #[serde(default)]
    pub range: Option<Range>,
}

/// All addresses that begin in the same way, such as `10.0.0.0/8`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Range {
    pub base: Ipv4Addr,
    pub prefix_length: u8,
}

/// Older containers in the default network found each other like this, and only there.
const NO_LINKS: &str = "HostConfig.Links is not supported: use a network, where containers find each \
     other by name";

/// What a container calls another one, and the name that everybody has for that: `shop-db-1:db`
/// stands for `db` and `shop-db-1`.
fn parse_link(link: &str) -> (String, String) {
    let (other, name) = link.split_once(':').unwrap_or((link, link));
    let plain = |name: &str| name.trim_start_matches('/').to_string();
    (plain(name), plain(other))
}

/// A container's place in a network.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Endpoint {
    pub id: String,
    /// What the machine calls the network, see [`Network::wire`].
    pub wire: String,
    pub address: Option<Ipv4Addr>,
    pub mac: String,
    pub names: Vec<String>,
    pub links: Vec<(String, String)>,
}

impl Range {
    /// Reads `10.0.0.0/8`. `what` is Docker's name for it in messages.
    fn parse(text: &str, what: &str) -> Result<Self> {
        let invalid = || invalid_config(format!("invalid {what} {text}"));
        let (address, length) = text.split_once('/').ok_or_else(invalid)?;
        let address: IpAddr = address.parse().map_err(|_| invalid())?;
        let IpAddr::V4(base) = address else {
            return Err(ApiError::invalid("IPAM.Config is not supported for IPv6 addresses"));
        };
        let prefix_length = length.parse().ok().filter(|length| *length <= 32);
        let range = Range { base, prefix_length: prefix_length.ok_or_else(invalid)? };
        let first = range.first();
        if first != base {
            let better = Range { base: first, ..range };
            return Err(invalid_config(format!("invalid {what} {text}: it should be {better}")));
        }
        Ok(range)
    }

    fn size(self) -> u64 {
        1 << (32 - self.prefix_length)
    }

    fn first(self) -> Ipv4Addr {
        Ipv4Addr::from((u64::from(u32::from(self.base)) & !(self.size() - 1)) as u32)
    }

    pub fn contains(self, address: Ipv4Addr) -> bool {
        Range { base: address, ..self }.first() == self.base
    }

    fn overlaps(self, other: Range) -> bool {
        self.contains(other.base) || other.contains(self.base)
    }
}

impl std::fmt::Display for Range {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.base, self.prefix_length)
    }
}

/// Docker finds all problems of a network at once. wci stops at the first one, but the words are the
/// same.
fn invalid_config(problem: String) -> ApiError {
    ApiError::invalid(format!("invalid network config:\n{problem}"))
}

fn invalid_endpoint(problem: impl std::fmt::Display) -> ApiError {
    ApiError::invalid(format!("invalid endpoint settings:\n{problem}"))
}

impl Subnet {
    fn new(base: Ipv4Addr, prefix_length: u8) -> Self {
        let gateway = Ipv4Addr::from(u32::from(base) + 1);
        Subnet { all: Range { base, prefix_length }, gateway, range: None }
    }

    /// Docker's own pool: 172.17.0.0/16 to 172.31.0.0/16, then pieces of 192.168.0.0/16.
    fn pool() -> impl Iterator<Item = Subnet> {
        let large = (17..32).map(|second| Subnet::new(Ipv4Addr::new(172, second, 0, 0), 16));
        let small = (0..16).map(|third| Subnet::new(Ipv4Addr::new(192, 168, third * 16, 0), 20));
        large.chain(small)
    }

    /// The one that the user has chosen.
    fn choose(config: &IpamConfig) -> Result<Self> {
        let outside = |what: &str, given: &str, detail: &str| {
            let parent = if config.subnet.is_empty() { "invalid Prefix" } else { &config.subnet };
            invalid_config(format!("invalid {what} {given}: parent subnet {parent} {detail}"))
        };
        let not_there = "doesn't contain this address";
        if config.subnet.is_empty() {
            return Err(outside("gateway", &config.gateway, not_there));
        }
        let all = Range::parse(&config.subnet, "subnet")?;
        // One for the gateway, one for a container, and the first and the last one are special.
        if all.prefix_length > 30 {
            return Err(invalid_config(format!("the subnet {all} is too small")));
        }
        let range = match config.ip_range.as_str() {
            "" => None,
            text => Some(Range::parse(text, "ip-range")?),
        };
        if range.is_some_and(|range| {
            range.prefix_length < all.prefix_length || !all.contains(range.base)
        }) {
            return Err(outside("ip-range", &config.ip_range, "doesn't contain ip-range"));
        }
        let mut subnet = Subnet { range, ..Subnet::new(all.base, all.prefix_length) };
        if let Some(range) = range {
            // As in Docker. Only the very first address of a subnet cannot be used.
            subnet.gateway = if range.base == all.base { subnet.gateway } else { range.base };
        }
        if !config.gateway.is_empty() {
            let gateway = config.gateway.parse().ok().filter(|address| all.contains(*address));
            subnet.gateway =
                gateway.ok_or_else(|| outside("gateway", &config.gateway, not_there))?;
        }
        Ok(subnet)
    }

    /// All addresses that containers can get.
    fn addresses(self) -> impl Iterator<Item = Ipv4Addr> {
        let range = self.range.unwrap_or(self.all);
        let first = u64::from(u32::from(range.base));
        let special = self.special_addresses();
        (first..first + range.size())
            .map(|number| Ipv4Addr::from(number as u32))
            .filter(move |address| !special.contains(address))
    }

    /// The ones that no container can have: the subnet's own one, the one for everybody in it, and
    /// the gateway.
    fn special_addresses(self) -> [Ipv4Addr; 3] {
        let last = u64::from(u32::from(self.all.base)) + self.all.size() - 1;
        [self.all.base, Ipv4Addr::from(last as u32), self.gateway]
    }

    /// `taken` are the addresses of containers.
    fn status(self, taken: impl Iterator<Item = Ipv4Addr>) -> SubnetStatus {
        let in_use: BTreeSet<_> = self.special_addresses().into_iter().chain(taken).collect();
        let range = self.range.unwrap_or(self.all);
        let in_range = in_use.iter().filter(|address| range.contains(**address)).count();
        SubnetStatus {
            ips_in_use: in_use.len() as u64,
            dynamic_ips_available: range.size() - in_range as u64,
        }
    }
}

impl Network {
    pub fn restore((id, definition): (String, NetworkDefinition)) -> (String, Rc<Self>) {
        (id.clone(), Rc::new(Network { id, definition, endpoints: RefCell::default() }))
    }

    pub fn restore_with_endpoints(
        id: String,
        definition: NetworkDefinition,
        endpoints: BTreeMap<String, Endpoint>,
    ) -> (String, Rc<Self>) {
        (id.clone(), Rc::new(Network { id, definition, endpoints: RefCell::new(endpoints) }))
    }

    pub fn name(&self) -> &str {
        &self.definition.name
    }

    pub fn driver(&self) -> &'static str {
        if self.definition.subnet.is_some() { "bridge" } else { "null" }
    }

    pub fn is_predefined(&self) -> bool {
        [DEFAULT, NONE].contains(&self.name())
    }

    /// The way out, if the network has one.
    pub fn gateway(&self) -> Option<Ipv4Addr> {
        self.definition.subnet.filter(|_| !self.definition.internal).map(|subnet| subnet.gateway)
    }

    /// Finds an address for a container, or checks whether the one that the user has chosen is free.
    fn free_address(&self, chosen: Option<Ipv4Addr>) -> Result<Option<Ipv4Addr>> {
        let Some(subnet) = self.definition.subnet else { return Ok(None) };
        let endpoints = self.endpoints.borrow();
        let is_free =
            |address: &Ipv4Addr| !endpoints.values().any(|it| it.address == Some(*address));
        if let Some(chosen) = chosen {
            if chosen == subnet.gateway || !is_free(&chosen) {
                return Err(ApiError::forbidden("Address already in use"));
            }
            return Ok(Some(chosen));
        }
        subnet.addresses().find(is_free).map(Some).ok_or_else(|| {
            ApiError::conflict(format!("The network {} has no free address", self.name()))
        })
    }

    /// What a client has chosen for a container in this network.
    pub fn place(&self, settings: EndpointSettings) -> Result<NetworkUse> {
        let EndpointSettings { aliases, links, ipam_config, mac_address, .. } = settings;
        let links = links.unwrap_or_default();
        if self.is_predefined() && !links.is_empty() {
            return Err(ApiError::invalid(NO_LINKS));
        }
        if self.is_predefined() && aliases.as_ref().is_some_and(|aliases| !aliases.is_empty()) {
            return Err(invalid_endpoint(
                "network-scoped aliases are only supported for user-defined networks",
            ));
        }
        let address = match ipam_config.unwrap_or_default().ipv4_address.as_str() {
            "" => None,
            _ if self.is_predefined() => {
                return Err(invalid_endpoint(
                    "user-specified IP address is supported on user-defined networks only",
                ));
            }
            text => {
                let subnet = self.definition.subnet.map(|subnet| subnet.all);
                let address: Option<Ipv4Addr> = text.parse().ok();
                let address = address.filter(|it| subnet.is_some_and(|all| all.contains(*it)));
                Some(address.ok_or_else(|| {
                    invalid_endpoint(format!("no configured subnet contains IP address {text}"))
                })?)
            }
        };
        let is_mac = |text: &str| {
            let is_byte = |part: &str| part.len() == 2 && u8::from_str_radix(part, 16).is_ok();
            text.split([':', '-']).count() == 6 && text.split([':', '-']).all(is_byte)
        };
        let mac = Some(mac_address).filter(|mac| !mac.is_empty());
        if let Some(mac) = mac.iter().find(|mac| !is_mac(mac)) {
            return Err(invalid_endpoint(format!("address {mac}: invalid MAC address")));
        }
        let mac = mac.map(|mac| mac.replace('-', ":").to_ascii_lowercase());
        let (id, name) = (self.id.clone(), self.name().into());
        Ok(NetworkUse { id, name, aliases, links, address, mac })
    }

    /// Whether a container is connected now.
    pub fn has(&self, container: &str) -> bool {
        self.endpoints.borrow().contains_key(container)
    }

    fn describe(&self, labels: Labels) -> NetworkDetails {
        let subnets = self.definition.subnet.iter().map(|subnet| IpamConfig {
            subnet: subnet.all.to_string(),
            gateway: subnet.gateway.to_string(),
            ip_range: subnet.range.map_or(String::new(), |range| range.to_string()),
        });
        NetworkDetails {
            name: self.name().into(),
            id: self.id.clone(),
            created: self.definition.created,
            scope: "local".into(),
            driver: self.driver().into(),
            enable_ipv4: true,
            ipam: Ipam { driver: "default".into(), options: None, config: Some(subnets.collect()) },
            internal: self.definition.internal,
            labels,
            ..NetworkDetails::default()
        }
    }

    fn status(&self) -> NetworkStatus {
        let endpoints = self.endpoints.borrow();
        let subnets = self.definition.subnet.iter().map(|subnet| {
            let taken = endpoints.values().filter_map(|endpoint| endpoint.address);
            (subnet.all.to_string(), subnet.status(taken))
        });
        NetworkStatus { ipam: IpamStatus { subnets: subnets.collect() } }
    }

    /// Everything that finds a container in this network. `name` can be a new one.
    pub fn names_of<H: Host>(
        &self,
        container: &Container<H>,
        name: &str,
        place: &NetworkUse,
    ) -> Vec<String> {
        if self.is_predefined() {
            return Vec::new();
        }
        let aliases = place.aliases.iter().flatten().cloned();
        let mut names: Vec<String> = [name.to_owned()].into_iter().chain(aliases).collect();
        names.extend([
            short_id(&container.id).to_owned(),
            container.definition().config.hostname.clone(),
        ]);
        let mut seen = BTreeSet::new();
        names.retain(|name| !name.is_empty() && seen.insert(name.clone()));
        names
    }

    /// What the machine has to know. `None` for a network that is not really one.
    /// What the machine calls the network for the containers of a project. Everybody is in `bridge`
    /// who does not choose, so strangers would be next to each other there. In the machine, it is
    /// another network for each project, and for people. The addresses stay different in all of them.
    fn wire(&self, project: Option<&str>) -> String {
        match project.filter(|_| self.name() == DEFAULT) {
            Some(project) => format!("{}/{project}", self.id),
            None => self.id.clone(),
        }
    }

    pub fn connection(&self, endpoint: &Endpoint) -> Option<NetworkConnection> {
        let (address, subnet) = endpoint.address.zip(self.definition.subnet)?;
        Some(NetworkConnection {
            network: endpoint.wire.clone(),
            network_name: self.name().into(),
            address,
            prefix_length: subnet.all.prefix_length,
            gateway: self.gateway(),
            mac: endpoint.mac.clone(),
            names: endpoint.names.clone(),
            links: endpoint.links.clone(),
        })
    }

    pub fn event_attributes(&self) -> [(String, String); 2] {
        [("name".into(), self.name().into()), ("type".into(), self.driver().into())]
    }
}

/// The ports that a container gets when it needs any free one, as in Docker.
const FREE_PORTS: (u16, u16) = (49153, 65535);

/// What Docker says about it, and who has it.
fn taken_port(address: &str, port: &str, user: &str) -> String {
    format!("Bind for {address}:{port} failed: port is already allocated by {user}")
}

impl<H: Host> Engine<H> {
    // --- Requests

    pub(crate) fn list_networks(&self, query: &Query) -> Result<Response> {
        let filters =
            query.filters(&["driver", "id", "label", "name", "scope", "type", "dangling"])?;
        filters
            .validate("type", "custom or builtin", |kind| ["custom", "builtin"].contains(&kind))?;
        let networks = self.networks.borrow();
        let mut wanted: Vec<_> = (networks.values())
            .filter(|network| self.sees_network(network))
            .filter(|network| {
                filters.matches("name", network.name())
                    && filters.matches("id", &network.id)
                    && filters.any("driver", |driver| driver == network.driver())
                    && filters.any("scope", |scope| scope == "local")
                    && filters.any("type", |kind| (kind == "builtin") == network.is_predefined())
                    && filters.any("dangling", |dangling| {
                        let is_dangling = !network.is_predefined() && !self.is_used(network);
                        (dangling == "true" || dangling == "1") == is_dangling
                    })
                    && filters.labels(&self.labels_of_network(network))
            })
            .collect();
        wanted.sort_by_key(|network| std::cmp::Reverse(network.definition.created));
        let list: Vec<_> = (wanted.into_iter())
            .map(|network| network.describe(self.labels_of_network(network).into_owned()))
            .collect();
        Ok(Response::json(200, &list))
    }

    pub(crate) fn labels_of_network<'a>(&self, network: &'a Network) -> Cow<'a, Labels> {
        self.labels(&network.definition.labels, &network.definition.project)
    }

    pub(crate) fn inspect_network(&self, name: &str, version: Version) -> Result<Response> {
        let network = self.network(name)?;
        let mut details = network.describe(self.labels_of_network(&network).into_owned());
        details.status = (version >= WITH_STATUS).then(|| network.status());
        let endpoints = network.endpoints.borrow();
        let containers = self.containers.borrow();
        let visible = endpoints.iter().filter_map(|(id, endpoint)| {
            let container = containers.get(id)?;
            self.sees(&container.definition().project).then_some((container, endpoint))
        });
        let containers = visible.map(|(container, endpoint)| {
            let prefix_length =
                network.definition.subnet.map_or(0, |subnet| subnet.all.prefix_length);
            let address = endpoint
                .address
                .map_or(String::new(), |address| format!("{address}/{prefix_length}"));
            let details = NetworkContainer {
                name: container.name(),
                endpoint_id: endpoint.id.clone(),
                mac_address: endpoint.mac.clone(),
                ipv4_address: address,
                ipv6_address: String::new(),
            };
            (container.id.clone(), details)
        });
        details.containers = Some(containers.collect());
        Ok(Response::json(200, &details))
    }

    pub(crate) fn create_network(&self, body: &str) -> Result<Response> {
        let (options, warnings) = options::parse::<CreateNetwork>(options::NETWORK, body)?;
        let CreateNetwork { name, internal, mut labels, enable_ipv4, ipam, .. } = options;
        self.take_own_labels(&mut labels);
        if name.trim().is_empty() {
            return Err(ApiError::invalid("invalid name: name is empty"));
        }
        if !enable_ipv4 {
            return Err(ApiError::invalid("EnableIPv4 must be true: networks only have IPv4"));
        }
        if [DEFAULT, NONE, "host", "default"].contains(&name.as_str()) {
            return Err(ApiError::forbidden(format!(
                "operation is not permitted on predefined {name} network"
            )));
        }
        if let Some(other) = self.networks.borrow().values().find(|it| it.name() == name) {
            return Err(match self.sees_network(other) {
                true => ApiError::conflict(format!("network with name {name} already exists")),
                false => name_taken("network", &name),
            });
        }
        let subnet = match &ipam.config.unwrap_or_default()[..] {
            [] => self.free_subnet().ok_or_else(|| {
                ApiError::internal("all predefined address pools have been fully subnetted")
            })?,
            [config] => Subnet::choose(config)?,
            _ => return Err(ApiError::invalid("IPAM.Config: a network can only have one subnet")),
        };
        if !self.is_free(subnet) {
            return Err(ApiError::forbidden(
                "invalid pool request: Pool overlaps with other one on this address space",
            ));
        }
        let network = self.add_network(name, internal, labels, Some(subnet))?;
        let owner = &network.definition.project;
        self.emit(owner, "network", "create", &network.id, network.event_attributes());
        let answer = NetworkCreated { id: network.id.clone(), warning: warnings.join("\n") };
        Ok(Response::json(201, &answer))
    }

    pub(crate) fn remove_network(&self, name: &str) -> Result<Response> {
        let network = self.network(name)?;
        if network.is_predefined() {
            return Err(ApiError::forbidden(format!(
                "{} is a pre-defined network and cannot be removed",
                network.name()
            )));
        }
        // Containers that do not run are no obstacle, as in Docker. They cannot start any more.
        let endpoints: Vec<String> = (network.endpoints.borrow().iter())
            .map(|(id, endpoint)| {
                let container = self.containers.borrow().get(id).cloned();
                let name = container.map_or(String::new(), |container| container.name());
                format!("name:\"{name}\" id:\"{}\"", short_id(&endpoint.id))
            })
            .collect();
        if !endpoints.is_empty() {
            return Err(ApiError::forbidden(format!(
                "error while removing network: network {} has active endpoints ({})",
                network.name(),
                endpoints.join(", ")
            )));
        }
        self.networks.borrow_mut().remove(&network.id);
        self.forget("network", &network.id);
        let owner = &network.definition.project;
        self.emit(owner, "network", "destroy", &network.id, network.event_attributes());
        Ok(Response::empty(204))
    }

    // --- For containers

    /// Finds a network by its ID, its name or the start of its ID.
    pub(crate) fn network(&self, text: &str) -> Result<Rc<Network>> {
        let networks = self.networks.borrow();
        let visible = || networks.values().filter(|network| self.sees_network(network));
        let ids = || visible().map(|network| (network.id.as_str(), network));
        let mut found = visible().find(|it| it.id == text);
        found = found.or_else(|| visible().find(|it| it.name() == text));
        let found = found.map_or_else(|| find_by_prefix(text, ids()), |it| Ok(Some(it)))?;
        let Some(network) = found else {
            if networks.values().any(|it| it.id == text || it.name() == text) {
                self.note_hidden("network", text);
            }
            return Err(ApiError::not_found(format!("network {text} not found")));
        };
        if !network.is_predefined() {
            self.note_use(&network.definition.project);
        }
        Ok(network.clone())
    }

    /// The ones that every engine has are for everybody.
    pub(crate) fn sees_network(&self, network: &Network) -> bool {
        network.is_predefined() || self.sees(&network.definition.project)
    }

    pub(crate) fn create_default_networks(&self) -> Result<()> {
        for (name, subnet) in [(DEFAULT, Subnet::pool().next()), (NONE, None)] {
            if self.network(name).is_err() {
                self.add_network(name.into(), false, Labels::new(), subnet)?;
            }
        }
        Ok(())
    }

    fn add_network(
        &self,
        name: String,
        internal: bool,
        labels: Labels,
        subnet: Option<Subnet>,
    ) -> Result<Rc<Network>> {
        let (id, created, project) = (self.new_id(), self.unique_time(), self.owner());
        let definition = NetworkDefinition { name, created, internal, labels, project, subnet };
        self.save("network", &id, &definition)?;
        let (id, network) = Network::restore((id, definition));
        self.networks.borrow_mut().insert(id, network.clone());
        Ok(network)
    }

    /// Gives a network to a project, unless every engine has it or it is not free.
    pub(crate) fn give_network(
        &self,
        id: &str,
        project: &Project,
        is_free: impl Fn(&Option<String>) -> bool,
    ) -> Result<()> {
        let Some(network) = self.networks.borrow().get(id).cloned() else { return Ok(()) };
        if network.is_predefined() || !is_free(&network.definition.project) {
            return Ok(());
        }
        let project = Some(project.id.clone());
        let definition = NetworkDefinition { project, ..network.definition.clone() };
        self.save("network", id, &definition)?;
        let endpoints = RefCell::new(network.endpoints.borrow().clone());
        let network = Network { id: id.into(), definition, endpoints };
        self.networks.borrow_mut().insert(id.into(), Rc::new(network));
        Ok(())
    }

    fn free_subnet(&self) -> Option<Subnet> {
        Subnet::pool().find(|subnet| self.is_free(*subnet))
    }

    fn is_free(&self, subnet: Subnet) -> bool {
        let networks = self.networks.borrow();
        !networks
            .values()
            .filter_map(|it| it.definition.subnet)
            .any(|it| it.all.overlaps(subnet.all))
    }

    /// Whether a container has chosen this network, no matter if it runs.
    fn is_used(&self, network: &Network) -> bool {
        let containers = self.containers.borrow();
        containers
            .values()
            .any(|it| it.definition().networks.iter().any(|use_| use_.id == network.id))
    }

    /// Connects a container that starts to its networks, and reserves its ports. If this fails, it
    /// has done nothing.
    ///
    /// `taken` are the ports that programs on the PC have, and what the machine says about them.
    pub(crate) fn join_networks(
        &self,
        container: &Container<H>,
        taken: &BTreeMap<u16, String>,
    ) -> Result<Vec<NetworkConnection>> {
        let failed = |error: ApiError| ApiError {
            message: format!("failed to set up container networking: {}", error.message),
            ..error
        };
        let mut found = Vec::new();
        for network_use in &container.definition().networks {
            let network = self.networks.borrow().get(&network_use.id).cloned();
            let network = network.ok_or_else(|| {
                failed(ApiError::not_found(format!("network {} not found", network_use.id)))
            })?;
            let endpoint = self.find_place(container, &network, network_use).map_err(failed)?;
            found.push((network, endpoint));
        }
        let ports =
            self.reserve_ports(container, &container.definition(), taken).map_err(failed)?;

        // From here on, nothing can go wrong.
        *container.ports.borrow_mut() = ports;
        let mut connections = Vec::new();
        for (network, endpoint) in found {
            connections.extend(network.connection(&endpoint));
            network.endpoints.borrow_mut().insert(container.id.clone(), endpoint);
        }
        Ok(connections)
    }

    /// Finds a place in a network for a container, but does not take it yet.
    pub(crate) fn find_place(
        &self,
        container: &Container<H>,
        network: &Network,
        chosen: &NetworkUse,
    ) -> Result<Endpoint> {
        let address = network.free_address(chosen.address)?;
        let mac = match &chosen.mac {
            _ if address.is_none() => String::new(),
            Some(mac) => mac.clone(),
            None => self.new_mac(),
        };
        let names = network.names_of(container, &container.name(), chosen);
        let wire = network.wire(container.definition().project.as_deref());
        let links = chosen.links.iter().map(|link| parse_link(link)).collect();
        Ok(Endpoint { id: self.new_id(), wire, address, mac, names, links })
    }

    /// The same for a container of whoever asks, that has chosen nothing, and that nobody has to
    /// find.
    pub(crate) fn find_any_place(&self, network: &Network) -> Result<Endpoint> {
        let address = network.free_address(None)?;
        let wire = network.wire(self.owner().as_deref());
        let (id, mac) = (self.new_id(), self.new_mac());
        Ok(Endpoint { id, wire, address, mac, names: Vec::new(), links: Vec::new() })
    }

    /// Undoes [`join_networks`](Engine::join_networks). Returns the networks that the container was
    /// in.
    pub(crate) fn leave_networks(&self, container: &Container<H>) -> Vec<Rc<Network>> {
        container.ports.borrow_mut().clear();
        let networks: Vec<_> = self.networks.borrow().values().cloned().collect();
        networks
            .into_iter()
            .filter(|network| network.endpoints.borrow_mut().remove(&container.id).is_some())
            .collect()
    }

    /// Tells everybody that a container has joined or left a network. Docker only does this for
    /// networks that somebody has created, and so does wci.
    pub(crate) fn emit_network(&self, action: &'static str, network: &Network, container: &str) {
        if !network.is_predefined() {
            let mut attributes = Labels::from(network.event_attributes());
            attributes.insert("container".into(), container.into());
            self.emit(&network.definition.project, "network", action, &network.id, attributes);
        }
    }

    fn new_mac(&self) -> String {
        let mut bytes = self.random::<6>();
        // Not a group address, and not one of a real network card.
        bytes[0] = bytes[0] & 0xfc | 2;
        bytes.map(|byte| format!("{byte:02x}")).join(":")
    }

    /// Chooses the ports on the PC.
    pub(crate) fn reserve_ports(
        &self,
        container: &Container<H>,
        definition: &Definition,
        taken: &BTreeMap<u16, String>,
    ) -> Result<Vec<PublishedPort>> {
        let has_network = definition.networks.iter().any(|it| it.name != NONE);
        let host = &definition.host_config;
        let mut wanted: Vec<(&str, PortBinding)> = Vec::new();
        for (port, bindings) in &host.port_bindings {
            wanted
                .extend(bindings.iter().flatten().map(|binding| (port.as_str(), binding.clone())));
        }
        if host.publish_all_ports {
            for port in &definition.config.exposed_ports {
                if !host.port_bindings.contains_key(port) && !port.ends_with("/sctp") {
                    let host_ip = "127.0.0.1".into();
                    wanted.push((port, PortBinding { host_ip, host_port: String::new() }));
                }
            }
        }
        // The ones that need a certain port choose first.
        wanted.sort_by_key(|(_, binding)| parse_range(&binding.host_port) == Ok(None));

        let mut ports: Vec<PublishedPort> = Vec::new();
        if !has_network {
            return Ok(ports);
        }
        for (port, binding) in wanted {
            let port = parse_port(port)?;
            let protocol = if port.protocol == "udp" { Protocol::Udp } else { Protocol::Tcp };
            let address: IpAddr = binding.host_ip.parse().map_err(|_| {
                ApiError::invalid(format!("invalid IP address: {}", binding.host_ip))
            })?;
            let (first, last) = parse_range(&binding.host_port)?.unwrap_or(FREE_PORTS);
            let user = |number| self.user_of_port(&ports, container, protocol, address, number);
            let is_free = |number: &u16| !taken.contains_key(number) && user(*number).is_none();
            let Some(host_port) = (first..=last).find(is_free) else {
                return Err(ApiError::internal(match taken.get(&first) {
                    Some(message) => message.clone(),
                    None => taken_port(
                        &address.to_string(),
                        &binding.host_port,
                        &user(first).unwrap_or_default(),
                    ),
                }));
            };
            let container_port = port.number;
            ports.push(PublishedPort {
                protocol,
                container_port,
                host_address: address,
                host_port,
                fixed: first == last,
            });
        }
        ports.sort_by_key(|port| (port.container_port, port.protocol, port.host_port));
        Ok(ports)
    }

    /// Who already uses a port on the PC.
    fn user_of_port(
        &self,
        ours: &[PublishedPort],
        container: &Container<H>,
        protocol: Protocol,
        address: IpAddr,
        number: u16,
    ) -> Option<String> {
        if ours.iter().any(|port| port.is_at(protocol, address, number)) {
            return Some(format!("container {}", container.name()));
        }
        // Before a change, it still has its old ones.
        let own = [container.id.clone()];
        self.other_user_of_port(&container.definition().project, protocol, address, number, &own)
    }

    /// `leaving` has the IDs of containers that do not count, and `ours` is the project of whoever
    /// wants the port.
    fn other_user_of_port(
        &self,
        ours: &Option<String>,
        protocol: Protocol,
        address: IpAddr,
        number: u16,
        leaving: &[String],
    ) -> Option<String> {
        let containers = self.containers.borrow();
        let user = containers.values().find(|other| {
            let ports = other.ports.borrow();
            !leaving.contains(&other.id)
                && ports.iter().any(|port| port.is_at(protocol, address, number))
        })?;
        // The message stays with our container, so it must fit for whoever sees that one.
        Some(match ours.is_none() || *ours == user.definition().project {
            true => format!("container {}", user.name()),
            false => "a container of another environment".into(),
        })
    }

    /// Why a container of whoever asks could not publish a port now, in the words of its start.
    /// `leaving` has the IDs of the containers that stop before that.
    pub fn why_port_is_taken(
        &self,
        protocol: &str,
        address: &str,
        number: u16,
        leaving: &[String],
    ) -> Option<String> {
        let protocol = if protocol == "udp" { Protocol::Udp } else { Protocol::Tcp };
        let place = address.parse().ok()?;
        let user = self.other_user_of_port(&self.owner(), protocol, place, number, leaving)?;
        Some(taken_port(address, &number.to_string(), &user))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subnets_do_not_overlap() {
        let pool: Vec<_> = Subnet::pool().collect();
        assert_eq!(pool.len(), 31);
        assert_eq!(pool[0].gateway.to_string(), "172.17.0.1");
        assert_eq!(pool[0].addresses().next().unwrap().to_string(), "172.17.0.2");
        assert_eq!(pool[0].addresses().last().unwrap().to_string(), "172.17.255.254");
        assert_eq!(pool[30].addresses().last().unwrap().to_string(), "192.168.255.254");
        for (at, subnet) in pool.iter().enumerate() {
            let last = u32::from(subnet.addresses().last().unwrap());
            for other in &pool[at + 1..] {
                assert!(last < u32::from(other.all.base), "{subnet:?} and {other:?}");
                assert!(!subnet.all.overlaps(other.all));
            }
        }
    }

    fn choose(subnet: &str, gateway: &str, ip_range: &str) -> Result<Subnet, String> {
        let config = IpamConfig {
            subnet: subnet.into(),
            gateway: gateway.into(),
            ip_range: ip_range.into(),
        };
        Subnet::choose(&config).map_err(|error| {
            let problem = error.message.strip_prefix("invalid network config:\n");
            problem.unwrap_or(&error.message).to_owned()
        })
    }

    #[test]
    fn users_can_choose_a_subnet() {
        let subnet = choose("10.77.0.0/24", "", "").unwrap();
        assert_eq!(subnet.gateway.to_string(), "10.77.0.1");
        assert_eq!(subnet.addresses().count(), 253);
        let subnet = choose("10.79.0.0/24", "", "10.79.0.128/28").unwrap();
        assert_eq!(subnet.gateway.to_string(), "10.79.0.128");
        let addresses: Vec<_> = subnet.addresses().map(|it| it.to_string()).collect();
        assert_eq!((addresses.len(), addresses[0].as_str()), (15, "10.79.0.129"));
        let subnet = choose("10.77.0.0/29", "10.77.0.6", "").unwrap();
        let addresses: Vec<_> = subnet.addresses().map(|it| it.to_string()).collect();
        assert_eq!(addresses, ["10.77.0.1", "10.77.0.2", "10.77.0.3", "10.77.0.4", "10.77.0.5"]);
    }

    /// Docker's messages.
    #[test]
    fn subnets_have_to_make_sense() {
        for (subnet, gateway, range, expected) in [
            ("10.78.0.1/24", "", "", "invalid subnet 10.78.0.1/24: it should be 10.78.0.0/24"),
            ("10.78.0.0", "", "", "invalid subnet 10.78.0.0"),
            ("10.78.0.0/33", "", "", "invalid subnet 10.78.0.0/33"),
            ("10.78.0.0/31", "", "", "the subnet 10.78.0.0/31 is too small"),
            (
                "10.78.0.0/24",
                "10.79.0.1",
                "",
                "invalid gateway 10.79.0.1: parent subnet 10.78.0.0/24 doesn't contain this address",
            ),
            (
                "",
                "10.79.0.1",
                "",
                "invalid gateway 10.79.0.1: parent subnet invalid Prefix doesn't contain this address",
            ),
            (
                "10.78.0.0/24",
                "",
                "10.79.0.0/28",
                "invalid ip-range 10.79.0.0/28: parent subnet 10.78.0.0/24 doesn't contain ip-range",
            ),
            ("fd00::/64", "", "", "IPAM.Config is not supported for IPv6 addresses"),
        ] {
            assert_eq!(choose(subnet, gateway, range).unwrap_err(), expected);
        }
    }
}
