//! Images. The image store has their files, and the engine knows their names and who uses them.

use crate::api::{ApiError, JSON, Response, Result, Version};
use crate::container::Definition;
use crate::engine::find_by_prefix;
use crate::host::{Image, ImageError, ImageStore, PullProgress, PullStep};
use crate::image_file::ImageFile;
use crate::image_names::Wanted;
use crate::image_names::split;
use crate::kept;
use crate::progress::{Next, Task, failure, line, status};
use crate::push::login;
use crate::query::Query;
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::containers::GraphDriver;
use wci_api::image_name::{self, ImageName, is_digest};
use wci_api::images::{
    ImageDetails, ImageMetadata, ImageStep, ImageSummary, Progress, ProgressDetail, RemovedImage,
    RootFs,
};
use wci_api::{Time, pattern, short_id};

/// An image from the store, with its config file already read.
pub(crate) struct StoredImage {
    pub image: Image,
    pub file: ImageFile,
    /// The settings in the file, unchanged.
    settings: Map<String, Value>,
}

/// From this version on, the settings of an image only have the fields that it sets.
const WITHOUT_EMPTY_SETTINGS: Version = Version(1, 50);
/// From this version on, lists of images say how many containers use each one.
const WITH_CONTAINERS: Version = Version(1, 51);
/// What versions before that add, although it means nothing for an image.
const EMPTY_SETTINGS: &str = r#"{
    "Hostname": "", "Domainname": "", "User": "", "AttachStdin": false, "AttachStdout": false,
    "AttachStderr": false, "Tty": false, "OpenStdin": false, "StdinOnce": false, "Env": null,
    "Cmd": null, "Image": "", "Volumes": null, "WorkingDir": "", "Entrypoint": null,
    "OnBuild": null, "Labels": null
}"#;

impl StoredImage {
    pub fn new(image: Image) -> Rc<Self> {
        // If the file cannot be read, the image has no settings. It can still be removed.
        let mut all: Value = serde_json::from_str(&image.config).unwrap_or_default();
        let settings = all.get_mut("config").and_then(Value::as_object_mut).map(std::mem::take);
        let settings = settings.unwrap_or_default();
        let file = serde_json::from_str(&image.config).unwrap_or_default();
        Rc::new(StoredImage { image, file, settings })
    }

    pub fn id(&self) -> &str {
        &self.image.id
    }

    /// All layers together, in bytes.
    pub fn size(&self) -> u64 {
        self.image.layers.iter().map(|layer| layer.size).sum()
    }

    fn short_digests(&self) -> Vec<String> {
        self.image.digests.iter().map(|name| image_name::short(name)).collect()
    }

    /// Seconds since 1970.
    fn created(&self) -> i64 {
        self.creation_time().seconds() as i64
    }

    pub fn creation_time(&self) -> Time {
        Time::parse_date(&self.file.created).unwrap_or_default()
    }

    /// The names in an event about this image, together with its labels.
    pub fn event_attributes(&self, name: &str) -> impl Iterator<Item = (String, String)> {
        let labels = self.file.config.labels.clone().into_iter();
        labels.chain([("name".into(), name.into())])
    }

    /// `names` are those that whoever asks knows.
    pub fn summary(&self, names: &[String]) -> ImageSummary {
        let labels = &self.file.config.labels;
        ImageSummary {
            id: self.id().into(),
            parent_id: String::new(),
            repo_tags: short(names),
            repo_digests: self.short_digests(),
            created: self.created(),
            size: self.size() as i64,
            shared_size: -1,
            labels: (!labels.is_empty()).then(|| labels.clone()),
            containers: -1,
        }
    }

    fn details(&self, names: &[String], version: Version) -> ImageDetails {
        let mut config = Map::new();
        if version < WITHOUT_EMPTY_SETTINGS {
            config = serde_json::from_str(EMPTY_SETTINGS).expect("this is valid JSON");
        }
        config.extend(self.settings.clone());
        let file = &self.file;
        ImageDetails {
            id: self.id().into(),
            repo_tags: short(names),
            repo_digests: self.short_digests(),
            parent: String::new(),
            comment: file.history.last().map_or(String::new(), |step| step.comment.clone()),
            created: file.created.clone(),
            docker_version: String::new(),
            author: file.author.clone(),
            config,
            architecture: file.architecture.clone(),
            variant: file.variant.clone(),
            os: file.os.clone(),
            size: self.size() as i64,
            graph_driver: Some(GraphDriver {
                data: None,
                name: crate::describe::STORAGE_DRIVER.into(),
            }),
            root_fs: RootFs { kind: "layers".into(), layers: file.rootfs.diff_ids.clone() },
            metadata: ImageMetadata::default(),
        }
    }
}

fn short(names: &[String]) -> Vec<String> {
    names.iter().map(|name| image_name::short(name)).collect()
}

impl<H: Host> Engine<H> {
    /// Finds an image by its name, its ID or the start of its ID. `image_names.rs` says whose names
    /// count.
    pub(crate) fn image(&self, text: &str) -> Result<Rc<StoredImage>> {
        if let Some(found) = self.find_image(text, |name| self.image_named(name, &self.owner()))? {
            return Ok(found);
        }
        let mut message = format!("No such image: {}", with_tag(text));
        if let Ok(other) = self.image_to_show(text) {
            // People can use it as well, but on purpose.
            let id = short_id(other.id());
            message += &format!(". Only an environment has one with this name. Its ID is {id}");
        }
        Err(ApiError::not_found(message))
    }

    /// The same for somebody who only looks at it, or removes it.
    pub(crate) fn image_to_show(&self, text: &str) -> Result<Rc<StoredImage>> {
        let found = self.find_image(text, |name| self.image_shown_as(name))?;
        found.ok_or_else(|| ApiError::not_found(format!("No such image: {}", with_tag(text))))
    }

    /// For the engine itself, whoever asks.
    pub(crate) fn image_by_id(&self, id: &str) -> Result<Rc<StoredImage>> {
        let found = self.images.borrow().iter().find(|image| image.id() == id).cloned();
        found.ok_or_else(|| ApiError::not_found(format!("No such image: {id}")))
    }

    /// The same, but an image for another platform than the client's one does not count.
    pub(crate) fn image_for(&self, text: &str, platform: Option<&str>) -> Result<Rc<StoredImage>> {
        for_platform(self.image(text)?, text, platform)
    }

    fn find_image(
        &self,
        text: &str,
        named: impl Fn(&str) -> Option<Rc<StoredImage>>,
    ) -> Result<Option<Rc<StoredImage>>> {
        let images = self.images.borrow();
        let mut usable = images.iter().filter(|image| self.may_use(image));
        if is_digest(text) {
            return Ok(usable.find(|image| image.id() == text).cloned());
        }
        if let Ok(name) = ImageName::parse(text) {
            let name = name.or_latest().to_string();
            let with_digest = || usable.clone().find(|it| it.image.digests.contains(&name));
            if let Some(image) = named(&name).or_else(|| with_digest().cloned()) {
                return Ok(Some(image));
            }
        }
        let start = text.strip_prefix("sha256:").unwrap_or(text);
        let ids = usable.map(|it| (it.id().trim_start_matches("sha256:"), it));
        Ok(find_by_prefix(start, ids)?.cloned())
    }

    pub(crate) fn list_images(&self, query: &Query, version: Version) -> Result<Response> {
        let filters = query.filters(&["dangling", "label", "reference", "before", "since"])?;
        let created = |name: &str| -> Result<Option<i64>> {
            filters.get(name).first().map(|it| Ok(self.image_to_show(it)?.created())).transpose()
        };
        let (before, since) = (created("before")?, created("since")?);
        let is_asked_for = |name: &String| {
            ImageName::parse(name).is_ok_and(|name| {
                filters.any("reference", |reference| {
                    let fits = |name: &str| pattern::matches(reference, name).unwrap_or(false);
                    fits(&name.short()) || fits(name.short_repository())
                })
            })
        };
        let asks_for_names = !filters.get("reference").is_empty();
        let images = self.images.borrow();
        let mut wanted: Vec<_> = (images.iter())
            .filter(|image| self.has_image(image))
            .map(|image| (image, self.names_of(image)))
            .filter(|(image, names)| {
                filters.any("dangling", |dangling| {
                    (dangling == "true" || dangling == "1") == names.is_empty()
                }) && (!asks_for_names || names.iter().any(is_asked_for))
                    && filters.labels(&image.file.config.labels)
                    && before.is_none_or(|before| image.created() < before)
                    && since.is_none_or(|since| image.created() > since)
            })
            .collect();
        wanted.sort_by_key(|(image, _)| std::cmp::Reverse(image.created()));
        let summary = |(image, names): (&Rc<StoredImage>, Vec<String>)| {
            let containers = match version >= WITH_CONTAINERS {
                true => self.users_of_image(image.id()) as i64,
                false => -1,
            };
            ImageSummary { containers, ..image.summary(&names) }
        };
        let mut list: Vec<_> = wanted.into_iter().map(summary).collect();
        if asks_for_names {
            // An image can have others as well. Docker does not show them here.
            for image in &mut list {
                image.repo_tags.retain(is_asked_for);
                image.repo_digests.retain(is_asked_for);
            }
        }
        Ok(Response::json(200, &list))
    }

    pub(crate) fn inspect_image(
        &self,
        name: &str,
        query: &Query,
        version: Version,
    ) -> Result<Response> {
        let platform = query.platform()?;
        if platform.is_some() && query.flag("manifests") {
            return Err(ApiError::invalid(
                "conflicting options: manifests and platform options cannot both be set",
            ));
        }
        let image = for_platform(self.image_to_show(name)?, name, platform.as_deref())?;
        Ok(Response::json(200, &image.details(&self.names_of(&image), version)))
    }

    // --- Pull

    pub(crate) async fn pull(
        &self,
        query: &Query,
        headers: &BTreeMap<String, String>,
    ) -> Result<Response> {
        let name = query.text("fromImage").unwrap_or_default();
        let tag = query.text("tag").unwrap_or_default();
        let separator = if tag.contains(':') { "@" } else { ":" };
        let name = if tag.is_empty() { name.into() } else { format!("{name}{separator}{tag}") };
        let name = ImageName::parse(&name).map_err(ApiError::invalid)?;
        if name.tag.is_none() && name.digest.is_none() {
            return Err(ApiError::invalid(
                "The image needs a tag. Without one, Docker would pull every tag there is",
            ));
        }
        let name = name.or_latest();
        let platforms = match query.text("platform") {
            Some(platform) => vec![platform.into()],
            None => self.machine.platforms.clone(),
        };
        let login = login(headers);
        answer_pull(self.clone(), Wanted { name, platforms, login }).await
    }

    /// An image is in the store, and its names now belong to it. Returns whether it is new.
    pub(crate) fn keep_image(&self, image: Image) -> (Rc<StoredImage>, bool) {
        let image = StoredImage::new(image);
        let mut images = self.images.borrow_mut();
        let is_new = !images.iter().any(|other| other.id() == image.id());
        let mut updated = Vec::new();
        for other in images.drain(..).filter(|other| other.id() != image.id()) {
            let mut names = other.image.names.clone();
            names.retain(|name| !image.image.names.contains(name));
            updated.push(if names.len() == other.image.names.len() {
                other
            } else {
                StoredImage::new(Image { names, ..other.image.clone() })
            });
        }
        updated.push(image.clone());
        *images = updated;
        (image, is_new)
    }

    // --- Names and history

    pub(crate) async fn tag_image(&self, text: &str, query: &Query) -> Result<Response> {
        let image = self.image(text)?;
        let Some(repository) = query.text("repo") else { return Ok(Response::empty(200)) };
        let name = image_name(repository, query.text("tag"))?;
        self.name_image(image.id(), &name).await?;
        Ok(Response::empty(201))
    }

    /// Gives an image a name, which no other image of whoever asks has from now on.
    pub(crate) async fn name_image(&self, id: &str, name: &ImageName) -> Result<()> {
        self.give_image_name(id, name).await?;
        self.emit_image("tag", &*self.image_by_id(id)?, &name.short());
        Ok(())
    }

    /// `name` is the one that the event is about, or the ID.
    pub(crate) fn emit_image(&self, action: &str, image: &StoredImage, name: &str) {
        self.emit(&self.owner(), "image", action, image.id(), image.event_attributes(name));
    }

    /// What `docker history` shows, the newest step first.
    pub(crate) fn image_history(&self, name: &str, query: &Query) -> Result<Response> {
        let platform = query.platform()?;
        let image = for_platform(self.image_to_show(name)?, name, platform.as_deref())?;
        let mut layers = image.image.layers.iter();
        let mut steps: Vec<_> = (image.file.history.iter())
            .map(|step| ImageStep {
                id: "<missing>".into(),
                created: Time::parse_date(&step.created).unwrap_or_default().seconds() as i64,
                created_by: step.created_by.clone(),
                tags: None,
                size: match step.empty_layer {
                    true => 0,
                    false => layers.next().map_or(0, |layer| layer.size as i64),
                },
                comment: step.comment.clone(),
            })
            .collect();
        steps.reverse();
        if let Some(newest) = steps.first_mut() {
            newest.id = image.id().into();
            newest.tags = Some(short(&self.names_of(&image))).filter(|names| !names.is_empty());
        }
        Ok(Response::json(200, &steps))
    }

    // --- Remove

    pub(crate) async fn remove_image(&self, text: &str, force: bool) -> Result<Vec<RemovedImage>> {
        let image = self.image_to_show(text)?;
        let id = image.id().to_owned();
        let short = short_id(&id);
        let is_user =
            |definition: &Definition| definition.uses_image(&id) && self.sees(&definition.project);
        let users: Vec<_> = (self.containers.borrow().values())
            .filter(|container| is_user(&container.definition()))
            .cloned()
            .collect();

        // By name, or by ID?
        let name = ImageName::parse(text).ok().map(|name| name.or_latest().to_string());
        let name = name.filter(|name| self.names_of(&image).contains(name));
        let names = self.names_to_remove(&image, name.as_deref());
        let is_last = names.len() == self.stored_names_of(&image).len();
        let is_building = self.cache.is_busy(&id);
        if !force {
            if is_building && is_last {
                return Err(ApiError::conflict(format!(
                    "conflict: unable to delete {short} (must be forced) - image is being used by a build"
                )));
            }
            if let Some(user) = users.first().filter(|_| is_last) {
                let user_id = short_id(&user.id);
                return Err(ApiError::conflict(match &name {
                    Some(name) => format!(
                        "conflict: unable to remove repository reference \"{}\" (must force) - container {user_id} is using its referenced image {short}",
                        image_name::short(name)
                    ),
                    None => format!(
                        "conflict: unable to delete {short} (must be forced) - image is being used by container {user_id}"
                    ),
                }));
            }
            if name.is_none() && names.len() > 1 {
                return Err(ApiError::conflict(format!(
                    "conflict: unable to delete {short} (must be forced) - image is referenced in multiple repositories"
                )));
            }
        }

        let mut answer = Vec::new();
        // A name that others still use stays for them.
        let (needed, mut gone): (Vec<_>, Vec<_>) =
            names.iter().cloned().partition(|name| self.is_needed(name, &image));
        let is_unused = is_last && users.is_empty() && !is_building;
        if is_unused {
            gone.extend(self.marks_of(&image));
        }
        let others_have = !needed.is_empty() || self.others_have(&image);
        for name in &gone {
            self.host.images().untag(name).await.map_err(failed)?;
        }
        for name in &names {
            answer.push(RemovedImage::Untagged(image_name::short(split(name).1)));
        }
        let is_last = is_last && !others_have;
        if is_last {
            // Without a tag, nobody can use the name with the digest any more, either.
            for digest in &image.image.digests {
                self.host.images().untag(digest).await.map_err(failed)?;
                answer.push(RemovedImage::Untagged(image_name::short(digest)));
            }
        }
        // The files stay as long as a container or a build needs them, even if it does not run. After
        // that, the image can be removed by its ID.
        let is_deleted = is_last && is_unused;
        if is_deleted {
            let layers = self.host.images().remove(&id).await.map_err(failed)?;
            answer.push(RemovedImage::Deleted(id.clone()));
            answer.extend(layers.into_iter().map(RemovedImage::Deleted));
        }

        self.images.borrow_mut().retain(|other| other.id() != id);
        if !is_deleted {
            let mut rest = image.image.clone();
            rest.names.retain(|name| !gone.contains(name));
            if is_last {
                rest.digests.clear();
            }
            self.images.borrow_mut().push(StoredImage::new(rest));
        }
        if !names.is_empty() {
            self.emit_image("untag", &image, &id);
        }
        if is_deleted {
            self.forget_use(&kept::image_key(&id));
            self.emit_image("delete", &image, &id);
        }
        Ok(answer)
    }
}

/// Reads a name that somebody wants to give to an image. Without a tag, it is `latest`.
pub(crate) fn image_name(repository: &str, tag: Option<&str>) -> Result<ImageName> {
    let text = tag.map_or(repository.to_owned(), |tag| format!("{repository}:{tag}"));
    let name = ImageName::parse(&text).map_err(ApiError::invalid)?;
    if name.digest.is_some() {
        return Err(ApiError::invalid("refusing to create a tag with a digest reference"));
    }
    Ok(name.or_latest())
}

pub(crate) fn for_platform(
    image: Rc<StoredImage>,
    text: &str,
    platform: Option<&str>,
) -> Result<Rc<StoredImage>> {
    match platform.filter(|platform| !image.file.is_for(platform)) {
        None => Ok(image),
        Some(platform) => Err(ApiError::not_found(format!(
            "image with reference {text} was found but its platform ({}) does not match the specified platform ({platform})",
            image.file.platform()
        ))),
    }
}

/// Docker's message has the complete name.
fn with_tag(text: &str) -> String {
    match ImageName::parse(text) {
        Ok(name) if !is_digest(text) => name.or_latest().short(),
        _ => text.into(),
    }
}

pub(crate) fn failed(error: ImageError) -> ApiError {
    match error.clone() {
        ImageError::NotFound(message) => ApiError::not_found(message),
        ImageError::Denied(message) => ApiError::unauthorized(message),
        ImageError::Unsupported(_) => ApiError::unsupported(error.message()),
        ImageError::Failed(message) => ApiError::internal(message),
    }
}

/// Downloads an image. The status of the answer depends on what comes first: an error, or progress.
async fn answer_pull<H: Host>(engine: Engine<H>, wanted: Wanted) -> Result<Response> {
    let name = wanted.name.clone();
    let repository = name.repository.split_once('/').map_or("", |(_, path)| path);
    let start = Progress {
        id: name.tag.as_ref().or(name.digest.as_ref()).cloned(),
        ..status(format!("Pulling from {repository}"))
    };
    let pulled = name.clone();
    let mut task = Task::new(|reports| async move {
        let report = |progress: PullProgress| reports.add(message(&progress));
        let (image, is_new) =
            engine.fetch_image(&wanted, &report, &|text| reports.add(status(text))).await?;
        let attributes = image.event_attributes(pulled.short_repository());
        engine.emit(&engine.owner(), "image", "pull", &pulled.short(), attributes);
        Ok((image, is_new))
    });
    let first = match task.next().await {
        Next::Done(Err(error)) => return Err(failed(error)),
        first => first,
    };
    let rest = task.lines(Some(first), move |result| match result {
        Ok((image, is_new)) => summary(&name, &image, is_new),
        Err(error) => line(&failure(error.message())),
    });
    let body = stream::iter([line(&start)]).chain(rest).map(Ok).boxed_local();
    Ok(Response::stream(200, JSON, body))
}

/// The last lines of a pull that worked.
fn summary(name: &ImageName, image: &StoredImage, is_new: bool) -> Vec<u8> {
    let mut text = Vec::new();
    // It can have others, from other registries.
    let digests = image.image.digests.iter().filter_map(|name| name.split_once('@'));
    let digest = { digests }.find(|(repository, _)| *repository == name.repository);
    if let Some((_, digest)) = digest {
        text.extend(line(&status(format!("Digest: {digest}"))));
    }
    let what = if is_new { "Downloaded newer image" } else { "Image is up to date" };
    text.extend(line(&status(format!("Status: {what} for {}", name.short()))));
    text
}

/// News about a layer, in Docker's words.
pub(crate) fn message(news: &PullProgress) -> Progress {
    let (status, count) = match news.step {
        PullStep::Found { size } => {
            let detail = ProgressDetail { size: Some(size), ..ProgressDetail::default() };
            return layer_progress(&news.layer, "Pulling fs layer".into(), detail);
        }
        PullStep::Exists => ("Already exists", None),
        PullStep::Downloading { done, total } => ("Downloading", Some((done, total))),
        PullStep::Downloaded => ("Download complete", None),
        PullStep::Unpacking { done, total } => ("Extracting", Some((done, total))),
        PullStep::Finished => ("Pull complete", None),
    };
    let (current, total) = count.unzip();
    layer_progress(&news.layer, status.into(), ProgressDetail { current, total, size: None })
}

pub(crate) fn layer_progress(layer: &str, status: String, detail: ProgressDetail) -> Progress {
    Progress {
        status: Some(status),
        progress_detail: Some(detail),
        id: Some(short_id(layer).into()),
        ..Progress::default()
    }
}
