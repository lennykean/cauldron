//! How the things of a project are called, and how they are found again. Docker Compose does all of
//! this in the same way, so each of us can work with the other's projects.

use crate::project::{Project, Service, Texts};
use wci_api::containers::ContainerSummary;
use wci_api::projects::Kind;

pub const PROJECT: &str = "com.docker.compose.project";
pub const SERVICE: &str = "com.docker.compose.service";
pub const HASH: &str = "com.docker.compose.config-hash";
pub const NUMBER: &str = "com.docker.compose.container-number";
pub const VOLUME: &str = "com.docker.compose.volume";
pub const NETWORK: &str = "com.docker.compose.network";
pub const FOLDER: &str = "com.docker.compose.project.working_dir";
pub const FILES: &str = "com.docker.compose.project.config_files";
pub const ENVIRONMENT_FILE: &str = "com.docker.compose.project.environment_file";
/// `True` for a container that `run` has made.
pub const ONE_OFF: &str = "com.docker.compose.oneoff";
/// The random part in the name of such a container.
pub const SLUG: &str = "com.docker.compose.slug";
/// The ID of the image when the container was created.
pub const IMAGE: &str = "com.docker.compose.image";
/// The same for images that are mounted: `target=ID`, with commas in between.
pub const IMAGE_VOLUMES: &str = "com.docker.compose.image-volume-digest";
pub const DEPENDS_ON: &str = "com.docker.compose.depends_on";
pub const VERSION: &str = "com.docker.compose.version";
/// The container that this one has replaced.
pub const REPLACE: &str = "com.docker.compose.replace";
pub const HOOK: &str = "com.docker.compose.hook";
pub const HOOK_INDEX: &str = "com.docker.compose.hook-index";
/// Set by an engine that knows jobs.
pub const JOB_RUN: &str = "com.docker.job.id";

/// The Docker Compose that we do the same as.
pub const OUR_VERSION: &str = "5.8.1";

/// The value of [`HOOK`] for a container that runs a `pre_start` hook.
pub const PRE_START: &str = "pre_start";

/// Labels that something has to have, for the lists of a Docker. An empty value fits every value.
pub type Filters = Vec<(&'static str, String)>;

/// Finds everything that belongs to a project.
pub fn of_project(project: &str) -> Filters {
    vec![(PROJECT, project.into())]
}

/// Finds the containers of a project, without those that run hooks.
pub fn containers_of(project: &str) -> Filters {
    vec![(PROJECT, project.into()), (HASH, String::new())]
}

/// The same for one service.
pub fn containers_of_service(project: &str, service: &str) -> Filters {
    vec![(PROJECT, project.into()), (HASH, String::new()), (SERVICE, service.into())]
}

/// The labels of every container of a service, besides those from the files.
pub fn of_service(project: &Project, service: &str, is_one_off: bool) -> Texts {
    let mut labels = Texts::from([
        (PROJECT.into(), project.name.clone()),
        (SERVICE.into(), service.into()),
        (VERSION.into(), OUR_VERSION.into()),
        (FOLDER.into(), project.folder.clone()),
        (FILES.into(), project.files.join(",")),
        (ONE_OFF.into(), if is_one_off { "True" } else { "False" }.into()),
    ]);
    if !project.env_files.is_empty() {
        labels.insert(ENVIRONMENT_FILE.into(), project.env_files.join(","));
    }
    labels
}

impl Project {
    /// The name of a container of a service. Numbers start at 1.
    pub fn container_name(&self, name: &str, service: &Service, number: u32) -> String {
        if service.container_name.is_empty() {
            self.usual_name(name, &number.to_string())
        } else {
            service.container_name.clone()
        }
    }

    pub fn usual_name(&self, service: &str, last: &str) -> String {
        let separator = self.separator();
        format!("{}{separator}{service}{separator}{last}", self.name)
    }

    /// The name of the container that runs a `pre_start` hook.
    pub fn hook_name(&self, service: &str, index: usize) -> String {
        self.usual_name(service, &format!("{PRE_START}{}{index}", self.separator()))
    }
}

/// Something that progress is shown for: a line on the screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub kind: Kind,
    pub name: String,
    pub service: Option<String>,
}

impl Row {
    pub fn new(kind: Kind, name: impl Into<String>) -> Row {
        Row { kind, name: name.into(), service: None }
    }

    pub fn container(name: impl Into<String>, service: &str) -> Row {
        let service = Some(service.to_string()).filter(|service| !service.is_empty());
        Row { service, ..Row::new(Kind::Container, name) }
    }

    /// As Docker Compose writes it.
    pub fn id(&self) -> String {
        match self.kind {
            Kind::Container => format!("Container {}", self.name),
            Kind::Network => format!("Network {}", self.name),
            Kind::Volume => format!("Volume {}", self.name),
            Kind::Image => format!("Image {}", self.name),
            Kind::Layer | Kind::Project => self.name.clone(),
        }
    }
}

/// What the labels and names of a container say.
pub trait Labelled {
    fn label(&self, name: &str) -> &str;
    /// Without the slash.
    fn name(&self) -> String;
    fn state_name(&self) -> &'static str;

    fn service(&self) -> &str {
        self.label(SERVICE)
    }

    /// 0 if it has none.
    fn number(&self) -> u32 {
        self.label(NUMBER).parse().unwrap_or(0)
    }

    fn is_one_off(&self) -> bool {
        self.label(ONE_OFF) == "True"
    }

    fn is_hook(&self) -> bool {
        !self.label(HOOK).is_empty()
    }

    fn row(&self) -> Row {
        Row::container(self.name(), self.service())
    }

    /// Without the project in front, if it has the name that containers usually get.
    fn short_name(&self) -> String {
        let (project, service) = (self.label(PROJECT), self.service());
        let name = self.name();
        let is_usual = ["-", "_"]
            .iter()
            .any(|separator| name == [project, service, self.label(NUMBER)].join(separator));
        if is_usual { name[project.len() + 1..].into() } else { name }
    }
}

impl Labelled for ContainerSummary {
    fn label(&self, name: &str) -> &str {
        self.labels.get(name).map_or("", String::as_str)
    }

    /// The other names belong to links.
    fn name(&self) -> String {
        let own = self.names.iter().find(|name| name.rfind('/') == Some(0));
        match own.or(self.names.first()) {
            Some(name) => name.trim_start_matches('/').into(),
            // This happens while a container is removed.
            None => wci_api::short_id(&self.id).into(),
        }
    }

    fn state_name(&self) -> &'static str {
        self.state.name()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn container(names: &[&str], labels: &[(&str, &str)]) -> ContainerSummary {
        ContainerSummary {
            id: "0123456789abcdef".into(),
            names: names.iter().map(|name| name.to_string()).collect(),
            labels: labels
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
            ..ContainerSummary::default()
        }
    }

    #[test]
    fn finds_the_name_of_a_container() {
        assert_eq!(container(&["/other/web", "/p-web-1"], &[]).name(), "p-web-1");
        assert_eq!(container(&["/other/web"], &[]).name(), "other/web");
        assert_eq!(container(&[], &[]).name(), "0123456789ab");
    }

    #[test]
    fn leaves_out_the_project_in_usual_names() {
        let labels = [(PROJECT, "p"), (SERVICE, "web"), (NUMBER, "1")];
        assert_eq!(container(&["/p-web-1"], &labels).short_name(), "web-1");
        assert_eq!(container(&["/custom"], &labels).short_name(), "custom");
    }
}
