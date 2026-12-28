//! Creates the networks, volumes and containers of a project.

use super::inject::inject;
use super::labels::{self, Labelled, Row};
use super::mounts::{Inherited, mounts};
use super::plan::ServiceLabels;
use super::report::Context;
use super::settings::{self, Security, Wanted};
use super::state::Found;
use super::{images, share};
use crate::docker::{Result, failure, is_conflict};
use crate::load::seccomp_file;
use crate::project::{Project, Service, Texts};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use wci_api::containers::{ContainerSummary, SummaryNetworks};
use wci_api::projects::{Kind, Status};

/// The containers of a project, by service.
pub type Containers = BTreeMap<String, Vec<Found>>;

/// Creates things for one project.
#[derive(Clone, Copy)]
pub struct Creator<'a> {
    pub context: &'a Context,
    pub project: &'a Project,
    /// Those of services whose images are still on the way come later.
    pub labels: &'a RefCell<ServiceLabels>,
}

/// What is special about a container.
#[derive(Clone, Debug, Default)]
pub struct Purpose {
    pub name: String,
    /// 0 if it has none.
    pub number: u32,
    /// Besides the ones of its service.
    pub labels: Texts,
    pub is_one_off: bool,
    pub has_input: bool,
    pub removes_itself: bool,
    pub has_aliases: bool,
}

impl Creator<'_> {
    pub async fn network(&self, key: &str) -> Result<()> {
        let network = &self.project.networks[key];
        let settings = settings::network(&self.project.name, key, network)?;
        let docker = &self.context.docker;
        match docker.create_network(&settings).await {
            Ok(_) => Ok(()),
            // Somebody was faster, unless the name belongs to another project of Cauldron.
            Err(error) if is_conflict(&error) && docker.network(&network.name).await.is_ok() => {
                Ok(())
            }
            Err(mut error) => {
                error.message =
                    format!("failed to create network {}: {}", network.name, error.message);
                Err(error)
            }
        }
    }

    pub async fn volume(&self, key: &str) -> Result<()> {
        let settings = settings::volume(&self.project.name, key, &self.project.volumes[key]);
        self.context.docker.create_volume(&settings).await.map(drop)
    }

    /// Creates a container for a service, with the anonymous volumes of another one.
    pub async fn container(
        &self,
        name: &str,
        service: &Service,
        purpose: Purpose,
        inherits: Option<&Found>,
        containers: &Containers,
    ) -> Result<Found> {
        let mut service = service.clone();
        share::resolve(&mut service, containers)?;
        let mut labels = service.container.labels.clone();
        labels.extend(labels::of_service(self.project, name, purpose.is_one_off));
        labels.extend(self.labels.borrow().get(name).cloned().unwrap_or_default());
        labels.extend(purpose.labels.clone());
        labels.insert(labels::HASH.into(), service.hash());
        if purpose.number > 0 {
            labels.insert(labels::NUMBER.into(), purpose.number.to_string());
        }
        labels.insert(labels::DEPENDS_ON.into(), settings::dependencies(&service));
        self.create(name, &service, purpose, labels, inherits, containers).await
    }

    /// Creates the container that runs a `pre_start` hook. It has the volumes of `target`.
    pub async fn hook(&self, name: &str, index: usize, containers: &Containers) -> Result<()> {
        let project = self.project;
        let service = &project.services[name];
        let target = containers.get(name).into_iter().flatten().min_by_key(|it| it.number());
        let target = target.ok_or_else(|| {
            failure(format!("internal: no {name:?} container to attach pre_start hook {index} to"))
        })?;
        let mut container = service.pre_start[index].container.clone();
        if container.image.is_empty() {
            container.image = project.image_of(name, &service.container);
        }
        let mut hook = Service { container, ..Service::default() };
        share::resolve(&mut hook, containers)?;
        hook.container.volumes_from.push(target.id.clone());
        let mut labels = hook.container.labels.clone();
        labels.extend([
            (labels::PROJECT.into(), project.name.clone()),
            (labels::SERVICE.into(), name.into()),
            (labels::VERSION.into(), labels::OUR_VERSION.into()),
            (labels::HOOK.into(), labels::PRE_START.into()),
            (labels::HOOK_INDEX.into(), index.to_string()),
        ]);
        let purpose = Purpose {
            name: project.hook_name(name, index),
            has_aliases: true,
            ..Purpose::default()
        };
        self.create(name, &hook, purpose, labels, None, containers).await.map(drop)
    }

    async fn create(
        &self,
        name: &str,
        service: &Service,
        purpose: Purpose,
        labels: Texts,
        inherits: Option<&Found>,
        containers: &Containers,
    ) -> Result<Found> {
        let docker = &self.context.docker;
        let project = self.project;
        let mut links = share::links(project, service, purpose.number, containers);
        // In these networks, containers have no names for each other.
        let mode = service.container.network_mode.as_str();
        if purpose.is_one_off && !["bridge", "default", "none"].contains(&mode) {
            links.extend(share::links_to_own(project, name, containers));
        }
        let inherited = match inherits {
            Some(old) => self.inherited(old).await?,
            None => Inherited::default(),
        };
        let wanted = Wanted {
            project,
            name,
            service,
            number: purpose.number,
            labels,
            has_input: purpose.has_input,
            removes_itself: purpose.removes_itself,
            has_aliases: purpose.has_aliases,
            links,
            mounts: mounts(project, service, &inherited)?,
            security: security(project, service)?,
        };
        let settings = self.checked(wanted.settings()?).await?;
        let default = project.environment.get("DOCKER_DEFAULT_PLATFORM").map(String::as_str);
        let platform = match service.container.platform.as_str() {
            "" => default.unwrap_or_default(),
            platform => platform,
        };
        let platform = images::platform(platform);
        let created = docker.create_container(&purpose.name, &platform, &settings).await?;
        for warning in created.warnings {
            let row = Row { service: Some(name.into()), ..Row::new(Kind::Project, name) };
            self.context.show(&row, Status::Warning, warning);
        }
        let details = docker.container(&created.id).await?;
        Ok(Rc::new(ContainerSummary {
            id: details.id,
            names: vec![details.name],
            labels: details.config.labels,
            network_settings: SummaryNetworks { networks: details.network_settings.networks },
            ..ContainerSummary::default()
        }))
    }

    /// The volumes of a container that will be replaced.
    async fn inherited(&self, old: &Found) -> Result<Inherited> {
        let image = self.context.docker.image(&old.image).await;
        let config = image.map(|image| image.details.config).unwrap_or_default();
        let volumes = config.get("Volumes").and_then(Value::as_object);
        let image_volumes: BTreeSet<String> =
            volumes.into_iter().flat_map(|volumes| volumes.keys().cloned()).collect();
        Ok(Inherited { mounts: old.mounts.clone(), image_volumes })
    }

    /// Refuses what an old Docker would ignore.
    async fn checked(&self, settings: Value) -> Result<Value> {
        let has_umask = !settings["HostConfig"]["Umask"].is_null();
        let endpoints = settings["NetworkingConfig"]["EndpointsConfig"].as_object();
        let has_interface = endpoints
            .into_iter()
            .flatten()
            .any(|(_, endpoint)| !endpoint["DriverOpts"][settings::INTERFACE_NAME].is_null());
        for (is_used, name, needed) in
            [(has_umask, "umask", (1, 56)), (has_interface, "interface_name", (1, 49))]
        {
            if is_used && self.context.docker.api_version().await? < needed {
                return Err(failure(format!(
                    "{name} requires a Docker with API version {}.{} or later",
                    needed.0, needed.1
                )));
            }
        }
        Ok(settings)
    }
}

fn security(project: &Project, service: &Service) -> Result<Security> {
    let mut security = Security::default();
    for option in &service.container.security_opt {
        if option == "systempaths=unconfined" {
            security.shows_system_paths = true;
        } else if option != "no-new-privileges" && !option.contains(['=', ':']) {
            return Err(failure(format!("invalid security-opt: {option:?}")));
        } else if let Some(file) = seccomp_file(option) {
            let profile = project.seccomp.get(file).ok_or_else(|| {
                failure(format!("opening seccomp profile ({file}) failed: open {file}"))
            })?;
            security.options.push(format!("seccomp={profile}"));
        } else {
            security.options.push(option.clone());
        }
    }
    Ok(security)
}

/// A container that is like a service, but that does not belong to the project. So the commands for
/// projects do not see it. It is in no network yet, because those of the project can come later.
#[derive(Clone, Copy)]
pub struct Alone<'a> {
    pub context: &'a Context,
    pub project: &'a Project,
    /// The name of the service.
    pub name: &'a str,
}

impl Alone<'_> {
    fn service(&self) -> &Service {
        &self.project.services[self.name]
    }

    pub fn platform(&self) -> &str {
        &self.service().container.platform
    }

    pub fn settings(&self) -> Result<Value> {
        let (project, service) = (self.project, self.service());
        let wanted = Wanted {
            project,
            name: self.name,
            service,
            number: 0,
            labels: service.container.labels.clone(),
            has_input: false,
            removes_itself: false,
            has_aliases: false,
            links: Vec::new(),
            mounts: mounts(project, service, &Inherited::default())?,
            security: security(project, service)?,
        };
        let mut settings = wanted.settings()?;
        let fields = settings.as_object_mut().expect("it is an object");
        fields.remove("NetworkingConfig");
        if let Some(host) = fields.get_mut("HostConfig").and_then(Value::as_object_mut) {
            host.remove("NetworkMode");
        }
        Ok(settings)
    }

    /// Makes its volumes, as the project would.
    pub async fn create_volumes(&self) -> Result<()> {
        let labels = RefCell::default();
        let creator = Creator { context: self.context, project: self.project, labels: &labels };
        for (key, volume) in &self.project.volumes {
            if !volume.external {
                creator.volume(key).await?;
            }
        }
        Ok(())
    }

    /// Puts its secrets and configs into the container, before that starts.
    pub async fn inject(&self, container: &str) -> Result<()> {
        inject(self.context, self.project, self.name, self.service(), container).await
    }
}
