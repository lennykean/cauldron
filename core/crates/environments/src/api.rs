//! Answers the requests below `/cauldron/v1/environments`, which `docs/docker-api.md` describes.

use crate::create::{self, Clone, How, Site};
use crate::needs::{Given, NOWHERE, look};
use crate::owners::{self, Owners};
use crate::records::{Records, STORE};
use crate::rows::Rows;
use crate::states::{self, Ends};
use crate::work::Work;
use crate::{change, changes, helper, left, list, names, rename, replaced, templates, words};
use futures::future::{FutureExt, LocalBoxFuture};
use futures::lock::Mutex;
use serde_json::json;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};
use wci_api::containers::ContainerState;
use wci_api::environments::{
    Ask, Changes, Container, Create, Environment, IfMissing, LABEL, LeftBy, LeftData, LookAt, Need,
    NeedState, Open, Rebuild, Rename, Rm, Source, Stop, Why,
};
use wci_api::image_name::ImageName;
use wci_api::projects::Reference;
use wci_compose::api::World;
use wci_compose::api::answer::{self, Failure};
use wci_compose::api::list::list as answer_with;
use wci_compose::api::operations::{Answers, Operations, Settings, Turn, Watches};
use wci_compose::api::route::Route;
use wci_compose::docker::{self, Client};
use wci_compose::run::labels::PROJECT;
use wci_compose::run::report::{Context, INTERRUPTED, Interrupts};
use wci_core::{ApiError, Engine, Extension, Host, Keep, Request, Response, Returns, Trial};

/// How many requests of an operation can change something at the same time.
const PARALLEL: usize = 8;

/// What `create` can take the files from.
const SOURCES: [&str; 5] = ["git", "folder", "image", "template", "volume"];

/// Of what somebody leaves out when they upload a folder, at most this many entries are kept, with
/// this many bytes.
const LEFT_OUT: (usize, usize) = (50, 4096);
/// Longer than any sum of a file.
const LONGEST_MARK: usize = 128;

/// Makes environments, and takes care of them.
#[derive(Default)]
pub struct Environments {
    known: Rc<Known>,
    /// Whether this goes on where the engine stopped the last time. All requests wait for that, so
    /// nobody sees a project that is off and comes back a moment later.
    has_begun: Mutex<bool>,
}

/// What no label says.
#[derive(Default)]
pub struct Known {
    /// The names of environments take the place of those of projects.
    pub operations: Rc<Operations>,
    pub records: Records,
    pub ends: Ends,
    /// Operations that go on, but end as soon as another one begins for the same environment.
    waiting: RefCell<BTreeMap<String, Interrupts>>,
    /// The containers of environments that something happens to.
    rows: RefCell<BTreeMap<String, Weak<Rows>>>,
}

impl Known {
    /// An operation does not need its turn any more.
    pub fn leave(&self, name: &str, interrupts: &Interrupts) {
        self.waiting.borrow_mut().insert(name.into(), interrupts.clone());
    }

    /// Whether something happens to the containers of an environment.
    pub fn has_rows(&self, name: &str) -> bool {
        self.rows.borrow().get(name).is_some_and(|rows| rows.strong_count() > 0)
    }

    /// The list of the containers of an environment. All operations that go on have the same one. If
    /// there is none, the new one is empty.
    pub fn rows(self: &Rc<Self>, docker: &Client, name: &str) -> Rc<Rows> {
        if let Some(rows) = self.rows.borrow().get(name).and_then(Weak::upgrade) {
            return rows;
        }
        let rows = Rows::new(docker.clone());
        let (known, own) = (Rc::downgrade(self), name.to_string());
        rows.listen(move |rows| {
            let Some(known) = known.upgrade() else { return };
            let texts = |rows: &[Container]| -> Vec<_> {
                rows.iter().map(|row| (row.state, row.text.clone())).collect()
            };
            let before = texts(&known.records.get(&own).containers);
            known.records.change(&own, |record| record.containers = rows.to_vec());
            if before != texts(rows) {
                known.operations.note_change();
            }
        });
        self.rows.borrow_mut().insert(name.into(), Rc::downgrade(&rows));
        rows
    }
}

impl<H: Host> Extension<H> for Environments {
    fn request(
        self: Rc<Self>,
        engine: Engine<H>,
        request: Request,
    ) -> LocalBoxFuture<'static, Response> {
        let world = World::of_engine(engine.clone());
        async move {
            let owners = owners::in_engine(engine.clone());
            let (keep, returns) = (engine.keeper(STORE), Rc::new(engine.clone()));
            let headers = request.headers.clone();
            match world.for_request(&headers) {
                Ok(world) => {
                    let requests = Requests { all: self, world, headers, keep, returns, owners };
                    let answer = requests.route(request).await;
                    answer.unwrap_or_else(Response::from)
                }
                Err(failure) => failure.into(),
            }
        }
        .boxed_local()
    }

    fn doing(&self) -> Option<String> {
        let (command, project) = self.known.operations.active()?;
        Some(match command {
            "create" => format!("{project} is being made"),
            "open" => format!("{project} is starting"),
            "rebuild" => format!("{project} is being rebuilt"),
            "rm" => format!("{project} is being removed"),
            "stop" => format!("{project} is stopping"),
            "rename" => format!("{project} is being renamed"),
            _ => format!("{project} is busy"),
        })
    }
}

/// Answers one request.
struct Requests {
    all: Rc<Environments>,
    /// Everything that people see.
    world: World,
    headers: BTreeMap<String, String>,
    keep: Rc<dyn Keep>,
    returns: Rc<dyn Returns>,
    owners: Rc<dyn Owners>,
}

/// Who wants an environment to run.
enum Who {
    Person,
    /// It ran when the engine stopped.
    Engine(Trial),
}

impl Requests {
    /// The first request after the engine has started brings everything back that ran before.
    async fn begin(&self) -> answer::Result<()> {
        let mut has_begun = self.all.has_begun.lock().await;
        if std::mem::replace(&mut *has_begun, true) {
            return Ok(());
        }
        let known = &self.all.known;
        known.records.read(&*self.keep).await;
        tidy(&self.world.docker, &*self.owners).await?;
        let coming_back = self.coming_back().await;
        if coming_back.is_empty() {
            return Ok(());
        }
        let Some(trial) = self.returns.begin() else {
            return self.hold_back(&coming_back).await;
        };
        for name in coming_back {
            let was_busy = known.records.get(&name).is_busy;
            let open = async move |work: &Work, environment: Environment| {
                change::open_again(work, environment, was_busy).await
            };
            // Somebody can have removed it with Docker's commands. Then there is nothing to do, and
            // otherwise its operation says what is wrong.
            let _ = self.change("open", Turn::Next, Who::Engine(trial.clone()), &name, open).await;
        }
        Ok(())
    }

    /// Leaves them off, and says why.
    async fn hold_back(&self, names: &[String]) -> answer::Result<()> {
        let (docker, known) = (&self.world.docker, &self.all.known);
        let mut projects = states::of_projects(docker).await?;
        for name in names {
            known.records.change(name, |record| record.comes_back = false);
            let own = list::find(docker, known, name).await.ok().and_then(|it| it.container);
            let others = projects.remove(name).unwrap_or_default();
            let ids = others.into_iter().map(|details| details.id).chain(own);
            ids.for_each(|id| self.returns.hold_back(&id));
        }
        known.records.write(&*self.keep).await;
        Ok(())
    }

    /// What ran when the engine ended. If the container to work in was gone or did not run any more,
    /// nobody wants it back, whoever has stopped it and however. If there was none yet, or the engine
    /// has ended in the middle of a start, it goes on with that.
    async fn coming_back(&self) -> Vec<String> {
        let known = &self.all.known;
        for environment in list::all(&self.world.docker, known).await.unwrap_or_default() {
            let (name, record) = (&environment.name, known.records.get(&environment.name));
            let Some(off) = environment.off.filter(|_| !record.is_busy) else {
                continue;
            };
            // Somebody can also have started it with Docker's commands.
            let ran = off.why == Why::Engine && off.error.is_none();
            if ran != record.comes_back {
                known.records.change(name, |record| record.comes_back = ran);
            }
        }
        known.records.coming_back()
    }

    async fn route(self, request: Request) -> answer::Result<Response> {
        let known = &self.all.known;
        self.begin().await?;
        let route = Route::new("environments", request);
        match (route.method.as_str(), &route.parts()[..]) {
            ("GET", []) => self.list(route.goes_on()).await,
            ("GET", ["sources"]) => Ok(answer::json(200, &SOURCES)),
            ("GET", ["templates"]) => Ok(answer::json(200, &templates::all())),
            (_, ["operations", ..]) => {
                known.operations.request(self.world.docker.clone(), route).await
            }
            ("POST", ["look"]) => self.look(route.read().await?).await,
            ("POST", ["left"]) => {
                let LeftBy { name, from } = route.read().await?;
                Ok(answer::json(200, &self.left(&name, &from).await?))
            }
            ("POST", ["create"]) => self.create(route.read().await?).await,
            ("POST", ["open"]) => {
                let Open { name, login, if_missing, containers, work: works, take, made_up } =
                    route.read().await?;
                self.owners.keep(&name, made_up)?;
                for volume in &take {
                    self.owners.take(&name, volume)?;
                }
                if !containers.is_empty() {
                    let start = async move |work: &Work, environment: Environment| {
                        create::start_some(work, environment, containers).await
                    };
                    // It does not matter what else goes on.
                    return self.change("open", Turn::Any, Who::Person, &name, start).await;
                }
                if works {
                    self.can_work(&name).await?;
                }
                let open = async move |work: &Work, environment: Environment| {
                    if works && environment.files_gone {
                        return Err(docker::failure(words::files_gone(&environment.name)));
                    }
                    if works {
                        work.known.records.change(&work.name, |record| record.runs_only = false);
                    }
                    change::open(work, environment, login, if_missing).await
                };
                self.change("open", Turn::Next, Who::Person, &name, open).await
            }
            ("POST", ["stop"]) => {
                let Stop { name } = route.read().await?;
                let stop = async |work: &Work, environment: Environment| {
                    change::stop(work, environment).await.map(|()| 0)
                };
                self.change("stop", Turn::First, Who::Person, &name, stop).await
            }
            ("POST", ["rebuild"]) => {
                let request: Rebuild = route.read().await?;
                let if_missing = request.if_missing;
                if request.configuration.is_some() || request.service.is_some() {
                    return Err(Failure::unsupported(
                        "`rebuild` cannot choose a file or a service yet, only make the same container again",
                    ));
                }
                let how = if request.no_cache { How::Anew } else { How::Rebuild };
                let rebuild = async move |work: &Work, environment: Environment| {
                    if environment.service.is_some() {
                        return Err(docker::failure(words::belongs_to_compose(&environment.name)));
                    }
                    if environment.files_gone {
                        return Err(docker::failure(words::files_gone(&environment.name)));
                    }
                    create::set_up(work, Site::of(&environment), how, false, if_missing, None).await
                };
                self.change("rebuild", Turn::First, Who::Person, &request.name, rebuild).await
            }
            ("POST", ["rename"]) => {
                let Rename { name, to } = route.read().await?;
                if !names::is_valid(&to) {
                    return Err(Failure::invalid(words::invalid_name(&to)));
                }
                let mut taken = list::taken(&self.world.docker, known, None).await?;
                taken.extend(self.owners.names());
                if taken.contains(&to) {
                    return Err(Failure::invalid(words::is_taken(&to)));
                }
                let own = Rc::new(self);
                let next = own.clone();
                let rename = async move |work: &Work, environment: Environment| {
                    let ran = environment.state == Some(ContainerState::Running);
                    rename::rename(work, environment, &to).await?;
                    if ran {
                        // Its row says how that goes, and nobody has to wait for it here.
                        let open = async |work: &Work, environment: Environment| {
                            change::open(work, environment, None, IfMissing::default()).await
                        };
                        let opened = next.change("open", Turn::Next, Who::Person, &to, open).await;
                        opened.map_err(|failure| docker::failure(failure.refusal.message))?;
                    }
                    Ok(0)
                };
                own.change("rename", Turn::First, Who::Person, &name, rename).await
            }
            ("POST", ["ask"]) => {
                let Ask { name, need } = route.read().await?;
                Ok(answer::json(200, &self.ask(&name, &need).await?))
            }
            ("POST", ["changes"]) => {
                let Changes { name } = route.read().await?;
                let environment = list::find(&self.world.docker, known, &name).await?;
                let state = changes::inspect(&*self.owners, &self.world.docker, &environment).await;
                Ok(answer::json(200, &state))
            }
            ("POST", ["rm"]) => {
                let Rm { name, volumes, files, seen } = route.read().await?;
                if seen.is_some() && (!files || volumes) {
                    return Err(Failure::invalid(
                        "`seen` can only be used with `files: true` and without `volumes: true`",
                    ));
                }
                let person = self.world.docker.clone();
                let remove = async move |work: &Work, environment: Environment| {
                    // The project cannot see them. The question before this asks Git, and the answer
                    // to it can come sooner than Git's.
                    if let Some(volume) = environment.volume.as_ref().filter(|_| files || volumes) {
                        helper::remove_readers(&person, volume).await?;
                    }
                    if files && !volumes {
                        return change::remove_with_files(work, &person, environment, seen)
                            .await
                            .map(|()| 0);
                    }
                    change::remove(work, environment, volumes).await.map(|()| 0)
                };
                self.change("rm", Turn::First, Who::Person, &name, remove).await
            }
            _ => Err(route.unknown("environments")),
        }
    }

    /// Asks the person for one thing that a project has none of. Nothing starts because of that. What
    /// runs in the container to work in has it from then on, and the others when they start again.
    async fn ask(&self, name: &str, need: &str) -> answer::Result<Need> {
        let known = &self.all.known;
        let unknown = || ApiError::not_found(words::no_need(name, need));
        let find = |needs: &[Need]| needs.iter().find(|it| it.name == need).cloned();
        let mut asked = [find(&known.records.get(name).needs).ok_or_else(unknown)?];
        self.owners.look_for(name, &mut asked).await;
        if matches!(asked[0].state, NeedState::Missing | NeedState::Offered) {
            self.owners.ask_for(name, &asked, None).await?;
            self.owners.look_for(name, &mut asked).await;
        }
        let [asked] = asked;
        known.records.change(name, |record| {
            if asked.state == NeedState::Allowed {
                record.skipped.retain(|skipped| skipped != need);
            }
            if let Some(old) = record.needs.iter_mut().find(|it| it.name == need) {
                *old = asked.clone();
            }
        });
        // Compose in the project has to know it, too.
        self.owners.keep_needs(name, &known.records.get(name).needs);
        known.operations.note_change();
        known.records.write(&*self.keep).await;
        Ok(asked)
    }

    async fn list(&self, goes_on: bool) -> answer::Result<Response> {
        let filters = json!({
            "type": ["container", "volume"],
            "event": [
                "create", "start", "die", "stop", "pause", "unpause", "rename", "destroy",
                "health_status",
            ],
        });
        let (docker, known) = (self.world.docker.clone(), self.all.known.clone());
        let client = docker.clone();
        let make = move || {
            let (docker, known) = (client.clone(), known.clone());
            async move { list::all(&docker, &known).await }
        };
        let operations = self.all.known.operations.clone();
        answer_with(docker, operations, filters, goes_on, make).await
    }

    /// Whether a project that only runs can get a container to work in. Its operation could not say it:
    /// it does not see the containers of others.
    async fn can_work(&self, name: &str) -> answer::Result<()> {
        let docker = &self.world.docker;
        let own = words::container(name);
        if !list::find(docker, &self.all.known, name).await?.runs_only {
            return Ok(());
        }
        match docker.container(&own).await {
            Ok(_) => Err(Failure::invalid(words::is_taken(&own))),
            Err(error) if docker::is_missing(&error) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// It changes nothing.
    async fn look(&self, request: LookAt) -> answer::Result<Response> {
        let look = match request.name {
            Some(name) => {
                let docker = &self.world.docker;
                let environment = list::find(docker, &self.all.known, &name).await?;
                let Some(volume) = &environment.volume else {
                    return Err(Failure::invalid(words::no_files(&name)));
                };
                let world = self.world_of(&environment, "look").await?;
                let reference = Reference {
                    volume: Some(volume.clone()),
                    folder: "/".into(),
                    ..Reference::default()
                };
                let place = world.places.place(&world.docker, &reference).await?;
                look(&*place, &environment.volume_path).await
            }
            None => look(&Given::new(request.files), NOWHERE).await,
        };
        Ok(answer::json(200, &look))
    }

    async fn left(&self, name: &str, from: &Source) -> answer::Result<Option<LeftData>> {
        let docker = &self.world.docker;
        let all = left::all(docker, &*self.owners).await?;
        let mut taken = list::taken(docker, &self.all.known, None).await?;
        taken.extend(self.owners.names());
        Ok(left::of(&all, name, from, taken))
    }

    async fn create(&self, request: Create) -> answer::Result<Response> {
        let Create {
            name,
            from,
            home,
            configuration,
            service,
            login,
            files_only,
            runs_only,
            if_missing,
        } = request;
        if runs_only && from.git.is_none() && from.folder.is_none() {
            // Without a container to work in, only a label of its volume says whose it is.
            return Err(Failure::invalid("`runsOnly` needs files from `git` or a `folder`"));
        }
        if configuration.is_some() || service.is_some() {
            return Err(Failure::unsupported(
                "`create` cannot take a `configuration` or a `service` yet",
            ));
        }
        check(&from)?;
        let clone = Clone::of(&from, login).map_err(Failure::invalid)?;
        // Without a login in the address.
        let source = match &clone {
            Some(clone) => Source {
                git: Some(clone.address.url.clone()),
                branch: clone.address.branch.clone(),
                path: clone.address.folder.clone(),
                ..Source::default()
            },
            None => from,
        };
        let docker = &self.world.docker;
        let known = self.all.known.clone();
        if let Some(volume) = &source.volume {
            docker.volume(volume).await?;
        }
        let wanted = match name.filter(|name| !name.is_empty()) {
            Some(name) if !names::is_valid(&name) => {
                return Err(Failure::invalid(words::invalid_name(&name)));
            }
            Some(name) => name,
            None => names::suggest(&source),
        };
        let mut taken = list::taken(docker, &known, source.volume.as_deref()).await?;
        taken.extend(self.owners.names());
        // Whoever only wants the files, or sends them, asks the person before anything runs.
        let asks = files_only || source.folder.is_some() || taken.contains(&wanted);
        let all = left::all(docker, &*self.owners).await?;
        let left = left::of(&all, &wanted, &source, taken.clone());
        let left = left.filter(|left| !asks && left.project == wanted);
        taken.extend(all.into_keys().filter(|name| *name != wanted));
        // From here to the draft, nobody else can take the name.
        let name = match &left {
            Some(left) if !left.is_same => left.free.clone(),
            _ => names::free(&wanted, &taken),
        };
        let world = self.owners.make(&name, source.volume.as_deref())?;
        let earlier = left.as_ref().filter(|left| left.is_same);
        for volume in earlier.iter().flat_map(|left| &left.volumes) {
            self.owners.take(&name, &volume.name)?;
        }
        let draft = Environment {
            name: name.clone(),
            folder: list::folder_of(&name, &source),
            // Files that are there already can be opened at once, while the rest gets on.
            volume: source.volume.clone(),
            volume_path: list::path_of(Some(&source)),
            source: Some(source.clone()),
            home: home.clone(),
            created: docker.now().milliseconds(),
            runs_only,
            ..Environment::default()
        };
        known.records.remove(&name);
        known.records.change(&name, |record| {
            record.draft = Some(draft);
            record.runs_only = runs_only;
        });
        let other = (name != wanted).then_some(wanted);
        self.start(
            world,
            "create",
            Turn::Next,
            Who::Person,
            &name.clone(),
            async move |work: &Work| {
                match (other, left) {
                    (Some(wanted), Some(_)) => {
                        work.context.info(words::left_by_others(&wanted, &name));
                    }
                    (Some(wanted), None) => work.context.info(words::taken(&wanted, &name)),
                    (None, Some(_)) => work.context.info(words::has_data(&name)),
                    (None, None) => {}
                }
                // Without its image, there is nothing that somebody could go on with.
                let is_over = source.image.is_some();
                let from = source.clone();
                let result =
                    create::create(work, source, home, clone, files_only, if_missing).await;
                if let (Ok(0), Some(volume)) = (&result, &from.volume) {
                    // Somebody has made it before, so it does not say yet whose files it has.
                    let own = list::find(&work.context.docker, &work.known, &name).await?;
                    let labels = Site::of(&own).labels(&name, &own.folder);
                    work.owners.take_in(&name, Some((volume, labels)), &[])?;
                }
                let is_nothing = match &result {
                    Ok(code) => *code == INTERRUPTED,
                    Err(_) => is_over,
                };
                if is_nothing && work.known.records.get(&name).draft.is_some() {
                    work.known.records.remove(&name);
                    // It has been given what an earlier one has left, and leaves it again.
                    left::leave(work, &from)?;
                }
                result
            },
        )
    }

    /// Runs a command for an environment that is there.
    async fn change(
        &self,
        command: &'static str,
        turn: Turn,
        who: Who,
        name: &str,
        change: impl AsyncFnOnce(&Work, Environment) -> docker::Result<i64> + 'static,
    ) -> answer::Result<Response> {
        let environment = list::find(&self.world.docker, &self.all.known, name).await?;
        let world = self.world_of(&environment, command).await?;
        self.start(world, command, turn, who, name, async move |work: &Work| {
            // An operation before this one can have changed it.
            let environment = list::find(&work.context.docker, &work.known, &work.name).await?;
            // If the label is in somebody's Compose file, the images are theirs.
            if environment.service.is_some() || !matches!(command, "open" | "rebuild") {
                return Box::pin(change(work, environment)).await;
            }
            let images = replaced::images(work).await?;
            let end = Box::pin(change(work, environment)).await;
            replaced::remove(work, &images).await;
            end
        })
    }

    /// The Docker for a command. Only the project's own things are there.
    async fn world_of(&self, environment: &Environment, command: &str) -> answer::Result<World> {
        let name = &*environment.name;
        if environment.service.is_some() {
            // Somebody else has made it.
            return Ok(self.world.clone());
        }
        if !matches!(command, "open" | "rebuild") {
            return Ok(self.owners.world(name).unwrap_or_else(|| self.world.clone()));
        }
        let docker = &self.world.docker;
        let mut containers = Vec::new();
        for label in [LABEL, PROJECT] {
            let own = docker.containers(&[(label, name.into())], true).await?;
            containers.extend(own.into_iter().map(|container| container.id));
        }
        let labels = Site::of(environment).labels(name, &environment.folder);
        let files = environment.volume.as_deref().map(|volume| (volume, labels));
        Ok(self.owners.take_in(name, files, &containers)?)
    }

    fn start(
        &self,
        world: World,
        command: &'static str,
        turn: Turn,
        who: Who,
        name: &str,
        change: impl AsyncFnOnce(&Work) -> docker::Result<i64> + 'static,
    ) -> answer::Result<Response> {
        let known = self.all.known.clone();
        if turn != Turn::Any
            && let Some(waiting) = known.waiting.borrow_mut().remove(name)
        {
            waiting.interrupt();
        }
        let settings = Settings {
            command,
            project: name.into(),
            turn,
            answers: Answers::Default,
            parallel: PARALLEL,
            shows_time: false,
            needs_client: false,
            watches: Watches::No,
        };
        let world = world.for_request(&self.headers)?;
        let (name, keep, places) = (name.to_string(), self.keep.clone(), world.places.clone());
        let (person, owners) = (self.world.docker.clone(), self.owners.clone());
        let docker = &world.docker;
        let operation = known.operations.clone().start(docker, settings, {
            move |context: Context| async move {
                let mut work = Work::new(name, context, known, keep, owners.clone(), places);
                let by_person = matches!(who, Who::Person);
                work.is_patient = !by_person;
                if let Who::Engine(trial) = who {
                    work.trial.replace(Some(trial));
                }
                match command {
                    "stop" => comes_back(&work, false),
                    "create" | "open" | "rebuild" if turn != Turn::Any => {
                        comes_back(&work, true);
                    }
                    _ => {}
                }
                let makes = matches!(command, "create" | "open" | "rebuild") && turn != Turn::Any;
                if makes && by_person {
                    work.known.records.change(&work.name, |record| record.is_busy = true);
                }
                // If the engine stops in the middle, somebody can still go on with it.
                work.known.records.write(&*work.keep).await;
                let result = change(&work).await;
                if makes || command == "stop" {
                    work.known.records.change(&work.name, |record| record.is_busy = false);
                }
                let error = result.as_ref().err().map(|error| error.message.clone());
                work.known.records.change(&work.name, |record| {
                    if let Some(draft) = &mut record.draft {
                        // After a restart, nobody knows the operation any more.
                        draft.operation = work.known.operations.newest(&work.name).map(|it| {
                            let ended = Some(work.context.docker.now().milliseconds());
                            wci_api::projects::Operation { ended, code: Some(1), error, ..it }
                        });
                    }
                });
                work.known.records.write(&*work.keep).await;
                if matches!(command, "create" | "rm")
                    && list::find(&person, &work.known, &work.name).await.is_err()
                    && let Err(error) = owners.remove(&work.name)
                {
                    work.context.warn(error.message);
                }
                result
            }
        });
        Ok(operation.watch(docker.clone(), None))
    }
}

/// Whether an environment runs again when the engine starts the next time.
fn comes_back(work: &Work, does: bool) {
    work.known.records.change(&work.name, |record| record.comes_back = does);
}

/// Exactly one source, and one that works.
fn check(source: &Source) -> answer::Result<()> {
    let given = [
        source.git.is_some(),
        source.folder.is_some(),
        source.template.is_some(),
        source.image.is_some(),
        source.volume.is_some(),
    ];
    if given.iter().filter(|is_given| **is_given).count() != 1 {
        return Err(Failure::invalid(
            "`from` needs exactly one of `git`, `folder`, `template`, `image` and `volume`",
        ));
    }
    if source.mark.as_ref().is_some_and(|mark| mark.len() > LONGEST_MARK) {
        return Err(Failure::invalid("`from.mark` is too long"));
    }
    let (count, bytes) = LEFT_OUT;
    let length: usize = source.left.iter().map(|it| it.path.len() + it.reason.len()).sum();
    if source.left.len() > count || length > bytes {
        return Err(Failure::invalid(format!(
            "`from.left` can have at most {count} entries and {bytes} bytes"
        )));
    }
    if let Some(id) = source.template.as_ref().filter(|id| templates::languages(id).is_none()) {
        return Err(Failure::invalid(words::no_template(id)));
    }
    if let Some(image) = source.image.as_ref().filter(|image| ImageName::parse(image).is_err()) {
        return Err(Failure::invalid(words::no_reference(image)));
    }
    Ok(())
}

/// If the engine stops while the files of an environment are on their way, some of them are missing,
/// and nobody could see that. So nothing stays of them.
async fn tidy(docker: &Client, owners: &dyn Owners) -> docker::Result<()> {
    for container in helper::all(docker, "").await? {
        let name = container.labels.get(helper::LABEL).cloned().unwrap_or_default();
        helper::remove(docker, &name).await?;
        owners.remove_files(&name).await?;
    }
    Ok(())
}
