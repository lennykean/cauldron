//! Answers the requests below `/cauldron/v1/runs`.

use crate::endings::Endings;
use crate::job::{Job, image_of};
use futures::future::{FutureExt, LocalBoxFuture};
use futures::lock::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use wci_api::containers::EndedBy;
use wci_api::image_name::ImageName;
use wci_api::runs::{self, Answer, Cancel, Start};
use wci_compose::api::World;
use wci_compose::api::answer::{self, Failure};
use wci_compose::api::list::list;
use wci_compose::api::operations::Operations;
use wci_compose::api::route::Route;
use wci_compose::docker::{Client, Result, is_missing};
use wci_core::{ApiError, Engine, Extension, Host, Keep, Request, Response, Returns};

const STORE: &str = "runs";

/// Runs containers for people, and remembers what their images have asked for.
#[derive(Default)]
pub struct Runs {
    known: Rc<Known>,
    /// Whether the downloads go on that the end of the engine has interrupted.
    has_begun: Mutex<bool>,
}

#[derive(Default)]
struct Known {
    jobs: RefCell<Vec<Rc<Job>>>,
    asked: RefCell<BTreeMap<String, Vec<String>>>,
    endings: Endings,
    /// The IDs of containers that run again when the engine starts.
    coming_back: RefCell<BTreeSet<String>>,
    /// Only tells lists that something has changed.
    changes: Rc<Operations>,
    is_writing: Cell<bool>,
    written: RefCell<Vec<u8>>,
}

/// What stays for the next start.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Kept {
    asked: BTreeMap<String, Vec<String>>,
    runs: Vec<Start>,
    coming_back: BTreeSet<String>,
}

impl<H: Host> Extension<H> for Runs {
    fn request(
        self: Rc<Self>,
        engine: Engine<H>,
        request: Request,
    ) -> LocalBoxFuture<'static, Response> {
        let keep = engine.keeper(STORE);
        let docker = World::of_engine(engine.clone()).docker;
        async move {
            let requests = Requests { all: self, docker, keep, engine };
            requests.route(request).await.unwrap_or_else(Response::from)
        }
        .boxed_local()
    }

    fn doing(&self) -> Option<String> {
        let jobs = self.known.jobs.borrow();
        let job = jobs.iter().find(|job| !job.is_over() && !job.has_failed())?;
        Some(format!("Starting {}", job.name()))
    }
}

/// The name under which an image is remembered: all its versions ask for the same.
fn kind_of(image: &str) -> String {
    ImageName::parse(image).map_or(image.into(), |name| name.short_repository().into())
}

impl Known {
    fn job(&self, name: &str) -> Option<Rc<Job>> {
        self.jobs.borrow().iter().find(|job| job.name() == name).cloned()
    }

    fn add(self: &Rc<Self>, docker: &Client, order: Start) -> Rc<Job> {
        let known = Rc::downgrade(self);
        let job = Job::new(order, docker.now().milliseconds(), move || {
            let Some(known) = known.upgrade() else { return };
            known.jobs.borrow_mut().retain(|job| !job.is_over());
            known.changes.note_change();
        });
        self.jobs.borrow_mut().retain(|other| other.name() != job.name());
        self.jobs.borrow_mut().insert(0, job.clone());
        self.changes.note_change();
        job
    }

    /// Notes what images have asked for, and what has to go on after the engine has ended.
    async fn write(&self, keep: &dyn Keep) {
        if self.is_writing.replace(true) {
            return;
        }
        loop {
            let jobs = self.jobs.borrow().clone();
            let going = jobs.iter().filter(|job| !job.has_failed());
            let runs = going.map(|job| job.order.borrow().clone()).collect();
            let coming_back = self.coming_back.borrow().clone();
            let asked = self.asked.borrow().clone();
            let kept = Kept { asked, runs, coming_back };
            let data = serde_json::to_vec(&kept).expect("this is always valid JSON");
            if *self.written.borrow() == data {
                break;
            }
            *self.written.borrow_mut() = data.clone();
            keep.write(data).await;
        }
        self.is_writing.set(false);
    }
}

struct Requests<H: Host> {
    all: Rc<Runs>,
    docker: Client,
    keep: Rc<dyn Keep>,
    engine: Engine<H>,
}

impl<H: Host> Requests<H> {
    async fn begin(&self) -> Result<()> {
        let mut has_begun = self.all.has_begun.lock().await;
        if std::mem::replace(&mut *has_begun, true) {
            return Ok(());
        }
        let data = self.keep.read().await.unwrap_or_default();
        let kept = serde_json::from_slice(&data).unwrap_or_default();
        let Kept { asked, runs, coming_back } = kept;
        let known = &self.all.known;
        *known.asked.borrow_mut() = asked;
        if coming_back.is_empty() && runs.is_empty() {
            return Ok(());
        }
        let Some(_trial) = self.engine.begin() else {
            coming_back.iter().for_each(|id| self.engine.hold_back(id));
            known.write(&*self.keep).await;
            return Ok(());
        };
        for id in coming_back {
            // Somebody can have removed it with Docker's commands.
            let Ok(details) = self.docker.container(&id).await else { continue };
            // It ran when the engine ended. That was a reload or a closed tab, and nobody has
            // stopped the container.
            if details.state.ended_by == Some(EndedBy::Engine) {
                // If something else has its port now, its state says so.
                let _ = self.docker.start(&id).await;
            }
            known.coming_back.borrow_mut().insert(id);
        }
        for order in runs.into_iter().rev() {
            // The engine can have ended right after it has started the container.
            match self.docker.container(&order.name).await {
                Err(error) if is_missing(&error) => self.go(order),
                _ => {}
            }
        }
        Ok(())
    }

    async fn route(self, request: Request) -> answer::Result<Response> {
        self.begin().await?;
        let route = Route::new("runs", request);
        match (route.method.as_str(), &route.parts()[..]) {
            ("GET", []) => self.list(route.goes_on()).await,
            ("POST", ["start"]) => self.start(route.read().await?).await,
            ("POST", ["answer"]) => self.answer(route.read().await?).await,
            ("POST", ["cancel"]) => {
                let Cancel { name } = route.read().await?;
                let job = self.all.known.job(&name).ok_or_else(|| unknown(&name))?;
                job.cancel(&self.docker).await;
                self.all.known.write(&*self.keep).await;
                Ok(answer::nothing())
            }
            _ => Err(route.unknown("runs")),
        }
    }

    async fn list(&self, goes_on: bool) -> answer::Result<Response> {
        let filters = json!({
            "type": ["container"],
            "event": ["create", "start", "die", "rename", "destroy"],
        });
        let (docker, known) = (self.docker.clone(), self.all.known.clone());
        let changes = known.changes.clone();
        let make = move || {
            let (docker, known) = (docker.clone(), known.clone());
            async move {
                let endings = known.endings.all(&docker).await?;
                let runs = known.jobs.borrow().iter().map(|job| job.describe()).collect();
                let asked = known.asked.borrow().clone();
                let coming_back = known.coming_back.borrow().clone();
                Ok(runs::Runs { runs, endings, asked, coming_back })
            }
        };
        list(self.docker.clone(), changes, filters, goes_on, make).await
    }

    async fn start(&self, order: Start) -> answer::Result<Response> {
        let name = &order.name;
        if name.is_empty() {
            return Err(Failure::invalid("The container needs a name"));
        }
        ImageName::parse(image_of(&order.settings)).map_err(Failure::invalid)?;
        let is_there = self.docker.container(name).await.is_ok();
        if is_there || self.all.known.job(name).is_some_and(|job| !job.has_failed()) {
            let problem = format!("Another container has the name {name} already");
            return Err(ApiError::conflict(problem).into());
        }
        self.go(order);
        self.all.known.write(&*self.keep).await;
        Ok(answer::nothing())
    }

    async fn answer(&self, answer: Answer) -> answer::Result<Response> {
        let known = &self.all.known;
        let image = if answer.container.is_some() {
            self.engine.answer_run(&answer).await?
        } else {
            let job = known
                .job(&answer.name)
                .ok_or_else(|| Failure::invalid("An exited container requires its ID"))?;
            job.answer(&answer);
            job.image()
        };
        {
            let mut asked = known.asked.borrow_mut();
            let names = asked.entry(kind_of(&image)).or_default();
            let new = answer.variables.into_keys().filter(|name| !names.contains(name));
            let new: Vec<String> = new.collect();
            names.extend(new);
        }
        known.write(&*self.keep).await;
        Ok(answer::nothing())
    }

    fn go(&self, order: Start) {
        let known = self.all.known.clone();
        let job = known.add(&self.docker, order);
        let (docker, keep) = (self.docker.clone(), self.keep.clone());
        self.docker.spawn(async move {
            let started = job.clone().run(docker).await;
            known.coming_back.borrow_mut().extend(started.filter(|_| job.comes_back()));
            known.changes.note_change();
            known.write(&*keep).await;
        });
    }
}

fn unknown(name: &str) -> Failure {
    ApiError::not_found(format!("Nothing with the name {name} is on its way")).into()
}
