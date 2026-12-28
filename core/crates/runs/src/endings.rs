//! Why containers without a project have ended.

use crate::variables;
use futures::stream::StreamExt;
use std::cell::RefCell;
use std::collections::BTreeMap;
use wci_api::containers::{ContainerDetails, ContainerState};
use wci_api::runs::{Ending, is_standalone};
use wci_compose::docker::{Client, LogOptions, Result};

/// How many lines of the output are read, and how many of them somebody sees.
const READ: u64 = 60;
const SHOWN: usize = 6;

/// It has ended well, or a signal has ended it: Ctrl+C, SIGKILL or SIGTERM.
const FINE: [i32; 4] = [0, 130, 137, 143];

/// What is known about containers, by their IDs. The time says about which end.
#[derive(Default)]
pub struct Endings(RefCell<BTreeMap<String, Ending>>);

impl Endings {
    pub async fn all(&self, docker: &Client) -> Result<Vec<Ending>> {
        let mut found = BTreeMap::new();
        for container in docker.containers(&[], true).await? {
            if container.state != ContainerState::Exited || !is_standalone(&container.labels) {
                continue;
            }
            // It can be gone in the meantime.
            let Ok(details) = docker.container(&container.id).await else { continue };
            let state = &details.state;
            if state.status != ContainerState::Exited
                || state.ended_by.is_some()
                || FINE.contains(&state.exit_code)
                || state.oom_killed
                || !state.error.is_empty()
            {
                continue;
            }
            let known = self.0.borrow().get(&details.id).cloned();
            let ending = match known.filter(|ending| ending.finished_at == state.finished_at) {
                Some(ending) => ending,
                None => match read(docker, &details).await {
                    Ok(ending) => ending,
                    Err(_) => continue,
                },
            };
            found.insert(details.id, ending);
        }
        let list = found.values().cloned().collect();
        *self.0.borrow_mut() = found;
        Ok(list)
    }
}

async fn read(docker: &Client, details: &ContainerDetails) -> Result<Ending> {
    let options = LogOptions {
        tail: Some(READ),
        since: Some(details.state.started_at),
        until: Some(details.state.finished_at),
        ..LogOptions::default()
    };
    let mut output = docker.logs(&details.id, details.config.tty, &options).await?;
    let mut bytes = Vec::new();
    while let Some(piece) = output.next().await {
        bytes.extend(piece?.1);
    }
    let lines = lines_of(&String::from_utf8_lossy(&bytes));
    let variables = details.config.env.iter().filter_map(|it| it.split_once('='));
    let set: Vec<&str> =
        variables.filter(|(_, value)| !value.is_empty()).map(|(name, _)| name).collect();
    let (names, about) = variables::named(&lines, |name| set.contains(&name));
    let lines = if names.is_empty() { last_of(lines) } else { about };
    let lines = lines.into_iter().take(SHOWN).collect();
    Ok(Ending {
        container: details.id.clone(),
        finished_at: details.state.finished_at,
        names,
        lines,
    })
}

/// The last lines. If a program writes more than that while it shuts down, they do not say why it
/// did, so it is those from its first error on.
fn last_of(lines: Vec<String>) -> Vec<String> {
    let mut shown: Vec<_> = lines.into_iter().filter(|line| !line.trim().is_empty()).collect();
    let end = shown.len().saturating_sub(SHOWN);
    let error = shown.iter().position(|line| is_error(line));
    let is_late = shown[end..].iter().any(|line| is_error(line));
    shown.split_off(error.filter(|_| !is_late).unwrap_or(end))
}

/// Whether it says so about itself: `ERROR connect`, `Error: no such file`, `level=fatal`. A word like
/// `errors` or `error_log` is about something else.
fn is_error(line: &str) -> bool {
    let words = line.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-');
    words.into_iter().any(|word| {
        let word = word.to_ascii_lowercase();
        matches!(&*word, "error" | "fatal" | "panic" | "critical")
    })
}

/// Without colors, and without what a terminal has written over.
fn lines_of(text: &str) -> Vec<String> {
    let mut plain = String::new();
    let mut rest = text.chars().peekable();
    while let Some(c) = rest.next() {
        match c {
            '\u{1b}' if rest.next_if_eq(&'[').is_some() => {
                while rest.next().is_some_and(|c| !('@'..='~').contains(&c)) {}
            }
            '\u{1b}' => drop(rest.next()),
            '\n' | '\t' | '\r' => plain.push(c),
            c if c.is_control() => {}
            c => plain.push(c),
        }
    }
    let shown = |line: &str| line.trim_end().rsplit('\r').next().unwrap_or_default().to_string();
    plain.lines().map(shown).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_lines_as_somebody_sees_them() {
        let text = "\u{1b}[31mred\u{1b}[0m\r\n10%\r20%\r\n\u{1b}(Bend";
        assert_eq!(lines_of(text), ["red", "20%", "Bend"]);
    }

    fn numbered(word: &str) -> impl Iterator<Item = String> {
        (1..=8).map(move |number| format!("{word} {number}"))
    }

    #[test]
    fn shows_the_error_and_not_the_goodbye() {
        let error = "[12:00] ERROR connect ECONNREFUSED 127.0.0.1:3306".to_string();
        let lines = numbered("start").chain([error.clone(), String::new()]).chain(numbered("bye"));
        let shown = last_of(lines.collect());
        assert_eq!((&shown[0], &*shown[1]), (&error, "bye 1"));
        // The last lines say it themselves.
        let lines = [error.clone()].into_iter().chain(numbered("bye")).chain(["Fatal: x".into()]);
        assert_eq!(last_of(lines.collect()).first().unwrap(), "bye 4");
        assert_eq!(last_of(numbered("error_log").collect()).first().unwrap(), "error_log 3");
        assert_eq!(last_of(vec![]), Vec::<String>::new());
    }
}
