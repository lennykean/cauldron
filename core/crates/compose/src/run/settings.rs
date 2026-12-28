//! What a Docker has to know to create the things of a project. The settings are the same ones that
//! Docker Compose sends, so that `docker inspect` shows no difference.

use super::labels;
use crate::docker::{Result, failure};
use crate::project::{
    BlockIo, Command, Container, DeviceRate, Duration, Environment, HealthCheck, Network, Project,
    Service, ServiceNetwork, Subnet, Texts, Volume,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;

/// An object in a request. What has its default is left out.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Fields(Map<String, Value>);

impl Fields {
    pub fn set(&mut self, name: &str, value: impl Serialize) {
        let value = serde_json::to_value(value).expect("settings are always valid JSON");
        let is_default = match &value {
            Value::Null | Value::Bool(false) => true,
            Value::Bool(true) => false,
            Value::Number(number) => number.as_f64() == Some(0.0),
            Value::String(text) => text.is_empty(),
            Value::Array(items) => items.is_empty(),
            Value::Object(fields) => fields.is_empty(),
        };
        if !is_default {
            self.0.insert(name.into(), value);
        }
    }

    /// For what is not the same as nothing even if it is empty.
    pub fn set_some(&mut self, name: &str, value: Option<impl Serialize>) {
        if let Some(value) = value {
            let value = serde_json::to_value(value).expect("settings are always valid JSON");
            self.0.insert(name.into(), value);
        }
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.0.get(name)
    }
}

impl From<Fields> for Value {
    fn from(fields: Fields) -> Value {
        Value::Object(fields.0)
    }
}

impl Serialize for Fields {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

/// A container that a service or something else in the project needs.
pub struct Wanted<'a> {
    pub project: &'a Project,
    /// The name of the service.
    pub name: &'a str,
    /// Here, `network_mode` and the like name containers and not services.
    pub service: &'a Service,
    /// 0 if the container has none.
    pub number: u32,
    pub labels: Texts,
    /// Whether somebody will write to its standard input.
    pub has_input: bool,
    pub removes_itself: bool,
    /// Whether others find it by the name of the service.
    pub has_aliases: bool,
    pub links: Vec<String>,
    pub mounts: Mounts,
    pub security: Security,
}

/// What a container mounts, in both ways in which a Docker takes it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Mounts {
    /// `source:target:rw`
    pub binds: Vec<String>,
    pub mounts: Vec<Fields>,
}

/// The option `security_opt`, with the contents of its files.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Security {
    pub options: Vec<String>,
    /// Whether the container sees everything in `/proc` and `/sys`.
    pub shows_system_paths: bool,
}

impl Wanted<'_> {
    /// The body of the request that creates it.
    pub fn settings(&self) -> Result<Value> {
        let container = &self.service.container;
        let workload = &self.service.workload;
        let mut settings = Fields::default();
        settings.set("Hostname", &container.hostname);
        settings.set("Domainname", &container.domainname);
        settings.set("User", &container.user);
        settings.set("ExposedPorts", self.exposed_ports()?);
        settings.set("Tty", workload.tty);
        settings.set("OpenStdin", workload.stdin_open);
        settings.set("StdinOnce", self.has_input && workload.stdin_open);
        settings.set("AttachStdin", self.has_input);
        settings.set("AttachStdout", true);
        settings.set("AttachStderr", true);
        // An empty command is not the same as none.
        settings.set_some("Cmd", container.command.0.as_ref());
        settings.set_some("Entrypoint", container.entrypoint.0.as_ref());
        settings.set("Image", self.project.image_of(self.name, container));
        settings.set("WorkingDir", &container.working_dir);
        settings.set("NetworkDisabled", container.network_mode == "disabled");
        settings.set("Labels", &self.labels);
        settings.set("StopSignal", &container.stop_signal);
        settings.set("Env", variables(&container.environment));
        settings.set("Healthcheck", health_check(workload.healthcheck.as_ref())?);
        let grace = container.stop_grace_period;
        settings.set_some("StopTimeout", grace.map(|time| time.0 / 1_000_000_000));

        let (mode, endpoints) = self.networks()?;
        let mut host = self.host_config()?;
        host.set("NetworkMode", mode);
        settings.set("HostConfig", host);
        settings.set("NetworkingConfig", endpoints);
        Ok(settings.into())
    }

    fn exposed_ports(&self) -> Result<BTreeMap<String, Value>> {
        let workload = &self.service.workload;
        let mut ports = BTreeMap::new();
        for port in &workload.ports {
            ports.insert(port_name(port.target, &port.protocol), json!({}));
        }
        for text in &workload.expose {
            let (numbers, protocol) = text.split_once('/').unwrap_or((text, "tcp"));
            let (first, last) = numbers.split_once('-').unwrap_or((numbers, numbers));
            let number = |text: &str| {
                text.parse::<u16>().map_err(|_| failure(format!("invalid port range: {text:?}")))
            };
            for port in number(first)?..=number(last)? {
                ports.insert(port_name(port.into(), protocol), json!({}));
            }
        }
        Ok(ports)
    }

    fn published_ports(&self) -> Result<BTreeMap<String, Vec<Value>>> {
        let mut ports: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for port in &self.service.workload.ports {
            let address = match port.host_ip.as_str() {
                "" => String::new(),
                text => address(text, "host IP")?,
            };
            let binding = json!({"HostIp": address, "HostPort": port.published});
            ports.entry(port_name(port.target, &port.protocol)).or_default().push(binding);
        }
        Ok(ports)
    }

    fn host_config(&self) -> Result<Fields> {
        let service = self.service;
        let container = &service.container;
        let mut host = resources(container, service);
        host.set("AutoRemove", self.removes_itself);
        host.set("Annotations", &container.annotations);
        host.set("Binds", &self.mounts.binds);
        host.set("Mounts", &self.mounts.mounts);
        host.set("CapAdd", capabilities(&container.cap_add));
        host.set("CapDrop", capabilities(&container.cap_drop));
        host.set_some("Init", container.init);
        host.set("IpcMode", &container.ipc);
        host.set("CgroupnsMode", &container.cgroup);
        host.set("ReadonlyRootfs", container.read_only);
        host.set("RestartPolicy", restart_policy(service));
        host.set("ShmSize", container.shm_size.0);
        host.set("Sysctls", &container.sysctls);
        host.set("PortBindings", self.published_ports()?);
        host.set("VolumeDriver", &container.volume_driver);
        host.set("VolumesFrom", &container.volumes_from);
        let servers: Result<Vec<_>> =
            container.dns.iter().map(|server| address(server, "DNS address")).collect();
        host.set("Dns", servers?);
        host.set("DnsSearch", &container.dns_search);
        host.set("DnsOptions", &container.dns_opt);
        let mut hosts = container.extra_hosts.list(':');
        hosts.sort();
        host.set("ExtraHosts", hosts);
        host.set("SecurityOpt", &self.security.options);
        if self.security.shows_system_paths {
            host.set_some("MaskedPaths", Some(json!([])));
            host.set_some("ReadonlyPaths", Some(json!([])));
        }
        host.set("StorageOpt", &container.storage_opt);
        host.set("UsernsMode", &container.userns_mode);
        host.set("UTSMode", &container.uts);
        host.set("Privileged", container.privileged);
        host.set("PidMode", &container.pid);
        let temporary =
            container.tmpfs.iter().map(|text| text.split_once(':').unwrap_or((text, "")));
        host.set("Tmpfs", temporary.collect::<BTreeMap<_, _>>());
        host.set("Isolation", &container.isolation);
        host.set("Runtime", &container.runtime);
        if let Some(logging) = &container.logging {
            host.set("LogConfig", json!({"Type": logging.driver, "Config": logging.options}));
        }
        host.set("GroupAdd", &container.group_add);
        host.set("Links", &self.links);
        host.set("OomScoreAdj", container.oom_score_adj);
        host.set_some("Umask", container.umask);
        Ok(host)
    }

    /// The network mode, and the places of the container in its networks.
    fn networks(&self) -> Result<(String, Fields)> {
        let container = &self.service.container;
        if !container.network_mode.is_empty() {
            return Ok((container.network_mode.clone(), Fields::default()));
        }
        if self.project.networks.is_empty() {
            return Ok(("none".into(), Fields::default()));
        }
        let mut names: Vec<&str> = by_priority(container);
        if names.is_empty() {
            names.push("default");
        }
        let mac = &container.mac_address;
        let main = container.networks.get(names[0]).and_then(Option::as_ref);
        if main.is_some_and(|it| {
            !mac.is_empty() && !it.mac_address.is_empty() && it.mac_address != *mac
        }) {
            return Err(failure(format!(
                "the service-level mac_address should have the same value as network {}",
                names[0]
            )));
        }
        let real_name = |name: &str| self.project.networks.get(name).map(|it| it.name.clone());
        let mut endpoints = Fields::default();
        for (index, name) in names.iter().enumerate() {
            let settings = container.networks.get(*name).and_then(Option::as_ref);
            let mac = if index == 0 { mac } else { "" };
            let endpoint = self.endpoint(settings, mac)?;
            endpoints.set_some(&real_name(name).unwrap_or_default(), Some(endpoint));
        }
        let mode = real_name(names[0]).unwrap_or_default();
        let mut networking = Fields::default();
        networking.set("EndpointsConfig", endpoints);
        Ok((mode, networking))
    }

    fn endpoint(&self, network: Option<&ServiceNetwork>, mac: &str) -> Result<Fields> {
        let mut aliases = vec![self.project.container_name(self.name, self.service, self.number)];
        if self.has_aliases {
            if network.is_none_or(|network| network.use_service_name_alias != Some(false)) {
                aliases.push(self.name.into());
            }
            aliases.extend(network.into_iter().flat_map(|network| network.aliases.clone()));
        }
        let mut endpoint = Fields::default();
        endpoint.set("Aliases", aliases);
        endpoint.set("Links", &self.links);
        endpoint.set("MacAddress", mac_address(mac)?);
        let Some(network) = network else { return Ok(endpoint) };

        let mut own = Fields::default();
        if !network.ipv4_address.is_empty() {
            let address = address(&network.ipv4_address, "IPv4 address")?;
            own.set("IPv4Address", &address);
            endpoint.set("IPAddress", address);
        }
        if !network.ipv6_address.is_empty() {
            let address = address(&network.ipv6_address, "IPv6 address")?;
            own.set("IPv6Address", &address);
            endpoint.set("IPv6Gateway", address);
        }
        let local = network.link_local_ips.iter().filter(|text| !text.is_empty());
        let local: Result<Vec<_>> = local.map(|text| address(text, "link-local IP")).collect();
        own.set("LinkLocalIPs", local?);
        endpoint.set_some("IPAMConfig", Some(own));
        if !network.mac_address.is_empty() {
            endpoint.set("MacAddress", mac_address(&network.mac_address)?);
        }
        let mut options = network.driver_opts.clone();
        if !network.interface_name.is_empty() {
            options.insert(INTERFACE_NAME.into(), network.interface_name.clone());
        }
        endpoint.set("DriverOpts", options);
        endpoint.set("GwPriority", network.gw_priority);
        Ok(endpoint)
    }
}

pub const INTERFACE_NAME: &str = "com.docker.network.endpoint.ifname";

/// The networks of a container, the main one first.
fn by_priority(container: &Container) -> Vec<&str> {
    let priority = |network: &Option<ServiceNetwork>| network.as_ref().map_or(0, |it| it.priority);
    let mut names: Vec<(i64, &str)> = container
        .networks
        .iter()
        .map(|(name, network)| (-priority(network), name.as_str()))
        .collect();
    names.sort();
    names.into_iter().map(|(_, name)| name).collect()
}

fn port_name(port: u32, protocol: &str) -> String {
    let protocol = if protocol.is_empty() { "tcp" } else { protocol };
    format!("{port}/{}", protocol.to_lowercase())
}

/// Checks an address, and writes it in the usual form.
fn address(text: &str, what: &str) -> Result<String> {
    let address: IpAddr = text
        .parse()
        .map_err(|_| failure(format!("invalid {what}: {text:?} is not an IP address")))?;
    Ok(address.to_string())
}

fn mac_address(text: &str) -> Result<String> {
    if text.is_empty() {
        return Ok(String::new());
    }
    let digits: String = text.chars().filter(|c| !matches!(c, ':' | '-' | '.')).collect();
    if digits.len() != 12 || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(failure(format!("invalid MAC address: address {text}: invalid MAC address")));
    }
    let digits = digits.to_lowercase();
    let pairs: Vec<&str> = (0..6).map(|index| &digits[index * 2..index * 2 + 2]).collect();
    Ok(pairs.join(":"))
}

/// Environment variables as `NAME=value`, or only `NAME` for one that has no value.
pub fn variables(environment: &Environment) -> Vec<String> {
    let mut variables: Vec<String> = environment
        .0
        .iter()
        .map(|(name, value)| match value {
            Some(value) => format!("{name}={value}"),
            None => name.clone(),
        })
        .collect();
    variables.sort();
    variables
}

fn health_check(check: Option<&HealthCheck>) -> Result<Fields> {
    let mut settings = Fields::default();
    let Some(check) = check else { return Ok(settings) };
    if check.start_interval.is_some() && check.start_period.is_none() {
        return Err(failure(
            "healthcheck.start_interval requires healthcheck.start_period to be set",
        ));
    }
    let time = |time: Option<Duration>| time.unwrap_or_default().0;
    let test = if check.disable { vec!["NONE".into()] } else { check.test.0.clone() };
    settings.set("Test", test);
    settings.set("Interval", time(check.interval));
    settings.set("Timeout", time(check.timeout));
    settings.set("StartPeriod", time(check.start_period));
    settings.set("StartInterval", time(check.start_interval));
    settings.set("Retries", check.retries);
    Ok(settings)
}

fn restart_policy(service: &Service) -> Fields {
    let policy = |condition: &str, attempts: u64| {
        let name = match condition {
            "none" | "no" => "no",
            "any" | "always" => "always",
            other => other,
        };
        let mut policy = Fields::default();
        policy.set("Name", name);
        policy.set("MaximumRetryCount", attempts);
        policy
    };
    let deploy = service.deploy.as_ref().and_then(|deploy| deploy.restart_policy.as_ref());
    if let Some(deploy) = deploy {
        return policy(&deploy.condition, deploy.max_attempts.unwrap_or(0));
    }
    if service.restart.is_empty() {
        return Fields::default();
    }
    let (condition, attempts) = service.restart.split_once(':').unwrap_or((&service.restart, "0"));
    policy(condition, attempts.parse().unwrap_or(0))
}

/// `net_admin` and `CAP_NET_ADMIN` are the same. The `docker` command writes them this way, too.
fn capabilities(names: &[String]) -> BTreeSet<String> {
    let full = |name: &String| match name.to_uppercase() {
        name if name == "ALL" || name.starts_with("CAP_") => name,
        name => format!("CAP_{name}"),
    };
    names.iter().map(full).collect()
}

/// How much of the PC a container can use.
fn resources(container: &Container, service: &Service) -> Fields {
    // One CPU is 1,000,000,000. Docker Compose calculates with this precision, too.
    let nano = |cpus: f32| (cpus * 1e9_f32) as i64;
    let mut memory = container.mem_limit.0;
    let mut reservation = container.mem_reservation.0;
    let mut cpus = nano(container.cpus);
    let mut processes = container.pids_limit;
    let mut requests: Vec<Value> = Vec::new();

    if let Some(deploy) = &service.deploy {
        if let Some(limits) = &deploy.resources.limits {
            if limits.memory.0 != 0 {
                memory = limits.memory.0;
            }
            if limits.cpus != 0.0 {
                cpus = nano(limits.cpus);
            }
            if limits.pids > 0 {
                processes = limits.pids;
            }
        }
        if let Some(reserved) = &deploy.resources.reservations {
            if reserved.memory.0 != 0 {
                reservation = reserved.memory.0;
            }
            for device in &reserved.devices {
                requests.push(json!({
                    "Driver": device.driver,
                    "Count": device.count.0,
                    "DeviceIDs": device.device_ids,
                    "Capabilities": [device.capabilities],
                    "Options": device.options,
                }));
            }
        }
    }
    let mut devices: Vec<Value> = Vec::new();
    let mut named: Vec<&str> = Vec::new();
    for device in &container.devices {
        if device.source == device.target && is_device_name(&device.source) {
            named.push(&device.source);
        } else {
            devices.push(json!({
                "PathOnHost": device.source,
                "PathInContainer": device.target,
                "CgroupPermissions": device.permissions,
            }));
        }
    }
    if !named.is_empty() {
        requests.push(json!({"Driver": "cdi", "DeviceIDs": named}));
    }
    for device in &container.gpus {
        let mut capabilities = device.capabilities.clone();
        capabilities.push("gpu".into());
        requests.push(json!({
            "Driver": device.driver,
            "Count": device.count.0,
            "DeviceIDs": device.device_ids,
            "Capabilities": [capabilities],
            "Options": device.options,
        }));
    }

    let mut settings = Fields::default();
    settings.set("CgroupParent", &container.cgroup_parent);
    settings.set("Memory", memory);
    settings.set("MemorySwap", container.memswap_limit.0);
    settings.set("MemorySwappiness", container.mem_swappiness.0);
    settings.set("MemoryReservation", reservation);
    settings.set_some("OomKillDisable", Some(container.oom_kill_disable));
    settings.set("CpuCount", container.cpu_count);
    settings.set("CpuPeriod", container.cpu_period);
    settings.set("CpuQuota", container.cpu_quota);
    settings.set("CpuRealtimePeriod", container.cpu_rt_period);
    settings.set("CpuRealtimeRuntime", container.cpu_rt_runtime);
    settings.set("CpuShares", container.cpu_shares);
    settings.set("NanoCpus", cpus);
    settings.set("CpuPercent", (container.cpu_percent * 100.0) as i64);
    settings.set("CpusetCpus", &container.cpuset);
    settings.set("DeviceCgroupRules", &container.device_cgroup_rules);
    settings.set("PidsLimit", processes);
    if let Some(block) = &container.blkio_config {
        add_block_io(block, &mut settings);
    }
    settings.set("Devices", devices);
    settings.set("DeviceRequests", requests);
    let limits = container.ulimits.iter().map(|(name, limit)| {
        let limit = limit.unwrap_or_default();
        let or_single = |value: i64| if value == 0 { limit.single } else { value };
        json!({"Name": name, "Hard": or_single(limit.hard), "Soft": or_single(limit.soft)})
    });
    settings.set("Ulimits", limits.collect::<Vec<_>>());
    settings
}

fn add_block_io(block: &BlockIo, settings: &mut Fields) {
    let rates = |rates: &[DeviceRate]| -> Vec<Value> {
        rates.iter().map(|rate| json!({"Path": rate.path, "Rate": rate.rate.0})).collect()
    };
    settings.set("BlkioWeight", block.weight);
    let weights = block.weight_device.iter();
    let weights = weights.map(|device| json!({"Path": device.path, "Weight": device.weight}));
    settings.set("BlkioWeightDevice", weights.collect::<Vec<_>>());
    settings.set("BlkioDeviceReadBps", rates(&block.device_read_bps));
    settings.set("BlkioDeviceReadIOps", rates(&block.device_read_iops));
    settings.set("BlkioDeviceWriteBps", rates(&block.device_write_bps));
    settings.set("BlkioDeviceWriteIOps", rates(&block.device_write_iops));
}

/// Whether this is a name such as `vendor.com/class=device`, and not a path.
fn is_device_name(text: &str) -> bool {
    let parts = text.split_once('=').and_then(|(kind, name)| {
        let (vendor, class) = kind.split_once('/')?;
        Some([vendor, class, name])
    });
    let is_good = |part: &str| {
        part.starts_with(|c: char| c.is_ascii_alphanumeric())
            && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-.:".contains(&byte))
    };
    parts.is_some_and(|parts| parts.iter().all(|part| is_good(part)))
}

/// `service:condition:restart` for everything that a service depends on.
pub fn dependencies(service: &Service) -> String {
    let mut dependencies: Vec<String> = service
        .dependencies()
        .iter()
        .map(|(name, it)| format!("{name}:{}:{}", it.condition, it.restart))
        .collect();
    dependencies.sort();
    dependencies.join(",")
}

/// The body of the request that creates a network.
pub fn network(project: &str, key: &str, network: &Network) -> Result<Value> {
    let mut labels = network.labels.clone();
    labels.extend(own_labels(project, labels::NETWORK, key, network.hash()));
    let mut settings = Fields::default();
    settings.set("Name", &network.name);
    settings.set("Labels", labels);
    settings.set("Driver", &network.driver);
    settings.set("Options", &network.driver_opts);
    settings.set("Internal", network.internal);
    settings.set("Attachable", network.attachable);
    settings.set_some("EnableIPv4", network.enable_ipv4);
    settings.set_some("EnableIPv6", network.enable_ipv6);
    let subnets: Result<Vec<_>> = network.ipam.config.iter().map(subnet).collect();
    let mut addresses = Fields::default();
    addresses.set("Driver", &network.ipam.driver);
    addresses.set("Config", subnets?);
    addresses.set("Options", &network.ipam.options);
    settings.set("IPAM", addresses);
    Ok(settings.into())
}

fn subnet(subnet: &Subnet) -> Result<Fields> {
    let prefix = |text: &str, what: &str| -> Result<String> {
        let parts = text.split_once('/').and_then(|(address, length)| {
            let address: IpAddr = address.parse().ok()?;
            let longest = if address.is_ipv4() { 32 } else { 128 };
            let length: u8 = length.parse().ok().filter(|length| *length <= longest)?;
            Some(format!("{address}/{length}"))
        });
        match parts {
            _ if text.is_empty() => Ok(String::new()),
            Some(prefix) => Ok(prefix),
            None => Err(failure(format!("invalid {what}: {text:?} is not a range of addresses"))),
        }
    };
    let mut settings = Fields::default();
    settings.set("Subnet", prefix(&subnet.subnet, "subnet")?);
    settings.set("IPRange", prefix(&subnet.ip_range, "ip-range")?);
    if !subnet.gateway.is_empty() {
        settings.set("Gateway", address(&subnet.gateway, "gateway address")?);
    }
    let mut others = BTreeMap::new();
    for (name, text) in &subnet.aux_addresses {
        others.insert(name, address(text, "auxiliary address")?);
    }
    settings.set("AuxiliaryAddresses", others);
    Ok(settings)
}

/// The body of the request that creates a volume.
pub fn volume(project: &str, key: &str, volume: &Volume) -> Value {
    let mut labels = volume.labels.clone();
    labels.extend(own_labels(project, labels::VOLUME, key, volume.hash()));
    let mut settings = Fields::default();
    settings.set("Name", &volume.name);
    settings.set("Labels", labels);
    settings.set("Driver", &volume.driver);
    settings.set("DriverOpts", &volume.driver_opts);
    settings.into()
}

fn own_labels(project: &str, kind: &str, key: &str, hash: String) -> [(String, String); 4] {
    [
        (kind.into(), key.into()),
        (labels::PROJECT.into(), project.into()),
        (labels::VERSION.into(), labels::OUR_VERSION.into()),
        (labels::HASH.into(), hash),
    ]
}

/// A program as a list of words, for an exec.
pub fn words(command: &Command) -> Vec<String> {
    command.0.clone().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_capabilities_in_full() {
        let names = ["sys_time", "NET_ADMIN", "CAP_KILL", "cap_net_admin", "all"];
        let full = capabilities(&names.map(String::from));
        assert_eq!(Vec::from_iter(full), ["ALL", "CAP_KILL", "CAP_NET_ADMIN", "CAP_SYS_TIME"]);
    }
}
