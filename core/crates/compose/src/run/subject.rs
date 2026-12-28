//! The project that a command is about. Many commands work without its files, because the labels of
//! the containers say enough.

use super::labels::{self, Labelled};
use super::rebuild;
use super::report::Context;
use super::state::Found;
use crate::docker::{Result, failure};
use crate::project::Project;
use std::borrow::Cow;
use std::rc::Rc;
use wci_core::ApiError;

#[derive(Clone, Copy)]
pub struct Subject<'a> {
    pub context: &'a Context,
    pub name: &'a str,
    /// Only if there are files.
    pub project: Option<&'a Project>,
    /// The services that somebody has named. All if there are none.
    pub services: &'a [String],
}

/// Which containers to look for. `run` makes the ones for a single command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Which {
    WithOneOffs,
    WithoutOneOffs,
}

impl<'a> Subject<'a> {
    pub fn new(context: &'a Context, project: &'a Project, services: &'a [String]) -> Subject<'a> {
        Subject { context, name: &project.name, project: Some(project), services }
    }

    /// The containers of these services, or of all. Without `all`, only those that run.
    pub async fn containers(
        &self,
        which: Which,
        all: bool,
        services: &[String],
    ) -> Result<Vec<Found>> {
        let mut filters = labels::containers_of(self.name);
        if let [service] = services {
            filters.push((labels::SERVICE, service.clone()));
        }
        if which == Which::WithoutOneOffs {
            filters.push((labels::ONE_OFF, "False".into()));
        }
        let found = self.context.docker.containers(&filters, all).await?;
        let is_wanted =
            |service: &str| services.is_empty() || services.iter().any(|name| name == service);
        Ok(found.into_iter().filter(|it| is_wanted(it.service())).map(Rc::new).collect())
    }

    /// The project from its files, or else what its containers say about it.
    pub async fn project_with(&self, containers: &[Found]) -> Result<Cow<'a, Project>> {
        if let Some(project) = self.project {
            return Ok(Cow::Borrowed(project));
        }
        let docker = &self.context.docker;
        Ok(Cow::Owned(rebuild::with_resources(docker, self.name, containers).await?))
    }

    /// The same, but only with the services that have been named and what they depend on. They have
    /// to be there.
    pub fn project_with_services(&self, containers: &[Found]) -> Result<Cow<'a, Project>> {
        if let Some(project) = self.project {
            return Ok(Cow::Borrowed(project));
        }
        if containers.is_empty() {
            return Err(ApiError::not_found(format!(
                "no container found for project {:?}: not found",
                self.name
            )));
        }
        let mut project = rebuild::project_of(self.name, containers);
        let missing = self.services.iter().find(|name| !project.services.contains_key(*name));
        if let Some(name) = missing {
            return Err(ApiError::not_found(format!("no such service: {name:?}: not found")));
        }
        project.select(self.services, crate::project::Follow::Dependencies)?;
        Ok(Cow::Owned(project))
    }

    /// One container of a service: the one with this number, or else the first one.
    pub async fn container(
        &self,
        service: &str,
        which: Which,
        all: bool,
        number: Option<u32>,
    ) -> Result<Found> {
        let number = number.filter(|number| *number > 0);
        let mut containers = self.containers(which, all, &[service.into()]).await?;
        containers.retain(|container| number.is_none_or(|number| container.number() == number));
        containers.sort_by_key(|container| (container.is_one_off(), container.number()));
        containers.into_iter().next().ok_or_else(|| {
            let number = number.map_or(String::new(), |number| format!(" container #{number}"));
            failure(format!("service {service:?} is not running{number}"))
        })
    }
}

/// Keeps the containers whose service is part of the project.
pub fn of_project(containers: Vec<Found>, project: Option<&Project>) -> Vec<Found> {
    let Some(project) = project else { return containers };
    let is_known = |container: &Found| project.services.contains_key(container.service());
    containers.into_iter().filter(is_known).collect()
}
