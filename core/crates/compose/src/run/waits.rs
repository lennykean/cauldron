//! Waits until the containers of a service are as another one needs them.

use super::labels::Labelled;
use super::plan::needs_wait;
use super::report::Context;
use super::state::Found;
use crate::docker::{Result, failure};
use crate::go::duration;
use crate::project::{Always, Dependency, Project};
use futures::future::{Either, select, try_join_all};
use std::collections::BTreeMap;
use std::pin::pin;
use std::time::Duration;
use wci_api::Time;
use wci_api::containers::{ContainerState, HealthStatus};

pub const STARTED: &str = "service_started";
pub const HEALTHY: &str = "service_healthy";
pub const COMPLETED: &str = "service_completed_successfully";
/// For `--wait`: without a health check, it is enough that a container runs.
pub const READY: &str = "running_or_healthy";

/// How often to look.
const PERIOD: Duration = Duration::from_millis(500);

pub struct Waiting<'a> {
    pub context: &'a Context,
    pub service: &'a str,
    pub condition: &'a str,
    /// Whether something else fails if this does.
    pub is_required: bool,
    pub containers: Vec<Found>,
}

/// What to do after having looked once.
enum Answer {
    Ready(&'static str),
    NotYet,
    /// The containers will never be ready. The first text is for them, the second for everybody.
    Failed(String, String),
}

/// Gives up after a while. Returns nothing then.
pub async fn within<T>(
    context: &Context,
    time: Option<Duration>,
    work: impl Future<Output = T>,
) -> Option<T> {
    let Some(time) = time else { return Some(work.await) };
    match select(pin!(work), context.docker.sleep(time)).await {
        Either::Left((result, _)) => Some(result),
        Either::Right(_) => None,
    }
}

/// Waits for everything that a service depends on, if it is not a plan that does this.
pub async fn dependencies(
    context: &Context,
    project: &Project,
    dependent: &str,
    dependencies: &BTreeMap<String, Dependency>,
    containers: &[Found],
) -> Result<()> {
    let mut waits = Vec::new();
    for (service, dependency) in dependencies {
        if !needs_wait(project, service, dependency)? {
            continue;
        }
        let is_wanted = |container: &&Found| {
            container.service() == service && !container.is_one_off() && !container.is_hook()
        };
        let containers: Vec<Found> = containers.iter().filter(is_wanted).cloned().collect();
        let is_required = dependency.required.0;
        if containers.is_empty() {
            let message = format!("{dependent} is missing dependency {service}");
            if is_required {
                return Err(failure(message));
            }
            context.warn(message);
            continue;
        }
        let condition = &dependency.condition;
        let waiting = Waiting { context, service, condition, is_required, containers };
        waiting.show("Waiting");
        waits.push(async move { waiting.run(None).await });
    }
    try_join_all(waits).await.map(drop)
}

/// Waits until all services of a project are ready, as `--wait` does.
pub async fn everything(
    context: &Context,
    project: &Project,
    containers: &[Found],
    timeout: Option<Duration>,
) -> Result<()> {
    // Services that others wait for to end will not go on running.
    let ends = |name: &str| {
        let mut others = project.services.values();
        others
            .any(|other| other.dependencies().get(name).is_some_and(|it| it.condition == COMPLETED))
    };
    // Those that only start when somebody wants them can be off.
    let is_off = |name: &String| {
        project.on_demand.contains(name)
            && containers
                .iter()
                .any(|it| it.service() == name && it.state == ContainerState::Created)
    };
    let conditions = project.services.keys().filter(|name| !is_off(name)).map(|name| {
        let condition = if ends(name) { COMPLETED } else { READY };
        let dependency = Dependency {
            condition: condition.into(),
            required: Always(true),
            ..Dependency::default()
        };
        (name.clone(), dependency)
    });
    let conditions = conditions.collect();
    let wait = dependencies(context, project, &project.name, &conditions, containers);
    match within(context, timeout, wait).await {
        Some(result) => result,
        None => Err(failure(format!(
            "application not healthy after {}",
            duration::text(timeout.unwrap_or_default().as_nanos() as i64)
        ))),
    }
}

impl Waiting<'_> {
    pub async fn run(&self, timeout: Option<Duration>) -> Result<()> {
        if let Some(result) = within(self.context, timeout, self.look_until_ready()).await {
            return result;
        }
        if self.is_required {
            return Err(failure("timeout waiting for dependencies"));
        }
        let reason = format!(
            "optional dependency {:?} did not satisfy {:?} before the timeout",
            self.service, self.condition
        );
        self.skip(&reason, &reason);
        Ok(())
    }

    fn skip(&self, reason: &str, warning: &str) {
        for container in &self.containers {
            self.context.skipped(&container.row(), reason);
        }
        self.context.warn(warning);
    }

    pub fn show(&self, text: &str) {
        for container in &self.containers {
            self.context.working(&container.row(), text);
        }
    }

    async fn look_until_ready(&self) -> Result<()> {
        // Right after its start, a container always runs, even if it ends at once.
        let mut looks_now = self.condition != READY;
        loop {
            if !looks_now {
                self.context.docker.sleep(PERIOD).await;
            }
            looks_now = false;
            let answer = match self.condition {
                HEALTHY => self.look_at_health(false).await,
                READY => self.look_at_health(true).await,
                COMPLETED => self.look_at_end().await?,
                other => {
                    self.context.warn(format!(
                        "unsupported depends_on condition {other:?}, skipping wait for {:?}",
                        self.service
                    ));
                    return Ok(());
                }
            };
            match answer {
                Answer::NotYet => {}
                Answer::Ready(text) => {
                    for container in &self.containers {
                        self.context.done(&container.row(), text);
                    }
                    return Ok(());
                }
                Answer::Failed(reason, message) if self.is_required => {
                    if !reason.is_empty() {
                        for container in &self.containers {
                            self.context.error(&container.row(), &reason);
                        }
                    }
                    return Err(failure(message));
                }
                Answer::Failed(..) => {
                    let (reason, warning) = self.optional(answer);
                    self.skip(&reason, &warning);
                    return Ok(());
                }
            }
        }
    }

    /// How a failure is told if it does not matter.
    fn optional(&self, answer: Answer) -> (String, String) {
        let Answer::Failed(_, message) = answer else { unreachable!("nothing else is a failure") };
        let name = self.service;
        let reason = match self.condition {
            READY => format!("optional dependency {name:?} is not running or is unhealthy"),
            HEALTHY => format!("optional dependency {name:?} failed to start"),
            _ => {
                let reason = message.replacen("service", "optional dependency", 1);
                return (reason.clone(), reason);
            }
        };
        let warning = format!("{reason}: {message}");
        (reason, warning)
    }

    async fn look_at_health(&self, running_is_enough: bool) -> Answer {
        match self.health(running_is_enough).await {
            Ok(true) => Answer::Ready("Healthy"),
            Ok(false) => Answer::NotYet,
            Err(error) if running_is_enough => Answer::Failed(String::new(), error.message),
            Err(error) => Answer::Failed(
                format!("dependency {} failed to start", self.service),
                format!("dependency failed to start: {}", error.message),
            ),
        }
    }

    async fn health(&self, running_is_enough: bool) -> Result<bool> {
        let mut is_ready = true;
        for container in &self.containers {
            let details = self.context.docker.container(&container.id).await?;
            let name = details.name.trim_start_matches('/');
            let state = details.state;
            if state.status == ContainerState::Exited {
                let code = state.exit_code;
                return Err(failure(format!("container {name} exited ({code})")));
            }
            let check = details.config.healthcheck;
            let has_check =
                check.is_some_and(|check| check.test.first().is_none_or(|it| it != "NONE"));
            if running_is_enough && !has_check {
                is_ready &= state.status == ContainerState::Running;
                continue;
            }
            let Some(health) = state.health else {
                return Err(failure(format!("container {name} has no healthcheck configured")));
            };
            match health.status {
                HealthStatus::Healthy => {}
                HealthStatus::Starting => is_ready = false,
                HealthStatus::Unhealthy if self.can_recover(state.started_at) => is_ready = false,
                HealthStatus::Unhealthy => {
                    return Err(failure(format!("container {name} is unhealthy")));
                }
                HealthStatus::None => {
                    let message = format!("container {name} had unexpected health status \"none\"");
                    return Err(failure(message));
                }
            }
        }
        Ok(is_ready)
    }

    fn can_recover(&self, start: Time) -> bool {
        let age = self.context.docker.now().milliseconds().saturating_sub(start.milliseconds());
        u128::from(age) < self.context.patience.as_millis()
    }

    async fn look_at_end(&self) -> Result<Answer> {
        let mut has_ended = !self.containers.is_empty();
        for container in &self.containers {
            let state = self.context.docker.container(&container.id).await?.state;
            if state.status != ContainerState::Exited {
                has_ended = false;
            } else if state.exit_code != 0 {
                let message = format!(
                    "service {:?} didn't complete successfully: exit {}",
                    self.service, state.exit_code
                );
                return Ok(Answer::Failed(message.clone(), message));
            }
        }
        Ok(if has_ended { Answer::Ready("Exited") } else { Answer::NotYet })
    }
}
