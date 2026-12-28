//! Commands that change projects. They belong to wci and not to the client that has started them. So
//! they go on when it leaves, and everybody can watch them.

use super::answer::{Failure, Reader, Result, json, lines, nothing};
use super::route::Route;
use crate::docker::{self, Client, LogOptions};
use crate::run::follow::{Follower, Part, Source};
use crate::run::report::{Context, INTERRUPTED, Interrupts, Listener};
use futures::channel::{mpsc, oneshot};
use futures::future::{Either, FutureExt, LocalBoxFuture, join, ready, select};
use futures::stream::{FuturesUnordered, StreamExt};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::pin::pin;
use std::rc::{Rc, Weak};
use std::time::Duration;
use wci_api::Time;
use wci_api::projects::{self, Event, Level, What};
use wci_core::{ApiError, Response, Watch};

/// How many operations are kept after their end.
const KEPT: usize = 20;

/// How many events of an operation are kept. A container that ends and starts again and again never
/// stops causing new ones.
const LONGEST: usize = 5000;

/// How long a request can take after its operation has ended. Stopping a container takes ten seconds
/// if its program does not listen.
const LONGEST_REQUEST: Duration = Duration::from_secs(30);

/// Nobody has to know that a command waits for another one if it does not take longer than this.
const SOON: Duration = Duration::from_secs(1);

#[derive(Default)]
pub struct Operations {
    /// The oldest one first.
    list: RefCell<Vec<Rc<Operation>>>,
    /// Those that change a project right now.
    turns: RefCell<Vec<Rc<Operation>>>,
    /// Goes up when an operation begins or ends.
    version: Cell<u64>,
    changed: Watch,
}

/// When a command can change a project, if others do that already.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turn {
    /// At the same time.
    Any,
    /// After them.
    Next,
    /// It ends them, because they would do the opposite: `down` ends an `up`.
    First,
}

/// Who answers the questions of a command.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Answers {
    /// Nobody, so the answers are the defaults.
    #[default]
    Default,
    Yes,
    /// The client.
    Ask,
}

/// Whether a command brings changed files into the containers of a project.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Watches {
    #[default]
    No,
    Yes,
    /// Until the containers stop, for people who do not have a command for it.
    Always,
}

/// How to run a command.
#[derive(Clone, Debug)]
pub struct Settings {
    pub command: &'static str,
    pub project: String,
    pub turn: Turn,
    pub answers: Answers,
    /// How many requests can change something at the same time.
    pub parallel: usize,
    /// Whether the output of containers has times.
    pub shows_time: bool,
    /// Whether it ends when the last client leaves.
    pub needs_client: bool,
    pub watches: Watches,
}

pub struct Operation {
    id: String,
    /// Only those who can see this can see the operation.
    owner: Option<String>,
    settings: Settings,
    started: Time,
    all: Weak<Operations>,
    stage: Cell<Stage>,
    story: RefCell<Story>,
    end: RefCell<Option<End>>,
    /// Something new is in the story, or this has ended.
    told: Watch,
    interrupts: Interrupts,
    questions: RefCell<BTreeMap<u32, oneshot::Sender<bool>>>,
    next_question: Cell<u32>,
    /// How many clients read along.
    clients: Cell<usize>,
}

/// A client that reads along, until this is dropped.
struct Visit(Rc<Operation>);

impl Visit {
    fn new(operation: Rc<Operation>) -> Visit {
        operation.clients.set(operation.clients.get() + 1);
        Visit(operation)
    }
}

impl Drop for Visit {
    fn drop(&mut self) {
        let Visit(operation) = self;
        operation.clients.set(operation.clients.get() - 1);
        if operation.clients.get() == 0 && operation.settings.needs_client {
            operation.interrupt();
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// It changes the project, or waits until it can.
    Changing,
    /// It only watches.
    Watching,
}

#[derive(Clone, Debug)]
struct End {
    time: Time,
    code: i64,
    error: Option<String>,
}

/// What has happened. Clients who come later see all of it.
#[derive(Default)]
struct Story {
    /// By a number that goes up, because some of them are forgotten.
    entries: BTreeMap<u64, Entry>,
    next: u64,
    /// The last news about each row, by its parent and its name.
    rows: BTreeMap<(Option<String>, String), u64>,
}

/// The row that an event is about: something that several events are about, one after the other.
fn row_of(event: &Event) -> Option<(Option<String>, String)> {
    match &event.what {
        What::Progress(progress) => Some((progress.parent.clone(), progress.id.clone())),
        What::Build(build) => {
            let news = &build.news;
            let [status] = &news.statuses[..] else { return None };
            let is_all = news.vertexes.iter().all(|step| step.digest == status.vertex)
                && news.logs.is_empty()
                && news.warnings.is_empty()
                && !news.is_last();
            is_all.then(|| (Some(status.vertex.clone()), status.id.clone()))
        }
        What::Step(step) => Some((Some("step".into()), format!("{:?}", step.step))),
        What::Containers { .. } => Some((Some("containers".into()), String::new())),
        _ => None,
    }
}

/// Whether an event about the same row says everything that an older one does. This is so if the
/// only news is how far something is.
fn replaces(new: &Event, old: &Event) -> bool {
    match (&new.what, &old.what) {
        (What::Progress(new), What::Progress(old)) => {
            (new.status, &new.text) == (old.status, &old.text)
        }
        (What::Build(new), What::Build(old)) => new.news.vertexes.len() >= old.news.vertexes.len(),
        (What::Step(new), What::Step(old)) => (new.status, &new.text) == (old.status, &old.text),
        // Each has all of them.
        (What::Containers { .. }, What::Containers { .. }) => true,
        _ => false,
    }
}

#[derive(Clone, Debug)]
enum Entry {
    Event(Event),
    /// Every client reads the output on its own.
    Output(Source, Option<Time>),
}

impl Story {
    fn add(&mut self, entry: Entry) {
        if let Entry::Event(event) = &entry
            && let Some(row) = row_of(event)
            && let Some(before) = self.rows.insert(row, self.next)
            && let Some(Entry::Event(old)) = self.entries.get(&before)
            && replaces(event, old)
        {
            self.entries.remove(&before);
        }
        self.entries.insert(self.next, entry);
        self.next += 1;
        if self.entries.len() > LONGEST {
            let is_old_news = |entry: &Entry| match entry {
                Entry::Output(..) => true,
                Entry::Event(event) => match &event.what {
                    What::Container(_) | What::Log(_) => true,
                    What::Build(build) => !build.news.logs.is_empty(),
                    _ => false,
                },
            };
            let old = self.entries.iter().find(|(_, entry)| is_old_news(entry));
            if let Some(number) = old.or(self.entries.first_key_value()).map(|(number, _)| *number)
            {
                self.entries.remove(&number);
            }
        }
    }

    /// The first entry from this number on.
    fn after(&self, number: u64) -> Option<(u64, Entry)> {
        self.entries.range(number..).next().map(|(number, entry)| (*number, entry.clone()))
    }
}

impl Operations {
    /// Runs a command. Its code is what the command returns.
    pub fn start<F>(
        self: &Rc<Self>,
        docker: &Client,
        settings: Settings,
        work: impl FnOnce(Context) -> F + 'static,
    ) -> Rc<Operation>
    where
        F: Future<Output = docker::Result<i64>> + 'static,
    {
        let operation = Rc::new(Operation {
            id: docker.random_id(8),
            owner: docker.owner(),
            settings,
            started: docker.now(),
            all: Rc::downgrade(self),
            stage: Cell::new(Stage::Changing),
            story: RefCell::default(),
            end: RefCell::default(),
            told: Watch::default(),
            interrupts: Interrupts::default(),
            questions: RefCell::default(),
            next_question: Cell::new(1),
            clients: Cell::new(0),
        });
        let mut earlier = self.changing(docker, &operation);
        earlier.extend(self.watching(docker, &operation.settings.project, Watches::Always));
        self.list.borrow_mut().push(operation.clone());
        self.note_change();

        let context = Context::new(
            docker.clone(),
            operation.clone(),
            operation.interrupts.clone(),
            operation.settings.parallel,
        );
        let (all, own, docker) = (self.clone(), operation.clone(), docker.clone());
        docker.clone().spawn(async move {
            if own.settings.turn == Turn::First {
                for other in earlier {
                    other.give_way(docker.now(), own.settings.command);
                }
            }
            let result = match context.unless_interrupted(all.wait_for_turn(&own, &context)).await {
                Some(()) => work(context).await,
                None => Ok(INTERRUPTED),
            };
            own.end(docker.now(), result);
            all.forget_old();
            // What is on its way still changes the project. But a request without an answer must not
            // lock it for ever.
            select(pin!(docker.settled()), docker.sleep(LONGEST_REQUEST)).await;
            all.end_turn(&own);
        });
        operation
    }

    /// Those that `operation` has to wait for, or can end.
    fn changing(&self, docker: &Client, operation: &Operation) -> Vec<Rc<Operation>> {
        let list = self.list.borrow();
        let is_changing = |it: &&Rc<Operation>| {
            it.is_about_same(operation)
                && docker.sees(&it.owner)
                && it.settings.turn != Turn::Any
                && it.settings.watches != Watches::Always
                && it.stage.get() == Stage::Changing
                && it.end.borrow().is_none()
        };
        list.iter().filter(is_changing).cloned().collect()
    }

    /// The command that brings changed files into the containers of a project.
    pub fn watching(
        &self,
        docker: &Client,
        project: &str,
        watches: Watches,
    ) -> Option<Rc<Operation>> {
        let list = self.list.borrow();
        let is_it = |it: &&Rc<Operation>| {
            it.settings.project == project
                && docker.sees(&it.owner)
                && it.settings.watches == watches
                && it.end.borrow().is_none()
        };
        list.iter().find(is_it).cloned()
    }

    /// Waits for the others that change the same project, and says so if that takes long.
    async fn wait_for_turn(&self, operation: &Rc<Operation>, context: &Context) {
        let mut turn = pin!(self.take_turn(operation));
        let time = context.docker.sleep(SOON);
        if let Either::Left(_) = select(turn.as_mut(), time).await {
            return;
        }
        let other = self.turns.borrow().iter().find(|it| it.is_about_same(operation)).cloned();
        let other = other.filter(|other| context.docker.sees(&other.owner));
        let command =
            other.map_or("another command".into(), |it| format!("`{}`", it.settings.command));
        context.info(format!("Waiting until {command} has ended"));
        turn.await;
    }

    async fn take_turn(&self, operation: &Rc<Operation>) {
        if operation.settings.turn == Turn::Any {
            return;
        }
        self.changed
            .until(|| {
                let mut turns = self.turns.borrow_mut();
                let is_free = !turns.iter().any(|other| other.is_about_same(operation));
                is_free.then(|| turns.push(operation.clone()))
            })
            .await;
    }

    fn end_turn(&self, operation: &Operation) {
        self.turns.borrow_mut().retain(|other| other.id != operation.id);
        self.changed.notify();
    }

    fn forget_old(&self) {
        let mut list = self.list.borrow_mut();
        let has_ended = |operation: &Rc<Operation>| operation.end.borrow().is_some();
        let mut surplus = list.iter().filter(|it| has_ended(it)).count().saturating_sub(KEPT);
        list.retain(|operation| {
            let goes = surplus > 0 && has_ended(operation);
            surplus -= usize::from(goes);
            !goes
        });
        drop(list);
        self.note_change();
    }

    /// Answers the requests below `operations`.
    pub async fn request(&self, docker: Client, route: Route) -> Result<Response> {
        match (route.method.as_str(), &route.parts()[1..]) {
            ("GET", []) => Ok(json(200, &self.describe(&docker))),
            ("GET", [id]) => {
                let tail = route.parameter("tail").map(|tail| {
                    let wrong = |_| Failure::invalid(format!("{tail:?} is not a number of lines"));
                    tail.parse().map_err(wrong)
                });
                Ok(self.find(&docker, id)?.watch(docker, tail.transpose()?))
            }
            ("POST", [id, "interrupt"]) => {
                self.find(&docker, id)?.interrupt();
                Ok(nothing())
            }
            ("POST", [id, "answer"]) => {
                let operation = self.find(&docker, id)?;
                operation.answer(docker.now(), &route.read().await?)?;
                Ok(nothing())
            }
            _ => Err(route.unknown("this part")),
        }
    }

    /// All that whoever asks can see. The oldest one comes first.
    fn visible(&self, docker: &Client) -> Vec<Rc<Operation>> {
        let list = self.list.borrow();
        list.iter().filter(|operation| docker.sees(&operation.owner)).cloned().collect()
    }

    pub fn find(&self, docker: &Client, id: &str) -> Result<Rc<Operation>> {
        let found = self.visible(docker).into_iter().find(|operation| operation.id == id);
        found.ok_or_else(|| ApiError::not_found(format!("There is no operation {id}")).into())
    }

    /// The newest first.
    pub fn describe(&self, docker: &Client) -> Vec<projects::Operation> {
        self.visible(docker).iter().rev().map(|operation| operation.describe()).collect()
    }

    /// Those that go on, for one project.
    pub fn of_project(&self, docker: &Client, project: &str) -> Vec<projects::Operation> {
        let visible = self.visible(docker);
        let own = visible.iter().filter(|it| it.settings.project == project);
        own.filter(|it| it.end.borrow().is_none()).map(|it| it.describe()).collect()
    }

    /// The one that has started last, for one project.
    pub fn newest(&self, project: &str) -> Option<projects::Operation> {
        let list = self.list.borrow();
        let newest = list.iter().rev().find(|it| it.settings.project == project);
        newest.map(|operation| operation.describe())
    }

    /// The first operation that is still running (excluding background file-sync watches), with its
    /// command and project name.
    pub fn active(&self) -> Option<(&'static str, String)> {
        let list = self.list.borrow();
        let active = list.iter().find(|operation| {
            operation.end.borrow().is_none() && operation.settings.watches != Watches::Always
        })?;
        Some((active.settings.command, active.settings.project.clone()))
    }

    /// The projects that something is happening to.
    pub fn projects(&self, docker: &Client) -> Vec<String> {
        let visible = self.visible(docker);
        let running = visible.iter().filter(|operation| operation.end.borrow().is_none());
        running.map(|operation| operation.settings.project.clone()).collect()
    }

    /// Something is different that lists show. Those that go on look at it again.
    pub fn note_change(&self) {
        self.version.set(self.version.get() + 1);
        self.changed.notify();
    }

    pub fn version(&self) -> u64 {
        self.version.get()
    }

    /// Waits until an operation has begun or ended since this version, or until somebody has noted a
    /// change.
    pub async fn change(&self, version: u64) {
        self.changed.until(|| (self.version.get() != version).then_some(())).await;
    }
}

impl Operation {
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Whether both change the same project. Several owners can have one of the same name, and those
    /// without an owner can reach all of them.
    fn is_about_same(&self, other: &Operation) -> bool {
        self.settings.project == other.settings.project
            && (self.owner == other.owner || self.owner.is_none() || other.owner.is_none())
    }

    fn describe(&self) -> projects::Operation {
        let end = self.end.borrow();
        projects::Operation {
            id: self.id.clone(),
            command: self.settings.command.into(),
            project: self.settings.project.clone(),
            started: self.started.milliseconds(),
            ended: end.as_ref().map(|end| end.time.milliseconds()),
            code: end.as_ref().map(|end| end.code),
            error: end.as_ref().and_then(|end| end.error.clone()),
        }
    }

    fn add(&self, entry: Entry) {
        self.story.borrow_mut().add(entry);
        self.told.notify();
    }

    /// Ends because of another command.
    fn give_way(&self, now: Time, command: &str) {
        let text = format!("`{command}` ends this");
        let what = What::Message { level: Level::Info, text };
        self.add(Entry::Event(Event { time: now.milliseconds(), what }));
        self.interrupts.interrupt();
    }

    fn end(&self, time: Time, result: docker::Result<i64>) {
        let (code, error) = match result {
            Ok(code) => (code, None),
            Err(error) => (1, Some(error.message)),
        };
        *self.end.borrow_mut() = Some(End { time, code, error });
        // Nobody needs the answers any more.
        self.questions.take();
        self.told.notify();
    }

    /// What Ctrl+C does.
    pub fn interrupt(&self) {
        self.interrupts.interrupt();
    }

    pub fn answer(&self, now: Time, answer: &projects::Answer) -> Result<()> {
        let question = answer.question;
        let Some(sender) = self.questions.borrow_mut().remove(&question) else {
            return Err(ApiError::conflict(format!("Nobody waits for answer {question}")).into());
        };
        let _ = sender.send(answer.yes);
        // Clients who come later have nothing to ask.
        self.story.borrow_mut().entries.retain(|_, entry| {
            !matches!(entry, Entry::Event(Event { what: What::Question { question: it, .. }, .. })
                if *it == question)
        });
        let what = What::Answer { question, yes: answer.yes };
        self.add(Entry::Event(Event { time: now.milliseconds(), what }));
        Ok(())
    }

    /// Everything that has happened, and then what happens. The output of each container starts with
    /// `tail` lines.
    pub fn watch(self: Rc<Self>, docker: Client, tail: Option<u64>) -> Response {
        let visit = Visit::new(self);
        lines(move |reader| async move { visit.0.show(docker, tail, reader).await })
    }

    async fn show(&self, docker: Client, tail: Option<u64>, mut reader: Reader) {
        let timestamps = self.settings.shows_time;
        let options = LogOptions { follow: true, tail, timestamps, ..LogOptions::default() };
        let follower = Follower::new(docker, options);
        let (busy, containers) = mpsc::unbounded();
        let first = What::Operation {
            id: self.id.clone(),
            command: self.settings.command.into(),
            project: self.settings.project.clone(),
        };
        reader.send(&Event { time: self.started.milliseconds(), what: first }).await;
        join(self.tell(&follower, busy, reader.clone()), show_all(&follower, containers, &reader))
            .await;
        let end = self.end.borrow().clone().expect("it has ended");
        let what = What::End { code: end.code, error: end.error };
        reader.send(&Event { time: end.time.milliseconds(), what }).await;
    }

    /// Goes through the story until the operation ends.
    async fn tell(
        &self,
        follower: &Follower,
        busy: mpsc::UnboundedSender<String>,
        mut reader: Reader,
    ) {
        let mut next = 0;
        loop {
            let found = self.told.until(|| {
                let found = self.story.borrow().after(next);
                (found.is_some() || self.end.borrow().is_some()).then_some(found)
            });
            let Some((number, entry)) = found.await else { break };
            next = number + 1;
            let (source, part) = match entry {
                Entry::Output(source, since) => (source, Part::Output(since)),
                Entry::Event(event) => match &event.what {
                    What::Container(change) if follower.knows(&change.container) => {
                        let source = Source {
                            id: change.container.clone(),
                            name: change.name.clone(),
                            service: change.service.clone(),
                        };
                        (source, Part::Event(event))
                    }
                    _ => {
                        reader.send(&event).await;
                        continue;
                    }
                },
            };
            if follower.add(&source, part) {
                let _ = busy.unbounded_send(source.id);
            }
        }
        // Containers can go on without the operation.
        follower.end();
    }
}

/// Shows containers next to each other, as soon as there is something to show about them.
pub async fn show_all(
    follower: &Follower,
    mut containers: mpsc::UnboundedReceiver<String>,
    reader: &Reader,
) {
    let mut busy = FuturesUnordered::new();
    loop {
        futures::select_biased! {
            id = containers.next() => match id {
                Some(id) => {
                    let mut reader = reader.clone();
                    busy.push(async move { follower.show(&id, &mut reader).await });
                }
                None => break,
            },
            () = busy.select_next_some() => {}
        }
    }
    while busy.next().await.is_some() {}
}

impl Listener for Operation {
    fn tell(&self, event: Event) {
        // For clients, the end is the last thing that happens.
        if self.end.borrow().is_none() {
            self.add(Entry::Event(event));
        }
    }

    fn ask(&self, time: Time, text: String, default: bool) -> LocalBoxFuture<'static, bool> {
        match self.settings.answers {
            Answers::Default => return ready(default).boxed_local(),
            Answers::Yes => return ready(true).boxed_local(),
            Answers::Ask => {}
        }
        let question = self.next_question.replace(self.next_question.get() + 1);
        let (sender, receiver) = oneshot::channel();
        self.questions.borrow_mut().insert(question, sender);
        let what = What::Question { question, text, default };
        self.add(Entry::Event(Event { time: time.milliseconds(), what }));
        async move { receiver.await.unwrap_or(default) }.boxed_local()
    }

    fn show_output(&self, source: Source, since: Option<Time>) {
        self.add(Entry::Output(source, since));
    }

    fn finish_changes(&self) {
        self.stage.set(Stage::Watching);
        if let Some(all) = self.all.upgrade() {
            all.end_turn(self);
        }
    }
}
