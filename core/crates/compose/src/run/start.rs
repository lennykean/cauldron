//! `start`: starts the containers that are there already.

use super::create::Creator;
use super::plan::{self, Options, Phase, ServiceLabels};
use super::state;
use super::subject::{Subject, Which};
use super::up;
use super::work::Worker;
use crate::docker::Result;
use std::cell::RefCell;
use std::time::Duration;

/// `wait_timeout` is in seconds. It counts for each dependency, and for the end if this `waits`.
pub async fn start(subject: &Subject<'_>, waits: bool, wait_timeout: Option<u64>) -> Result<()> {
    let context = subject.context;
    let containers = match subject.project {
        Some(_) => Vec::new(),
        None => subject.containers(Which::WithoutOneOffs, true, &[]).await?,
    };
    let mut project = subject.project_with_services(&containers)?.into_owned();
    up::forget_unresolved(&mut project);
    up::mount_api_socket(&mut project);

    let state = state::observe(&context.docker, &project, false).await?;
    let options = Options { starts: true, ..Options::default() };
    let labels = RefCell::new(ServiceLabels::new());
    let plan = plan::plan(&project, &labels.borrow(), &state, &options)?;
    let creator = Creator { context, project: &project, labels: &labels };
    let mut worker = Worker::new(creator, &plan, state.containers.clone());
    worker.wait_timeout = wait_timeout.filter(|it| *it > 0).map(Duration::from_secs);
    worker.run(&[Phase::Start]).await?;
    context.finish_changes();
    if waits { up::wait(context, &project, worker.wait_timeout).await } else { Ok(()) }
}
