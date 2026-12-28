//! What belongs to the person, and which project may use it. Never the secrets themselves: the engine
//! gives them to nobody. `docs/logins.md` has the rules.

use super::containers::age;
use crate::cli::Cli;
use crate::engine::json;
use crate::failure::Result;
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::value::Object;
use crate::http::Query;
use crate::json::{Get, Json};
use crate::output::note;

const TITLES: Titles = &[
    ("ID", "ID"),
    ("Kind", "KIND"),
    ("Name", "NAME"),
    ("For", "FOR"),
    ("Projects", "PROJECTS"),
    ("UsedSince", "USED"),
];

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let list = json(cli.engine()?.own("GET", "logins", &Query::new(), &[], None)?)?;
    let format = match flags.text("format") {
        _ if flags.on("quiet") => "{{.ID}}",
        "" | "table" => "table {{.Kind}}\t{{.Name}}\t{{.For}}\t{{.Projects}}\t{{.UsedSince}}",
        own => own,
    };
    match list.text("lock") {
        "closed" => note("They are locked. The window of Cauldron asks for the key."),
        "lost" => note("Cauldron cannot open them any more."),
        _ => {}
    }
    format::print(format, TITLES, list.list("logins").iter().map(row).collect())
}

fn row(login: &Json) -> Object {
    let kind = match login.text("kind") {
        "git" => "Git",
        "registry" => "registry",
        "ssh" => "SSH key",
        "variable" => "variable",
        "file" => "file",
        other => other,
    };
    let name = match login.text("name").strip_prefix("/root") {
        Some(rest) if rest.starts_with('/') => format!("~{rest}"),
        _ => login.text("name").into(),
    };
    let place = match (login.text("site"), login.text("repository")) {
        (site, "") => site.into(),
        (site, repository) => format!("{site}/{repository}"),
    };
    // One project can have several permissions, such as for two repositories.
    let permissions = login.list("permissions").iter();
    let mut projects: Vec<&str> = permissions.map(|it| it.at("project").text("name")).collect();
    projects.sort_unstable();
    projects.dedup();
    let projects = match login.flag("isSecret") {
        true => projects.join(", "),
        false => "all".into(),
    };
    let used = login.at("used").int("time");
    let used = if used > 0 { format!("{} ago", age(used / 1000)) } else { String::new() };
    Object::row(
        "*formatter.loginContext",
        vec![
            ("ID", login.text("id").into()),
            ("Kind", kind.into()),
            ("Name", name.into()),
            ("For", place.into()),
            ("Projects", projects.into()),
            ("UsedSince", used.into()),
        ],
    )
}
