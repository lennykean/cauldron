//! Connects clients to programs: the output of a container, and what a client types.

use crate::api::{ApiError, Body, Input, Response, Result};
use crate::container::{Container, Phase};
use crate::engine::ProcessOf;
use crate::exec::terminal_size;
use crate::host::{Output, Process};
use crate::log::{LogOptions, Start};
use crate::query::Query;
use crate::watch::Watch;
use crate::{Engine, Host, Time};
use futures::channel::mpsc;
use futures::stream::StreamExt;
use std::cell::Cell;
use std::rc::Rc;
use wci_api::output::{MULTIPLEXED, RAW, frame_header};

/// A piece of output in the format of the answer.
pub(crate) fn frame(output: &Output, raw: bool) -> Vec<u8> {
    if raw {
        return output.data.clone();
    }
    let mut framed = frame_header(output.stream, output.data.len()).to_vec();
    framed.extend_from_slice(&output.data);
    framed
}

/// A connection between a client and a program.
pub(crate) struct Session {
    status: u16,
    raw: bool,
    input: Option<(Input, mpsc::Receiver<Vec<u8>>)>,
    over: Rc<Over>,
}

/// Set when the client leaves the program, although the program still runs.
#[derive(Default)]
struct Over {
    is_over: Cell<bool>,
    changed: Watch,
}

impl Session {
    /// `upgrade` means that the connection goes both ways.
    pub fn new(status: u16, raw: bool, upgrade: bool) -> Self {
        let input = upgrade.then(|| mpsc::channel(0));
        Session { status, raw, input, over: Rc::default() }
    }

    /// Passes on the client's input to a program.
    ///
    /// When the client ends its input, there are two cases, as in Docker. If `ends_input` is set,
    /// the program reads "end of file", and the client still gets the rest of the output. Otherwise
    /// the program keeps its input for the next client, and the connection ends.
    pub fn forward_input<H: Host>(
        &mut self,
        engine: &Engine<H>,
        process: impl Future<Output = Option<Rc<ProcessOf<H>>>> + 'static,
        ends_input: bool,
        mut detach: Option<Detach>,
        on_detach: impl FnOnce() + 'static,
    ) {
        let Some((sender, mut receiver)) = self.input.take() else { return };
        // From now on, the client's data goes to the task below.
        let (_, unused) = mpsc::channel(0);
        self.input = Some((sender, unused));
        let over = self.over.clone();
        engine.spawn(async move {
            let process = process.await;
            while let Some(mut data) = receiver.next().await {
                let is_detached = detach.as_mut().is_some_and(|detach| detach.find(&mut data));
                if let Some(process) = process.as_ref().filter(|_| !data.is_empty()) {
                    process.input(data).await;
                }
                if is_detached {
                    on_detach();
                    return over.set();
                }
            }
            match process {
                Some(process) if ends_input => process.end_input().await,
                _ => over.set(),
            }
        });
    }

    pub fn answer(self, body: Body) -> Response {
        let over = self.over;
        let ends = async move {
            over.changed.until(|| over.is_over.get().then_some(())).await;
        };
        let body = body.take_until(Box::pin(ends)).boxed_local();
        let content_type = if self.raw { RAW } else { MULTIPLEXED };
        let mut response = Response::stream(self.status, content_type, body);
        response.input = self.input.map(|(sender, _)| sender);
        response
    }
}

impl Over {
    fn set(&self) {
        self.is_over.set(true);
        self.changed.notify();
    }
}

/// The keys that take a client away from a program, without ending it. In Docker, these are Ctrl-P
/// and Ctrl-Q, unless the client chooses others.
pub(crate) struct Detach {
    keys: Vec<u8>,
    /// How many of them were typed. They are held back until it is clear what comes next.
    typed: usize,
}

impl Detach {
    /// Reads keys such as `ctrl-p,ctrl-q` or `ctrl-a,d`.
    pub fn parse(text: &str) -> Result<Self> {
        let text = if text.is_empty() { "ctrl-p,ctrl-q" } else { text };
        let key = |name: &str| match *name.as_bytes() {
            [key] => Some(key),
            [b'c', b't', b'r', b'l', b'-', key] => match key.to_ascii_uppercase() {
                key @ b'@'..=b'_' => Some(key - b'@'),
                _ => None,
            },
            _ => None,
        };
        let keys = text.split(',').map(key).collect::<Option<Vec<u8>>>();
        let keys = keys.ok_or_else(|| ApiError::invalid(format!("invalid detach keys: {text}")))?;
        Ok(Detach { keys, typed: 0 })
    }

    /// Returns whether the client has typed the keys. Removes them from the data, and everything
    /// after them.
    fn find(&mut self, data: &mut Vec<u8>) -> bool {
        let mut kept = Vec::with_capacity(data.len());
        for &byte in data.iter() {
            if byte != self.keys[self.typed] {
                // It was something else after all, so the program gets it now.
                kept.extend_from_slice(&self.keys[..self.typed]);
                self.typed = 0;
            }
            if byte != self.keys[self.typed] {
                kept.push(byte);
                continue;
            }
            self.typed += 1;
            if self.typed == self.keys.len() {
                *data = kept;
                return true;
            }
        }
        *data = kept;
        false
    }
}

impl<H: Host> Engine<H> {
    pub(crate) async fn attach(
        &self,
        container: Rc<Container<H>>,
        query: &Query,
        upgrade: bool,
    ) -> Result<Response> {
        let reason = match container.phase() {
            Phase::Restarting => "restarting, wait until the container is running",
            Phase::Paused => "paused, unpause the container before attach",
            _ => "",
        };
        if !reason.is_empty() {
            return Err(ApiError::conflict(format!("container {} is {reason}", container.id)));
        }
        let detach = Detach::parse(query.text("detachKeys").unwrap_or_default())?;
        container.log.open(self.host.storage()).await?;

        let raw = container.has_terminal();
        let stream = query.flag("stream");
        // The current run, or the next one if the container is not running.
        let run = container.log.run();
        let body = container.log.read(LogOptions {
            stdout: query.flag("stdout"),
            stderr: query.flag("stderr"),
            since: Time::NEVER,
            until: None,
            tail: None,
            timestamps: false,
            multiplexed: !raw,
            start: if query.flag("logs") { Start::Beginning } else { Start::Now },
            follow: stream.then_some(run),
            // Those who only send input do not read this.
            is_attached: stream && (query.flag("stdout") || query.flag("stderr")),
        });

        let mut session = Session::new(if upgrade { 101 } else { 200 }, raw, upgrade);
        if stream && query.flag("stdin") {
            let definition = container.definition();
            let config = &definition.config;
            let (takes_input, ends_input) = (config.open_stdin, config.stdin_once && !config.tty);
            let find_process = {
                let container = container.clone();
                async move {
                    let started_or_over = || match container.process.borrow().clone() {
                        Some(process) => Some(Some(process)),
                        None => {
                            let is_gone = container.phase() == Phase::Removing;
                            (is_gone || container.log.run() > run).then_some(None)
                        }
                    };
                    let process = container.changed.until(started_or_over).await;
                    process.filter(|_| takes_input)
                }
            };
            let on_detach = {
                let (engine, container) = (self.clone(), container.clone());
                move || engine.emit_container(&container, "detach", [])
            };
            let detach = raw.then_some(detach);
            session.forward_input(self, find_process, ends_input, detach, on_detach);
        }
        self.emit_container(&container, "attach", []);
        Ok(session.answer(body))
    }

    pub(crate) async fn logs(
        &self,
        container: Rc<Container<H>>,
        query: &Query,
    ) -> Result<Response> {
        let (stdout, stderr) = (query.flag("stdout"), query.flag("stderr"));
        if !stdout && !stderr {
            return Err(ApiError::invalid("must specify at least one of 'stdout' or 'stderr'"));
        }
        let time = |name| match query.text(name) {
            None | Some("0") => Ok(None),
            Some(text) => Time::parse(text).map(Some).ok_or_else(|| {
                ApiError::invalid(format!(
                    "invalid value for \"{name}\": invalid timestamp \"{text}\""
                ))
            }),
        };
        let (since, until) = (time("since")?, time("until")?);
        container.log.open(self.host.storage()).await?;
        let is_running = container.phase() == Phase::Running;
        let raw = container.has_terminal();
        let body = container.log.read(LogOptions {
            stdout,
            stderr,
            since: since.unwrap_or_default(),
            until,
            // As in Docker, anything that is not a number means everything.
            tail: query.text("tail").and_then(|tail| tail.parse().ok()),
            timestamps: query.flag("timestamps"),
            multiplexed: !raw,
            start: Start::Beginning,
            follow: (is_running && query.flag("follow")).then(|| container.log.run()),
            is_attached: false,
        });
        let body = match until {
            None => body,
            Some(until) => {
                let engine = self.clone();
                let ends = async move { engine.sleep_until(until).await };
                // If the time is already over, everything before that still has to be sent.
                if until <= self.now() {
                    body
                } else {
                    body.take_until(Box::pin(ends)).boxed_local()
                }
            }
        };
        Ok(Response::stream(200, if raw { RAW } else { MULTIPLEXED }, body))
    }

    pub(crate) async fn resize(
        &self,
        container: Rc<Container<H>>,
        query: &Query,
    ) -> Result<Response> {
        let size = terminal_size(query)?;
        let process = container.process.borrow().clone();
        let process = process.ok_or_else(|| {
            ApiError::conflict(format!("container {} is not running", container.id))
        })?;
        process.resize(size).await;
        let attributes =
            [("height".into(), size.height.to_string()), ("width".into(), size.width.to_string())];
        self.emit_container(&container, "resize", attributes);
        Ok(Response::empty(200))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_detach_keys_across_pieces() {
        let typed = |keys: &str, pieces: &[&[u8]]| {
            let mut detach = Detach::parse(keys).unwrap();
            let mut passed = Vec::new();
            for piece in pieces {
                let mut data = piece.to_vec();
                let is_detached = detach.find(&mut data);
                passed.extend(data);
                if is_detached {
                    return (passed, true);
                }
            }
            (passed, false)
        };
        assert_eq!(typed("", &[b"ls\n"]), (b"ls\n".to_vec(), false));
        assert_eq!(typed("", &[b"a\x10\x11b"]), (b"a".to_vec(), true));
        assert_eq!(typed("", &[b"a\x10", b"\x11"]), (b"a".to_vec(), true));
        assert_eq!(typed("", &[b"a\x10", b"b"]), (b"a\x10b".to_vec(), false), "only Ctrl-P");
        assert_eq!(typed("", &[b"\x10\x10\x11"]), (b"\x10".to_vec(), true));
        assert_eq!(typed("ctrl-a,d", &[b"d\x01d"]), (b"d".to_vec(), true));
        assert!(Detach::parse("ctrl-").is_err());
        assert!(Detach::parse("ctrl-1").is_err());
    }
}
