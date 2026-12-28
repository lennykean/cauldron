//! Turns every short form into the long one, so that the rest of the code only knows one form.

use super::merge::started;
use super::short;
use crate::files::clean;
use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Map, Node, Span, Value};

/// A range such as `1-65535` is short, but every port in it needs memory. Telephones and games really
/// use ranges with thousands of them.
const MOST_PORTS: usize = 100_000;

/// Changes the whole model. With `lenient`, texts that make no sense stay as they are: they can
/// contain variables that nobody has replaced.
pub fn canonical(model: &mut Node, lenient: bool) -> Vec<Problem> {
    let mut work = Canonical { lenient, ports: 0, problems: Vec::new() };
    let root = Path::root();
    for kind in ["services", "jobs"] {
        let path = root.key(kind);
        for (name, service) in entries(model.get_mut(kind)) {
            work.service(service, &path.key(name));
        }
    }
    for kind in ["volumes", "networks", "secrets", "configs"] {
        let path = root.key(kind);
        for (name, resource) in entries(model.get_mut(kind)) {
            work.resource(resource, &path.key(name));
        }
    }
    if let Some(includes) = model.get_mut("include").and_then(Node::list_mut) {
        for include in includes {
            in_map(include, "path");
        }
    }
    work.problems
}

/// The entries of a map, or nothing if it is something else.
pub fn entries(node: Option<&mut Node>) -> impl Iterator<Item = (&str, &mut Node)> {
    node.and_then(Node::map_mut).into_iter().flat_map(|map| map.iter_mut())
}

/// The items of a list, or nothing if it is something else.
pub fn items(node: Option<&mut Node>) -> impl Iterator<Item = &mut Node> {
    node.and_then(Node::list_mut).into_iter().flatten()
}

/// A single value counts like a list with one entry.
pub fn as_list(node: Option<&mut Node>) {
    if let Some(node) = node
        && matches!(node.value, Value::Text(_))
    {
        let span = node.span;
        let item = std::mem::replace(node, Node::new(Value::Null, span));
        node.value = vec![item].into();
    }
}

/// A single value becomes the value of `key` in a map.
pub fn in_map(node: &mut Node, key: &str) {
    if matches!(node.value, Value::Text(_)) {
        let span = node.span;
        let value = std::mem::replace(node, Node::new(Value::Null, span));
        let mut map = Map::default();
        map.insert(key, value);
        node.value = map.into();
    }
}

struct Canonical {
    lenient: bool,
    /// How many ports all services have so far.
    ports: usize,
    problems: Vec<Problem>,
}

impl Canonical {
    fn problem(&mut self, message: impl Into<String>, span: Span, path: &Path) {
        self.problems.push(Problem::error(message).at(span).field(path));
    }

    /// Takes the value over, or keeps the text and says what is wrong with it.
    fn set(&mut self, node: &mut Node, value: Result<Map, String>, path: &Path) {
        match value {
            Ok(map) => node.value = map.into(),
            Err(_) if self.lenient => {}
            Err(message) => self.problem(message, node.span, path),
        }
    }

    fn service(&mut self, service: &mut Node, path: &Path) {
        if service.map().is_none() {
            return;
        }
        self.container(service, path);
        let path_of = |field: &str| path.key(field);
        if let Some(build) = service.get_mut("build") {
            in_map(build, "context");
            self.build(build, &path_of("build"));
        }
        if let Some(extends) = service.get_mut("extends") {
            in_map(extends, "service");
        }
        if let Some(node) = service.get_mut("depends_on") {
            self.depends_on(node, &path_of("depends_on"));
        }
        if let Some(node) = service.get_mut("ports") {
            self.ports(node, &path_of("ports"));
        }
        for hook in items(service.get_mut("pre_start")) {
            self.container(hook, &path_of("pre_start"));
        }
        for watch in items(service.get_mut("develop").and_then(|develop| develop.get_mut("watch")))
        {
            as_list(watch.get_mut("ignore"));
            as_list(watch.get_mut("include"));
        }
        let triggers = service.get_mut("triggers");
        for schedule in items(triggers.and_then(|triggers| triggers.get_mut("schedule"))) {
            in_map(schedule, "cron");
        }
    }

    /// What services, jobs and the containers of hooks have in common.
    fn container(&mut self, container: &mut Node, path: &Path) {
        as_list(container.get_mut("env_file"));
        for file in items(container.get_mut("env_file")) {
            in_map(file, "path");
            let span = file.span;
            if let Some(map) = file.map_mut()
                && !map.contains("required")
            {
                map.insert("required", Node::new(true, span));
            }
        }
        as_list(container.get_mut("label_file"));
        as_list(container.get_mut("dns"));
        if let Some(gpus) = container.get_mut("gpus")
            && let Value::Text(text) = &gpus.value
        {
            let mut request = Map::default();
            request.insert("count", Node::new(text.as_str(), gpus.span));
            gpus.value = vec![Node::new(request, gpus.span)].into();
        }
        for field in ["networks", "models"] {
            if let Some(node) = container.get_mut(field) {
                self.names(node, &path.key(field));
            }
        }
        for (index, volume) in items(container.get_mut("volumes")).enumerate() {
            self.volume(volume, &path.key("volumes").item(index));
        }
        for (index, device) in items(container.get_mut("devices")).enumerate() {
            if let Value::Text(text) = &device.value {
                let value = short::device(text, device.span);
                self.set(device, value, &path.key("devices").item(index));
            }
        }
        for field in ["secrets", "configs"] {
            for mount in items(container.get_mut(field)) {
                in_map(mount, "source");
            }
        }
        for (name, limit) in entries(container.get_mut("ulimits")) {
            self.ulimit(limit, &path.key("ulimits").key(name));
        }
    }

    fn ulimit(&mut self, limit: &Node, path: &Path) {
        let is_good = match &limit.value {
            Value::Map(_) | Value::Int(_) => true,
            Value::Text(_) => self.lenient,
            _ => false,
        };
        if !is_good {
            self.problem(format!("{path}: a limit has to be a number"), limit.span, path);
        }
    }

    fn volume(&mut self, volume: &mut Node, path: &Path) {
        if let Value::Text(text) = &volume.value {
            let mut value = short::volume(text, volume.span);
            if let Ok(map) = &mut value
                && let Some(target) = map.get_mut("target")
            {
                target.value = clean(target.text().unwrap_or_default()).into();
            }
            self.set(volume, value, path);
            return;
        }
        let tmpfs = volume.get_mut("tmpfs");
        if let Some(mode) = tmpfs.and_then(|tmpfs| tmpfs.get_mut("mode"))
            && let Value::Text(text) = &mode.value
        {
            match u32::from_str_radix(text, 8) {
                Ok(value) => mode.value = (value as i64).into(),
                Err(_) if self.lenient => {}
                Err(_) => {
                    let message = format!(
                        "{path}.tmpfs.mode: invalid mode {text:?}: must be an octal number that \
                         fits in 32 bits"
                    );
                    self.problem(message, mode.span, &path.key("tmpfs").key("mode"));
                }
            }
        }
    }

    fn ports(&mut self, node: &mut Node, path: &Path) {
        let Some(list) = node.list_mut() else { return };
        let mut ports = Vec::new();
        for (index, port) in list.iter().enumerate() {
            if self.ports + ports.len() > MOST_PORTS {
                self.problem("the project has too many ports", port.span, path);
                break;
            }
            let text = match &port.value {
                Value::Map(_) => {
                    ports.push(port.clone());
                    continue;
                }
                Value::Text(text) => text.clone(),
                Value::Int(number) => number.to_string(),
                _ => {
                    let path = path.item(index);
                    let message = format!("{path}: a port has to be a whole number or a text");
                    self.problem(message, port.span, &path);
                    continue;
                }
            };
            match short::ports(&text, port.span) {
                Ok(more) => ports.extend(more),
                // As long as one port has variables, all of them stay as they are.
                Err(_) if self.lenient => return,
                Err(message) => self.problem(message, port.span, &path.item(index)),
            }
        }
        self.ports += ports.len();
        *list = ports;
    }

    fn depends_on(&mut self, node: &mut Node, path: &Path) {
        if let Value::List(names) = &node.value {
            let mut map = Map::default();
            for name in names {
                match name.text() {
                    Some(text) => map.insert(text, started(name.span)),
                    None => {
                        let message = format!("{path}: expected the name of a service");
                        self.problem(message, name.span, path);
                    }
                }
            }
            node.value = map.into();
            return;
        }
        for (_, dependency) in entries(Some(node)) {
            let span = dependency.span;
            let Some(map) = dependency.map_mut() else { continue };
            for (key, node) in started(span).map().into_iter().flat_map(Map::iter) {
                if !map.contains(key) {
                    map.insert(key, node.clone());
                }
            }
        }
    }

    /// A list of names becomes a map without settings.
    fn names(&mut self, node: &mut Node, path: &Path) {
        let Value::List(names) = &node.value else { return };
        let mut map = Map::default();
        for name in names {
            match name.text() {
                Some(text) => map.insert(text, Node::new(Value::Null, name.span)),
                None => self.problem(format!("{path}: expected a name"), name.span, path),
            }
        }
        node.value = map.into();
    }

    fn build(&mut self, build: &mut Node, path: &Path) {
        for secret in items(build.get_mut("secrets")) {
            in_map(secret, "source");
        }
        for field in ["provenance", "sbom"] {
            if let Some(node) = build.get_mut(field) {
                node.value = node.value.to_string().into();
            }
        }
        if let Some(node) = build.get_mut("additional_contexts") {
            self.pairs(node, &path.key("additional_contexts"), |_| false);
        }
        if let Some(node) = build.get_mut("ssh") {
            self.pairs(node, &path.key("ssh"), |name| name == "default");
        }
        for (name, limit) in entries(build.get_mut("ulimits")) {
            self.ulimit(limit, &path.key("ulimits").key(name));
        }
    }

    /// A list of `KEY=value` becomes a map. Some keys can stand without a value.
    fn pairs(&mut self, node: &mut Node, path: &Path, can_be_alone: impl Fn(&str) -> bool) {
        let Value::List(list) = &node.value else { return };
        let mut map = Map::default();
        for item in list {
            let text = item.text().unwrap_or_default();
            match text.split_once('=') {
                Some((key, value)) => map.insert(key, Node::new(value, item.span)),
                None if can_be_alone(text) => map.insert(text, Node::new(Value::Null, item.span)),
                None if self.lenient => return,
                None => {
                    let message =
                        format!("{path}: invalid value {}, expected key=value", item.value);
                    self.problem(message, item.span, path);
                }
            }
        }
        node.value = map.into();
    }

    /// `external: {name: x}` is an old way to write `external: true` and `name: x`.
    fn resource(&mut self, resource: &mut Node, path: &Path) {
        let Some(resource) = resource.map_mut() else { return };
        let Some(external) = resource.get_mut("external") else { return };
        let Value::Map(old) = &external.value else { return };
        let (name, span) = (old.get("name").cloned(), external.span);
        external.value = true.into();
        let Some(name) = name else { return };
        let message =
            format!("{path}: external.name is deprecated. Please set name and external: true");
        self.problems.push(Problem::warning(message).at(span).field(path));
        match resource.get("name") {
            Some(existing) if *existing != name => {
                let message = format!("{path}: name and external.name conflict; only use name");
                self.problem(message, span, path);
            }
            Some(_) => {}
            None => resource.insert("name", name),
        }
    }
}

/// Fills in what a field means if it is not there.
pub fn set_defaults(model: &mut Node) {
    for kind in ["services", "jobs"] {
        for (_, service) in entries(model.get_mut(kind)) {
            container_defaults(service);
            for hook in items(service.get_mut("pre_start")) {
                container_defaults(hook);
            }
            let resources = service
                .get_mut("deploy")
                .and_then(|deploy| deploy.get_mut("resources"))
                .and_then(|resources| resources.get_mut("reservations"));
            for request in items(resources.and_then(|node| node.get_mut("devices"))) {
                all_devices(request);
            }
        }
    }
}

fn container_defaults(container: &mut Node) {
    default(container.get_mut("build"), "context", ".");
    for secret in items(container.get_mut("secrets")) {
        let source = secret.get("source").map(|node| node.value.to_string());
        let target = format!("/run/secrets/{}", source.unwrap_or_default());
        default(Some(secret), "target", target);
    }
    for port in items(container.get_mut("ports")) {
        default(Some(port), "protocol", "tcp");
        default(Some(port), "mode", "ingress");
    }
    for request in items(container.get_mut("gpus")) {
        all_devices(request);
    }
    for volume in items(container.get_mut("volumes")) {
        default(volume.get_mut("bind"), "create_host_path", true);
    }
}

fn all_devices(request: &mut Node) {
    if request.get("device_ids").is_none() {
        default(Some(request), "count", "all");
    }
}

fn default(node: Option<&mut Node>, key: &str, value: impl Into<Value>) {
    let Some(node) = node else { return };
    let span = node.span;
    if let Some(map) = node.map_mut()
        && !map.contains(key)
    {
        map.insert(key, Node::new(value, span));
    }
}
