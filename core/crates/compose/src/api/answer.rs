//! What requests get back.

use crate::files::Sources;
use crate::problem;
use futures::channel::mpsc;
use futures::future::ready;
use futures::sink::SinkExt;
use futures::stream::{self, StreamExt};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::collections::BTreeMap;
use wci_api::projects::{Problem, Refusal, Severity, TextRange};
use wci_core::{ApiError, RequestBody, Response};

/// Why a request fails before anything has happened.
#[derive(Clone, Debug)]
pub struct Failure {
    pub status: u16,
    pub refusal: Refusal,
    /// What was strange before that.
    pub warnings: Vec<String>,
}

pub type Result<T, E = Failure> = std::result::Result<T, E>;

impl From<ApiError> for Failure {
    fn from(error: ApiError) -> Failure {
        let refusal = Refusal { message: error.message, problems: Vec::new() };
        Failure { status: error.status, refusal, warnings: Vec::new() }
    }
}

impl Failure {
    /// Something is wrong with the files of a project.
    pub fn of_files(problems: &[problem::Problem], sources: &Sources) -> Failure {
        let texts = |severity: problem::Severity| -> Vec<String> {
            let problems = problems.iter().filter(|it| it.severity == severity);
            problems.map(|problem| problem.text().into()).collect()
        };
        let message = texts(problem::Severity::Error).join("\n");
        let refusal = Refusal { message, problems: describe(problems, sources) };
        Failure { status: 400, refusal, warnings: texts(problem::Severity::Warning) }
    }

    pub fn invalid(message: impl Into<String>) -> Failure {
        ApiError::invalid(message).into()
    }

    pub fn unsupported(message: impl Into<String>) -> Failure {
        ApiError::unsupported(message).into()
    }
}

impl From<Failure> for Response {
    fn from(failure: Failure) -> Response {
        json(failure.status, &failure.refusal).with_warnings(&failure.warnings)
    }
}

/// Problems with the places where an editor shows them.
pub fn describe(problems: &[problem::Problem], sources: &Sources) -> Vec<Problem> {
    let problems = problems.iter().map(|problem| Problem {
        severity: match problem.severity {
            problem::Severity::Error => Severity::Error,
            problem::Severity::Warning => Severity::Warning,
        },
        message: problem.message.clone(),
        field: problem.field.as_ref().map(ToString::to_string),
        range: problem.span.and_then(|span| range(sources, span)),
    });
    problems.collect()
}

pub fn range(sources: &Sources, span: crate::value::Span) -> Option<TextRange> {
    sources.range(span).map(|range| TextRange {
        file: range.file,
        line: range.line,
        column: range.column,
        end_line: range.end_line,
        end_column: range.end_column,
    })
}

/// Reads the body of a request. Fields that nobody knows are an error.
pub async fn read<T: DeserializeOwned>(body: RequestBody) -> Result<T> {
    let text = body.text().await?;
    // Without a body, everything has its default.
    let text = if text.trim_ascii().is_empty() { "{}" } else { &text };
    serde_json::from_str(text)
        .map_err(|error| Failure::invalid(format!("The request is not valid: {error}")))
}

fn answer(status: u16, body: wci_core::Body) -> Response {
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    Response { status, headers, body, input: None }
}

pub fn json(status: u16, value: &impl Serialize) -> Response {
    answer(status, stream::iter([Ok(line(value))]).boxed_local())
}

pub fn nothing() -> Response {
    let body = stream::empty().boxed_local();
    Response { status: 204, headers: BTreeMap::new(), body, input: None }
}

fn line(value: &impl Serialize) -> Vec<u8> {
    let mut line = serde_json::to_vec(value).expect("answers are always valid JSON");
    line.push(b'\n');
    line
}

/// The client that reads an answer that goes on.
#[derive(Clone)]
pub struct Reader(mpsc::Sender<Vec<u8>>);

impl Reader {
    /// Sends a line of JSON. Waits as long as the client is busy with the ones before.
    pub async fn send(&mut self, value: &impl Serialize) {
        // When the client has left, whoever calls this is gone, too.
        let _ = self.0.send(line(value)).await;
    }
}

/// How many lines wait for a client before others have to wait for it.
const WAITING: usize = 64;

/// An answer that `work` writes, as JSON lines. It only goes on as long as the client reads.
pub fn lines<F: Future<Output = ()> + 'static>(work: impl FnOnce(Reader) -> F) -> Response {
    let (sender, receiver) = mpsc::channel(WAITING);
    let lines = receiver.ready_chunks(WAITING).map(|lines| Ok(lines.concat()));
    let work = stream::once(work(Reader(sender))).filter_map(|()| ready(None));
    answer(200, stream::select(lines, work).boxed_local())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::read_all;
    use futures::executor::block_on;
    use std::cell::Cell;
    use std::rc::Rc;

    #[test]
    fn waits_for_slow_clients() {
        let written = Rc::new(Cell::new(0));
        let count = written.clone();
        let mut answer = lines(move |mut reader| async move {
            for number in 0..1000 {
                reader.send(&number).await;
                count.set(number + 1);
            }
        });
        let mut text = block_on(answer.body.next()).unwrap().unwrap();
        assert!(written.get() < 200, "{} lines wait", written.get());
        text.extend(block_on(read_all(answer.body)).unwrap());
        assert_eq!(text.iter().filter(|byte| **byte == b'\n').count(), 1000);
        assert_eq!(written.get(), 1000);
    }
}
