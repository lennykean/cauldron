//! Commands for containers that send one request for each, and the lists of containers.

use super::run::show_warnings;
use super::volumes::shown_labels;
use crate::cli::Cli;
use crate::engine::{self, id, json, warnings};
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles, ellipsis};
use crate::go::print::quote;
use crate::go::table;
use crate::go::time::Time;
use crate::go::units::{human_duration, human_size_with};
use crate::go::value::{Field, Object, Value};
use crate::http::Query;
use crate::json::{Get, Json, json};
use crate::output::{line, note, show};
use crate::reference::{Reference, short_id};
use crate::stream::Demultiplexer;
use crate::sys::{ERRORS, is_terminal};
use crate::{create, prompt, sys};
use std::cmp::Ordering;

pub const TITLES: Titles = &[
    ("ID", "CONTAINER ID"),
    ("Names", "NAMES"),
    ("Image", "IMAGE"),
    ("Command", "COMMAND"),
    ("CreatedAt", "CREATED AT"),
    ("RunningFor", "CREATED"),
    ("Ports", "PORTS"),
    ("State", "STATE"),
    ("Status", "STATUS"),
    ("Size", "SIZE"),
    ("Labels", "LABELS"),
    ("Mounts", "MOUNTS"),
    ("LocalVolumes", "LOCAL VOLUMES"),
    ("Networks", "NETWORKS"),
    ("Platform", "PLATFORM"),
    ("HealthStatus", "HEALTH STATUS"),
];

pub fn ps(cli: &Cli, flags: &Flags) -> Result {
    let given = flags.text("format");
    let format = if given.is_empty() { cli.config.text("psFormat") } else { given };
    let quiet = flags.on("quiet");
    if quiet && !given.is_empty() {
        note("WARNING: Ignoring custom format, because both --format and --quiet are set.");
    }
    let mut size = flags.on("size");
    if !format.is_empty() {
        let fields = crate::go::template::Template::parse(format)
            .map_err(|problem| format!("failed to parse template: {problem}"))
            .and_then(|template| {
                format::fields_read(&template, row(&Json::Null, true))
                    .map_err(|problem| format!("failed to execute template: {problem}"))
            })?;
        // The size takes the engine some time, so it is only asked for if somebody wants to see it.
        if !quiet && !flags.changed("size") {
            size = fields.iter().any(|field| field == "Size");
        }
    }
    let last = match flags.int("last") {
        -1 if flags.on("latest") => 1,
        last => last,
    };
    let query = Query::new()
        .flag("all", flags.on("all"))
        .text("limit", &if last > 0 { last.to_string() } else { String::new() })
        .flag("size", size)
        .text("filters", &Filters::from(flags.list("filter")).json());
    let answer = cli.engine()?.get("/containers/json", &query)?;
    let warnings = warnings(&answer);
    let containers = json(answer)?;
    let truncate = !flags.on("no-trunc");
    let rows = containers.as_array().into_iter().flatten().map(|item| row(item, truncate));
    format::print(&list_format(format, quiet, size), TITLES, rows.collect())?;
    // A script only wants what it has asked for.
    if is_terminal(ERRORS) && !quiet {
        warnings.iter().for_each(|warning| note(format!("WARNING: {warning}")));
    }
    Ok(())
}

fn list_format(format: &str, quiet: bool, size: bool) -> String {
    const TABLE: &str = "table {{.ID}}\t{{.Image}}\t{{.Command}}\t{{.RunningFor}}\t{{.Status}}\t{{.Ports}}\t{{.Names}}";
    const RAW: &str = "container_id: {{.ID}}\nimage: {{.Image}}\ncommand: {{.Command}}\ncreated_at: {{.CreatedAt}}\nstate: {{- pad .State 1 0}}\nstatus: {{- pad .Status 1 0}}\nnames: {{.Names}}\nlabels: {{- pad .Labels 1 0}}\nports: {{- pad .Ports 1 0}}\n";
    match format {
        "raw" if quiet => "container_id: {{.ID}}".into(),
        "raw" if size => format!("{RAW}size: {{{{.Size}}}}\\n"),
        "raw" => RAW.into(),
        _ if quiet => "{{.ID}}".into(),
        "" | "table" if size => format!("{TABLE}\t{{{{.Size}}}}"),
        "" | "table" => TABLE.into(),
        format => format.into(),
    }
}

/// A container in a list.
pub fn row(container: &Json, truncate: bool) -> Object {
    let id = container.text("Id");
    let created = container.int("Created");
    let labels = container.texts("Labels");
    let command = container.text("Command");
    let command = if truncate { ellipsis(command, 20) } else { command.into() };
    let mounts = container.list("Mounts");
    let networks = container.at("NetworkSettings").entries("Networks");
    let size = human_size_with(container.int("SizeRw") as f64, 3);
    let size = match container.int("SizeRootFs") {
        0 => size,
        all => format!("{size} (virtual {})", human_size_with(all as f64, 3)),
    };
    let mut row = Object::row(
        "*formatter.ContainerContext",
        vec![
            ("ID", if truncate { short_id(id) } else { id }.into()),
            ("Names", names(container, truncate).into()),
            ("Image", image(container, truncate).into()),
            ("Command", quote(&command).into()),
            ("CreatedAt", Time::from_seconds(created).local().display().into()),
            ("RunningFor", format!("{} ago", age(created)).into()),
            ("Ports", ports(container.list("Ports")).into()),
            ("State", container.text("State").into()),
            ("Status", container.text("Status").into()),
            ("Size", size.into()),
            ("Labels", shown_labels(&labels).into()),
            ("Mounts", mount_names(mounts, truncate).into()),
            (
                "LocalVolumes",
                mounts.iter().filter(|m| m.text("Driver") == "local").count().to_string().into(),
            ),
            (
                "Networks",
                networks.iter().map(|(name, _)| *name).collect::<Vec<_>>().join(",").into(),
            ),
            ("Platform", platform(container.at("ImageManifestDescriptor").at("platform"))),
            ("HealthStatus", health(container).into()),
        ],
    );
    row.labels = Some(labels);
    row
}

/// How long something exists, as in `3 hours`.
pub fn age(created: i64) -> String {
    human_duration(Time::from_seconds(created).seconds_until(Time::now()))
}

/// All names without the slash. Those with a slash inside are what containers call it that have a
/// link to it.
fn all_names(container: &Json) -> impl Iterator<Item = &str> {
    let names = container.list("Names").iter().filter_map(Json::as_str);
    names.map(|name| name.strip_prefix('/').unwrap_or(name))
}

/// The one that it was created with.
pub fn own_name(container: &Json) -> &str {
    all_names(container).find(|name| !name.contains('/')).unwrap_or_default()
}

fn names(container: &Json, truncate: bool) -> String {
    match truncate {
        true => own_name(container).into(),
        false => all_names(container).collect::<Vec<_>>().join(","),
    }
}

fn image(container: &Json, truncate: bool) -> String {
    let image = container.text("Image");
    if image.is_empty() {
        return "<no image>".into();
    }
    if !truncate {
        return image.into();
    }
    let id = short_id(container.text("ImageID"));
    if id == short_id(image) {
        return id.into();
    }
    match Reference::parse(image) {
        Ok(mut name) => {
            name.digest.clear();
            name.familiar()
        }
        Err(_) => image.into(),
    }
}

fn mount_names(mounts: &[Json], truncate: bool) -> String {
    let name = |mount: &Json| {
        let name = match mount.text("Name") {
            "" => mount.text("Source"),
            name => name,
        };
        if truncate { ellipsis(name, 15) } else { name.into() }
    };
    mounts.iter().map(name).collect::<Vec<_>>().join(",")
}

/// `linux/arm64`, or nothing if the engine does not say it.
pub fn platform(platform: &Json) -> Value {
    if !platform.is_object() {
        return Value::Nil;
    }
    let field = |name: &str, json: &str, omit_empty: bool| Field {
        json: Some(json.into()),
        omit_empty,
        ..Field::new(name, platform.text(json).into())
    };
    let mut parts = vec![platform.text("os"), platform.text("architecture")];
    if !platform.text("variant").is_empty() {
        parts.push(platform.text("variant"));
    }
    Value::object(Object {
        type_name: "*formatter.Platform",
        fields: vec![
            field("Architecture", "architecture", false),
            field("OS", "os", false),
            field("OSVersion", "os.version", true),
            field("Variant", "variant", true),
        ],
        shown: Some(parts.join("/")),
        ..Object::default()
    })
}

fn health(container: &Json) -> &str {
    let status = container.at("Health").text("Status");
    if !status.is_empty() {
        return status;
    }
    let status = container.text("Status").split_once('(');
    let health = status.and_then(|(_, rest)| rest.strip_suffix(')')).unwrap_or_default();
    let health = health.strip_prefix("health: ").unwrap_or(health);
    if matches!(health, "healthy" | "unhealthy" | "starting") { health } else { "" }
}

/// `0.0.0.0:80->80/tcp, 8000-8010/tcp`
pub fn ports(ports: &[Json]) -> String {
    let mut ports: Vec<&Json> = ports.iter().collect();
    ports.sort_by(|a, b| {
        a.int("PrivatePort")
            .cmp(&b.int("PrivatePort"))
            .then_with(|| a.text("IP").cmp(b.text("IP")))
            .then_with(|| a.int("PublicPort").cmp(&b.int("PublicPort")))
            .then_with(|| a.text("Type").cmp(b.text("Type")))
    });
    let mut groups: Vec<(&str, &str, i64, i64)> = Vec::new();
    let mut finished = Vec::new();
    let mut mapped = Vec::new();
    for port in ports {
        let (ip, kind) = (port.text("IP"), port.text("Type"));
        let (private, public) = (port.int("PrivatePort"), port.int("PublicPort"));
        if !ip.is_empty() && public != private {
            mapped.push(format!("{}->{private}/{kind}", engine::host_and_port(ip, public)));
            continue;
        }
        match groups.iter_mut().find(|group| (group.0, group.1) == (ip, kind)) {
            None => groups.push((ip, kind, private, private)),
            Some(group) if private == group.3 + 1 => group.3 = private,
            Some(group) => {
                finished.push(port_group(group));
                (group.2, group.3) = (private, private);
            }
        }
    }
    finished.extend(groups.iter().map(port_group));
    finished.extend(mapped);
    finished.join(", ")
}

fn port_group((ip, kind, first, last): &(&str, &str, i64, i64)) -> String {
    let range = if first == last { first.to_string() } else { format!("{first}-{last}") };
    match *ip {
        "" => format!("{range}/{kind}"),
        ip => format!("{}->{range}/{kind}", engine::host_and_port(ip, &range)),
    }
}

/// Sends a request for each container at once, and prints the names of those where it worked.
fn for_each(cli: &Cli, flags: &Flags, action: &str, query: Query) -> Result {
    let paths = flags.args.iter().map(|name| {
        Ok(format!("/containers/{}/{action}{}", id("container", name)?, query.suffix()))
    });
    let results = cli.engine()?.all_at_once("POST", paths);
    let mut problems = Vec::new();
    for (name, result) in flags.args.iter().zip(results) {
        match result {
            Ok(_) => line(name),
            Err(problem) => problems.push(problem),
        }
    }
    Failure::all(problems)
}

/// The signal and the time that a program gets to end itself.
fn patience(flags: &Flags) -> Query {
    let flag = if flags.changed("timeout") { "timeout" } else { "time" };
    let time = if flags.changed(flag) { flags.int(flag).to_string() } else { String::new() };
    Query::new().text("t", &time).text("signal", flags.text("signal"))
}

pub fn stop(cli: &Cli, flags: &Flags) -> Result {
    for_each(cli, flags, "stop", patience(flags))
}

pub fn kill(cli: &Cli, flags: &Flags) -> Result {
    for_each(cli, flags, "kill", Query::new().text("signal", flags.text("signal")))
}

pub fn pause(cli: &Cli, flags: &Flags) -> Result {
    for_each(cli, flags, "pause", Query::new())
}

pub fn unpause(cli: &Cli, flags: &Flags) -> Result {
    for_each(cli, flags, "unpause", Query::new())
}

/// One after the other, as Docker does it: a service can need another one that restarts, too.
pub fn restart(cli: &Cli, flags: &Flags) -> Result {
    let query = patience(flags);
    let mut problems = Vec::new();
    for name in &flags.args {
        let restarted = id("container", name).and_then(|name| {
            cli.engine()?.post(&format!("/containers/{name}/restart"), &query, None)
        });
        match restarted {
            Ok(answer) => {
                line(name);
                show_warnings(&answer);
            }
            Err(problem) => problems.push(problem),
        }
    }
    Failure::all(problems)
}

pub fn rm(cli: &Cli, flags: &Flags) -> Result {
    let force = flags.on("force");
    let query = Query::new()
        .flag("v", flags.on("volumes"))
        .flag("link", flags.on("link"))
        .flag("force", force);
    let paths = flags.args.iter().map(|name| match name.trim_matches('/') {
        "" => Err(Failure::new("container name cannot be empty")),
        name => Ok(format!("/containers/{}{}", id("container", name)?, query.suffix())),
    });
    let results = cli.engine()?.all_at_once("DELETE", paths);
    let mut problems = Vec::new();
    for (name, result) in flags.args.iter().zip(results) {
        match result {
            Ok(_) => line(name),
            Err(problem) if force && problem.is_not_found() => note(problem),
            Err(problem) => problems.push(problem),
        }
    }
    Failure::all(problems)
}

pub fn wait(cli: &Cli, flags: &Flags) -> Result {
    let mut problems = Vec::new();
    for name in &flags.args {
        let result = id("container", name).and_then(|name| {
            json(cli.engine()?.post(&format!("/containers/{name}/wait"), &Query::new(), None)?)
        });
        match result {
            Ok(result) => line(result.int("StatusCode")),
            Err(problem) => problems.push(problem),
        }
    }
    Failure::all(problems)
}

pub fn rename(cli: &Cli, flags: &Flags) -> Result {
    let query = Query::new().set("name", flags.args[1].trim());
    let new_name = flags.args[1].trim();
    let rename = || -> Result {
        let old = id("container", &flags.args[0])?;
        if new_name.is_empty() {
            return Err("new name cannot be blank".into());
        }
        cli.engine()?.post(&format!("/containers/{old}/rename"), &query, None)?;
        Ok(())
    };
    rename().map_err(|failure| {
        failure.map_message(|message| format!("failed to rename container: {message}"))
    })
}

pub fn top(cli: &Cli, flags: &Flags) -> Result {
    let query = Query::new().text("ps_args", &flags.args[1..].join(" "));
    let name = id("container", &flags.args[0])?;
    let list = cli.engine()?.read(&format!("/containers/{name}/top"), &query)?;
    let row = |cells: &[Json]| {
        let cells: Vec<&str> = cells.iter().map(|cell| cell.as_str().unwrap_or_default()).collect();
        cells.join("\t") + "\n"
    };
    let mut text = row(list.list("Titles"));
    for process in list.list("Processes") {
        text += &row(process.as_array().map_or(&[], Vec::as_slice));
    }
    show(&table::align(&text, 20, 3));
    Ok(())
}

pub fn port(cli: &Cli, flags: &Flags) -> Result {
    let container = inspect(cli, &flags.args[0])?;
    let ports = container.at("NetworkSettings");
    let address =
        |binding: &Json| engine::host_and_port(binding.text("HostIp"), binding.text("HostPort"));
    let mut lines = Vec::new();
    match flags.args.get(1).filter(|port| !port.is_empty()) {
        Some(port) => {
            let (number, protocol) = port.split_once('/').unwrap_or((port, ""));
            let number = create::port_number(number)
                .map_err(|problem| format!("invalid port '{number}': {problem}"))?;
            let protocol = if protocol.is_empty() { "tcp".into() } else { protocol.to_lowercase() };
            let bindings = ports.at("Ports").list(&format!("{number}/{protocol}"));
            if bindings.is_empty() {
                let name = &flags.args[0];
                return Err(format!("no public port '{port}' published for {name}").into());
            }
            lines.extend(bindings.iter().map(address));
        }
        None => {
            for (port, bindings) in ports.entries("Ports") {
                let bindings = bindings.as_array().map_or(&[][..], Vec::as_slice);
                lines.extend(bindings.iter().map(|b| format!("{port} -> {}", address(b))));
            }
        }
    }
    lines.sort_by(|a, b| natural_order(a, b));
    if !lines.is_empty() {
        line(lines.join("\n"));
    }
    Ok(())
}

/// `80/tcp` comes before `443/tcp`.
pub fn natural_order(a: &str, b: &str) -> Ordering {
    let is_digit = |byte: &u8| byte.is_ascii_digit();
    let (mut a, mut b) = (a.as_bytes(), b.as_bytes());
    while let (Some(first), Some(second)) = (a.first(), b.first()) {
        if !(is_digit(first) && is_digit(second)) {
            if first != second {
                return first.cmp(second);
            }
            (a, b) = (&a[1..], &b[1..]);
            continue;
        }
        let number = |text: &[u8]| {
            let length = text.iter().take_while(|byte| is_digit(byte)).count();
            let zeros = text.iter().take_while(|byte| **byte == b'0').count().min(length - 1);
            (zeros, length)
        };
        let ((zeros_a, end_a), (zeros_b, end_b)) = (number(a), number(b));
        let (left, right) = (&a[zeros_a..end_a], &b[zeros_b..end_b]);
        let order = left.len().cmp(&right.len()).then_with(|| left.cmp(right));
        if order != Ordering::Equal {
            return order;
        }
        (a, b) = (&a[end_a..], &b[end_b..]);
    }
    a.len().cmp(&b.len())
}

/// All that the engine knows about one container.
pub fn inspect(cli: &Cli, name: &str) -> Result<Json> {
    let name = id("container", name)?;
    cli.engine()?.read(&format!("/containers/{name}/json"), &Query::new())
}

pub fn logs(cli: &Cli, flags: &Flags) -> Result {
    let container = inspect(cli, &flags.args[0])?;
    let time = |name: &str| {
        crate::since::timestamp(flags.text(name))
            .map_err(|problem| format!("invalid value for {}: {problem}", quote(name)))
    };
    let tail = Some(flags.text("tail")).filter(|tail| *tail != "all").unwrap_or_default();
    let query = Query::new()
        .set("stdout", "1")
        .set("stderr", "1")
        .text("since", &time("since")?)
        .text("until", &time("until")?)
        .flag("timestamps", flags.on("timestamps"))
        .flag("details", flags.on("details"))
        .flag("follow", flags.on("follow"))
        .text("tail", tail);
    let path = format!("/containers/{}/logs", container.text("Id"));
    let mut answer = cli.engine()?.get(&path, &query)?;
    let tty = container.at("Config").flag("Tty");
    let mut split = Demultiplexer::default();
    while let Some(data) = answer.read()? {
        if tty {
            crate::output::write(sys::OUTPUT, &data);
        } else {
            split.show(&data)?;
        }
    }
    Ok(())
}

pub fn diff(cli: &Cli, flags: &Flags) -> Result {
    let name = id("container", &flags.args[0])?;
    let changes = cli.engine()?.read(&format!("/containers/{name}/changes"), &Query::new())?;
    for change in changes.as_array().into_iter().flatten() {
        let kind = match change.int("Kind") {
            0 => "C",
            1 => "A",
            2 => "D",
            _ => "",
        };
        line(format!("{kind} {}", change.text("Path")));
    }
    Ok(())
}

pub fn commit(cli: &Cli, flags: &Flags) -> Result {
    if flags.changed("pause") && flags.changed("no-pause") {
        return Err("conflicting options: --no-pause and --pause cannot be used together".into());
    }
    let no_pause = if flags.changed("pause") { !flags.on("pause") } else { flags.on("no-pause") };
    line(commit_container(cli, flags, &flags.args[0], no_pause)?);
    Ok(())
}

/// Returns the ID of the new image.
pub fn commit_container(cli: &Cli, flags: &Flags, name: &str, no_pause: bool) -> Result<String> {
    let container = id("container", name)?;
    let (mut repository, mut tag) = (String::new(), String::new());
    if let Some(name) = flags.args.get(1).filter(|name| !name.is_empty()) {
        let name = Reference::parse(name)?;
        if !name.digest.is_empty() {
            return Err("refusing to create a tag with a digest reference".into());
        }
        repository = name.name();
        tag = name.or_latest().tag;
    }
    let mut query = Query::new()
        .set("container", container)
        .set("repo", repository)
        .set("tag", tag)
        .set("comment", flags.text("message"))
        .set("author", flags.text("author"));
    for change in flags.list("change") {
        query = query.set("changes", change);
    }
    if no_pause {
        query = query.set("pause", "0");
    }
    let result = json(cli.engine()?.post("/commit", &query, None)?)?;
    Ok(result.text("Id").into())
}

pub fn update(cli: &Cli, flags: &Flags) -> Result {
    if flags.given().next().is_none() {
        return Err("you must provide one or more flags when using this command".into());
    }
    let mut body = json!({
        "CpuShares": flags.int("cpu-shares"),
        "Memory": flags.int("memory"),
        "NanoCpus": flags.int("cpus"),
        "CgroupParent": "",
        "BlkioWeight": flags.int("blkio-weight"),
        "BlkioWeightDevice": null,
        "BlkioDeviceReadBps": null,
        "BlkioDeviceWriteBps": null,
        "BlkioDeviceReadIOps": null,
        "BlkioDeviceWriteIOps": null,
        "CpuPeriod": flags.int("cpu-period"),
        "CpuQuota": flags.int("cpu-quota"),
        "CpuRealtimePeriod": flags.int("cpu-rt-period"),
        "CpuRealtimeRuntime": flags.int("cpu-rt-runtime"),
        "CpusetCpus": flags.text("cpuset-cpus"),
        "CpusetMems": flags.text("cpuset-mems"),
        "Devices": null,
        "DeviceCgroupRules": null,
        "DeviceRequests": null,
        "MemoryReservation": flags.int("memory-reservation"),
        "MemorySwap": flags.int("memory-swap"),
        "MemorySwappiness": null,
        "OomKillDisable": null,
        "PidsLimit": null,
        "Ulimits": null,
        "CpuCount": 0,
        "CpuPercent": 0,
        "IOMaximumIOps": 0,
        "IOMaximumBandwidth": 0,
        "RestartPolicy": create::restart_policy(flags.text("restart"))?,
    });
    if flags.int("pids-limit") != 0 {
        body["PidsLimit"] = flags.int("pids-limit").into();
    }
    let (mut warnings, mut problems) = (Vec::new(), Vec::new());
    for name in &flags.args {
        let result = id("container", name).and_then(|name| {
            json(cli.engine()?.post(
                &format!("/containers/{name}/update"),
                &Query::new(),
                Some(&body),
            )?)
        });
        match result {
            Ok(result) => {
                line(name);
                warnings.extend(
                    result.list("Warnings").iter().filter_map(|w| Some(w.as_str()?.to_owned())),
                );
            }
            Err(problem) => problems.push(problem),
        }
    }
    if !warnings.is_empty() {
        line(warnings.join("\n"));
    }
    Failure::all(problems)
}

pub fn prune(cli: &Cli, flags: &Flags) -> Result {
    const WARNING: &str =
        "WARNING! This will remove all stopped containers.\nAre you sure you want to continue?";
    if !flags.on("force") && !prompt::confirm(WARNING) {
        return Ok(());
    }
    prune_now(cli, &cli.prune_filters(flags.list("filter")))?.show(true);
    Ok(())
}

pub fn prune_now(cli: &Cli, filters: &Filters) -> Result<super::prune::Pruned> {
    let query = Query::new().text("filters", &filters.json());
    let report = json(cli.engine()?.post("/containers/prune", &query, None)?)?;
    let deleted = report.list("ContainersDeleted").iter();
    let names = deleted.map(|it| it.as_str().unwrap_or_default().into());
    Ok(super::prune::Pruned::new(&report, "Deleted Containers", names))
}

pub fn export(cli: &Cli, flags: &Flags) -> Result {
    let mut target =
        crate::files::Target::open(flags.text("output"), "failed to export container: ")?;
    let name = id("container", &flags.args[0])?;
    let answer = cli.engine()?.get(&format!("/containers/{name}/export"), &Query::new())?;
    target.take(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_ports() {
        let port = |ip: &str, private: i64, public: i64, kind: &str| json!({ "IP": ip, "PrivatePort": private, "PublicPort": public, "Type": kind });
        let list = [
            port("0.0.0.0", 80, 8080, "tcp"),
            port("::", 80, 8080, "tcp"),
            port("", 443, 0, "tcp"),
            port("", 444, 0, "tcp"),
            port("0.0.0.0", 9000, 9000, "udp"),
            port("0.0.0.0", 9001, 9001, "udp"),
        ];
        assert_eq!(
            ports(&list),
            "443-444/tcp, 0.0.0.0:9000-9001->9000-9001/udp, 0.0.0.0:8080->80/tcp, [::]:8080->80/tcp"
        );
    }

    #[test]
    fn sorts_naturally() {
        let mut ports = ["443/tcp -> b", "80/tcp -> a", "443/tcp -> a", "8080/tcp"];
        ports.sort_by(|a, b| natural_order(a, b));
        assert_eq!(ports, ["80/tcp -> a", "443/tcp -> a", "443/tcp -> b", "8080/tcp"]);
    }
}
