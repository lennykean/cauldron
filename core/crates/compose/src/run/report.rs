//! Tells everybody who watches a command what it does.

use super::follow::Source;
use super::labels::Row;
use crate::docker::Client;
use crate::files::Files;
use futures::future::{Either, FutureExt, LocalBoxFuture, ready, select};
use std::cell::Cell;
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_api::Time;
use wci_api::projects::{Event, Level, Progress, Status, What};
use wci_core::Watch;

/// What a command returns after Ctrl+C.
pub const INTERRUPTED: i64 = 130;

/// Somebody who watches a command.
pub trait Listener {
    fn tell(&self, event: Event);

    /// Asks a question that can be answered with yes or no. Nothing goes on before the answer.
    fn ask(&self, time: Time, text: String, default: bool) -> LocalBoxFuture<'static, bool>;

    /// A container runs whose output belongs to the command, from `since` on. Whoever listens reads
    /// it from the container's logs, so that nobody has to wait for somebody who is slow.
    fn show_output(&self, source: Source, since: Option<Time>);

    /// The command goes on, but it does not change the project any more. Others can have their turn.
    fn finish_changes(&self);
}

/// What every command needs: a Docker, and somebody who listens.
#[derive(Clone)]
pub struct Context {
    pub docker: Client,
    /// The files of the project, for those who build images.
    pub files: Option<Rc<dyn Files>>,
    listener: Rc<dyn Listener>,
    pub interrupts: Interrupts,
    /// How many requests can change something at the same time.
    pub parallel: usize,
    /// For so long after its start, a container that is unhealthy can still get ready. Without this,
    /// whoever waits for it gives up at once, as Compose does.
    pub patience: Duration,
    slots: Rc<Slots>,
}

/// Counts how often somebody has pressed Ctrl+C.
#[derive(Clone, Default)]
pub struct Interrupts(Rc<Counter>);

#[derive(Default)]
struct Counter {
    count: Cell<usize>,
    changed: Watch,
}

impl Interrupts {
    pub fn interrupt(&self) {
        self.0.count.set(self.0.count.get() + 1);
        self.0.changed.notify();
    }

    pub fn count(&self) -> usize {
        self.0.count.get()
    }

    /// Waits until there have been this many.
    pub async fn reached(&self, count: usize) {
        self.0.changed.until(|| (self.count() >= count).then_some(())).await;
    }
}

/// Lets only some requests go on at the same time.
struct Slots {
    free: Cell<usize>,
    changed: Watch,
}

/// Belongs to one request, until it is dropped.
pub struct Slot(Rc<Slots>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.free.set(self.0.free.get() + 1);
        self.0.changed.notify();
    }
}

/// For questions, which change nothing.
struct Nobody;

impl Listener for Nobody {
    fn tell(&self, _event: Event) {}

    fn ask(&self, _time: Time, _text: String, default: bool) -> LocalBoxFuture<'static, bool> {
        ready(default).boxed_local()
    }

    fn show_output(&self, _source: Source, _since: Option<Time>) {}

    fn finish_changes(&self) {}
}

impl Context {
    /// Nobody watches this.
    pub fn silent(docker: Client) -> Context {
        Context::new(docker, Rc::new(Nobody), Interrupts::default(), usize::MAX)
    }

    pub fn new(
        docker: Client,
        listener: Rc<dyn Listener>,
        interrupts: Interrupts,
        parallel: usize,
    ) -> Context {
        let slots = Slots { free: Cell::new(parallel.max(1)), changed: Watch::default() };
        let (files, parallel, slots) = (None, parallel.max(1), Rc::new(slots));
        let patience = Duration::ZERO;
        Context { docker, files, listener, interrupts, parallel, patience, slots }
    }

    /// The same work, but somebody else hears about it.
    pub fn told_to(&self, listener: Rc<dyn Listener>) -> Context {
        Context { listener, ..self.clone() }
    }

    pub fn with_files(self, files: Option<Rc<dyn Files>>) -> Context {
        Context { files, ..self }
    }

    /// Waits until another request can change something.
    pub async fn slot(&self) -> Slot {
        let slots = &self.slots;
        slots
            .changed
            .until(|| slots.free.get().checked_sub(1).map(|free| slots.free.set(free)))
            .await;
        Slot(slots.clone())
    }

    /// Gives up as soon as somebody presses Ctrl+C. Returns nothing then.
    pub async fn unless_interrupted<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        match select(pin!(self.interrupts.reached(1)), pin!(work)).await {
            Either::Left(_) => None,
            Either::Right((result, _)) => Some(result),
        }
    }

    pub fn tell(&self, what: What) {
        self.listener.tell(Event { time: self.docker.now().milliseconds(), what });
    }

    pub async fn ask(&self, text: impl Into<String>, default: bool) -> bool {
        self.listener.ask(self.docker.now(), text.into(), default).await
    }

    pub fn show_output(&self, source: Source, since: Option<Time>) {
        self.listener.show_output(source, since);
    }

    pub fn finish_changes(&self) {
        self.listener.finish_changes();
    }

    pub fn show(&self, row: &Row, status: Status, text: impl Into<String>) {
        self.tell(What::Progress(row.progress(status, text)));
    }

    pub fn working(&self, row: &Row, text: &str) {
        self.show(row, Status::Working, text);
    }

    pub fn done(&self, row: &Row, text: &str) {
        self.show(row, Status::Done, text);
    }

    pub fn failed(&self, row: &Row, text: impl Into<String>) {
        self.show(row, Status::Error, text);
    }

    /// Nothing is wrong with it, but something else has failed.
    pub fn given_up(&self, row: &Row, text: impl Into<String>) {
        let progress = row.progress(Status::Error, text);
        self.tell(What::Progress(Progress { is_given_up: true, ..progress }));
    }

    /// It goes on as before, because what comes next could not start.
    pub fn kept(&self, row: &Row, reason: &str) {
        let details = Some(reason.to_string());
        let progress = row.progress(Status::Error, "Error");
        self.tell(What::Progress(Progress { details, is_kept: true, ..progress }));
    }

    /// The same where Docker Compose writes `Error` before the reason.
    pub fn error(&self, row: &Row, reason: &str) {
        self.show_details(row, Status::Error, "Error", reason);
    }

    /// With something to say besides the state.
    pub fn show_details(&self, row: &Row, status: Status, text: &str, details: &str) {
        let details = Some(details.to_string());
        self.tell(What::Progress(Progress { details, ..row.progress(status, text) }));
    }

    /// For something that is not done, although nothing is wrong.
    pub fn skipped(&self, row: &Row, reason: impl std::fmt::Display) {
        self.show(row, Status::Warning, format!("Skipped: {reason}"));
    }

    pub fn warn(&self, text: impl Into<String>) {
        self.tell(What::Message { level: Level::Warning, text: text.into() });
    }

    pub fn info(&self, text: impl Into<String>) {
        self.tell(What::Message { level: Level::Info, text: text.into() });
    }
}

impl Row {
    pub fn progress(&self, status: Status, text: impl Into<String>) -> Progress {
        Progress {
            id: self.id(),
            kind: self.kind,
            name: self.name.clone(),
            service: self.service.clone(),
            status,
            text: text.into(),
            ..Progress::default()
        }
    }
}
