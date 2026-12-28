//! Carries out the steps of a build. Every step takes a stack of layers, and puts one on top.

use super::cache::Content;
use super::files::{Files, Picked, digest};
use super::layer::{Changes, Layer};
use super::{Build, Failure, Order, Thing};
use crate::api::{ApiError, Result};
use crate::host::{self, Bytes, ContainerSpec, ImageStore, Limits, Program, Runtime};
use crate::images::failed;
use crate::{Host, Time};
use futures::channel::mpsc;
use futures::future::{RemoteHandle, Shared, join_all};
use futures::lock::Mutex;
use futures::{FutureExt, SinkExt, StreamExt, join};
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_dockerfile::go::clean;
use wci_dockerfile::plan::{
    Action, Content as Mounted, CopyAction, Item, RunMount, Source, State, Step,
};

/// Changes whenever the same key would mean something else than before.
pub(super) const VERSION: u32 = 1;

pub(super) type Making<H> = Shared<RemoteHandle<Result<Rc<Snapshot<H>>, Failure>>>;

/// The files at one moment of a build.
pub(super) struct Snapshot<H: Host> {
    /// The lowest one comes first. Every step has a list with those of all steps before it.
    pub layers: Vec<Rc<Made>>,
    /// An image with exactly these layers, once somebody has needed it.
    image: Mutex<Option<String>>,
    /// The files of a container that has this image and never starts.
    files: Mutex<Option<Rc<Files<H>>>>,
}

#[derive(Clone, Debug)]
pub(super) struct Made {
    pub layer: host::Layer,
    /// The step's record in the cache, and when the layer was made. The layers of a base image have
    /// none.
    pub step: Option<(String, Time)>,
}

impl<H: Host> Snapshot<H> {
    pub fn new(layers: Vec<Rc<Made>>, image: Option<String>) -> Rc<Self> {
        Rc::new(Snapshot { layers, image: Mutex::new(image), files: Mutex::default() })
    }

    /// Says where the files come from. The digests would not be enough: steps that change no files
    /// all have the same layer, and one of them can have filled the folder of a cache.
    fn name(&self) -> String {
        let names = self.layers.iter().map(|made| match &made.step {
            Some((record, _)) => record,
            None => &made.layer.digest,
        });
        names.map(|name| format!("{name} ")).collect()
    }
}

impl<H: Host> Build<H> {
    /// Asks for the files after a step. Whoever comes first starts the step, and the others wait for
    /// the same result.
    pub(super) fn state(self: &Rc<Self>, state: State) -> Making<H> {
        if let Some(making) = self.states.borrow().get(&state) {
            return making.clone();
        }
        let build = self.clone();
        let making = self.start(async move { build.make(state).await });
        self.states.borrow_mut().insert(state, making.clone());
        making
    }

    /// Each one is a task of its own. If the steps polled each other instead, a long Dockerfile
    /// would need more stack than there is.
    pub(super) fn start(
        &self,
        work: impl Future<Output = Result<Rc<Snapshot<H>>, Failure>> + 'static,
    ) -> Making<H> {
        let (task, making) = work.remote_handle();
        self.engine.spawn(task);
        making.shared()
    }

    async fn make(self: &Rc<Self>, state: State) -> Result<Rc<Snapshot<H>>, Failure> {
        let index = match state {
            State::Empty => return Ok(Snapshot::new(Vec::new(), None)),
            State::Image(index) => {
                let image = self.images.get(index).cloned().flatten();
                let image = image.ok_or_else(|| ApiError::internal("a base image is missing"))?;
                self.output.found(state, image.id(), self.engine.now());
                let layers = image.image.layers.iter();
                let layers = layers.map(|layer| Rc::new(Made { layer: layer.clone(), step: None }));
                return Ok(Snapshot::new(layers.collect(), Some(image.id().into())));
            }
            State::Step(index) => index,
        };

        let step = &self.plan.steps[index];
        // All of them end, even if one fails: the machine may still be busy with the others.
        let inputs = join_all(step.inputs().into_iter().map(|input| self.state(input))).await;
        let before = first_of(inputs)?;
        self.stop.check()?;
        let started = self.engine.now();
        self.output.started(state, started);
        match self.carry_out(state, step, &before).await {
            Ok(done) => {
                let now = self.engine.now();
                self.output.done(state, done.is_new.then_some(started), now);
                let made = Made { layer: done.layer, step: Some((done.record, done.created)) };
                Ok(Snapshot::new([&before.layers[..], &[Rc::new(made)]].concat(), None))
            }
            Err(failure) => {
                let lines = failure.lines.or(Some(step.lines));
                let failure = Failure { lines, ..failure };
                self.output.failed(state, started, self.engine.now(), &failure);
                self.stop.set();
                Err(failure)
            }
        }
    }

    // --- The cache

    /// Finds the layer of a step in the cache, or makes it.
    async fn carry_out(
        self: &Rc<Self>,
        state: State,
        step: &Step,
        before: &Rc<Snapshot<H>>,
    ) -> Result<Done, Failure> {
        // With `--no-cache`, only what was made since the build has begun is new enough.
        let since = if step.ignores_cache { self.started } else { Time::NEVER };
        // What the step says is often enough. But the files that it takes can be the same as last
        // time, although whatever they come from is not.
        let mut keys: Vec<String> = self.key(step, before, None).await?.into_iter().collect();
        if let Some(done) = self.find(&keys, since) {
            return Ok(done);
        }
        if step_needs_contents(step) {
            let contents = self.contents(step).await?;
            keys.extend(self.key(step, before, Some(&contents)).await?);
        }
        // Another stage or another build may do the same at the moment.
        let last = keys.last().cloned().unwrap_or_default();
        let _turn = self.engine.cache.turn(&self.engine.owner(), &last).await;
        if let Some(done) = self.find(&keys, since) {
            return Ok(done);
        }
        self.stop.check()?;

        let layer = match &step.action {
            Action::Copy(copy) => self.copy(copy, before).await?,
            Action::MakeFolder { path, owner } => {
                let files = self.files_of(before).await?;
                let owner = self.owner(owner, before).await?.unwrap_or_default();
                let write = async |layer: &mut Layer<H>| Ok(layer.make_folder(path, owner).await?);
                self.write(Some(files), write, async |layer| self.add_layer(layer).await).await?
            }
            Action::Run(run) => self.run(state, run, before).await?,
        };
        let parent = before.layers.last().and_then(|made| made.step.as_ref());
        let parents = parent.filter(|_| !step.action.is_link()).map(|(record, _)| record.clone());
        let title = step.title.clone();
        let (id, record) = self
            .engine
            .remember_layer(keys, title, parents.into_iter().collect(), layer.clone())
            .await?;
        self.temporary.hold(&id);
        Ok(Done { layer, created: record.created, record: id, is_new: true })
    }

    pub(super) fn find(&self, keys: &[String], since: Time) -> Option<Done> {
        let (id, record) = keys.iter().find_map(|key| self.engine.cached(key, since))?;
        let Content::Layer { layer, .. } = record.content else { return None };
        self.temporary.hold(&id);
        // Next time, the first key is enough.
        for key in keys {
            self.engine.add_key(&id, key);
        }
        Some(Done { layer, created: record.created, record: id, is_new: false })
    }

    /// Two steps with the same key have the same result. `contents` describes the files that the
    /// step takes. Without it, a step that takes files from outside has no key: nobody knows whether
    /// they have changed, unless there is a checksum.
    async fn key(
        self: &Rc<Self>,
        step: &Step,
        before: &Snapshot<H>,
        contents: Option<&[String]>,
    ) -> Result<Option<String>, Failure> {
        let mut action = step.action.clone();
        for (at, source) in action.sources_mut().into_iter().enumerate() {
            let name = match (contents, &*source) {
                (Some(contents), _) => contents[at].clone(),
                (None, Source::State(state)) => self.state(*state).await?.name(),
                (None, Source::Web(file)) if !file.checksum.is_empty() => {
                    format!("{} {}", file.name, file.checksum)
                }
                (None, _) => return Ok(None),
            };
            *source = Source::Named(name);
        }
        let below = if action.is_link() { String::new() } else { before.name() };
        let mut settings = String::new();
        if let Action::Run(run) = &mut action {
            for mount in &mut run.mounts {
                // Which of several folders a program gets makes no difference for its result.
                if let Mounted::Cache { id, sharing, .. } = &mut mount.content {
                    (*id, *sharing) = Default::default();
                }
            }
            let hosts = self.order.extra_hosts.iter().map(|host| host.split([':', '=']).next());
            let hosts: Vec<_> = hosts.collect();
            let Order { shm_size, has_network, .. } = &self.order;
            settings = format!("{hosts:?} {shm_size:?} {has_network}");
        }
        Ok(Some(digest(&format!("{VERSION} {below} {action:?} {settings}"))))
    }

    /// Describes the files that a step takes, one text for each of its sources.
    async fn contents(self: &Rc<Self>, step: &Step) -> Result<Vec<String>, Failure> {
        let mut contents = Vec::new();
        match &step.action {
            Action::Copy(copy) => {
                for item in &copy.items {
                    let Item::Files { source, path, inside, .. } = item else { continue };
                    if let Source::Web(file) = source {
                        // As in BuildKit, its time counts too.
                        let made = &self.download(file).await?.layers[0];
                        contents.push(made.layer.digest.clone());
                        continue;
                    }
                    let files = self.files_from(source).await?;
                    let picked = files.pick(path, inside.as_deref(), &copy.excludes).await?;
                    contents.push(describe(&picked).await?);
                }
            }
            Action::Run(run) => {
                for mount in &run.mounts {
                    let (source, path) = match &mount.content {
                        Mounted::Files { source, path } => (source, path),
                        Mounted::Cache { start: Some((source, path)), .. } => (source, path),
                        _ => continue,
                    };
                    if let Source::State(state) = source
                        && is_whole_image_mount(mount)
                    {
                        contents.push(self.state(*state).await?.name());
                        continue;
                    }
                    let taken = self.files_from(source).await?.take(path).await?;
                    contents.push(describe(&[taken]).await?);
                }
            }
            Action::MakeFolder { .. } => {}
        }
        Ok(contents)
    }

    // --- Files

    pub(super) async fn files_from(
        self: &Rc<Self>,
        source: &Source,
    ) -> Result<Rc<Files<H>>, Failure> {
        Ok(match source {
            Source::Context => self.context.clone(),
            Source::Named(name) => {
                let files = self.contexts.get(name).cloned();
                files.ok_or_else(|| ApiError::invalid(format!("there is no context {name}")))?
            }
            Source::State(state) => self.files_of(&*self.state(*state).await?).await?,
            Source::Web(file) => self.files_of(&*self.download(file).await?).await?,
        })
    }

    /// The files of a snapshot, to look at and to copy from.
    pub(super) async fn files_of(&self, snapshot: &Snapshot<H>) -> Result<Rc<Files<H>>> {
        let mut files = snapshot.files.lock().await;
        if let Some(files) = &*files {
            return Ok(files.clone());
        }
        let image = self.image_of(snapshot).await?;
        let id = self.engine.new_id();
        self.temporary.note(Thing::Container(id.clone()))?;
        self.engine.host.runtime().create(&container(id.clone(), image)).await?;
        let new = Files::of_step(self.engine.clone(), &id);
        *files = Some(new.clone());
        Ok(new)
    }

    /// The ID of an image with exactly these layers.
    pub(super) async fn image_of(&self, snapshot: &Snapshot<H>) -> Result<String> {
        let mut image = snapshot.image.lock().await;
        if let Some(image) = &*image {
            return Ok(image.clone());
        }
        let layers: Vec<_> = snapshot.layers.iter().map(|made| made.layer.clone()).collect();
        let id = self.engine.add_hidden_image(&self.temporary.id, &layers).await?;
        self.temporary.note(Thing::Image(id.clone()))?;
        *image = Some(id.clone());
        Ok(id)
    }

    pub(super) async fn add_layer(&self, archive: Bytes) -> Result<host::Layer> {
        self.engine.host.images().add_layer(archive).await.map_err(failed)
    }

    /// Passes the archive that `write` makes on to `take`, piece by piece.
    pub(super) async fn write<T>(
        &self,
        base: Option<Rc<Files<H>>>,
        write: impl AsyncFnOnce(&mut Layer<H>) -> Result<(), Failure>,
        take: impl AsyncFnOnce(Bytes) -> Result<T>,
    ) -> Result<T, Failure> {
        let (output, archive) = mpsc::channel(0);
        let write = async {
            let mut errors = output.clone();
            let mut layer = Layer::new(base, output, self.engine.now());
            let result = async {
                write(&mut layer).await?;
                Ok::<_, Failure>(layer.finish().await?)
            };
            let result = result.await;
            if let Err(failure) = &result {
                let _ = errors.send(Err(failure.message.clone())).await;
            }
            result
        };
        let (written, taken) = join!(write, take(archive.boxed_local()));
        match written {
            // The other side knows why it did not want to go on.
            Err(failure) if failure.message != super::layer::REFUSED => Err(failure),
            _ => Ok(taken?),
        }
    }

    async fn copy(
        self: &Rc<Self>,
        copy: &CopyAction,
        before: &Rc<Snapshot<H>>,
    ) -> Result<host::Layer, Failure> {
        let base = if copy.is_link { None } else { Some(self.files_of(before).await?) };
        let owner = self.owner(&copy.owner, before).await?;
        let changes = Changes { owner, mode: copy.mode.clone() };
        let write = async |layer: &mut Layer<H>| {
            for item in &copy.items {
                self.stop.check()?;
                self.copy_item(item, copy, &changes, layer).await?;
            }
            Ok(())
        };
        self.write(base, write, async |layer| self.add_layer(layer).await).await
    }

    async fn copy_item(
        self: &Rc<Self>,
        item: &Item,
        copy: &CopyAction,
        changes: &Changes,
        layer: &mut Layer<H>,
    ) -> Result<(), Failure> {
        let destination = &copy.destination;
        match item {
            Item::Files { source, path, unpacks, inside } => {
                let files = self.files_from(source).await?;
                for picked in files.pick(path, inside.as_deref(), &copy.excludes).await? {
                    let is_archive = *unpacks
                        && picked.is_file()
                        && layer.unpack(picked.bytes().await?, destination, changes).await?;
                    if !is_archive {
                        layer.copy(&picked, destination, changes).await?;
                    }
                }
            }
            Item::Text { name, text } => {
                let data = text.clone().into_bytes();
                layer.put(name, data, destination, changes).await?;
            }
        }
        Ok(())
    }

    /// Reads `--chown` and the user of `WORKDIR`. As in BuildKit, somebody without a number is root,
    /// and nobody checks whether the image has them.
    async fn owner(&self, text: &str, before: &Snapshot<H>) -> Result<Option<(u32, u32)>> {
        if text.is_empty() {
            return Ok(None);
        }
        let (user, group) = text.split_once(':').unwrap_or((text, ""));
        let (mut uid, mut gid) = match number(user) {
            Some(user) => (user, user),
            None => {
                let line = self.line(before, "/etc/passwd", user).await?;
                let number = |at: usize| line.get(at).and_then(|text| text.parse().ok());
                (number(2).unwrap_or(0), number(3).unwrap_or(0))
            }
        };
        if user.is_empty() {
            (uid, gid) = (0, 0);
        }
        if !group.is_empty() {
            gid = match number(group) {
                Some(group) => group,
                None => {
                    let line = self.line(before, "/etc/group", group).await?;
                    line.get(2).and_then(|text| text.parse().ok()).unwrap_or(gid)
                }
            };
        }
        Ok(Some((uid, gid)))
    }

    /// The fields of a user or a group in one of these files. Empty if there is none.
    async fn line(&self, before: &Snapshot<H>, file: &str, name: &str) -> Result<Vec<String>> {
        let text = self.files_of(before).await?.text(file).await?.unwrap_or_default();
        let text = String::from_utf8_lossy(&text).into_owned();
        let line = text.lines().find(|line| line.split(':').next() == Some(name));
        Ok(line.map(|line| line.split(':').map(str::to_owned).collect()).unwrap_or_default())
    }
}

/// A mount of an entire base image (`source=/` or omitted). Reading and hashing the whole image for
/// a secondary cache key takes tens of seconds; only partial mounts and `COPY` read files.
fn is_whole_image_mount(mount: &RunMount) -> bool {
    matches!(
        &mount.content,
        Mounted::Files { source: Source::State(State::Image(_) | State::Empty), path }
            if clean(&format!("/{path}")) == "/"
    )
}

/// Whether hashing the files a step takes can produce a useful secondary cache key.
fn step_needs_contents(step: &Step) -> bool {
    match &step.action {
        Action::Copy(copy) => copy.items.iter().any(|item| matches!(item, Item::Files { .. })),
        Action::Run(run) => run.mounts.iter().any(|mount| match &mount.content {
            Mounted::Files { .. } => !is_whole_image_mount(mount),
            Mounted::Cache { start: Some(_), .. } => true,
            _ => false,
        }),
        Action::MakeFolder { .. } => false,
    }
}

/// Names some files by their contents.
async fn describe<H: Host>(picked: &[Picked<H>]) -> Result<String> {
    let mut text = String::new();
    for one in picked {
        text += &format!("{:?} {}\n", one.name, one.digest().await?);
    }
    Ok(text)
}

/// What came out of a step.
pub(super) struct Done {
    pub layer: host::Layer,
    pub created: Time,
    /// In the cache.
    pub record: String,
    is_new: bool,
}

/// `root` is always 0, even if there is no list of users.
fn number(name: &str) -> Option<u32> {
    if name == "root" { Some(0) } else { name.parse().ok() }
}

/// The first result, if everything went well. Otherwise the most useful failure: a step that was
/// only stopped says nothing about the reason.
fn first_of<H: Host>(
    results: Vec<Result<Rc<Snapshot<H>>, Failure>>,
) -> Result<Rc<Snapshot<H>>, Failure> {
    let mut first = None;
    let mut failures = Vec::new();
    for result in results {
        match result {
            Ok(snapshot) => first = first.or(Some(snapshot)),
            Err(failure) => failures.push(failure),
        }
    }
    failures.sort_by_key(|failure| failure.is_stopped);
    match failures.into_iter().next() {
        Some(failure) => Err(failure),
        None => Ok(first.expect("every step has something before it")),
    }
}

/// A container whose files somebody wants to see. It never starts.
fn container(id: String, image: String) -> ContainerSpec {
    ContainerSpec {
        id,
        image,
        program: Program {
            args: vec!["/bin/true".into()],
            env: Vec::new(),
            working_dir: "/".into(),
            user: String::new(),
            groups: Vec::new(),
            terminal: None,
            input: false,
            git_hosts: Vec::new(),
        },
        hostname: "build".into(),
        domainname: String::new(),
        files: Vec::new(),
        mounts: Vec::new(),
        networks: Vec::new(),
        network_of: None,
        ports: Vec::new(),
        open_ports: false,
        sees_ports: false,
        asks_for_ports: true,
        project: None,
        limits: Limits::default(),
        shm_size: 0,
        init: false,
        read_only: false,
        ulimits: Vec::new(),
        sysctls: BTreeMap::new(),
        capabilities: 0,
        no_new_privileges: false,
        last_pid: 0,
    }
}
