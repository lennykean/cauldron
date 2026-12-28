//! Commands that change the containers of a project, but do not create any.

use super::hooks;
use super::labels::{self, Labelled};
use super::order::{Order, each_service};
use super::state::Found;
use super::subject::{Subject, Which, of_project};
use super::waits;
use crate::docker::{Client, Removal, Result, failure, is_missing};
use crate::project::{Follow, Project, Service};
use futures::future::{LocalBoxFuture, try_join_all};

/// How a container is stopped, and whether somebody sees the output of its hooks.
#[derive(Clone, Copy, Debug, Default)]
pub struct Stop {
    /// In seconds. Without it, the time counts that the container has from its settings.
    pub timeout: Option<i64>,
    pub shows_output: bool,
}

/// `stop`
pub async fn stop(subject: &Subject<'_>, how: Stop) -> Result<()> {
    let containers = subject.containers(Which::WithoutOneOffs, true, &[]).await?;
    let project = subject.project_with(&containers).await?;
    each_service(&project, Order::Stop, |name| {
        let is_named =
            subject.services.is_empty() || subject.services.iter().any(|service| service == name);
        let containers = of_service(&containers, name);
        let service = &project.services[name];
        async move {
            if !is_named {
                return Ok(());
            }
            let stops = containers.iter().map(|container| async move {
                stop_container(subject, container, Some(service), how).await.map(drop)
            });
            try_join_all(stops).await.map(drop)
        }
    })
    .await
}

pub fn of_service(containers: &[Found], service: &str) -> Vec<Found> {
    containers.iter().filter(|container| container.service() == service).cloned().collect()
}

/// Stops a container after its hooks. Returns whether it is still there.
pub async fn stop_container(
    subject: &Subject<'_>,
    container: &Found,
    service: Option<&Service>,
    how: Stop,
) -> Result<bool> {
    let context = subject.context;
    let row = container.row();
    let _slot = context.slot().await;
    context.working(&row, "Stopping");
    if !hooks::pre_stop(context, container, service, how.shows_output).await? {
        return Ok(false);
    }
    if let Err(error) = context.docker.stop(&container.id, how.timeout).await {
        context.error(&row, "Error while Stopping");
        return Err(error);
    }
    context.done(&row, "Stopped");
    Ok(true)
}

/// `kill`. Returns whether there was a container.
pub async fn kill(
    subject: &Subject<'_>,
    signal: &str,
    all: bool,
    removes_orphans: bool,
) -> Result<bool> {
    let context = subject.context;
    let mut containers = subject.containers(Which::WithOneOffs, all, subject.services).await?;
    let project = subject.project_with(&containers).await?;
    if !removes_orphans {
        containers = of_project(containers, Some(&project));
    }
    let kills = containers.iter().map(|container| async move {
        let row = container.row();
        let _slot = context.slot().await;
        context.working(&row, "Killing");
        if let Err(error) = context.docker.kill(&container.id, signal).await {
            context.error(&row, "Error while Killing");
            return Err(error);
        }
        context.done(&row, "Killed");
        Ok(())
    });
    try_join_all(kills).await?;
    Ok(!containers.is_empty())
}

/// `restart`. Services that depend on another one with `restart: true` go with it.
pub async fn restart(
    subject: &Subject<'_>,
    timeout: Option<i64>,
    without_dependents: bool,
) -> Result<()> {
    let containers = subject.containers(Which::WithoutOneOffs, true, &[]).await?;
    let mut project = subject.project_with(&containers).await?.into_owned();
    if without_dependents {
        project.select(subject.services, Follow::Nothing)?;
    }
    for service in project.services.values_mut() {
        service.dependencies_mut().retain(|_, dependency| dependency.restart);
    }
    project.select(subject.services, Follow::Dependents)?;
    each_service(&project, Order::Start, |name| {
        let (project, containers) = (&project, &containers);
        async move {
            let service = &project.services[name];
            let context = subject.context;
            waits::dependencies(context, project, name, service.dependencies(), containers).await?;
            let own = of_service(containers, name);
            let restarts = own.iter().map(|it| restart_container(subject, it, service, timeout));
            try_join_all(restarts).await.map(drop)
        }
    })
    .await
}

async fn restart_container(
    subject: &Subject<'_>,
    container: &Found,
    service: &Service,
    timeout: Option<i64>,
) -> Result<()> {
    let context = subject.context;
    let row = container.row();
    let _slot = context.slot().await;
    hooks::pre_stop(context, container, Some(service), false).await?;
    context.working(&row, "Restarting");
    context.docker.restart(&container.id, timeout).await?;
    context.done(&row, "Started");
    for hook in &service.post_start {
        hooks::run(context, container, hook, false).await?;
    }
    Ok(())
}

/// `pause`
pub async fn pause(subject: &Subject<'_>) -> Result<()> {
    each_running(subject, "Paused", |docker, id| Box::pin(docker.pause(id))).await
}

/// `unpause`
pub async fn unpause(subject: &Subject<'_>) -> Result<()> {
    each_running(subject, "Unpaused", |docker, id| Box::pin(docker.unpause(id))).await
}

async fn each_running(
    subject: &Subject<'_>,
    text: &str,
    change: impl for<'c> Fn(&'c Client, &'c str) -> LocalBoxFuture<'c, Result<()>>,
) -> Result<()> {
    let context = subject.context;
    let containers = subject.containers(Which::WithoutOneOffs, false, subject.services).await?;
    let containers = of_project(containers, subject.project);
    let change = &change;
    let changes = containers.iter().map(|container| async move {
        let _slot = context.slot().await;
        change(&context.docker, &container.id).await?;
        context.done(&container.row(), text);
        Ok(())
    });
    try_join_all(changes).await.map(drop)
}

/// The containers that `rm` removes: those that do not run.
pub async fn stopped(subject: &Subject<'_>) -> Result<Vec<Found>> {
    let containers = subject.containers(Which::WithoutOneOffs, true, subject.services).await?;
    let mut stopped = Vec::new();
    for container in of_project(containers, subject.project) {
        // The list can be a little behind.
        match subject.context.docker.container(&container.id).await {
            Ok(details) if !details.state.running => stopped.push(container),
            Ok(_) => {}
            Err(error) if is_missing(&error) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(stopped)
}

/// `rm`
pub async fn remove(subject: &Subject<'_>, containers: &[Found], volumes: bool) -> Result<()> {
    let context = subject.context;
    let removals = containers.iter().map(|container| async move {
        let row = container.row();
        let _slot = context.slot().await;
        context.working(&row, "Removing");
        context.docker.remove(&container.id, Removal { force: true, volumes }).await?;
        context.done(&row, "Removed");
        Ok(())
    });
    try_join_all(removals).await.map(drop)
}

/// Checks names before a command that does not mind if a service has no container.
pub fn check_services(project: Option<&Project>, services: &[String]) -> Result<()> {
    let Some(project) = project else { return Ok(()) };
    for service in services.iter().filter(|service| !service.contains(['*', '?', '['])) {
        if project.jobs.contains_key(service) || project.disabled_jobs.contains_key(service) {
            return Err(failure(format!(
                "job {service:?} can only be triggered with \"docker compose run\""
            )));
        }
        if !project.services.contains_key(service)
            && !project.disabled_services.contains_key(service)
        {
            return Err(failure(format!("no such service: {service}")));
        }
    }
    Ok(())
}

/// Removes the containers of `pre_start` hooks that have failed. They have no hash, so nothing else
/// finds them.
pub async fn remove_hooks(subject: &Subject<'_>, services: &[String]) -> Result<()> {
    let docker = &subject.context.docker;
    let filters =
        [(labels::PROJECT, subject.name.into()), (labels::HOOK, labels::PRE_START.into())];
    for container in docker.containers(&filters, true).await? {
        if !services.is_empty() && !services.iter().any(|name| name == container.service()) {
            continue;
        }
        let how = Removal { force: true, volumes: true };
        if let Err(error) = docker.remove(&container.id, how).await {
            subject.context.warn(format!(
                "failed to remove retained pre_start hook container {}: {}",
                container.id, error.message
            ));
        }
    }
    Ok(())
}

/// Stops and removes a container. It does not matter if somebody else is faster.
pub async fn stop_and_remove(
    subject: &Subject<'_>,
    container: &Found,
    service: Option<&Service>,
    how: Stop,
    volumes: bool,
) -> Result<()> {
    let context = subject.context;
    let row = container.row();
    match stop_container(subject, container, service, how).await {
        Ok(_) => {}
        Err(error) if is_missing(&error) => {
            context.done(&row, "Removed");
            return Ok(());
        }
        Err(error) => return Err(error),
    }
    let _slot = context.slot().await;
    context.working(&row, "Removing");
    if let Err(error) = context.docker.remove(&container.id, Removal { force: true, volumes }).await
        && !is_missing(&error)
        && !crate::docker::is_conflict(&error)
    {
        context.error(&row, "Error while Removing");
        return Err(error);
    }
    context.done(&row, "Removed");
    Ok(())
}
