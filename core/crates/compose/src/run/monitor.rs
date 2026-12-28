//! Follows what happens to the containers of a project, until none of them is left.

use super::labels;
use super::report::Context;
use crate::docker::{Result, is_missing};
use futures::stream::StreamExt;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::Time;
use wci_api::containers::ContainerSummary;
use wci_api::projects::{Change, ContainerState};
use wci_api::system::Event;

pub struct Monitor<'a> {
    context: &'a Context,
    project: &'a str,
    /// All services if there are none.
    services: BTreeSet<String>,
    /// Events from before this are old. This is the time of the Docker, not ours.
    pub since: Time,
}

/// Something that happened to a container.
#[derive(Clone, Debug)]
pub struct Happening {
    pub change: Change,
    pub time: Time,
    /// The container that this one replaces, as it is shown.
    pub replaces: Option<String>,
}

/// What is known while it goes on.
#[derive(Default)]
struct Seen {
    /// The IDs of the containers that are not gone.
    left: BTreeSet<String>,
    /// Those that have ended, but the Docker starts them again.
    restarting: BTreeSet<String>,
}

impl<'a> Monitor<'a> {
    /// Reads the time of the Docker, so everything that starts from now on will be seen.
    pub async fn new(
        context: &'a Context,
        project: &'a str,
        services: BTreeSet<String>,
    ) -> Result<Monitor<'a>> {
        let since = context.docker.time().await?;
        Ok(Monitor { context, project, services, since })
    }

    /// Tells about everything that happens, in the right order. Ends when all containers are gone.
    pub async fn run(&self, mut listener: impl FnMut(Happening)) -> Result<()> {
        let docker = &self.context.docker;
        let mut filters = labels::containers_of(self.project);
        filters.push((labels::ONE_OFF, "False".into()));
        let mut seen = Seen::default();
        for container in docker.containers(&filters, true).await? {
            if self.is_watched(&container.labels) {
                seen.left.insert(container.id);
            }
        }
        let labels =
            [format!("{}={}", labels::PROJECT, self.project), format!("{}=False", labels::ONE_OFF)];
        let filters = json!({ "type": ["container"], "label": labels });
        let mut events = docker.events(filters, Some(self.since), None).await?;
        while !seen.left.is_empty() {
            let Some(event) = events.next().await else { break };
            let event = event?;
            if self.is_watched(&event.actor.attributes)
                && let Some(happening) = self.sort_in(&mut seen, event).await?
            {
                listener(happening);
            }
        }
        Ok(())
    }

    fn is_watched(&self, labels: &BTreeMap<String, String>) -> bool {
        let service = labels.get(labels::SERVICE).map_or("", String::as_str);
        self.services.is_empty() || self.services.contains(service)
    }

    /// The order of events depends on why a container stops. When its program ends, there is only
    /// `die`, and with a restart policy `start` follows. Somebody who stops it causes `stop` and
    /// `die` in any order, but only `stop` if it was just waiting for its restart.
    async fn sort_in(&self, seen: &mut Seen, event: Event) -> Result<Option<Happening>> {
        let id = event.actor.id;
        let attributes = event.actor.attributes;
        let attribute = |name: &str| attributes.get(name).cloned().unwrap_or_default();
        let mut change = Change {
            container: id.clone(),
            name: short_name(&attributes),
            service: attribute(labels::SERVICE),
            code: attribute("exitCode").parse().ok(),
            ..Change::default()
        };
        let mut replaces = None;
        match event.action.as_str() {
            "create" => {
                seen.left.insert(id);
                replaces = attributes.get(labels::REPLACE).cloned();
                change.state = match replaces {
                    Some(_) => ContainerState::Recreated,
                    None => ContainerState::Created,
                };
            }
            "start" => {
                change.state = ContainerState::Started;
                // The restart ends here. If it did not, the next `stop` would count as the end of a
                // wait for a restart, and `die` would tell about the same end again.
                change.restarting = seen.restarting.remove(&id);
                seen.left.insert(id);
            }
            "restart" => change.state = ContainerState::Restarted,
            "die" => {
                change.state = ContainerState::Exited;
                change.restarting = self.will_run(&id).await?.is_some_and(|(will_run, _)| will_run);
                if change.restarting {
                    seen.restarting.insert(id);
                } else {
                    seen.restarting.remove(&id);
                    seen.left.remove(&id);
                }
            }
            "stop" => match self.will_run(&id).await? {
                Some((true, _)) => {
                    seen.restarting.insert(id);
                    return Ok(None);
                }
                found if seen.restarting.remove(&id) => {
                    seen.left.remove(&id);
                    let Some((_, code)) = found else { return Ok(None) };
                    change.state = ContainerState::Exited;
                    change.code = Some(code);
                }
                // `die` says how it has ended.
                _ => return Ok(None),
            },
            "destroy" => {
                seen.restarting.remove(&id);
                seen.left.remove(&id);
                return Ok(None);
            }
            _ => return Ok(None),
        }
        Ok(Some(Happening { change, time: Time(event.time_nano as u64), replaces }))
    }

    /// Whether a container that has just stopped runs again or soon will, and what its program has
    /// returned. Nothing if it is not there any more.
    async fn will_run(&self, id: &str) -> Result<Option<(bool, i64)>> {
        match self.context.docker.container(id).await {
            Ok(details) => {
                let state = details.state;
                Ok(Some((state.restarting || state.running, state.exit_code.into())))
            }
            Err(error) if is_missing(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

/// The attributes of an event are the labels of the container, and its name.
fn short_name(attributes: &BTreeMap<String, String>) -> String {
    use super::labels::Labelled;
    let name = attributes.get("name").cloned().unwrap_or_default();
    let container = ContainerSummary {
        names: vec![format!("/{name}")],
        labels: attributes.clone(),
        ..ContainerSummary::default()
    };
    container.short_name()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::{Client, Docker};
    use futures::executor::block_on;
    use futures::future::{FutureExt, LocalBoxFuture, ready};
    use futures::stream;
    use serde_json::Value;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::rc::Rc;
    use std::time::Duration;
    use wci_core::{ApiError, Request, Response};

    /// A Docker with one container.
    struct OneContainer {
        events: Vec<Value>,
        /// The answers to each question about it. It is gone if there is none.
        states: RefCell<VecDeque<Value>>,
    }

    impl Docker for OneContainer {
        fn request(&self, request: Request) -> LocalBoxFuture<'static, Response> {
            let state =
                || self.states.borrow_mut().pop_front().map(|state| json!({ "State": state }));
            let answer = match request.path.split('?').next().unwrap() {
                "/info" => Some(json!({ "SystemTime": "2026-12-23T20:00:00Z" }).to_string()),
                "/containers/json" => Some(json!([{ "Id": "1" }]).to_string()),
                "/events" => Some(self.events.iter().map(|event| format!("{event}\n")).collect()),
                "/containers/1/json" => state().map(|state| state.to_string()),
                path => panic!("{path}"),
            };
            let response = match answer {
                Some(answer) => Response {
                    status: 200,
                    headers: BTreeMap::new(),
                    body: stream::iter([Ok(answer.into_bytes())]).boxed_local(),
                    input: None,
                },
                None => ApiError::not_found("No such container: 1").into(),
            };
            ready(response).boxed_local()
        }

        fn spawn(&self, _: LocalBoxFuture<'static, ()>) {}

        fn sleep(&self, _: Duration) -> LocalBoxFuture<'static, ()> {
            ready(()).boxed_local()
        }

        fn now(&self) -> Time {
            Time(0)
        }

        fn random(&self, _: &mut [u8]) {}
    }

    /// What people see of events such as `die 1`. The states are the ones at each `stop` and `die`.
    fn follow(events: &[&str], states: &[Value]) -> Vec<String> {
        let event = |text: &&str| {
            let (action, code) = text.split_once(' ').unwrap_or((text, ""));
            let mut attributes = json!({ "name": "p-web-1", labels::SERVICE: "web" });
            if !code.is_empty() {
                attributes["exitCode"] = code.into();
            }
            json!({ "Action": action, "Actor": { "ID": "1", "Attributes": attributes } })
        };
        let events = events.iter().map(event).collect();
        let states = RefCell::new(states.iter().cloned().collect());
        let context = Context::silent(Client::new(Rc::new(OneContainer { events, states })));
        let mut seen = Vec::new();
        block_on(async {
            let monitor = Monitor::new(&context, "p", BTreeSet::new()).await.unwrap();
            let listener = |happening: Happening| {
                let Change { state, code, restarting, .. } = happening.change;
                let code = code.map(|code| format!(" {code}")).unwrap_or_default();
                let restarting = if restarting { ", restarting" } else { "" };
                seen.push(format!("{state:?}{code}{restarting}"));
            };
            monitor.run(listener).await.unwrap();
        });
        seen
    }

    /// The orders come from `internal/logstream/monitor.go` in Docker Compose.
    #[test]
    fn tells_about_each_end_once() {
        let running = json!({ "Running": true });
        let waiting = json!({ "Restarting": true, "ExitCode": 1 });
        let ended = |code: i64| json!({ "Running": false, "ExitCode": code });

        assert_eq!(follow(&["die 3"], &[ended(3)]), ["Exited 3"]);
        for events in [["stop", "die 143"], ["die 143", "stop"]] {
            assert_eq!(follow(&events, &[ended(143), ended(143)]), ["Exited 143"]);
            assert_eq!(follow(&events, &[]), ["Exited 143"], "it is gone already");
        }
        assert_eq!(
            follow(&["die 1", "stop"], &[waiting.clone(), ended(1)]),
            ["Exited 1, restarting", "Exited 1"],
            "somebody has stopped it while it waited"
        );
        assert_eq!(
            follow(&["die 1", "start", "die 1", "destroy"], &[waiting.clone(), waiting]),
            ["Exited 1, restarting", "Started, restarting", "Exited 1, restarting"]
        );
        for last in [["stop", "die 0"], ["die 0", "stop"]] {
            let events = [&["stop", "die 143", "start", "restart"][..], &last].concat();
            let states = [running.clone(), running.clone(), ended(0), ended(0)];
            assert_eq!(
                follow(&events, &states),
                ["Exited 143, restarting", "Started, restarting", "Restarted", "Exited 0"],
                "{last:?} after a restart"
            );
        }
    }
}
