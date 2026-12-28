//! Shows containers to one client: their output, every line once, and in between, what happens to
//! them.
//!
//! The logs of a container have the output of all its runs. Each run is read on its own, because the
//! logs end when the container stops. So somebody has to remember where to go on.

use super::labels::Labelled;
use super::output::{Lines, text, without_times};
use super::state::Found;
use crate::api::Reader;
use crate::docker::{Client, LogOptions, Result, is_missing};
use futures::future::{Either, select};
use futures::stream::StreamExt;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::pin::pin;
use std::time::Duration;
use wci_api::Time;
use wci_api::output::Stream;
use wci_api::projects::{self, Event, Level, Log, What};
use wci_core::Watch;

/// A container whose output is shown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub id: String,
    /// What is written in front of each line.
    pub name: String,
    pub service: String,
}

impl Source {
    pub fn of(container: &Found) -> Source {
        Source {
            id: container.id.clone(),
            name: container.short_name(),
            service: container.service().into(),
        }
    }
}

/// What a client sees of a container.
#[derive(Clone, Debug)]
pub enum Part {
    /// The output of one run, or of all there have been without a time.
    Output(Option<Time>),
    /// Something that has happened to it after that.
    Event(Event),
}

/// How long to wait for more output when the command has ended: only for what is on its way.
const LAST_CALL: Duration = Duration::from_millis(500);

/// The same for containers that have stopped. Their logs end on their own, unless something is wrong.
const LONGEST_END: Duration = Duration::from_secs(10);

pub struct Follower {
    docker: Client,
    /// `timestamps` says whether the client sees the time of each line.
    options: LogOptions,
    /// By the ID of the container.
    queues: RefCell<BTreeMap<String, Queue>>,
    /// When the command has ended. Later output does not belong to it.
    end: Cell<Option<Time>>,
    has_ended: Watch,
}

struct Queue {
    source: Source,
    /// The time of the last line that was shown.
    last: Option<Time>,
    waiting: VecDeque<Part>,
    is_busy: bool,
}

impl Follower {
    pub fn new(docker: Client, options: LogOptions) -> Follower {
        Follower {
            docker,
            options,
            queues: RefCell::default(),
            end: Cell::default(),
            has_ended: Watch::default(),
        }
    }

    /// The command has ended, but its containers can go on.
    pub fn end(&self) {
        self.end.set(Some(self.docker.now()));
        self.has_ended.notify();
    }

    pub fn knows(&self, id: &str) -> bool {
        self.queues.borrow().contains_key(id)
    }

    /// Adds something to show after everything else about this container. Returns whether somebody
    /// has to call [`Follower::show`] now. Otherwise this happens already.
    #[must_use]
    pub fn add(&self, source: &Source, part: Part) -> bool {
        let mut queues = self.queues.borrow_mut();
        let queue = queues.entry(source.id.clone()).or_insert_with(|| Queue {
            source: source.clone(),
            last: None,
            waiting: VecDeque::new(),
            is_busy: false,
        });
        queue.waiting.push_back(part);
        !std::mem::replace(&mut queue.is_busy, true)
    }

    /// Shows everything about a container that waits for it.
    pub async fn show(&self, id: &str, reader: &mut Reader) {
        while let Some((source, part)) = self.next(id) {
            match part {
                Part::Event(event) => reader.send(&event).await,
                Part::Output(since) => match self.show_run(&source, since, reader).await {
                    Ok(()) => {}
                    // It has no more output.
                    Err(error) if is_missing(&error) => {}
                    Err(error) => {
                        let text =
                            format!("Can't retrieve logs for {:?}: {}", source.name, error.message);
                        let what = What::Message { level: Level::Warning, text };
                        reader.send(&Event { time: self.docker.now().milliseconds(), what }).await;
                    }
                },
            }
        }
    }

    fn next(&self, id: &str) -> Option<(Source, Part)> {
        let mut queues = self.queues.borrow_mut();
        let queue = queues.get_mut(id)?;
        let part = queue.waiting.pop_front();
        queue.is_busy = part.is_some();
        Some((queue.source.clone(), part?))
    }

    async fn show_run(
        &self,
        source: &Source,
        since: Option<Time>,
        reader: &mut Reader,
    ) -> Result<()> {
        let docker = &self.docker;
        let last = self.queues.borrow().get(&source.id).and_then(|queue| queue.last);
        let since = self.options.since.max(since).max(last.map(|last| Time(last.0 + 1)));
        let options = LogOptions { since, timestamps: true, ..self.options.clone() };
        let has_terminal = docker.container(&source.id).await?.config.tty;
        let mut output = docker.logs(&source.id, has_terminal, &options).await?;
        let mut streams = [Lines::default(), Lines::default()];
        loop {
            let piece = match select(output.next(), pin!(self.last_call(source))).await {
                Either::Left((piece, _)) => piece,
                Either::Right(_) => return Ok(()),
            };
            let Some(piece) = piece else { break };
            let (stream, data) = piece?;
            for line in streams[usize::from(stream == Stream::Stderr)].add(&data) {
                self.send(source, stream, line, reader).await;
            }
        }
        for (stream, lines) in [Stream::Stdout, Stream::Stderr].into_iter().zip(&mut streams) {
            if let Some(line) = lines.rest() {
                self.send(source, stream, line, reader).await;
            }
        }
        Ok(())
    }

    /// Returns when nobody should wait for more output any longer.
    async fn last_call(&self, source: &Source) {
        self.has_ended.until(|| self.end.get()).await;
        let details = self.docker.container(&source.id).await;
        let runs = details.is_ok_and(|details| details.state.running);
        self.docker.sleep(if runs { LAST_CALL } else { LONGEST_END }).await;
    }

    async fn send(&self, source: &Source, stream: Stream, line: Vec<u8>, reader: &mut Reader) {
        let (line, time) = without_times(line);
        if let (Some(time), Some(end)) = (time, self.end.get())
            && time > end
        {
            return;
        }
        if let Some(queue) = self.queues.borrow_mut().get_mut(&source.id) {
            queue.last = queue.last.max(time);
        }
        let what = What::Log(Log {
            container: source.id.clone(),
            name: source.name.clone(),
            service: source.service.clone(),
            stream: match stream {
                Stream::Stdout => projects::Stream::Stdout,
                Stream::Stderr => projects::Stream::Stderr,
            },
            text: text(line),
            timestamp: time.filter(|_| self.options.timestamps).map(Time::log),
        });
        let time = time.unwrap_or_else(|| self.docker.now());
        reader.send(&Event { time: time.milliseconds(), what }).await;
    }
}
