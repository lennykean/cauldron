//! The output of containers, each line with the name of its container in front.

use super::Compose;
use super::operation::Stream;
use crate::failure::Result;
use crate::flags::Flags;
use crate::output;
use crate::style::END;
use crate::sys::{ERRORS, OUTPUT};
use std::os::fd::RawFd;
use wci_api::projects::{self, Change, ContainerState, Log, What};

/// The colours of the names, one after the other.
const COLORS: &[&str] = &[
    "\x1b[36m",
    "\x1b[33m",
    "\x1b[32m",
    "\x1b[35m",
    "\x1b[34m",
    "\x1b[36;1m",
    "\x1b[33;1m",
    "\x1b[32;1m",
    "\x1b[35;1m",
    "\x1b[34;1m",
];
/// What `watch` says is under this name.
pub const WATCH: &str = "#watch";
const WATCH_COLOR: &str = "\x1b[92m";

pub struct Printer {
    has_colors: bool,
    has_prefix: bool,
    /// The names that were seen, with their colours. All prefixes are as wide as the longest one.
    names: Vec<(String, &'static str)>,
}

impl Printer {
    pub fn new(has_colors: bool, has_prefix: bool) -> Printer {
        Printer { has_colors, has_prefix, names: Vec::new() }
    }

    /// The colour of a name. What hooks print is under `web-1 ->`, with the colour of `web-1`.
    fn color(&mut self, name: &str) -> &'static str {
        if let Some((_, color)) = self.names.iter().find(|(other, _)| other == name) {
            return color;
        }
        let color = match name.split_once(' ') {
            Some((container, _)) => self.color(container),
            None if !self.has_colors || name.is_empty() => "",
            None if name == WATCH => WATCH_COLOR,
            None => {
                let is_own = |name: &str| !name.contains(' ') && name != WATCH;
                let used = self.names.iter().filter(|(name, _)| is_own(name)).count();
                COLORS[used % COLORS.len()]
            }
        };
        self.names.push((name.into(), color));
        color
    }

    fn prefix(&mut self, name: &str) -> String {
        let color = self.color(name);
        if !self.has_prefix {
            return String::new();
        }
        let width = self.names.iter().map(|(name, _)| name.len()).max().unwrap_or(0) + 1;
        let text = if name == WATCH {
            format!("{} ⦿ ", " ".repeat(width))
        } else {
            format!("{name:width$} | ")
        };
        paint(color, &text)
    }

    pub fn log(&mut self, log: &Log) {
        let (file, text) = self.line(log);
        output::write(file, text.as_bytes());
    }

    fn line(&mut self, log: &Log) -> (RawFd, String) {
        let prefix = self.prefix(&log.name);
        let time = log.timestamp.as_ref().map(|time| format!("{time} ")).unwrap_or_default();
        let file = if log.stream == projects::Stream::Stderr { ERRORS } else { OUTPUT };
        (file, format!("{prefix}{time}{}\n", log.text))
    }

    /// Says that a container has ended, or that there is a new one in its place.
    pub fn status(&mut self, change: &Change) {
        if let Some(text) = self.status_line(change) {
            output::show(&text);
        }
    }

    fn status_line(&mut self, change: &Change) -> Option<String> {
        let text = match change.state {
            ContainerState::Exited => {
                let restarting = if change.restarting { " (restarting)" } else { "" };
                format!("exited with code {}{restarting}", change.code.unwrap_or(0))
            }
            ContainerState::Recreated => "has been recreated".into(),
            _ => return None,
        };
        let name = &change.name;
        // Whatever is on this line belongs to nobody.
        const CLEAR: &str = "\r\x1b[K";
        Some(paint(self.color(name), &format!("{CLEAR}{name} {text}\n")))
    }
}

fn paint(color: &str, text: &str) -> String {
    if color.is_empty() { text.into() } else { format!("{color}{text}{END}") }
}

pub fn logs(compose: &Compose, flags: &Flags) -> Result {
    let index = flags.int("index");
    if index > 0 && flags.args.len() != 1 {
        return Err("--index requires one service to be selected".into());
    }
    let text = |name: &str| Some(flags.text(name).to_owned()).filter(|text| !text.is_empty());
    let tail = match flags.text("tail") {
        "all" => None,
        // Docker takes everything that is no number for all of the lines.
        count => count.parse().ok(),
    };
    let request = projects::Logs {
        project: compose.project()?,
        services: flags.args.clone(),
        follow: flags.on("follow"),
        tail,
        since: text("since"),
        until: text("until"),
        index: u32::try_from(index).ok().filter(|index| *index > 0),
        timestamps: flags.on("timestamps"),
    };
    let answer = compose.send("logs", &request)?;
    let has_colors = compose.look.has_colors && !flags.on("no-color");
    let mut printer = Printer::new(has_colors, !flags.on("no-log-prefix"));
    let mut stream = Stream::new(answer);
    while let Some(events) = stream.next()? {
        for event in events {
            match event {
                // Unlike `up`, Docker Compose writes both streams of a container to one here.
                What::Log(log) => printer.log(&Log { stream: projects::Stream::Stdout, ..log }),
                What::Container(change) => printer.status(&change),
                What::End { error: Some(problem), .. } => return Err(problem.into()),
                _ => {}
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(name: &str, text: &str) -> Log {
        Log { name: name.into(), text: text.into(), ..Log::default() }
    }

    #[test]
    fn puts_names_in_front() {
        let mut printer = Printer::new(true, true);
        assert_eq!(printer.line(&log("db-1", "a")).1, "\x1b[36mdb-1  | \x1b[0ma\n");
        assert_eq!(printer.line(&log("worker-1", "b")).1, "\x1b[33mworker-1  | \x1b[0mb\n");
        // From now on there is more space.
        assert_eq!(printer.line(&log("db-1", "c")).1, "\x1b[36mdb-1      | \x1b[0mc\n");
        let exited = Change {
            name: "db-1".into(),
            state: ContainerState::Exited,
            code: Some(137),
            ..Change::default()
        };
        assert_eq!(
            printer.status_line(&exited).unwrap(),
            "\x1b[36m\r\x1b[Kdb-1 exited with code 137\n\x1b[0m"
        );
        let started = Change { state: ContainerState::Started, ..exited };
        assert_eq!(printer.status_line(&started), None);
        // A hook.
        assert_eq!(printer.line(&log("db-1 ->", "d")).1, "\x1b[36mdb-1 ->   | \x1b[0md\n");
        assert_eq!(printer.line(&log("web-1", "e")).1, "\x1b[32mweb-1     | \x1b[0me\n");
    }

    #[test]
    fn can_do_without() {
        let mut printer = Printer::new(false, false);
        let mut log = log("db-1", "a");
        log.timestamp = Some("2026-01-02T13:23:37.123456789Z".into());
        log.stream = projects::Stream::Stderr;
        let expected = "2026-01-02T13:23:37.123456789Z a\n".to_owned();
        assert_eq!(printer.line(&log), (ERRORS, expected));
        assert_eq!(Printer::new(false, true).line(&self::log("db-1", "")).1, "db-1  | \n");
    }
}
