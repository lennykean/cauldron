use super::Bytes;
use futures::channel::mpsc;
use futures::stream::LocalBoxStream;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::net::{IpAddr, Ipv4Addr};
use wci_api::machine::{ListeningPort, MachineConnection, MachineEvent};
pub use wci_api::machine::{MachineLimits, MachinePrograms, MachineRefusal, MachineSpace};
pub use wci_api::output::Stream;

/// Runs containers and keeps their files.
///
/// The engine decides *what* happens: names, states, restarts, timeouts, health checks. The runtime
/// only carries it out.
///
/// - For one container, the engine never calls `create`, `start` and `remove` at the same time. Calls
///   for different containers do overlap, and so do several calls of `exec`.
/// - The engine finishes every call that it starts, even if the client that asked for it is gone.
/// - Everything has to survive a restart of the engine. A container that was created before the
///   restart is started after it, so the runtime finds its files by the container's ID.
///
/// The methods with a body can be left out. The engine then refuses the requests that need them.
#[allow(async_fn_in_trait, unused_variables)]
pub trait Runtime {
    type Process: Process;

    /// What the machine is. The engine asks once, before everything else.
    async fn info(&self) -> Result<MachineInfo, RuntimeError>;

    /// Shared CPU and memory limits, or the machine's defaults before the first change.
    async fn machine_limits(&self) -> Result<MachineLimits, RuntimeError> {
        Err(RuntimeError::Unsupported("machineLimits"))
    }

    /// False leaves both limits unchanged if the requested memory is already in use.
    /// None removes the shared budget and restores the machine's defaults.
    async fn set_machine_limits(
        &self,
        limits: Option<MachineLimits>,
    ) -> Result<bool, RuntimeError> {
        Err(RuntimeError::Unsupported("setMachineLimits"))
    }

    /// Prepares the files of a new container: the image's layers with an empty writable layer on
    /// top. Nothing runs yet.
    ///
    /// For each volume with [`copy`](Mount::Volume), it also copies what the image has at that
    /// place into the volume, but only if the volume is still empty.
    async fn create(&self, container: &ContainerSpec) -> Result<(), RuntimeError>;

    /// Starts the container's main program, and returns as soon as it runs. The container still has
    /// the files from its last run. Its networks and ports can be different from the last time.
    ///
    /// When the main program ends, the runtime ends all other programs in the container.
    async fn start(&self, container: &ContainerSpec) -> Result<Self::Process, RuntimeError>;

    /// Runs another program in a container that is running.
    async fn exec(&self, container: &str, program: &Program)
    -> Result<Self::Process, RuntimeError>;

    /// Deletes the writable layer of a container that is not running. If there is none, that is
    /// fine: a restart may have interrupted the first attempt.
    async fn remove(&self, container: &str) -> Result<(), RuntimeError>;

    /// Deletes a volume with all its files. No container uses it. A volume that nobody has written
    /// to may not have any files yet, and that is fine too.
    async fn remove_volume(&self, volume: &str) -> Result<(), RuntimeError>;

    /// The names of all volumes that have files. The engine has its own list, and only asks if that one
    /// is damaged.
    async fn stored_volumes(&self) -> Result<Vec<String>, RuntimeError> {
        Err(RuntimeError::Unsupported("storedVolumes"))
    }

    /// Gives a new volume exactly the files that another one has at this moment. Or a container that
    /// has never run those of another one from the same image. Both can be in use. If a program has
    /// only written a half of something, the copy has this half, as after a power failure.
    async fn copy_files(&self, from: &Place, to: &Place) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("copyFiles"))
    }

    /// Makes a new volume of what can still be read of a damaged one, which stays as it is.
    async fn rescue_volume(&self, from: &str, to: &str) -> Result<Rescued, RuntimeError> {
        Err(RuntimeError::Unsupported("rescueVolume"))
    }

    /// Keeps a volume of our own, whose name begins with a dot, encrypted on the disk from now on. After
    /// a start, it cannot be used until this was called with the same key again. Without a key, it is
    /// not encrypted any more. Containers can use it all the time, and notice nothing.
    async fn seal_volume(&self, volume: &str, key: Option<&[u8]>) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("sealVolume"))
    }

    /// The same for the files of a container that does not run. This changes them.
    async fn rescue_container(&self, container: &str) -> Result<Rescued, RuntimeError> {
        Err(RuntimeError::Unsupported("rescueContainer"))
    }

    /// Waits until a program connects to a socket from [`Mount::Api`]. The engine asks again right
    /// away, for the next one.
    async fn next_client(&self) -> Result<Client, RuntimeError> {
        Err(RuntimeError::Unsupported("nextClient"))
    }

    // --- A container that runs

    /// Connects to a port on 127.0.0.1 in the container, where its own programs can connect to.
    async fn connect(&self, container: &str, port: u16) -> Result<Connection, RuntimeError> {
        Err(RuntimeError::Unsupported("connect"))
    }

    /// Opens a socket in a container that runs. Fails with [`RuntimeError::Taken`] if somebody has
    /// this place.
    async fn listen(
        &self,
        container: &str,
        place: &ServerPlace,
    ) -> Result<Listening, RuntimeError> {
        Err(RuntimeError::Unsupported("listen"))
    }

    /// Mounts something more. Programs that run see it from now on, and so do the methods for files.
    /// The place is created if it is missing. `start` mounts what its specification says, so the
    /// engine has to add it there as well. If nothing runs in the container, this is only for the
    /// methods for files.
    async fn mount(&self, container: &str, mount: &Mount) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("mount"))
    }

    /// Takes away what is mounted at a place. Files that are open there stay usable. If nothing is
    /// mounted there, the error is [`RuntimeError::NotFound`].
    async fn unmount(&self, container: &str, target: &str) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("unmount"))
    }

    /// Published ports of containers that run, but that did not open on this computer, because
    /// another program has them or the system keeps them. By the ID of the container, with a
    /// sentence for each port. Docker does not start such a container.
    async fn closed_ports(&self) -> BTreeMap<String, Vec<String>> {
        BTreeMap::new()
    }

    /// Holds all programs of the container. Returns when none of them runs any more. They do not
    /// notice, except that time has passed.
    async fn pause(&self, container: &str) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("pause"))
    }

    async fn unpause(&self, container: &str) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("unpause"))
    }

    /// Changes the limits from now on.
    async fn update(&self, container: &str, limits: &Limits) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("update"))
    }

    /// Adds the container to a network. If it is in there already, only its names change.
    async fn join_network(
        &self,
        container: &str,
        connection: &NetworkConnection,
    ) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("joinNetwork"))
    }

    /// Ends the container's connections in this network, by the network's ID.
    async fn leave_network(&self, container: &str, network: &str) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("leaveNetwork"))
    }

    /// What the container has used until now.
    async fn usage(&self, container: &str) -> Result<Usage, RuntimeError> {
        Err(RuntimeError::Unsupported("usage"))
    }

    async fn processes(&self, container: &str) -> Result<Vec<ProcessInfo>, RuntimeError> {
        Err(RuntimeError::Unsupported("processes"))
    }

    /// The live view: everything that runs in all containers. With the `next` of the last answer,
    /// also what has happened since then, so that nothing is missed. The machine only takes note
    /// of that while somebody calls this at least every ten seconds.
    async fn live(&self, after: Option<u64>) -> Result<LivePicture, RuntimeError> {
        Err(RuntimeError::Unsupported("live"))
    }

    // --- Files. These also work while the container is stopped
    //
    // Paths are absolute, and go through volumes, as in the container. Symlinks on the way are
    // followed, but not one at the end. A link never leads out of the container or the volume.

    /// What is at a path, or `None` if there is nothing.
    async fn stat(&self, place: &Place, path: &str) -> Result<Option<FileInfo>, RuntimeError> {
        Err(RuntimeError::Unsupported("stat"))
    }

    /// Everything that is directly in a folder.
    async fn list_files(
        &self,
        place: &Place,
        path: &str,
    ) -> Result<Vec<FolderEntry>, RuntimeError> {
        Err(RuntimeError::Unsupported("listFiles"))
    }

    /// Reads a file, or a folder with everything in it, as a tar archive. In the archive, `name`
    /// takes the place of the path: `/etc/ssl` as `ssl` has `ssl/` and `ssl/certs/`. With an empty
    /// name, a folder's contents are at the top.
    async fn read_files(
        &self,
        place: &Place,
        path: &str,
        name: &str,
    ) -> Result<Bytes, RuntimeError> {
        Err(RuntimeError::Unsupported("readFiles"))
    }

    /// Unpacks a tar archive in a folder that exists. The files get the owners from the archive.
    /// With `keep_kind`, it fails instead of putting a file in place of a folder, or the other way
    /// round. With `rollback`, every entry must be new and unmodified entries created by this call
    /// are removed if it fails or ends early.
    async fn write_files(
        &self,
        place: &Place,
        path: &str,
        archive: Bytes,
        keep_kind: bool,
        rollback: bool,
    ) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("writeFiles"))
    }

    /// Replaces the contents of a file, which keeps its owner and its permissions. Programs that
    /// have it open see the new contents. If there is no file, this creates one with the
    /// permissions 0644 that belongs to `owner`.
    async fn write_file(
        &self,
        place: &Place,
        path: &str,
        data: Bytes,
        owner: Owner,
    ) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("writeFile"))
    }

    /// For editors. Returns the name containing a mount instead of acting.
    /// The check and the action must use the same view.
    async fn edit_files(
        &self,
        place: &Place,
        path: &str,
        edit: FileEdit,
    ) -> Result<Option<String>, RuntimeError> {
        Err(RuntimeError::Unsupported("editFiles"))
    }

    /// Compares the files behind two paths, through every mount of both places.
    async fn compare_files(
        &self,
        place: &Place,
        path: &str,
        target: &Place,
        to: &str,
        moving: bool,
    ) -> Result<FileRelation, RuntimeError> {
        Err(RuntimeError::Unsupported("compareFiles"))
    }

    /// Moves a file or a folder, like `renameat2` in Linux.
    async fn move_file(
        &self,
        place: &Place,
        path: &str,
        to: &str,
        how: MoveFile,
    ) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("moveFile"))
    }

    /// Removes a file, or a folder with everything in it.
    async fn remove_files(&self, place: &Place, path: &str) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("removeFiles"))
    }

    /// In which folders (or entries, with `files`) something changes from now on, whoever does
    /// that. Goes on until somebody drops it. Each piece is a line of JSON, for example
    /// `{"paths":["/src"]}` or `{"entries":[{"kind":"added","path":"/src/a"}]}`. After `null`,
    /// everything can be different. The first line comes at once, empty.
    async fn follow_files(&self, place: &Place, files: bool) -> Result<Bytes, RuntimeError> {
        Err(RuntimeError::Unsupported("followFiles"))
    }

    /// What is different from the image, sorted by path.
    async fn changes(&self, container: &str) -> Result<Vec<FileChange>, RuntimeError> {
        Err(RuntimeError::Unsupported("changes"))
    }

    /// The writable layer in the format of image layers: a tar archive where `.wh.NAME` stands for
    /// a file that is gone, and `.wh..wh..opq` for a folder that hides the one below it. Without
    /// volumes, and without the files that the engine provides.
    async fn read_layer(&self, container: &str) -> Result<Bytes, RuntimeError> {
        Err(RuntimeError::Unsupported("readLayer"))
    }

    /// The size of the writable layer in bytes.
    async fn size(&self, container: &str) -> Result<u64, RuntimeError> {
        Err(RuntimeError::Unsupported("size"))
    }

    async fn volume_size(&self, volume: &str) -> Result<u64, RuntimeError> {
        Err(RuntimeError::Unsupported("volumeSize"))
    }

    /// Everything that takes room on the disk, as large as it is there: also with free places and
    /// indexes, which are in no other size. Nothing starts for it, and everything can be in use.
    async fn stored(&self) -> Result<Vec<Stored>, RuntimeError> {
        Err(RuntimeError::Unsupported("stored"))
    }

    /// Forgets what was translated for this browser, except what programs use now. It comes back
    /// when they run again.
    async fn forget_programs(&self) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("forgetPrograms"))
    }

    /// Sets a disk limit. None restores host capacity. A size below current use leaves the disk unchanged.
    async fn set_disk_size(&self, size: Option<f64>) -> Result<MachineSpace, RuntimeError> {
        Err(RuntimeError::Unsupported("setDiskSize"))
    }

    /// Writes what containers have open to new files, after the browser has deleted the old ones, and
    /// returns what is true then. If nothing was deleted, this does nothing.
    async fn save_again(&self) -> Result<MachineSpace, RuntimeError> {
        Err(RuntimeError::Unsupported("saveAgain"))
    }

    /// Fetches a file from the web, for `ADD https://…` in a Dockerfile. It follows redirects, and
    /// the same rules as the connections of containers. Without `with_data`, it only asks the server
    /// about the file.
    async fn download(&self, url: &str, with_data: bool) -> Result<WebFile, RuntimeError> {
        Err(RuntimeError::Unsupported("download"))
    }

    /// Phase 1 of checkpoint capture: pauses all guest threads, flushes dirty disk pages, captures
    /// machine memory and disk stamp, and keeps guests frozen until [`commit_checkpoint`](Self::commit_checkpoint)
    /// or [`abort_checkpoint`](Self::abort_checkpoint) is called. Returns `Ok(None)` if
    /// `unless_still` matched and capture was skipped.
    async fn begin_checkpoint(
        &self,
        options: &BeginCheckpoint,
    ) -> Result<Option<PreparedCheckpoint>, RuntimeError> {
        Err(RuntimeError::Unsupported("beginCheckpoint"))
    }

    /// Phase 2 of checkpoint capture: embeds the frozen engine bytes into the same atomic
    /// generation and commits durably. Keeps guests frozen if `freeze: true`; releases them if
    /// `freeze: false`. On error, the runtime must discard staging and release guests.
    async fn commit_checkpoint(
        &self,
        id: u64,
        engine: &[u8],
    ) -> Result<SavedCheckpoint, RuntimeError> {
        Err(RuntimeError::Unsupported("commitCheckpoint"))
    }

    /// Cancels a prepared checkpoint before commit, discarding staging and releasing guests.
    async fn abort_checkpoint(&self, id: u64) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("abortCheckpoint"))
    }

    /// Phase 1 of restore: validates the committed checkpoint, build identity, and disk coherence,
    /// loads machine memory, confirms disk reopen readiness, and **keeps all guests frozen** until
    /// [`finish_restore`](Self::finish_restore) or [`abort_restore`](Self::abort_restore) is called.
    async fn restore_checkpoint(
        &self,
        expected_generation: Option<u64>,
    ) -> Result<RestoredCheckpoint, RuntimeError> {
        Err(RuntimeError::Unsupported("restoreCheckpoint"))
    }

    /// Phase 2 of restore: releases whole-machine pause after the engine has validated engine bytes,
    /// rebound all live runs, and adopted the journal. Individually paused containers stay paused.
    async fn finish_restore(&self) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("finishRestore"))
    }

    /// Aborts a prepared restore before guests execute a single instruction, leaving the saved
    /// checkpoint and live files untouched so a later retry succeeds.
    async fn abort_restore(&self) -> Result<(), RuntimeError> {
        Err(RuntimeError::Unsupported("abortRestore"))
    }

    /// Reattaches a handle to a live program that survived checkpoint restoration.
    async fn program(&self, run: u32, pid: u32) -> Result<Self::Process, RuntimeError> {
        Err(RuntimeError::Unsupported("program"))
    }
}

/// A program that was started, either a container's main program or one from `exec`.
///
/// The engine waits for `output`, `input` and `exit` at the same time. It keeps the process until
/// the program has ended.
#[allow(async_fn_in_trait)]
pub trait Process {
    /// The number that clients see. Not 0, because that means "not running".
    fn pid(&self) -> u32;

    /// Stable run identifier used to reattach this program after checkpoint restoration.
    fn run(&self) -> u32 {
        0
    }

    /// Waits for the next piece of output. `None` means that there will be no more, because
    /// everybody who could write has closed it.
    ///
    /// While the engine does not ask, the program has to wait when it writes. This is what keeps a
    /// program from filling the memory when it prints faster than a client can read.
    async fn output(&self) -> Option<Output>;

    /// Passes data to the program's standard input, and returns when there is room for more. If the
    /// program does not read any more, the data is thrown away.
    async fn input(&self, data: Vec<u8>);

    /// Ends the standard input. After what is already there, the program reads "end of file".
    async fn end_input(&self);

    /// Sends a signal, with Linux's number on x86-64. Number 9 always ends the program. Nothing
    /// happens if the program has already ended.
    async fn signal(&self, signal: u8);

    /// Changes the size of the terminal. Nothing happens if the program has none.
    async fn resize(&self, size: TerminalSize);

    /// Waits until the program has ended. The engine can ask again after that.
    async fn exit(&self) -> Exit;
}

/// A connection with a program in a container. It is over when both directions have ended.
pub struct Connection {
    /// What the program sends.
    pub input: Bytes,
    /// What the program receives. Closing it is the end of the input for the program.
    pub output: mpsc::Sender<Vec<u8>>,
}

/// The programs that connect to a socket, one after the other.
pub type Connections = LocalBoxStream<'static, Connection>;

/// A program that has connected to the engine. What it can reach depends on its container, so it must
/// not be able to choose what is said here.
pub struct Client {
    /// The ID of the container.
    pub container: String,
    pub program: ProgramId,
    pub connection: Connection,
    pub to: To,
}

/// What a program has connected to.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum To {
    /// [`Mount::Api`].
    #[default]
    Api,
    /// [`Mount::SshAgent`].
    SshAgent,
    /// The runtime itself has connected, and not the program: Git needs a login for a server, or a
    /// program wants to reach a port of another container.
    SignIn,
}

/// Which program it is, and whose, with the numbers that its container knows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramId {
    pub pid: u32,
    pub uid: u32,
    pub gid: u32,
}

/// What the machine is, for `docker info` and for choosing images.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineInfo {
    /// Whose programs it can run, such as `linux/arm64`. The best one comes first.
    pub platforms: Vec<String>,
    /// How many CPUs containers can use.
    pub cpus: u32,
    /// In bytes, for all containers together.
    pub memory: u64,
    /// As `uname -r` prints it.
    pub kernel_version: String,
}

/// What a container uses. The first three are totals since it started, and the others are what it
/// is at this moment.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// CPU time of all its programs together, in nanoseconds.
    pub cpu_time: u64,
    pub disk: DiskUsage,
    pub networks: Vec<NetworkUsage>,
    /// In bytes.
    pub memory: u64,
    /// Programs and their threads.
    pub threads: u64,
}

/// In bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskUsage {
    pub read: u64,
    pub written: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkUsage {
    /// The network's ID.
    pub network: String,
    pub received: Traffic,
    pub sent: Traffic,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Traffic {
    pub bytes: u64,
    pub packets: u64,
}

/// A program in a container.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub parent: u32,
    /// What Linux calls `comm`: the first 15 letters of the program's name.
    pub name: String,
    pub uid: u32,
    /// One letter, as in `ps`: `R` runs, `S` waits, `T` is stopped, `Z` has ended.
    pub state: String,
    /// Milliseconds since 1970, with a fraction.
    pub started: f64,
    /// In nanoseconds.
    pub cpu_time: u64,
    /// In bytes.
    pub memory: u64,
    pub threads: u32,
    /// For example `pts/0`.
    pub terminal: Option<String>,
    pub args: Vec<String>,
    /// The ports that it waits on.
    pub listening: Vec<ListeningPort>,
}

/// What can have happened to a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Loss {
    /// There are zeros where its data is gone.
    Incomplete,
    /// Only its name was left.
    Missing,
    /// It can be as it was before its last change.
    Uncertain,
}

impl Loss {
    pub fn text(self) -> &'static str {
        match self {
            Loss::Incomplete => "incomplete",
            Loss::Missing => "missing",
            Loss::Uncertain => "uncertain",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LostFile {
    pub loss: Loss,
    pub path: String,
}

/// What could still be read of a damaged volume or container.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rescued {
    /// When something was changed for the last time, in milliseconds since 1970.
    pub until: f64,
    /// The newest change that was found anywhere.
    pub newest: f64,
    /// All files are as they were at that moment. If not, the other numbers say what is wrong.
    pub is_complete: bool,
    pub files: u64,
    /// How many of them have lost their names, and are in `lost+found` now.
    pub nameless: u64,
    /// How many of them have lost some of their data.
    pub incomplete: u64,
    /// Files of which only the name was left.
    pub missing: u64,
    /// How many files can have lost a change.
    pub uncertain: u64,
    /// Which files these are, up to 200 of each kind.
    pub names: Vec<LostFile>,
    /// When something is missing. The oldest one comes first.
    #[serde(default)]
    pub gaps: Vec<Gap>,
}

/// Changes that nobody can read any more, between two that are there.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Gap {
    /// In milliseconds since 1970, or 0 if nobody knows.
    pub from: f64,
    pub to: f64,
    /// At most this many new files were made then that have left no trace.
    pub files: u64,
}

/// Something that takes room on the disk.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stored {
    pub kind: StoredKind,
    /// What the engine calls it: a container's ID, the name of a volume, `sha256:...` for images and
    /// layers.
    pub id: String,
    /// In bytes.
    pub size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StoredKind {
    Container,
    Volume,
    /// Without its layers.
    Image,
    Layer,
    Moments,
    /// Programs that were translated for this machine.
    Programs,
    Other,
    /// Not a thing, but what the browser counts for everything together, measured at the same moment.
    All,
    /// The same without the free places in files, as `used` in [`MachineSpace`].
    Used,
}

/// Everything that runs at one moment.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LivePicture {
    /// Milliseconds since 1970. All times in here come from the same clock.
    pub time: f64,
    /// What the kernel and all programs need together, in bytes.
    pub memory: u64,
    #[serde(default)]
    pub space: Option<MachineSpace>,
    #[serde(default, rename = "waitsFor")]
    pub waits_for: Option<String>,
    /// None if there is no limit.
    #[serde(default)]
    pub programs: Option<MachinePrograms>,
    #[serde(default)]
    pub refusals: Vec<MachineRefusal>,
    pub containers: Vec<LiveContainer>,
    pub processes: Vec<LiveProcess>,
    pub connections: Vec<MachineConnection>,
    /// The oldest one comes first.
    pub events: Vec<MachineEvent>,
    /// How many events and ended connections are not in here, although they are new.
    pub missed: u64,
    /// For the next call.
    pub next: u64,
}

/// The numbers mean the same as in `Usage`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveContainer {
    pub id: String,
    pub cpu_time: u64,
    pub memory: u64,
    #[serde(default)]
    pub reserved: u64,
    #[serde(default)]
    pub waits_for: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LiveProcess {
    pub container: String,
    /// The name that the container has for the user, or the number.
    pub user: String,
    #[serde(flatten)]
    pub process: ProcessInfo,
}

/// Whose files these are: a container's, with its volumes in place, or those of a volume.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    Container(String),
    Volume(String),
}

/// Whether a copy or a move is safe, and whether a rename can do the job.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileRelation {
    Same,
    Overlap,
    Rename,
    Copy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MoveFile {
    Replace,
    Refuse,
    Exchange,
}

/// A move requires an absent target. An exchange checks both existing names.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileEdit {
    Check,
    Remove,
    MoveTo(String),
    ExchangeWith(String),
}

/// What is at a path.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileInfo {
    /// Linux's `st_mode`: the kind of the file and its permissions.
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    pub size: u64,
    /// Milliseconds since 1970.
    pub modified: i64,
    /// Inode number, when the runtime knows it.
    #[serde(default)]
    pub ino: Option<u64>,
    /// Where a symlink leads.
    pub target: Option<String>,
}

/// What a web server says about a file, and the file.
pub struct WebFile {
    /// Of HTTP.
    pub status: u16,
    /// Changes whenever the file does. Not every server has one.
    pub etag: Option<String>,
    /// Milliseconds since 1970.
    pub modified: Option<i64>,
    /// In bytes.
    pub size: u64,
    pub data: Bytes,
}

/// Something in a folder.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub name: String,
    #[serde(flatten)]
    pub info: FileInfo,
    /// For a symlink, `st_mode` of what is there. `None` if there is nothing.
    pub target_mode: Option<u32>,
}

/// Where a client of the engine waits for programs in a container.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ServerPlace {
    /// A Unix socket with this owner. A socket that is there already goes away.
    Path { path: String, mode: u32, uid: u32, gid: u32 },
    /// On 127.0.0.1. 0 means any that is free.
    Port { port: u16 },
}

/// A socket from [`Runtime::listen`].
pub struct Listening {
    /// `None` for a Unix socket.
    pub port: Option<u16>,
    /// Each program that connects is one item, until the container ends. Dropping this closes the
    /// socket, and connections go on.
    pub connections: Connections,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Owner {
    pub uid: u32,
    pub gid: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChange {
    pub kind: ChangeKind,
    pub path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Changed,
    Added,
    Deleted,
}

/// What the runtime has to know about a container.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerSpec {
    pub id: String,
    /// The ID of its image, as the image store reported it.
    pub image: String,
    pub program: Program,
    pub hostname: String,
    /// Often empty.
    pub domainname: String,
    /// Files that wci provides, such as `/etc/hosts`. They are mounted over the image's own, and
    /// must never end up in the writable layer.
    pub files: Vec<ProvidedFile>,
    /// Sorted, so that a mount inside another one comes later.
    pub mounts: Vec<Mount>,
    /// Empty if the container has no network.
    pub networks: Vec<NetworkConnection>,
    /// The ID of another container that runs, whose network this one has: the same addresses, the same
    /// `localhost` and the same ports. `networks` and `ports` are empty then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_of: Option<String>,
    pub ports: Vec<PublishedPort>,
    /// Somebody works in this container. Whatever its programs listen on is open on this PC.
    pub open_ports: bool,
    /// Where nobody listens, `localhost` in it has what other containers publish, as in a terminal on a PC.
    pub sees_ports: bool,
    /// Before a program in it reaches a port that another container publishes, the machine asks the
    /// engine, with `POST /cauldron/v1/access/port`. It is for containers of projects.
    pub asks_for_ports: bool,
    /// The ID of its project. The views of extensions in the window of a project have it in their
    /// address, as a hash, and reach the same ports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub limits: Limits,
    /// The size of `/dev/shm` in bytes.
    pub shm_size: u64,
    /// What to write to files in `/proc/sys` before the main program starts. `net.core.somaxconn`
    /// is `net/core/somaxconn`.
    pub sysctls: BTreeMap<String, String>,
    /// Whether signals reach the main program like any other, also without a handler, and somebody
    /// cleans up after processes that have lost their parent. Docker starts a small program for that.
    pub init: bool,
    /// Programs can only change what is mounted, not the files of the container itself.
    pub read_only: bool,
    /// For all programs in the container, instead of the usual ones.
    pub ulimits: Vec<Ulimit>,
    /// What its programs may do besides the rights of their user, with one bit for each of Linux's
    /// capabilities. If the user is not root, they only limit what a program can get.
    pub capabilities: u64,
    /// Nobody gets more rights by starting a program that belongs to another user.
    pub no_new_privileges: bool,
    /// The next process after the main program gets the number after this one.
    pub last_pid: u32,
}

/// One of the limits of `setrlimit`, by its name in `docker run --ulimit`. -1 means that there is
/// none.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ulimit {
    pub name: String,
    pub soft: i64,
    pub hard: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    /// The program and its arguments. Never empty. If the first one contains no slash, the runtime
    /// looks for it in the directories of `PATH`.
    pub args: Vec<String>,
    /// The complete environment, as `NAME=value`. Only `HOME` is missing if nobody has set it,
    /// because it comes from the container's `/etc/passwd`.
    pub env: Vec<String>,
    /// The runtime creates it if it is missing.
    pub working_dir: String,
    /// `user`, `user:group` or numbers, as in Docker. Empty means root. Names come from the
    /// container's `/etc/passwd` and `/etc/group`.
    pub user: String,
    /// The user is in these groups as well. Also names or numbers.
    pub groups: Vec<String>,
    /// With a terminal, all output is [`Stream::Stdout`].
    pub terminal: Option<TerminalSize>,
    /// Whether standard input is open. If not, the program reads "end of file" right away.
    pub input: bool,
    /// Git servers such as `github.com` where Cauldron signs in for this program. The runtime sends
    /// its requests to them on over HTTPS, and asks for a login with [`To::SignIn`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub git_hosts: Vec<String>,
}

/// Zero means that the size is not known yet.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalSize {
    pub width: u16,
    pub height: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProvidedFile {
    pub path: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "type")]
pub enum Mount {
    Volume {
        name: String,
        target: String,
        read_only: bool,
        /// Mount only this folder of the volume. If it does not exist, `start` fails.
        subpath: Option<String>,
        /// Whether `create` fills the volume with the image's files. See [`Runtime::create`].
        copy: bool,
        /// `subpath` is one file, and it does not have to exist. The mount stands for this name in
        /// its folder: whoever creates or replaces the file, inside or outside, does it for all.
        #[serde(default)]
        file: bool,
        /// Everything in this mount belongs to whoever looks, and new files are stored as root, as with Docker Desktop.
        #[serde(default)]
        fake_owner: bool,
    },
    /// The files of an image. All containers share them, and nobody can change them.
    Image {
        /// Its ID.
        image: String,
        target: String,
        /// Mount only this folder or file of the image.
        subpath: Option<String>,
    },
    /// Files in memory. They are gone when the container stops.
    Tmpfs {
        target: String,
        read_only: bool,
        /// In bytes.
        size: Option<u64>,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
    },
    /// A socket where the engine answers, as Docker does at `/var/run/docker.sock`. See
    /// [`Runtime::next_client`].
    Api {
        target: String,
        /// Every user of the container can use it, and not only `root` and its group.
        #[serde(default)]
        open: bool,
    },
    /// The same for the agent of SSH, at `SSH_AUTH_SOCK`.
    SshAgent { target: String },
}

impl Mount {
    pub fn is_read_only(&self) -> bool {
        match self {
            Mount::Volume { read_only, .. } | Mount::Tmpfs { read_only, .. } => *read_only,
            Mount::Image { .. } => true,
            Mount::Api { .. } | Mount::SshAgent { .. } => false,
        }
    }

    pub fn target(&self) -> &str {
        match self {
            Mount::Volume { target, .. }
            | Mount::Image { target, .. }
            | Mount::Tmpfs { target, .. }
            | Mount::Api { target, .. }
            | Mount::SshAgent { target } => target,
        }
    }
}

/// The container's place in one virtual network.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConnection {
    /// The network's ID.
    pub network: String,
    /// Containers are also found as `db.app_default`, with this after their own name.
    pub network_name: String,
    pub address: Ipv4Addr,
    pub prefix_length: u8,
    /// `None` if the network has no way out.
    pub gateway: Option<Ipv4Addr>,
    /// For example `02:42:ac:12:00:02`.
    pub mac: String,
    /// The names under which other containers in this network find it. Empty in the default
    /// network, which has no name lookups, as in Docker.
    pub names: Vec<String>,
    /// What only this container calls others, each with one of their names in this network.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedPort {
    pub protocol: Protocol,
    pub container_port: u16,
    /// Where it opens on the PC.
    pub host_address: IpAddr,
    pub host_port: u16,
    /// Somebody has chosen just this number. If the PC does not give it, the container runs anyway,
    /// and the port is only in previews. Otherwise `start` fails, and the engine tries another one.
    #[serde(default)]
    pub fixed: bool,
}

impl PublishedPort {
    /// Whether nobody else can have this port at this address on the PC.
    pub(crate) fn is_at(&self, protocol: Protocol, address: IpAddr, number: u16) -> bool {
        let is_same_address = self.host_address == address
            || self.host_address.is_unspecified()
            || address.is_unspecified();
        self.protocol == protocol && self.host_port == number && is_same_address
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    Tcp,
    Udp,
}

/// `None` means no limit.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// In bytes. A container that needs more is ended, and its [`Exit`] says so.
    pub memory: Option<u64>,
    /// Try to stay below this many bytes when the PC runs short of memory.
    pub memory_reservation: Option<u64>,
    /// Memory and swap space together. There is no swap space in the browser, so a kernel there can
    /// ignore it.
    pub memory_swap: Option<u64>,
    /// How many CPUs it can use, in billionths. 500,000,000 is half a CPU.
    pub nano_cpus: Option<u64>,
    /// Its share when containers compete for the CPU. Docker's default is 1024.
    pub cpu_shares: Option<u64>,
    /// Processes and threads together. A program that wants more gets the error `EAGAIN`.
    pub threads: Option<u64>,
    /// The numbers of the CPUs that it can use. None of them means all.
    pub processors: BTreeSet<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    pub stream: Stream,
    pub data: Vec<u8>,
    /// How many bytes the program has written before this chunk across stdout and stderr combined.
    pub at: u64,
}

/// Options passed to [`Runtime::begin_checkpoint`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginCheckpoint {
    /// True for manual Suspend: keep guest threads and disk writers held through durable commit.
    pub freeze: bool,
    /// Skip periodic capture if container CPU time has not advanced beyond this value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unless_still: Option<u64>,
    /// Engine checkpoint format version bound into `BuildIdentity`.
    pub engine_format_version: u32,
}

/// Handle returned by [`Runtime::begin_checkpoint`] while guest threads are frozen.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedCheckpoint {
    pub id: u64,
    pub generation: u64,
    pub cpu_time: u64,
    /// The kernel can forget idle containers that it can open again from disk.
    pub containers: Vec<String>,
    /// All program handles in the frozen machine, including terminal sessions.
    pub runs: Vec<RestoredRun>,
}

/// Metadata returned when a durable checkpoint generation commits.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedCheckpoint {
    pub generation: u64,
    pub saved_at: u64,
    pub size: u64,
    pub pause: f64,
    pub cpu_time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_error: Option<String>,
}

/// A program at the machine's checkpoint boundary, before save or after restore.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredRun {
    pub run: u32,
    pub container: String,
    pub pid: u32,
}

/// Result returned when [`Runtime::restore_checkpoint`] rehydrates a checkpoint.
#[derive(Clone, Debug, PartialEq)]
pub struct RestoredCheckpoint {
    pub generation: u64,
    pub saved_at: u64,
    pub pause: f64,
    pub containers: Vec<String>,
    pub runs: Vec<RestoredRun>,
    /// Any lost program makes the checkpoint unusable for Resume.
    pub lost: Vec<u32>,
    /// Opaque serialized engine state saved in the same generation.
    pub engine: Option<Vec<u8>>,
}

/// Typed refusal returned by [`Runtime::restore_checkpoint`] without mutating live files.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum CheckpointRefusal {
    None,
    #[serde(rename = "disk-newer")]
    DiskNewer {
        generation: u64,
        saved_at: u64,
        reason: String,
    },
    Incompatible {
        generation: u64,
        reason: String,
    },
    Damaged {
        reason: String,
    },
}

impl CheckpointRefusal {
    pub fn message(&self) -> String {
        match self {
            Self::None => "No saved checkpoint is available".into(),
            Self::DiskNewer { reason, .. }
            | Self::Incompatible { reason, .. }
            | Self::Damaged { reason } => reason.clone(),
        }
    }
}

/// How a program ended.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Exit {
    /// What the program returned, or 128 plus the number of the signal that ended it.
    pub code: i32,
    /// It needed more memory than its limit allows.
    pub out_of_memory: bool,
    /// True only when killed by the container's own memory limit, not the whole tab running out of memory.
    #[serde(default)]
    pub memory_limit: bool,
    /// The machine ended before this program did, so the exit code is not from the program.
    #[serde(default)]
    pub is_lost: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RuntimeError {
    /// The container has no such program.
    ProgramNotFound(String),
    /// The program is there but cannot run, for example because it is not executable.
    CannotRun(String),
    /// There is nothing at this path.
    NotFound(String),
    /// A file is where a folder should be, or the other way round.
    NotDirectory(String),
    /// These files cannot be changed.
    ReadOnly(String),
    /// A program on the PC already has this one of the published ports.
    PortInUse {
        port: u16,
        message: String,
    },
    /// No program waits on this port of the container.
    Refused(String),
    /// Somebody already listens at this place in the container, or something is already at a path
    /// that must not be replaced.
    Taken(String),
    /// Checkpoint restoration was refused without mutating live files.
    Checkpoint(CheckpointRefusal),
    /// The runtime does not have this method yet.
    Unsupported(&'static str),
    Failed(String),
}

impl RuntimeError {
    pub fn message(&self) -> String {
        match self {
            Self::ProgramNotFound(text)
            | Self::CannotRun(text)
            | Self::NotFound(text)
            | Self::NotDirectory(text)
            | Self::ReadOnly(text)
            | Self::Refused(text)
            | Self::Taken(text)
            | Self::PortInUse { message: text, .. }
            | Self::Failed(text) => text.clone(),
            Self::Checkpoint(refusal) => refusal.message(),
            Self::Unsupported(method) => {
                format!("wci cannot do this yet, because its machine has no \"{method}\"")
            }
        }
    }
}
