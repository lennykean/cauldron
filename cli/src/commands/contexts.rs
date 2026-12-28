//! The default context is the endpoint selected by the client. No daemon has to be running.

use crate::cli::{Cli, DEFAULT_CONTEXT};
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::value::Object;
use crate::inspect;
use crate::output::{line, note};
use serde_json::json;

const TITLES: Titles = &[
    ("Name", "NAME"),
    ("Description", "DESCRIPTION"),
    ("DockerEndpoint", "DOCKER ENDPOINT"),
    ("Error", "ERROR"),
];

pub fn show(cli: &Cli, _flags: &Flags) -> Result {
    cli.engine()?;
    line(DEFAULT_CONTEXT);
    Ok(())
}

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let endpoint = &cli.engine()?.host;
    let format = match flags.text("format") {
        _ if flags.on("quiet") => "{{.Name}}",
        "" | "table" => {
            "table {{.Name}}{{if .Current}} *{{end}}\t{{.Description}}\t{{.DockerEndpoint}}\t{{.Error}}"
        }
        other => other,
    };
    let row = Object::row(
        "*formatter.clientContextContext",
        vec![
            ("Name", DEFAULT_CONTEXT.into()),
            ("Current", true.into()),
            ("Description", "Current DOCKER_HOST based configuration".into()),
            ("DockerEndpoint", endpoint.as_str().into()),
            ("Error", "".into()),
        ],
    );
    format::print(format, TITLES, vec![row])?;
    if std::env::var("DOCKER_HOST").is_ok_and(|host| !host.is_empty()) {
        note(
            "Warning: DOCKER_HOST environment variable overrides the active context. To use a \
            context, either set the global --context flag, or unset DOCKER_HOST environment variable.",
        );
    }
    Ok(())
}

/// Programs ask this for the address of the engine.
pub fn inspect(cli: &Cli, flags: &Flags) -> Result {
    const IN_MEMORY: &str = "\\u003cIN MEMORY\\u003e";
    let endpoint = json!(cli.engine()?.host);
    let context = format!(
        r#"{{"Name":"{DEFAULT_CONTEXT}","Metadata":{{}},"Endpoints":{{"docker":{{"Host":{endpoint},"SkipTLSVerify":false}}}},"TLSMaterial":{{}},"Storage":{{"MetadataPath":"{IN_MEMORY}","TLSPath":"{IN_MEMORY}"}}}}"#
    );
    let current = [DEFAULT_CONTEXT.to_owned()];
    let names = if flags.args.is_empty() { &current[..] } else { &flags.args };
    inspect::print(names, flags.text("format"), |name| match name {
        DEFAULT_CONTEXT => Ok((context.clone(), "any")),
        _ => Err(Failure::new(format!("context \"{name}\": context not found"))),
    })
}
