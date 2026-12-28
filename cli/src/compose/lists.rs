//! Commands that only look at projects.

use super::Compose;
use super::changes::text;
use super::display::Display;
use crate::commands::containers::{age, natural_order, ports};
use crate::commands::volumes::{self, shown_labels, sorted_pairs};
use crate::engine::{describe, host_and_port, json};
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::format::{self, Titles, ellipsis};
use crate::go::print::quote;
use crate::go::table;
use crate::go::time::Time;
use crate::go::units::human_size_with;
use crate::go::value::{Object, Value};
use crate::http::Query;
use crate::json::{Get, Json, Stream, json};
use crate::output::{line, show};
use crate::reference::short_id;
use std::collections::BTreeMap;
use wci_api::projects::{self, Level};

/// The labels that say what a container belongs to.
const PROJECT: &str = "com.docker.compose.project";
const FILES: &str = "com.docker.compose.project.config_files";

pub fn items(list: &Json) -> &[Json] {
    list.as_array().map_or(&[], Vec::as_slice)
}

const TITLES: Titles = &[
    ("ID", "CONTAINER ID"),
    ("Name", "NAME"),
    ("Project", "PROJECT"),
    ("Service", "SERVICE"),
    ("Image", "IMAGE"),
    ("Command", "COMMAND"),
    ("CreatedAt", "CREATED AT"),
    ("RunningFor", "CREATED"),
    ("Ports", "PORTS"),
    ("State", "STATE"),
    ("Status", "STATUS"),
    ("Size", "SIZE"),
    ("Labels", "LABELS"),
    ("Engine", "ENGINE"),
];

pub fn ps(compose: &Compose, flags: &Flags) -> Result {
    let mut states: Vec<&str> = flags.list("status").iter().map(String::as_str).collect();
    match flags.text("filter").split_once('=') {
        _ if flags.text("filter").is_empty() => {}
        None => return Err("arguments to --filter should be in form KEY=VAL".into()),
        Some(("status", state)) => states.push(state),
        Some(("source", _)) => return Err("not implemented".into()),
        Some((name, _)) => return Err(format!("unknown filter {name}").into()),
    }
    let request = projects::Ps {
        project: compose.project()?,
        services: flags.args.clone(),
        all: flags.on("all") || !states.is_empty(),
        orphans: flags.changed("orphans").then(|| flags.on("orphans")),
    };
    let answer = compose.ask("ps", &request)?;
    let has_state =
        |container: &&Json| states.is_empty() || states.contains(&container.text("state"));
    let mut containers: Vec<&Json> = items(&answer).iter().filter(has_state).collect();
    containers.sort_by(|a, b| a.text("name").cmp(b.text("name")));
    if flags.on("quiet") {
        containers.iter().for_each(|container| line(container.text("id")));
        return Ok(());
    }
    if flags.on("services") {
        line(unique(containers.iter().map(|container| container.text("service"))).join("\n"));
        return Ok(());
    }
    let given = flags.text("format");
    let format = if given.is_empty() { compose.cli.config.text("psFormat") } else { given };
    let truncate = !flags.on("no-trunc");
    let rows = containers.iter().map(|container| row(container, truncate)).collect();
    format::print(list_format(format), TITLES, rows)
}

fn unique<'a>(names: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut unique = Vec::new();
    for name in names {
        if !unique.contains(&name) {
            unique.push(name);
        }
    }
    unique
}

fn list_format(format: &str) -> &str {
    match format {
        "" | "table" => {
            "table {{.Name}}\t{{.Image}}\t{{.Command}}\t{{.Service}}\t{{.RunningFor}}\t{{.Status}}\t{{.Ports}}"
        }
        "raw" => {
            "container_id: {{.ID}}\nimage: {{.Image}}\ncommand: {{.Command}}\ncreated_at: {{.CreatedAt}}\nstate: {{- pad .State 1 0}}\nstatus: {{- pad .Status 1 0}}\nnames: {{.Names}}\nlabels: {{- pad .Labels 1 0}}\nports: {{- pad .Ports 1 0}}\n"
        }
        format => format,
    }
}

fn row(container: &Json, truncate: bool) -> Object {
    let (id, name) = (container.text("id"), container.text("name"));
    let command = container.text("command");
    let command = if truncate { ellipsis(command, 20) } else { command.into() };
    let created = container.int("created") / 1000;
    let labels = container.texts("labels");
    let label = |name: &str| labels.iter().find(|(own, _)| own == name).map(|(_, value)| value);
    let mounts = container.list("mounts").iter().filter_map(Json::as_str);
    let volumes = mounts.clone().filter(|mount| !mount.starts_with('/')).count();
    let mounts: Vec<String> =
        mounts.map(|mount| if truncate { ellipsis(mount, 15) } else { mount.into() }).collect();
    let networks: Vec<&str> = container.list("networks").iter().filter_map(Json::as_str).collect();
    let published: Vec<Json> = container
        .list("ports")
        .iter()
        .map(|port| {
            json!({
                "IP": port.text("address"),
                "PrivatePort": port.int("target"),
                "PublicPort": port.int("published"),
                "Type": port.text("protocol"),
            })
        })
        .collect();
    let publishers: Vec<Value> = container.list("ports").iter().map(publisher).collect();
    let mut row = Object::row(
        "*formatter.ContainerContext",
        vec![
            ("ID", if truncate { short_id(id) } else { id }.into()),
            ("Name", name.into()),
            ("Names", name.into()),
            ("Project", label(PROJECT).cloned().unwrap_or_default().into()),
            ("Service", container.text("service").into()),
            ("Image", container.text("image").into()),
            ("Command", quote(&command).into()),
            ("CreatedAt", Time::from_seconds(created).local().display().into()),
            ("RunningFor", format!("{} ago", age(created)).into()),
            ("ExitCode", container.int("exitCode").into()),
            ("State", container.text("state").into()),
            ("Status", container.text("status").into()),
            ("Health", container.text("health").into()),
            ("Publishers", publishers.into()),
            ("Ports", ports(&published).into()),
            ("Labels", shown_labels(&labels).into()),
            ("Mounts", mounts.join(",").into()),
            ("LocalVolumes", volumes.to_string().into()),
            ("Networks", networks.join(",").into()),
            ("Size", "0B".into()),
            ("Engine", "".into()),
        ],
    );
    row.labels = Some(labels);
    row
}

fn publisher(port: &Json) -> Value {
    let fields = vec![
        ("URL", port.text("address").into()),
        ("TargetPort", port.int("target").into()),
        ("PublishedPort", port.int("published").into()),
        ("Protocol", port.text("protocol").into()),
    ];
    let shown = Some(open_port(port));
    Value::object(Object { shown, ..Object::new("api.PortPublisher", fields) })
}

/// `80/tcp -> 0.0.0.0:8080`
fn open_port(port: &Json) -> String {
    let address = host_and_port(port.text("address"), port.int("published"));
    format!("{}/{} -> {address}", port.int("target"), port.text("protocol"))
}

/// A table like those of `ls` and `images`.
pub fn print_table(rows: &[Vec<String>]) {
    let lines: Vec<String> = rows.iter().map(|cells| cells.join("\t") + "\n").collect();
    show(&table::align(&lines.concat(), 20, 3));
}

pub fn titles(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| (*name).into()).collect()
}

pub enum Shape {
    Table,
    /// One list with everything.
    Json,
    /// One object after the other.
    Lines,
}

pub fn shape_of(format: &str) -> Result<Shape> {
    Ok(match format.to_lowercase().as_str() {
        "" | "table" | "pretty" => Shape::Table,
        "json" => Shape::Json,
        "{{json.}}" => Shape::Lines,
        _ => {
            let format = quote(format);
            return Err(format!("format value {format} could not be parsed: parsing failed").into());
        }
    })
}

/// Prints everything as JSON.
pub fn print_json(shape: &Shape, all: &[Json]) {
    match shape {
        Shape::Lines => all.iter().for_each(line),
        _ => line(Json::from(all)),
    }
}

pub fn images(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Images { project: compose.project()?, services: flags.args.clone() };
    let answer = compose.ask("images", &request)?;
    let mut images: Vec<&Json> = items(&answer).iter().collect();
    images.sort_by(|a, b| a.text("container").cmp(b.text("container")));
    if flags.on("quiet") {
        let ids = images.iter().map(|image| {
            let id = image.text("id");
            id.split_once(':').map_or(id, |(_, id)| id)
        });
        unique(ids).iter().for_each(line);
        return Ok(());
    }
    let time = |image: &Json, name: &str| {
        let time = image.get(name).and_then(Json::as_i64)?;
        Some(Time::from_nanoseconds(time * 1_000_000))
    };
    let shape = shape_of(flags.text("format"))?;
    if !matches!(shape, Shape::Table) {
        let mut all = Vec::new();
        for image in &images {
            let mut shown = json!({
                "ID": image.text("id"),
                "ContainerName": image.text("container"),
                "Repository": image.text("repository"),
                "Tag": image.text("tag"),
                "Platform": image.text("platform"),
                "Size": image.int("size"),
            });
            for (name, value) in [("Created", "created"), ("LastTagTime", "lastTagTime")] {
                if let Some(time) = time(image, value) {
                    shown[name] = time.utc().rfc3339_nano(None).into();
                }
            }
            all.push(shown);
        }
        // Docker Compose has both of these oddities only here.
        if matches!(shape, Shape::Json) {
            if all.is_empty() {
                line("null")
            } else {
                print_json(&shape, &all)
            }
            line("");
        } else {
            print_json(&shape, &all);
        }
        return Ok(());
    }
    let mut rows = vec![titles(&[
        "CONTAINER",
        "REPOSITORY",
        "TAG",
        "PLATFORM",
        "IMAGE ID",
        "SIZE",
        "CREATED",
    ])];
    let or_none = |text: &str| if text.is_empty() { "<none>".into() } else { text.to_owned() };
    for image in images {
        let age = |time: Time| format!("{} ago", age(time.seconds));
        rows.push(vec![
            image.text("container").into(),
            or_none(image.text("repository")),
            or_none(image.text("tag")),
            image.text("platform").into(),
            short_id(image.text("id")).into(),
            human_size_with(image.int("size") as f64, 3),
            time(image, "created").map_or("N/A".into(), age),
        ]);
    }
    print_table(&rows);
    Ok(())
}

/// The projects that there are. This needs no files.
pub fn ls(compose: &Compose, flags: &Flags) -> Result {
    let mut names = Vec::new();
    for filter in flags.list("filter") {
        match filter.split_once('=') {
            Some(("name", pattern)) => names.push(pattern),
            Some((other, _)) => return Err(format!("invalid filter '{other}'").into()),
            None => {}
        }
    }
    let answer = compose.cli.engine()?.own("GET", "projects", &Query::new(), &[], None)?;
    let answer = json(answer)?;
    let mut all = Vec::new();
    for project in items(&answer) {
        let name = project.text("name");
        let is_shown = |container: &&Json| {
            flags.on("all")
                || matches!(container.text("state"), "running" | "paused" | "restarting")
        };
        let containers: Vec<&Json> = project.list("containers").iter().filter(is_shown).collect();
        let is_wanted = names.is_empty() || names.iter().any(|wanted| matches(wanted, name));
        if !containers.is_empty() && is_wanted {
            all.push((name, status(&containers), config_files(&containers)));
        }
    }
    if flags.on("quiet") {
        all.iter().for_each(|(name, ..)| line(name));
        return Ok(());
    }
    let shape = shape_of(flags.text("format"))?;
    if matches!(shape, Shape::Table) {
        let mut rows = vec![titles(&["NAME", "STATUS", "CONFIG FILES"])];
        rows.extend(all.into_iter().map(|(name, status, files)| vec![name.into(), status, files]));
        print_table(&rows);
        return Ok(());
    }
    let shown = all.into_iter().map(
        |(name, status, files)| json!({ "Name": name, "Status": status, "ConfigFiles": files }),
    );
    print_json(&shape, &shown.collect::<Vec<_>>());
    Ok(())
}

/// `exited(1), running(2)`
fn status(containers: &[&Json]) -> String {
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for container in containers {
        *counts.entry(container.text("state")).or_default() += 1;
    }
    let counts: Vec<String> =
        counts.iter().map(|(state, count)| format!("{state}({count})")).collect();
    counts.join(", ")
}

fn config_files(containers: &[&Json]) -> String {
    let lists = containers.iter().map(|container| container.at("labels").text(FILES));
    let files = unique(lists.clone().flat_map(|list| list.split(',')));
    if lists.into_iter().any(str::is_empty) { "N/A".into() } else { files.join(",") }
}

/// Whether a text has a part that fits the pattern. Of Go's patterns, this knows what people use to
/// filter names: `^`, `$`, `.`, `*`, `+`, `?` and `|`.
fn matches(pattern: &str, text: &str) -> bool {
    let text: Vec<char> = text.chars().collect();
    pattern.split('|').any(|pattern| {
        let pattern: Vec<char> = pattern.chars().collect();
        match pattern.strip_prefix(&['^']) {
            Some(pattern) => begins_with(pattern, &text),
            None => (0..=text.len()).any(|start| begins_with(&pattern, &text[start..])),
        }
    })
}

fn begins_with(pattern: &[char], text: &[char]) -> bool {
    let Some((&letter, rest)) = pattern.split_first() else { return true };
    if letter == '$' && rest.is_empty() {
        return text.is_empty();
    }
    let fits = |c: &char| letter == '.' || letter == *c;
    let count = text.iter().take_while(|c| fits(c)).count();
    let (least, most, rest) = match rest.split_first() {
        Some(('*', rest)) => (0, count, rest),
        Some(('+', rest)) => (1, count, rest),
        Some(('?', rest)) => (0, count.min(1), rest),
        _ => (1, count.min(1), rest),
    };
    (least..=most).any(|count| begins_with(rest, &text[count..]))
}

pub fn volumes(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Volumes { project: compose.project()?, services: flags.args.clone() };
    let answer = compose.ask("volumes", &request)?;
    volumes::print(items(&answer).iter(), flags.text("format"), flags.on("quiet"))
}

pub fn top(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Top { project: compose.project()?, services: flags.args.clone() };
    let answer = compose.ask("top", &request)?;
    let mut containers: Vec<&Json> = items(&answer).iter().collect();
    containers.sort_by(|a, b| a.text("name").cmp(b.text("name")));
    let mut columns: Vec<&str> = vec!["SERVICE", "#"];
    let mut rows: Vec<BTreeMap<&str, &str>> = Vec::new();
    for container in containers {
        let titles: Vec<&str> = container.list("titles").iter().filter_map(Json::as_str).collect();
        // `web` has the containers `counter-web-1`, `counter-web-2` and so on.
        let number = container.text("name").rsplit(['-', '_']).next().unwrap_or_default();
        for process in container.list("processes") {
            let mut row = BTreeMap::from([("SERVICE", container.text("service")), ("#", number)]);
            let cells = items(process).iter().filter_map(Json::as_str);
            row.extend(titles.iter().copied().zip(cells));
            rows.push(row);
        }
        if !container.list("processes").is_empty() {
            columns.extend(unique(titles.into_iter().filter(|title| !columns.contains(title))));
        }
    }
    if rows.is_empty() {
        return Ok(());
    }
    // The command can be long, so it is the last one.
    columns.sort_by_key(|title| *title == "CMD");
    let mut text = columns.join("\t") + "\n";
    for row in rows {
        let cells: Vec<&str> =
            columns.iter().map(|title| row.get(title).copied().unwrap_or("-")).collect();
        text += &(cells.join("\t") + "\n");
    }
    show(&table::align(&text, 4, 2));
    Ok(())
}

pub fn port(compose: &Compose, flags: &Flags) -> Result {
    let service = &flags.args[0];
    let protocol = flags.text("protocol").to_lowercase();
    let index = flags.int("index");
    let Some(port) = flags.args.get(1) else {
        let container = super::containers::find(compose, service, index)?;
        let is_wanted =
            |port: &&Json| !flags.changed("protocol") || port.text("protocol") == protocol;
        let mut lines: Vec<String> =
            container.list("ports").iter().filter(is_wanted).map(open_port).collect();
        lines.sort_by(|a, b| natural_order(a, b));
        lines.iter().for_each(line);
        return Ok(());
    };
    let number = port_number(port)?;
    let request = projects::Port {
        project: compose.project()?,
        service: service.clone(),
        port: number,
        protocol: Some(protocol.clone()),
        index: u32::try_from(index).ok().filter(|index| *index > 0),
    };
    let address = compose.ask("port", &request)?;
    line(host_and_port(address.text("address"), address.int("port")));
    Ok(())
}

fn port_number(text: &str) -> Result<u16> {
    let problem = |reason: &str| {
        Failure::new(format!("strconv.ParseUint: parsing {}: {reason}", quote(text)))
    };
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(problem("invalid syntax"));
    }
    text.parse().map_err(|_| problem("value out of range"))
}

pub fn events(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Events {
        project: compose.project()?,
        services: flags.args.clone(),
        since: text(flags, "since"),
        until: text(flags, "until"),
    };
    let mut answer = compose.send("events", &request)?;
    let mut events = Stream::default();
    while let Some(data) = answer.read()? {
        for event in events.add(&data)? {
            show(&event_text(&event, flags.on("json")));
        }
    }
    Ok(())
}

fn event_text(event: &Json, as_json: bool) -> String {
    let time = Time::from_nanoseconds(event.int("time") * 1_000_000).local();
    let (action, container) = (event.text("action"), event.text("container"));
    let attributes = event.texts("attributes");
    if as_json {
        let event = json!({
            "action": action,
            "attributes": event.at("attributes"),
            "id": container,
            "service": event.text("service"),
            "time": time.rfc3339_nano(None),
            "type": "container",
        });
        return format!("{event}\n");
    }
    let time = time.rfc3339_nano(Some(6)).replace('T', " ");
    let time = time.get(.."2006-01-02 15:04:05.000000".len()).unwrap_or(&time);
    let attributes = sorted_pairs(&attributes).join(", ");
    // Docker Compose has this empty line, too.
    format!("{time} container {action} {container} ({attributes})\n\n")
}

pub fn config(compose: &Compose, flags: &Flags) -> Result {
    let parts = [
        "services",
        "volumes",
        "networks",
        "models",
        "profiles",
        "images",
        "variables",
        "environment",
    ];
    let hash = text(flags, "hash");
    let only = parts.into_iter().find(|part| flags.on(part)).filter(|_| hash.is_none());
    let format = flags.text("format");
    if only.is_none() && hash.is_none() && !matches!(format, "" | "yaml" | "json") {
        return Err(format!("unsupported format {}", quote(format)).into());
    }
    let request = projects::Config {
        services: flags.args.clone(),
        format: text(flags, "format"),
        only: only.map(Into::into),
        hash,
        no_interpolate: flags.on("no-interpolate"),
        no_normalize: flags.on("no-normalize"),
        no_consistency: flags.on("no-consistency"),
        no_path_resolution: flags.on("no-path-resolution"),
        no_env_resolution: flags.on("no-env-resolution"),
        resolve_image_digests: flags.on("resolve-image-digests"),
        lock_image_digests: flags.on("lock-image-digests"),
        project: compose.project()?,
    };
    let answer = json(compose.send("config", &request)?)?;
    let mut display = Display::new(compose.look, false);
    for warning in answer.list("warnings").iter().filter_map(Json::as_str) {
        display.message(Level::Warning, warning);
    }
    let text = answer.text("text");
    if flags.on("quiet") {
        return Ok(());
    }
    match flags.text("output") {
        "" => show(text),
        _ if text.is_empty() => {}
        file => std::fs::write(file, text)
            .map_err(|error| Failure::new(format!("open {file}: {}", describe(&error))))?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_names() {
        for (pattern, text) in [
            ("web", "my-web-1"),
            ("^web$", "web"),
            ("w.b", "web"),
            ("^a*b", "aaab"),
            ("a|b", "xb"),
            ("^we?b", "wb"),
            ("o+$", "foo"),
            ("", "x"),
        ] {
            assert!(matches(pattern, text), "{pattern} {text}");
        }
        for (pattern, text) in [("^web$", "web1"), ("w.b", "wb"), ("^b", "ab"), ("o+$", "fa")] {
            assert!(!matches(pattern, text), "{pattern} {text}");
        }
    }

    #[test]
    fn prints_events() {
        let event = json!({
            "time": 1_766_500_000_123_i64, "action": "start", "container": "abc",
            "service": "web", "attributes": { "name": "demo-web-1", "image": "alpine" },
        });
        let text = event_text(&event, false);
        assert!(text.ends_with(" container start abc (image=alpine, name=demo-web-1)\n\n"));
        assert_eq!(text.find(" container"), Some("2006-01-02 15:04:05.000000".len()));
    }
}
