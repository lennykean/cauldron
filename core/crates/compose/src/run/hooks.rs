//! Runs what a service wants to happen before and after its start, and before its stop.

use super::labels::{self, Labelled};
use super::output::{Lines, Tail, text};
use super::report::Context;
use super::settings::variables;
use crate::docker::{LogOptions, Output, Removal, Result, failure, is_conflict, is_missing};
use crate::project::{Hook, Project, Service};
use futures::future::join;
use futures::stream::StreamExt;
use wci_api::containers::{ContainerState, ContainerSummary};
use wci_api::exec::ExecOptions;
use wci_api::output::Stream;
use wci_api::projects::{self, Log, What};

/// Where the output of a hook goes. Nobody sees it as long as nothing is attached.
struct Source {
    container: String,
    name: String,
    service: String,
    is_shown: bool,
}

impl Source {
    /// Shows the output, and returns the end of it.
    async fn follow(&self, context: &Context, mut output: Output) -> Result<String> {
        let mut streams = [(Lines::default(), Tail::default()), Default::default()];
        while let Some(piece) = output.next().await {
            let (stream, data) = piece?;
            let (lines, tail) = &mut streams[usize::from(stream == Stream::Stderr)];
            for line in lines.add(&data) {
                self.show(context, stream, tail, text(line));
            }
        }
        for (stream, (lines, tail)) in
            [Stream::Stdout, Stream::Stderr].into_iter().zip(&mut streams)
        {
            if let Some(line) = lines.rest() {
                self.show(context, stream, tail, text(line));
            }
        }
        // Errors usually are here, and not between other output.
        let [(_, output), (_, errors)] = streams;
        let errors = errors.text();
        Ok(if errors.is_empty() { output.text() } else { errors })
    }

    fn show(&self, context: &Context, stream: Stream, tail: &mut Tail, text: String) {
        tail.add(&text);
        if self.is_shown {
            context.tell(What::Log(Log {
                container: self.container.clone(),
                name: self.name.clone(),
                service: self.service.clone(),
                stream: match stream {
                    Stream::Stdout => projects::Stream::Stdout,
                    Stream::Stderr => projects::Stream::Stderr,
                },
                text,
                timestamp: None,
            }));
        }
    }
}

/// Runs a program in a container of the service.
pub async fn run(
    context: &Context,
    container: &ContainerSummary,
    hook: &Hook,
    is_shown: bool,
) -> Result<()> {
    let docker = &context.docker;
    let options = ExecOptions {
        user: hook.user.clone(),
        privileged: hook.privileged,
        env: variables(&hook.environment),
        working_dir: hook.working_dir.clone(),
        cmd: hook.command.0.clone(),
        attach_stdout: true,
        attach_stderr: true,
        ..ExecOptions::default()
    };
    let service = container.service().to_string();
    let source = Source {
        container: container.id.clone(),
        name: format!("{} ->", container.short_name()),
        service: service.clone(),
        is_shown,
    };
    let exec = docker.create_exec(&container.id, &options).await?;
    let output = docker.start_exec(&exec, false).await?;
    let end = source.follow(context, output).await?;
    match docker.exec(&exec).await?.exit_code.unwrap_or(0) {
        0 => Ok(()),
        code => Err(failure(with_end(format!("{service} hook exited with status {code}"), &end))),
    }
}

fn with_end(message: String, end: &str) -> String {
    if end.is_empty() { message } else { format!("{message}: {end}") }
}

/// Runs the hooks for a container that will stop. Returns whether it is still there.
pub async fn pre_stop(
    context: &Context,
    container: &ContainerSummary,
    service: Option<&Service>,
    is_shown: bool,
) -> Result<bool> {
    for hook in service.into_iter().flat_map(|service| &service.pre_stop) {
        match run(context, container, hook, is_shown).await {
            Ok(()) => {}
            Err(error) if is_missing(&error) => return Ok(false),
            // It does not run, so it cannot run a hook either.
            Err(error) if is_conflict(&error) => return Ok(true),
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

/// Runs the containers that were prepared for the `pre_start` hooks of a service.
pub async fn pre_start(
    context: &Context,
    project: &Project,
    name: &str,
    is_shown: bool,
) -> Result<()> {
    let hooks = &project.services[name].pre_start;
    let what = |index: usize| format!("service {name:?} pre_start[{index}]");
    if let Some(index) = hooks.iter().position(|hook| hook.per_replica) {
        return Err(failure(format!(
            "{}: per_replica is not yet supported; remove per_replica or set it to false",
            what(index)
        )));
    }
    let filters = [
        (labels::PROJECT, project.name.clone()),
        (labels::SERVICE, name.into()),
        (labels::HOOK, labels::PRE_START.into()),
    ];
    let prepared = context.docker.containers(&filters, true).await?;
    for (index, hook) in hooks.iter().enumerate() {
        let runner = prepared.iter().find(|container| {
            container.state == ContainerState::Created
                && container.label(labels::HOOK_INDEX) == index.to_string()
        });
        let runner = runner.ok_or_else(|| {
            failure(format!(
                "{}: no hook runner container found — either its runner was already consumed by a \
                 previous start, or the service's container state changed after reconciliation \
                 planned this run; run `docker compose up {name}` to prepare fresh runners",
                what(index)
            ))
        })?;
        let source = Source {
            container: runner.id.clone(),
            name: format!("{name} pre_start[{index}] ->"),
            service: name.into(),
            is_shown,
        };
        let image = &hook.container.image;
        let image = if image.is_empty() { String::new() } else { format!(" (image {image})") };
        run_container(context, &runner.id, &what(index), &image, &source).await?;
        let how = Removal { volumes: true, force: false };
        if let Err(error) = context.docker.remove(&runner.id, how).await {
            context.warn(format!(
                "{}: failed to remove hook container {}: {}",
                what(index),
                runner.id,
                error.message
            ));
        }
    }
    Ok(())
}

async fn run_container(
    context: &Context,
    id: &str,
    what: &str,
    image: &str,
    source: &Source,
) -> Result<()> {
    let docker = &context.docker;
    // Asking before the start does not miss the end of a short program.
    let end = docker.wait(id, "next-exit").await?;
    if let Err(mut error) = docker.start(id).await {
        let how = Removal { volumes: true, force: true };
        if let Err(error) = docker.remove(id, how).await {
            context.warn(format!(
                "{what}: failed to remove orphan hook container {id}: {}",
                error.message
            ));
        }
        error.message =
            format!("{what}{image}: failed to start the hook container: {}", error.message);
        return Err(error);
    }
    let follow = async {
        let options = LogOptions { follow: true, ..LogOptions::default() };
        let output = docker.logs(id, false, &options).await?;
        source.follow(context, output).await
    };
    // The output ends together with the program.
    let (result, tail) = join(end, follow).await;
    let (result, tail) = (result?, tail?);
    if let Some(error) = result.error {
        return Err(failure(format!("{what} wait error: {}", error.message)));
    }
    if result.status_code == 0 {
        return Ok(());
    }
    let short = wci_api::short_id(id);
    let message = format!("{what} exited with code {}", result.status_code);
    Err(failure(format!(
        "{} (hook container {short} retained for inspection)",
        with_end(message, &tail)
    )))
}
