//! The configuration of a new container, from the flags of `run` and `create`.
//!
//! It has every field that Docker's client sends, also those that are empty: the engine shows them
//! again in `inspect`, and there an empty list is not the same as none.

use crate::checks::{self, Network};
use crate::flags::Flags;
use crate::go::print::quote;
use crate::go::units::parse_int;
use crate::json::{Json, Map, compact, json};
use crate::sys;
use std::net::IpAddr;

type Checked<T> = Result<T, String>;

/// The body of the request, without `ConsoleSize`.
pub fn request(flags: &Flags) -> Checked<Json> {
    if flags.changed("mac-address") && !flags.text("mac-address").is_empty() {
        mac_address(flags.text("mac-address"))?;
    }
    let swappiness = flags.int("memory-swappiness");
    if swappiness != -1 && !(0..=100).contains(&swappiness) {
        return Err(format!("invalid value: {swappiness}. Valid memory swappiness range is 0-100"));
    }
    let (binds, volumes) = volumes(flags)?;
    let (mut exposed, bindings) = published_ports(flags.list("publish"))?;
    for range in flags.list("expose") {
        let ports = port_range(range)
            .map_err(|problem| format!("invalid range format for --expose: {problem}"))?;
        for port in ports {
            exposed.insert(port, json!({}));
        }
    }
    let (devices, named_devices) = devices(flags)?;
    let env = environment(flags)?;
    let labels = key_values(flags, "label-file", "label", |_| None)
        .map_err(|problem| format!("--label-file: {problem}"))?;
    for (flag, name) in [("pid", "PID"), ("uts", "UTS"), ("userns", "USER"), ("cgroupns", "CGROUP")]
    {
        let mode = flags.text(flag);
        let valid = match (flag, mode) {
            (_, "" | "host") | ("cgroupns", "private") => true,
            ("pid", mode) => mode.strip_prefix("container:").is_some_and(|name| !name.is_empty()),
            _ => false,
        };
        if !valid {
            return Err(format!("--{flag}: invalid {name} mode"));
        }
    }
    let restart = restart_policy(flags.text("restart"))?;
    let log_options = flags.list("log-opt");
    if flags.text("log-driver") == "none" && !log_options.is_empty() {
        return Err("invalid logging opts for driver none".into());
    }
    let (security, unconfined) = security_options(flags.list("security-opt"))?;
    let paths = if unconfined { json!([]) } else { Json::Null };
    let mut storage = Map::new();
    for option in flags.list("storage-opt") {
        let (name, value) = option.split_once('=').ok_or("invalid storage option")?;
        storage.insert(name.into(), value.into());
    }
    let health = health_check(flags)?;
    let policy = restart["Name"].as_str().unwrap_or_default();
    if flags.on("rm") && !matches!(policy, "" | "no") {
        return Err("conflicting options: cannot specify both --restart and --rm".into());
    }

    let attach = flags.list("attach");
    let attaches = |stream: &str| attach.iter().any(|other| other == stream);
    let input = attaches("stdin") || flags.on("interactive");
    let entrypoint = match flags.text("entrypoint") {
        "" if !flags.changed("entrypoint") => Json::Null,
        program => json!([program]),
    };
    let command = &flags.args[1..];
    let mut config = json!({
        "Hostname": flags.text("hostname"),
        "Domainname": flags.text("domainname"),
        "User": flags.text("user"),
        "AttachStdin": input,
        "AttachStdout": attach.is_empty() || attaches("stdout"),
        "AttachStderr": attach.is_empty() || attaches("stderr"),
        "ExposedPorts": exposed,
        "Tty": flags.on("tty"),
        "OpenStdin": flags.on("interactive"),
        "StdinOnce": flags.on("interactive") && input,
        "Env": env,
        "Cmd": if command.is_empty() { Json::Null } else { command.into() },
        "Healthcheck": health,
        "Image": flags.args[0],
        "Volumes": volumes,
        "WorkingDir": flags.text("workdir"),
        "Entrypoint": entrypoint,
        "Labels": pairs(&labels),
        "StopSignal": flags.text("stop-signal"),
        "StopTimeout": if flags.changed("stop-timeout") { flags.int("stop-timeout").into() } else { Json::Null },
    });
    let mut host = json!({
        "Binds": or_null(binds),
        "ContainerIDFile": flags.text("cidfile"),
        "LogConfig": { "Type": flags.text("log-driver"), "Config": pairs(log_options) },
        "NetworkMode": network_mode(flags),
        "PortBindings": bindings,
        "RestartPolicy": restart,
        "AutoRemove": flags.on("rm"),
        "VolumeDriver": flags.text("volume-driver"),
        "VolumesFrom": list(flags, "volumes-from"),
        "ConsoleSize": [0, 0],
        "Annotations": pairs(flags.list("annotation")),
        "CapAdd": capabilities(flags.list("cap-add")),
        "CapDrop": capabilities(flags.list("cap-drop")),
        "CgroupnsMode": flags.text("cgroupns"),
        "Dns": flags.list("dns"),
        "DnsOptions": flags.list("dns-option"),
        "DnsSearch": flags.list("dns-search"),
        "ExtraHosts": list(flags, "add-host"),
        "GroupAdd": list(flags, "group-add"),
        "IpcMode": flags.text("ipc"),
        "Cgroup": "",
        "Links": list(flags, "link"),
        "OomScoreAdj": flags.int("oom-score-adj"),
        "PidMode": flags.text("pid"),
        "Privileged": flags.on("privileged"),
        "PublishAllPorts": flags.on("publish-all"),
        "ReadonlyRootfs": flags.on("read-only"),
        "SecurityOpt": or_null(security),
        "StorageOpt": storage,
        "Tmpfs": tmpfs(flags),
        "UTSMode": flags.text("uts"),
        "UsernsMode": flags.text("userns"),
        "ShmSize": flags.int("shm-size"),
        "Sysctls": pairs(flags.list("sysctl")),
        "Runtime": flags.text("runtime"),
        "Isolation": flags.text("isolation"),
        "CpuShares": flags.int("cpu-shares"),
        "Memory": flags.int("memory"),
        "NanoCpus": flags.int("cpus"),
        "CgroupParent": flags.text("cgroup-parent"),
        "BlkioWeight": flags.int("blkio-weight"),
        "BlkioWeightDevice": each(flags, "blkio-weight-device", checks::weight)?,
        "BlkioDeviceReadBps": each(flags, "device-read-bps", checks::rate)?,
        "BlkioDeviceWriteBps": each(flags, "device-write-bps", checks::rate)?,
        "BlkioDeviceReadIOps": each(flags, "device-read-iops", checks::operations)?,
        "BlkioDeviceWriteIOps": each(flags, "device-write-iops", checks::operations)?,
        "CpuPeriod": flags.int("cpu-period"),
        "CpuQuota": flags.int("cpu-quota"),
        "CpuRealtimePeriod": flags.int("cpu-rt-period"),
        "CpuRealtimeRuntime": flags.int("cpu-rt-runtime"),
        "CpusetCpus": flags.text("cpuset-cpus"),
        "CpusetMems": flags.text("cpuset-mems"),
        "Devices": devices,
        "DeviceCgroupRules": list(flags, "device-cgroup-rule"),
        "DeviceRequests": device_requests(flags, named_devices)?,
        "MemoryReservation": flags.int("memory-reservation"),
        "MemorySwap": flags.int("memory-swap"),
        "MemorySwappiness": swappiness,
        "OomKillDisable": flags.on("oom-kill-disable"),
        "PidsLimit": flags.int("pids-limit"),
        "Ulimits": ulimits(flags)?,
        "CpuCount": flags.int("cpu-count"),
        "CpuPercent": flags.int("cpu-percent"),
        "IOMaximumIOps": flags.int("io-maxiops"),
        "IOMaximumBandwidth": flags.int("io-maxbandwidth"),
        "Mounts": each(flags, "mount", checks::mount)?,
        "MaskedPaths": paths,
        "ReadonlyPaths": paths,
        "Init": if flags.changed("init") { flags.on("init").into() } else { Json::Null },
    });
    leave_out(&mut config, &["ExposedPorts", "Healthcheck", "StopSignal", "StopTimeout"]);
    leave_out(
        &mut host,
        &["Annotations", "StorageOpt", "Tmpfs", "Sysctls", "Runtime", "Mounts", "Init"],
    );
    let endpoints = networks(flags)?;
    config["HostConfig"] = host;
    config["NetworkingConfig"] = json!({ "EndpointsConfig": endpoints });
    Ok(config)
}

/// Removes fields that Docker's client leaves out if they are empty.
fn leave_out(object: &mut Json, names: &[&str]) {
    let Some(object) = object.as_object_mut() else { return };
    object.retain(|name, value| {
        let empty = match value {
            Json::Null => true,
            Json::String(text) => text.is_empty(),
            Json::Array(items) => items.is_empty(),
            Json::Object(fields) => fields.is_empty(),
            _ => false,
        };
        !(empty && names.contains(&name.as_str()))
    });
}

fn or_null(list: Vec<String>) -> Json {
    if list.is_empty() { Json::Null } else { list.into() }
}

fn list(flags: &Flags, name: &str) -> Json {
    or_null(flags.list(name).to_vec())
}

fn each(flags: &Flags, name: &str, read: impl Fn(&str) -> Checked<Json>) -> Checked<Vec<Json>> {
    flags.list(name).iter().map(|value| read(value)).collect()
}

/// `a=1` as an object. The last one counts.
pub fn pairs(values: &[String]) -> Map<String, Json> {
    let split = |value: &String| match value.split_once('=') {
        Some((name, value)) => (name.to_owned(), value.into()),
        None => (value.clone(), "".into()),
    };
    values.iter().map(split).collect()
}

/// Folders of the host and volumes with a name, and those without.
fn volumes(flags: &Flags) -> Checked<(Vec<String>, Map<String, Json>)> {
    let mut binds: Vec<String> = Vec::new();
    let mut volumes = Map::new();
    for volume in flags.list("volume") {
        let parts = volume_parts(volume)?;
        let Some(source) = parts else {
            volumes.insert(volume.clone(), json!({}));
            continue;
        };
        let mut bind = volume.clone();
        if source.starts_with('.')
            && let Ok(folder) = std::env::current_dir()
        {
            let path = checks::clean(&folder.join(&source).to_string_lossy());
            bind.replace_range(..source.len(), &path);
        }
        if !binds.contains(&bind) {
            binds.push(bind);
        }
    }
    Ok((binds, volumes))
}

/// The source of a volume `source:target:options`, or nothing if there is only a target.
fn volume_parts(volume: &str) -> Checked<Option<String>> {
    if volume.is_empty() {
        return Err("invalid empty volume spec".into());
    }
    if volume.len() <= 2 {
        return Ok(None);
    }
    let mut parts: Vec<String> = Vec::new();
    for part in volume.split(':') {
        // `C:\data` in Windows.
        match parts.last_mut() {
            Some(last) if last.len() == 1 && last.starts_with(char::is_alphabetic) => {
                last.push(':');
                last.push_str(part);
            }
            _ => parts.push(part.into()),
        }
    }
    let problem = |text: &str| Err(format!("invalid spec: {volume}: {text}"));
    if let Some(empty) = parts.iter().position(String::is_empty) {
        // Docker reads from the left and stops at the first problem.
        return problem(if empty > 2 && parts.len() > 3 {
            "too many colons"
        } else {
            "empty section between colons"
        });
    }
    if parts.len() > 3 {
        return problem("too many colons");
    }
    Ok((parts.len() > 1).then(|| parts.swap_remove(0)))
}

fn tmpfs(flags: &Flags) -> Map<String, Json> {
    let split = |value: &String| match value.split_once(':') {
        Some((path, options)) => (path.to_owned(), options.into()),
        None => (value.clone(), "".into()),
    };
    flags.list("tmpfs").iter().map(split).collect()
}

/// Which ports are open to the outside, and where. The first part has their names only.
pub fn published_ports(ports: &[String]) -> Checked<(Map<String, Json>, Map<String, Json>)> {
    let mut exposed = Map::new();
    let mut bindings = Map::new();
    let ports: Vec<String> = ports.iter().map(|port| short_port(port)).collect::<Checked<_>>()?;
    for port in &ports {
        for (name, binding) in published_port(port)? {
            exposed.insert(name.clone(), json!({}));
            let list = bindings.entry(name).or_insert_with(|| json!([]));
            if let Some(list) = list.as_array_mut() {
                list.push(binding);
            }
        }
    }
    Ok((exposed, bindings))
}

/// `published=80,target=8080` as `80:8080/tcp`
fn short_port(port: &str) -> Checked<String> {
    if !port.contains('=') {
        return Ok(port.into());
    }
    let (mut published, mut target, mut protocol) = ("", "", "tcp");
    for field in port.split(',') {
        match field.split_once('=') {
            Some(("published", value)) => published = value,
            Some(("target", value)) => target = value,
            Some(("protocol", value)) => protocol = value,
            Some((name, _)) if !name.is_empty() => {}
            _ => {
                return Err(format!(
                    "invalid publish opts format (should be name=value but got '{field}')"
                ));
            }
        }
    }
    Ok(format!("{published}:{target}/{protocol}"))
}

fn published_port(port: &str) -> Checked<Vec<(String, Json)>> {
    let mut parts = port.rsplitn(3, ':');
    let container = parts.next().unwrap_or_default();
    let host = parts.next().unwrap_or_default();
    let mut address = parts.next().unwrap_or_default().to_owned();
    let (range, protocol) = container.split_once('/').unwrap_or((container, ""));
    if range.is_empty() {
        return Err(format!("no port specified: {port}<empty>"));
    }
    let protocol = if protocol.is_empty() { "tcp".into() } else { protocol.to_lowercase() };
    if !matches!(protocol.as_str(), "tcp" | "udp" | "sctp") {
        return Err(format!("invalid proto: {protocol}"));
    }
    if let Some(inner) = address.strip_prefix('[') {
        address = inner.strip_suffix(']').unwrap_or(inner).into();
    }
    if !address.is_empty() && address.parse::<IpAddr>().is_err() {
        return Err(format!("invalid IP address: {address}"));
    }
    let (first, last) = range_of(range).map_err(|_| format!("invalid containerPort: {range}"))?;
    let mut host_range = (0, 0);
    if !host.is_empty() {
        host_range = range_of(host).map_err(|_| format!("invalid hostPort: {host}"))?;
        if last - first != host_range.1 - host_range.0 && last != first {
            return Err(format!(
                "invalid ranges specified for container and host Ports: {range} and {host}"
            ));
        }
    }
    let binding = |port: i64| {
        let host = match host {
            "" => String::new(),
            // One port of the container gets any free one of several.
            _ if first == last && host_range.0 != host_range.1 => {
                format!("{}-{}", host_range.0, host_range.1)
            }
            _ => (host_range.0 + port - first).to_string(),
        };
        (format!("{port}/{protocol}"), json!({ "HostIp": address, "HostPort": host }))
    };
    Ok((first..=last).map(binding).collect())
}

/// `80/tcp` for each port of `80-90/tcp`.
fn port_range(text: &str) -> Checked<Vec<String>> {
    if text.is_empty() {
        return Err("invalid port range: value is empty".into());
    }
    let (range, protocol) = text.split_once('/').unwrap_or((text, ""));
    let (first, last) = range_of(range).map_err(|problem| {
        if problem.starts_with("invalid port range") {
            format!("invalid port range: {text}")
        } else {
            problem
        }
    })?;
    let protocol = if protocol.is_empty() { "tcp".into() } else { protocol.to_lowercase() };
    Ok((first..=last).map(|port| format!("{port}/{protocol}")).collect())
}

fn range_of(text: &str) -> Checked<(i64, i64)> {
    let (first, last) = text.split_once('-').unwrap_or((text, text));
    let first_port =
        port_number(first).map_err(|problem| format!("invalid start port '{first}': {problem}"))?;
    if first == last {
        return Ok((first_port, first_port));
    }
    let last_port =
        port_number(last).map_err(|problem| format!("invalid end port '{last}': {problem}"))?;
    if last_port < first_port {
        return Err(format!("invalid port range: {text}"));
    }
    Ok((first_port, last_port))
}

pub fn port_number(text: &str) -> Checked<i64> {
    if text.is_empty() {
        return Err("value is empty".into());
    }
    let port = parse_int(text, 10)
        .map_err(|problem| problem.rsplit(": ").next().unwrap_or_default().to_owned())?;
    if (0..=65535).contains(&port) {
        Ok(port)
    } else {
        Err("value out of range (0–65535)".into())
    }
}

/// Devices with a path, and those with a name such as `vendor.com/gpu=0`.
fn devices(flags: &Flags) -> Checked<(Vec<Json>, Vec<String>)> {
    let (mut devices, mut named) = (Vec::new(), Vec::new());
    for device in flags.list("device") {
        if is_device_name(device) {
            named.push(device.clone());
        } else {
            devices.push(self::device(device)?);
        }
    }
    Ok((devices, named))
}

fn is_device_name(text: &str) -> bool {
    let Some((kind, name)) = text.split_once('=') else { return false };
    let Some((vendor, class)) = kind.split_once('/') else { return false };
    let is_word = |word: &str, more: &str| {
        let ends = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
        ends(word.chars().next())
            && ends(word.chars().last())
            && word.chars().all(|c| c.is_ascii_alphanumeric() || more.contains(c))
    };
    vendor.starts_with(|c: char| c.is_ascii_alphabetic())
        && is_word(vendor, "_-.")
        && class.starts_with(|c: char| c.is_ascii_alphabetic())
        && is_word(class, "_-")
        && is_word(name, "_-.:")
}

fn device(text: &str) -> Checked<Json> {
    let is_access = |text: &str| {
        !text.is_empty()
            && text.chars().all(|c| "rwm".contains(c))
            && text.chars().all(|c| text.matches(c).count() == 1)
    };
    let parts: Vec<&str> = text.split(':').collect();
    if parts.len() > 3 || parts[0].is_empty() {
        return Err(format!("bad format for path: {text}"));
    }
    let clean = checks::clean;
    let (source, target, access, checked) = match parts[..] {
        [path] => (clean(path), clean(path), "rwm", path),
        [path, access] if is_access(access) => (clean(path), clean(path), access, path),
        [source, target] => (source.into(), clean(target), "rwm", target),
        [_, _, access] if !is_access(access) => {
            return Err(format!("bad mode specified: {access}"));
        }
        [source, target, access] => (source.into(), target.into(), access, target),
        _ => return Err(format!("invalid device specification: {text}")),
    };
    if !checked.starts_with('/') {
        return Err(format!("{checked} is not an absolute path"));
    }
    Ok(json!({
        "PathOnHost": source,
        "PathInContainer": target,
        "CgroupPermissions": access,
    }))
}

fn device_requests(flags: &Flags, named: Vec<String>) -> Checked<Json> {
    let mut requests = Vec::new();
    for value in flags.list("gpus") {
        requests.push(checks::gpus(value)?);
    }
    if !named.is_empty() {
        requests.push(json!({
            "Driver": "cdi", "Count": 0, "DeviceIDs": named, "Capabilities": null, "Options": null,
        }));
    }
    Ok(if requests.is_empty() { Json::Null } else { requests.into() })
}

/// Sorted by name, because the last limit with a name counts.
fn ulimits(flags: &Flags) -> Checked<Vec<Json>> {
    let mut limits = std::collections::BTreeMap::new();
    for value in flags.list("ulimit") {
        let limit = checks::ulimit(value)?;
        limits.insert(limit["Name"].to_string(), limit);
    }
    Ok(limits.into_values().collect())
}

fn capabilities(names: &[String]) -> Json {
    let mut names: Vec<String> = names
        .iter()
        .map(|name| name.to_uppercase())
        .map(|name| match name.as_str() {
            "ALL" => name,
            _ if name.starts_with("CAP_") => name,
            _ => format!("CAP_{name}"),
        })
        .collect();
    names.sort();
    names.dedup();
    or_null(names)
}

/// The variables from files, and then those from the command line. A name without a value has that
/// of the user.
pub fn environment(flags: &Flags) -> Checked<Vec<String>> {
    let own = |name: &str| std::env::var(name).ok();
    key_values(flags, "env-file", "env", own).map_err(|problem| format!("--env-file: {problem}"))
}

fn key_values(
    flags: &Flags,
    files: &str,
    values: &str,
    own: impl Fn(&str) -> Option<String>,
) -> Checked<Vec<String>> {
    let mut all = Vec::new();
    for file in flags.list(files) {
        all.extend(read_key_values(file, &own)?);
    }
    all.extend(flags.list(values).iter().cloned());
    Ok(all)
}

fn read_key_values(path: &str, own: &impl Fn(&str) -> Option<String>) -> Checked<Vec<String>> {
    let content = std::fs::read(path)
        .map_err(|error| format!("open {path}: {}", crate::engine::describe(&error)))?;
    let mut values = Vec::new();
    for (number, line) in content.split(|byte| *byte == b'\n').enumerate() {
        let problem = |text: String| format!("invalid env file ({path}): {text}");
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let line = line.strip_prefix(b"\xEF\xBB\xBF").filter(|_| number == 0).unwrap_or(line);
        let text = std::str::from_utf8(line).map_err(|_| {
            let bytes: Vec<String> = line.iter().map(u8::to_string).collect();
            let bytes = bytes.join(" ");
            problem(format!("invalid utf8 bytes at line {}: [{bytes}]", number + 1))
        })?;
        let text = text.trim_start();
        if text.is_empty() || text.starts_with('#') {
            continue;
        }
        let (name, has_value) = match text.split_once('=') {
            Some((name, _)) => (name, true),
            None => (text, false),
        };
        if name.is_empty() {
            return Err(problem(format!("no variable name on line '{text}'")));
        }
        if name.contains([' ', '\t']) {
            return Err(problem(format!("variable '{name}' contains whitespaces")));
        }
        if has_value {
            values.push(text.into());
        } else if let Some(value) = own(name) {
            values.push(format!("{name}={value}"));
        }
    }
    Ok(values)
}

pub fn restart_policy(text: &str) -> Checked<Json> {
    let (name, count) = text.split_once(':').unwrap_or((text, ""));
    if name.is_empty() && !text.is_empty() {
        return Err("invalid restart policy format: no policy provided before colon".into());
    }
    let count = match count {
        "" => 0,
        count => parse_int(count, 10)
            .map_err(|_| "invalid restart policy format: maximum retry count must be an integer")?,
    };
    Ok(json!({ "Name": name, "MaximumRetryCount": count }))
}

/// The options, and whether the paths of the system are not to be protected.
fn security_options(options: &[String]) -> Checked<(Vec<String>, bool)> {
    let mut result = Vec::new();
    let mut unconfined = false;
    for option in options {
        let parts = option.split_once('=').or_else(|| option.split_once(':'));
        let (name, value) = parts.unwrap_or((option, ""));
        if value.is_empty() && name != "no-new-privileges" {
            return Err(format!("invalid --security-opt: {}", quote(option)));
        }
        if option == "systempaths=unconfined" {
            unconfined = true;
        } else if name == "seccomp" && !matches!(value, "builtin" | "unconfined") {
            let profile = std::fs::read_to_string(value).map_err(|error| {
                let error = crate::engine::describe(&error);
                format!("opening seccomp profile ({value}) failed: open {value}: {error}")
            })?;
            result.push(format!("seccomp={}", compact(&profile)));
        } else {
            result.push(option.clone());
        }
    }
    Ok((result, unconfined))
}

fn health_check(flags: &Flags) -> Checked<Json> {
    const TIMES: &[(&str, &str)] = &[
        ("health-interval", "Interval"),
        ("health-timeout", "Timeout"),
        ("health-retries", "Retries"),
        ("health-start-period", "StartPeriod"),
        ("health-start-interval", "StartInterval"),
    ];
    let command = flags.text("health-cmd");
    let given = !command.is_empty() || TIMES.iter().any(|(flag, _)| flags.int(flag) != 0);
    if flags.on("no-healthcheck") {
        if given {
            return Err("--no-healthcheck conflicts with --health-* options".into());
        }
        return Ok(json!({ "Test": ["NONE"] }));
    }
    if !given {
        return Ok(Json::Null);
    }
    let mut check = Map::new();
    if !command.is_empty() {
        check.insert("Test".into(), json!(["CMD-SHELL", command]));
    }
    for (flag, field) in TIMES {
        let value = flags.int(flag);
        if value < 0 {
            return Err(format!("--{flag} cannot be negative"));
        }
        if value != 0 {
            check.insert((*field).into(), value.into());
        }
    }
    Ok(check.into())
}

pub fn mac_address(text: &str) -> Checked<String> {
    let bad = || format!("{text} is not a valid mac address");
    let address = text.trim();
    let (separator, digits) = match address.chars().find(|c| ":-.".contains(*c)) {
        Some('.') => ('.', 4),
        Some(separator) => (separator, 2),
        None => return Err(bad()),
    };
    let parts: Vec<&str> = address.split(separator).collect();
    let is_part = |part: &&str| part.len() == digits && part.bytes().all(|b| b.is_ascii_hexdigit());
    let length = parts.len() * digits / 2;
    if !parts.iter().all(is_part) || ![6, 8, 20].contains(&length) {
        return Err(bad());
    }
    let digits = parts.concat().to_lowercase();
    let pairs: Vec<&str> = (0..length).map(|at| &digits[at * 2..at * 2 + 2]).collect();
    Ok(pairs.join(":"))
}

fn is_user_defined(network: &str) -> bool {
    !matches!(network, "default" | "bridge" | "host" | "none") && !network.starts_with("container:")
}

/// The first network, because the container only has one of them from the beginning in old versions
/// of Docker.
fn network_mode(flags: &Flags) -> String {
    let network = flags.list("network").first();
    network.and_then(|value| checks::network(value).ok()).map_or("default".into(), |n| n.target)
}

fn networks(flags: &Flags) -> Checked<Map<String, Json>> {
    let given = flags.list("network");
    let mut networks: Vec<Network> =
        given.iter().map(|value| checks::network(value)).collect::<Checked<_>>()?;
    if networks.is_empty() {
        networks.push(Network { target: "default".into(), ..Network::default() });
    }
    let single = given.len() == 1;
    let mut endpoints = Map::new();
    let mut user_defined = Vec::new();
    for (at, mut network) in networks.into_iter().enumerate() {
        user_defined.push(is_user_defined(&network.target));
        let links = if at == 0 { apply_flags(&mut network, flags)? } else { Vec::new() };
        let endpoint = endpoint(&network, &links)?;
        if endpoints.contains_key(&network.target) {
            let name = quote(&network.target);
            return Err(format!("network {name} is specified multiple times"));
        }
        // Nothing is special about it, so `NetworkMode` says it all.
        if single && endpoint == self::endpoint(&Network::default(), &[]).unwrap_or_default() {
            continue;
        }
        endpoints.insert(network.target, endpoint);
    }
    if user_defined.contains(&true) && user_defined.contains(&false) {
        return Err("conflicting options: cannot attach both user-defined and non-user-defined network-modes".into());
    }
    Ok(endpoints)
}

/// Flags such as `--ip` are about the first network. Returns the links.
fn apply_flags(network: &mut Network, flags: &Flags) -> Checked<Vec<String>> {
    let conflict = |both: &str| Err(format!("conflicting options: cannot specify both {both}"));
    let aliases = flags.list("network-alias");
    if !network.aliases.is_empty() && !aliases.is_empty() {
        return conflict("--network-alias and per-network alias");
    }
    if !network.ip.is_empty() && !flags.text("ip").is_empty() {
        return conflict("--ip and per-network IPv4 address");
    }
    if !network.ip6.is_empty() && !flags.text("ip6").is_empty() {
        return conflict("--ip6 and per-network IPv6 address");
    }
    if !network.mac.is_empty() && !flags.text("mac-address").is_empty() {
        return conflict("--mac-address and per-network MAC address");
    }
    let link_local = flags.list("link-local-ip");
    if !network.link_local.is_empty() && !link_local.is_empty() {
        return conflict("--link-local-ip and per-network link-local IP addresses");
    }
    if !aliases.is_empty() {
        network.aliases = aliases.to_vec();
    }
    for (field, flag) in
        [(&mut network.ip, "ip"), (&mut network.ip6, "ip6"), (&mut network.mac, "mac-address")]
    {
        if !flags.text(flag).is_empty() {
            *field = flags.text(flag).into();
        }
    }
    if !link_local.is_empty() {
        // Docker's client leaves out what is no address.
        network.link_local = link_local.iter().filter_map(|text| checks::parse_ip(text)).collect();
    }
    Ok(if is_user_defined(&network.target) { flags.list("link").to_vec() } else { Vec::new() })
}

/// How a container joins one network.
pub fn endpoint(network: &Network, links: &[String]) -> Checked<Json> {
    if !network.target.is_empty()
        && !is_user_defined(&network.target)
        && !network.aliases.is_empty()
    {
        return Err("network-scoped aliases are only supported for user-defined networks".into());
    }
    let addresses =
        !network.ip.is_empty() || !network.ip6.is_empty() || !network.link_local.is_empty();
    let mut ipam = json!({
        "IPv4Address": network.ip,
        "IPv6Address": network.ip6,
        "LinkLocalIPs": network.link_local,
    });
    leave_out(&mut ipam, &["IPv4Address", "IPv6Address", "LinkLocalIPs"]);
    let mac = if network.mac.is_empty() { String::new() } else { mac_address(&network.mac)? };
    let options = &network.driver_options;
    Ok(json!({
        "IPAMConfig": if addresses { ipam } else { Json::Null },
        "Links": or_null(links.to_vec()),
        "Aliases": or_null(network.aliases.clone()),
        "DriverOpts": if options.is_empty() { Json::Null } else { options.clone().into() },
        "GwPriority": network.priority,
        "NetworkID": "",
        "EndpointID": "",
        "Gateway": "",
        "IPAddress": "",
        "MacAddress": mac,
        "IPPrefixLen": 0,
        "IPv6Gateway": "",
        "GlobalIPv6Address": "",
        "GlobalIPv6PrefixLen": 0,
        "DNSNames": null,
    }))
}

/// The size of the user's window, as height and width.
pub fn console_size() -> Json {
    sys::window_size(sys::OUTPUT).map_or(json!([0, 0]), |size| json!([size.rows, size.columns]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ports() {
        let ports = |text: &str| {
            published_ports(&[text.into()]).map(|(_, bindings)| Json::from(bindings).to_string())
        };
        for (text, expected) in [
            ("80", r#"{"80/tcp":[{"HostIp":"","HostPort":""}]}"#),
            ("8080:80", r#"{"80/tcp":[{"HostIp":"","HostPort":"8080"}]}"#),
            ("127.0.0.1::53/udp", r#"{"53/udp":[{"HostIp":"127.0.0.1","HostPort":""}]}"#),
            ("[::1]:1:2", r#"{"2/tcp":[{"HostIp":"::1","HostPort":"1"}]}"#),
            ("8000-8010:80", r#"{"80/tcp":[{"HostIp":"","HostPort":"8000-8010"}]}"#),
            (
                "10-11:20-21",
                r#"{"20/tcp":[{"HostIp":"","HostPort":"10"}],"21/tcp":[{"HostIp":"","HostPort":"11"}]}"#,
            ),
            ("target=80,published=81", r#"{"80/tcp":[{"HostIp":"","HostPort":"81"}]}"#),
        ] {
            assert_eq!(ports(text).unwrap(), expected, "{text}");
        }
        for (text, problem) in [
            ("80:", "no port specified: 80:<empty>"),
            ("x", "invalid containerPort: x"),
            ("x:80", "invalid hostPort: x"),
            ("80/icmp", "invalid proto: icmp"),
            ("a:1:2", "invalid IP address: a"),
            ("1-2:3-5", "invalid ranges specified for container and host Ports: 3-5 and 1-2"),
        ] {
            assert_eq!(ports(text).unwrap_err(), problem);
        }
    }

    #[test]
    fn reads_devices() {
        let device = |text| super::device(text).map(|device| device.to_string());
        assert_eq!(
            device("/dev/a:/dev/b:r").unwrap(),
            r#"{"PathOnHost":"/dev/a","PathInContainer":"/dev/b","CgroupPermissions":"r"}"#
        );
        assert_eq!(device("/dev/a:x").unwrap_err(), "x is not an absolute path");
        assert_eq!(device("/dev/a:/b:q").unwrap_err(), "bad mode specified: q");
        assert!(is_device_name("vendor.com/gpu=0") && !is_device_name("/dev/a=b"));
    }

    #[test]
    fn reads_volumes() {
        assert_eq!(volume_parts("/data"), Ok(None));
        assert_eq!(volume_parts("data:/data:ro"), Ok(Some("data".into())));
        assert_eq!(
            volume_parts("aa:/b:ro:x").unwrap_err(),
            "invalid spec: aa:/b:ro:x: too many colons"
        );
        assert_eq!(
            volume_parts("aa::x").unwrap_err(),
            "invalid spec: aa::x: empty section between colons"
        );
    }

    #[test]
    fn reads_mac_addresses() {
        assert_eq!(mac_address("02-42-AC-11-00-02"), Ok("02:42:ac:11:00:02".into()));
        assert_eq!(mac_address("0242.ac11.0002"), Ok("02:42:ac:11:00:02".into()));
        assert!(mac_address("02:42").is_err() && mac_address("nope").is_err());
    }
}
