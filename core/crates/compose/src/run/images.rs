//! Makes sure that the images of a project are there, and finds out which ones they are.

use super::build;
use super::labels::{self, Labelled, Row};
use super::plan::ServiceLabels;
use super::report::Context;
use super::up::Creation;
use crate::docker::{Image, Result, cause, failure, is_missing};
use crate::go::duration;
use crate::go::size;
use crate::project::{Project, Service};
use futures::future::join_all;
use futures::stream::{self, StreamExt};
use std::collections::{BTreeMap, BTreeSet};
use wci_api::projects::{Kind, Progress, Status, What};
use wci_api::{Time, images};

/// When an image has to be downloaded, although nobody has asked for that.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    Always,
    Never,
    Missing,
    /// If it is older than this many nanoseconds.
    Older(i64),
    Build,
}

/// An image that is there.
#[derive(Clone, Debug)]
pub struct Local {
    image: Image,
    /// What makes it different from others: this changes if its contents change.
    digest: String,
}

impl Local {
    /// The digest for the platform of a service. It can be empty.
    fn digest_on(&self, platform: &str) -> String {
        self.image.digest_for(platform).unwrap_or_else(|| self.digest.clone())
    }
}

/// The images that are there, by the names in the project.
pub type Locals = BTreeMap<String, Local>;

/// An image that somebody needs.
#[derive(Clone, Debug)]
pub struct Need {
    pub image: String,
    pub platform: String,
    pub service: String,
    /// Whether it does not matter if the image cannot be downloaded.
    pub can_be_built: bool,
}

impl Need {
    /// The platform can be empty. Then it is the default one.
    pub fn new(project: &Project, service: &str, image: &str, platform: &str) -> Need {
        let default = project.environment.get("DOCKER_DEFAULT_PLATFORM");
        let platform = match platform {
            "" => default.cloned().unwrap_or_default(),
            platform => platform.into(),
        };
        Need { image: image.into(), platform, service: service.into(), can_be_built: false }
    }

    /// An image that belongs to no project.
    pub fn named(image: &str) -> Need {
        let (platform, service) = Default::default();
        Need { image: image.into(), platform, service, can_be_built: false }
    }

    pub fn row(&self) -> Row {
        let service = Some(self.service.clone()).filter(|service| !service.is_empty());
        Row { service, ..Row::new(Kind::Image, &self.image) }
    }
}

/// The images of a project, before anything else happens.
pub struct Images {
    /// They say from which images the containers are.
    pub labels: ServiceLabels,
    /// What is still missing. That only happens if services can start early.
    pub later: Later,
}

/// Images that only new containers wait for.
#[derive(Clone, Debug, Default)]
pub struct Later {
    pub downloads: Vec<Need>,
    /// The services whose images have to be built. No group has anything to do with the others.
    pub builds: Vec<BTreeSet<String>>,
}

/// Downloads or builds what is missing.
pub async fn prepare(
    context: &Context,
    project: &mut Project,
    creation: &Creation,
) -> Result<Images> {
    for (name, service) in &project.services {
        if service.container.image.is_empty() && service.workload.build.is_none() {
            return Err(failure(format!(
                "invalid service {name:?}. Must specify either image or build"
            )));
        }
    }
    let platform = default_platform(context).await?;
    let mut locals = find(context, project, &platform).await?;
    let needs = missing(project, &locals, context.docker.now())?;
    // Which images can come while other services start already. If a service has containers, its
    // image says whether they can stay.
    let old = match creation.is_early {
        true => services_with_containers(context, project).await?,
        false => BTreeSet::new(),
    };
    let can_wait = |image: &str| creation.is_early && !is_first(project, &old, image);
    let (downloads, needs) =
        needs.into_iter().partition(|need: &Need| !need.can_be_built && can_wait(&need.image));
    let mut later = Later { downloads, builds: Vec::new() };
    let pulled = pull_all(context, &needs, creation.is_quiet).await?;
    let mut new: BTreeSet<String> = pulled.into_iter().collect();
    if !creation.never_builds {
        let is_there = |image: &str| {
            let comes = later.downloads.iter().any(|need| need.image == image);
            comes || locals.contains_key(image) || new.contains(image)
        };
        let mut names = build::needed(project, is_there);
        if creation.is_early {
            let all_can_wait = |group: &BTreeSet<String>| {
                build::images_of(project, group).iter().all(|image| can_wait(image))
            };
            let groups = build::groups(project, &names)?.into_iter();
            let (builds, first): (Vec<_>, Vec<_>) = groups.partition(all_can_wait);
            later.builds = builds;
            names = first.into_iter().flatten().collect();
        }
        if !names.is_empty() {
            build::build(context, project, &names, &build::Options::default()).await?;
            new.extend(build::images_of(project, &names));
        }
    }
    locals.extend(inspect(context, new, &platform).await?);

    let mut labels = ServiceLabels::new();
    let names: Vec<String> = project.services.keys().cloned().collect();
    for name in names {
        let own = labels.entry(name.clone()).or_default();
        let service = &project.services[&name];
        if let Some(local) = locals.get(&project.image_of(&name, &service.container)) {
            own.insert(labels::IMAGE.into(), local.digest_on(&service.container.platform));
        }
        let digests = resolve_volumes(project, &name, &locals);
        if !digests.is_empty() {
            own.insert(labels::IMAGE_VOLUMES.into(), digests.join(","));
        }
    }
    Ok(Images { labels, later })
}

async fn services_with_containers(
    context: &Context,
    project: &Project,
) -> Result<BTreeSet<String>> {
    let containers = context.docker.containers(&labels::containers_of(&project.name), true).await?;
    Ok(containers.iter().map(|container| container.service().to_string()).collect())
}

/// Whether nobody can plan anything without this image, because `old` services have it, or because
/// it is a volume.
fn is_first(project: &Project, old: &BTreeSet<String>, image: &str) -> bool {
    let is_image = |name: &str| {
        let service = project.services.get(name);
        name == image || service.is_some_and(|it| project.image_of(name, &it.container) == image)
    };
    project.services.iter().any(|(name, service)| {
        let mut volumes = service.container.volumes.iter();
        (old.contains(name) && uses(project, name, service, image))
            || volumes.any(|volume| volume.kind == "image" && is_image(&volume.source))
    })
}

/// Whether the containers of a service or its hooks have this image.
pub fn uses(project: &Project, name: &str, service: &Service, image: &str) -> bool {
    let own = project.image_of(name, &service.container);
    own == image || other_images(service, &own).contains(&image)
}

/// The labels of the services that have waited for these images.
pub async fn labels_of(
    context: &Context,
    project: &Project,
    images: BTreeSet<String>,
) -> Result<ServiceLabels> {
    let platform = default_platform(context).await?;
    let locals = inspect(context, images, &platform).await?;
    let labels = project.services.iter().filter_map(|(name, service)| {
        let local = locals.get(&project.image_of(name, &service.container))?;
        let digest = local.digest_on(&service.container.platform);
        Some((name.clone(), [(labels::IMAGE.to_string(), digest)].into()))
    });
    Ok(labels.collect())
}

/// Volumes can be images, and those can be the ones of other services. A Docker wants their names.
fn resolve_volumes(project: &mut Project, name: &str, locals: &Locals) -> Vec<String> {
    let prefix = project.start_of_images();
    let service = project.services.get_mut(name).expect("the names are those of services");
    let mut digests = Vec::new();
    for volume in service.container.volumes.iter_mut().filter(|volume| volume.kind == "image") {
        let of_service = format!("{prefix}{}", volume.source);
        let found = [volume.source.clone(), of_service].into_iter().find_map(|image| {
            let local = locals.get(&image)?;
            Some((image, local.digest.clone()))
        });
        if let Some((image, digest)) = found {
            volume.source = image;
            digests.push(format!("{}={digest}", volume.target));
        }
    }
    digests.sort();
    digests
}

pub async fn default_platform(context: &Context) -> Result<String> {
    let version = context.docker.version().await?;
    Ok(format!("{}/{}", version.os, version.arch))
}

/// The images of a service that are not its own one.
pub fn other_images<'s>(service: &'s Service, own: &str) -> Vec<&'s str> {
    let hooks = service.pre_start.iter().map(|hook| hook.container.image.as_str());
    hooks.filter(|image| !image.is_empty() && *image != own).collect()
}

/// Looks up all images of the project.
pub async fn find(context: &Context, project: &Project, platform: &str) -> Result<Locals> {
    let mut names = BTreeSet::new();
    for (name, service) in &project.services {
        let own = project.image_of(name, &service.container);
        names.extend(other_images(service, &own).into_iter().map(str::to_owned));
        names.insert(own);
        let volumes = service.container.volumes.iter().filter(|volume| volume.kind == "image");
        names.extend(volumes.map(|volume| volume.source.clone()));
    }
    let mut locals = inspect(context, names, platform).await?;
    // An image for another platform is as good as none.
    for (name, service) in &project.services {
        let wanted = &service.container.platform;
        let image = project.image_of(name, &service.container);
        if !wanted.is_empty()
            && locals.get(&image).is_some_and(|local| local.image.digest_for(wanted).is_none())
        {
            locals.remove(&image);
        }
    }
    Ok(locals)
}

async fn inspect(context: &Context, names: BTreeSet<String>, platform: &str) -> Result<Locals> {
    let found = join_all(names.iter().map(|name| context.docker.image(name))).await;
    let mut locals = Locals::new();
    for (name, result) in names.iter().zip(found) {
        match result {
            Ok(image) => {
                let digest = image.digest_for(platform);
                let digest = digest.unwrap_or_else(|| image.only_digest());
                locals.insert(name.clone(), Local { image, digest });
            }
            Err(error) if is_missing(&error) => {}
            Err(mut error) => {
                error.message = format!("unable to get image '{name}': {}", error.message);
                return Err(error);
            }
        }
    }
    Ok(locals)
}

impl Policy {
    pub fn parse(text: &str) -> Result<Policy> {
        const DAY: i64 = 24 * 60 * 60 * 1_000_000_000;
        Ok(match text {
            "always" => Policy::Always,
            "never" => Policy::Never,
            "" | "missing" | "if_not_present" => Policy::Missing,
            "build" => Policy::Build,
            "refresh" => Policy::Older(0),
            "daily" => Policy::Older(DAY),
            "weekly" => Policy::Older(7 * DAY),
            other => {
                let age = other.strip_prefix("every_").map(duration::parse);
                match age {
                    Some(Ok(age)) => Policy::Older(age),
                    Some(Err(message)) => return Err(failure(message)),
                    None => return Err(failure(format!("invalid pull_policy {other:?}"))),
                }
            }
        })
    }

    pub fn needs_download(self, local: Option<&Local>, now: Time) -> bool {
        match self {
            Policy::Always => true,
            Policy::Never | Policy::Build => false,
            Policy::Missing => local.is_none(),
            Policy::Older(age) => local.is_none_or(|local| {
                let tagged = local.image.details.metadata.last_tag_time.0;
                now.0 > tagged.saturating_add_signed(age)
            }),
        }
    }
}

/// What has to be downloaded before the project can run.
fn missing(project: &Project, locals: &Locals, now: Time) -> Result<Vec<Need>> {
    let mut needs: Vec<Need> = Vec::new();
    let mut add = |image: &str, platform: &str, name: &str| {
        let need = Need::new(project, name, image, platform);
        // Services can have the same image, but for different platforms.
        let is_known = |it: &Need| it.image == image && it.platform == need.platform;
        if !needs.iter().any(is_known) {
            needs.push(Need { can_be_built: can_be_built(project, image), ..need });
        }
    };
    for (name, service) in &project.services {
        let policy = Policy::parse(&service.container.pull_policy)?;
        let image = &service.container.image;
        if !image.is_empty() && policy.needs_download(locals.get(image), now) {
            add(image, &service.container.platform, name);
        }
        for volume in service.container.volumes.iter().filter(|volume| volume.kind == "image") {
            let is_service = project.services.contains_key(&volume.source);
            if !is_service && !locals.contains_key(&volume.source) {
                add(&volume.source, "", name);
            }
        }
        // Nobody can build the image of a hook.
        let policy = if policy == Policy::Build { Policy::Missing } else { policy };
        for image in other_images(service, &project.image_of(name, &service.container)) {
            if policy.needs_download(locals.get(image), now) {
                add(image, "", name);
            }
        }
    }
    Ok(needs)
}

fn can_be_built(project: &Project, image: &str) -> bool {
    let services = project.services.values();
    let mut same = services.filter(|service| service.container.image == image);
    same.any(|service| service.workload.build.is_some())
}

/// Returns the images that have arrived.
async fn pull_all(context: &Context, needs: &[Need], is_quiet: bool) -> Result<Vec<String>> {
    let pulls = needs.iter().map(|need| async move {
        match pull(context, need, is_quiet).await {
            Ok(()) => Ok(Some(need.image.clone())),
            Err(_) if need.can_be_built => Ok(None),
            Err(error) => Err(error),
        }
    });
    let mut pulls = stream::iter(pulls).buffer_unordered(context.parallel.min(needs.len()).max(1));
    let mut pulled = Vec::new();
    while let Some(result) = pulls.next().await {
        pulled.extend(result?);
    }
    Ok(pulled)
}

pub async fn pull(context: &Context, need: &Need, is_quiet: bool) -> Result<()> {
    let row = need.row();
    context.working(&row, "Pulling");
    let result = download(context, need, &row, is_quiet).await;
    match &result {
        Ok(()) => context.done(&row, "Pulled"),
        Err(error) if need.can_be_built => {
            context.show(&row, Status::Warning, cause(error));
        }
        Err(error) => context.error(&row, cause(error)),
    }
    result
}

async fn download(context: &Context, need: &Need, row: &Row, is_quiet: bool) -> Result<()> {
    let (repository, tag) = split_name(&need.image);
    let mut lines = context.docker.pull(repository, tag, &platform(&need.platform)).await?;
    while let Some(line) = lines.next().await {
        let line = line?;
        if let Some(message) = line.error_detail.map(|error| error.message).or(line.error) {
            return Err(failure(message));
        }
        if let (Some(id), Some(detail), false) = (line.id, line.progress_detail, is_quiet) {
            let text = line.status.unwrap_or_default();
            context.tell(What::Progress(layer(row, id, text, detail)));
        }
    }
    Ok(())
}

/// How far a layer is.
fn layer(image: &Row, id: String, text: String, detail: images::ProgressDetail) -> Progress {
    let (current, total) = (detail.current.unwrap_or(0), detail.total.unwrap_or(0));
    let is_done = ["Download complete", "Already exists", "Pull complete"].contains(&text.as_str())
        || text.contains("Image is up to date")
        || text.contains("Downloaded newer image");
    let moves = ["Downloading", "Extracting", "Verifying Checksum"].contains(&text.as_str());
    let percent = match (is_done, moves) {
        (true, _) => 100,
        (false, true) if total > 0 => u32::try_from(current * 100 / total).unwrap_or(0).min(100),
        _ => 0,
    };
    Progress {
        name: id.clone(),
        id,
        parent: Some(image.id()),
        kind: Kind::Layer,
        service: image.service.clone(),
        status: if is_done { Status::Done } else { Status::Working },
        text,
        details: Some(size::for_people(current)),
        current: moves.then_some(current),
        total: moves.then_some(total),
        percent: Some(percent),
        ..Progress::default()
    }
}

/// The repository, and the tag or digest.
fn split_name(image: &str) -> (&str, &str) {
    if let Some((repository, digest)) = image.split_once('@') {
        // A tag next to the digest means nothing.
        return (split_name(repository).0, digest);
    }
    let name = image.rfind('/').map_or(0, |slash| slash + 1);
    match image[name..].rfind(':') {
        Some(colon) => (&image[..name + colon], &image[name + colon + 1..]),
        None => (image, "latest"),
    }
}

/// Whether a name has the tag `latest`, or none.
pub fn is_latest(image: &str) -> bool {
    split_name(image).1 == "latest"
}

/// The parts of a name as people write them. Both are empty for the ID of an image, and a digest is
/// no tag.
pub fn repository_and_tag(image: &str) -> (String, String) {
    if image.starts_with("sha256:") {
        return Default::default();
    }
    let name = familiar(image);
    match split_name(&name) {
        (repository, digest) if name.contains('@') || digest.is_empty() => {
            (repository.into(), String::new())
        }
        (repository, tag) => (repository.into(), tag.into()),
    }
}

/// The name of an image as people write it, and always with a tag.
pub fn familiar(image: &str) -> String {
    let short = ["docker.io/library/", "docker.io/", "index.docker.io/library/"]
        .iter()
        .find_map(|prefix| image.strip_prefix(prefix))
        .unwrap_or(image);
    let name = short.rsplit('/').next().unwrap_or(short);
    if name.contains([':', '@']) { short.into() } else { format!("{short}:latest") }
}

/// Docker always wants the operating system, too.
pub fn platform(text: &str) -> String {
    if text.is_empty() || text.contains('/') { text.into() } else { format!("linux/{text}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_names_of_images() {
        for (image, repository, tag) in [
            ("nginx", "nginx", "latest"),
            ("nginx:1.27", "nginx", "1.27"),
            ("localhost:5000/a/b", "localhost:5000/a/b", "latest"),
            ("localhost:5000/a/b:c", "localhost:5000/a/b", "c"),
            ("a:b@sha256:12", "a", "sha256:12"),
        ] {
            assert_eq!(split_name(image), (repository, tag), "{image}");
        }
    }

    #[test]
    fn writes_names_as_people_do() {
        assert_eq!(familiar("docker.io/library/nginx"), "nginx:latest");
        assert_eq!(familiar("docker.io/a/b:c"), "a/b:c");
        assert_eq!(familiar("localhost:5000/a"), "localhost:5000/a:latest");
        assert_eq!(familiar("a@sha256:12"), "a@sha256:12");
    }

    #[test]
    fn has_no_tag_for_ids_and_digests() {
        let parts = |image: &str| repository_and_tag(image);
        assert_eq!(parts("docker.io/library/nginx"), ("nginx".into(), "latest".into()));
        assert_eq!(parts("localhost:5000/a:b"), ("localhost:5000/a".into(), "b".into()));
        assert_eq!(parts("a:b@sha256:12"), ("a".into(), String::new()));
        assert_eq!(parts("sha256:12"), (String::new(), String::new()));
    }

    #[test]
    fn reads_policies() {
        assert_eq!(Policy::parse("").unwrap(), Policy::Missing);
        assert_eq!(Policy::parse("every_12h").unwrap(), Policy::Older(12 * 3_600_000_000_000));
        assert!(Policy::parse("sometimes").is_err());
    }
}
