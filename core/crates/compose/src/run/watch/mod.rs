//! `watch`: brings changed files into the containers of a project, or makes new ones, as
//! `develop.watch` says.

mod copy;
mod files;
mod rebuild;
mod rules;

use super::build;
use super::change;
use super::down::built_images;
use super::hooks;
use super::plan::Replace;
use super::report::Context;
use super::subject::{Subject, Which};
use super::up::{self, Creation};
use crate::docker::{Result, failure};
use crate::files::Files;
use crate::project::{Follow, Project};
use copy::{Copies, Source};
use files::{Snapshot, changes, look};
use futures::future::{Either, select, try_join_all};
use rebuild::Queue;
use rules::{Action, Rule, roots};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_api::projects::{self, Log, Stream, What};
use wci_core::ApiError;

/// In place of the name of a container, for lines that say what `watch` does.
const NAME: &str = "#watch";

/// How long to wait before looking at the files again. After a change, nothing happens before the
/// files have stayed the same for this long, because many programs write more than one.
const PAUSE: Duration = Duration::from_millis(500);

/// Looking at the files of a large project takes a while. The pauses are this many times longer.
const LAZINESS: u32 = 10;

/// More changes than this do not come from somebody who types.
const MANY: usize = 1000;

pub struct Watcher<'a> {
    context: &'a Context,
    project: Project,
    files: Rc<dyn Files>,
    rules: Vec<Rule>,
    /// The files as they were when the last change was dealt with.
    known: RefCell<Snapshot>,
    pause: Cell<Duration>,
    rebuilds: Queue,
    /// Whether the image goes that a new one has replaced.
    removes_images: bool,
    /// Whether somebody else takes care of all changes right now.
    rests: Box<dyn Fn() -> bool>,
}

/// `watch`. Returns the exit code of the command.
pub async fn watch(
    context: &Context,
    mut project: Project,
    request: &projects::Watch,
    rests: impl Fn() -> bool + 'static,
) -> Result<i64> {
    up::set_platforms(&mut project)?;
    if !request.no_up {
        let mut project = project.clone();
        for service in project.services.values_mut() {
            if service.workload.build.is_some() && service.develop.is_some() {
                service.container.pull_policy = "build".into();
            }
        }
        let creation = Creation {
            services: request.services.clone(),
            starts: true,
            replace_others: Replace::Nothing,
            ..Creation::default()
        };
        up::create(context, project, &creation).await?;
    }
    context.finish_changes();
    let missing = "consider setting a 'develop' section";
    let mut watcher = Watcher::new(context, project, request.prune, missing).await?;
    watcher.rests = Box::new(rests);
    if let Some(since) = request.since {
        watcher.known.borrow_mut().retain(|_, entry| entry.modified < since);
    }
    watcher.run().await?;
    Ok(0)
}

impl<'a> Watcher<'a> {
    /// Copies the files that a service wants to have from the start. `missing` is what to say if no
    /// service has anything to watch.
    pub async fn new(
        context: &'a Context,
        project: Project,
        removes_images: bool,
        missing: &str,
    ) -> Result<Watcher<'a>> {
        let files = context.files.clone();
        let files = files.ok_or_else(|| ApiError::internal("nobody knows where the files are"))?;
        let mut rules = Vec::new();
        for (name, service) in &project.services {
            for rule in rules::read(&*files, name, service).await? {
                let mounts = service.container.volumes.iter().filter(|it| it.kind == "bind");
                let mut sources = mounts.map(|mount| mount.source.as_str());
                if rule.action.copies()
                    && sources.any(|source| files::inside(source, &rule.path).is_some())
                {
                    context.warn(format!(
                        "path '{}' also declared by a bind mount volume, this path won't be \
                         monitored!",
                        rule.path
                    ));
                    continue;
                }
                rules.push(rule);
            }
        }
        if rules.is_empty() {
            return Err(failure(format!(
                "none of the selected services is configured for watch, {missing}"
            )));
        }
        let watcher = Watcher {
            context,
            project,
            files,
            rules,
            known: RefCell::default(),
            pause: Cell::new(PAUSE),
            rebuilds: Queue::default(),
            removes_images,
            rests: Box::new(|| false),
        };
        let known = watcher.look().await?;
        watcher.copy_first(&known).await?;
        *watcher.known.borrow_mut() = known;
        watcher.say("Watch enabled");
        Ok(watcher)
    }

    pub fn say(&self, text: impl AsRef<str>) {
        for line in text.as_ref().lines() {
            self.context.tell(What::Log(Log {
                container: String::new(),
                name: NAME.into(),
                service: String::new(),
                stream: Stream::Stdout,
                text: line.into(),
                timestamp: None,
            }));
        }
    }

    async fn look(&self) -> Result<Snapshot> {
        let docker = &self.context.docker;
        let start = docker.now();
        let skips = |folder: &str| self.rules.iter().all(|rule| rule.skips(folder));
        let found = look(&*self.files, &roots(&self.rules), skips).await;
        let time = Duration::from_nanos(docker.now().0.saturating_sub(start.0));
        self.pause.set(PAUSE.max(time * LAZINESS));
        found.map_err(|error| failure(format!("Watch disabled with errors: {error}")))
    }

    /// Does what the files ask for after each change. Only ends if something is wrong.
    pub async fn run(&self) -> Result<()> {
        let work = self.rebuilds.work(|services| self.rebuild(services));
        match select(pin!(self.follow()), pin!(work)).await {
            Either::Left((result, _)) => result,
            Either::Right(((), _)) => Ok(()),
        }
    }

    async fn follow(&self) -> Result<()> {
        loop {
            self.context.docker.sleep(self.pause.get()).await;
            let mut now = self.look().await?;
            if (self.rests)() {
                *self.known.borrow_mut() = now;
                continue;
            }
            let mut changed = self.changes(&self.known.borrow(), &now);
            if !changed.is_empty() {
                loop {
                    self.context.docker.sleep(PAUSE).await;
                    let next = self.look().await?;
                    let more = self.changes(&now, &next);
                    now = next;
                    if more.is_empty() {
                        break;
                    }
                    changed.extend(more);
                }
                if changed.len() > MANY {
                    self.say(
                        "Large batch of file changes detected. If you just switched branches, \
                         this is expected.",
                    );
                }
                if let Err(error) = self.react(&changed, &now).await {
                    self.context.warn(format!("Error handling changed files: {}", error.message));
                }
            }
            *self.known.borrow_mut() = now;
        }
    }

    /// The changes that matter to somebody.
    fn changes(&self, old: &Snapshot, new: &Snapshot) -> BTreeSet<String> {
        let mut changed = changes(old, new);
        changed.retain(|path| self.rules.iter().any(|rule| rule.fits(path)));
        changed
    }

    async fn react(&self, changed: &BTreeSet<String>, files: &Snapshot) -> Result<()> {
        let mut rebuilds = BTreeSet::new();
        let mut restarts = BTreeSet::new();
        let mut copies: BTreeMap<&str, Vec<(String, Source)>> = BTreeMap::new();
        let mut hooks = Vec::new();
        for rule in &self.rules {
            let mut changed = changed.iter().filter(|path| rule.fits(path)).peekable();
            if changed.peek().is_none() {
                continue;
            }
            match rule.action {
                Action::Rebuild => rebuilds.insert(rule.service.clone()),
                Action::Restart | Action::CopyAndRestart => restarts.insert(rule.service.clone()),
                Action::Copy => false,
                Action::CopyAndRun => {
                    hooks.push(rule);
                    false
                }
            };
            if rule.action.copies() {
                let sources = changed.map(|path| {
                    let entry = files.get(path).cloned();
                    (rule.target(path), Source { path: path.clone(), entry })
                });
                copies.entry(&rule.service).or_default().extend(sources);
            }
        }

        self.rebuilds.add(rebuilds);
        restarts.retain(|service| {
            if self.rebuilds.is_active(service) {
                // The image has the old files, and nobody needs containers from it.
                self.rebuilds.add([service.clone()]);
            }
            // A new container does the same as a restart.
            !self.rebuilds.is_waiting(service)
        });
        for (service, copies) in copies {
            self.say(format!(
                "Syncing service {service:?} after {} changes were detected",
                copies.len()
            ));
            self.copy(service, copies.into_iter().collect()).await?;
        }
        if !restarts.is_empty() {
            let services: Vec<String> = restarts.into_iter().collect();
            let subject = Subject::new(self.context, &self.project, &services);
            change::restart(&subject, None, false).await?;
            self.say(format!("service(s) {} restarted", list(&services)));
        }
        try_join_all(hooks.into_iter().map(|rule| self.run_hook(rule))).await.map(drop)
    }

    async fn copy(&self, service: &str, copies: Copies) -> Result<()> {
        copy::copy(self.context, &self.project, service, &self.files, &copies).await
    }

    /// Copies files that the image can have in an older version.
    async fn copy_first(&self, files: &Snapshot) -> Result<()> {
        use wci_api::files::FileType::Directory;
        for rule in self.rules.iter().filter(|rule| rule.copies_first && rule.action.copies()) {
            let present = files
                .iter()
                .filter(|(path, entry)| entry.kind != Directory && rule.is_copied_first(path));
            let copies: Copies = present
                .map(|(path, entry)| {
                    let source = Source { path: path.clone(), entry: Some(entry.clone()) };
                    (rule.target(path), source)
                })
                .collect();
            if !copies.is_empty() {
                self.copy(&rule.service, copies).await?;
            }
        }
        Ok(())
    }

    /// Runs the program of a rule in all containers of its service.
    async fn run_hook(&self, rule: &Rule) -> Result<()> {
        let subject = Subject::new(self.context, &self.project, &[]);
        let services = [rule.service.clone()];
        let containers = subject.containers(Which::WithoutOneOffs, false, &services).await?;
        let runs = containers.iter().map(|it| hooks::run(self.context, it, &rule.hook, true));
        try_join_all(runs).await.map(drop)
    }

    /// Builds the images of services, and makes new containers from them.
    async fn rebuild(&self, services: BTreeSet<String>) {
        // A rebuild that was given up can still be creating a container.
        self.context.docker.settled().await;
        let names: Vec<String> = services.iter().cloned().collect();
        let names = list(&names);
        self.say(format!("Rebuilding service(s) {names} after changes were detected..."));
        let options = build::Options::default();
        if let Err(error) = build::build(self.context, &self.project, &services, &options).await {
            self.say(format!("Build failed. Error: {}", error.message));
            return;
        }
        self.say(format!("service(s) {names} successfully built"));
        if let Err(error) = self.recreate(services).await {
            self.say(format!(
                "Failed to recreate and restart service(s) after update. Error: {}",
                error.message
            ));
            return;
        }
        if self.removes_images {
            self.remove_old_images().await;
        }
    }

    async fn recreate(&self, services: BTreeSet<String>) -> Result<()> {
        let services: Vec<String> = services.into_iter().collect();
        let mut project = self.project.clone();
        project.select(&services, Follow::Dependents)?;
        let creation = Creation {
            services,
            starts: true,
            never_builds: true,
            replace: Replace::All,
            ..Creation::default()
        };
        up::create(self.context, project, &creation).await
    }

    /// Removes images without a name that were built for the project. It does not matter if somebody
    /// still uses one.
    async fn remove_old_images(&self) {
        let subject = Subject::new(self.context, &self.project, &[]);
        for image in built_images(&subject, true).await.unwrap_or_default() {
            let _ = self.context.docker.remove_image(&image.id, false).await;
        }
    }
}

/// Names as Docker Compose writes them here: `["web" "db"]`.
fn list(names: &[String]) -> String {
    let names: Vec<String> = names.iter().map(|name| format!("{name:?}")).collect();
    format!("[{}]", names.join(" "))
}
