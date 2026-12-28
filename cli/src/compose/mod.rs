//! `cauldron compose`, with the commands and flags of Docker Compose.
//!
//! wci does the work, behind `/cauldron/v1/projects`, so that the editor and this command do the
//! same. Here is what people see: the flags, the progress, and the output of the containers.

mod block;
mod changes;
pub mod completion;
mod containers;
pub mod display;
mod lists;
pub mod logs;
pub mod operation;
mod project;
mod stats;

use crate::cli::Cli;
use crate::commands;
use crate::failure::{Failure, Result};
use crate::flags::{Flags, Stop};
use crate::go::print::quote;
use crate::help;
use crate::json::json;
use crate::names::{COMPOSE_VERSION, PRODUCT, VERSION, program};
use crate::output::{line, note, show};
use crate::spec::{self, Args};
use crate::style::{RED, Style};
use crate::sys::{ERRORS, OUTPUT};
use display::{Look, Mode};
use std::cell::OnceCell;
use std::env;
use wci_api::projects::Reference;

/// What every command has at hand.
pub struct Compose {
    pub cli: Cli,
    /// The flags in front of the command.
    pub root: Flags,
    pub look: Look,
    /// Nobody sees anything but the answer.
    pub is_completing: bool,
    project: OnceCell<Reference>,
}

impl Compose {
    fn new(cli: Cli, root: Flags, look: Look) -> Compose {
        Compose { cli, root, look, is_completing: false, project: OnceCell::new() }
    }
}

type Action = fn(&Compose, &Flags) -> Result;

fn action(name: &str) -> Option<Action> {
    Some(match name.strip_prefix("compose ")? {
        "attach" => containers::attach,
        "build" => changes::build,
        "commit" => containers::commit,
        "config" => lists::config,
        "cp" => containers::cp,
        "create" => changes::create,
        "down" => changes::down,
        "events" => lists::events,
        "exec" => containers::exec,
        "export" => containers::export,
        "images" => lists::images,
        "kill" => changes::kill,
        "logs" => logs::logs,
        "ls" => lists::ls,
        "pause" => changes::pause,
        "port" => lists::port,
        "ps" => lists::ps,
        "pull" => changes::pull,
        "push" => containers::push,
        "restart" => changes::restart,
        "rm" => changes::rm,
        "run" => containers::run,
        "scale" => changes::scale,
        "start" => changes::start,
        "stats" => stats::stats,
        "stop" => changes::stop,
        "top" => lists::top,
        "unpause" => changes::unpause,
        "up" => changes::up,
        "volumes" => lists::volumes,
        "wait" => changes::wait,
        "watch" => changes::watch,
        _ => return None,
    })
}

/// The words after `docker-compose` as words after `docker`. It has the flags of both programs.
pub fn with_command(words: Vec<String>) -> Vec<String> {
    const SWITCHES: &[&str] = &["--debug", "-D", "--tls", "--tlsverify"];
    const VALUES: &[&str] =
        &["--tlscacert", "--tlscert", "--tlskey", "--host", "-H", "--context", "--log-level"];
    let (mut global, mut own) = (Vec::new(), Vec::new());
    let mut words = words.into_iter().peekable();
    // The shell asks for suggestions.
    global.extend(words.next_if(|word| word.starts_with("__complete")));
    while let Some(word) = words.next() {
        let name = word.split('=').next().unwrap_or(&word);
        match word.as_str() {
            "--verbose" => global.push("--debug".into()),
            "-h" => own.push("--help".into()),
            "--version" | "-v" => own.push("version".into()),
            _ if SWITCHES.contains(&name) => global.push(word),
            _ if VALUES.contains(&name) => {
                let has_value = word.contains('=');
                global.push(word);
                if !has_value {
                    let Some(value) = words.next() else { return global };
                    global.push(value);
                }
            }
            _ => {
                let is_command = !word.starts_with('-');
                own.push(word);
                if is_command {
                    break;
                }
            }
        }
    }
    global.push("compose".into());
    global.into_iter().chain(own).chain(words).collect()
}

/// For questions that show nothing but their answer.
pub fn prepare(global: &Flags, root: &Flags) -> Result<Compose> {
    let look = Look::new("never", "quiet")?;
    let compose = Compose::new(Cli::new(global)?, root.clone(), look);
    Ok(Compose { is_completing: true, ..compose })
}

/// `global` are the flags in front of `compose`, and `words` is everything after it.
pub fn run(global: &Flags, words: &[String], wants_help: bool) -> Result {
    let Some(mut group) = spec::find("compose") else { return Err("no compose".into()) };
    // What follows the command belongs to it.
    group.flags_first = true;
    let mut root = Flags::new(group, "compose");
    let wants_help = match root.read(words) {
        Ok(()) => wants_help,
        Err(Stop::Help) => true,
        Err(Stop::Problem(message)) => return Err(message.into()),
    };
    let words = std::mem::take(&mut root.args);
    let Some((name, rest)) = words.split_first() else {
        if root.on("version") {
            print_version("pretty", false);
        } else {
            show(&help::text(&root));
        }
        return Ok(());
    };
    let path = format!("compose {name}");
    let Some(command) = spec::find(&path) else {
        if let Some(reason) = commands::missing(&path) {
            return Err(format!("{PRODUCT} has no command {path}: {reason}").into());
        }
        show(&help::text(&root));
        return Err(format!("unknown docker command: {}", quote(&path)).into());
    };
    let mut flags = Flags::new(command, &path);
    match flags.read(rest) {
        Ok(()) if !wants_help => {}
        Ok(()) | Err(Stop::Help) => {
            show(&help::text(&flags));
            return Ok(());
        }
        Err(Stop::Problem(message)) => return Err(message.into()),
    }
    check_args(&flags)?;
    if name == "version" {
        print_version(flags.text("format"), flags.on("short"));
        return Ok(());
    }
    let action = action(&path);
    let action = action.ok_or_else(|| Failure::new(format!("nothing is behind {path}")))?;
    let cli = Cli::new(global)?;
    let ansi = ansi(&root)?;
    let look = Look::new(&ansi, root.text("progress"))?;
    let is_json = look.mode == Mode::Json;
    if root.changed("workdir") {
        if root.changed("project-directory") {
            return Err("cannot specify DEPRECATED \"--workdir\" and \"--project-directory\". Please use only \"--project-directory\" instead".into());
        }
        let style = Style::of(ERRORS);
        note(style.paint(&[RED], "option '--workdir' is DEPRECATED at root level! Please use '--project-directory' instead."));
    }
    check_parallel(&root)?;
    if root.on("dry-run") || flags.on("dry-run") {
        return Err(format!(
            "{PRODUCT} has no --dry-run for {path}. To see what a project is made of, run '{} compose config'",
            program()
        )
        .into());
    }
    let result = action(&Compose::new(cli, root, look), &flags);
    if !is_json {
        return result;
    }
    result.map_err(|failure| {
        failure.map_message(|text| match text {
            "" => String::new(),
            text => json!({ "error": true, "message": text }).to_string(),
        })
    })
}

/// Only the messages of these two are like those of Docker's own commands.
fn check_args(flags: &Flags) -> Result {
    if matches!(flags.path.as_str(), "compose cp" | "compose wait") {
        return flags.check_args();
    }
    let count = flags.args.len();
    let wanted = flags.command.args;
    if spec::range(wanted).contains(&count) {
        return Ok(());
    }
    Err(Failure::new(match wanted {
        Args::Any | Args::Exactly(0) => {
            let path = help::command_path(&flags.path);
            format!("unknown command {} for {}", quote(&flags.args[0]), quote(&path))
        }
        Args::Exactly(wanted) => format!("accepts {wanted} arg(s), received {count}"),
        Args::AtLeast(least) => {
            format!("requires at least {least} arg(s), only received {count}")
        }
        Args::AtMost(most) => format!("accepts at most {most} arg(s), received {count}"),
        Args::Between(least, most) => {
            format!("accepts between {least} and {most} arg(s), received {count}")
        }
    }))
}

/// `never`, `always` or `auto`: whether colours and moving lines are allowed.
fn ansi(root: &Flags) -> Result<String> {
    let mut ansi = root.text("ansi").to_owned();
    if root.on("no-ansi") {
        if ansi != "auto" {
            return Err("cannot specify DEPRECATED \"--no-ansi\" and \"--ansi\". Please use only \"--ansi\"".into());
        }
        ansi = "never".into();
        note("option '--no-ansi' is DEPRECATED ! Please use '--ansi' instead.");
    }
    if let Ok(value) = env::var("COMPOSE_ANSI")
        && !root.changed("ansi")
    {
        ansi = value;
    }
    Ok(ansi)
}

/// wci decides itself how much it does at the same time, so this only finds mistakes.
fn check_parallel(root: &Flags) -> Result {
    match env::var("COMPOSE_PARALLEL_LIMIT") {
        Ok(value) if !root.changed("parallel") && value.parse::<i64>().is_err() => {
            let value = quote(&value);
            Err(format!("COMPOSE_PARALLEL_LIMIT must be an integer (found: {value})").into())
        }
        _ => Ok(()),
    }
}

/// Whether a variable is on.
fn is_on(name: &str) -> bool {
    env::var(name).is_ok_and(|value| is_yes(&value))
}

/// What Go takes for true, and `y`.
fn is_yes(text: &str) -> bool {
    matches!(text.trim().to_lowercase().as_str(), "y" | "1" | "t" | "true")
}

fn print_version(format: &str, short: bool) {
    match format {
        _ if short => line(COMPOSE_VERSION),
        "json" => line(json!({ "version": format!("v{COMPOSE_VERSION}") })),
        _ if program().starts_with("docker") => {
            line(format!("Docker Compose version v{COMPOSE_VERSION}"));
        }
        _ => line(format!(
            "{PRODUCT} Compose version {VERSION}, compatible with Docker Compose v{COMPOSE_VERSION}"
        )),
    }
}

impl Compose {
    /// Where notes go that are not the result of a command.
    pub fn info(&self, text: &str) {
        let file = if self.look.info_to_output { OUTPUT } else { ERRORS };
        crate::output::write(file, format!("{text}\n").as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn understands_the_old_program() {
        for (old, new) in [
            ("up -d", "compose up -d"),
            (
                "--verbose -H tcp://a:1 -f x.yaml up -H",
                "--debug -H tcp://a:1 compose -f x.yaml up -H",
            ),
            ("--host=tcp://a:1 -v", "--host=tcp://a:1 compose version"),
            ("-h", "compose --help"),
            ("__complete up w", "__complete compose up w"),
        ] {
            let words = old.split(' ').map(Into::into).collect();
            assert_eq!(with_command(words).join(" "), new);
        }
    }

    #[test]
    fn every_command_does_something() {
        for command in spec::all() {
            let name = command.names[0];
            if name.starts_with("compose ") && name != "compose version" {
                assert!(action(name).is_some(), "{name}");
            }
        }
    }
}
