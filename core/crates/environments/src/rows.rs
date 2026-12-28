//! What happens to each container of an environment, for a list with one line for each of them. It
//! comes from the news of the operations that make them.

use crate::features;
use crate::words;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;
use wci_api::base64;
use wci_api::build::Vertex;
use wci_api::environments::{Container, Part, PartState, Problem, Starts, State};
use wci_api::projects::{BuildNews, Kind, Progress, Status, TextRange, What};
use wci_compose::docker::Client;

/// How many lines of output there are for somebody who wants to know why something has failed.
pub const LINES: usize = 200;

/// Nobody sees more changes of a number than this, in milliseconds.
const PAUSE: u64 = 200;

pub struct Rows {
    docker: Client,
    list: RefCell<Vec<Container>>,
    more: RefCell<BTreeMap<String, More>>,
    /// When everybody was told last.
    told: Cell<u64>,
    /// These want to hear everything.
    ears: RefCell<Vec<Rc<Tell>>>,
}

type Tell = dyn Fn(&[Container]);

/// What nobody sees of a row.
#[derive(Default)]
struct More {
    /// When the first work on it has begun.
    started: Option<u64>,
    /// When its build has begun.
    build: Option<u64>,
    /// The layers of the image that is downloaded, by their IDs.
    layers: Vec<(String, Part)>,
    /// The steps of the build, by their digests.
    steps: Vec<(String, PartState)>,
    /// The last lines that the build has written.
    output: VecDeque<String>,
}

impl Rows {
    pub fn new(docker: Client) -> Rc<Rows> {
        let (list, more, told, ears) = Default::default();
        Rc::new(Rows { docker, list, more, told, ears })
    }

    /// `tell` gets all of them now, and after each change.
    pub fn listen(&self, tell: impl Fn(&[Container]) + 'static) {
        let list = self.list();
        if !list.is_empty() {
            tell(&list);
        }
        self.ears.borrow_mut().push(Rc::new(tell));
    }

    /// Begins a new list.
    pub fn set(&self, mut list: Vec<Container>) {
        let now = self.now();
        for row in list.iter_mut().filter(|row| row.since == 0) {
            row.since = now;
        }
        *self.list.borrow_mut() = list;
        self.more.borrow_mut().clear();
        self.tell_all();
    }

    pub fn list(&self) -> Vec<Container> {
        self.list.borrow().clone()
    }

    fn now(&self) -> u64 {
        self.docker.now().milliseconds()
    }

    fn tell_all(&self) {
        self.told.set(self.now());
        let (list, ears) = (self.list(), self.ears.borrow().clone());
        ears.iter().for_each(|tell| tell(&list));
    }

    /// Changes a row, and tells everybody if something is different then.
    pub fn change(&self, name: &str, change: impl FnOnce(&mut Container)) {
        let now = self.now();
        {
            let mut list = self.list.borrow_mut();
            let Some(row) = list.iter_mut().find(|row| row.name == name) else { return };
            let before = row.clone();
            change(row);
            if *row == before {
                return;
            }
            if (row.state, &row.text) != (before.state, &before.text) {
                row.since = now;
            }
            let mut more = self.more.borrow_mut();
            let more = more.entry(name.into()).or_default();
            match row.state {
                State::Working => _ = more.started.get_or_insert(now),
                State::Running | State::Done => {
                    let started = more.started.take();
                    row.took = started.map(|started| now.saturating_sub(started)).or(row.took);
                }
                _ => {}
            }
            let only_numbers = (row.state, &row.text) == (before.state, &before.text)
                && row.problem == before.problem
                && row.kept == before.kept
                && row.container == before.container;
            if only_numbers && now < self.told.get() + PAUSE {
                return;
            }
        }
        self.tell_all();
    }

    pub fn show(&self, name: &str, state: State, text: impl Into<String>) {
        let text = text.into();
        self.change(name, |row| {
            if row.text != text {
                (row.current, row.total) = (None, None);
                row.parts.clear();
            }
            (row.state, row.text) = (state, text);
            // This goes on although a file is missing.
            row.problem.take_if(|problem| problem.missing.is_none());
        });
    }

    /// There is an image now, with this many bytes.
    pub fn built(&self, name: &str, size: u64) {
        let now = self.now();
        let start = self.more.borrow().get(name).and_then(|more| more.build).unwrap_or(now);
        let line = words::built_in(now.saturating_sub(start), size);
        self.change(name, |row| row.line = Some(line));
    }

    /// Everything runs. Until now, the last line of each build stays, so that nothing moves while
    /// somebody looks at it.
    pub fn finish(&self) {
        let had_lines =
            self.list.borrow_mut().iter_mut().filter_map(|row| row.line.take()).count() > 0;
        if had_lines {
            self.tell_all();
        }
    }

    /// Nothing happens to it until something else is there.
    pub fn rest(&self, name: &str) {
        let (state, text) = {
            let list = self.list.borrow();
            let Some(row) = list.iter().find(|row| row.name == name) else { return };
            match row.problem.as_ref().and_then(|problem| problem.missing.as_ref()) {
                _ if row.starts != Starts::Always => {
                    (State::Stopped, off(row.starts, row.container.is_some()).into())
                }
                Some(missing) => (State::Waiting, words::needs_file(&missing.file)),
                None if !row.lacks.is_empty() => (State::Waiting, words::waits_for(&row.lacks)),
                None if row.waits_for.is_empty() => (State::Waiting, words::WAITS.into()),
                None => (State::Waiting, words::waits_for(&row.waits_for)),
            }
        };
        self.show(name, state, text);
    }

    /// Nothing starts it now. If it has ended, the reason stays.
    pub fn stay_off(&self, name: &str) {
        self.change(name, |row| {
            if matches!(row.state, State::Waiting | State::Working) {
                (row.state, row.text) = (State::Stopped, words::NOT_STARTED.into());
            }
        });
    }

    pub fn fail(&self, name: &str, problem: Problem) {
        let text = problem.text.clone();
        self.fail_with(name, text, problem);
    }

    /// Marks a row as failed with a short label in `text` and the full reason in `problem`.
    pub fn fail_with(&self, name: &str, text: impl Into<String>, problem: Problem) {
        let text = text.into();
        self.change(name, |row| {
            row.state = State::Failed;
            row.text = text;
            row.problem = Some(problem);
        });
    }

    /// Something has gone wrong in a container that runs. What was wrong before stays in front of it.
    pub fn add_problem(&self, name: &str, problem: Problem) {
        self.change(name, |row| match &mut row.problem {
            Some(first) => first.text = words::after_that(&first.text, &problem.text),
            none => *none = Some(problem),
        });
    }

    fn name_of(&self, service: &str) -> Option<String> {
        let list = self.list.borrow();
        let row = list.iter().find(|row| row.service.as_deref() == Some(service));
        row.map(|row| row.name.clone())
    }

    pub fn state(&self, name: &str) -> Option<State> {
        self.list.borrow().iter().find(|row| row.name == name).map(|row| row.state)
    }

    /// Whether it does not run as the files say now.
    pub fn has_failed(&self, name: &str) -> bool {
        let list = self.list.borrow();
        let row = list.iter().find(|row| row.name == name);
        row.is_some_and(|row| row.state == State::Failed || row.kept.is_some())
    }

    /// Whether a failed row already carries an error problem from the current attempt (so a late
    /// Compose echo for the same failure should not overwrite it).
    fn has_error_problem(&self, name: &str) -> bool {
        let list = self.list.borrow();
        let row = list.iter().find(|row| row.name == name);
        row.is_some_and(|row| {
            row.state == State::Failed
                && row.problem.as_ref().is_some_and(|problem| problem.missing.is_none())
        })
    }

    /// Reads the news of an operation. `own` is the row that they are about if they name no service.
    pub fn notice(&self, what: &What, own: Option<&str>) {
        match what {
            What::Progress(progress) => self.notice_progress(progress, own),
            What::Build(news) => {
                let name = own.map(String::from).or_else(|| self.name_of(&news.service));
                if let Some(name) = name {
                    self.notice_build(&name, news);
                }
            }
            _ => {}
        }
    }

    fn notice_progress(&self, progress: &Progress, own: Option<&str>) {
        let service = progress.service.as_deref();
        let name = own.map(String::from).or_else(|| self.name_of(service?));
        match progress.kind {
            Kind::Image => {
                for name in self.waiting_for(&progress.name, name) {
                    self.notice_image(&name, progress);
                }
            }
            Kind::Layer => {
                let image = progress.parent.as_deref().and_then(|id| id.strip_prefix("Image "));
                let part = Part {
                    state: match progress.status {
                        _ if progress.text == "Already exists" => PartState::Cached,
                        Status::Done if progress.text == "Pull complete" => PartState::Done,
                        _ if progress.text == "Pulling fs layer" => PartState::Waiting,
                        _ => PartState::Working,
                    },
                    current: progress.current,
                    total: progress.total.filter(|total| *total > 0),
                };
                for name in self.waiting_for(image.unwrap_or_default(), own.map(String::from)) {
                    self.count(&name, &progress.id, part.clone());
                }
            }
            Kind::Container => {
                if let Some(name) = name {
                    self.notice_container(&name, progress);
                }
            }
            _ => {}
        }
    }

    /// The rows that need an image. Several services can have the same one.
    fn waiting_for(&self, image: &str, own: Option<String>) -> Vec<String> {
        let list = self.list.borrow();
        let same =
            list.iter().filter(|row| row.image.as_deref() == Some(image) && !image.is_empty());
        let mut names: Vec<String> = same.map(|row| row.name.clone()).collect();
        names.extend(own.filter(|own| !names.contains(own)));
        names
    }

    fn notice_image(&self, name: &str, progress: &Progress) {
        if matches!(self.state(name), Some(State::Running | State::Done)) {
            return;
        }
        match (progress.status, &*progress.text) {
            (Status::Working, "Building") => self.show(name, State::Working, words::PREPARES_BUILD),
            (Status::Working, _) => {
                self.show(name, State::Working, words::row_downloading(&progress.name));
            }
            (Status::Done, _) => self.rest(name),
            // Compose goes on without it.
            (Status::Warning, _) => {}
            (Status::Error, _) if self.has_error_problem(name) => {}
            (Status::Error, text) => {
                let reason = progress.details.as_deref().unwrap_or(text).to_string();
                let label = self.image_failure_label(name);
                self.fail_with(name, label, Problem { text: reason, ..Problem::default() });
            }
        }
    }

    fn notice_container(&self, name: &str, progress: &Progress) {
        match (progress.status, &*progress.text) {
            // The row of the one that has failed says why. If this one has failed as well, for example
            // because it is the same image, it keeps its own reason.
            _ if progress.is_given_up => {
                if self.state(name) != Some(State::Failed) {
                    self.rest(name);
                }
            }
            _ if progress.is_kept => {
                self.change(name, |row| row.kept.clone_from(&progress.details))
            }
            (Status::Error, _) if self.has_error_problem(name) => {}
            (Status::Error, text) => {
                let text = progress.details.as_deref().unwrap_or(text).to_string();
                self.fail(name, Problem { text, ..Problem::default() });
            }
            (_, "Creating" | "Created" | "Recreate" | "Recreated" | "Starting") => {
                self.show(name, State::Working, words::STARTS);
            }
            (_, "Waiting") => self.show(name, State::Working, words::NOT_READY),
            // What it says already can be more than this.
            (_, "Running" | "Healthy") if self.state(name) == Some(State::Running) => {}
            (_, "Started" | "Running" | "Healthy") => self.show(name, State::Running, words::RUNS),
            (Status::Done, "Exited") => self.show(name, State::Done, words::FINISHED),
            (_, "Stopping") => self.show(name, State::Working, words::STOPS),
            (_, "Stopped") => self.show(name, State::Stopped, words::STOPPED),
            _ => {}
        }
    }

    /// A layer of a download has got further.
    fn count(&self, name: &str, layer: &str, part: Part) {
        let parts: Vec<Part> = {
            let mut more = self.more.borrow_mut();
            let layers = &mut more.entry(name.into()).or_default().layers;
            match layers.iter_mut().find(|(id, _)| id == layer) {
                Some((_, known)) => {
                    // What comes after the download counts from the start again.
                    let total = part.total.or(known.total);
                    let is_here = matches!(part.state, PartState::Done | PartState::Cached);
                    let current = if is_here { total } else { part.current.max(known.current) };
                    *known = Part { state: part.state, current, total };
                }
                None => layers.push((layer.into(), part)),
            }
            layers.iter().map(|(_, part)| part.clone()).collect()
        };
        let sum = |number: fn(&Part) -> Option<u64>| parts.iter().filter_map(number).sum::<u64>();
        let (current, total) = (sum(|part| part.current), sum(|part| part.total));
        self.change(name, |row| {
            if row.state == State::Working && total > 0 {
                (row.current, row.total, row.parts) = (Some(current), Some(total), parts);
            }
        });
    }

    fn notice_build(&self, name: &str, build: &BuildNews) {
        let news = &build.news;
        let steps: Vec<Part> = {
            let mut more = self.more.borrow_mut();
            let more = more.entry(name.into()).or_default();
            more.build.get_or_insert(self.now());
            for log in &news.logs {
                let text = base64::decode(&log.data).unwrap_or_default();
                add_lines(&mut more.output, &String::from_utf8_lossy(&text));
            }
            for vertex in news.vertexes.iter().filter(|vertex| place(&vertex.name).is_some()) {
                let state = state_of(vertex);
                match more.steps.iter_mut().find(|(digest, _)| *digest == vertex.digest) {
                    Some((_, known)) => *known = state,
                    None => more.steps.push((vertex.digest.clone(), state)),
                }
            }
            let part = |(_, state): &(String, PartState)| Part { state: *state, ..Part::default() };
            more.steps.iter().map(part).collect()
        };
        if let Some(error) = &news.error {
            let file = self.dockerfile(name).unwrap_or(error.file.clone());
            let range = (error.first_line > 0).then(|| TextRange {
                file,
                line: error.first_line as u32,
                column: 1,
                end_line: error.last_line.max(error.first_line) as u32 + 1,
                end_column: 1,
            });
            let output = self.output(name);
            let label = self.build_failure_label(name, build, &steps);
            let text = error.message.clone();
            if !steps.is_empty() {
                self.change(name, |row| row.parts = steps);
            }
            self.fail_with(name, label, Problem { text, range, output, missing: None });
            return;
        }
        let Some(now) = &build.now else { return };
        let is_over = |part: &&Part| matches!(part.state, PartState::Done | PartState::Cached);
        let number = steps.iter().filter(is_over).count() + 1;
        let text = step(&now.name, number.min(steps.len()), steps.len());
        let is_new = self.list.borrow().iter().any(|row| row.name == name && row.text != text);
        if is_new {
            self.more.borrow_mut().entry(name.into()).or_default().layers.clear();
        }
        let sizes: Vec<(u64, u64)> = {
            let mut more = self.more.borrow_mut();
            let layers = &mut more.entry(name.into()).or_default().layers;
            // Only the base image has bytes that somebody waits for.
            let statuses = news.statuses.iter().filter(|_| now.name.contains("] FROM "));
            for status in statuses.filter(|status| status.total > 0) {
                let part = Part {
                    state: PartState::Working,
                    current: Some(status.current),
                    total: Some(status.total),
                };
                match layers.iter_mut().find(|(id, _)| *id == status.id) {
                    Some((_, known)) => *known = part,
                    None => layers.push((status.id.clone(), part)),
                }
            }
            let size = |(_, part): &(String, Part)| Some((part.current?, part.total?));
            layers.iter().filter_map(size).collect()
        };
        let sum = sizes.iter().fold((0, 0), |sum, size| (sum.0 + size.0, sum.1 + size.1));
        self.show(name, State::Working, text);
        self.change(name, |row| {
            (row.current, row.total) = match sum.1 {
                0 => (None, None),
                total => (Some(sum.0), Some(total)),
            };
            row.parts = steps;
            row.line = now.output.clone().or(row.line.take());
        });
    }

    fn image_failure_label(&self, name: &str) -> String {
        let list = self.list.borrow();
        let Some(row) = list.iter().find(|row| row.name == name) else {
            return words::HAS_NO_IMAGE.into();
        };
        if let Some(label) = failed_step_from_text(&row.text) {
            return label;
        }
        if row.text == words::PREPARES_BUILD
            || row.text == words::SAVES_IMAGE
            || row.dockerfile.is_some()
        {
            return words::BUILD_FAILED.into();
        }
        words::HAS_NO_IMAGE.into()
    }

    fn build_failure_label(&self, name: &str, build: &BuildNews, steps: &[Part]) -> String {
        let failed = build
            .news
            .vertexes
            .iter()
            .find(|vertex| !vertex.error.is_empty() && place(&vertex.name).is_some())
            .map(|vertex| (Some(vertex.digest.as_str()), vertex.name.as_str()))
            .or_else(|| {
                build
                    .now
                    .as_ref()
                    .filter(|now| place(&now.name).is_some())
                    .map(|now| (None, now.name.as_str()))
            });
        if let Some((digest, step_name)) = failed
            && !steps.is_empty()
        {
            let number = digest
                .and_then(|digest| {
                    let more = self.more.borrow();
                    let list = &more.get(name)?.steps;
                    list.iter().position(|(id, _)| id == digest).map(|index| index + 1)
                })
                .unwrap_or_else(|| {
                    let is_over =
                        |part: &&Part| matches!(part.state, PartState::Done | PartState::Cached);
                    (steps.iter().filter(is_over).count() + 1).min(steps.len())
                });
            return step_failed(step_name, number, steps.len());
        }
        let list = self.list.borrow();
        if let Some(row) = list.iter().find(|row| row.name == name)
            && let Some(label) = failed_step_from_text(&row.text)
        {
            return label;
        }
        words::BUILD_FAILED.into()
    }

    fn dockerfile(&self, name: &str) -> Option<String> {
        let list = self.list.borrow();
        list.iter().find(|row| row.name == name)?.dockerfile.clone()
    }

    /// The last lines that the build of a row has written.
    pub fn output(&self, name: &str) -> Vec<String> {
        let more = self.more.borrow();
        more.get(name).map(|more| more.output.iter().cloned().collect()).unwrap_or_default()
    }
}

/// What a container says that has not run yet, and that does not have to.
pub fn off(starts: Starts, has_container: bool) -> &'static str {
    match starts {
        Starts::Always => words::NOT_STARTED,
        Starts::OnDemand if has_container => words::READY,
        Starts::OnDemand => words::NOT_PREPARED,
        Starts::ByHand => words::BY_HAND,
    }
}

/// Adds the lines of a text. Only the last ones stay.
pub fn add_lines(lines: &mut VecDeque<String>, text: &str) {
    for line in text.lines() {
        // A program that draws how far it is goes back to the start of its line.
        let line = line.trim_end_matches('\r').rsplit('\r').next().unwrap_or_default();
        lines.push_back(line.into());
        if lines.len() > LINES {
            lines.pop_front();
        }
    }
}

/// Where a step is in its stage, from a name such as `[web build 2/4] RUN npm ci`. Nothing if it is
/// none of the Dockerfile.
fn place(name: &str) -> Option<(&str, &str)> {
    let (place, what) = name.strip_prefix('[')?.split_once("] ")?;
    place.rsplit(' ').next().filter(|place| place.contains('/')).map(|place| (place, what))
}

fn state_of(vertex: &Vertex) -> PartState {
    match vertex {
        _ if vertex.cached => PartState::Cached,
        _ if !vertex.error.is_empty() => PartState::Working,
        _ if vertex.completed.is_some() => PartState::Done,
        _ if vertex.started.is_some() => PartState::Working,
        _ => PartState::Waiting,
    }
}

/// The command of a `RUN`, without `--mount=…` and the like.
fn command(mut line: &str) -> String {
    while let Some((_, rest)) = line.split_once(' ').filter(|(word, _)| word.starts_with("--")) {
        line = rest.trim_start();
    }
    match line.strip_prefix(features::RUNS) {
        Some(feature) => words::adds(feature),
        None => line.into(),
    }
}

/// What a step of a build does, for people.
fn step(name: &str, number: usize, total: usize) -> String {
    let Some(what) = step_what(name) else {
        let is_last = name.starts_with("exporting");
        return if is_last { words::SAVES_IMAGE.into() } else { words::PREPARES_BUILD.into() };
    };
    words::step(number, total, &what)
}

fn step_failed(name: &str, number: usize, total: usize) -> String {
    match step_what(name) {
        Some(what) => words::step_failed(number, total, &what),
        None => words::BUILD_FAILED.into(),
    }
}

fn step_what(name: &str) -> Option<String> {
    let (_, what) = place(name)?;
    let Some(image) = what.strip_prefix("FROM ") else {
        return Some(what.strip_prefix("RUN ").map_or(what.into(), command));
    };
    let image = image.split("@sha256:").next().unwrap_or(image);
    let image = image.strip_prefix("docker.io/").unwrap_or(image);
    let image = image.strip_prefix("library/").unwrap_or(image);
    Some(words::row_downloading(image))
}

fn failed_step_from_text(text: &str) -> Option<String> {
    let (prefix, what) = text.split_once(": ")?;
    prefix.starts_with("step ").then(|| format!("{prefix} failed: {what}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_a_step_does() {
        for (name, text) in [
            ("[web build 2/4] RUN npm ci", "step 5 of 8: npm ci"),
            ("[2/4] RUN --mount=type=cache,target=/c --network=none make", "step 5 of 8: make"),
            (
                "[2/4] RUN --mount=x sh /tmp/install/feature r.io/f/node:1",
                "step 5 of 8: adding node:1",
            ),
            ("[2/4] COPY . .", "step 5 of 8: COPY . ."),
            (
                "[web 1/4] FROM docker.io/library/node:22@sha256:0f1e",
                "step 5 of 8: downloading node:22",
            ),
            ("[web internal] load build definition from Dockerfile", "prepares the build"),
            ("exporting to image", "saves the image"),
        ] {
            assert_eq!(step(name, 5, 8), text, "{name}");
        }
    }

    #[test]
    fn keeps_the_last_lines() {
        let mut lines = VecDeque::new();
        add_lines(&mut lines, "one\n10%\r50%\rdone\r\n\ntwo");
        assert_eq!(lines, ["one", "done", "", "two"]);
        for number in 0..LINES {
            add_lines(&mut lines, &number.to_string());
        }
        assert_eq!((lines.len(), &*lines[0]), (LINES, "0"));
    }

    struct TestDocker;

    impl wci_compose::docker::Docker for TestDocker {
        fn request(
            &self,
            _request: wci_core::Request,
        ) -> futures::future::LocalBoxFuture<'static, wci_core::Response> {
            unimplemented!()
        }
        fn spawn(&self, _task: futures::future::LocalBoxFuture<'static, ()>) {}
        fn sleep(
            &self,
            _time: std::time::Duration,
        ) -> futures::future::LocalBoxFuture<'static, ()> {
            Box::pin(async {})
        }
        fn now(&self) -> wci_api::Time {
            wci_api::Time(1_000)
        }
        fn random(&self, _buffer: &mut [u8]) {}
    }

    #[test]
    fn keeps_failed_row_labels_short_and_preserves_build_problem() {
        let rows = Rows::new(Client::new(Rc::new(TestDocker)));
        rows.set(vec![
            Container {
                name: "api".into(),
                service: Some("api".into()),
                image: Some("shop-api".into()),
                dockerfile: Some("Api.Dockerfile".into()),
                state: State::Waiting,
                text: words::WAITS.into(),
                ..Container::default()
            },
            Container {
                name: "cache".into(),
                service: Some("cache".into()),
                image: Some("redis:999".into()),
                state: State::Waiting,
                text: words::WAITS.into(),
                ..Container::default()
            },
        ]);

        let step1 = Vertex {
            digest: "d1".into(),
            name: "[api 1/2] FROM python:3.13".into(),
            started: Some("1".into()),
            completed: Some("2".into()),
            ..Vertex::default()
        };
        let step2_working = Vertex {
            digest: "d2".into(),
            name: "[api 2/2] RUN pip install".into(),
            started: Some("2".into()),
            ..Vertex::default()
        };
        rows.notice(
            &What::Build(Box::new(BuildNews {
                service: "api".into(),
                now: Some(wci_api::projects::BuildStep {
                    name: step2_working.name.clone(),
                    started: 0,
                    output: None,
                }),
                news: wci_api::build::News {
                    vertexes: vec![step1.clone(), step2_working],
                    ..Default::default()
                },
            })),
            None,
        );
        let step2_failed = Vertex {
            digest: "d2".into(),
            name: "[api 2/2] RUN pip install".into(),
            started: Some("2".into()),
            completed: Some("3".into()),
            error: "exit code 1".into(),
            ..Vertex::default()
        };
        let full_error =
            "process \"/bin/sh -c pip install\" did not complete successfully: exit code: 1";
        rows.notice(
            &What::Build(Box::new(BuildNews {
                service: "api".into(),
                now: None,
                news: wci_api::build::News {
                    vertexes: vec![step1, step2_failed],
                    logs: vec![wci_api::build::Log {
                        vertex: "d2".into(),
                        stream: 2,
                        data: base64::encode(b"ERROR: No matching distribution\n"),
                        timestamp: "3".into(),
                    }],
                    error: Some(wci_api::build::Error {
                        message: full_error.into(),
                        file: "Api.Dockerfile".into(),
                        first_line: 4,
                        last_line: 4,
                        excerpt: String::new(),
                        exit_code: Some(1),
                    }),
                    ..Default::default()
                },
            })),
            None,
        );
        // Subsequent image and container errors from Compose must not overwrite the build problem.
        rows.notice(
            &What::Progress(Progress {
                kind: Kind::Image,
                name: "shop-api".into(),
                service: Some("api".into()),
                status: Status::Error,
                text: "Error".into(),
                details: Some("failed to solve: exit code 1".into()),
                ..Progress::default()
            }),
            None,
        );
        rows.notice(
            &What::Progress(Progress {
                kind: Kind::Container,
                name: "shop-api-1".into(),
                service: Some("api".into()),
                status: Status::Error,
                text: "Error".into(),
                details: Some("dependency failed".into()),
                ..Progress::default()
            }),
            None,
        );

        // An image pull failure puts only a short label in row.text and the full reason in problem.
        let missing = "manifest for redis:999 not found: manifest unknown";
        rows.notice(
            &What::Progress(Progress {
                kind: Kind::Image,
                name: "redis:999".into(),
                service: Some("cache".into()),
                status: Status::Error,
                text: "Error".into(),
                details: Some(missing.into()),
                ..Progress::default()
            }),
            None,
        );

        let list = rows.list();
        let api = &list[0];
        assert_eq!(api.state, State::Failed);
        assert_eq!(api.text, "step 2 of 2 failed: pip install");
        assert_eq!(api.parts[1].state, PartState::Working);
        let problem = api.problem.as_ref().unwrap();
        assert_eq!(problem.text, full_error);
        assert_eq!(problem.output, vec!["ERROR: No matching distribution"]);
        assert_eq!(problem.range.as_ref().unwrap().line, 4);

        let cache = &list[1];
        assert_eq!(cache.state, State::Failed);
        assert_eq!(cache.text, words::HAS_NO_IMAGE);
        assert_eq!(cache.problem.as_ref().unwrap().text, missing);
    }
}
