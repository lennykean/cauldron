//! What is known about the steps of a build. The engine tells it little by little.

use crate::base64;
use crate::go::time::{SECOND, Time};
use crate::go::units::two_digits;
use std::collections::BTreeMap;
use std::time::Instant;
use wci_api::build::{Log, News, Status, Vertex};

/// The error of a step that had to stop because another one has failed.
const CANCELED: &str = "context canceled";

/// A step, such as `[2/5] RUN make`.
pub struct Step {
    id: String,
    pub name: String,
    /// An earlier build has done it.
    pub is_cached: bool,
    pub error: String,
    /// When it ran, by the clock of the engine. A step can go on after it was done.
    ran: BTreeMap<(i64, u32), Option<Time>>,
    /// When this program heard that it runs. The engine can have another clock.
    heard: Instant,
    /// For example the layers that it downloads.
    pub parts: Vec<Part>,
    /// What its program has printed, each line with the time since the start.
    pub lines: Vec<String>,
    /// The last line is not complete yet.
    pub is_open: bool,
    /// How much its program has printed, in bytes.
    pub printed: usize,
}

pub struct Part {
    pub status: Status,
    heard: Instant,
    /// How often there was something new about it.
    pub news: u32,
}

impl Step {
    pub fn is_over(&self) -> bool {
        !self.ran.is_empty() && self.ran.values().all(Option::is_some)
    }

    pub fn is_running(&self) -> bool {
        self.ran.values().any(Option::is_none)
    }

    pub fn is_canceled(&self) -> bool {
        self.error.ends_with(CANCELED)
    }

    pub fn has_failed(&self) -> bool {
        !self.error.is_empty() && !self.is_canceled()
    }

    /// When it was done, to put steps in this order.
    pub fn end(&self) -> (i64, u32) {
        let ends = self.ran.values().flatten().map(|end| (end.seconds, end.nanoseconds));
        ends.max().unwrap_or_default()
    }

    /// How long it has taken until now.
    pub fn seconds(&self, now: Instant) -> f64 {
        let mut total = 0.0;
        let mut until: Option<Time> = None;
        for (&(seconds, nanoseconds), end) in &self.ran {
            let start = Time { seconds, nanoseconds };
            let Some(end) = *end else {
                return total + now.saturating_duration_since(self.heard).as_secs_f64();
            };
            // Times that overlap only count once.
            let start = until.filter(|until| between(start, *until) > 0.0).unwrap_or(start);
            let took = between(start, end);
            total += took;
            if took > 0.0 || until.is_none() {
                until = Some(end);
            }
        }
        total
    }

    fn change(&mut self, vertex: &Vertex, now: Instant) {
        self.name.clone_from(&vertex.name);
        self.is_cached = vertex.cached;
        self.error.clone_from(&vertex.error);
        let time = |text: &Option<String>| text.as_deref().and_then(Time::parse);
        let Some(start) = time(&vertex.started) else { return };
        if !self.is_running() {
            self.heard = now;
        }
        self.ran.insert((start.seconds, start.nanoseconds), time(&vertex.completed));
    }

    fn print(&mut self, log: &Log) {
        let start = self.ran.last_key_value();
        let start = start.map(|(&(seconds, nanoseconds), _)| Time { seconds, nanoseconds });
        let time = Time::parse(&log.timestamp).zip(start);
        let seconds = time.map_or(0.0, |(now, start)| between(start, now));
        // Always as wide, up to 1000 seconds.
        let digits = if seconds < 10.0 { 3 } else { 2 - usize::from(seconds >= 100.0) };
        let data = base64::decode(&log.data).unwrap_or_default();
        self.printed += data.len();
        let text = String::from_utf8_lossy(&data);
        for piece in text.split_inclusive('\n') {
            let line = piece.strip_suffix('\n');
            let text = line.unwrap_or(piece);
            match self.lines.last_mut() {
                Some(last) if self.is_open => last.push_str(text),
                _ => self.lines.push(format!("{seconds:.digits$} {text}")),
            }
            self.is_open = line.is_none();
        }
    }
}

impl Part {
    pub fn is_over(&self) -> bool {
        self.status.completed.is_some()
    }

    /// `extracting 4f4fb700ef54`
    pub fn name(&self) -> String {
        let Status { id, name, .. } = &self.status;
        // For most parts, the ID says it all.
        if name.is_empty() || id.contains(&**name) || id.contains([' ', ':']) {
            return id.clone();
        }
        format!("{name} {id}")
    }

    /// `1.20MB / 30.00MB`, or nothing if nobody knows it.
    pub fn size(&self) -> String {
        let Status { total, current, .. } = self.status;
        match (total, current) {
            (0, 0) => String::new(),
            (0, current) => two_digits(current),
            (total, current) => format!("{} / {}", two_digits(current), two_digits(total)),
        }
    }

    /// How long it had taken when the engine said the last thing about it.
    pub fn seconds(&self) -> f64 {
        let time = |text: &Option<String>| text.as_deref().and_then(Time::parse);
        let end = time(&self.status.completed).or(Time::parse(&self.status.timestamp));
        time(&self.status.started).zip(end).map_or(0.0, |(start, end)| between(start, end))
    }

    /// How long it has taken until now.
    pub fn seconds_until(&self, now: Instant) -> f64 {
        if self.is_over() {
            return self.seconds();
        }
        self.seconds() + now.saturating_duration_since(self.heard).as_secs_f64()
    }
}

/// In seconds.
fn between(start: Time, end: Time) -> f64 {
    let whole = (end.seconds - start.seconds) as f64;
    let rest = f64::from(end.nanoseconds) - f64::from(start.nanoseconds);
    (whole + rest / SECOND as f64).max(0.0)
}

#[derive(Default)]
pub struct Trace {
    pub steps: Vec<Step>,
    /// The ones that have begun, in this order.
    pub begun: Vec<usize>,
}

impl Trace {
    /// Takes in what is new. Returns which steps it is about, one of them for each piece of news.
    pub fn add(&mut self, news: &News, now: Instant) -> Vec<usize> {
        let mut changed = Vec::new();
        for vertex in &news.vertexes {
            let at = self.find(&vertex.digest).unwrap_or_else(|| {
                self.steps.push(Step {
                    id: vertex.digest.clone(),
                    name: String::new(),
                    is_cached: false,
                    error: String::new(),
                    ran: BTreeMap::new(),
                    heard: now,
                    parts: Vec::new(),
                    lines: Vec::new(),
                    is_open: false,
                    printed: 0,
                });
                self.steps.len() - 1
            });
            self.steps[at].change(vertex, now);
            if vertex.started.is_some() {
                changed.push(at);
                if !self.begun.contains(&at) {
                    self.begun.push(at);
                }
            }
        }
        for status in &news.statuses {
            let Some(at) = self.find(&status.vertex) else { continue };
            if status.started.is_none() {
                continue;
            }
            let parts = &mut self.steps[at].parts;
            match parts.iter_mut().find(|part| part.status.id == status.id) {
                Some(part) => {
                    part.status.clone_from(status);
                    part.heard = now;
                    part.news += 1;
                }
                None => parts.push(Part { status: status.clone(), heard: now, news: 1 }),
            }
            changed.push(at);
        }
        for log in &news.logs {
            let Some(at) = self.find(&log.vertex) else { continue };
            self.steps[at].print(log);
            changed.push(at);
        }
        changed
    }

    fn find(&self, id: &str) -> Option<usize> {
        self.steps.iter().position(|step| step.id == id)
    }

    /// What the programs of steps that have failed said in the end.
    pub fn failures(&self, most: usize) -> String {
        let mut out = String::new();
        for step in self.begun.iter().map(|&at| &self.steps[at]).filter(|step| step.has_failed()) {
            let lines = &step.lines[step.lines.len().saturating_sub(most)..];
            let lines: String = lines.iter().map(|line| format!("{line}\n")).collect();
            out += &format!("------\n > {}:\n{lines}------\n", step.name);
        }
        out
    }
}
