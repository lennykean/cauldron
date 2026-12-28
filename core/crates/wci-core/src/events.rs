//! News about containers, images, networks and volumes.

use crate::api::{ApiError, Body, JSON, Response, Result, Version, json_line};
use crate::query::{Filters, Query};
use crate::watch::Watch;
use crate::{Engine, Host, Time};
use futures::future::{Either, select};
use futures::stream::{self, StreamExt};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::pin::pin;
use std::rc::Rc;
use wci_api::system::{self, Actor};

/// How many events are kept, for clients that read slowly or ask for the past.
const KEPT: usize = 4096;
/// How much text they can have together, in bytes. Each one repeats all labels of its container.
const KEPT_TEXT: usize = 8 << 20;

#[derive(Default)]
pub(crate) struct Events {
    recent: RefCell<VecDeque<Rc<Event>>>,
    /// How much text those have, in bytes.
    text: Cell<usize>,
    changed: Watch,
    /// How many events there were since the engine started.
    count: Cell<u64>,
}

pub(crate) struct Event {
    kind: &'static str,
    action: String,
    /// The ID of the object, or the name of a volume or of a pulled image.
    id: String,
    /// The one that the object belongs to. Others do not hear about it.
    project: Option<String>,
    attributes: BTreeMap<String, String>,
    time: Time,
}

/// News that Docker does not have. Only whoever asks for this type hears them, so `docker events` shows what it always does.
pub(crate) const OWN: &str = "cauldron";

/// The first version without Docker's older format, which repeats some of the fields.
const WITHOUT_OLD_FIELDS: Version = Version(1, 52);

impl Event {
    fn describe(&self, version: Version) -> system::Event {
        let is_old = version < WITHOUT_OLD_FIELDS && ["container", "image"].contains(&self.kind);
        system::Event {
            status: is_old.then(|| self.action.clone()),
            id: is_old.then(|| self.id.clone()),
            from: self.attributes.get("image").filter(|_| is_old).cloned(),
            kind: self.kind.into(),
            action: self.action.clone(),
            actor: Actor { id: self.id.clone(), attributes: self.attributes.clone() },
            scope: "local".into(),
            time: self.time.seconds() as i64,
            time_nano: self.time.0 as i64,
        }
    }

    /// How much text it has, in bytes.
    fn length(&self) -> usize {
        let attributes = self.attributes.iter().map(|(name, value)| name.len() + value.len());
        self.action.len() + self.id.len() + attributes.sum::<usize>()
    }

    fn passes(&self, filters: &Filters) -> bool {
        // `exec_start` also finds `exec_start: sh`.
        let base = self.action.split_once(':').map_or(self.action.as_str(), |(base, _)| base);
        // A filter such as `container=web` only lets events about this container through.
        let is_about = |kind: &str| {
            filters.any(kind, |value| {
                let name = self.attributes.get("name");
                self.kind == kind
                    && (self.id.starts_with(value) || name.is_some_and(|name| name == value))
            })
        };
        let is_wanted = self.kind != OWN || filters.has("type");
        is_wanted
            && filters.any("type", |value| value == self.kind)
            && filters.any("event", |value| value == self.action || value == base)
            && filters.any("scope", |value| value == "local")
            && ["container", "network", "volume"].into_iter().all(is_about)
            && filters.any("image", |value| {
                let attribute = if self.kind == "image" { "name" } else { "image" };
                self.id == value || self.attributes.get(attribute).is_some_and(|name| name == value)
            })
            && filters.labels(&self.attributes)
    }
}

impl<H: Host> Engine<H> {
    /// Tells everybody about a change who can see the object. Only call this after the change is
    /// visible in lists and details, because clients look there as soon as they get the event.
    pub(crate) fn emit(
        &self,
        project: &Option<String>,
        kind: &'static str,
        action: impl Into<String>,
        id: &str,
        attributes: impl IntoIterator<Item = (String, String)>,
    ) {
        let events = &self.events;
        // No two events have the same time, so that `since` never shows one twice.
        let time = self.unique_time();
        events.count.set(events.count.get() + 1);
        let attributes = attributes.into_iter().collect();
        let (action, id) = (action.into(), id.into());
        let event = Event { kind, action, id, project: project.clone(), attributes, time };
        let mut text = events.text.get() + event.length();
        let mut recent = events.recent.borrow_mut();
        recent.push_back(Rc::new(event));
        // However long the new one is, somebody can wait for it.
        while recent.len() > KEPT || text > KEPT_TEXT && recent.len() > 1 {
            text -= recent.pop_front().map_or(0, |event| event.length());
        }
        events.text.set(text);
        drop(recent);
        events.changed.notify();
    }

    pub(crate) fn stream_events(&self, query: &Query, version: Version) -> Result<Response> {
        let time = |name| match query.text(name) {
            None | Some("0") => Ok(None),
            Some(text) => Time::parse(text).map(Some).ok_or_else(|| {
                ApiError::invalid(format!("invalid value for \"{name}\": \"{text}\""))
            }),
        };
        let (since, until) = (time("since")?, time("until")?);
        let filters = query.filters(&[
            "type",
            "event",
            "container",
            "image",
            "network",
            "volume",
            "label",
            "scope",
        ])?;

        let count = self.events.count.get();
        let next = match since {
            None => count,
            Some(since) => {
                let recent = self.events.recent.borrow();
                count - recent.iter().filter(|event| event.time >= since).count() as u64
            }
        };
        let body = follow(self.clone(), next, until, filters, version);
        Ok(Response::stream(200, JSON, body))
    }
}

/// Sends all events from number `next` on, until the client leaves or the time is over.
fn follow<H: Host>(
    engine: Engine<H>,
    next: u64,
    until: Option<Time>,
    filters: Filters,
    version: Version,
) -> Body {
    stream::unfold(Some((engine, next, filters)), move |state| async move {
        let (engine, mut next, filters) = state?;
        loop {
            let events = &engine.events;
            while next < events.count.get() {
                let event = {
                    let recent = events.recent.borrow();
                    let oldest = events.count.get() - recent.len() as u64;
                    next.checked_sub(oldest).map(|at| recent[at as usize].clone())
                };
                let Some(event) = event else {
                    let why = "Some events were lost, because they were not read in time";
                    return Some((Err(why.into()), None));
                };
                next += 1;
                if until.is_some_and(|until| event.time > until) {
                    return None;
                }
                if engine.sees(&event.project) && event.passes(&filters) {
                    let line = json_line(&event.describe(version));
                    return Some((Ok(line), Some((engine, next, filters))));
                }
            }
            let news = events.changed.until(|| (next < events.count.get()).then_some(()));
            match until {
                None => news.await,
                Some(until) if until <= engine.now() => return None,
                Some(until) => {
                    let end = pin!(engine.sleep_until(until));
                    if let Either::Right(_) = select(pin!(news), end).await {
                        return None;
                    }
                }
            }
        }
    })
    .boxed_local()
}
