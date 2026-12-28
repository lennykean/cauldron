//! Puts secrets and configs into a container that are not files, but texts or variables.

use super::mounts::target;
use super::report::Context;
use crate::docker::{Result, failure};
use crate::project::{FileMount, FileObject, Project, Service};
use futures::stream::{self, StreamExt};
use wci_core::RequestBody;
use wci_core::tar::{self, Entry};

/// Copies them into a container that is about to start.
pub async fn inject(
    context: &Context,
    project: &Project,
    name: &str,
    service: &Service,
    container: &str,
) -> Result<()> {
    for (kind, uses, objects) in [
        ("secret", &service.container.secrets, &project.secrets),
        ("config", &service.container.configs, &project.configs),
    ] {
        for mount in uses {
            let Some(object) = objects.get(&mount.source) else { continue };
            let content = content(project, kind, object)?;
            if content.is_empty() {
                continue;
            }
            if service.container.read_only {
                return Err(failure(format!(
                    "cannot create {kind} {:?} in read-only service {name}: `file` is the sole \
                     supported option",
                    object.name
                )));
            }
            let archive = archive(&target(kind, mount), content, mount, context.docker.now())?;
            let keeps_owner = !mount.uid.is_empty() || !mount.gid.is_empty();
            let archive = stream::iter([Ok(archive)]).boxed_local();
            let archive = RequestBody::Stream(archive);
            context.docker.write_archive(container, "/", archive, keeps_owner).await?;
        }
    }
    Ok(())
}

fn content<'p>(project: &'p Project, kind: &str, object: &'p FileObject) -> Result<&'p str> {
    let variable = &object.environment;
    if !object.content.is_empty() || variable.is_empty() {
        return Ok(&object.content);
    }
    project.environment.get(variable).map(String::as_str).ok_or_else(|| {
        failure(format!(
            "environment variable {variable:?} required by {kind} {:?} is not set",
            object.name
        ))
    })
}

fn archive(path: &str, content: &str, mount: &FileMount, now: wci_api::Time) -> Result<Vec<u8>> {
    let number = |text: &str| match text {
        "" => Ok(0),
        text => text.parse().map_err(|_| failure(format!("{text:?} is not the ID of a user"))),
    };
    let entry = Entry {
        path: path.into(),
        mode: mount.mode.map_or(0o444, |mode| mode.0),
        uid: number(&mount.uid)?,
        gid: number(&mount.gid)?,
        size: content.len() as u64,
        modified: now.seconds() as i64 * 1_000_000_000,
        ..Entry::default()
    };
    let mut bytes = tar::header(&entry);
    bytes.extend(content.as_bytes());
    bytes.extend(tar::fill_up(entry.size));
    bytes.extend(tar::END);
    Ok(bytes)
}
