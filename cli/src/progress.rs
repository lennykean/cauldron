//! Shows how a long operation goes on: the engine sends messages, and on a terminal each layer of an
//! image has a line of its own, which changes.

use crate::failure::{Failure, Result};
use crate::go::time::{SECOND, Time, duration};
use crate::go::units::human_size;
use crate::http::Response;
use crate::json::{Get, Json, Stream};
use crate::output;
use crate::sys;
use std::fmt::Write;
use std::os::fd::RawFd;

/// Shows all messages of an answer. `aux` gets those that are for the program, not for the user.
pub fn show(answer: Response, file: RawFd, mut aux: impl FnMut(&Json)) -> Result {
    print(
        answer,
        Display::on(file),
        |message| {
            if let Some(value) = message.get("aux").filter(|value| !value.is_null()) {
                aux(value);
            }
        },
        |text| output::write(file, text.as_bytes()),
    )
}

/// The same for a build. Returns the ID of the image. If a program in the build fails, this command
/// ends with the same code. Without a `file`, everything goes to `text`.
pub fn show_build(answer: Response, file: Option<RawFd>, text: &mut String) -> Result<String> {
    let (mut id, mut code) = (String::new(), 0);
    let see = |message: &Json| {
        code = message.at("errorDetail").int("code") as i32;
        let own = message.at("aux").text("ID");
        if !own.is_empty() {
            id = own.into();
        }
    };
    let result = match file {
        Some(file) => {
            print(answer, Display::on(file), see, |text| output::write(file, text.as_bytes()))
        }
        None => print(answer, Display::new(None), see, |more| text.push_str(more)),
    };
    match result {
        Ok(()) => Ok(id),
        Err(failure) if code == 0 => Err(failure),
        Err(failure) => Err(Failure { code, ..failure }),
    }
}

/// `see` gets every message, and `write` what the user sees of it.
fn print(
    mut answer: Response,
    mut display: Display,
    mut see: impl FnMut(&Json),
    mut write: impl FnMut(&str),
) -> Result {
    let mut messages = Stream::default();
    while let Some(data) = answer.read()? {
        let mut out = String::new();
        let mut result = Ok(());
        for message in messages.add(&data)? {
            see(&message);
            if message.at("aux").is_null() {
                result = display.add(&message, &mut out);
            }
            if result.is_err() {
                break;
            }
        }
        write(&out);
        result?;
    }
    Ok(())
}

/// The same without showing anything. Only the error counts.
pub fn hide(mut answer: Response, mut aux: impl FnMut(&Json)) -> Result {
    let mut messages = Stream::default();
    while let Some(data) = answer.read()? {
        for message in messages.add(&data)? {
            if let Some(value) = message.get("aux").filter(|value| !value.is_null()) {
                aux(value);
            }
            error_in(&message)?;
        }
    }
    Ok(())
}

fn error_in(message: &Json) -> Result {
    match message.get("errorDetail") {
        Some(error) if !error.is_null() => Err(Failure::new(error.text("message"))),
        _ => Ok(()),
    }
}

struct Display {
    /// The width of the terminal, if there is one.
    terminal: Option<usize>,
    /// The layers whose lines are at the end of the output.
    lines: Vec<String>,
}

impl Display {
    fn on(file: RawFd) -> Display {
        let columns = || sys::window_size(file).map_or(200, |size| usize::from(size.columns));
        Display::new(sys::is_terminal(file).then(columns))
    }

    fn new(terminal: Option<usize>) -> Display {
        Display { terminal, lines: Vec::new() }
    }

    fn add(&mut self, message: &Json, out: &mut String) -> Result {
        let id = message.text("id");
        let progress = message.get("progressDetail").filter(|detail| !detail.is_null());
        let mut up = 0;
        if !id.is_empty() && progress.is_some() {
            let line = match self.lines.iter().position(|other| other == id) {
                Some(line) => line,
                None => {
                    self.lines.push(id.into());
                    if self.terminal.is_some() {
                        out.push('\n');
                    }
                    self.lines.len() - 1
                }
            };
            up = self.lines.len() - line;
            if self.terminal.is_some() {
                let _ = write!(out, "\x1b[{up}A");
            }
        } else {
            self.lines.clear();
        }
        let result = error_in(message);
        if result.is_ok() {
            self.write(message, progress, out);
        }
        if !id.is_empty() && self.terminal.is_some() && up > 0 {
            let _ = write!(out, "\x1b[{up}B");
        }
        result
    }

    fn write(&self, message: &Json, progress: Option<&Json>, out: &mut String) {
        let stream = message.text("stream");
        let mut end = "";
        match (self.terminal, progress) {
            (Some(_), Some(_)) if stream.is_empty() => {
                out.push_str("\x1b[2K\r");
                end = "\r";
            }
            // A file has no use for lines that change all the time.
            (_, Some(progress)) if progress.int("current") > 0 || progress.int("total") > 0 => {
                return;
            }
            _ => {}
        }
        let id = message.text("id");
        if !id.is_empty() {
            let _ = write!(out, "{id}: ");
        }
        let status = message.text("status");
        let _ = match (self.terminal, progress) {
            (Some(width), Some(progress)) => {
                write!(out, "{status} {}{end}", bar(progress, width, Time::now()))
            }
            _ if !stream.is_empty() => write!(out, "{stream}{end}"),
            _ => writeln!(out, "{status}{end}"),
        };
    }
}

/// `[=====>      ]  1.2MB/3.4MB 5s`
fn bar(progress: &Json, width: usize, now: Time) -> String {
    let (current, total) = (progress.int("current"), progress.int("total"));
    let units = progress.text("units");
    if current <= 0 && total <= 0 {
        return String::new();
    }
    let size = |bytes: i64| human_size(bytes as f64);
    if total <= 0 {
        return match units {
            "" => format!("{:>8}", size(current)),
            units => format!("{current} {units}"),
        };
    }
    let half_percent = ((current as f64 / total as f64 * 100.0) as i64 / 2).clamp(0, 50) as usize;
    let mut out = String::new();
    if width > 110 {
        out = format!("[{}>{}] ", "=".repeat(half_percent), " ".repeat(50 - half_percent));
    }
    if !progress.flag("hidecounts") {
        out += &match (units, current > total) {
            ("", true) => format!("{:>8}", size(current)),
            ("", false) => format!("{:>8}/{}", size(current), size(total)),
            (units, true) => format!("{current} {units}"),
            (units, false) => format!("{current}/{total} {units}"),
        };
    }
    let start = progress.int("start");
    if width > 50 && current > 0 && start > 0 && half_percent < 50 {
        let passed = (now.seconds - start) * SECOND + i64::from(now.nanoseconds);
        let left = (total - current).saturating_mul(passed / current);
        let seconds = (left + SECOND / 2) / SECOND;
        out += &format!(" {}", duration(seconds * SECOND));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    #[test]
    fn has_a_line_for_each_layer() {
        let messages = [
            json!({ "status": "Pulling from library/x", "id": "latest" }),
            json!({ "status": "Pulling fs layer", "progressDetail": {}, "id": "a" }),
            json!({ "status": "Pulling fs layer", "progressDetail": {}, "id": "b" }),
            json!({ "status": "Downloading", "progressDetail": { "current": 1_000_000, "total": 2_000_000 }, "id": "a" }),
            json!({ "status": "Download complete", "progressDetail": {}, "id": "a" }),
            json!({ "status": "Status: done" }),
        ];
        let show = |terminal| {
            let mut display = Display::new(terminal);
            let mut out = String::new();
            for message in &messages {
                display.add(message, &mut out).unwrap();
            }
            out
        };
        assert_eq!(
            show(None),
            "latest: Pulling from library/x\na: Pulling fs layer\nb: Pulling fs layer\na: Download complete\nStatus: done\n"
        );
        let screen = show(Some(80));
        assert!(
            screen.contains("\x1b[2A\x1b[2K\ra: Downloading      1MB/2MB\r\x1b[2B"),
            "{screen:?}"
        );
        let wide = show(Some(200));
        assert!(wide.contains(&format!("[{}>{}]", "=".repeat(25), " ".repeat(25))));
    }

    #[test]
    fn stops_at_errors() {
        let message = json!({ "errorDetail": { "message": "no space" }, "error": "no space" });
        let error = Display::new(None).add(&message, &mut String::new()).unwrap_err();
        assert_eq!(error.message, "no space");
    }
}
