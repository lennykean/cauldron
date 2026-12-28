//! Everything that the engine knows about an object: as JSON, or through a template.

use crate::cli::Cli;
use crate::engine::id;
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::format;
use crate::go::schema;
use crate::go::template::Options;
use crate::go::value::Value;
use crate::http::Query;
use crate::json::{Json, compact, indented};
use crate::names::PRODUCT;
use crate::output::{line, note, show};

/// Prints what `find` returns for each name: the answer of the engine, and the Go type that
/// Docker's client reads it into.
pub fn print(
    names: &[String],
    format: &str,
    mut find: impl FnMut(&str) -> Result<(String, &'static str)>,
) -> Result {
    let template = match format {
        "" | "json" => None,
        format => Some(format::parse(format).map_err(|failure| Failure { code: 64, ..failure })?),
    };
    let mut problems = Vec::new();
    let mut found = Vec::new();
    let mut out = String::new();
    for name in names {
        let (text, kind) = match find(name) {
            Ok(result) => result,
            Err(problem) => {
                problems.push(problem);
                continue;
            }
        };
        let Some(template) = &template else {
            found.push(text);
            continue;
        };
        let json: Json = serde_json::from_str(&text)
            .map_err(|error| format!("unable to read inspect data: {error}"))?;
        let mut part = String::new();
        let mut result = template.run(&schema::typed(&json, kind), Options::default(), &mut part);
        if result.is_err() {
            // The fields as the engine names them. Some have another name in Go.
            part.clear();
            let options = Options { strict: true, ..Options::default() };
            result = template.run(&Value::from_json(&json), options, &mut part);
        }
        match result {
            Ok(()) => out += &(part + "\n"),
            Err(problem) => {
                problems.push(Failure::new(format!("template parsing error: {problem}")));
            }
        }
    }
    if template.is_some() {
        show(if out.is_empty() { "\n" } else { &out });
    } else if found.is_empty() {
        line("[]");
    } else {
        let all = format!("[{}]", found.join(","));
        line(if format == "json" { compact(&all) } else { indented(&all, "    ") });
    }
    Failure::all(problems)
}

fn container(cli: &Cli, name: &str, size: bool) -> Result<(String, &'static str)> {
    let path = format!("/containers/{}/json", id("container", name)?);
    let text = cli.engine()?.read_text(&path, &Query::new().flag("size", size))?;
    Ok((text, "container.InspectResponse"))
}

pub fn containers(cli: &Cli, flags: &Flags) -> Result {
    print(&flags.args, flags.text("format"), |name| container(cli, name, flags.on("size")))
}

/// Finds out itself what kind of object a name belongs to.
pub fn any(cli: &Cli, flags: &Flags) -> Result {
    const KINDS: &str = "must be one of \"config\", \"container\", \"image\", \"network\", \"node\", \"plugin\", \"secret\", \"service\", \"task\", \"volume\"";
    let kind = flags.text("type");
    if flags.changed("type") {
        if kind.is_empty() {
            return Err(format!("type is empty: {KINDS}").into());
        }
        if !KINDS.contains(&format!("\"{kind}\"")) {
            return Err(format!("unknown type: \"{kind}\": {KINDS}").into());
        }
        if !matches!(kind, "container" | "image" | "network" | "volume") {
            return Err(format!("{PRODUCT} has no objects of the type \"{kind}\"").into());
        }
    }
    let size = flags.on("size");
    print(&flags.args, flags.text("format"), |name| {
        let read = |path: String, type_name| {
            Ok((cli.engine()?.read_text(&path, &Query::new())?, type_name))
        };
        for this in ["container", "image", "network", "volume"] {
            if !kind.is_empty() && kind != this {
                continue;
            }
            let name = id(this, name)?;
            let found = match this {
                "container" => container(cli, &name, size),
                "image" => read(format!("/images/{name}/json"), "image.InspectResponse"),
                "network" => read(format!("/networks/{name}"), "network.Inspect"),
                _ => read(format!("/volumes/{name}"), "volume.Volume"),
            };
            match found {
                Err(problem) if kind.is_empty() && problem.is_not_found() => continue,
                Err(problem) => return Err(problem),
                Ok(found) => {
                    if size && this != "container" {
                        note(format!("WARNING: --size ignored for {this}"));
                    }
                    return Ok(found);
                }
            }
        }
        Err(format!("error: no such object: {name}").into())
    })
}
