//! What `--help` prints, and the hints after wrong command lines.

use crate::flags::Flags;
use crate::go::print::quote;
pub use crate::names::PRODUCT;
use crate::names::program;
use crate::spec::{self, Args, Command, Flag};
use crate::sys;

/// `docker container ls`
pub fn command_path(path: &str) -> String {
    if path.is_empty() { program().into() } else { format!("{} {path}", program()) }
}

/// The name of the command that `called` stands for. Aliases show the help of the real command.
fn proper_path(flags: &Flags) -> String {
    command_path(flags.command.proper_name(&flags.path))
}

/// `docker container ls [OPTIONS]`
pub fn usage_line(flags: &Flags) -> String {
    let path = proper_path(flags);
    // Docker has written the usage of this group in another way than that of all others.
    if flags.command.group && flags.command.names[0] == "volume" {
        return format!("{path} COMMAND");
    }
    if flags.command.usage.is_empty() {
        return path;
    }
    format!("{path} {}", flags.command.usage.replace("docker ", &format!("{} ", program())))
}

/// What comes after a message about a wrong flag.
pub fn usage_hint(flags: &Flags) -> String {
    let path = proper_path(flags);
    let is_bare = flags.command.group && flags.command.is_buildx();
    let usage = if is_bare { path.clone() } else { usage_line(flags) };
    format!("Usage:  {usage}\n\nRun '{path} --help' for more information")
}

pub fn wrong_args(flags: &Flags) -> String {
    match flags.command.is_buildx() {
        true if flags.command.group => format!("ERROR: unknown command: {}", quote(&flags.args[0])),
        true => format!("ERROR: {}", about_args(flags)),
        false => about_args(flags),
    }
}

fn about_args(flags: &Flags) -> String {
    let path = proper_path(flags);
    let program = program();
    let hint = usage_hint(flags);
    if flags.command.group {
        return format!("{program}: unknown command: {path} {}\n\n{hint}", flags.args[0]);
    }
    let arguments = |count: usize| format!("{count} argument{}", if count == 1 { "" } else { "s" });
    let problem = match flags.command.args {
        Args::Any | Args::Exactly(0) => "accepts no arguments".into(),
        Args::Exactly(count) => format!("requires {}", arguments(count)),
        Args::AtMost(most) => format!("requires at most {}", arguments(most)),
        Args::Between(least, most) => {
            format!("requires at least {least} and at most {}", arguments(most))
        }
        Args::AtLeast(least) => {
            // This one says "See" in Docker, too.
            let hint = hint.replacen("\n\nRun ", "\n\nSee ", 1);
            return format!("{program}: '{path}' requires at least {}\n\n{hint}", arguments(least));
        }
    };
    format!("{program}: '{path}' {problem}\n\n{hint}")
}

/// The help of one command or group.
pub fn text(flags: &Flags) -> String {
    let command = &flags.command;
    let path = proper_path(flags);
    let mut out = String::from("Usage:  ");
    if command.group && command.usage.is_empty() {
        out.push_str(&format!("{path} COMMAND"));
    } else {
        out.push_str(&usage_line(flags));
    }
    out.push_str("\n\n");
    out.push_str(&with_product(&command.about));
    if command.names.len() > 1 {
        let names = command.names.iter().skip(usize::from(command.one_name));
        let names: Vec<String> = names.map(|name| command_path(name)).collect();
        out.push_str(&format!("\n\nAliases:\n  {}", names.join(", ")));
    }
    if command.flags.iter().any(|flag| !flag.hidden) {
        out.push_str("\n\nOptions:\n");
        out.push_str(flag_table(&command.flags).trim_end());
    }
    if command.group {
        out.push_str("\n\nCommands:");
        // Docker Compose has a hidden command with a name that is this long.
        let widest = if command.names[0] == "compose" { 23 } else { 11 };
        out.push_str(&command_table(&commands_in(command.names[0]), widest));
        out.push_str(&format!(
            "\n\nRun '{path} COMMAND --help' for more information on a command."
        ));
    }
    out + "\n"
}

pub fn with_product(text: &str) -> String {
    text.replace("$Docker", product()).replace("$docker", program())
}

/// The name for people.
pub fn product() -> &'static str {
    if program().starts_with("docker") { "Docker" } else { PRODUCT }
}

/// The commands of a group with their short texts, in alphabetical order.
pub fn commands_in(group: &str) -> Vec<(String, String)> {
    let mut commands: Vec<(String, String)> = spec::all()
        .iter()
        .filter_map(|command| {
            let name = command.name_in(group)?;
            let last = name.rsplit(' ').next().unwrap_or(name);
            Some((last.to_owned(), with_product(command.short)))
        })
        .collect();
    commands.sort();
    commands
}

/// The names take at least `width` characters.
pub fn command_table(commands: &[(String, String)], width: usize) -> String {
    let longest = commands.iter().map(|(name, _)| name.len()).max().unwrap_or(0).max(width);
    commands.iter().map(|(name, about)| format!("\n  {name:longest$} {about}")).collect()
}

/// How wide the help can be. Docker asks the standard input, not the output.
fn help_width() -> i64 {
    sys::window_size(sys::INPUT).map_or(80, |size| i64::from(size.columns)) - 1
}

pub fn flag_table(flags: &[Flag]) -> String {
    let shown: Vec<(String, &Flag)> =
        flags.iter().filter(|flag| !flag.hidden).map(|flag| (flag_names(flag), flag)).collect();
    // One more for the character that Docker's client has between the names and the text.
    let widest = shown.iter().map(|(names, _)| names.len()).max().unwrap_or(0) + 1;
    let columns = help_width();
    let mut out = String::new();
    for (names, flag) in shown {
        let spaces = " ".repeat(widest - names.len());
        let text = wrap(widest as i64 + 2, columns, &with_product(&flag.about));
        out.push_str(&format!("{names} {spaces} {text}\n"));
    }
    out
}

fn flag_names(flag: &Flag) -> String {
    let mut names = match flag.letter {
        Some(letter) => format!("  -{letter}, --{}", flag.name),
        None => format!("      --{}", flag.name),
    };
    if !flag.kind.is_empty() {
        names.push(' ');
        names.push_str(flag.kind);
    }
    names
}

/// Breaks a text into lines behind `indent` columns, as `pflag` does it.
fn wrap(mut indent: i64, columns: i64, text: &str) -> String {
    let break_line = |indent: i64| format!("\n{}", " ".repeat(indent.max(0) as usize));
    if columns == 0 {
        return text.replace('\n', &break_line(indent));
    }
    let mut out = String::new();
    let mut room = columns - indent;
    if room < 24 {
        // Not enough space next to the names. Begin a new line.
        indent = 16;
        room = columns - indent;
        out.push_str(&break_line(indent));
    }
    if room < 24 {
        return text.replace('\n', &out);
    }
    const SLOP: usize = 5;
    let room = room as usize - SLOP;
    let mut rest = text;
    loop {
        let (line, after) = split_line(room, SLOP, rest);
        out.push_str(&line.replace('\n', &break_line(indent)));
        if after.is_empty() {
            return out;
        }
        out.push_str(&break_line(indent));
        rest = after;
    }
}

fn split_line(room: usize, slop: usize, text: &str) -> (&str, &str) {
    if room + slop > text.len() {
        return (text, "");
    }
    let mut end = room;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let space = match text[..end].rfind([' ', '\t', '\n']) {
        None | Some(0) => return (text, ""),
        Some(space) => space,
    };
    let at = match text[..end].rfind('\n') {
        Some(newline) if newline > 0 && newline < space => newline,
        _ => space,
    };
    (&text[..at], &text[at + 1..])
}

/// The help of the program itself.
pub fn overview() -> String {
    const COMMON: &[&str] = &[
        "run", "exec", "ps", "build", "pull", "push", "images", "login", "logout", "search",
        "version", "info",
    ];
    let commands = spec::all();
    let mut common = Vec::new();
    let mut groups = Vec::new();
    let mut others = Vec::new();
    let mut own = Vec::new();
    for command in &commands {
        let Some(name) = command.name_in("") else { continue };
        let entry = (name.to_owned(), with_product(command.short));
        if command.group {
            groups.push(entry);
        } else if COMMON.contains(&name) {
            common.push(entry);
        } else if command.is_own() {
            own.push(entry);
        } else {
            others.push(entry);
        }
    }
    common.sort_by_key(|(name, _)| COMMON.iter().position(|other| other == name));
    groups.sort();
    others.sort();
    let program = program();
    let mut out = format!("Usage:  {program} [OPTIONS] COMMAND\n\n");
    out.push_str("A self-sufficient runtime for containers\n");
    for (title, commands) in [
        ("Common Commands", common),
        ("Management Commands", groups),
        ("Commands", others),
        ("Only in Cauldron", own),
    ] {
        out.push_str(&format!("\n{title}:{}\n", command_table(&commands, 11)));
    }
    out.push_str("\nGlobal Options:\n");
    out.push_str(&flag_table(&global_flags()));
    out.push_str(&format!("\nRun '{program} COMMAND --help' for more information on a command.\n"));
    out
}

/// The flags in front of the command.
pub fn global_flags() -> Vec<Flag> {
    let mut flags = spec::shared_flags("@global");
    let folder = crate::config::default_folder();
    for flag in &mut flags {
        flag.about = flag.about.replace("$config", &folder);
        flag.default = flag.default.replace("$config", &folder);
    }
    flags
}

/// The program as a command, for messages about its own flags.
pub fn root() -> Flags {
    let usage = "[OPTIONS] COMMAND [ARG...]".into();
    let command = Command {
        names: vec![""],
        usage,
        flags: global_flags(),
        flags_first: true,
        ..Command::default()
    };
    Flags::new(command, "")
}
