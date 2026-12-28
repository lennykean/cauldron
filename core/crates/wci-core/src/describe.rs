//! What clients see of containers and of the engine itself: lists and details.

use crate::api::{ApiError, Response, Result, Version};
use crate::config::parse_port;
use crate::container::{Container, Phase};
use crate::host::{Mount, Protocol, PublishedPort, Runtime};
use crate::mounts;
use crate::networks::NONE;
use crate::own;
use crate::query::Query;
use crate::{Engine, Host, Time};
use serde_json::{Map, json};
use std::collections::BTreeMap;
use wci_api::containers::{
    Config, ContainerDetails, ContainerSummary, GraphDriver, HealthSummary, MountPoint,
    NetworkSettings, Port, PortBinding, StateDetails, SummaryHostConfig, SummaryNetworks,
};
use wci_api::image_name::ImageName;
use wci_api::networks::{EndpointAddresses, EndpointSettings};
use wci_api::system::{Component, Info, Platform, Plugins, RegistryConfig, Swarm};
use wci_api::{API_VERSION, OLDEST_API_VERSION, system, volumes};

/// The names that appear where Docker shows its own parts.
pub(crate) const RUNTIME: &str = "babayaga";
pub(crate) const STORAGE_DRIVER: &str = "wci";
pub(crate) const LOG_DRIVER: &str = "local";

/// The first version where lists say whether a container is healthy.
const WITH_HEALTH: Version = Version(1, 52);

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Everything in `HostConfig` that wci does not support, or does not let the user choose. Clients
/// expect that these are there.
const HOST_CONFIG: &str = r#"{
    "LogConfig": { "Type": "local", "Config": {} },
    "VolumeDriver": "", "CgroupnsMode": "private",
    "Dns": null, "IpcMode": "private", "Cgroup": "", "OomScoreAdj": 0,
    "PidMode": "", "Privileged": false,
    "UTSMode": "", "UsernsMode": "", "Runtime": "babayaga", "Isolation": "",
    "CgroupParent": "", "BlkioWeight": 0, "BlkioWeightDevice": null, "BlkioDeviceReadBps": null,
    "BlkioDeviceWriteBps": null, "BlkioDeviceReadIOps": null, "BlkioDeviceWriteIOps": null,
    "CpuRealtimePeriod": 0, "CpuRealtimeRuntime": 0, "CpusetMems": "",
    "Devices": null, "DeviceCgroupRules": null, "DeviceRequests": null,
    "MemorySwappiness": null, "OomKillDisable": false,
    "CpuCount": 0, "CpuPercent": 0, "IOMaximumIOps": 0, "IOMaximumBandwidth": 0,
    "MaskedPaths": null, "ReadonlyPaths": null
}"#;

impl<H: Host> Engine<H> {
    // --- The engine

    pub(crate) fn version(&self) -> Response {
        // `docker version` shows all of these. The builds of wci have no number and no date.
        let details = [
            ("ApiVersion", API_VERSION),
            ("Arch", self.architecture()),
            ("BuildTime", "unknown"),
            ("Experimental", "false"),
            ("GitCommit", "unknown"),
            ("GoVersion", "none, wci is written in Rust"),
            ("KernelVersion", &self.machine.kernel_version),
            ("MinAPIVersion", OLDEST_API_VERSION),
            ("Os", "linux"),
        ];
        let engine = Component {
            name: "Engine".into(),
            version: VERSION.into(),
            details: details.map(|(name, value)| (name.into(), value.into())).into(),
        };
        Response::json(
            200,
            &system::Version {
                platform: Platform { name: "Cauldron".into() },
                version: VERSION.into(),
                api_version: API_VERSION.into(),
                min_api_version: OLDEST_API_VERSION.into(),
                os: "linux".into(),
                arch: self.architecture().into(),
                components: vec![engine],
                kernel_version: self.machine.kernel_version.clone(),
            },
        )
    }

    pub(crate) fn info(&self) -> Response {
        let containers = self.visible_containers();
        let resources = self.resources();
        let count = |wanted: fn(Phase) -> bool| {
            containers.iter().filter(|container| wanted(container.phase())).count()
        };
        // The kernel's name for it, not that of images.
        let architecture = match self.architecture() {
            "amd64" => "x86_64",
            "arm64" => "aarch64",
            other => other,
        };
        let names = |names: &[&str]| Some(names.iter().map(|name| (*name).into()).collect());
        Response::json(
            200,
            &Info {
                id: self.id.clone(),
                containers: containers.len(),
                containers_running: count(|it| it.is_active() && it != Phase::Paused),
                containers_paused: count(|it| it == Phase::Paused),
                containers_stopped: count(|it| !it.is_active()),
                images: self.images.borrow().len(),
                driver: STORAGE_DRIVER.into(),
                driver_status: Vec::new(),
                plugins: Plugins {
                    volume: names(&["local"]),
                    network: names(&["bridge", "null"]),
                    authorization: None,
                    log: names(&[LOG_DRIVER]),
                },
                memory_limit: true,
                swap_limit: false,
                cpu_cfs_period: true,
                cpu_cfs_quota: true,
                cpu_shares: true,
                cpu_set: true,
                pids_limit: true,
                ipv4_forwarding: true,
                debug: false,
                oom_kill_disable: false,
                system_time: self.now().json(),
                logging_driver: LOG_DRIVER.into(),
                kernel_version: self.machine.kernel_version.clone(),
                operating_system: "Cauldron".into(),
                os_version: String::new(),
                os_type: "linux".into(),
                architecture: architecture.into(),
                index_server_address: "https://index.docker.io/v1/".into(),
                registry_config: RegistryConfig {
                    mirrors: Some(Vec::new()),
                    ..RegistryConfig::default()
                },
                ncpu: resources.cpus,
                mem_total: resources.memory,
                name: self.settings.name.clone(),
                labels: Vec::new(),
                experimental_build: false,
                server_version: VERSION.into(),
                runtimes: Map::from_iter([(RUNTIME.into(), json!({ "path": RUNTIME }))]),
                default_runtime: RUNTIME.into(),
                // The kernel does what `--init` asks for.
                init_binary: RUNTIME.into(),
                docker_root_dir: volumes::ROOT.into(),
                swarm: Swarm { local_node_state: "inactive".into() },
                security_options: Vec::new(),
                warnings: None,
            },
        )
    }

    /// Whether the machine has a processor for these programs, or something that does the same.
    pub(crate) fn can_run(&self, architecture: &str) -> bool {
        self.machine.platforms.iter().any(|it| it.split('/').nth(1) == Some(architecture))
    }

    /// The one that the machine prefers, as in the names of platforms.
    pub(crate) fn architecture(&self) -> &str {
        let best = self.machine.platforms.first().map_or("", String::as_str);
        best.split('/').nth(1).unwrap_or_default()
    }

    // --- Containers

    pub(crate) async fn list_containers(
        &self,
        query: &Query,
        version: Version,
    ) -> Result<Response> {
        let filters = query.filters(&[
            "ancestor", "before", "exited", "expose", "health", "id", "label", "name", "network",
            "publish", "since", "status", "volume",
        ])?;
        filters.one_of("status", "state", &Phase::ALL.map(Phase::name))?;
        filters.one_of("health", "health", &["none", "starting", "healthy", "unhealthy"])?;
        filters.validate("exited", "a number", |value| value.parse::<i32>().is_ok())?;
        for name in ["expose", "publish"] {
            filters.validate(name, "a port such as 80/tcp", |value| parse_port(value).is_ok())?;
        }
        let created = |name| -> Result<Option<Time>> {
            let first = filters.get(name).first();
            first.map(|it| Ok(self.container(it)?.definition().created)).transpose()
        };
        let (before, since) = (created("before")?, created("since")?);
        let ancestors: Vec<String> = (filters.get("ancestor").iter())
            .map(|name| self.image_to_show(name).map_or_else(|_| name.clone(), |it| it.id().into()))
            .collect();

        let limit = query.number::<i64>("limit")?.and_then(|it| usize::try_from(it).ok());
        let limit = limit.filter(|limit| *limit > 0);
        // A limit or a state also means containers that do not run.
        let all = query.flag("all") || limit.is_some() || filters.has("status");
        let has_port =
            |container: &Container<H>, filter: &str, number: fn(&PublishedPort) -> u16| {
                filters.any(filter, |value| {
                    let Ok(wanted) = parse_port(value) else { return false };
                    container.ports.borrow().iter().any(|port| {
                        number(port) == wanted.number && protocol(port.protocol) == wanted.protocol
                    })
                })
            };
        let wanted: Vec<_> = (self.visible_containers().into_iter())
            .filter(|container| {
                let state = container.state.borrow();
                let definition = container.definition();
                let health = state.health.as_ref().map_or("none", |health| health.status.name());
                (all || state.phase.is_active())
                    && (filters.matches("name", &definition.name)
                        || filters.matches("name", &format!("/{}", definition.name)))
                    && filters.matches("id", &container.id)
                    && filters.labels(&self.labels_of(&definition))
                    && filters.any("status", |status| status == state.phase.name())
                    && filters.any("health", |status| status == health)
                    && filters.any("exited", |code| {
                        let has_exited = !state.phase.is_active() && state.started != Time::NEVER;
                        has_exited && code.parse() == Ok(state.exit_code)
                    })
                    && (ancestors.is_empty() || ancestors.contains(&definition.image))
                    && filters.any("network", |name| {
                        definition.networks.iter().any(|it| it.name == name || it.id == name)
                    })
                    && filters.any("volume", |text| {
                        definition.mounts.iter().any(|point| {
                            point.volume_name().unwrap_or(&point.source()) == text
                                || point.mount.target() == text
                        })
                    })
                    && has_port(container, "publish", |port| port.host_port)
                    && has_port(container, "expose", |port| port.container_port)
                    && before.is_none_or(|before| definition.created < before)
                    && since.is_none_or(|since| definition.created > since)
            })
            .take(limit.unwrap_or(usize::MAX))
            .collect();
        let closed = self.host.runtime().closed_ports().await;
        let mut warnings = Vec::new();
        let mut list = Vec::new();
        for container in wanted {
            let sentences = closed.get(&container.id).into_iter().flatten();
            warnings.extend(sentences.map(|text| format!("{}: {text}", container.name())));
            let mut summary = self.summary(&container);
            if version >= WITH_HEALTH {
                let state = container.state.borrow();
                summary.health = Some(state.health.as_ref().map_or(<_>::default(), |health| {
                    HealthSummary { status: health.status, failing_streak: health.failing_streak }
                }));
            }
            if query.flag("size") {
                (summary.size_rw, summary.size_root_fs) = self.sizes(&container).await?;
            }
            list.push(summary);
        }
        Ok(Response::json(200, &list).with_warnings(&warnings))
    }

    /// Why published ports of a container that runs do not lead to it from this computer.
    pub(crate) async fn closed_ports_of(&self, id: &str) -> Vec<String> {
        self.host.runtime().closed_ports().await.remove(id).unwrap_or_default()
    }

    /// `size` is that of the files that the container has written.
    pub(crate) fn summary_with_size(
        &self,
        container: &Container<H>,
        size: u64,
    ) -> ContainerSummary {
        let mut summary = self.summary(container);
        let image = self.image_by_id(&container.definition().image).map_or(0, |it| it.size());
        (summary.size_rw, summary.size_root_fs) = (Some(size as i64), Some((size + image) as i64));
        summary
    }

    pub(crate) fn summary(&self, container: &Container<H>) -> ContainerSummary {
        let state = container.state.borrow();
        let definition = container.definition();
        let config = &definition.config;
        // If the name now belongs to another image, it would be misleading.
        let theirs = ImageName::parse(&config.image)
            .ok()
            .and_then(|name| self.image_named(&name.or_latest().to_string(), &definition.project));
        let is_current = theirs.is_some_and(|it| it.id() == definition.image);
        let published = container.ports.borrow();
        let mut ports: Vec<Port> = Vec::new();
        for (port, kind) in self.exposed_ports(container) {
            if !published
                .iter()
                .any(|it| (it.container_port, protocol(it.protocol)) == (port, &kind))
            {
                ports.push(Port { private_port: port, kind, ..Port::default() });
            }
        }
        ports.extend(published.iter().map(|port| Port {
            ip: port.host_address.to_string(),
            private_port: port.container_port,
            public_port: Some(port.host_port),
            kind: protocol(port.protocol).into(),
        }));
        ports.sort_by_key(|port| port.private_port);
        ContainerSummary {
            id: container.id.clone(),
            names: vec![format!("/{}", definition.name)],
            image: if is_current { config.image.clone() } else { definition.image.clone() },
            image_id: definition.image.clone(),
            command: in_one_line(&config.command()),
            created: definition.created.seconds() as i64,
            ports,
            size_rw: None,
            size_root_fs: None,
            labels: self.labels_of(&definition).into_owned(),
            state: state.phase,
            status: state.in_words(self.now()),
            ended_by: state.ended_by(),
            doing: container.doing.get(),
            changed: definition.changed(),
            health: None,
            host_config: SummaryHostConfig {
                network_mode: definition.host_config.network_mode.clone(),
            },
            network_settings: SummaryNetworks {
                networks: self.describe_networks(container, false),
            },
            mounts: definition.mounts.iter().map(describe_mount).collect(),
        }
    }

    /// The ports that the image or the user calls open. Docker only shows them while the container is
    /// in a network.
    fn exposed_ports(&self, container: &Container<H>) -> Vec<(u16, String)> {
        let networks = self.networks.borrow();
        if !networks.values().any(|it| it.name() != NONE && it.has(&container.id)) {
            return Vec::new();
        }
        let definition = container.definition();
        let ports = definition.config.exposed_ports.iter().filter_map(|text| parse_port(text).ok());
        ports.map(|port| (port.number, port.protocol)).collect()
    }

    /// The size of the files that the container has written, and that together with its image.
    pub(crate) async fn sizes(
        &self,
        container: &Container<H>,
    ) -> Result<(Option<i64>, Option<i64>)> {
        let own = self.host.runtime().size(&container.id).await.map_err(ApiError::from)?;
        let image = self.image_by_id(&container.definition().image).map_or(0, |it| it.size());
        Ok((Some(own as i64), Some((own + image) as i64)))
    }

    pub(crate) async fn inspect(
        &self,
        container: &Container<H>,
        query: &Query,
    ) -> Result<Response> {
        let mut details = self.details(container);
        if query.flag("size") {
            (details.size_rw, details.size_root_fs) = self.sizes(container).await?;
        }
        Ok(Response::json(200, &details))
    }

    fn details(&self, container: &Container<H>) -> ContainerDetails {
        let state = container.state.borrow();
        let definition = container.definition();
        let mut command = definition.config.command().into_iter();
        let mut host_config = definition.host_config.clone();
        host_config.others = serde_json::from_str(HOST_CONFIG).expect("this is valid JSON");
        let mut ports: BTreeMap<String, Option<Vec<PortBinding>>> = BTreeMap::new();
        for (port, protocol) in self.exposed_ports(container) {
            ports.insert(format!("{port}/{protocol}"), None);
        }
        for port in container.ports.borrow().iter() {
            let key = format!("{}/{}", port.container_port, protocol(port.protocol));
            ports.entry(key).or_default().get_or_insert_default().push(PortBinding {
                host_ip: port.host_address.to_string(),
                host_port: port.host_port.to_string(),
            });
        }
        let execs = self.running_execs(container);
        // What the person has given to it. Clients in the container find out from this where it is from.
        let given = container.given.borrow().clone();
        let given: Vec<_> = given.into_iter().map(mounts::MountPoint::given).collect();
        ContainerDetails {
            id: container.id.clone(),
            created: definition.created,
            path: command.next().unwrap_or_default(),
            args: command.collect(),
            state: StateDetails {
                status: state.phase,
                running: state.phase.is_active(),
                paused: state.phase == Phase::Paused,
                restarting: state.phase == Phase::Restarting,
                oom_killed: state.out_of_memory,
                memory_limit: state.memory_limit,
                dead: false,
                pid: state.pid,
                exit_code: state.exit_code,
                error: state.error.clone(),
                started_at: state.started,
                finished_at: state.finished,
                health: state.health.clone(),
                ended_by: state.ended_by(),
                stopped_from: state.stopped_from.clone(),
                doing: container.doing.get(),
            },
            image: definition.image.clone(),
            name: format!("/{}", definition.name),
            restart_count: state.restarts.into(),
            driver: STORAGE_DRIVER.into(),
            platform: "linux".into(),
            exec_ids: (!execs.is_empty()).then_some(execs),
            host_config,
            graph_driver: Some(GraphDriver { data: None, name: STORAGE_DRIVER.into() }),
            mounts: definition.mounts.iter().chain(&given).map(describe_mount).collect(),
            config: Config {
                labels: self.labels_of(&definition).into_owned(),
                ..definition.config.clone()
            },
            network_settings: NetworkSettings {
                sandbox_id: String::new(),
                sandbox_key: String::new(),
                ports,
                networks: self.describe_networks(container, true),
            },
            ..ContainerDetails::default()
        }
    }

    /// `with_names` is only set for the details. As in Docker, lists leave them out.
    fn describe_networks(
        &self,
        container: &Container<H>,
        with_names: bool,
    ) -> BTreeMap<String, EndpointSettings> {
        let networks = self.networks.borrow();
        let definition = container.definition();
        let described = definition.networks.iter().map(|network_use| {
            let network = networks.get(&network_use.id);
            let mut settings = EndpointSettings {
                aliases: network_use.aliases.clone().filter(|_| with_names),
                links: Some(network_use.links.clone()).filter(|links| !links.is_empty()),
                network_id: network_use.id.clone(),
                ipam_config: network_use.address.map(|address| EndpointAddresses {
                    ipv4_address: address.to_string(),
                    ..EndpointAddresses::default()
                }),
                mac_address: network_use.mac.clone().unwrap_or_default(),
                ..EndpointSettings::default()
            };
            let endpoint =
                network.and_then(|network| network.endpoints.borrow().get(&container.id).cloned());
            if let Some((network, endpoint)) = network.zip(endpoint) {
                let subnet = network.definition.subnet;
                if let Some((address, subnet)) = endpoint.address.zip(subnet) {
                    settings.ip_address = address.to_string();
                    settings.ip_prefix_len = subnet.all.prefix_length;
                }
                settings.endpoint_id = endpoint.id;
                settings.mac_address = endpoint.mac;
                settings.gateway = network.gateway().map_or(String::new(), |it| it.to_string());
                settings.dns_names = Some(endpoint.names).filter(|it| with_names && !it.is_empty());
            }
            (network_use.name.clone(), settings)
        });
        described.collect()
    }
}

fn describe_mount(point: &mounts::MountPoint) -> MountPoint {
    let mode = point.mode.clone();
    let described = |kind: &str, target: &str, rw| MountPoint {
        kind: kind.into(),
        destination: target.into(),
        mode,
        rw,
        ..MountPoint::default()
    };
    let propagation = || "rprivate".into();
    match &point.mount {
        Mount::Volume { name, target, read_only, .. } if name == own::FILES => MountPoint {
            source: point.source(),
            propagation: propagation(),
            ..described("bind", target, !read_only)
        },
        Mount::Volume { name, target, read_only, .. } => MountPoint {
            name: name.clone(),
            source: point.source(),
            driver: "local".into(),
            ..described("volume", target, !read_only)
        },
        Mount::Image { target, .. } => {
            MountPoint { source: point.source(), ..described("image", target, false) }
        }
        Mount::Tmpfs { target, read_only, .. } => described("tmpfs", target, !read_only),
        Mount::Api { target, .. } | Mount::SshAgent { target } => MountPoint {
            source: point.source(),
            propagation: propagation(),
            ..described("bind", target, true)
        },
    }
}

pub(crate) fn protocol(protocol: Protocol) -> &'static str {
    match protocol {
        Protocol::Tcp => "tcp",
        Protocol::Udp => "udp",
    }
}

/// As in Docker, words with spaces get quotes, and nothing else is escaped.
fn in_one_line(words: &[String]) -> String {
    let quoted = words.iter().enumerate().map(|(at, word)| {
        if at > 0 && word.contains(' ') { format!("'{word}'") } else { word.clone() }
    });
    quoted.collect::<Vec<_>>().join(" ")
}
