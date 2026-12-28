//! A service whose place somebody else takes: the container to work in, if a `.cauldron` file says
//! `service` there.

use super::{Project, Service};
use std::collections::BTreeSet;

/// How `network_mode` names another service, and another container.
const SERVICE: &str = "service:";
const CONTAINER: &str = "container:";

impl Project {
    /// Takes a service out, because `container` is there instead of it. Returns it, and the names of
    /// all services that share one network with it.
    ///
    /// The container has that network then, and the services come into it, whoever had it in the file.
    /// So it does not depend on any of them: it is there first, and goes on if one of them fails or is
    /// replaced.
    pub fn replace(&mut self, name: &str, container: &str) -> Option<(Service, BTreeSet<String>)> {
        let together = self.sharing_with(name);
        let disabled = self.disabled_services.remove(name);
        let old = self.services.remove(name).or(disabled)?;
        self.on_demand.remove(name);
        for job in self.jobs.values_mut().chain(self.disabled_jobs.values_mut()) {
            job.workload.depends_on.0.remove(name);
        }
        let services = self.services.iter_mut().chain(&mut self.disabled_services);
        for (other, service) in services {
            service.workload.depends_on.0.remove(name);
            service.links.retain(|link| link.split(':').next() != Some(name));
            if together.contains(other) {
                // What belongs to the network is up to the one that has it.
                let own = &mut service.container;
                own.network_mode = format!("{CONTAINER}{container}");
                own.networks.clear();
                own.extra_hosts = Default::default();
                own.hostname.clear();
                own.domainname.clear();
                service.workload.ports.clear();
                service.workload.expose.clear();
                service.links.clear();
            }
        }
        self.forget_unused();
        Some((old, together))
    }

    /// The services in the same network as this one, by `network_mode: service:NAME`, with itself.
    fn sharing_with(&self, name: &str) -> BTreeSet<String> {
        let services = self.services.iter().chain(&self.disabled_services);
        let pairs = services.filter_map(|(one, service)| {
            let other = service.container.network_mode.strip_prefix(SERVICE)?;
            Some([one.clone(), other.to_string()])
        });
        let mut pairs: Vec<_> = pairs.collect();
        let mut found = BTreeSet::from([name.to_string()]);
        loop {
            let next = pairs.iter().position(|pair| pair.iter().any(|name| found.contains(name)));
            let Some(next) = next else { return found };
            found.extend(pairs.swap_remove(next));
        }
    }
}
