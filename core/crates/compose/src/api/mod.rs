//! Answers the requests below `/cauldron/v1/projects`, which `docs/docker-api.md` describes.

pub mod answer;
mod check;
mod commands;
mod digests;
mod extension;
mod flags;
pub mod list;
mod logs;
mod open;
pub mod operations;
mod places;
mod queries;
pub mod route;

pub use answer::Reader;
pub use queries::Origin;

use crate::accounts::Accounts;
use crate::docker::{Client, Docker, Result};
use crate::files::Files;
use crate::problem::Problem;
use crate::project::Project;
use answer::Failure;
use futures::future::{FutureExt, LocalBoxFuture, ready};
use operations::Operations;
use route::Route;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::projects::Reference;
use wci_core::{Request, RequestBody, Response};

/// Runs projects for everybody who asks.
#[derive(Default)]
pub struct Projects {
    operations: Rc<Operations>,
}

/// Where a request finds everything.
#[derive(Clone)]
pub struct World {
    pub docker: Client,
    pub places: Rc<dyn Places>,
}

impl World {
    pub fn new(docker: Rc<dyn Docker>, places: Rc<dyn Places>) -> World {
        World { docker: Client::new(docker), places }
    }

    /// Takes over the logins for registries that a client has sent along.
    pub fn for_request(mut self, headers: &BTreeMap<String, String>) -> answer::Result<World> {
        if let Some(header) = headers.get("x-registry-config") {
            let accounts = Accounts::read(header).map_err(Failure::invalid)?;
            self.docker = self.docker.with_accounts(accounts);
        }
        Ok(self)
    }

    /// The world for what the files of a project ask for. In wci, they can use less than the person
    /// who starts them.
    fn for_files(mut self, project: &Reference) -> World {
        let files = match (&project.container, &project.volume) {
            (Some(container), _) => ("container", container.clone()),
            (None, Some(volume)) => ("volume", volume.clone()),
            (None, None) => return self,
        };
        self.docker = self.docker.for_files(&files);
        self
    }
}

/// What all requests about one project have.
#[derive(Default, Deserialize)]
#[serde(default)]
struct About {
    project: Reference,
}

/// Knows where projects can be.
pub trait Places {
    fn place(
        &self,
        docker: &Client,
        reference: &Reference,
    ) -> LocalBoxFuture<'static, Result<Rc<dyn Place>>>;

    /// What reads a project again whose containers have these files in their labels.
    fn describe(&self, origin: &Origin) -> Option<Reference>;
}

/// Where the files of a project are.
pub trait Place: Files {
    /// Changes the paths of a project that is about to run to those that the Docker knows. Returns
    /// what is wrong with them.
    fn settle<'a>(&'a self, _project: &'a mut Project) -> LocalBoxFuture<'a, Vec<Problem>> {
        ready(Vec::new()).boxed_local()
    }
}

impl Projects {
    pub async fn request(self: Rc<Self>, world: World, request: Request) -> Response {
        match world.for_request(&request.headers) {
            Ok(world) => self.route(world, request).await.unwrap_or_else(Response::from),
            Err(failure) => failure.into(),
        }
    }

    async fn route(&self, world: World, mut request: Request) -> answer::Result<Response> {
        let text = std::mem::take(&mut request.body).text().await?;
        // If something is wrong with it, whoever answers says so.
        let About { project } = serde_json::from_str(&text).unwrap_or_default();
        let world = world.for_files(&project);
        request.body = RequestBody::Text(text);
        let route = Route::new("projects", request);
        match (route.method.as_str(), &route.parts()[..]) {
            ("GET", []) => queries::projects(world, self.operations.clone(), route.goes_on()).await,
            (_, ["operations", ..]) => self.operations.request(world.docker, route).await,
            ("POST", ["check"]) => check::check(&world, route.read().await?).await,
            ("POST", ["config"]) => queries::config(&world, route.read().await?).await,
            ("POST", ["ps"]) => queries::ps(&world, route.read().await?).await,
            ("POST", ["images"]) => queries::images(&world, route.read().await?).await,
            ("POST", ["volumes"]) => queries::volumes(&world, route.read().await?).await,
            ("POST", ["top"]) => queries::top(&world, route.read().await?).await,
            ("POST", ["port"]) => queries::port(&world, route.read().await?).await,
            ("POST", ["exec"]) => queries::exec(&world, route.read().await?).await,
            ("POST", ["events"]) => logs::events(&world, route.read().await?).await,
            ("POST", ["logs"]) => logs::logs(world, route.read().await?).await,
            ("POST", [command]) => {
                let command = command.to_string();
                commands::start(&self.operations, world, &command, route.into_body()).await
            }
            _ => Err(route.unknown("projects")),
        }
    }
}
