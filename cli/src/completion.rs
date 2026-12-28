//! What the shell offers when somebody presses Tab.
//!
//! `cauldron __complete run --pu` prints the suggestions for the last word, one on each line, and
//! then a number that says what else the shell can do. This is how all programs with the Go library
//! Cobra answer, and Docker's client is one of them. So the scripts that Docker has for other shells
//! work with this program, too.

use crate::cli::Cli;
use crate::commands::{moments, projects};
use crate::compose;
use crate::credentials;
use crate::failure::Result;
use crate::flags::{Flags, Stop};
use crate::help;
use crate::http::Query;
use crate::json::{Get, Json};
use crate::output::line;
use crate::spec::{self, Flag};

/// Which command the shell calls, and whether it wants to know what the suggestions mean.
pub const COMMANDS: &[(&str, bool)] = &[("__complete", true), ("__completeNoDesc", false)];

/// Something is wrong, for example the engine does not answer.
const ERROR: u8 = 1;
/// The word goes on after the suggestion.
const NO_SPACE: u8 = 2;
/// Otherwise the shell offers files if no suggestion fits.
const NO_FILES: u8 = 4;
/// The suggestions are what the names of files have to end with.
const ENDINGS: u8 = 8;
const FOLDERS: u8 = 16;

/// What the last word could become. After a tab, there can be a text about it.
pub struct Suggestions {
    texts: Vec<String>,
    /// The sum of the numbers above.
    manner: u8,
}

impl Suggestions {
    fn new(texts: impl IntoIterator<Item = impl Into<String>>, manner: u8) -> Suggestions {
        Suggestions { texts: texts.into_iter().map(Into::into).collect(), manner }
    }

    /// Only these texts make sense.
    pub fn only(texts: impl IntoIterator<Item = impl Into<String>>) -> Suggestions {
        Suggestions::new(texts, NO_FILES)
    }

    /// Something has to follow, for example a path after the name of a container.
    pub fn beginnings(texts: impl IntoIterator<Item = impl Into<String>>) -> Suggestions {
        Suggestions::new(texts, NO_SPACE)
    }

    pub fn files() -> Suggestions {
        Suggestions::new([""; 0], 0)
    }

    pub fn files_with_ending(endings: &[&str]) -> Suggestions {
        Suggestions::new(endings.iter().copied(), ENDINGS)
    }

    pub fn folders() -> Suggestions {
        Suggestions::new([""; 0], FOLDERS)
    }

    pub fn nothing() -> Suggestions {
        Suggestions::only([""; 0])
    }

    /// Without those that are on the command line already.
    fn without(mut self, used: &[String]) -> Suggestions {
        self.texts.retain(|text| !used.contains(text));
        self
    }
}

/// `words` are all words after the name of the program. The last one is not complete, and can be
/// empty.
pub fn complete(words: &[String], with_meaning: bool) -> Result {
    let Some((typed, words)) = words.split_last() else {
        return Err("requires at least 1 arg(s), only received 0".into());
    };
    // Nobody sees messages at this moment.
    let found = suggest(words, typed).unwrap_or(Suggestions::new([""; 0], ERROR));
    for text in &found.texts {
        let text = text.lines().next().unwrap_or_default();
        let (name, _) = text.split_once('\t').unwrap_or((text, ""));
        line(if with_meaning { text } else { name });
    }
    line(format!(":{}", found.manner));
    Ok(())
}

/// The program, a group and a command, or as many of them as there are. Each has its own flags.
struct Line {
    levels: Vec<Flags>,
    /// The value of this flag comes next.
    unfinished: Option<Flag>,
    wants_help: bool,
}

/// Reads everything in front of the word that is being typed. If there is a mistake in it, only
/// these suggestions are left.
fn read(words: &[String]) -> std::result::Result<Line, Suggestions> {
    let mut line = Line { levels: Vec::new(), unfinished: None, wants_help: false };
    let mut flags = help::root();
    let mut words = words.to_vec();
    loop {
        let has_commands = flags.path.is_empty() || flags.command.group;
        flags.command.flags_first |= has_commands;
        match flags.read_quietly(&words, &mut String::new()) {
            Ok(wants_help) => line.wants_help |= wants_help,
            Err(Stop::Problem(_)) if flags.unfinished.is_some() => {
                line.unfinished = flags.unfinished.take();
            }
            Err(_) => return Err(Suggestions::files()),
        }
        let is_last = !has_commands || flags.args.is_empty();
        let rest = if is_last { Vec::new() } else { std::mem::take(&mut flags.args) };
        let group = flags.path.clone();
        line.levels.push(flags);
        let Some((name, rest)) = rest.split_first() else { return Ok(line) };
        let path = format!("{group} {name}");
        let command = spec::find(path.trim_start()).ok_or_else(Suggestions::nothing)?;
        flags = Flags::new(command, path.trim_start());
        words = rest.to_vec();
    }
}

fn suggest(words: &[String], typed: &str) -> Result<Suggestions> {
    let line = match read(words) {
        Ok(line) => line,
        Err(suggestions) => return Ok(suggestions),
    };
    let [global, .., flags] = &line.levels[..] else {
        return Ok(program(&line, typed));
    };
    if line.wants_help {
        return Ok(Suggestions::nothing());
    }
    let compose = || compose::prepare(global, &line.levels[1]);
    let is_compose = line.levels[1].path == "compose";
    let flags_are_over =
        flags.args_before_dash.is_some() || flags.command.flags_first && !flags.args.is_empty();
    let named = typed.split_once('=').filter(|_| !flags_are_over).and_then(|(name, value)| {
        let letter = || name.strip_prefix('-')?.chars().last();
        let flag = flags.command.flags.iter().find(|flag| match name.strip_prefix("--") {
            Some(name) => flag.name == name,
            None => flag.letter.is_some() && flag.letter == letter(),
        });
        Some((flag?.clone(), value))
    });
    let value = line.unfinished.clone().map(|flag| (flag, typed)).or(named);
    if let Some((flag, typed)) = value {
        return if is_compose {
            compose::completion::value(&compose()?, flags, &flag)
        } else {
            value_of(&Cli::new(global)?, flags, &flag, typed)
        };
    }
    if typed.starts_with('-') && !flags_are_over {
        return Ok(Suggestions::only(flag_names(flags, typed)));
    }
    if flags.command.group {
        return Ok(commands(&flags.path, typed));
    }
    if flags.command.flags_first && !flags.args.is_empty() {
        return Ok(Suggestions::nothing());
    }
    if is_compose {
        return compose::completion::argument(&compose()?, flags);
    }
    argument(&Cli::new(global)?, flags)
}

/// In front of all commands.
fn program(line: &Line, typed: &str) -> Suggestions {
    let flags = &line.levels[0];
    match &line.unfinished {
        _ if line.wants_help => Suggestions::nothing(),
        Some(flag) if flag.name == "log-level" => {
            Suggestions::only(["debug", "info", "warn", "error", "fatal", "panic"])
        }
        Some(flag) if flag.name == "context" => Suggestions::only([crate::cli::DEFAULT_CONTEXT]),
        Some(flag) if flag.name == "config" => Suggestions::folders(),
        Some(_) => Suggestions::nothing(),
        None if typed.starts_with('-') => Suggestions::only(flag_names(flags, typed)),
        None => commands("", typed),
    }
}

fn commands(group: &str, typed: &str) -> Suggestions {
    let commands = help::commands_in(group).into_iter();
    let fitting = commands.filter(|(name, _)| name.starts_with(typed));
    Suggestions::only(fitting.map(|(name, about)| format!("{name}\t{about}")))
}

/// `--all` and `-a`, unless they are there already and once is enough.
fn flag_names(flags: &Flags, typed: &str) -> Vec<String> {
    let mut names = Vec::new();
    for flag in &flags.command.flags {
        let is_done = flags.changed(flag.name) && !can_repeat(flag);
        if flag.hidden || is_done {
            continue;
        }
        let about = flag.about.lines().next().unwrap_or_default();
        // The default of a switch is only part of the text if it is on.
        let (short, default) = about.rsplit_once(" (default ").unwrap_or((about, ""));
        let is_default = !flag.kind.is_empty() || default == "true)";
        let about = help::with_product(if is_default { short } else { about });
        let long = format!("--{}", flag.name);
        let short = flag.letter.map(|letter| format!("-{letter}"));
        let both = [Some(long), short].into_iter().flatten();
        names.extend(
            both.filter(|name| name.starts_with(typed)).map(|name| format!("{name}\t{about}")),
        );
    }
    names
}

fn can_repeat(flag: &Flag) -> bool {
    matches!(flag.kind, "list" | "strings" | "stringArray" | "map" | "filter")
}

const PLATFORMS: &[&str] = &["linux/amd64", "linux/arm64"];

const SIGNALS: &[&str] = &[
    "ABRT", "ALRM", "BUS", "CHLD", "CONT", "FPE", "HUP", "ILL", "INT", "KILL", "PIPE", "PROF",
    "QUIT", "SEGV", "STOP", "SYS", "TERM", "TRAP", "TSTP", "TTIN", "TTOU", "URG", "USR1", "USR2",
    "VTALRM", "WINCH", "XCPU", "XFSZ",
];

const RESTARTS: &[&str] = &["no", "always", "on-failure", "unless-stopped"];

const TYPES: &[&str] = &["container", "image", "network", "volume"];

/// The values that a flag can have.
fn value_of(cli: &Cli, flags: &Flags, flag: &Flag, typed: &str) -> Result<Suggestions> {
    let command = flags.command.names[0];
    let only = |texts: &[&str]| Ok(Suggestions::only(texts.iter().copied()));
    match flag.name {
        "platform" => only(PLATFORMS),
        "signal" | "stop-signal" => only(SIGNALS),
        "restart" => only(RESTARTS),
        "env" => Ok(Suggestions::only(variables())),
        "env-file" | "label-file" | "cidfile" | "output" => Ok(Suggestions::files()),
        "input" => Ok(Suggestions::files_with_ending(&["tar", "gz", "tgz", "bz2", "xz", "zst"])),
        "attach" => only(&["stderr", "stdin", "stdout"]),
        "pull" => only(&["always", "missing", "never"]),
        "cgroupns" => only(&["host", "private"]),
        "userns" | "uts" => only(&["host"]),
        "detach-keys" => Ok(Suggestions::beginnings(["ctrl-"])),
        "network" => networks(cli),
        "link" => Ok(ending_with_colon(containers(cli, true, |_| true)?)),
        "volumes-from" => containers(cli, true, |_| true),
        "pid" | "ipc" => match typed.starts_with("container:") {
            true => {
                let mut names = containers(cli, true, |_| true)?;
                names.texts.iter_mut().for_each(|name| name.insert_str(0, "container:"));
                Ok(names)
            }
            false => Ok(Suggestions::beginnings(["container:", "host"])),
        },
        "volume" => Ok(ending_with_colon(volumes(cli)?)),
        "type" if command == "inspect" => only(TYPES),
        "format" => only(&["json", "table"]),
        _ => Ok(Suggestions::nothing()),
    }
}

/// The next argument of a command.
fn argument(cli: &Cli, flags: &Flags) -> Result<Suggestions> {
    let any = |_: &Json| true;
    let count = flags.args.len();
    let found = match (flags.command.names[0], count) {
        ("container attach" | "container exec" | "container pause", _) => {
            containers(cli, false, |container| container.text("State") != "paused")
        }
        ("container unpause", _) => {
            containers(cli, false, |container| container.text("State") == "paused")
        }
        ("container start", _) => containers(cli, true, has_ended),
        ("container rm", _) => {
            containers(cli, true, |container| flags.on("force") || has_ended(container))
        }
        (
            "container diff" | "container kill" | "container stats" | "container stop"
            | "container wait" | "live-view",
            _,
        )
        | ("container commit" | "container port" | "container top", 0) => {
            containers(cli, false, any)
        }
        ("container inspect" | "container restart" | "container update", _)
        | ("container export" | "container logs" | "container rename", 0) => {
            containers(cli, true, any)
        }
        ("container cp", 0 | 1) => Ok(ending_with_colon(containers(cli, true, any)?)),
        (
            "container create" | "container run" | "image history" | "image pull" | "image push",
            0,
        )
        | ("container commit" | "image import", 1)
        | ("image ls", 0)
        | ("image tag", 0 | 1)
        | ("image inspect" | "image rm" | "image save", _) => images(cli),
        ("network connect" | "network disconnect", 0) => networks(cli),
        (command @ ("network connect" | "network disconnect"), 1) => {
            let wanted = command == "network disconnect";
            containers(cli, true, |container| {
                let networks = container.at("NetworkSettings").at("Networks");
                networks.get(&flags.args[0]).is_some() == wanted
            })
        }
        ("network inspect" | "network rm", _) => networks(cli),
        ("volume inspect" | "volume rm", _) => volumes(cli),
        ("inspect", _) => objects(cli, flags.text("type")),
        ("image import" | "moment-import", 0) => Ok(Suggestions::files()),
        ("moment-export" | "moment-rename" | "moment-restore", 0)
        | ("moment-inspect" | "moment-rm", _) => {
            Ok(Suggestions::only(moments::suggestions(cli.engine()?)?))
        }
        ("open", 0) | ("project-rebuild" | "project-rm" | "project-start" | "project-stop", _) => {
            Ok(Suggestions::only(projects::suggestions(cli.engine()?)?))
        }
        ("logout", 0) => Ok(Suggestions::only(credentials::servers(&cli.config))),
        _ => Ok(Suggestions::nothing()),
    }?;
    Ok(found.without(&flags.args))
}

fn has_ended(container: &Json) -> bool {
    matches!(container.text("State"), "exited" | "created")
}

/// `name:`, for a path in the container.
fn ending_with_colon(mut names: Suggestions) -> Suggestions {
    names.texts.iter_mut().for_each(|name| name.push(':'));
    names.manner = NO_SPACE;
    names
}

fn containers(cli: &Cli, all: bool, fits: impl Fn(&Json) -> bool) -> Result<Suggestions> {
    let list = cli.engine()?.read("/containers/json", &Query::new().flag("all", all))?;
    let fitting = list.as_array().into_iter().flatten().filter(|container| fits(container));
    let names = fitting.flat_map(|container| container.list("Names")).filter_map(Json::as_str);
    // `/web/db` is a link with the name `db` in the container `web`.
    let names = names.map(|name| name.trim_start_matches('/')).filter(|name| !name.contains('/'));
    Ok(Suggestions::only(names))
}

fn images(cli: &Cli) -> Result<Suggestions> {
    let list = cli.engine()?.read("/images/json", &Query::new())?;
    let images = list.as_array().into_iter().flatten();
    let names = images.flat_map(|image| image.list("RepoTags")).filter_map(Json::as_str);
    Ok(Suggestions::only(names.filter(|name| *name != "<none>:<none>")))
}

fn networks(cli: &Cli) -> Result<Suggestions> {
    let list = cli.engine()?.read("/networks", &Query::new())?;
    Ok(Suggestions::only(list.as_array().into_iter().flatten().map(|network| network.text("Name"))))
}

fn volumes(cli: &Cli) -> Result<Suggestions> {
    let list = cli.engine()?.read("/volumes", &Query::new())?;
    Ok(Suggestions::only(list.list("Volumes").iter().map(|volume| volume.text("Name"))))
}

/// Everything that `inspect` finds, or only one kind.
fn objects(cli: &Cli, kind: &str) -> Result<Suggestions> {
    let mut all = Suggestions::nothing();
    for own in TYPES.iter().filter(|own| kind.is_empty() || **own == kind) {
        let found = match *own {
            "container" => containers(cli, true, |_| true)?,
            "image" => images(cli)?,
            "network" => networks(cli)?,
            _ => volumes(cli)?,
        };
        all.texts.extend(found.texts);
    }
    Ok(all)
}

/// Only the names. The values can be secrets.
fn variables() -> Vec<String> {
    std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(line: &str) -> (Vec<String>, u8) {
        let words: Vec<String> = line.split(' ').map(Into::into).collect();
        let (typed, words) = words.split_last().unwrap();
        let found = suggest(words, typed).unwrap_or(Suggestions::new([""; 0], ERROR));
        let name = |text: &String| text.split('\t').next().unwrap().to_owned();
        (found.texts.iter().map(name).collect(), found.manner)
    }

    #[test]
    fn suggests_commands_and_flags() {
        for (line, expected, manner) in [
            ("container l", &["logs", "ls"][..], NO_FILES),
            ("-D vol", &["volume"], NO_FILES),
            ("ps --f", &["--filter", "--format"], NO_FILES),
            // Once is enough for `--all`, but not for `--env`.
            ("ps --all --a", &[], NO_FILES),
            ("run -e A=1 --env", &["--env", "--env-file"], NO_FILES),
            ("compose u", &["unpause", "up"], NO_FILES),
            ("compose -f x.yaml up --de", &["--detach"], NO_FILES),
            // The rest belongs to a program.
            ("run alpine --r", &[], NO_FILES),
            ("ps --help ", &[], NO_FILES),
            ("foo ", &[], NO_FILES),
            ("ps --foo ", &[], 0),
        ] {
            let expected: Vec<String> = expected.iter().map(|text| (*text).into()).collect();
            assert_eq!(texts(line), (expected, manner), "{line}");
        }
    }

    #[test]
    fn suggests_values() {
        assert_eq!(texts("run --pull ").0, ["always", "missing", "never"]);
        assert_eq!(texts("run --pull=a").0, ["always", "missing", "never"]);
        assert_eq!(texts("run -it --restart ").0, RESTARTS);
        assert_eq!(texts("run --env-file "), (vec![], 0));
        assert_eq!(texts("run --detach-keys "), (vec!["ctrl-".into()], NO_SPACE));
        assert_eq!(texts("--log-level ").0.len(), 6);
        assert_eq!(texts("compose -f "), (vec!["yaml".into(), "yml".into()], ENDINGS));
        assert_eq!(texts("compose --project-directory "), (vec![], FOLDERS));
    }
}
