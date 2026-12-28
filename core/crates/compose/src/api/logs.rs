//! `logs` and `events`: what the containers of a project print, and what happens to them.

use super::World;
use super::answer::{Failure, Reader, Result, lines};
use super::open::{Needs, Opened, open};
use super::operations::show_all;
use crate::docker::{self, LogOptions};
use crate::run::follow::{Follower, Part, Source};
use crate::run::labels::{self, Labelled};
use crate::run::monitor::Monitor;
use crate::run::report::Context;
use crate::run::subject::{Subject, Which};
use futures::channel::mpsc;
use futures::future::join;
use futures::stream::StreamExt;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::Time;
use wci_api::projects::{self, ContainerEvent, ContainerState, Event, What};
use wci_core::{ApiError, Response};

/// Reads a time that somebody has written, such as `42m` for 42 minutes ago.
fn time(name: &str, text: Option<&String>, now: Time) -> Result<Option<Time>> {
    let Some(text) = text.filter(|text| !text.is_empty()) else { return Ok(None) };
    let time = Time::parse_relative(text, now).ok_or_else(|| {
        Failure::invalid(format!(
            "invalid value for {name:?}: failed to parse value as time or duration: {text:?}"
        ))
    })?;
    Ok(Some(time))
}

/// `logs`
pub async fn logs(world: World, request: projects::Logs) -> Result<Response> {
    if request.index.is_some() && request.services.len() != 1 {
        return Err(Failure::invalid("--index requires one service to be selected"));
    }
    let opened = open(&world, &request.project, &request.services, Needs::Little).await?;
    let docker = world.docker;
    let now = docker.time().await?;
    let options = LogOptions {
        follow: request.follow,
        tail: request.tail,
        since: time("since", request.since.as_ref(), now)?,
        until: time("until", request.until.as_ref(), now)?,
        timestamps: request.timestamps,
    };
    let warnings = opened.warnings.clone();
    let logs = Logs { context: Context::silent(docker), options, opened, request };
    let lines = lines(move |mut reader| async move {
        let result = logs.show(&reader).await;
        let what = What::End {
            code: i64::from(result.is_err()),
            error: result.err().map(|error: ApiError| error.message),
        };
        let time = logs.context.docker.now().milliseconds();
        reader.send(&Event { time, what }).await;
    });
    Ok(lines.with_warnings(&warnings))
}

struct Logs {
    context: Context,
    options: LogOptions,
    opened: Opened,
    request: projects::Logs,
}

impl Logs {
    /// The services of the request. Without any, those of the files that do not say `attach: false`.
    fn services(&self) -> Vec<String> {
        let Some(project) = &self.opened.project else { return self.request.services.clone() };
        if !self.request.services.is_empty() {
            return self.request.services.clone();
        }
        let services = project.services.iter();
        let shown: Vec<String> = services
            .filter(|(_, service)| service.attach != Some(false))
            .map(|(name, _)| name.clone())
            .collect();
        if shown.is_empty() { project.services.keys().cloned().collect() } else { shown }
    }

    async fn show(&self, reader: &Reader) -> docker::Result<()> {
        let services = self.services();
        let subject = Subject {
            context: &self.context,
            name: &self.opened.name,
            project: None,
            services: &[],
        };
        // Events count from here on, so nothing gets lost after the list of containers.
        let names: BTreeSet<String> = services.iter().cloned().collect();
        let monitor = match self.options.follow {
            true => Some(Monitor::new(&self.context, &self.opened.name, names).await?),
            false => None,
        };
        let which = Which::WithoutOneOffs;
        let mut containers = match self.request.index {
            Some(index) => {
                vec![subject.container(&services[0], which, true, Some(index)).await?]
            }
            None => subject.containers(which, true, &services).await?,
        };
        containers.sort_by_key(|container| container.name());

        let follower = Follower::new(self.context.docker.clone(), self.options.clone());
        let (sender, busy) = mpsc::unbounded();
        let add = |source: &Source, part| {
            if follower.add(source, part) {
                let _ = sender.unbounded_send(source.id.clone());
            }
        };
        for container in &containers {
            add(&Source::of(container), Part::Output(None));
        }
        let watch = async {
            let Some(monitor) = monitor else { return Ok(()) };
            let mut ended: BTreeMap<String, Time> = BTreeMap::new();
            monitor
                .run(|happening| {
                    let change = happening.change;
                    let source = Source {
                        id: change.container.clone(),
                        name: change.name.clone(),
                        service: change.service.clone(),
                    };
                    match change.state {
                        ContainerState::Started => {
                            let since = ended.get(&source.id).copied();
                            add(&source, Part::Output(since));
                        }
                        ContainerState::Exited => {
                            ended.insert(source.id.clone(), happening.time);
                        }
                        _ => {}
                    }
                    let what = What::Container(change);
                    let time = happening.time.milliseconds();
                    add(&source, Part::Event(Event { time, what }));
                })
                .await
        };
        let watch = async {
            let result = watch.await;
            sender.close_channel();
            result
        };
        join(watch, show_all(&follower, busy, reader)).await.0
    }
}

/// `events`
pub async fn events(world: &World, request: projects::Events) -> Result<Response> {
    let opened = open(world, &request.project, &request.services, Needs::Little).await?;
    let now = world.docker.time().await?;
    let since = time("since", request.since.as_ref(), now)?;
    let until = time("until", request.until.as_ref(), now)?;
    let filters = json!({"label": [format!("{}={}", labels::PROJECT, opened.name)]});
    let mut events = world.docker.events(filters, since, until).await?;
    let lines = lines(move |mut reader| async move {
        while let Some(Ok(event)) = events.next().await {
            let attributes = event.actor.attributes;
            let service = attributes.get(labels::SERVICE).cloned().unwrap_or_default();
            let is_one_off = attributes.get(labels::ONE_OFF).is_some_and(|value| value == "True");
            let is_wanted = request.services.is_empty() || request.services.contains(&service);
            if event.kind != "container" || is_one_off || !is_wanted {
                continue;
            }
            let is_shown = |name: &String| !name.starts_with("com.docker.compose.");
            let attributes = attributes.into_iter().filter(|(name, _)| is_shown(name)).collect();
            let event = ContainerEvent {
                time: Time(event.time_nano as u64).milliseconds(),
                action: event.action,
                container: event.actor.id,
                service,
                attributes,
            };
            reader.send(&event).await;
        }
    });
    Ok(lines.with_warnings(&opened.warnings))
}
