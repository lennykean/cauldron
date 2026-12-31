//! Projects: what somebody works on, with everything that belongs to it. A dev environment makes one,
//! and whatever is made through the socket in it belongs to the same project.

use crate::api::{ApiError, Result};
use crate::container::Definition;
use crate::history::History;
use crate::mounts::MountPoint;
use crate::names::is_name;
use crate::volumes::NewName;
use crate::{Engine, Host, Time};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use wci_api::access::State;
use wci_api::environments::Need;
use wci_api::{Labels, PROJECT};

/// The kind of its entry in the journal.
const KIND: &str = "project";

pub struct Project {
    /// Random. Names come back: when somebody has removed `shop` and opens another one, that one must
    /// not inherit anything.
    pub id: String,
    name: RefCell<String>,
    pub created: Time,
    pub(crate) reach: RefCell<Reach>,
    pub(crate) history: RefCell<History>,
    /// What its file `.cauldron` asks people for, and what became of it. Whoever opens the project says
    /// it each time, so this is not kept.
    needs: RefCell<Vec<Need>>,
    /// What Cauldron has made up for it. Its new volumes get this, see `VolumeDefinition`.
    passwords: RefCell<BTreeMap<String, String>>,
}

/// What the programs of a project may use besides what belongs to it. People decide about this.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Reach {
    /// All of Cauldron, as with Docker.
    pub everything: bool,
    /// The IDs of other projects.
    pub projects: BTreeSet<String>,
    /// Those that the person is asked about first. Until they say yes, the programs do not see them.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub asks: BTreeSet<String>,
    /// Whether agents can see what is open in the editor, and point at it.
    pub see: State,
    /// Whether agents can start and change containers of this project with Cauldron's tools.
    pub change: State,
    /// Whether the programs in its containers can use Docker's socket. See `socket.rs`.
    pub docker: State,
}

impl Default for Reach {
    fn default() -> Self {
        Reach {
            everything: false,
            projects: BTreeSet::new(),
            asks: BTreeSet::new(),
            see: State::Always,
            change: State::Asks,
            docker: State::Always,
        }
    }
}

/// What the journal has under `project/ID`.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct Record {
    name: String,
    created: Time,
    #[serde(default)]
    reach: Reach,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    passwords: BTreeMap<String, String>,
}

impl Project {
    pub(crate) fn restore(id: String, record: Record, history: History) -> Rc<Self> {
        let Record { name, created, reach, passwords } = record;
        let (reach, history) = (RefCell::new(reach), RefCell::new(history));
        let (needs, passwords) = (RefCell::default(), RefCell::new(passwords));
        Rc::new(Project { id, name: RefCell::new(name), created, reach, history, needs, passwords })
    }

    pub(crate) fn record(&self) -> Record {
        Record {
            name: self.name.borrow().clone(),
            created: self.created,
            reach: self.reach.borrow().clone(),
            passwords: self.passwords.borrow().clone(),
        }
    }

    pub(crate) fn history_snapshot(&self) -> History {
        self.history.borrow().clone()
    }

    /// The one that people see. They can change it.
    pub fn name(&self) -> String {
        self.name.borrow().clone()
    }

    pub(crate) fn passwords(&self) -> BTreeMap<String, String> {
        self.passwords.borrow().clone()
    }

    pub fn set_needs(&self, needs: &[Need]) {
        self.needs.replace(needs.into());
    }
}

impl<H: Host> Engine<H> {
    /// All projects, by name.
    pub fn projects(&self) -> Vec<Rc<Project>> {
        let mut projects: Vec<_> = self.projects.borrow().values().cloned().collect();
        projects.sort_by_key(|project| project.name());
        projects
    }

    pub fn project_named(&self, name: &str) -> Option<Rc<Project>> {
        self.projects.borrow().values().find(|project| *project.name.borrow() == name).cloned()
    }

    /// What the project of whoever asks needs from people.
    pub fn needs(&self) -> Vec<Need> {
        self.asker().project.as_ref().map_or(Vec::new(), |project| project.needs.borrow().clone())
    }

    /// Whether containers belong to a project.
    pub fn has_containers(&self, project: &Project) -> bool {
        let containers = self.containers.borrow();
        containers.values().any(|it| it.definition().project.as_ref() == Some(&project.id))
    }

    /// Gives a container to a project that was made before there were projects, together with its
    /// volumes and networks. What somebody else has stays theirs.
    pub fn give_container(&self, id: &str, project: &Project) -> Result<()> {
        let container = self.container(id)?;
        let is_free = |owner: &Option<String>| {
            owner.as_ref().is_none_or(|id| !self.projects.borrow().contains_key(id))
        };
        let definition = container.definition();
        if !is_free(&definition.project) {
            return Ok(());
        }
        for name in definition.mounts.iter().filter_map(MountPoint::volume_name) {
            let owner = self.volumes.borrow().get(name).map(|it| it.definition.project.clone());
            if !self.is_shared(name) && owner.is_some_and(|it| is_free(&it)) {
                self.give_volume(name, project)?;
            }
        }
        for used in &definition.networks {
            self.give_network(&used.id, project, is_free)?;
        }
        let project = Some(project.id.clone());
        let definition = Definition { project, ..definition.as_ref().clone() };
        self.save("container", &container.id, &definition)?;
        container.redefine(definition);
        Ok(())
    }

    pub fn create_project(&self, name: &str) -> Result<Rc<Project>> {
        self.check_project_name(name)?;
        let record = Record { name: name.into(), created: self.now(), ..Record::default() };
        let project = Project::restore(self.new_id(), record, History::default());
        self.save_project(&project)?;
        self.projects.borrow_mut().insert(project.id.clone(), project.clone());
        Ok(project)
    }

    fn check_project_name(&self, name: &str) -> Result<()> {
        if !is_name(name) {
            return Err(ApiError::invalid(format!(
                "\"{name}\" is not a valid name for an environment, only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed, and at least two characters"
            )));
        }
        if self.project_named(name).is_some() {
            return Err(ApiError::conflict(format!("There is already an environment {name}")));
        }
        Ok(())
    }

    /// Gives a project another name, and its volumes, too. What people have allowed stays. If the page
    /// ends in the middle, everything is still there under the old name.
    pub async fn rename_project(
        &self,
        project: &Rc<Project>,
        name: &str,
        volumes: Vec<NewName>,
    ) -> Result<()> {
        self.check_project_name(name)?;
        self.copy_for_names(&volumes).await?;
        let old = project.name.replace(name.into());
        if let Err(error) = self.save_project(project) {
            project.name.replace(old);
            return Err(error);
        }
        self.end_questions_about(&project.id);
        self.take_names(volumes).await
    }

    pub(crate) fn save_project(&self, project: &Project) -> Result<()> {
        let (name, reach) = (project.name(), project.reach.borrow().clone());
        let passwords = project.passwords();
        self.save(KIND, &project.id, &Record { name, created: project.created, reach, passwords })
    }

    /// Passwords that Cauldron has made up for a project. They belong to the data that it makes from now
    /// on.
    pub fn keep_passwords(
        &self,
        project: &Project,
        passwords: BTreeMap<String, String>,
    ) -> Result<()> {
        if passwords.is_empty() {
            return Ok(());
        }
        project.passwords.borrow_mut().extend(passwords);
        self.save_project(project)
    }

    /// Forgets a project, once all its containers are gone. They would go on running without anybody
    /// who is responsible for them. Its networks go as well. The volumes stay, because somebody may
    /// need what is in them, but only people can reach them from now on.
    pub fn remove_project(&self, id: &str) -> Result<()> {
        let is_part = |project: &Option<String>| project.as_deref() == Some(id);
        let containers: Vec<_> = self.containers.borrow().values().cloned().collect();
        if let Some(container) = containers.iter().find(|it| is_part(&it.definition().project)) {
            return Err(ApiError::conflict(format!(
                "The environment still has the container {}",
                container.name()
            )));
        }
        let networks: Vec<_> = self.networks.borrow().values().cloned().collect();
        for network in networks.iter().filter(|network| is_part(&network.definition.project)) {
            // One stays if somebody has connected it with a container of another project.
            let _ = self.remove_network(&network.id);
        }
        self.projects.borrow_mut().remove(id);
        self.forget(KIND, id);
        self.forget_history(id);
        self.forget_permissions(id);
        self.end_questions_about(id);
        Ok(())
    }

    /// The project that something belongs to. If nobody knows it any more, what belongs to it still
    /// has a project, and not all rights.
    pub(crate) fn project_of(&self, id: &str) -> Rc<Project> {
        let known = self.projects.borrow().get(id).cloned();
        let unknown = || Project::restore(id.into(), Record::default(), History::default());
        known.unwrap_or_else(unknown)
    }

    pub(crate) fn labels_of<'a>(&self, definition: &'a Definition) -> Cow<'a, Labels> {
        self.labels(&definition.config.labels, &definition.project)
    }

    /// Labels as clients see them. The one with the project always comes from the engine: labels are
    /// written by strangers, in their images and in their files.
    pub(crate) fn labels<'a>(
        &self,
        labels: &'a Labels,
        project: &Option<String>,
    ) -> Cow<'a, Labels> {
        let projects = self.projects.borrow();
        let project = project.as_ref().and_then(|id| projects.get(id));
        if project.is_none() && !labels.contains_key(PROJECT) {
            return Cow::Borrowed(labels);
        }
        let mut labels = labels.clone();
        labels.remove(PROJECT);
        labels.extend(project.map(|project| (PROJECT.into(), project.name())));
        Cow::Owned(labels)
    }
}
