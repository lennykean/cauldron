//! What has to be right in a project beyond the form of its files.

use super::{Project, Service, service_path};
use crate::path::Path;
use crate::problem::Problem;
use std::collections::BTreeMap;

struct Rules<'a> {
    project: &'a Project,
    problems: Vec<Problem>,
}

/// Checks the services that are in use. Returns everything that is wrong.
pub fn check(project: &Project) -> Vec<Problem> {
    let mut rules = Rules { project, problems: Vec::new() };
    for (name, service) in &project.services {
        rules.service(name, service);
    }
    rules.jobs();
    for (name, secret) in &project.secrets {
        if !secret.external && secret.file.is_empty() && secret.environment.is_empty() {
            let message = format!("secret {name:?} must declare either `file` or `environment`");
            rules.problem(Path::of("secrets").key(name), message);
        }
    }
    rules.cycles();
    rules.container_names();
    rules.problems
}

impl Rules<'_> {
    fn problem(&mut self, field: Path, message: String) {
        let full = format!("{message}: invalid compose project");
        self.problems.push(Problem::error(message).in_full(full).field(&field));
    }

    fn service(&mut self, name: &str, service: &Service) {
        let path = service_path(name);
        let container = &service.container;
        if service.workload.build.is_none()
            && container.image.is_empty()
            && service.provider.is_none()
        {
            let message =
                format!("service {name:?} has neither an image nor a build context specified");
            self.problem(path.clone(), message);
        }
        self.build(name, service);
        if !container.network_mode.is_empty() && !container.networks.is_empty() {
            let message =
                format!("service {name} declares mutually exclusive `network_mode` and `networks`");
            self.problem(path.key("network_mode"), message);
        }
        if let Some(health) = &service.workload.healthcheck
            && let Some(first) = health.test.0.first()
            && !matches!(first.as_str(), "CMD" | "CMD-SHELL" | "NONE")
        {
            let message = r#"healthcheck.test must start either by "CMD", "CMD-SHELL" or "NONE""#;
            self.problem(path.key("healthcheck").key("test"), message.into());
        }
        self.dependencies(name, service);
        if let Some(other) = container.network_mode.strip_prefix("service:")
            && !self.project.services.contains_key(other)
        {
            let kind = if self.project.disabled_services.contains_key(other) {
                "disabled"
            } else {
                "unknown"
            };
            let message =
                format!("service {name:?} declares {kind} service {other:?} for network_mode");
            self.problem(path.key("network_mode"), message);
        }
        self.references(name, service);
        self.numbers(name, service);
        self.mounts(name, service);
        for (index, watch) in service.develop.iter().flat_map(|develop| &develop.watch).enumerate()
        {
            let needs_no_target = matches!(watch.action.0.as_str(), "rebuild" | "restart");
            if watch.target.is_empty() && !needs_no_target {
                let message = format!(
                    "services.{name}.develop.watch: target is required for non-rebuild actions"
                );
                self.problem(path.key("develop").key("watch").item(index), message);
            }
        }
    }

    fn build(&mut self, name: &str, service: &Service) {
        let Some(build) = &service.workload.build else { return };
        let path = service_path(name).key("build");
        if !build.dockerfile_inline.is_empty() && !build.dockerfile.is_empty() {
            let message = format!(
                "service {name:?} declares mutually exclusive dockerfile and dockerfile_inline"
            );
            self.problem(path.key("dockerfile_inline"), message);
        }
        for (context, source) in &build.additional_contexts {
            let Some(other) = source.strip_prefix("service:") else { continue };
            let services = &self.project.services;
            let known = services.get(other).or(self.project.disabled_services.get(other));
            let kind = match known {
                None => "unknown",
                Some(other) if other.workload.build.is_none() => "non-buildable",
                Some(_) => continue,
            };
            let message = format!(
                "service {name:?} declares {kind} service {other:?} as additional contexts {context}"
            );
            self.problem(path.key("additional_contexts").key(context), message);
        }
        let platform = &service.container.platform;
        if !build.platforms.is_empty()
            && !platform.is_empty()
            && !build.platforms.contains(platform)
        {
            let message =
                format!("service.build.platforms MUST include service.platform {platform:?}");
            self.problem(path.key("platforms"), message);
        }
    }

    fn dependencies(&mut self, name: &str, service: &Service) {
        for (other, dependency) in service.dependencies() {
            let is_disabled = self.project.disabled_services.contains_key(other);
            if self.project.services.contains_key(other) || (is_disabled && !dependency.required.0)
            {
                continue;
            }
            let message = if self.project.jobs.contains_key(other) {
                format!(
                    "service {name:?} cannot depend on job {other:?}: services can only depend on \
                     other services"
                )
            } else if is_disabled {
                format!(
                    "service {name:?} depends on service {other:?}, which is disabled because none \
                     of its profiles is active"
                )
            } else {
                format!("service {name:?} depends on undefined service {other:?}")
            };
            self.problem(service_path(name).key("depends_on").key(other), message);
        }
    }

    /// Networks, volumes and so on have to be declared.
    fn references(&mut self, name: &str, service: &Service) {
        let path = service_path(name);
        let container = &service.container;
        let project = self.project;
        let mut undefined = |kind: &str, other: &str, field: Path| {
            self.problem(field, format!("service {name:?} refers to undefined {kind} {other}"));
        };
        for network in container.networks.keys() {
            if !project.networks.contains_key(network) {
                undefined("network", network, path.key("networks").key(network));
            }
        }
        for (index, volume) in container.volumes.iter().enumerate() {
            if volume.kind == "volume"
                && !volume.source.is_empty()
                && !project.volumes.contains_key(&volume.source)
            {
                undefined("volume", &volume.source, path.key("volumes").item(index));
            }
        }
        let secrets = service.workload.build.iter().flat_map(|build| &build.secrets);
        for (index, secret) in secrets.enumerate() {
            if !project.secrets.contains_key(&secret.source) {
                let field = path.key("build").key("secrets").item(index);
                undefined("build secret", &secret.source, field);
            }
        }
        for (index, config) in container.configs.iter().enumerate() {
            if !project.configs.contains_key(&config.source) {
                undefined("config", &config.source, path.key("configs").item(index));
            }
        }
        for model in container.models.keys() {
            if !project.models.contains_key(model) {
                undefined("model", model, path.key("models").key(model));
            }
        }
        for (index, secret) in container.secrets.iter().enumerate() {
            if !project.secrets.contains_key(&secret.source) {
                undefined("secret", &secret.source, path.key("secrets").item(index));
            }
        }
    }

    /// Some numbers can be written in two places, and must not contradict each other.
    fn numbers(&mut self, name: &str, service: &Service) {
        let path = service_path(name);
        let place = format!("services.{name}");
        let replicas = service.deploy.as_ref().and_then(|deploy| deploy.replicas);
        if let (Some(scale), Some(replicas)) = (service.scale, replicas)
            && scale != replicas
        {
            let message =
                format!("{place}: can't set distinct values on 'scale' and 'deploy.replicas'");
            self.problem(path.key("scale"), message);
        }
        let deploy = path.key("deploy");
        for (field, count) in
            [(path.key("scale"), service.scale), (deploy.key("replicas"), replicas)]
        {
            if count.is_some_and(|count| count < 0) {
                let message = format!("{field}: must be greater than or equal to 0");
                self.problem(field, message);
            }
        }
        if service.count() > 1 && !service.container_name.is_empty() {
            let field = if service.scale.is_none() { "deploy.replicas" } else { "scale" };
            let message = format!(
                "{place}: can't set container_name and {field} as container name must be unique"
            );
            self.problem(path.key("container_name"), message);
        }
        let Some(resources) = service.deploy.as_ref().map(|deploy| &deploy.resources) else {
            return;
        };
        let container = &service.container;
        let mut differ = Vec::new();
        if let Some(limits) = &resources.limits {
            if container.cpus != 0.0 && container.cpus != limits.cpus {
                differ.push(("cpus", "limits.cpus"));
            }
            if container.mem_limit.0 != 0 && container.mem_limit != limits.memory {
                differ.push(("mem_limit", "limits.memory"));
            }
            if container.pids_limit != 0 && container.pids_limit != limits.pids {
                differ.push(("pids_limit", "limits.pids"));
            }
        }
        if let Some(reservations) = &resources.reservations
            && container.mem_reservation.0 != 0
            && container.mem_reservation != reservations.memory
        {
            differ.push(("mem_reservation", "reservations.memory"));
        }
        for (field, other) in differ {
            let message = format!(
                "{place}: can't set distinct values on '{field}' and 'deploy.resources.{other}'"
            );
            self.problem(path.key(field), message);
        }
    }

    /// Two mounts cannot have the same place in a container.
    fn mounts(&mut self, name: &str, service: &Service) {
        let mut mounted: BTreeMap<&str, Path> = BTreeMap::new();
        let container = &service.container;
        let tmpfs = container.tmpfs.iter().enumerate().map(|(index, text)| {
            let target = text.split(':').next().unwrap_or_default();
            (target, service_path(name).key("tmpfs").item(index))
        });
        let volumes = container.volumes.iter().enumerate().map(|(index, volume)| {
            (volume.target.as_str(), service_path(name).key("volumes").item(index))
        });
        for (target, path) in tmpfs.chain(volumes) {
            if let Some(other) = mounted.get(target) {
                let message = format!("{path}: target {target} already mounted as {other}");
                self.problem(path, message);
            } else {
                mounted.insert(target, path);
            }
        }
    }

    fn jobs(&mut self) {
        let project = self.project;
        for name in project.jobs.keys().chain(project.disabled_jobs.keys()) {
            if project.services.contains_key(name) || project.disabled_services.contains_key(name) {
                let message = format!(
                    "{name:?} is declared both as a service and a job: service and job names must \
                     be unique"
                );
                self.problem(Path::of("jobs").key(name), message);
            }
        }
        for (name, job) in &project.jobs {
            for (other, dependency) in &job.workload.depends_on.0 {
                let is_disabled = project.disabled_services.contains_key(other);
                if project.jobs.contains_key(other)
                    || project.services.contains_key(other)
                    || (is_disabled && !dependency.required.0)
                {
                    continue;
                }
                let message = format!("job {name:?} depends on undefined service or job {other:?}");
                self.problem(Path::of("jobs").key(name).key("depends_on").key(other), message);
            }
        }
    }

    /// Services cannot wait for each other in a circle.
    fn cycles(&mut self) {
        if let Some(cycle) = self.project.circle() {
            let message = format!("dependency cycle detected: {}", cycle.join(" -> "));
            let field = service_path(cycle[0]).key("depends_on").key(cycle[1]);
            self.problems.push(Problem::error(message).field(&field));
        }
    }

    fn container_names(&mut self) {
        let mut names: BTreeMap<&str, &str> = BTreeMap::new();
        for (service, settings) in &self.project.services {
            let name = settings.container_name.as_str();
            if name.is_empty() {
                continue;
            }
            if let Some(other) = names.insert(name, service) {
                let message = format!(
                    "services.{service}: container name {name:?} is already in use by service {other}"
                );
                self.problems.push(
                    Problem::error(message).field(&service_path(service).key("container_name")),
                );
            }
        }
    }
}
