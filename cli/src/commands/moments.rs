//! Moments: the whole machine at one point in time, with every program. People can go back to each
//! of them. `docs/docker-api.md` describes the requests, and `docs/saving.md` how it works.

use super::containers::age;
use crate::cli::Cli;
use crate::engine::{Engine, json, text};
use crate::failure::{Failure, Result};
use crate::files::{self, Target};
use crate::flags::Flags;
use crate::format::{self, Titles, ellipsis};
use crate::go::print::quote;
use crate::go::time::{SECOND, Time, parse_duration};
use crate::go::units::human_size;
use crate::go::value::Object;
use crate::http::{Query, path_part};
use crate::inspect;
use crate::json::{Get, Json, json};
use crate::names::program;
use crate::output::{line, note};
use crate::prompt;
use crate::reference::short_id;

const TITLES: Titles = &[
    // The lines between moments are in front of the IDs.
    ("Tree", "  MOMENT"),
    ("ID", "MOMENT"),
    ("Parent", "PARENT"),
    ("CreatedAt", "SAVED AT"),
    ("CreatedSince", "SAVED"),
    ("Cause", "CAUSE"),
    ("Name", "NAME"),
    ("Size", "SIZE"),
    ("Pause", "PAUSE"),
    ("Events", "WHAT HAPPENED"),
];

/// How much of the column with what has happened is shown.
const STORY: usize = 60;

/// All moments that the machine can go back to.
struct Timeline {
    /// The newest first.
    moments: Vec<Json>,
    /// The ID of the one that the present goes on from.
    current: String,
    /// How much space all of them need, and how much they may.
    size: i64,
    limit: i64,
    /// Whether the machine saves moments without being asked.
    automatic: bool,
}

impl Timeline {
    fn read(engine: &Engine) -> Result<Timeline> {
        let state = json(engine.own("GET", "state", &Query::new(), &[], None)?)?;
        let mut moments = state.list("moments").to_vec();
        moments.sort_by_key(|moment| std::cmp::Reverse(moment.int("time")));
        Ok(Timeline {
            moments,
            current: state.text("current").into(),
            size: state.int("size"),
            limit: state.int("limit"),
            automatic: state.flag("automatic"),
        })
    }

    /// What the user means: an ID or its beginning, a name, or how long ago it was.
    fn find(&self, wanted: &str) -> Result<&Json> {
        if wanted.is_empty() {
            return Err("invalid moment name or ID: value is empty".into());
        }
        let all = || self.moments.iter();
        if let Some(moment) = all().find(|moment| moment.text("id") == wanted) {
            return Ok(moment);
        }
        let mut fitting: Vec<&Json> = all().filter(|it| it.text("name") == wanted).collect();
        if fitting.is_empty() {
            fitting = all().filter(|moment| moment.text("id").starts_with(wanted)).collect();
        }
        match fitting[..] {
            [moment] => return Ok(moment),
            [] => {}
            _ => {
                let ids: Vec<&str> = fitting.iter().map(|moment| short(moment)).collect();
                let ids = ids.join(", ");
                return Err(format!("{} is not only one moment: {ids}", quote(wanted)).into());
            }
        }
        let missing = || Failure::new(format!("No such moment: {wanted}"));
        let duration = parse_duration(wanted).map_err(|_| missing())?;
        let now = Time::now();
        let then =
            now.seconds * 1000 + i64::from(now.nanoseconds) / 1_000_000 - duration / 1_000_000;
        let found = all().find(|moment| moment.int("time") <= then);
        found.ok_or_else(|| format!("There is no moment from {wanted} ago").into())
    }

    /// Without the moments that nobody looks for. The machine saves one each second, and most of
    /// them only differ in how far a program has come.
    fn notable(&self) -> Vec<&Json> {
        let has_story = |moment: &Json| !story(moment.list("events")).is_empty();
        let is_parent = |id: &str, only_of_notable: bool| {
            let mut children = self.moments.iter().filter(|child| child.text("parent") == id);
            children.any(|child| !only_of_notable || has_story(child))
        };
        let is_notable = |moment: &&Json| {
            let id = moment.text("id");
            moment.text("cause") != "time"
                || !moment.text("name").is_empty()
                || moment.text("parent").is_empty()
                || id == self.current
                || has_story(moment)
                // This is where to go to undo what happened next.
                || is_parent(id, true)
                // The end of a branch.
                || !is_parent(id, false)
        };
        self.moments.iter().filter(is_notable).collect()
    }

    /// The closest moment before this one that is in the list. Nothing if there is none.
    fn shown_parent<'a>(&'a self, moment: &'a Json, shown: &[&Json]) -> &'a str {
        let mut parent = moment.text("parent");
        while !parent.is_empty() && !shown.iter().any(|other| other.text("id") == parent) {
            let next = self.moments.iter().find(|other| other.text("id") == parent);
            parent = next.map_or("", |next| next.text("parent"));
        }
        parent
    }
}

fn short(moment: &Json) -> &str {
    short_id(moment.text("id"))
}

fn since(moment: &Json) -> String {
    format!("{} ago", age(moment.int("time") / 1000))
}

/// The moment in a sentence.
fn described(moment: &Json) -> String {
    let name = moment.text("name");
    let name = if name.is_empty() { short(moment).into() } else { quote(name) };
    format!("{name}, saved {}", since(moment))
}

/// What has happened, in a few words: `web, db started; job failed (1)`.
fn story(events: &[Json]) -> String {
    let mut parts: Vec<(String, Vec<String>)> = Vec::new();
    for (at, event) in events.iter().enumerate() {
        let has = |events: &[Json], action: &str| {
            let is_same = |it: &&Json| it.text("id") == event.text("id");
            events.iter().filter(is_same).any(|other| other.text("action") == action)
        };
        let (earlier, later) = (&events[..at], &events[at + 1..]);
        let action = event.text("action");
        let (action, program) = action.split_once(": ").unwrap_or((action, ""));
        let kind = event.text("type");
        let what = match (kind, action) {
            // Docker creates a container and starts it, but people only run it.
            ("container", "create") if has(later, "start") => continue,
            ("container", "start") if has(earlier, "die") => "restarted".into(),
            ("container", "start") => "started".into(),
            ("container", "die") => match event.int("exitCode") {
                _ if has(earlier, "kill") && has(later, "start") => continue,
                _ if has(earlier, "kill") => "stopped".into(),
                0 if has(later, "start") => continue,
                0 => "ended".into(),
                code => format!("failed ({code})"),
            },
            ("container", "exec_start") => format!("ran {program}"),
            ("container", "oom") => "ran out of memory".into(),
            ("container", "pause") => "paused".into(),
            ("container", "unpause") => "resumed".into(),
            ("container", "rename") => "renamed".into(),
            (_, "create") => "created".into(),
            (_, "destroy" | "delete") => "removed".into(),
            ("image", "pull" | "push" | "load") => format!("{action}ed"),
            _ => continue,
        };
        let name = match kind {
            "volume" | "network" => format!("{kind} {}", event.text("name")),
            _ => event.text("name").into(),
        };
        match parts.iter_mut().find(|(other, _)| *other == what) {
            Some((_, names)) if names.contains(&name) => {}
            Some((_, names)) => names.push(name),
            None => parts.push((what, vec![name])),
        }
    }
    let parts: Vec<String> =
        parts.into_iter().map(|(what, names)| format!("{} {what}", names.join(", "))).collect();
    parts.join("; ")
}

/// Lines that lead from each moment to the one that it goes on from. `moments` are the IDs of both,
/// the newest first.
///
/// ```text
/// *    the present goes on from here
/// │ ○  the end of a branch
/// ○─╯  both go on from this one
/// ```
fn branches(moments: &[(&str, &str)], current: &str) -> Vec<String> {
    // The moments that the lines lead to.
    let mut lanes: Vec<Option<&str>> = Vec::new();
    let mut drawn = Vec::new();
    for (id, parent) in moments {
        let arrives = |lane: &Option<&str>| *lane == Some(*id);
        let first = lanes.iter().position(arrives).unwrap_or_else(|| {
            let free = lanes.iter().position(Option::is_none).unwrap_or(lanes.len());
            lanes.resize(lanes.len().max(free + 1), None);
            free
        });
        let last = lanes.iter().rposition(arrives).unwrap_or(first);
        let mut row = String::new();
        for (index, lane) in lanes.iter().enumerate() {
            let is_between = first < index && index < last;
            row.push(match lane {
                _ if index == first && *id == current => '*',
                _ if index == first => '○',
                _ if index == last => '╯',
                lane if is_between && arrives(lane) => '┴',
                Some(_) if is_between => '┼',
                None if is_between => '─',
                Some(_) => '│',
                None => ' ',
            });
            row.push(if first <= index && index < last { '─' } else { ' ' });
        }
        drawn.push(row);
        lanes.iter_mut().filter(|lane| arrives(lane)).for_each(|lane| *lane = None);
        lanes[first] = Some(*parent).filter(|parent| !parent.is_empty());
        while lanes.last() == Some(&None) {
            lanes.pop();
        }
    }
    drawn
}

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let timeline = Timeline::read(cli.engine()?)?;
    let shown: Vec<&Json> = match flags.on("all") {
        true => timeline.moments.iter().collect(),
        false => timeline.notable(),
    };
    let ids: Vec<_> = shown
        .iter()
        .map(|moment| (moment.text("id"), timeline.shown_parent(moment, &shown)))
        .collect();
    let trees = branches(&ids, &timeline.current);
    let truncate = !flags.on("no-trunc");
    let rows = shown.iter().zip(trees).map(|(moment, tree)| row(moment, &tree, truncate));
    let format = match flags.text("format") {
        _ if flags.on("quiet") => "{{.ID}}",
        "" | "table" => "table {{.Tree}}\t{{.CreatedSince}}\t{{.Size}}\t{{.Name}}\t{{.Events}}",
        own => own,
    };
    format::print(format, TITLES, rows.collect())?;
    let hidden = timeline.moments.len() - shown.len();
    if hidden > 0 && flags.text("format").is_empty() && !flags.on("quiet") {
        note(format!("\nNothing happened around {hidden} more moments. To see them, add --all"));
    }
    Ok(())
}

fn row(moment: &Json, tree: &str, truncate: bool) -> Object {
    let shown = |id: &str| if truncate { short_id(id).to_owned() } else { id.to_owned() };
    let story = story(moment.list("events"));
    let name = match (moment.text("name"), moment.text("cause")) {
        ("", "restore") => "<before going back>",
        ("", "file") => "<from a file>",
        (name, _) => name,
    };
    let time = Time::from_nanoseconds(moment.int("time") * (SECOND / 1000));
    Object::row(
        "*formatter.momentContext",
        vec![
            ("Tree", format!("{tree}{}", shown(moment.text("id"))).into()),
            ("ID", shown(moment.text("id")).into()),
            ("Parent", shown(moment.text("parent")).into()),
            ("CreatedAt", time.local().display().into()),
            ("CreatedSince", since(moment).into()),
            ("Cause", moment.text("cause").into()),
            ("Name", name.into()),
            ("Size", human_size(moment.int("size") as f64).into()),
            ("Pause", format!("{}ms", moment.int("pause")).into()),
            ("Events", if truncate { ellipsis(&story, STORY) } else { story }.into()),
        ],
    )
}

pub fn save(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let name = flags.args.join(" ");
    let body = if name.is_empty() { json!({}) } else { json!({ "name": name }) };
    let sent = engine.own("POST", "state/moments", &Query::new(), &[], Some(&body.to_string()));
    match sent.and_then(json) {
        Ok(moment) => line(moment.text("id")),
        // This program can be in a container, and then it is part of what was saved. When the machine
        // goes back to the moment, the program is there again, but its question to the engine is not.
        Err(problem) if problem.status == 0 => {
            let timeline = Timeline::read(engine).map_err(|_| problem)?;
            note("The machine has gone back to this moment.");
            line(timeline.current);
        }
        Err(problem) => return Err(problem),
    }
    Ok(())
}

pub fn restore(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let timeline = Timeline::read(engine)?;
    let moment = timeline.find(&flags.args[0])?;
    let saves = !flags.on("no-save");
    let question = format!(
        "WARNING! Everything goes back to {}.\nThe present will be lost, with all changes since then.\nAre you sure you want to continue?",
        described(moment)
    );
    if !saves && !flags.on("force") && !prompt::confirm(&question) {
        return Ok(());
    }
    // This comes first. In a container, this program itself goes back, and never sees the answer.
    note(format!("Going back to {}", described(moment)));
    let path = format!("state/moments/{}/restore", path_part(moment.text("id")));
    let body = json!({ "save": saves }).to_string();
    let done = json(engine.own("POST", &path, &Query::new(), &[], Some(&body))?)?;
    let saved = done.at("saved").text("id");
    if !saved.is_empty() {
        note(format!("To undo this, run '{} moment-restore {}'", program(), short_id(saved)));
        line(saved);
    }
    Ok(())
}

pub fn rename(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let timeline = Timeline::read(engine)?;
    let moment = timeline.find(&flags.args[0])?;
    let name = Some(flags.args[1..].join(" ")).filter(|name| !name.is_empty());
    let path = format!("state/moments/{}", path_part(moment.text("id")));
    engine.own("POST", &path, &Query::new(), &[], Some(&json!({ "name": name }).to_string()))?;
    Ok(())
}

pub fn rm(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let timeline = Timeline::read(engine)?;
    let remove = |wanted: &String| {
        let path = format!("state/moments/{}", path_part(timeline.find(wanted)?.text("id")));
        engine.own("DELETE", &path, &Query::new(), &[], None)?;
        line(wanted);
        Ok(())
    };
    Failure::all(flags.args.iter().map(remove).filter_map(Result::err).collect())
}

pub fn inspect(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let timeline = Timeline::read(engine)?;
    inspect::print(&flags.args, flags.text("format"), |wanted| {
        let path = format!("state/moments/{}", path_part(timeline.find(wanted)?.text("id")));
        Ok((text(engine.own("GET", &path, &Query::new(), &[], None)?)?, "any"))
    })
}

pub fn export(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let timeline = Timeline::read(engine)?;
    let moment = timeline.find(&flags.args[0])?;
    let mut target = Target::open(flags.text("output"), "")?;
    let path = format!("state/moments/{}/file", path_part(moment.text("id")));
    target.take(engine.own("GET", &path, &Query::new(), &[], None)?)
}

pub fn import(cli: &Cli, flags: &Flags) -> Result {
    let path = flags.args[0].as_str();
    let file = files::open(if path == "-" { "" } else { path })?;
    let moment = cli.engine()?.own_upload("state/file", file)?;
    line(moment.text("id"));
    Ok(())
}

pub fn settings(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let mut wanted = json!({});
    if flags.changed("automatic") {
        wanted["automatic"] = flags.on("automatic").into();
    }
    if flags.changed("limit") {
        wanted["limit"] = flags.int("limit").into();
    }
    if wanted != json!({}) {
        engine.own("POST", "state", &Query::new(), &[], Some(&wanted.to_string()))?;
    }
    let Timeline { moments, size, limit, automatic, .. } = Timeline::read(engine)?;
    line(format!("Automatic: {automatic}"));
    line(format!("Moments: {}", moments.len()));
    line(format!("Size: {}", human_size(size as f64)));
    line(format!("Limit: {}", human_size(limit as f64)));
    Ok(())
}

/// What the shell can offer: names, and IDs with what they are about.
pub fn suggestions(engine: &Engine) -> Result<Vec<String>> {
    let timeline = Timeline::read(engine)?;
    let mut found = Vec::new();
    for moment in timeline.notable() {
        let (name, story) = (moment.text("name"), story(moment.list("events")));
        let about =
            if story.is_empty() { since(moment) } else { format!("{}: {story}", since(moment)) };
        // The shell would take a name with a space for several words.
        if name.contains(char::is_whitespace) || name.is_empty() {
            let name = if name.is_empty() { String::new() } else { format!("{name}, ") };
            found.push(format!("{}\t{name}{about}", short(moment)));
        } else {
            found.push(format!("{name}\t{about}"));
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, action: &str, name: &str, code: i64) -> Json {
        json!({ "type": kind, "action": action, "id": name, "name": name, "exitCode": code })
    }

    #[test]
    fn tells_what_has_happened() {
        let container = |action, name| event("container", action, name, 0);
        for (events, expected) in [
            (vec![], ""),
            (
                vec![
                    container("create", "db"),
                    container("start", "db"),
                    container("create", "web"),
                    container("start", "web"),
                    event("container", "die", "job", 1),
                ],
                "db, web started; job failed (1)",
            ),
            (vec![container("create", "web")], "web created"),
            (vec![container("kill", "web"), event("container", "die", "web", 137)], "web stopped"),
            (
                vec![
                    container("kill", "web"),
                    event("container", "die", "web", 137),
                    container("start", "web"),
                ],
                "web restarted",
            ),
            (
                vec![event("container", "die", "web", 2), container("start", "web")],
                "web failed (2); web restarted",
            ),
            (vec![container("exec_start: npm run migrate", "web")], "web ran npm run migrate"),
            (
                vec![event("image", "pull", "nginx", 0), event("volume", "create", "data", 0)],
                "nginx pulled; volume data created",
            ),
            (vec![container("top", "web"), event("network", "connect", "lan", 0)], ""),
        ] {
            assert_eq!(story(&events), expected);
        }
    }

    #[test]
    fn draws_branches() {
        // The machine went back from c to a, went on to d, back to a again, and on to e.
        let moments = [("e", "a"), ("d", "a"), ("c", "b"), ("b", "a"), ("a", "")];
        assert_eq!(branches(&moments, "e"), ["* ", "│ ○ ", "│ │ ○ ", "│ │ ○ ", "○─┴─╯ "]);
        assert_eq!(branches(&[("b", "a"), ("a", "")], "b"), ["* ", "○ "]);
        // A line that goes on crosses the one that ends.
        let moments = [("d", "a"), ("c", "b"), ("e", "a"), ("a", "b"), ("b", "")];
        assert_eq!(branches(&moments, "d"), ["* ", "│ ○ ", "│ │ ○ ", "○─┼─╯ ", "○─╯ "]);
        assert!(branches(&[], "").is_empty());
    }

    fn timeline() -> Timeline {
        let now = Time::now().seconds * 1000;
        let moment = |id: &str, parent: &str, seconds: i64, name: &str, events: Json| {
            json!({
                "id": id, "parent": parent, "time": now - seconds * 1000, "cause": "time",
                "name": name, "events": events,
            })
        };
        let died = json!([event("container", "die", "web", 1)]);
        Timeline {
            moments: vec![
                moment("a7", "a6", 1, "", json!([])),
                moment("a6", "a5", 2, "", json!([])),
                moment("a5", "a4", 10, "", died),
                moment("a4", "a3", 20, "", json!([])),
                moment("a3", "b2", 30, "", json!([])),
                moment("b2", "b1", 300, "before it", json!([])),
                moment("b1", "", 400, "", json!([])),
            ],
            current: "a7".into(),
            size: 0,
            limit: 0,
            automatic: true,
        }
    }

    #[test]
    fn finds_moments() {
        let timeline = timeline();
        let find = |wanted| timeline.find(wanted).map(|moment| moment.text("id").to_owned());
        for (wanted, expected) in
            [("a7", "a7"), ("before it", "b2"), ("5s", "a5"), ("5m", "b2"), ("0s", "a7")]
        {
            assert_eq!(find(wanted).unwrap(), expected, "{wanted}");
        }
        for (wanted, expected) in [
            ("b", r#""b" is not only one moment: b2, b1"#),
            ("c", "No such moment: c"),
            ("1h", "There is no moment from 1h ago"),
        ] {
            assert_eq!(find(wanted).unwrap_err().message, expected);
        }
    }

    #[test]
    fn leaves_out_moments_without_news() {
        let timeline = timeline();
        let shown = timeline.notable();
        let ids: Vec<&str> = shown.iter().map(|moment| moment.text("id")).collect();
        // a4 is right before the crash.
        assert_eq!(ids, ["a7", "a5", "a4", "b2", "b1"]);
        assert_eq!(timeline.shown_parent(shown[0], &shown), "a5");
        assert_eq!(timeline.shown_parent(shown[2], &shown), "b2");
    }
}
