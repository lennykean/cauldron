//! The settings of a container: how they go together with those of the image, and what is refused.

use crate::api::{ApiError, Result};
use crate::host::{Limits, MachineInfo, Ulimit};
use crate::image_file::ImageSettings;
use crate::options;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::ops::RangeInclusive;
use wci_api::containers::{
    Config, CreateContainer, HealthCheck, HostConfig, PolicyName, PortBinding, RestartPolicy,
};
use wci_api::{OWN_LABELS, signals};

const MB: i64 = 1 << 20;
const MILLISECOND: i64 = 1_000_000;

/// Reads what a client sends to create a container. Also returns warnings about options that have no
/// effect.
pub(crate) fn parse(body: &str) -> Result<(CreateContainer, Vec<String>)> {
    let (mut kept, warnings) = options::parse::<Map<String, Value>>(options::CONTAINER, body)?;
    // In parts, because then an error can name the option.
    let mut part = |name| kept.remove(name).unwrap_or(Value::Object(Map::new()));
    let host_config = options::read(part("HostConfig"), "HostConfig")?;
    let networking_config = options::read(part("NetworkingConfig"), "NetworkingConfig")?;
    let config = options::read(Value::Object(kept), "")?;
    Ok((CreateContainer { config, host_config, networking_config }, warnings))
}

/// The variables of the image, unless the container has other values for them.
pub(crate) fn add_variables(config: &mut Config, image: &ImageSettings) {
    for entry in &image.env {
        if !config.env.iter().any(|ours| variable(ours) == variable(entry)) {
            config.env.push(entry.clone());
        }
    }
}

/// Takes over the image's settings wherever the client has not set anything.
pub(crate) fn fill_in(config: &mut Config, image: &ImageSettings) {
    fn or<T: Clone + Default + PartialEq>(ours: &mut T, theirs: &T) {
        if *ours == T::default() {
            *ours = theirs.clone();
        }
    }
    or(&mut config.user, &image.user);
    or(&mut config.working_dir, &image.working_dir);
    or(&mut config.stop_signal, &image.stop_signal);
    or(&mut config.shell, &image.shell);
    config.exposed_ports.extend(image.exposed_ports.iter().cloned());
    config.volumes.extend(image.volumes.iter().cloned());
    // With Cauldron's own ones, an image could claim to be something else.
    for (name, value) in image.labels.iter().filter(|(name, _)| !name.starts_with(OWN_LABELS)) {
        config.labels.entry(name.clone()).or_insert_with(|| value.clone());
    }
    add_variables(config, image);

    // The image's command goes with the image's entry point. If the client sets another entry point,
    // the image's command does not count any more.
    let is_empty = |words: &Option<Vec<String>>| words.as_ref().is_none_or(Vec::is_empty);
    if is_empty(&config.entrypoint) {
        if is_empty(&config.cmd) {
            config.cmd = image.cmd.clone();
        }
        or(&mut config.entrypoint, &image.entrypoint);
    }
    // This is how a client says "no entry point, not even the image's".
    if config.entrypoint.as_ref().is_some_and(|words| *words == [""]) {
        config.entrypoint = None;
    }

    if let Some(theirs) = &image.healthcheck {
        let ours = config.healthcheck.get_or_insert_default();
        or(&mut ours.test, &theirs.test);
        or(&mut ours.interval, &theirs.interval);
        or(&mut ours.timeout, &theirs.timeout);
        or(&mut ours.start_period, &theirs.start_period);
        or(&mut ours.start_interval, &theirs.start_interval);
        or(&mut ours.retries, &theirs.retries);
    }
}

/// Refuses what cannot work, with Docker's messages where Docker has one.
pub(crate) fn check(config: &mut Config) -> Result<()> {
    if config.command().is_empty() {
        return Err(ApiError::invalid("no command specified"));
    }
    if let Some(entry) = config.env.iter().find(|entry| variable(entry).is_empty()) {
        return Err(ApiError::invalid(format!("invalid environment variable: {entry}")));
    }
    if !config.working_dir.is_empty() && !config.working_dir.starts_with('/') {
        return Err(ApiError::invalid(format!(
            "the working directory '{}' is invalid, it needs to be an absolute path",
            config.working_dir
        )));
    }
    // They end up in /etc/hosts, where a space would start another name.
    for name in [&config.hostname, &config.domainname] {
        if name.len() > 253 || name.contains(|c: char| c.is_whitespace() || c.is_control()) {
            return Err(ApiError::invalid(format!("invalid hostname format: {name}")));
        }
    }
    if !config.stop_signal.is_empty() && signals::parse(&config.stop_signal).is_none() {
        return Err(ApiError::invalid(format!("invalid signal: {}", config.stop_signal)));
    }
    config.exposed_ports = (config.exposed_ports.iter())
        .map(|text| parse_port(text).map(|port| port.to_string()))
        .collect::<Result<_>>()?;
    config.healthcheck.as_ref().map_or(Ok(()), check_health_check)
}

pub(crate) fn stop_signal(config: &Config) -> u8 {
    signals::parse(&config.stop_signal).unwrap_or(signals::TERM)
}

fn check_health_check(check: &HealthCheck) -> Result<()> {
    for (name, time) in [
        ("Interval", check.interval),
        ("Timeout", check.timeout),
        ("StartPeriod", check.start_period),
        ("StartInterval", check.start_interval),
    ] {
        if time != 0 && time < MILLISECOND {
            return Err(ApiError::invalid(format!(
                "{name} in Healthcheck cannot be less than 1ms"
            )));
        }
    }
    if check.retries < 0 {
        return Err(ApiError::invalid("Retries in Healthcheck cannot be negative"));
    }
    // Docker accepts anything here, and then does not check the container's health at all.
    match check.test.first().map(String::as_str) {
        None | Some("NONE") => Ok(()),
        Some("CMD" | "CMD-SHELL") if check.test.len() > 1 => Ok(()),
        Some("CMD" | "CMD-SHELL") => {
            Err(ApiError::invalid("Healthcheck.Test needs a command after CMD or CMD-SHELL"))
        }
        Some(other) => Err(ApiError::invalid(format!(
            "Healthcheck.Test must start with NONE, CMD or CMD-SHELL, not with {other}"
        ))),
    }
}

/// Refuses what cannot work, and fills in the defaults that `inspect` shows.
pub(crate) fn check_host(host: &mut HostConfig, machine: &MachineInfo) -> Result<()> {
    check_restart_policy(host)?;
    check_limits(host, machine)?;
    if host.shm_size < 0 {
        return Err(ApiError::invalid("SHM size can not be less than 0"));
    }
    if host.shm_size == 0 {
        host.shm_size = 64 * MB;
    }
    host.pids_limit = host.pids_limit.filter(|limit| *limit > 0);
    if matches!(host.network_mode.as_str(), "" | "default") {
        host.network_mode = crate::networks::DEFAULT.into();
    }
    for entry in host.extra_hosts.iter().flatten() {
        parse_extra_host(entry)?;
    }
    for entry in host.dns_search.iter().chain(&host.dns_options).flatten() {
        // Another word or another line would mean something else.
        if entry.is_empty() || entry.contains(|c: char| c.is_whitespace() || c.is_control()) {
            return Err(ApiError::invalid(format!("invalid DNS option: \"{entry}\"")));
        }
    }
    check_sysctls(host)?;
    check_ulimits(host)?;
    check_ports(host)
}

/// The settings of the kernel that each container has for itself.
const OWN_SETTINGS: [&str; 9] = [
    "kernel.domainname",
    "kernel.msgmax",
    "kernel.msgmnb",
    "kernel.msgmni",
    "kernel.sem",
    "kernel.shmall",
    "kernel.shmmax",
    "kernel.shmmni",
    "kernel.shm_rmid_forced",
];

fn check_sysctls(host: &HostConfig) -> Result<()> {
    for name in host.sysctls.keys() {
        let is_own = OWN_SETTINGS.contains(&name.as_str())
            || name.starts_with("net.")
            || name.starts_with("fs.mqueue.");
        // They become the name of a file in `/proc/sys`.
        if !is_own || name.contains(['/', '\0']) || name.contains("..") {
            return Err(ApiError::invalid(format!(
                "sysctl \"{name}\" is not in a separate kernel namespace"
            )));
        }
    }
    Ok(())
}

/// Everything that `setrlimit` can limit.
const ULIMITS: [&str; 15] = [
    "core",
    "cpu",
    "data",
    "fsize",
    "locks",
    "memlock",
    "msgqueue",
    "nice",
    "nofile",
    "nproc",
    "rss",
    "rtprio",
    "rttime",
    "sigpending",
    "stack",
];

fn check_ulimits(host: &HostConfig) -> Result<()> {
    for limit in host.ulimits.iter().flatten() {
        let wci_api::containers::Ulimit { name, soft, hard } = limit;
        if !ULIMITS.contains(&name.as_str()) {
            return Err(ApiError::invalid(format!("invalid ulimit type: {name}")));
        }
        if *hard != -1 && (*soft == -1 || soft > hard) {
            return Err(ApiError::invalid(format!(
                "ulimit soft limit must be less than or equal to hard limit: {soft} > {hard}"
            )));
        }
    }
    Ok(())
}

/// The limits for the runtime. As in Docker, the last one counts if there are several for the same.
pub(crate) fn ulimits(host: &HostConfig) -> Vec<Ulimit> {
    // The runtime is JavaScript, where numbers are only exact up to here. No program gets this far.
    let number = |limit: i64| if limit < 1 << 53 { limit } else { -1 };
    let limits: BTreeMap<_, _> =
        host.ulimits.iter().flatten().map(|limit| (&limit.name, limit)).collect();
    let limits = limits.into_values().map(|limit| Ulimit {
        name: limit.name.clone(),
        soft: number(limit.soft),
        hard: number(limit.hard),
    });
    limits.collect()
}

pub(crate) fn check_restart_policy(host: &HostConfig) -> Result<()> {
    let RestartPolicy { name, maximum_retry_count: count } = host.restart_policy;
    let invalid = |why| Err(ApiError::invalid(format!("invalid restart policy: {why}")));
    if count < 0 {
        return invalid("maximum retry count cannot be negative");
    }
    if count > 0 && name != PolicyName::OnFailure {
        return invalid("maximum retry count can only be used with 'on-failure'");
    }
    if host.auto_remove && name != PolicyName::No {
        return Err(ApiError::invalid("can't create 'AutoRemove' container with restart policy"));
    }
    Ok(())
}

/// Docker's own warning when swap limits are unavailable on the host.
pub(crate) const NO_SWAP_WARNING: &str = "Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.";

pub(crate) fn check_limits(host: &mut HostConfig, machine: &MachineInfo) -> Result<()> {
    check_memory(host)?;
    check_cpus(host, machine.cpus)
}

fn check_memory(host: &mut HostConfig) -> Result<()> {
    let (memory, swap, reservation) = (host.memory, host.memory_swap, host.memory_reservation);
    let problem = if memory < 0 || memory > 0 && memory < 6 * MB {
        "Minimum memory limit allowed is 6MB"
    } else if memory > 0 && swap > 0 && swap < memory {
        "Minimum memoryswap limit should be larger than memory limit, see usage"
    } else if memory == 0 && swap > 0 {
        "You should always set the Memory limit when using Memoryswap limit, see usage"
    } else if reservation < 0 || reservation > 0 && reservation < 6 * MB {
        "Minimum memory reservation allowed is 6MB"
    } else if memory > 0 && reservation > memory {
        "Minimum memory limit can not be less than memory reservation limit, see usage"
    } else {
        // Docker reports MemorySwap = -1 when a memory limit is set on a host without swap.
        if memory > 0 && swap == 0 {
            host.memory_swap = -1;
        }
        return Ok(());
    };
    Err(ApiError::invalid(problem))
}

fn check_cpus(host: &HostConfig, cpus: u32) -> Result<()> {
    let (nano, period, quota) = (host.nano_cpus, host.cpu_period, host.cpu_quota);
    let problem = if nano > 0 && period > 0 {
        "Conflicting options: Nano CPUs and CPU Period cannot both be set".into()
    } else if nano > 0 && quota > 0 {
        "Conflicting options: Nano CPUs and CPU Quota cannot both be set".into()
    } else if nano < 0 || nano > i64::from(cpus) * 1_000_000_000 {
        format!("range of CPUs is from 0.01 to {cpus}.00, as there are only {cpus} CPUs available")
    } else if period != 0 && !(1000..=1_000_000).contains(&period) {
        "CPU cfs period can not be less than 1ms (i.e. 1000) or larger than 1s (i.e. 1000000)"
            .into()
    } else if quota > 0 && quota < 1000 {
        "CPU cfs quota can not be less than 1ms (i.e. 1000)".into()
    } else if host.cpu_shares < 0 {
        "CPU shares can not be negative".into()
    } else {
        return check_processors(&host.cpuset_cpus, cpus);
    };
    Err(ApiError::invalid(problem))
}

fn check_processors(text: &str, cpus: u32) -> Result<()> {
    let problem = match parse_processors(text) {
        None => format!("Invalid value {text} for cpuset cpus: invalid format: {text}"),
        Some(ranges) if ranges.iter().any(|range| *range.end() >= cpus) => format!(
            "Requested CPUs are not available - requested {text}, available: 0-{}",
            cpus - 1
        ),
        Some(_) => return Ok(()),
    };
    Err(ApiError::invalid(problem))
}

/// Reads the CPUs that a container can use, for example `0-2,5`.
fn parse_processors(text: &str) -> Option<Vec<RangeInclusive<u32>>> {
    let parts = text.split(',').filter(|_| !text.is_empty());
    let ranges = parts.map(|part| {
        let (first, last) = part.split_once('-').unwrap_or((part, part));
        let range = first.parse().ok()?..=last.parse().ok()?;
        (!range.is_empty()).then_some(range)
    });
    ranges.collect()
}

pub(crate) fn check_ports(host: &mut HostConfig) -> Result<()> {
    let mut checked = BTreeMap::new();
    for (text, bindings) in std::mem::take(&mut host.port_bindings) {
        let port = parse_port(&text)?;
        // `{"80/tcp": null}` means one binding with a free port.
        let mut bindings = bindings.unwrap_or_else(|| vec![PortBinding::default()]);
        if port.protocol == "sctp" && !bindings.is_empty() {
            return Err(ApiError::invalid(format!(
                "HostConfig.PortBindings[\"{text}\"] is not supported: only tcp and udp ports can be published"
            )));
        }
        for binding in &mut bindings {
            parse_range(&binding.host_port)?;
            if binding.host_ip.is_empty() {
                // Docker's own default opens the port to the whole network.
                binding.host_ip = "127.0.0.1".into();
            } else if binding.host_ip.parse::<IpAddr>().is_err() {
                let address = &binding.host_ip;
                return Err(ApiError::invalid(format!("invalid IP address: {address}")));
            }
        }
        checked.insert(port.to_string(), Some(bindings));
    }
    host.port_bindings = checked;
    Ok(())
}

pub(crate) fn limits(host: &HostConfig) -> Limits {
    let positive = |number: i64| u64::try_from(number).ok().filter(|number| *number > 0);
    let period = positive(host.cpu_period).unwrap_or(100_000);
    let quota = positive(host.cpu_quota)
        .map(|quota| (u128::from(quota) * 1_000_000_000 / u128::from(period)) as u64);
    Limits {
        memory: positive(host.memory),
        memory_reservation: positive(host.memory_reservation),
        memory_swap: positive(host.memory_swap),
        nano_cpus: positive(host.nano_cpus).or(quota),
        cpu_shares: positive(host.cpu_shares),
        threads: host.pids_limit.and_then(positive),
        processors: parse_processors(&host.cpuset_cpus).into_iter().flatten().flatten().collect(),
    }
}

/// The name in `NAME=value`.
pub(crate) fn variable(entry: &str) -> &str {
    entry.split_once('=').map_or(entry, |(name, _)| name)
}

/// A port of a container, for example `80/tcp`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Port {
    pub number: u16,
    pub protocol: String,
}

impl std::fmt::Display for Port {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.number, self.protocol)
    }
}

pub(crate) fn parse_port(text: &str) -> Result<Port> {
    let invalid = || ApiError::invalid(format!("invalid port specification: \"{text}\""));
    let (number, protocol) = text.split_once('/').unwrap_or((text, "tcp"));
    let number = number.parse().map_err(|_| invalid())?;
    let protocol = protocol.to_ascii_lowercase();
    if number == 0 || !["tcp", "udp", "sctp"].contains(&protocol.as_str()) {
        return Err(invalid());
    }
    Ok(Port { number, protocol })
}

/// Reads a port on the PC: `8080` or `8000-8010`. Returns `None` for any free port.
pub(crate) fn parse_range(text: &str) -> Result<Option<(u16, u16)>> {
    let invalid = || ApiError::invalid(format!("invalid port specification: \"{text}\""));
    if matches!(text, "" | "0") {
        return Ok(None);
    }
    let (first, last) = text.split_once('-').unwrap_or((text, text));
    let first = first.parse().map_err(|_| invalid())?;
    let last = last.parse().map_err(|_| invalid())?;
    if first == 0 || last < first { Err(invalid()) } else { Ok(Some((first, last))) }
}

/// Reads an entry of `ExtraHosts`, for example `db:10.0.0.5`. `host-gateway` stands for the PC, and
/// is returned as `None`.
pub(crate) fn parse_extra_host(entry: &str) -> Result<(&str, Option<IpAddr>)> {
    let invalid = || ApiError::invalid(format!("bad format for add-host: \"{entry}\""));
    let (name, address) = entry.split_once([':', '=']).ok_or_else(invalid)?;
    if name.is_empty() || name.contains(|c: char| c.is_whitespace() || c.is_control()) {
        return Err(invalid());
    }
    if address == "host-gateway" {
        return Ok((name, None));
    }
    let address = address
        .trim_matches(['[', ']'])
        .parse()
        .map_err(|_| ApiError::invalid(format!("invalid IP address in add-host: \"{address}\"")))?;
    Ok((name, Some(address)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use wci_api::Labels;

    fn parse(body: &str) -> Result<CreateContainer> {
        super::parse(body).map(|(options, _)| options)
    }

    fn checked(body: &str) -> Result<CreateContainer> {
        let mut options = parse(body)?;
        check(&mut options.config)?;
        let machine = MachineInfo {
            platforms: Vec::new(),
            cpus: 4,
            memory: 8 << 30,
            kernel_version: String::new(),
        };
        check_host(&mut options.host_config, &machine)?;
        Ok(options)
    }

    #[test]
    fn says_which_option_has_the_wrong_type() {
        for (body, expected) in [
            (r#"{"Tty": "yes"}"#, "Tty is not valid"),
            (r#"{"HostConfig": {"Memory": "1g"}}"#, "HostConfig.Memory is not valid"),
            (r#"{"HostConfig": {"Memory": 1.5}}"#, "HostConfig.Memory is not valid"),
            (r#"{"Cmd": [1]}"#, "Cmd is not valid"),
            (
                r#"{"HostConfig": {"RestartPolicy": {"Name": "sometimes"}}}"#,
                "HostConfig.RestartPolicy.Name is not valid",
            ),
        ] {
            let error = parse(body).unwrap_err();
            assert!(error.message.starts_with(expected), "{body}: {}", error.message);
        }
    }

    #[test]
    fn refuses_what_cannot_work() {
        for (options, expected) in [
            (r#""Env": ["=x"]"#, "invalid environment variable: =x"),
            (r#""WorkingDir": "abc""#, "the working directory 'abc' is invalid"),
            (r#""StopSignal": "FOO""#, "invalid signal: FOO"),
            (r#""Hostname": "a b""#, "invalid hostname format: a b"),
            (r#""ExposedPorts": {"abc/tcp": {}}"#, "invalid port specification"),
            (r#""Healthcheck": {"Test": ["CMD", "x"], "Interval": 5}"#, "Interval in Healthcheck"),
            (r#""Healthcheck": {"Test": ["CMD", "x"], "Retries": -1}"#, "Retries in Healthcheck"),
            (r#""Healthcheck": {"Test": ["FOO", "x"]}"#, "Healthcheck.Test must start with"),
            (r#""Healthcheck": {"Test": ["CMD"]}"#, "Healthcheck.Test needs a command"),
        ] {
            let error = checked(&format!(r#"{{"Cmd": ["sh"], {options}}}"#)).unwrap_err();
            assert!(error.message.starts_with(expected), "{options}: {}", error.message);
        }
        assert_eq!(checked("{}").unwrap_err().message, "no command specified");
        for (options, expected) in [
            (r#""RestartPolicy": {"Name": "always", "MaximumRetryCount": 3}"#, "invalid restart"),
            (r#""RestartPolicy": {"Name": "always"}, "AutoRemove": true"#, "can't create"),
            (r#""Memory": 1000"#, "Minimum memory limit allowed is 6MB"),
            (r#""Memory": 10000000, "MemorySwap": 5000"#, "Minimum memoryswap limit"),
            (r#""MemorySwap": 50000000"#, "You should always set the Memory limit"),
            (r#""Memory": 10000000, "MemoryReservation": 20000000"#, "Minimum memory limit can"),
            (r#""NanoCpus": 999000000000"#, "range of CPUs is from 0.01 to 4.00"),
            (r#""NanoCpus": 1000000000, "CpuPeriod": 100000"#, "Conflicting options"),
            (r#""CpuPeriod": 10"#, "CPU cfs period"),
            (r#""CpuQuota": 10"#, "CPU cfs quota"),
            (r#""ExtraHosts": ["foo"]"#, "bad format for add-host"),
            (r#""ExtraHosts": ["foo:bar"]"#, "invalid IP address in add-host"),
            (r#""PortBindings": {"80/tcp": [{"HostPort": "abc"}]}"#, "invalid port specification"),
            (r#""PortBindings": {"80/tcp": [{"HostIp": "abc"}]}"#, "invalid IP address"),
            (r#""PortBindings": {"80/sctp": [{}]}"#, "HostConfig.PortBindings"),
        ] {
            let body = format!(r#"{{"Cmd": ["sh"], "HostConfig": {{{options}}}}}"#);
            let error = checked(&body).unwrap_err();
            assert!(error.message.starts_with(expected), "{options}: {}", error.message);
        }
    }

    #[test]
    fn fills_in_defaults() {
        let host = checked(
            r#"{"Cmd": "sh", "HostConfig": {"Memory": 67108864, "PidsLimit": 0, "PortBindings": {"80": null}}}"#,
        )
        .unwrap()
        .host_config;
        assert_eq!(host.memory_swap, -1);
        assert_eq!(host.shm_size, 67_108_864);
        assert_eq!(host.pids_limit, None);
        assert_eq!(host.network_mode, "bridge");
        let binding = PortBinding { host_ip: "127.0.0.1".into(), host_port: String::new() };
        assert_eq!(host.port_bindings["80/tcp"], Some(vec![binding]));
    }

    #[test]
    fn limits_come_from_either_way_to_write_them() {
        let limits = |options: &str| {
            let body = format!(r#"{{"Cmd": ["sh"], "HostConfig": {{{options}}}}}"#);
            super::limits(&checked(&body).unwrap().host_config)
        };
        assert_eq!(limits(r#""NanoCpus": 500000000"#).nano_cpus, Some(500_000_000));
        assert_eq!(
            limits(r#""CpuPeriod": 50000, "CpuQuota": 100000"#).nano_cpus,
            Some(2_000_000_000)
        );
        assert_eq!(limits(r#""CpuQuota": -1"#).nano_cpus, None);
        assert_eq!(limits(r#""PidsLimit": -1"#).threads, None);
        assert_eq!(limits(r#""CpusetCpus": "2,0-1,1""#).processors, [0, 1, 2].into());
        assert_eq!(limits(""), Limits::default());
    }

    #[test]
    fn a_container_only_changes_its_own_settings_of_the_kernel() {
        let check = |name: &str| {
            let body =
                format!(r#"{{"Cmd": ["sh"], "HostConfig": {{"Sysctls": {{"{name}": "1"}}}}}}"#);
            checked(&body).map(|_| ()).map_err(|error| error.message)
        };
        for name in ["net.core.somaxconn", "fs.mqueue.msg_max", "kernel.shmmax"] {
            assert_eq!(check(name), Ok(()));
        }
        for name in ["vm.swappiness", "kernel.hostname", "net/core/somaxconn", "net...x"] {
            let expected = format!("sysctl \"{name}\" is not in a separate kernel namespace");
            assert_eq!(check(name), Err(expected));
        }
    }

    #[test]
    fn combines_the_image_and_the_request_like_docker() {
        let image = ImageSettings {
            cmd: Some(vec!["serve".into()]),
            entrypoint: Some(vec!["/start.sh".into()]),
            env: vec!["A=1".into(), "B=2".into()],
            labels: Labels::from([("from".into(), "image".into()), ("x".into(), "image".into())]),
            exposed_ports: BTreeSet::from(["80/tcp".into()]),
            healthcheck: Some(HealthCheck {
                test: vec!["CMD".into(), "check".into()],
                retries: 5,
                ..Default::default()
            }),
            ..Default::default()
        };
        let filled = |body: &str| {
            let mut config = parse(body).unwrap().config;
            fill_in(&mut config, &image);
            config
        };

        assert_eq!(filled("{}").command(), ["/start.sh", "serve"]);
        assert_eq!(filled(r#"{"Cmd": ["test"]}"#).command(), ["/start.sh", "test"]);
        assert_eq!(filled(r#"{"Entrypoint": ["sh"]}"#).command(), ["sh"], "without `serve`");
        assert_eq!(filled(r#"{"Entrypoint": ["sh"], "Cmd": ["-c"]}"#).command(), ["sh", "-c"]);
        assert_eq!(filled(r#"{"Entrypoint": [""], "Cmd": ["ls"]}"#).command(), ["ls"]);
        assert_eq!(filled(r#"{"Entrypoint": [], "Cmd": ["ls"]}"#).command(), ["ls"]);

        let config = filled(
            r#"{"Env": ["B=3", "C"], "Labels": {"x": "ours"}, "ExposedPorts": {"81/tcp": {}},
                "Healthcheck": {"Interval": 1000000}}"#,
        );
        assert_eq!(config.env, ["B=3", "C", "A=1"]);
        assert_eq!(config.labels["from"], "image");
        assert_eq!(config.labels["x"], "ours");
        assert_eq!(config.exposed_ports.len(), 2);
        let health = config.healthcheck.unwrap();
        assert_eq!((health.interval, health.retries), (1_000_000, 5));
        assert_eq!(health.test, ["CMD", "check"]);
    }
}
