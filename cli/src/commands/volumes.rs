//! Commands for volumes.

use super::containers::natural_order;
use super::prune::Pruned;
use crate::cli::Cli;
use crate::create::pairs;
use crate::engine::{id, json};
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::units::human_size;
use crate::go::value::Object;
use crate::http::Query;
use crate::inspect;
use crate::json::{Get, Json, json};
use crate::output::line;
use crate::prompt;

pub const TITLES: Titles = &[
    ("ID", "ID"),
    ("Name", "VOLUME NAME"),
    ("Group", "GROUP"),
    ("Driver", "DRIVER"),
    ("Scope", "SCOPE"),
    ("Availability", "AVAILABILITY"),
    ("Mountpoint", "MOUNTPOINT"),
    ("Labels", "LABELS"),
    ("Links", "LINKS"),
    ("Size", "SIZE"),
    ("Status", "STATUS"),
];

pub fn create(cli: &Cli, flags: &Flags) -> Result {
    const CLUSTER: &[&str] =
        &["group", "scope", "sharing", "availability", "type", "limit-bytes", "required-bytes"];
    let mut name = flags.text("name");
    if let Some(argument) = flags.args.first() {
        if !name.is_empty() {
            return Err("conflicting options: cannot specify a volume-name through both --name and as a positional arg".into());
        }
        name = argument;
    }
    if let Some(flag) = CLUSTER.iter().find(|flag| flags.changed(flag)) {
        let product = crate::names::PRODUCT;
        return Err(format!(
            "--{flag} is for volumes of a swarm, and {product} runs on one machine only"
        )
        .into());
    }
    let mut body = json!({
        "Driver": flags.text("driver"),
        "DriverOpts": pairs(flags.list("opt")),
        "Labels": pairs(flags.list("label")),
    });
    if !name.is_empty() {
        body["Name"] = name.into();
    }
    let volume = json(cli.engine()?.post("/volumes/create", &Query::new(), Some(&body))?)?;
    line(volume.text("Name"));
    Ok(())
}

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let filters = Filters::from(flags.list("filter")).json();
    let list = cli.engine()?.read("/volumes", &Query::new().text("filters", &filters))?;
    let mut volumes: Vec<&Json> = list.list("Volumes").iter().collect();
    let quiet = flags.on("quiet");
    let mut format = flags.text("format");
    if flags.on("cluster") {
        volumes.clear();
        format = match quiet {
            true => "table",
            false => "table {{.Name}}\t{{.Group}}\t{{.Driver}}\t{{.Availability}}\t{{.Status}}",
        };
    } else if format.is_empty() {
        format = match cli.config.text("volumesFormat") {
            own if !own.is_empty() && !quiet => own,
            _ => "table",
        };
    }
    volumes.sort_by(|a, b| natural_order(a.text("Name"), b.text("Name")));
    print(volumes.into_iter(), format, quiet)
}

pub fn print<'a>(volumes: impl Iterator<Item = &'a Json>, format: &str, quiet: bool) -> Result {
    let format = match format {
        "table" if quiet => "{{.Name}}",
        "table" => "table {{.Driver}}\t{{.Name}}",
        "raw" if quiet => "name: {{.Name}}",
        "raw" => "name: {{.Name}}\\ndriver: {{.Driver}}\\n",
        format => format,
    };
    format::print(format, TITLES, volumes.map(row).collect())
}

/// A volume in a list.
pub fn row(volume: &Json) -> Object {
    let labels = volume.texts("Labels");
    let usage = volume.at("UsageData");
    let known = |text: String| if usage.is_null() { "N/A".to_owned() } else { text };
    let mut row = Object::row(
        "*formatter.volumeContext",
        vec![
            ("Name", volume.text("Name").into()),
            ("Driver", volume.text("Driver").into()),
            ("Scope", volume.text("Scope").into()),
            ("Mountpoint", volume.text("Mountpoint").into()),
            ("Labels", shown_labels(&labels).into()),
            ("Links", known(usage.int("RefCount").to_string()).into()),
            ("Size", known(human_size(usage.int("Size") as f64)).into()),
            ("Group", "N/A".into()),
            ("Availability", "N/A".into()),
            ("Status", "N/A".into()),
        ],
    );
    row.labels = Some(labels);
    row
}

/// `a=1,b=2`, sorted.
pub fn shown_labels(labels: &[(String, String)]) -> String {
    sorted_pairs(labels).join(",")
}

/// Each one as `name=value`.
pub fn sorted_pairs(pairs: &[(String, String)]) -> Vec<String> {
    let mut pairs: Vec<String> =
        pairs.iter().map(|(name, value)| format!("{name}={value}")).collect();
    pairs.sort();
    pairs
}

pub fn rm(cli: &Cli, flags: &Flags) -> Result {
    let query = Query::new().flag("force", flags.on("force"));
    let mut problems = Vec::new();
    for name in &flags.args {
        let removed = id("volume", name)
            .and_then(|name| cli.engine()?.delete(&format!("/volumes/{name}"), &query));
        match removed {
            Ok(_) => line(name),
            Err(problem) => problems.push(problem),
        }
    }
    Failure::all(problems)
}

pub fn inspect(cli: &Cli, flags: &Flags) -> Result {
    inspect::print(&flags.args, flags.text("format"), |name| {
        let name = id("volume", name)?;
        let text = cli.engine()?.read_text(&format!("/volumes/{name}"), &Query::new())?;
        Ok((text, "volume.Volume"))
    })
}

pub fn prune(cli: &Cli, flags: &Flags) -> Result {
    let mut filters = cli.prune_filters(flags.list("filter"));
    let what = if flags.on("all") { "all" } else { "anonymous" };
    if flags.on("all") {
        if filters.has_name("all") {
            return Err("conflicting options: cannot specify both --all and --filter all=1".into());
        }
        filters.add("all", "true");
    }
    let warning = format!(
        "WARNING! This will remove {what} local volumes not used by at least one container.\nAre you sure you want to continue?"
    );
    if !flags.on("force") && !prompt::confirm(&warning) {
        return Ok(());
    }
    prune_now(cli, &filters)?.show(true);
    Ok(())
}

pub fn prune_now(cli: &Cli, filters: &Filters) -> Result<Pruned> {
    let query = Query::new().text("filters", &filters.json());
    let report = json(cli.engine()?.post("/volumes/prune", &query, None)?)?;
    let deleted = report.list("VolumesDeleted").iter();
    let names = deleted.map(|it| it.as_str().unwrap_or_default().into());
    Ok(Pruned::new(&report, "Deleted Volumes", names))
}
