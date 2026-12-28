//! The logins of programs that sign in themselves, such as Claude Code. Somebody signs in once, in
//! any project, and the others can use it after one question.
//!
//! The file with the login is one of Cauldron's own, from the start: the container only has its name.
//! So the login survives the container, and gets into no image.

use crate::api::{ApiError, Result};
use crate::container::Container;
use crate::host::Place;
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use wci_api::logins::{GivenFile, HOME, ProgramLogin, Want};
use wci_logins::ask::Reason;
use wci_logins::programs::{self, PROGRAMS, Program};

/// Only the person can read it.
const FILE: u32 = 0o600;
const FOLDER: u32 = 0o700;
/// See `cli/tools/files/starters`.
const STARTERS: &str = "/opt/cauldron/starters/";

fn want(program: &Program) -> Want {
    let path = format!("{HOME}/{}", program.file);
    Want::File { path, write: true, program: Some(program.name.into()) }
}

fn name_of(program: &Program) -> String {
    format!("~/{}", program.file)
}

impl<H: Host> Engine<H> {
    /// The files that a container has besides those that its project has asked for.
    pub(super) fn files_of_programs(&self, container: &Container<H>) -> Vec<GivenFile> {
        let Some(project) = &container.definition().project else { return Vec::new() };
        if !self.is_workplace(container) {
            return Vec::new();
        }
        let is_allowed = |program: &&Program| self.allowed(project, &want(program)).is_some();
        let file = |program: &Program| GivenFile {
            name: name_of(program),
            write: true,
            ..Default::default()
        };
        PROGRAMS.iter().filter(is_allowed).map(file).collect()
    }

    /// Somebody is about to start a program in a container. Returns when it can find its login, or
    /// when it is clear that the person has to sign in.
    pub(super) async fn prepare_program(&self, container: &str, id: &str) -> Result<ProgramLogin> {
        let program = programs::find(id)
            .ok_or_else(|| ApiError::not_found(format!("Cauldron knows no login of {id}")))?;
        let asker = self.asker();
        let container = match (&asker.container, &asker.project) {
            (Some(own), _) => self.container(own)?,
            (None, None) => self.container(container)?,
            (None, Some(_)) => return Err(ApiError::forbidden("This is not its container")),
        };
        let project = container.definition().project.clone();
        let Some(project) = project.filter(|_| self.is_workplace(&container)) else {
            return Ok(ProgramLogin::Own);
        };
        let want = want(program);
        let home = self.home_of(&container).await?;
        let target = format!("{home}/{}", program.file);
        let (inside, own) = (Place::Container(container.id.clone()), self.own_files().await?);
        let name = format!("{HOME}/{}", program.file);
        if self.allowed(&project, &want).is_none() {
            match (self.has_file(&inside, &target).await?, self.has_file(&own, &name).await?) {
                (true, true) => return Ok(ProgramLogin::Own),
                (is_inside, false) => {
                    // Whoever signs in here has done it for good.
                    self.make_folder_for(&own, &name).await?;
                    if is_inside {
                        let login = self.read_file(&inside, &target).await?;
                        self.write_file(&own, &name, login.body, FILE).await?;
                        self.remove_files(&inside, &target).await?;
                    }
                    let id = self.keep_file(&name)?;
                    self.allow(&id, &super::project(&self.project_of(&project)), &want);
                }
                (false, true) => {
                    self.keep_file(&name)?;
                    let mut who = self.who_asks().await;
                    who.asker.project = Some(super::project(&self.project_of(&project)));
                    who.asker.container = container.name();
                    who.asker.command = program.name.into();
                    // Somebody has typed `claude`, and this is what it leads to.
                    who.asker.started_by.take_if(|line| line.contains(STARTERS));
                    match self.ask_for(&who, &want, false).await {
                        Ok(_) => {}
                        // Then somebody signs in for this project alone.
                        Err(refused) if matches!(refused.reason, Reason::No | Reason::Quiet) => {
                            return Ok(ProgramLogin::Own);
                        }
                        Err(refused) => return Err(refused.into()),
                    }
                }
            }
        }
        self.give_files_to(&container).await?;
        if let Some((file, text)) = program.welcome {
            let file = format!("{home}/{file}");
            if self.has_file(&own, &name).await? && !self.has_file(&inside, &file).await? {
                let text = stream::iter([Ok(text.into())]).boxed_local();
                self.write_file(&inside, &file, text, FILE).await?;
            }
        }
        Ok(ProgramLogin::Shared)
    }

    async fn has_file(&self, place: &Place, path: &str) -> Result<bool> {
        match self.find_file(place, path).await {
            Ok((_, info)) => Ok(!info.is_folder()),
            Err(error) if error.status == 404 => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// The machine would make the folder as root, and then the program could not use it.
    pub(super) async fn make_folder_for(&self, place: &Place, path: &str) -> Result<()> {
        let folder = path.rsplit_once('/').map_or("/", |(folder, _)| folder);
        self.create_folder(place, folder, FOLDER).await
    }
}
