//! `build`: makes an image from a Dockerfile. The engine does all of the work. In Cauldron it also
//! reads the files itself, because this program runs in one of its containers. Any other engine
//! gets them as an archive.

mod context;
mod old;
mod order;
mod plain;
mod screen;
mod trace;

use crate::cli::Cli;
use crate::commands::{images, system};
use crate::engine::{describe, json};
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::print::quote;
use crate::go::time::Time;
use crate::go::units::{human_duration, human_size};
use crate::go::value::Object;
use crate::http::{Query, Response};
use crate::json::{self, Get, Json, json};
use crate::names::{PRODUCT, VERSION};
use crate::output::{self, line, show};
use crate::reference::Reference;
use crate::style::{self, END, YELLOW};
use crate::sys::{self, ERRORS, Watch};
use crate::{credentials, files, mounts, prompt, tar};
use order::{FAILED, Order, Output};
use plain::Printer;
use screen::{Screen, TICK};
use serde::Deserialize;
use std::env;
use std::fs;
use std::io;
use std::os::fd::RawFd;
use std::path::Path;
use std::time::Instant;
use trace::Trace;
use wci_api::build::{News, Warning};

/// So much of what a step has printed comes again after its error, if all of it was shown before.
const LAST_LINES: usize = 10;

/// Builds of BuildKit: its news, how Docker's client prints them as text, and what it has on a
/// terminal with 80 columns in the end. `tests/build/record.sh` records them.
#[cfg(test)]
const RECORDED: [(&str, &str, &str); 4] = [
    (
        include_str!("../../tests/build/simple.jsonl"),
        include_str!("../../tests/build/simple.txt"),
        include_str!("../../tests/build/simple.screen"),
    ),
    (
        include_str!("../../tests/build/cached.jsonl"),
        include_str!("../../tests/build/cached.txt"),
        include_str!("../../tests/build/cached.screen"),
    ),
    (
        include_str!("../../tests/build/failed.jsonl"),
        include_str!("../../tests/build/failed.txt"),
        include_str!("../../tests/build/failed.screen"),
    ),
    (
        include_str!("../../tests/build/layers.jsonl"),
        include_str!("../../tests/build/layers.txt"),
        include_str!("../../tests/build/layers.screen"),
    ),
];

pub fn build(cli: &Cli, flags: &Flags) -> Result {
    // This is how people tell Docker's client that they want the old way.
    let is_old = env::var("DOCKER_BUILDKIT").is_ok_and(|value| matches!(&*value, "0" | "false"));
    // Its messages had nothing in front of them.
    let explained = |failure: Failure| {
        failure.map_message(|message| match is_old {
            true => message.trim_start_matches(FAILED).into(),
            false => format!("ERROR: {message}"),
        })
    };
    let order = order::read(cli, flags).map_err(explained)?;
    let look = Look::new(flags).map_err(explained)?;
    let folder = &*order.folder;
    let is_here = folder != "-" && !order::is_remote(folder);
    if is_here && !is_old && !Path::new(folder).is_dir() {
        let message = format!("unable to prepare context: path {} not found", quote(folder));
        return Err(explained(Failure::new(format!("{FAILED}{message}"))));
    }
    let id_file = flags.text("iidfile");
    if !id_file.is_empty()
        && let Err(error) = fs::remove_file(id_file)
        && error.kind() != io::ErrorKind::NotFound
    {
        let error = describe(&error);
        let message = format!("removing image ID file: remove {id_file}: {error}");
        return Err(explained(message.into()));
    }
    let before = if order.has_files() { all_images(cli).map_err(explained)? } else { Vec::new() };
    let answer = if is_old { None } else { ask(cli, &order).map_err(explained)? };
    let image = match answer {
        Some(answer) => follow(answer, look, cli.debug || flags.on("debug"))?,
        None => old::build(cli, &order, flags)?,
    };
    if order.build.check {
        return Ok(());
    }
    let is_new = !before.contains(&image);
    finish(cli, flags, &order, &image, is_new).map_err(explained)
}

/// The IDs of all images.
fn all_images(cli: &Cli) -> Result<Vec<String>> {
    let images = cli.engine()?.read("/images/json", &Query::new().flag("all", true))?;
    let ids = images.as_array().into_iter().flatten().map(|image| image.text("Id").to_owned());
    Ok(ids.collect())
}

/// Asks Cauldron's engine for a build. It reads the files here itself, if this program runs in one
/// of its containers. Everybody else has to send them.
fn ask(cli: &Cli, order: &Order) -> Result<Option<Response>> {
    let Some(container) = mounts::own_container().filter(|_| order.archive.is_none()) else {
        return Ok(None);
    };
    let mut build = order.build.clone();
    for context in build.context.iter_mut().chain(build.contexts.values_mut()) {
        if context.image.is_none() {
            context.container = Some(container.clone());
        }
    }
    let body = serde_json::to_string(&build).map_err(|error| error.to_string())?;
    let accounts: Vec<_> = credentials::header_with_all(&cli.config).into_iter().collect();
    match cli.engine()?.own("POST", "build", &Query::new(), &accounts, Some(&body)) {
        Ok(answer) => Ok(Some(answer)),
        Err(failure) if failure.is_not_found() => Ok(None),
        Err(failure) => Err(failure.map_message(|message| format!("{FAILED}{message}"))),
    }
}

// --- The steps

/// How to show them, from `--progress`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    Nothing,
    Plain,
    Screen,
    /// Every message of the engine, as it is.
    Json,
}

impl Look {
    fn new(flags: &Flags) -> Result<Look> {
        let own = env::var("BUILDKIT_PROGRESS").unwrap_or_default();
        let wanted = match flags.text("progress") {
            "auto" if !own.is_empty() => own,
            wanted => wanted.into(),
        };
        let is_auto = matches!(&*wanted, "" | "auto");
        if flags.on("quiet") {
            if !is_auto && !matches!(&*wanted, "quiet" | "none") {
                return Err(format!("progress={wanted} and quiet cannot be used together").into());
            }
            return Ok(Look::Nothing);
        }
        Ok(match &*wanted {
            _ if is_auto && sys::is_terminal(ERRORS) => Look::Screen,
            _ if is_auto => Look::Plain,
            "quiet" | "none" => Look::Nothing,
            "plain" => Look::Plain,
            "rawjson" => Look::Json,
            "tty" if sys::is_terminal(ERRORS) => Look::Screen,
            "tty" => {
                return Err("failed to get console: provided file is not a console".into());
            }
            other => return Err(format!("invalid progress mode {other}").into()),
        })
    }
}

/// Shows a build from the first step to the last. Returns the ID of the image.
fn follow(mut answer: Response, look: Look, is_debug: bool) -> Result<String> {
    let mut messages = json::Stream::default();
    let mut display = Display::new(look, ERRORS);
    let mut warnings = Vec::new();
    loop {
        let files = [Watch::read(answer.file())];
        if !answer.has_more() && !sys::wait(&files, display.is_seen().then_some(TICK))[0].read {
            display.refresh();
            continue;
        }
        let Some(data) = answer.read()? else {
            display.end();
            let message = "the engine has ended the connection before the build was done";
            return Err(Failure::new(format!("ERROR: {FAILED}{message}")));
        };
        for message in messages.add(&data)? {
            // A newer engine can have news that this program does not know.
            let Ok(news) = News::deserialize(&message) else { continue };
            display.add(&news);
            warnings.extend(news.warnings);
            if let Some(error) = news.error {
                display.end();
                let message = error.message;
                let text = format!("ERROR: {FAILED}failed to solve: {message}");
                return Err(Failure::new(error.excerpt + &text));
            }
            if news.checked {
                display.end();
                show(&check_result(&warnings));
                let is_good = warnings.is_empty();
                return if is_good { Ok(String::new()) } else { Err(Failure::code(1)) };
            }
            if let Some(image) = news.image {
                display.end();
                if display.is_seen() {
                    show_warnings(&warnings, is_debug);
                }
                return Ok(image);
            }
        }
    }
}

/// Shows the steps of a build while they run.
pub struct Display {
    trace: Trace,
    look: Look,
    file: RawFd,
    printer: Printer,
    screen: Screen,
    painted: Option<Instant>,
}

impl Display {
    pub fn new(look: Look, file: RawFd) -> Display {
        Display {
            trace: Trace::default(),
            look,
            file,
            printer: Printer::default(),
            screen: Screen::new(!style::is_unwanted(), Instant::now()),
            painted: None,
        }
    }

    /// Whether it shows anything at all.
    fn is_seen(&self) -> bool {
        matches!(self.look, Look::Plain | Look::Screen)
    }

    pub fn add(&mut self, news: &News) {
        if self.look == Look::Json {
            let line = serde_json::to_string(news).unwrap_or_default();
            return output::write(self.file, (line + "\n").as_bytes());
        }
        let now = Instant::now();
        let changed = self.trace.add(news, now);
        self.printer.notice(&changed, now);
        // Not more often than people can see.
        if self.painted.is_none_or(|before| now - before >= TICK) {
            self.refresh();
        }
    }

    pub fn refresh(&mut self) {
        self.paint(false);
    }

    /// Takes the steps off the screen, so that something else can come before them.
    pub fn erase(&mut self) {
        output::write(self.file, self.screen.erase().as_bytes());
    }

    fn paint(&mut self, is_end: bool) {
        let now = Instant::now();
        self.painted = Some(now);
        let out = match self.look {
            Look::Nothing | Look::Json => return,
            Look::Plain => self.printer.print(&self.trace, now),
            Look::Screen => {
                let size = match sys::window_size(self.file) {
                    Some(size) if size.rows > 0 && size.columns > 0 => {
                        (size.rows.into(), size.columns.into())
                    }
                    _ => (10, 80),
                };
                self.screen.paint(&self.trace, size, now, is_end)
            }
        };
        output::write(self.file, out.as_bytes());
    }

    /// Shows the last state, and what steps that have failed said before.
    pub fn end(&mut self) {
        self.paint(true);
        output::write(self.file, self.printer.end().as_bytes());
        let most = match self.look {
            Look::Nothing | Look::Json => return,
            Look::Plain => LAST_LINES,
            // Until now, only a few lines were on the screen.
            Look::Screen => usize::MAX,
        };
        output::write(self.file, self.trace.failures(most).as_bytes());
    }
}

/// The steps of a build as text, for somebody who prints them among other lines.
#[derive(Default)]
pub struct Lines {
    trace: Trace,
    printer: Printer,
    /// The start of a line that is not complete yet.
    rest: String,
}

impl Lines {
    pub fn add(&mut self, news: &News) -> Vec<String> {
        let now = Instant::now();
        self.printer.notice(&self.trace.add(news, now), now);
        self.rest += &self.printer.print(&self.trace, now);
        if news.is_last() {
            self.rest += self.printer.end();
        }
        let end = self.rest.rfind('\n').map_or(0, |at| at + 1);
        let complete: String = self.rest.drain(..end).collect();
        complete.lines().map(str::to_owned).collect()
    }
}

/// `StageNameCasing: Stage name 'Build' should be lowercase (line 1)`
fn warning_line(warning: &Warning) -> String {
    let Warning { rule, message, first_line, .. } = warning;
    let line = if *first_line == 0 { String::new() } else { format!(" (line {first_line})") };
    format!("{rule}: {message}{line}")
}

fn show_warnings(warnings: &[Warning], is_debug: bool) {
    if warnings.is_empty() {
        return;
    }
    let count = warnings.len();
    let mut head = format!("{count} warning{} found", if count == 1 { "" } else { "s" });
    if !is_debug {
        head += &format!(" (use {} --debug to expand)", crate::names::program());
    }
    // Docker has colours here even if this goes to a file.
    let (start, end) = if style::is_unwanted() { ("", "") } else { (YELLOW, END) };
    let mut out = format!("\n {start}{head}:\n{end}");
    for warning in warnings {
        out += &format!(" - {}\n", warning_line(warning));
        if is_debug {
            out += &format!("{}\n", warning.description);
            if !warning.url.is_empty() {
                out += &format!("More info: {}\n", warning.url);
            }
            out += &format!("{}\n", warning.excerpt);
        }
    }
    output::write(ERRORS, out.as_bytes());
}

/// The result of `--check`.
pub fn check_result(warnings: &[Warning]) -> String {
    let mut out = match warnings.len() {
        0 => return "Check complete, no warnings found.\n".into(),
        1 => "Check complete, 1 warning has been found!\n".to_owned(),
        count => format!("Check complete, {count} warnings have been found!\n"),
    };
    for Warning { rule, url, message, excerpt, .. } in warnings {
        let url = if url.is_empty() { String::new() } else { format!(" - {url}") };
        out += &format!("\nWARNING: {rule}{url}\n{message}\n{excerpt}");
    }
    out
}

// --- The result

/// Tells the ID, and brings the image to where it should go. If only its files were wanted, it is
/// gone afterwards, unless it is an older one.
fn finish(cli: &Cli, flags: &Flags, order: &Order, image: &str, is_new: bool) -> Result {
    if order.is_quiet && order.outputs.is_empty() {
        line(image);
    }
    let write = |name: &str, text: &str| match flags.text(name) {
        "" => Ok(()),
        path => fs::write(path, text)
            .map_err(|error| Failure::new(format!("open {path}: {}", describe(&error)))),
    };
    write("iidfile", image)
        .map_err(|failure| failure.map_message(|text| format!("writing image ID file: {text}")))?;
    write("metadata-file", &metadata(image, &order.build.tags))?;
    for output in &order.outputs {
        output.write(cli, image, &order.build.tags)?;
    }
    if order.has_files() && is_new {
        let _ = cli.engine()?.delete(&format!("/images/{image}"), &Query::new());
    }
    if order.pushes {
        if order.build.tags.is_empty() {
            return Err("tag is needed when pushing to registry".into());
        }
        for tag in &order.build.tags {
            images::push_image(cli, &Reference::parse(tag)?.or_latest(), "", order.is_quiet)?;
        }
    }
    Ok(())
}

fn metadata(image: &str, tags: &[String]) -> String {
    let mut data = json!({ "containerimage.config.digest": image, "containerimage.digest": image });
    let names = tags.iter().filter_map(|tag| Reference::parse(tag).ok());
    let names: Vec<String> = names.map(|name| name.or_latest().to_string()).collect();
    if !names.is_empty() {
        data["image.name"] = names.join(",").into();
    }
    json::indented(&data.to_string(), "  ")
}

impl Output {
    fn write(&self, cli: &Cli, image: &str, tags: &[String]) -> Result {
        let engine = cli.engine()?;
        if let Output::Image(file) = self {
            // With its names, if it has some.
            let names = if tags.is_empty() { &[image.to_owned()] } else { tags };
            let query = names.iter().fold(Query::new(), |query, name| query.set("names", name));
            let mut target = files::Target::open(if file == "-" { "" } else { file }, "")?;
            return target.take(engine.get("/images/get", &query)?);
        }
        // Containers have all of the files. This one never starts, so the command does not matter.
        let settings = json!({ "Image": image, "Cmd": ["none"] });
        let container = json(engine.post("/containers/create", &Query::new(), Some(&settings))?)?;
        let id = container.text("Id");
        let result = engine.get(&format!("/containers/{id}/export"), &Query::new());
        let result = result.and_then(|files| match self {
            Output::Folder(folder) => {
                let folder = Path::new(folder);
                fs::create_dir_all(folder).map_err(|error| {
                    Failure::new(format!("mkdir {}: {}", folder.display(), describe(&error)))
                })?;
                tar::unpack(files, folder, str::to_owned)
            }
            Output::Archive(file) | Output::Image(file) => {
                files::Target::open(if file == "-" { "" } else { file }, "")?.take(files)
            }
        });
        let removed = engine.delete(&format!("/containers/{id}"), &Query::new().flag("v", true));
        result.and(removed.map(|_| ()))
    }
}

// --- The cache

const USAGE: Titles = &[
    ("ID", "ID"),
    ("Parents", "PARENTS"),
    ("CreatedAt", "CREATED AT"),
    ("Mutable", "MUTABLE"),
    ("Reclaimable", "RECLAIMABLE"),
    ("Shared", "SHARED"),
    ("Size", "SIZE"),
    ("Description", "DESCRIPTION"),
    ("UsageCount", "USAGE COUNT"),
    ("LastUsedAt", "LAST ACCESSED"),
    ("Type", "TYPE"),
];

/// Shows what the cache keeps.
pub fn du(cli: &Cli, flags: &Flags) -> Result {
    let usage = cli
        .engine()?
        .read("/system/df", &Query::new().set("type", "build-cache").flag("verbose", true))?;
    let new = usage.at("BuildCacheUsage").list("Items");
    let records = if new.is_empty() { usage.list("BuildCache") } else { new };
    let filters = cli.prune_filters(flags.list("filter"));
    let is_wanted = |record: &&Json| {
        let id = record.text("ID");
        filters.values("id").iter().all(|wanted| id.starts_with(wanted))
            && filters.values("type").iter().all(|wanted| record.text("Type") == *wanted)
    };
    let records: Vec<&Json> = records.iter().filter(is_wanted).collect();
    let format = match flags.text("format") {
        "" if flags.on("verbose") => PRETTY,
        "pretty" => PRETTY,
        "" | "table" => "table {{.ID}}\t{{.Reclaimable}}\t{{.Size}}\t{{.LastUsedAt}}",
        format => format,
    };
    let is_table = format.starts_with("table");
    let rows = records.iter().map(|record| usage_row(record, is_table)).collect();
    format::print(format, USAGE, rows)?;
    if !is_table && format != PRETTY || flags.changed("filter") {
        return Ok(());
    }
    let sum = |is_counted: &dyn Fn(&Json) -> bool| -> f64 {
        records
            .iter()
            .filter(|record| is_counted(record))
            .map(|record| record.int("Size") as f64)
            .sum()
    };
    let (total, shared) = (sum(&|_| true), sum(&|record| record.flag("Shared")));
    if shared > 0.0 {
        line(format!("Shared:\t\t{}", human_size(shared)));
        line(format!("Private:\t{}", human_size(total - shared)));
    }
    line(format!("Reclaimable:\t{}", human_size(sum(&|record| !record.flag("InUse")))));
    line(format!("Total:\t\t{}", human_size(total)));
    Ok(())
}

const PRETTY: &str = "ID:           {{.ID}}
{{- if .Parents }}
Parents:
{{- range .Parents }}
 - {{.}}
{{- end }}
{{- end }}
Created at:   {{.CreatedAt}}
Mutable:      {{.Mutable}}
Reclaimable:  {{.Reclaimable}}
Shared:       {{.Shared}}
Size:         {{.Size}}
{{- if .Description}}
Description:  {{ .Description }}
{{- end }}
Usage count:  {{.UsageCount}}
{{- if .LastUsedAt}}
Last used:    {{ .LastUsedAt }}
{{- end }}
{{- if .Type}}
Type:         {{ .Type }}
{{- end }}
";

fn usage_row(record: &Json, is_table: bool) -> Object {
    let is_shared = record.flag("Shared");
    let size = human_size(record.int("Size") as f64) + if is_table && is_shared { "*" } else { "" };
    let time = |name: &str| Time::parse(record.text(name));
    let used = time("LastUsedAt")
        .map(|time| format!("{} ago", human_duration(time.seconds_until(Time::now()))));
    let created = time("CreatedAt").map(|time| time.utc().display());
    let parents: Vec<_> =
        record.list("Parents").iter().map(crate::go::value::Value::from_json).collect();
    Object::row(
        "*commands.diskusageContext",
        vec![
            ("ID", record.text("ID").into()),
            ("Parents", parents.into()),
            ("CreatedAt", created.unwrap_or_default().into()),
            // Steps never change what is in the cache, except for the mounts.
            ("Mutable", (record.text("Type") == "exec.cachemount").into()),
            ("Reclaimable", (!record.flag("InUse")).into()),
            ("Shared", is_shared.into()),
            ("Size", size.into()),
            ("Description", record.text("Description").into()),
            ("UsageCount", record.int("UsageCount").into()),
            ("LastUsedAt", used.unwrap_or_default().into()),
            ("Type", record.text("Type").into()),
        ],
    )
}

pub fn prune(cli: &Cli, flags: &Flags) -> Result {
    let all = flags.on("all");
    let what = if all { "all build cache" } else { "all dangling build cache" };
    let question = format!("WARNING! This will remove {what}. Are you sure you want to continue?");
    if !flags.on("force") && !prompt::confirm(&question) {
        return Err("builder prune has been cancelled".into());
    }
    let mut query = Query::new().flag("all", all);
    let reserved = if cli.engine()?.has("1.48")? { "reserved-space" } else { "keep-storage" };
    for (flag, name) in [
        ("reserved-space", reserved),
        ("max-used-space", "max-used-space"),
        ("min-free-space", "min-free-space"),
    ] {
        let size = flags.int(flag);
        if size > 0 {
            query = query.set(name, size.to_string());
        }
    }
    let filters = cli.prune_filters(flags.list("filter"));
    system::prune_cache_with(cli, query.text("filters", &filters.json()))?.show(true);
    Ok(())
}

/// Scripts ask for it to see whether there is a builder.
pub fn version(_: &Cli, _: &Flags) -> Result {
    line(format!("{PRODUCT} {VERSION}"));
    Ok(())
}
