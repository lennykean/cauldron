//! Tells whether something has changed since it was created. Docker Compose writes the same hashes
//! into the labels of its containers, networks and volumes, so each of us recognizes the other's.

use super::{Network, Service, Volume};
use crate::json;
use crate::out::Out;
use crate::project::fields::{Field, Format};
use sha2::{Digest, Sha256};

/// The order of the fields when Docker Compose began to write hashes. It has to stay like this.
const ORDER: &str = "profiles annotations attach build develop blkio_config cap_add cap_drop \
    cgroup_parent cgroup cpu_count cpu_percent cpu_period cpu_quota cpu_rt_period cpu_rt_runtime \
    cpus cpuset cpu_shares command configs container_name credential_spec depends_on deploy \
    device_cgroup_rules devices dns dns_opt dns_search dockerfile domainname entrypoint provider \
    environment env_file expose extends external_links extra_hosts group_add gpus hostname \
    healthcheck image init ipc isolation labels label_file links logging log_driver log_opt \
    mem_limit mem_reservation memswap_limit mem_swappiness mac_address models net network_mode \
    networks oom_kill_disable oom_score_adj pid pids_limit platform ports privileged pull_policy \
    read_only restart runtime scale secrets security_opt shm_size stdin_open stop_grace_period \
    stop_signal storage_opt sysctls tmpfs tty ulimits use_api_socket user userns_mode uts \
    volume_driver volumes volumes_from working_dir pre_start post_start pre_stop \
    pull_refresh_after umask";

fn digest(value: &Out) -> String {
    let hash = Sha256::digest(json::compact(value).as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl Service {
    /// Without what does not change a container: how it is built, how many there are, and what it
    /// depends on.
    pub fn hash(&self) -> String {
        let mut service = self.clone();
        service.workload.build = None;
        service.container.pull_policy = String::new();
        service.scale = None;
        if let Some(deploy) = &mut service.deploy {
            deploy.replicas = None;
        }
        service.workload.depends_on.0.clear();
        service.profiles.clear();
        let Out::Fields(mut fields) = service.write(Format::Json) else {
            unreachable!("a service is written as fields")
        };
        let place = |key: &str| {
            let position = ORDER.split_whitespace().position(|known| known == key);
            position.unwrap_or(usize::MAX)
        };
        fields.sort_by(|(a, _), (b, _)| (place(a), a).cmp(&(place(b), b)));
        digest(&Out::Fields(fields))
    }
}

impl Network {
    pub fn hash(&self) -> String {
        digest(&self.write(Format::Json))
    }
}

impl Volume {
    pub fn hash(&self) -> String {
        let mut volume = self.clone();
        if volume.driver.is_empty() {
            volume.driver = "local".into();
        }
        digest(&volume.write(Format::Json))
    }
}
