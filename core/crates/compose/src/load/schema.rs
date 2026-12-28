//! Checks a model against the schema of the Compose specification.
//!
//! `schema/compose-spec.json` comes from compose-go 2.17.0 (Apache License 2.0), without the parts
//! that only describe. This knows the parts of JSON Schema that the file uses.
//!
//! `schema/cauldron.json` has the words that only a `.cauldron` file knows.

use crate::path::{Path, Step};
use crate::problem::{MOST_PROBLEMS, Problem, Result};
use crate::room::{Deadline, TOO_SLOW};
use crate::value::{Map, Node, Span, Value};
use regex_lite::Regex;
use serde_json::Value as Json;
use std::cell::RefCell;
use std::collections::HashMap;

struct Schema {
    root: Json,
    patterns: RefCell<HashMap<String, Regex>>,
}

thread_local! {
    static COMPOSE: Schema = Schema::read(include_str!("../../schema/compose-spec.json"));
    static CAULDRON: Schema = Schema::read(include_str!("../../schema/cauldron.json"));
}

/// All places where the model does not have the right form.
#[cfg(test)]
pub fn check(model: &Node) -> Vec<Problem> {
    COMPOSE.with(|schema| schema.problems(model, None)).expect("no deadline")
}

/// Like [`check`], stopping if `deadline` is reached.
pub fn check_until(model: &Node, deadline: Option<&Deadline>) -> Result<Vec<Problem>> {
    COMPOSE.with(|schema| schema.problems(model, deadline))
}

/// The same for the words that Compose does not know, stopping if `deadline` is reached.
pub fn check_cauldron(document: &Node, deadline: Option<&Deadline>) -> Result<Vec<Problem>> {
    CAULDRON.with(|schema| schema.problems(document, deadline))
}

struct Failure {
    path: Path,
    /// What would have been right, if only the type of the value is wrong.
    wanted: Vec<String>,
    message: String,
    span: Span,
}

impl Failure {
    fn into_problem(self) -> Problem {
        let place = self.path.to_string();
        let steps = self.path.steps().iter().map(|step| match step {
            Step::Key(key) => key.clone(),
            Step::Item(index) => index.to_string(),
        });
        let full_place = steps.collect::<Vec<_>>().join(".");
        let (message, full) = if self.wanted.is_empty() {
            (self.message.clone(), self.message.replace(ONE_OF, &format!("value {ONE_OF}")))
        } else {
            let full = format!("must be a {}", in_full(&self.wanted));
            (format!("must be {}", one_of(self.wanted)), full)
        };
        Problem::error(format!("{place} {message}").trim_start())
            .in_full(format!("{full_place} {full}"))
            .at(self.span)
            .field(&self.path)
    }
}

const ONE_OF: &str = "must be one of ";

/// The same in the words of Docker Compose: `array, mapping or string`.
fn in_full(types: &[String]) -> String {
    let name = |name: &String| if name == "object" { "mapping".into() } else { name.clone() };
    let mut names: Vec<String> = types.iter().map(name).collect();
    names.sort();
    names.dedup();
    list(names)
}

fn list(mut names: Vec<String>) -> String {
    let last = names.pop().unwrap_or_default();
    if names.is_empty() { last } else { format!("{} or {last}", names.join(", ")) }
}

/// `a string`, or `an array, a mapping or a string`.
fn one_of(types: Vec<String>) -> String {
    let mut names: Vec<_> = types
        .iter()
        .map(|name| match name.as_str() {
            "object" => "a mapping".into(),
            "null" => "null".into(),
            "array" | "integer" => format!("an {name}"),
            _ => format!("a {name}"),
        })
        .collect();
    names.sort_by_key(|name: &String| {
        name.trim_start_matches("an ").trim_start_matches("a ").to_string()
    });
    names.dedup();
    list(names)
}

fn has_type(value: &Value, name: &str) -> bool {
    match value {
        Value::Null => name == "null",
        Value::Bool(_) => name == "boolean",
        Value::Int(_) | Value::Big(_) => matches!(name, "integer" | "number"),
        Value::Float(value) => name == "number" || (name == "integer" && value.fract() == 0.0),
        Value::Text(_) | Value::Date(_) => name == "string",
        Value::List(_) => name == "array",
        Value::Map(_) => name == "object",
    }
}

fn strings(json: &Json) -> Vec<String> {
    match json {
        Json::String(text) => vec![text.clone()],
        Json::Array(list) => list.iter().filter_map(Json::as_str).map(String::from).collect(),
        _ => Vec::new(),
    }
}

impl Schema {
    fn read(text: &str) -> Schema {
        let root = serde_json::from_str(text).expect("the schema is not JSON");
        Schema { root, patterns: RefCell::default() }
    }

    fn problems(&self, model: &Node, deadline: Option<&Deadline>) -> Result<Vec<Problem>> {
        let mut failures = Vec::new();
        self.check(&self.root, model, model.span, &Path::root(), &mut failures, deadline);
        if deadline.is_some_and(Deadline::is_over) {
            return Err(TOO_SLOW.into());
        }
        let mut problems: Vec<Problem> = Vec::new();
        for problem in failures.into_iter().map(Failure::into_problem) {
            // Several parts of the schema can say the same about one place.
            if !problems.contains(&problem) {
                problems.push(problem);
            }
        }
        Ok(problems)
    }

    fn matches(&self, pattern: &str, text: &str) -> bool {
        let mut patterns = self.patterns.borrow_mut();
        let regex = patterns
            .entry(pattern.into())
            .or_insert_with(|| Regex::new(pattern).expect("the schema has a wrong pattern"));
        regex.is_match(text)
    }

    fn resolve<'a>(&'a self, reference: &str) -> &'a Json {
        let pointer = reference.trim_start_matches('#');
        self.root.pointer(pointer).expect("the schema refers to something that it does not have")
    }

    /// `key` is where the name of this value is written.
    fn check(
        &self,
        schema: &Json,
        node: &Node,
        key: Span,
        path: &Path,
        failures: &mut Vec<Failure>,
        deadline: Option<&Deadline>,
    ) {
        if failures.len() >= MOST_PROBLEMS
            || deadline.is_some_and(|deadline| deadline.step().is_err())
        {
            return;
        }
        // Nothing is written there if a value is missing, so its name has to do.
        let span = if node.is_null() { key } else { node.span };
        let mut fail = |message: String| {
            failures.push(Failure { path: path.clone(), wanted: Vec::new(), message, span });
        };
        if let Some(types) = schema.get("type").map(strings)
            && !types.iter().any(|name| has_type(&node.value, name))
        {
            let message = String::new();
            failures.push(Failure { path: path.clone(), wanted: types, message, span });
            return;
        }
        if let Some(values) = schema.get("enum").map(strings)
            && !values.iter().any(|value| node.text() == Some(value))
        {
            let values: Vec<_> = values.iter().map(|value| format!("'{value}'")).collect();
            let must = if values.len() > 1 { ONE_OF } else { "must be " };
            fail(format!("{must}{}", values.join(", ")));
        }
        if let (Some(pattern), Some(text)) =
            (schema.get("pattern").and_then(Json::as_str), node.text())
            && !self.matches(pattern, text)
        {
            fail(format!("'{text}' does not match pattern '{pattern}'"));
        }
        let number = match &node.value {
            Value::Int(value) => Some(*value as f64),
            Value::Big(value) => Some(*value as f64),
            Value::Float(value) => Some(*value),
            _ => None,
        };
        if let Some(number) = number {
            let limit = |name: &str| schema.get(name).and_then(Json::as_f64);
            if let Some(limit) = limit("minimum").filter(|limit| number < *limit) {
                fail(format!("must be greater than or equal to {limit}"));
            }
            if let Some(limit) = limit("maximum").filter(|limit| number > *limit) {
                fail(format!("must be less than or equal to {limit}"));
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Json::as_str) {
            self.check(self.resolve(reference), node, key, path, failures, deadline);
        }
        for part in schema.get("allOf").and_then(Json::as_array).into_iter().flatten() {
            self.check(part, node, key, path, failures, deadline);
        }
        for name in ["oneOf", "anyOf"] {
            if let Some(choices) = schema.get(name).and_then(Json::as_array) {
                self.check_choices(choices, node, key, path, failures, deadline);
            }
        }
        match &node.value {
            Value::List(list) => self.check_list(schema, list, path, failures, deadline),
            Value::Map(map) => self.check_map(schema, map, span, path, failures, deadline),
            _ => {}
        }
    }

    /// One of the choices has to fit. If none does, this reports the one that comes closest.
    fn check_choices(
        &self,
        choices: &[Json],
        node: &Node,
        key: Span,
        path: &Path,
        failures: &mut Vec<Failure>,
        deadline: Option<&Deadline>,
    ) {
        let mut wanted = Vec::new();
        let mut closest: Option<Vec<Failure>> = None;
        let depth = |failures: &[Failure]| {
            failures.iter().map(|failure| failure.path.steps().len()).max().unwrap_or(0)
        };
        for choice in choices {
            if deadline.is_some_and(Deadline::is_over) {
                return;
            }
            let mut found = Vec::new();
            self.check(choice, node, key, path, &mut found, deadline);
            // If the deadline expired mid-choice, `found` stays empty and we return early;
            // `problems()` checks `deadline.is_over()` at the end and discards everything.
            if found.is_empty() {
                return;
            }
            if let [only] = found.as_mut_slice()
                && !only.wanted.is_empty()
                && only.path == *path
            {
                wanted.append(&mut only.wanted);
            } else if closest.as_ref().is_none_or(|best| depth(&found) > depth(best)) {
                closest = Some(found);
            }
        }
        match closest {
            Some(found) => failures.extend(found),
            None => {
                let span = if node.is_null() { key } else { node.span };
                let message = String::new();
                failures.push(Failure { path: path.clone(), wanted, message, span });
            }
        }
    }

    fn check_list(
        &self,
        schema: &Json,
        list: &[Node],
        path: &Path,
        failures: &mut Vec<Failure>,
        deadline: Option<&Deadline>,
    ) {
        if let Some(items) = schema.get("items") {
            for (index, item) in list.iter().enumerate() {
                if deadline.is_some_and(|deadline| deadline.step().is_err()) {
                    return;
                }
                self.check(items, item, item.span, &path.item(index), failures, deadline);
            }
        }
        if schema.get("uniqueItems") == Some(&Json::Bool(true)) {
            let mut known = HashMap::new();
            for (index, item) in list.iter().enumerate() {
                if deadline.is_some_and(|deadline| deadline.step().is_err()) {
                    return;
                }
                let first = *known.entry(item).or_insert(index);
                if first < index && failures.len() < MOST_PROBLEMS {
                    let message = format!("is the same as item {first}");
                    let path = path.item(index);
                    let wanted = Vec::new();
                    failures.push(Failure { path, wanted, message, span: item.span });
                }
            }
        }
    }

    fn check_map(
        &self,
        schema: &Json,
        map: &Map,
        span: Span,
        path: &Path,
        failures: &mut Vec<Failure>,
        deadline: Option<&Deadline>,
    ) {
        for name in schema.get("required").map(strings).unwrap_or_default() {
            if !map.contains(&name) {
                let message = format!("missing property '{name}'");
                failures.push(Failure { path: path.clone(), wanted: Vec::new(), message, span });
            }
        }
        for (name, node) in map.iter() {
            if deadline.is_some_and(|deadline| deadline.step().is_err()) {
                return;
            }
            let key = map.key_span(name);
            for schema in self.schemas_for(schema, name) {
                self.check(schema, node, key, &path.key(name), failures, deadline);
            }
        }
        let is_closed = |name: &str| schema.get(name) == Some(&Json::Bool(false));
        if !is_closed("additionalProperties") && !is_closed("unevaluatedProperties") {
            if let Some(others @ Json::Object(_)) = schema.get("additionalProperties") {
                for (name, node) in map.iter() {
                    if deadline.is_some_and(|deadline| deadline.step().is_err()) {
                        return;
                    }
                    if self.schemas_for(schema, name).is_empty() {
                        self.check(
                            others,
                            node,
                            map.key_span(name),
                            &path.key(name),
                            failures,
                            deadline,
                        );
                    }
                }
            }
            return;
        }
        let mut known = Vec::new();
        self.names(schema, is_closed("unevaluatedProperties"), &mut known);
        for name in map.keys() {
            if failures.len() >= MOST_PROBLEMS
                || deadline.is_some_and(|deadline| deadline.step().is_err())
            {
                return;
            }
            let is_known = known.iter().any(|known| match known {
                Name::Exactly(known) => *known == name,
                Name::Like(pattern) => self.matches(pattern, name),
            });
            if is_known {
                continue;
            }
            let message = match similar(name, &known) {
                Some(better) => {
                    format!("additional properties '{name}' not allowed, did you mean '{better}'?")
                }
                None => format!("additional properties '{name}' not allowed"),
            };
            let (path, wanted) = (path.clone(), Vec::new());
            failures.push(Failure { path, wanted, message, span: map.key_span(name) });
        }
    }

    fn schemas_for<'a>(&self, schema: &'a Json, name: &str) -> Vec<&'a Json> {
        let mut found: Vec<&Json> =
            schema.get("properties").and_then(|names| names.get(name)).into_iter().collect();
        for (pattern, schema) in object(schema.get("patternProperties")) {
            if self.matches(pattern, name) {
                found.push(schema);
            }
        }
        found
    }

    /// The names that a map can have. With `all`, also those from the parts of the schema.
    fn names<'a>(&'a self, schema: &'a Json, all: bool, names: &mut Vec<Name<'a>>) {
        names.extend(object(schema.get("properties")).map(|(name, _)| Name::Exactly(name)));
        names.extend(object(schema.get("patternProperties")).map(|(name, _)| Name::Like(name)));
        if !all {
            return;
        }
        if let Some(reference) = schema.get("$ref").and_then(Json::as_str) {
            self.names(self.resolve(reference), true, names);
        }
        for part in schema.get("allOf").and_then(Json::as_array).into_iter().flatten() {
            self.names(part, true, names);
        }
    }
}

enum Name<'a> {
    Exactly(&'a str),
    Like(&'a str),
}

fn object(json: Option<&Json>) -> impl Iterator<Item = (&String, &Json)> {
    json.and_then(Json::as_object).into_iter().flatten()
}

/// The known name that somebody has probably meant.
fn similar<'a>(name: &str, known: &[Name<'a>]) -> Option<&'a str> {
    let most = if name.len() < 5 { 1 } else { 2 };
    let length = name.chars().count();
    let known = known.iter().filter_map(|known| match known {
        // It takes at least as many changes, and long names take a lot of time.
        Name::Exactly(known) if length.abs_diff(known.len()) > most => None,
        Name::Exactly(known) => Some((distance(name, known), *known)),
        Name::Like(_) => None,
    });
    known.min().filter(|(distance, _)| *distance <= most).map(|(_, known)| known)
}

/// How many letters have to change to get from one text to the other.
fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, a) in a.chars().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, b) in b.iter().enumerate() {
            let changed = diagonal + usize::from(a != *b);
            diagonal = row[j + 1];
            row[j + 1] = changed.min(row[j] + 1).min(diagonal + 1);
        }
    }
    row[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::yaml;

    fn messages(service: &str) -> Vec<String> {
        let text = format!("services:\n  web:\n    {service}\n");
        let node = yaml::read(&text, 1).unwrap().remove(0).node;
        check(&node).into_iter().map(|problem| problem.message).collect()
    }

    #[test]
    fn explains_what_is_wrong() {
        let cases: [(&str, &[&str]); 15] = [
            ("image: x", &[]),
            (
                "{imagee: x, foobar: 1}",
                &[
                    "services.web additional properties 'foobar' not allowed",
                    "services.web additional properties 'imagee' not allowed, did you mean 'image'?",
                ],
            ),
            ("image: 3", &["services.web.image must be a string"]),
            ("ports: 80", &["services.web.ports must be an array"]),
            ("ports: [[80]]", &["services.web.ports[0] must be a mapping, a number or a string"]),
            ("", &["services.web must be a mapping"]),
            ("volumes: [{target: /x}]", &["services.web.volumes[0] missing property 'type'"]),
            (
                "depends_on: {db: {condition: x}}",
                &["services.web.depends_on.db.condition must be one of 'service_started', \
                   'service_healthy', 'service_completed_successfully'"],
            ),
            (
                "environment: {a: [1]}",
                &["services.web.environment.a must be a boolean, null, a number or a string"],
            ),
            (
                "healthcheck: {foo: 1}",
                &["services.web.healthcheck additional properties 'foo' not allowed"],
            ),
            ("cap_add: [A, B, A]", &["services.web.cap_add[2] is the same as item 0"]),
            (
                "pull_policy: foo",
                &["services.web.pull_policy 'foo' does not match pattern '^(always|never|build|\
                   if_not_present|missing|refresh|daily|weekly|every_([0-9]+[wdhms])+)$'"],
            ),
            (
                "oom_score_adj: 5000",
                &["services.web.oom_score_adj must be less than or equal to 1000"],
            ),
            ("scale: 1.0", &[]),
            ("x-foo: 1", &[]),
        ];
        for (service, expected) in cases {
            assert_eq!(messages(service), expected, "{service}");
        }
    }

    #[test]
    fn uses_the_words_of_docker_compose_for_a_terminal() {
        let cases = [
            (
                "{services: {web: {ports: [[80]]}}}",
                "services.web.ports.0 must be a mapping, number or string",
            ),
            ("{services: {web: {ports: 80}}}", "services.web.ports must be a array"),
            (
                "{services: {web: {cgroup: x}}}",
                "services.web.cgroup value must be one of 'host', 'private'",
            ),
            ("{foobar: 1}", " additional properties 'foobar' not allowed"),
        ];
        for (text, expected) in cases {
            let node = yaml::read(text, 1).unwrap().remove(0).node;
            assert_eq!(check(&node)[0].text(), expected);
        }
        let node = yaml::read("{foobar: 1}", 1).unwrap().remove(0).node;
        assert_eq!(check(&node)[0].message, "additional properties 'foobar' not allowed");
    }

    #[test]
    fn knows_where() {
        let text = "services:\n  db:\n    imag: x\n  web:\n    ports: 80\n";
        let node = yaml::read(text, 1).unwrap().remove(0).node;
        let problems = check(&node);
        let lines: Vec<_> = problems.iter().map(|p| p.span.unwrap().start.line).collect();
        assert_eq!(lines, [3, 5]);
    }
}
