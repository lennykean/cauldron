//! Images that a project has built itself, and then built again. The new one takes the name, and the old
//! one stays without any. Docker leaves them to whoever cleans up. Here they fill the room of the page.

use crate::words;
use crate::work::Work;
use futures::future::join_all;
use serde_json::json;
use std::collections::BTreeSet;
use wci_api::environments::LABEL;
use wci_compose::docker::Result;
use wci_compose::run::labels::PROJECT;

/// The IDs of those that the project has now. An image of somebody else can have the labels too, if it is
/// built on one of the project, so only these can go later.
pub async fn images(work: &Work) -> Result<BTreeSet<String>> {
    let docker = &work.context.docker;
    let mut all = BTreeSet::new();
    for label in [LABEL, PROJECT] {
        let containers = docker.containers(&[(label, work.name.clone())], true).await?;
        all.extend(containers.into_iter().map(|container| container.image_id));
    }
    // If its container could not start, no container has it.
    let own = docker.image(&words::image(&work.name)).await;
    all.extend(own.map(|image| image.details.id));
    Ok(all)
}

/// Removes those that have lost their name since then. One that a container still uses stays.
pub async fn remove(work: &Work, before: &BTreeSet<String>) {
    let docker = &work.context.docker;
    let unnamed = docker.images(json!({ "dangling": ["true"] })).await.unwrap_or_default();
    let is_built_here = |labels: &wci_api::Labels| {
        [LABEL, PROJECT].iter().any(|label| labels.get(*label) == Some(&work.name))
    };
    let old = unnamed.iter().filter(|image| {
        before.contains(&image.id) && image.labels.as_ref().is_some_and(is_built_here)
    });
    join_all(old.map(|image| docker.remove_image(&image.id, false))).await;
}
