//! `compose stats`: Docker's own statistics for one project, or the sums of all projects.

use super::Compose;
use super::lists::{Shape, print_json, print_table, shape_of, titles};
use crate::commands::stats::{Usage, percent, show_stats};
use crate::failure::Result;
use crate::filters::Filters;
use crate::flags::Flags;
use crate::go::units::{binary_size, human_size_with};
use crate::http::Query;
use crate::json::{Get, Json, json};
use crate::output::show;
use crate::sys::{OUTPUT, is_terminal};
use std::time::Duration;

const PROJECT: &str = "com.docker.compose.project";
const SERVICE: &str = "com.docker.compose.service";

pub fn stats(compose: &Compose, flags: &Flags) -> Result {
    let (all, sum) = (flags.on("all-projects"), flags.on("aggregate"));
    if all || sum {
        return of_projects(compose, flags, all, sum);
    }
    let mut filters = Filters::default();
    filters.add("label", &format!("{PROJECT}={}", compose.name()?));
    if let Some(service) = flags.args.first() {
        filters.add("label", &format!("{SERVICE}={service}"));
    }
    show_stats(&compose.cli, flags, &[], &filters)
}

struct Row {
    project: String,
    name: String,
    containers: i64,
    usage: Usage,
}

fn of_projects(compose: &Compose, flags: &Flags, all: bool, sum: bool) -> Result {
    if !flags.args.is_empty() {
        let given: Vec<&str> = [(all, "--all-projects"), (sum, "--aggregate")]
            .into_iter()
            .filter_map(|(on, name)| on.then_some(name))
            .collect();
        let given = given.join(" and ");
        return Err(
            format!("{given} report on whole projects and cannot be used with a SERVICE").into()
        );
    }
    if all && !compose.root.text("project-name").is_empty() {
        return Err(
            "--all-projects reports on all projects and cannot be used with --project-name".into(),
        );
    }
    let mut filters = Filters::default();
    let label = if all { PROJECT.into() } else { format!("{PROJECT}={}", compose.name()?) };
    filters.add("label", &label);
    // Here, `json` means one object in each line.
    let format = match flags.text("format") {
        format if format.eq_ignore_ascii_case("json") => "{{json.}}",
        format => format,
    };
    let shape = shape_of(format)?;
    let query = Query::new().flag("all", flags.on("all")).text("filters", &filters.json());
    let streams = !flags.on("no-stream");
    loop {
        let mut rows = measure(compose, &query)?;
        if sum {
            rows = sums(rows);
        }
        if streams && is_terminal(OUTPUT) {
            show("\x1b[H\x1b[J");
        }
        print(&shape, &rows, sum);
        if !streams {
            return Ok(());
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Containers that do not run are there, too, but use nothing.
fn measure(compose: &Compose, query: &Query) -> Result<Vec<Row>> {
    let engine = compose.cli.engine()?;
    let list = engine.read("/containers/json", query)?;
    let list = list.as_array().map_or(&[][..], Vec::as_slice);
    let is_running = |container: &&Json| container.text("State") == "running";
    let path =
        |container: &Json| Ok(format!("/containers/{}/stats?stream=false", container.text("Id")));
    let running: Vec<&Json> = list.iter().filter(is_running).collect();
    let answers = engine.all_at_once("GET", running.iter().map(|container| path(container)));
    let mut usage: Vec<(&str, Usage)> = Vec::new();
    for (container, answer) in running.iter().zip(answers) {
        // One that cannot be measured is shown without numbers.
        if let Ok(stats) = answer.and_then(crate::engine::json) {
            usage.push((container.text("Id"), Usage::of(&stats)));
        }
    }
    let row = |container: &Json| {
        let id = container.text("Id");
        let own = usage.iter().position(|(other, _)| *other == id);
        let name = container.list("Names").first().and_then(Json::as_str).unwrap_or_default();
        Row {
            project: container.at("Labels").text(PROJECT).into(),
            name: name.trim_start_matches('/').into(),
            containers: 1,
            usage: own.map(|index| usage[index].1.clone()).unwrap_or_default(),
        }
    };
    let mut rows: Vec<Row> = list.iter().map(row).collect();
    rows.sort_by(|a, b| (&a.project, &a.name).cmp(&(&b.project, &b.name)));
    Ok(rows)
}

/// One row for each project.
fn sums(rows: Vec<Row>) -> Vec<Row> {
    let mut sums: Vec<Row> = Vec::new();
    for row in rows {
        match sums.last_mut().filter(|sum| sum.project == row.project) {
            Some(sum) => {
                sum.containers += row.containers;
                sum.usage.add(&row.usage);
            }
            None => sums.push(row),
        }
    }
    sums
}

fn print(shape: &Shape, rows: &[Row], sum: bool) {
    let pair = |a: f64, b: f64| format!("{} / {}", human_size_with(a, 3), human_size_with(b, 3));
    let shown = rows.iter().map(|Row { project, name, containers, usage }| {
        let memory = binary_size(usage.memory);
        let (cpu, network) = (percent(usage.cpu), pair(usage.received, usage.sent));
        let (disk, programs) = (pair(usage.read, usage.written), usage.programs);
        if sum {
            return json!({
                "Project": project, "Containers": containers, "CPUPerc": cpu, "MemUsage": memory,
                "NetIO": network, "BlockIO": disk, "PIDs": programs,
            });
        }
        json!({
            "Project": project, "Name": name, "CPUPerc": cpu,
            "MemUsage": format!("{memory} / {}", binary_size(usage.limit)),
            "MemPerc": percent(usage.memory_share), "NetIO": network, "BlockIO": disk,
            "PIDs": programs,
        })
    });
    let shown: Vec<Json> = shown.collect();
    if !matches!(shape, Shape::Table) {
        print_json(shape, &shown);
        return;
    }
    let mut table = vec![titles(match sum {
        true => {
            &["PROJECT", "CONTAINERS", "CPU %", "MEM USAGE", "NET I/O", "BLOCK I/O", "PIDS"][..]
        }
        false => &[
            "PROJECT",
            "NAME",
            "CPU %",
            "MEM USAGE / LIMIT",
            "MEM %",
            "NET I/O",
            "BLOCK I/O",
            "PIDS",
        ],
    })];
    let cell = |value: &Json| value.as_str().map_or_else(|| value.to_string(), Into::into);
    table.extend(
        shown
            .iter()
            .map(|row| row.as_object().into_iter().flatten().map(|(_, v)| cell(v)).collect()),
    );
    print_table(&table);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_the_containers_of_a_project() {
        let row = |project: &str, cpu: f64| Row {
            project: project.into(),
            name: "x".into(),
            containers: 1,
            usage: Usage { cpu, programs: 2, ..Usage::default() },
        };
        let sums = sums(vec![row("a", 1.5), row("a", 2.0), row("b", 1.0)]);
        let shown =
            sums.iter().map(|it| (&*it.project, it.containers, it.usage.cpu, it.usage.programs));
        assert_eq!(shown.collect::<Vec<_>>(), [("a", 2, 3.5, 4), ("b", 1, 1.0, 2)]);
    }
}
