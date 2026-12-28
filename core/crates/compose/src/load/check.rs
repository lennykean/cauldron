//! Rules about the model that the schema cannot express.

use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Map, Node, Span, Value};
use std::net::IpAddr;

/// `model` has to be in its canonical form.
pub fn check(model: &Node) -> Vec<Problem> {
    let mut check = Check { problems: Vec::new() };
    let root = Path::root();
    for kind in ["services", "jobs"] {
        for (name, service) in entries(model.get(kind)) {
            check.service(service, &root.key(kind).key(name));
        }
    }
    for (name, volume) in entries(model.get("volumes")) {
        check.volume(volume, &root.key("volumes").key(name));
    }
    check.contents(model, "configs", &["file", "environment", "content"]);
    check.contents(model, "secrets", &["file", "environment"]);
    check.problems
}

fn entries(node: Option<&Node>) -> impl Iterator<Item = (&str, &Node)> {
    node.and_then(Node::map).into_iter().flat_map(Map::iter)
}

fn items(node: Option<&Node>) -> impl Iterator<Item = &Node> {
    node.and_then(Node::list).into_iter().flatten()
}

/// The value at the end of a path of keys.
fn at<'a>(node: &'a Node, keys: &str) -> Option<&'a Node> {
    keys.split('.').try_fold(node, |node, key| node.get(key))
}

struct Check {
    problems: Vec<Problem>,
}

impl Check {
    fn problem(&mut self, path: &Path, span: Span, message: impl std::fmt::Display) {
        self.problems.push(Problem::error(format!("{path}: {message}")).at(span).field(path));
    }

    fn service(&mut self, service: &Node, path: &Path) {
        self.container(service, path);
        for (index, hook) in items(service.get("pre_start")).enumerate() {
            self.container(hook, &path.key("pre_start").item(index));
        }
        for keys in [
            "build.shm_size",
            "deploy.resources.limits.memory",
            "deploy.resources.reservations.memory",
        ] {
            self.not_negative(service, keys, path);
        }
        for (index, port) in items(service.get("ports")).enumerate() {
            if let Some(ip) = port.get("host_ip")
                && ip.text().is_none_or(|ip| ip.parse::<IpAddr>().is_err())
            {
                let path = path.key("ports").item(index);
                self.problem(&path, ip.span, format!("invalid ip address: {}", ip.value));
            }
        }
        for (index, watch) in items(at(service, "develop.watch")).enumerate() {
            if let Some(node) = watch.get("path")
                && node.text() == Some("")
            {
                let path = path.join(&Path::of("develop.watch")).item(index).key("path");
                self.problem(&path, node.span, "value can't be blank");
            }
        }
        for keys in ["deploy.resources.reservations.devices", "gpus"] {
            for (index, request) in items(at(service, keys)).enumerate() {
                if request.get("count").is_some() && request.get("device_ids").is_some() {
                    let path = path.join(&Path::of(keys)).item(index);
                    let message = "\"count\" and \"device_ids\" attributes are exclusive";
                    self.problem(&path, request.span, message);
                }
            }
        }
    }

    fn container(&mut self, container: &Node, path: &Path) {
        for keys in ["mem_limit", "mem_reservation", "shm_size"] {
            self.not_negative(container, keys, path);
        }
        if let Some(node) = container.get("mem_swappiness") {
            let is_good = match &node.value {
                Value::Null => true,
                Value::Int(value) => (-1..=100).contains(value),
                Value::Float(value) => value.fract() == 0.0 && (-1.0..=100.0).contains(value),
                Value::Text(text) => {
                    text.parse().is_ok_and(|value: i64| (-1..=100).contains(&value))
                }
                _ => false,
            };
            if !is_good {
                let message = format!(
                    "invalid value {}: mem_swappiness must be a percentage, an integer between 0 \
                     and 100",
                    node.value
                );
                self.problem(&path.key("mem_swappiness"), node.span, message);
            }
        }
    }

    fn not_negative(&mut self, node: &Node, keys: &str, path: &Path) {
        let Some(node) = at(node, keys) else { return };
        let is_negative = match &node.value {
            Value::Int(value) => *value < 0,
            Value::Float(value) => *value < 0.0,
            Value::Text(text) => text.parse().is_ok_and(|value: i64| value < 0),
            _ => false,
        };
        if is_negative {
            let message = format!("invalid value {}: must not be negative", node.value);
            self.problem(&path.join(&Path::of(keys)), node.span, message);
        }
    }

    fn volume(&mut self, volume: &Node, path: &Path) {
        let Some(map) = volume.map() else { return };
        let is_external = match map.get("external").map(|node| &node.value) {
            Some(Value::Bool(value)) => *value,
            Some(Value::Text(text)) => {
                matches!(text.to_lowercase().as_str(), "true" | "y" | "yes" | "on")
            }
            _ => false,
        };
        if !is_external {
            return;
        }
        for key in map.keys() {
            if !matches!(key, "name" | "external") && !key.starts_with("x-") {
                let message = format!("conflicting parameters \"external\" and {key:?} specified");
                self.problem(path, map.key_span(key), message);
            }
        }
    }

    /// Configs and secrets need exactly one place where their content comes from.
    fn contents(&mut self, model: &Node, kind: &str, sources: &[&str]) {
        for (name, resource) in entries(model.get(kind)) {
            let path = Path::of(kind).key(name);
            let span = model.get(kind).and_then(Node::map).map(|map| map.key_span(name));
            let span = if resource.is_null() { span.unwrap_or_default() } else { resource.span };
            let has = |key: &str| resource.get(key).is_some();
            match sources.iter().filter(|source| has(source)).count() {
                0 if has("driver") || has("external") => {}
                0 => {
                    self.problem(&path, span, format!("one of {} must be set", sources.join("|")));
                }
                1 => {}
                _ => {
                    let sources = sources.join("|");
                    let message = format!("{sources} attributes are mutually exclusive");
                    self.problem(&path, span, message);
                }
            }
        }
    }
}
