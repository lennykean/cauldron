//! Which services of a project are used.

use super::{Dependency, Project, Service};
use crate::problem::{Problem, Result};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use wci_api::pattern;

/// Whether to go on with the services that a service depends on, or with those that depend on it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Follow {
    Dependencies,
    Dependents,
    Nothing,
}

/// Whether a service with the `declared` profiles is used when others are active.
pub fn has_profile(declared: &[String], active: &[String]) -> bool {
    declared.is_empty() || active.iter().any(|name| name == "*" || declared.contains(name))
}

/// Moves the entries that do not fit to `disabled`, and those that do back again.
fn sort_out<T>(
    enabled: &mut BTreeMap<String, T>,
    disabled: &mut BTreeMap<String, T>,
    fits: impl Fn(&T) -> bool,
) {
    let mut all = std::mem::take(enabled);
    all.append(disabled);
    for (name, thing) in all {
        if fits(&thing) {
            enabled.insert(name, thing)
        } else {
            disabled.insert(name, thing)
        };
    }
}

impl Service {
    /// How many containers the service has.
    pub fn count(&self) -> i64 {
        let replicas = self.deploy.as_ref().and_then(|deploy| deploy.replicas);
        self.scale.or(replicas).unwrap_or(1)
    }

    pub fn set_count(&mut self, count: i64) {
        self.scale = Some(count);
        if let Some(deploy) = &mut self.deploy {
            deploy.replicas = Some(count);
        }
    }

    pub fn dependencies(&self) -> &BTreeMap<String, Dependency> {
        &self.workload.depends_on.0
    }

    pub fn dependencies_mut(&mut self) -> &mut BTreeMap<String, Dependency> {
        &mut self.workload.depends_on.0
    }
}

impl Project {
    /// Uses the services without a profile, and those with one of these. `*` stands for all.
    pub fn use_profiles(&mut self, profiles: Vec<String>) {
        sort_out(&mut self.services, &mut self.disabled_services, |service| {
            has_profile(&service.profiles, &profiles)
        });
        sort_out(&mut self.jobs, &mut self.disabled_jobs, |job| {
            has_profile(&job.profiles, &profiles)
        });
        self.profiles = profiles;
    }

    /// Activates the profiles of services that somebody has named.
    pub fn enable(&mut self, names: &[String]) {
        let mut profiles = self.profiles.clone();
        for name in names {
            if !self.services.contains_key(name)
                && let Some(service) = self.disabled_services.get(name)
            {
                profiles.extend(service.profiles.iter().cloned());
            }
        }
        if profiles.len() > self.profiles.len() {
            self.use_profiles(profiles);
        }
    }

    /// Makes a job a service, and the jobs that it depends on. Then `run` can start it like one. A
    /// service with the same name wins.
    pub fn use_job(&mut self, name: &str) -> Result<()> {
        if self.services.contains_key(name) || self.disabled_services.contains_key(name) {
            return Ok(());
        }
        let mut open = vec![name.to_string()];
        let mut found = BTreeMap::new();
        while let Some(next) = open.pop() {
            let job = self.jobs.get(&next).or(self.disabled_jobs.get(&next));
            let Some(job) = job.filter(|_| !found.contains_key(&next)) else { continue };
            if job.triggers.as_ref().is_some_and(|triggers| triggers.manual == Some(false)) {
                let reason = match next == name {
                    true => "run manually",
                    false => "triggered even as a dependency of another job",
                };
                return Err(format!(
                    "job {next:?} is declared with manual: false, it cannot be {reason}"
                )
                .into());
            }
            let service = Service {
                container: job.container.clone(),
                workload: job.workload.clone(),
                profiles: job.profiles.clone(),
                ..Service::default()
            };
            open.extend(service.dependencies().keys().cloned());
            found.insert(next, service);
        }
        if let Some(service) = found.get(name) {
            let own = service.profiles.iter().cloned();
            self.use_profiles(self.profiles.iter().cloned().chain(own).collect());
        }
        self.services.append(&mut found);
        Ok(())
    }

    pub fn service(&self, name: &str) -> Result<&Service> {
        self.services.get(name).ok_or_else(|| {
            let reason =
                if self.disabled_services.contains_key(name) { "disabled" } else { "not found" };
            Problem::error(format!("no such service: {name}: {reason}")).into()
        })
    }

    /// The services in an order in which each comes after those that it depends on.
    pub fn in_order(&self) -> Vec<&str> {
        self.sorted().0
    }

    /// The first circle of services that wait for each other. The last name is the first one again.
    pub fn circle(&self) -> Option<Vec<&str>> {
        self.sorted().1
    }

    /// Does without recursion, because many services can depend on each other in a row, and a browser
    /// has a small stack.
    fn sorted(&self) -> (Vec<&str>, Option<Vec<&str>>) {
        let (mut order, mut circle) = (Vec::new(), None);
        // The ones that this has seen, and whether they are on the way.
        let mut known: HashMap<&str, bool> = HashMap::new();
        for name in self.services.keys() {
            // The services on the way, with their dependencies that are still to do.
            let mut way = Vec::new();
            let mut next = Some(name);
            loop {
                if let Some((name, service)) = next.and_then(|it| self.services.get_key_value(it)) {
                    let name = name.as_str();
                    match known.get(name) {
                        None => {
                            known.insert(name, true);
                            way.push((name, service.dependencies().keys()));
                        }
                        Some(true) if circle.is_none() => {
                            let names = way.iter().map(|(other, _)| *other);
                            let names = names.skip_while(|other| *other != name);
                            circle = Some(names.chain([name]).collect());
                        }
                        Some(_) => {}
                    }
                }
                let Some((name, dependencies)) = way.last_mut() else { break };
                next = dependencies.next();
                if next.is_none() {
                    known.insert(name, false);
                    order.push(*name);
                    way.pop();
                }
            }
        }
        (order, circle)
    }

    /// The names of the services that depend on this one.
    pub fn dependents(&self, name: &str) -> BTreeSet<String> {
        let services = self.services.iter();
        services
            .filter(|(_, service)| service.dependencies().contains_key(name))
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// These services, and the ones that belong to them. All services if there are no names.
    /// Names can be patterns with `*`, `?` and `[a-z]`.
    pub fn with_related(&self, names: &[String], follow: Follow) -> Result<BTreeSet<String>> {
        let mut found = BTreeSet::new();
        let mut open: Vec<String> = Vec::new();
        if names.is_empty() {
            open.extend(self.services.keys().cloned());
        }
        for name in names {
            let matching: Vec<_> =
                self.services.keys().filter(|service| matches(name, service)).cloned().collect();
            if matching.is_empty() {
                return Err(format!("no such service: {name}").into());
            }
            open.extend(matching);
        }
        while let Some(name) = open.pop() {
            if !found.insert(name.clone()) {
                continue;
            }
            match follow {
                Follow::Nothing => {}
                Follow::Dependents => open.extend(self.dependents(&name)),
                Follow::Dependencies => {
                    for (dependency, settings) in self.services[&name].dependencies() {
                        if self.services.contains_key(dependency) {
                            open.push(dependency.clone());
                        } else if settings.required.0 {
                            return Err(format!("no such service: {dependency}").into());
                        }
                    }
                }
            }
        }
        Ok(found)
    }

    /// Keeps only these services, and the ones that belong to them.
    pub fn select(&mut self, names: &[String], follow: Follow) -> Result<()> {
        if names.is_empty() {
            return Ok(());
        }
        let selected = self.with_related(names, follow)?;
        self.keep(&selected);
        Ok(())
    }

    /// Disables all other services.
    pub fn keep(&mut self, names: &BTreeSet<String>) {
        let all = std::mem::take(&mut self.services);
        for (name, mut service) in all {
            service.dependencies_mut().retain(|dependency, _| names.contains(dependency));
            if names.contains(&name) {
                self.services.insert(name, service);
            } else {
                self.disabled_services.insert(name, service);
            }
        }
    }

    /// Forgets the networks, volumes and so on that no service uses.
    pub fn forget_unused(&mut self) {
        let mut networks = BTreeSet::new();
        let mut volumes = BTreeSet::new();
        let mut secrets = BTreeSet::new();
        let mut configs = BTreeSet::new();
        let mut models = BTreeSet::new();
        for service in self.services.values() {
            let container = &service.container;
            networks.extend(container.networks.keys().cloned());
            models.extend(container.models.keys().cloned());
            configs.extend(container.configs.iter().map(|mount| mount.source.clone()));
            secrets.extend(container.secrets.iter().map(|mount| mount.source.clone()));
            if let Some(build) = &service.workload.build {
                secrets.extend(build.secrets.iter().map(|mount| mount.source.clone()));
            }
            let named = container.volumes.iter().filter(|volume| volume.kind == "volume");
            volumes.extend(named.map(|volume| volume.source.clone()));
        }
        self.networks.retain(|name, _| networks.contains(name));
        self.volumes.retain(|name, _| volumes.contains(name));
        self.secrets.retain(|name, _| secrets.contains(name));
        self.configs.retain(|name, _| configs.contains(name));
        self.models.retain(|name, _| models.contains(name));
    }
}

/// Compares a name with a pattern as Go's `filepath.Match` does. A pattern that makes no sense fits
/// nothing.
pub fn matches(pattern: &str, name: &str) -> bool {
    pattern::matches(pattern, name).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each service with the ones that it depends on.
    fn project(services: &[(&str, &[&str])]) -> Project {
        let service = |dependencies: &[&str]| {
            let mut service = Service::default();
            let names = dependencies.iter().map(|name| name.to_string());
            *service.dependencies_mut() = names.map(|name| (name, Default::default())).collect();
            service
        };
        let services = services.iter().map(|(name, others)| (name.to_string(), service(others)));
        Project { services: services.collect(), ..Project::default() }
    }

    #[test]
    fn sorts_services() {
        let sorted =
            project(&[("a", &["c", "b"]), ("b", &["d", "none"]), ("c", &["d"]), ("d", &[])]);
        assert_eq!(sorted.in_order(), ["d", "b", "c", "a"]);
        assert_eq!(sorted.circle(), None);
        let circle = project(&[("a", &["b"]), ("b", &["c"]), ("c", &["d", "b"]), ("d", &[])]);
        assert_eq!(circle.in_order(), ["d", "c", "b", "a"]);
        assert_eq!(circle.circle(), Some(vec!["b", "c", "b"]));
        assert_eq!(project(&[("a", &["a"])]).circle(), Some(vec!["a", "a"]));
    }

    #[test]
    fn many_services_can_wait_in_a_row() {
        let names: Vec<String> = (0..20_000).map(|number| format!("s{number:05}")).collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let services = names.iter().zip(names.windows(2)).map(|(a, b)| (*a, &b[1..]));
        let project = project(&services.collect::<Vec<_>>());
        assert_eq!(project.in_order().len(), 19_999);
        assert_eq!(project.circle(), None);
    }

    #[test]
    fn compares_names_with_patterns() {
        for (pattern, name, expected) in [
            ("web", "web", true),
            ("web", "web2", false),
            ("w*", "web", true),
            ("*b", "web", true),
            ("w?b", "web", true),
            ("[a-w]eb", "web", true),
            ("[^a-w]eb", "web", false),
            ("[w", "w", false),
            ("*", "", true),
            ("\\*", "*", true),
        ] {
            assert_eq!(matches(pattern, name), expected, "{pattern} {name}");
        }
    }
}
