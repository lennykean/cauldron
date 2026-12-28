//! What Tab offers for `compose`. See `crate::completion`.

use super::Compose;
use crate::completion::Suggestions;
use crate::engine::json;
use crate::failure::Result;
use crate::flags::Flags;
use crate::http::Query;
use crate::json::{Get, Json};
use crate::spec::Flag;
use wci_api::projects;

/// The values that a flag can have. `flags` are those of the command, or those in front of it.
pub fn value(compose: &Compose, flags: &Flags, flag: &Flag) -> Result<Suggestions> {
    let only = |texts: &[&str]| Ok(Suggestions::only(texts.iter().copied()));
    match (flags.path.as_str(), flag.name) {
        ("compose", "file") => Ok(Suggestions::files_with_ending(&["yaml", "yml"])),
        ("compose", "project-directory" | "workdir") => Ok(Suggestions::folders()),
        ("compose", "ansi") => only(&["never", "always", "auto"]),
        ("compose", "progress") => only(&["auto", "tty", "plain", "json", "quiet"]),
        ("compose", "project-name") => {
            let answer = compose.cli.engine()?.own("GET", "projects", &Query::new(), &[], None)?;
            let projects = json(answer)?;
            let projects = projects.as_array().into_iter().flatten();
            Ok(Suggestions::only(projects.map(|project| project.text("name"))))
        }
        ("compose", "profile") => {
            let services = services(compose)?;
            let all = services.iter().flat_map(|service| service.list("profiles"));
            let mut profiles: Vec<&str> = all.filter_map(Json::as_str).collect();
            profiles.sort_unstable();
            profiles.dedup();
            Ok(Suggestions::only(profiles))
        }
        ("compose up", "attach" | "exit-code-from" | "no-attach") => names(compose),
        ("compose down", "rmi") => only(&["local", "all"]),
        ("compose up" | "compose create" | "compose run", "pull") => {
            only(&["always", "missing", "never"])
        }
        ("compose pull", "policy") => only(&["always", "missing"]),
        ("compose config" | "compose convert", "format") => only(&["yaml", "json"]),
        ("compose ps", "status") => {
            only(&["paused", "restarting", "removing", "running", "dead", "created", "exited"])
        }
        (_, "format") => only(&["json", "table"]),
        (_, "env-file" | "env-from-file" | "output" | "environment-file") => {
            Ok(Suggestions::files())
        }
        _ => Ok(Suggestions::nothing()),
    }
}

/// The next argument of a command.
pub fn argument(compose: &Compose, flags: &Flags) -> Result<Suggestions> {
    let most = *crate::spec::range(flags.command.args).end();
    if flags.args.len() >= most {
        return Ok(Suggestions::nothing());
    }
    let is_free = |name: &String| !flags.args.contains(name);
    match (flags.path.as_str(), flags.args.len()) {
        ("compose ls" | "compose version", _) => Ok(Suggestions::nothing()),
        ("compose attach" | "compose commit" | "compose export" | "compose port", 1..) => {
            Ok(Suggestions::nothing())
        }
        ("compose scale", _) => {
            let services = services(compose)?;
            let names = services.iter().map(|service| format!("{}=", service.text("name")));
            Ok(Suggestions::beginnings(names))
        }
        ("compose cp", _) => {
            let services = services(compose)?;
            let names = services.iter().map(|service| format!("{}:", service.text("name")));
            Ok(Suggestions::beginnings(names))
        }
        _ => {
            let services = services(compose)?;
            let names = services.iter().map(|service| service.text("name").to_owned());
            Ok(Suggestions::only(names.filter(is_free)))
        }
    }
}

fn names(compose: &Compose) -> Result<Suggestions> {
    Ok(Suggestions::only(services(compose)?.iter().map(|service| service.text("name"))))
}

/// All services in the files, also those that are switched off or have mistakes.
fn services(compose: &Compose) -> Result<Vec<Json>> {
    let request = projects::Check { project: compose.project()? };
    Ok(json(compose.send("check", &request)?)?.list("services").to_vec())
}
