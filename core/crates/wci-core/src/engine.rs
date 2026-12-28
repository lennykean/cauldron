//! The engine's state, and how it is saved and restored.

use crate::api::{ApiError, Result};
use crate::asker::Asker;
use crate::build::{self, Cache};
use crate::container::{Container, Definition, Phase, State};
use crate::events::Events;
use crate::exec::Exec;
use crate::extension::Extension;
use crate::host::{
    Client, Clock, Host, ImageStore, MachineInfo, MachineLimits, Place, Runtime, RuntimeError,
    Storage, StorageError, To,
};
use crate::http::Access;
use crate::images::StoredImage;
use crate::journal::Journal;
use crate::kept::{self, Uses};
use crate::life::{Change, Life};
use crate::log::Log;
use crate::logins::Logins;
use crate::networks::Network;
use crate::ports::Waiting;
use crate::project::Project;
use crate::returns::{self, Returns};
use crate::running::Running;
use crate::terminals::Changes;
use crate::volumes::Volume;
use crate::{Time, names};
use futures::channel::oneshot;
use futures::future::{Either, LocalBoxFuture, select};
use futures::lock::Mutex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Deref;
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;

pub(crate) type StoreOf<H> = <<H as Host>::Storage as Storage>::Store;
pub(crate) type ProcessOf<H> = Running<<<H as Host>::Runtime as Runtime>::Process>;

#[derive(Clone, Debug)]
pub struct Settings {
    /// What clients see as the name of this PC.
    pub name: String,
    /// Somebody has ended the last engine on purpose after it was ready, for example with a reload of the page.
    pub was_closed: bool,
    /// Openings that closed cleanly before finishing. Only a restart count raised by one of them is taken back.
    pub aborted_openings: Vec<String>,
    /// Identifies this opening so a clean close during it takes back only its own count.
    pub opening_id: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            name: "cauldron".into(),
            was_closed: false,
            aborted_openings: Vec::new(),
            opening_id: None,
        }
    }
}

/// Containers, images, networks and volumes, behind Docker's API. Copies share the same state, and
/// speak for the same [`Asker`].
pub struct Engine<H: Host> {
    inner: Rc<Inner<H>>,
    pub(crate) asker: Rc<Asker>,
}

pub struct Inner<H: Host> {
    pub(crate) host: H,
    pub(crate) settings: Settings,
    pub(crate) machine: MachineInfo,
    /// The CPU quota can change while the set of CPU numbers in container definitions stays fixed.
    pub(crate) configured_limits: Cell<Option<MachineLimits>>,
    pub(crate) changing_limits: Mutex<()>,
    pub(crate) id: String,
    pub(crate) journal: Journal<StoreOf<H>>,
    pub(crate) returns: returns::State,
    /// By ID.
    pub(crate) containers: RefCell<BTreeMap<String, Rc<Container<H>>>>,
    pub(crate) execs: RefCell<BTreeMap<String, Rc<Exec<H>>>>,
    pub(crate) terminals: Changes,
    /// For clients that listen. See `ports.rs`.
    pub(crate) waiting: Waiting,
    /// By ID.
    pub(crate) networks: RefCell<BTreeMap<String, Rc<Network>>>,
    /// By name.
    pub(crate) volumes: RefCell<BTreeMap<String, Rc<Volume>>>,
    /// Whether the home folder of the host is there. See `own.rs`.
    pub(crate) has_home: Mutex<bool>,
    /// See `merge.rs`.
    pub(crate) merges: Mutex<()>,
    pub(crate) images: RefCell<Vec<Rc<StoredImage>>>,
    /// The downloads that go on.
    pub(crate) pulls: RefCell<Vec<Rc<crate::pulls::Pull>>>,
    /// By ID.
    pub(crate) projects: RefCell<BTreeMap<String, Rc<Project>>>,
    /// The containers in which steps of a build run, and the project of each. Nobody else sees them.
    pub(crate) building: RefCell<BTreeMap<String, Option<Rc<Project>>>>,
    pub(crate) logins: Logins<StoreOf<H>>,
    /// What programs have made after a question, the oldest first. See `socket.rs`.
    pub(crate) made: RefCell<Vec<crate::socket::Made>>,
    /// What builds keep for the next one.
    pub(crate) cache: Cache,
    pub(crate) uses: Uses,
    pub(crate) events: Events,
    /// By the name in their path.
    pub(crate) extensions: RefCell<BTreeMap<&'static str, Rc<dyn Extension<H>>>>,
    /// Ongoing engine operations that a reload would interrupt (file uploads, builds, image loads).
    pub(crate) work: RefCell<Vec<Rc<String>>>,
    /// Background tasks held together at checkpoint boundaries.
    pub(crate) life: Rc<Life>,
    /// Serializes manual suspend and periodic checkpoint operations.
    pub(crate) suspend_turn: Mutex<()>,
    /// True after a manual Suspend commits so no further guest or engine progress occurs.
    pub(crate) is_suspended: Cell<bool>,
    /// Last committed checkpoint CPU time, for skipping idle periodic checkpoints.
    pub(crate) last_cpu_time: Cell<Option<u64>>,
    /// Monotonic counter bumped on every engine metadata mutation (create, rename, pause, etc.)
    /// so idle engine-only edits are never skipped by periodic checkpoints.
    pub(crate) engine_generation: Cell<u64>,
    /// Engine generation recorded at the last committed checkpoint.
    pub(crate) last_saved_engine_generation: Cell<u64>,
    /// Previously committed editor backup barrier IDs so stale or replayed acks are rejected.
    pub(crate) seen_backup_barriers: RefCell<BTreeSet<String>>,
    /// Preserve the complete confirmed manifest across saves without an editor coordinator.
    pub(crate) last_saved_editor_backups: RefCell<Option<crate::suspend::KeptEditorBackups>>,
    /// The last result of [`unique_time`](Engine::unique_time).
    last_time: Cell<Time>,
}

/// Keeps an entry in [`Inner::work`] until dropped.
pub(crate) struct Working<H: Host>(Engine<H>, Rc<String>);

impl<H: Host> Drop for Working<H> {
    fn drop(&mut self) {
        self.0.work.borrow_mut().retain(|other| !Rc::ptr_eq(other, &self.1));
    }
}

impl<H: Host> Clone for Engine<H> {
    fn clone(&self) -> Self {
        Engine { inner: self.inner.clone(), asker: self.asker.clone() }
    }
}

impl<H: Host> Deref for Engine<H> {
    type Target = Inner<H>;

    fn deref(&self) -> &Inner<H> {
        &self.inner
    }
}

impl<H: Host> Engine<H> {
    /// Restores everything from storage, and applies the restart policies: containers that should
    /// run are started in the background.
    ///
    /// Only one engine at a time can use a storage.
    pub async fn open(host: H, settings: Settings) -> Result<Self, String> {
        Self::open_inner(host, settings, None).await
    }

    /// Opens an engine without running cold `restore_containers()` or spawning any background
    /// tasks, so a failed [`StartMode::Resume`] drops `Engine` cleanly and closes every storage
    /// handle immediately.
    pub(crate) async fn open_without_restore(
        host: H,
        settings: Settings,
        engine_id: &str,
    ) -> Result<Self, String> {
        Self::open_inner(host, settings, Some(engine_id)).await
    }

    async fn open_inner(host: H, settings: Settings, resume: Option<&str>) -> Result<Self, String> {
        // Keep the host available to abort a frozen restore if a store fails to open.
        let opening = async {
            let (journal, entries) =
                Journal::open(host.storage()).await.map_err(|error| error.to_string())?;
            let mut definitions = Definitions { entries, unreadable: Vec::new() };
            let id = definitions.take::<String>("engine").pop().map(|(_, id)| id);
            if resume.is_some() && resume != id.as_deref() {
                return Err("The checkpoint belongs to a different engine".to_string());
            }
            let logins = Logins::open(&host).await?;
            let machine = host.runtime().info().await.map_err(|error| error.message())?;
            let images = host.images().list().await.map_err(|error| error.message())?;
            let id = match id {
                Some(id) => id,
                None => {
                    let id = names::new_id(&host);
                    journal.put("engine/id", &id).map_err(|error| error.to_string())?;
                    id
                }
            };
            Ok((journal, definitions, id, logins, machine, images))
        }
        .await;
        let (journal, mut definitions, id, logins, machine, images) = match opening {
            Ok(stores) => stores,
            Err(reason) => {
                if resume.is_some()
                    && let Err(error) = host.runtime().abort_restore().await
                {
                    return Err(format!("{reason}. Restore abort failed: {}", error.message()));
                }
                return Err(reason);
            }
        };
        let limits = definitions.take::<MachineLimits>("limits").pop();
        let build::Found { cache, images, unused } =
            Cache::restore(definitions.take(build::RECORD), images);
        let builds = definitions.take(build::BUILD);

        let uses = definitions.take(kept::RECORD).into_iter().collect();
        let volumes = definitions.take("volume");
        let networks = definitions.take("network");
        let mut histories: BTreeMap<_, _> = definitions.take("history").into_iter().collect();
        let projects = definitions.take("project").into_iter().map(|(id, record)| {
            let history = histories.remove(&id).unwrap_or_default();
            (id.clone(), Project::restore(id, record, history))
        });
        let projects = projects.collect();
        let mut states: BTreeMap<String, State> = definitions.take("state").into_iter().collect();
        let containers = definitions.take::<Definition>("container").into_iter().map(|(id, it)| {
            let state = states.remove(&id).unwrap_or_default();
            let container = Container::new(id.clone(), it, state);
            container.is_ready.set(true);
            (id, container)
        });
        let containers = containers.collect();
        let ends = definitions.take("returns").pop().map_or(0, |(_, ends)| ends);
        let last_opening = definitions.take::<(String, u32)>("opening").pop().map(|(_, it)| it);
        let close = if settings.was_closed {
            returns::Close::Ready
        } else if !settings.aborted_openings.is_empty() {
            returns::Close::Opening(settings.aborted_openings.clone())
        } else {
            returns::Close::No
        };
        let returns = returns::State::new(ends, last_opening, close, settings.opening_id.clone());
        for key in definitions.unreadable {
            host.warn(&format!("The stored definition of {key} cannot be read"));
        }

        let inner = Inner {
            id,
            journal,
            returns,
            containers: RefCell::new(containers),
            execs: RefCell::default(),
            terminals: Changes::default(),
            waiting: Waiting::default(),
            networks: RefCell::new(networks.into_iter().map(Network::restore).collect()),
            volumes: RefCell::new(volumes.into_iter().map(Volume::restore).collect()),
            has_home: Mutex::default(),
            merges: Mutex::default(),
            images: RefCell::new(images.into_iter().map(StoredImage::new).collect()),
            projects: RefCell::new(projects),
            building: RefCell::default(),
            logins,
            made: RefCell::default(),
            pulls: RefCell::default(),
            cache,
            uses: RefCell::new(uses),
            events: Events::default(),
            extensions: RefCell::default(),
            work: RefCell::default(),
            life: Rc::default(),
            suspend_turn: Mutex::default(),
            is_suspended: Cell::default(),
            last_cpu_time: Cell::default(),
            engine_generation: Cell::default(),
            last_saved_engine_generation: Cell::default(),
            seen_backup_barriers: RefCell::default(),
            last_saved_editor_backups: RefCell::default(),
            last_time: Cell::default(),
            host,
            settings,
            configured_limits: Cell::default(),
            changing_limits: Mutex::default(),
            machine,
        };
        let engine = Engine { inner: Rc::new(inner), asker: Rc::default() };
        if let Some((_, limits)) = limits
            && let Err(error) = engine.apply_limits(Some(limits)).await
        {
            engine.host.warn(&format!("Cannot restore resource limits: {error}"));
        }
        let is_damaged = engine.journal.damaged() > 0;
        if resume.is_none() {
            engine.remember_ends();
            engine.create_default_networks().map_err(|error| error.message)?;
            if is_damaged {
                engine.find_volumes_again().await?;
            }
            engine.complete_images().await;
            engine.restore_containers().await;
            // If a container is not in the list any more, its log says best what it was.
            if !is_damaged {
                engine.remove_unused_logs().await;
            }
            engine.forget_builds(builds, unused);
            engine.serve_sockets();
        } else {
            engine.complete_images().await;
        }
        Ok(engine)
    }

    async fn restore_containers(&self) {
        let mut containers: Vec<_> = self.containers.borrow().values().cloned().collect();
        containers.sort_by_key(|container| container.definition().created);
        let mut to_start = Vec::new();
        for container in containers {
            if container.phase() == Phase::Removing {
                self.finish_removal(&container).await;
                continue;
            }
            let was_active = container.phase().is_active();
            let definition = container.definition();
            let host_config = &definition.host_config;
            let policy = &host_config.restart_policy;
            let starts = container.state.borrow_mut().restore(policy, self.now());
            self.save_state(&container);
            if starts {
                to_start.push(container);
            } else if was_active && host_config.auto_remove {
                self.remove_in_background(&container);
            }
        }
        if to_start.is_empty() {
            return;
        }
        let Some(trial) = self.begin() else {
            return to_start.iter().for_each(|container| self.hold_back(&container.id));
        };
        // Only now, because the first container that starts already sees all the others.
        let (sharing, others): (Vec<_>, Vec<_>) =
            to_start.into_iter().partition(|it| it.definition().network_owner().is_some());
        for container in &others {
            let (engine, container, trial) = (self.clone(), container.clone(), trial.clone());
            self.spawn(async move {
                let _trial = trial;
                engine.start_or_warn(&container).await;
            });
        }
        // Those that have the network of another container start after that one. If it has no network
        // of its own either, it is older, so it comes first.
        let engine = self.clone();
        self.spawn(async move {
            let _trial = trial;
            for container in sharing {
                let definition = container.definition();
                let owner = others.iter().find(|it| Some(&*it.id) == definition.network_owner());
                if let Some(owner) = owner {
                    let _ = engine.start_in_time(owner).await;
                }
                engine.start_or_warn(&container).await;
            }
        });
    }

    async fn start_in_time(&self, container: &Rc<Container<H>>) -> Result<()> {
        self.unlocked_in_time_for(container).await?;
        self.start(container).await?;
        Ok(())
    }

    async fn start_or_warn(&self, container: &Rc<Container<H>>) {
        if let Err(error) = self.start_in_time(container).await {
            self.host.warn(&format!("{} did not start: {}", container.name(), error.message));
        }
    }

    /// Chrome can be killed after a container is gone, but before its log is.
    async fn remove_unused_logs(&self) {
        let Ok(names) = self.host.storage().list().await else { return };
        for name in names {
            let container = Log::<StoreOf<H>>::container_of(&name);
            if container.is_some_and(|id| !self.containers.borrow().contains_key(id)) {
                let _ = self.host.storage().delete(&name).await;
            }
        }
    }

    /// Answers the programs that connect to a socket from `Mount::Api`.
    pub(crate) fn serve_sockets(&self) {
        let engine = self.clone();
        self.spawn(async move {
            loop {
                match engine.host.runtime().next_client().await {
                    Ok(Client { container, program, connection, to }) => {
                        let served = engine.for_program(&container, program, to == To::SignIn);
                        let Some(served) = served else {
                            continue;
                        };
                        if to == To::SshAgent {
                            engine.spawn(async move { served.serve_ssh_agent(connection).await });
                            continue;
                        }
                        let everyone = Access::default();
                        engine.spawn(async move {
                            served.serve_http(connection.input, connection.output, &everyone).await;
                        });
                    }
                    // A machine without a network has no sockets, either.
                    Err(RuntimeError::Unsupported(_)) => return,
                    Err(error) => return engine.host.warn(&error.message()),
                }
            }
        });
    }

    /// The same engine for somebody else.
    pub(crate) fn asked_by(&self, asker: Asker) -> Self {
        Engine { inner: self.inner.clone(), asker: Rc::new(asker) }
    }

    // --- Saving

    /// Saves a definition so that it even survives a power cut.
    pub(crate) fn save(&self, kind: &str, id: &str, value: &impl Serialize) -> Result<()> {
        self.journal.put(&format!("{kind}/{id}"), value)?;
        self.journal.flush()?;
        self.note_engine_change();
        Ok(())
    }

    /// Without the flush, a power cut could bring it back, and its files would be gone.
    pub(crate) fn forget(&self, kind: &str, id: &str) {
        let removed = self.journal.remove(&format!("{kind}/{id}"));
        self.warn_if_failed(removed.and_then(|()| self.journal.flush()));
        self.note_engine_change();
    }

    /// Saves what has happened to a container. If that fails, the container goes on regardless.
    pub(crate) fn save_state(&self, container: &Container<H>) {
        let state = container.state.borrow();
        self.warn_if_failed(self.journal.put(&format!("state/{}", container.id), &*state));
        self.note_engine_change();
    }

    /// Notes that engine metadata changed even if guest CPU stayed idle (e.g., pause or rename).
    pub(crate) fn note_engine_change(&self) {
        self.engine_generation.set(self.engine_generation.get().saturating_add(1));
    }

    pub(crate) fn warn_if_failed(&self, result: Result<(), StorageError>) {
        if let Err(error) = result {
            self.host.warn(&error.to_string());
        }
    }

    // --- Tasks and time

    pub(crate) fn now(&self) -> Time {
        self.host.clock().now()
    }

    /// The time, but never the same one twice. A browser's clock is so coarse that several things
    /// can happen in one tick, and this keeps them in order.
    pub(crate) fn unique_time(&self) -> Time {
        let time = self.now().max(Time(self.last_time.get().0 + 1));
        self.last_time.set(time);
        time
    }

    pub(crate) async fn sleep_until(&self, time: Time) {
        self.host.clock().sleep(time.since(self.now())).await;
    }

    /// Runs `task`, but not longer than `limit`. Returns `None` if the time was not enough.
    pub(crate) async fn within<T>(
        &self,
        limit: Duration,
        task: impl Future<Output = T>,
    ) -> Option<T> {
        match select(pin!(task), pin!(self.host.clock().sleep(limit))).await {
            Either::Left((result, _)) => Some(result),
            Either::Right(_) => None,
        }
    }

    /// Waits until no checkpoint is holding the engine, then guards a multi-step engine mutation.
    pub(crate) async fn enter_change(&self) -> Change {
        self.life.enter_change().await
    }

    /// Runs a task next to everything else. It goes on no matter which clients leave, and pauses
    /// cleanly while a checkpoint holds [`Life`].
    pub fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.spawn_boxed(Box::pin(task));
    }

    fn spawn_boxed(&self, task: LocalBoxFuture<'static, ()>) {
        self.host.spawn(self.life.wrap(task));
    }

    /// Runs `task` to its end, even if the client that waits for it leaves in the meantime. Every
    /// change goes through here, so that nothing stays half done.
    pub(crate) async fn complete<T: 'static>(&self, task: impl Future<Output = T> + 'static) -> T {
        let (sender, receiver) = oneshot::channel();
        self.spawn(async move {
            let _ = sender.send(task.await);
        });
        receiver.await.expect("a task always runs to its end")
    }

    /// Marks an ongoing engine operation until the returned guard is dropped.
    pub(crate) fn begin_work(&self, what: impl Into<String>) -> Working<H> {
        let what = Rc::new(what.into());
        self.work.borrow_mut().push(what.clone());
        Working(self.clone(), what)
    }

    /// Short display name for a container or volume place.
    pub(crate) fn name_of_place(&self, place: &Place) -> String {
        match place {
            Place::Volume(name) => name.clone(),
            Place::Container(id) => self
                .containers
                .borrow()
                .get(id)
                .map(|container| container.name().to_owned())
                .unwrap_or_else(|| id.clone()),
        }
    }

    /// What the engine is doing right now that a reload would end, in short words.
    pub fn doing(&self) -> Option<String> {
        if let Some(what) = self.extensions.borrow().values().find_map(|ext| ext.doing()) {
            return Some(what);
        }
        if let Some(what) = self.work.borrow().first() {
            return Some((**what).clone());
        }
        if let Some(pull) = self.pulls.borrow().first() {
            return Some(format!("Downloading {}", pull.image()));
        }
        if !self.building.borrow().is_empty() {
            return Some("Building an image".into());
        }
        None
    }

    // --- Looking things up

    /// Finds a container by its ID, its name or the start of its ID, in this order.
    pub(crate) fn container(&self, text: &str) -> Result<Rc<Container<H>>> {
        let containers = self.containers.borrow();
        let ready = || containers.values().filter(|container| container.is_ready.get());
        let visible = || ready().filter(|container| self.sees(&container.definition().project));
        let name = text.strip_prefix('/').unwrap_or(text);
        let ids = || visible().map(|container| (container.id.as_str(), container));
        let mut found = visible().find(|it| it.id == text);
        found = found.or_else(|| visible().find(|it| it.name() == name));
        let found = found.map_or_else(|| find_by_prefix(text, ids()), |it| Ok(Some(it)))?;
        let Some(container) = found else {
            if ready().any(|it| it.id == text || it.name() == name) {
                self.note_hidden("container", name);
            }
            return Err(ApiError::not_found(format!("No such container: {text}")));
        };
        self.note_use(&container.definition().project);
        Ok(container.clone())
    }

    /// All containers that clients can see, the newest first.
    pub(crate) fn visible_containers(&self) -> Vec<Rc<Container<H>>> {
        let containers = self.containers.borrow();
        let mut visible: Vec<_> = (containers.values())
            .filter(|it| it.is_ready.get() && self.sees(&it.definition().project))
            .cloned()
            .collect();
        visible.sort_by_key(|container| std::cmp::Reverse(container.definition().created));
        visible
    }
}

/// Finds the only item whose ID starts with `text`.
pub(crate) fn find_by_prefix<'a, T>(
    text: &str,
    mut items: impl Iterator<Item = (&'a str, T)>,
) -> Result<Option<T>> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let mut matching = items.by_ref().filter(|(id, _)| id.starts_with(text));
    let first = matching.next().map(|(_, item)| item);
    if matching.next().is_some() {
        return Err(ApiError::invalid(format!("multiple IDs found with provided prefix: {text}")));
    }
    Ok(first)
}

/// The entries of the journal. Their keys look like `volume/data`.
struct Definitions {
    entries: Vec<(String, Value)>,
    unreadable: Vec<String>,
}

impl Definitions {
    fn take<T: DeserializeOwned>(&mut self, kind: &str) -> Vec<(String, T)> {
        let mut taken = Vec::new();
        for (key, value) in &self.entries {
            let Some((_, id)) = key.split_once('/').filter(|(prefix, _)| *prefix == kind) else {
                continue;
            };
            match serde_json::from_value(value.clone()) {
                Ok(value) => taken.push((id.into(), value)),
                // It stays in the journal, so another version of wci may still be able to read it.
                Err(_) => self.unreadable.push(key.clone()),
            }
        }
        taken
    }
}
