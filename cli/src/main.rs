//! The command `cauldron`. It does what Docker's client does, with the same words, and works with
//! everything that has Docker's API: with wci in Cauldron, and with a real Docker.

// The request that creates a container has many fields.
#![recursion_limit = "256"]

mod base64;
mod build;
mod canvas;
mod checks;
mod cli;
mod commands;
mod completion;
mod compose;
mod config;
mod create;
mod credentials;
mod engine;
mod failure;
mod files;
mod filters;
mod flags;
mod format;
mod go;
mod help;
mod http;
mod inspect;
mod json;
mod mounts;
mod names;
mod output;
mod platform;
mod progress;
mod prompt;
mod proxies;
mod reference;
mod since;
mod spec;
mod stream;
mod style;
mod sys;
mod tar;
mod tree;

use cli::Cli;
use failure::{Failure, Result};
use flags::{Flags, Stop};
use names::{DOCKER_VERSION, PRODUCT, VERSION, program};
use output::{line, note, show};

fn main() {
    let mut words = std::env::args_os().map(|word| word.to_string_lossy().into_owned());
    let called = words.next().unwrap_or_default();
    let mut words: Vec<String> = words.collect();
    if names::set_program(&called) {
        words = compose::with_command(words);
    }
    if let Err(failure) = run(&words) {
        if !failure.message.is_empty() {
            note(&failure);
        }
        std::process::exit(failure.code);
    }
}

fn run(words: &[String]) -> Result {
    let first = words.first().map_or("", String::as_str);
    if let Some((_, with_meaning)) = completion::COMMANDS.iter().find(|(name, _)| *name == first) {
        return completion::complete(&words[1..], *with_meaning);
    }
    let mut global = help::root();
    let wants_help = match global.read(words) {
        Ok(()) => false,
        Err(Stop::Help) => true,
        Err(Stop::Problem(message)) => return Err(flags::problem(&global, &message)),
    };
    if global.on("version") {
        line(version());
        return Ok(());
    }
    let words = std::mem::take(&mut global.args);
    let Some((name, rest)) = words.split_first() else {
        // Without any command this is the answer to nothing, and not a result.
        let text = help::overview();
        if wants_help {
            show(&text)
        } else {
            output::write(sys::ERRORS, text.as_bytes())
        }
        return Ok(());
    };
    if name == "help" {
        return help_about(rest);
    }
    if name == "compose" {
        return compose::run(&global, rest, wants_help);
    }
    command(&global, name, rest, wants_help)
}

fn version() -> String {
    match program() {
        "docker" => format!("Docker version {DOCKER_VERSION}, build {PRODUCT} {VERSION}"),
        _ => format!("{PRODUCT} version {VERSION}, compatible with Docker {DOCKER_VERSION}"),
    }
}

/// `path` is the name of a command, and `words` are all that come after it.
fn command(global: &Flags, path: &str, words: &[String], wants_help: bool) -> Result {
    let Some(command) = spec::find(path) else {
        if words.iter().any(|word| word == "--help") || wants_help {
            show(&help::overview());
            return Ok(());
        }
        return Err(unknown(path));
    };
    let mut flags = Flags::new(command, path);
    if flags.command.group {
        return group(global, flags, words, wants_help);
    }
    match flags.read(words) {
        Ok(()) if !wants_help => {}
        Ok(()) | Err(Stop::Help) => {
            show(&help::text(&flags));
            return Ok(());
        }
        Err(Stop::Problem(message)) => return Err(flags::problem(&flags, &message)),
    }
    flags.check_args()?;
    let cli = Cli::new(global)?;
    cli.check_support(&flags)?;
    let action = commands::action(flags.command.names[0]);
    let action = action.ok_or_else(|| Failure::new(format!("nothing is behind {path}")))?;
    action(&cli, &flags)
}

/// Commands such as `container` only have others below them.
fn group(global: &Flags, mut flags: Flags, words: &[String], wants_help: bool) -> Result {
    let first = words.iter().position(|word| !word.starts_with('-')).unwrap_or(words.len());
    let wants_help = match flags.read(&words[..first]) {
        Ok(()) => wants_help,
        Err(Stop::Help) => true,
        Err(Stop::Problem(message)) => return Err(flags::problem(&flags, &message)),
    };
    let Some((name, rest)) = words[first..].split_first() else {
        let text = help::text(&flags);
        if wants_help || flags.command.is_buildx() {
            show(&text)
        } else {
            output::write(sys::ERRORS, text.as_bytes())
        }
        return Ok(());
    };
    let path = format!("{} {name}", flags.path);
    if spec::find(&path).is_some() {
        return command(global, &path, rest, wants_help);
    }
    if wants_help || rest.iter().any(|word| word == "--help") {
        show(&help::text(&flags));
        return Ok(());
    }
    if commands::missing(&path).is_some() {
        return Err(unknown(&path));
    }
    if flags.command.is_buildx() {
        show(&help::text(&flags));
    }
    flags.args = vec![name.clone()];
    Err(Failure::new(help::wrong_args(&flags)))
}

fn help_about(words: &[String]) -> Result {
    if words.is_empty() {
        show(&help::overview());
        return Ok(());
    }
    let path = words.join(" ");
    let Some(command) = spec::find(&path) else {
        // What follows the last group that there is.
        let known =
            (1..words.len()).rev().find(|count| spec::find(&words[..*count].join(" ")).is_some());
        let topic = words[known.unwrap_or(0)..].join(" ");
        return Err(format!("unknown help topic: {topic}").into());
    };
    show(&help::text(&Flags::new(command, &path)));
    Ok(())
}

fn unknown(name: &str) -> Failure {
    let program = program();
    if let Some(reason) = commands::missing(name) {
        return Failure::new(format!("{program}: {PRODUCT} has no command {name}: {reason}"));
    }
    Failure::new(format!(
        "{program}: unknown command: {program} {name}\n\nRun '{program} --help' for more information"
    ))
}
