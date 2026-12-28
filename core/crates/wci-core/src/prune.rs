//! What nobody needs any more, and how much room everything takes: `docker prune` and
//! `docker system df`. The sizes are those of the disk, as in `kept`, and not those of the files.

use crate::api::{ApiError, Response, Result, Version};
use crate::container::Phase;
use crate::host::{Runtime, RuntimeError, StoredKind};
use crate::image_names::is_ours;
use crate::images::StoredImage;
use crate::kept::Sizes;
use crate::query::{Filters, Query};
use crate::volumes::{ANONYMOUS, VolumeDefinition};
use crate::{Engine, Host};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wci_api::containers::ContainersPruned;
use wci_api::images::{ImageSummary, ImagesPruned, RemovedImage};
use wci_api::networks::NetworksPruned;
use wci_api::volumes::{VolumeUsage, VolumesPruned};

/// From this version on, `docker system df` gets sums, and the objects only if it asks for them.
const WITH_SUMS: Version = Version(1, 52);

/// Cauldron's own images come with the page. They would be back at the next start.
fn stays(image: &StoredImage) -> bool {
    image.image.names.iter().any(|name| is_ours(name))
}

fn yes(text: &str) -> bool {
    matches!(text, "true" | "1")
}

impl<H: Host> Engine<H> {
    // --- docker prune

    pub(crate) async fn prune_containers(&self, query: &Query) -> Result<Response> {
        let filters = self.prune_filters(query, &[])?;
        let sizes = self.sizes_on_disk().await?;
        let mut pruned = ContainersPruned::default();
        for container in self.visible_containers() {
            let definition = container.definition();
            let is_unused =
                matches!(container.phase(), Phase::Created | Phase::Exited | Phase::Dead)
                    && filters.allows_prune(
                        &self.labels_of(&definition),
                        definition.created,
                        self.now(),
                    );
            if !is_unused {
                continue;
            }
            if let Some(spared) = self.spare_container(&container) {
                pruned.spared.push(spared);
                continue;
            }
            let size = self.size_of(&sizes, &container.id).await?;
            // Somebody may have started or removed it in the meantime.
            if self.remove(&container, false, false).await.is_ok() {
                pruned.containers_deleted.get_or_insert_default().push(container.id.clone());
                pruned.space_reclaimed += size;
            }
        }
        self.emit_pruned("container", pruned.space_reclaimed);
        Ok(Response::json(200, &pruned))
    }

    pub(crate) async fn prune_images(&self, query: &Query) -> Result<Response> {
        let filters = self.prune_filters(query, &["dangling"])?;
        // Without this filter, only images without a name.
        let all = filters.has("dangling") && !filters.any("dangling", yes);
        let sizes = self.sizes_on_disk().await?;
        let mut pruned = ImagesPruned::default();
        let images: Vec<_> = self.images.borrow().clone();
        for image in images.into_iter().filter(|image| self.has_image(image)) {
            let is_used = stays(&image)
                || self.users_of_image(image.id()) > 0
                || self.cache.is_busy(image.id());
            let is_unused = !is_used
                && (all || self.names_of(&image).is_empty())
                && filters.allows_prune(
                    &image.file.config.labels,
                    image.creation_time(),
                    self.now(),
                );
            if !is_unused {
                continue;
            }
            if let Some(spared) = self.spare_image(&image) {
                pruned.spared.push(spared);
                continue;
            }
            let Ok(removed) = self.remove_image(image.id(), true).await else { continue };
            for entry in &removed {
                let layer = image.image.layers.iter().find(
                    |layer| matches!(entry, RemovedImage::Deleted(digest) if *digest == layer.digest),
                );
                pruned.space_reclaimed += layer.map_or(0, |layer| sizes.of_layer(layer));
            }
            if !self.images.borrow().iter().any(|other| other.id() == image.id()) {
                pruned.space_reclaimed += sizes.of(StoredKind::Image, image.id()).unwrap_or(0);
            }
            pruned.images_deleted.get_or_insert_default().extend(removed);
        }
        self.emit_pruned("image", pruned.space_reclaimed);
        Ok(Response::json(200, &pruned))
    }

    pub(crate) fn prune_networks(&self, query: &Query) -> Result<Response> {
        let filters = self.prune_filters(query, &[])?;
        let mut pruned = NetworksPruned { networks_deleted: None };
        let all: Vec<_> = self.networks.borrow().values().cloned().collect();
        for network in all {
            // It stays if a container is connected with it at the moment.
            let is_unused = !network.is_predefined()
                && !self.needs_network(&network)
                && self.sees(&network.definition.project)
                && filters.allows_prune(
                    &self.labels_of_network(&network),
                    network.definition.created,
                    self.now(),
                );
            if is_unused && self.remove_network(&network.id).is_ok() {
                pruned.networks_deleted.get_or_insert_default().push(network.name().into());
            }
        }
        self.emit_pruned("network", 0);
        Ok(Response::json(200, &pruned))
    }

    pub(crate) async fn prune_volumes(&self, query: &Query) -> Result<Response> {
        let filters = self.prune_filters(query, &["all"])?;
        let all = filters.has("all") && filters.any("all", yes);
        let sizes = self.sizes_on_disk().await?;
        let mut pruned = VolumesPruned::default();
        let volumes: Vec<_> = self.volumes.borrow().values().cloned().collect();
        for volume in volumes {
            let VolumeDefinition { created, labels, project, .. } = &volume.definition;
            let is_unused = (all || labels.contains_key(ANONYMOUS))
                && !self.is_shared(&volume.name)
                && self.sees(project)
                && self.users_of_volume(&volume.name).is_empty()
                && filters.allows_prune(&self.labels(labels, project), *created, self.now());
            if !is_unused {
                continue;
            }
            if let Some(spared) = self.spare_volume(&volume) {
                pruned.spared.push(spared);
                continue;
            }
            let size = self.size_of_volume(&sizes, &volume.name).await?;
            if self.delete_volume(&volume.name).await.is_ok() {
                pruned.volumes_deleted.get_or_insert_default().push(volume.name.clone());
                pruned.space_reclaimed += size;
            }
        }
        self.emit_pruned("volume", pruned.space_reclaimed);
        Ok(Response::json(200, &pruned))
    }

    fn prune_filters(&self, query: &Query, others: &[&str]) -> Result<Filters> {
        let known = [&["until", "label", "label!"], others].concat();
        let filters = query.filters(&known)?;
        let is_time = |text: &str| crate::Time::parse_relative(text, self.now()).is_some();
        filters.validate("until", "a time, or how long ago, such as 24h", is_time)?;
        Ok(filters)
    }

    /// These events belong to no object.
    pub(crate) fn emit_pruned(&self, kind: &'static str, reclaimed: u64) {
        let attributes = [("reclaimed".into(), reclaimed.to_string())];
        self.emit(&self.owner(), kind, "prune", "", attributes);
    }

    // --- docker system df

    pub(crate) async fn disk_usage(&self, query: &Query, version: Version) -> Result<Response> {
        let types = query.all("type");
        if let Some(unknown) = types
            .iter()
            .find(|kind| !["container", "image", "volume", "build-cache"].contains(&kind.as_str()))
        {
            return Err(ApiError::invalid(format!("unknown object type: {unknown}")));
        }
        let wants = |kind: &str| types.is_empty() || types.iter().any(|other| other == kind);
        let verbose = version < WITH_SUMS || query.flag("verbose");
        let mut answer = json!({});
        let mut add = |name: &str, sums: Sums, items: Vec<Value>, old: &str| {
            if version < WITH_SUMS {
                answer[old] = items.into();
                return;
            }
            let mut usage = json!({
                "ActiveCount": sums.active,
                "TotalCount": sums.count,
                "Reclaimable": sums.reclaimable,
                "TotalSize": sums.size,
            });
            if verbose {
                usage["Items"] = items.into();
            }
            answer[name] = usage;
        };

        let sizes = self.sizes_on_disk().await?;
        let mut size_of_layers = 0;
        if wants("image") {
            let (sums, images) = self.usage_of_images(&sizes);
            size_of_layers = sums.size;
            let images = images.iter().map(|image| json!(image)).collect();
            add("ImageUsage", sums, images, "Images");
        }
        if wants("container") {
            let mut sums = Sums::default();
            let mut items = Vec::new();
            for container in self.visible_containers() {
                let size = self.size_of(&sizes, &container.id).await?;
                sums.add(size, container.phase().is_active());
                items.push(json!(self.summary_with_size(&container, size)));
            }
            add("ContainerUsage", sums, items, "Containers");
        }
        if wants("volume") {
            let mut sums = Sums::default();
            let mut items = Vec::new();
            let all: Vec<_> = self.volumes.borrow().values().cloned().collect();
            for volume in all.iter().filter(|volume| self.sees(&volume.definition.project)) {
                let size = self.size_of_volume(&sizes, &volume.name).await?;
                let users = self.users_of_volume(&volume.name).len();
                sums.add(size, users > 0 || self.project_with_files(volume).is_some());
                let mut details = self.describe_volume(volume);
                details.usage_data =
                    Some(VolumeUsage { size: size as i64, ref_count: users as i64 });
                items.push(json!(details));
            }
            add("VolumeUsage", sums, items, "Volumes");
        }
        if wants("build-cache") {
            let mut sums = Sums::default();
            let records = self.list_cache(&sizes).await;
            for record in &records {
                // The other ones are part of an image, and count there.
                let size = if record.shared { 0 } else { record.size as u64 };
                sums.add(size, record.in_use);
            }
            let records = records.iter().map(|record| json!(record)).collect();
            add("BuildCacheUsage", sums, records, "BuildCache");
        }
        if version < WITH_SUMS {
            answer["LayersSize"] = size_of_layers.into();
        }
        Ok(Response::json(200, &answer))
    }

    /// Images can have layers in common. In the sums, each layer counts once.
    fn usage_of_images(&self, sizes: &Sizes) -> (Sums, Vec<ImageSummary>) {
        let images = self.images.borrow();
        // How many images have a layer, and whether one of them is in use.
        let mut layers = BTreeMap::<&str, (u64, u64, bool)>::new();
        let mut sums = Sums::default();
        let mut summaries = Vec::new();
        for image in images.iter().filter(|image| self.has_image(image)) {
            let users = self.users_of_image(image.id());
            sums.count += 1;
            sums.active += u64::from(users > 0);
            for layer in &image.image.layers {
                let entry =
                    layers.entry(&layer.digest).or_insert((sizes.of_layer(layer), 0, false));
                entry.1 += 1;
                entry.2 |= users > 0 || stays(image);
            }
            let own = sizes.of(StoredKind::Image, image.id()).unwrap_or(0);
            sums.size += own;
            sums.reclaimable += if users > 0 || stays(image) { 0 } else { own };
            let layers: u64 = image.image.layers.iter().map(|layer| sizes.of_layer(layer)).sum();
            summaries.push(ImageSummary {
                containers: users as i64,
                size: (layers + own) as i64,
                ..image.summary(&self.names_of(image))
            });
        }
        let shown = images.iter().filter(|image| self.has_image(image));
        for (image, summary) in shown.zip(&mut summaries) {
            let shared = image.image.layers.iter().filter(|layer| layers[&*layer.digest].1 > 1);
            summary.shared_size = shared.map(|layer| sizes.of_layer(layer) as i64).sum();
        }
        sums.size += layers.values().map(|(size, ..)| size).sum::<u64>();
        let unused = layers.values().filter(|(.., is_used)| !is_used);
        sums.reclaimable += unused.map(|(size, ..)| size).sum::<u64>();
        (sums, summaries)
    }

    /// How many containers were made from an image or mount it, also if they do not run.
    pub(crate) fn users_of_image(&self, id: &str) -> usize {
        let containers = self.containers.borrow();
        containers.values().filter(|container| container.definition().uses_image(id)).count()
    }

    async fn size_of(&self, sizes: &Sizes, container: &str) -> Result<u64> {
        if let Some(size) = sizes.of(StoredKind::Container, container) {
            return Ok(size);
        }
        known(self.host.runtime().size(container).await)
    }

    async fn size_of_volume(&self, sizes: &Sizes, volume: &str) -> Result<u64> {
        if let Some(size) = sizes.of(StoredKind::Volume, volume) {
            return Ok(size);
        }
        known(self.host.runtime().volume_size(volume).await)
    }
}

/// A machine that cannot tell sizes can still clean up.
fn known(size: std::result::Result<u64, RuntimeError>) -> Result<u64> {
    match size {
        Err(RuntimeError::Unsupported(_)) => Ok(0),
        size => Ok(size?),
    }
}

#[derive(Default)]
struct Sums {
    active: u64,
    count: u64,
    size: u64,
    reclaimable: u64,
}

impl Sums {
    fn add(&mut self, size: u64, is_active: bool) {
        self.count += 1;
        self.size += size;
        match is_active {
            true => self.active += 1,
            false => self.reclaimable += size,
        }
    }
}
