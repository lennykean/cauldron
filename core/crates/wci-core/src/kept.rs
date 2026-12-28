//! Everything that takes room, who needs it, and what is lost without it: `/cauldron/v1/kept`.

use crate::api::{Response, Result};
use crate::build::Content;
use crate::container::Definition;
use crate::host::{Layer, Mount, Runtime, RuntimeError, Storage, Stored, StoredKind};
use crate::image_names::{is_for_us, split};
use crate::images::StoredImage;
use crate::own::FILES;
use crate::{Engine, Host, Time};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::BTreeMap;
use wci_api::environments::CACHE;
use wci_api::image_name::{self, ImageName};
use wci_api::kept::{Kept, KeptKind, KeptLayer, KeptThing, LastUser, Returns};

/// The kind of a record in the journal.
pub(crate) const RECORD: &str = "use";

/// What the engine notes about an image or a volume, because nothing else says it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Use {
    pub last: Time,
    /// The container that did it.
    pub by: Option<LastUser>,
    /// A build has made it here.
    pub is_built: bool,
}

/// By `image:ID` and `volume:NAME`.
pub(crate) type Uses = RefCell<BTreeMap<String, Use>>;

pub(crate) fn image_key(id: &str) -> String {
    format!("image:{id}")
}

pub(crate) fn volume_key(name: &str) -> String {
    format!("volume:{name}")
}

impl<H: Host> Engine<H> {
    /// Something is used now, or has been until now.
    pub(crate) fn note_last_use(&self, key: String) {
        self.change_use(key, |_| {});
    }

    pub(crate) fn note_build(&self, image: &str) {
        self.change_use(image_key(image), |known| known.is_built = true);
    }

    /// The same for everything that a container needs.
    pub(crate) fn note_use_by(&self, definition: &Definition) {
        let by = LastUser {
            container: definition.name.clone(),
            image: definition.config.image.clone(),
            project: self.name_of_project(definition.project.as_deref()),
        };
        let mounts = definition.mounts.iter().filter_map(|point| match &point.mount {
            Mount::Image { image, .. } => Some(image_key(image)),
            _ => point.volume_name().map(volume_key),
        });
        for key in mounts.chain([image_key(&definition.image)]) {
            self.change_use(key, |known| known.by = Some(by.clone()));
        }
    }

    fn change_use(&self, key: String, change: impl Fn(&mut Use)) {
        let mut uses = self.uses.borrow_mut();
        let known = uses.entry(key.clone()).or_default();
        known.last = self.now();
        change(known);
        // Without a flush: a power cut may take a date.
        self.warn_if_failed(self.journal.put(&format!("{RECORD}/{key}"), known));
    }

    pub(crate) fn forget_use(&self, key: &str) {
        if self.uses.borrow_mut().remove(key).is_some() {
            self.forget(RECORD, key);
        }
    }

    /// When, and by which container.
    fn last_use(&self, key: &str) -> (Option<f64>, Option<LastUser>) {
        let uses = self.uses.borrow();
        let known = uses.get(key);
        let when = known.map(|known| known.last.milliseconds() as f64);
        (when, known.and_then(|known| known.by.clone()))
    }

    pub(crate) async fn kept(&self) -> Result<Response> {
        let sizes = self.sizes_on_disk().await?;
        let total = sizes.of(StoredKind::All, "").filter(|size| *size > 0);
        let used = sizes.of(StoredKind::Used, "").filter(|size| *size > 0);
        let mut kept = Kept { total, used, ..Kept::default() };
        self.keep_containers(&sizes, &mut kept);
        self.keep_images(&sizes, &mut kept);
        self.keep_volumes(&sizes, &mut kept);
        self.keep_builds(&sizes, &mut kept);
        self.keep_rest(&sizes, &mut kept).await;
        Ok(Response::json(200, &kept))
    }

    pub(crate) async fn forget_programs(&self) -> Result<Response> {
        self.host.runtime().forget_programs().await?;
        Ok(Response::empty(204))
    }

    pub(crate) async fn sizes_on_disk(&self) -> Result<Sizes> {
        let stored = match self.host.runtime().stored().await {
            Err(RuntimeError::Unsupported(_)) => return Ok(Sizes::default()),
            stored => stored?,
        };
        let mut sizes = Sizes { are_known: true, ..Sizes::default() };
        for Stored { kind, id, size } in stored {
            *sizes.all.entry((kind, id)).or_default() += size;
        }
        Ok(sizes)
    }

    /// The name of a project that is still there.
    pub(crate) fn name_of_project(&self, id: Option<&str>) -> Option<String> {
        self.projects.borrow().get(id?).map(|project| project.name())
    }

    fn keep_containers(&self, sizes: &Sizes, kept: &mut Kept) {
        for container in self.visible_containers() {
            let definition = container.definition();
            let state = container.state.borrow();
            let is_busy = state.phase.is_active();
            let last = if is_busy { self.now() } else { state.finished.max(definition.created) };
            kept.things.push(KeptThing {
                names: vec![container.name()],
                project: self.name_of_project(definition.project.as_deref()),
                size: sizes.of(StoredKind::Container, &container.id),
                is_busy,
                last_used: Some(last.milliseconds() as f64),
                ..thing(KeptKind::Container, &container.id, Returns::Never)
            });
        }
    }

    fn keep_images(&self, sizes: &Sizes, kept: &mut Kept) {
        for image in self.images.borrow().iter().filter(|image| self.has_image(image)) {
            let id = image.id();
            let layers = &image.image.layers;
            layers.iter().for_each(|it| add_layer(&mut kept.layers, sizes, it));
            let names = self.names_of(image);
            let key = image_key(id);
            let (last_used, last_user) = self.last_use(&key);
            let returns = self.returns(image);
            kept.things.push(KeptThing {
                names: names.iter().map(|name| image_name::short(name)).collect(),
                project: self.project_of_image(image),
                size: sizes.of(StoredKind::Image, id),
                layers: layers.iter().map(|layer| layer.digest.clone()).collect(),
                needed_by: self.users_of(|definition| definition.uses_image(id)),
                is_busy: self.cache.is_busy(id),
                last_used,
                last_user,
                is_ours: names.iter().any(|name| is_for_us(name)),
                ..thing(KeptKind::Image, id, returns)
            });
        }
    }

    /// How an image comes back after somebody has removed it.
    pub(crate) fn returns(&self, image: &StoredImage) -> Returns {
        let is_built = |known: &Use| known.is_built;
        if image.image.digests.iter().any(|name| is_far(name)) {
            Returns::Pull
        } else if self.uses.borrow().get(&image_key(image.id())).is_some_and(is_built) {
            Returns::Build
        } else {
            Returns::Never
        }
    }

    /// The ID of the project that an image belongs to, if there is only one.
    pub(crate) fn owner_of_image(&self, image: &StoredImage) -> Option<String> {
        let mut owners = image.image.names.iter().map(|name| split(name).0);
        let first = owners.next()?;
        if owners.all(|owner| owner == first) { first.map(String::from) } else { None }
    }

    fn project_of_image(&self, image: &StoredImage) -> Option<String> {
        self.name_of_project(self.owner_of_image(image).as_deref())
    }

    fn keep_volumes(&self, sizes: &Sizes, kept: &mut Kept) {
        let volumes = self.volumes.borrow();
        for volume in volumes.values().filter(|volume| self.sees(&volume.definition.project)) {
            let name = &volume.name;
            let is_ours = self.is_shared(name);
            let (last_used, last_user) = self.last_use(&volume_key(name));
            let is_cache = volume.definition.labels.contains_key(CACHE);
            let returns = if is_ours || is_cache { Returns::ByItself } else { Returns::Never };
            kept.things.push(KeptThing {
                names: vec![name.clone()],
                project: self.name_of_project(volume.definition.project.as_deref()),
                size: sizes.of(StoredKind::Volume, name),
                needed_by: self.users_of_volume(name),
                last_used,
                last_user,
                is_cache,
                is_ours,
                ..thing(KeptKind::Volume, name, returns)
            });
        }
    }

    fn keep_builds(&self, sizes: &Sizes, kept: &mut Kept) {
        let mut images = Vec::new();
        for (id, step) in self.steps_of_cache() {
            let (size, layers) = match &step.content {
                Content::Layer { layer, image } => {
                    add_layer(&mut kept.layers, sizes, layer);
                    // Steps that change nothing have the same image.
                    let is_new = !images.contains(image)
                        && !self.images.borrow().iter().any(|other| other.id() == image);
                    images.push(image.clone());
                    let size = sizes.of(StoredKind::Image, image);
                    (size.map(|size| if is_new { size } else { 0 }), vec![layer.digest.clone()])
                }
                Content::Volume(name) => (sizes.of(StoredKind::Volume, name), Vec::new()),
            };
            kept.things.push(KeptThing {
                names: vec![step.description],
                project: self.name_of_project(step.owner.as_deref()),
                size,
                layers,
                is_busy: self.cache.is_busy(&id),
                last_used: Some(step.used.milliseconds() as f64),
                ..thing(KeptKind::Build, &id, Returns::Build)
            });
        }
    }

    /// What Docker does not know.
    async fn keep_rest(&self, sizes: &Sizes, kept: &mut Kept) {
        let engine = self.host.storage().used().await.unwrap_or_default();
        let home = sizes.of(StoredKind::Volume, FILES).unwrap_or_default();
        for (kind, size, returns) in [
            (KeptKind::Home, home, Returns::Never),
            (KeptKind::Moments, sizes.sum(StoredKind::Moments), Returns::Never),
            (KeptKind::Programs, sizes.sum(StoredKind::Programs), Returns::ByItself),
            (KeptKind::Engine, engine, Returns::Never),
            (KeptKind::Other, self.size_of_unknown(sizes, kept), Returns::Never),
        ] {
            if size > 0 {
                let is_ours = kind != KeptKind::Home;
                kept.things.push(KeptThing {
                    size: Some(size),
                    is_ours,
                    ..thing(kind, "", returns)
                });
            }
        }
    }

    /// Everything on the disk that nothing in the list has. So the sum is always right, and what a
    /// mistake has left behind is not hidden.
    fn size_of_unknown(&self, sizes: &Sizes, kept: &Kept) -> u64 {
        let is_known = |kind: StoredKind, id: &str| match kind {
            StoredKind::Moments | StoredKind::Programs | StoredKind::All | StoredKind::Used => true,
            StoredKind::Other => false,
            StoredKind::Layer => kept.layers.iter().any(|layer| layer.digest == id),
            StoredKind::Container => self.containers.borrow().contains_key(id),
            StoredKind::Image => {
                self.cache.has_image(id) || self.images.borrow().iter().any(|it| it.id() == id)
            }
            StoredKind::Volume => {
                id == FILES || self.cache.has_volume(id) || self.volumes.borrow().contains_key(id)
            }
        };
        let unknown = sizes.all.iter().filter(|((kind, id), _)| !is_known(*kind, id));
        unknown.map(|(_, size)| size).sum()
    }

    /// The IDs of all containers that need something, no matter if they run.
    fn users_of(&self, needs: impl Fn(&Definition) -> bool) -> Vec<String> {
        let containers = self.containers.borrow();
        let users = containers.values().filter(|container| needs(&container.definition()));
        users.map(|container| container.id.clone()).collect()
    }
}

fn thing(kind: KeptKind, id: &str, returns: Returns) -> KeptThing {
    KeptThing {
        kind,
        id: id.into(),
        names: Vec::new(),
        project: None,
        size: None,
        layers: Vec::new(),
        needed_by: Vec::new(),
        is_busy: false,
        last_used: None,
        last_user: None,
        returns,
        is_cache: false,
        is_ours: false,
    }
}

/// How large everything is on the disk.
#[derive(Default)]
pub(crate) struct Sizes {
    /// Not every machine can tell.
    are_known: bool,
    all: BTreeMap<(StoredKind, String), u64>,
}

impl Sizes {
    /// A container that has never run has no files yet, and that is no size of nobody knows what.
    pub fn of(&self, kind: StoredKind, id: &str) -> Option<u64> {
        let found = self.all.get(&(kind, id.to_owned())).copied();
        self.are_known.then(|| found.unwrap_or_default())
    }

    /// The size of its archive stands for it if the machine cannot tell.
    pub fn of_layer(&self, layer: &Layer) -> u64 {
        self.of(StoredKind::Layer, &layer.digest).unwrap_or(layer.size)
    }

    fn sum(&self, wanted: StoredKind) -> u64 {
        let of_kind = self.all.iter().filter(|((kind, _), _)| *kind == wanted);
        of_kind.map(|(_, size)| size).sum()
    }
}

fn add_layer(layers: &mut Vec<KeptLayer>, sizes: &Sizes, layer: &Layer) {
    if !layers.iter().any(|other| other.digest == layer.digest) {
        layers.push(KeptLayer { digest: layer.digest.clone(), size: sizes.of_layer(layer) });
    }
}

/// Whether the registry in this name is somewhere else. One on this PC can be a container here, and
/// then its images go with it.
fn is_far(name: &str) -> bool {
    let Ok(name) = ImageName::parse(name) else { return false };
    let registry = name.repository.split('/').next().unwrap_or_default();
    let host = registry.split(':').next().unwrap_or_default();
    host != "localhost" && !host.ends_with(".localhost") && !host.starts_with("127.")
}
