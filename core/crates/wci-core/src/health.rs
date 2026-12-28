//! Health checks: runs a program in the container from time to time, and looks at its exit code.

use crate::container::{Container, Phase};
use crate::{Engine, Host};
use futures::future::select;
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_api::containers::{Config, Health, HealthCheck, HealthResult, HealthStatus};

// Docker's defaults.
const INTERVAL: Duration = Duration::from_secs(30);
const TIMEOUT: Duration = Duration::from_secs(30);
const RETRIES: i64 = 3;
/// How many results `inspect` shows.
const KEPT_RESULTS: usize = 5;
/// How much of a check's output `inspect` shows, in bytes.
const KEPT_OUTPUT: usize = 4096;

/// The settings of a health check, with the defaults filled in.
struct Schedule {
    interval: Duration,
    timeout: Duration,
    start_period: Duration,
    start_interval: Duration,
    retries: i64,
}

impl Schedule {
    fn new(check: &HealthCheck) -> Self {
        let or = |nanoseconds: i64, default| match u64::try_from(nanoseconds) {
            Ok(0) | Err(_) => default,
            Ok(nanoseconds) => Duration::from_nanos(nanoseconds),
        };
        let interval = or(check.interval, INTERVAL);
        Schedule {
            interval,
            timeout: or(check.timeout, TIMEOUT),
            start_period: or(check.start_period, Duration::ZERO),
            start_interval: or(check.start_interval, interval),
            retries: if check.retries > 0 { check.retries } else { RETRIES },
        }
    }

    /// How long to wait before the next check. Before the container is healthy for the first time,
    /// it can be shorter.
    fn next(&self, status: HealthStatus, runs_for: Duration) -> Duration {
        let is_starting = status == HealthStatus::Starting && runs_for < self.start_period;
        if is_starting { self.start_interval } else { self.interval }
    }
}

/// The container starts, perhaps not for the first time. The old results stay visible.
pub(crate) fn starting_again(last: Option<Health>) -> Health {
    let log = last.map_or(Vec::new(), |health| health.log);
    Health { status: HealthStatus::Starting, failing_streak: 0, log }
}

/// Adds a result. `counts` is false in the start period, when a container may still fail.
fn add(health: &mut Health, result: HealthResult, counts: bool, retries: i64) {
    if result.exit_code == 0 {
        health.failing_streak = 0;
        health.status = HealthStatus::Healthy;
    } else if counts || health.status != HealthStatus::Starting {
        health.failing_streak += 1;
        if health.failing_streak >= retries {
            health.status = HealthStatus::Unhealthy;
        }
    }
    if health.log.len() == KEPT_RESULTS {
        health.log.remove(0);
    }
    health.log.push(result);
}

/// As part of a container's status, for example `Up 5 minutes (healthy)`.
pub(crate) fn in_words(health: &Health) -> &'static str {
    match health.status {
        HealthStatus::Starting => "health: starting",
        other => other.name(),
    }
}

/// The command of a check. `CMD-SHELL` runs in the image's shell.
fn command(config: &Config, check: &HealthCheck) -> Vec<String> {
    let (kind, words) = check.test.split_first().expect("only active checks run");
    if kind != "CMD-SHELL" {
        return words.to_vec();
    }
    let shell = if config.shell.is_empty() {
        vec!["/bin/sh".into(), "-c".into()]
    } else {
        config.shell.clone()
    };
    shell.into_iter().chain(words.iter().cloned()).collect()
}

impl<H: Host> Engine<H> {
    /// Checks a container that has just started, until it ends.
    pub(crate) fn check_health_in_background(&self, container: &Rc<Container<H>>) {
        let check = container.definition().config.healthcheck.clone();
        let Some(check) = check.filter(HealthCheck::is_active) else { return };
        let (engine, container) = (self.for_itself(), container.clone());
        self.spawn(async move {
            let ended = pin!(container.exit_after(container.exits.get()));
            let checks = pin!(engine.check_health(&container, &check));
            select(ended, checks).await;
        });
    }

    async fn check_health(&self, container: &Rc<Container<H>>, check: &HealthCheck) {
        let schedule = Schedule::new(check);
        let command = command(&container.definition().config, check);
        let started = container.state.borrow().started;
        loop {
            let status = container.state.borrow().health.as_ref().map(|health| health.status);
            let Some(status) = status else { return };
            let wait = schedule.next(status, self.now().since(started));
            crate::host::Clock::sleep(self.host.clock(), wait).await;
            // As in Docker, nobody asks a paused container how it is.
            container.changed.until(|| (container.phase() != Phase::Paused).then_some(())).await;

            let start = self.now();
            let probe = {
                let (engine, container) = (self.clone(), container.clone());
                let (command, timeout) = (command.clone(), schedule.timeout);
                // Runs to its end even if the container stops in the meantime, so that no program
                // is left without anybody who looks after it.
                self.complete(async move {
                    engine.run_probe(&container, command, timeout, KEPT_OUTPUT).await
                })
            };
            let (exit_code, output) = match probe.await {
                Ok((Some(code), output)) => (code, String::from_utf8_lossy(&output).into_owned()),
                Ok((None, output)) => {
                    let output = String::from_utf8_lossy(&output);
                    let separator = if output.is_empty() { "" } else { ": " };
                    let limit = describe(schedule.timeout);
                    (-1, format!("Health check exceeded timeout ({limit}){separator}{output}"))
                }
                Err(error) => (-1, error.message),
            };
            if !matches!(container.phase(), Phase::Running | Phase::Paused) {
                return;
            }
            let result = HealthResult { start, end: self.now(), exit_code, output };
            self.add_result(container, result, &schedule);
        }
    }

    fn add_result(&self, container: &Container<H>, result: HealthResult, schedule: &Schedule) {
        let changed = {
            let mut state = container.state.borrow_mut();
            let counts = result.start.since(state.started) >= schedule.start_period;
            let Some(health) = &mut state.health else { return };
            let before = health.status;
            add(health, result, counts, schedule.retries);
            (health.status != before).then_some(health.status)
        };
        if let Some(status) = changed {
            self.save_state(container);
            container.changed.notify();
            self.emit_container(container, format!("health_status: {}", status.name()), []);
        }
    }
}

/// A duration as Docker writes it: `500ms`, `1m30s`.
fn describe(time: Duration) -> String {
    let (minutes, seconds) = (time.as_secs() / 60, time.as_secs() % 60);
    let milliseconds = time.subsec_millis();
    if time < Duration::from_secs(1) {
        return format!("{milliseconds}ms");
    }
    let fraction = match milliseconds {
        0 => String::new(),
        _ => format!(".{milliseconds:03}").trim_end_matches('0').into(),
    };
    let minutes = if minutes > 0 { format!("{minutes}m") } else { String::new() };
    format!("{minutes}{seconds}{fraction}s")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(exit_code: i32) -> HealthResult {
        HealthResult { exit_code, ..HealthResult::default() }
    }

    #[test]
    fn becomes_unhealthy_after_enough_failures() {
        let mut health = starting_again(None);
        add(&mut health, result(1), true, 2);
        assert_eq!((health.status, health.failing_streak), (HealthStatus::Starting, 1));
        add(&mut health, result(1), true, 2);
        assert_eq!((health.status, health.failing_streak), (HealthStatus::Unhealthy, 2));
        add(&mut health, result(0), true, 2);
        assert_eq!((health.status, health.failing_streak), (HealthStatus::Healthy, 0));
        add(&mut health, result(1), true, 2);
        assert_eq!((health.status, health.failing_streak), (HealthStatus::Healthy, 1));
        for _ in 0..9 {
            add(&mut health, result(1), true, 2);
        }
        assert_eq!(health.log.len(), KEPT_RESULTS);
    }

    #[test]
    fn failures_do_not_count_in_the_start_period() {
        let mut health = starting_again(None);
        add(&mut health, result(1), false, 1);
        assert_eq!((health.status, health.failing_streak), (HealthStatus::Starting, 0));
        add(&mut health, result(0), false, 1);
        add(&mut health, result(1), false, 1);
        assert_eq!(health.status, HealthStatus::Unhealthy, "it was healthy before");
    }

    #[test]
    fn checks_more_often_while_starting() {
        let schedule = Schedule::new(&HealthCheck {
            interval: 10_000_000_000,
            start_period: 5_000_000_000,
            start_interval: 1_000_000_000,
            ..HealthCheck::default()
        });
        let next = |status, seconds| schedule.next(status, Duration::from_secs(seconds)).as_secs();
        assert_eq!(next(HealthStatus::Starting, 0), 1);
        assert_eq!(next(HealthStatus::Healthy, 0), 10);
        assert_eq!(next(HealthStatus::Starting, 5), 10);
        assert_eq!(schedule.retries, 3);
        assert_eq!(schedule.timeout, Duration::from_secs(30));
    }

    #[test]
    fn writes_durations_like_docker() {
        for (milliseconds, text) in
            [(500, "500ms"), (1000, "1s"), (1500, "1.5s"), (90_000, "1m30s"), (60_000, "1m0s")]
        {
            assert_eq!(describe(Duration::from_millis(milliseconds)), text);
        }
    }
}
