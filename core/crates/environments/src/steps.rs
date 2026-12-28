//! Says what an operation does, for people.

use crate::words;
use std::cell::Cell;
use wci_api::environments::{Reason, Step, StepKind, StepStatus};
use wci_api::projects::What;
use wci_compose::docker::{Result, cause, failure, is_missing};
use wci_compose::run::images::{self, Need};
use wci_compose::run::report::Context;
use wci_core::ApiError;

/// A step that goes on.
pub struct Stage<'a> {
    context: &'a Context,
    kind: StepKind,
    text: String,
    /// How far it is, as everybody knows.
    current: Cell<Option<u64>>,
}

impl<'a> Stage<'a> {
    pub fn begin(context: &'a Context, kind: StepKind, text: String) -> Stage<'a> {
        let stage = Stage { context, kind, text, current: Cell::new(None) };
        stage.tell(StepStatus::Working, &stage.text, None);
        stage
    }

    fn tell(&self, status: StepStatus, text: &str, reason: Option<Reason>) {
        let text = text.into();
        let step = Step { step: self.kind, status, text, reason, ..Step::default() };
        self.context.tell(What::Step(step));
    }

    pub fn progress(&self, current: u64, total: Option<u64>) {
        if self.current.replace(Some(current)) == Some(current) {
            return;
        }
        let (step, text) = (self.kind, self.text.clone());
        let step = Step { step, text, current: Some(current), total, ..Step::default() };
        self.context.tell(What::Step(step));
    }

    pub fn done(self, text: &str) {
        self.tell(StepStatus::Done, text, None);
    }

    /// Returns the error for the end of the operation.
    pub fn failed(self, reason: Option<Reason>, text: String) -> ApiError {
        self.tell(StepStatus::Error, &text, reason);
        failure(text)
    }

    /// Does what the step is about. `done` is the text for a good end.
    pub async fn run<T>(self, done: &str, work: impl Future<Output = Result<T>>) -> Result<T> {
        match work.await {
            Ok(result) => {
                self.done(done);
                Ok(result)
            }
            Err(error) => Err(self.failed(None, cause(&error).into())),
        }
    }
}

/// Gets an image again, because there can be a newer one with this name. If that does not work, such as
/// for one that was built here, the one that is here will do.
pub async fn newest(context: &Context, image: &str, platform: &str) {
    let stage = Stage::begin(context, StepKind::Image, words::downloading(image));
    let need = Need { platform: platform.into(), ..Need::named(image) };
    match images::pull(context, &need, false).await {
        Ok(()) => stage.done(&words::downloaded(image)),
        Err(error) => _ = stage.failed(None, words::not_newer(image, cause(&error))),
    }
}

/// Downloads an image if it is not there. The platform can be empty: then any of them is right.
pub async fn image(context: &Context, image: &str, platform: &str) -> Result<()> {
    let is_here = match context.docker.image(image).await {
        // One for another platform is as good as none.
        Ok(found) => platform.is_empty() || found.digest_for(platform).is_some(),
        Err(error) if is_missing(&error) => false,
        Err(error) => return Err(error),
    };
    if is_here {
        let text = words::is_here(image);
        Stage::begin(context, StepKind::Image, text.clone()).done(&text);
        return Ok(());
    }
    let stage = Stage::begin(context, StepKind::Image, words::downloading(image));
    let need = Need { platform: platform.into(), ..Need::named(image) };
    match images::pull(context, &need, false).await {
        Ok(()) => {
            stage.done(&words::downloaded(image));
            Ok(())
        }
        Err(error) => {
            let has = |parts: &[&str]| parts.iter().any(|part| error.message.contains(part));
            // Docker Hub says the same about both.
            let (reason, text) = if has(&["denied", "unauthorized", "authentication required"]) {
                (Some(Reason::Login), words::no_login(image))
            } else if has(&["not found", "manifest unknown", "does not exist"]) {
                (None, words::no_image(image))
            } else {
                (None, cause(&error).into())
            };
            Err(stage.failed(reason, text))
        }
    }
}

pub async fn is_there(context: &Context, image: &str) -> Result<bool> {
    match context.docker.image(image).await {
        Ok(_) => Ok(true),
        Err(error) if is_missing(&error) => Ok(false),
        Err(error) => Err(error),
    }
}
