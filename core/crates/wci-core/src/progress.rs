//! Answers that grow while a task runs, such as a pull: one JSON object in each line.

use crate::api::json_line;
use futures::future::LocalBoxFuture;
use futures::stream::{self, Stream};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;
use std::task::Poll;
use wci_api::images::{ErrorDetail, Progress};

/// What a task has reported, and nobody has read yet.
#[derive(Clone, Default)]
pub(crate) struct Reports(Rc<RefCell<VecDeque<Progress>>>);

impl Reports {
    pub fn add(&self, message: Progress) {
        self.0.borrow_mut().push_back(message);
    }
}

/// Something that takes a while, and reports what it does. It only goes on while its client listens,
/// and stops when the client leaves.
pub(crate) struct Task<T> {
    work: LocalBoxFuture<'static, T>,
    reports: Reports,
}

/// What comes out of a task next.
pub(crate) enum Next<T> {
    /// For the client.
    Line(Vec<u8>),
    Done(T),
}

impl<T: 'static> Task<T> {
    pub fn new<F: Future<Output = T> + 'static>(work: impl FnOnce(Reports) -> F) -> Self {
        let reports = Reports::default();
        Task { work: Box::pin(work(reports.clone())), reports }
    }

    pub async fn next(&mut self) -> Next<T> {
        futures::future::poll_fn(|context| {
            // Only the work itself reports, so nobody else has to wake this.
            let result = self.work.as_mut().poll(context);
            if let Some(message) = self.reports.0.borrow_mut().pop_front() {
                // There may be more, and nobody else says so.
                if let Poll::Ready(result) = result {
                    self.work = Box::pin(std::future::ready(result));
                }
                context.waker().wake_by_ref();
                return Poll::Ready(Next::Line(line(&message)));
            }
            result.map(Next::Done)
        })
        .await
    }

    /// The lines for the client. `first` is what somebody has already taken out, and `end` turns the
    /// result into the last lines.
    pub fn lines(
        self,
        first: Option<Next<T>>,
        end: impl FnOnce(T) -> Vec<u8>,
    ) -> impl Stream<Item = Vec<u8>> {
        stream::unfold((Some((self, end)), first), |(rest, first)| async move {
            let (mut task, end) = rest?;
            let next = match first {
                Some(first) => first,
                None => task.next().await,
            };
            Some(match next {
                Next::Line(line) => (line, (Some((task, end)), None)),
                Next::Done(result) => (end(result), (None, None)),
            })
        })
    }
}

/// Docker ends these lines in its own way.
pub(crate) fn line(message: &Progress) -> Vec<u8> {
    let mut line = json_line(message);
    line.pop();
    line.extend(b"\r\n");
    line
}

/// The last line of something that went wrong after the answer has begun. The status is already 200,
/// so the client has to find the error in the text.
pub(crate) fn failure(message: String) -> Progress {
    let error_detail = Some(ErrorDetail { code: None, message: message.clone() });
    Progress { error_detail, error: Some(message), ..Progress::default() }
}

pub(crate) fn status(text: String) -> Progress {
    Progress { status: Some(text), ..Progress::default() }
}
