//! Reads command lines as Docker's client does (which has it from the Go package `pflag`): `-it`,
//! `-p80:80`, `--name web`, `--name=web`, and `--` before arguments that begin with a hyphen.

use crate::checks;
use crate::failure::{Failure, Result};
use crate::go::print::{quote, quote_char};
use crate::go::units::parse_int;
use crate::help;
use crate::spec::{Command, Flag};
use crate::sys::{ERRORS, OUTPUT};

/// A command with the values that the user has given to its flags.
#[derive(Clone, Debug)]
pub struct Flags {
    pub command: Command,
    /// The name with which it was called, for example `container ls`.
    pub path: String,
    pub args: Vec<String>,
    /// How many arguments are in front of `--`.
    pub args_before_dash: Option<usize>,
    /// The flag at the end of the command line, if its value is missing.
    pub unfinished: Option<Flag>,
    values: Vec<(&'static str, Vec<String>)>,
}

/// Why reading a command line has ended early.
pub enum Stop {
    /// `--help`
    Help,
    /// A message for the user.
    Problem(String),
}

impl Flags {
    pub fn new(command: Command, path: &str) -> Flags {
        let path = path.to_owned();
        Flags {
            command,
            path,
            args: Vec::new(),
            args_before_dash: None,
            unfinished: None,
            values: Vec::new(),
        }
    }

    /// Reads all flags. What follows the first argument is not touched if the command says so.
    pub fn read(&mut self, words: &[String]) -> std::result::Result<(), Stop> {
        let mut notes = String::new();
        let wants_help = self.read_quietly(words, &mut notes)?;
        // Only the program itself does not mix its notes with the help.
        let file = if self.path.is_empty() { ERRORS } else { OUTPUT };
        crate::output::write(file, notes.as_bytes());
        if wants_help { Err(Stop::Help) } else { Ok(()) }
    }

    /// Reads all flags without telling the user anything. Returns whether there is `--help`.
    pub fn read_quietly(
        &mut self,
        words: &[String],
        notes: &mut String,
    ) -> std::result::Result<bool, Stop> {
        let mut rest = words;
        let mut wants_help = false;
        while let Some((word, after)) = rest.split_first() {
            rest = after;
            if word == "--" {
                self.args_before_dash = Some(self.args.len());
                self.args.extend(rest.iter().cloned());
                break;
            }
            if !word.starts_with('-') || word == "-" {
                self.args.push(word.clone());
                if self.command.flags_first {
                    self.args.extend(rest.iter().cloned());
                    break;
                }
                continue;
            }
            if let Some(long) = word.strip_prefix("--") {
                rest = self.read_long(word, long, rest, &mut wants_help, notes)?;
            } else {
                rest = self.read_letters(&word[1..], rest, &mut wants_help, notes)?;
            }
        }
        Ok(wants_help)
    }

    fn read_long<'a>(
        &mut self,
        word: &str,
        long: &str,
        rest: &'a [String],
        wants_help: &mut bool,
        notes: &mut String,
    ) -> std::result::Result<&'a [String], Stop> {
        if long.starts_with(['-', '=']) {
            return Err(Stop::Problem(format!("bad flag syntax: {word}")));
        }
        let (name, value) = match long.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (long, None),
        };
        let Some(flag) = self.command.flag(name).cloned() else {
            if name == "help" {
                *wants_help = match value {
                    Some(value) => checks::parse_bool(value).map_err(|problem| {
                        let value = quote(value);
                        Stop::Problem(format!(
                            "invalid argument {value} for \"--help\" flag: {problem}"
                        ))
                    })?,
                    None => true,
                };
                return Ok(rest);
            }
            return Err(Stop::Problem(format!("unknown flag: --{name}")));
        };
        if flag.name == "help" {
            *wants_help = true;
            return Ok(rest);
        }
        let (value, rest) = match (value, rest.split_first()) {
            (Some(value), _) => (value, rest),
            (None, _) if flag.kind.is_empty() => ("true", rest),
            (None, Some((value, rest))) => (value.as_str(), rest),
            (None, None) => {
                self.unfinished = Some(flag);
                return Err(Stop::Problem(format!("flag needs an argument: --{name}")));
            }
        };
        self.set(&flag, value, notes)?;
        Ok(rest)
    }

    fn read_letters<'a>(
        &mut self,
        mut letters: &str,
        mut rest: &'a [String],
        wants_help: &mut bool,
        notes: &mut String,
    ) -> std::result::Result<&'a [String], Stop> {
        while let Some(letter) = letters.chars().next() {
            let all = letters;
            letters = &letters[letter.len_utf8()..];
            let flag = self.command.flags.iter().find(|flag| flag.letter == Some(letter)).cloned();
            let Some(flag) = flag else {
                if letter == 'h' {
                    notes.push_str("Flag shorthand -h has been deprecated, use --help\n");
                    *wants_help = true;
                    continue;
                }
                let letter = quote_char(letter);
                return Err(Stop::Problem(format!("unknown shorthand flag: {letter} in -{all}")));
            };
            let value = match letters.strip_prefix('=') {
                Some(value) if !value.is_empty() => std::mem::take(&mut letters).get(1..),
                _ if flag.kind.is_empty() => Some("true"),
                _ if !letters.is_empty() => Some(std::mem::take(&mut letters)),
                _ => match rest.split_first() {
                    Some((value, after)) => {
                        rest = after;
                        Some(value.as_str())
                    }
                    None => None,
                },
            };
            let Some(value) = value else {
                self.unfinished = Some(flag);
                let letter = quote_char(letter);
                return Err(Stop::Problem(format!("flag needs an argument: {letter} in -{all}")));
            };
            self.set(&flag, value, notes)?;
        }
        Ok(rest)
    }

    fn set(
        &mut self,
        flag: &Flag,
        value: &str,
        notes: &mut String,
    ) -> std::result::Result<(), Stop> {
        let checked = checks::check(flag.kind, flag.check, value).map_err(|problem| {
            let name = match flag.letter {
                Some(letter) => format!("-{letter}, --{}", flag.name),
                None => format!("--{}", flag.name),
            };
            let (value, name) = (quote(value), quote(&name));
            Stop::Problem(format!("invalid argument {value} for {name} flag: {problem}"))
        })?;
        if flag.check == "once" && self.changed(flag.name) {
            let (value, letter) = (quote(value), flag.letter.unwrap_or_default());
            return Err(Stop::Problem(format!(
                "invalid argument {value} for \"-{letter}, --{}\" flag: specify only one -{letter}",
                flag.name
            )));
        }
        if let Some(reason) = flag.deprecated {
            notes.push_str(&format!("Flag --{} has been deprecated, {reason}\n", flag.name));
        }
        let mut names = vec![flag.name];
        names.extend(flag.same_as);
        for name in names {
            match self.values.iter_mut().find(|(other, _)| *other == name) {
                Some((_, values)) => values.extend(checked.iter().cloned()),
                None => self.values.push((name, checked.clone())),
            }
        }
        Ok(())
    }

    /// Whether the user has given a value.
    pub fn changed(&self, name: &str) -> bool {
        self.values.iter().any(|(other, _)| *other == name)
    }

    /// The flags that the user has given a value.
    pub fn given(&self) -> impl Iterator<Item = &Flag> {
        self.command.flags.iter().filter(|flag| self.changed(flag.name))
    }

    /// All the values, in the order of the command line.
    pub fn list(&self, name: &str) -> &[String] {
        debug_assert!(self.command.flag(name).is_some(), "{} has no --{name}", self.path);
        self.values.iter().find(|(other, _)| *other == name).map_or(&[], |(_, values)| values)
    }

    /// The last value, or the default.
    pub fn text(&self, name: &str) -> &str {
        match self.list(name).last() {
            Some(value) => value,
            None => self.command.flag(name).map_or("", |flag| &flag.default),
        }
    }

    pub fn on(&self, name: &str) -> bool {
        self.text(name) == "true"
    }

    pub fn int(&self, name: &str) -> i64 {
        let text = self.text(name);
        // The help shows the default of a duration as `0s`.
        parse_int(text.trim_end_matches('s'), 10).unwrap_or(0)
    }

    /// Whether the number of arguments is right.
    pub fn check_args(&self) -> Result {
        let wanted = self.command.args;
        if crate::spec::range(wanted).contains(&self.args.len()) {
            return Ok(());
        }
        Err(Failure::new(help::wrong_args(self)))
    }
}

/// The message for a flag that is wrong.
pub fn problem(flags: &Flags, message: &str) -> Failure {
    Failure::with_code(format!("{message}\n\n{}", help::usage_hint(flags)), 125)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spec;

    fn read(name: &str, words: &[&str]) -> std::result::Result<Flags, String> {
        let mut flags = Flags::new(spec::find(name).unwrap(), name);
        let words: Vec<String> = words.iter().map(|word| (*word).into()).collect();
        match flags.read(&words) {
            Ok(()) => Ok(flags),
            Err(Stop::Help) => Err("help".into()),
            Err(Stop::Problem(problem)) => Err(problem),
        }
    }

    #[test]
    fn reads_flags_as_docker_does() {
        let words = [
            "-it",
            "--rm",
            "-p80:80",
            "-p",
            "443:443",
            "-e=A=1",
            "--name=web",
            "alpine",
            "sh",
            "-c",
            "x",
        ];
        let run = read("run", &words).unwrap();
        assert!(run.on("interactive") && run.on("tty") && run.on("rm") && !run.on("detach"));
        assert_eq!(run.list("publish"), ["80:80", "443:443"]);
        assert_eq!(run.list("env"), ["A=1"]);
        assert_eq!(run.text("name"), "web");
        assert_eq!(run.args, ["alpine", "sh", "-c", "x"]);
        assert!(run.on("sig-proxy") && !run.changed("sig-proxy"));

        let ps = read("ps", &["-aqf", "name=x", "--no-trunc=false", "-n5"]).unwrap();
        assert!(ps.on("all") && ps.on("quiet") && !ps.on("no-trunc"));
        assert_eq!((ps.text("filter"), ps.int("last")), ("name=x", 5));
        assert_eq!(read("ps", &[]).unwrap().int("last"), -1);
    }

    #[test]
    fn explains_what_is_wrong() {
        for (name, words, message) in [
            ("ps", &["--foo"][..], "unknown flag: --foo"),
            ("ps", &["-xa"], "unknown shorthand flag: 'x' in -xa"),
            ("ps", &["-n"], "flag needs an argument: 'n' in -n"),
            ("ps", &["--last"], "flag needs an argument: --last"),
            ("ps", &["---a"], "bad flag syntax: ---a"),
            (
                "ps",
                &["-n", "x"],
                "invalid argument \"x\" for \"-n, --last\" flag: strconv.ParseInt: parsing \"x\": invalid syntax",
            ),
            (
                "run",
                &["--rm=maybe"],
                "invalid argument \"maybe\" for \"--rm\" flag: strconv.ParseBool: parsing \"maybe\": invalid syntax",
            ),
            ("ps", &["-a", "--help"], "help"),
        ] {
            assert_eq!(read(name, words).err().as_deref(), Some(message));
        }
    }
}
