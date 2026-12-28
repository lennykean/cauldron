//! Commands that change a project. wci sends what happens, one event in each line, and goes on even
//! if this program ends.

use super::display::{Display, Look, Mode};
use super::logs::{Printer, WATCH};
use crate::build::check_result;
use crate::engine::Engine;
use crate::failure::{Failure, Result};
use crate::http::{Query, Response};
use crate::json;
use crate::output::{line, show};
use crate::prompt;
use crate::sys::{self, INPUT, Signals, Watch};
use serde::Deserialize;
use std::collections::{BTreeMap, VecDeque};
use std::os::fd::RawFd;
use wci_api::build::Warning;
use wci_api::environments::{Environment, Reason};
use wci_api::projects::{Answer, Level, Log, What};

/// Ctrl+C ends a command with this code, whatever happens to the project.
const INTERRUPTED: i32 = 130;

/// Events that arrive on a connection.
pub struct Stream {
    answer: Response,
    json: json::Stream,
    /// Events that are here already.
    events: VecDeque<What>,
}

impl Stream {
    pub fn new(answer: Response) -> Stream {
        Stream { answer, json: json::Stream::default(), events: VecDeque::new() }
    }

    fn file(&self) -> RawFd {
        self.answer.file()
    }

    /// Whether [`Stream::next`] returns at once, even if the connection has nothing new.
    fn has_more(&self) -> bool {
        !self.events.is_empty() || self.answer.has_more()
    }

    /// Waits until the connection has more. False means the end.
    fn receive(&mut self) -> Result<bool> {
        let Some(data) = self.answer.read()? else { return Ok(false) };
        let messages = self.json.add(&data)?;
        // A newer engine can have events that this program does not know.
        self.events.extend(messages.iter().filter_map(|message| What::deserialize(message).ok()));
        Ok(true)
    }

    /// Waits for the next events. Nothing means the end.
    pub fn next(&mut self) -> Result<Option<Vec<What>>> {
        if self.events.is_empty() && !self.receive()? {
            return Ok(None);
        }
        Ok(Some(self.events.drain(..).collect()))
    }

    /// What somebody else has answered to a question.
    fn answer_to(&self, wanted: u32) -> Option<bool> {
        self.events.iter().find_map(|event| match event {
            What::Answer { question, yes } if *question == wanted => Some(*yes),
            _ => None,
        })
    }
}

/// Who does the work.
#[derive(Clone, Copy)]
pub struct Worker<'a> {
    pub engine: &'a Engine,
    /// `projects` or `environments`. The requests for their operations are the same.
    pub of: &'static str,
}

impl Worker<'_> {
    fn answer(self, id: &str, answer: &Answer) -> Result {
        let body = serde_json::to_string(answer).unwrap_or_default();
        self.tell(id, "answer", Some(&body))
    }

    /// Ends an operation as Ctrl+C does.
    fn interrupt(self, id: &str) -> Result {
        match self.tell(id, "interrupt", None) {
            // It has ended in the meantime.
            Err(failure) if failure.is_not_found() || failure.status == 409 => Ok(()),
            result => result,
        }
    }

    fn tell(self, id: &str, what: &str, body: Option<&str>) -> Result {
        let path = format!("{}/operations/{id}/{what}", self.of);
        self.engine.own("POST", &path, &Query::new(), &[], body).map(|_| ())
    }
}

/// How to show an operation.
pub struct Options {
    /// For the headline: `[+] TITLE 1/2`.
    pub title: &'static str,
    /// Who prints the output of the containers. Without it, the command ends when all is done.
    pub printer: Option<Printer>,
    /// Show nothing but errors.
    pub quiet: bool,
    /// For `run`: the container starts without this program, and goes on without it.
    pub detach: bool,
    /// For `wait`: what wci says is the result, and no remark.
    pub prints: bool,
    /// Builds only say when they begin and end.
    pub hides_steps: bool,
    /// The operation goes on without this program as soon as somebody can work in the environment.
    pub leaves: bool,
}

impl Options {
    pub fn new(title: &'static str) -> Options {
        Options {
            title,
            printer: None,
            quiet: false,
            detach: false,
            prints: false,
            hides_steps: false,
            leaves: false,
        }
    }
}

/// How an operation has ended.
#[derive(Debug, Default)]
pub struct Outcome {
    /// Whether anything had to be done.
    pub has_changed: bool,
    /// The ID of the container that `run` has made. It waits for its start, unless it is detached.
    pub container: Option<String>,
    /// Somebody can work in it now.
    pub environment: Option<Environment>,
    /// Why a step has failed, if the user can do something about it.
    pub reason: Option<Reason>,
    /// What the engine says about a failure, and the exit code.
    pub failure: Option<Failure>,
}

/// Shows an operation from its first event to its end.
pub fn follow(
    worker: Worker,
    mut look: Look,
    answer: Response,
    options: Options,
) -> Result<Outcome> {
    let mut signals = Signals::catch(&["INT", "TERM"])?;
    let mut stream = Stream::new(answer);
    if options.quiet {
        look.mode = Mode::Quiet;
    }
    let mut display = Display::new(look, options.printer.is_some());
    let mut printer = options.printer;
    display.begin(options.title);
    let mut outcome = Outcome::default();
    let mut id = String::new();
    let mut interrupts = 0;
    // What could be better in the Dockerfiles, and whether this is all that was asked for.
    let mut checks: BTreeMap<String, (Vec<Warning>, bool)> = BTreeMap::new();
    loop {
        let files = [Watch::read(stream.file()), Watch::read(signals.file())];
        let has_news = stream.has_more() || sys::wait(&files, display.next())[0].read;
        for _ in signals.take() {
            interrupts += 1;
            // The user should always be able to leave.
            if id.is_empty() || interrupts > 2 {
                return Err(Failure::code(INTERRUPTED));
            }
            worker.interrupt(&id)?;
        }
        display.step();
        if !has_news {
            continue;
        }
        let Some(events) = stream.next()? else {
            display.end();
            return Err("the engine has ended the connection before the command was done".into());
        };
        for event in events {
            match event {
                What::Operation { id: new, .. } => id = new,
                What::Progress(news) => {
                    outcome.has_changed = true;
                    display.show(&news);
                }
                What::Message { level: Level::Info, text } if options.prints => line(text),
                What::Message { level, text } => display.message(level, &text),
                What::Build(build) => {
                    let service = checks.entry(build.service).or_default();
                    service.0.extend(build.news.warnings.iter().cloned());
                    service.1 |= build.news.checked;
                    let lines = match options.hides_steps {
                        true => Vec::new(),
                        false => display.build(&build.news),
                    };
                    for text in lines {
                        let log = Log { name: WATCH.into(), text, ..Log::default() };
                        printer.iter_mut().for_each(|printer| printer.log(&log));
                    }
                }
                What::Question { question, text, default } => {
                    display.end();
                    match ask_with(&text, default, &mut signals, Some((&mut stream, question))) {
                        Ok(Some(yes)) => worker.answer(&id, &Answer { question, yes })?,
                        Ok(None) => {}
                        Err(failure) => {
                            worker.interrupt(&id)?;
                            return Err(failure);
                        }
                    }
                    display.begin(options.title);
                }
                // `ask_with` has already seen it.
                What::Answer { .. } => {}
                What::Step(step) => {
                    outcome.reason = step.reason.or(outcome.reason);
                    display.show_step(&step);
                }
                What::Environment { environment } => {
                    outcome.environment = Some(*environment);
                    if options.leaves {
                        display.end();
                        return Ok(outcome);
                    }
                }
                // The steps say enough for a terminal.
                What::Containers { .. } => {}
                What::Attach { names } => {
                    display.end();
                    if printer.is_some() {
                        line(format!("Attaching to {}", names.join(", ")));
                    }
                }
                What::Log(log) => {
                    if worker.of == "environments" {
                        if let Some(printer) = &mut printer {
                            display.above(|| printer.log(&log));
                        }
                    } else {
                        // `watch` attaches to nothing, so this is the first sign that it is ready.
                        if display.is_open() {
                            display.end();
                        }
                        if let Some(printer) = &mut printer {
                            printer.log(&log);
                        }
                    }
                }
                What::Container(change) => {
                    if let Some(printer) = &mut printer {
                        if worker.of == "environments" {
                            display.above(|| printer.status(&change));
                        } else {
                            printer.status(&change);
                        }
                    }
                }
                What::Ready { container, .. } => {
                    outcome.container = Some(container);
                    if !options.detach {
                        display.end();
                        return Ok(outcome);
                    }
                }
                What::End { code, error } => {
                    display.end();
                    if interrupts > 0 {
                        return Err(Failure::code(INTERRUPTED));
                    }
                    let checks = checks.iter().filter(|(_, (_, is_all))| *is_all);
                    let texts = checks.map(|(service, (warnings, _))| {
                        format!("{service}\n\n{}", check_result(warnings))
                    });
                    show(&texts.collect::<Vec<_>>().join("\n"));
                    if code != 0 || error.is_some() {
                        let code = if code == 0 { 1 } else { code as i32 };
                        outcome.failure = Some(Failure::with_code(error.unwrap_or_default(), code));
                    }
                    return Ok(outcome);
                }
            }
        }
    }
}

/// Asks the user something that can be answered with yes or no.
pub fn ask(text: &str, default: bool, signals: &mut Signals) -> Result<bool> {
    Ok(ask_with(text, default, signals, None)?.unwrap_or(default))
}

/// The same for a question of an operation, which another client can answer, too. Nothing means that
/// it was faster than the user.
fn ask_with(
    text: &str,
    default: bool,
    signals: &mut Signals,
    mut operation: Option<(&mut Stream, u32)>,
) -> Result<Option<bool>> {
    if !sys::is_terminal(INPUT) {
        show(text);
        // Only this one word counts, and everything else means no.
        return Ok(Some(super::is_yes(&prompt::read_line().unwrap_or_default())));
    }
    let choice = if default { "[Y/n]" } else { "[y/N]" };
    loop {
        show(&format!("{text} {choice}: "));
        loop {
            let mut files = vec![Watch::read(INPUT), Watch::read(signals.file())];
            files.extend(operation.iter().map(|(stream, _)| Watch::read(stream.file())));
            let ready = sys::wait(&files, None);
            if !signals.take().is_empty() {
                line("");
                return Err(Failure::code(INTERRUPTED));
            }
            if let Some((stream, question)) = &mut operation
                && ready[2].read
            {
                let has_ended = !stream.receive()?;
                if let Some(yes) = stream.answer_to(*question) {
                    line(if yes { "y" } else { "n" });
                    return Ok(None);
                }
                if has_ended {
                    line("");
                    return Ok(None);
                }
            }
            if ready[0].read {
                break;
            }
        }
        let Some(answer) = prompt::read_line() else { return Err("EOF".into()) };
        match answer.trim().to_lowercase().as_str() {
            "" => return Ok(Some(default)),
            "y" | "yes" => return Ok(Some(true)),
            "n" | "no" => return Ok(Some(false)),
            _ => {}
        }
    }
}
