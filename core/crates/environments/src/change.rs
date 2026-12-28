//! Opens, stops and removes environments.

use crate::create::{self, Clone, How, Site, set_up};
use crate::list::of_container;
use crate::rows::Rows;
use crate::services::command;
use crate::steps::Stage;
use crate::work::Work;
use crate::{cache, changes, helper, left, states, words};
use futures::future::{join, try_join_all};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use wci_api::PROJECT as OWNER;
use wci_api::containers::{ContainerDetails, ContainerState, ContainerSummary};
use wci_api::environments::{
    Environment, IfMissing, LABEL, Login, Program, ProjectChanges, Reason, SeenChanges, Starts,
    State, Step, StepKind, StepStatus,
};
use wci_api::projects::{Down, Kind, Reference, Start, Stop, What};
use wci_compose::docker::{Client, Result, cause, failure};
use wci_compose::run::labels::{Labelled, PROJECT, Row, SERVICE};
use wci_compose::run::report::Context;
use wci_core::{ApiError, RemovalClaim};

async fn containers(docker: &Client, name: &str) -> Result<Vec<ContainerSummary>> {
    docker.containers(&[(LABEL, name.into())], true).await
}

/// Those that somebody has started with commands in a terminal of the environment. Those of its
/// Compose file are not among them.
pub async fn more_containers(work: &Work) -> Result<Vec<ContainerSummary>> {
    let all = work.context.docker.containers(&[(OWNER, work.name.clone())], true).await?;
    let is_more = |container: &ContainerSummary| {
        let label = |name: &str| container.labels.get(name);
        label(LABEL).is_none() && label(PROJECT) != Some(&work.name)
    };
    Ok(all.into_iter().filter(is_more).collect())
}

/// Goes on with whatever is missing.
pub async fn open(
    work: &Work,
    environment: Environment,
    login: Option<Login>,
    if_missing: IfMissing,
) -> Result<i64> {
    if environment.service.is_some() {
        // Somebody has written the label into a Compose file, and takes care of it.
        return start(&work.context, environment).await.map(|()| 0);
    }
    if environment.files_gone {
        return start_left(work, &environment, |_| true).await;
    }
    if environment.container.is_none() && environment.volume.is_none() {
        let source = environment.source.unwrap_or_default();
        let clone = Clone::of(&source, login).map_err(failure)?;
        let create = create::create(work, source, environment.home, clone, false, if_missing);
        return Box::pin(create).await;
    }
    let stopped = work.known.records.get(&work.name).stopped;
    let set_up = set_up(work, Site::of(&environment), How::Open, false, if_missing, None);
    // What somebody has started on their own does not have to wait for a mistake in the project.
    let outcome = Box::pin(set_up).await;
    let mut off = Vec::new();
    for id in stopped {
        // Somebody can have removed it since then.
        let details = work.context.docker.container(&id).await.ok();
        off.extend(details.filter(|details| !details.state.running));
    }
    let _ = Box::pin(start_again(work, &environment, off)).await;
    work.known.records.change(&work.name, |record| record.stopped.clear());
    outcome
}

/// Nobody can make anything again without the files of the project. But its containers still know what
/// they run.
async fn start_left(
    work: &Work,
    environment: &Environment,
    is_wanted: impl Fn(&ContainerDetails) -> bool,
) -> Result<i64> {
    let docker = &work.context.docker;
    let mut left = states::of_projects(docker).await?.remove(&work.name).unwrap_or_default();
    left.retain(|details| !details.state.running && is_wanted(details));
    let _ = Box::pin(start_again(work, environment, left)).await;
    work.context.warn(words::files_gone(&work.name));
    Ok(0)
}

/// Starts containers that ran before. Those of a Compose project come together, because one of them
/// can need another one.
async fn start_again(
    work: &Work,
    environment: &Environment,
    off: Vec<ContainerDetails>,
) -> Vec<String> {
    let mut errors = Vec::new();
    if off.is_empty() {
        return errors;
    }
    let mut projects: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for container in off {
        let label = |name: &str| container.config.labels.get(name).cloned();
        match label(PROJECT).zip(label(SERVICE)) {
            Some((project, service)) => {
                projects.entry(project).or_default().insert(service);
            }
            None => {
                if let Err(error) = work.context.docker.start(&container.id).await {
                    let name = container.name.trim_start_matches('/');
                    let text = words::of_container(name, cause(&error));
                    work.context.warn(&text);
                    errors.push(text);
                }
            }
        }
    }
    let is_first = !work.known.has_rows(&work.name);
    let rows = work.rows(is_first.then(|| environment.containers.clone()));
    for (name, services) in projects {
        let project = Reference { name: Some(name.clone()), ..Reference::default() };
        let services = services.into_iter().collect();
        let request = Start { project, services, ..Start::default() };
        let end = command(work, &rows, "start", &request, async |_: &What| {}).await;
        if let Some(error) = end.error {
            let text = words::of_container(&name, &error);
            work.context.warn(&text);
            errors.push(text);
        }
    }
    errors
}

/// Brings back what ran when the engine stopped, and nothing else: people expect that from a laptop
/// that they have closed. If it was in the middle of something, that goes on.
pub async fn open_again(work: &Work, environment: Environment, was_busy: bool) -> Result<i64> {
    let docker = work.context.docker.clone();
    let is_theirs = environment.service.is_none();
    if was_busy || !is_theirs {
        return open(work, environment, None, IfMissing::default()).await;
    }
    let services = states::of_projects(&docker).await?.remove(&work.name).unwrap_or_default();
    let again = services.iter().filter(|it| states::ran(it));
    let again = again.filter_map(|it| it.config.labels.get(SERVICE).cloned()).collect();
    // Somebody has started these in a terminal of the project.
    let mut off = Vec::new();
    for container in more_containers(work).await? {
        let details = docker.container(&container.id).await?;
        // The terminal that one of them belonged to is gone.
        if states::ran(&details) && !details.state.running && !details.config.attach_stdin {
            off.push(details);
        }
    }
    let _ = Box::pin(start_again(work, &environment, off)).await;
    if environment.files_gone {
        return start_left(work, &environment, states::ran).await;
    }
    let site = Site::of(&environment);
    Box::pin(set_up(work, site, How::Open, false, IfMissing::default(), Some(&again))).await
}

/// Starts only this one container.
async fn start(context: &Context, environment: Environment) -> Result<()> {
    let docker = &context.docker;
    let id = environment.container.clone().unwrap_or_default();
    match environment.state.unwrap_or_default() {
        ContainerState::Running | ContainerState::Restarting => {}
        ContainerState::Paused => docker.unpause(&id).await?,
        _ => {
            let name = &environment.name;
            let stage = Stage::begin(context, StepKind::Containers, words::starting(name));
            stage.run(&words::runs(name), docker.start(&id)).await?;
        }
    }
    let opened = of_container(docker, &id).await?.unwrap_or(environment);
    context.tell(What::Environment { environment: Box::new(opened) });
    Ok(())
}

/// Shows what happens to the containers that are there.
fn rows(work: &Work, environment: &Environment) -> Rc<Rows> {
    work.rows(Some(environment.containers.clone()))
}

/// A project that is known by its containers.
fn project(work: &Work) -> Reference {
    Reference { name: Some(work.name.clone()), ..Reference::default() }
}

async fn has_project(work: &Work) -> Result<bool> {
    Ok(states::of_projects(&work.context.docker).await?.contains_key(&work.name))
}

pub async fn stop(work: &Work, environment: Environment) -> Result<()> {
    let context = &work.context;
    let mut containers = containers(&context.docker, &work.name).await?;
    containers.extend(more_containers(work).await?);
    let runs = |container: &&ContainerSummary| {
        let state = container.state;
        !matches!(state, ContainerState::Created | ContainerState::Exited | ContainerState::Dead)
    };
    let rows = rows(work, &environment);
    let own = words::container(&work.name);
    let services = states::of_projects(&context.docker).await?.remove(&work.name);
    // Opening it starts the others, and those that are on demand wait for somebody again.
    let is_always = |details: &&ContainerDetails| {
        let service = details.config.labels.get(SERVICE);
        let row = environment.containers.iter().find(|row| row.service.as_ref() == service);
        details.state.running && row.is_none_or(|row| row.starts == Starts::Always)
    };
    let services = services.iter().flatten().filter(is_always);
    let more = containers.iter().filter(runs).filter(|it| !it.labels.contains_key(LABEL));
    let running: Vec<String> =
        services.map(|it| it.id.clone()).chain(more.map(|it| it.id.clone())).collect();
    work.known.records.change(&work.name, |record| {
        record.start.clear();
        // Somebody can press it twice.
        if !running.is_empty() {
            record.stopped = running;
        }
    });
    let stops = containers.iter().filter(runs).map(|container| async {
        let row = container.row();
        context.working(&row, "Stopping");
        rows.show(&own, State::Working, words::STOPS);
        context.docker.stop(&container.id, None).await?;
        context.done(&row, "Stopped");
        rows.show(&own, State::Stopped, words::STOPPED);
        Ok(())
    });
    let others = async {
        if has_project(work).await? {
            let request = Stop { project: project(work), ..Stop::default() };
            let end = command(work, &rows, "stop", &request, async |_: &What| {}).await;
            return end.error.map_or(Ok(()), |error| Err(failure(error)));
        }
        Ok(())
    };
    let (stopped, others) = join(try_join_all(stops), others).await;
    stopped.map(drop).and(others)
}

/// The files stay.
pub async fn remove_containers(context: &Context, name: &str) -> Result<()> {
    let containers = containers(&context.docker, name).await?;
    remove_all(context, &containers).await
}

async fn remove_all(context: &Context, containers: &[ContainerSummary]) -> Result<()> {
    let removals = containers.iter().map(|container| async {
        let row = container.row();
        context.working(&row, "Removing");
        context.docker.clear(&container.id).await?;
        context.done(&row, "Removed");
        Ok(())
    });
    try_join_all(removals).await.map(drop)
}

/// Removes the networks of other Compose projects that somebody has started in a terminal, and if
/// the files go, their data as well. Nobody would find it again without the project.
async fn remove_rest(work: &Work, environment: &Environment, files: bool) -> Result<()> {
    let context = &work.context;
    let docker = &context.docker;
    let label = format!("{OWNER}={}", work.name);
    for network in docker.networks(json!({ "label": [label] })).await? {
        let row = Row::new(Kind::Network, &network.name);
        context.working(&row, "Removing");
        docker.remove_network(&network.id).await?;
        context.done(&row, "Removed");
    }
    if !files {
        return Ok(());
    }
    for volume in docker.volumes(&[(OWNER, work.name.clone())]).await? {
        if environment.volume.as_ref() == Some(&volume.name) {
            continue;
        }
        let row = Row::new(Kind::Volume, &volume.name);
        context.working(&row, "Removing");
        docker.remove_volume(&volume.name).await?;
        context.done(&row, "Removed");
    }
    Ok(())
}

fn refuse_removal(work: &Work, state: ProjectChanges, restart_errors: Vec<String>) -> ApiError {
    let (reason, mut text) = match &state.unknown {
        Some(why) => (Reason::Unknown, format!("Cannot check the files of {}: {why}", work.name)),
        None => (Reason::Changed, format!("The files of {} changed before removal", work.name)),
    };
    if !restart_errors.is_empty() {
        text.push_str(". Could not start again: ");
        text.push_str(&restart_errors.join("; "));
    }
    work.context.tell(What::Step(Step {
        step: StepKind::Files,
        status: StepStatus::Error,
        text: text.clone(),
        reason: Some(reason),
        changes: Some(state),
        restart_errors,
        ..Step::default()
    }));
    failure(text)
}

async fn running_ids(work: &Work, environment: &Environment) -> Result<Vec<String>> {
    let docker = &work.context.docker;
    let is_running = |state: ContainerState| {
        !matches!(state, ContainerState::Created | ContainerState::Exited | ContainerState::Dead)
    };
    let mut ids = BTreeSet::new();
    for container in containers(docker, &work.name).await? {
        if is_running(container.state) {
            ids.insert(container.id);
        }
    }
    for container in more_containers(work).await? {
        if is_running(container.state) {
            ids.insert(container.id);
        }
    }
    if let Some(services) = states::of_projects(docker).await?.remove(&work.name) {
        for details in services {
            if details.state.running {
                ids.insert(details.id);
            }
        }
    }
    if let Some(id) = environment.container.as_deref()
        && environment.state.is_some_and(is_running)
    {
        ids.insert(id.to_owned());
    }
    Ok(ids.into_iter().collect())
}

async fn restore_running(
    work: &Work,
    environment: &Environment,
    was_running: &[String],
    previous_start: Vec<Program>,
    previous_stopped: Vec<String>,
) -> Vec<String> {
    let mut errors = Vec::new();
    let mut off = Vec::new();
    for id in was_running {
        match work.context.docker.container(id).await {
            Ok(details) if !details.state.running => off.push(details),
            Ok(_) => {}
            Err(error) => {
                let text = words::of_container(id, cause(&error));
                work.context.warn(&text);
                errors.push(text);
            }
        }
    }
    errors.extend(Box::pin(start_again(work, environment, off)).await);
    work.known.records.change(&work.name, |record| {
        record.start = previous_start;
        record.stopped = previous_stopped;
    });
    errors
}

async fn stop_and_verify(
    work: &Work,
    person: &Client,
    environment: &Environment,
    seen: &SeenChanges,
) -> Result<Option<RemovalClaim>> {
    let was_running = running_ids(work, environment).await?;
    let previous = work.known.records.get(&work.name);
    stop(work, environment.clone()).await?;
    let volume = environment.volume.as_deref();
    // For folder copies, claim the volume BEFORE the single post-stop look so no file write can
    // slip in between the look and deleting the volume.
    if environment.git.is_none() {
        let claim = match volume {
            Some(volume) => match work.owners.claim_files(volume) {
                Ok(claim) => claim,
                Err(error) => {
                    let restart_errors = restore_running(
                        work,
                        environment,
                        &was_running,
                        previous.start,
                        previous.stopped,
                    )
                    .await;
                    return Err(refuse_removal(
                        work,
                        changes::unknown(cause(&error)),
                        restart_errors,
                    ));
                }
            },
            None => None,
        };
        let after = changes::inspect(&*work.owners, person, environment).await;
        if !changes::matches_seen(&after, seen) {
            drop(claim);
            let restart_errors =
                restore_running(work, environment, &was_running, previous.start, previous.stopped)
                    .await;
            return Err(refuse_removal(work, after, restart_errors));
        }
        return Ok(claim);
    }

    // For Git, the container of the look needs the volume, so we claim right after the look.
    // Remember how many writes had begun before the look; if a write started or was already in
    // flight during the look, drop the claim and look once more, and refuse on the second time.
    match verify_git_claim(
        |name| work.owners.files_write_state(name),
        |name| work.owners.claim_files(name),
        volume,
        seen,
        || changes::inspect(&*work.owners, person, environment),
    )
    .await
    {
        Ok(claim) => Ok(claim),
        Err(refused) => {
            let restart_errors =
                restore_running(work, environment, &was_running, previous.start, previous.stopped)
                    .await;
            Err(refuse_removal(work, refused, restart_errors))
        }
    }
}

async fn verify_git_claim<C, F, Fut>(
    write_state: impl Fn(&str) -> Option<(u64, usize)>,
    claim_files: impl Fn(&str) -> Result<Option<C>>,
    volume: Option<&str>,
    seen: &SeenChanges,
    mut inspect: F,
) -> std::result::Result<Option<C>, ProjectChanges>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = ProjectChanges>,
{
    for attempt in 0..2 {
        let before = volume.and_then(&write_state);
        let after = inspect().await;
        if !changes::matches_seen(&after, seen) {
            return Err(after);
        }
        let Some(volume_name) = volume else { return Ok(None) };
        let claim = claim_files(volume_name).map_err(|error| changes::unknown(cause(&error)))?;
        let written_during_look = match (before, write_state(volume_name)) {
            (Some((before_writes, before_writers)), Some((now_writes, _))) => {
                before_writers > 0 || now_writes != before_writes
            }
            (None, None) => false,
            _ => true,
        };
        if !written_during_look {
            return Ok(claim);
        }
        drop(claim);
        if attempt == 1 {
            return Err(after);
        }
    }
    unreachable!("two attempts always return")
}

async fn remove_project_files(
    work: &Work,
    volume: &str,
    claim: Option<RemovalClaim>,
) -> Result<()> {
    let row = Row::new(Kind::Volume, volume);
    work.context.working(&row, "Removing");
    match claim {
        Some(claim) => work.owners.finish_remove_files(volume, claim).await?,
        None => work.owners.remove_files(volume).await?,
    }
    work.context.done(&row, "Removed");
    Ok(())
}

async fn remove_containers_and_rest(
    work: &Work,
    environment: &Environment,
    files: bool,
) -> Result<()> {
    let context = &work.context;
    remove_containers(context, &work.name).await?;
    helper::remove(&context.docker, &work.name).await?;
    cache::remove(&context.docker, &work.name).await?;
    remove_all(context, &more_containers(work).await?).await?;
    if environment.service.is_none() && has_project(work).await? {
        let rows = rows(work, environment);
        let request = Down {
            project: project(work),
            volumes: files,
            remove_orphans: true,
            ..Down::default()
        };
        let end = command(work, &rows, "down", &request, async |_: &What| {}).await;
        if let Some(error) = end.error {
            return Err(failure(error));
        }
    }
    if environment.service.is_none() {
        remove_rest(work, environment, files).await?;
    }
    Ok(())
}

/// Removes everything but the data. For a project that only runs, the files are a copy.
pub async fn remove_with_files(
    work: &Work,
    person: &Client,
    environment: Environment,
    seen: Option<SeenChanges>,
) -> Result<()> {
    let (files, source) = (environment.volume.clone(), environment.source.clone());
    let claim = match seen.as_ref() {
        Some(seen) => stop_and_verify(work, person, &environment, seen).await?,
        None => None,
    };
    remove_containers_and_rest(work, &environment, false).await?;
    if let Some(volume) = files.as_deref() {
        remove_project_files(work, volume, claim).await?;
    }
    left::leave(work, &source.unwrap_or_default())?;
    if environment.service.is_none() {
        // The images built for the project under its own generated names. Somebody can still use them.
        remove_built_images(&work.context.docker, &work.name).await;
    }
    work.known.records.remove(&work.name);
    Ok(())
}

/// Removes everything, but the files and the data of the other containers only if somebody wants
/// that.
pub async fn remove(work: &Work, environment: Environment, files: bool) -> Result<()> {
    remove_containers_and_rest(work, &environment, files).await?;
    if let Some(volume) = environment.volume.as_deref().filter(|_| files) {
        remove_project_files(work, volume, None).await?;
    }
    if environment.service.is_none() {
        // The images built for the project under its own generated names. Somebody can still use them.
        remove_built_images(&work.context.docker, &work.name).await;
    }
    work.known.records.remove(&work.name);
    Ok(())
}

/// Removes the dev image (`NAME-dev`) and any Compose service images built under the project's
/// generated name (`NAME-SERVICE:latest` or `NAME_SERVICE:latest`). Images with another name (such
/// as one built by a person `FROM` them) or still used by a container stay.
///
/// Done here rather than via `down` with `rmi: "local"` because Compose's `rmi: "local"` also
/// removes custom-named images that inherit the project's labels, and `down` does not run when no
/// project container is left.
async fn remove_built_images(docker: &Client, name: &str) {
    let _ = docker.remove_image(&words::image(name), false).await;
    let filters = json!({ "label": [format!("{PROJECT}={name}")] });
    let Ok(images) = docker.images(filters).await else {
        return;
    };
    let lower = name.to_lowercase();
    let mut tags = Vec::new();
    for image in images {
        let Some(service) = image.labels.as_ref().and_then(|labels| labels.get(SERVICE)) else {
            continue;
        };
        for sep in ["-", "_"] {
            let generated = format!("{lower}{sep}{service}:latest");
            if image.repo_tags.iter().any(|tag| tag == &generated) {
                tags.push(generated);
            }
        }
    }
    futures::future::join_all(tags.iter().map(|tag| docker.remove_image(tag, false))).await;
}

#[cfg(test)]
mod tests {
    use super::verify_git_claim;
    use futures::executor::block_on;
    use std::cell::Cell;
    use std::rc::Rc;
    use wci_api::environments::{ProjectChanges, SeenChanges};

    struct FakeClaim(Rc<Cell<bool>>);
    impl Drop for FakeClaim {
        fn drop(&mut self) {
            self.0.set(false);
        }
    }

    fn clean_state(sum: &str) -> ProjectChanges {
        ProjectChanges { all_sum: sum.into(), names_sum: sum.into(), ..ProjectChanges::default() }
    }

    #[test]
    fn git_look_retries_once_when_write_arrives_during_look_and_refuses_on_second() {
        let writes = Rc::new(Cell::new(0u64));
        let writers = Rc::new(Cell::new(0usize));
        let claimed = Rc::new(Cell::new(false));
        let seen = SeenChanges { sum: "sum-1".into(), names_only: false };
        let looks = Cell::new(0usize);

        // Case 1: write arrives during first look (after git status passed it), second look is quiet.
        let claim_flag = claimed.clone();
        let w = writes.clone();
        let act = writers.clone();
        let result = block_on(verify_git_claim(
            |_| Some((w.get(), act.get())),
            |_| {
                assert!(!claim_flag.get(), "previous claim must be dropped before retry");
                claim_flag.set(true);
                Ok(Some(FakeClaim(claim_flag.clone())))
            },
            Some("proj"),
            &seen,
            || {
                let n = looks.get();
                looks.set(n + 1);
                let w = w.clone();
                async move {
                    if n == 0 {
                        // Write starts and finishes during the first look.
                        w.set(w.get() + 1);
                    }
                    clean_state("sum-1")
                }
            },
        ));
        assert!(result.is_ok(), "second quiet look should succeed and keep claim");
        assert_eq!(looks.get(), 2);
        assert!(claimed.get(), "claim must stay held on success");
        drop(result);
        assert!(!claimed.get());

        // Case 2: writes arrive during BOTH looks -> refused with changed (unknown == None) and claim dropped.
        looks.set(0);
        let claim_flag = claimed.clone();
        let w = writes.clone();
        let act = writers.clone();
        let refused = block_on(verify_git_claim(
            |_| Some((w.get(), act.get())),
            |_| {
                claim_flag.set(true);
                Ok(Some(FakeClaim(claim_flag.clone())))
            },
            Some("proj"),
            &seen,
            || {
                let n = looks.get();
                looks.set(n + 1);
                let w = w.clone();
                async move {
                    w.set(w.get() + 1);
                    clean_state("sum-1")
                }
            },
        ));
        let state = refused.err().expect("second concurrent write must refuse");
        assert!(state.unknown.is_none(), "refusal should be changed, not unknown");
        assert_eq!(looks.get(), 2);
        assert!(!claimed.get(), "claim must be released on refusal");
    }
}
