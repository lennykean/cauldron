//! Which options wci knows, and what happens with the others.
//!
//! wci never ignores an option silently. Every option that a request sets is in one of these lists:
//!
//! - **Supported.** It is stored, and `inspect` shows it.
//! - **Refused.** Without the option, the program could miss something or behave differently.
//! - **Warned about.** The option only protects something else from the program, or only changes how
//!   fast it runs. A program that works with it also works without it.
//!
//! Anything else is refused as unknown, also options that Docker adds later. Clients such as
//! `docker` send every option they know, most of them empty. An empty one counts as not set.

use crate::api::{ApiError, Result};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

/// What to do with one option.
pub(crate) enum Rule {
    Keep,
    /// An object with its own options.
    Object(&'static Options),
    /// A list, or an object with names that the client chooses. The rules are for each value in it.
    Each(&'static Options),
    /// Refused, with the reason. The values in the list are fine: they ask for what wci does anyway.
    Refuse(&'static [&'static str], &'static str),
    /// Accepted with a warning, and the reason why nothing is lost.
    Warn(&'static [&'static str], &'static str),
    /// Not one option, but all in another list. The name does not matter.
    Also(&'static Options),
    /// Not an option, but something that `inspect` shows. Clients that copy a container send it
    /// back. Docker ignores it too.
    Shown,
}
use Rule::*;

pub(crate) type Options = [(&'static str, Rule)];

const NO_DEVICES: &str = "containers in the browser have no access to devices";
const NO_CGROUPS: &str = "wci has no cgroups";
const NO_DNS: &str = "wci answers name lookups itself";
const ONLY_SPEED: &str = "it only affects how the disk or the memory is shared";
const ONLY_WINDOWS: &str = "it is only for Windows containers";
const OWN_NAMESPACE: &str = "a container cannot share this with the PC or with another container";
const ONLY_IPV4: &str = "networks only have IPv4 addresses";
const ALWAYS_CONNECTED: &str = "containers in the same network can always reach each other";

pub(crate) const CONTAINER: &Options = &[
    ("Hostname", Keep),
    ("Domainname", Keep),
    ("User", Keep),
    ("AttachStdin", Keep),
    ("AttachStdout", Keep),
    ("AttachStderr", Keep),
    ("ExposedPorts", Keep),
    ("Tty", Keep),
    ("OpenStdin", Keep),
    ("StdinOnce", Keep),
    ("Env", Keep),
    ("Cmd", Keep),
    ("Healthcheck", Object(HEALTH_CHECK)),
    ("ArgsEscaped", Warn(&[], ONLY_WINDOWS)),
    ("Image", Keep),
    ("Volumes", Keep),
    ("WorkingDir", Keep),
    ("Entrypoint", Keep),
    ("NetworkDisabled", Refuse(&[], "use the network mode none")),
    ("MacAddress", Refuse(&[], "it belongs to a network, in NetworkingConfig")),
    ("OnBuild", Warn(&[], "it only matters when an image is built")),
    ("Labels", Keep),
    ("StopSignal", Keep),
    ("StopTimeout", Keep),
    ("Shell", Keep),
    ("HostConfig", Object(HOST)),
    ("NetworkingConfig", Object(&[("EndpointsConfig", Each(ENDPOINT))])),
];

const HEALTH_CHECK: &Options = &[
    ("Test", Keep),
    ("Interval", Keep),
    ("Timeout", Keep),
    ("Retries", Keep),
    ("StartPeriod", Keep),
    ("StartInterval", Keep),
];

const HOST: &Options = &[
    ("Binds", Keep),
    ("ContainerIDFile", Keep), // The client writes this file.
    ("LogConfig", Object(LOG)),
    ("NetworkMode", Keep),
    ("PortBindings", Keep),
    ("RestartPolicy", Object(RESTART_POLICY)),
    ("AutoRemove", Keep),
    ("VolumeDriver", Refuse(&["local"], "volumes always live in the browser's storage")),
    ("VolumesFrom", Keep),
    ("ConsoleSize", Keep),
    ("Annotations", Warn(&[], "they are only for other container runtimes")),
    ("CapAdd", Keep),
    ("CapDrop", Keep),
    ("CgroupnsMode", Refuse(&["private"], NO_CGROUPS)),
    ("Dns", Refuse(&[], NO_DNS)),
    ("DnsOptions", Keep),
    ("DnsSearch", Keep),
    ("ExtraHosts", Keep),
    ("GroupAdd", Keep),
    ("IpcMode", Refuse(&["private"], OWN_NAMESPACE)),
    ("Cgroup", Refuse(&[], NO_CGROUPS)),
    ("Links", Keep),
    ("OomScoreAdj", Warn(&[], ONLY_SPEED)),
    ("PidMode", Refuse(&[], OWN_NAMESPACE)),
    ("Privileged", Refuse(&[], "containers in the browser cannot get rights on the PC")),
    ("PublishAllPorts", Keep),
    ("ReadonlyRootfs", Keep),
    ("SecurityOpt", Keep), // `security` warns about some of them.
    ("StorageOpt", Refuse(&[], "the container's files have no limit of their own")),
    ("Tmpfs", Keep),
    ("UTSMode", Refuse(&[], OWN_NAMESPACE)),
    ("UsernsMode", Refuse(&[], OWN_NAMESPACE)),
    ("ShmSize", Keep),
    ("Sysctls", Keep),
    ("Runtime", Refuse(&[crate::describe::RUNTIME], "wci has only one way to run containers")),
    ("Isolation", Refuse(&["default"], ONLY_WINDOWS)),
    ("", Also(RESOURCES)),
    ("Ulimits", Keep),
    ("Mounts", Each(MOUNT)),
    ("MaskedPaths", Warn(&[], "a container only sees its own information in /proc")),
    ("ReadonlyPaths", Warn(&[], "a container only sees its own information in /proc")),
    ("OpenPorts", Keep), // Docker does not have this one.
];

/// These can still change when the container exists.
const RESOURCES: &Options = &[
    ("CpuShares", Keep),
    ("Memory", Keep),
    ("NanoCpus", Keep),
    ("CgroupParent", Refuse(&[], NO_CGROUPS)),
    ("BlkioWeight", Warn(&[], ONLY_SPEED)),
    ("BlkioWeightDevice", Warn(&[], ONLY_SPEED)),
    ("BlkioDeviceReadBps", Warn(&[], ONLY_SPEED)),
    ("BlkioDeviceWriteBps", Warn(&[], ONLY_SPEED)),
    ("BlkioDeviceReadIOps", Warn(&[], ONLY_SPEED)),
    ("BlkioDeviceWriteIOps", Warn(&[], ONLY_SPEED)),
    ("CpuPeriod", Keep),
    ("CpuQuota", Keep),
    ("CpuRealtimePeriod", Refuse(&[], NO_CGROUPS)),
    ("CpuRealtimeRuntime", Refuse(&[], NO_CGROUPS)),
    ("CpusetCpus", Keep),
    ("CpusetMems", Refuse(&[], NO_CGROUPS)),
    ("Devices", Refuse(&[], NO_DEVICES)),
    ("DeviceCgroupRules", Refuse(&[], NO_DEVICES)),
    ("DeviceRequests", Refuse(&[], NO_DEVICES)),
    ("KernelMemory", Refuse(&[], NO_CGROUPS)),
    ("KernelMemoryTCP", Refuse(&[], NO_CGROUPS)),
    ("MemoryReservation", Keep),
    ("MemorySwap", Keep),
    ("MemorySwappiness", Warn(&["-1"], ONLY_SPEED)),
    ("OomKillDisable", Refuse(&[], NO_CGROUPS)),
    ("Init", Keep),
    ("PidsLimit", Keep),
    ("CpuCount", Warn(&[], ONLY_WINDOWS)),
    ("CpuPercent", Warn(&[], ONLY_WINDOWS)),
    ("IOMaximumIOps", Warn(&[], ONLY_WINDOWS)),
    ("IOMaximumBandwidth", Warn(&[], ONLY_WINDOWS)),
];

const RESTART_POLICY: &Options = &[("Name", Keep), ("MaximumRetryCount", Keep)];

/// Only for Cauldron itself, see `change.rs`.
pub(crate) const CHANGE: &Options = &[("Env", Keep), ("PortBindings", Keep)];

pub(crate) const UPDATE: &Options = &[
    ("RestartPolicy", Object(RESTART_POLICY)),
    ("", Also(RESOURCES)),
    ("Ulimits", Refuse(&[], "a container keeps the ones that it was created with")),
];

/// `docker logs` works with every driver here, because wci keeps the logs itself.
const LOG: &Options = &[
    ("Type", Warn(&[crate::describe::LOG_DRIVER], "wci always keeps the logs itself")),
    ("Config", Warn(&[], "wci always keeps the logs itself")),
];

const IMAGE_MOUNT: &Options = &[("Subpath", Keep)];

const MOUNT: &Options = &[
    ("Type", Keep),
    ("Source", Keep),
    ("Target", Keep),
    ("ReadOnly", Keep),
    ("Consistency", Warn(&["default", "consistent"], ONLY_SPEED)),
    ("BindOptions", Object(BIND)),
    ("VolumeOptions", Object(VOLUME_MOUNT)),
    ("ImageOptions", Object(IMAGE_MOUNT)),
    ("TmpfsOptions", Object(TMPFS)),
    ("ClusterOptions", Refuse(&[], "Swarm is not supported")),
];

/// For the folders and files in volumes, which clients can mount by their path.
const BIND: &Options = &[
    ("Propagation", Refuse(&["rprivate"], "a container never sees what is mounted elsewhere")),
    ("NonRecursive", Refuse(&[], "nothing is mounted inside of a volume")),
    ("CreateMountpoint", Keep),
    ("ReadOnlyNonRecursive", Refuse(&[], "nothing is mounted inside of a volume")),
    ("ReadOnlyForceRecursive", Refuse(&[], "nothing is mounted inside of a volume")),
];

const VOLUME_MOUNT: &Options = &[
    ("NoCopy", Keep),
    ("Labels", Keep),
    ("Subpath", Keep),
    ("DriverConfig", Refuse(&[], "volumes always live in the browser's storage")),
];

const TMPFS: &Options = &[
    ("SizeBytes", Keep),
    ("Mode", Keep),
    ("Options", Refuse(&[], "use HostConfig.Tmpfs, which has the same options")),
];

const ENDPOINT: &Options = &[
    ("Aliases", Keep),
    ("MacAddress", Keep),
    (
        "IPAMConfig",
        Object(&[
            ("IPv4Address", Keep),
            ("IPv6Address", Refuse(&[], ONLY_IPV4)),
            ("LinkLocalIPs", Refuse(&[], ONLY_IPV4)),
        ]),
    ),
    ("Links", Keep),
    ("DriverOpts", Refuse(&[], "wci has only one kind of network")),
    ("GwPriority", Refuse(&[], "wci finds the way out itself")),
    ("NetworkID", Shown),
    ("EndpointID", Shown),
    ("Gateway", Shown),
    ("IPAddress", Shown),
    ("IPPrefixLen", Shown),
    ("IPv6Gateway", Shown),
    ("GlobalIPv6Address", Shown),
    ("GlobalIPv6PrefixLen", Shown),
    ("DNSNames", Shown),
];

pub(crate) const EXEC: &Options = &[
    ("AttachStdin", Keep),
    ("AttachStdout", Keep),
    ("AttachStderr", Keep),
    ("ConsoleSize", Keep),
    ("DetachKeys", Keep),
    ("Tty", Keep),
    ("Env", Keep),
    ("Cmd", Keep),
    ("Privileged", Refuse(&[], "containers in the browser cannot get rights on the PC")),
    ("User", Keep),
    ("WorkingDir", Keep),
    ("Detach", Shown), // Only counts when the command is started.
];

pub(crate) const EXEC_START: &Options = &[("Detach", Keep), ("Tty", Keep), ("ConsoleSize", Keep)];

pub(crate) const TERMINAL: &Options =
    &[("container", Keep), ("exec", Object(EXEC)), ("labels", Keep), ("history", Keep)];

pub(crate) const TERMINAL_CHANGE: &Options = &[("labels", Keep)];

pub(crate) const NETWORK: &Options = &[
    ("Name", Keep),
    ("CheckDuplicate", Shown), // Docker always checks, and so does wci.
    ("Driver", Refuse(&["bridge", "default"], "wci has only one kind of network, bridge")),
    ("Scope", Refuse(&["local"], "Swarm is not supported")),
    ("EnableIPv4", Keep),
    ("EnableIPv6", Refuse(&[], ONLY_IPV4)),
    (
        "IPAM",
        Object(&[
            ("Driver", Refuse(&["default"], "wci has only one way to choose addresses")),
            ("Config", Each(SUBNET)),
            ("Options", Refuse(&[], "wci has only one way to choose addresses")),
        ]),
    ),
    ("Internal", Keep),
    ("Attachable", Warn(&[], "every container can already connect to every network")),
    ("Ingress", Refuse(&[], "Swarm is not supported")),
    ("ConfigOnly", Refuse(&[], "Swarm is not supported")),
    ("ConfigFrom", Refuse(&[], "Swarm is not supported")),
    ("Options", Object(BRIDGE)),
    ("Labels", Keep),
];

const SUBNET: &Options = &[
    ("Subnet", Keep),
    ("IPRange", Keep),
    ("Gateway", Keep),
    ("AuxiliaryAddresses", Refuse(&[], "there are no other devices in the network")),
];

/// What Docker's own kind of network can do. Compose calls these `driver_opts`.
const BRIDGE: &Options = &[
    ("com.docker.network.bridge.name", Warn(&[], "it is only a name on the PC")),
    ("com.docker.network.driver.mtu", Warn(&[], ONLY_SPEED)),
    ("com.docker.network.bridge.enable_icc", Refuse(&["true"], ALWAYS_CONNECTED)),
    ("com.docker.network.bridge.enable_ip_masquerade", Refuse(&["true"], "use Internal")),
    ("com.docker.network.bridge.host_binding_ipv4", Refuse(&[], "set HostIp for each port")),
];

pub(crate) const CONNECT: &Options = &[("Container", Keep), ("EndpointConfig", Object(ENDPOINT))];

pub(crate) const DISCONNECT: &Options = &[("Container", Keep), ("Force", Keep)];

pub(crate) const VOLUME: &Options = &[
    ("Name", Keep),
    ("Driver", Refuse(&["local"], "volumes always live in the browser's storage")),
    ("DriverOpts", Object(VOLUME_DRIVER)),
    ("Labels", Keep),
    ("ClusterVolumeSpec", Refuse(&[], "Swarm is not supported")),
];

const VOLUME_DRIVER: &Options = &[
    ("rescue", Keep),
    ("type", Refuse(&[], "volumes always live in the browser's storage")),
    ("device", Refuse(&[], "volumes always live in the browser's storage")),
    ("o", Refuse(&[], "volumes always live in the browser's storage")),
];

/// Reads the body of a request. Returns the supported options, and warnings about others.
pub(crate) fn parse<T: DeserializeOwned>(
    options: &'static Options,
    body: &str,
) -> Result<(T, Vec<String>)> {
    let body = if body.trim().is_empty() { "{}" } else { body };
    let value: Value = serde_json::from_str(body)
        .map_err(|error| ApiError::invalid(format!("The body is not valid JSON: {error}")))?;
    let mut warnings = Vec::new();
    let kept = check(options, value, "", &mut warnings)?;
    Ok((read(kept, "")?, warnings))
}

/// Turns JSON into its type. `path` says where in the request it was, for the error message.
pub(crate) fn read<T: DeserializeOwned>(value: Value, path: &str) -> Result<T> {
    serde_path_to_error::deserialize(value).map_err(|error| {
        let path = match error.path().to_string().as_str() {
            "." => path.into(),
            inside => join(path, inside),
        };
        ApiError::invalid(format!("{path} is not valid: {}", error.inner()))
    })
}

fn check(
    options: &'static Options,
    value: Value,
    path: &str,
    warnings: &mut Vec<String>,
) -> Result<Value> {
    let Value::Object(given) = value else {
        let what = if path.is_empty() { "The body" } else { path };
        return Err(ApiError::invalid(format!("{what} must be an object")));
    };
    let mut kept = Map::new();
    for (name, value) in given {
        // Docker ignores upper and lower case in names, so `privileged` must not slip through.
        let Some((name, rule)) = find(options, &name) else {
            if is_unset(&value) {
                continue;
            }
            let path = join(path, &name);
            return Err(ApiError::invalid(format!("{path} is not an option that wci knows")));
        };
        if value.is_null() {
            continue;
        }
        let path = join(path, name);
        let value = match rule {
            Keep => value,
            Shown | Also(_) => continue,
            Object(options) => check(options, value, &path, warnings)?,
            Each(options) => match value {
                Value::Array(items) => (items.into_iter().enumerate())
                    .map(|(at, item)| check(options, item, &format!("{path}[{at}]"), warnings))
                    .collect::<Result<_>>()?,
                Value::Object(items) => (items.into_iter())
                    .map(|(key, item)| {
                        // `{"net": null}` means a connection without any options.
                        let item = if item.is_null() { Value::Object(Map::new()) } else { item };
                        let path = format!("{path}[\"{key}\"]");
                        Ok((key, check(options, item, &path, warnings)?))
                    })
                    .collect::<Result<_>>()?,
                _ => return Err(ApiError::invalid(format!("{path} must be a list or an object"))),
            },
            Refuse(same, _) | Warn(same, _) if is_unset(&value) || is_one_of(&value, same) => {
                continue;
            }
            Refuse(_, why) => {
                return Err(ApiError::invalid(format!("{path} is not supported: {why}")));
            }
            Warn(_, why) => {
                warnings.push(format!("{path} has no effect: {why}"));
                continue;
            }
        };
        if kept.insert(name.into(), value).is_some() {
            return Err(ApiError::invalid(format!("{path} is there twice")));
        }
    }
    Ok(Value::Object(kept))
}

fn find(options: &'static Options, name: &str) -> Option<(&'static str, &'static Rule)> {
    options.iter().find_map(|(known, rule)| match rule {
        Also(others) => find(others, name),
        _ => known.eq_ignore_ascii_case(name).then_some((*known, rule)),
    })
}

fn join(path: &str, name: &str) -> String {
    if path.is_empty() { name.into() } else { format!("{path}.{name}") }
}

fn is_unset(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(value) => !value,
        Value::Number(value) => value.as_f64() == Some(0.0),
        Value::String(value) => value.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(items) => items.values().all(is_unset),
    }
}

fn is_one_of(value: &Value, texts: &[&str]) -> bool {
    match value {
        Value::String(value) => texts.contains(&value.as_str()),
        Value::Number(value) => texts.contains(&value.to_string().as_str()),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(body: &str) -> Result<(Value, Vec<String>)> {
        super::parse(CONTAINER, body)
    }

    #[test]
    fn keeps_what_is_supported() {
        let (kept, warnings) = parse(r#"{"image": "a", "HostConfig": {"memory": 5}}"#).unwrap();
        assert_eq!(kept, serde_json::json!({"Image": "a", "HostConfig": {"Memory": 5}}));
        assert!(warnings.is_empty());
        assert_eq!(parse("").unwrap().0, serde_json::json!({}));
    }

    #[test]
    fn refuses_by_name() {
        for (body, expected) in [
            (r#"{"HostConfig": {"Privileged": true}}"#, "HostConfig.Privileged is not supported"),
            (r#"{"hostconfig": {"privileged": true}}"#, "HostConfig.Privileged is not supported"),
            (r#"{"HostConfig": {"PidMode": "host"}}"#, "HostConfig.PidMode is not supported"),
            (r#"{"Foo": 1}"#, "Foo is not an option that wci knows"),
            (r#"{"HostConfig": {"Foo": 1}}"#, "HostConfig.Foo is not an option"),
            (r#"{"HostConfig": []}"#, "HostConfig must be an object"),
            (r#"{"Image": "a", "image": "b"}"#, "Image is there twice"),
            (
                r#"{"HostConfig": {"Mounts": [{"Type": "volume"}, {"ClusterOptions": {"X": 1}}]}}"#,
                "HostConfig.Mounts[1].ClusterOptions is not supported",
            ),
            (
                r#"{"NetworkingConfig": {"EndpointsConfig": {"a": {"GwPriority": 5}}}}"#,
                r#"NetworkingConfig.EndpointsConfig["a"].GwPriority is not supported"#,
            ),
            ("[]", "The body must be an object"),
            ("{", "The body is not valid JSON"),
        ] {
            let error = parse(body).unwrap_err();
            assert_eq!(error.status, 400);
            assert!(error.message.starts_with(expected), "{body}: {}", error.message);
        }
    }

    #[test]
    fn warns_when_nothing_is_lost() {
        let (kept, warnings) = parse(r#"{"HostConfig": {"OomScoreAdj": 5}}"#).unwrap();
        assert_eq!(kept, serde_json::json!({"HostConfig": {}}));
        assert!(warnings[0].starts_with("HostConfig.OomScoreAdj has no effect"), "{warnings:?}");
    }

    #[test]
    fn empty_options_and_what_wci_does_anyway_are_fine() {
        let body = r#"{"Foo": null, "Bar": {"A": [], "B": ""}, "HostConfig": {"Privileged": false,
            "IpcMode": "private", "MemorySwappiness": -1, "Dns": [], "LogConfig": {"Type": "",
            "Config": {}}, "Devices": null}}"#;
        let (_, warnings) = parse(body).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
    }
}
