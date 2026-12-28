//! How much of the machine containers use, live.

use crate::cli::Cli;
use crate::engine::id;
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::print::float;
use crate::go::units::{binary_size, human_size_with};
use crate::go::value::Object;
use crate::http::{Query, Response};
use crate::json::{Get, Json, Stream};
use crate::output::show;
use crate::reference::short_id;
use crate::sys::{Watch, wait};
use std::time::{Duration, Instant};

const TITLES: Titles = &[
    ("Container", "CONTAINER"),
    ("Name", "NAME"),
    ("ID", "CONTAINER ID"),
    ("CPUPerc", "CPU %"),
    ("MemUsage", "MEM USAGE / LIMIT"),
    ("MemPerc", "MEM %"),
    ("NetIO", "NET I/O"),
    ("BlockIO", "BLOCK I/O"),
    ("PIDs", "PIDS"),
];

/// A container whose numbers arrive again and again.
struct Source {
    /// As the user has named it, or its ID.
    name: String,
    answer: Option<Response>,
    values: Stream,
    /// The newest ones. Nothing before the first.
    last: Option<Json>,
    updated: Instant,
}

/// Without news for this long, the numbers are not true any more.
const LIMIT: Duration = Duration::from_secs(2);

impl Source {
    /// Asks for all containers at once, because the engine measures each one for a second.
    fn all(cli: &Cli, names: &[String], stream: bool) -> Result<Vec<Result<Source>>> {
        let path = |name: &String| {
            let query = Query::new().set("stream", if stream { "true" } else { "false" }).suffix();
            Ok(format!("/containers/{}/stats{query}", id("container", name)?))
        };
        let answers = cli.engine()?.all_at_once("GET", names.iter().map(path));
        let sources = names.iter().zip(answers).map(|(name, answer)| {
            let (values, updated) = (Stream::default(), Instant::now());
            Ok(Source { name: name.clone(), answer: Some(answer?), values, last: None, updated })
        });
        Ok(sources.collect())
    }

    fn file(&self) -> Option<i32> {
        self.answer.as_ref().map(Response::file)
    }

    /// Takes what has arrived. Waits if nothing has.
    fn receive(&mut self) -> Result {
        let Some(answer) = &mut self.answer else { return Ok(()) };
        loop {
            let Some(data) = answer.read()? else {
                self.answer = None;
                return Ok(());
            };
            if let Some(newest) = self.values.add(&data)?.pop() {
                self.last = Some(newest);
                self.updated = Instant::now();
            }
            if !answer.has_more() {
                return Ok(());
            }
        }
    }

    fn row(&self, truncate: bool) -> Object {
        let nothing = Json::Null;
        let stats = self.last.as_ref().unwrap_or(&nothing);
        // A container that has stopped sends numbers with nothing in them.
        let is_known = self.last.is_some() && self.updated.elapsed() < LIMIT;
        let usage = if is_known { Usage::of(stats) } else { Usage::default() };
        let shown = |text: String| if is_known { text } else { "--".into() };
        let pair = |a: f64, b: f64| {
            shown(format!("{} / {}", human_size_with(a, 3), human_size_with(b, 3)))
        };
        let id = stats.text("id");
        let name = stats.text("name").trim_start_matches('/');
        let memory = format!("{} / {}", binary_size(usage.memory), binary_size(usage.limit));
        Object::row(
            "*container.statsContext",
            vec![
                ("Container", self.name.as_str().into()),
                ("Name", if name.is_empty() { "--" } else { name }.into()),
                ("ID", if truncate { short_id(id) } else { id }.into()),
                ("CPUPerc", shown(percent(usage.cpu)).into()),
                ("MemUsage", if is_known { memory } else { "-- / --".into() }.into()),
                ("MemPerc", shown(percent(usage.memory_share)).into()),
                ("NetIO", pair(usage.received, usage.sent).into()),
                ("BlockIO", pair(usage.read, usage.written).into()),
                ("PIDs", shown(usage.programs.to_string()).into()),
            ],
        )
    }
}

pub fn percent(value: f64) -> String {
    float(value, 'f', Some(2)) + "%"
}

#[derive(Clone, Default)]
pub struct Usage {
    pub cpu: f64,
    pub memory: f64,
    pub limit: f64,
    pub memory_share: f64,
    pub received: f64,
    pub sent: f64,
    pub read: f64,
    pub written: f64,
    pub programs: i64,
}

impl Usage {
    pub fn of(stats: &Json) -> Usage {
        let mut usage =
            Usage { programs: stats.at("pids_stats").int("current"), ..Usage::default() };
        let number = |json: &Json, name: &str| json.at(name).as_f64().unwrap_or_default();
        let (now, before) = (stats.at("cpu_stats"), stats.at("precpu_stats"));
        let used = |stats: &Json| number(stats.at("cpu_usage"), "total_usage");
        let passed = number(now, "system_cpu_usage") - number(before, "system_cpu_usage");
        let used = used(now) - used(before);
        let count = match number(now, "online_cpus") {
            0.0 => now.at("cpu_usage").list("percpu_usage").len() as f64,
            count => count,
        };
        if passed > 0.0 && used > 0.0 {
            usage.cpu = used / passed * count * 100.0;
        }
        let memory = stats.at("memory_stats");
        usage.memory = number(memory, "usage");
        usage.limit = number(memory, "limit");
        // Files that the kernel keeps in memory only because there is space do not count.
        let details = memory.at("stats");
        let files = ["total_inactive_file", "inactive_file"]
            .iter()
            .filter(|name| details.get(name).is_some())
            .map(|name| number(details, name))
            .find(|files| *files < usage.memory);
        usage.memory -= files.unwrap_or_default();
        if usage.limit > 0.0 {
            usage.memory_share = usage.memory / usage.limit * 100.0;
        }
        for (_, network) in stats.entries("networks") {
            usage.received += number(network, "rx_bytes");
            usage.sent += number(network, "tx_bytes");
        }
        for entry in stats.at("blkio_stats").list("io_service_bytes_recursive") {
            match entry.text("op").chars().next() {
                Some('r' | 'R') => usage.read += number(entry, "value"),
                Some('w' | 'W') => usage.written += number(entry, "value"),
                _ => {}
            }
        }
        usage
    }

    /// Shares of the memory cannot be added, because the limits differ.
    pub fn add(&mut self, other: &Usage) {
        self.cpu += other.cpu;
        self.memory += other.memory;
        self.received += other.received;
        self.sent += other.sent;
        self.read += other.read;
        self.written += other.written;
        self.programs += other.programs;
    }
}

pub fn stats(cli: &Cli, flags: &Flags) -> Result {
    show_stats(cli, flags, &flags.args, &Filters::default())
}

/// The numbers of the containers with these names, or of all that fit the filters.
pub fn show_stats(cli: &Cli, flags: &Flags, wanted: &[String], filters: &Filters) -> Result {
    let format = match (flags.text("format"), cli.config.text("statsFormat")) {
        ("", "") | ("table", _) => {
            "table {{.ID}}\t{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}"
        }
        ("", own) => own,
        (format, _) => format,
    };
    let (stream, truncate) = (!flags.on("no-stream"), !flags.on("no-trunc"));
    // The events come first, so that no container gets lost between the list and them.
    let mut events = match wanted.is_empty() && stream {
        true => Some(Changes::new(cli, flags.on("all"), filters)?),
        false => None,
    };
    let mut names: Vec<String> = Vec::new();
    for name in wanted {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    if wanted.is_empty() {
        let query = Query::new().flag("all", flags.on("all")).text("filters", &filters.json());
        let list = cli.engine()?.read("/containers/json", &query)?;
        names = list.as_array().into_iter().flatten().map(|one| one.text("Id").into()).collect();
    }
    let mut problems = Vec::new();
    let mut sources = Vec::new();
    for source in Source::all(cli, &names, stream)? {
        match source {
            Ok(source) => sources.push(source),
            Err(problem) if wanted.is_empty() && problem.is_not_found() => {}
            Err(problem) => problems.push(problem),
        }
    }
    Failure::all(problems)?;
    for source in &mut sources {
        source.receive()?;
    }
    let rows = |sources: &[Source]| sources.iter().map(|one| one.row(truncate)).collect();
    if !stream {
        if !sources.is_empty() {
            show(&format::text(format, TITLES, rows(&sources))?);
        }
        return Ok(());
    }
    loop {
        let next = Instant::now() + Duration::from_millis(500);
        while let Some(left) = next.checked_duration_since(Instant::now()) {
            let files = sources.iter().filter_map(Source::file);
            let files = files.chain(events.iter().map(|events| events.answer.file()));
            let watches: Vec<Watch> = files.map(Watch::read).collect();
            wait(&watches, Some(left));
            for source in &mut sources {
                if source.file().is_some_and(is_ready) {
                    source.receive()?;
                }
            }
            if let Some(events) = &mut events
                && is_ready(events.answer.file())
                && !events.apply(cli, &mut sources)?
            {
                return Ok(());
            }
        }
        if !wanted.is_empty() && sources.iter().all(|source| source.answer.is_none()) {
            show("\x1b[H\x1b[J");
            return Ok(());
        }
        let text = format::text(format, TITLES, rows(&sources))?;
        // Every line replaces the one from before, so nothing flickers.
        show(&format!("\x1b[H{}\x1b[K\n\x1b[J", text.replace('\n', "\x1b[K\n")));
    }
}

fn is_ready(file: i32) -> bool {
    wait(&[Watch::read(file)], Some(Duration::ZERO)).first().is_some_and(|ready| ready.read)
}

/// Containers that begin and end while somebody looks at the list.
struct Changes {
    answer: Response,
    events: Stream,
    /// Also those that do not run.
    all: bool,
}

impl Changes {
    fn new(cli: &Cli, all: bool, filters: &Filters) -> Result<Changes> {
        let mut filters = filters.clone();
        filters.add("type", "container");
        let query = Query::new().text("filters", &filters.json());
        let answer = cli.engine()?.get("/events", &query)?;
        Ok(Changes { answer, events: Stream::default(), all })
    }

    /// Returns whether more can come.
    fn apply(&mut self, cli: &Cli, sources: &mut Vec<Source>) -> Result<bool> {
        let Some(data) = self.answer.read()? else { return Ok(false) };
        for event in self.events.add(&data)? {
            let id = event.at("Actor").text("ID");
            let is_known = sources.iter().any(|source| source.name == id);
            match event.text("Action") {
                "start" | "create" if is_known || id.is_empty() => {}
                action @ ("start" | "create") if action == "start" || self.all => {
                    let new = Source::all(cli, &[id.to_owned()], true)?;
                    sources.extend(new.into_iter().flatten());
                }
                "destroy" => sources.retain(|source| source.name != id),
                "die" if !self.all => sources.retain(|source| source.name != id),
                _ => {}
            }
        }
        Ok(true)
    }
}
