//! Every environment is a project of the engine. So its programs only reach what belongs to it, and
//! not the containers of others: a stranger's repository runs in there, and it has Docker's socket.

use crate::words;
use futures::future::LocalBoxFuture;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::Labels;
use wci_api::environments::{Need, ProjectChanges};
use wci_compose::api::World;
use wci_compose::docker::{Result, failure};
use wci_core::{Engine, Host, NewName, Project, RemovalClaim};

/// Knows the projects of the engine. They have the names of the environments.
pub trait Owners {
    /// The names of projects that still have containers.
    fn names(&self) -> Vec<String>;

    /// The Docker for an environment. Whatever is made with it belongs to its project. Nothing if it
    /// was made before environments were projects, and nobody has opened it since then.
    fn world(&self, name: &str) -> Option<World>;

    /// The same for a new environment. It can take over a volume that belongs to nobody.
    fn make(&self, name: &str, volume: Option<&str>) -> Result<World>;

    /// The same for an environment that is there, with the IDs of its containers. If they do not
    /// belong to its project yet, they do now. `files` is the volume with its files, and the labels
    /// that say so. From then on, only `remove_files` removes that volume.
    fn take_in(
        &self,
        name: &str,
        files: Option<(&str, Labels)>,
        containers: &[String],
    ) -> Result<World>;

    /// Removes the volume with the files of an environment, if it is there. Nothing else can.
    fn remove_files<'a>(&'a self, volume: &'a str) -> LocalBoxFuture<'a, Result<()>>;

    /// Computes local changes for a non-Git folder copy project.
    fn inspect_folder_copy<'a>(
        &'a self,
        volume: &'a str,
        volume_path: &'a str,
        created: u64,
        mark: Option<&'a str>,
    ) -> LocalBoxFuture<'a, Result<ProjectChanges>>;

    /// Returns `(started_writes, active_writers)` for a volume, to detect writes during a Git look.
    fn files_write_state(&self, volume: &str) -> Option<(u64, usize)>;

    /// Claims a project's files volume so no file writes can arrive between inspection and removal.
    fn claim_files(&self, volume: &str) -> Result<Option<RemovalClaim>>;

    /// Finishes removing a claimed project files volume without a second inspection.
    fn finish_remove_files<'a>(
        &'a self,
        volume: &'a str,
        claim: RemovalClaim,
    ) -> LocalBoxFuture<'a, Result<()>>;

    /// Gives the project of an environment another name, and its volumes, too: the old name of each, the
    /// new one, and its labels. What people have allowed stays. No container may be left.
    fn rename<'a>(
        &'a self,
        name: &'a str,
        to: &'a str,
        volumes: Vec<NewName>,
    ) -> LocalBoxFuture<'a, Result<()>>;

    /// Whether a volume belongs to no project that is still there.
    fn is_nobodys(&self, volume: &str) -> bool;

    /// Gives an environment a volume that belongs to nobody, with everything that is in it.
    fn take(&self, name: &str, volume: &str) -> Result<()>;

    /// What Cauldron has made up for an environment goes with its data.
    fn keep(&self, name: &str, passwords: BTreeMap<String, String>) -> Result<()>;

    /// The passwords that Cauldron has made up for the data that an environment has now.
    fn passwords(&self, name: &str) -> BTreeMap<String, String>;

    /// Writes down where the files of an environment came from, in the volumes that stay without it.
    fn leave(&self, name: &str, from: &str) -> Result<()>;

    /// Nothing is left of an environment.
    fn remove(&self, name: &str) -> Result<()>;

    /// Finds out what the person has of what an environment needs, and what it may have of that.
    fn look_for<'a>(&'a self, name: &str, needs: &'a mut [Need]) -> LocalBoxFuture<'a, ()>;

    /// What became of that. Compose in the project has to know it, too.
    fn keep_needs(&self, name: &str, needs: &[Need]);

    /// Whether somebody sees a question right now.
    fn can_ask(&self) -> bool;

    /// Asks the person for what is missing. Returns when they have answered.
    fn ask_for<'a>(
        &'a self,
        name: &str,
        needs: &'a [Need],
        form: Option<&'a str>,
    ) -> LocalBoxFuture<'a, Result<()>>;
}

pub fn in_engine<H: Host>(engine: Engine<H>) -> Rc<dyn Owners> {
    Rc::new(InEngine(engine))
}

struct InEngine<H: Host>(Engine<H>);

impl<H: Host> InEngine<H> {
    fn world_of(&self, project: &Rc<Project>) -> World {
        World::of_engine(self.0.for_environment(project))
    }
}

impl<H: Host> Owners for InEngine<H> {
    fn names(&self) -> Vec<String> {
        let projects = self.0.projects().into_iter();
        let own = projects.filter(|project| self.0.has_containers(project));
        own.map(|project| project.name()).collect()
    }

    fn world(&self, name: &str) -> Option<World> {
        self.0.project_named(name).map(|project| self.world_of(&project))
    }

    fn make(&self, name: &str, volume: Option<&str>) -> Result<World> {
        // Somebody has removed the containers and the volume of an earlier one with Docker's
        // commands. The new one must not inherit its permissions.
        self.remove(name)?;
        let project = self.0.create_project(name)?;
        if let Some(volume) = volume
            && let Err(error) = self.0.give_volume(volume, &project)
        {
            self.0.remove_project(&project.id)?;
            return Err(match error.status {
                409 => failure(words::volume_of_others(volume)),
                _ => error,
            });
        }
        Ok(self.world_of(&project))
    }

    fn take_in(
        &self,
        name: &str,
        files: Option<(&str, Labels)>,
        containers: &[String],
    ) -> Result<World> {
        let project = match self.0.project_named(name) {
            Some(project) => project,
            None => self.0.create_project(name)?,
        };
        for container in containers {
            self.0.give_container(container, &project)?;
        }
        if let Some((volume, labels)) = files {
            self.0.keep_files_of_project(volume, &project, labels)?;
        }
        Ok(self.world_of(&project))
    }

    fn remove_files<'a>(&'a self, volume: &'a str) -> LocalBoxFuture<'a, Result<()>> {
        Box::pin(self.0.remove_files_of_project(volume))
    }

    fn inspect_folder_copy<'a>(
        &'a self,
        volume: &'a str,
        volume_path: &'a str,
        created: u64,
        mark: Option<&'a str>,
    ) -> LocalBoxFuture<'a, Result<ProjectChanges>> {
        Box::pin(self.0.inspect_folder_copy(volume, volume_path, created, mark))
    }

    fn files_write_state(&self, volume: &str) -> Option<(u64, usize)> {
        self.0.files_write_state(volume)
    }

    fn claim_files(&self, volume: &str) -> Result<Option<RemovalClaim>> {
        self.0.claim_files_of_project(volume)
    }

    fn finish_remove_files<'a>(
        &'a self,
        volume: &'a str,
        claim: RemovalClaim,
    ) -> LocalBoxFuture<'a, Result<()>> {
        Box::pin(self.0.finish_remove_files_of_project(volume, claim))
    }

    fn rename<'a>(
        &'a self,
        name: &'a str,
        to: &'a str,
        volumes: Vec<NewName>,
    ) -> LocalBoxFuture<'a, Result<()>> {
        Box::pin(async move {
            // An earlier one with this name must not leave anything behind.
            self.remove(to)?;
            let project = match self.0.project_named(name) {
                Some(project) => project,
                None => self.0.create_project(name)?,
            };
            self.0.rename_project(&project, to, volumes).await
        })
    }

    fn is_nobodys(&self, volume: &str) -> bool {
        self.0.is_nobodys(volume)
    }

    fn take(&self, name: &str, volume: &str) -> Result<()> {
        let project = self.0.project_named(name);
        let project = project.ok_or_else(|| failure(words::unknown(name)))?;
        self.0.give_volume(volume, &project)
    }

    fn keep(&self, name: &str, passwords: BTreeMap<String, String>) -> Result<()> {
        let project = self.0.project_named(name);
        project.map_or(Ok(()), |project| self.0.keep_passwords(&project, passwords))
    }

    fn passwords(&self, name: &str) -> BTreeMap<String, String> {
        let project = self.0.project_named(name);
        project.map(|project| self.0.passwords_of(&project)).unwrap_or_default()
    }

    fn leave(&self, name: &str, from: &str) -> Result<()> {
        let project = self.0.project_named(name);
        project.map_or(Ok(()), |project| self.0.leave_volumes(&project, from))
    }

    fn remove(&self, name: &str) -> Result<()> {
        let project = self.0.project_named(name);
        project.map_or(Ok(()), |project| self.0.remove_project(&project.id))
    }

    fn look_for<'a>(&'a self, name: &str, needs: &'a mut [Need]) -> LocalBoxFuture<'a, ()> {
        let project = self.0.project_named(name);
        Box::pin(async move {
            // Without a project, nobody can have allowed anything.
            let project = project.as_ref().map_or("", |project| &project.id);
            self.0.look_for(project, needs).await;
        })
    }

    fn keep_needs(&self, name: &str, needs: &[Need]) {
        if let Some(project) = self.0.project_named(name) {
            project.set_needs(needs);
        }
    }

    fn can_ask(&self) -> bool {
        self.0.can_ask()
    }

    fn ask_for<'a>(
        &'a self,
        name: &str,
        needs: &'a [Need],
        form: Option<&'a str>,
    ) -> LocalBoxFuture<'a, Result<()>> {
        let project = self.0.project_named(name);
        Box::pin(async move {
            let project = project.ok_or_else(|| failure(words::unknown("project")))?;
            self.0.ask_for_needs(&project, needs, form).await
        })
    }
}
