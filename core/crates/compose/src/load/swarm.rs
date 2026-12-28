//! Fields that only have an effect in a Swarm. Docker Compose ignores them with a warning, too.

use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Node, Value};

const IGNORED: [(&str, &str); 10] = [
    ("services.*.deploy.mode", "deploy.mode is only honored in Swarm mode"),
    ("services.*.deploy.labels", "deploy.labels are only applied to Swarm services"),
    (
        "services.*.deploy.update_config",
        "deploy.update_config only applies to rolling updates in Swarm mode",
    ),
    (
        "services.*.deploy.rollback_config",
        "deploy.rollback_config only applies to rolling updates in Swarm mode",
    ),
    (
        "services.*.deploy.endpoint_mode",
        "deploy.endpoint_mode only applies to Swarm's routing mesh",
    ),
    ("services.*.deploy.placement", "deploy.placement is only honored by the Swarm scheduler"),
    (
        "services.*.credential_spec",
        "credential_spec is only supported when running Windows containers under Swarm",
    ),
    ("configs.*.labels", "configs[].labels are only applied to Swarm config objects"),
    ("secrets.*.driver_opts", "secrets[].driver_opts is only honored by Swarm secret drivers"),
    ("secrets.*.labels", "secrets[].labels are only applied to Swarm secret objects"),
];

/// Warns about each of these fields in a model.
pub fn warnings(model: &Node) -> Vec<Problem> {
    let mut found = Vec::new();
    look(model, &Path::root(), &mut found);
    found
}

fn look(node: &Node, path: &Path, found: &mut Vec<Problem>) {
    let mut warn = |reason: &str| {
        let place = match path.steps() {
            [_, crate::path::Step::Key(service), rest @ ..]
                if path.starts_with(&Path::of("services")) =>
            {
                format!("service {service:?}: {}", Path::from(rest.to_vec()))
            }
            _ => path.to_string(),
        };
        let problem = Problem::warning(format!("{place}: {reason}"));
        found.push(problem.at(node.span).field(path));
    };
    if let Some((_, reason)) = IGNORED.iter().find(|(pattern, _)| path.matches(pattern)) {
        return warn(reason);
    }
    if path.matches("services.*.ports.[]") {
        if node.text_of("mode") == Some("host") {
            warn("ports[].mode: host is only honored by the Swarm routing mesh");
        }
        return;
    }
    if path.matches("services.*.volumes.[]") {
        if node.text_of("type") == Some("cluster") {
            warn("volumes[].type: cluster (CSI) volumes are only supported in Swarm mode");
        }
        return;
    }
    match &node.value {
        Value::Map(map) => {
            for (key, node) in map.iter().filter(|(key, _)| !key.starts_with("x-")) {
                look(node, &path.key(key), found);
            }
        }
        Value::List(list) => {
            for (index, node) in list.iter().enumerate() {
                look(node, &path.item(index), found);
            }
        }
        _ => {}
    }
}
