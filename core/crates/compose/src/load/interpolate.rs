//! Puts the values of variables into a file, and gives the results the types that fields need.

use crate::env_file::{not_set, required};
use crate::path::Path;
use crate::problem::{MOST_PROBLEMS, Problem};
use crate::template::{Failure, Lookup, substitute};
use crate::value::{Node, Value};
use crate::yaml;
use std::collections::BTreeSet;

#[derive(Clone, Copy)]
enum Cast {
    Boolean,
    Integer,
    Number,
    Mask,
}

/// Fields of services and jobs that are not texts. Variables only give texts.
const CONTAINER_FIELDS: [(&str, Cast); 21] = [
    ("cpu_count", Cast::Integer),
    ("cpu_percent", Cast::Number),
    ("cpu_period", Cast::Integer),
    ("cpu_quota", Cast::Integer),
    ("cpu_rt_period", Cast::Integer),
    ("cpu_rt_runtime", Cast::Integer),
    ("cpus", Cast::Number),
    ("cpu_shares", Cast::Integer),
    ("init", Cast::Boolean),
    ("networks.*.use_service_name_alias", Cast::Boolean),
    ("oom_kill_disable", Cast::Boolean),
    ("oom_score_adj", Cast::Integer),
    ("pids_limit", Cast::Integer),
    ("privileged", Cast::Boolean),
    ("read_only", Cast::Boolean),
    ("umask", Cast::Mask),
    ("ulimits.*", Cast::Integer),
    ("ulimits.*.hard", Cast::Integer),
    ("ulimits.*.soft", Cast::Integer),
    ("volumes.[].read_only", Cast::Boolean),
    ("volumes.[].volume.nocopy", Cast::Boolean),
];

const WORKLOAD_FIELDS: [(&str, Cast); 7] = [
    ("depends_on.*.required", Cast::Boolean),
    ("depends_on.*.restart", Cast::Boolean),
    ("healthcheck.retries", Cast::Integer),
    ("healthcheck.disable", Cast::Boolean),
    ("ports.[].target", Cast::Integer),
    ("stdin_open", Cast::Boolean),
    ("tty", Cast::Boolean),
];

const SERVICE_FIELDS: [(&str, Cast); 8] = [
    ("deploy.replicas", Cast::Integer),
    ("deploy.update_config.parallelism", Cast::Integer),
    ("deploy.update_config.max_failure_ratio", Cast::Number),
    ("deploy.rollback_config.parallelism", Cast::Integer),
    ("deploy.rollback_config.max_failure_ratio", Cast::Number),
    ("deploy.restart_policy.max_attempts", Cast::Integer),
    ("deploy.placement.max_replicas_per_node", Cast::Integer),
    ("scale", Cast::Integer),
];

const RESOURCE_FIELDS: [(&str, Cast); 8] = [
    ("networks.*.external", Cast::Boolean),
    ("networks.*.internal", Cast::Boolean),
    ("networks.*.attachable", Cast::Boolean),
    ("networks.*.enable_ipv4", Cast::Boolean),
    ("networks.*.enable_ipv6", Cast::Boolean),
    ("volumes.*.external", Cast::Boolean),
    ("secrets.*.external", Cast::Boolean),
    ("configs.*.external", Cast::Boolean),
];

fn cast_for(path: &Path) -> Option<Cast> {
    let fields = |prefix: &str, fields: &[(&str, Cast)]| {
        let mut fields = fields.iter();
        fields.find(|(field, _)| path.matches(&format!("{prefix}{field}"))).map(|(_, cast)| *cast)
    };
    let kind = match path.steps().first()? {
        crate::path::Step::Key(kind) => kind.as_str(),
        _ => return None,
    };
    match kind {
        "services" => fields("services.*.", &CONTAINER_FIELDS)
            .or_else(|| fields("services.*.", &WORKLOAD_FIELDS))
            .or_else(|| fields("services.*.", &SERVICE_FIELDS))
            .or_else(|| fields("services.*.pre_start.*.", &CONTAINER_FIELDS)),
        "jobs" => {
            fields("jobs.*.", &CONTAINER_FIELDS).or_else(|| fields("jobs.*.", &WORKLOAD_FIELDS))
        }
        _ => fields("", &RESOURCE_FIELDS),
    }
}

/// Changes all texts below `node`. Problems with one text do not stop the others.
pub fn interpolate(node: &mut Node, path: &Path, lookup: Lookup, problems: &mut Vec<Problem>) {
    match &mut node.value {
        Value::List(list) => {
            for (index, item) in list.iter_mut().enumerate() {
                interpolate(item, &path.item(index), lookup, problems);
            }
        }
        Value::Map(map) => {
            for (key, value) in map.iter_mut() {
                interpolate(value, &path.key(key), lookup, problems);
            }
        }
        Value::Text(text) => {
            let mut missing = Vec::new();
            let result = substitute(text, lookup, &mut missing);
            let mut known = BTreeSet::new();
            for name in missing.iter().filter(|name| known.insert(*name)) {
                if problems.len() < MOST_PROBLEMS {
                    problems.push(not_set(name).at(node.span).field(path));
                }
            }
            let result = result.map_err(|failure| match failure {
                Failure::Invalid => format!(
                    "invalid interpolation format for {path}.\n\
                     You may need to escape any $ with another $.\n{text}"
                ),
                Failure::Required { variable, reason } => {
                    format!("error while interpolating {path}: {}", required(&variable, &reason))
                }
            });
            let result = result.and_then(|text| match cast_for(path) {
                None => Ok(Value::Text(text)),
                Some(cast) => {
                    if let Some(better) = old_boolean(cast, &text) {
                        let message = format!(
                            "{text:?} for boolean is not supported by YAML 1.2, please use `{better}`"
                        );
                        problems.push(Problem::warning(message).at(node.span).field(path));
                    }
                    cast_to(cast, &text).map_err(|error| {
                        format!(
                            "error while interpolating {path}: failed to cast to expected type: \
                             {error}"
                        )
                    })
                }
            });
            match result {
                Ok(value) => node.value = value,
                Err(message) => problems.push(Problem::error(message).at(node.span).field(path)),
            }
        }
        _ => {}
    }
}

fn old_boolean(cast: Cast, text: &str) -> Option<bool> {
    match (cast, text.to_lowercase().as_str()) {
        (Cast::Boolean, "y" | "yes" | "on") => Some(true),
        (Cast::Boolean, "n" | "no" | "off") => Some(false),
        _ => None,
    }
}

fn cast_to(cast: Cast, text: &str) -> std::result::Result<Value, String> {
    let value = match cast {
        Cast::Boolean => match text.to_lowercase().as_str() {
            "true" | "y" | "yes" | "on" => Some(Value::Bool(true)),
            "false" | "n" | "no" | "off" => Some(Value::Bool(false)),
            _ => return Err(format!("invalid boolean: {text}")),
        },
        Cast::Integer => text.parse().ok().map(Value::Int),
        Cast::Number => text.parse().ok().map(Value::Float),
        Cast::Mask => yaml::integer(text),
    };
    value.ok_or_else(|| format!("invalid number: {text:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_values_their_types() {
        let text = "services:\n  web:\n    image: ${IMAGE}\n    privileged: \"${ON:-true}\"\n    \
            tty: yes\n    scale: ${N}\n    ports:\n    - target: \"80\"\n    cpus: ${X:-many}\n    \
            command: ${\n";
        let mut document = yaml::read(text, 1).unwrap().remove(0);
        let lookup = |name: &str| match name {
            "N" => Some("3".to_string()),
            _ => None,
        };
        let mut problems = Vec::new();
        interpolate(&mut document.node, &Path::root(), &lookup, &mut problems);
        let web = document.node.get("services").unwrap().get("web").unwrap();
        assert_eq!(web.get("privileged").unwrap().value, Value::Bool(true));
        assert_eq!(web.get("scale").unwrap().value, Value::Int(3));
        assert_eq!(
            web.get("ports").unwrap().list().unwrap()[0].get("target").unwrap().value,
            Value::Int(80)
        );
        let messages: Vec<_> = problems
            .iter()
            .map(|p| (p.span.unwrap().start.line, p.message.lines().next().unwrap()))
            .collect();
        assert_eq!(
            messages,
            [
                (10, "invalid interpolation format for services.web.command."),
                (
                    9,
                    "error while interpolating services.web.cpus: failed to cast to expected type: \
                     invalid number: \"many\""
                ),
                (3, "The \"IMAGE\" variable is not set. Defaulting to a blank string."),
                (5, "\"yes\" for boolean is not supported by YAML 1.2, please use `true`"),
            ]
        );
    }
}
