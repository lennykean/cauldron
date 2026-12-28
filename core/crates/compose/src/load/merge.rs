//! Puts one file over another, and an extending service over the extended one.

use super::unique::{by_key, unique};
use crate::path::{Path, Step};
use crate::problem::{Problem, Result};
use crate::value::{Map, Node, Span, Value};
use std::collections::HashSet;

/// How the values of a field come together, where that is not the usual way.
enum Rule {
    /// Lists of `KEY=value`, or maps.
    Pairs,
    /// One value counts like a list with one entry.
    List,
    /// The later value wins as a whole.
    Replace,
    Build,
    DependsOn,
    /// Names, or a map with settings for each of them.
    Names,
    Logging,
    Ulimit,
    Subnets,
}

fn rule(path: &Path) -> Option<Rule> {
    let mut steps = path.steps().iter().map(|step| match step {
        Step::Key(key) => key.as_str(),
        Step::Item(_) => "[]",
    });
    let kind = steps.next()?;
    steps.next()?;
    let field: Vec<&str> = steps.collect();
    Some(match (kind, field.as_slice()) {
        ("networks", ["ipam", "config"]) => Rule::Subnets,
        ("networks" | "volumes" | "secrets" | "configs", ["labels"]) => Rule::Pairs,
        ("services", ["deploy", "labels"]) => Rule::Pairs,
        ("services" | "jobs", field) => match field {
            ["annotations" | "environment" | "labels" | "sysctls"]
            | ["build", "args" | "additional_contexts" | "labels"] => Rule::Pairs,
            ["dns" | "dns_opt" | "dns_search" | "env_file" | "label_file"]
            | ["extra_hosts" | "tmpfs"]
            | ["build", "extra_hosts"] => Rule::List,
            ["command" | "entrypoint"] | ["healthcheck", "test"] => Rule::Replace,
            ["build"] => Rule::Build,
            ["depends_on"] => Rule::DependsOn,
            ["models" | "networks"] => Rule::Names,
            ["logging"] => Rule::Logging,
            ["ulimits", _] => Rule::Ulimit,
            _ => return None,
        },
        _ => return None,
    })
}

/// Puts `over` over `base`.
pub fn merge(base: Node, over: Node, path: &Path) -> Result<Node> {
    let span = over.span;
    let cannot = || Problem::error(format!("cannot override {path}")).at(span).field(path);
    let value: Value = match rule(path) {
        Some(Rule::Replace) => return Ok(over),
        Some(Rule::Pairs) => {
            let mut list = into_list(base);
            list.extend(into_list(over));
            unique(list, by_key, path)?.into()
        }
        Some(Rule::List) => append(into_list(base), into_list(over)).into(),
        Some(Rule::Build) => merge_maps(build_as_map(base), build_as_map(over), path)?.into(),
        Some(Rule::DependsOn) => {
            let (base, over) = (into_map(base, true, path)?, into_map(over, true, path)?);
            merge_maps(base, over, path)?.into()
        }
        Some(Rule::Names) => {
            let (base, over) = (into_map(base, false, path)?, into_map(over, false, path)?);
            merge_maps(base, over, path)?.into()
        }
        Some(Rule::Logging) => match (base.value, over.value) {
            (Value::Map(base), Value::Map(over)) => {
                let same_driver = match (base.get("driver"), over.get("driver")) {
                    (Some(base), Some(over)) => base == over,
                    _ => true,
                };
                if same_driver { merge_maps(base, over, path)?.into() } else { over.into() }
            }
            _ => return Err(cannot().into()),
        },
        Some(Rule::Ulimit) => match (base.value, over.value) {
            (Value::Map(base), Value::Map(over)) => merge_maps(base, over, path)?.into(),
            (_, over) => over,
        },
        Some(Rule::Subnets) => match (base.value, over.value) {
            (Value::List(base), Value::List(over)) => merge_subnets(base, over, path)?.into(),
            _ => return Err(cannot().into()),
        },
        None => match (base.value, over.value) {
            (base_value, Value::Null) => return Ok(Node { value: base_value, span: base.span }),
            (Value::Map(base), Value::Map(over)) => merge_maps(base, over, path)?.into(),
            (Value::List(base), Value::List(over)) => append(base, over).into(),
            (Value::Map(_) | Value::List(_), _) => return Err(cannot().into()),
            (_, over) => over,
        },
    };
    Ok(Node { value, span })
}

pub fn merge_maps(mut base: Map, over: Map, path: &Path) -> Result<Map> {
    for (key, span, node) in over.into_entries() {
        let node = match base.remove(&key) {
            Some(existing) => merge(existing, node, &path.key(&key))?,
            None => node,
        };
        base.insert_at(key, span, node);
    }
    Ok(base)
}

/// Adds what is not there yet.
fn append(mut base: Vec<Node>, over: Vec<Node>) -> Vec<Node> {
    let mut known: HashSet<&Node> = base.iter().collect();
    let is_new: Vec<bool> = over.iter().map(|node| known.insert(node)).collect();
    base.extend(over.into_iter().zip(is_new).filter_map(|(node, is_new)| is_new.then_some(node)));
    base
}

/// A map becomes a list of `KEY=value`.
fn into_list(node: Node) -> Vec<Node> {
    let map = match node.value {
        Value::List(list) => return list,
        Value::Text(_) => return vec![node],
        Value::Map(map) => map,
        _ => return Vec::new(),
    };
    let mut list = Vec::new();
    for (key, span, node) in map.into_entries() {
        match node.value {
            Value::Null => list.push(Node::new(key, span)),
            Value::List(values) => list.extend(
                values.iter().map(|node| Node::new(format!("{key}={}", node.value), node.span)),
            ),
            value => list.push(Node::new(format!("{key}={value}"), node.span)),
        }
    }
    list.sort_by(|a, b| a.text().cmp(&b.text()));
    list
}

/// A list of names becomes a map.
fn into_map(node: Node, is_dependency: bool, path: &Path) -> Result<Map> {
    let settings = |span: Span| match is_dependency {
        true => started(span),
        false => Node::new(Value::Null, span),
    };
    let mut map = Map::default();
    match node.value {
        Value::Null => {}
        Value::Map(entries) => return Ok(entries),
        Value::Text(name) => map.insert(name, settings(node.span)),
        Value::List(names) => {
            for name in names {
                let Value::Text(text) = name.value else {
                    let message = format!("{path}: expected a name");
                    return Err(Problem::error(message).at(name.span).field(path).into());
                };
                map.insert(text, settings(name.span));
            }
        }
        _ => {
            let message = format!("{path}: expected a list of names or a mapping");
            return Err(Problem::error(message).at(node.span).field(path).into());
        }
    }
    Ok(map)
}

/// What the short form of a dependency means.
pub fn started(span: Span) -> Node {
    let mut map = Map::default();
    map.insert("condition", Node::new("service_started", span));
    map.insert("required", Node::new(true, span));
    Node::new(map, span)
}

fn build_as_map(node: Node) -> Map {
    match node.value {
        Value::Map(map) => map,
        Value::Text(_) => {
            let mut map = Map::default();
            map.insert("context", node);
            map
        }
        _ => Map::default(),
    }
}

/// This compares each subnet of a file with each one of the other.
const MOST_SUBNETS: usize = 100;

/// Subnets with the same address come together, and the others stay.
fn merge_subnets(base: Vec<Node>, over: Vec<Node>, path: &Path) -> Result<Vec<Node>> {
    if base.len().max(over.len()) > MOST_SUBNETS {
        return Err(Problem::error(format!("{path} has too many entries")).field(path).into());
    }
    let mut merged: Vec<Node> = Vec::new();
    let find = |merged: &[Node], subnet: Option<&Node>| {
        merged.iter().position(|node| node.get("subnet") == subnet)
    };
    for node in base {
        let span = node.span;
        let mut base = into_map(node, false, path)?;
        for over in &over {
            let over_map = into_map(over.clone(), false, path)?;
            if over_map.get("subnet") != base.get("subnet")
                && find(&merged, over_map.get("subnet")).is_none()
            {
                merged.push(Node::new(over_map, over.span));
                continue;
            }
            base = merge_maps(base, over_map, path)?;
            let node = Node::new(base.clone(), span);
            match find(&merged, base.get("subnet")) {
                Some(position) => merged[position] = node,
                None => merged.push(node),
            }
        }
    }
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{json, out::Out, yaml};

    fn merged(base: &str, over: &str) -> String {
        let read = |text: &str| yaml::read(text, 1).unwrap().remove(0).node;
        let node = merge(read(base), read(over), &Path::root()).unwrap();
        json::compact(&Out::from(&node.get("services").unwrap().get("a").unwrap().value))
    }

    #[test]
    fn merges_services() {
        let cases = [
            ("{image: x, tty: true}", "{image: y}", r#"{"image":"y","tty":true}"#),
            (
                "{environment: [A=1, B=2]}",
                "{environment: {B: 3, C: }}",
                r#"{"environment":["A=1","B=3","C"]}"#,
            ),
            ("{command: [a, b]}", "{command: c}", r#"{"command":"c"}"#),
            ("{ports: [80, 81]}", "{ports: [81, 82]}", r#"{"ports":[80,81,82]}"#),
            ("{build: x}", "{build: {target: t}}", r#"{"build":{"context":"x","target":"t"}}"#),
            (
                "{networks: [n]}",
                "{networks: {m: {priority: 1}}}",
                r#"{"networks":{"m":{"priority":1},"n":null}}"#,
            ),
            ("{dns: 1.1.1.1}", "{dns: [8.8.8.8]}", r#"{"dns":["1.1.1.1","8.8.8.8"]}"#),
            (
                "{logging: {driver: a, options: {x: 1}}}",
                "{logging: {driver: b}}",
                r#"{"logging":{"driver":"b"}}"#,
            ),
            (
                "{logging: {options: {x: 1}}}",
                "{logging: {driver: b}}",
                r#"{"logging":{"driver":"b","options":{"x":1}}}"#,
            ),
            ("{user: a}", "{user: }", r#"{"user":"a"}"#),
        ];
        for (base, over, expected) in cases {
            let text = |service: &str| format!("services: {{a: {service}}}");
            assert_eq!(merged(&text(base), &text(over)), expected);
        }
    }
}
