//! Who asks for something.
//!
//! With Docker, whoever has the socket controls every container on the PC. Here, dev environments
//! have it, because building and running containers belongs to the work, and strangers write what
//! runs in them. So the engine knows who asks. The asker is a part of the engine's handle and not of
//! a request, since requests lead to others: Compose and builds make requests of their own.
//!
//! `limits.rs` says what each of them can reach.

use crate::host::ProgramId;
use crate::project::Project;
use crate::{Engine, Host};
use std::rc::Rc;

/// Who asks for something.
#[derive(Clone, Default)]
pub struct Asker {
    /// The container whose socket the request came through. `None` for people: the page, and
    /// commands that run outside of containers.
    pub container: Option<String>,
    /// The program in this container.
    pub program: Option<ProgramId>,
    /// Whose things it is about: new ones belong to this project. This is what decides what somebody
    /// may have. It can be there without a container, when a person starts something that is written
    /// in the files of a project.
    pub project: Option<Rc<Project>>,
    /// Cauldron makes the container to work in. Its own labels say so, and this is the only way for
    /// them into a project: files and programs could claim to be something else with them.
    pub makes_environment: bool,
    /// What the program has asked for, in the words of the `docker` command. Later requests that come
    /// from this one keep it.
    pub(crate) request: Option<Rc<str>>,
    /// Somebody sees this and can press a button there: it is the page of Cauldron itself. All others
    /// can ask for a login, and only this one can say that a project may have it.
    pub can_answer: bool,
    /// It is the machine itself, for a program in the container, see
    /// [`crate::host::To::SignIn`]. Nobody else gets the secret of a login.
    pub(crate) signs_in: bool,
    /// The request has passed [`Engine::check_socket`], and this is about what comes out of it.
    pub(crate) is_settled: bool,
    /// The program that somebody has just allowed something. It can go on with what it makes.
    pub(crate) maker: Option<wci_logins::ask::Program>,
}

impl<H: Host> Engine<H> {
    pub fn asker(&self) -> &Asker {
        &self.asker
    }

    /// The engine for everything that the files and programs of a project ask for.
    pub fn for_project(&self, project: &Rc<Project>) -> Self {
        self.asked_by(Asker { project: Some(project.clone()), ..self.asker.as_ref().clone() })
    }

    /// The engine for the page itself, and not for what runs in it, such as extensions of the editor.
    pub fn for_page(&self) -> Self {
        self.asked_by(Asker { can_answer: true, ..Asker::default() })
    }

    /// The same for Cauldron itself, while it takes care of the container to work in. It does not
    /// matter through which socket somebody has asked for that: only people can.
    pub fn for_environment(&self, project: &Rc<Project>) -> Self {
        let asker = self.asker.as_ref().clone();
        let asker = Asker { makes_environment: true, container: None, program: None, ..asker };
        self.asked_by(asker).for_project(project)
    }

    /// The engine for what the files in a container or a volume ask for. Strangers write them, so they
    /// have the rights of the project that they belong to, whoever presses the button.
    pub fn for_files(&self, container: Option<&str>, volume: Option<&str>) -> Self {
        let of_container = |name| Some(self.container(name).ok()?.definition().project.clone());
        let of_volume = |name| Some(self.visible_volume(name).ok()?.definition.project.clone());
        let owner = container.and_then(of_container).or_else(|| volume.and_then(of_volume));
        let Some(owner) = owner.flatten() else { return self.clone() };
        let asker = Asker { makes_environment: false, ..self.asker.as_ref().clone() };
        self.asked_by(asker).for_project(&self.project_of(&owner))
    }

    /// The engine for whatever runs in a container. `None` if there is no such container any more.
    pub fn for_container(&self, id: &str) -> Option<Self> {
        let container = self.containers.borrow().get(id).cloned()?;
        let project = container.definition().project.as_deref().map(|id| self.project_of(id));
        Some(self.asked_by(Asker { container: Some(id.into()), project, ..Asker::default() }))
    }

    fn for_build(&self, container: &str) -> Option<Self> {
        let project = self.building.borrow().get(container)?.clone();
        let container = Some(container.into());
        Some(self.asked_by(Asker { container, project, ..Asker::default() }))
    }

    /// The same for a program that has connected in there.
    pub(crate) fn for_program(
        &self,
        container: &str,
        program: ProgramId,
        signs_in: bool,
    ) -> Option<Self> {
        let engine = self.for_container(container);
        // Only the machine asks for something in a build. Its programs have no socket.
        let engine = engine.or_else(|| self.for_build(container).filter(|_| signs_in))?;
        let asker = Asker { program: Some(program), signs_in, ..engine.asker.as_ref().clone() };
        Some(engine.asked_by(asker))
    }

    /// The engine for what goes on by itself, such as restarts. Whoever has started a container has
    /// nothing to do with that any more.
    pub(crate) fn for_itself(&self) -> Self {
        self.asked_by(Asker::default())
    }

    /// Where something new belongs.
    pub fn owner(&self) -> Option<String> {
        self.asker.project.as_ref().map(|project| project.id.clone())
    }
}
