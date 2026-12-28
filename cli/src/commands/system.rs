//! Commands about the engine as a whole.

use super::containers::{self, age, natural_order};
use super::prune::Pruned;
use super::{images, networks, volumes};
use crate::cli::Cli;
use crate::credentials;
use crate::engine::json;
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::schema::typed;
use crate::go::table;
use crate::go::template::{Options, Template};
use crate::go::time::{Local, Time};
use crate::go::units::{binary_size, human_size, human_size_with};
use crate::go::value::{Object, Value};
use crate::http::Query;
use crate::json::{Get, Json, Stream, json};
use crate::names::{DOCKER_VERSION, PRODUCT, VERSION};
use crate::output::{line, note, show};
use crate::prompt;
use crate::reference::{Reference, short_id};
use std::fmt::Display;

/// What this program says about itself. Scripts look for Docker's version here, to know what they
/// can use, so it is the one that this program is compatible with.
fn client(cli: &Cli) -> Json {
    let mut client = json!({
        "Platform": { "Name": format!("{PRODUCT} {VERSION}") },
        "Version": DOCKER_VERSION,
        "DefaultAPIVersion": crate::engine::NEWEST,
        // The names of Go.
        "Os": match std::env::consts::OS {
            _ if cfg!(target_arch = "wasm32") => "wosix",
            "macos" => "darwin",
            other => other,
        },
        "Arch": match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "amd64",
            other => other,
        },
        "Context": crate::cli::DEFAULT_CONTEXT,
    });
    if let Ok(version) = cli.engine().and_then(|engine| engine.version()) {
        client["ApiVersion"] = version.into();
    }
    client
}

/// A time as in `Wed Dec 23 22:43:35 2026`. Other texts stay as they are.
fn readable(time: &str) -> String {
    Local::parse(time).map_or(time.into(), |time| time.ansi_c())
}

pub fn version(cli: &Cli, flags: &Flags) -> Result {
    // Templates have names, and this is the only one that Docker has given one.
    let named = |message: &str| message.replacen("template: :", "template: version:", 1);
    let format = flags.text("format");
    let template = match format {
        "" => None,
        "json" => Some(format::parse("{{json .}}")?),
        format => Some(
            format::parse(format)
                .map_err(|problem| Failure { code: 64, ..problem }.map_message(named))?,
        ),
    };
    let mut all = json!({ "Client": client(cli) });
    let answer = cli.engine().and_then(|engine| engine.read("/version", &Query::new()));
    let result = answer.map(|answer| all["Server"] = server(&answer));
    let mut out = String::new();
    let printed = match template {
        None => {
            out = version_text(&all);
            Ok(())
        }
        Some(template) => template
            .run(&typed(&all, "cli.Version"), Options::default(), &mut out)
            .map_err(|problem| Failure::new(named(&problem))),
    };
    show(&table::align(&(out + "\n"), 20, 1));
    result.and(printed)
}

/// The engine is one of its own components, with everything that is known about it.
fn server(answer: &Json) -> Json {
    let mut server = answer.clone();
    let mut components = answer.list("Components").to_vec();
    if !components.iter().any(|component| component.text("Name") == "Engine") {
        let mut details = json!({});
        for name in ["ApiVersion", "MinAPIVersion", "Os", "Arch"] {
            details[name] = answer.text(name).into();
        }
        components.push(json!({
            "Name": "Engine", "Version": answer.text("Version"), "Details": details,
        }));
    }
    for component in &mut components {
        if component.text("Name") != "Engine" {
            continue;
        }
        let details = component.at("Details").clone();
        for name in ["GitCommit", "GoVersion", "KernelVersion", "BuildTime"] {
            server[name] = details.text(name).into();
        }
        server["Experimental"] = (details.text("Experimental") == "true").into();
        if !details.text("BuildTime").is_empty() {
            component["Details"]["BuildTime"] = readable(details.text("BuildTime")).into();
        }
    }
    server["Components"] = components.into();
    server
}

fn version_text(all: &Json) -> String {
    let client = all.at("Client");
    let (current, newest) = (client.text("ApiVersion"), client.text("DefaultAPIVersion"));
    let older =
        if current == newest { String::new() } else { format!(" (downgraded from {newest})") };
    let mut out = format!(
        "Client: {}\n Version:\t{}\n API version:\t{current}{older}\n OS/Arch:\t{}/{}\n Context:\t{}",
        client.at("Platform").text("Name"),
        client.text("Version"),
        client.text("Os"),
        client.text("Arch"),
        client.text("Context"),
    );
    let server = all.at("Server");
    if server.is_null() {
        return out;
    }
    out += "\n\nServer:";
    if !server.at("Platform").text("Name").is_empty() {
        out += &format!(" {}", server.at("Platform").text("Name"));
    }
    for component in server.list("Components") {
        let name = component.text("Name");
        out += &format!("\n {name}:\n  Version:\t{}", component.text("Version"));
        let details = component.at("Details");
        if name != "Engine" {
            for (name, value) in component.entries("Details") {
                out += &format!("\n  {name}:\t{}", value.as_str().unwrap_or_default());
            }
            continue;
        }
        out += &format!(
            "\n  API version:\t{} (minimum version {})",
            details.text("ApiVersion"),
            details.text("MinAPIVersion")
        );
        for (title, name) in [
            ("Go version", "GoVersion"),
            ("Git commit", "GitCommit"),
            ("Built", "BuildTime"),
            ("OS/Arch", "Os"),
            ("Experimental", "Experimental"),
        ] {
            match details.text(name) {
                "" => {}
                os if name == "Os" => {
                    out += &format!("\n  {title}:\t{os}/{}", details.text("Arch"));
                }
                value => out += &format!("\n  {title}:\t{value}"),
            }
        }
    }
    out
}

pub fn info(cli: &Cli, flags: &Flags) -> Result {
    let format = flags.text("format");
    let mut client = client(cli);
    client["Debug"] = cli.debug.into();
    client["Plugins"] = json!([]);
    let mut all = json!({ "ClientInfo": client });
    if format.is_empty() {
        return info_text(cli, &all);
    }
    let format = if format == "json" { "{{json .}}" } else { format };
    let template = format::parse(format);
    // Templates that only want to know about the client work without an engine.
    let is_about_client = format.contains("{{")
        && template.as_ref().is_ok_and(|template| {
            let client = typed(&all, "cli.InfoOfClient");
            template.run(&client, Options::default(), &mut String::new()).is_ok()
        });
    let mut result = Ok(());
    if !is_about_client || format == "{{json .}}" {
        match cli.engine().and_then(|engine| engine.read("/info", &Query::new())) {
            Ok(Json::Object(mut answer)) => {
                answer.insert("ClientInfo".into(), all["ClientInfo"].take());
                all = answer.into();
            }
            Ok(_) => {}
            Err(problem) if problem.status > 0 => {
                note(&problem);
                all["ServerErrors"] = json!([problem.message]);
            }
            Err(problem) => result = Err(problem),
        }
    }
    let template = template.map_err(|problem| Failure { code: 64, ..problem })?;
    let mut out = String::new();
    let printed = template.run(&typed(&all, "cli.Info"), Options::default(), &mut out);
    line(out);
    let printed = printed.map_err(Failure::new);
    match (result, printed) {
        (Err(first), Err(second)) => Failure::all(vec![first, second]),
        (first, second) => first.and(second),
    }
}

fn info_text(cli: &Cli, all: &Json) -> Result {
    let client = all.at("ClientInfo");
    line(format!(
        "Client: {}\n Version:    {}\n Context:    {}\n Debug Mode: {}\n\nServer:",
        client.at("Platform").text("Name"),
        client.text("Version"),
        client.text("Context"),
        client.flag("Debug"),
    ));
    match cli.engine().and_then(|engine| engine.read("/info", &Query::new())) {
        Ok(info) => {
            show(&server_text(cli, &info));
            for warning in info.list("Warnings") {
                note(warning.as_str().unwrap_or_default());
            }
            Ok(())
        }
        Err(problem) if problem.status > 0 => {
            note(format!("ERROR: {problem}"));
            Err("errors pretty printing info".into())
        }
        Err(problem) => Err(problem),
    }
}

/// Text in which everything has a name, and parts stand below what they belong to.
#[derive(Default)]
struct Outline(String);

impl Outline {
    fn line(&mut self, indent: usize, text: impl Display) {
        self.0 += &format!("{}{text}\n", " ".repeat(indent));
    }

    fn add(&mut self, indent: usize, name: &str, value: impl Display) {
        self.line(indent, format!("{name}: {value}"));
    }

    fn add_if_known(&mut self, name: &str, value: &str) {
        if !value.is_empty() {
            self.add(1, name, value);
        }
    }

    fn add_list(&mut self, title: &str, items: &[&str]) {
        if !items.is_empty() {
            self.line(1, format!("{title}:"));
        }
        for item in items {
            self.line(2, item);
        }
    }

    fn add_pairs(&mut self, indent: usize, pairs: &[Json]) {
        for pair in pairs {
            let text = |index| pair.get(index).and_then(Json::as_str).unwrap_or_default();
            self.add(indent, text(0), text(1));
        }
    }
}

fn texts(list: &[Json]) -> Vec<&str> {
    list.iter().filter_map(Json::as_str).collect()
}

fn server_text(cli: &Cli, info: &Json) -> String {
    let mut out = Outline::default();
    out.add(1, "Containers", info.int("Containers"));
    out.add(2, "Running", info.int("ContainersRunning"));
    out.add(2, "Paused", info.int("ContainersPaused"));
    out.add(2, "Stopped", info.int("ContainersStopped"));
    out.add(1, "Images", info.int("Images"));
    out.add_if_known("Server Version", info.text("ServerVersion"));
    out.add_if_known("Storage Driver", info.text("Driver"));
    out.add_pairs(2, info.list("DriverStatus"));
    out.add_pairs(1, info.list("SystemStatus"));
    out.add_if_known("Logging Driver", info.text("LoggingDriver"));
    out.add_if_known("Cgroup Driver", info.text("CgroupDriver"));
    out.add_if_known("Cgroup Version", info.text("CgroupVersion"));
    out.line(1, "Plugins:");
    for name in ["Volume", "Network", "Authorization", "Log"] {
        let names = texts(info.at("Plugins").list(name));
        if name != "Authorization" || !names.is_empty() {
            out.add(2, name, names.join(" "));
        }
    }
    out.add_list("CDI spec directories", &texts(info.list("CDISpecDirs")));
    if !info.list("DiscoveredDevices").is_empty() {
        out.line(1, "Discovered Devices:");
    }
    for device in info.list("DiscoveredDevices") {
        out.add(2, device.text("Source"), device.text("ID"));
    }
    out.add(1, "Swarm", info.at("Swarm").text("LocalNodeState"));
    let mut runtimes: Vec<&str> = info.entries("Runtimes").iter().map(|(name, _)| *name).collect();
    if !runtimes.is_empty() {
        runtimes.sort();
        out.add(1, "Runtimes", runtimes.join(" "));
        out.add(1, "Default Runtime", info.text("DefaultRuntime"));
    }
    if info.text("OSType") == "linux" {
        programs(&mut out, info);
    }
    out.add_if_known("Kernel Version", info.text("KernelVersion"));
    out.add_if_known("Operating System", info.text("OperatingSystem"));
    out.add_if_known("OSType", info.text("OSType"));
    out.add_if_known("Architecture", info.text("Architecture"));
    out.add(1, "CPUs", info.int("NCPU"));
    out.add(1, "Total Memory", binary_size(info.int("MemTotal") as f64));
    out.add_if_known("Name", info.text("Name"));
    out.add_if_known("ID", info.text("ID"));
    out.add_if_known("Docker Root Dir", info.text("DockerRootDir"));
    out.add(1, "Debug Mode", info.flag("Debug"));
    if info.flag("Debug") || cli.debug {
        out.add(2, "File Descriptors", info.int("NFd"));
        out.add(2, "Goroutines", info.int("NGoroutines"));
        out.add(2, "System Time", info.text("SystemTime"));
        out.add(2, "EventsListeners", info.int("NEventsListener"));
    }
    out.add_if_known("HTTP Proxy", info.text("HttpProxy"));
    out.add_if_known("HTTPS Proxy", info.text("HttpsProxy"));
    out.add_if_known("No Proxy", info.text("NoProxy"));
    out.add_if_known("Username", &credentials::find(&cli.config, credentials::HUB).user);
    out.add_list("Labels", &texts(info.list("Labels")));
    out.add(1, "Experimental", info.flag("ExperimentalBuild"));
    let registries = info.at("RegistryConfig");
    let all = registries.entries("IndexConfigs").into_iter().map(|(_, registry)| registry);
    let mut insecure: Vec<&str> =
        all.filter(|one| !one.flag("Secure")).map(|one| one.text("Name")).collect();
    insecure.extend(texts(registries.list("InsecureRegistryCIDRs")));
    out.add_list("Insecure Registries", &insecure);
    out.add_list("Registry Mirrors", &texts(registries.list("Mirrors")));
    out.add(1, "Live Restore Enabled", info.flag("LiveRestoreEnabled"));
    out.add_if_known("Product License", info.text("ProductLicense"));
    if !info.list("DefaultAddressPools").is_empty() {
        out.line(1, "Default Address Pools:");
    }
    for pool in info.list("DefaultAddressPools") {
        out.line(3, format!("Base: {}, Size: {}", pool.text("Base"), pool.int("Size")));
    }
    if let Some(firewall) = info.get("FirewallBackend").filter(|part| !part.is_null()) {
        out.add(1, "Firewall Backend", firewall.text("Driver"));
        out.add_pairs(2, firewall.list("Info"));
    }
    if let Some(part) = info.get("NRI").filter(|part| !part.is_null()) {
        out.line(1, "NRI:");
        out.add_pairs(2, part.list("Info"));
    }
    out.0 + "\n"
}

/// What the engine uses to run containers. wci has none of these, and does not mention them.
fn programs(out: &mut Outline, info: &Json) {
    if info.get("InitBinary").is_some() {
        out.add(1, "Init Binary", info.text("InitBinary"));
    }
    for (title, name) in [
        ("containerd version", "ContainerdCommit"),
        ("runc version", "RuncCommit"),
        ("init version", "InitCommit"),
    ] {
        if info.get(name).is_some() {
            out.add(1, title, info.at(name).text("ID"));
        }
    }
    let options = texts(info.list("SecurityOptions"));
    if !options.is_empty() {
        out.line(1, "Security Options:");
    }
    for option in options {
        for part in option.split(',') {
            match part.split_once('=') {
                Some(("name", name)) => out.line(2, name),
                Some(("profile", profile)) => out.add(3, "Profile", profile),
                Some(_) => {}
                None => out.line(2, part),
            }
        }
    }
}

pub fn events(cli: &Cli, flags: &Flags) -> Result {
    let template = match flags.text("format") {
        "" => None,
        "json" => Some("{{json .}}"),
        format => Some(format),
    };
    let template = template
        .map(|format| {
            let template = Template::parse(format)?;
            let nothing = typed(&json!({}), "events.Message");
            template.run(&nothing, Options::default(), &mut String::new())?;
            Ok(template)
        })
        .transpose()
        .map_err(|problem: String| {
            Failure::with_code(format!("Error parsing format: {problem}"), 64)
        })?;
    let time = |name: &str| crate::since::timestamp(flags.text(name));
    let query = Query::new()
        .text("since", &time("since")?)
        .text("until", &time("until")?)
        .text("filters", &Filters::from(flags.list("filter")).json());
    let mut answer = cli.engine()?.get("/events", &query)?;
    let mut events = Stream::default();
    while let Some(data) = answer.read()? {
        let mut out = String::new();
        for event in events.add(&data)? {
            match &template {
                Some(template) => {
                    let event = typed(&event, "events.Message");
                    template.run(&event, Options::default(), &mut out)?;
                    out.push('\n');
                }
                None => out += &event_text(&event),
            }
        }
        show(&out);
    }
    Ok(())
}

fn event_text(event: &Json) -> String {
    let time = match (event.int("timeNano"), event.int("time")) {
        (0, 0) => String::new(),
        (0, seconds) => Time::from_seconds(seconds).local().rfc3339_nano(Some(9)) + " ",
        (nanoseconds, _) => Time::from_nanoseconds(nanoseconds).local().rfc3339_nano(Some(9)) + " ",
    };
    let actor = event.at("Actor");
    let attributes = volumes::sorted_pairs(&actor.texts("Attributes")).join(", ");
    let attributes = if attributes.is_empty() { String::new() } else { format!(" ({attributes})") };
    let (kind, action) = (event.text("Type"), event.text("Action"));
    format!("{time}{kind} {action} {}{attributes}\n", actor.text("ID"))
}

/// How much one kind of object takes.
#[derive(Default)]
struct Usage {
    total: i64,
    active: i64,
    size: i64,
    reclaimable: i64,
    items: Vec<Json>,
}

impl Usage {
    fn row(&self, kind: &str) -> Object {
        let mut reclaimable = human_size(self.reclaimable as f64);
        if self.size > 0 && kind != "Build Cache" {
            reclaimable += &format!(" ({}%)", self.reclaimable * 100 / self.size);
        }
        Object::row(
            "*formatter.diskUsageContext",
            vec![
                ("Type", kind.into()),
                ("TotalCount", self.total.to_string().into()),
                ("Active", self.active.to_string().into()),
                ("Size", human_size(self.size as f64).into()),
                ("Reclaimable", reclaimable.into()),
            ],
        )
    }
}

const USAGE: Titles = &[
    ("Type", "TYPE"),
    ("TotalCount", "TOTAL"),
    ("Active", "ACTIVE"),
    ("Size", "SIZE"),
    ("Reclaimable", "RECLAIMABLE"),
];

pub fn df(cli: &Cli, flags: &Flags) -> Result {
    let verbose = flags.on("verbose");
    let engine = cli.engine()?;
    let is_new = engine.has("1.52")?;
    let answer = engine.read("/system/df", &Query::new().flag("verbose", verbose))?;
    let [images, containers, volumes, cache] = if is_new {
        ["ImageUsage", "ContainerUsage", "VolumeUsage", "BuildCacheUsage"].map(|name| {
            let usage = answer.at(name);
            Usage {
                total: usage.int("TotalCount"),
                active: usage.int("ActiveCount"),
                size: usage.int("TotalSize"),
                reclaimable: usage.int("Reclaimable"),
                items: usage.list("Items").to_vec(),
            }
        })
    } else {
        usage_of_old_engine(&answer)
    };
    let format = flags.text("format");
    if verbose {
        return usage_in_detail(format, [images, containers, volumes, cache]);
    }
    let format = match format {
        "" | "table" => {
            "table {{.Type}}\t{{.TotalCount}}\t{{.Active}}\t{{.Size}}\t{{.Reclaimable}}"
        }
        "raw" => {
            "type: {{.Type}}\ntotal: {{.TotalCount}}\nactive: {{.Active}}\nsize: {{.Size}}\nreclaimable: {{.Reclaimable}}\n"
        }
        format => format,
    };
    let rows = vec![
        images.row("Images"),
        containers.row("Containers"),
        volumes.row("Local Volumes"),
        cache.row("Build Cache"),
    ];
    format::print(format, USAGE, rows)
}

/// Engines before version 1.52 only send the objects.
fn usage_of_old_engine(answer: &Json) -> [Usage; 4] {
    let start = |name: &str| {
        let items = answer.list(name).to_vec();
        Usage { total: items.len() as i64, items, ..Usage::default() }
    };
    let mut images = start("Images");
    images.size = answer.int("LayersSize");
    for image in answer.list("Images") {
        let (size, shared) = (image.int("Size"), image.int("SharedSize"));
        match image.int("Containers") {
            0 if size != -1 && shared != -1 => images.reclaimable += size - shared,
            count if count > 0 => images.active += 1,
            _ => {}
        }
    }
    let mut containers = start("Containers");
    for container in answer.list("Containers") {
        let size = container.int("SizeRw");
        containers.size += size;
        match container.text("State") {
            "running" | "paused" | "restarting" => containers.active += 1,
            _ => containers.reclaimable += size,
        }
    }
    let mut volumes = start("Volumes");
    for volume in answer.list("Volumes") {
        let usage = volume.at("UsageData");
        let size = usage.int("Size").max(0);
        volumes.size += size;
        if usage.int("RefCount") > 0 {
            volumes.active += 1;
        } else {
            volumes.reclaimable += size;
        }
    }
    let mut cache = start("BuildCache");
    for part in answer.list("BuildCache") {
        let size = if part.flag("Shared") { 0 } else { part.int("Size") };
        cache.size += size;
        if part.flag("InUse") {
            cache.active += 1;
        } else {
            cache.reclaimable += size;
        }
    }
    [images, containers, volumes, cache]
}

const CACHE: Titles = &[
    ("ID", "CACHE ID"),
    ("Parent", "PARENT"),
    ("CacheType", "CACHE TYPE"),
    ("Size", "SIZE"),
    ("CreatedSince", "CREATED"),
    ("LastUsedSince", "LAST USED"),
    ("UsageCount", "USAGE"),
    ("InUse", "IN USE"),
    ("Shared", "SHARED"),
    ("Description", "DESCRIPTION"),
];

fn usage_in_detail(format: &str, usage: [Usage; 4]) -> Result {
    let truncate = format.is_empty() || format.starts_with("table");
    let [images, containers, volumes, mut cache] = usage;
    cache.items.sort_by(|a, b| {
        let last = |part: &Json| Local::parse(part.text("LastUsedAt")).map(|time| time.rfc3339());
        (last(a), a.text("ID")).cmp(&(last(b), b.text("ID")))
    });
    let mut image_rows = Vec::new();
    for image in &images.items {
        let name = image.list("RepoTags").first().and_then(Json::as_str).unwrap_or_default();
        let (name, tag) = match Reference::parse(name) {
            Ok(name) if !name.tag.is_empty() => (name.familiar_name(), name.tag),
            _ => ("<none>".into(), "<none>".into()),
        };
        image_rows.push(images::row(image, truncate, &name, &tag, ""));
    }
    let container_rows = containers.items.iter().map(|container| {
        let mut container = container.clone();
        container["SizeRootFs"] = 0.into();
        containers::row(&container, truncate)
    });
    let container_rows: Vec<Object> = container_rows.collect();
    let volume_rows: Vec<Object> = volumes.items.iter().map(volumes::row).collect();
    let cache_rows: Vec<Object> =
        cache.items.iter().map(|part| cache_row(part, truncate)).collect();
    if !matches!(format, "" | "table") {
        let list = |rows: Vec<Object>| -> Value {
            rows.into_iter().map(Value::object).collect::<Vec<_>>().into()
        };
        let all = Value::object(Object::new(
            "*formatter.diskUsageContext",
            vec![
                ("Images", list(image_rows)),
                ("Containers", list(container_rows)),
                ("Volumes", list(volume_rows)),
                ("BuildCache", list(cache_rows)),
            ],
        ));
        let mut out = String::new();
        let format = if format == "json" { "{{json .}}" } else { format };
        format::parse(&format.replace("\\t", "\t").replace("\\n", "\n"))?.run(
            &all,
            Options::default(),
            &mut out,
        )?;
        show(&out);
        return Ok(());
    }
    line("Images space usage:\n");
    format::print(
        "table {{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.CreatedSince}}\t{{.Size}}\t{{.SharedSize}}\t{{.UniqueSize}}\t{{.Containers}}",
        images::TITLES,
        image_rows,
    )?;
    line("\nContainers space usage:\n");
    format::print(
        "table {{.ID}}\t{{.Image}}\t{{.Command}}\t{{.LocalVolumes}}\t{{.Size}}\t{{.RunningFor}}\t{{.Status}}\t{{.Names}}",
        containers::TITLES,
        container_rows,
    )?;
    line("\nLocal Volumes space usage:\n");
    format::print("table {{.Name}}\t{{.Links}}\t{{.Size}}", volumes::TITLES, volume_rows)?;
    line(format!("\nBuild cache usage: {}\n", human_size(cache.size as f64)));
    format::print(
        "table {{.ID}}\t{{.CacheType}}\t{{.Size}}\t{{.CreatedSince}}\t{{.LastUsedSince}}\t{{.UsageCount}}\t{{.Shared}}",
        CACHE,
        cache_rows,
    )
}

fn cache_row(part: &Json, truncate: bool) -> Object {
    let short = |id: &str| if truncate { short_id(id).to_owned() } else { id.into() };
    let id = short(part.text("ID")) + if part.flag("InUse") { "*" } else { "" };
    let parents: Vec<&str> = part.list("Parents").iter().filter_map(Json::as_str).collect();
    let since = |name: &str| match Time::parse(part.text(name)) {
        Some(time) => format!("{} ago", age(time.seconds)),
        None => String::new(),
    };
    let time = |name: &str| Local::parse(part.text(name)).map_or(String::new(), |t| t.display());
    Object::row(
        "*formatter.buildCacheContext",
        vec![
            ("ID", id.into()),
            ("Parent", short(&parents.join(", ")).into()),
            ("CacheType", part.text("Type").into()),
            ("Description", part.text("Description").into()),
            ("Size", human_size_with(part.int("Size") as f64, 3).into()),
            ("CreatedAt", time("CreatedAt").into()),
            ("CreatedSince", since("CreatedAt").into()),
            ("LastUsedAt", time("LastUsedAt").into()),
            ("LastUsedSince", since("LastUsedAt").into()),
            ("UsageCount", part.int("UsageCount").to_string().into()),
            ("InUse", part.flag("InUse").to_string().into()),
            ("Shared", part.flag("Shared").to_string().into()),
        ],
    )
}

pub fn prune(cli: &Cli, flags: &Flags) -> Result {
    let (all, with_volumes) = (flags.on("all"), flags.on("volumes"));
    let filters = cli.prune_filters(flags.list("filter"));
    if with_volumes && filters.has_name("until") {
        return Err("ERROR: The \"until\" filter is not supported with \"--volumes\"".into());
    }
    if !flags.on("force") && !prompt::confirm(&prune_question(&filters, all, with_volumes)) {
        return Ok(());
    }
    let mut image_filters = filters.clone();
    image_filters.add("dangling", if all { "false" } else { "true" });
    let mut all_pruned = Pruned::default();
    for (prune, filters, is_wanted) in [
        (containers::prune_now as fn(&Cli, &Filters) -> _, &filters, true),
        (networks::prune_now, &filters, true),
        (volumes::prune_now, &filters, with_volumes),
        (images::prune_now, &image_filters, true),
        (if all { prune_all_cache } else { prune_cache }, &filters, true),
    ] {
        if !is_wanted {
            continue;
        }
        all_pruned.add(prune(cli, filters)?);
    }
    all_pruned.show(true);
    Ok(())
}

fn prune_question(filters: &Filters, all: bool, with_volumes: bool) -> String {
    let mut out = String::from(
        "WARNING! This will remove:\n  - all stopped containers\n  - all networks not used by at least one container\n",
    );
    if with_volumes {
        out += "  - all anonymous volumes not used by at least one container\n";
    }
    out += if all {
        "  - all images without at least one container associated to them\n  - all build cache\n"
    } else {
        "  - all dangling images\n  - unused build cache\n"
    };
    let mut shown: Vec<String> = ["label", "label!", "until"]
        .iter()
        .flat_map(|name| filters.values(name).into_iter().map(move |v| format!("{name}={v}")))
        .collect();
    shown.sort_by(|a, b| natural_order(a, b));
    if !shown.is_empty() {
        out += "\n  Items to be pruned will be filtered with:\n";
        for filter in shown {
            out += &format!("  - {filter}\n");
        }
    }
    out + "\nAre you sure you want to continue?"
}

fn prune_cache(cli: &Cli, filters: &Filters) -> Result<Pruned> {
    prune_cache_with(cli, Query::new().text("filters", &filters.json()))
}

fn prune_all_cache(cli: &Cli, filters: &Filters) -> Result<Pruned> {
    prune_cache_with(cli, Query::new().flag("all", true).text("filters", &filters.json()))
}

pub fn prune_cache_with(cli: &Cli, query: Query) -> Result<Pruned> {
    let report = match cli.engine()?.post("/build/prune", &query, None) {
        Ok(answer) => json(answer)?,
        // An engine that cannot build has no cache.
        Err(problem) if matches!(problem.status, 404 | 501) => return Ok(Pruned::default()),
        Err(problem) => return Err(problem),
    };
    let deleted = report.list("CachesDeleted").iter();
    let ids = deleted.map(|id| id.as_str().unwrap_or_default().into());
    Ok(Pruned::new(&report, "Deleted build cache objects", ids))
}
