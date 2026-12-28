//! One container: what the user asked for, and what has happened to it since.

use crate::change::Before;
use crate::engine::{ProcessOf, StoreOf};
use crate::host::{Exit, Host, Mount, PublishedPort};
use crate::log::Log;
use crate::mounts::MountPoint;
use crate::watch::Watch;
use crate::{Time, config, health};
use futures::lock::Mutex;
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::net::Ipv4Addr;
use std::rc::Rc;
use std::time::Duration;
use wci_api::containers::{Config, Doing, EndedBy, Health, HostConfig, PolicyName, RestartPolicy};
use wci_api::{in_words, signals};

/// All that a container can be, with Docker's words. It is never `Dead` here.
pub(crate) use wci_api::containers::ContainerState as Phase;

pub(crate) struct Container<H: Host> {
    pub id: String,
    /// See [`definition`](Container::definition).
    definition: RefCell<Rc<Definition>>,
    pub state: RefCell<State>,
    pub log: Log<StoreOf<H>>,

    /// Held while the container is starting or being removed, so that only one of them happens.
    pub lock: Mutex<()>,
    /// Told about every change of the state.
    pub changed: Watch,
    /// How often the main program has ended since the engine started.
    pub exits: Cell<u64>,
    /// Shared by current not-running waiters, even if another run starts before they read.
    pub next_stop: RefCell<Rc<Cell<Option<i32>>>>,
    /// Set as soon as the container exists for clients. Before that, it only reserves its name,
    /// its image and its volumes.
    pub is_ready: Cell<bool>,
    pub is_being_removed: Cell<bool>,
    /// Why it is still there, although somebody has tried to remove it.
    pub removal_problems: RefCell<Vec<String>>,
    /// What goes on with it now.
    pub doing: Cell<Option<Doing>>,

    /// The main program, while it runs.
    pub process: RefCell<Option<Rc<ProcessOf<H>>>>,
    pub ports: RefCell<Vec<PublishedPort>>,
    /// What it has got of the person's files since it runs.
    pub given: RefCell<Vec<Mount>>,
    /// The repositories that somebody did not allow, in a container that only clones. Git tries each
    /// submodule twice, and one answer has to be enough.
    pub declined: RefCell<BTreeSet<String>>,
    /// How long the restart policy waits before the next start.
    pub delay: Cell<Duration>,
}

/// What a client has asked for. It only changes when a client asks for something else.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Definition {
    /// Without a slash.
    pub name: String,
    pub created: Time,
    /// The ID of the project that it belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The ID of the image.
    pub image: String,
    pub config: Config,
    pub host_config: HostConfig,
    pub mounts: Vec<MountPoint>,
    pub networks: Vec<NetworkUse>,
    /// Its values before a change, until it has run well with the new ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<Before>,
}

impl Definition {
    /// Whether it needs the image with this ID, for all of its files or at one place.
    pub fn uses_image(&self, id: &str) -> bool {
        let is_mounted =
            |point: &MountPoint| matches!(&point.mount, Mount::Image { image, .. } if image == id);
        self.image == id || self.mounts.iter().any(is_mounted)
    }
}

/// A network that the container connects to when it starts.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct NetworkUse {
    pub id: String,
    pub name: String,
    pub aliases: Option<Vec<String>>,
    /// Names that only this container has for others: `shop-db-1:db`.
    #[serde(default)]
    pub links: Vec<String>,
    /// Only if the user has chosen one.
    #[serde(default)]
    pub address: Option<Ipv4Addr>,
    /// Also only if the user has chosen one.
    #[serde(default)]
    pub mac: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct State {
    pub phase: Phase,
    pub exit_code: i32,
    pub out_of_memory: bool,
    pub memory_limit: bool,
    /// Why the last start failed.
    pub error: String,
    pub started: Time,
    pub finished: Time,
    /// How often the restart policy has started the container again.
    pub restarts: u32,
    /// The user has stopped the container, so the restart policy has to leave it alone.
    pub stopped_by_user: bool,
    /// The name of the container in which somebody has asked for that, such as with `docker stop` in a terminal.
    /// Nothing for the page.
    pub stopped_from: Option<String>,
    /// The program has not ended, but the engine has.
    pub is_lost: bool,
    /// Somebody restarts it, so its end is not one. If the engine ends now, the next one has to start it.
    pub is_restarting: bool,
    pub health: Option<Health>,
    #[serde(skip)]
    pub pid: u32,
}

/// The exit code of a container that was running when the engine stopped, as in Docker.
const LOST: i32 = 255;

impl State {
    /// The program has ended.
    pub fn finish(&mut self, exit: Exit, now: Time, phase: Phase) {
        self.phase = phase;
        self.exit_code = exit.code;
        self.out_of_memory = exit.out_of_memory;
        self.memory_limit = exit.memory_limit;
        self.finished = now;
        self.is_lost = exit.is_lost && !self.stopped_by_user;
        self.pid = 0;
    }

    /// Nothing if the program has ended by itself, or has not ended.
    pub fn ended_by(&self) -> Option<EndedBy> {
        match self.phase {
            Phase::Exited if self.is_lost => Some(EndedBy::Engine),
            Phase::Exited if self.stopped_by_user => Some(EndedBy::User),
            _ => None,
        }
    }

    /// For people, for example `Up 5 minutes (healthy)`.
    pub fn in_words(&self, now: Time) -> String {
        let ago = |time| in_words(now.since(time));
        match self.phase {
            Phase::Created => "Created".into(),
            Phase::Running => {
                let health = match &self.health {
                    Some(health) => format!(" ({})", health::in_words(health)),
                    None => String::new(),
                };
                format!("Up {}{health}", ago(self.started))
            }
            Phase::Paused => format!("Up {} (Paused)", ago(self.started)),
            Phase::Restarting => {
                format!("Restarting ({}) {} ago", self.exit_code, ago(self.finished))
            }
            Phase::Exited => format!("Exited ({}) {} ago", self.exit_code, ago(self.finished)),
            Phase::Removing => "Removal In Progress".into(),
            Phase::Dead => "Dead".into(),
        }
    }

    /// The engine has started again. Whatever was running then is gone. Returns whether the restart
    /// policy starts the container now.
    pub fn restore(&mut self, policy: &RestartPolicy, now: Time) -> bool {
        // Nobody wanted it to stop for good.
        if std::mem::take(&mut self.is_restarting) && self.phase == Phase::Exited {
            (self.stopped_by_user, self.is_lost) = (false, true);
        }
        let was_active = self.phase.is_active() || self.is_lost;
        if matches!(self.phase, Phase::Running | Phase::Paused) {
            self.finish(
                Exit { code: LOST, out_of_memory: false, memory_limit: false, is_lost: true },
                now,
                Phase::Exited,
            );
            self.is_lost = true;
        } else if self.phase.is_active() {
            self.phase = Phase::Exited;
        }
        let has_run = self.started != Time::NEVER;
        match policy.name {
            PolicyName::No => false,
            // Docker also starts it if the user had stopped it.
            PolicyName::Always => has_run,
            PolicyName::UnlessStopped => has_run && !self.stopped_by_user,
            PolicyName::OnFailure => {
                was_active
                    && !self.stopped_by_user
                    && applies(policy, self.exit_code, self.restarts)
            }
        }
    }
}

/// Whether a container that has ended by itself starts again.
pub(crate) fn applies(policy: &RestartPolicy, exit_code: i32, restarts: u32) -> bool {
    match policy.name {
        PolicyName::No => false,
        PolicyName::Always | PolicyName::UnlessStopped => true,
        PolicyName::OnFailure => {
            let limit = policy.maximum_retry_count;
            exit_code != 0 && (limit == 0 || i64::from(restarts) < limit)
        }
    }
}

const FIRST_DELAY: Duration = Duration::from_millis(100);
const LONGEST_DELAY: Duration = Duration::from_secs(60);

/// How long to wait before the next start, if the last wait was `last`. The wait doubles each time.
/// A program that ran for at least 10 seconds gets a new chance.
pub(crate) fn next_delay(last: Duration, ran_for: Duration) -> Duration {
    if last.is_zero() || ran_for >= Duration::from_secs(10) {
        return FIRST_DELAY;
    }
    (last * 2).min(LONGEST_DELAY)
}

impl<H: Host> Container<H> {
    pub fn new(id: String, definition: Definition, state: State) -> Rc<Self> {
        Rc::new(Container {
            log: Log::new(&id),
            id,
            definition: RefCell::new(Rc::new(definition)),
            state: RefCell::new(state),
            lock: Mutex::default(),
            changed: Watch::default(),
            exits: Cell::default(),
            next_stop: RefCell::default(),
            is_ready: Cell::default(),
            is_being_removed: Cell::default(),
            removal_problems: RefCell::default(),
            doing: Cell::default(),
            process: RefCell::default(),
            ports: RefCell::default(),
            given: RefCell::default(),
            declined: RefCell::default(),
            delay: Cell::default(),
        })
    }

    pub fn phase(&self) -> Phase {
        self.state.borrow().phase
    }

    /// What the container is like at this moment. The result stays the same if it changes later.
    pub fn definition(&self) -> Rc<Definition> {
        self.definition.borrow().clone()
    }

    /// The caller has to save it before that.
    pub fn redefine(&self, definition: Definition) {
        *self.definition.borrow_mut() = Rc::new(definition);
    }

    pub fn name(&self) -> String {
        self.definition().name.clone()
    }

    pub fn has_terminal(&self) -> bool {
        self.definition().config.tty
    }

    /// Waits until the container is neither starting nor being removed.
    pub async fn settled(&self) {
        drop(self.lock.lock().await);
    }

    /// Waits until the main program has ended once more than `exits` times.
    pub async fn exit_after(&self, exits: u64) {
        self.changed.until(|| (self.exits.get() > exits).then_some(())).await;
    }

    /// Whether a client that sends this signal wants the container to stop for good.
    ///
    /// This is Docker's rule. If the image or the user has not chosen a stop signal, Docker takes
    /// every signal for one.
    pub fn is_stopped_by(&self, signal: u8) -> bool {
        let definition = self.definition();
        let config = &definition.config;
        signal == signals::KILL
            || config.stop_signal.is_empty()
            || signal == config::stop_signal(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: u64 = 1_000_000_000;

    fn policy(name: PolicyName, maximum_retry_count: i64) -> RestartPolicy {
        RestartPolicy { name, maximum_retry_count }
    }

    #[test]
    fn waits_longer_each_time() {
        let short = Duration::from_millis(5);
        let mut delays = vec![next_delay(Duration::ZERO, short)];
        for _ in 0..11 {
            delays.push(next_delay(*delays.last().unwrap(), short));
        }
        let delays: Vec<_> = delays.iter().map(Duration::as_millis).collect();
        assert_eq!(delays[..4], [100, 200, 400, 800]);
        assert_eq!(delays[9..], [51_200, 60_000, 60_000]);
        let after_long_run = next_delay(LONGEST_DELAY, Duration::from_secs(10));
        assert_eq!(after_long_run, FIRST_DELAY);
    }

    #[test]
    fn policies_decide_after_an_exit() {
        use PolicyName::*;
        assert!(!applies(&policy(No, 0), 1, 0));
        assert!(applies(&policy(Always, 0), 0, 100));
        assert!(applies(&policy(UnlessStopped, 0), 0, 100));
        assert!(!applies(&policy(OnFailure, 0), 0, 0));
        assert!(applies(&policy(OnFailure, 0), 1, 100));
        assert!(applies(&policy(OnFailure, 2), 1, 1));
        assert!(!applies(&policy(OnFailure, 2), 1, 2));
    }

    #[test]
    fn policies_decide_when_the_engine_starts() {
        use Phase::*;
        use PolicyName::*;
        let starts = |name, phase, stopped_by_user, exit_code| {
            let started = if phase == Created { Time::NEVER } else { Time(SECOND) };
            let mut state =
                State { phase, stopped_by_user, exit_code, started, ..State::default() };
            state.restore(&policy(name, 0), Time(2 * SECOND))
        };
        assert!(!starts(No, Running, false, 0));
        assert!(starts(Always, Running, false, 0));
        assert!(starts(Always, Restarting, false, 1));
        assert!(starts(Always, Exited, true, 0), "as in Docker, although the user stopped it");
        assert!(!starts(Always, Created, false, 0), "it has never run");
        assert!(starts(UnlessStopped, Running, false, 0));
        assert!(!starts(UnlessStopped, Exited, true, 0));
        assert!(starts(OnFailure, Running, false, 0), "it did not end by itself");
        assert!(starts(OnFailure, Restarting, false, 1));
        assert!(!starts(OnFailure, Exited, true, 143));
        assert!(!starts(OnFailure, Exited, false, 1), "it has no tries left");
    }

    #[test]
    fn what_was_running_has_the_exit_code_255() {
        let mut state =
            State { phase: Phase::Running, started: Time(SECOND), pid: 5, ..State::default() };
        state.restore(&policy(PolicyName::No, 0), Time(61 * SECOND));
        assert_eq!((state.phase, state.exit_code, state.pid), (Phase::Exited, 255, 0));
        assert_eq!(state.in_words(Time(125 * SECOND)), "Exited (255) About a minute ago");
    }

    #[test]
    fn a_restart_goes_on_with_the_next_engine() {
        // Between the stop and the start, it looks as if somebody had stopped it.
        let stopped = State {
            phase: Phase::Exited,
            started: Time(SECOND),
            stopped_by_user: true,
            ..State::default()
        };
        let policy = policy(PolicyName::UnlessStopped, 0);
        for is_restarting in [false, true] {
            let mut state = State { is_restarting, ..stopped.clone() };
            assert_eq!(state.restore(&policy, Time(2 * SECOND)), is_restarting);
            let ended_by = if is_restarting { EndedBy::Engine } else { EndedBy::User };
            assert_eq!(state.ended_by(), Some(ended_by));
        }
    }

    #[test]
    fn the_status_reads_like_dockers() {
        let mut state = State { started: Time(SECOND), ..State::default() };
        assert_eq!(state.in_words(Time(3 * SECOND)), "Created");
        state.phase = Phase::Running;
        assert_eq!(state.in_words(Time(3 * SECOND)), "Up 2 seconds");
        state.health = Some(health::starting_again(None));
        assert_eq!(state.in_words(Time(3 * SECOND)), "Up 2 seconds (health: starting)");
        state.finish(
            Exit { code: 3, out_of_memory: false, memory_limit: false, is_lost: false },
            Time(3 * SECOND),
            Phase::Restarting,
        );
        assert_eq!(state.in_words(Time(3 * SECOND)), "Restarting (3) Less than a second ago");
    }

    #[test]
    fn lost_exit_keeps_engine_marker_unless_user_stopped() {
        let mut running =
            State { phase: Phase::Running, started: Time(SECOND), pid: 5, ..State::default() };
        running.finish(
            Exit { code: 255, out_of_memory: false, memory_limit: false, is_lost: true },
            Time(2 * SECOND),
            Phase::Exited,
        );
        assert_eq!(running.ended_by(), Some(EndedBy::Engine));
        assert!(running.restore(&policy(PolicyName::OnFailure, 0), Time(3 * SECOND)));
        assert_eq!(running.ended_by(), Some(EndedBy::Engine));

        let mut stopping = State {
            phase: Phase::Running,
            started: Time(SECOND),
            stopped_by_user: true,
            ..State::default()
        };
        stopping.finish(
            Exit { code: 255, out_of_memory: false, memory_limit: false, is_lost: true },
            Time(2 * SECOND),
            Phase::Exited,
        );
        assert_eq!(stopping.ended_by(), Some(EndedBy::User));
    }
}
