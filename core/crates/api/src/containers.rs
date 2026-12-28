//! Containers: what clients send, and what they see.

use crate::fields::{date, is_false, is_zero, keys, keys_or_null, or_default, words};
use crate::kept::Spared;
use crate::networks::EndpointSettings;
use crate::{Labels, Time};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

/// `POST /containers/create?name=NAME`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct CreateContainer {
    #[serde(flatten)]
    pub config: Config,
    pub host_config: HostConfig,
    pub networking_config: NetworkingConfig,
}

/// The answer.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ContainerCreated {
    pub id: String,
    /// About options that have no effect. Show them to the user.
    #[serde(deserialize_with = "or_default")]
    pub warnings: Vec<String>,
}

/// What belongs to the program. Images have these settings too.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Config {
    pub hostname: String,
    pub domainname: String,
    pub user: String,
    pub attach_stdin: bool,
    pub attach_stdout: bool,
    pub attach_stderr: bool,
    /// For example `80/tcp`.
    #[serde(with = "keys", skip_serializing_if = "BTreeSet::is_empty")]
    pub exposed_ports: BTreeSet<String>,
    pub tty: bool,
    pub open_stdin: bool,
    /// End the standard input when the first client that sent input leaves.
    pub stdin_once: bool,
    /// As `NAME=value`.
    #[serde(deserialize_with = "or_default")]
    pub env: Vec<String>,
    #[serde(deserialize_with = "words")]
    pub cmd: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub healthcheck: Option<HealthCheck>,
    /// The name of the image, as the client wrote it.
    pub image: String,
    /// The mount points of anonymous volumes.
    #[serde(with = "keys_or_null")]
    pub volumes: BTreeSet<String>,
    pub working_dir: String,
    /// `[""]` means none, not even that of the image.
    #[serde(deserialize_with = "words")]
    pub entrypoint: Option<Vec<String>>,
    #[serde(deserialize_with = "or_default")]
    pub labels: Labels,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub stop_signal: String,
    /// In seconds. A negative number means that the container is never killed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_timeout: Option<i64>,
    /// For health checks with `CMD-SHELL`.
    #[serde(deserialize_with = "or_default", skip_serializing_if = "Vec::is_empty")]
    pub shell: Vec<String>,
}

impl Config {
    /// The program and its arguments.
    pub fn command(&self) -> Vec<String> {
        self.entrypoint.iter().flatten().chain(self.cmd.iter().flatten()).cloned().collect()
    }
}

impl HealthCheck {
    /// Whether there is anything to check. `NONE` switches off the image's own check.
    pub fn is_active(&self) -> bool {
        self.test.first().is_some_and(|kind| kind != "NONE")
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct HealthCheck {
    /// `["CMD", "curl", ...]`, `["CMD-SHELL", "curl ..."]` or `["NONE"]`.
    #[serde(deserialize_with = "or_default", skip_serializing_if = "Vec::is_empty")]
    pub test: Vec<String>,
    /// All times are in nanoseconds.
    #[serde(skip_serializing_if = "is_zero")]
    pub interval: i64,
    #[serde(skip_serializing_if = "is_zero")]
    pub timeout: i64,
    #[serde(skip_serializing_if = "is_zero")]
    pub start_period: i64,
    #[serde(skip_serializing_if = "is_zero")]
    pub start_interval: i64,
    #[serde(skip_serializing_if = "is_zero")]
    pub retries: i64,
}

/// What belongs to the place where the container runs.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct HostConfig {
    /// For example `data:/var/lib/data:ro`.
    pub binds: Option<Vec<String>>,
    #[serde(rename = "ContainerIDFile")]
    pub container_id_file: String,
    /// The name or ID of a network, or `none`.
    pub network_mode: String,
    /// For example `{"80/tcp": [{"HostPort": "8080"}]}`.
    #[serde(deserialize_with = "or_default")]
    pub port_bindings: BTreeMap<String, Option<Vec<PortBinding>>>,
    pub restart_policy: RestartPolicy,
    pub auto_remove: bool,
    /// Height and width.
    pub console_size: (u16, u16),
    /// As in [`EndpointSettings`](crate::networks::EndpointSettings), for the network in `network_mode`.
    pub links: Option<Vec<String>>,
    /// For example `db:10.0.0.5`.
    pub extra_hosts: Option<Vec<String>>,
    /// Domains to look for a name in. `.` stands for none.
    pub dns_search: Option<Vec<String>>,
    /// For `/etc/resolv.conf`, for example `ndots:2`.
    pub dns_options: Option<Vec<String>>,
    /// Groups that the user is in besides those in the image, as names or numbers.
    pub group_add: Option<Vec<String>>,
    /// Linux's capabilities that programs get besides the usual ones, for example `IPC_LOCK`. `ALL`
    /// stands for every one.
    pub cap_add: Option<Vec<String>>,
    pub cap_drop: Option<Vec<String>>,
    /// For example `no-new-privileges`.
    pub security_opt: Option<Vec<String>>,
    /// Containers whose volumes this one mounts at the same places, for example `web:ro`.
    pub volumes_from: Option<Vec<String>>,
    /// Programs can only change what is mounted.
    pub readonly_rootfs: bool,
    pub publish_all_ports: bool,
    /// Ours, and not Docker's: somebody works in this container. Whatever its programs listen on is
    /// open on this PC, and `localhost` in it also has what other containers publish.
    #[serde(skip_serializing_if = "is_false")]
    pub open_ports: bool,
    /// For example `{"/run": "size=64m"}`.
    #[serde(deserialize_with = "or_default", skip_serializing_if = "BTreeMap::is_empty")]
    pub tmpfs: BTreeMap<String, String>,
    pub shm_size: i64,
    /// Settings of the kernel for this container, for example `{"net.core.somaxconn": "1024"}`.
    #[serde(deserialize_with = "or_default", skip_serializing_if = "BTreeMap::is_empty")]
    pub sysctls: BTreeMap<String, String>,
    // For all of these, zero means that there is no limit.
    /// Its share when containers compete for the CPU. Without it, 1024.
    pub cpu_shares: i64,
    /// In bytes, as all the others about memory.
    pub memory: i64,
    /// One CPU is 1,000,000,000.
    pub nano_cpus: i64,
    pub cpu_period: i64,
    pub cpu_quota: i64,
    pub memory_reservation: i64,
    /// Memory and swap space together. -1 means that there is no limit.
    pub memory_swap: i64,
    /// The CPUs that it can use, for example `0-2,5`. Empty means all.
    pub cpuset_cpus: String,
    /// How many processes and threads it can have together.
    pub pids_limit: Option<i64>,
    pub ulimits: Option<Vec<Ulimit>>,
    /// Whether process 1 is a small program that passes on signals and cleans up.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub init: Option<bool>,
    #[serde(deserialize_with = "or_default", skip_serializing_if = "Vec::is_empty")]
    pub mounts: Vec<MountOptions>,
    /// Everything that wci does not support, with Docker's names. A client puts options in here that
    /// only the user knows about, such as `Privileged`. The engine then refuses them, and says why.
    /// In its answers, these are the values that Docker has for them.
    #[serde(flatten)]
    pub others: Map<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct PortBinding {
    #[serde(deserialize_with = "or_default")]
    pub host_ip: String,
    /// Empty means any free port. A range such as `8000-8010` means the first free one in it.
    #[serde(deserialize_with = "or_default")]
    pub host_port: String,
}

/// A limit for each process, as in `setrlimit`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Ulimit {
    /// For example `nofile`.
    pub name: String,
    /// The one that counts. The process can raise it up to the hard one. -1 means no limit.
    pub soft: i64,
    pub hard: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct RestartPolicy {
    pub name: PolicyName,
    pub maximum_retry_count: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PolicyName {
    #[default]
    #[serde(alias = "")]
    No,
    Always,
    UnlessStopped,
    OnFailure,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct MountOptions {
    /// `volume`, `tmpfs`, `bind` or `image`.
    #[serde(rename = "Type")]
    pub kind: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub source: String,
    pub target: String,
    #[serde(skip_serializing_if = "is_false")]
    pub read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind_options: Option<BindOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume_options: Option<VolumeOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmpfs_options: Option<TmpfsOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_options: Option<ImageOptions>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImageOptions {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub subpath: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct BindOptions {
    /// Create the source as a folder if nothing is there.
    #[serde(skip_serializing_if = "is_false")]
    pub create_mountpoint: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct VolumeOptions {
    #[serde(skip_serializing_if = "is_false")]
    pub no_copy: bool,
    #[serde(deserialize_with = "or_default", skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: Labels,
    /// Only this folder of the volume.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub subpath: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct TmpfsOptions {
    #[serde(skip_serializing_if = "is_zero")]
    pub size_bytes: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct NetworkingConfig {
    /// By the name or ID of the network.
    #[serde(deserialize_with = "or_default")]
    pub endpoints_config: BTreeMap<String, EndpointSettings>,
}

// --- What clients see

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ContainerState {
    #[default]
    Created,
    Running,
    Paused,
    Restarting,
    Removing,
    Exited,
    Dead,
}

impl ContainerState {
    pub const ALL: [ContainerState; 7] = [
        Self::Created,
        Self::Running,
        Self::Paused,
        Self::Restarting,
        Self::Removing,
        Self::Exited,
        Self::Dead,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Restarting => "restarting",
            Self::Removing => "removing",
            Self::Exited => "exited",
            Self::Dead => "dead",
        }
    }

    /// Whether it has programs, or will have them again in a moment. Docker calls all of this
    /// running.
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Paused | Self::Restarting)
    }
}

/// One container of `GET /containers/json`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ContainerSummary {
    pub id: String,
    /// With a slash in front: `/web`. Empty for a moment while a container is removed.
    #[serde(deserialize_with = "or_default")]
    pub names: Vec<String>,
    /// As the user wrote it, or the ID if that name now belongs to another image.
    pub image: String,
    #[serde(rename = "ImageID")]
    pub image_id: String,
    pub command: String,
    /// In seconds since 1970.
    pub created: i64,
    #[serde(deserialize_with = "or_default")]
    pub ports: Vec<Port>,
    /// Only if the request has `size=1`: what the container has written, and that together with its
    /// image. In bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_rw: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_root_fs: Option<i64>,
    #[serde(deserialize_with = "or_default")]
    pub labels: Labels,
    pub state: ContainerState,
    /// For people, for example `Exited (0) 3 minutes ago`.
    pub status: String,
    /// Only wci says this, as in the details.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_by: Option<EndedBy>,
    /// Only wci says this, as in the details.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doing: Option<Doing>,
    /// Only wci says this: somebody has changed its variables or ports, and it has not run well with them yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed: Option<Changed>,
    pub host_config: SummaryHostConfig,
    /// Since version 1.52.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<HealthSummary>,
    pub network_settings: SummaryNetworks,
    #[serde(deserialize_with = "or_default")]
    pub mounts: Vec<MountPoint>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct HealthSummary {
    pub status: HealthStatus,
    pub failing_streak: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct SummaryHostConfig {
    pub network_mode: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct SummaryNetworks {
    #[serde(deserialize_with = "or_default")]
    pub networks: BTreeMap<String, EndpointSettings>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Port {
    #[serde(rename = "IP", skip_serializing_if = "String::is_empty")]
    pub ip: String,
    pub private_port: u16,
    /// Missing when the port is not published.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_port: Option<u16>,
    /// `tcp`, `udp` or `sctp`.
    #[serde(rename = "Type")]
    pub kind: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct MountPoint {
    /// `volume`, `tmpfs` or `bind`.
    #[serde(rename = "Type")]
    pub kind: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    pub source: String,
    pub destination: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub driver: String,
    pub mode: String,
    /// Whether the container can write there.
    #[serde(rename = "RW")]
    pub rw: bool,
    pub propagation: String,
}

/// `GET /containers/{id}/json`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ContainerDetails {
    pub id: String,
    #[serde(with = "date")]
    pub created: Time,
    pub path: String,
    #[serde(deserialize_with = "or_default")]
    pub args: Vec<String>,
    pub state: StateDetails,
    /// The ID.
    pub image: String,
    pub resolv_conf_path: String,
    pub hostname_path: String,
    pub hosts_path: String,
    pub log_path: String,
    /// With a slash in front: `/web`.
    pub name: String,
    pub restart_count: i64,
    pub driver: String,
    pub platform: String,
    pub mount_label: String,
    pub process_label: String,
    pub app_armor_profile: String,
    /// The programs from `exec` that run now.
    #[serde(rename = "ExecIDs")]
    pub exec_ids: Option<Vec<String>>,
    pub host_config: HostConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph_driver: Option<GraphDriver>,
    /// See [`ContainerSummary::size_rw`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_rw: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_root_fs: Option<i64>,
    #[serde(deserialize_with = "or_default")]
    pub mounts: Vec<MountPoint>,
    pub config: Config,
    pub network_settings: NetworkSettings,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct StateDetails {
    pub status: ContainerState,
    /// Also true while it is paused or waits for a restart.
    pub running: bool,
    pub paused: bool,
    pub restarting: bool,
    #[serde(rename = "OOMKilled")]
    pub oom_killed: bool,
    /// Only wci says this, and only when the container hit its own memory limit (not tab-wide OOM).
    #[serde(default, skip_serializing_if = "core::ops::Not::not")]
    pub memory_limit: bool,
    pub dead: bool,
    /// 0 if it does not run.
    pub pid: u32,
    pub exit_code: i32,
    pub error: String,
    #[serde(with = "date")]
    pub started_at: Time,
    #[serde(with = "date")]
    pub finished_at: Time,
    /// Only if it has a health check.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
    /// Only wci says this, and only if the program has not ended by itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_by: Option<EndedBy>,
    /// Only wci says this: the name of the container in which somebody has asked for the end, for example
    /// with `docker stop` in a terminal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped_from: Option<String>,
    /// Only wci says this, and only as long as it goes on. Docker calls a container running until its program
    /// has ended, which can take ten seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doing: Option<Doing>,
}

/// What a client has asked for, or a restart policy, and what is not done yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Doing {
    Starting,
    Stopping,
    /// It stops and starts.
    Restarting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EndedBy {
    /// A client has asked for it.
    User,
    /// The engine has stopped, and the machine with it.
    Engine,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Health {
    pub status: HealthStatus,
    /// How many checks have failed in a row.
    pub failing_streak: i64,
    #[serde(deserialize_with = "or_default")]
    pub log: Vec<HealthResult>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HealthStatus {
    /// It has no health check.
    #[default]
    #[serde(alias = "")]
    None,
    Starting,
    Healthy,
    Unhealthy,
}

impl HealthStatus {
    pub fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Starting => "starting",
            Self::Healthy => "healthy",
            Self::Unhealthy => "unhealthy",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct HealthResult {
    #[serde(with = "date")]
    pub start: Time,
    #[serde(with = "date")]
    pub end: Time,
    pub exit_code: i32,
    pub output: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct GraphDriver {
    pub data: Option<Labels>,
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct NetworkSettings {
    #[serde(rename = "SandboxID")]
    pub sandbox_id: String,
    pub sandbox_key: String,
    /// The published ones while it runs. `null` is a port that is not published.
    #[serde(deserialize_with = "or_default")]
    pub ports: BTreeMap<String, Option<Vec<PortBinding>>>,
    /// By the name of the network.
    #[serde(deserialize_with = "or_default")]
    pub networks: BTreeMap<String, EndpointSettings>,
}

/// `POST /containers/{id}/wait`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct WaitResult {
    pub status_code: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<WaitError>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct WaitError {
    pub message: String,
}

/// What somebody has changed. Only names, because a value can be a password.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Changed {
    pub env: Vec<String>,
    /// Those on the PC.
    pub ports: Vec<String>,
}

/// `POST /cauldron/v1/containers/{id}/change`. All variables and ports that somebody wants. Those of the image are
/// not among them, and stay.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ChangeContainer {
    #[serde(deserialize_with = "or_default")]
    pub env: Vec<String>,
    #[serde(deserialize_with = "or_default")]
    pub port_bindings: BTreeMap<String, Option<Vec<PortBinding>>>,
}

/// `POST /containers/{id}/update`. Zero means that this stays as it is. The limits are the ones in
/// [`HostConfig`].
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct UpdateContainer {
    pub cpu_shares: i64,
    pub memory: i64,
    pub nano_cpus: i64,
    pub cpu_period: i64,
    pub cpu_quota: i64,
    pub memory_reservation: i64,
    pub memory_swap: i64,
    pub cpuset_cpus: String,
    /// 0 takes the limit away. For all others here, 0 means no change.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pids_limit: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_policy: Option<RestartPolicy>,
    /// See [`HostConfig::others`].
    #[serde(flatten)]
    pub others: Map<String, Value>,
}

/// The answer.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ContainerUpdated {
    pub warnings: Option<Vec<String>>,
}

/// `GET /containers/{id}/top`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Processes {
    /// One row for each process, with a text for each title.
    #[serde(deserialize_with = "or_default")]
    pub processes: Vec<Vec<String>>,
    #[serde(deserialize_with = "or_default")]
    pub titles: Vec<String>,
}

/// One file of `GET /containers/{id}/changes`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct FileChange {
    pub path: String,
    /// See [`CHANGED`], [`ADDED`] and [`DELETED`].
    pub kind: u8,
}

pub const CHANGED: u8 = 0;
pub const ADDED: u8 = 1;
pub const DELETED: u8 = 2;

/// The header `X-Docker-Container-Path-Stat` of `/containers/{id}/archive`, as JSON in Base64.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PathStat {
    pub name: String,
    pub size: i64,
    /// As Go counts: the lowest nine bits are the permissions, and the kind of the file is in the
    /// highest ones. See [`GO_DIRECTORY`] and [`GO_SYMLINK`].
    pub mode: u32,
    #[serde(with = "date")]
    pub mtime: Time,
    pub link_target: String,
}

pub const GO_DIRECTORY: u32 = 1 << 31;
pub const GO_SYMLINK: u32 = 1 << 27;

/// `POST /containers/prune`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ContainersPruned {
    pub containers_deleted: Option<Vec<String>>,
    /// In bytes.
    pub space_reclaimed: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub spared: Vec<Spared>,
}

/// One line of `GET /containers/{id}/stats`. What counts up is a total since the start, so speeds
/// come from two lines. `precpu_stats` has the numbers from the line before.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Stats {
    pub id: String,
    /// With a slash in front.
    pub name: String,
    pub os_type: String,
    #[serde(with = "date")]
    pub read: Time,
    pub cpu_stats: CpuStats,
    pub memory_stats: MemoryStats,
    /// By a name such as `eth0`. Missing if the container has no network.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub networks: Option<BTreeMap<String, NetworkStats>>,
    pub pids_stats: PidsStats,
    pub blkio_stats: BlkioStats,
    pub num_procs: u32,
    /// Always empty on Linux.
    pub storage_stats: Map<String, Value>,
    #[serde(with = "date")]
    pub preread: Time,
    pub precpu_stats: CpuStats,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CpuStats {
    pub cpu_usage: CpuUsage,
    /// How much time all CPUs together have had, in nanoseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_cpu_usage: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub online_cpus: Option<u32>,
    pub throttling_data: Throttling,
}

/// In nanoseconds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CpuUsage {
    pub total_usage: u64,
    pub usage_in_kernelmode: u64,
    pub usage_in_usermode: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Throttling {
    pub periods: u64,
    pub throttled_periods: u64,
    pub throttled_time: u64,
}

/// In bytes. Everything is missing if the container does not run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct MemoryStats {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<u64>,
    /// For example `inactive_file`, which the `docker` command takes off the usage.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub stats: BTreeMap<String, u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct NetworkStats {
    pub rx_bytes: u64,
    pub rx_packets: u64,
    pub rx_errors: u64,
    pub rx_dropped: u64,
    pub tx_bytes: u64,
    pub tx_packets: u64,
    pub tx_errors: u64,
    pub tx_dropped: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PidsStats {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BlkioStats {
    pub io_service_bytes_recursive: Option<Vec<BlkioEntry>>,
    pub io_serviced_recursive: Option<Vec<BlkioEntry>>,
    pub io_queue_recursive: Option<Vec<BlkioEntry>>,
    pub io_service_time_recursive: Option<Vec<BlkioEntry>>,
    pub io_wait_time_recursive: Option<Vec<BlkioEntry>>,
    pub io_merged_recursive: Option<Vec<BlkioEntry>>,
    pub io_time_recursive: Option<Vec<BlkioEntry>>,
    pub sectors_recursive: Option<Vec<BlkioEntry>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BlkioEntry {
    pub major: u64,
    pub minor: u64,
    /// `read` or `write`.
    pub op: String,
    pub value: u64,
}
