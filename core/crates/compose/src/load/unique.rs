//! Lists in which an entry replaces an earlier one, because they are about the same thing.

use super::short;
use crate::path::Path;
use crate::problem::{Problem, Result};
use crate::value::{Node, Value};
use std::collections::HashMap;

/// Tells what an entry of a list is about.
type Key = fn(&Node) -> std::result::Result<String, String>;

fn key(path: &Path) -> Option<Key> {
    let is = |pattern: &str| path.matches(pattern);
    if is("networks.*.labels") || is("networks.*.ipam.options") {
        return Some(by_key);
    }
    let kind = ["services", "jobs"].into_iter().find(|kind| path.starts_with(&Path::of(kind)))?;
    let is = |field: &str| path.matches(&format!("{kind}.*.{field}"));
    if ["env_file", "configs", "secrets", "ports", "expose", "volumes", "devices"]
        .iter()
        .any(|field| is(field))
    {
        return Some(match path.last()? {
            "env_file" => env_file,
            "configs" => config,
            "secrets" => secret,
            "ports" => port,
            "expose" => text,
            "volumes" => volume,
            _ => device,
        });
    }
    const PAIRS: [&str; 18] = [
        "annotations",
        "build.args",
        "build.additional_contexts",
        "build.platform",
        "build.tags",
        "build.labels",
        "cap_add",
        "cap_drop",
        "dns",
        "dns_opt",
        "dns_search",
        "environment",
        "labels",
        "networks.*.aliases",
        "networks.*.link_local_ips",
        "profiles",
        "sysctls",
        "tmpfs",
    ];
    let of_services = kind == "services" && (is("deploy.labels") || is("links"));
    (of_services || PAIRS.iter().any(|field| is(field))).then_some(by_key as Key)
}

/// Removes entries that later ones replace, everywhere below `node`.
pub fn unique_everywhere(node: &mut Node, path: &Path) -> Result<()> {
    match &mut node.value {
        Value::Map(map) => {
            for (key, value) in map.iter_mut() {
                unique_everywhere(value, &path.key(key))?;
            }
        }
        Value::List(list) => {
            if let Some(key) = key(path) {
                *list = unique(std::mem::take(list), key, path)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// The last entry about a thing counts, at the place of the first one.
pub fn unique(entries: Vec<Node>, key: Key, path: &Path) -> Result<Vec<Node>> {
    let mut places: HashMap<String, usize> = HashMap::new();
    let mut unique: Vec<Node> = Vec::new();
    for (index, entry) in entries.into_iter().enumerate() {
        let path = path.item(index);
        let key = key(&entry).map_err(|message| {
            Problem::error(format!("{path}: {message}")).at(entry.span).field(&path)
        })?;
        let place = *places.entry(key).or_insert(unique.len());
        if place < unique.len() {
            unique[place] = entry;
        } else {
            unique.push(entry);
        }
    }
    Ok(unique)
}

/// What is in front of the equals sign.
pub fn by_key(node: &Node) -> std::result::Result<String, String> {
    let text = node.text().ok_or("expected a text")?;
    Ok(text.split_once('=').map_or(text, |(key, _)| key).into())
}

fn text(node: &Node) -> std::result::Result<String, String> {
    match &node.value {
        Value::Text(text) => Ok(text.clone()),
        Value::Int(number) => Ok(number.to_string()),
        _ => Err("expected a port".into()),
    }
}

fn env_file(node: &Node) -> std::result::Result<String, String> {
    let path = node.text().or_else(|| node.text_of("path"));
    path.map(String::from).ok_or_else(|| "the path is missing".into())
}

fn mounted(node: &Node, folder: &str) -> std::result::Result<String, String> {
    if let Some(target) = node.text_of("target") {
        return Ok(target.into());
    }
    let source = node.text().or_else(|| node.text_of("source")).unwrap_or_default();
    Ok(format!("{folder}/{source}"))
}

fn config(node: &Node) -> std::result::Result<String, String> {
    mounted(node, "")
}

fn secret(node: &Node) -> std::result::Result<String, String> {
    mounted(node, "/run/secrets")
}

fn volume(node: &Node) -> std::result::Result<String, String> {
    match &node.value {
        Value::Text(text) => {
            let volume = short::volume(text, node.span)?;
            Ok(volume.get("target").and_then(Node::text).unwrap_or_default().into())
        }
        Value::Map(map) => {
            let target = map.get("target").and_then(Node::text);
            target.map(String::from).ok_or_else(|| "the volume is missing a mount target".into())
        }
        _ => Ok(String::new()),
    }
}

fn device(node: &Node) -> std::result::Result<String, String> {
    match &node.value {
        Value::Text(text) => {
            let mut parts = text.split(':');
            let first = parts.next().unwrap_or_default();
            Ok(parts.next().unwrap_or(first).into())
        }
        Value::Map(map) => {
            let target = map.get("target").and_then(Node::text);
            target.map(String::from).ok_or_else(|| "the device is missing a target".into())
        }
        _ => Ok(String::new()),
    }
}

fn port(node: &Node) -> std::result::Result<String, String> {
    let map = match &node.value {
        Value::Map(map) => map,
        Value::Text(text) => return Ok(text.clone()),
        Value::Int(number) => return Ok(number.to_string()),
        _ => return Ok(String::new()),
    };
    let target = map.get("target").ok_or("the port is missing a target")?;
    let field = |name: &str, default: &str| {
        map.get(name).map_or_else(|| default.to_string(), |node| node.value.to_string())
    };
    let (ip, protocol) = (field("host_ip", "0.0.0.0"), field("protocol", "tcp"));
    Ok(format!("{ip}:{}:{}/{protocol}", field("published", ""), target.value))
}
