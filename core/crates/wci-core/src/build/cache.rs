//! What builds keep for the next one: the layers that came out of their steps, and the folders of
//! `RUN --mount=type=cache`.

use super::Stop;
use super::files::digest;
use crate::api::{Response, Result};
use crate::host::{Image, ImageStore, Layer, PullRequest, Runtime, StoredKind};
use crate::images::failed;
use crate::kept::Sizes;
use crate::query::{Filters, Query};
use crate::watch::Watch;
use crate::{Engine, Host, Time};
use futures::lock::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::Duration;
use wci_api::build::{CachePruned, CacheRecord};

/// The kind of a record in the journal.
pub(crate) const RECORD: &str = "build-cache";
/// How much of a step's title stays, in characters. The journal has no room for whole programs.
const LONGEST_DESCRIPTION: usize = 1000;

/// Something that a build has made and the next one can use.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    /// Everything that leads here. A step has one key for what it says, and another one for the
    /// files that it has taken: the next build may only know one of them.
    pub keys: Vec<String>,
    /// The title of the step.
    pub description: String,
    pub created: Time,
    pub used: Time,
    pub uses: u64,
    /// The records of the steps before.
    pub parents: Vec<String>,
    /// The project of the build. Only its builds use this: a step can put anything there, and the
    /// next project would build on it.
    #[serde(default)]
    pub owner: Option<String>,
    pub content: Content,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Content {
    /// `image` has only this layer. It is there because the image store deletes layers without one.
    Layer {
        layer: Layer,
        image: String,
    },
    Volume(String),
}

/// The project of a build, and the ID that its client has chosen.
type BuildKey = (Option<String>, String);

#[derive(Default)]
pub(crate) struct Cache {
    /// By ID.
    records: RefCell<BTreeMap<String, Record>>,
    /// How many builds need a record or an image at the moment.
    busy: RefCell<BTreeMap<String, usize>>,
    /// The keys of the steps that somebody carries out at the moment.
    turns: RefCell<BTreeSet<String>>,
    /// Told when something is not busy any more.
    pub changed: Watch,
    /// Held while the images of the cache change. Two records can share one.
    images: Mutex<()>,
    /// Those that are going on.
    pub builds: RefCell<BTreeMap<BuildKey, Rc<Stop>>>,
    /// The configs of images that are not here, by their names and platforms, and when a registry
    /// said so.
    configs: RefCell<BTreeMap<String, (Time, String)>>,
}

/// For so long, a check does not ask the registry for the same config again.
const CONFIG_STAYS: Duration = Duration::from_secs(10 * 60);

/// The right to carry out a step. Ends when it is dropped.
pub(crate) struct Turn<'a> {
    cache: &'a Cache,
    key: String,
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.cache.turns.borrow_mut().remove(&self.key);
        self.cache.changed.notify();
    }
}

/// This field in the config of an image says that it is only there for builds. Nobody should see it.
const MARK: &str = "wci.build";

fn is_hidden(image: &Image) -> bool {
    let config: Value = serde_json::from_str(&image.config).unwrap_or_default();
    config.get(MARK).is_some()
}

/// What the image store has when the engine starts.
pub(crate) struct Found {
    pub cache: Cache,
    pub images: Vec<Image>,
    /// Chrome was killed during a build, or while something was removed from the cache.
    pub unused: Vec<String>,
}

impl Cache {
    /// Finds the images of the cache among all others.
    pub fn restore(records: Vec<(String, Record)>, all: Vec<Image>) -> Found {
        let (hidden, images): (Vec<_>, Vec<_>) = all.into_iter().partition(is_hidden);
        let hidden: Vec<String> = hidden.into_iter().map(|image| image.id).collect();
        let is_there = |(_, record): &(String, Record)| match &record.content {
            Content::Layer { image, .. } => hidden.contains(image),
            Content::Volume(_) => true,
        };
        let records = records.into_iter().filter(is_there).collect();
        let cache = Cache { records: RefCell::new(records), ..Default::default() };
        let unused = hidden.iter().filter(|id| !cache.has_image(id)).cloned().collect();
        Found { cache, images, unused }
    }

    pub fn has_image(&self, id: &str) -> bool {
        let is_this = |record: &Record| match &record.content {
            Content::Layer { image, .. } => image == id,
            Content::Volume(_) => false,
        };
        self.records.borrow().values().any(is_this)
    }

    pub fn has_volume(&self, name: &str) -> bool {
        let is_this =
            |record: &Record| matches!(&record.content, Content::Volume(it) if it == name);
        self.records.borrow().values().any(is_this)
    }

    pub fn is_busy(&self, id: &str) -> bool {
        self.busy.borrow().contains_key(id)
    }

    /// Nobody can remove a record until as many calls of `release` say so.
    pub fn hold(&self, id: &str) {
        *self.busy.borrow_mut().entry(id.into()).or_default() += 1;
    }

    pub fn release(&self, id: &str) {
        if let Some(count) = self.busy.borrow_mut().get_mut(id) {
            *count -= 1;
        }
        self.busy.borrow_mut().retain(|_, count| *count > 0);
        self.changed.notify();
    }

    pub fn known_config(&self, request: &PullRequest, now: Time) -> Option<String> {
        self.configs.borrow_mut().retain(|_, (since, _)| now.since(*since) < CONFIG_STAYS);
        self.configs.borrow().get(&config_name(request)).map(|(_, config)| config.clone())
    }

    pub fn keep_config(&self, request: &PullRequest, now: Time, config: &str) {
        self.configs.borrow_mut().insert(config_name(request), (now, config.into()));
    }

    /// Waits until nobody else carries out the step with this key for the same project.
    pub async fn turn(&self, owner: &Option<String>, key: &str) -> Turn<'_> {
        let key = format!("{owner:?} {key}");
        let is_free = || self.turns.borrow_mut().insert(key.clone()).then_some(());
        self.changed.until(is_free).await;
        Turn { cache: self, key }
    }
}

/// Not everybody may see what somebody has got with a login.
fn config_name(PullRequest { name, platforms, login, owner }: &PullRequest) -> String {
    format!("{name} {} {login:?} {owner:?}", platforms.join(" "))
}

impl<H: Host> Engine<H> {
    /// Finds what an earlier build has made, but not before `since`. Takes note that somebody needed
    /// it.
    pub(super) fn cached(&self, key: &str, since: Time) -> Option<(String, Record)> {
        let mut records = self.cache.records.borrow_mut();
        let owner = self.owner();
        let fits = |(_, record): &(&String, &mut Record)| {
            record.owner == owner
                && record.created >= since
                && record.keys.iter().any(|it| it == key)
        };
        // Of several, the newest one: a build without the cache makes another one.
        let (id, record) = records.iter_mut().filter(fits).max_by_key(|(_, it)| it.created)?;
        record.used = self.now();
        record.uses += 1;
        let found = (id.clone(), record.clone());
        drop(records);
        self.warn_if_failed(self.journal.put(&format!("{RECORD}/{}", found.0), &found.1));
        Some(found)
    }

    /// Another key that leads to a record from now on.
    pub(super) fn add_key(&self, id: &str, key: &String) {
        let mut records = self.cache.records.borrow_mut();
        let Some(record) = records.get_mut(id).filter(|it| !it.keys.contains(key)) else { return };
        record.keys.push(key.clone());
        self.warn_if_failed(self.journal.put(&format!("{RECORD}/{id}"), record));
    }

    /// Remembers the layer of a step.
    pub(super) async fn remember_layer(
        &self,
        keys: Vec<String>,
        description: String,
        parents: Vec<String>,
        layer: Layer,
    ) -> Result<(String, Record)> {
        let _lock = self.cache.images.lock().await;
        let image = self.add_hidden_image("cache", std::slice::from_ref(&layer)).await?;
        self.remember(keys, description, parents, Content::Layer { layer, image })
    }

    /// Makes an image that nobody sees, and returns its ID. Another purpose means another image,
    /// even with the same layers.
    pub(super) async fn add_hidden_image(&self, purpose: &str, layers: &[Layer]) -> Result<String> {
        let digests: Vec<&str> = layers.iter().map(|layer| layer.digest.as_str()).collect();
        let config = json!({
            "architecture": self.architecture(),
            "os": "linux",
            MARK: purpose,
            "rootfs": { "type": "layers", "diff_ids": digests },
        });
        Ok(self.host.images().add_image(&config.to_string()).await.map_err(failed)?.id)
    }

    pub(super) fn remember(
        &self,
        keys: Vec<String>,
        description: String,
        parents: Vec<String>,
        content: Content,
    ) -> Result<(String, Record)> {
        // Docker's IDs are as long as this.
        let id = digest(&self.new_id())[..25].to_owned();
        let description = description.chars().take(LONGEST_DESCRIPTION).collect();
        let now = self.unique_time();
        let owner = self.owner();
        let (created, used) = (now, now);
        let record = Record { keys, description, created, used, uses: 1, parents, owner, content };
        self.save(RECORD, &id, &record)?;
        self.cache.records.borrow_mut().insert(id.clone(), record.clone());
        Ok((id, record))
    }

    async fn size_of_record(&self, sizes: &Sizes, record: &Record) -> u64 {
        match &record.content {
            Content::Layer { layer, .. } => sizes.of_layer(layer),
            Content::Volume(name) => match sizes.of(StoredKind::Volume, name) {
                Some(size) => size,
                None => self.host.runtime().volume_size(name).await.unwrap_or_default(),
            },
        }
    }

    /// The steps that whoever asks knows, by their IDs.
    pub(crate) fn steps_of_cache(&self) -> Vec<(String, Record)> {
        let records = self.cache.records.borrow();
        let known = records.iter().filter(|(_, record)| self.sees(&record.owner));
        known.map(|(id, record)| (id.clone(), record.clone())).collect()
    }

    /// Everything in the cache, the oldest first.
    pub(crate) async fn list_cache(&self, sizes: &Sizes) -> Vec<CacheRecord> {
        let mut records = self.steps_of_cache();
        records.sort_by_key(|(_, record)| record.created);
        let mut list = Vec::new();
        let mut images = BTreeSet::new();
        for (id, record) in records {
            // Steps that change nothing all have the same layer, and it is there once.
            let is_counted = match &record.content {
                Content::Layer { image, .. } => !images.insert(image.clone()),
                Content::Volume(_) => false,
            };
            let size = if is_counted { 0 } else { self.size_of_record(sizes, &record).await };
            let shared = match &record.content {
                Content::Layer { layer, .. } => {
                    self.images.borrow().iter().any(|image| image.image.layers.contains(layer))
                }
                Content::Volume(_) => false,
            };
            list.push(CacheRecord {
                parents: record.parents.clone(),
                kind: match record.content {
                    Content::Layer { .. } => "regular".into(),
                    Content::Volume(_) => "exec.cachemount".into(),
                },
                description: record.description.clone(),
                in_use: self.cache.is_busy(&id),
                shared,
                size: size as i64,
                created_at: record.created.json(),
                last_used_at: Some(record.used.json()),
                usage_count: record.uses,
                id,
            });
        }
        list
    }

    /// `docker builder prune`. Without `all`, whatever an image has anyway can stay: it takes no
    /// room of its own.
    pub(crate) async fn prune_cache(&self, query: &Query) -> Result<Response> {
        let known = [
            "until",
            "unused-for",
            "id",
            "parent",
            "type",
            "description",
            "inuse",
            "shared",
            "private",
        ];
        let filters = query.filters(&known)?;
        let reserved: Option<u64> = query.number("reserved-space")?;
        let reserved = reserved.filter(|space| *space > 0).or(query.number("keep-storage")?);
        let most: Option<u64> = query.number("max-used-space")?;
        // The first one is what somebody wants to keep in any case, the other one is a limit.
        let keep = reserved.or(most.filter(|space| *space > 0)).unwrap_or_default();

        let sizes = self.sizes_on_disk().await?;
        let mut list = self.list_cache(&sizes).await;
        let mut total: u64 = list.iter().map(|record| record.size as u64).sum();
        list.sort_by(|a, b| a.last_used_at.cmp(&b.last_used_at));
        let mut pruned = CachePruned::default();
        while keep == 0 || total > keep {
            let next = list.iter().position(|record| {
                (query.flag("all") || !record.shared)
                    && self.may_prune(record, &filters)
                    // Without the step before it, the layer of a step is of no use.
                    && !list.iter().any(|other| other.parents.contains(&record.id))
            });
            let Some(next) = next else { break };
            let record = list.remove(next);
            let Some(freed) = self.forget_record(&sizes, &record.id).await? else { continue };
            total = total.saturating_sub(freed);
            // The image keeps the layer.
            pruned.space_reclaimed += if record.shared { 0 } else { freed };
            pruned.caches_deleted.get_or_insert_default().push(record.id);
        }
        self.emit_pruned("builder", pruned.space_reclaimed);
        Ok(Response::json(200, &pruned))
    }

    fn may_prune(&self, record: &CacheRecord, filters: &Filters) -> bool {
        let is = |name: &str, value: bool| {
            filters.any(name, |text| matches!(text, "" | "1" | "true") == value)
        };
        let used = record.last_used_at.as_deref().and_then(Time::parse_date).unwrap_or_default();
        let is_old =
            |text: &str| Time::parse_relative(text, self.now()).is_some_and(|it| used < it);
        !record.in_use
            && filters.any("until", is_old)
            && filters.any("unused-for", is_old)
            && filters.matches("id", &record.id)
            && filters.matches("description", &record.description)
            && filters.any("type", |kind| kind == record.kind)
            && filters.any("parent", |id| record.parents.iter().any(|parent| parent == id))
            && is("inuse", record.in_use)
            && is("shared", record.shared)
            && is("private", !record.shared)
    }

    /// Returns how much room there is again. Nothing if a build has started to use the record in the
    /// meantime.
    async fn forget_record(&self, sizes: &Sizes, id: &str) -> Result<Option<u64>> {
        let _lock = self.cache.images.lock().await;
        if self.cache.is_busy(id) {
            return Ok(None);
        }
        let Some(record) = self.cache.records.borrow_mut().remove(id) else { return Ok(None) };
        let size = self.size_of_record(sizes, &record).await;
        self.forget(RECORD, id);
        match &record.content {
            Content::Layer { image, .. } => {
                if self.cache.has_image(image) {
                    return Ok(Some(0));
                }
                self.host.images().remove(image).await.map_err(failed)?;
            }
            Content::Volume(name) => self.host.runtime().remove_volume(name).await?,
        }
        Ok(Some(size))
    }
}
