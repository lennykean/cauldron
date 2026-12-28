//! Finds the project that a request means.

use super::answer::{Failure, Result};
use super::{Place, World};
use crate::files::{Files, is_in, join};
use crate::load::{self, Loaded, load};
use crate::path::Path;
use crate::project::{Project, locate};
use crate::{Problem, Severity};
use std::rc::Rc;
use wci_api::environments::{Need, NeedKind, NeedState};
use wci_api::projects::Reference;

/// A project that a command is about.
pub struct Opened {
    pub name: String,
    /// Not there if only its name is known. The labels of its containers say the rest.
    pub project: Option<Project>,
    pub warnings: Vec<String>,
    pub files: Option<Rc<dyn Files>>,
}

impl Opened {
    fn named(name: String, warnings: Vec<String>) -> Opened {
        Opened { name, project: None, warnings, files: None }
    }
}

/// How much a command needs of the files.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Needs {
    /// Everything. The command creates something.
    All,
    /// The same, and the service can also be a job.
    AllWithJobs,
    /// Everything but the files with variables for the containers.
    Images,
    /// They help, but the labels of the containers are enough.
    Little,
}

/// Reads the files of a project. `adapt` changes how.
pub async fn read(
    world: &World,
    reference: &Reference,
    services: &[String],
    adapt: impl FnOnce(&mut load::Request),
) -> Result<Loaded> {
    Ok(read_at(world, reference, services, adapt).await?.0)
}

/// Reads the files of a project that is about to run, or that could.
pub async fn read_to_run(
    world: &World,
    reference: &Reference,
    services: &[String],
    adapt: impl FnOnce(&mut load::Request),
) -> Result<Loaded> {
    // Something that people still have to bring along is no mistake in the files.
    Ok(read_and_settle(world, reference, services, &[], adapt).await?.0)
}

async fn read_and_settle(
    world: &World,
    reference: &Reference,
    services: &[String],
    needs: &[Need],
    adapt: impl FnOnce(&mut load::Request),
) -> Result<(Loaded, Rc<dyn Files>)> {
    let (mut loaded, place) = read_at(world, reference, services, adapt).await?;
    if let Some(project) = &mut loaded.project {
        for service in project.services.values_mut() {
            service.container.volumes.retain(|mount| {
                let is_it = |file: &String| is_in(&mount.source, file);
                mount.kind != "bind" || !reference.without.iter().any(is_it)
            });
        }
        let home = reference.environment.get("HOME").filter(|home| !home.is_empty());
        let mut problems = leave_out(project, needs, home);
        problems.extend(place.settle(project).await);
        if let Some(model) = &loaded.model {
            locate(&mut problems, &model.root);
        }
        if problems.iter().any(|problem| problem.severity == Severity::Error) {
            loaded.project = None;
        }
        loaded.problems.extend(problems);
    }
    Ok((loaded, place))
}

/// Takes out the files of the person that the project does without. Whoever types `docker compose up` in
/// it means the same as whoever presses the button on its page. `home` is where they are for them.
fn leave_out(project: &mut Project, needs: &[Need], home: Option<&String>) -> Vec<Problem> {
    let is_open = |need: &&Need| need.kind == NeedKind::File && need.state != NeedState::Allowed;
    let open: Vec<&Need> = needs.iter().filter(is_open).collect();
    let mut problems = Vec::new();
    for (name, service) in &mut project.services {
        let volumes = std::mem::take(&mut service.container.volumes);
        for (index, volume) in volumes.into_iter().enumerate() {
            let is_it = |need: &&&Need| {
                let here = home.map(|home| need.name.replacen('~', home, 1));
                is_in(&volume.source, &need.name)
                    || here.is_some_and(|here| is_in(&volume.source, &here))
            };
            let Some(need) = open.iter().find(is_it).filter(|_| volume.kind == "bind") else {
                service.container.volumes.push(volume);
                continue;
            };
            let field = Path::of("services").key(name).key("volumes").item(index);
            let need_name = &need.name;
            let problem = if need.is_lacking() {
                Problem::error(format!(
                    "{field}: the project does not have {need_name} yet. Start {name} with its button in \
                     Cauldron, which then asks for it"
                ))
            } else {
                Problem::warning(format!(
                    "{field}: {need_name} is not mounted, because the project does without it"
                ))
            };
            problems.push(problem.field(&field));
        }
    }
    problems
}

async fn read_at(
    world: &World,
    reference: &Reference,
    services: &[String],
    adapt: impl FnOnce(&mut load::Request),
) -> Result<(Loaded, Rc<dyn Place>)> {
    let place = world.places.place(&world.docker, reference).await?;
    let mut request = load::Request::new(&reference.folder);
    let env_files = reference.environment.get("COMPOSE_ENV_FILES").map_or("", String::as_str);
    let env_files = env_files.split(',').filter(|file| !file.is_empty()).map(String::from);
    request.files = reference.files.clone();
    request.directory = reference.directory.clone().filter(|folder| !folder.is_empty());
    request.name = reference.name.clone().filter(|name| !name.is_empty());
    request.profiles = reference.profiles.clone();
    request.env_files = match reference.env_files.is_empty() {
        true => env_files.collect(),
        false => reference.env_files.clone(),
    };
    request.environment = reference.environment.clone();
    let contents = reference.contents.iter().map(|(path, text)| {
        // The standard input is not a file.
        let path = if path == "-" { path.clone() } else { join(&reference.folder, path) };
        (path, text.clone())
    });
    request.contents = contents.collect();
    request.services = services.to_vec();
    request.all_resources = reference.all_resources;
    request.compatible = reference.compatibility;
    adapt(&mut request);
    let files: Rc<dyn Files> = place.clone();
    Ok((load(&request, &*files).await, place))
}

/// Whether there is a place to look for files.
fn has_place(reference: &Reference) -> bool {
    reference.container.is_some() || reference.volume.is_some() || !reference.folder.is_empty()
}

pub fn warnings(loaded: &Loaded) -> Vec<String> {
    let problems = loaded.problems.iter();
    problems
        .filter(|problem| problem.severity == Severity::Warning)
        .map(|problem| problem.text().into())
        .collect()
}

fn errors(loaded: &Loaded) -> impl Iterator<Item = &Problem> {
    loaded.problems.iter().filter(|problem| problem.severity == Severity::Error)
}

/// Nobody but `run` can start a job.
fn only_for_run(job: &str) -> Failure {
    Failure::invalid(format!("job {job:?} can only be triggered with \"docker compose run\""))
}

/// The project with these services, and what they depend on.
pub async fn open(
    world: &World,
    reference: &Reference,
    services: &[String],
    needs: Needs,
) -> Result<Opened> {
    let named = reference.name.clone().filter(|name| !name.is_empty());
    let needs_little = needs == Needs::Little;
    let variable = |name: &str| reference.environment.get(name).filter(|value| !value.is_empty());
    let names_files = !reference.files.is_empty() || variable("COMPOSE_FILE").is_some();
    if needs_little && (!has_place(reference) || named.is_some() && !names_files) {
        let name = named.ok_or_else(|| {
            Failure::invalid("The request says neither where the project is nor its name")
        })?;
        return Ok(Opened::named(name, Vec::new()));
    }
    let adapt = |request: &mut load::Request| {
        request.warns_about_swarm = !needs_little;
        request.resolve_environment = matches!(needs, Needs::All | Needs::AllWithJobs);
        request.with_jobs = needs == Needs::AllWithJobs;
    };
    let (loaded, files) = match needs_little {
        true => (read(world, reference, services, adapt).await?, None),
        false => {
            let people = world.docker.needs();
            let (loaded, files) =
                read_and_settle(world, reference, services, &people, adapt).await?;
            (loaded, Some(files))
        }
    };
    let warnings = warnings(&loaded);
    if let Some(project) = loaded.project {
        return Ok(Opened { name: project.name.clone(), project: Some(project), warnings, files });
    }

    let failure = Failure::of_files(&loaded.problems, &loaded.sources);
    let only_selection =
        errors(&loaded).all(|problem| problem.message.starts_with("no such service: "));
    if only_selection
        && needs != Needs::AllWithJobs
        && let Some(job) = services.iter().find(|name| is_job(&loaded, name))
    {
        return Err(only_for_run(job));
    }
    let origin = &loaded.origin;
    let is_final = !needs_little
        || origin.names_files && !only_selection
        || named.is_some() && !reference.files.is_empty();
    match &origin.name {
        // Containers of a service can still be there when it is gone from the files.
        Some(name) if !is_final => {
            let mut warnings = Vec::new();
            if origin.has_files && !only_selection {
                warnings.push(format!(
                    "compose file found but could not be loaded ({}) \u{2014} falling back to \
                     label-based mode for project {name:?}",
                    failure.refusal.message
                ));
            }
            Ok(Opened::named(name.clone(), warnings))
        }
        _ => Err(failure),
    }
}

/// Finds out the name of a project, for commands that need nothing else.
pub async fn open_name(world: &World, reference: &Reference) -> Result<Opened> {
    let is_named = |name: &&String| !name.is_empty();
    if let Some(name) = reference.name.as_ref().filter(is_named) {
        return Ok(Opened::named(name.clone(), Vec::new()));
    }
    if let Some(name) = reference.environment.get("COMPOSE_PROJECT_NAME").filter(is_named) {
        let place = world.places.place(&world.docker, reference).await?;
        // Otherwise nobody has chosen it, see `load::find`.
        if place.environment().as_ref() != Some(name) {
            return Ok(Opened::named(name.clone(), Vec::new()));
        }
    }
    let opened = open(world, reference, &[], Needs::Little).await?;
    Ok(Opened { project: None, ..opened })
}

fn is_job(loaded: &Loaded, name: &str) -> bool {
    let jobs = loaded.model.as_ref().and_then(|model| model.root.get("jobs"));
    jobs.is_some_and(|jobs| jobs.get(name).is_some())
}
