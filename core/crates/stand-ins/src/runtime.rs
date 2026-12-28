use crate::files::{Files, Shelf};
use crate::images::PLATFORM;
use crate::pipe::Pipe;
use crate::programs::{self, Io, Sink};
use futures::channel::mpsc;
use futures::future::{Either, LocalBoxFuture, select};
use futures::stream::{self, StreamExt};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::pin::pin;
use std::rc::{Rc, Weak};
use std::time::Duration;
use wci_api::machine::{MachineConnection, MachineLimits, MachineSpace};
use wci_core::Watch;
use wci_core::host::{
    BeginCheckpoint, Bytes, CheckpointRefusal, Client, Clock, Connection, ContainerSpec, DiskUsage,
    Exit, FileChange, FileEdit, FileInfo, FileRelation, FolderEntry, Gap, Limits, Listening,
    LiveContainer, LivePicture, LiveProcess, Loss, LostFile, MachineInfo, MachinePrograms, Mount,
    MoveFile, NetworkConnection, NetworkUsage, Output, Owner, Place, PreparedCheckpoint, Process,
    ProcessInfo, Program, Rescued, RestoredCheckpoint, RestoredRun, Runtime, RuntimeError,
    SavedCheckpoint, ServerPlace, Stored, StoredKind, Stream, TerminalSize, Traffic, Usage,
    WebFile,
};

type Spawn = Rc<dyn Fn(LocalBoxFuture<'static, ()>)>;

const INTERRUPT: u8 = 2;
const KILL: u8 = 9;

/// Runs containers without a kernel. See the [crate's](crate) description.
///
/// Files only exist in memory. Links do not lead into volumes.
pub struct StandInRuntime<C: Clock> {
    clock: C,
    shelf: Shelf,
    spawn: Spawn,
    /// Whether it only has the methods that a machine must have.
    is_minimal: Cell<bool>,
    /// Whether the browser gives this tab nothing more.
    has_lost_room: Cell<bool>,
    /// Programs that have connected to the engine's socket.
    clients: RefCell<VecDeque<Client>>,
    client_came: Watch,
    /// Where the engine listens, by container and path.
    sockets: RefCell<BTreeMap<(String, String), mpsc::UnboundedSender<Connection>>>,
    /// For the live view.
    connections: RefCell<Vec<MachineConnection>>,
    containers: RefCell<BTreeMap<String, Rc<Container<C>>>>,
    /// Those that somebody has asked for.
    volumes: RefCell<BTreeMap<String, Rc<RefCell<Files>>>>,
    followers: RefCell<Vec<Follower>>,
    next_pid: Cell<u32>,
    next_run: Cell<u32>,
    specs: RefCell<BTreeMap<String, ContainerSpec>>,
    /// The ports that programs on the PC have.
    taken_ports: RefCell<BTreeSet<u16>>,
    removal: Cell<Duration>,
    listing: Cell<Duration>,
    calls: RefCell<Vec<String>>,
    failures: RefCell<BTreeMap<usize, RuntimeError>>,
    platforms: RefCell<Vec<String>>,
    /// What it says about the disk, if it can.
    stored: RefCell<Option<Vec<Stored>>>,
    space: RefCell<Option<MachineSpace>>,
    default_limits: Cell<Option<MachineLimits>>,
    limits: Cell<Option<MachineLimits>>,
    /// What web servers have, by its address: the etag and the contents.
    web: RefCell<BTreeMap<String, (Option<String>, String)>>,
    /// Durable checkpoint state carried across simulated browser restarts.
    checkpoints: Rc<RefCell<CheckpointStore<C>>>,
}

pub(crate) struct CheckpointStore<C> {
    generation: u64,
    next_prepared: u64,
    cpu_time: u64,
    guests_frozen: bool,
    pending: Option<PendingSnapshot<C>>,
    saved: Option<SavedSnapshot<C>>,
    restore_refusal: Option<CheckpointRefusal>,
    begin_failure: Option<RuntimeError>,
    commit_failure: Option<RuntimeError>,
    fail_program_run: Option<u32>,
    lost_runs: Vec<u32>,
    abort_checkpoint_count: u32,
    abort_restore_count: u32,
    finish_restore_count: u32,
    /// Optional overlapping output replayed at `at` on reattach to test deduplication.
    reattach_replay: BTreeMap<u32, Vec<Output>>,
}

impl<C> Default for CheckpointStore<C> {
    fn default() -> Self {
        CheckpointStore {
            generation: 0,
            next_prepared: 1,
            cpu_time: 1000,
            guests_frozen: false,
            pending: None,
            saved: None,
            restore_refusal: None,
            begin_failure: None,
            commit_failure: None,
            fail_program_run: None,
            lost_runs: Vec::new(),
            abort_checkpoint_count: 0,
            abort_restore_count: 0,
            finish_restore_count: 0,
            reattach_replay: BTreeMap::new(),
        }
    }
}

struct PendingSnapshot<C> {
    id: u64,
    generation: u64,
    saved_at: u64,
    cpu_time: u64,
    containers: BTreeMap<String, Rc<Container<C>>>,
    runs: BTreeMap<u32, (String, Rc<Running<C>>)>,
    freeze: bool,
}

struct SavedSnapshot<C> {
    generation: u64,
    saved_at: u64,
    engine: Option<Vec<u8>>,
    containers: BTreeMap<String, Rc<Container<C>>>,
    runs: BTreeMap<u32, (String, Rc<Running<C>>)>,
    freeze: bool,
}

fn program_identities<C>(runs: &BTreeMap<u32, (String, Rc<Running<C>>)>) -> Vec<RestoredRun> {
    runs.iter()
        .map(|(&run, (container, program))| RestoredRun {
            run,
            container: container.clone(),
            pid: program.pid,
        })
        .collect()
}

pub(crate) struct Container<C> {
    pub hostname: String,
    /// Without what is mounted.
    files: Rc<RefCell<Files>>,
    mounts: RefCell<Vec<Mounted>>,
    /// The files that it had in the beginning.
    image: Rc<RefCell<Files>>,
    programs: RefCell<Vec<Weak<Running<C>>>>,
    is_paused: Cell<bool>,
    changed: Watch,
}

/// Somebody who wants to know what changes in these files.
struct Follower {
    files: Rc<RefCell<Files>>,
    lines: mpsc::UnboundedSender<Vec<u8>>,
}

/// Files of a volume or in memory, which a container has at another path.
struct Mounted {
    target: String,
    files: Rc<RefCell<Files>>,
    /// What is mounted of the files: a path that starts with a slash, or nothing for all of them.
    path: String,
}

/// A program while it runs.
pub(crate) struct Running<C> {
    pub clock: C,
    pub program: Program,
    pub container: Rc<Container<C>>,
    pub size: Cell<TerminalSize>,
    pid: u32,
    run: u32,
    /// Total output bytes emitted so far (for `Output.at`).
    written: Cell<u64>,
    /// Nanoseconds since 1970.
    started: u64,
    /// Whether the container ends together with this program.
    is_main: bool,
    /// Process 1 ignores signals that it has no handler for.
    is_first: bool,
    has_memory_limit: bool,
    input: Rc<Pipe<Vec<u8>>>,
    output: Rc<Pipe<Output>>,
    /// What the user has typed since the last line. Only with a terminal.
    line: RefCell<Vec<u8>>,
    handlers: RefCell<BTreeMap<u8, String>>,
    /// Handlers for signals that have arrived.
    waiting_handlers: RefCell<VecDeque<String>>,
    interrupts: Cell<u32>,
    ended_by: Cell<Option<u8>>,
    is_lost: Cell<bool>,
    out_of_memory: Cell<bool>,
    exit: Cell<Option<Exit>>,
    changed: Watch,
}

pub struct StandInProcess<C>(Rc<Running<C>>);

impl<C: Clock + Clone + 'static> StandInRuntime<C> {
    /// The files of images come from the `shelf`.
    pub fn new(
        clock: C,
        shelf: Shelf,
        spawn: impl Fn(LocalBoxFuture<'static, ()>) + 'static,
    ) -> Self {
        StandInRuntime {
            clock,
            shelf,
            spawn: Rc::new(spawn),
            is_minimal: Cell::default(),
            has_lost_room: Cell::default(),
            platforms: RefCell::new(vec![PLATFORM.into()]),
            stored: RefCell::default(),
            space: RefCell::default(),
            default_limits: Cell::default(),
            limits: Cell::default(),
            clients: RefCell::default(),
            client_came: Watch::default(),
            sockets: RefCell::default(),
            connections: RefCell::default(),
            containers: RefCell::default(),
            volumes: RefCell::default(),
            followers: RefCell::default(),
            next_pid: Cell::new(100),
            next_run: Cell::new(1),
            specs: RefCell::default(),
            taken_ports: RefCell::default(),
            removal: Cell::default(),
            listing: Cell::default(),
            calls: RefCell::default(),
            failures: RefCell::default(),
            web: RefCell::default(),
            checkpoints: Rc::default(),
        }
    }

    // --- For tests

    /// What the live view shows from now on. Nothing in here really connects to anything.
    pub fn show_connections(&self, connections: Vec<MachineConnection>) {
        *self.connections.borrow_mut() = connections;
    }

    /// What the engine asked for when it last created or started a container.
    pub fn spec(&self, container: &str) -> Option<ContainerSpec> {
        self.specs.borrow().get(container).cloned()
    }

    /// Ends every running program as if the machine disappeared before the engine did, matching
    /// `core/crates/web/src/runtime.rs` when `process.exit()` fails during browser shutdown.
    pub fn lose_machine(&self) {
        for container in self.containers.borrow().values() {
            for program in container.programs.borrow().iter().filter_map(Weak::upgrade) {
                program.is_lost.set(true);
                program.ended_by.set(Some(KILL));
                program.changed.notify();
            }
        }
    }

    /// The names of all calls until now, with the container or the volume.
    pub fn calls(&self) -> Vec<String> {
        self.calls.borrow().clone()
    }

    /// Makes the next call fail.
    pub fn fail_next(&self, error: RuntimeError) {
        self.fail_after(0, error);
    }

    /// Lets `calls` recorded calls through before failing the next one.
    pub fn fail_after(&self, calls: usize, error: RuntimeError) {
        self.failures.borrow_mut().insert(self.calls.borrow().len() + calls, error);
    }

    /// Makes the next `begin_checkpoint` fail with `error` without overwriting any prior checkpoint.
    pub fn fail_next_checkpoint(&self, error: RuntimeError) {
        self.checkpoints.borrow_mut().begin_failure = Some(error);
    }

    /// Makes the next `commit_checkpoint` fail with `error` (testing abort + prior-gen preservation).
    pub fn fail_next_commit(&self, error: RuntimeError) {
        self.checkpoints.borrow_mut().commit_failure = Some(error);
    }

    /// Makes `program(run, pid)` fail once for a specific non-lost run ID.
    pub fn fail_program_reattach(&self, run: u32) {
        self.checkpoints.borrow_mut().fail_program_run = Some(run);
    }

    /// Whether guest threads are currently held frozen by checkpoint/restore.
    pub fn are_guests_frozen(&self) -> bool {
        self.checkpoints.borrow().guests_frozen
    }

    pub fn abort_checkpoint_count(&self) -> u32 {
        self.checkpoints.borrow().abort_checkpoint_count
    }

    pub fn abort_restore_count(&self) -> u32 {
        self.checkpoints.borrow().abort_restore_count
    }

    pub fn finish_restore_count(&self) -> u32 {
        self.checkpoints.borrow().finish_restore_count
    }

    /// Configures `restore_checkpoint` to refuse with `refusal` without mutating live files.
    pub fn refuse_next_restore(&self, refusal: CheckpointRefusal) {
        self.checkpoints.borrow_mut().restore_refusal = Some(refusal);
    }

    /// Simulates a machine missing programs at capture or restore.
    pub fn set_lost_runs(&self, runs: Vec<u32>) {
        self.checkpoints.borrow_mut().lost_runs = runs;
    }

    /// Replaces the saved engine bytes in the stored checkpoint (for damaged/incompatible tests).
    pub fn replace_checkpoint_engine(&self, engine: Option<Vec<u8>>) {
        if let Some(saved) = self.checkpoints.borrow_mut().saved.as_mut() {
            saved.engine = engine;
        }
    }

    /// Replays buffered output chunks on `program(run, pid)` reattachment to verify deduplication.
    pub fn replay_on_reattach(&self, run: u32, outputs: Vec<Output>) {
        self.checkpoints.borrow_mut().reattach_replay.insert(run, outputs);
    }

    /// Advances simulated CPU time so the next periodic checkpoint is not skipped by `unless_still`.
    pub fn advance_cpu_time(&self, delta: u64) {
        self.checkpoints.borrow_mut().cpu_time += delta;
    }

    /// Whether a container is currently paused in the runtime.
    pub fn is_paused(&self, container: &str) -> bool {
        self.containers.borrow().get(container).is_some_and(|c| c.is_paused.get())
    }

    /// Returns whether the last committed checkpoint froze the machine.
    pub fn last_checkpoint_froze(&self) -> Option<bool> {
        self.checkpoints.borrow().saved.as_ref().map(|s| s.freeze)
    }

    /// Delivers synthetic output to a restored run (for testing continued execution after resume).
    pub fn push_run_output(&self, run: u32, stream: Stream, data: &[u8]) {
        if let Some((_, running)) =
            self.checkpoints.borrow().saved.as_ref().and_then(|s| s.runs.get(&run))
        {
            let at = running.written.get();
            running.written.set(at + data.len() as u64);
            let output = Output { stream, data: data.to_vec(), at };
            running.output.push(output, data.len());
        }
    }

    /// From now on, a program on the PC has this port.
    pub fn take_port(&self, port: u16) {
        self.taken_ports.borrow_mut().insert(port);
    }

    /// How long it takes from now on to remove a container.
    pub fn remove_slowly(&self, time: Duration) {
        self.removal.set(time);
    }

    /// How long it takes from now on to list files.
    pub fn list_slowly(&self, time: Duration) {
        self.listing.set(time);
    }

    /// Creates an empty file in a container, no matter whether it runs.
    pub fn touch(&self, container: &str, path: &str) {
        let containers = self.containers.borrow();
        containers[container].files.borrow_mut().touch(path, self.clock.now().0 as i64);
    }

    /// Puts a file on a web server, or replaces it.
    pub fn publish(&self, url: &str, etag: Option<&str>, text: &str) {
        self.web.borrow_mut().insert(url.into(), (etag.map(str::to_owned), text.into()));
    }

    /// Takes away all methods that a machine can have, but does not need.
    pub fn be_minimal(&self) {
        self.is_minimal.set(true);
    }

    /// As if the browser gave no more memory, long before it should be full.
    pub fn lose_room(&self) {
        self.has_lost_room.set(true);
    }

    /// As if a program had connected to the engine's socket in its container.
    pub fn connect(&self, client: Client) {
        self.clients.borrow_mut().push_back(client);
        self.client_came.notify();
    }

    /// As if a program had connected to a socket from [`Runtime::listen`], at a path or a port. Returns the program's side,
    /// or nothing if nobody listens there.
    pub fn connect_to_socket(&self, container: &str, path: &str) -> Option<Connection> {
        let sockets = self.sockets.borrow();
        let socket = sockets.get(&(container.into(), path.into()))?;
        let (to_engine, from_program) = mpsc::channel(0);
        let (to_program, from_engine) = mpsc::channel(0);
        let connection =
            Connection { input: from_program.map(Ok).boxed_local(), output: to_program };
        socket.unbounded_send(connection).ok()?;
        Some(Connection { input: from_engine.map(Ok).boxed_local(), output: to_engine })
    }

    /// A machine with adjustable CPU and memory limits. Set before opening the engine.
    pub fn set_default_limits(&self, defaults: MachineLimits) {
        self.default_limits.set(Some(defaults));
    }

    pub fn set_space(&self, space: MachineSpace) {
        *self.space.borrow_mut() = Some(space);
    }

    /// Those that it runs, the best one first. It has to be said before the engine starts.
    pub fn set_platforms(&self, platforms: &[&str]) {
        *self.platforms.borrow_mut() = platforms.iter().map(|it| (*it).into()).collect();
    }

    pub fn set_stored(&self, stored: Vec<Stored>) {
        *self.stored.borrow_mut() = Some(stored);
    }

    fn has(&self, method: &'static str) -> Result<(), RuntimeError> {
        if self.is_minimal.get() { Err(RuntimeError::Unsupported(method)) } else { Ok(()) }
    }

    fn find(&self, container: &str) -> Result<Rc<Container<C>>, RuntimeError> {
        let found = self.containers.borrow().get(container).cloned();
        found.ok_or_else(|| RuntimeError::Failed("There is no such container".into()))
    }

    /// The files at a path, and the path in them.
    fn files_at(
        &self,
        place: &Place,
        path: &str,
    ) -> Result<(Rc<RefCell<Files>>, String), RuntimeError> {
        match place {
            Place::Container(container) => Ok(self.find(container)?.files_at(path)),
            Place::Volume(volume) => Ok((self.volume(volume), path.into())),
        }
    }

    /// Tells whoever follows these files that something in the folder of this path is different.
    fn note(&self, files: &Rc<RefCell<Files>>, path: &str) {
        let folder = path.trim_end_matches('/').rsplit_once('/').map_or("/", |(folder, _)| folder);
        let folder = if folder.is_empty() { "/" } else { folder };
        let line = format!("{}\n", serde_json::json!({ "paths": [folder] }));
        self.followers.borrow_mut().retain(|follower| {
            !Rc::ptr_eq(&follower.files, files)
                || follower.lines.unbounded_send(line.clone().into_bytes()).is_ok()
        });
    }

    /// Volumes are still there after a restart.
    pub(crate) fn keep_volumes_of(&self, before: &Self) {
        *self.volumes.borrow_mut() = before.volumes.borrow().clone();
        self.default_limits.set(before.default_limits.get());
        *self.checkpoints.borrow_mut() = std::mem::take(&mut *before.checkpoints.borrow_mut());
        self.next_pid.set(before.next_pid.get());
        self.next_run.set(before.next_run.get());
    }

    /// Nobody has to create it before.
    fn volume(&self, name: &str) -> Rc<RefCell<Files>> {
        let mut volumes = self.volumes.borrow_mut();
        let files = volumes.entry(name.into());
        files.or_insert_with(|| Rc::new(RefCell::new(Files::empty()))).clone()
    }

    /// Returns nothing for the engine's sockets.
    async fn mounted(&self, mount: &Mount) -> Result<Option<Mounted>, RuntimeError> {
        let (files, path) = match mount {
            Mount::Volume { name, subpath, .. } => {
                (self.volume(name), subpath.as_ref().map(|path| format!("/{path}")))
            }
            Mount::Image { image, subpath, .. } => {
                let files = self.shelf.files_of(image).await.map_err(RuntimeError::Failed)?;
                let path = subpath.as_ref().map(|path| format!("/{path}"));
                if let Some(path) = &path
                    && !files.has(path)
                {
                    return Err(RuntimeError::Failed(format!(
                        "cannot access path {path}: no such file or directory"
                    )));
                }
                (Rc::new(RefCell::new(files)), path)
            }
            Mount::Tmpfs { .. } => (Rc::new(RefCell::new(Files::empty())), None),
            Mount::Api { .. } | Mount::SshAgent { .. } => return Ok(None),
        };
        Ok(Some(Mounted { target: mount.target().into(), files, path: path.unwrap_or_default() }))
    }

    async fn mount_all(
        &self,
        container: &Container<C>,
        mounts: &[Mount],
    ) -> Result<(), RuntimeError> {
        let mut mounted = Vec::new();
        for mount in mounts {
            mounted.extend(self.mounted(mount).await?);
        }
        container.mount_all(mounted.into_iter());
        Ok(())
    }

    async fn new_container(&self, spec: &ContainerSpec) -> Result<Rc<Container<C>>, RuntimeError> {
        let mut image = self.shelf.files_of(&spec.image).await.map_err(RuntimeError::Failed)?;
        for mount in &spec.mounts {
            if let Mount::Volume { name, copy: true, .. } = mount {
                self.volume(name).borrow_mut().fill(&image, mount.target());
            }
            if !matches!(mount, Mount::Api { .. } | Mount::SshAgent { .. }) {
                image.make_folders(&format!("{}/", mount.target()), self.clock.now().0 as i64);
            }
        }
        Ok(Rc::new(Container {
            mounts: RefCell::default(),
            hostname: spec.hostname.clone(),
            files: Rc::new(RefCell::new(image.clone())),
            image: Rc::new(RefCell::new(image)),
            programs: RefCell::default(),
            is_paused: Cell::default(),
            changed: Watch::default(),
        }))
    }

    fn record(&self, call: &str, target: &str) -> Result<(), RuntimeError> {
        let mut calls = self.calls.borrow_mut();
        let failure = self.failures.borrow_mut().remove(&calls.len());
        calls.push(format!("{call} {target}"));
        failure.map_or(Ok(()), Err)
    }

    fn launch(
        &self,
        container: Rc<Container<C>>,
        program: Program,
        main: Option<&ContainerSpec>,
    ) -> Result<StandInProcess<C>, RuntimeError> {
        let name = program.args[0].clone();
        if !programs::exists(&name) {
            return Err(if name.starts_with('/') && container.files.borrow().has(&name) {
                RuntimeError::CannotRun(format!("exec: \"{name}\": permission denied"))
            } else {
                RuntimeError::ProgramNotFound(format!(
                    "exec: \"{name}\": executable file not found in $PATH"
                ))
            });
        }
        let pid = self.next_pid.replace(self.next_pid.get() + 1);
        let run = self.next_run.replace(self.next_run.get() + 1);
        let input = Pipe::new();
        if !program.input {
            input.end();
        }
        let running = Rc::new(Running {
            clock: self.clock.clone(),
            size: Cell::new(program.terminal.unwrap_or_default()),
            program,
            container: container.clone(),
            pid,
            run,
            written: Cell::new(0),
            started: self.clock.now().0,
            is_main: main.is_some(),
            // With `init`, the main program is not process 1.
            is_first: main.is_some_and(|spec| !spec.init),
            has_memory_limit: main.is_some_and(|spec| spec.limits.memory.is_some()),
            input,
            output: Pipe::new(),
            line: RefCell::default(),
            handlers: RefCell::default(),
            waiting_handlers: RefCell::default(),
            interrupts: Cell::default(),
            ended_by: Cell::default(),
            is_lost: Cell::default(),
            out_of_memory: Cell::default(),
            exit: Cell::default(),
            changed: Watch::default(),
        });
        container.programs.borrow_mut().push(Rc::downgrade(&running));
        (self.spawn)(Box::pin(live(running.clone())));
        Ok(StandInProcess(running))
    }
}

/// Runs a program until it ends or somebody ends it.
async fn live<C: Clock + 'static>(running: Rc<Running<C>>) {
    let io = Io {
        input: running.input.clone(),
        output: Sink::Out(Stream::Stdout),
        errors: Sink::Out(Stream::Stderr),
    };
    let program = programs::run(running.clone(), running.program.args.clone(), io);
    let program = pin!(running.container.unless_paused(program));
    let ended = pin!(running.changed.until(|| running.ended_by.get()));
    let code = match select(program, ended).await {
        Either::Left((code, _)) => code,
        Either::Right((signal, _)) => 128 + i32::from(signal),
    };
    let is_lost = running.is_lost.get();
    let code = if is_lost { 255 } else { code };
    let out_of_memory = running.out_of_memory.get();
    running.exit.set(Some(Exit { code, out_of_memory, memory_limit: out_of_memory, is_lost }));
    running.input.abandon();
    running.output.end();
    running.changed.notify();
    if running.is_main {
        for other in running.container.programs.take().iter().filter_map(Weak::upgrade) {
            other.signal(KILL);
        }
    }
}

impl<C> Container<C> {
    fn mount_all(&self, mounts: impl Iterator<Item = Mounted>) {
        *self.mounts.borrow_mut() = mounts.collect();
    }

    /// The files at a path, and the path in them.
    pub fn files_at(&self, path: &str) -> (Rc<RefCell<Files>>, String) {
        let mounts = self.mounts.borrow();
        let inside = mounts.iter().filter_map(|mounted| {
            let rest = path.strip_prefix(mounted.target.as_str())?;
            (rest.is_empty() || rest.starts_with('/')).then_some((mounted, rest))
        });
        match inside.max_by_key(|(mounted, _)| mounted.target.len()) {
            Some((mounted, rest)) => (mounted.files.clone(), format!("{}{rest}", mounted.path)),
            None => (self.files.clone(), path.into()),
        }
    }

    async fn unless_paused<T>(&self, program: impl Future<Output = T>) -> T {
        let mut program = pin!(program);
        loop {
            self.changed.until(|| (!self.is_paused.get()).then_some(())).await;
            let pause = pin!(self.changed.until(|| self.is_paused.get().then_some(())));
            if let Either::Left((result, _)) = select(program.as_mut(), pause).await {
                return result;
            }
        }
    }

    fn set_paused(&self, is_paused: bool) {
        self.is_paused.set(is_paused);
        self.changed.notify();
    }

    fn runs(&self) -> bool {
        let programs = self.programs.borrow();
        let mut programs = programs.iter().filter_map(Weak::upgrade);
        programs.any(|program| program.is_main && program.exit.get().is_none())
    }
}

impl<C: Clock + 'static> Running<C> {
    /// Returns false if nobody reads the output any more.
    pub async fn write(&self, stream: Stream, data: Vec<u8>) -> bool {
        let output = self.for_screen(stream, data);
        let bytes = output.data.len();
        self.output.write(output, bytes).await
    }

    /// A terminal has only one stream, and starts each line at the left.
    fn for_screen(&self, stream: Stream, data: Vec<u8>) -> Output {
        let (stream, data) = if self.program.terminal.is_none() {
            (stream, data)
        } else {
            let mut lines = Vec::with_capacity(data.len());
            for byte in data {
                if byte == b'\n' {
                    lines.push(b'\r');
                }
                lines.push(byte);
            }
            (Stream::Stdout, lines)
        };
        let at = self.written.get();
        self.written.set(at + data.len() as u64);
        Output { stream, data, at }
    }

    pub fn set_handler(&self, signal: &str, script: &str) {
        let names = [("HUP", 1), ("INT", 2), ("QUIT", 3), ("USR1", 10), ("USR2", 12), ("TERM", 15)];
        let name = signal.trim_start_matches("SIG");
        if let Some((_, number)) = names.iter().find(|(known, _)| *known == name) {
            self.handlers.borrow_mut().insert(*number, script.into());
        }
    }

    pub fn next_handler(&self) -> Option<String> {
        self.waiting_handlers.borrow_mut().pop_front()
    }

    /// Waits until the user types Ctrl-C.
    pub async fn interrupted(&self) {
        let before = self.interrupts.get();
        self.changed.until(|| (self.interrupts.get() > before).then_some(())).await;
    }

    /// Uses more memory than there is.
    pub fn run_out_of_memory(&self) {
        if self.has_memory_limit {
            self.out_of_memory.set(true);
            self.signal(KILL);
        }
    }

    fn signal(&self, signal: u8) {
        // These do nothing unless a program asks for them: CHLD, CONT, URG and WINCH.
        let is_harmless = [17, 18, 23, 28].contains(&signal);
        if signal == KILL {
            self.ended_by.set(Some(signal));
        } else if let Some(handler) = self.handlers.borrow().get(&signal) {
            self.waiting_handlers.borrow_mut().push_back(handler.clone());
        } else if !self.is_first && !is_harmless {
            self.ended_by.set(Some(signal));
        }
        self.changed.notify();
    }

    /// What a terminal does with the keys: it shows them, and passes on complete lines.
    fn type_in(&self, data: &[u8]) {
        let show = |text: &[u8]| {
            let at = self.written.get();
            self.written.set(at + text.len() as u64);
            let output = Output { stream: Stream::Stdout, data: text.to_vec(), at };
            self.output.push(output, text.len());
        };
        let mut line = self.line.borrow_mut();
        for &byte in data {
            match byte {
                b'\r' | b'\n' => {
                    show(b"\r\n");
                    line.push(b'\n');
                    let bytes = line.len();
                    self.input.push(std::mem::take(&mut *line), bytes);
                }
                0x03 => {
                    show(b"^C\r\n");
                    line.clear();
                    self.interrupts.set(self.interrupts.get() + 1);
                    let is_shell = self.program.args[0].ends_with("sh");
                    if !is_shell {
                        self.signal(INTERRUPT);
                    }
                    self.changed.notify();
                }
                0x04 if line.is_empty() => self.input.end(),
                0x04 => {
                    let bytes = line.len();
                    self.input.push(std::mem::take(&mut *line), bytes);
                }
                0x08 | 0x7f => {
                    if line.pop().is_some() {
                        show(b"\x08 \x08");
                    }
                }
                byte => {
                    line.push(byte);
                    show(&[byte]);
                }
            }
        }
    }
}

impl<C: Clock + Clone + 'static> Runtime for StandInRuntime<C> {
    type Process = StandInProcess<C>;

    async fn info(&self) -> Result<MachineInfo, RuntimeError> {
        let usual = self.default_limits.get().unwrap_or(MachineLimits { cpus: 4, memory: 8 << 30 });
        Ok(MachineInfo {
            platforms: self.platforms.borrow().clone(),
            cpus: usual.cpus,
            memory: usual.memory,
            kernel_version: String::new(),
        })
    }

    async fn machine_limits(&self) -> Result<MachineLimits, RuntimeError> {
        self.has("machineLimits")?;
        self.limits
            .get()
            .or(self.default_limits.get())
            .ok_or(RuntimeError::Unsupported("machineLimits"))
    }

    async fn set_machine_limits(
        &self,
        limits: Option<MachineLimits>,
    ) -> Result<bool, RuntimeError> {
        self.has("setMachineLimits")?;
        if self.default_limits.get().is_none() {
            return Err(RuntimeError::Unsupported("setMachineLimits"));
        }
        self.limits.set(limits);
        Ok(true)
    }

    async fn closed_ports(&self) -> BTreeMap<String, Vec<String>> {
        let taken = self.taken_ports.borrow();
        let specs = self.specs.borrow();
        let runs = |id: &str| self.find(id).is_ok_and(|container| container.runs());
        let closed = specs.values().filter(|spec| runs(&spec.id)).map(|spec| {
            let ports = spec.ports.iter().map(|port| port.host_port);
            let sentences = ports.filter(|port| taken.contains(port));
            (spec.id.clone(), sentences.map(|port| format!("Port {port} is taken.")).collect())
        });
        closed.filter(|(_, sentences): &(_, Vec<String>)| !sentences.is_empty()).collect()
    }

    async fn create(&self, spec: &ContainerSpec) -> Result<(), RuntimeError> {
        self.record("create", &spec.id)?;
        self.specs.borrow_mut().insert(spec.id.clone(), spec.clone());
        let container = self.new_container(spec).await?;
        self.mount_all(&container, &spec.mounts).await?;
        self.containers.borrow_mut().insert(spec.id.clone(), container);
        Ok(())
    }

    async fn start(&self, spec: &ContainerSpec) -> Result<StandInProcess<C>, RuntimeError> {
        self.record("start", &spec.id)?;
        let mut ports = spec.ports.iter().filter(|port| !port.fixed).map(|port| port.host_port);
        if let Some(port) = ports.find(|port| self.taken_ports.borrow().contains(port)) {
            return Err(RuntimeError::PortInUse { port, message: format!("port {port} is taken") });
        }
        if let Some(owner) = &spec.network_of
            && !self.find(owner).is_ok_and(|owner| owner.runs())
        {
            return Err(RuntimeError::Failed(format!("The container {owner} does not run")));
        }
        self.specs.borrow_mut().insert(spec.id.clone(), spec.clone());
        // After a restart of the whole program, not even the files are there any more.
        let container = match self.find(&spec.id) {
            Ok(container) => container,
            Err(_) => self.new_container(spec).await?,
        };
        container.is_paused.set(false);
        // What was in memory is gone, and there can be other mounts than at the last start.
        self.mount_all(&container, &spec.mounts).await?;
        for file in &spec.files {
            let contents = file.text.clone().into_bytes();
            container.files.borrow_mut().write(&file.path, contents.clone(), 0);
            // They do not count as changes of the container.
            container.image.borrow_mut().write(&file.path, contents, 0);
        }
        self.containers.borrow_mut().insert(spec.id.clone(), container.clone());
        self.launch(container, spec.program.clone(), Some(spec))
    }

    async fn exec(
        &self,
        container: &str,
        program: &Program,
    ) -> Result<StandInProcess<C>, RuntimeError> {
        self.record("exec", container)?;
        self.launch(self.find(container)?, program.clone(), None)
    }

    async fn remove(&self, container: &str) -> Result<(), RuntimeError> {
        self.record("remove", container)?;
        if !self.removal.get().is_zero() {
            self.clock.sleep(self.removal.get()).await;
        }
        self.containers.borrow_mut().remove(container);
        Ok(())
    }

    async fn remove_volume(&self, volume: &str) -> Result<(), RuntimeError> {
        self.record("remove volume", volume)?;
        self.volumes.borrow_mut().remove(volume);
        Ok(())
    }

    async fn seal_volume(&self, volume: &str, key: Option<&[u8]>) -> Result<(), RuntimeError> {
        self.has("sealVolume")?;
        let how = if key.is_some() { "seal volume" } else { "unseal volume" };
        self.record(how, volume)
    }

    async fn stored_volumes(&self) -> Result<Vec<String>, RuntimeError> {
        Ok(self.volumes.borrow().keys().cloned().collect())
    }

    async fn copy_files(&self, from: &Place, to: &Place) -> Result<(), RuntimeError> {
        self.has("copyFiles")?;
        let all = |place: &Place| match place {
            Place::Container(container) => Ok(self.find(container)?.files.clone()),
            Place::Volume(volume) => Ok(self.volume(volume)),
        };
        let files = all(from)?.borrow().clone();
        *all(to)?.borrow_mut() = files;
        Ok(())
    }

    async fn rescue_volume(&self, from: &str, to: &str) -> Result<Rescued, RuntimeError> {
        self.record("rescue volume", &format!("{from} {to}"))?;
        if from != to {
            self.copy_files(&Place::Volume(from.into()), &Place::Volume(to.into())).await?;
        }
        Ok(Rescued { until: 1e12, is_complete: true, files: 1, ..Rescued::default() })
    }

    async fn rescue_container(&self, container: &str) -> Result<Rescued, RuntimeError> {
        self.record("rescue container", container)?;
        let names = vec![LostFile { loss: Loss::Incomplete, path: "etc/hosts".into() }];
        Ok(Rescued {
            until: 1e12,
            newest: 1e12,
            files: 7,
            incomplete: 1,
            names,
            gaps: vec![Gap { from: 1e12, to: 1.00000001e12, files: 2 }],
            ..Rescued::default()
        })
    }

    async fn mount(&self, container: &str, mount: &Mount) -> Result<(), RuntimeError> {
        self.has("mount")?;
        self.record("mount", mount.target())?;
        let container = self.find(container)?;
        let target = mount.target();
        if container.mounts.borrow().iter().any(|mounted| mounted.target == target) {
            return Err(RuntimeError::Failed(format!("Duplicate mount point: {target}")));
        }
        let mounted = self.mounted(mount).await?;
        container.files.borrow_mut().make_folders(&format!("{target}/"), 0);
        container.mounts.borrow_mut().extend(mounted);
        Ok(())
    }

    async fn unmount(&self, container: &str, target: &str) -> Result<(), RuntimeError> {
        self.has("unmount")?;
        self.record("unmount", target)?;
        let container = self.find(container)?;
        let mut mounts = container.mounts.borrow_mut();
        let index = mounts.iter().position(|mounted| mounted.target == target);
        let missing = || RuntimeError::NotFound(format!("Nothing is mounted at {target}"));
        mounts.remove(index.ok_or_else(missing)?);
        Ok(())
    }

    async fn next_client(&self) -> Result<Client, RuntimeError> {
        self.has("nextClient")?;
        Ok(self.client_came.until(|| self.clients.borrow_mut().pop_front()).await)
    }

    /// As on old Unix machines, port 7 answers with everything that it gets. No program waits on
    /// the others.
    async fn connect(&self, container: &str, port: u16) -> Result<Connection, RuntimeError> {
        self.has("connect")?;
        self.find(container)?;
        if port != 7 {
            return Err(RuntimeError::Refused(format!("Port {port}: connection refused")));
        }
        let (output, input) = mpsc::channel(0);
        Ok(Connection { input: input.map(Ok).boxed_local(), output })
    }

    async fn listen(
        &self,
        container: &str,
        place: &ServerPlace,
    ) -> Result<Listening, RuntimeError> {
        self.has("listen")?;
        let (name, port) = match place {
            ServerPlace::Path { path, uid, gid, .. } => {
                self.record("listen", &format!("{path} {uid}:{gid}"))?;
                (path.clone(), None)
            }
            ServerPlace::Port { port } => {
                self.record("listen", &port.to_string())?;
                let port = if *port == 0 { 32768 } else { *port };
                (port.to_string(), Some(port))
            }
        };
        self.find(container)?;
        let (sender, connections) = mpsc::unbounded();
        let mut sockets = self.sockets.borrow_mut();
        let key = (container.to_owned(), name);
        if port.is_some() && sockets.get(&key).is_some_and(|socket| !socket.is_closed()) {
            return Err(RuntimeError::Taken(format!("Port {}: address in use", key.1)));
        }
        sockets.insert(key, sender);
        Ok(Listening { port, connections: connections.boxed_local() })
    }

    async fn pause(&self, container: &str) -> Result<(), RuntimeError> {
        self.has("pause")?;
        self.record("pause", container)?;
        self.find(container)?.set_paused(true);
        Ok(())
    }

    async fn unpause(&self, container: &str) -> Result<(), RuntimeError> {
        self.has("unpause")?;
        self.record("unpause", container)?;
        self.find(container)?.set_paused(false);
        Ok(())
    }

    async fn update(&self, container: &str, limits: &Limits) -> Result<(), RuntimeError> {
        self.has("update")?;
        self.record("update", container)?;
        if let Some(spec) = self.specs.borrow_mut().get_mut(container) {
            spec.limits = limits.clone();
        }
        Ok(())
    }

    async fn join_network(
        &self,
        container: &str,
        connection: &NetworkConnection,
    ) -> Result<(), RuntimeError> {
        self.has("joinNetwork")?;
        self.record("join", container)?;
        if let Some(spec) = self.specs.borrow_mut().get_mut(container) {
            spec.networks.retain(|other| other.network != connection.network);
            spec.networks.push(connection.clone());
        }
        Ok(())
    }

    async fn leave_network(&self, container: &str, network: &str) -> Result<(), RuntimeError> {
        self.has("leaveNetwork")?;
        self.record("leave", container)?;
        if let Some(spec) = self.specs.borrow_mut().get_mut(container) {
            spec.networks.retain(|other| other.network != network);
        }
        Ok(())
    }

    /// A tenth of one CPU all the time, and 1 MB for each program.
    async fn usage(&self, container: &str) -> Result<Usage, RuntimeError> {
        self.has("usage")?;
        let programs = self.processes(container).await?;
        let started = programs.iter().map(|program| program.started).fold(f64::MAX, f64::min);
        let networks = self.spec(container).map(|spec| spec.networks).unwrap_or_default();
        let traffic = |bytes| Traffic { bytes, packets: bytes / 100 };
        Ok(Usage {
            cpu_time: self.clock.now().0.saturating_sub((started * 1e6) as u64) / 10,
            disk: DiskUsage { read: 8192, written: 4096 },
            networks: (networks.into_iter())
                .map(|it| NetworkUsage {
                    network: it.network,
                    received: traffic(2000),
                    sent: traffic(1000),
                })
                .collect(),
            memory: (programs.len() as u64) << 20,
            threads: programs.len() as u64,
        })
    }

    async fn processes(&self, container: &str) -> Result<Vec<ProcessInfo>, RuntimeError> {
        self.has("processes")?;
        let container = self.find(container)?;
        let programs = container.programs.borrow();
        let running =
            programs.iter().filter_map(Weak::upgrade).filter(|it| it.exit.get().is_none());
        Ok(running
            .map(|program| ProcessInfo {
                pid: program.pid,
                parent: 0,
                name: name_of(&program.program.args),
                uid: 0,
                state: "S".into(),
                started: program.started as f64 / 1e6,
                cpu_time: 0,
                memory: 1 << 20,
                threads: 1,
                terminal: program.program.terminal.map(|_| "pts/0".into()),
                args: program.program.args.clone(),
                listening: Vec::new(),
            })
            .collect())
    }

    /// Connections that have ended are gone after the first client has seen them.
    async fn live(&self, after: Option<u64>) -> Result<LivePicture, RuntimeError> {
        self.has("live")?;
        let mut picture = LivePicture {
            time: self.clock.now().0 as f64 / 1e6,
            next: after.unwrap_or_default() + 1,
            space: self.space.borrow().clone(),
            programs: self
                .has_lost_room
                .get()
                .then_some(MachinePrograms { is_lost: true, ..Default::default() }),
            ..LivePicture::default()
        };
        let ids: Vec<String> = self.containers.borrow().keys().cloned().collect();
        for id in ids {
            let processes = self.processes(&id).await?;
            if processes.is_empty() {
                continue;
            }
            let Usage { cpu_time, memory, .. } = self.usage(&id).await?;
            picture.memory += memory;
            picture.containers.push(LiveContainer {
                id: id.clone(),
                cpu_time,
                memory,
                reserved: memory,
                waits_for: None,
            });
            picture.processes.extend(processes.into_iter().map(|process| LiveProcess {
                container: id.clone(),
                user: "root".into(),
                process,
            }));
        }
        let mut connections = self.connections.borrow_mut();
        picture.connections = connections.clone();
        picture.connections.retain(|it| after.is_some() || it.closed.is_none());
        connections.retain(|it| it.closed.is_none());
        Ok(picture)
    }

    async fn stat(&self, place: &Place, path: &str) -> Result<Option<FileInfo>, RuntimeError> {
        self.has("stat")?;
        let (files, path) = self.files_at(place, path)?;
        let files = files.borrow();
        if files.leads_through_file(&path) {
            return Err(RuntimeError::NotDirectory(format!("{path}: not a directory")));
        }
        Ok(files.stat(&path))
    }

    async fn list_files(
        &self,
        place: &Place,
        path: &str,
    ) -> Result<Vec<FolderEntry>, RuntimeError> {
        self.has("listFiles")?;
        if !self.listing.get().is_zero() {
            self.clock.sleep(self.listing.get()).await;
        }
        let (files, path) = self.files_at(place, path)?;
        files.borrow().list_infos(&path)
    }

    async fn read_files(
        &self,
        place: &Place,
        path: &str,
        name: &str,
    ) -> Result<Bytes, RuntimeError> {
        self.has("readFiles")?;
        let (files, inside) = self.files_at(place, path)?;
        let archive = files.borrow().archive(&inside, name);
        archive.map(in_pieces).ok_or_else(|| RuntimeError::NotFound(format!("{path} is missing")))
    }

    async fn write_files(
        &self,
        place: &Place,
        path: &str,
        archive: Bytes,
        keep_kind: bool,
        rollback: bool,
    ) -> Result<(), RuntimeError> {
        self.has("writeFiles")?;
        let (place, path) = self.files_at(place, path)?;
        // Nobody can look at the files while the rest of the archive arrives.
        let mut files = place.borrow().clone();
        let result = files.unpack(&path, archive, keep_kind, rollback).await;
        if !(rollback && result.is_err()) {
            place.replace(files);
            self.note(&place, &format!("{path}/."));
        }
        result
    }

    /// Only knows changes by the methods here, and not by programs.
    async fn follow_files(&self, place: &Place, _files: bool) -> Result<Bytes, RuntimeError> {
        self.has("followFiles")?;
        let (files, _) = self.files_at(place, "/")?;
        let (lines, rest) = mpsc::unbounded();
        lines.unbounded_send(b"{\"paths\":[]}\n".to_vec()).expect("somebody has the other end");
        self.followers.borrow_mut().push(Follower { files, lines });
        Ok(rest.map(Ok).boxed_local())
    }

    async fn write_file(
        &self,
        place: &Place,
        path: &str,
        mut data: Bytes,
        owner: Owner,
    ) -> Result<(), RuntimeError> {
        self.has("writeFile")?;
        let mut contents = Vec::new();
        while let Some(piece) = data.next().await {
            contents.extend(piece.map_err(RuntimeError::Failed)?);
        }
        let now = self.clock.now().0 as i64;
        let (files, path) = self.files_at(place, path)?;
        files.borrow_mut().replace(&path, contents, owner, now)?;
        self.note(&files, &path);
        Ok(())
    }

    async fn edit_files(
        &self,
        place: &Place,
        path: &str,
        edit: FileEdit,
    ) -> Result<Option<String>, RuntimeError> {
        self.has("editFiles")?;
        if let Place::Container(id) = place {
            let container = self.find(id)?;
            let mounts = container.mounts.borrow();
            let mounted = |name: &str| {
                mounts.iter().any(|mount| std::path::Path::new(&mount.target).starts_with(name))
            };
            if mounted(path) {
                return Ok(Some(path.into()));
            }
            if let FileEdit::ExchangeWith(to) = &edit
                && mounted(to)
            {
                return Ok(Some(to.clone()));
            }
        }
        match edit {
            FileEdit::Check => {}
            FileEdit::Remove => self.remove_files(place, path).await?,
            FileEdit::MoveTo(to) => self.move_file(place, path, &to, MoveFile::Refuse).await?,
            FileEdit::ExchangeWith(to) => {
                self.move_file(place, path, &to, MoveFile::Exchange).await?
            }
        }
        Ok(None)
    }

    async fn compare_files(
        &self,
        place: &Place,
        path: &str,
        target: &Place,
        to: &str,
        _moving: bool,
    ) -> Result<FileRelation, RuntimeError> {
        self.has("compareFiles")?;
        let (files, path) = self.files_at(place, path)?;
        let (other, to) = self.files_at(target, to)?;
        if !Rc::ptr_eq(&files, &other) {
            return Ok(FileRelation::Copy);
        }
        let files = files.borrow();
        let from = files.resolve(&path, false);
        let to = files.resolve(&to, false);
        let end = files.resolve(&from, true);
        Ok(if from == to || files.stat(&end).is_some() && end == files.resolve(&to, true) {
            FileRelation::Same
        } else if from.starts_with(&format!("{to}/")) || to.starts_with(&format!("{from}/")) {
            FileRelation::Overlap
        } else if place == target {
            FileRelation::Rename
        } else {
            FileRelation::Copy
        })
    }

    async fn move_file(
        &self,
        place: &Place,
        path: &str,
        to: &str,
        how: MoveFile,
    ) -> Result<(), RuntimeError> {
        self.has("moveFile")?;
        let ((files, path), (others, to)) =
            (self.files_at(place, path)?, self.files_at(place, to)?);
        if !Rc::ptr_eq(&files, &others) {
            return Err(RuntimeError::Failed("the files are not in the same place".into()));
        }
        files.borrow_mut().rename(&path, &to, how)?;
        self.note(&files, &path);
        self.note(&files, &to);
        Ok(())
    }

    async fn remove_files(&self, place: &Place, path: &str) -> Result<(), RuntimeError> {
        self.has("removeFiles")?;
        let (files, inside) = self.files_at(place, path)?;
        if files.borrow().stat(&inside).is_none() {
            return Err(RuntimeError::NotFound(format!("{path}: no such file")));
        }
        files.borrow_mut().remove(&inside);
        self.note(&files, &inside);
        Ok(())
    }

    async fn changes(&self, container: &str) -> Result<Vec<FileChange>, RuntimeError> {
        self.has("changes")?;
        let container = self.find(container)?;
        Ok(container.files.borrow().changes(&container.image.borrow()))
    }

    async fn read_layer(&self, container: &str) -> Result<Bytes, RuntimeError> {
        self.has("readLayer")?;
        let container = self.find(container)?;
        Ok(in_pieces(container.files.borrow().layer(&container.image.borrow())))
    }

    async fn size(&self, container: &str) -> Result<u64, RuntimeError> {
        self.has("size")?;
        // A restart of the whole program has deleted all files.
        let Ok(container) = self.find(container) else { return Ok(0) };
        Ok(container.files.borrow().size(&container.image.borrow()))
    }

    /// All volumes have the same size, because nobody can write to them.
    async fn volume_size(&self, _volume: &str) -> Result<u64, RuntimeError> {
        self.has("volumeSize")?;
        Ok(4096)
    }

    async fn forget_programs(&self) -> Result<(), RuntimeError> {
        let mut stored = self.stored.borrow_mut();
        let all = stored.as_mut().ok_or(RuntimeError::Unsupported("forgetPrograms"))?;
        all.retain(|it| it.kind != StoredKind::Programs);
        Ok(())
    }

    async fn set_disk_size(&self, size: Option<f64>) -> Result<MachineSpace, RuntimeError> {
        let mut space = self.space.borrow_mut();
        let space = space.as_mut().ok_or(RuntimeError::Unsupported("setDiskSize"))?;
        let configured = size.is_some();
        let size = size.or(space.most).unwrap_or(space.size);
        if size >= space.used {
            space.configured = Some(configured);
            space.size = size;
            space.free = size.min(space.most.unwrap_or(size)) - space.used;
            space.raised_from = None;
        }
        Ok(space.clone())
    }

    async fn stored(&self) -> Result<Vec<Stored>, RuntimeError> {
        self.stored.borrow().clone().ok_or(RuntimeError::Unsupported("stored"))
    }

    async fn download(&self, url: &str, with_data: bool) -> Result<WebFile, RuntimeError> {
        self.has("download")?;
        let method = if with_data { "GET" } else { "HEAD" };
        self.calls.borrow_mut().push(format!("{method} {url}"));
        let found = self.web.borrow().get(url).cloned();
        let status = if found.is_some() { 200 } else { 404 };
        let (etag, text) = found.unwrap_or_default();
        let data = if with_data { text.into_bytes() } else { Vec::new() };
        let modified = Some(1_445_412_480_000);
        Ok(WebFile { status, etag, modified, size: data.len() as u64, data: in_pieces(data) })
    }

    async fn begin_checkpoint(
        &self,
        options: &BeginCheckpoint,
    ) -> Result<Option<PreparedCheckpoint>, RuntimeError> {
        self.calls.borrow_mut().push(format!(
            "beginCheckpoint freeze={} unless_still={:?}",
            options.freeze, options.unless_still
        ));
        let mut store = self.checkpoints.borrow_mut();
        if let Some(error) = store.begin_failure.take() {
            return Err(error);
        }
        if let Some(still) = options.unless_still
            && !options.freeze
            && store.cpu_time <= still
        {
            return Ok(None);
        }
        store.guests_frozen = true;
        let id = store.next_prepared;
        store.next_prepared += 1;
        let generation = store.generation + 1;
        let saved_at = self.clock.now().0 / 1_000_000;
        let cpu_time = store.cpu_time;
        let mut runs = BTreeMap::new();
        for (cid, container) in self.containers.borrow().iter() {
            for program in container.programs.borrow().iter().filter_map(Weak::upgrade) {
                if program.exit.get().is_none() {
                    runs.insert(program.run, (cid.clone(), program));
                }
            }
        }
        let mut prepared = PreparedCheckpoint {
            id,
            generation,
            cpu_time,
            containers: self.containers.borrow().keys().cloned().collect(),
            runs: program_identities(&runs),
        };
        prepared.runs.retain(|program| !store.lost_runs.contains(&program.run));
        store.pending = Some(PendingSnapshot {
            id,
            generation,
            saved_at,
            cpu_time,
            containers: self.containers.borrow().clone(),
            runs,
            freeze: options.freeze,
        });
        Ok(Some(prepared))
    }

    async fn commit_checkpoint(
        &self,
        id: u64,
        engine: &[u8],
    ) -> Result<SavedCheckpoint, RuntimeError> {
        self.calls.borrow_mut().push(format!("commitCheckpoint {id}"));
        let mut store = self.checkpoints.borrow_mut();
        assert!(store.guests_frozen, "guests must be frozen before commit_checkpoint");
        if let Some(error) = store.commit_failure.take() {
            store.pending = None;
            store.guests_frozen = false;
            return Err(error);
        }
        let pending = store
            .pending
            .take()
            .filter(|p| p.id == id)
            .ok_or_else(|| RuntimeError::Failed(format!("Unknown prepared checkpoint {id}")))?;
        store.generation = pending.generation;
        let size = engine.len() as u64 + 4096;
        let result = SavedCheckpoint {
            generation: pending.generation,
            saved_at: pending.saved_at,
            size,
            pause: 1.0,
            cpu_time: pending.cpu_time,
            cleanup_error: None,
        };
        let keep_frozen = pending.freeze;
        store.saved = Some(SavedSnapshot {
            generation: pending.generation,
            saved_at: pending.saved_at,
            engine: Some(engine.to_vec()),
            containers: pending.containers,
            runs: pending.runs,
            freeze: pending.freeze,
        });
        if !keep_frozen {
            store.guests_frozen = false;
        }
        Ok(result)
    }

    async fn abort_checkpoint(&self, id: u64) -> Result<(), RuntimeError> {
        self.calls.borrow_mut().push(format!("abortCheckpoint {id}"));
        let mut store = self.checkpoints.borrow_mut();
        store.pending = None;
        store.guests_frozen = false;
        store.abort_checkpoint_count += 1;
        Ok(())
    }

    async fn restore_checkpoint(
        &self,
        expected_generation: Option<u64>,
    ) -> Result<RestoredCheckpoint, RuntimeError> {
        self.calls.borrow_mut().push("restoreCheckpoint".into());
        let mut store = self.checkpoints.borrow_mut();
        if let Some(refusal) = store.restore_refusal.take() {
            return Err(RuntimeError::Checkpoint(refusal));
        }
        let Some(saved) = store.saved.as_ref() else {
            return Err(RuntimeError::Checkpoint(CheckpointRefusal::None));
        };
        if let Some(expected) = expected_generation
            && saved.generation != expected
        {
            return Err(RuntimeError::Checkpoint(CheckpointRefusal::Incompatible {
                generation: saved.generation,
                reason: format!("Expected generation {expected}, found {}", saved.generation),
            }));
        }
        // Keep guests frozen until Engine finishes validating engine bytes, rebinding runs, and
        // adopting the journal and explicitly calls finish_restore().
        *self.containers.borrow_mut() = saved.containers.clone();
        let containers = saved.containers.keys().cloned().collect();
        let runs = program_identities(&saved.runs);
        let result = RestoredCheckpoint {
            generation: saved.generation,
            saved_at: saved.saved_at,
            pause: 1.0,
            containers,
            runs,
            lost: store.lost_runs.clone(),
            engine: saved.engine.clone(),
        };
        store.guests_frozen = true;
        Ok(result)
    }

    async fn finish_restore(&self) -> Result<(), RuntimeError> {
        self.calls.borrow_mut().push("finishRestore".into());
        let mut store = self.checkpoints.borrow_mut();
        assert!(store.guests_frozen, "guests must remain frozen until finish_restore");
        store.guests_frozen = false;
        store.finish_restore_count += 1;
        Ok(())
    }

    async fn abort_restore(&self) -> Result<(), RuntimeError> {
        self.calls.borrow_mut().push("abortRestore".into());
        let mut store = self.checkpoints.borrow_mut();
        store.guests_frozen = false;
        store.abort_restore_count += 1;
        self.containers.borrow_mut().clear();
        Ok(())
    }

    async fn program(&self, run: u32, pid: u32) -> Result<StandInProcess<C>, RuntimeError> {
        self.calls.borrow_mut().push(format!("program {run}:{pid}"));
        let mut store = self.checkpoints.borrow_mut();
        if store.fail_program_run == Some(run) {
            store.fail_program_run = None;
            return Err(RuntimeError::Failed(format!("Simulated reattach error for run {run}")));
        }
        let running = store
            .saved
            .as_ref()
            .and_then(|saved| saved.runs.get(&run))
            .map(|(_, proc)| proc.clone())
            .ok_or_else(|| RuntimeError::NotFound(format!("No restored run {run}")))?;
        if let Some(replays) = store.reattach_replay.remove(&run) {
            for output in replays {
                let len = output.data.len();
                running.output.push(output, len);
            }
        }
        Ok(StandInProcess(running))
    }
}

impl<C: Clock + 'static> Process for StandInProcess<C> {
    fn pid(&self) -> u32 {
        self.0.pid
    }

    fn run(&self) -> u32 {
        self.0.run
    }

    async fn output(&self) -> Option<Output> {
        self.0.output.read().await
    }

    async fn input(&self, data: Vec<u8>) {
        if self.0.program.terminal.is_some() {
            self.0.type_in(&data);
        } else {
            let bytes = data.len();
            self.0.input.write(data, bytes).await;
        }
    }

    async fn end_input(&self) {
        self.0.input.end();
    }

    async fn signal(&self, signal: u8) {
        self.0.signal(signal);
    }

    async fn resize(&self, size: TerminalSize) {
        self.0.size.set(size);
    }

    async fn exit(&self) -> Exit {
        self.0.changed.until(|| self.0.exit.get()).await
    }
}

/// What Linux calls `comm`.
fn name_of(args: &[String]) -> String {
    let path = args.first().map_or("", String::as_str);
    path.rsplit('/').next().unwrap_or_default().chars().take(15).collect()
}

/// Archives arrive in pieces, as from a real machine.
pub(crate) fn in_pieces(bytes: Vec<u8>) -> Bytes {
    let pieces: Vec<_> = bytes.chunks(10_000).map(|piece| Ok(piece.to_vec())).collect();
    stream::iter(pieces).boxed_local()
}
