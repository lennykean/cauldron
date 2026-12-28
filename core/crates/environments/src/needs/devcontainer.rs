//! The file `devcontainer.json`, which VS Code and others use for the same thing as the file `.cauldron`.
//! This writes what it says in the words of that file, so that there is only one way to make a
//! container. <https://containers.dev/implementors/json_reference/> describes it.

use super::run_args;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wci_api::environments::{LeftOut, METADATA, Port, PortAttributes};
use wci_compose::files::{Files, clean, folder_of, join, relative};
use wci_compose::load::cauldron::Command;

/// Where people put it, from the folder of the project.
const PLACES: [&str; 2] = [".devcontainer/devcontainer.json", ".devcontainer.json"];

/// What is in it for other programs, and what Cauldron has already without it: every port of the
/// container is there.
const NO_MATTER: [&str; 11] = [
    "$schema",
    // What a feature is called, in the label of an image.
    "id",
    "name",
    "forwardPorts",
    "appPort",
    "init",
    "waitFor",
    "shutdownAction",
    "updateRemoteUserUID",
    "hostRequirements",
    "devPort",
];

const SOCKET: &str = "/var/run/docker.sock";
/// What a message calls them.
const SETTINGS: &str = "the settings of VS Code";

/// Which start files of the person's shell count for programs that no shell starts.
const PROBES: [&str; 4] = ["none", "loginShell", "interactiveShell", "loginInteractiveShell"];

/// The commands for a new container, in their order.
const SETUP: [&str; 3] = ["onCreateCommand", "updateContentCommand", "postCreateCommand"];
/// The commands for the PC, before there is a container.
const FIRST: &str = "initializeCommand";
/// The commands for each start.
const RUN: [&str; 2] = ["postStartCommand", "postAttachCommand"];

/// What the file says, or the label of an image.
pub struct Written {
    /// From the folder of the project, or the name of the image.
    pub file: String,
    /// The text of a file `.cauldron` that says the same.
    pub text: String,
    /// The containers of its Compose files.
    pub others: Option<Others>,
    /// Scripts of features, for each start of the container.
    pub entrypoints: Vec<String>,
    /// Commands for a shell that has the files of the project, before there is a container.
    pub first: Vec<Command>,
    /// The IDs of extensions of VS Code, as the file has them. See `offered`.
    pub extensions: Vec<String>,
    /// Per-port attributes from `portsAttributes`.
    pub ports: Vec<Port>,
    /// Default attributes for other ports from `otherPortsAttributes`.
    pub other_ports_attributes: Option<PortAttributes>,
    /// One of [`PROBES`].
    pub user_env_probe: Option<String>,
    /// What Cauldron does not do.
    pub left_out: Option<LeftOut>,
}

/// What the file says about the containers next to that to work in.
pub struct Others {
    /// The first Compose file, from the folder of the project.
    pub file: String,
    /// The service whose place the container to work in takes.
    pub service: String,
    /// The services that start with it, if these are not all.
    pub starts: Option<Vec<String>>,
    /// The folder that the file wants to have open.
    pub opened: Option<String>,
    /// The program of the service does not run in any case.
    pub is_quiet: bool,
}

/// Where the project is in the container, and who has written the file.
#[derive(Clone, Copy)]
pub struct Site<'a> {
    /// It is the file of a project. That can say what it could use of the person. An image cannot:
    /// nobody has chosen what its label says.
    pub is_project: bool,
    /// If nobody says a word about it.
    pub usual: &'a str,
    /// The Compose files say this.
    pub mounted: Option<&'a str>,
}

/// Reads the file if the project has one. Without `takes_others`, somebody else says which containers
/// there are.
pub async fn read(
    files: &dyn Files,
    folder: &str,
    site: Site<'_>,
    takes_others: bool,
) -> Option<Result<Written, LeftOut>> {
    for file in PLACES {
        let Ok(data) = files.read(&join(folder, file)).await else { continue };
        let text = String::from_utf8_lossy(&data);
        let read = serde_json::from_str(&without_comments(&text));
        let read = read.map_err(|error| LeftOut {
            from: file.into(),
            parts: vec![format!("everything, because it is not valid JSON: {error}")],
        });
        let translate =
            |fields: Map<String, Value>| translate(file, site, takes_others, vec![fields]);
        return Some(read.map(translate));
    }
    None
}

/// The same for the label of an image. It has a list of such files: one for each feature that the
/// image was made with, and that of the image itself. `folder` is where the project is.
pub fn of_label(image: &str, folder: &str, label: &str) -> Result<Written, LeftOut> {
    let read = serde_json::from_str(label).map(|value| match value {
        Value::Array(all) => all,
        one => vec![one],
    });
    let read = read.map_err(|error| LeftOut {
        from: image.into(),
        parts: vec![format!("its label {METADATA}, because it is not valid JSON: {error}")],
    })?;
    let entries = read.into_iter().filter_map(|entry| match entry {
        Value::Object(mut fields) => {
            // An image knows nothing of the project.
            fields.retain(|name, _| !["workspaceFolder", "workspaceMount"].contains(&&**name));
            Some(fields)
        }
        _ => None,
    });
    let site = Site { is_project: false, usual: folder, mounted: None };
    let mut written = translate(image, site, false, entries.collect());
    // Nearly every image has some, mostly texts for assistants, and nobody who works here has asked
    // for them.
    if let Some(left_out) = &mut written.left_out {
        left_out.parts.retain(|part| part != SETTINGS);
    }
    written.left_out = written.left_out.filter(|left_out| !left_out.parts.is_empty());
    Ok(written)
}

/// Who works in a container of an image with this label.
pub fn user_of(label: &str) -> Option<String> {
    let written = of_label("", "/", label).ok()?;
    let text: Value = serde_json::from_str(&written.text).ok()?;
    text["dev"]["user"].as_str().map(String::from)
}

/// `all` are the parts that say it together. The later ones count more.
fn translate(
    file: &str,
    site: Site,
    takes_others: bool,
    mut all: Vec<Map<String, Value>>,
) -> Written {
    let own = folder_of(file);
    let usual = site.usual;
    let mut dev = Map::new();
    let mut include = json!([]);
    let mut unknown = Vec::new();
    let mount = taken(&mut all, "workspaceMount").pop();
    let mounted =
        site.mounted.map(|target| json!({ "source": "${localWorkspaceFolder}", "target": target }));
    let wanted = taken(&mut all, "workspaceFolder").pop();
    let has_folder = wanted.is_some();
    let folders = Folders::of(usual, wanted, mounted.or(mount).as_ref());
    if folders.project != usual {
        dev.insert("working_dir".into(), folders.project.clone().into());
    }
    if folders.opened != folders.project {
        unknown.push(format!("workspaceFolder {}", folders.opened));
    }
    // They count more than the fields, as a command line does.
    let args = lists(&mut all, "runArgs").into_iter();
    let args: Vec<_> = args.filter_map(|arg| arg.as_str().map(String::from)).collect();
    let options = run_args::read(&args);
    all.push(options.fields);
    all.push(options.words);
    unknown.extend(options.left_out);
    for (name, value) in all.iter_mut().flatten() {
        // Its volumes have other names here.
        if name != "mounts" {
            folders.put_into(value);
        }
    }
    for (word, value) in all.pop().into_iter().flatten() {
        let value = match (&*word, value) {
            ("env_file", Value::Array(files)) => files_of(&folders, files, &mut unknown),
            (_, value) => value,
        };
        if let Some(value) = words(value, &mut unknown) {
            dev.insert(word, value);
        }
    }
    for fields in &mut all {
        dev.extend(base(file, fields, &folders, &mut unknown));
    }
    let mut wishes = Wishes::default();
    let mut environment = Map::new();
    for name in ["containerEnv", "remoteEnv"] {
        let variables = taken(&mut all, name).into_iter().filter_map(|value| match value {
            Value::Object(variables) => Some(variables),
            _ => None,
        });
        for (variable, value) in variables.flatten() {
            let value = with_own(value, |value| match site.is_project {
                true => wishes.variable(value, &mut unknown),
                false => plain(value, &mut unknown),
            });
            match value {
                Some(value) => _ = environment.insert(variable, value),
                None => _ = environment.remove(&variable),
            }
        }
    }
    if !environment.is_empty() {
        dev.insert("environment".into(), environment.into());
    }
    let users = [taken(&mut all, "containerUser"), taken(&mut all, "remoteUser")];
    if let Some(user) = users.into_iter().flatten().next_back() {
        dev.insert("user".into(), user);
    }
    // Without a command, nothing runs. Whoever writes this file has decided about it.
    let setup = SETUP.iter().flat_map(|name| taken(&mut all, name)).flat_map(commands);
    dev.insert("setup".into(), setup.map(|(_, line)| Value::from(line)).collect());
    // An image has no say in what happens before there is a container of it.
    let first = if site.is_project { taken(&mut all, FIRST) } else { Vec::new() };
    let first = first.into_iter().flat_map(commands);
    let first =
        first.map(|(_, line)| Command { name: None, line: without_pc(&line, &folders.name) });
    let first = first.collect();
    let run = RUN.iter().flat_map(|name| taken(&mut all, name)).flat_map(commands);
    let run: Vec<_> = run.collect();
    let names: BTreeSet<_> = run.iter().filter_map(|(name, _)| name.as_ref()).collect();
    if names.len() == run.len() {
        let named = run.into_iter().filter_map(|(name, line)| Some((name?, line.into())));
        dev.insert("run".into(), Value::Object(named.collect()));
    } else {
        dev.insert("run".into(), run.into_iter().map(|(_, line)| Value::from(line)).collect());
    }
    let mut volumes = Map::new();
    let mut mounts = Vec::new();
    for mount in lists(&mut all, "mounts") {
        match volume(&mount, &folders) {
            // The project is there anyway.
            Some((_, target)) if target == folders.project => {}
            // Behind the socket is only what the project may use anyway.
            Some((source, target)) if source == SOCKET || source.starts_with('.') => {
                mounts.push(json!({ "type": "bind", "source": source, "target": target }));
            }
            Some((name, target)) if name.is_empty() => {
                mounts.push(json!({ "type": "volume", "target": target }));
            }
            Some((name, target)) => {
                volumes.insert(name.clone(), json!({}));
                mounts.push(json!({ "type": "volume", "source": name, "target": target }));
            }
            None if site.is_project && wishes.file(&mount, &folders) => {}
            None => unknown.push("mounts of the PC".into()),
        }
    }
    if !mounts.is_empty() {
        dev.insert("volumes".into(), mounts.into());
    }
    for (name, word) in [("capAdd", "cap_add"), ("securityOpt", "security_opt")] {
        let mut rights = Vec::new();
        for right in lists(&mut all, name) {
            if !rights.contains(&right) {
                rights.push(right);
            }
        }
        if !rights.is_empty() {
            dev.insert(word.into(), rights.into());
        }
    }
    let mut features = Map::new();
    for some in taken(&mut all, "features") {
        let some = some.as_object().cloned().unwrap_or_default().into_iter();
        // A folder starts from this file.
        features.extend(some.map(|(name, options)| (from_project(&own, name), options)));
    }
    if !features.is_empty() {
        dev.insert("features".into(), features.into());
    }
    let order = lists(&mut all, "overrideFeatureInstallOrder").into_iter();
    let order = order.filter_map(|name| Some(from_project(&own, name.as_str()?.into())));
    let order: Vec<_> = order.collect();
    if !order.is_empty() {
        dev.insert("feature_order".into(), order.into());
    }
    let entrypoints = taken(&mut all, "entrypoint").into_iter();
    let entrypoints = entrypoints.filter_map(|line| line.as_str().map(String::from)).collect();
    let extensions = of_editor(&mut all, &mut unknown);
    let (ports, other_ports_attributes) = port_attributes(&mut all);
    let probe = taken(&mut all, "userEnvProbe").pop();
    let user_env_probe = probe.as_ref().and_then(Value::as_str).filter(|it| PROBES.contains(it));
    let user_env_probe = user_env_probe.map(String::from);
    if probe.is_some_and(|it| !it.is_null()) && user_env_probe.is_none() {
        unknown.push("userEnvProbe".into());
    }
    // The program of the image does not run, because somebody works here.
    let overrides = taken(&mut all, "overrideCommand").pop();
    let mut others = takes_others.then(|| others(&own, &folders, &mut all)).flatten();
    if let Some((others, files)) = &mut others {
        others.is_quiet = overrides == Some(Value::Bool(true));
        others.opened = has_folder.then(|| folders.opened.clone());
        dev.insert("service".into(), quoted(&others.service).into());
        include = json!([{ "path": files }]);
    } else if overrides == Some(Value::Bool(false)) {
        unknown.push("overrideCommand".into());
    }
    let is_empty = |value: &Value| {
        matches!(value, Value::Null | Value::Bool(false))
            || value.as_array().is_some_and(Vec::is_empty)
            || value.as_object().is_some_and(Map::is_empty)
    };
    let rest = all.into_iter().flatten();
    let rest = rest.filter(|(name, value)| !NO_MATTER.contains(&name.as_str()) && !is_empty(value));
    unknown.extend(rest.map(|(name, _)| name));
    unknown.sort();
    unknown.dedup();
    let left_out = (!unknown.is_empty()).then(|| LeftOut { from: file.into(), parts: unknown });
    let mut text = json!({ "dev": dev, "volumes": volumes });
    if !wishes.is_empty() {
        text["needs"] = json!({ "env": wishes.variables, "files": wishes.files });
    }
    if others.is_some() {
        text["include"] = include;
    }
    let text = text.to_string();
    let others = others.map(|(others, _)| others);
    let file = file.into();
    Written {
        file,
        text,
        others,
        entrypoints,
        first,
        extensions,
        ports,
        other_ports_attributes,
        user_env_probe,
        left_out,
    }
}

/// Reads `portsAttributes` and `otherPortsAttributes` from `devcontainer.json` (and image labels).
/// Numeric ports, `host:port`, and numeric ranges (`A-B`) are extracted as compact entries;
/// command-line regex keys are ignored silently.
fn port_attributes(all: &mut [Map<String, Value>]) -> (Vec<Port>, Option<PortAttributes>) {
    let mut by_port: BTreeMap<(u16, Option<u16>), Port> = BTreeMap::new();
    for value in taken(all, "portsAttributes") {
        let Some(entries) = value.as_object() else { continue };
        for (key, attrs) in entries {
            let Some(attrs) = attrs.as_object() else { continue };
            let label = attrs.get("label").and_then(Value::as_str).map(String::from);
            let protocol = attrs.get("protocol").and_then(Value::as_str).map(String::from);
            let on_auto_forward =
                attrs.get("onAutoForward").and_then(Value::as_str).map(String::from);
            if label.is_none() && protocol.is_none() && on_auto_forward.is_none() {
                continue;
            }
            let Some((service, port, end_port)) = parse_port_key(key) else { continue };
            let entry = by_port.entry((port, end_port)).or_insert_with(|| Port {
                port,
                end_port,
                service: service.clone(),
                ..Port::default()
            });
            if service.is_some() {
                entry.service = service;
            }
            if label.is_some() {
                entry.label = label;
            }
            if protocol.is_some() {
                entry.protocol = protocol;
            }
            if on_auto_forward.is_some() {
                entry.on_auto_forward = on_auto_forward;
            }
        }
    }
    let mut other = PortAttributes::default();
    for value in taken(all, "otherPortsAttributes") {
        let Some(attrs) = value.as_object() else { continue };
        if let Some(label) = attrs.get("label").and_then(Value::as_str) {
            other.label = Some(label.into());
        }
        if let Some(protocol) = attrs.get("protocol").and_then(Value::as_str) {
            other.protocol = Some(protocol.into());
        }
        if let Some(action) = attrs.get("onAutoForward").and_then(Value::as_str) {
            other.on_auto_forward = Some(action.into());
        }
    }
    let other =
        (other.label.is_some() || other.protocol.is_some() || other.on_auto_forward.is_some())
            .then_some(other);
    (by_port.into_values().collect(), other)
}

/// Parses `"3000"`, `"localhost:3000"`, `"web:3000"`, or any numeric range `"3000-9999"`.
fn parse_port_key(key: &str) -> Option<(Option<String>, u16, Option<u16>)> {
    let trimmed = key.trim();
    let (host, spec) = match trimmed.rsplit_once(':') {
        Some((host, spec)) => (Some(host.trim()), spec.trim()),
        None => (None, trimmed),
    };
    let service = host
        .filter(|host| !host.is_empty() && !matches!(*host, "localhost" | "127.0.0.1" | "::1"))
        .map(String::from);
    if let Ok(port) = spec.parse::<u16>()
        && port > 0
    {
        return Some((service, port, None));
    }
    let (low, high) = spec.split_once('-')?;
    let low = low.trim().parse::<u16>().ok().filter(|&p| p > 0)?;
    let high = high.trim().parse::<u16>().ok()?;
    (low <= high).then_some((service, low, (high > low).then_some(high)))
}

/// The containers of the Compose files, and the paths of these files in the project.
fn others(
    own: &str,
    folders: &Folders,
    all: &mut [Map<String, Value>],
) -> Option<(Others, Vec<String>)> {
    let names = |value: Option<&Value>| -> Option<Vec<String>> {
        match value? {
            Value::Array(all) => {
                Some(all.iter().filter_map(|one| one.as_str().map(String::from)).collect())
            }
            one => Some(vec![one.as_str()?.into()]),
        }
    };
    let fields = all.iter_mut().find(|fields| fields.contains_key("dockerComposeFile"))?;
    let service = fields.get("service")?.as_str()?.to_string();
    let files = names(fields.get("dockerComposeFile")).filter(|files| !files.is_empty())?;
    let starts = names(fields.get("runServices"));
    for name in ["dockerComposeFile", "service", "runServices"] {
        fields.remove(name);
    }
    let from_project = |path: &String| match folders.relative(path) {
        Some(path) => path,
        None => format!(".{}", clean(&format!("/{own}/{path}"))),
    };
    let files: Vec<_> = files.iter().map(from_project).collect();
    let file = files[0].trim_start_matches("./").into();
    let others = Others { file, service, starts, opened: None, is_quiet: false };
    Some((others, files.iter().map(|file| quoted(file)).collect()))
}

/// `./own` of `.devcontainer/devcontainer.json` is `./.devcontainer/own` of the project.
fn from_project(own: &str, feature: String) -> String {
    match feature.starts_with("./") || feature.starts_with("../") {
        true => format!(".{}", clean(&format!("/{own}/{feature}"))),
        false => feature,
    }
}

/// This field, from all that have it.
fn taken(all: &mut [Map<String, Value>], name: &str) -> Vec<Value> {
    all.iter_mut().filter_map(|fields| fields.remove(name)).collect()
}

/// The same for a field that is a list: what is in all of them.
fn lists(all: &mut [Map<String, Value>], name: &str) -> Vec<Value> {
    let lists = taken(all, name).into_iter().filter_map(|value| match value {
        Value::Array(list) => Some(list),
        _ => None,
    });
    lists.flatten().collect()
}

/// The image of the container, or how to build it.
fn base(
    file: &str,
    fields: &mut Map<String, Value>,
    folders: &Folders,
    unknown: &mut Vec<String>,
) -> Option<(String, Value)> {
    let own = folder_of(file);
    let mut build = match fields.remove("build") {
        Some(Value::Object(build)) => build,
        _ => Map::new(),
    };
    // These names are older.
    for (old, new) in [("dockerFile", "dockerfile"), ("context", "context")] {
        if let Some(value) = fields.remove(old) {
            build.entry(new).or_insert(value);
        }
    }
    let image = fields.remove("image");
    if let Some(Value::String(dockerfile)) = build.remove("dockerfile") {
        let context = build.remove("context");
        let context = context.as_ref().and_then(Value::as_str).unwrap_or(".");
        let from_project = |path: &str| match folders.relative(path) {
            Some(path) => clean(&format!("/{path}")),
            None => clean(&format!("/{own}/{path}")),
        };
        let (context, dockerfile) = (from_project(context), from_project(&dockerfile));
        let mut new = Map::new();
        new.insert("dockerfile".into(), relative(&context, &dockerfile).into());
        new.insert("context".into(), format!(".{context}").into());
        for name in ["args", "target"] {
            if let Some(value) = build.remove(name) {
                new.insert(name.into(), plain(value, unknown).unwrap_or_default());
            }
        }
        build.remove("cacheFrom");
        unknown.extend(build.keys().map(|name| format!("build.{name}")));
        Some(("build".into(), Value::Object(new)))
    } else {
        Some(("image".into(), image?))
    }
}

/// The extensions that the file wants to have in VS Code. The fields outside of `customizations` are older.
fn of_editor(all: &mut [Map<String, Value>], unknown: &mut Vec<String>) -> Vec<String> {
    let customized = taken(all, "customizations").into_iter();
    let code = customized.filter_map(|mut custom| match custom.get_mut("vscode")?.take() {
        Value::Object(code) => Some(code),
        _ => None,
    });
    let mut code: Vec<_> = code.collect();
    let mut both = |name: &str| {
        let mut values = taken(all, name);
        values.extend(taken(&mut code, name));
        values
    };
    let named: Vec<String> = both("extensions")
        .into_iter()
        .filter_map(|list| serde_json::from_value::<Vec<String>>(list).ok())
        .flatten()
        .collect();
    let has_settings = both("settings")
        .into_iter()
        .any(|settings| settings.as_object().is_some_and(|it| !it.is_empty()));
    if has_settings {
        unknown.push(SETTINGS.into());
    }
    let (extensions, others) = named.into_iter().partition(|name| is_extension(name));
    let others: Vec<String> = others;
    unknown.extend(others.into_iter().map(|name| format!("the extension {name}")));
    extensions
}

/// Whether somebody can look for it in a store: `golang.go`, `golang.go@1.2.3`, or `-golang.go`. It can
/// also be a file.
fn is_extension(name: &str) -> bool {
    let is_part = |part: &str| {
        part.starts_with(|letter: char| letter.is_ascii_alphanumeric())
            && part.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '-')
    };
    let id = id_of(name.strip_prefix('-').unwrap_or(name));
    id.split_once('.').is_some_and(|(publisher, name)| is_part(publisher) && is_part(name))
}

/// Without a version.
fn id_of(name: &str) -> &str {
    name.split_once('@').map_or(name, |(id, _)| id)
}

/// The extensions that people can have for a project, without a version. With a minus, a later file does
/// not want to have the one that an earlier one has named.
pub fn offered(named: &[String]) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for name in named {
        let id = id_of(name.strip_prefix('-').unwrap_or(name));
        let is_new = !all.iter().any(|other| other.eq_ignore_ascii_case(id));
        if name.starts_with('-') {
            all.retain(|other| !other.eq_ignore_ascii_case(id));
        } else if is_new {
            all.push(id.into());
        }
    }
    all
}

/// What the file takes from the PC of whoever opens it. Here, they are asked for it, when they want to.
#[derive(Default)]
struct Wishes {
    variables: Map<String, Value>,
    files: Map<String, Value>,
}

/// Every PC has these, and they say something about that PC, not about the person.
const OF_THE_PC: [&str; 12] = [
    "DISPLAY",
    "HOME",
    "LOGNAME",
    "PATH",
    "PWD",
    "SHELL",
    "SSH_AUTH_SOCK",
    "TERM",
    "USER",
    "USERNAME",
    "USERPROFILE",
    "WAYLAND_DISPLAY",
];

impl Wishes {
    fn is_empty(&self) -> bool {
        self.variables.is_empty() && self.files.is_empty()
    }

    /// The value of a variable. If it is one of the person, `$NAME` is in its place.
    fn variable(&mut self, value: Value, unknown: &mut Vec<String>) -> Option<Value> {
        let Some(text) = value.as_str() else { return plain(value, unknown) };
        let mut result = String::new();
        let mut rest = text;
        while let Some((before, name, after)) = of_person(rest) {
            let Some(Value::String(before)) = plain(before.into(), unknown) else { return None };
            result += &format!("{before}${{{name}}}");
            self.variables.insert(name.into(), json!({ "optional": true }));
            rest = after;
        }
        let Some(Value::String(rest)) = plain(rest.into(), unknown) else { return None };
        Some((result + &rest).into())
    }

    /// A mount of a file or a folder in the home folder of the person. Returns whether it is one.
    fn file(&mut self, mount: &Value, folders: &Folders) -> bool {
        let target = field(mount, &["target", "destination", "dst"]);
        let target = target.map(|target| folders.in_text(&target));
        let source = field(mount, &["source", "src"]);
        let Some((name, target)) = source.and_then(|it| in_home(&it)).zip(target) else {
            return false;
        };
        if target.contains('$') || self.files.contains_key(&name) {
            return false;
        }
        let need = json!({ "to": target, "write": !is_read_only(mount), "optional": true });
        self.files.insert(name, need);
        true
    }
}

/// The first `${localEnv:NAME}` in a text that somebody could give, with what is before and after it.
fn of_person(text: &str) -> Option<(&str, &str, &str)> {
    variable(text, "${localEnv:", |name| !OF_THE_PC.contains(&name))
}

/// The first variable in a text that begins with `start`. One with a default needs nobody.
fn variable<'a>(
    text: &'a str,
    start: &str,
    is_wanted: impl Fn(&str) -> bool,
) -> Option<(&'a str, &'a str, &'a str)> {
    let mut at = 0;
    while let Some(place) = text[at..].find(start).map(|place| place + at) {
        let (inside, after) = text[place + start.len()..].split_once('}')?;
        let is_name = |letter: char| letter.is_ascii_alphanumeric() || letter == '_';
        if !inside.is_empty() && inside.chars().all(is_name) && is_wanted(inside) {
            return Some((&text[..place], inside, after));
        }
        at = text.len() - after.len();
    }
    None
}

/// The value of a variable, in which `${containerEnv:PATH}` stays as it is: only the image says what
/// that means, see `create.rs`. `read` translates everything else.
fn with_own(value: Value, mut read: impl FnMut(Value) -> Option<Value>) -> Option<Value> {
    const START: &str = "${containerEnv:";
    let Some(text) = value.as_str().filter(|text| text.contains(START)) else {
        return read(value);
    };
    let mut result = String::new();
    let mut rest = text;
    while let Some((before, name, after)) = variable(rest, START, |_| true) {
        result += read(before.into())?.as_str()?;
        // Compose makes one sign out of two.
        result += &format!("$${{containerEnv:{name}}}");
        rest = after;
    }
    result += read(rest.into())?.as_str()?;
    Some(result.into())
}

/// `~/.aws` for `${localEnv:HOME}/.aws`. Not all of the home folder.
fn in_home(source: &str) -> Option<String> {
    let mut rest = source;
    // Windows has one of them, and all others the other one. So some files have both.
    for home in ["${localEnv:HOME}", "${localEnv:USERPROFILE}", "~"] {
        rest = rest.strip_prefix(home).unwrap_or(rest);
    }
    let path = clean(rest.strip_prefix('/').filter(|_| rest.len() < source.len())?);
    let path = path.trim_start_matches('/');
    (!path.is_empty() && !path.starts_with("..") && !path.contains('$'))
        .then(|| format!("~/{path}"))
}

/// `readonly` in a text, or `"readonly": true`.
fn is_read_only(mount: &Value) -> bool {
    const NAMES: [&str; 2] = ["readonly", "ro"];
    let is_yes = |value: &str| matches!(value, "true" | "1");
    match mount.as_str() {
        Some(text) => text.split(',').any(|field| match field.trim().split_once('=') {
            Some((name, value)) => NAMES.contains(&name) && is_yes(value),
            None => NAMES.contains(&field.trim()),
        }),
        None => NAMES.iter().any(|name| {
            mount.get(name).is_some_and(|it| it == true || it.as_str().is_some_and(is_yes))
        }),
    }
}

/// A value for a Compose file. `${localEnv:NAME}` means something of the person, which nobody gets
/// without a question. Then it has its default, or it is not there.
fn plain(value: Value, unknown: &mut Vec<String>) -> Option<Value> {
    match value {
        Value::Object(fields) => {
            let fields = fields.into_iter();
            let fields = fields.filter_map(|(name, value)| Some((name, plain(value, unknown)?)));
            Some(Value::Object(fields.collect()))
        }
        Value::String(text) => {
            let mut result = String::new();
            let mut rest = &*text;
            while let Some((before, after)) = rest.split_once("${") {
                let (inside, after) = after.split_once('}')?;
                let mut parts = inside.splitn(3, ':');
                let default = match parts.next() {
                    Some("localEnv" | "containerEnv") => parts.nth(1),
                    _ => None,
                };
                let Some(default) = default else {
                    unknown.push(format!("${{{inside}}}"));
                    return None;
                };
                result += &format!("{}{}", quoted(before), quoted(default));
                rest = after;
            }
            Some(format!("{result}{}", quoted(rest)).into())
        }
        Value::Null => None,
        other => Some(other.to_string().into()),
    }
}

/// A command for the PC, for a container that takes its place. That one has a home folder, but nothing
/// else that somebody has set there. `id` only has to be another one in each project.
fn without_pc(line: &str, id: &str) -> String {
    let mut result = String::new();
    let mut rest = line;
    while let Some((before, after)) = rest.split_once("${") {
        let Some((inside, after)) = after.split_once('}') else { break };
        result += before;
        match inside.strip_prefix("localEnv:").map(|it| it.split_once(':').unwrap_or((it, ""))) {
            Some(("HOME", _)) => result += "/root",
            Some((_, default)) => result += default,
            None if inside == "devcontainerId" => result += id,
            // A variable of the shell.
            None => result += &format!("${{{inside}}}"),
        }
        rest = after;
    }
    result + rest
}

/// The same for a value that is no text only.
fn words(value: Value, unknown: &mut Vec<String>) -> Option<Value> {
    match value {
        Value::Array(all) => {
            Some(all.into_iter().filter_map(|value| words(value, unknown)).collect())
        }
        Value::String(_) => plain(value, unknown),
        other => Some(other),
    }
}

/// Files with variables. Docker looks for them in the folder of the project. Often, such a file is one
/// that everybody makes for themselves, so it does not have to be there.
fn files_of(folders: &Folders, files: Vec<Value>, unknown: &mut Vec<String>) -> Value {
    let one = |file: Value| {
        let path = file.as_str()?;
        let inside =
            if path.starts_with('/') { folders.relative(path)? } else { format!("./{path}") };
        Some(json!({ "path": inside, "required": false }))
    };
    let of_project = |file: Value| {
        let text = format!("runArgs --env-file {}", file.as_str().unwrap_or_default());
        one(file).or_else(|| {
            unknown.push(text);
            None
        })
    };
    files.into_iter().filter_map(of_project).collect()
}

/// Compose looks for variables after a dollar sign.
fn quoted(text: &str) -> String {
    text.replace('$', "$$")
}

/// A command is a line for a shell, a list of words, or several of them with names.
fn commands(value: Value) -> Vec<(Option<String>, String)> {
    let line = |value: Value| match value {
        Value::String(line) => Some(line),
        Value::Array(words) => {
            let words = words.iter().filter_map(Value::as_str);
            let words = words.map(|word| format!("'{}'", word.replace('\'', r"'\''")));
            Some(words.collect::<Vec<_>>().join(" "))
        }
        _ => None,
    };
    let all: Vec<_> = match value {
        Value::Object(named) => {
            let named = named.into_iter();
            named.filter_map(|(name, value)| Some((Some(name), line(value)?))).collect()
        }
        other => line(other).map(|line| (None, line)).into_iter().collect(),
    };
    all.into_iter().filter(|(_, line)| !line.trim().is_empty()).collect()
}

/// Where the project is in the container. Here, that is also its folder on the PC, because nothing else
/// of the PC is there.
struct Folders {
    project: String,
    /// What the file wants to have open. Usually, it is the same.
    opened: String,
    /// The last part of the folder on the PC.
    name: String,
}

impl Folders {
    /// `mount` can say that the project is above the folder that it wants to have open.
    fn of(usual: &str, wanted: Option<Value>, mount: Option<&Value>) -> Folders {
        let name = last_of(usual).to_string();
        let mut folders = Folders { project: usual.into(), opened: usual.into(), name };
        let possible = |folders: &Folders, path: &str| {
            let path = clean(&folders.in_text(path));
            (path.starts_with('/') && path != "/" && !path.contains('$')).then_some(path)
        };
        if let Some(Value::String(wanted)) = wanted {
            folders.opened = possible(&folders, &wanted).unwrap_or(wanted);
        }
        let is_near =
            below(&folders.opened, usual).is_some() || below(usual, &folders.opened).is_some();
        let mount = mount.filter(|mount| {
            field(mount, &["source", "src"])
                .is_some_and(|source| source == "${localWorkspaceFolder}")
        });
        let target = mount.and_then(|mount| field(mount, &["target", "destination", "dst"]));
        if let Some(target) = target.and_then(|target| possible(&folders, &target)) {
            folders.project = target;
        } else if !is_near && folders.opened.starts_with('/') && folders.opened != "/" {
            folders.project = folders.opened.clone();
        }
        folders
    }

    fn in_text(&self, text: &str) -> String {
        text.replace("${containerWorkspaceFolder}", &self.opened)
            .replace("${localWorkspaceFolder}", &self.project)
            .replace("${containerWorkspaceFolderBasename}", last_of(&self.opened))
            .replace("${localWorkspaceFolderBasename}", &self.name)
    }

    fn put_into(&self, value: &mut Value) {
        match value {
            Value::String(text) => *text = self.in_text(text),
            Value::Array(all) => all.iter_mut().for_each(|value| self.put_into(value)),
            Value::Object(all) => all.values_mut().for_each(|value| self.put_into(value)),
            _ => {}
        }
    }

    /// `./data` for a path in the project.
    fn relative(&self, path: &str) -> Option<String> {
        below(path, &self.project).map(|rest| format!(".{rest}"))
    }
}

pub fn last_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or_default()
}

/// `/src` for `/shop/src` in `/shop`.
pub fn below<'a>(path: &'a str, folder: &str) -> Option<&'a str> {
    path.strip_prefix(folder).filter(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// A field of a mount, which has one of these names: `source=data,target=/data,type=volume`, or the same
/// as an object.
fn field(mount: &Value, names: &[&str]) -> Option<String> {
    if let Some(text) = mount.as_str() {
        let mut fields = text.split(',').filter_map(|field| field.split_once('='));
        return fields
            .find(|(name, _)| names.contains(&name.trim()))
            .map(|(_, value)| value.into());
    }
    names.iter().find_map(|name| mount.get(name)?.as_str().map(String::from))
}

/// The name of a volume. Variables such as `${devcontainerId}` only make it different from others on the
/// same PC. Here, each project has its own volumes already.
fn without_variables(name: &str) -> String {
    let mut result = String::new();
    let mut rest = name;
    while let Some((before, after)) = rest.split_once("${") {
        let Some((inside, after)) = after.split_once('}') else { break };
        result += before;
        result += inside
            .strip_prefix("localEnv:")
            .and_then(|it| Some(it.split_once(':')?.1))
            .unwrap_or("");
        rest = after;
    }
    result + rest
}

/// The source and the target of a mount that can be had: the name of a volume, a path in the project
/// that starts with a dot, or Docker's socket. A volume does not need a name.
fn volume(mount: &Value, folders: &Folders) -> Option<(String, String)> {
    let target = folders.in_text(&field(mount, &["target", "destination", "dst"])?);
    if target.contains('$') {
        return None;
    }
    let Some(source) = field(mount, &["source", "src"]) else {
        return (field(mount, &["type"])? == "volume").then_some((String::new(), target));
    };
    let source = match &*field(mount, &["type"])? {
        "volume" => {
            let name = without_variables(&source);
            let name = name.trim_matches(['-', '_']).to_string();
            (!name.is_empty() && !name.contains(['/', '$', '\\'])).then_some(name)
        }
        "bind" if source == SOCKET => Some(source),
        "bind" => folders.relative(&clean(&folders.in_text(&source))),
        _ => None,
    };
    Some((source?, target))
}

/// The file can have comments and commas at the end, as all settings of VS Code.
pub fn without_comments(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut letters = text.chars().peekable();
    let mut is_text = false;
    while let Some(letter) = letters.next() {
        match letter {
            '\\' if is_text => {
                result.push(letter);
                result.extend(letters.next());
            }
            '"' => {
                is_text = !is_text;
                result.push(letter);
            }
            '/' if !is_text && letters.peek() == Some(&'/') => {
                // The end of the line stays, for the numbers of lines in messages.
                while letters.next_if(|letter| *letter != '\n').is_some() {}
            }
            '/' if !is_text && letters.peek() == Some(&'*') => {
                letters.next();
                let mut last = ' ';
                for letter in letters.by_ref() {
                    if letter == '\n' {
                        result.push(letter);
                    }
                    if last == '*' && letter == '/' {
                        break;
                    }
                    last = letter;
                }
            }
            '}' | ']' if !is_text => {
                let end = result.trim_end().len();
                if result[..end].ends_with(',') {
                    result.replace_range(end - 1..end, "");
                }
                result.push(letter);
            }
            _ => result.push(letter),
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(text: &str) -> (Value, Vec<String>) {
        let fields = serde_json::from_str(&without_comments(text)).unwrap();
        let site = Site { is_project: true, usual: "/workspaces/shop", mounted: None };
        let Written { text, left_out, .. } = translate(PLACES[0], site, false, vec![fields]);
        let parts = left_out.map(|left_out| left_out.parts).unwrap_or_default();
        (serde_json::from_str::<Value>(&text).unwrap(), parts)
    }

    #[test]
    fn a_later_file_can_do_without_an_extension() {
        let named = ["a.One", "b.two@1.2.3", "a.one", "-B.Two", "c.three"].map(String::from);
        assert_eq!(offered(&named), ["a.One", "c.three"]);
    }

    #[test]
    fn a_command_for_the_pc_has_nothing_of_a_pc() {
        let fields = r#"{
            "initializeCommand": {
                "one": ["node", "init.cjs", "${devcontainerId}", "it's"],
                "two": "mkdir -p ${localEnv:HOME}${localEnv:USERPROFILE}/.x ${localEnv:DATA:/data} && echo ${HOME} ${localWorkspaceFolder}"
            }
        }"#;
        let read = |is_project| {
            let fields = serde_json::from_str(fields).unwrap();
            let site = Site { is_project, usual: "/workspaces/shop", mounted: None };
            translate(PLACES[0], site, false, vec![fields])
        };
        let written = read(true);
        let lines: Vec<_> = written.first.iter().map(|command| &*command.line).collect();
        let expected = [
            r"'node' 'init.cjs' 'shop' 'it'\''s'",
            "mkdir -p /root/.x /data && echo ${HOME} /workspaces/shop",
        ];
        assert_eq!(lines, expected);
        assert_eq!(written.left_out, None);
        // An image cannot want that.
        let of_image = read(false);
        assert!(of_image.first.is_empty());
        assert_eq!(of_image.left_out.unwrap().parts, ["initializeCommand"]);
    }

    #[test]
    fn says_the_same_as_the_file() {
        let (file, left_out) = written(
            r#"{
                // For everybody "who" works here
                "name": "Go", /* not
                important */
                "image": "mcr.microsoft.com/devcontainers/go:1",
                "containerEnv": { "PRICE": "5$", "URL": "http://x//y", "TOKEN": "${localEnv:TOKEN}" },
                "remoteEnv": { "MODE": "${localEnv:MODE:fast}" },
                "forwardPorts": [8000],
                "features": { "ghcr.io/devcontainers/features/node:1": {} },
                "postCreateCommand": { "tools": ["go", "install", "a b"], "db": "make db" },
                "postStartCommand": "make serve",
                "remoteUser": "vscode",
                "mounts": ["source=go,target=/go,type=volume", "source=${localEnv:HOME}/.aws,target=/aws,type=bind"],
            }"#,
        );
        assert_eq!(
            file,
            json!({
                "dev": {
                    "image": "mcr.microsoft.com/devcontainers/go:1",
                    "environment": {
                        "PRICE": "5$$",
                        "URL": "http://x//y",
                        "TOKEN": "${TOKEN}",
                        "MODE": "fast",
                    },
                    "user": "vscode",
                    "setup": ["make db", "'go' 'install' 'a b'"],
                    "run": ["make serve"],
                    "volumes": [{ "type": "volume", "source": "go", "target": "/go" }],
                    "features": { "ghcr.io/devcontainers/features/node:1": {} },
                },
                "volumes": { "go": {} },
                "needs": {
                    "env": { "TOKEN": { "optional": true } },
                    "files": { "~/.aws": { "to": "/aws", "write": true, "optional": true } },
                },
            })
        );
        assert!(left_out.is_empty(), "{left_out:?}");
    }

    /// As in the files of real projects.
    #[test]
    fn what_is_on_the_pc_of_a_person_is_a_wish() {
        let (file, left_out) = written(
            r#"{
                "image": "a",
                "containerEnv": {
                    "GH_TOKEN": "${localEnv:GITHUB_TOKEN}",
                    "URL": "https://${localEnv:NAME}:$1@x/${localEnv:PATH_TO:main}",
                    "DISPLAY": "${localEnv:DISPLAY}",
                },
                "mounts": [
                    "source=${localEnv:HOME}${localEnv:USERPROFILE}/.ssh,target=/root/.ssh,readonly,type=bind",
                    "source=${localEnv:HOME}/.config/nvim/,target=/root/.config/nvim,type=bind,readonly=true",
                    { "type": "bind", "source": "~/.npmrc", "target": "/root/.npmrc", "readonly": true },
                    "source=${localEnv:HOME},target=/mnt/home,type=bind,readonly",
                    "source=${localEnv:SSH_AUTH_SOCK},target=/agent,type=bind",
                    "source=/etc/hosts,target=/hosts,type=bind",
                ],
                "runArgs": ["-e", "MODEL", "-v", "${localEnv:HOME}/.aws:/root/.aws:ro"],
            }"#,
        );
        let variables = json!({
            "GH_TOKEN": "${GITHUB_TOKEN}",
            "URL": "https://${NAME}:$$1@x/main",
            "MODEL": "${MODEL}",
        });
        assert_eq!(file["dev"]["environment"], variables);
        let one = json!({ "optional": true });
        assert_eq!(file["needs"]["env"], json!({ "GITHUB_TOKEN": one, "NAME": one, "MODEL": one }));
        let read = |to: &str| json!({ "to": to, "write": false, "optional": true });
        let files = json!({
            "~/.ssh": read("/root/.ssh"),
            "~/.config/nvim": read("/root/.config/nvim"),
            "~/.npmrc": read("/root/.npmrc"),
            "~/.aws": read("/root/.aws"),
        });
        assert_eq!(file["needs"]["files"], files);
        assert_eq!(left_out, ["${localEnv:DISPLAY}", "mounts of the PC"]);
    }

    #[test]
    fn an_image_wants_nothing_of_a_person() {
        let label = r#"[{ "remoteEnv": { "TOKEN": "${localEnv:TOKEN}" }, "mounts": ["source=${localEnv:HOME}/.aws,target=/aws,type=bind"] }]"#;
        let written = of_label("image", "/workspaces/shop", label).unwrap_or_else(|_| panic!());
        let file: Value = serde_json::from_str(&written.text).unwrap();
        assert!(file.get("needs").is_none(), "{file}");
        assert_eq!(written.left_out.unwrap().parts, ["${localEnv:TOKEN}", "mounts of the PC"]);
    }

    #[test]
    fn knows_where_the_project_is() {
        let folder = |text: &str| {
            let (file, left_out) = written(text);
            (file["dev"]["working_dir"].as_str().map(String::from), left_out.join("; "))
        };
        let mount = |target: &str| {
            format!(
                r#""workspaceMount": "source=${{localWorkspaceFolder}},target={target},type=bind""#
            )
        };
        for (text, project, left_out) in [
            (
                r#""workspaceFolder": "/workspaces/${localWorkspaceFolderBasename}""#.into(),
                None,
                "",
            ),
            (r#""workspaceFolder": "/workspace/""#.into(), Some("/workspace"), ""),
            (
                r#""workspaceFolder": "/src/${localWorkspaceFolderBasename}""#.into(),
                Some("/src/shop"),
                "",
            ),
            (
                format!(r#""workspaceFolder": "/app", {}"#, mount("${containerWorkspaceFolder}")),
                Some("/app"),
                "",
            ),
            // The project is above it.
            (
                format!(r#""workspaceFolder": "/src/web", {}"#, mount("/src")),
                Some("/src"),
                "workspaceFolder /src/web",
            ),
            (
                r#""workspaceFolder": "/workspaces/shop/web""#.into(),
                None,
                "workspaceFolder /workspaces/shop/web",
            ),
            (r#""workspaceFolder": "/workspaces""#.into(), None, "workspaceFolder /workspaces"),
            // None of these can be one.
            (r#""workspaceFolder": "/""#.into(), None, "workspaceFolder /"),
            (
                r#""workspaceFolder": "${localEnv:HOME}/x""#.into(),
                None,
                "workspaceFolder ${localEnv:HOME}/x",
            ),
        ] {
            let found = folder(&format!("{{ {text} }}"));
            assert_eq!(found, (project.map(String::from), left_out.into()), "{text}");
        }
    }

    #[test]
    fn knows_the_folders_in_its_texts() {
        let (file, left_out) = written(
            r#"{
              "workspaceFolder": "/src",
              "build": { "dockerfile": "${localWorkspaceFolder}/docker/Dockerfile", "context": "..", "args": { "AT": "${containerWorkspaceFolder}" } },
              "containerEnv": { "PATHS": "${containerWorkspaceFolder}/lib:${localWorkspaceFolderBasename}" },
              "postCreateCommand": "${containerWorkspaceFolder}/setup.sh",
              "mounts": [
                "source=${localWorkspaceFolder}/data,target=${containerWorkspaceFolder}/web/data,type=bind",
                "source=${localWorkspaceFolderBasename}-modules,target=${containerWorkspaceFolder}/node_modules,type=volume",
                "source=${containerWorkspaceFolderBasename}-${localEnv:USER}-${localEnv:KIND:pip}-cache,target=/cache,type=volume",
                "source=${localWorkspaceFolder}/../other,target=/other,type=bind",
              ],
            }"#,
        );
        let dev = &file["dev"];
        assert_eq!(dev["build"]["dockerfile"], "docker/Dockerfile");
        assert_eq!(dev["build"]["args"]["AT"], "/src");
        assert_eq!(dev["environment"]["PATHS"], "/src/lib:shop");
        assert_eq!(dev["setup"], json!(["/src/setup.sh"]));
        let mounts = json!([
            { "type": "bind", "source": "./data", "target": "/src/web/data" },
            { "type": "volume", "source": "modules", "target": "/src/node_modules" },
            { "type": "volume", "source": "pip-cache", "target": "/cache" },
        ]);
        assert_eq!(dev["volumes"], mounts);
        assert_eq!(left_out, ["mounts of the PC"]);
    }

    #[test]
    fn says_what_it_leaves_out() {
        for (text, left) in [
            (r#"{ "workspaceFolder": "/workspaces/${localWorkspaceFolderBasename}" }"#, None),
            (r#"{ "customizations": { "vscode": { "extensions": [], "settings": {} } } }"#, None),
            (r#"{ "customizations": { "codespaces": { "openFiles": ["a"] } } }"#, None),
            (r#"{ "overrideCommand": true }"#, None),
            (r#"{ "overrideCommand": false }"#, Some("overrideCommand")),
            (
                r#"{ "customizations": { "vscode": {
                    "extensions": ["golang.go", "-ms.not"], "settings": { "a": 1 } } } }"#,
                Some("the settings of VS Code"),
            ),
            (
                r#"{ "extensions": ["./own.vsix", "a.b@1.2.3", "https://a.b/c"] }"#,
                Some("the extension ./own.vsix; the extension https://a.b/c"),
            ),
        ] {
            assert_eq!(written(text).1.join("; "), left.unwrap_or_default());
        }
    }

    #[test]
    fn puts_the_parts_of_a_label_together() {
        // As the images of Microsoft have it.
        let label = r#"[
            { "id": "ghcr.io/devcontainers/features/common-utils:2" },
            { "id": "ghcr.io/devcontainers/features/go:1", "init": true, "capAdd": ["SYS_PTRACE"],
              "securityOpt": ["seccomp=unconfined"], "containerEnv": { "A": "1", "B": "1" },
              "postCreateCommand": "one",
              "mounts": [{ "source": "cache-${devcontainerId}", "target": "/c", "type": "volume" }],
              "customizations": { "vscode": { "extensions": ["golang.Go"] } } },
            { "id": "ghcr.io/devcontainers/features/rust:1", "capAdd": ["SYS_PTRACE"],
              "privileged": true, "onCreateCommand": "zero", "remoteUser": "node" },
            { "customizations": { "vscode": { "extensions": ["golang.go"], "settings": { "a": 1 } } },
              "containerEnv": { "B": "2" }, "postCreateCommand": "two", "remoteUser": "vscode" }
        ]"#;
        let written = of_label("go:1", "/app", label).ok().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&written.text).unwrap()["dev"],
            json!({
                "environment": { "A": "1", "B": "2" },
                "user": "vscode",
                "setup": ["zero", "one", "two"],
                "run": {},
                "volumes": [{ "type": "volume", "source": "cache", "target": "/c" }],
                "cap_add": ["SYS_PTRACE"],
                "security_opt": ["seccomp=unconfined"],
            })
        );
        assert_eq!(written.extensions, ["golang.Go", "golang.go"]);
        let parts = ["privileged"];
        let left_out = LeftOut { from: "go:1".into(), parts: parts.map(String::from).to_vec() };
        assert_eq!(written.left_out, Some(left_out));

        // It can also be one, and not a list.
        let one = r#"{ "remoteUser": "vscode", "userEnvProbe": "loginShell" }"#;
        let one = of_label("go:1", "/app", one).ok().unwrap();
        assert!(one.text.contains(r#""user":"vscode""#) && one.left_out.is_none());
        assert_eq!(one.user_env_probe.as_deref(), Some("loginShell"));
        let other = of_label("go:1", "/app", r#"{ "userEnvProbe": "all" }"#).ok().unwrap();
        assert_eq!(other.left_out.unwrap().parts, ["userEnvProbe"]);
        assert_eq!(other.user_env_probe, None);
        assert_eq!(of_label("go:1", "/app", "x").err().unwrap().from, "go:1");
    }

    #[test]
    fn knows_where_a_dockerfile_is() {
        for (build, context, dockerfile) in [
            (r#"{"build": {"dockerfile": "Dockerfile"}}"#, "./.devcontainer", "Dockerfile"),
            (
                r#"{"build": {"dockerfile": "Dockerfile", "context": ".."}}"#,
                "./",
                ".devcontainer/Dockerfile",
            ),
            (r#"{"dockerFile": "../Dockerfile"}"#, "./.devcontainer", "../Dockerfile"),
            (r#"{"dockerFile": "../Dockerfile", "context": ".."}"#, "./", "Dockerfile"),
        ] {
            let build = &written(build).0["dev"]["build"];
            assert_eq!(
                (&build["context"], &build["dockerfile"]),
                (&json!(context), &json!(dockerfile))
            );
        }
    }

    #[test]
    fn reads_ports_attributes_and_other_ports_attributes() {
        let json = r#"{
            "image": "node:24-alpine",
            "portsAttributes": {
                "3000": { "label": "App", "protocol": "http", "onAutoForward": "silent" },
                "3000-9999": { "onAutoForward": "ignore" },
                "web:5173": { "onAutoForward": "openPreview" },
                "npm run dev": { "onAutoForward": "notify" }
            },
            "otherPortsAttributes": { "onAutoForward": "silent" }
        }"#;
        let written = of_label("node:24-alpine", "/app", json).ok().unwrap();
        assert_eq!(written.left_out, None);
        assert_eq!(
            written.ports,
            vec![
                Port {
                    port: 3000,
                    end_port: None,
                    service: None,
                    label: Some("App".into()),
                    protocol: Some("http".into()),
                    on_auto_forward: Some("silent".into()),
                },
                Port {
                    port: 3000,
                    end_port: Some(9999),
                    service: None,
                    label: None,
                    protocol: None,
                    on_auto_forward: Some("ignore".into()),
                },
                Port {
                    port: 5173,
                    end_port: None,
                    service: Some("web".into()),
                    label: None,
                    protocol: None,
                    on_auto_forward: Some("openPreview".into()),
                },
            ]
        );
        assert_eq!(
            written.other_ports_attributes,
            Some(PortAttributes {
                label: None,
                protocol: None,
                on_auto_forward: Some("silent".into()),
            })
        );
    }
}
