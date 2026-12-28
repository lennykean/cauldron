//! Runs the other containers of a project, such as its database and its servers. Everything goes
//! through the commands for projects, so it is the same as if somebody types them.

use crate::asking::Asking;
use crate::create::Site;
use crate::left;
use crate::needs::{App, Mistake, Service, is_only_example};
use crate::rows::Rows;
use crate::states::{self, SLOWEST_START};
use crate::steps::Stage;
use crate::words;
use crate::work::Work;
use futures::future::{Either, join, pending, select};
use futures::stream::StreamExt;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_api::Time;
use wci_api::environments::{Missing, Problem, Starts, State, StepKind};
use wci_api::projects::{Build, Create, Kind, Level, Pull, Reference, Status, Up, Watch, What};
use wci_compose::api::Place;
use wci_compose::docker::{Result, cause};
use wci_compose::files::join as path_join;
use wci_compose::load::cauldron::NAME;
use wci_compose::run::labels::{PROJECT, SERVICE};
use wci_compose::run::report::Context;

/// How often to look at the containers, and at files that are missing.
const PAUSE: Duration = Duration::from_millis(500);

/// How long somebody waits for programs that are not ready.
const LONGEST: Duration = Duration::from_secs(300);

pub struct Services<'a> {
    pub work: &'a Work,
    pub site: &'a Site,
    pub rows: &'a Rc<Rows>,
    /// The container to work in, if it runs. It is in the networks of the others.
    pub own: Option<&'a str>,
    /// How the others call it.
    pub aliases: Vec<String>,
    /// When that has started.
    pub start: Option<u64>,
    /// The project is made of this, and not of files that are there.
    pub text: Option<String>,
    /// For what people have to bring along.
    pub asking: &'a Asking<'a>,
}

/// How a command has ended.
pub struct End {
    pub code: i64,
    pub error: Option<String>,
}

/// What to do with the containers of services.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Start {
    /// Those that are there stay as they are.
    Missing,
    /// Images are built from the newest files, and containers are replaced if their image or their
    /// settings have changed.
    Again,
    /// They are made, but do not start.
    Never,
}

/// How everything has ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Runs,
    /// The rows say why.
    Failed,
    Interrupted,
}

/// Runs a command for projects to its end, and shows what it does. `hear` gets it as well.
pub async fn command(
    work: &Work,
    rows: &Rows,
    name: &str,
    request: &impl Serialize,
    mut hear: impl AsyncFnMut(&What),
) -> End {
    let docker = &work.context.docker;
    let mut events = match docker.operate(&format!("projects/{name}"), request).await {
        Ok(events) => events,
        Err(error) => return End { code: 1, error: Some(cause(&error).into()) },
    };
    let mut operation = String::new();
    let mut is_ending = false;
    loop {
        // Nobody can interrupt what has not begun, and once is enough.
        let can_end = !is_ending && !operation.is_empty();
        let interrupted = async {
            match can_end {
                true => work.context.interrupts.reached(1).await,
                false => pending().await,
            }
        };
        let event = match select(events.next(), pin!(interrupted)).await {
            Either::Left((event, _)) => event,
            Either::Right(_) => {
                is_ending = true;
                let _ = docker.interrupt("projects", &operation).await;
                continue;
            }
        };
        let what = match event {
            Some(Ok(event)) => event.what,
            Some(Err(error)) => return End { code: 1, error: Some(error.message) },
            None => return End { code: 1, error: None },
        };
        match what {
            What::Operation { id, .. } => operation = id,
            What::End { code, error } => return End { code, error },
            // It is about flags that nobody has typed.
            What::Message { level: Level::Info, .. } => {}
            what => {
                rows.notice(&what, None);
                hear(&what).await;
                work.context.tell(what);
            }
        }
    }
}

/// How large an image is, in bytes. Nobody has to fail because of that.
pub async fn size_of(context: &Context, image: &str) -> u64 {
    let image = context.docker.image(image).await;
    image.map_or(0, |image| u64::try_from(image.details.size).unwrap_or_default())
}

impl Services<'_> {
    fn reference(&self) -> Reference {
        Reference {
            volume: self.site.volume.clone(),
            folder: self.site.volume_path.clone(),
            name: Some(self.work.name.clone()),
            without: self.asking.without(),
            files: self.text.iter().map(|_| NAME.into()).collect(),
            contents: self.text.iter().map(|text| (NAME.into(), text.clone())).collect(),
            ..Reference::default()
        }
    }

    /// The files of the project as they are now. A place remembers what it has seen.
    async fn files(&self) -> Result<Rc<dyn Place>> {
        self.work.files(self.site.volume.as_deref().unwrap_or_default()).await
    }

    /// Starts all of them. `keeps` leaves containers alone that are there already. If files are
    /// missing, this waits for them.
    pub async fn run(&self, mut app: App, keeps: bool) -> Result<Outcome> {
        let start = if keeps { Start::Missing } else { Start::Again };
        let began = self.work.context.docker.now();
        let own = |app: &App| -> Vec<String> {
            let own = app.services.iter().filter(|service| service.starts == Starts::Always);
            own.map(|service| service.name.clone()).collect()
        };
        let mut names = own(&app);
        if names.is_empty() {
            // The others only start when somebody needs them.
            return Ok(Outcome::Runs);
        }
        let stage = Stage::begin(&self.work.context, StepKind::Services, words::services(&names));
        loop {
            let ready = app.ready(Starts::Always);
            let waits = |it: &&Service| it.starts == Starts::Always && !ready.contains(&it.name);
            let missing: Vec<&Service> = app.services.iter().filter(waits).collect();
            join(self.up(&app, ready, start), self.prepare(&missing)).await;
            self.connect(&app).await;
            if self.work.is_interrupted() {
                return Ok(Outcome::Interrupted);
            }
            self.watch(&app, began).await;
            self.look().await?;
            let has_files = missing.iter().all(|service| service.missing.is_none());
            let has_answer = app.lacks().is_empty() || self.asking.refused().is_some();
            if has_files && has_answer {
                for name in missing.iter().map(|service| &service.name) {
                    self.leave_off(name);
                    names.retain(|other| other != name);
                }
                break;
            }
            // Others may change the environment now. If they do, this ends.
            self.work.give_turn();
            match self.wait_for_people(&app).await? {
                Some(Ok(new)) => app = new,
                Some(Err(Mistake { text, range, .. })) => {
                    for service in missing {
                        let (text, range) = (text.clone(), range.clone());
                        self.rows
                            .fail(&service.name, Problem { text, range, ..Problem::default() });
                    }
                    break;
                }
                None => return Ok(Outcome::Interrupted),
            }
        }
        self.work.give_turn();
        let is_ready = self.work.context.unless_interrupted(self.until_ready(&names)).await;
        match is_ready {
            None => return Ok(Outcome::Interrupted),
            Some(result) => result?,
        }
        let failed = self.failed(&names);
        if !failed.is_empty() {
            stage.failed(None, words::services_failed(&failed));
            return Ok(Outcome::Failed);
        }
        stage.done(&words::services_run(&names));
        Ok(Outcome::Runs)
    }

    /// Somebody does not want to bring along now what it needs.
    fn leave_off(&self, name: &str) {
        self.rows.change(name, |row| {
            row.state = State::Stopped;
            row.text = match row.lacks.is_empty() {
                true => words::NOT_STARTED.into(),
                false => words::needs(&row.lacks),
            };
        });
    }

    /// Those of these services that do not run.
    fn failed(&self, names: &[String]) -> Vec<String> {
        names.iter().filter(|name| self.rows.has_failed(name)).cloned().collect()
    }

    /// Starts these services with what the files say now, and those that have waited for them.
    pub async fn start(&self, app: &App, names: &[String]) -> Result<Outcome> {
        let mut all = app.with_dependents(names.iter().map(String::as_str).collect());
        let runs = |name: &str| matches!(self.rows.state(name), Some(State::Running | State::Done));
        all.retain(|name| {
            let starts = app.starts(name);
            names.contains(name) || starts == Some(Starts::Always) && !runs(name)
        });
        for name in &all {
            // What went wrong the last time does not count any more.
            self.rows.rest(name);
        }
        // The others have to wait until somebody brings their files.
        let ready = |name: &String| app.starts(name).is_some_and(|it| app.ready(it).contains(name));
        let all: Vec<String> = all.into_iter().filter(ready).collect();
        self.up(app, all.clone(), Start::Again).await;
        self.connect(app).await;
        self.look().await?;
        match self.work.context.unless_interrupted(self.until_ready(&all)).await {
            None => return Ok(Outcome::Interrupted),
            Some(result) => result?,
        }
        let has_failed = !self.failed(&all).is_empty();
        Ok(if has_failed { Outcome::Failed } else { Outcome::Runs })
    }

    /// Makes the containers that only start when somebody needs them, so that they can do so at
    /// once. Nobody waits for this.
    pub async fn create(&self, app: &App) {
        let names = app.ready(Starts::OnDemand);
        if !names.is_empty() {
            self.up(app, names.clone(), Start::Never).await;
            // There is a container now, but that is nothing to wait for.
            for name in names.iter().filter(|it| self.rows.state(it) == Some(State::Working)) {
                self.rows.rest(name);
            }
            // Whoever has a container is ready.
            let _ = self.look().await;
        }
    }

    /// Starts these services, and what they need. If one fails, the others still start, unless they
    /// need it.
    async fn up(&self, app: &App, mut names: Vec<String>, start: Start) {
        Box::pin(self.renew(app, &names)).await;
        while !names.is_empty() {
            let request = Up {
                project: self.reference(),
                services: names.clone(),
                detach: start != Start::Never,
                early: start != Start::Never,
                patience: Some(SLOWEST_START),
                no_start: start == Start::Never,
                no_recreate: start == Start::Missing,
                build: start == Start::Again,
                ..Up::default()
            };
            let end = self.command("up", &request, app).await;
            if end.code == 0 || self.work.is_interrupted() {
                return;
            }
            let state = |name: &str| self.rows.state(name).unwrap_or_default();
            let mut lost: BTreeSet<&str> = BTreeSet::new();
            lost.extend(names.iter().map(String::as_str).filter(|it| self.rows.has_failed(it)));
            if lost.is_empty() {
                // Nobody knows which one it was.
                for name in names.iter().filter(|name| state(name) != State::Running) {
                    let text = end.error.clone().unwrap_or_default();
                    self.rows.fail(name, Problem { text, ..Problem::default() });
                }
                return;
            }
            // Then nothing at all has changed, so those that run still wait for their new settings.
            let keeps_all = self.rows.list().iter().any(|row| row.kept.is_some());
            let lost = app.with_dependents(lost);
            for name in names.iter().filter(|name| lost.contains(*name)) {
                if !self.rows.has_failed(name) {
                    self.rows.rest(name);
                }
            }
            names.retain(|name| {
                !lost.contains(name) && (keeps_all || state(name) != State::Running)
            });
        }
    }

    /// Makes new containers for those of these services that have the network of an older container
    /// to work in. Without that one, they cannot start again.
    async fn renew(&self, app: &App, names: &[String]) {
        let docker = &self.work.context.docker;
        let Some(own) = self.own else { return };
        let shares = format!("container:{}", words::container(&app.project.name));
        let mut found = Vec::new();
        for name in names {
            let service = app.project.services.get(name);
            if service.is_none_or(|service| service.container.network_mode != shares) {
                continue;
            }
            let labels = [(PROJECT, self.work.name.clone()), (SERVICE, name.clone())];
            for container in docker.containers(&labels, true).await.unwrap_or_default() {
                let Ok(details) = docker.container(&container.id).await else { continue };
                if details.host_config.network_mode != format!("container:{own}") {
                    found.push(name.clone());
                    break;
                }
            }
        }
        if !found.is_empty() {
            let request = Create {
                project: self.reference(),
                services: found,
                force_recreate: true,
                ..Create::default()
            };
            self.command("create", &request, app).await;
        }
    }

    /// Gets the images of services that cannot start yet.
    async fn prepare(&self, services: &[&Service]) {
        let mut project = self.reference();
        // The names of images can have variables that only the example knows.
        let mut examples = services.iter().filter_map(|service| service.missing.as_ref());
        project.env_files = examples
            .find(|missing| missing.file == ".env")
            .and_then(|missing| missing.example.clone())
            .into_iter()
            .collect();
        let names = |are_built: bool| -> Vec<String> {
            let own = services.iter().filter(|service| service.build.is_some() == are_built);
            own.map(|service| service.name.clone()).collect()
        };
        let (built, pulled) = (names(true), names(false));
        let no_app = App::default();
        let build = async {
            if !built.is_empty() {
                let request =
                    Build { project: project.clone(), services: built, ..Build::default() };
                self.command("build", &request, &no_app).await;
            }
        };
        let pull = async {
            if !pulled.is_empty() {
                let policy = Some("missing".into());
                let project = project.clone();
                let request = Pull { project, services: pulled, policy, ..Pull::default() };
                self.command("pull", &request, &no_app).await;
            }
        };
        join(build, pull).await;
        for service in services {
            if self.rows.state(&service.name) != Some(State::Failed) {
                self.rows.rest(&service.name);
            }
        }
    }

    /// From now on, files that somebody changes get to the containers, if the project has rules for
    /// that. Those that have changed since `start` can be missing in the images.
    async fn watch(&self, app: &App, start: Time) {
        let rules = app.project.services.values().filter_map(|service| service.develop.as_ref());
        if rules.flat_map(|develop| &develop.watch).next().is_none() {
            return;
        }
        let request = Watch {
            project: self.reference(),
            no_up: true,
            stays: true,
            since: i64::try_from(start.milliseconds()).ok(),
            ..Watch::default()
        };
        // It is an operation of its own, which tells everybody what it does.
        if let Err(error) = self.work.context.docker.operate("projects/watch", &request).await {
            self.work.context.warn(cause(&error));
        }
    }

    /// Runs a command for projects.
    async fn command(&self, name: &str, request: &impl Serialize, app: &App) -> End {
        let hear = async |what: &What| match what {
            What::Progress(progress) => {
                if (progress.kind, progress.status) == (Kind::Network, Status::Done) {
                    self.connect(app).await;
                }
            }
            What::Build(build) => {
                if let Some(image) = &build.news.image {
                    let size = size_of(&self.work.context, image).await;
                    self.rows.built(&build.service, size);
                }
            }
            _ => {}
        };
        command(self.work, self.rows, name, request, hear).await
    }

    /// Puts the container to work in into the networks of the others, so that it reaches them by
    /// their names.
    async fn connect(&self, app: &App) {
        let docker = &self.work.context.docker;
        let Some(id) = self.own else { return };
        let Ok(own) = docker.container(id).await else { return };
        for network in app.networks() {
            if own.network_settings.networks.contains_key(&network) {
                continue;
            }
            // It can be missing because its services have failed. The next `open` tries it again.
            let _ = docker.connect(&network, id, &self.aliases).await;
        }
    }

    /// Changes the rows to what the containers do.
    async fn look(&self) -> Result<()> {
        let docker = &self.work.context.docker;
        let mut all = states::of_projects(docker).await?;
        let own = all.remove(&self.work.name).unwrap_or_default();
        let before = self.rows.list();
        let rows = states::rows(docker, &self.work.known, before.clone(), &own, self.start).await;
        for row in rows {
            // Without a container, only the operation knows something.
            if row.service.is_some() && row.container.is_some() {
                self.rows.change(&row.name.clone(), |old| *old = row);
            }
        }
        Ok(())
    }

    /// Waits until all programs of these services are ready that say when they are.
    async fn until_ready(&self, names: &[String]) -> Result<()> {
        let docker = &self.work.context.docker;
        let start = docker.now();
        loop {
            self.look().await?;
            let is_working = names.iter().any(|it| self.rows.state(it) == Some(State::Working));
            if !is_working || docker.now().since(start) > LONGEST {
                return Ok(());
            }
            docker.sleep(PAUSE).await;
        }
    }

    /// Reads the project again as soon as something is there that was missing, or nobody brings it.
    /// Nothing if somebody does something else with the environment.
    async fn wait_for_people(&self, app: &App) -> Result<Option<Result<App, Mistake>>> {
        let mut missing: BTreeMap<String, Missing> = BTreeMap::new();
        for file in app.services.iter().filter_map(|service| service.missing.clone()) {
            missing.insert(file.file.clone(), file);
        }
        let pause = self.work.pause();
        let found: Option<Result<()>> = self
            .work
            .context
            .unless_interrupted(async {
                // When a file was changed that looks like its example.
                let mut seen: BTreeMap<String, i64> = BTreeMap::new();
                loop {
                    // First, so that nothing can make this go round without a pause.
                    self.work.context.docker.sleep(PAUSE).await;
                    let lacking = self.asking.lacking();
                    let is_over = missing.is_empty() && self.asking.refused().is_some();
                    if is_over
                        || app.lacks().iter().any(|name| !lacking.iter().any(|it| it == name))
                    {
                        return Ok(());
                    }
                    let place = self.files().await?;
                    for file in missing.values() {
                        if self.is_there(&*place, file, &mut seen).await {
                            return Ok(());
                        }
                    }
                }
            })
            .await;
        match found {
            Some(result) => result?,
            None => return Ok(None),
        }
        drop(pause);
        let mut new = match self.read_again().await? {
            Ok(new) => new,
            Err(mistake) => return Ok(Some(Err(mistake))),
        };
        if let Some(volume) = &self.site.volume {
            let folder = &self.site.volume_path;
            // With the file, it can be clear that it says nothing about the earlier data.
            if left::give_passwords(self.work, volume, folder, &new.lacks_values()).await?
                && let Ok(newer) = self.read_again().await?
            {
                new = newer;
            }
        }
        new.compare(&self.asking.needs());
        for service in &new.services {
            let missing = service.missing.clone();
            self.rows.change(&service.name, |row| {
                row.lacks = service.lacks.clone();
                row.problem = missing.map(|missing| Problem {
                    text: words::missing(&new.file, &missing),
                    missing: Some(missing),
                    ..Problem::default()
                });
            });
            if matches!(self.rows.state(&service.name), Some(State::Waiting | State::Failed)) {
                self.rows.rest(&service.name);
            }
        }
        Ok(Some(Ok(new)))
    }

    async fn read_again(&self) -> Result<Result<App, Mistake>> {
        let place = self.files().await?;
        let folder = &self.site.volume_path;
        Ok(match &self.text {
            Some(text) => App::of_text(&*place, folder, text).await,
            None => App::read(&*place, folder).await,
        })
    }

    /// Whether a file is there, and somebody has filled it in if that is necessary.
    async fn is_there(
        &self,
        place: &dyn Place,
        missing: &Missing,
        seen: &mut BTreeMap<String, i64>,
    ) -> bool {
        let folder = &self.site.volume_path;
        let read = async |file: &str| {
            let data = place.read(&path_join(folder, file)).await.ok()?;
            Some(String::from_utf8_lossy(&data).into_owned())
        };
        let Some(text) = read(&missing.file).await else { return false };
        let example = match &missing.example {
            Some(example) => read(example).await,
            None => None,
        };
        if !example.is_some_and(|example| is_only_example(&text, &example)) {
            return true;
        }
        // It is enough if somebody saves it, also without a change.
        let time = self.changed(place, &missing.file).await;
        let before = *seen.entry(missing.file.clone()).or_insert(time);
        if before != time {
            return true;
        }
        for row in self.rows.list() {
            let is_same = |problem: &Problem| problem.missing.as_ref() == Some(missing);
            if row.problem.as_ref().is_some_and(is_same) {
                self.rows.change(&row.name, |row| {
                    if let Some(problem) = &mut row.problem {
                        problem.text = words::still_example(missing);
                    }
                });
            }
        }
        false
    }

    /// When somebody has written a file last.
    async fn changed(&self, place: &dyn Place, file: &str) -> i64 {
        let path = path_join(&self.site.volume_path, file);
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", &path));
        let entries = place.entries(if folder.is_empty() { "/" } else { folder }).await;
        let entries = entries.unwrap_or_default();
        entries.iter().find(|entry| entry.name == name).map_or(0, |entry| entry.modified)
    }
}
