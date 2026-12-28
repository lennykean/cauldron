//! What `up` does after it has created the containers, if somebody watches: it starts them, and stops
//! them when that is over. The output comes from their logs, see `follow.rs`.

use super::change::{self, Stop};
use super::follow::Source;
use super::labels::{Labelled, Row};
use super::monitor::{Happening, Monitor};
use super::plan::Phase;
use super::report::{Context, INTERRUPTED};
use super::subject::{Subject, Which};
use super::up;
use super::watch::Watcher;
use super::work::Worker;
use crate::docker::{Result, failure, is_conflict, is_missing};
use crate::project::Project;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use futures::future::{Fuse, FutureExt, pending};
use futures::select_biased;
use futures::stream::{FuturesUnordered, StreamExt};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::pin::pin;
use std::time::Duration;
use wci_api::Time;
use wci_api::projects::{ContainerState, Kind, Status, What};
use wci_core::ApiError;

/// How long to wait for news after everything has been stopped. Containers that have never started
/// do not say that they have ended.
const LAST_NEWS: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OnExit {
    #[default]
    GoOn,
    /// Stops everything when one container has ended.
    Stop,
    /// The same, but only if its program has failed.
    StopIfFailed,
}

#[derive(Clone, Debug, Default)]
pub struct Options {
    /// The services that somebody has named.
    pub services: Vec<String>,
    /// The ones whose output is shown.
    pub attach: BTreeSet<String>,
    pub on_exit: OnExit,
    pub exit_code_from: Option<String>,
    /// Whether it is over when everything is ready.
    pub waits: bool,
    pub wait_timeout: Option<Duration>,
    pub stop_timeout: Option<i64>,
}

/// Something to do because of what has happened.
enum Job {
    /// Stops all services of the command.
    StopAll,
    Stop(String),
    Kill,
}

struct Session<'a> {
    context: &'a Context,
    project: &'a Project,
    options: &'a Options,
    jobs: UnboundedSender<Job>,
    /// When the last run of a container has ended, by its ID.
    ended: RefCell<BTreeMap<String, Time>>,
    /// Whether everything is being stopped.
    is_ending: Cell<bool>,
    was_interrupted: Cell<bool>,
    has_exited: Cell<bool>,
    code: Cell<Option<i64>>,
    has_code: Cell<bool>,
    errors: RefCell<Vec<ApiError>>,
}

/// Starts the containers of a plan that have been created already, and stays with them. In the
/// meantime, a watcher can bring changed files into them. Returns the exit code of the command.
pub async fn run(
    context: &Context,
    project: &Project,
    worker: &Worker<'_>,
    options: &Options,
    watcher: Option<Watcher<'_>>,
) -> Result<i64> {
    let (jobs, new_jobs) = unbounded();
    let session = Session {
        context,
        project,
        options,
        jobs,
        ended: RefCell::default(),
        is_ending: Cell::new(false),
        was_interrupted: Cell::new(false),
        has_exited: Cell::new(false),
        code: Cell::new(None),
        has_code: Cell::new(false),
        errors: RefCell::default(),
    };
    worker.shows_output.set(true);
    session.run(worker, new_jobs, watcher.as_ref()).await
}

impl Session<'_> {
    async fn run(
        &self,
        worker: &Worker<'_>,
        mut jobs: UnboundedReceiver<Job>,
        watcher: Option<&Watcher<'_>>,
    ) -> Result<i64> {
        let watched = if self.options.services.is_empty() {
            self.options.attach.clone()
        } else {
            self.options.services.iter().cloned().collect()
        };
        let monitor = Monitor::new(self.context, &self.project.name, watched).await?;
        self.attach(&monitor).await?;

        let mut start = pin!(self.start(worker).fuse());
        let mut watch = pin!(monitor.run(|happening| self.react(happening)).fuse());
        let mut watch_files = pin!(Fuse::terminated());
        if let Some(watcher) = watcher {
            watch_files.set(watcher.run().fuse());
        }
        let mut interrupts = pin!(self.wait_for_interrupts().fuse());
        let mut last_news = pin!(Fuse::terminated());
        let mut running = FuturesUnordered::new();
        let (mut has_started, mut has_ended) = (false, false);
        let result = loop {
            select_biased! {
                () = interrupts => {}
                job = jobs.select_next_some() => running.push(self.do_job(job)),
                result = start => match result {
                    Err(error) => break Err(error),
                    Ok(()) if self.options.waits => break Ok(()),
                    Ok(()) => has_started = true,
                },
                result = watch => {
                    self.errors.borrow_mut().extend(result.err());
                    has_ended = true;
                }
                (was_all, result) = running.select_next_some() => {
                    self.errors.borrow_mut().extend(result.err());
                    if was_all {
                        last_news.set(self.context.docker.sleep(LAST_NEWS).fuse());
                    }
                }
                () = last_news => has_ended = true,
                result = watch_files => break result,
            }
            if self.is_ending.get() {
                watch_files.set(Fuse::terminated());
            }
            if self.is_ending.get() && !has_started {
                // Nothing starts that has to stop again right away.
                start.set(Fuse::terminated());
                self.context.finish_changes();
                has_started = true;
            }
            // The start can still wait for something that nobody watches.
            if has_ended && has_started {
                break Ok(());
            }
        };
        // The last news can have been a reason to stop the others, which nobody watches.
        while let Some(Some(job)) = jobs.next().now_or_never() {
            running.push(self.do_job(job));
        }
        // Whatever is being stopped does stop.
        while running.next().await.is_some() {}
        result?;
        if self.was_interrupted.get() {
            return Ok(INTERRUPTED);
        }
        if let Some(watcher) = watcher {
            watcher.say("Watch disabled");
        }
        let errors: Vec<String> =
            self.errors.take().into_iter().map(|error| error.message).collect();
        match self.code.get() {
            Some(code) if code != 0 => {
                for error in errors {
                    self.context.warn(error);
                }
                Ok(code)
            }
            _ if errors.is_empty() => Ok(0),
            _ => Err(failure(errors.join("\n"))),
        }
    }

    /// Shows the output of containers that run already, but only what comes from now on. For the
    /// others, it notes where the next run begins.
    async fn attach(&self, monitor: &Monitor<'_>) -> Result<()> {
        let subject = Subject::new(self.context, self.project, &[]);
        let mut containers = subject.containers(Which::WithoutOneOffs, true, &[]).await?;
        containers.retain(|container| self.is_attached(container.service()));
        containers.sort_by_key(|container| container.name());
        let names = containers.iter().map(|container| container.short_name()).collect();
        self.context.tell(What::Attach { names });
        for container in &containers {
            let state = self.context.docker.container(&container.id).await?.state;
            if state.running {
                self.context.show_output(Source::of(container), Some(monitor.since));
            } else if state.finished_at != Time::NEVER {
                self.ended.borrow_mut().insert(container.id.clone(), state.finished_at);
            }
        }
        Ok(())
    }

    fn is_attached(&self, service: &str) -> bool {
        self.options.attach.contains(service)
    }

    async fn start(&self, worker: &Worker<'_>) -> Result<()> {
        worker.run(&[Phase::Start]).await?;
        self.context.finish_changes();
        if self.options.waits {
            up::wait(self.context, self.project, self.options.wait_timeout).await?;
        }
        Ok(())
    }

    /// Listens to what happens to the containers.
    fn react(&self, happening: Happening) {
        let Happening { change, time, .. } = happening;
        let has_ended = change.state == ContainerState::Exited;
        if has_ended {
            self.ended.borrow_mut().insert(change.container.clone(), time);
        }
        if change.state == ContainerState::Started {
            if self.is_attached(&change.service) {
                let source = Source {
                    id: change.container.clone(),
                    name: change.name.clone(),
                    service: change.service.clone(),
                };
                let since = self.ended.borrow().get(&source.id).copied();
                self.context.show_output(source, since);
            }
            // Its start was on the way when the others were stopped.
            if self.is_ending.get() {
                self.add(Job::Stop(change.service.clone()));
            }
        }
        let (service, code) = (change.service.clone(), change.code.unwrap_or(0));
        self.context.tell(What::Container(change));
        if !has_ended {
            return;
        }
        let ends_all = match self.options.on_exit {
            OnExit::GoOn => false,
            OnExit::Stop => true,
            OnExit::StopIfFailed => code != 0,
        };
        if ends_all && !self.has_exited.replace(true) {
            self.code.set(Some(code));
            self.end("Aborting on container exit...");
        }
        if self.options.exit_code_from.as_ref() == Some(&service) && !self.has_code.replace(true) {
            self.code.set(Some(code));
        }
    }

    fn add(&self, job: Job) {
        // Nobody takes it any more when the session is over.
        let _ = self.jobs.unbounded_send(job);
    }

    fn end(&self, reason: &str) {
        let row = Row::new(Kind::Project, "Compose");
        self.context.show_details(&row, Status::Working, "Stopping", reason);
        self.is_ending.set(true);
        self.add(Job::StopAll);
    }

    /// The first Ctrl+C stops everything, and the second one does not wait for that.
    async fn wait_for_interrupts(&self) {
        let interrupts = &self.context.interrupts;
        interrupts.reached(1).await;
        self.was_interrupted.set(true);
        self.end("Gracefully Stopping... press Ctrl+C again to force");
        interrupts.reached(2).await;
        self.add(Job::Kill);
        pending::<()>().await;
    }

    /// Returns whether this was about everything.
    async fn do_job(&self, job: Job) -> (bool, Result<()>) {
        let how = Stop { timeout: self.options.stop_timeout, shows_output: true };
        match job {
            Job::StopAll => {
                let subject = Subject::new(self.context, self.project, &self.options.services);
                (true, change::stop(&subject, how).await)
            }
            Job::Stop(service) => {
                let services = [service];
                let subject = Subject::new(self.context, self.project, &services);
                (false, change::stop(&subject, how).await)
            }
            Job::Kill => {
                let subject = Subject::new(self.context, self.project, &self.options.services);
                let result = match change::kill(&subject, "", true, false).await {
                    // Some have stopped in the meantime.
                    Err(error) if !is_missing(&error) && !is_conflict(&error) => Err(error),
                    _ => Ok(()),
                };
                (true, result)
            }
        }
    }
}
