//! What each command takes, and what its help says. The files `commands/*.txt` have all of it.

use crate::names::program;
use std::ops::RangeInclusive;

const DOCKER: &str = include_str!("commands/docker.txt");
const COMPOSE: &str = include_str!("commands/compose.txt");
const CAULDRON: &str = include_str!("commands/cauldron.txt");

/// What the help of a flag `--format` says, which many commands share.
const FORMAT: &str = "Format output using a custom template:
'json':             Print in JSON format
'TEMPLATE':         Print output using the given Go template.
Refer to https://docs.docker.com/go/formatting/ for more information about formatting output with templates";
const FORMAT_TABLE: &str = "Format output using a custom template:
'table':            Print output in table format with column headers (default)
'table TEMPLATE':   Print output in table format using the given Go template
'json':             Print in JSON format
'TEMPLATE':         Print output using the given Go template.
Refer to https://docs.docker.com/go/formatting/ for more information about formatting output with templates";

#[derive(Clone, Debug, Default)]
pub struct Command {
    /// All the ways to call it, for example `container ls`, `container ps` and `ps`.
    pub names: Vec<&'static str>,
    /// Works, too, but the help does not mention it.
    pub silent_name: Option<&'static str>,
    /// The help calls it by the first name, whatever the user has typed.
    pub one_name: bool,
    /// Docker could have a command with this name one day. So `docker` does not know ours.
    pub not_as_docker: bool,
    /// It only has commands below it.
    pub group: bool,
    /// What follows its name.
    pub usage: String,
    pub args: Args,
    /// Everything after the first argument belongs to a program.
    pub flags_first: bool,
    /// One line for the list of commands.
    pub short: &'static str,
    pub about: String,
    pub flags: Vec<Flag>,
}

/// How many arguments a command takes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Args {
    #[default]
    Any,
    Exactly(usize),
    AtLeast(usize),
    AtMost(usize),
    Between(usize, usize),
}

#[derive(Clone, Debug, Default)]
pub struct Flag {
    pub name: &'static str,
    pub letter: Option<char>,
    /// The type, as the help shows it. A switch has none.
    pub kind: &'static str,
    /// How a value is checked, see `checks.rs`.
    pub check: &'static str,
    pub default: String,
    pub about: String,
    pub hidden: bool,
    /// The same as this other flag.
    pub same_as: Option<&'static str>,
    /// Why nobody should use it any more.
    pub deprecated: Option<&'static str>,
    /// The API has it since this version.
    pub api: Option<&'static str>,
    /// Only this kind of engine has it, for example with Windows.
    pub only_with: Option<&'static str>,
}

impl Command {
    /// The name in the group with the name `path`. Commands that are in several places have a name
    /// in each.
    pub fn name_in(&self, path: &str) -> Option<&'static str> {
        self.names.iter().copied().find(|name| group_of(name) == path)
    }

    /// Docker has these commands in a plugin, with ways of its own.
    pub fn is_buildx(&self) -> bool {
        self.names[0].split(' ').next() == Some("buildx")
    }

    /// The name that belongs to one of its aliases: `container ls` for `container ps`.
    pub fn proper_name(&self, called: &str) -> &'static str {
        let own = if self.one_name { None } else { self.name_in(group_of(called)) };
        own.unwrap_or(self.names[0])
    }

    pub fn flag(&self, name: &str) -> Option<&Flag> {
        self.flags.iter().find(|flag| flag.name == name)
    }

    /// Whether only Cauldron has it. No command of Docker has a hyphen in its name.
    pub fn is_own(&self) -> bool {
        self.not_as_docker || self.names[0].contains('-')
    }

    fn is_there(&self) -> bool {
        !self.not_as_docker || program() != "docker"
    }
}

/// `container` for `container ls`, and nothing for `ps`.
pub fn group_of(name: &str) -> &str {
    name.rsplit_once(' ').map_or("", |(group, _)| group)
}

/// All commands, without their flags.
pub fn all() -> Vec<Command> {
    blocks()
        .filter(|(head, _)| !head.starts_with('@'))
        .map(|(head, body)| read(head, body))
        .filter(Command::is_there)
        .collect()
}

/// A command by one of its names, with its flags.
pub fn find(name: &str) -> Option<Command> {
    let (head, body) = blocks().find(|(head, body)| {
        let silent = body.lines().find_map(|line| line.strip_prefix("also "));
        head.split(", ").any(|other| other == name) || silent == Some(name)
    })?;
    let mut command = Some(read(head, body)).filter(Command::is_there)?;
    for line in body.lines() {
        if let Some(name) = line.strip_prefix("include ") {
            command.flags.extend(shared_flags(name));
        }
    }
    command.flags.extend(read_flags(body));
    command.flags.sort_by(|a, b| a.name.cmp(b.name));
    Some(command)
}

/// The flags of a block with a name such as `@container`.
pub fn shared_flags(name: &str) -> Vec<Flag> {
    blocks().find(|(head, _)| *head == name).map(|(_, body)| read_flags(body)).unwrap_or_default()
}

/// The headlines and what belongs to them.
fn blocks() -> impl Iterator<Item = (&'static str, &'static str)> {
    let files = [DOCKER, COMPOSE, CAULDRON].into_iter();
    let blocks = files.flat_map(|file| file.split("\n== ").skip(1));
    blocks.map(|block| block.split_once('\n').unwrap_or((block, "")))
}

fn read(head: &'static str, body: &'static str) -> Command {
    let mut command = Command { names: head.split(", ").collect(), ..Command::default() };
    let mut about: Vec<&'static str> = Vec::new();
    for line in body.lines() {
        if is_flag(line) {
            break;
        }
        // The settings are at the beginning, before the text.
        if about.is_empty() {
            let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
            match word {
                "group" if rest.is_empty() => command.group = true,
                "usage" => command.usage = rest.replace("\\n", "\n").replace("\\t", "\t"),
                "args" => command.args = read_args(rest),
                "flags" if rest == "before arguments" => command.flags_first = true,
                "also" => command.silent_name = Some(rest),
                "one" if rest == "name" => command.one_name = true,
                "not" if rest == "as docker" => command.not_as_docker = true,
                "short" => command.short = rest,
                "include" => {}
                _ => about.push(line),
            }
            continue;
        }
        about.push(line);
    }
    if command.short.is_empty() {
        command.short = about.first().unwrap_or(&"");
    }
    command.about = about.join("\n").trim().to_owned();
    command
}

fn read_args(text: &str) -> Args {
    let number = |text: &str| text.parse().unwrap_or(0);
    match text.split_once("..") {
        None => Args::Exactly(number(text)),
        Some(("", most)) => Args::AtMost(number(most)),
        Some((least, "")) => Args::AtLeast(number(least)),
        Some((least, most)) => Args::Between(number(least), number(most)),
    }
}

fn is_flag(line: &str) -> bool {
    line.starts_with("  -")
}

fn read_flags(body: &'static str) -> Vec<Flag> {
    let mut flags: Vec<Flag> = Vec::new();
    for line in body.lines() {
        if is_flag(line) {
            flags.push(read_flag(line.trim_start()));
        } else if let (Some(flag), Some(more)) = (flags.last_mut(), line.strip_prefix("    | ")) {
            flag.about.push('\n');
            flag.about.push_str(more);
        }
    }
    for flag in &mut flags {
        flag.default = default_in(&flag.about);
    }
    flags
}

fn read_flag(line: &'static str) -> Flag {
    let (names, mut about) = line.split_once("  ").unwrap_or((line, ""));
    let mut flag = Flag::default();
    for word in names.split(' ') {
        if let Some(name) = word.strip_prefix("--") {
            flag.name = name;
        } else if let Some(letter) = word.strip_prefix('-') {
            flag.letter = letter.chars().next();
        } else {
            (flag.kind, flag.check) = word.split_once(':').unwrap_or((word, ""));
        }
    }
    while let Some((note, rest)) = about.strip_prefix('{').and_then(|rest| rest.split_once("} ")) {
        about = rest;
        let (word, value) = note.split_once(": ").unwrap_or((note, ""));
        match word {
            "hidden" => flag.hidden = true,
            "same" => (flag.same_as, flag.hidden) = (Some(value), true),
            "deprecated" => (flag.deprecated, flag.hidden) = (Some(value), true),
            "api" => flag.api = Some(value),
            _ => (flag.only_with, flag.hidden) = (Some(word), true),
        }
    }
    flag.about = match about.strip_prefix("$format-table") {
        Some(rest) => format!("{FORMAT_TABLE}{rest}"),
        None if about == "$format" => FORMAT.into(),
        None => about.into(),
    };
    flag
}

/// The help says what the default is: `(default "bridge")`. Several words are a sentence for people,
/// such as `(default to stdout)`.
fn default_in(about: &str) -> String {
    let Some((_, rest)) = about.rsplit_once("(default ") else { return String::new() };
    let Some(value) = rest.strip_suffix(')') else { return String::new() };
    match value.strip_prefix('"').and_then(|value| value.strip_suffix('"')) {
        Some(text) => text.into(),
        None if matches!(value, "[]" | "map[]") || value.contains(' ') => String::new(),
        None => value.into(),
    }
}

/// The smallest and the largest number of arguments.
pub fn range(args: Args) -> RangeInclusive<usize> {
    match args {
        Args::Any => 0..=usize::MAX,
        Args::Exactly(count) => count..=count,
        Args::AtLeast(least) => least..=usize::MAX,
        Args::AtMost(most) => 0..=most,
        Args::Between(least, most) => least..=most,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_command() {
        let commands = all();
        assert!(commands.len() > 60);
        for command in &commands {
            let name = command.names[0];
            assert!(!command.short.is_empty(), "{name} has no text");
            let found = find(name).unwrap_or_else(|| panic!("{name} was not found"));
            for flag in &found.flags {
                assert!(!flag.name.is_empty() && !flag.about.is_empty(), "{name} --{}", flag.name);
                if let Some(other) = flag.same_as {
                    assert!(found.flag(other).is_some(), "{name} --{} is like nothing", flag.name);
                }
            }
        }
    }

    #[test]
    fn knows_what_the_text_says() {
        let run = find("run").unwrap();
        assert_eq!(run.proper_name("run"), "run");
        assert_eq!(run.args, Args::AtLeast(1));
        assert!(run.flags_first);
        assert_eq!(run.flag("pull").unwrap().default, "missing");
        assert_eq!(run.flag("env").unwrap().letter, Some('e'));
        assert_eq!(run.flag("env").unwrap().check, "env");
        assert_eq!(run.flag("net").unwrap().same_as, Some("network"));
        let ls = find("container ps").unwrap();
        assert_eq!(ls.proper_name("container ps"), "container ls");
        assert_eq!(ls.flag("last").unwrap().default, "-1");
        assert_eq!(find("compose config").unwrap().flag("output").unwrap().default, "");
        assert!(find("image rmi").is_some());
        assert!(find("images rmi").is_none());
    }

    #[test]
    fn own_commands_have_names_of_their_own() {
        let names = |file: &'static str| {
            let blocks = file.split("\n== ").skip(1).filter_map(|block| block.lines().next());
            blocks.flat_map(|head| head.split(", ")).filter(|name| !name.starts_with('@'))
        };
        let plain: Vec<&str> = names(CAULDRON).filter(|name| !name.contains('-')).collect();
        // `docker open` is not ours, see own.txt.
        assert_eq!(plain, ["open"]);
        assert!(find("open").unwrap().not_as_docker);
        assert!(!names(CAULDRON).any(|name| name.contains(' ')));
        assert!(!names(DOCKER).chain(names(COMPOSE)).any(|name| name.contains('-')));
    }
}
