//! Replaces the names of images with names that always stand for the same image.

use crate::docker::{Client, Result, failure};
use crate::load::Loaded;
use crate::project::{Container, Project, Service};
use crate::value::{Map, Node, Value};
use futures::future::try_join_all;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::image_name::ImageName;

/// Asks the registries which images the names of a project stand for right now.
pub async fn pin(docker: &Client, loaded: &mut Loaded) -> Result<()> {
    let mut names = match (&mut loaded.project, &mut loaded.model) {
        (Some(project), _) => in_project(project),
        (None, Some(model)) => in_model(&mut model.root),
        (None, None) => Vec::new(),
    };
    names.retain(|name| !name.is_empty());
    let different: BTreeSet<String> = names.iter().map(|name| (**name).clone()).collect();
    let answers = try_join_all(different.iter().map(|name| pinned(docker, name))).await?;
    let pinned: BTreeMap<String, String> = different.into_iter().zip(answers).collect();
    for name in names {
        *name = pinned[name].clone();
    }
    Ok(())
}

async fn pinned(docker: &Client, image: &str) -> Result<String> {
    let name = ImageName::parse(image).map_err(failure)?.or_latest();
    if let Some(digest) = &name.digest {
        return Ok(format!("{}@{digest}", name.repository));
    }
    let tag = name.tag.unwrap_or_default();
    let name = format!("{}:{tag}", name.repository);
    let digest = docker.digest(&name).await.map_err(|mut error| {
        error.message = format!("failed to resolve digest for {name}: {}", error.message);
        error
    })?;
    Ok(format!("{name}@{digest}"))
}

fn in_project(project: &mut Project) -> Vec<&mut String> {
    let mut names = Vec::new();
    for service in project.services.values_mut() {
        let Service { container, pre_start, .. } = service;
        names.extend(in_container(container));
        names.extend(pre_start.iter_mut().flat_map(|hook| in_container(&mut hook.container)));
    }
    names.extend(project.jobs.values_mut().flat_map(|job| in_container(&mut job.container)));
    names
}

fn in_container(container: &mut Container) -> impl Iterator<Item = &mut String> {
    let volumes = container.volumes.iter_mut().filter(|volume| volume.kind == "image");
    std::iter::once(&mut container.image).chain(volumes.map(|volume| &mut volume.source))
}

/// The same in a project whose variables have not been replaced.
fn in_model(root: &mut Node) -> Vec<&mut String> {
    fn text(node: &mut Node) -> Option<&mut String> {
        match &mut node.value {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }
    fn of_container(container: &mut Node) -> Vec<&mut String> {
        let mut names = Vec::new();
        for (key, node) in container.map_mut().into_iter().flat_map(Map::iter_mut) {
            match key {
                "image" => names.extend(text(node)),
                "volumes" => {
                    let volumes = node.list_mut().into_iter().flatten();
                    let images = volumes.filter(|it| it.text_of("type") == Some("image"));
                    names.extend(images.filter_map(|it| text(it.get_mut("source")?)));
                }
                "pre_start" => {
                    names.extend(node.list_mut().into_iter().flatten().flat_map(of_container));
                }
                _ => {}
            }
        }
        names
    }
    let kinds = root.map_mut().into_iter().flat_map(Map::iter_mut);
    let containers = kinds.filter(|(key, _)| ["services", "jobs"].contains(key));
    let containers = containers.flat_map(|(_, node)| node.map_mut().into_iter());
    containers.flat_map(Map::iter_mut).flat_map(|(_, container)| of_container(container)).collect()
}
