//! Writes down what a project does not say, but means.

use super::canonical::{entries, items};
use super::merge::merge;
use super::restart::carry_policy;
use crate::files::clean;
use crate::path::Path;
use crate::problem::Problem;
use crate::room::Room;
use crate::template::Lookup;
use crate::value::{Map, Node, Span, Value};

/// `model` has to be in its canonical form. Returns what is wrong, or strange. The room needs a
/// check afterwards.
pub fn normalize(model: &mut Node, name: &str, lookup: Lookup, room: &Room) -> Vec<Problem> {
    let mut problems = Vec::new();
    use_default_network(model);
    for kind in ["services", "jobs"] {
        for (name, service) in entries(model.get_mut(kind)) {
            let path = Path::of(kind).key(name);
            normalize_container(service, lookup, &path, &mut problems);
            complete_hooks(service, &path, room, &mut problems);
            if kind == "services" {
                problems.extend(carry_policy(name, service));
            }
        }
    }
    for kind in ["networks", "volumes", "configs", "secrets"] {
        for (key, resource) in entries(model.get_mut(kind)) {
            if resource.is_null() {
                resource.value = Map::default().into();
            }
            let is_external = resource.get("external").is_some_and(is_true);
            if resource.get("name").is_none_or(Node::is_null)
                && let Some(map) = resource.map_mut()
            {
                let name = if is_external { key.into() } else { format!("{name}_{key}") };
                map.insert("name", Node::new(name, Span::NOWHERE));
            }
        }
    }
    problems
}

/// Without interpolation this can still be a text.
fn is_true(node: &Node) -> bool {
    match &node.value {
        Value::Bool(value) => *value,
        Value::Text(text) => {
            matches!(text.to_lowercase().as_str(), "true" | "y" | "yes" | "on" | "t" | "1")
        }
        _ => false,
    }
}

/// Services without a network use the network `default`, which exists only for them.
fn use_default_network(model: &mut Node) {
    let mut is_used = false;
    for kind in ["services", "jobs"] {
        for (_, service) in entries(model.get_mut(kind)) {
            if service.get("provider").is_some() || service.get("network_mode").is_some() {
                continue;
            }
            let Some(service) = service.map_mut() else { continue };
            match service.get("networks").and_then(Node::map) {
                Some(networks) if !networks.is_empty() => is_used |= networks.contains("default"),
                _ => {
                    let mut networks = Map::default();
                    networks.insert("default", Node::new(Value::Null, Span::NOWHERE));
                    service.insert("networks", Node::new(networks, Span::NOWHERE));
                    is_used = true;
                }
            }
        }
    }
    let Some(model) = model.map_mut() else { return };
    if model.get("networks").is_none_or(Node::is_null) {
        model.remove("networks");
        if !is_used {
            return;
        }
        model.insert("networks", Node::new(Map::default(), Span::NOWHERE));
    }
    if let Some(networks) = model.get_mut("networks").and_then(Node::map_mut)
        && is_used
        && !networks.contains("default")
    {
        networks.insert("default", Node::new(Value::Null, Span::NOWHERE));
    }
}

fn normalize_container(
    service: &mut Node,
    lookup: Lookup,
    path: &Path,
    problems: &mut Vec<Problem>,
) {
    if let Some(policy) = service.get_mut("pull_policy")
        && policy.text() == Some("if_not_present")
    {
        policy.value = "missing".into();
    }
    if let Some(build) = service.get_mut("build") {
        let span = build.span;
        if let Some(build) = build.map_mut() {
            let is_missing = |build: &Map, key: &str| build.get(key).is_none_or(Node::is_null);
            if is_missing(build, "context") {
                build.insert("context", Node::new(".", span));
            }
            if is_missing(build, "dockerfile") && is_missing(build, "dockerfile_inline") {
                build.insert("dockerfile", Node::new("Dockerfile", span));
            }
        }
        resolve(build.get_mut("args"), lookup, false);
    }
    resolve(service.get_mut("environment"), lookup, true);
    for (index, volume) in items(service.get_mut("volumes")).enumerate() {
        match volume.get_mut("target") {
            Some(Node { value: Value::Text(target), .. }) => {
                *target = if target.is_empty() { ".".into() } else { clean(target) };
            }
            _ => {
                let path = path.key("volumes").item(index);
                let message = format!("{path}.target must be a string");
                problems.push(Problem::error(message).at(volume.span).field(&path));
            }
        }
    }
    add_dependencies(service);
}

/// Gives variables without a value the one from the environment. Those that are not there either
/// stay without a value, or go away.
fn resolve(node: Option<&mut Node>, lookup: Lookup, keep: bool) {
    match node.map(|node| &mut node.value) {
        Some(Value::List(list)) => list.retain_mut(|item| {
            let Some(name) = item.text().filter(|text| !text.contains('=')) else { return true };
            let Some(value) = lookup(name) else { return keep };
            item.value = format!("{name}={value}").into();
            true
        }),
        Some(Value::Map(map)) => map.retain(|name, item| {
            if !item.is_null() {
                return true;
            }
            let Some(value) = lookup(name) else { return keep };
            item.value = value.into();
            true
        }),
        _ => {}
    }
}

/// A service that uses something of another one has to start after it.
fn add_dependencies(service: &mut Node) {
    let mut names: Vec<(String, bool, Span)> = Vec::new();
    for link in service.get("links").and_then(Node::list).into_iter().flatten() {
        let text = link.text().unwrap_or_default();
        let parts: Vec<&str> = text.split(':').collect();
        names.push((if parts.len() == 2 { parts[0] } else { text }.into(), true, link.span));
    }
    for field in ["network_mode", "ipc", "pid", "uts", "cgroup"] {
        if let Some(node) = service.get(field)
            && let Some(name) = node.text().and_then(|text| text.strip_prefix("service:"))
        {
            names.push((name.into(), true, node.span));
        }
    }
    for source in service.get("volumes_from").and_then(Node::list).into_iter().flatten() {
        let text = source.text().unwrap_or_default();
        if !text.starts_with("container:") {
            let name = text.split(':').next().unwrap_or_default();
            names.push((name.into(), false, source.span));
        }
    }
    let Some(service) = service.map_mut() else { return };
    if names.is_empty() {
        return;
    }
    let mut dependencies = match service.remove("depends_on") {
        Some(Node { value: Value::Map(map), .. }) => map,
        _ => Map::default(),
    };
    for (name, restart, span) in names {
        if !dependencies.contains(&name) {
            let mut dependency = super::merge::started(span);
            if let Some(map) = dependency.map_mut() {
                map.insert("restart", Node::new(restart, span));
            }
            dependencies.insert(name, dependency);
        }
    }
    service.insert("depends_on", Node::new(dependencies, Span::NOWHERE));
}

/// What a container that runs before the service takes over from it. Its volumes come from the
/// service itself, when it runs.
const INHERITED: &str = include_str!("inherited.txt");

fn complete_hooks(service: &mut Node, path: &Path, room: &Room, problems: &mut Vec<Problem>) {
    let hooks = service.get("pre_start").and_then(Node::list);
    if hooks.is_none_or(Vec::is_empty) {
        return;
    }
    let mut base = Map::default();
    for (key, node) in service.map().into_iter().flat_map(Map::iter) {
        if INHERITED.lines().any(|line| line == key) {
            base.insert(key, node.clone());
        }
    }
    for hook in items(service.get_mut("pre_start")) {
        if hook.map().is_none() {
            continue;
        }
        let base = Node::new(base.clone(), hook.span);
        match merge(base, hook.clone(), path) {
            Ok(merged) if room.take(merged.size()).is_err() => return,
            Ok(merged) => *hook = merged,
            Err(more) => problems.extend(more.0),
        }
    }
}
