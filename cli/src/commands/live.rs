//! Everything that runs, live: the programs in all containers, and who talks to whom.
//!
//! The engine sends complete pictures. What they count goes up all the time, so speeds come from two
//! pictures.

use super::containers::{natural_order, own_name};
use super::stats::percent;
use crate::cli::Cli;
use crate::engine::{Engine, host_and_port};
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::format::{self, Titles, ellipsis};
use crate::go::table::width;
use crate::go::time::Time;
use crate::go::units::{binary_size, human_size_with};
use crate::go::value::Object;
use crate::http::{Query, Response};
use crate::json::{Get, Json, Stream};
use crate::output::{show, try_write};
use crate::reference::short_id;
use crate::style::{BOLD, FAINT, RED, Style};
use crate::sys::{self, INPUT, OUTPUT, RawMode, Signals, Watch, WindowSize};
use std::collections::BTreeMap;

const TITLES: Titles = &[
    ("Container", "CONTAINER"),
    ("ContainerID", "CONTAINER ID"),
    ("Image", "IMAGE"),
    ("PID", "PID"),
    ("Parent", "PARENT"),
    ("User", "USER"),
    ("State", "STATE"),
    ("Threads", "THREADS"),
    ("CPUPerc", "CPU %"),
    ("MemUsage", "MEM USAGE"),
    ("Time", "TIME"),
    ("StartedAt", "STARTED AT"),
    ("Ports", "PORTS"),
    ("Name", "NAME"),
    ("Command", "COMMAND"),
];

/// How often there is a new picture, in milliseconds.
const INTERVAL: &str = "1000";

/// How long a connection stays in the view after its end, in milliseconds. Most of them only last
/// for a moment.
const KEPT: f64 = 5000.0;

/// How much of a command line is in the list.
const COMMAND: usize = 60;

pub fn live_view(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let mut view = View::new(engine, &flags.args)?;
    let is_list = flags.on("no-stream") || !flags.text("format").is_empty();
    if !is_list && sys::is_terminal(INPUT) && sys::is_terminal(OUTPUT) {
        return follow(engine, view);
    }
    let mut source = Source::new(engine, "500")?;
    for _ in 0..2 {
        view.update(engine, source.next()?.ok_or("the engine has ended the list")?)?;
    }
    let format = match flags.text("format") {
        "" | "table" => {
            "table {{.Container}}\t{{.PID}}\t{{.User}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.Time}}\t{{.Command}}"
        }
        own => own,
    };
    let truncate = format.starts_with("table");
    let rows = view.programs().into_iter().map(|program| view.row(&program, truncate));
    format::print(format, TITLES, rows.collect())
}

/// The pictures, as they arrive.
struct Source {
    answer: Response,
    lines: Stream,
    waiting: std::collections::VecDeque<Json>,
}

impl Source {
    fn new(engine: &Engine, interval: &str) -> Result<Source> {
        let query = Query::new().set("stream", "1").set("interval", interval);
        let answer = engine.own("GET", "machine", &query, &[], None)?;
        Ok(Source { answer, lines: Stream::default(), waiting: Default::default() })
    }

    /// Waits for the next one. `None` if the engine has nothing more to say.
    fn next(&mut self) -> Result<Option<Json>> {
        while self.waiting.is_empty() {
            let Some(data) = self.answer.read()? else { return Ok(None) };
            self.waiting.extend(self.lines.add(&data)?);
        }
        Ok(self.waiting.pop_front())
    }

    /// Only the newest one of those that have arrived.
    fn newest(&mut self) -> Result<Option<Json>> {
        let mut newest = self.next()?;
        while !self.waiting.is_empty() || self.answer.has_more() {
            match self.next()? {
                None => break,
                next => newest = next,
            }
        }
        Ok(newest)
    }
}

/// What is known about a container, besides what runs in it.
struct Container {
    name: String,
    image: String,
}

/// All connections from one place to another.
#[derive(Default)]
struct Link {
    open: usize,
    /// In bytes per second.
    sent: f64,
    received: f64,
    /// Why the last one failed.
    error: String,
    /// When there was one for the last time.
    seen: f64,
}

/// A process, and what goes in front of it to show who has started it.
struct Program<'a> {
    process: &'a Json,
    tree: String,
}

struct View {
    /// By their IDs.
    containers: BTreeMap<String, Container>,
    /// The user only wants to see these. Empty for all.
    wanted: Vec<String>,
    before: Json,
    now: Json,
    /// By where they come from, and where they go.
    links: BTreeMap<(String, String), Link>,
}

fn number(json: &Json, name: &str) -> f64 {
    json.at(name).as_f64().unwrap_or_default()
}

impl View {
    fn new(engine: &Engine, names: &[String]) -> Result<View> {
        let (before, now) = (Json::Null, Json::Null);
        let (containers, links) = (BTreeMap::new(), BTreeMap::new());
        let mut view = View { containers, wanted: Vec::new(), before, now, links };
        view.learn_names(engine)?;
        for wanted in names {
            let mut all = view.containers.iter();
            let found = all.find(|(id, it)| it.name == *wanted || id.starts_with(wanted.as_str()));
            let id = found.map(|(id, _)| id.clone());
            view.wanted.push(id.ok_or_else(|| format!("No such container: {wanted}"))?);
        }
        Ok(view)
    }

    fn learn_names(&mut self, engine: &Engine) -> Result {
        let list = engine.read("/containers/json", &Query::new().set("all", "1"))?;
        for container in list.as_array().into_iter().flatten() {
            let (name, image) = (own_name(container).into(), container.text("Image").into());
            self.containers.insert(container.text("Id").into(), Container { name, image });
        }
        Ok(())
    }

    fn update(&mut self, engine: &Engine, now: Json) -> Result {
        let mut ids = now.list("processes").iter().map(|process| process.text("container"));
        if ids.any(|id| !self.containers.contains_key(id)) {
            self.learn_names(engine)?;
        }
        self.before = std::mem::replace(&mut self.now, now);
        self.update_links();
        Ok(())
    }

    /// The name of a container. One that is already gone only has an ID.
    fn name<'a>(&'a self, id: &'a str) -> &'a str {
        self.containers.get(id).map_or(short_id(id), |container| &container.name)
    }

    fn shows(&self, container: &str) -> bool {
        self.wanted.is_empty() || self.wanted.iter().any(|id| id == container)
    }

    /// Where a connection comes from, and where it goes.
    fn ends(&self, connection: &Json) -> (String, String) {
        let (client, server) = (connection.at("client"), connection.at("server"));
        let from = match (client.text("container"), connection.int("published")) {
            ("", 0) => client.text("address").into(),
            ("", port) => format!("port {port}"),
            (id, _) => self.name(id).into(),
        };
        let (address, port) = (server.text("address"), server.int("port"));
        let is_file = connection.text("protocol") == "unix";
        let to = match (server.text("container"), server.text("name")) {
            ("", "") if is_file => address.into(),
            ("", "") => host_and_port(address, port),
            ("", name) => host_and_port(name, port),
            (id, _) if is_file => format!("{}:{address}", self.name(id)),
            (id, _) => host_and_port(self.name(id), port),
        };
        (from, to)
    }

    fn update_links(&mut self) {
        for link in self.links.values_mut() {
            (link.open, link.sent, link.received) = (0, 0.0, 0.0);
        }
        let time = number(&self.now, "time");
        let seconds = (time - number(&self.before, "time")) / 1000.0;
        let mut links = std::mem::take(&mut self.links);
        for connection in self.now.list("connections") {
            let shows = |end: &str| self.shows(connection.at(end).text("container"));
            if !shows("client") && !shows("server") {
                continue;
            }
            let link = links.entry(self.ends(connection)).or_default();
            link.seen = time;
            link.error = connection.text("error").into();
            link.open += usize::from(connection.at("closed").is_null() && link.error.is_empty());
            let mut earlier = self.before.list("connections").iter();
            let earlier = earlier.find(|other| other.int("id") == connection.int("id"));
            // The first picture does not say how long it took to get there.
            if self.before.is_null() || seconds <= 0.0 {
                continue;
            }
            let speed = |name: &str| {
                let before = earlier.map_or(0.0, |connection| number(connection, name));
                (number(connection, name) - before).max(0.0) / seconds
            };
            link.sent += speed("sent");
            link.received += speed("received");
        }
        links.retain(|_, link| link.open > 0 || time - link.seen < KEPT);
        self.links = links;
    }

    /// How much of one CPU a program has used since the picture before, in percent.
    fn cpu(&self, process: &Json) -> f64 {
        let then = number(&self.before, "time");
        let passed = number(&self.now, "time") - then;
        let is_same = |other: &&Json| {
            other.int("pid") == process.int("pid")
                && other.at("started") == process.at("started")
                && other.text("container") == process.text("container")
        };
        let before = self.before.list("processes").iter().find(is_same);
        // A new one has used all of it since then.
        let is_new = number(process, "started") >= then;
        let used = before.map(|other| number(other, "cpu")).or(is_new.then_some(0.0));
        match used {
            Some(used) if passed > 0.0 && !self.before.is_null() => {
                (number(process, "cpu") - used).max(0.0) / passed * 100.0
            }
            _ => 0.0,
        }
    }

    /// All programs, by container, and each one below the one that has started it.
    fn programs(&self) -> Vec<Program<'_>> {
        let mut containers: BTreeMap<&str, Vec<&Json>> = BTreeMap::new();
        for process in self.now.list("processes") {
            let container = process.text("container");
            if self.shows(container) {
                containers.entry(container).or_default().push(process);
            }
        }
        let mut containers: Vec<_> = containers.into_iter().collect();
        containers.sort_by(|a, b| natural_order(self.name(a.0), self.name(b.0)));
        let mut programs = Vec::new();
        for (_, mut processes) in containers {
            processes.sort_by_key(|process| process.int("pid"));
            let exists = |pid: i64| processes.iter().any(|process| process.int("pid") == pid);
            for process in processes.iter().filter(|process| !exists(process.int("parent"))) {
                programs.push(Program { process, tree: String::new() });
                add_children(&processes, process.int("pid"), "", &mut programs);
            }
        }
        programs
    }

    fn row(&self, program: &Program, truncate: bool) -> Object {
        let process = program.process;
        let id = process.text("container");
        let command = process.text("command");
        let image = self.containers.get(id).map_or("", |container| &container.image);
        let started = Time::from_nanoseconds(process.int("started") * 1_000_000);
        Object::row(
            "*formatter.programContext",
            vec![
                ("Container", self.name(id).into()),
                ("ContainerID", if truncate { short_id(id) } else { id }.into()),
                ("Image", image.into()),
                ("PID", process.int("pid").to_string().into()),
                ("Parent", process.int("parent").to_string().into()),
                ("User", process.text("user").into()),
                ("State", process.text("state").into()),
                ("Threads", process.int("threads").to_string().into()),
                ("CPUPerc", percent(self.cpu(process)).into()),
                ("MemUsage", binary_size(number(process, "memory")).into()),
                ("Time", clock(number(process, "cpu")).into()),
                ("StartedAt", started.local().display().into()),
                ("Ports", ports(process).into()),
                ("Name", process.text("name").into()),
                (
                    "Command",
                    if truncate { ellipsis(command, COMMAND) } else { command.into() }.into(),
                ),
            ],
        )
    }

    /// Everything as lines of a terminal, without the last one.
    fn lines(&self, columns: usize, style: Style) -> Vec<String> {
        let programs = self.programs();
        let wide = columns >= 76;
        let numbers = if wide { 45 } else { 26 };
        let space = columns.saturating_sub(numbers).max(12);
        let mut lines = vec![self.headline(&programs, columns), String::new()];
        let titles = format!("{:>9}{:>9}", "CPU %", "MEM");
        lines.push(style.paint(
            &[BOLD],
            &match wide {
                true => format!(
                    "{}{:>7} {:<10}{titles}{:>9}",
                    fit("CONTAINER", space),
                    "PID",
                    "USER",
                    "TIME"
                ),
                false => format!("{}{:>7}{titles}", fit("CONTAINER", space), "PID"),
            },
        ));
        let mut container = "";
        for Program { process, tree } in &programs {
            let id = process.text("container");
            if id != container {
                container = id;
                lines.push(self.heading(id, &programs, columns, space, style));
            }
            let cpu = self.cpu(process);
            let listening = match ports(process) {
                ports if ports.is_empty() => ports,
                ports => format!("  ({ports})"),
            };
            let command = fit(&format!("  {tree}{}{listening}", process.text("command")), space);
            let cpu_and_memory = format!("{cpu:>9.1}{:>9}", binary_size(number(process, "memory")));
            let pid = process.int("pid");
            let line = match wide {
                true => {
                    let user = ellipsis(process.text("user"), 9);
                    let time = clock(number(process, "cpu"));
                    format!("{command}{pid:>7} {user:<10}{cpu_and_memory}{time:>9}")
                }
                false => format!("{command}{pid:>7}{cpu_and_memory}"),
            };
            let codes: &[&str] = if cpu < 0.05 { &[FAINT] } else { &[] };
            lines.push(style.paint(codes, &line));
        }
        if programs.is_empty() {
            lines.push(style.paint(&[FAINT], "Nothing runs"));
        }
        self.add_links(columns, style, &mut lines);
        lines
    }

    /// `3 containers   14 programs   CPU 113% of 800%   Memory 412MiB of 4GiB`
    fn headline(&self, programs: &[Program], columns: usize) -> String {
        let mut containers: Vec<&str> =
            programs.iter().map(|program| program.process.text("container")).collect();
        containers.dedup();
        let count = |count: usize, what: &str| {
            format!("{count} {what}{}", if count == 1 { "" } else { "s" })
        };
        let cpu = total(programs.iter().map(|program| self.cpu(program.process)));
        let used = total(programs.iter().map(|program| number(program.process, "memory")));
        let memory = self.now.at("memory");
        let used = if self.wanted.is_empty() { number(memory, "used") } else { used };
        let text = [
            count(containers.len(), "container"),
            count(programs.len(), "program"),
            format!("CPU {cpu:.0}% of {}%", self.now.int("cpus") * 100),
            format!("Memory {} of {}", binary_size(used), binary_size(number(memory, "total"))),
        ];
        ellipsis(&text.join("   "), columns)
    }

    /// The line of a container, with what all of its programs use.
    fn heading(
        &self,
        id: &str,
        programs: &[Program],
        columns: usize,
        space: usize,
        style: Style,
    ) -> String {
        let own = || programs.iter().filter(|program| program.process.text("container") == id);
        let cpu = total(own().map(|program| self.cpu(program.process)));
        let memory = total(own().map(|program| number(program.process, "memory")));
        let name = ellipsis(self.name(id), space - 1);
        let image = self.containers.get(id).map_or("", |container| &container.image);
        let image = fit(&format!("  {image}"), space - width(&name));
        let numbers = format!("{cpu:.1}");
        let gap = if columns >= 76 { 18 } else { 7 };
        let numbers = format!("{:gap$}{numbers:>9}{:>9}", "", binary_size(memory));
        format!(
            "{}{}{}",
            style.paint(&[BOLD], &name),
            style.paint(&[FAINT], &image),
            style.paint(&[BOLD], &numbers)
        )
    }

    fn add_links(&self, columns: usize, style: Style, lines: &mut Vec<String>) {
        if self.links.is_empty() {
            return;
        }
        let space = columns.saturating_sub(30).max(12);
        let titles =
            format!("{}{:>6}{:>12}{:>12}", fit("CONNECTION", space), "OPEN", "SENT", "RECEIVED");
        lines.extend([String::new(), style.paint(&[BOLD], &titles)]);
        for ((from, to), link) in &self.links {
            let ends = format!("{from} → {to}");
            if !link.error.is_empty() {
                let error = format!("{:>29}", ellipsis(&link.error, 29));
                lines.push(style.paint(&[RED], &format!("{} {error}", fit(&ends, space))));
                continue;
            }
            let speed = |bytes: f64| match bytes {
                0.0 => "0B/s".into(),
                bytes => human_size_with(bytes.round(), 3) + "/s",
            };
            let (sent, received) = (speed(link.sent), speed(link.received));
            let line = format!("{}{:>6}{sent:>12}{received:>12}", fit(&ends, space), link.open);
            let is_quiet = link.sent + link.received == 0.0;
            lines.push(style.paint(if is_quiet { &[FAINT] } else { &[] }, &line));
        }
    }
}

/// `├─ ` in front of each program that this one has started, and so on.
fn add_children<'a>(all: &[&'a Json], parent: i64, indent: &str, programs: &mut Vec<Program<'a>>) {
    let children: Vec<&&Json> = all
        .iter()
        .filter(|process| process.int("parent") == parent && process.int("pid") != parent)
        .collect();
    for (index, process) in children.iter().enumerate() {
        let is_last = index + 1 == children.len();
        let branch = if is_last { "└─ " } else { "├─ " };
        programs.push(Program { process, tree: format!("{indent}{branch}") });
        let indent = format!("{indent}{}", if is_last { "   " } else { "│  " });
        add_children(all, process.int("pid"), &indent, programs);
    }
}

/// `80, 53/udp`
fn ports(process: &Json) -> String {
    let mut ports: Vec<String> = Vec::new();
    for port in process.list("listening") {
        let number = port.int("port").to_string();
        let port = match port.text("protocol") {
            "tcp" => number,
            other => format!("{number}/{other}"),
        };
        // The same port is often open for IPv4 and IPv6.
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports.join(", ")
}

/// Milliseconds as `1:02.34`, or `100:20:10` when it gets long.
fn clock(milliseconds: f64) -> String {
    let hundredths = (milliseconds / 10.0) as i64;
    let (minutes, rest) = (hundredths / 6000, hundredths % 6000);
    match minutes {
        ..100 => format!("{minutes}:{:02}.{:02}", rest / 100, rest % 100),
        _ => format!("{}:{:02}:{:02}", minutes / 60, minutes % 60, rest / 100),
    }
}

/// Exactly so many columns.
fn fit(text: &str, columns: usize) -> String {
    let text = ellipsis(text, columns);
    format!("{text}{}", " ".repeat(columns.saturating_sub(width(&text))))
}

/// The terminal as one page, instead of what was there. Brings that back in the end.
struct Page {
    _keys: Option<RawMode>,
}

impl Page {
    fn open() -> Page {
        show("\x1b[?1049h\x1b[?25l");
        Page { _keys: RawMode::begin(INPUT) }
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        let _ = try_write(OUTPUT, b"\x1b[?25h\x1b[?1049l");
    }
}

/// What the user wants with a key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Key {
    Leave,
    /// So many lines down.
    Move(i32),
    /// So many pages down.
    Turn(i32),
    Begin,
    End,
}

fn read_keys(mut typed: &[u8]) -> Vec<Key> {
    const KEYS: &[(&[u8], Key)] = &[
        (b"\x1b[A", Key::Move(-1)),
        (b"\x1b[B", Key::Move(1)),
        (b"\x1bOA", Key::Move(-1)),
        (b"\x1bOB", Key::Move(1)),
        (b"\x1b[5~", Key::Turn(-1)),
        (b"\x1b[6~", Key::Turn(1)),
        (b"\x1b[H", Key::Begin),
        (b"\x1b[F", Key::End),
        (b"\x1bOH", Key::Begin),
        (b"\x1bOF", Key::End),
        (b"k", Key::Move(-1)),
        (b"j", Key::Move(1)),
        (b" ", Key::Turn(1)),
        (b"g", Key::Begin),
        (b"G", Key::End),
        (b"q", Key::Leave),
        (b"\x03", Key::Leave),
    ];
    let mut keys = Vec::new();
    while !typed.is_empty() {
        let found = KEYS.iter().find(|(bytes, _)| typed.starts_with(bytes));
        let length = found.map_or(1, |(bytes, _)| bytes.len());
        keys.extend(found.map(|(_, key)| *key));
        // Escape alone. Others that begin with it are keys that mean nothing here.
        if typed == b"\x1b" {
            keys.push(Key::Leave);
        }
        typed = &typed[length..];
    }
    keys
}

/// Shows the view until the user leaves it.
fn follow(engine: &Engine, mut view: View) -> Result {
    let mut source = Source::new(engine, INTERVAL)?;
    let mut signals = Signals::catch(&["HUP", "INT", "QUIT", "TERM", "WINCH"])?;
    view.update(engine, source.next()?.ok_or("the engine has ended the view")?)?;
    let _page = Page::open();
    let mut top = 0_usize;
    loop {
        let size = sys::window_size(OUTPUT).filter(|size| size.rows > 0 && size.columns > 0);
        let size = size.unwrap_or(WindowSize { rows: 24, columns: 80 });
        let (rows, columns) = (usize::from(size.rows), usize::from(size.columns));
        let lines = view.lines(columns, Style::of(OUTPUT));
        // The first line stays, and the last one is for the keys.
        let space = rows.saturating_sub(2).max(1);
        let last = (lines.len() - 1).saturating_sub(space);
        top = top.min(last);
        show(&painted(&lines, top, space, last > 0));

        let files = [source.answer.file(), INPUT, signals.file()].map(Watch::read);
        let has_more = !source.waiting.is_empty() || source.answer.has_more();
        let ready = sys::wait(&files, has_more.then_some(std::time::Duration::ZERO));
        if has_more || ready[0].read {
            match source.newest()? {
                Some(now) => view.update(engine, now)?,
                None => return Err("the engine has ended the view".into()),
            }
        }
        if ready[1].read {
            let typed = sys::read(INPUT, 64)?;
            if typed.is_empty() {
                return Ok(());
            }
            for key in read_keys(&typed) {
                let page = space as i32;
                let step = match key {
                    Key::Leave => return Ok(()),
                    Key::Move(lines) => lines,
                    Key::Turn(pages) => pages * (page - 1).max(1),
                    Key::Begin => i32::MIN,
                    Key::End => i32::MAX,
                };
                top = top.saturating_add_signed(step as isize).min(last);
            }
        }
        for name in signals.take() {
            if name != "WINCH" {
                return Err(Failure::code(128 + sys::signal_number(name).unwrap_or(0)));
            }
        }
    }
}

/// The page. Each line replaces the one from before, so nothing flickers.
fn painted(lines: &[String], top: usize, space: usize, can_move: bool) -> String {
    let mut out = String::from("\x1b[H");
    let shown = lines.iter().skip(1 + top).take(space);
    for line in lines.iter().take(1).chain(shown) {
        out += &format!("{line}\x1b[K\r\n");
    }
    let hint = if can_move { "q leave   ↑ ↓ move" } else { "q leave" };
    out + "\x1b[J" + &format!("\x1b[{};1H{}", space + 2, Style::of(OUTPUT).paint(&[FAINT], hint))
}

/// Without `sum`, which makes `-0` of nothing.
fn total(numbers: impl Iterator<Item = f64>) -> f64 {
    numbers.fold(0.0, |total, number| total + number)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    fn picture(time: f64, cpu: f64, received: u64) -> Json {
        let process = |container: &str, pid: u32, parent: u32, command: &str, cpu: f64| {
            json!({
                "container": container, "pid": pid, "parent": parent, "name": command,
                "command": command, "user": "root", "state": "sleeping", "threads": 1,
                "started": 500.0, "cpu": cpu, "memory": 1 << 20, "listening": [],
            })
        };
        let mut web = process("web-id", 1, 0, "nginx: master process", 20.0);
        web["listening"] = json!([
            {"protocol": "tcp", "address": "0.0.0.0", "port": 80},
            {"protocol": "tcp", "address": "::", "port": 80},
            {"protocol": "udp", "address": "0.0.0.0", "port": 53},
        ]);
        let end = |container: Option<&str>, address: &str, port: u16, name: Option<&str>| json!({"container": container, "pid": null, "address": address, "port": port, "name": name});
        let web_end = end(Some("web-id"), "172.18.0.2", 41000, None);
        json!({
            "time": time, "cpus": 4, "memory": {"used": 3 << 20, "total": 1 << 30},
            "processes": [
                process("web-id", 30, 1, "sh", 0.0),
                web,
                process("web-id", 7, 1, "nginx: worker process", cpu),
                process("web-id", 31, 30, "sleep 10", 0.0),
                process("db-id", 1, 0, "postgres", 0.0),
            ],
            "connections": [
                {
                    "id": 1, "protocol": "tcp", "client": web_end,
                    "server": end(Some("db-id"), "172.18.0.3", 5432, None), "published": null,
                    "closed": null, "error": null, "sent": 100, "received": received,
                },
                {
                    "id": 2, "protocol": "tcp", "client": end(None, "127.0.0.1", 5000, None),
                    "server": web_end, "published": 8080, "closed": time, "error": null,
                    "sent": 10, "received": 10,
                },
                {
                    "id": 3, "protocol": "tcp", "client": web_end,
                    "server": end(None, "1.2.3.4", 443, Some("api.example.com")), "published": null,
                    "closed": time, "error": "ECONNREFUSED", "sent": 0, "received": 0,
                },
            ],
            "events": [],
        })
    }

    fn view() -> View {
        let container =
            |name: &str, image: &str| Container { name: name.into(), image: image.into() };
        let containers = BTreeMap::from([
            ("db-id".into(), container("db", "postgres:17")),
            ("web-id".into(), container("web", "nginx")),
        ]);
        let mut view = View {
            containers,
            wanted: Vec::new(),
            before: Json::Null,
            now: picture(1000.0, 100.0, 1000),
            links: BTreeMap::new(),
        };
        view.update_links();
        view.before = std::mem::replace(&mut view.now, picture(2000.0, 350.0, 3000));
        view.update_links();
        view
    }

    #[test]
    fn shows_what_runs() {
        let lines = view().lines(80, Style::of(-1)).join("\n");
        let expected = "\
2 containers   5 programs   CPU 25% of 400%   Memory 3MiB of 1GiB

CONTAINER                              PID USER          CPU %      MEM     TIME
db  postgres:17                                            0.0     1MiB
  postgres                               1 root            0.0     1MiB  0:00.00
web  nginx                                                25.0     4MiB
  nginx: master process  (80, 53/u…      1 root            0.0     1MiB  0:00.02
  ├─ nginx: worker process               7 root           25.0     1MiB  0:00.35
  └─ sh                                 30 root            0.0     1MiB  0:00.00
     └─ sleep 10                        31 root            0.0     1MiB  0:00.00

CONNECTION                                          OPEN        SENT    RECEIVED
port 8080 → web:41000                                  0        0B/s        0B/s
web → api.example.com:443                                           ECONNREFUSED
web → db:5432                                          1        0B/s       2kB/s";
        let trimmed: Vec<&str> = lines.lines().map(str::trim_end).collect();
        assert_eq!(trimmed.join("\n"), expected);
    }

    #[test]
    fn shows_an_empty_machine() {
        let mut view = view();
        view.now["processes"] = json!([]);
        let headline = "0 containers   0 programs   CPU 0% of 400%   Memory 3MiB of 1GiB";
        assert_eq!(view.lines(80, Style::of(-1))[0], headline);
    }

    #[test]
    fn fits_into_narrow_windows() {
        for columns in [20, 40, 75, 76, 200] {
            for line in view().lines(columns, Style::of(-1)) {
                assert!(width(&line) <= columns.max(42), "{columns}: {line}");
            }
        }
    }

    #[test]
    fn shows_only_some_containers() {
        let mut view = view();
        view.wanted.push("db-id".into());
        view.links.clear();
        view.update_links();
        let names: Vec<&str> =
            view.programs().iter().map(|it| it.process.text("command")).collect();
        assert_eq!(names, ["postgres"]);
        let links: Vec<&(String, String)> = view.links.keys().collect();
        assert_eq!(links, [&("web".into(), "db:5432".into())]);
    }

    #[test]
    fn reads_keys_and_times() {
        let keys = read_keys(b"\x1b[Aj\x1b[6~x");
        assert_eq!(keys, [Key::Move(-1), Key::Move(1), Key::Turn(1)]);
        assert_eq!(read_keys(b"\x1b"), [Key::Leave]);
        assert_eq!(read_keys(b"q"), [Key::Leave]);
        for (time, expected) in
            [(0.0, "0:00.00"), (62_340.0, "1:02.34"), (361_210_000.0, "100:20:10")]
        {
            assert_eq!(clock(time), expected);
        }
    }
}
