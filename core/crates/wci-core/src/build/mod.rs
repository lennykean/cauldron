//! Builds images from Dockerfiles. The crate `wci-dockerfile` says which steps a build has, and this
//! part carries them out. It does not run BuildKit, but it does the same.
//!
//! ```text
//! request.rs   reads what a client wants:           POST /build, POST /cauldron/v1/build
//! mod.rs       from the first line to the image:    Dockerfile, base images, plan, config
//! steps.rs     every step becomes a layer:          order, keys for the cache
//!   layer.rs     COPY, ADD, WORKDIR: written directly, without running anything
//!   run.rs       RUN: in a container that nobody else sees
//!   files.rs     where COPY takes files from
//!   download.rs  where ADD takes them from the web
//! cache.rs     what stays for the next build:       system df, builder prune
//! output.rs    what clients see
//! buildkit.rs  what Docker's client with buildx sees: that there is no BuildKit
//! ```

mod buildkit;
mod cache;
mod download;
mod files;
mod layer;
mod output;
mod request;
mod run;
mod steps;

pub(crate) use buildkit::refuse as refuse_buildkit;
pub(crate) use cache::{Cache, Content, Found, RECORD};
pub(crate) use request::PARAMETERS;

use crate::api::{ApiError, JSON, Response, Result};
use crate::host::{Bytes, ImageError, ImageStore, Place, PullProgress, Runtime};
use crate::image_names::Wanted;
use crate::images::{StoredImage, failed};
use crate::kept;
use crate::logins::registry::ForImage;
use crate::watch::Watch;
use crate::{Engine, Host, Time, tar};
use files::Files;
use futures::channel::{mpsc, oneshot};
use futures::future::{Either, join_all, select};
use futures::stream::{self, StreamExt};
use output::{Format, Output};
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::pin::pin;
use std::rc::Rc;
use steps::Making;
use wci_api::image_name::{ImageName, is_digest};
use wci_dockerfile::image::{History, Image};
use wci_dockerfile::pattern::Patterns;
use wci_dockerfile::plan::{BaseImage, Download, Options, Plan, State};
use wci_dockerfile::{Dockerfile, Lines, Planner};

/// The kind of an entry in the journal, for what a build may leave behind.
pub(crate) const BUILD: &str = "build";
/// How many steps can wait for each other, one after the other. Linux puts no more layers on top of
/// each other than this, and each step has a list of all layers below it.
const LONGEST_CHAIN: usize = 500;

/// What somebody wants to have built.
struct Order {
    /// Where `COPY` takes files from.
    context: Folder,
    /// More of them, by the name in `--build-context`.
    contexts: BTreeMap<String, Folder>,
    dockerfile: Text,
    options: Options,
    names: Vec<ImageName>,
    /// `--pull`
    pulls: bool,
    /// What the registries want to see, by the start of the names of their images.
    logins: BTreeMap<String, String>,
    secrets: BTreeMap<String, Vec<u8>>,
    extra_hosts: Vec<String>,
    /// In bytes.
    shm_size: Option<u64>,
    has_network: bool,
    /// `--check`
    only_checks: bool,
}

/// What a build ends with.
enum Done {
    /// The ID and the names.
    Image(String, Vec<String>),
    Checked,
}

enum Folder {
    /// It is empty.
    Nothing,
    At(Place, String),
    /// A tar archive with the files.
    Archive(Bytes),
}

enum Text {
    /// Its path from the context on. It can lead out of there.
    File(String),
    Inline(String),
}

/// A build that is going on.
struct Build<H: Host> {
    engine: Engine<H>,
    order: Order,
    plan: Plan,
    /// The ones in the plan.
    images: Vec<Option<Rc<StoredImage>>>,
    context: Rc<Files<H>>,
    contexts: BTreeMap<String, Rc<Files<H>>>,
    output: Rc<Output>,
    stop: Rc<Stop>,
    temporary: Rc<Temporary<H>>,
    started: Time,
    /// Every state that a step has asked for.
    states: RefCell<BTreeMap<State, Making<H>>>,
    /// The same for files from the web.
    downloads: RefCell<BTreeMap<Download, Making<H>>>,
}

/// Why there is no image.
#[derive(Clone, Debug, Default)]
struct Failure {
    /// For an answer that has not begun yet.
    status: u16,
    message: String,
    lines: Option<Lines>,
    /// What the program of a `RUN` has returned.
    code: Option<i32>,
    /// Something else has failed before, or nobody waits any more.
    is_stopped: bool,
}

impl From<ApiError> for Failure {
    fn from(ApiError { status, message }: ApiError) -> Self {
        Failure { status, message, ..Failure::default() }
    }
}

impl From<wci_dockerfile::Error> for Failure {
    fn from(error: wci_dockerfile::Error) -> Self {
        Failure { status: 400, message: error.message, lines: error.lines, ..Failure::default() }
    }
}

/// Lets a build end early: because one of its steps has failed, or because its client is gone.
#[derive(Default)]
pub(crate) struct Stop {
    is_set: Cell<bool>,
    changed: Watch,
}

impl Stop {
    pub fn set(&self) {
        self.is_set.set(true);
        self.changed.notify();
    }

    async fn wait(&self) {
        self.changed.until(|| self.is_set.get().then_some(())).await;
    }

    /// Gives up something that takes a while as soon as the build ends.
    async fn or<T>(&self, work: impl Future<Output = Result<T, Failure>>) -> Result<T, Failure> {
        match select(pin!(work), pin!(self.wait())).await {
            Either::Left((result, _)) => result,
            Either::Right(_) => Err(canceled()),
        }
    }

    /// For the moments when a build can end.
    fn check(&self) -> Result<(), Failure> {
        if self.is_set.get() { Err(canceled()) } else { Ok(()) }
    }
}

fn canceled() -> Failure {
    let message = "the build was canceled".into();
    Failure { status: 500, message, is_stopped: true, ..Failure::default() }
}

/// The client reads the answer for as long as this exists.
struct Client(Rc<Stop>);

impl Drop for Client {
    fn drop(&mut self) {
        self.0.set();
    }
}

/// Something that only exists during a build.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Thing {
    Container(String),
    Volume(String),
    /// Images are not in the journal, because the engine recognises them. See `Cache::restore`.
    Image(String),
}

/// Everything of that kind. The journal knows it before it exists, so nothing stays behind when
/// Chrome is killed.
struct Temporary<H: Host> {
    engine: Engine<H>,
    id: String,
    things: RefCell<Vec<Thing>>,
    /// The records of the cache, and the images, that nobody may remove at the moment.
    held: RefCell<Vec<String>>,
}

impl<H: Host> Temporary<H> {
    fn note(&self, thing: Thing) -> Result<()> {
        let mut things = self.things.borrow_mut();
        let is_image = matches!(thing, Thing::Image(_));
        things.push(thing);
        if is_image { Ok(()) } else { self.engine.save(BUILD, &self.id, &*things) }
    }

    fn new_volume(&self) -> Result<String> {
        let volume = self.engine.new_id();
        self.note(Thing::Volume(volume.clone()))?;
        Ok(volume)
    }

    fn hold(&self, id: &str) {
        self.engine.cache.hold(id);
        self.held.borrow_mut().push(id.into());
    }

    /// Removes something before the build is over.
    async fn remove(&self, thing: &Thing) {
        self.engine.remove_thing(thing).await;
        self.keep(thing);
    }

    /// From now on, it belongs to somebody else.
    fn keep(&self, thing: &Thing) {
        self.things.borrow_mut().retain(|other| other != thing);
    }

    async fn remove_all(&self) {
        for id in self.held.take() {
            self.engine.cache.release(&id);
        }
        self.engine.remove_things(&self.id, self.things.take()).await;
    }
}

impl<H: Host> Engine<H> {
    async fn remove_thing(&self, thing: &Thing) {
        let runtime = self.host.runtime();
        let result = match thing {
            Thing::Container(id) => runtime.remove(id).await.map_err(ApiError::from),
            Thing::Volume(name) => runtime.remove_volume(name).await.map_err(ApiError::from),
            Thing::Image(id) => self.host.images().remove(id).await.map(drop).map_err(failed),
        };
        if let Err(error) = result
            && error.status != 404
        {
            self.host.warn(&format!("A build could not clean up: {}", error.message));
        }
    }

    /// `id` is that of the build.
    async fn remove_things(&self, id: &str, mut things: Vec<Thing>) {
        // Containers need the others.
        things.sort_by_key(|thing| !matches!(thing, Thing::Container(_)));
        for thing in &things {
            self.remove_thing(thing).await;
        }
        self.forget(BUILD, id);
    }

    /// Chrome was killed during these builds. Removes what is left of them.
    pub(crate) fn forget_builds(&self, builds: Vec<(String, Vec<Thing>)>, images: Vec<String>) {
        let engine = self.clone();
        self.spawn(async move {
            for (id, mut things) in builds {
                things.retain(|thing| match thing {
                    Thing::Volume(name) => !engine.cache.has_volume(name),
                    _ => true,
                });
                engine.remove_things(&id, things).await;
            }
            for image in images {
                engine.remove_thing(&Thing::Image(image)).await;
            }
        });
    }

    /// Starts a build. The status of the answer tells whether the Dockerfile could be read, unless
    /// the client gets `News`: then even that is in the text.
    async fn start_build(
        &self,
        order: Order,
        format: Format,
        id: Option<String>,
    ) -> Result<Response> {
        let stop = Rc::new(Stop::default());
        let client = Client(stop.clone());
        let (lines, body) = mpsc::unbounded();
        let (ready, is_ready) = oneshot::channel();
        let engine = self.clone();
        let id = id.map(|id| (self.owner(), id));
        let what = match order.names.first() {
            Some(name) => format!("Building {}", name.short()),
            None => "Building an image".into(),
        };
        let working = self.begin_work(what);
        self.spawn(async move {
            let _working = working;
            if let Some(id) = &id {
                engine.cache.builds.borrow_mut().insert(id.clone(), stop.clone());
            }
            let output = Rc::new(Output::new(format, lines));
            let temporary = Rc::new(Temporary {
                id: engine.new_id(),
                engine: engine.clone(),
                things: RefCell::default(),
                held: RefCell::default(),
            });
            let mut ready = Some(ready);
            let mut is_ready = || {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Ok(()));
                }
            };
            if format == Format::News {
                is_ready();
            }
            let result = build(order, &output, &stop, &temporary, &mut is_ready).await;
            match (result, ready) {
                (Ok(Done::Image(image, names)), _) => output.succeeded(&image, &names),
                (Ok(Done::Checked), _) => output.checked(),
                (Err(failure), None) => output.ended(&failure),
                (Err(failure), Some(ready)) => {
                    let message = output.explain(&failure);
                    let _ = ready.send(Err(ApiError { status: failure.status, message }));
                }
            }
            if let Some(id) = &id {
                engine.cache.builds.borrow_mut().remove(id);
            }
            // The client does not have to wait for the rest.
            drop(output);
            temporary.remove_all().await;
        });
        is_ready.await.expect("a task always runs to its end")?;
        let body = body.map(move |line| {
            // It belongs to the answer.
            let _ = &client;
            Ok(line)
        });
        Ok(Response::stream(200, JSON, body.boxed_local()))
    }
}

/// Builds an image. `is_ready` is called as soon as the Dockerfile makes sense.
async fn build<H: Host>(
    mut order: Order,
    output: &Rc<Output>,
    stop: &Rc<Stop>,
    temporary: &Rc<Temporary<H>>,
    is_ready: &mut impl FnMut(),
) -> Result<Done, Failure> {
    let engine = temporary.engine.clone();
    let started = engine.unique_time();
    let folder = std::mem::replace(&mut order.context, Folder::Nothing);
    let root = match &folder {
        Folder::At(_, path) => path.trim_end_matches('/').to_owned(),
        _ => String::new(),
    };
    let context = open(temporary, folder).await?;
    let (file, text) = read_dockerfile(&context, &order.dockerfile).await?;
    // Messages name it from the context on, if it is in there.
    let inner = file.strip_prefix(&root).and_then(|rest| rest.strip_prefix('/'));
    output.dockerfile(inner.unwrap_or(file), &text);
    let dockerfile = Dockerfile::parse(&text)?;
    let has_file = matches!(order.dockerfile, Text::File(_));
    let ignored = read_ignored(&context, has_file.then_some(file)).await?;
    let mut contexts = BTreeMap::new();
    for (name, folder) in std::mem::take(&mut order.contexts) {
        let files = open(temporary, folder).await?;
        let ignored = read_ignored(&files, None).await?;
        contexts.insert(name, Rc::new(files.ignore(ignored)));
    }
    let options = order.options.clone();
    let mut planner = Planner::new(&dockerfile, &options)?;
    is_ready();

    let mut images = Vec::new();
    loop {
        stop.check()?;
        let missing = planner.missing();
        if missing.is_empty() {
            break;
        }
        if order.only_checks {
            let found = missing.iter().map(|(_, base)| find_config(&engine, &order, base));
            let found = stop.or(async { Ok(join_all(found).await) }).await?;
            for ((index, base), config) in missing.iter().zip(found) {
                match config.map_err(|error| planner.image_error(base, &error.message))? {
                    Some(config) => planner.provide(*index, config, &base.text)?,
                    None => planner.guess(*index)?,
                }
            }
            continue;
        }
        let found = missing.iter().map(|(_, base)| find_image(&engine, &order, base, output));
        let found = stop.or(async { Ok(join_all(found).await) }).await?;
        for ((index, base), image) in missing.iter().zip(found) {
            let image = image.map_err(|error| planner.image_error(base, &error.message))?;
            temporary.hold(image.id());
            engine.note_last_use(kept::image_key(image.id()));
            let config: Image = serde_json::from_str(&image.image.config)
                .map_err(|error| planner.image_error(base, &format!("invalid config: {error}")))?;
            planner.provide(*index, config, &title(base, &image))?;
            images.resize(images.len().max(index + 1), None);
            images[*index] = Some(image);
        }
    }
    let plan = planner.finish(&ignored)?;
    check_chains(&plan)?;
    output.warnings(&plan.warnings);
    if order.only_checks {
        return Ok(Done::Checked);
    }
    output.plan(&plan);

    let build = Rc::new(Build {
        engine: engine.clone(),
        order,
        images,
        context: Rc::new(context.ignore(ignored)),
        contexts,
        output: output.clone(),
        stop: stop.clone(),
        temporary: temporary.clone(),
        started,
        states: RefCell::default(),
        downloads: RefCell::default(),
        plan,
    });
    let result = build.state(build.plan.result).await;
    // They have the build, and the build has them.
    build.states.borrow_mut().clear();
    build.downloads.borrow_mut().clear();
    let layers = &result?.layers;

    let exporting = engine.now();
    let config = with_layers(build.plan.image.clone(), layers);
    let config = serde_json::to_string(&config).expect("a config is always valid JSON");
    let image = engine.host.images().add_image(&config).await.map_err(failed)?;
    let image = engine.mark_image(engine.keep_image(image).0).await?;
    engine.note_build(image.id());
    let mut names = Vec::new();
    for name in &build.order.names {
        engine.name_image(image.id(), name).await?;
        names.push(name.short());
    }
    output.exported(image.id(), &build.order.names, exporting, engine.now());
    Ok(Done::Image(image.id().into(), names))
}

fn check_chains(plan: &Plan) -> Result<(), Failure> {
    let mut lengths: Vec<usize> = Vec::new();
    for step in &plan.steps {
        let before = step.inputs().into_iter().map(|input| match input {
            State::Step(index) => lengths[index],
            _ => 0,
        });
        let length = before.max().unwrap_or(0) + 1;
        if length > LONGEST_CHAIN {
            let message = format!("max depth exceeded: more than {LONGEST_CHAIN} steps in a row");
            let failure = Failure::from(ApiError::invalid(message));
            return Err(Failure { lines: Some(step.lines), ..failure });
        }
        lengths.push(length);
    }
    Ok(())
}

/// Makes the files of a folder available.
async fn open<H: Host>(temporary: &Temporary<H>, folder: Folder) -> Result<Files<H>> {
    let engine = temporary.engine.clone();
    let (place, path) = match folder {
        Folder::At(place, path) => {
            // The path can lead through links. Only below it, they cannot lead out.
            let all = Files::context(engine.clone(), place.clone(), "/");
            let real = all.resolve(&path).await?;
            if !all.stat(&real).await?.is_some_and(|info| info.is_folder()) {
                return Err(ApiError::invalid(format!(
                    "unable to prepare context: path {path:?} not found"
                )));
            }
            (place, real)
        }
        Folder::Nothing => {
            let archive = stream::iter([Ok(tar::END.to_vec())]).boxed_local();
            return Box::pin(open(temporary, Folder::Archive(archive))).await;
        }
        Folder::Archive(archive) => {
            let place = Place::Volume(temporary.new_volume()?);
            let archive = crate::compression::decompress(archive);
            let written =
                engine.host.runtime().write_files(&place, "/", archive, false, false).await;
            written.map_err(|error| {
                ApiError::invalid(format!("cannot read the build context: {}", error.message()))
            })?;
            (place, "/".into())
        }
    };
    Ok(Files::context(engine, place, &path))
}

/// Finds the Dockerfile. Returns its name and its text.
async fn read_dockerfile<'a, H: Host>(
    context: &Files<H>,
    dockerfile: &'a Text,
) -> Result<(&'a str, String)> {
    const USUAL: &str = "Dockerfile";
    let name = match dockerfile {
        Text::Inline(text) => return Ok((USUAL, text.clone())),
        Text::File(name) if name.is_empty() => USUAL,
        Text::File(name) => name,
    };
    let text = match context.outer_text(name).await? {
        // As in Docker, for people with a Mac.
        None if name == USUAL => context.outer_text("dockerfile").await?,
        text => text,
    };
    let text = text.ok_or_else(|| {
        ApiError::invalid(format!(
            "failed to read dockerfile: open {name}: no such file or directory"
        ))
    })?;
    if text.trim().is_empty() {
        return Err(ApiError::invalid(format!("the Dockerfile ({name}) cannot be empty")));
    }
    Ok((name, text))
}

/// What the context leaves out. A Dockerfile can have a list of its own, which is next to it.
async fn read_ignored<H: Host>(context: &Files<H>, dockerfile: Option<&str>) -> Result<Patterns> {
    const NAME: &str = ".dockerignore";
    let own = dockerfile.map(|dockerfile| format!("{dockerfile}{NAME}"));
    for name in own.iter().map(String::as_str).chain([NAME]) {
        if let Some(text) = context.outer_text(name).await? {
            return Patterns::from_file(&text)
                .map_err(|error| ApiError::invalid(format!("{name}: {error}")));
        }
    }
    Ok(Patterns::default())
}

/// Finds a base image here, or downloads it.
async fn find_image<H: Host>(
    engine: &Engine<H>,
    order: &Order,
    base: &BaseImage,
    output: &Output,
) -> Result<Rc<StoredImage>> {
    let platform = base.platform.to_string();
    let found = engine.image_for(&base.text, Some(&platform));
    // Somebody can have built it here.
    let other = engine.image(&base.text).ok().filter(|_| base.is_any);
    let other = other.filter(|image| engine.can_run(&image.file.architecture));
    let found = match other.clone() {
        Some(other) if is_digest(&base.text) => Ok(other),
        _ => found,
    };
    // No registry knows an image by its ID.
    if is_digest(&base.text) || (found.is_ok() && !order.pulls) {
        return found;
    }
    let wanted = wanted(engine, order, base);
    output.pull_started(base, engine.now());
    let report = |progress: PullProgress| output.pull(base, &progress, engine.now());
    let pulled = engine.fetch_image(&wanted, &report, &|_| ()).await;
    if let (Err(_), Some(other)) = (&pulled, other) {
        output.pull_ended(base, engine.now(), None);
        return Ok(other);
    }
    let message = pulled.as_ref().err().map(|error| error.message());
    output.pull_ended(base, engine.now(), message.as_deref());
    let (image, _) = pulled.map_err(failed)?;
    let attributes = image.event_attributes(base.name.short_repository());
    engine.emit(&engine.owner(), "image", "pull", &base.name.short(), attributes);
    Ok(image)
}

fn wanted<H: Host>(engine: &Engine<H>, order: &Order, base: &BaseImage) -> Wanted {
    let name = base.name.to_string();
    let login = order.logins.iter().find(|(start, _)| name.starts_with(start.as_str()));
    let login = login.map(|(_, login)| login.clone());
    let platforms = match base.is_any {
        true => engine.machine.platforms.clone(),
        false => vec![base.platform.to_string()],
    };
    Wanted { name: base.name.clone(), platforms, login }
}

/// What a check has to know about a base image. It does not download the image for that, because
/// editors check while somebody types. `None` if no registry says anything at the moment.
async fn find_config<H: Host>(
    engine: &Engine<H>,
    order: &Order,
    base: &BaseImage,
) -> Result<Option<Image>> {
    let read = |config: &str| {
        serde_json::from_str(config)
            .map(Some)
            .map_err(|error| ApiError::invalid(format!("invalid config: {error}")))
    };
    let platform = base.platform.to_string();
    // An ID names one image, whatever it is for.
    let is_free = base.is_any && is_digest(&base.text);
    let platform = if is_free { None } else { Some(&*platform) };
    let found = engine.image_for(&base.text, platform);
    if is_digest(&base.text) || found.is_ok() {
        return read(&found?.image.config);
    }
    let wanted = wanted(engine, order, base);
    let look = async |login| {
        let request = engine.pull_request(&wanted, login);
        if let Some(config) = engine.cache.known_config(&request, engine.now()) {
            return Ok(config);
        }
        let config = engine.host.images().look(&request).await?.config;
        engine.cache.keep_config(&request, engine.now(), &config);
        Ok(config)
    };
    let given = wanted.login.clone();
    let image = ForImage { name: &wanted.name, write: false, given, is_silent: true };
    match engine.with_login(image, &|_| (), look).await {
        Ok(config) => read(&config),
        Err(ImageError::Failed(_) | ImageError::Unsupported(_)) => Ok(None),
        Err(error) => Err(failed(error)),
    }
}

/// The complete name of a base image, with its digest if it is from a registry.
fn title(base: &BaseImage, image: &StoredImage) -> String {
    if is_digest(&base.text) {
        return base.text.clone();
    }
    let name = base.name.to_string();
    let start = format!("{}@", base.name.repository);
    let digest = image.image.digests.iter().find_map(|digest| digest.strip_prefix(&start));
    match digest {
        Some(digest) if !name.contains('@') => format!("{name}@{digest}"),
        _ => name,
    }
}

/// Puts the layers into the config of an image, with the times when they were made. An image that
/// comes from the cache alone has the same config again, and so the same ID.
fn with_layers(mut image: Image, layers: &[Rc<steps::Made>]) -> Image {
    let digests = layers.iter().map(|made| made.layer.digest.clone());
    image.rootfs.diff_ids = digests.collect();
    let has_layer = |line: &&History| !line.empty_layer;
    let lines = image.history.iter().filter(has_layer).count();
    // Some old images do not tell where all of their layers come from.
    let mut missing = lines.saturating_sub(layers.len());
    for line in image.history.iter_mut().filter(|line| !line.empty_layer) {
        line.empty_layer = missing > 0;
        missing = missing.saturating_sub(1);
    }
    let comment = String::from("buildkit.exporter.image.v0");
    let others = layers
        .iter()
        .skip(lines)
        .map(|_| History { comment: comment.clone(), ..History::default() });
    image.history.extend(others);

    let with_layer = image.history.iter_mut().filter(|line| !line.empty_layer);
    for (line, made) in with_layer.zip(layers) {
        if let (true, Some((_, created))) = (line.created.is_empty(), &made.step) {
            line.created = created.json();
        }
    }
    // Other lines get the time of the layer before them, and the first ones that of the first new
    // layer.
    let first_new = image.history.iter().position(|line| line.created.is_empty());
    let mut created = (image.history.iter().skip(first_new.unwrap_or(0)))
        .find(|line| !line.created.is_empty())
        .or(image.history.iter().rfind(|line| !line.created.is_empty()))
        .map(|line| line.created.clone())
        .unwrap_or_default();
    let mut is_after_new = false;
    for line in &mut image.history {
        if line.created.is_empty() {
            line.created = created.clone();
            is_after_new = true;
        } else if is_after_new {
            created = line.created.clone();
        }
    }
    image.created = image.history.last().map(|line| line.created.clone()).unwrap_or_default();
    image
}
