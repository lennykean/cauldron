//! One container on its way: from the download of its image until it has started.

use futures::future::{AbortHandle, Aborted, abortable};
use futures::stream::StreamExt;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::environments::{Container, Part, PartState, Problem, State};
use wci_api::image_name::ImageName;
use wci_api::runs::{Answer, MADE_UP, Run, Start};
use wci_compose::docker::{Client, Removal, Result, cause, failure, is_missing};
use wci_core::Watch;

const STARTS: &str = "starts";
const WAITS: &str = "waits for you";

pub struct Job {
    pub order: RefCell<Start>,
    row: RefCell<Container>,
    /// The layers that are downloaded, by their short digests.
    layers: RefCell<Vec<(String, Part)>>,
    answered: Watch,
    stops: RefCell<Option<AbortHandle>>,
    /// Somebody has cancelled it, or its container has started.
    is_over: Cell<bool>,
    /// Lists show something else now.
    tell: Box<dyn Fn()>,
}

/// The image in the settings of a container.
pub fn image_of(settings: &Value) -> &str {
    settings["Image"].as_str().unwrap_or_default()
}

impl Job {
    pub fn new(order: Start, now: u64, tell: impl Fn() + 'static) -> Rc<Job> {
        let row = Container {
            name: order.name.clone(),
            image: Some(image_of(&order.settings).into()),
            state: State::Working,
            text: STARTS.into(),
            lacks: order.asks.clone(),
            since: now,
            ..Container::default()
        };
        Rc::new(Job {
            order: RefCell::new(order),
            row: RefCell::new(row),
            layers: RefCell::default(),
            answered: Watch::default(),
            stops: RefCell::default(),
            is_over: Cell::new(false),
            tell: Box::new(tell),
        })
    }

    pub fn name(&self) -> String {
        self.order.borrow().name.clone()
    }

    pub fn comes_back(&self) -> bool {
        self.order.borrow().comes_back
    }

    pub fn image(&self) -> String {
        image_of(&self.order.borrow().settings).into()
    }

    pub fn has_failed(&self) -> bool {
        self.row.borrow().state == State::Failed
    }

    pub fn is_over(&self) -> bool {
        self.is_over.get()
    }

    pub fn describe(&self) -> Run {
        let order = self.order.borrow();
        Run {
            row: self.row.borrow().clone(),
            platform: order.platform.clone(),
            settings: order.settings.clone(),
            comes_back: order.comes_back,
        }
    }

    fn show(&self, change: impl FnOnce(&mut Container)) {
        let before = self.row.borrow().clone();
        change(&mut self.row.borrow_mut());
        if *self.row.borrow() != before {
            (self.tell)();
        }
    }

    /// Nobody has chosen the values of `made_up`.
    pub fn answer(&self, answer: &Answer) {
        {
            let mut order = self.order.borrow_mut();
            set_variables(&mut order.settings, &answer.variables);
            if !answer.made_up.is_empty() {
                let labels = &mut order.settings["Labels"];
                if !labels.is_object() {
                    *labels = json!({});
                }
                labels[MADE_UP] =
                    json!(answer.made_up_label(labels[MADE_UP].as_str().unwrap_or_default()));
            }
            order.asks.retain(|name| !answer.variables.contains_key(name));
            self.row.borrow_mut().lacks = order.asks.clone();
        }
        self.answered.notify();
        (self.tell)();
    }

    /// Nothing is left of it, except for what is downloaded already.
    pub async fn cancel(&self, docker: &Client) {
        self.is_over.set(true);
        if let Some(stops) = self.stops.borrow_mut().take() {
            stops.abort();
        }
        let container = self.row.borrow().container.clone();
        if let Some(id) = container {
            let _ = docker.remove(&id, Removal { force: true, volumes: true }).await;
        }
        (self.tell)();
    }

    /// Returns the ID of the container when that has started, or nothing when it is clear that it
    /// will not.
    pub async fn run(self: Rc<Self>, docker: Client) -> Option<String> {
        let job = self.clone();
        let (work, stops) = abortable(async move { job.work(&docker).await });
        *self.stops.borrow_mut() = Some(stops);
        match work.await {
            Err(Aborted) => return None,
            Ok(Ok(())) => self.is_over.set(true),
            Ok(Err(error)) => self.show(|row| {
                row.state = State::Failed;
                row.container = None;
                row.text = cause(&error).into();
                row.problem = Some(Problem { text: cause(&error).into(), ..Problem::default() });
            }),
        }
        (self.tell)();
        let row = self.row.borrow();
        row.container.clone().filter(|_| self.is_over.get())
    }

    async fn work(&self, docker: &Client) -> Result<()> {
        let image = self.image();
        let platform = self.order.borrow().platform.clone();
        match docker.image_for(&image, &platform).await {
            Err(error) if is_missing(&error) => self.pull(docker, &image, &platform).await?,
            found => drop(found?),
        }
        if !self.order.borrow().asks.is_empty() {
            self.show(|row| {
                (row.state, row.text) = (State::Waiting, WAITS.into());
                (row.current, row.total, row.parts) = Default::default();
            });
            let is_ready = || self.order.borrow().asks.is_empty().then_some(());
            self.answered.until(is_ready).await;
        }
        self.show(|row| {
            (row.state, row.text) = (State::Working, STARTS.into());
            (row.current, row.total, row.parts) = Default::default();
        });
        let settings = self.order.borrow().settings.clone();
        let created = docker.create_container(&self.name(), &platform, &settings).await?;
        self.row.borrow_mut().container = Some(created.id.clone());
        if let Err(error) = docker.start(&created.id).await {
            // Otherwise the name would be taken at the next try, by a container that has never run.
            let _ = docker.remove(&created.id, Removal { force: true, volumes: true }).await;
            return Err(error);
        }
        Ok(())
    }

    async fn pull(&self, docker: &Client, image: &str, platform: &str) -> Result<()> {
        self.show(|row| row.text = format!("downloading {image}"));
        let name = ImageName::parse(image).map_err(failure)?.or_latest();
        let version = name.digest.clone().or(name.tag.clone()).unwrap_or_default();
        let mut lines = docker.pull(name.short_repository(), &version, platform).await?;
        while let Some(line) = lines.next().await {
            let line = line?;
            if let Some(message) = line.error_detail.map(|it| it.message).or(line.error) {
                return Err(failure(message));
            }
            let status = line.status.unwrap_or_default();
            let detail = line.progress_detail.unwrap_or_default();
            match line.id {
                Some(id) if id != version => {
                    self.count(id, &status, detail.current, detail.total);
                }
                // Somebody has to sign in first.
                None if status.starts_with("Waiting") => self.show(|row| row.text = status),
                _ => {}
            }
        }
        Ok(())
    }

    fn count(&self, id: String, status: &str, current: Option<u64>, total: Option<u64>) {
        let state = match status {
            "Already exists" => PartState::Cached,
            "Pull complete" => PartState::Done,
            "Pulling fs layer" => PartState::Waiting,
            _ => PartState::Working,
        };
        let total = total.filter(|total| *total > 0);
        let parts: Vec<Part> = {
            let mut layers = self.layers.borrow_mut();
            let at = layers.iter().position(|(known, _)| *known == id).unwrap_or_else(|| {
                layers.push((id, Part::default()));
                layers.len() - 1
            });
            let part = &mut layers[at].1;
            // What comes after the download counts from the start again.
            let total = total.or(part.total);
            let is_here = matches!(state, PartState::Done | PartState::Cached);
            let current = if is_here { total } else { current.max(part.current) };
            *part = Part { state, current, total };
            layers.iter().map(|(_, part)| part.clone()).collect()
        };
        let sum = |number: fn(&Part) -> Option<u64>| parts.iter().filter_map(number).sum::<u64>();
        let (current, total) = (sum(|part| part.current), sum(|part| part.total));
        self.show(|row| {
            if total > 0 {
                (row.current, row.total, row.parts) = (Some(current), Some(total), parts);
            }
        });
    }
}

/// Puts variables into the settings of a container, in place of older ones with the same names.
fn set_variables(settings: &mut Value, variables: &BTreeMap<String, String>) {
    let old = settings["Env"].as_array().cloned().unwrap_or_default();
    let is_new = |entry: &Value| {
        let name = entry.as_str().and_then(|it| it.split('=').next()).unwrap_or_default();
        variables.contains_key(name)
    };
    let kept = old.into_iter().filter(|entry| !is_new(entry));
    let new = variables.iter().map(|(name, value)| json!(format!("{name}={value}")));
    settings["Env"] = kept.chain(new).collect();
}
