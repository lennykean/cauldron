//! What programs say about their work, with the Program Status Protocol (OSC 7501):
//! `state=blocked:kind=permission:app=claude-code:msg=...`

use wci_api::base64;
use wci_api::terminals::{Activity, BlockedBy, Status};

/// The limits of the protocol, in bytes and as they arrive. A report over one of them does not
/// count.
const LONGEST: usize = 4096;
const LONGEST_ID: usize = 128;
const LONGEST_NAME: usize = 32;
const LONGEST_TITLE: usize = 256;
const LONGEST_MESSAGE: usize = 2732;
const DEEPEST: usize = 8;
const MOST: usize = 256;

/// The last report of each part of a program. The newest is the last.
#[derive(Default)]
pub struct Reports(Vec<Report>);

struct Report {
    status: Status,
    /// As it arrived, for the next terminal.
    text: String,
}

impl Reports {
    /// `now` is in milliseconds since 1970. Returns whether something is different now.
    pub fn read(&mut self, text: &str, now: u64) -> bool {
        let Some((id, status)) = parse(text) else { return false };
        let Some(mut status) = status else {
            let below = format!("{id}/");
            return self.forget(|it| id.is_empty() || it.id == id || it.id.starts_with(&below));
        };
        let before = self.iter().find(|before| before.id == id);
        (status.since, status.began) = times(before, &status, now);
        if before == Some(&status) {
            return false;
        }
        self.0.retain(|report| report.status.id != id);
        if self.0.len() == MOST {
            self.0.remove(0);
        }
        self.0.push(Report { status, text: text.into() });
        true
    }

    /// The shell shows its prompt again, so nothing works or waits any more. What was done or has
    /// failed is still true.
    pub fn program_has_ended(&mut self) -> bool {
        self.forget(|it| !matches!(it.state, Activity::Done | Activity::Error))
    }

    fn forget(&mut self, is_over: impl Fn(&Status) -> bool) -> bool {
        let count = self.0.len();
        self.0.retain(|report| !is_over(&report.status));
        self.0.len() < count
    }

    pub fn iter(&self) -> impl Iterator<Item = &Status> {
        self.0.iter().map(|report| &report.status)
    }

    pub fn write(&self, picture: &mut String) {
        for report in &self.0 {
            *picture += &format!("\x1b]7501;{}\x1b\\", report.text);
        }
    }
}

/// Since when the program does this, and when it has begun with its work.
fn times(before: Option<&Status>, status: &Status, now: u64) -> (u64, Option<u64>) {
    let is_busy = |state| matches!(state, Activity::Working | Activity::Blocked);
    let goes_on = |before: &&Status| match status.state {
        Activity::Working => before.state == Activity::Working,
        Activity::Blocked => before.state == status.state && before.message == status.message,
        _ => !is_busy(before.state),
    };
    let began = before.filter(|it| is_busy(it.state)).and_then(|it| it.began);
    let began = match status.state {
        Activity::Working => began.or(Some(now)),
        Activity::Blocked => began,
        _ => before.and_then(|it| it.began),
    };
    (before.filter(goes_on).map_or(now, |it| it.since), began)
}

/// The ID, and the status unless it is to be cleared. Nothing if the report does not count.
fn parse(text: &str) -> Option<(&str, Option<Status>)> {
    let value = |name: &str| {
        let mut pairs = text.split(':').filter_map(|pair| pair.split_once('='));
        pairs.find(|(other, _)| *other == name).map(|(_, value)| value)
    };
    let id = value("id").unwrap_or_default();
    let is_name = |part: &str| (1..=LONGEST_NAME).contains(&part.len());
    let is_id = id.is_empty()
        || id.len() <= LONGEST_ID && id.split('/').all(is_name) && id.split('/').count() <= DEEPEST;
    if text.len() > LONGEST || !is_id {
        return None;
    }
    let state = match value("state")? {
        "clear" => return Some((id, None)),
        "idle" => Activity::Idle,
        "working" => Activity::Working,
        "blocked" => Activity::Blocked,
        "done" => Activity::Done,
        "error" => Activity::Error,
        _ => return None,
    };
    let kind = value("kind").filter(|_| state == Activity::Blocked).and_then(|kind| match kind {
        "permission" => Some(BlockedBy::Permission),
        "question" => Some(BlockedBy::Question),
        "auth" => Some(BlockedBy::Auth),
        _ => None,
    });
    let text = |name: &str, longest| match value(name) {
        None => Some(None),
        Some(text) => words(text, longest).map(Some),
    };
    let status = Status {
        id: id.into(),
        state,
        kind,
        progress: value("progress").and_then(|it| it.parse().ok()).filter(|it| *it <= 100),
        app: value("app").filter(|app| is_name(app)).map(str::to_owned),
        title: text("title", LONGEST_TITLE)?,
        message: text("msg", LONGEST_MESSAGE)?,
        ..Status::default()
    };
    Some((id, Some(status)))
}

/// Reads text in base64. Nothing if it is not one, or too long.
fn words(text: &str, longest: usize) -> Option<String> {
    if text.len() > longest {
        return None;
    }
    let text = String::from_utf8(base64::decode(text)?).ok()?;
    if text.contains(char::is_control) {
        return None;
    }
    // Some characters cannot be seen, but change what the others look like.
    let is_hidden = |char: char| matches!(char, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}');
    Some(text.replace(is_hidden, "").trim().into())
}
