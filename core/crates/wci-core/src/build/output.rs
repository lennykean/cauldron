//! Tells clients how a build goes: in the way of Docker's old builder, which `docker build` still
//! understands without BuildKit, or in the way of `wci_api::build`.

use super::Failure;
use crate::Time;
use crate::api::json_line;
use crate::host::{PullProgress, PullStep, Stream};
use crate::images::message;
use crate::progress::{failure, line, status};
use futures::channel::mpsc;
use std::cell::RefCell;
use std::collections::BTreeMap;
use wci_api::build::{Error, Log, News, Status, Vertex, Warning};
use wci_api::image_name::ImageName;
use wci_api::images::Progress;
use wci_api::room::Room;
use wci_api::{base64, short_id};
use wci_dockerfile::plan::{BaseImage, Plan, State};
use wci_dockerfile::{Lines, lint};

/// Of a program that prints more, only this many bytes are shown, as in BuildKit.
const LONGEST_LOG: usize = 2 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Format {
    /// Steps appear one after the other, even if they run at the same time.
    Classic,
    /// `--quiet`: only the ID of the image, or everything if something goes wrong.
    Quiet,
    News,
}

pub(super) struct Output {
    format: Format,
    lines: mpsc::UnboundedSender<Vec<u8>>,
    /// The name of the Dockerfile and its text, for errors and warnings.
    dockerfile: RefCell<(String, String)>,
    steps: RefCell<Steps>,
}

#[derive(Default)]
struct Steps {
    /// By their number in `order`.
    all: Vec<Shown>,
    /// How many of them are complete, from the first one on.
    done: usize,
    /// For `--quiet`.
    kept: Vec<u8>,
    /// How much each step has printed.
    logs: BTreeMap<State, usize>,
    /// The names of the images that are being pulled, and when that began.
    pulls: BTreeMap<String, Time>,
}

struct Shown {
    state: State,
    title: String,
    lines: Lines,
    /// What nobody has seen yet, because an earlier step is still going on.
    waiting: Vec<u8>,
    is_done: bool,
}

impl Shown {
    fn vertex(&self) -> Vertex {
        let (digest, name) = (digest(self.state), self.title.clone());
        let Lines { first, last } = self.lines;
        Vertex { digest, name, first_line: first, last_line: last, ..Vertex::default() }
    }
}

impl Output {
    pub fn new(format: Format, lines: mpsc::UnboundedSender<Vec<u8>>) -> Self {
        let (dockerfile, steps) = Default::default();
        Output { format, lines, dockerfile, steps }
    }

    pub fn dockerfile(&self, name: &str, text: &str) {
        *self.dockerfile.borrow_mut() = (name.into(), text.into());
    }

    fn send(&self, line: Vec<u8>) {
        if self.format == Format::Quiet {
            self.steps.borrow_mut().kept.extend(line);
            return;
        }
        // If the client is gone, the build ends soon.
        let _ = self.lines.unbounded_send(line);
    }

    fn news(&self, news: News) {
        self.send(json_line(&news));
    }

    /// What is going to happen, in the order of the Dockerfile.
    pub fn plan(&self, plan: &Plan) {
        let needed = plan.needed();
        let mut order: Vec<State> = Vec::new();
        for (index, planned) in plan.steps.iter().enumerate() {
            let step = State::Step(index);
            if needed.contains(&step) {
                let images = planned.inputs();
                let images = images.into_iter().filter(|it| matches!(it, State::Image(_)));
                for state in images.chain([step]) {
                    if !order.contains(&state) {
                        order.push(state);
                    }
                }
            }
        }
        if !order.contains(&plan.result) && plan.result != State::Empty {
            order.push(plan.result);
        }
        let show = |state| {
            let (title, lines) = match state {
                State::Image(index) => (plan.images[index].1.clone(), plan.images[index].0.lines),
                State::Step(index) => (plan.steps[index].title.clone(), plan.steps[index].lines),
                State::Empty => Default::default(),
            };
            Shown { state, title, lines, waiting: Vec::new(), is_done: false }
        };
        self.steps.borrow_mut().all = order.into_iter().map(show).collect();
        if self.format == Format::News {
            let steps = self.steps.borrow();
            let vertexes = steps.all.iter().map(Shown::vertex).collect();
            drop(steps);
            self.news(News { vertexes, ..News::default() });
        }
    }

    /// Docker's old builder has no warnings.
    pub fn warnings(&self, warnings: &[lint::Warning]) {
        if self.format != Format::News || warnings.is_empty() {
            return;
        }
        // Many of them can be about the same long instruction.
        let room = Room::new(16 << 20, "");
        let excerpt = |lines| {
            let excerpt = room.check().map(|()| self.excerpt(Some(lines))).unwrap_or_default();
            room.take(excerpt.len()).map(|()| excerpt).unwrap_or_default()
        };
        let warnings = warnings.iter().map(|warning| Warning {
            rule: warning.rule.name.into(),
            description: warning.rule.description.into(),
            message: warning.message.clone(),
            url: warning.url(),
            file: self.dockerfile.borrow().0.clone(),
            first_line: warning.lines.first,
            last_line: warning.lines.last,
            excerpt: excerpt(warning.lines),
        });
        let warnings = warnings.collect();
        self.news(News { warnings, ..News::default() });
    }

    // --- Steps

    fn change(&self, state: State, change: impl FnOnce(&mut Vertex)) {
        let known = self.steps.borrow().all.iter().find(|it| it.state == state).map(Shown::vertex);
        let unknown = || Vertex { digest: digest(state), ..Vertex::default() };
        let mut vertex = known.unwrap_or_else(unknown);
        change(&mut vertex);
        self.news(News { vertexes: vec![vertex], ..News::default() });
    }

    pub fn started(&self, state: State, now: Time) {
        match self.format {
            Format::News => self.change(state, |vertex| vertex.started = Some(now.json())),
            // The title comes as soon as all steps before this one are done.
            _ => self.show_next(),
        }
    }

    /// A base image was there before the first step.
    pub fn found(&self, state: State, image: &str, now: Time) {
        self.started(state, now);
        if self.format != Format::News {
            self.stream(state, &format!(" ---> {}\n", short_id(image)));
        }
        self.done(state, Some(now), now);
    }

    /// `started` is `None` for a step that an earlier build has done.
    pub fn done(&self, state: State, started: Option<Time>, now: Time) {
        if self.format == Format::News {
            return self.change(state, |vertex| {
                vertex.started = Some(started.unwrap_or(now).json());
                vertex.completed = Some(now.json());
                vertex.cached = started.is_none();
            });
        }
        if started.is_none() && matches!(state, State::Step(_)) {
            self.stream(state, " ---> Using cache\n");
        }
        if let Some(step) = self.steps.borrow_mut().all.iter_mut().find(|it| it.state == state) {
            step.is_done = true;
        }
        self.show_next();
    }

    pub fn failed(&self, state: State, started: Time, now: Time, failure: &Failure) {
        if self.format == Format::News {
            self.change(state, |vertex| {
                vertex.started = Some(started.json());
                vertex.completed = Some(now.json());
                // The words that clients of BuildKit look for.
                let canceled = failure.is_stopped.then_some("context canceled");
                vertex.error = canceled.unwrap_or(&failure.message).into();
            });
        }
    }

    pub fn running(&self, state: State, container: &str) {
        if self.format != Format::News {
            self.stream(state, &format!(" ---> Running in {}\n", short_id(container)));
        }
    }

    /// Something that the program of a step has printed.
    pub fn log(&self, state: State, stream: Stream, data: &[u8], now: Time) {
        let mut data = data.to_vec();
        {
            let mut steps = self.steps.borrow_mut();
            let printed = steps.logs.entry(state).or_default();
            if *printed > LONGEST_LOG {
                return;
            }
            *printed += data.len();
            if *printed > LONGEST_LOG {
                data.truncate(data.len() - (*printed - LONGEST_LOG));
                data.extend(b"\n[output clipped, log limit 2MiB reached]\n");
                *printed = LONGEST_LOG + 1;
            }
        }
        if self.format == Format::News {
            let log = Log {
                vertex: digest(state),
                stream: if stream == Stream::Stderr { 2 } else { 1 },
                data: base64::encode(&data),
                timestamp: now.json(),
            };
            return self.news(News { logs: vec![log], ..News::default() });
        }
        let text = String::from_utf8_lossy(&data);
        // As in Docker. Clients print these letters as they are.
        match stream {
            Stream::Stderr => self.stream(state, &format!("\u{1b}[91m{text}\u{1b}[0m")),
            Stream::Stdout => self.stream(state, &text),
        }
    }

    /// For the old format: shows text now, or when the steps before are done.
    fn stream(&self, state: State, text: &str) {
        let text = line(&Progress { stream: Some(text.into()), ..Progress::default() });
        let is_next = {
            let mut steps = self.steps.borrow_mut();
            let done = steps.done;
            match steps.all.iter_mut().position(|step| step.state == state) {
                Some(at) if at > done => {
                    steps.all[at].waiting.extend(&text);
                    false
                }
                _ => true,
            }
        };
        if is_next {
            self.send(text);
        }
    }

    /// Goes to the next step that is not done, and shows everything until there.
    fn show_next(&self) {
        let mut shown = Vec::new();
        {
            let mut steps = self.steps.borrow_mut();
            let total = steps.all.len();
            while let Some(step) = steps.all.get(steps.done) {
                let is_first = steps.done == 0 || steps.all[steps.done - 1].is_done;
                if !is_first {
                    break;
                }
                let title = step.title.rsplit_once("] ").map_or(&*step.title, |(_, text)| text);
                let text = format!("Step {}/{total} : {title}\n", steps.done + 1);
                if !step.title.is_empty() {
                    shown.push(line(&Progress { stream: Some(text), ..Progress::default() }));
                }
                let at = steps.done;
                steps.all[at].title.clear();
                shown.push(std::mem::take(&mut steps.all[at].waiting));
                if !steps.all[at].is_done {
                    break;
                }
                steps.done += 1;
            }
        }
        for piece in shown.into_iter().filter(|piece| !piece.is_empty()) {
            self.send(piece);
        }
    }

    // --- Images

    /// News about the download of a base image.
    pub fn pull(&self, base: &BaseImage, progress: &PullProgress, now: Time) {
        if self.format != Format::News {
            return self.send(line(&message(progress)));
        }
        let started = *self.steps.borrow_mut().pulls.entry(base.name.short()).or_insert(now);
        let (what, current, total, is_done) = match progress.step {
            PullStep::Found { size } => ("waiting", 0, size, false),
            PullStep::Exists => ("already exists", 0, 0, true),
            PullStep::Downloading { done, total } => ("downloading", done, total, false),
            PullStep::Downloaded => ("downloaded", 0, 0, false),
            PullStep::Unpacking { done, total } => ("extracting", done, total, false),
            PullStep::Finished => ("done", 0, 0, true),
        };
        let vertex = Vertex { started: Some(started.json()), ..pull_vertex(base) };
        let status = Status {
            id: short_id(&progress.layer).into(),
            vertex: vertex.digest.clone(),
            name: what.into(),
            total,
            current,
            timestamp: now.json(),
            started: Some(started.json()),
            completed: is_done.then(|| now.json()),
        };
        self.news(News { vertexes: vec![vertex], statuses: vec![status], ..News::default() });
    }

    pub fn pull_started(&self, base: &BaseImage, now: Time) {
        let name = base.name.short();
        self.steps.borrow_mut().pulls.insert(name.clone(), now);
        if self.format == Format::News {
            let vertex = Vertex { started: Some(now.json()), ..pull_vertex(base) };
            self.news(News { vertexes: vec![vertex], ..News::default() });
        } else {
            self.send(line(&status(format!("Pulling {name}"))));
        }
    }

    pub fn pull_ended(&self, base: &BaseImage, now: Time, error: Option<&str>) {
        let started = self.steps.borrow_mut().pulls.remove(&base.name.short()).unwrap_or(now);
        if self.format == Format::News {
            let vertex = Vertex {
                started: Some(started.json()),
                completed: Some(now.json()),
                error: error.unwrap_or_default().into(),
                ..pull_vertex(base)
            };
            self.news(News { vertexes: vec![vertex], ..News::default() });
        }
    }

    // --- The end

    /// The layers have become an image with these names.
    pub fn exported(&self, image: &str, names: &[ImageName], started: Time, now: Time) {
        if self.format != Format::News {
            return;
        }
        let vertex = Vertex {
            digest: "export".into(),
            name: "exporting to image".into(),
            started: Some(started.json()),
            completed: Some(now.json()),
            ..Vertex::default()
        };
        let status = |id: String| Status {
            id,
            vertex: vertex.digest.clone(),
            timestamp: now.json(),
            started: Some(started.json()),
            completed: Some(now.json()),
            ..Status::default()
        };
        let texts = ["exporting layers".into(), format!("writing image {image}")];
        let texts = texts.into_iter().chain(names.iter().map(|name| format!("naming to {name}")));
        let statuses = texts.map(status).collect();
        self.news(News { vertexes: vec![vertex], statuses, ..News::default() });
    }

    pub fn checked(&self) {
        self.news(News { checked: true, ..News::default() });
    }

    pub fn succeeded(&self, image: &str, names: &[String]) {
        if self.format == Format::News {
            return self.news(News { image: Some(image.into()), ..News::default() });
        }
        let stream = |text: String| line(&Progress { stream: Some(text), ..Progress::default() });
        if self.format == Format::Quiet {
            let _ = self.lines.unbounded_send(stream(format!("{image}\n")));
            return;
        }
        let aux = serde_json::json!({ "ID": image });
        self.send(line(&Progress { aux: Some(aux), ..Progress::default() }));
        self.send(stream(format!("Successfully built {}\n", short_id(image))));
        for name in names {
            self.send(stream(format!("Successfully tagged {name}\n")));
        }
    }

    /// The message of a failure, below the lines of the Dockerfile that it is about.
    pub fn explain(&self, failure: &Failure) -> String {
        self.excerpt(failure.lines) + &failure.message
    }

    fn excerpt(&self, lines: Option<Lines>) -> String {
        let (name, text) = &*self.dockerfile.borrow();
        wci_dockerfile::Error { message: String::new(), lines }.excerpt(name, text)
    }

    pub fn ended(&self, failure: &Failure) {
        if self.format == Format::News {
            let lines = failure.lines.unwrap_or_default();
            let file = failure.lines.map(|_| self.dockerfile.borrow().0.clone());
            let error = Error {
                message: failure.message.clone(),
                file: file.unwrap_or_default(),
                first_line: lines.first,
                last_line: lines.last,
                excerpt: self.excerpt(failure.lines),
                exit_code: failure.code,
            };
            return self.news(News { error: Some(error), ..News::default() });
        }
        let kept = std::mem::take(&mut self.steps.borrow_mut().kept);
        let mut progress = self::failure(self.explain(failure));
        if let Some(detail) = &mut progress.error_detail {
            detail.code = failure.code;
        }
        for piece in [kept, line(&progress)] {
            let _ = self.lines.unbounded_send(piece);
        }
    }
}

/// How the news call a step.
fn digest(state: State) -> String {
    match state {
        State::Empty => "empty".into(),
        State::Image(index) => format!("image-{index}"),
        State::Step(index) => format!("step-{index}"),
    }
}

fn pull_vertex(base: &BaseImage) -> Vertex {
    let (name, Lines { first, last }) = (base.name.short(), base.lines);
    let (digest, name) = (format!("pull-{name}"), format!("[internal] pull {name}"));
    Vertex { digest, name, first_line: first, last_line: last, ..Vertex::default() }
}
