//! Whose names images have, and who knows them.
//!
//! In Docker, whoever tags an image `node:24` decides what everybody starts under this name. Here,
//! strangers write what runs in a project, and the next project must not build on it. So a name
//! belongs to whoever has given it: a project, or a person. Only what comes from a public registry
//! under its own name is there for everybody, because each of them would get the same.
//!
//! The image store keeps the owner in front of the name: `OWNER!docker.io/library/app:latest`. An
//! owner also has a mark on each image that it has pulled, made or used: `OWNER!sha256:ID`. A project
//! sees an image if it has a name for it or this mark.

use crate::api::Result;
use crate::host::{ImageError, ImageStore, PullProgress, PullRequest};
use crate::images::{StoredImage, failed};
use crate::kept::image_key;
use crate::logins::registry::ForImage;
use crate::{Engine, Host};
use std::collections::BTreeSet;
use std::rc::Rc;
use wci_api::image_name::{ImageName, is_digest};

/// No name of an image can have it.
const SEPARATOR: char = '!';
/// The owner of what people do themselves. No project has this ID.
const PEOPLE: &str = "~";
/// Images that come with the page. Cauldron starts them, and mounts them into every environment.
const OURS: &str = "docker.io/cauldron/";
/// Cauldron gets repositories with this one, see `git.rs` in wci-environments. It would be back at the next
/// occasion, so nobody wins anything by removing it. Everybody can use and remove it like any other image.
const HELPER: &str = "docker.io/alpine/git:latest";

/// Registries that give the same image to everybody. Another one could be in a container next door.
const PUBLIC: [&str; 14] = [
    "cgr.dev",
    "docker.elastic.co",
    "docker.io",
    "gcr.io",
    "ghcr.io",
    "lscr.io",
    "mcr.microsoft.com",
    "nvcr.io",
    "public.ecr.aws",
    "quay.io",
    "registry.access.redhat.com",
    "registry.fedoraproject.org",
    "registry.gitlab.com",
    "registry.k8s.io",
];

pub(crate) fn is_public(registry: &str) -> bool {
    PUBLIC.contains(&registry)
}

/// An image that somebody wants to have from a registry.
pub(crate) struct Wanted {
    pub name: ImageName,
    pub platforms: Vec<String>,
    /// The header `X-Registry-Auth`: a login that the client has itself.
    pub login: Option<String>,
}

/// Whose name it is. `None` is for everybody.
type Owner = Option<String>;

/// The text for the image store.
fn stored(owner: &Owner, name: &str) -> String {
    owner.as_ref().map_or(name.into(), |owner| format!("{owner}{SEPARATOR}{name}"))
}

/// The owner and the name.
pub(crate) fn split(stored: &str) -> (Option<&str>, &str) {
    match stored.split_once(SEPARATOR) {
        Some((owner, name)) => (Some(owner), name),
        None => (None, stored),
    }
}

/// Whether it is only the mark of somebody who has the image.
fn is_mark(name: &str) -> bool {
    is_digest(name)
}

pub(crate) fn is_ours(name: &str) -> bool {
    name.starts_with(OURS)
}

/// Whether Cauldron needs it for itself, so that nobody has to think about it.
pub(crate) fn is_for_us(name: &str) -> bool {
    is_ours(name) || name == HELPER
}

impl<H: Host> Engine<H> {
    /// Who gets the names that somebody gives.
    fn namer(&self) -> Owner {
        Some(self.owner().unwrap_or(PEOPLE.into()))
    }

    /// Whose names count for the things of `owner`, the first one first. People never get an image
    /// of a project by its name: it could be anything.
    fn names_for(&self, owner: &Owner) -> Vec<Owner> {
        let Some(id) = owner else { return vec![Some(PEOPLE.into()), None] };
        let mut all = vec![owner.clone(), None];
        if self.asker().makes_environment {
            // People can open an image that they have made. After that, the project has it.
            all.push(Some(PEOPLE.into()));
        }
        if let Some(project) = self.projects.borrow().get(id) {
            let reach = project.reach.borrow();
            all.extend(reach.projects.iter().cloned().map(Some));
            if reach.everything {
                all.extend(self.all_namers());
            }
        }
        all
    }

    fn all_namers(&self) -> Vec<Owner> {
        let projects = self.projects.borrow();
        [PEOPLE.into()].into_iter().chain(projects.keys().cloned()).map(Some).collect()
    }

    /// Names of projects that are gone count for nobody. Their IDs never come back.
    fn is_known(&self, owner: Option<&str>) -> bool {
        owner.is_none_or(|id| id == PEOPLE || self.projects.borrow().contains_key(id))
    }

    /// Whether whoever asks knows what this owner has.
    fn knows(&self, owner: Option<&str>) -> bool {
        let Some(owner) = owner else { return true };
        self.is_known(Some(owner)) && self.sees(&Some(owner.into()))
    }

    /// The image with this name for the things of `owner`.
    pub(crate) fn image_named(&self, name: &str, owner: &Owner) -> Option<Rc<StoredImage>> {
        let owners = if is_ours(name) { vec![None] } else { self.names_for(owner) };
        self.image_with_name(name, &owners)
    }

    /// The same for somebody who only looks at it, or removes it. People can do that with the images
    /// of all projects.
    pub(crate) fn image_shown_as(&self, name: &str) -> Option<Rc<StoredImage>> {
        let image = self.image_named(name, &self.owner());
        let is_person = self.owner().is_none();
        image.or_else(|| is_person.then(|| self.image_with_name(name, &self.all_namers()))?)
    }

    fn image_with_name(&self, name: &str, owners: &[Owner]) -> Option<Rc<StoredImage>> {
        let images = self.images.borrow();
        let with = |name: String| images.iter().find(|it| it.image.names.contains(&name)).cloned();
        owners.iter().find_map(|owner| with(stored(owner, name)))
    }

    /// Whether whoever asks can use an image by its ID.
    pub(crate) fn may_use(&self, image: &StoredImage) -> bool {
        self.limit().is_none() || image.image.names.iter().any(|name| self.knows(split(name).0))
    }

    /// Whether whoever asks has this image, and not only others.
    pub(crate) fn has_image(&self, image: &StoredImage) -> bool {
        let owners = |name: &String| split(name).0.map(str::to_owned);
        self.limit().is_none()
            || image.image.names.iter().filter_map(owners).any(|it| self.knows(Some(&it)))
    }

    /// The names with a tag that whoever asks knows, without their owners.
    pub(crate) fn names_of(&self, image: &StoredImage) -> Vec<String> {
        let all = self.stored_names_of(image);
        let mut seen = BTreeSet::new();
        let names = all.iter().map(|name| split(name).1.to_owned());
        names.filter(|name| seen.insert(name.clone())).collect()
    }

    pub(crate) fn stored_names_of(&self, image: &StoredImage) -> Vec<String> {
        let names = image.image.names.iter();
        let is_theirs = |name: &&String| {
            let (owner, name) = split(name);
            !is_mark(name) && self.knows(owner)
        };
        names.filter(is_theirs).cloned().collect()
    }

    /// What `docker rmi` takes away from an image: all its names, or only `name`. What others need
    /// is still there afterwards.
    pub(crate) fn names_to_remove(&self, image: &StoredImage, name: Option<&str>) -> Vec<String> {
        let mut names = self.stored_names_of(image);
        if let Some(name) = name {
            let owners = [self.names_for(&self.owner()), self.all_namers()].concat();
            let first = owners.iter().map(|it| stored(it, name)).find(|it| names.contains(it));
            names.retain(|other| Some(other) == first.as_ref());
        }
        names
    }

    /// Whether a name for everybody has to stay, although a project does not need it any more.
    pub(crate) fn is_needed(&self, name: &str, image: &StoredImage) -> bool {
        let (owner, name) = split(name);
        if self.limit().is_none() || owner.is_some() {
            return false;
        }
        is_ours(name) || self.others_have(image)
    }

    /// Whether somebody has this image that whoever asks does not know.
    pub(crate) fn others_have(&self, image: &StoredImage) -> bool {
        let is_other = |name: &String| {
            let owner = split(name).0;
            self.is_known(owner) && !self.knows(owner)
        };
        let is_in_use = |project: &Option<String>| !self.sees(project);
        let containers = self.containers.borrow();
        image.image.names.iter().any(is_other)
            || (containers.values().map(|it| it.definition()))
                .any(|it| it.uses_image(image.id()) && is_in_use(&it.project))
    }

    /// The marks that whoever asks can take away.
    pub(crate) fn marks_of(&self, image: &StoredImage) -> Vec<String> {
        let is_theirs = |name: &&String| {
            let (owner, name) = split(name);
            is_mark(name) && (self.knows(owner) || !self.is_known(owner))
        };
        image.image.names.iter().filter(is_theirs).cloned().collect()
    }

    /// Notes that whoever asks has this image from now on.
    pub(crate) async fn mark_image(&self, image: Rc<StoredImage>) -> Result<Rc<StoredImage>> {
        let mark = stored(&self.namer(), image.id());
        self.give_name(image, mark).await
    }

    /// Gives an image a name for whoever asks. No other image of theirs has it from now on.
    pub(crate) async fn give_image_name(&self, id: &str, name: &ImageName) -> Result<()> {
        let full_name = name.to_string();
        if is_ours(&full_name) {
            let problem = format!("cannot name an image {}", name.short());
            return Err(crate::api::ApiError::forbidden(format!(
                "{problem}: these names belong to Cauldron itself. Choose another one"
            )));
        }
        let image = self.mark_image(self.image_by_id(id)?).await?;
        self.give_name(image, stored(&self.namer(), &full_name)).await?;
        Ok(())
    }

    async fn give_name(&self, image: Rc<StoredImage>, name: String) -> Result<Rc<StoredImage>> {
        if image.image.names.contains(&name) {
            return Ok(image);
        }
        self.host.images().tag(image.id(), &name).await.map_err(failed)?;
        // Something else can have changed it meanwhile.
        let mut image = self.image_by_id(image.id())?.image.clone();
        image.names.push(name);
        Ok(self.keep_image(image).0)
    }

    /// Whose name an image gets from a pull. It is for everybody only if everybody would get the
    /// same: not with a login, from a registry that anybody can start, or for another platform.
    fn puller(&self, name: &ImageName, platform: &str, login: &Option<String>) -> Owner {
        let is_usual = self.machine.platforms.first().is_some_and(|first| first == platform);
        let registry = name.repository.split('/').next().unwrap_or_default();
        let is_for_all =
            is_ours(&name.repository) || login.is_none() && is_usual && is_public(registry);
        if is_for_all { None } else { self.namer() }
    }

    pub(crate) fn pull_request(&self, wanted: &Wanted, login: Option<String>) -> PullRequest {
        let Wanted { name, platforms, .. } = wanted;
        let owner = self.puller(name, platforms.first().map_or("", String::as_str), &login);
        PullRequest { name: name.to_string(), platforms: platforms.clone(), login, owner }
    }

    /// Downloads an image, and gives it to whoever asks. Returns whether it is new. `waits` hears that
    /// somebody has to answer a question first.
    pub(crate) async fn fetch_image(
        &self,
        wanted: &Wanted,
        report: &dyn Fn(PullProgress),
        waits: &dyn Fn(String),
    ) -> Result<(Rc<StoredImage>, bool), ImageError> {
        let going = self.begin_pull(&wanted.name);
        let report = &|progress: PullProgress| {
            going.note(&progress);
            report(progress);
        };
        let given = wanted.login.clone();
        let image = ForImage { name: &wanted.name, write: false, given, is_silent: false };
        let pull = async |login| {
            let request = self.pull_request(wanted, login);
            let pulled = self.host.images().pull(&request, report).await?;
            Ok((pulled, request))
        };
        let (pulled, request) = self.with_login(image, waits, pull).await?;
        let (image, is_new) = self.keep_image(pulled);
        self.note_last_use(image_key(image.id()));
        // Their own name would hide the one that they have just pulled.
        let own = stored(&self.namer(), &request.name);
        if request.owner.is_none() && self.has_name(&own) {
            self.host.images().untag(&own).await?;
            self.forget_name(&own);
        }
        let marked = self.mark_image(image.clone()).await;
        Ok((marked.unwrap_or(image), is_new))
    }

    fn has_name(&self, name: &String) -> bool {
        self.images.borrow().iter().any(|image| image.image.names.contains(name))
    }

    fn forget_name(&self, name: &str) {
        for image in self.images.borrow_mut().iter_mut() {
            if image.image.names.iter().any(|other| other == name) {
                let mut changed = image.image.clone();
                changed.names.retain(|other| other != name);
                *image = StoredImage::new(changed);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_owner_is_in_front_of_the_name() {
        let name = "docker.io/library/app:latest";
        assert_eq!(split(&stored(&None, name)), (None, name));
        assert_eq!(split(&stored(&Some("4f".into()), name)), (Some("4f"), name));
        assert!(ImageName::parse(&stored(&Some("4f".into()), name)).is_err());
        assert!(is_ours("docker.io/cauldron/tools:latest") && !is_ours("docker.io/cauldrons/x:1"));
    }
}
