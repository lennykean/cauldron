//! `docker push`.

use crate::api::{ApiError, JSON, Response, Result};
use crate::host::{Image, ImageError, ImageStore, PushProgress, PushRequest, PushStep};
use crate::images::layer_progress;
use crate::logins::registry::ForImage;
use crate::progress::{Reports, Task, failure, line, status};
use crate::query::Query;
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::image_name::ImageName;
use wci_api::images::{Progress, ProgressDetail};

impl<H: Host> Engine<H> {
    /// Uploads an image under one name, or everything that has a tag in this repository.
    pub(crate) fn push_image(
        &self,
        name: &str,
        query: &Query,
        headers: &BTreeMap<String, String>,
    ) -> Result<Response> {
        // A tag in here does not count.
        let repository = ImageName::parse(name).map_err(ApiError::invalid)?;
        if repository.digest.is_some() {
            return Err(ApiError::invalid("cannot push a digest reference"));
        }
        let repository = ImageName { tag: None, ..repository };
        let platform = query.platform()?;
        let names = match query.text("tag") {
            Some(tag) => {
                let name = format!("{}:{tag}", repository.repository);
                vec![ImageName::parse(&name).map_err(ApiError::invalid)?]
            }
            None => self.names_in(&repository),
        };
        let login = login(headers);
        let start = status(format!("The push refers to repository [{}]", repository.repository));

        let engine = self.clone();
        let working = self.begin_work(format!("Pushing {}", repository.short_repository()));
        let task = Task::new(|reports| async move {
            let _working = working;
            if names.is_empty() {
                let repository = repository.short_repository();
                return Err(format!("An image does not exist locally with the tag: {repository}"));
            }
            for name in &names {
                engine.push_name(name, platform.as_deref(), login.clone(), &reports).await?;
            }
            Ok(())
        });
        let end = |result| match result {
            Ok(()) => Vec::new(),
            Err(message) => line(&failure(message)),
        };
        let body = stream::iter([line(&start)]).chain(task.lines(None, end));
        Ok(Response::stream(200, JSON, body.map(Ok).boxed_local()))
    }

    /// All names with a tag in a repository.
    fn names_in(&self, repository: &ImageName) -> Vec<ImageName> {
        let images = self.images.borrow();
        let names: BTreeSet<_> = images.iter().flat_map(|image| self.names_of(image)).collect();
        let mut names: Vec<_> = (names.iter().filter_map(|name| ImageName::parse(name).ok()))
            .filter(|name| name.repository == repository.repository)
            .collect();
        names.sort_by(|a, b| a.tag.cmp(&b.tag));
        names
    }

    async fn push_name(
        &self,
        name: &ImageName,
        platform: Option<&str>,
        login: Option<String>,
        reports: &Reports,
    ) -> Result<(), String> {
        let (full_name, short_name) = (name.to_string(), name.short());
        if self.image_named(&full_name, &self.owner()).is_none() {
            return Err(format!("tag does not exist: {short_name}"));
        }
        let image = self.image_for(&short_name, platform).map_err(|error| error.message)?;

        let id = image.id().to_owned();
        let report = |progress: PushProgress| reports.add(message(&progress));
        let push = async |login| {
            let request = PushRequest { id: id.clone(), name: full_name.clone(), login };
            self.host.images().push(&request, &report).await
        };
        let target = ForImage { name, write: true, given: login, is_silent: false };
        let pushed = self.with_login(target, &|text| reports.add(status(text)), push).await;
        let pushed = pushed.map_err(|error: ImageError| error.message())?;

        // From now on, the image also has the name with this digest. Somebody may have removed it.
        let digest = format!("{}@{}", name.repository, pushed.digest);
        if let Ok(image) = self.image_by_id(&id)
            && !image.image.digests.contains(&digest)
        {
            let digests = [&image.image.digests[..], &[digest]].concat();
            self.keep_image(Image { digests, ..image.image.clone() });
        }
        let tag = name.tag.as_deref().unwrap_or_default();
        reports.add(status(format!("{tag}: digest: {} size: {}", pushed.digest, pushed.size)));
        reports.add(Progress {
            progress_detail: Some(ProgressDetail::default()),
            aux: Some(json!({ "Tag": tag, "Digest": pushed.digest, "Size": pushed.size })),
            ..Progress::default()
        });
        let attributes = image.event_attributes(name.short_repository());
        self.emit(&self.owner(), "image", "push", &short_name, attributes);
        Ok(())
    }
}

/// Clients send `{}` in this header if the user is not signed in.
pub(crate) fn login(headers: &BTreeMap<String, String>) -> Option<String> {
    headers
        .get("x-registry-auth")
        .filter(|login| !["e30=", "e30"].contains(&login.as_str()))
        .cloned()
}

/// News about a layer, in Docker's words.
fn message(news: &PushProgress) -> Progress {
    let (status, count) = match &news.step {
        PushStep::Found => ("Preparing".into(), None),
        PushStep::Exists => ("Layer already exists".into(), None),
        PushStep::Mounted { from } => {
            (format!("Mounted from {}", from.strip_prefix("docker.io/").unwrap_or(from)), None)
        }
        PushStep::Uploading { done, total } => ("Pushing".into(), Some((*done, *total))),
        PushStep::Finished => ("Pushed".into(), None),
    };
    let (current, total) = count.unzip();
    layer_progress(&news.layer, status, ProgressDetail { current, total, size: None })
}
