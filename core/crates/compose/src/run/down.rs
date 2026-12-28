//! `down`: stops a project, and removes everything that belongs to it.

use super::change::{Stop, of_service, remove_hooks, stop_and_remove};
use super::images::familiar;
use super::labels::{self, Labelled, Row};
use super::order::{Order, each_service};
use super::subject::{Subject, Which};
use crate::docker::{Result, failure, is_conflict, is_missing};
use crate::project::{Follow, Project};
use futures::future::{LocalBoxFuture, join_all, try_join_all};
use serde_json::json;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::BTreeSet;
use wci_api::containers::ContainerState;
use wci_api::images::ImageSummary;
use wci_api::projects::{Kind, Status};
use wci_core::ApiError;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Images {
    #[default]
    Keep,
    /// Those without a name of their own in the files.
    Local,
    All,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Options {
    pub stop: Stop,
    pub volumes: bool,
    pub removes_orphans: bool,
    pub images: Images,
}

pub async fn down(subject: &Subject<'_>, options: &Options) -> Result<()> {
    let context = subject.context;
    // With the orphans go also the containers of `run`, even if they are busy.
    let which = match options.removes_orphans {
        true => Which::WithOneOffs,
        false => Which::WithoutOneOffs,
    };
    let containers = subject.containers(which, true, &[]).await?;
    let project = subject.project_with(&containers).await?;
    let mut services = Vec::new();
    for name in subject.services {
        if project.services.contains_key(name) {
            services.push(name.clone());
        } else if subject.project.is_some() {
            project.service(name)?;
        }
    }
    if !subject.services.is_empty() && services.is_empty() {
        context.info(format!(
            "Any of the services [{}] not running in project {:?}",
            subject.services.join(" "),
            subject.name
        ));
        return Ok(());
    }

    // Whoever depends on a service that goes has to go, too.
    let selected = project.with_related(&services, Follow::Dependents)?;
    let gone: RefCell<BTreeSet<String>> = RefCell::default();
    each_service(&project, Order::Stop, |name| {
        let (project, containers, selected, gone) = (&project, &containers, &selected, &gone);
        async move {
            if !selected.contains(name) {
                return Ok(());
            }
            gone.borrow_mut().insert(name.into());
            let service = Some(&project.services[name]);
            let containers = of_service(containers, name);
            let removals = containers.iter().map(|container| {
                stop_and_remove(subject, container, service, options.stop, options.volumes)
            });
            try_join_all(removals).await.map(drop)
        }
    })
    .await?;

    if options.removes_orphans {
        let orphans = containers.iter().filter(|container| is_orphan(&project, container));
        let removals =
            orphans.map(|container| stop_and_remove(subject, container, None, options.stop, false));
        try_join_all(removals).await?;
    }
    remove_hooks(subject, &services).await?;

    let mut removals: Vec<LocalBoxFuture<'_, Result<()>>> = Vec::new();
    for (key, network) in project.networks.iter().filter(|(_, network)| !network.external) {
        removals.push(Box::pin(remove_network(subject, key, &network.name)));
    }
    if options.images != Images::Keep {
        let mut project = project.clone();
        project.to_mut().keep(&selected);
        removals.push(Box::pin(remove_images(subject, project, *options)));
    }
    if options.volumes {
        let gone = if services.is_empty() { None } else { Some(gone.into_inner()) };
        for (key, volume) in project.volumes.iter().filter(|(_, volume)| !volume.external) {
            if gone.as_ref().is_none_or(|gone| !is_used_by_others(&project, key, gone)) {
                removals.push(Box::pin(remove_volume(subject, &volume.name)));
            }
        }
    }
    if containers.is_empty() && removals.is_empty() {
        context
            .warn(format!("Warning: No resource found to remove for project {:?}.", subject.name));
    }
    try_join_all(removals).await.map(drop)
}

/// What `run` has left behind, and services that are no longer in the files.
fn is_orphan(project: &Project, container: &super::state::Found) -> bool {
    if container.is_one_off() {
        return matches!(container.state, ContainerState::Exited | ContainerState::Dead);
    }
    let service = container.service();
    !project.services.contains_key(service) && !project.disabled_services.contains_key(service)
}

fn is_used_by_others(project: &Project, volume: &str, services: &BTreeSet<String>) -> bool {
    super::plan::users_of_volume(project, volume).iter().any(|user| !services.contains(user))
}

async fn remove_network(subject: &Subject<'_>, key: &str, name: &str) -> Result<()> {
    let context = subject.context;
    let labels =
        [format!("{}={}", labels::PROJECT, subject.name), format!("{}={key}", labels::NETWORK)];
    let _slot = context.slot().await;
    let networks = context.docker.networks(json!({ "label": labels })).await?;
    if networks.is_empty() {
        return Ok(());
    }
    let row = Row::new(Kind::Network, name);
    context.working(&row, "Removing");
    let mut is_known = false;
    for network in networks.iter().filter(|network| network.name == name) {
        let details = match context.docker.network(&network.id).await {
            Ok(details) => details,
            Err(error) if is_missing(&error) => break,
            Err(error) => return Err(error),
        };
        if details.containers.is_some_and(|containers| !containers.is_empty()) {
            context.show(&row, Status::Warning, "Resource is still in use");
            is_known = true;
            continue;
        }
        match context.docker.remove_network(&network.id).await {
            Ok(()) => context.done(&row, "Removed"),
            Err(error) if is_missing(&error) => continue,
            Err(mut error) => {
                context.error(&row, &error.message);
                error.message = format!("failed to remove network {name}: {}", error.message);
                return Err(error);
            }
        }
        is_known = true;
    }
    if !is_known {
        context.show(&row, Status::Warning, "No resource found to remove");
    }
    Ok(())
}

async fn remove_volume(subject: &Subject<'_>, name: &str) -> Result<()> {
    let context = subject.context;
    let row = Row::new(Kind::Volume, name);
    let _slot = context.slot().await;
    let volume = match context.docker.volume(name).await {
        Ok(volume) => volume,
        Err(error) if is_missing(&error) => return Ok(()),
        Err(mut error) => {
            error.message = format!("failed to inspect volume {name}: {}", error.message);
            return Err(error);
        }
    };
    let labels = volume.labels.unwrap_or_default();
    match labels.get(labels::PROJECT).map_or("", String::as_str) {
        owner if owner == subject.name => {
            remove(subject, &row, context.docker.remove_volume(name)).await
        }
        "" => {
            let reason = "Volume was not created by Docker Compose";
            context.show_details(&row, Status::Warning, "Skipped", reason);
            Ok(())
        }
        owner => {
            let reason = format!("Volume belongs to project {owner:?}");
            context.show_details(&row, Status::Warning, "Skipped", &reason);
            Ok(())
        }
    }
}

/// Removes something that others can still use, or that they can have removed already.
async fn remove<T>(
    subject: &Subject<'_>,
    row: &Row,
    removal: impl Future<Output = Result<T>>,
) -> Result<()> {
    let context = subject.context;
    context.working(row, "Removing");
    match removal.await {
        Ok(_) => context.done(row, "Removed"),
        Err(error) if is_conflict(&error) => {
            context.show(row, Status::Warning, "Resource is still in use");
        }
        Err(error) if is_missing(&error) => {
            context.done(row, "Warning: No resource found to remove");
        }
        Err(error) => return Err(error),
    }
    Ok(())
}

async fn remove_images(
    subject: &Subject<'_>,
    project: Cow<'_, Project>,
    options: Options,
) -> Result<()> {
    let (named, unnamed) = futures::join!(
        remove_named(subject, &project, options),
        remove_unnamed(subject, &project, options)
    );
    named.and(unnamed)
}

/// Whether an image that was built for the project goes with it.
fn goes(project: &Project, image: &ImageSummary, removes_orphans: bool) -> bool {
    let labels = image.labels.as_ref();
    let service = labels.and_then(|labels| labels.get(labels::SERVICE));
    let service = service.map_or("", String::as_str);
    project.services.contains_key(service)
        || removes_orphans && !project.disabled_services.contains_key(service)
}

/// The images that were built for a project, either those with a name or those without.
pub(super) async fn built_images(
    subject: &Subject<'_>,
    dangling: bool,
) -> Result<Vec<ImageSummary>> {
    let filters = json!({
        "label": [format!("{}={}", labels::PROJECT, subject.name)],
        "dangling": [dangling.to_string()],
    });
    subject.context.docker.images(filters).await
}

async fn remove_named(subject: &Subject<'_>, project: &Project, options: Options) -> Result<()> {
    let context = subject.context;
    let images = match images_to_remove(subject, project, options).await {
        Ok(images) => images,
        Err(error) => {
            context.error(&Row::new(Kind::Project, "Tagged images"), &error.message);
            return Err(error);
        }
    };
    let removals = images.iter().map(|image| async move {
        let _slot = context.slot().await;
        let row = Row::new(Kind::Image, image);
        remove(subject, &row, context.docker.remove_image(image, false)).await
    });
    // One that fails does not keep the others.
    let errors: Vec<ApiError> =
        join_all(removals).await.into_iter().filter_map(Result::err).collect();
    joined(errors)
}

fn joined(errors: Vec<ApiError>) -> Result<()> {
    if errors.is_empty() {
        return Ok(());
    }
    let messages: Vec<String> = errors.into_iter().map(|error| error.message).collect();
    Err(failure(messages.join("\n")))
}

async fn images_to_remove(
    subject: &Subject<'_>,
    project: &Project,
    options: Options,
) -> Result<BTreeSet<String>> {
    let docker = &subject.context.docker;
    let mut candidates = BTreeSet::new();
    for (name, service) in &project.services {
        let own = &service.container.image;
        if options.images == Images::All || own.is_empty() {
            candidates.insert(project.image_of(name, &service.container));
        }
    }
    let mut images = BTreeSet::new();
    for candidate in candidates {
        // Only something that is certainly not there is left out.
        if !docker.image(&candidate).await.is_err_and(|error| is_missing(&error)) {
            images.insert(familiar(&candidate));
        }
    }
    for image in built_images(subject, false).await? {
        if let Some(tag) = image.repo_tags.first()
            && goes(project, &image, options.removes_orphans)
        {
            images.insert(familiar(tag));
        }
    }
    Ok(images)
}

/// Images that have lost their name to a newer build.
async fn remove_unnamed(subject: &Subject<'_>, project: &Project, options: Options) -> Result<()> {
    let context = subject.context;
    let row = Row::new(Kind::Project, "Dangling images");
    let images = match built_images(subject, true).await {
        Ok(images) => images,
        Err(error) => {
            context.error(&row, &error.message);
            return Err(error);
        }
    };
    let images: Vec<ImageSummary> =
        images.into_iter().filter(|image| goes(project, image, options.removes_orphans)).collect();
    if images.is_empty() {
        return Ok(());
    }
    context.working(&row, "Removing");
    let removals = images.iter().map(|image| async move {
        let _slot = context.slot().await;
        context.docker.remove_image(&image.id, false).await
    });
    let (mut removed, mut in_use, mut errors) = (0, 0, Vec::new());
    for (image, result) in images.iter().zip(join_all(removals).await) {
        match result {
            Ok(_) => removed += 1,
            Err(error) if is_missing(&error) => {}
            Err(error) if is_conflict(&error) => in_use += 1,
            Err(mut error) => {
                error.message = format!("image {}: {}", image.id, error.message);
                errors.push(error);
            }
        }
    }
    let result = joined(errors);
    let in_use = (in_use > 0).then(|| format!("{in_use} image(s) still in use"));
    match (&result, in_use) {
        (Err(error), in_use) => {
            let details = [Some(error.message.clone()), in_use];
            let details = details.into_iter().flatten().collect::<Vec<_>>().join("; ");
            if removed == 0 {
                context.error(&row, &details);
            } else {
                context.show_details(&row, Status::Warning, "Removed", &details);
            }
        }
        (Ok(()), Some(in_use)) => {
            let text = if removed == 0 { "Resource is still in use" } else { "Removed" };
            context.show_details(&row, Status::Warning, text, &in_use);
        }
        (Ok(()), None) if removed == 0 => {
            context.done(&row, "Warning: No resource found to remove");
        }
        (Ok(()), None) => context.done(&row, "Removed"),
    }
    result
}
