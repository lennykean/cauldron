//! Volumes. The engine only knows that they exist. Their files belong to the runtime.

use crate::api::{ApiError, Response, Result};
use crate::host::{Place, Rescued, Runtime, RuntimeError};
use crate::kept;
use crate::limits::name_taken;
use crate::names::is_name;
use crate::project::Project;
use crate::query::Query;
use crate::{Engine, Host, Time, options, repairs};
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::environments::{HOME_SELECTION, LABEL, LEFT};
use wci_api::volumes::{CreateVolume, VolumeDetails, Volumes, path_in};
use wci_api::{Labels, SHARED};

/// Docker marks volumes that nobody has named with this label.
pub(crate) const ANONYMOUS: &str = "com.docker.volume.anonymous";

pub(crate) struct Volume {
    pub name: String,
    pub definition: VolumeDefinition,
    /// Its files are being deleted. Until that is done, the name cannot be used again.
    /// Shared across redefinitions so a label update cannot clear an active claim.
    pub(crate) is_being_removed: Rc<Cell<bool>>,
    /// File writes currently in flight on this volume. Shared across redefinitions so
    /// active guards keep counting on the current volume entry.
    pub(crate) writers: Rc<Cell<usize>>,
    /// Total file writes that have begun on this volume. Shared across redefinitions so
    /// removal can detect a write that started and finished while Git inspected the volume.
    pub(crate) writes: Rc<Cell<u64>>,
}

/// Keeps `ifEmpty` deletion from racing with an in-flight file write into the volume.
pub(crate) struct VolumeWriteGuard(Rc<Cell<usize>>);

impl Drop for VolumeWriteGuard {
    fn drop(&mut self) {
        self.0.set(self.0.get().saturating_sub(1));
    }
}

/// Releases the removal claim if deletion fails, is refused, or is cancelled.
pub struct RemovalClaim(pub(crate) Rc<Cell<bool>>);

impl Drop for RemovalClaim {
    fn drop(&mut self) {
        self.0.set(false);
    }
}

/// With more than these, somebody works with a volume, also if there is no file.
const MOST_FOLDERS: usize = 100;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct VolumeDefinition {
    pub created: Time,
    pub labels: Labels,
    /// The ID of the project that it belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// What Cauldron has made up when this data was new, by the name of the variable. A database keeps
    /// its first password, so this goes with the data. It is in no label, because projects see those.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub passwords: BTreeMap<String, String>,
}

impl Volume {
    pub fn restore((name, definition): (String, VolumeDefinition)) -> (String, Rc<Self>) {
        let is_being_removed = Rc::default();
        let writers = Rc::default();
        let writes = Rc::default();
        (name.clone(), Rc::new(Volume { name, definition, is_being_removed, writers, writes }))
    }
}

/// What a volume is called from now on, and its labels. The name can be the same as before.
#[derive(Clone, Debug)]
pub struct NewName {
    pub from: String,
    pub to: String,
    pub labels: Labels,
}

impl<H: Host> Engine<H> {
    pub(crate) fn describe_volume(&self, volume: &Volume) -> VolumeDetails {
        let VolumeDefinition { created, labels, project, .. } = &volume.definition;
        let labels = self.labels(labels, project);
        VolumeDetails {
            // Docker only has whole seconds here.
            created_at: Time(created.seconds() * 1_000_000_000),
            driver: "local".into(),
            labels: (!labels.is_empty()).then(|| labels.into_owned()),
            mountpoint: path_in(&volume.name, ""),
            name: volume.name.clone(),
            options: None,
            scope: "local".into(),
            usage_data: None,
        }
    }

    pub(crate) fn list_volumes(&self, query: &Query) -> Result<Response> {
        let filters = query.filters(&["dangling", "driver", "label", "name"])?;
        let volumes = self.volumes.borrow();
        let volumes = (volumes.values())
            .filter(|volume| self.sees(&volume.definition.project))
            .filter(|volume| {
                let VolumeDefinition { labels, project, .. } = &volume.definition;
                filters.matches("name", &volume.name)
                    && filters.any("driver", |driver| driver == "local")
                    && filters.any("dangling", |dangling| {
                        let is_dangling = self.users_of_volume(&volume.name).is_empty()
                            && self.project_with_files(volume).is_none();
                        (dangling == "true" || dangling == "1") == is_dangling
                    })
                    && filters.labels(&self.labels(labels, project))
            })
            .map(|volume| self.describe_volume(volume))
            .collect();
        Ok(Response::json(200, &Volumes { volumes, warnings: None }))
    }

    pub(crate) fn inspect_volume(&self, name: &str) -> Result<Response> {
        Ok(Response::json(200, &self.describe_volume(&*self.visible_volume(name)?)))
    }

    pub(crate) async fn create_volume(&self, body: &str) -> Result<Response> {
        // Docker's answer has no place for warnings, and no option here causes one.
        let (options, _) = options::parse::<CreateVolume>(options::VOLUME, body)?;
        let CreateVolume { name, mut labels, driver_opts, .. } = options;
        self.take_own_labels(&mut labels);
        if !name.is_empty() && !is_name(&name) {
            return Err(ApiError::invalid(format!(
                "create {name}: \"{name}\" is not a valid name for a volume, only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed, and at least two characters"
            )));
        }
        let name = if name.is_empty() {
            labels.insert(ANONYMOUS.into(), String::new());
            self.new_id()
        } else {
            name
        };
        let volume = match driver_opts.get("rescue") {
            Some(damaged) => Box::pin(self.rescue_volume(damaged, &name, labels)).await?,
            None => self.ensure_volume(&name, labels)?.0,
        };
        Ok(Response::json(201, &self.describe_volume(&volume)))
    }

    pub(crate) async fn remove_volume(
        &self,
        name: &str,
        force: bool,
        if_empty: bool,
    ) -> Result<Response> {
        let volume = match self.visible_volume(name) {
            Err(_) if force => return Ok(Response::empty(204)),
            found => found?,
        };
        if volume.is_being_removed.get() {
            return Err(ApiError::conflict(format!("The volume {name} is being removed")));
        }
        self.check_unused(name)?;
        self.check_files(&volume)?;
        self.delete_volume_checked(name, if_empty).await?;
        Ok(Response::empty(204))
    }

    pub(crate) fn check_unused(&self, name: &str) -> Result<()> {
        let users = self.users_of_volume(name);
        if !users.is_empty() {
            return Err(ApiError::conflict(format!(
                "remove {name}: volume is in use - [{}]",
                users.join(", ")
            )));
        }
        Ok(())
    }

    /// Finds a volume that the caller can see, including while an emptiness check is in flight.
    pub(crate) fn visible_volume(&self, name: &str) -> Result<Rc<Volume>> {
        let volume = self.volumes.borrow().get(name).cloned();
        match volume {
            Some(volume) if self.sees(&volume.definition.project) => {
                self.note_use(&volume.definition.project);
                return Ok(volume);
            }
            Some(_) => self.note_hidden("volume", name),
            None => {}
        }
        Err(ApiError::not_found(format!("get {name}: no such volume")))
    }

    pub(crate) fn volume(&self, name: &str) -> Result<Rc<Volume>> {
        let volume = self.visible_volume(name)?;
        if volume.is_being_removed.get() {
            return Err(ApiError::conflict(format!("The volume {name} is being removed")));
        }
        Ok(volume)
    }

    /// Whether this is one of Cauldron's own volumes that all projects can read.
    pub(crate) fn is_shared(&self, name: &str) -> bool {
        self.volumes.borrow().get(name).is_some_and(|volume| {
            let VolumeDefinition { labels, project, .. } = &volume.definition;
            project.is_none() && labels.contains_key(SHARED)
        })
    }

    /// Gives a volume to a project, with everything that is in it. Nobody else must have it.
    pub fn give_volume(&self, name: &str, project: &Project) -> Result<()> {
        let volume = self.volume(name)?;
        let owner = volume.definition.project.as_ref();
        if owner == Some(&project.id) {
            return Ok(());
        }
        if owner.is_some_and(|id| self.projects.borrow().contains_key(id)) {
            return Err(name_taken("volume", name));
        }
        let mut definition = volume.definition.clone();
        definition.project = Some(project.id.clone());
        definition.labels.remove(LEFT);
        self.define_volume(name, definition).map(drop)
    }

    /// The same for the volume with the files of a project, and says that in its labels: somebody can
    /// have made it before the project. See `belongings.rs`.
    pub fn keep_files_of_project(
        &self,
        name: &str,
        project: &Project,
        labels: Labels,
    ) -> Result<()> {
        self.give_volume(name, project)?;
        let mut definition = self.volume(name)?.definition.clone();
        if definition.labels.get(LABEL) == labels.get(LABEL)
            && definition.labels.get(HOME_SELECTION) == labels.get(HOME_SELECTION)
        {
            return Ok(());
        }
        // Adopting an existing volume must not inherit an earlier project's selection.
        definition.labels.remove(HOME_SELECTION);
        definition.labels.extend(labels);
        self.define_volume(name, definition).map(drop)
    }

    /// Adds passwords to a volume. One that it has already stays, because the data was made with that.
    pub(crate) fn keep_with_data(
        &self,
        name: &str,
        passwords: &BTreeMap<String, String>,
    ) -> Result<()> {
        let volume = self.volume(name)?;
        let mut definition = volume.definition.clone();
        for (variable, value) in passwords {
            definition.passwords.entry(variable.clone()).or_insert_with(|| value.clone());
        }
        if definition.passwords.len() > volume.definition.passwords.len() {
            self.define_volume(name, definition)?;
        }
        Ok(())
    }

    /// The same for everything that a project has.
    pub fn passwords_of(&self, project: &Project) -> BTreeMap<String, String> {
        let volumes = self.volumes.borrow();
        let own = volumes.values().map(|volume| &volume.definition);
        let own = own.filter(|definition| definition.project.as_ref() == Some(&project.id));
        own.flat_map(|definition| definition.passwords.clone()).collect()
    }

    /// Whether nothing has begun in a volume yet. Many programs only make folders before they say what
    /// they need. If nobody can look, there may be something.
    pub(crate) async fn has_no_file(&self, name: &str) -> bool {
        let place = Place::Volume(name.into());
        let mut folders = vec![String::from("/")];
        for _ in 0..MOST_FOLDERS {
            let Some(folder) = folders.pop() else { return true };
            let Ok(entries) = self.host.runtime().list_files(&place, &folder).await else {
                return false;
            };
            for entry in entries {
                if !entry.info.is_folder() {
                    return false;
                }
                folders.push(format!("{}/{}", folder.trim_end_matches('/'), entry.name));
            }
        }
        false
    }

    /// `GET kept/passwords`: those of all volumes that have some.
    pub(crate) fn kept_passwords(&self) -> Response {
        let volumes = self.volumes.borrow();
        let all = volumes.values().filter(|volume| self.sees(&volume.definition.project));
        let all = all.map(|volume| (&volume.name, &volume.definition.passwords));
        let all: BTreeMap<_, _> = all.filter(|(_, passwords)| !passwords.is_empty()).collect();
        Response::json(200, &all)
    }

    /// Whether no project has it: the one that it was for is gone, or it was made without one.
    pub fn is_nobodys(&self, name: &str) -> bool {
        self.volumes.borrow().get(name).is_some_and(|volume| {
            let project = volume.definition.project.as_ref();
            project.is_none_or(|id| !self.projects.borrow().contains_key(id))
        })
    }

    /// Before a project goes: its volumes say from then on where they are from.
    pub fn leave_volumes(&self, project: &Project, from: &str) -> Result<()> {
        let all: Vec<_> = self.volumes.borrow().values().cloned().collect();
        for volume in all.iter().filter(|it| it.definition.project.as_ref() == Some(&project.id)) {
            let mut definition = volume.definition.clone();
            definition.labels.insert(LEFT.into(), from.into());
            self.define_volume(&volume.name, definition)?;
        }
        Ok(())
    }

    pub(crate) fn define_volume(
        &self,
        name: &str,
        definition: VolumeDefinition,
    ) -> Result<Rc<Volume>> {
        self.save("volume", name, &definition)?;
        let (is_being_removed, writers, writes) = self
            .volumes
            .borrow()
            .get(name)
            .map(|old| (old.is_being_removed.clone(), old.writers.clone(), old.writes.clone()))
            .unwrap_or_default();
        let volume =
            Rc::new(Volume { name: name.into(), definition, is_being_removed, writers, writes });
        self.volumes.borrow_mut().insert(name.into(), volume.clone());
        Ok(volume)
    }

    /// Makes a volume of what can still be read of a damaged one. That one stays as it is. If both have
    /// the same name, it gets another one, so that containers find what was rescued.
    async fn rescue_volume(&self, damaged: &str, name: &str, labels: Labels) -> Result<Rc<Volume>> {
        let old = self.volume(damaged)?;
        let runtime = self.host.runtime();
        let failed = |error: RuntimeError| ApiError::internal(error.message());
        if name != damaged {
            if self.volumes.borrow().contains_key(name) {
                return Err(ApiError::conflict(format!("There is a volume {name} already")));
            }
            self.ensure_volume(name, labels)?;
            self.keep_with_data(name, &old.definition.passwords)?;
            let rescued = {
                let _guard = self.guard_volume_write(&Place::Volume(name.into()))?;
                runtime.rescue_volume(damaged, name).await
            };
            return match rescued {
                Ok(found) => self.note_rescue(name, damaged, &found),
                Err(error) => {
                    self.delete_volume(name).await?;
                    Err(failed(error))
                }
            };
        }

        let is_running = |id: &String| {
            self.containers.borrow().get(id).is_some_and(|container| container.phase().is_active())
        };
        if self.users_of_volume(name).iter().any(is_running) {
            return Err(ApiError::conflict(format!(
                "The volume {name} is in use, so it is not damaged"
            )));
        }
        let mut kept = format!("{name}-damaged");
        for number in 2.. {
            if !self.volumes.borrow().contains_key(&kept) {
                break;
            }
            kept = format!("{name}-damaged-{number}");
        }
        let place = |name: &str| Place::Volume(name.into());
        // The files of a project are in the one that was repaired.
        let mut labels = old.definition.labels.clone();
        labels.remove(LABEL);
        self.ensure_volume(&kept, labels)?;
        let copied = {
            let _guard = self.guard_volume_write(&place(&kept))?;
            runtime.copy_files(&place(name), &place(&kept)).await
        };
        if let Err(error) = copied {
            self.delete_volume(&kept).await?;
            return Err(failed(error));
        }
        // In place, because the volume must never be missing: an editor that has its files open asks for
        // them all the time, and that would make an empty one.
        let rescued = {
            let _guard = self.guard_volume_write(&place(name))?;
            runtime.rescue_volume(name, name).await
        };
        match rescued {
            Ok(found) => self.note_rescue(name, &kept, &found),
            Err(error) => {
                self.delete_volume(&kept).await?;
                Err(failed(error))
            }
        }
    }

    /// The first half of giving volumes other names: copies of their files. The old ones stay as they
    /// are, and if this fails, nothing has happened.
    pub(crate) async fn copy_for_names(&self, volumes: &[NewName]) -> Result<()> {
        let moves: Vec<_> = volumes.iter().filter(|it| it.from != it.to).collect();
        for NewName { from, to, .. } in &moves {
            self.volume(from)?;
            if self.volumes.borrow().contains_key(to) {
                return Err(ApiError::conflict(format!("There is a volume {to} already")));
            }
            let users = self.users_of_volume(from);
            if !users.is_empty() {
                let users = users.join(", ");
                return Err(ApiError::conflict(format!("The volume {from} is in use - [{users}]")));
            }
        }
        for (at, NewName { from, to, .. }) in moves.iter().enumerate() {
            let definition = self.volume(from)?.definition.clone();
            // Without labels, nobody takes it for something that is finished.
            let (created, labels) = (self.now(), Labels::new());
            self.define_volume(to, VolumeDefinition { created, labels, ..definition })?;
            let place = |name: &str| Place::Volume(name.into());
            let copied = {
                let _guard = self.guard_volume_write(&place(to))?;
                self.host.runtime().copy_files(&place(from), &place(to)).await
            };
            if let Err(error) = copied {
                for NewName { to, .. } in &moves[..=at] {
                    self.delete_volume(to).await?;
                }
                return Err(ApiError::internal(format!("rename {from}: {}", error.message())));
            }
        }
        Ok(())
    }

    /// The second half. All of them have their new labels before the first old one goes.
    pub(crate) async fn take_names(&self, volumes: Vec<NewName>) -> Result<()> {
        for NewName { from, to, labels } in &volumes {
            let definition = self.volume(from)?.definition.clone();
            self.define_volume(to, VolumeDefinition { labels: labels.clone(), ..definition })?;
        }
        for NewName { from, .. } in volumes.iter().filter(|it| it.from != it.to) {
            self.delete_volume(from).await?;
        }
        Ok(())
    }

    /// Nobody reads a file that has said nothing. So the volume itself says what was found.
    fn note_rescue(&self, name: &str, from: &str, found: &Rescued) -> Result<Rc<Volume>> {
        let mut definition = self.volume(name)?.definition.clone();
        repairs::note(&mut definition.labels, from, found);
        self.define_volume(name, definition)
    }

    /// Creates a volume unless it exists. As in Docker, an existing one stays as it is. Returns
    /// whether it is new.
    pub(crate) fn ensure_volume(&self, name: &str, labels: Labels) -> Result<(Rc<Volume>, bool)> {
        if let Some(volume) = self.volumes.borrow().get(name) {
            if volume.is_being_removed.get() {
                return Err(ApiError::conflict(format!("The volume {name} is being removed")));
            }
            if !self.sees(&volume.definition.project) {
                return Err(name_taken("volume", name));
            }
            return Ok((volume.clone(), false));
        }
        let project = self.owner();
        let passwords = self.asker().project.as_ref().map(|it| it.passwords()).unwrap_or_default();
        let definition = VolumeDefinition { created: self.now(), labels, project, passwords };
        self.save("volume", name, &definition)?;
        let (_, volume) = Volume::restore((name.into(), definition));
        self.volumes.borrow_mut().insert(name.into(), volume.clone());
        self.emit_volume("create", &volume);
        Ok((volume, true))
    }

    /// Creates a volume that belongs to one container, and returns its name.
    pub(crate) fn create_anonymous_volume(&self, mut labels: Labels) -> Result<String> {
        labels.insert(ANONYMOUS.into(), String::new());
        let name = self.new_id();
        self.ensure_volume(&name, labels)?;
        Ok(name)
    }

    pub(crate) fn is_volume_being_removed(&self, name: &str) -> bool {
        self.volumes.borrow().get(name).is_some_and(|volume| volume.is_being_removed.get())
    }

    /// Marks a volume as having an in-flight file write so `ifEmpty` removal refuses.
    pub(crate) fn guard_volume_write(&self, place: &Place) -> Result<Option<VolumeWriteGuard>> {
        let Place::Volume(name) = place else { return Ok(None) };
        if name.starts_with('.') {
            return Ok(None);
        }
        if self.is_volume_being_removed(name) {
            return Err(ApiError::conflict(format!("The volume {name} is being removed")));
        }
        let volume = self.volume(name)?;
        volume.writers.set(volume.writers.get() + 1);
        volume.writes.set(volume.writes.get().wrapping_add(1));
        Ok(Some(VolumeWriteGuard(volume.writers.clone())))
    }

    /// Deletes a volume that no container uses.
    pub(crate) async fn delete_volume(&self, name: &str) -> Result<()> {
        self.delete_volume_checked(name, false).await
    }

    /// With `if_empty`, refuses with 409 if any file write is in flight or any entry exists once
    /// the volume is claimed for removal, so nothing arriving between a listing and the delete is
    /// lost.
    async fn delete_volume_checked(&self, name: &str, if_empty: bool) -> Result<()> {
        let volume = self.volume(name)?;
        if if_empty && volume.writers.get() > 0 {
            return Err(ApiError::conflict(format!("remove {name}: volume is busy")));
        }
        volume.is_being_removed.set(true);
        let claim = RemovalClaim(volume.is_being_removed.clone());
        if if_empty {
            match self.host.runtime().list_files(&Place::Volume(name.into()), "/").await {
                Ok(files) if files.is_empty() => {}
                Ok(_) => {
                    return Err(ApiError::conflict(format!("remove {name}: volume is not empty")));
                }
                Err(error) => {
                    return Err(ApiError::internal(format!("remove {name}: {}", error.message())));
                }
            }
        }
        self.finish_delete_volume(volume, claim).await
    }

    pub(crate) async fn finish_delete_volume(
        &self,
        volume: Rc<Volume>,
        claim: RemovalClaim,
    ) -> Result<()> {
        let name = &volume.name;
        if let Err(error) = self.host.runtime().remove_volume(name).await {
            return Err(ApiError::internal(format!("remove {name}: {}", error.message())));
        }
        self.volumes.borrow_mut().remove(name);
        drop(claim);
        self.forget("volume", name);
        self.forget_use(&kept::volume_key(name));
        self.emit_volume("destroy", &volume);
        Ok(())
    }

    fn emit_volume(&self, action: &str, volume: &Volume) {
        let attributes = [("driver".into(), "local".into())];
        self.emit(&volume.definition.project, "volume", action, &volume.name, attributes);
    }

    /// The IDs of all containers that use a volume, no matter if they run.
    pub(crate) fn users_of_volume(&self, name: &str) -> Vec<String> {
        let containers = self.containers.borrow();
        (containers.values())
            .filter(|it| it.definition().mounts.iter().any(|m| m.volume_name() == Some(name)))
            .map(|container| container.id.clone())
            .collect()
    }
}
