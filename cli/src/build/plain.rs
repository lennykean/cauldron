//! Prints a build as text, in the format of BuildKit. If several steps run at the same time, the
//! output changes from one to the other, but not too often:
//!
//! ```text
//! #3 [2/4] RUN make
//! #3 0.412 cc -o app main.c
//! #3 ...
//!
//! #4 [docs 2/2] RUN ./build-docs
//! #4 DONE 1.2s
//! ```

use super::trace::{Part, Step, Trace};
use std::collections::BTreeSet;
use std::fmt::Write;
use std::time::{Duration, Instant};

/// The output stays with one step for at least this long, and longer if it says most of the news.
const SHORTEST: Duration = Duration::from_secs(5);
/// No step has to wait longer than this.
const LONGEST: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct Printer {
    /// The step that the last lines are about, if it still goes on.
    current: Option<usize>,
    /// Steps with something that nobody has seen yet.
    waiting: BTreeSet<usize>,
    shown: Vec<Shown>,
    last_number: usize,
}

/// What is printed of a step.
struct Shown {
    number: usize,
    lines: usize,
    /// How much of the last line, if it was not complete.
    of_last: usize,
    /// For each of its parts: how many news about it, and how much of it was done.
    parts: Vec<(u32, u64, Instant)>,
    /// How much was new since the output went to another step, and since when.
    news: u32,
    since: Instant,
}

impl Printer {
    /// Returns what to print now.
    pub fn print(&mut self, trace: &Trace, now: Instant) -> String {
        let mut out = String::new();
        let before = self.current;
        let (mut over, others): (Vec<usize>, Vec<usize>) =
            self.waiting.iter().partition(|&&at| trace.steps[at].is_over());
        // First comes what is done, and before all others the step that is shown already.
        over.sort_by_key(|&at| (Some(at) != before, trace.steps[at].end()));
        for &at in &over {
            self.step(trace, at, now, &mut out);
        }
        if let Some(at) = before.filter(|at| others.contains(at)) {
            self.step(trace, at, now, &mut out);
        }
        if let Some(at) = self.next(trace, before, &others, now) {
            self.step(trace, at, now, &mut out);
        }
        out
    }

    /// Nothing comes after this. Returns what is missing at the end of the last line.
    pub fn end(&mut self) -> &'static str {
        let shown = self.current.take().map(|at| &mut self.shown[at]);
        shown.map_or("", |shown| if std::mem::take(&mut shown.of_last) > 0 { "\n" } else { "" })
    }

    /// `changed` are the steps that something is new about.
    pub fn notice(&mut self, changed: &[usize], now: Instant) {
        for &at in changed {
            while self.shown.len() <= at {
                self.shown.push(Shown {
                    number: 0,
                    lines: 0,
                    of_last: 0,
                    parts: Vec::new(),
                    news: 0,
                    since: now,
                });
            }
            let shown = &mut self.shown[at];
            if shown.news == 0 {
                shown.since = now;
            }
            shown.news += 1;
            self.waiting.insert(at);
        }
    }

    /// The step to go to, if any. `others` are the ones that go on and have something new, and
    /// `before` is the one that was shown until now.
    fn next(
        &self,
        trace: &Trace,
        before: Option<usize>,
        others: &[usize],
        now: Instant,
    ) -> Option<usize> {
        let goes_on = before.filter(|&at| trace.steps[at].is_running());
        if others.is_empty() {
            // Any other one that runs, so that people see what goes on.
            let mut running = trace.begun.iter().copied();
            let running = running.find(|&at| trace.steps[at].is_running());
            return if goes_on.is_some() { None } else { running };
        }
        let waited = |at: usize| now.saturating_duration_since(self.shown[at].since);
        let has_waited = |at: usize| Some(at) != before && waited(at) > LONGEST;
        let speed = |at: usize| f64::from(self.shown[at].news) / waited(at).as_secs_f64().max(1e-3);
        let waiting = others.iter().copied().find(|&at| has_waited(at));
        let all = others.iter().copied().chain(goes_on.filter(|at| !others.contains(at)));
        let fastest = all.clone().max_by(|&a, &b| speed(a).total_cmp(&speed(b)));
        let Some(current) = goes_on else { return waiting.or(fastest) };
        if waiting.is_some() {
            return waiting;
        }
        // The more of the news one step has, the longer it stays.
        let share = speed(current) / all.map(speed).sum::<f64>();
        let is_long = SHORTEST.as_secs_f64() / (1.0 - share) < waited(current).as_secs_f64();
        fastest.filter(|_| is_long)
    }

    /// Prints everything new about a step.
    fn step(&mut self, trace: &Trace, at: usize, now: Instant, out: &mut String) {
        let step = &trace.steps[at];
        self.waiting.remove(&at);
        if self.shown[at].number == 0 {
            self.last_number += 1;
            self.shown[at].number = self.last_number;
        }
        let number = self.shown[at].number;
        if self.current != Some(at) {
            if let Some(old) = self.current {
                let shown = &mut self.shown[old];
                if shown.of_last > 0 {
                    out.push('\n');
                }
                shown.of_last = 0;
                shown.news = 0;
                let _ = writeln!(out, "#{} ...", shown.number);
            }
            if self.last_number > 1 {
                out.push('\n');
            }
            let _ = writeln!(out, "#{number} {}", step.name);
        }
        self.current = Some(at);
        let shown = &mut self.shown[at];
        let has_open_part = shown.parts(step, now, out);
        shown.output(step, out);
        if !step.is_over() || has_open_part {
            return;
        }
        self.current = None;
        shown.news = 0;
        if shown.of_last > 0 {
            out.push('\n');
            shown.of_last = 0;
        }
        let _ = match &*step.error {
            _ if step.is_canceled() => writeln!(out, "#{number} CANCELED"),
            "" if step.is_cached => writeln!(out, "#{number} CACHED"),
            "" => writeln!(out, "#{number} DONE {:.1}s", step.seconds(now)),
            error => writeln!(out, "#{number} ERROR: {error}"),
        };
    }
}

impl Shown {
    /// Returns whether it has printed a part that is not done yet.
    fn parts(&mut self, step: &Step, now: Instant, out: &mut String) -> bool {
        let mut has_open_part = false;
        for (index, part) in step.parts.iter().enumerate() {
            match self.parts.get(index) {
                Some(shown) if !is_news(part, shown, now) => continue,
                Some(_) => self.parts[index] = (part.news, part.status.current, now),
                None => self.parts.push((part.news, part.status.current, now)),
            }
            has_open_part |= !part.is_over();
            let size = part.size();
            let space = if size.is_empty() { "" } else { " " };
            let _ = write!(out, "#{} {}{space}{size}", self.number, part.name());
            let seconds = part.seconds();
            if seconds > 0.01 {
                let _ = write!(out, " {seconds:.1}s");
            }
            out.push_str(if part.is_over() { " done\n" } else { "\n" });
        }
        has_open_part
    }

    fn output(&mut self, step: &Step, out: &mut String) {
        while let Some(line) = step.lines.get(self.lines) {
            if self.of_last > 0 {
                out.push_str(&line[self.of_last..]);
            } else {
                let _ = write!(out, "#{} {line}", self.number);
            }
            if step.is_open && self.lines + 1 == step.lines.len() {
                self.of_last = line.len();
                return;
            }
            out.push('\n');
            self.of_last = 0;
            self.lines += 1;
        }
    }
}

/// A file has no use for numbers that change all the time.
fn is_news(part: &Part, (news, current, since): &(u32, u64, Instant), now: Instant) -> bool {
    let (total, done) = (part.status.total, part.status.current);
    let is_more = total > 0 && done.saturating_sub(*current) * 20 >= total;
    let is_later = now.saturating_duration_since(*since) >= SHORTEST;
    part.news > *news && (part.is_over() || is_more || is_later)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::build::{LAST_LINES, RECORDED};
    use wci_api::build::News;

    #[test]
    fn prints_like_buildkit() {
        for (news, expected, _) in RECORDED {
            let mut trace = Trace::default();
            let mut printer = Printer::default();
            let now = Instant::now();
            let mut out = String::new();
            for line in news.lines() {
                let news: News = serde_json::from_str(line).unwrap();
                printer.notice(&trace.add(&news, now), now);
                out += &printer.print(&trace, now);
            }
            out += &trace.failures(LAST_LINES);
            assert_eq!(in_order(&out), in_order(expected));
        }
    }

    /// Steps from the cache are all over at the same time. BuildKit gives them random numbers.
    fn in_order(text: &str) -> Vec<String> {
        let mut steps: Vec<&str> = text.split("\n\n").collect();
        let mut cached = Vec::new();
        steps.retain(|step| {
            let is_cached = step.ends_with(" CACHED") && step.lines().count() == 2;
            if is_cached {
                cached.push(step.lines().next().unwrap().split_once(' ').unwrap().1);
            }
            !is_cached
        });
        cached.sort();
        steps.into_iter().chain(cached).map(str::to_owned).collect()
    }
}
