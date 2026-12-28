//! What the statements of a Dockerfile mean. Variables have no value yet.

use crate::error::{Error, Lines, Result};
use crate::go::{duration, quote, suggest, with_suggestion};
use crate::lint::{self, Checks, Linter, Warning};
use crate::mount;
use crate::parser::{Document, Parsed, Statement};
use std::cell::RefCell;
use wci_api::containers::HealthCheck;
use wci_api::room::Room;

#[derive(Clone, Debug, PartialEq)]
pub struct Instruction {
    /// As it is written, for example `RUN` or `run`.
    pub name: String,
    /// The whole instruction on one line.
    pub text: String,
    pub lines: Lines,
    pub comments: Vec<String>,
    pub kind: Kind,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Add(Copy),
    /// Each has a name and perhaps a value.
    Arg(Vec<(String, Option<String>)>),
    Cmd(Command),
    Copy(Copy),
    Entrypoint(Command),
    Env(Vec<Pair>),
    Expose(Vec<String>),
    From(From),
    Healthcheck(HealthCheck),
    Label(Vec<Pair>),
    Maintainer(String),
    /// An instruction for the images that are built from this one.
    OnBuild(String),
    Run(Run),
    Shell(Vec<String>),
    StopSignal(String),
    User(String),
    Volume(Vec<String>),
    Workdir(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub name: String,
    pub value: String,
    /// The old form with a space instead of `=`.
    pub is_old: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct From {
    pub image: String,
    /// In small letters.
    pub name: Option<String>,
    pub platform: String,
}

/// `COPY` and `ADD`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Copy {
    pub sources: Vec<String>,
    /// Here-documents, which become files with their names.
    pub documents: Vec<Document>,
    pub destination: String,
    /// A stage or an image, instead of the context.
    pub from: Option<String>,
    pub owner: String,
    pub mode: String,
    /// The files become a layer that does not depend on what was there before.
    pub is_link: bool,
    pub excludes: Vec<String>,
    /// The folders above the files are copied, too.
    pub keeps_parents: bool,
    pub checksum: String,
    pub keeps_git_folder: Option<bool>,
    pub unpacks: Option<bool>,
}

/// A program with its arguments, or one text for a shell.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Command {
    pub words: Vec<String>,
    pub needs_shell: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Run {
    pub command: Command,
    pub documents: Vec<Document>,
    /// Each as it is written.
    pub mounts: Vec<String>,
    pub network: Network,
    /// `--security=insecure`
    pub is_privileged: bool,
    pub devices: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Network {
    #[default]
    Default,
    None,
    Host,
}

/// Everything from one `FROM` to the next.
#[derive(Clone, Debug, PartialEq)]
pub struct Stage {
    pub from: From,
    /// The `FROM` itself.
    pub start: Instruction,
    pub instructions: Vec<Instruction>,
}

/// A whole Dockerfile.
#[derive(Clone, Debug)]
pub struct Dockerfile {
    /// `ARG` before the first `FROM`.
    pub arguments: Vec<Instruction>,
    pub stages: Vec<Stage>,
    pub escape: char,
    pub syntax: Option<String>,
    pub(crate) checks: Checks,
    pub(crate) warnings: RefCell<Vec<Warning>>,
    /// For everything that the file repeats.
    pub(crate) room: Room,
}

const NAMES: [&str; 18] = [
    "ADD",
    "ARG",
    "CMD",
    "COPY",
    "ENTRYPOINT",
    "ENV",
    "EXPOSE",
    "FROM",
    "HEALTHCHECK",
    "LABEL",
    "MAINTAINER",
    "ONBUILD",
    "RUN",
    "SHELL",
    "STOPSIGNAL",
    "USER",
    "VOLUME",
    "WORKDIR",
];

/// A chain of stages takes longer for each one that is there already.
const MOST_STAGES: usize = 1000;

/// Real files need less than a megabyte.
pub(crate) fn room() -> Room {
    Room::new(64 << 20, "the Dockerfile is too large")
}

/// Without a place, because only [`read`] knows it.
type Parts<T> = std::result::Result<T, String>;

impl Dockerfile {
    pub fn parse(text: &str) -> Result<Self> {
        if text.is_empty() {
            return Err("the Dockerfile cannot be empty".into());
        }
        let parsed = crate::parser::parse(text)?;
        let checks = Checks::parse(parsed.check.as_deref().unwrap_or_default())
            .map_err(|error| format!("failed to parse check options: {error}"))?;
        let mut dockerfile = Dockerfile {
            arguments: Vec::new(),
            stages: Vec::new(),
            escape: parsed.escape,
            syntax: parsed.syntax.clone(),
            checks,
            warnings: RefCell::default(),
            room: room(),
        };
        dockerfile.read(&parsed)?;
        Ok(dockerfile)
    }

    fn read(&mut self, parsed: &Parsed) -> Result<()> {
        let linter = Linter::new(self.checks.clone(), &self.warnings);
        for line in &parsed.with_empty_lines {
            linter
                .at(Lines::one(*line), &[])
                .warn(lint::NO_EMPTY_CONTINUATION, "Empty continuation line");
        }
        for statement in &parsed.statements {
            let instruction = read(statement, &self.room).map_err(|error| {
                let line = statement.lines.first;
                let message = format!("dockerfile parse error on line {line}: {}", error.message);
                Error::at(message, statement.lines)
            })?;
            check(&instruction, statement, &linter.at(statement.lines, &statement.comments));
            if matches!(instruction.kind, Kind::From(_)) && self.stages.len() == MOST_STAGES {
                return Err(Error::at("the Dockerfile has too many stages", statement.lines));
            }
            match (&instruction.kind, self.stages.last_mut()) {
                (Kind::From(from), _) => {
                    let from = from.clone();
                    let instructions = Vec::new();
                    self.stages.push(Stage { from, start: instruction, instructions });
                }
                (_, Some(stage)) => stage.instructions.push(instruction),
                (Kind::Arg(_), None) => self.arguments.push(instruction),
                (_, None) => {
                    let message = "no build stage in current context";
                    return Err(Error::at(message, statement.lines));
                }
            }
        }
        if self.stages.is_empty() {
            return Err("dockerfile contains no stages to build".into());
        }
        check_names(&self.stages, &linter);
        check_casing(&self.stages, &linter);
        Ok(())
    }

    pub fn warnings(&self) -> Vec<Warning> {
        self.warnings.borrow().clone()
    }
}

/// Reads one statement.
pub(crate) fn read(statement: &Statement, room: &Room) -> Result<Instruction> {
    let kind = kind(statement, room).map_err(|message| Error::at(message, statement.lines))?;
    Ok(Instruction {
        name: statement.keyword.clone(),
        text: statement.text.trim().into(),
        lines: statement.lines,
        comments: statement.comments.clone(),
        kind,
    })
}

fn kind(statement: &Statement, room: &Room) -> Parts<Kind> {
    let name = statement.keyword.to_ascii_uppercase();
    let arguments = &statement.arguments;
    // BuildKit reads these without looking at flags.
    if !matches!(name.as_str(), "ADD" | "COPY" | "FROM" | "RUN" | "HEALTHCHECK" | "ARG")
        && name != "STOPSIGNAL"
        && NAMES.contains(&name.as_str())
    {
        Flags::read(&statement.flags, &[])?;
    }
    let some = || match arguments.is_empty() {
        true => Err(format!("{name} requires at least one argument")),
        false => Ok(arguments.clone()),
    };
    let one = || match &arguments[..] {
        [argument] => Ok(argument.clone()),
        _ => Err(format!("{name} requires exactly one argument")),
    };
    Ok(match name.as_str() {
        "ADD" => Kind::Add(copy(&name, statement, room)?),
        "ARG" => Kind::Arg(
            some()?.iter().map(|argument| self::argument(argument)).collect::<Parts<_>>()?,
        ),
        "CMD" => Kind::Cmd(command(statement)),
        "COPY" => Kind::Copy(copy(&name, statement, room)?),
        "ENTRYPOINT" => Kind::Entrypoint(command(statement)),
        "ENV" => Kind::Env(pairs(&name, &some()?)?),
        "EXPOSE" => {
            let mut ports = some()?;
            ports.sort();
            Kind::Expose(ports)
        }
        "FROM" => Kind::From(from(statement)?),
        "HEALTHCHECK" => {
            some()?;
            Kind::Healthcheck(health_check(statement)?)
        }
        "LABEL" => Kind::Label(pairs(&name, &some()?)?),
        "MAINTAINER" => Kind::Maintainer(one()?),
        "ONBUILD" => {
            some()?;
            Kind::OnBuild(on_build(statement)?)
        }
        "RUN" => Kind::Run(run(statement)?),
        "SHELL" if some()?.is_empty() || !statement.is_json => {
            return Err("SHELL requires the arguments to be in JSON form".into());
        }
        "SHELL" => Kind::Shell(arguments.clone()),
        "STOPSIGNAL" => Kind::StopSignal(one()?),
        "USER" => Kind::User(one()?),
        "VOLUME" => {
            let paths: Vec<String> = some()?.iter().map(|path| path.trim().to_owned()).collect();
            if paths.iter().any(String::is_empty) {
                return Err("VOLUME specified can not be an empty string".into());
            }
            Kind::Volume(paths)
        }
        "WORKDIR" => Kind::Workdir(one()?),
        _ => {
            let message = format!("unknown instruction: {}", statement.keyword);
            return Err(with_suggestion(message, suggest(&statement.keyword, NAMES, false)));
        }
    })
}

/// The flags of an instruction, such as `--from=build` or `--link`.
struct Flags(Vec<(String, String)>);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Takes {
    /// `--link`, `--link=true` or `--link=false`.
    Switch,
    One,
    Many,
}

impl Flags {
    fn read(flags: &[String], known: &[(&str, Takes)]) -> Parts<Flags> {
        let mut found = Flags(Vec::new());
        for flag in flags {
            let (flag, value) = match flag.split_once('=') {
                Some((flag, value)) => (flag, Some(value)),
                None => (flag.as_str(), None),
            };
            let name = flag.trim_start_matches("--");
            let Some((_, takes)) = known.iter().find(|(known, _)| *known == name) else {
                let names = known.iter().map(|(name, _)| *name);
                let message = format!("unknown flag: {flag}");
                return Err(with_suggestion(message, suggest(name, names, true)));
            };
            if *takes != Takes::Many && found.0.iter().any(|(known, _)| known == name) {
                return Err(format!("duplicate flag specified: {flag}"));
            }
            let value = match (takes, value) {
                (Takes::Switch, None) => "true",
                (_, None) | (Takes::Switch, Some("")) => {
                    return Err(format!("missing a value on flag: {flag}"));
                }
                (Takes::Switch, Some(value))
                    if !["true", "false"].contains(&value.to_lowercase().as_str()) =>
                {
                    return Err(format!("expecting boolean value for flag {flag}, not: {value}"));
                }
                (_, Some(value)) => value,
            };
            found.0.push((name.into(), value.into()));
        }
        Ok(found)
    }

    fn all(&self, name: &str) -> Vec<String> {
        self.0.iter().filter(|(known, _)| known == name).map(|(_, value)| value.clone()).collect()
    }

    fn text(&self, name: &str) -> String {
        self.all(name).pop().unwrap_or_default()
    }

    fn switch(&self, name: &str) -> Option<bool> {
        self.all(name).pop().map(|value| value.eq_ignore_ascii_case("true"))
    }
}

fn argument(text: &str) -> Parts<(String, Option<String>)> {
    match text.split_once('=') {
        Some(("", _)) => Err("ARG names can not be blank".into()),
        Some((name, value)) => Ok((name.into(), Some(value.into()))),
        None => Ok((text.into(), None)),
    }
}

fn pairs(name: &str, arguments: &[String]) -> Parts<Vec<Pair>> {
    let pairs = arguments.chunks(3).map(|pair| match pair {
        [variable, ..] if variable.is_empty() => Err(format!("{name} names can not be blank")),
        [variable, value, sign] => {
            Ok(Pair { name: variable.clone(), value: value.clone(), is_old: sign.is_empty() })
        }
        _ => Err(format!("Bad input to {name}, too many arguments")),
    });
    pairs.collect()
}

fn command(statement: &Statement) -> Command {
    match statement.is_json {
        true => Command { words: statement.arguments.clone(), needs_shell: false },
        false => Command { words: vec![statement.arguments.join(" ")], needs_shell: true },
    }
}

fn copy(name: &str, statement: &Statement, room: &Room) -> Parts<Copy> {
    let Some((destination, sources)) =
        statement.arguments.split_last().filter(|(_, sources)| !sources.is_empty())
    else {
        return Err(format!(
            "{name} requires at least two arguments, but only one was provided. Destination could \
             not be determined"
        ));
    };
    let mut known = vec![
        ("chown", Takes::One),
        ("chmod", Takes::One),
        ("link", Takes::Switch),
        ("exclude", Takes::Many),
    ];
    match name {
        "ADD" => known.extend([
            ("keep-git-dir", Takes::Switch),
            ("checksum", Takes::One),
            ("unpack", Takes::Switch),
        ]),
        _ => known.extend([("from", Takes::One), ("parents", Takes::Switch)]),
    }
    let flags = Flags::read(&statement.flags, &known)?;

    let document = |word: &str| Document::start(word).ok().flatten();
    if document(destination).is_some() {
        return Err(format!("{name} cannot accept a heredoc as a destination"));
    }
    let mut copy = Copy {
        destination: destination.clone(),
        from: Some(flags.text("from")).filter(|from| !from.is_empty()),
        owner: flags.text("chown"),
        mode: flags.text("chmod"),
        is_link: flags.switch("link") == Some(true),
        excludes: flags.all("exclude"),
        keeps_parents: flags.switch("parents") == Some(true),
        checksum: flags.text("checksum"),
        keeps_git_folder: flags.switch("keep-git-dir"),
        unpacks: flags.switch("unpack"),
        ..Default::default()
    };
    for source in sources {
        let start = document(source);
        let read = start.as_ref().and_then(|start| {
            statement.documents.iter().rfind(|document| document.name == start.name)
        });
        match (start, read) {
            (Some(start), read) => {
                // Several can have the same name, and then only the last one counts.
                room.take(read.map_or(0, |read| read.text.len()))?;
                copy.documents.push(read.cloned().unwrap_or(start));
            }
            (None, _) => copy.sources.push(source.clone()),
        }
    }
    Ok(copy)
}

fn from(statement: &Statement) -> Parts<From> {
    let (image, name) = match &statement.arguments[..] {
        [image] => (image, None),
        [image, word, name] if word.eq_ignore_ascii_case("as") => (image, Some(name)),
        _ => return Err("FROM requires either one or three arguments".into()),
    };
    if let Some(name) = name {
        let lower = name.to_lowercase();
        let is_good = lower.starts_with(|c: char| c.is_ascii_lowercase())
            && lower
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.".contains(&b));
        if !is_good {
            return Err(format!(
                "invalid name for build stage: {}, name can't start with a number or contain \
                 symbols",
                quote(name)
            ));
        }
    }
    let flags = Flags::read(&statement.flags, &[("platform", Takes::One)])?;
    Ok(From {
        image: image.clone(),
        name: name.map(|name| name.to_lowercase()),
        platform: flags.text("platform"),
    })
}

fn health_check(statement: &Statement) -> Parts<HealthCheck> {
    let (kind, arguments) = statement.arguments.split_first().expect("somebody has looked");
    let kind = kind.to_uppercase();
    if kind == "NONE" {
        if !arguments.is_empty() {
            return Err("HEALTHCHECK NONE takes no arguments".into());
        }
        return Ok(HealthCheck { test: vec![kind], ..Default::default() });
    }
    let names = ["interval", "timeout", "start-period", "start-interval", "retries"];
    let flags = Flags::read(&statement.flags, &names.map(|name| (name, Takes::One)))?;
    if kind != "CMD" {
        return Err(format!("Unknown type {} in HEALTHCHECK (try CMD)", quote(&kind)));
    }
    if arguments.is_empty() {
        return Err("Missing command after HEALTHCHECK CMD".into());
    }
    let mut test = match statement.is_json {
        true => arguments.to_vec(),
        false => vec![arguments.join(" ")],
    };
    test.insert(0, if statement.is_json { "CMD".into() } else { "CMD-SHELL".into() });

    let time = |name: &str| match flags.text(name).as_str() {
        "" => Ok(0),
        text => match duration(text)? {
            nanoseconds if nanoseconds != 0 && nanoseconds < 1_000_000 => {
                Err(format!("Interval {} cannot be less than 1ms", quote(name)))
            }
            nanoseconds => Ok(nanoseconds),
        },
    };
    let retries = match flags.text("retries").as_str() {
        "" => 0,
        text => text
            .parse::<i32>()
            .map_err(|_| format!("strconv.ParseInt: parsing {}: invalid syntax", quote(text)))?,
    };
    if retries < 0 {
        return Err(format!("--retries cannot be negative ({retries})"));
    }
    Ok(HealthCheck {
        test,
        interval: time("interval")?,
        timeout: time("timeout")?,
        start_period: time("start-period")?,
        start_interval: time("start-interval")?,
        retries: retries.into(),
    })
}

fn on_build(statement: &Statement) -> Parts<String> {
    let trigger = statement.arguments[0].trim().to_uppercase();
    match trigger.as_str() {
        "ONBUILD" => {
            return Err("Chaining ONBUILD via `ONBUILD ONBUILD` isn't allowed".into());
        }
        "MAINTAINER" | "FROM" => {
            return Err(format!("{trigger} isn't allowed as an ONBUILD trigger"));
        }
        _ => {}
    }
    let text = statement.text.trim_start();
    let mut text = text[statement.keyword.len()..].trim_start().to_owned();
    for document in &statement.documents {
        text.push_str(&format!("\n{}{}", document.text, document.name));
    }
    Ok(text)
}

fn run(statement: &Statement) -> Parts<Run> {
    let known = [
        ("mount", Takes::Many),
        ("network", Takes::One),
        ("security", Takes::One),
        ("device", Takes::Many),
    ];
    let flags = Flags::read(&statement.flags, &known)?;
    let mounts = flags.all("mount");
    for mount in &mounts {
        mount::source(mount)?;
    }
    let network = match flags.all("network").first().map(String::as_str) {
        None | Some("default") => Network::Default,
        Some("none") => Network::None,
        Some("host") => Network::Host,
        Some(other) => return Err(format!("invalid network mode {}", quote(other))),
    };
    let is_privileged = match flags.all("security").first().map(String::as_str) {
        None | Some("sandbox") => false,
        Some("insecure") => true,
        Some(other) => return Err(format!("security {} is not valid", quote(other))),
    };
    Ok(Run {
        command: command(statement),
        documents: statement.documents.clone(),
        mounts,
        network,
        is_privileged,
        devices: flags.all("device"),
    })
}

/// Warnings about one instruction.
fn check(instruction: &Instruction, statement: &Statement, linter: &Linter<'_>) {
    match &instruction.kind {
        Kind::Maintainer(_) => {
            let message = "Maintainer instruction is deprecated in favor of using label";
            linter.warn(lint::MAINTAINER_DEPRECATED, message);
        }
        Kind::From(from) => {
            if let [_, word, name] = &statement.arguments[..] {
                if *name != name.to_lowercase() {
                    let message = format!("Stage name '{name}' should be lowercase");
                    linter.warn(lint::STAGE_NAME_CASING, message);
                }
                let keyword = &statement.keyword;
                let is_same = match casing(keyword) {
                    Some(Casing::Lower) => *word == word.to_lowercase(),
                    Some(Casing::Upper) => *word == word.to_uppercase(),
                    // Another rule is about that.
                    None => true,
                };
                if !is_same {
                    let message = format!("'{word}' and '{keyword}' keywords' casing do not match");
                    linter.warn(lint::FROM_AS_CASING, message);
                }
            }
            check_description("FROM", from.name.iter().collect(), &instruction.comments, linter);
        }
        Kind::Arg(arguments) => {
            let names = arguments.iter().map(|(name, _)| name).collect();
            check_description("ARG", names, &instruction.comments, linter);
        }
        _ => {}
    }
}

/// A comment right before a stage or an argument should describe it.
fn check_description(kind: &str, names: Vec<&String>, comments: &[String], linter: &Linter<'_>) {
    let Some(first) = comments.last().and_then(|comment| comment.split(' ').next()) else { return };
    if names.is_empty() || names.iter().any(|name| *name == first) {
        return;
    }
    let example = if let [name] = names[..] { name } else { "<arg_key>" };
    linter.warn(
        lint::INVALID_DEFINITION_DESCRIPTION,
        format!("Comment for {kind} should follow the format: `# {example} <description>`"),
    );
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Casing {
    Lower,
    Upper,
}

fn casing(word: &str) -> Option<Casing> {
    if word == word.to_lowercase() {
        return Some(Casing::Lower);
    }
    (word == word.to_uppercase()).then_some(Casing::Upper)
}

fn check_names(stages: &[Stage], linter: &Linter<'_>) {
    for (index, stage) in stages.iter().enumerate() {
        let Some(name) = &stage.from.name else { continue };
        let linter = linter.at(stage.start.lines, &[]);
        if ["context", "scratch"].contains(&name.as_str()) {
            linter.warn(
                lint::RESERVED_STAGE_NAME,
                format!("Stage name should not use the same name as reserved stage \"{name}\""),
            );
        }
        if stages[..index].iter().any(|stage| stage.from.name.as_ref() == Some(name)) {
            linter.warn(
                lint::DUPLICATE_STAGE_NAME,
                format!("Duplicate stage name \"{name}\", stage names should be unique"),
            );
        }
    }
}

/// All instructions should be written like most of them.
fn check_casing(stages: &[Stage], linter: &Linter<'_>) {
    let instructions =
        || stages.iter().flat_map(|stage| std::iter::once(&stage.start).chain(&stage.instructions));
    let count = |wanted| instructions().filter(|i| casing(&i.name) == Some(wanted)).count();
    let (wanted, name) = match count(Casing::Lower) > count(Casing::Upper) {
        true => (Casing::Lower, "lowercase"),
        false => (Casing::Upper, "uppercase"),
    };
    for instruction in instructions().filter(|i| casing(&i.name) != Some(wanted)) {
        linter.at(instruction.lines, &[]).warn(
            lint::CONSISTENT_INSTRUCTION_CASING,
            format!(
                "Command '{}' should match the case of the command majority ({name})",
                instruction.name
            ),
        );
    }
}
