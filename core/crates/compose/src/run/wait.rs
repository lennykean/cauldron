//! `wait`: waits until containers have ended.

use super::change::Stop;
use super::down::{self, down};
use super::subject::{Subject, Which};
use crate::docker::{Result, failure};
use futures::future::try_join_all;
use std::cell::Cell;
use wci_core::ApiError;

/// Returns what the program of the last container has returned. `goes_down` removes the project then.
pub async fn wait(subject: &Subject<'_>, goes_down: bool) -> Result<i64> {
    let context = subject.context;
    let which = Which::WithOneOffs;
    let mut containers = subject.containers(which, false, subject.services).await?;
    if containers.is_empty() {
        // If they have all ended before, there is nothing to wait for.
        containers = subject.containers(which, true, subject.services).await?;
    }
    if containers.is_empty() {
        return Err(failure(format!("no containers for project {:?}", subject.name)));
    }
    let code = Cell::new(0);
    let waits = containers.iter().map(|container| {
        let code = &code;
        async move {
            let result = context.docker.wait(&container.id, "").await?.await?;
            code.set(i64::from(result.status_code));
            context.info(format!(
                "container {:?} exited with status code {}",
                container.id, result.status_code
            ));
            Ok::<_, ApiError>(())
        }
    });
    try_join_all(waits).await?;
    if goes_down {
        let subject = Subject { project: None, services: &[], ..*subject };
        let options = down::Options {
            stop: Stop::default(),
            removes_orphans: true,
            ..down::Options::default()
        };
        down(&subject, &options).await?;
    }
    Ok(code.get())
}
