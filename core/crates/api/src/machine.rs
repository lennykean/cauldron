//! Everything that runs at one moment: `/cauldron/v1/machine`. Docker has nothing like it, so the
//! names are in camel case.
//!
//! All times are milliseconds since 1970. They have a fraction, because a request passes through
//! several containers within one millisecond, and its way should be visible in the right order.

use serde::{Deserialize, Serialize};

/// One line of the answer.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub time: f64,
    /// How many CPUs programs can use.
    pub cpus: u32,
    pub memory: MachineMemory,
    /// None if nobody knows it.
    #[serde(default)]
    pub space: Option<MachineSpace>,
    /// What the disk does, if others have to wait for it for longer than a moment: `deleting files`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits_for: Option<String>,
    /// None if there is no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub programs: Option<MachinePrograms>,
    /// The downloads of images that go on, the oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pulls: Vec<MachinePull>,
    /// Who got no memory, the oldest first. An entry goes when its container starts again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refusals: Vec<MachineRefusal>,
    /// Those with programs that run.
    pub containers: Vec<MachineContainer>,
    pub processes: Vec<MachineProcess>,
    pub connections: Vec<MachineConnection>,
    /// What has happened since the line before, the oldest first. The first line has none.
    pub events: Vec<MachineEvent>,
    /// How many events and ended connections are missing since the line before, because there
    /// were too many for one line, or because the client was too slow.
    pub missed: u64,
}

/// An image on its way here. The sizes are in bytes, without the layers that are here already, and 0 as long as nobody
/// knows them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachinePull {
    /// As Docker shows its name: `nginx:latest`.
    pub image: String,
    /// The ID of the container with the program that wants it. None for people, and for the page.
    #[serde(default)]
    pub by: Option<String>,
    pub done: u64,
    pub total: u64,
}

/// How many processes a browser has room for. Each container that runs counts like one more.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachinePrograms {
    pub running: u32,
    pub most: u32,
    /// The browser gives this tab nothing more, although there should be room. Nothing new can start until
    /// somebody opens Cauldron in another tab.
    #[serde(rename = "isLost", default, skip_serializing_if = "std::ops::Not::not")]
    pub is_lost: bool,
    /// How large the memories of all programs are together, in bytes. Used or not: that is what the browser counts.
    #[serde(default)]
    pub reserved: u64,
    /// The most that `reserved` may become. None if the browser has no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

/// A program got no memory, because `programs.reserved` had reached the limit, or because the browser gave no more.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MachineRefusal {
    /// The ID of the container.
    pub container: String,
    pub at: f64,
    pub what: Refused,
    /// Which program. None if nobody knows. For a new process, this is its parent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    /// How much it wanted, in bytes. None for a new process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Refused {
    /// The container has not begun to run because of it.
    Start,
    /// A program in it got an error, and can go on.
    Program,
}

/// In bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineMemory {
    /// What the kernel and all programs need together.
    pub used: u64,
    pub total: u64,
}

/// What is saved for this page, in bytes.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSpace {
    /// True for an explicit size, false for host capacity. Older runtimes omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured: Option<bool>,
    /// The size of Cauldron's disk. A person can change it with `POST machine`.
    #[serde(default)]
    pub size: f64,
    /// What files need. What was deleted does not count from then on.
    pub used: f64,
    /// How much programs can still write. It is less than what is left of `size` if the browser does not
    /// have that much.
    #[serde(default)]
    pub free: f64,
    /// How long the files are that the browser has for this. They have places for new files, so it can be
    /// more than `used`.
    #[serde(default)]
    pub on_disk: f64,
    /// The largest size that makes sense now. None if nobody knows. Browsers do not say it exactly.
    #[serde(default)]
    pub most: Option<f64>,
    /// The usual size, if more was in use when Cauldron got a size. None once somebody has chosen one.
    #[serde(default)]
    pub raised_from: Option<f64>,
    /// Whether the browser never deletes it on its own, for example when the PC's disk is full.
    pub is_kept: bool,
    /// The disk has no room, although the browser would allow more.
    pub is_disk_full: bool,
    /// The browser has deleted all files while the page is open. None if it has not.
    #[serde(default)]
    pub deletion: Option<Deletion>,
    #[serde(default)]
    pub place: FilesPlace,
}

/// What containers have open can still be read then, but not saved.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Deletion {
    /// When it was noticed, in milliseconds since 1970.
    pub at: f64,
    /// What was open and is in new files now: `volume-NAME` and `container-ID`. None if that has not happened.
    pub saved: Option<Vec<String>>,
}

/// Where the files of the page are.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FilesPlace {
    #[default]
    Disk,
    /// Of the browser, in a private window. They are gone when it closes.
    Memory,
    /// The page could not find out. As in memory, no store can be larger than 1 GB.
    Unsure,
}

/// The guest resources shared by all containers. CPU time is measured in whole cores.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MachineLimits {
    pub cpus: u32,
    /// Bytes, in whole MiB.
    pub memory: u64,
}

/// What `POST machine` can change.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineChange {
    #[serde(default)]
    pub space: Option<SpaceChange>,
    /// Return to the storage capacity of the host.
    #[serde(default)]
    pub reset_disk_size: bool,
    /// Write what containers have open to new files, after the browser has deleted the old ones.
    #[serde(default)]
    pub save_again: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpaceChange {
    /// Of the disk, in bytes.
    pub size: f64,
}

/// The same numbers as in `docker stats`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineContainer {
    pub id: String,
    /// CPU time that all of its programs have used since it started, in milliseconds. Those that
    /// have ended count as well.
    pub cpu: f64,
    /// In bytes. What several programs share counts once.
    pub memory: u64,
    /// Its part of `programs.reserved`.
    #[serde(default)]
    pub reserved: u64,
    /// Why its programs do not go on, if that is not their own doing: `the browser is still tidying up`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits_for: Option<String>,
}

/// Its container, its `pid` and `started` together never mean another process.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineProcess {
    /// The ID of the container.
    pub container: String,
    /// As the container sees it. The first process is 1.
    pub pid: u32,
    /// 0 for a process that the engine has started.
    pub parent: u32,
    /// Short, as in `top`: `nginx`.
    pub name: String,
    /// With its arguments, as in `ps`. Programs can change it: `nginx: worker process`.
    pub command: String,
    pub user: String,
    pub state: ProcessState,
    pub threads: u32,
    pub started: f64,
    /// CPU time that it has used since it started, in milliseconds.
    pub cpu: f64,
    /// In bytes.
    pub memory: u64,
    /// The ports that it waits on.
    pub listening: Vec<ListeningPort>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessState {
    Running,
    Sleeping,
    Stopped,
    Zombie,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListeningPort {
    pub protocol: Protocol,
    pub address: String,
    pub port: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    Tcp,
    Udp,
    Unix,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineConnection {
    /// Never used again for another one.
    pub id: u64,
    pub protocol: Protocol,
    /// The end that opened it.
    pub client: ConnectionEnd,
    pub server: ConnectionEnd,
    /// The port on the PC, if it came in through a published one, also from a preview.
    pub published: Option<u16>,
    /// What carries it to the outside, or from there. `None` if nothing does: it stays between
    /// containers, comes from a preview, or went nowhere.
    #[serde(default)]
    pub through: Option<Carrier>,
    pub opened: f64,
    /// A connection that has ended is in one more line, and then gone.
    pub closed: Option<f64>,
    /// Why there was no connection, such as `ECONNREFUSED`. The program has got the same error.
    #[serde(default)]
    pub error: Option<String>,
    /// Bytes from the client to the server.
    pub sent: u64,
    /// Bytes from the server to the client.
    pub received: u64,
    /// When each direction last carried something.
    pub sent_at: Option<f64>,
    pub received_at: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Carrier {
    /// Sends web requests from the browser.
    Scry,
    /// Opens connections on the PC.
    CauldronBridge,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionEnd {
    /// `None` if this end is outside of all containers.
    pub container: Option<String>,
    /// `None` if it is outside, or if no program has accepted the connection yet.
    pub pid: Option<u32>,
    /// The path, for a Unix socket.
    pub address: String,
    /// 0 for a Unix socket.
    pub port: u16,
    /// For an end outside: the name that the container looked up.
    pub name: Option<String>,
}

/// Something that happened to a process.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MachineEvent {
    pub time: f64,
    pub container: String,
    /// For `fork`, the new process.
    pub pid: u32,
    #[serde(flatten)]
    pub what: ProcessChange,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ProcessChange {
    Fork {
        parent: u32,
    },
    Exec {
        name: String,
        command: String,
    },
    /// `code` is what the program returned, or 128 plus the signal that ended it.
    Exit {
        code: i32,
    },
}
