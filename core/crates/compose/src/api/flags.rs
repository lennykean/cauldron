//! Flags that name files where the command runs.

use super::Place;
use super::answer::{Failure, Result};
use crate::docker::failure;
use crate::env_file::{self, Variables};
use crate::files::join;
use crate::load;
use crate::problem::Severity;
use crate::project::{Project, Service, ServiceVolume};
use crate::room::room;
use wci_api::projects::Reference;
use wci_core::ApiError;

/// `--volume`, with the paths that the Docker knows.
pub async fn volumes(
    place: &dyn Place,
    reference: &Reference,
    texts: &[String],
) -> Result<Vec<ServiceVolume>> {
    const SERVICE: &str = "service";
    let mut service = Service::default();
    for text in texts {
        let mut volume = load::volume(text).map_err(failure)?;
        if volume.kind == "bind" && !volume.source.starts_with('~') {
            volume.source = join(&reference.folder, &volume.source);
        }
        service.container.volumes.push(volume);
    }
    let services = [(SERVICE.to_string(), service)].into();
    let mut project = Project { services, ..Project::default() };
    let problems = place.settle(&mut project).await;
    if let Some(problem) = problems.iter().find(|problem| problem.severity == Severity::Error) {
        // Only the reason fits, because there is no file.
        let message = &problem.message;
        let reason = message.split_once("]: ").map_or(message.as_str(), |(_, reason)| reason);
        return Err(Failure::invalid(format!("--volume: {reason}")));
    }
    Ok(project.services.remove(SERVICE).expect("nobody removes it").container.volumes)
}

/// `--env-from-file`. The files can use the variables in `given`, and those that are given in both
/// places come from there.
pub async fn variables(
    place: &dyn Place,
    reference: &Reference,
    files: &[String],
    given: &Variables,
) -> Result<Variables> {
    let room = room();
    let mut all = Variables::new();
    for file in files {
        let path = join(&reference.folder, file);
        let text = place.read(&path).await.map_err(|error| {
            let reason = match error.kind() {
                std::io::ErrorKind::NotFound => "no such file or directory".into(),
                _ => error.to_string(),
            };
            Failure::invalid(format!("open {path}: {reason}"))
        })?;
        let text = String::from_utf8(text)
            .map_err(|_| Failure::invalid(format!("{path} is not UTF-8 text")))?;
        let mut found = Variables::new();
        let before = all.clone();
        let lookup = |name: &str| room.value(given.get(name).or_else(|| before.get(name)));
        let result = env_file::read(&text, 0, &room, &lookup, &mut found, &mut Vec::new());
        let message = |problems| ApiError::from(problems).message;
        result.map_err(|problems| failure(format!("{path}: {}", message(problems))))?;
        load::add_missing(&mut all, found);
    }
    Ok(all)
}
