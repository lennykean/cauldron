//! `pull`: downloads the images of a project, also those that are there already.

use super::images::{self, Locals, Need, Policy};
use super::labels::Row;
use super::report::Context;
use crate::docker::{Result, failure};
use crate::project::{Follow, Project, Service};
use futures::stream::{self, StreamExt};
use wci_api::Time;
use wci_api::projects::{Kind, Pull, Status};

enum Decision {
    Download,
    /// It stays as it is, for a reason.
    Keep(&'static str),
}

pub async fn pull(context: &Context, mut project: Project, request: &Pull) -> Result<()> {
    if !request.include_deps {
        project.select(&request.services, Follow::Nothing)?;
    }
    if let Some(policy) = request.policy.as_ref().filter(|policy| !policy.is_empty()) {
        for service in project.services.values_mut() {
            if !service.container.image.is_empty() {
                service.container.pull_policy = policy.clone();
            }
        }
    }
    let platform = images::default_platform(context).await?;
    let locals = images::find(context, &project, &platform).await?;
    let needs = needs(context, &project, &locals, request.ignore_buildable)?;
    let pulls = needs
        .iter()
        .map(|need| async move { (need, images::pull(context, need, request.quiet).await) });
    let parallel = context.parallel.min(needs.len()).max(1);
    let mut pulls = stream::iter(pulls).buffer_unordered(parallel);
    let mut arrived = Vec::new();
    let mut to_build = Vec::new();
    let mut errors = Vec::new();
    while let Some((need, result)) = pulls.next().await {
        arrived.push(&need.image);
        let Err(error) = result else { continue };
        errors.push(error.message.clone());
        if need.can_be_built {
            to_build.push(need.service.as_str());
        } else if !request.ignore_pull_failures {
            // Nothing can help, so the others do not matter.
            for other in needs.iter().filter(|other| !arrived.contains(&&other.image)) {
                context.show(&other.row(), Status::Warning, "Interrupted");
            }
            break;
        }
    }
    if !to_build.is_empty() {
        context.warn(format!(
            "WARNING: Some service image(s) must be built from source by running:\n    docker \
             compose build {}",
            to_build.join(" ")
        ));
    }
    if errors.is_empty() || request.ignore_pull_failures {
        return Ok(());
    }
    Err(failure(errors.join("\n")))
}

/// What to download. Each image comes only once.
fn needs(
    context: &Context,
    project: &Project,
    locals: &Locals,
    ignores_buildable: bool,
) -> Result<Vec<Need>> {
    let now = context.docker.now();
    let mut needs: Vec<Need> = Vec::new();
    let mut add = |need: Need| {
        if !needs.iter().any(|it| it.image == need.image) {
            needs.push(need);
        }
    };
    for (name, service) in &project.services {
        let image = &service.container.image;
        if image.is_empty() {
            keep(context, &Row::new(Kind::Project, name), "No image to be pulled");
            continue;
        }
        let policy = &service.container.pull_policy;
        let need = Need {
            can_be_built: service.workload.build.is_some(),
            ..Need::new(project, name, image, &service.container.platform)
        };
        match decide(policy, image, locals, now)? {
            Decision::Keep(reason) => keep(context, &need.row(), reason),
            Decision::Download if ignores_buildable && need.can_be_built => {
                keep(context, &need.row(), "Image can be built");
            }
            Decision::Download => add(need),
        }
    }
    for (name, service) in &project.services {
        for image in hook_images(project, name, service) {
            let need = Need::new(project, name, image, "");
            let policy = match service.container.pull_policy.as_str() {
                // Nobody can build it.
                "build" => "missing",
                policy => policy,
            };
            match decide(policy, image, locals, now)? {
                Decision::Keep("") => {}
                Decision::Keep(reason) => keep(context, &need.row(), reason),
                Decision::Download => add(need),
            }
        }
    }
    Ok(needs)
}

fn hook_images<'s>(project: &Project, name: &str, service: &'s Service) -> Vec<&'s str> {
    images::other_images(service, &project.image_of(name, &service.container))
}

/// Somebody has asked for this, so it downloads more than `up` does: always if there is no policy,
/// and before an image is old enough.
fn decide(policy: &str, image: &str, locals: &Locals, now: Time) -> Result<Decision> {
    let keeps = match (policy, Policy::parse(policy)?) {
        ("", _) | (_, Policy::Always | Policy::Older(_)) => None,
        (_, Policy::Never | Policy::Build) => Some(""),
        (_, policy @ Policy::Missing) => {
            // This tag moves to other images.
            let is_due = images::is_latest(image) || policy.needs_download(locals.get(image), now);
            (!is_due).then_some("Image is already present locally")
        }
    };
    Ok(keeps.map_or(Decision::Download, Decision::Keep))
}

fn keep(context: &Context, row: &Row, reason: &str) {
    context.show_details(row, Status::Done, "Skipped", reason);
}
