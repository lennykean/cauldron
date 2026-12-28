//! Says what the containers of a project do now. That comes from the containers themselves.

use crate::api::Known;
use crate::rows::{LINES, add_lines, off};
use crate::words;
use futures::future::try_join_all;
use futures::stream::StreamExt;
use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
use wci_api::PROJECT as OWNER;
use wci_api::containers::{ContainerDetails, ContainerState, EndedBy, HealthStatus};
use wci_api::environments::{Container, Problem, Starts, State};
use wci_compose::docker::{Client, LogOptions, Result, is_missing};
use wci_compose::run::labels::{ONE_OFF, PROJECT, SERVICE};

/// Many Compose files give a database half a minute to start. Here everything is slower, and more so
/// while the other containers start too. So a health check only counts as failed after so many
/// seconds.
pub const SLOWEST_START: u32 = 300;

/// How long nobody has to know why a container is not ready, in milliseconds.
const PATIENCE: u64 = 20_000;

/// The last lines of programs that have ended, by the ID of the container and the time of the end.
#[derive(Default)]
pub struct Ends(RefCell<BTreeMap<String, (u64, Vec<String>)>>);

/// The containers of all services, one for each, by the name of the project.
pub async fn of_projects(docker: &Client) -> Result<BTreeMap<String, Vec<ContainerDetails>>> {
    let all = docker.containers(&[(PROJECT, String::new())], true).await?;
    let is_service = |labels: &BTreeMap<String, String>| {
        // Somebody can use the name of another project for a Compose project of their own.
        let is_own = labels.get(OWNER).is_none_or(|owner| labels.get(PROJECT) == Some(owner));
        is_own && labels.get(ONE_OFF).is_none_or(|it| it != "True")
    };
    let own = all.iter().filter(|container| is_service(&container.labels));
    let details = own.map(|container| async {
        match docker.container(&container.id).await {
            Ok(details) => Ok(Some(details)),
            Err(error) if is_missing(&error) => Ok(None),
            Err(error) => Err(error),
        }
    });
    let mut found: BTreeMap<String, Vec<ContainerDetails>> = BTreeMap::new();
    for details in try_join_all(details).await?.into_iter().flatten() {
        let label = |name: &str| details.config.labels.get(name).cloned().unwrap_or_default();
        let list = found.entry(label(PROJECT)).or_default();
        // Of several containers for a service, one that runs says more than one that does not.
        let service = label(SERVICE);
        let same = list.iter_mut().find(|it| it.config.labels.get(SERVICE) == Some(&service));
        match same {
            Some(known) if known.state.running || !details.state.running => {}
            Some(known) => *known = details,
            None => list.push(details),
        }
    }
    Ok(found)
}

/// Puts what is known about the services together with their containers. `start` is when the container
/// to work in has started, if it runs.
pub async fn rows(
    docker: &Client,
    known: &Known,
    mut rows: Vec<Container>,
    containers: &[ContainerDetails],
    start: Option<u64>,
) -> Vec<Container> {
    for details in containers {
        let service = details.config.labels.get(SERVICE).cloned().unwrap_or_default();
        let position = rows.iter().position(|row| row.service.as_ref() == Some(&service));
        let index = position.unwrap_or_else(|| {
            // Somebody has added it to the project since then.
            rows.push(Container {
                name: service.clone(),
                service: Some(service),
                image: Some(details.config.image.clone()),
                ..Container::default()
            });
            rows.len() - 1
        });
        let row = &mut rows[index];
        let ended = details.state.finished_at.milliseconds();
        let is_off = !details.state.running && details.state.error.is_empty();
        if row.starts != Starts::Always && is_off && start.is_none_or(|start| ended < start) {
            // It has not run since the project has started, and does not have to.
            row.container = Some(details.id.clone());
            turn_off(row);
            continue;
        }
        describe(docker, known, row, details).await;
    }
    let is_there = |row: &Container| {
        let service = row.service.as_ref();
        containers.iter().any(|it| it.config.labels.get(SERVICE) == service)
    };
    for row in rows.iter_mut().filter(|row| row.service.is_some() && !is_there(row)) {
        row.container = None;
        // Somebody has removed it.
        if matches!(row.state, State::Running | State::Done) {
            match row.starts {
                Starts::Always => {
                    let removed = words::REMOVED.into();
                    (row.state, row.text, row.problem) = (State::Stopped, removed, None);
                }
                _ => turn_off(row),
            }
        }
    }
    rows
}

/// Whether it runs, or ran when the engine stopped.
pub fn ran(details: &ContainerDetails) -> bool {
    details.state.running || details.state.ended_by == Some(EndedBy::Engine)
}

fn turn_off(row: &mut Container) {
    (row.state, row.text, row.problem) =
        (State::Stopped, off(row.starts, row.container.is_some()).into(), None);
    (row.current, row.total) = (None, None);
    row.parts.clear();
}

/// Changes a row to what its container does now.
pub async fn describe(
    docker: &Client,
    known: &Known,
    row: &mut Container,
    details: &ContainerDetails,
) {
    let state = &details.state;
    let since = state.started_at.max(state.finished_at).milliseconds();
    let now = docker.now().milliseconds();
    row.container = Some(details.id.clone());
    let ended = || words::ended(state.exit_code.into(), state.oom_killed);
    let (new, text) = match state.status {
        ContainerState::Running => {
            let health = state.health.as_ref();
            let last = health.and_then(|health| health.log.last()).map(|check| &*check.output);
            let last = last.map(|text| text.trim().lines().last().unwrap_or_default());
            let last = last.filter(|text| !text.is_empty());
            match health.map_or(HealthStatus::None, |health| health.status) {
                HealthStatus::None => (State::Running, words::RUNS.into()),
                HealthStatus::Healthy => (State::Running, words::HEALTHY.into()),
                HealthStatus::Starting if now < since + PATIENCE => {
                    (State::Working, words::NOT_READY.into())
                }
                HealthStatus::Starting => (State::Working, words::not_ready(last)),
                HealthStatus::Unhealthy if now < since + u64::from(SLOWEST_START) * 1000 => {
                    (State::Working, words::not_ready(last))
                }
                HealthStatus::Unhealthy => (State::Failed, words::unhealthy(last)),
            }
        }
        ContainerState::Paused => (State::Stopped, words::PAUSED.into()),
        ContainerState::Restarting => (State::Failed, words::starts_again(&ended())),
        ContainerState::Removing => (State::Working, words::STOPS.into()),
        // It could not be started. The end before that does not matter any more.
        ContainerState::Created | ContainerState::Exited if !state.error.is_empty() => {
            (State::Failed, state.error.clone())
        }
        ContainerState::Created => (row.state, row.text.clone()),
        _ if state.ended_by.is_some() => (State::Stopped, words::STOPPED.into()),
        _ if state.exit_code == 0 && row.is_task => (State::Done, words::FINISHED.into()),
        _ => (State::Failed, ended()),
    };
    row.problem = match new {
        State::Failed => {
            let output = known.ends.output(docker, details).await;
            Some(Problem { text: text.clone(), output, ..Problem::default() })
        }
        State::Running => None,
        // It needs the file for the next start.
        _ => row.problem.take().filter(|problem| problem.missing.is_some()),
    };
    if (row.state, &row.text) != (new, &text) {
        (row.state, row.text, row.since) = (new, text, since);
        (row.current, row.total) = (None, None);
        row.parts.clear();
    }
}

impl Ends {
    /// The last lines of a program that has ended.
    async fn output(&self, docker: &Client, details: &ContainerDetails) -> Vec<String> {
        let time = details.state.started_at.max(details.state.finished_at).milliseconds();
        let known = self.0.borrow().get(&details.id).cloned();
        if let Some((_, lines)) = known.filter(|(when, _)| *when == time) {
            return lines;
        }
        let options = LogOptions { tail: Some(LINES as u64), ..LogOptions::default() };
        let mut lines = VecDeque::new();
        let mut rest = String::new();
        if let Ok(mut output) = docker.logs(&details.id, details.config.tty, &options).await {
            while let Some(Ok((_, data))) = output.next().await {
                rest.push_str(&String::from_utf8_lossy(&data));
                if let Some((whole, last)) = rest.rsplit_once('\n') {
                    add_lines(&mut lines, whole);
                    rest = last.into();
                }
            }
        }
        add_lines(&mut lines, &rest);
        let lines: Vec<String> = lines.into();
        self.0.borrow_mut().insert(details.id.clone(), (time, lines.clone()));
        lines
    }

    /// Forgets those of containers that are gone.
    pub fn keep_only(&self, is_there: impl Fn(&str) -> bool) {
        self.0.borrow_mut().retain(|id, _| is_there(id));
    }
}
