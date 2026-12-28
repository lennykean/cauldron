//! The Go types that Docker's client reads answers into.
//!
//! A template sees these and not the JSON: `{{.State.Health}}` is `<nil>` for a container without a
//! health check, although the answer does not mention it, and `{{json .Config}}` has the fields in
//! Go's order. The types are in `types.txt`, which a script writes.

use super::time::{Local, Time};
use super::value::{Field, List, Map, Object, Value};
use serde_json::Value as Json;
use std::rc::Rc;

const TYPES: &str = include_str!("types.txt");

/// What Docker's client puts around the answers in `version` and `info`.
const OWN: &str = "
cli.Version
  Client cli.Client
  Server *cli.Server

cli.Client
  Platform? *cli.Platform
  Version? string
  APIVersion=ApiVersion? string
  DefaultAPIVersion? string
  GitCommit? string
  GoVersion? string
  Os? string
  Arch? string
  BuildTime? string
  Context string

cli.Platform
  Name? string

cli.Server
  Platform? cli.Platform
  Version string
  APIVersion=ApiVersion string
  MinAPIVersion? string
  Os string
  Arch string
  Components? []system.ComponentVersion
  GitCommit? string
  GoVersion? string
  KernelVersion? string
  Experimental? bool
  BuildTime? string

cli.InfoOfClient
  ServerErrors? []string
  ClientInfo? *cli.ClientInfo
  ClientErrors? []string

cli.ClientInfo
  Debug bool
  Platform? *cli.Platform
  Version? string
  APIVersion=ApiVersion? string
  DefaultAPIVersion? string
  GitCommit? string
  GoVersion? string
  Os? string
  Arch? string
  BuildTime? string
  Context string
  Plugins []any
  Warnings []string
";

/// The JSON as a value of this type, for example `*container.State`.
pub fn typed(json: &Json, kind: &'static str) -> Value {
    if let Some(inner) = kind.strip_prefix('*') {
        return if json.is_null() { Value::Nil } else { typed(json, inner) };
    }
    if let Some(inner) = kind.strip_prefix("[]") {
        let items = json.as_array().into_iter().flatten().map(|item| typed(item, inner)).collect();
        return Value::List(Rc::new(List { items, nil: json.is_null() }));
    }
    if let Some((_, values)) = kind.strip_prefix("map[").and_then(|rest| rest.split_once(']')) {
        let entries = json.as_object().into_iter().flatten();
        let mut entries: Vec<(Rc<str>, Value)> =
            entries.map(|(name, value)| (name.as_str().into(), typed(value, values))).collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        return Value::Map(Rc::new(Map { entries, nil: json.is_null(), values }));
    }
    match kind {
        "string" | "text" => json.as_str().unwrap_or_default().into(),
        "bool" => json.as_bool().unwrap_or_default().into(),
        "int" => json.as_i64().unwrap_or_default().into(),
        "float" => Value::Float(json.as_f64().unwrap_or_default()),
        "duration" => Value::Duration(json.as_i64().unwrap_or_default()),
        "addr" => address(json, "netip.Addr", "invalid IP"),
        "prefix" => address(json, "netip.Prefix", "invalid Prefix"),
        "time" => time(json),
        "any" => Value::from_json(json),
        "struct{}" => Value::object(Object::default()),
        // Everything that is in the first answer, and then what the client knows itself.
        "cli.Info" => {
            let mut all = object(json, "system.Info");
            all.fields.extend(object(json, "cli.InfoOfClient").fields);
            all.type_name = "system.dockerInfo";
            Value::object(all)
        }
        name => Value::object(object(json, name)),
    }
}

/// Addresses that are not there print as words, and are an empty text in JSON.
fn address(json: &Json, type_name: &'static str, missing: &str) -> Value {
    let text = json.as_str().unwrap_or_default();
    Value::object(Object {
        type_name,
        shown: Some(if text.is_empty() { missing } else { text }.into()),
        json: Some(format!("\"{text}\"")),
        is_zero: text.is_empty(),
        ..Object::default()
    })
}

fn time(json: &Json) -> Value {
    let time = json.as_str().and_then(Local::parse).unwrap_or_else(|| Time::ZERO.utc());
    Value::object(Object {
        type_name: "time.Time",
        shown: Some(time.display()),
        json: Some(format!("\"{}\"", time.rfc3339_nano(None))),
        is_zero: time.year == 1,
        ..Object::default()
    })
}

fn object(json: &Json, type_name: &'static str) -> Object {
    let mut lines = TYPES.lines().chain(OWN.lines());
    // A type begins at the start of a line, and an empty line ends it.
    let _ = lines.find(|line| *line == type_name);
    let mut fields = Vec::new();
    let mut part = "";
    for line in lines.take_while(|line| !line.is_empty()) {
        // The fields from here on belong to a structure inside of this one.
        if let Some(name) = line.strip_prefix("  @") {
            part = name;
            continue;
        }
        let Some((name, kind)) = line.trim_start().split_once(' ') else { continue };
        let (name, omit_empty) = match name.strip_suffix('?') {
            Some(name) => (name, true),
            None => (name, false),
        };
        let (name, other) = match name.split_once('=') {
            Some((name, other)) => (name, Some(other)),
            None => (name, None),
        };
        let value = typed(json.get(other.unwrap_or(name)).unwrap_or(&Json::Null), kind);
        fields.push(Field {
            json: other.map(Into::into),
            omit_empty,
            part,
            ..Field::new(name, value)
        });
    }
    Object { type_name, fields, ..Object::default() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::go::template::{Options, Template};
    use serde_json::json;

    fn run(template: &str, kind: &'static str, json: &Json) -> String {
        let mut out = String::new();
        let template = Template::parse(template).unwrap();
        template.run(&typed(json, kind), Options::default(), &mut out).unwrap();
        out
    }

    #[test]
    fn knows_what_the_answer_does_not_mention() {
        let container = json!({
            "Id": "ab", "State": {"Running": true, "ExitCode": 3},
            "Config": {"Healthcheck": {"Interval": 30_000_000_000_i64}},
            "NetworkSettings": {"Ports": {"80/tcp": null}},
        });
        for (template, expected) in [
            ("{{.ID}} {{.State.Running}} {{.State.Paused}}", "ab true false"),
            ("{{.State.Health}}", "<nil>"),
            ("{{.Config.Healthcheck.Interval}}", "30s"),
            ("{{json .Config.Healthcheck}}", r#"{"Interval":30000000000}"#),
            ("{{json .NetworkSettings.Ports}}", r#"{"80/tcp":null}"#),
            ("{{.HostConfig}}", "<nil>"),
            ("{{if .Config.Healthcheck.Timeout}}x{{else}}y{{end}}", "y"),
        ] {
            assert_eq!(run(template, "container.InspectResponse", &container), expected);
        }
    }

    #[test]
    fn every_type_is_described() {
        for line in TYPES.lines().filter(|line| line.starts_with("  ")) {
            let kind = line.rsplit(' ').next().unwrap();
            let kind = kind.trim_start_matches("map[port]").trim_start_matches("map[string]");
            let name = kind.trim_start_matches("map[prefix]").trim_start_matches(['*', '[', ']']);
            if name.contains('.') {
                assert!(TYPES.lines().any(|line| line == name), "{name}");
            }
        }
    }
}
