//! What users write as the values of flags: how it is checked, and what it means. The messages are
//! those of Docker's client.

use crate::go::print::quote;
use crate::go::units::{parse_float, parse_int, parse_memory};
use serde_json::{Map, Value as Json, json};
use std::net::IpAddr;

type Checked<T = String> = Result<T, String>;

/// Returns the value as it is used from then on. `kind` and `check` are those of a flag.
pub fn check(kind: &str, check: &str, value: &str) -> Checked<Vec<String>> {
    let one = |value: Checked| value.map(|value| vec![value]);
    let same = || value.to_owned();
    match (kind, check) {
        ("", _) => one(parse_bool(value).map(|on| on.to_string())),
        ("int", _) => one(parse_int(value, 0).map(|number| number.to_string())),
        ("uint16", _) => one(parse_unsigned(value, 0, 16).map(|number| number.to_string())),
        ("uint", _) => one(parse_unsigned(value, 0, 64).map(|number| number.to_string())),
        ("float", _) => one(parse_float(value).map(|_| same())),
        ("duration", _) => one(crate::go::time::parse_duration(value).map(|time| time.to_string())),
        ("bytes", "swap") if value == "-1" => one(Ok(same())),
        ("bytes", _) => one(parse_memory(value).map(|bytes| bytes.to_string())),
        ("decimal", _) => one(cpus(value).map(|nanos| nanos.to_string())),
        ("ip", _) if value.is_empty() => Ok(Vec::new()),
        ("ip", _) => one(parse_ip(value).ok_or(format!("failed to parse IP: {}", quote(value)))),
        ("strings", _) if value.is_empty() => Ok(Vec::new()),
        ("strings", _) => csv(value),
        ("ipSlice", _) => list_without_quotes(value, |text| {
            parse_ip(text).ok_or(format!("invalid string being converted to IP address: {text}"))
        }),
        ("ipNetSlice", _) => list_without_quotes(value, |text| {
            parse_network(text).ok_or(format!("invalid string being converted to CIDR: {text}"))
        }),
        ("filter", _) if value.is_empty() => Ok(Vec::new()),
        ("filter", _) => one(match value.split_once('=') {
            Some((name, value)) => Ok(format!("{}={}", name.trim().to_lowercase(), value.trim())),
            None => Err("bad format of filter (expected name=value)".into()),
        }),
        ("mount", _) => one(mount(value).map(|_| same())),
        ("network", _) => one(network(value).map(|_| same())),
        ("ulimit", _) => one(ulimit(value).map(|_| same())),
        ("gpu-request", _) => one(gpus(value).map(|_| same())),
        (_, "stream") => one(match value.to_lowercase().as_str() {
            stream @ ("stdin" | "stdout" | "stderr") => Ok(stream.into()),
            _ => Err("valid streams are STDIN, STDOUT and STDERR".into()),
        }),
        (_, "weight") => one(weight(value).map(|_| same())),
        (_, "rate") => one(rate(value).map(|_| same())),
        (_, "operations") => one(operations(value).map(|_| same())),
        (_, "device-rule") => one(device_rule(value)),
        (_, "ip") => one(ip(value)),
        (_, "domain") => one(domain(value)),
        (_, "env") => one(env(value)),
        (_, "extra-host") => one(extra_host(value)),
        (_, "label") => one(label(value)),
        (_, "link") => one(link(value).map(|_| same())),
        (_, "sysctl") => one(sysctl(value)),
        _ => one(Ok(same())),
    }
}

/// `strconv.ParseBool`
pub fn parse_bool(value: &str) -> Checked<bool> {
    match value {
        "1" | "t" | "T" | "true" | "TRUE" | "True" => Ok(true),
        "0" | "f" | "F" | "false" | "FALSE" | "False" => Ok(false),
        _ => Err(format!("strconv.ParseBool: parsing {}: invalid syntax", quote(value))),
    }
}

/// `strconv.ParseUint`
pub fn parse_unsigned(value: &str, base: u32, bits: u32) -> Checked<u64> {
    let fail = |problem| Err(format!("strconv.ParseUint: parsing {}: {problem}", quote(value)));
    if value.starts_with(['+', '-']) {
        return fail("invalid syntax");
    }
    // Large enough numbers do not exist among the options, so the signed one is sufficient.
    match parse_int(value, base) {
        Ok(number) if bits < 64 && number >= 1 << bits => fail("value out of range"),
        Ok(number) => Ok(number as u64),
        Err(message) if message.ends_with("out of range") => fail("value out of range"),
        Err(_) => fail("invalid syntax"),
    }
}

/// An address, as Go writes it.
pub fn parse_ip(value: &str) -> Option<String> {
    let address: IpAddr = value.trim().parse().ok()?;
    Some(address.to_canonical().to_string())
}

/// `10.0.0.5/24` becomes `10.0.0.0/24`.
fn parse_network(value: &str) -> Option<String> {
    let (address, bits) = value.trim().split_once('/')?;
    let (address, bits): (IpAddr, u32) = (address.parse().ok()?, bits.parse().ok()?);
    let network: IpAddr = match address {
        IpAddr::V4(address) if bits <= 32 => {
            let mask = u32::MAX.checked_shl(32 - bits).unwrap_or(0);
            (u32::from(address) & mask).to_be_bytes().into()
        }
        IpAddr::V6(address) if bits <= 128 => {
            let mask = u128::MAX.checked_shl(128 - bits).unwrap_or(0);
            (u128::from(address) & mask).to_be_bytes().into()
        }
        _ => return None,
    };
    Some(format!("{network}/{bits}"))
}

fn list_without_quotes(value: &str, read: impl Fn(&str) -> Checked) -> Checked<Vec<String>> {
    let plain = value.replace(['"', '\'', '`'], "");
    if plain.is_empty() {
        return Ok(Vec::new());
    }
    csv(&plain)?.iter().map(|text| read(text)).collect()
}

/// One line with commas between the fields, and quotes around those that have commas in them.
pub fn csv(text: &str) -> Checked<Vec<String>> {
    let line = text.split_once('\n').map_or(text, |(line, _)| line);
    if line.is_empty() {
        return Err("EOF".into());
    }
    let mut fields = Vec::new();
    let mut rest = line;
    loop {
        let column = |rest: &str| line.len() - rest.len() + 1;
        if let Some(mut quoted) = rest.strip_prefix('"') {
            let mut field = String::new();
            loop {
                let Some((part, after)) = quoted.split_once('"') else {
                    let at = line.len() + 1;
                    return Err(format!(
                        "parse error on line 1, column {at}: extraneous or missing \" in quoted-field"
                    ));
                };
                field.push_str(part);
                quoted = after;
                match after.strip_prefix('"') {
                    Some(after) => {
                        field.push('"');
                        quoted = after;
                    }
                    None => break,
                }
            }
            fields.push(field);
            if quoted.is_empty() {
                return Ok(fields);
            }
            let Some(after) = quoted.strip_prefix(',') else {
                let at = column(quoted) - 1;
                return Err(format!(
                    "parse error on line 1, column {at}: extraneous or missing \" in quoted-field"
                ));
            };
            rest = after;
            continue;
        }
        let (field, after) = match rest.split_once(',') {
            Some((field, after)) => (field, Some(after)),
            None => (rest, None),
        };
        if let Some(at) = field.find('"') {
            let at = column(rest) + at;
            return Err(format!("parse error on line 1, column {at}: bare \" in non-quoted field"));
        }
        fields.push(field.into());
        match after {
            Some(after) => rest = after,
            None => return Ok(fields),
        }
    }
}

/// `1.5` or `3/2` CPUs, in billionths.
pub fn cpus(value: &str) -> Checked<i64> {
    let bad = || format!("failed to parse {value} as a rational number");
    let imprecise = || "value is too precise".to_owned();
    const NANO: i128 = 1_000_000_000;
    if let Some((above, below)) = value.split_once('/') {
        let above: i128 = above.parse().map_err(|_| bad())?;
        let below: i128 = below.parse().map_err(|_| bad())?;
        if below <= 0 {
            return Err(bad());
        }
        let nanos = above.checked_mul(NANO).ok_or_else(imprecise)?;
        return if nanos % below == 0 { Ok((nanos / below) as i64) } else { Err(imprecise()) };
    }
    let lower = value.to_lowercase();
    let (digits, power) = lower.split_once('e').unwrap_or((&lower, "0"));
    let power: i32 = power.parse().map_err(|_| bad())?;
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let plain = whole.strip_prefix(['+', '-']).unwrap_or(whole);
    let is_number = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if (plain.is_empty() && fraction.is_empty()) || !is_number(plain) || !is_number(fraction) {
        return Err(bad());
    }
    let number: i128 = format!("{whole}{fraction}").parse().map_err(|_| bad())?;
    let shift = 9 + power - fraction.len() as i32;
    let size = 10i128.checked_pow(shift.unsigned_abs()).ok_or_else(imprecise)?;
    let nanos = if shift >= 0 {
        number.checked_mul(size).ok_or_else(imprecise)?
    } else if number % size == 0 {
        number / size
    } else {
        return Err(imprecise());
    };
    Ok(nanos as i64)
}

fn ip(value: &str) -> Checked {
    parse_ip(value).ok_or(format!("IP address is not correctly formatted: {value}"))
}

fn domain(value: &str) -> Checked {
    let text = value.trim_matches(' ');
    if text == "." {
        return Ok(text.into());
    }
    let name = text.trim_end();
    let name = name.strip_suffix('.').unwrap_or(name);
    let is_label = |label: &str| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    };
    let has_letter = name.bytes().any(|byte| byte.is_ascii_alphabetic());
    if has_letter && name.len() < 255 && name.split('.').all(is_label) {
        return Ok(name.into());
    }
    Err(format!("{text} is not a valid domain"))
}

/// A name without a value takes the value that the client has.
fn env(value: &str) -> Checked {
    let (name, given) = match value.split_once('=') {
        Some((name, _)) => (name, true),
        None => (value, false),
    };
    if name.is_empty() {
        return Err(format!("invalid environment variable: {value}"));
    }
    if given {
        return Ok(value.into());
    }
    Ok(match std::env::var_os(name) {
        Some(own) => format!("{name}={}", own.to_string_lossy()),
        None => value.into(),
    })
}

fn extra_host(value: &str) -> Checked {
    let parts = value.split_once('=').or_else(|| value.split_once(':'));
    let Some((name, address)) = parts.filter(|(name, _)| !name.is_empty() && !name.contains(':'))
    else {
        return Err(format!("bad format for add-host: {}", quote(value)));
    };
    let inner = address.strip_prefix('[').and_then(|address| address.strip_suffix(']'));
    let address = inner.filter(|address| !address.is_empty()).unwrap_or(address);
    if address != "host-gateway" && parse_ip(address).is_none() {
        return Err(format!("invalid IP address in add-host: {}", quote(address)));
    }
    Ok(format!("{name}:{address}"))
}

fn label(value: &str) -> Checked {
    let name =
        value.split_once('=').map_or(value, |(name, _)| name).trim_start_matches([' ', '\t']);
    if name.is_empty() {
        return Err(format!("invalid label '{value}': empty name"));
    }
    if name.contains([' ', '\t']) {
        return Err(format!("label '{name}' contains whitespaces"));
    }
    Ok(value.into())
}

/// The other container and the name for it.
pub fn link(value: &str) -> Checked<(String, String)> {
    if value.is_empty() {
        return Err("empty string specified for links".into());
    }
    let parts: Vec<&str> = value.splitn(3, ':').collect();
    Ok(match parts.as_slice() {
        [_, _, _] => return Err(format!("bad format for links: {value}")),
        [name, alias] => match name.strip_prefix('/') {
            Some(name) => {
                let alias = alias.rsplit('/').next().unwrap_or_default();
                (name.into(), alias.into())
            }
            None => ((*name).into(), (*alias).into()),
        },
        _ => (value.into(), value.into()),
    })
}

fn sysctl(value: &str) -> Checked {
    let name = value.split_once('=').map_or("", |(name, _)| name);
    let known = matches!(
        name,
        "kernel.msgmax"
            | "kernel.msgmnb"
            | "kernel.msgmni"
            | "kernel.sem"
            | "kernel.shmall"
            | "kernel.shmmax"
            | "kernel.shmmni"
            | "kernel.shm_rmid_forced"
    );
    if known || name.starts_with("net.") || name.starts_with("fs.mqueue.") {
        return Ok(value.into());
    }
    Err(format!("sysctl '{value}' is not allowed"))
}

fn device_rule(value: &str) -> Checked {
    let is_number = |text: &str| {
        text == "*" || (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
    };
    let words: Vec<&str> = value.split(' ').collect();
    let valid = match words.as_slice() {
        ["a" | "c" | "b", numbers, access] => {
            let numbers = numbers.split_once(':');
            numbers.is_some_and(|(major, minor)| is_number(major) && is_number(minor))
                && (1..=3).contains(&access.len())
                && access.bytes().all(|byte| b"rwm".contains(&byte))
        }
        _ => false,
    };
    if valid { Ok(value.into()) } else { Err(format!("invalid device cgroup format '{value}'")) }
}

/// The path of a device and what follows it.
fn device(value: &str) -> Checked<(&str, &str)> {
    let parts = value.split_once(':').filter(|(path, _)| !path.is_empty());
    let (path, rest) = parts.ok_or(format!("bad format: {value}"))?;
    if !path.starts_with("/dev/") {
        return Err(format!("bad format for device path: {value}"));
    }
    Ok((path, rest))
}

pub fn weight(value: &str) -> Checked<Json> {
    let (path, weight) = device(value)?;
    match parse_unsigned(weight, 10, 16) {
        Ok(weight) if weight == 0 || (10..=1000).contains(&weight) => {
            Ok(json!({ "Path": path, "Weight": weight }))
        }
        _ => Err(format!("invalid weight for device: {value}")),
    }
}

pub fn rate(value: &str) -> Checked<Json> {
    let (path, rate) = device(value)?;
    let rate = parse_memory(rate).map_err(|_| {
        format!(
            "invalid rate for device: {value}. The correct format is <device-path>:<number>[<unit>]. Number must be a positive integer. Unit is optional and can be kb, mb, or gb"
        )
    })?;
    Ok(json!({ "Path": path, "Rate": rate }))
}

pub fn operations(value: &str) -> Checked<Json> {
    let (path, rate) = device(value)?;
    let rate = parse_unsigned(rate, 10, 64).map_err(|_| {
        format!(
            "invalid rate for device: {value}. The correct format is <device-path>:<number>. Number must be a positive integer"
        )
    })?;
    Ok(json!({ "Path": path, "Rate": rate }))
}

/// `nofile=1024:2048`
pub fn ulimit(value: &str) -> Checked<Json> {
    const NAMES: &[&str] = &[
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
    let (name, limits) =
        value.split_once('=').ok_or(format!("invalid ulimit argument: {value}"))?;
    if !NAMES.contains(&name) {
        return Err(format!("invalid ulimit type: {name}"));
    }
    let parts: Vec<&str> = limits.split(':').collect();
    let (soft, hard) = match parts.as_slice() {
        [both] => {
            let limit = parse_int(both, 10)?;
            (limit, limit)
        }
        [soft, hard] => {
            let hard = parse_int(hard, 10)?;
            (parse_int(soft, 10)?, hard)
        }
        _ => {
            return Err(format!(
                "too many limit value arguments - {limits}, can only have up to two, `soft[:hard]`"
            ));
        }
    };
    if hard != -1 && soft == -1 {
        return Err(format!(
            "ulimit soft limit must be less than or equal to hard limit: soft: -1 (unlimited), hard: {hard}"
        ));
    }
    if hard != -1 && soft > hard {
        return Err(format!(
            "ulimit soft limit must be less than or equal to hard limit: {soft} > {hard}"
        ));
    }
    Ok(json!({ "Name": name, "Hard": hard, "Soft": soft }))
}

/// `all`, `2` or `device=0,capabilities=utility`
pub fn gpus(value: &str) -> Checked<Json> {
    let count = |text: &str| match text {
        "all" => Ok(-1),
        _ => parse_int(text, 10).map_err(|message| {
            let problem = message.rsplit(": ").next().unwrap_or_default().to_owned();
            format!("invalid count ({text}): value must be either \"all\" or an integer: {problem}")
        }),
    };
    let mut seen = Vec::new();
    let mut driver = String::new();
    let mut number = 0;
    let (mut ids, mut capabilities) = (Json::Null, json!([["gpu"]]));
    let mut options = Map::new();
    for field in csv(value)? {
        let (key, value) = match field.split_once('=') {
            Some((key, value)) => (key, Some(value)),
            None => (field.as_str(), None),
        };
        if seen.contains(&key.to_owned()) {
            return Err(format!("gpu request key '{key}' can be specified only once"));
        }
        seen.push(key.to_owned());
        let Some(value) = value else {
            seen.push("count".into());
            number = count(key)?;
            continue;
        };
        match key {
            "driver" => driver = value.into(),
            "count" => number = count(value)?,
            "device" => ids = value.split(',').collect::<Vec<_>>().into(),
            "capabilities" => {
                capabilities = json!([value.split(',').chain(["gpu"]).collect::<Vec<_>>()]);
            }
            "options" => {
                let fields =
                    csv(value).map_err(|error| format!("failed to read gpu options: {error}"))?;
                for field in fields {
                    let (name, value) = field.split_once('=').unwrap_or((&field, ""));
                    options.insert(name.into(), value.into());
                }
            }
            _ => return Err(format!("unexpected key '{key}' in '{field}'")),
        }
    }
    if !seen.iter().any(|key| key == "count") && ids.is_null() {
        number = 1;
    }
    Ok(json!({
        "Driver": driver, "Count": number, "DeviceIDs": ids,
        "Capabilities": capabilities, "Options": options,
    }))
}

/// `type=volume,source=data,target=/data,readonly`
pub fn mount(value: &str) -> Checked<Json> {
    let value = value.trim();
    if value.is_empty() {
        return Err("value is empty".into());
    }
    let mut kind = "volume".to_owned();
    let mut mount = Map::new();
    let mut bind = Map::new();
    let mut volume = Map::new();
    let mut driver = Map::new();
    let mut image = Map::new();
    let mut tmpfs = Map::new();
    for field in csv(value)? {
        let (key, given) = match field.split_once('=') {
            Some((key, value)) => (key, Some(value)),
            None => (field.as_str(), None),
        };
        if key.trim() != key {
            let key = key.trim();
            return Err(format!(
                "invalid option '{key}' in '{field}': option should not have whitespace"
            ));
        }
        if let Some(value) = given {
            if value.trim().is_empty() {
                return Err(format!("invalid value for '{key}': value is empty"));
            }
            if value.trim() != value {
                return Err(format!(
                    "invalid value for '{key}' in '{field}': value should not have whitespace"
                ));
            }
        }
        let key = key.to_lowercase();
        let switches = ["readonly", "ro", "volume-nocopy", "bind-nonrecursive", "bind-create-src"];
        if given.is_none() && !switches.contains(&key.as_str()) {
            return Err(format!("invalid field '{field}' must be a key=value pair"));
        }
        let text = given.unwrap_or_default();
        let on = || match given {
            None | Some("1" | "true") => Ok(true),
            Some("0" | "false") => Ok(false),
            Some(value) => Err(format!(
                "invalid value for '{key}': invalid boolean value ({}): must be one of \"true\", \"1\", \"false\", or \"0\" (default \"true\")",
                quote(value)
            )),
        };
        let invalid = |_| format!("invalid value for {key}: {text}");
        match key.as_str() {
            "type" => kind = text.to_lowercase(),
            "source" | "src" => {
                mount.insert("Source".into(), absolute(text).into());
            }
            "target" | "dst" | "destination" => {
                mount.insert("Target".into(), text.into());
            }
            "readonly" | "ro" => {
                mount.insert("ReadOnly".into(), on()?.into());
            }
            "consistency" => {
                mount.insert("Consistency".into(), text.to_lowercase().into());
            }
            "bind-propagation" => {
                bind.insert("Propagation".into(), text.to_lowercase().into());
            }
            "bind-nonrecursive" => {
                return Err(
                    "bind-nonrecursive is deprecated, use bind-recursive=disabled instead".into()
                );
            }
            "bind-recursive" => {
                let option = match text {
                    "enabled" => continue,
                    "disabled" => "NonRecursive",
                    "writable" => "ReadOnlyNonRecursive",
                    "readonly" => "ReadOnlyForceRecursive",
                    _ => {
                        return Err(format!(
                            "invalid value for {key}: {text} (must be \"enabled\", \"disabled\", \"writable\", or \"readonly\")"
                        ));
                    }
                };
                bind.insert(option.into(), true.into());
            }
            "bind-create-src" => {
                bind.insert("CreateMountpoint".into(), on()?.into());
            }
            "volume-subpath" => {
                volume.insert("Subpath".into(), text.into());
            }
            "volume-nocopy" => {
                volume.insert("NoCopy".into(), on()?.into());
            }
            "volume-label" => add_pair(&mut volume, "Labels", text),
            "volume-driver" => {
                driver.insert("Name".into(), text.into());
            }
            "volume-opt" => add_pair(&mut driver, "Options", text),
            "image-subpath" => {
                image.insert("Subpath".into(), text.into());
            }
            "tmpfs-size" => {
                tmpfs.insert("SizeBytes".into(), parse_memory(text).map_err(invalid)?.into());
            }
            "tmpfs-mode" => {
                let mode = parse_unsigned(text, 8, 32).map_err(invalid)?;
                tmpfs.insert("Mode".into(), mode.into());
            }
            _ => return Err(format!("unknown option '{key}' in '{field}'")),
        }
    }
    if kind.is_empty() {
        return Err("type is required".into());
    }
    if !driver.is_empty() {
        volume.insert("DriverConfig".into(), driver.into());
    }
    let read_only = mount.get("ReadOnly") == Some(&Json::Bool(true));
    let writable = bind.contains_key("ReadOnlyNonRecursive");
    let forced = bind.contains_key("ReadOnlyForceRecursive");
    let private = bind.get("Propagation").and_then(Json::as_str) == Some("rprivate");
    for (name, options) in [("bind", bind), ("volume", volume), ("image", image), ("tmpfs", tmpfs)]
    {
        if options.is_empty() {
            continue;
        }
        if kind != name {
            return Err(format!("cannot mix '{name}-*' options with mount type '{kind}'"));
        }
        let title = format!("{}{}Options", name[..1].to_uppercase(), &name[1..]);
        mount.insert(title, options.into());
    }
    let needs = |option: &str, needed: &str| {
        Err(format!(
            "option 'bind-recursive={option}' requires '{needed}' to be specified in conjunction"
        ))
    };
    if writable && !read_only {
        return needs("writable", "readonly");
    }
    if forced && !read_only {
        return needs("readonly", "readonly");
    }
    if forced && !private {
        return needs("readonly", "bind-propagation=rprivate");
    }
    let mut result = Map::new();
    result.insert("Type".into(), kind.into());
    result.extend(mount);
    Ok(result.into())
}

/// Docker's client makes paths absolute that begin with a dot.
fn absolute(path: &str) -> String {
    if !path.starts_with('.') {
        return path.into();
    }
    std::env::current_dir()
        .map_or(path.into(), |folder| clean(&folder.join(path).to_string_lossy()))
}

/// Without `.` and `..`, as Go's `path.Clean`.
pub fn clean(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            part => parts.push(part),
        }
    }
    let joined = parts.join("/");
    match (absolute, joined.is_empty()) {
        (true, _) => format!("/{joined}"),
        (false, true) => ".".into(),
        _ => joined,
    }
}

fn add_pair(map: &mut Map<String, Json>, field: &str, pair: &str) {
    let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
    if name.is_empty() {
        return;
    }
    let entry = map.entry(field).or_insert_with(|| json!({}));
    if let Some(entry) = entry.as_object_mut() {
        entry.insert(name.into(), value.into());
    }
}

/// How a container joins a network: `NAME`, or `name=NAME,alias=db,ip=10.0.0.5`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Network {
    pub target: String,
    pub aliases: Vec<String>,
    pub driver_options: Map<String, Json>,
    pub ip: String,
    pub ip6: String,
    pub link_local: Vec<String>,
    pub mac: String,
    pub priority: i64,
}

pub fn network(value: &str) -> Checked<Network> {
    if !has_pair(value) {
        return Ok(Network { target: value.into(), ..Network::default() });
    }
    let mut network = Network::default();
    let address = |text: &str| -> Checked {
        parse_ip(text).ok_or_else(|| format!("ParseAddr({}): unable to parse IP", quote(text)))
    };
    for field in csv(value)? {
        let lower = field.to_lowercase();
        let pair = lower.split_once('=').filter(|(key, _)| !key.is_empty());
        let (key, value) = pair.ok_or(format!("invalid field {field}"))?;
        let (key, value) = (key.trim(), value.trim());
        match key {
            "name" => network.target = value.into(),
            "alias" => network.aliases.push(value.into()),
            "ip" => network.ip = address(value)?,
            "ip6" => network.ip6 = address(value)?,
            "mac-address" => network.mac = value.into(),
            "link-local-ip" => network.link_local.push(address(value)?),
            "driver-opt" => {
                let pair = value.split_once('=').filter(|(name, _)| !name.is_empty());
                let (name, value) =
                    pair.ok_or("invalid key value pair format in driver options")?;
                network.driver_options.insert(name.trim().into(), value.trim().into());
            }
            "gw-priority" => {
                network.priority = parse_int(value, 10).map_err(|message| {
                    let problem = message.rsplit(": ").next().unwrap_or_default().to_owned();
                    format!("invalid gw-priority ({value}): {problem}")
                })?;
            }
            _ => return Err(format!("invalid field key {key}")),
        }
    }
    if network.target.is_empty() {
        return Err("network name/id is not specified".into());
    }
    Ok(network)
}

/// Whether there is something like `a=b` anywhere.
fn has_pair(value: &str) -> bool {
    let is_word = |byte: Option<&u8>| byte.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_');
    let bytes = value.as_bytes();
    (1..bytes.len())
        .any(|at| bytes[at] == b'=' && is_word(bytes.get(at - 1)) && is_word(bytes.get(at + 1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_fields_with_commas() {
        assert_eq!(csv("a,\"b,c\",d").unwrap(), ["a", "b,c", "d"]);
        assert_eq!(csv("a,,").unwrap(), ["a", "", ""]);
        assert!(csv("a\"b").unwrap_err().contains("bare"));
    }

    #[test]
    fn reads_cpus() {
        assert_eq!(cpus("1.5"), Ok(1_500_000_000));
        assert_eq!(cpus("3/2"), Ok(1_500_000_000));
        assert_eq!(cpus(".5"), Ok(500_000_000));
        assert_eq!(cpus("1e-10"), Err("value is too precise".into()));
        assert_eq!(cpus("x"), Err("failed to parse x as a rational number".into()));
    }

    #[test]
    fn reads_mounts() {
        assert_eq!(
            mount("type=tmpfs,dst=/t,tmpfs-size=1m,tmpfs-mode=1770,ro").unwrap(),
            json!({ "Type": "tmpfs", "Target": "/t", "ReadOnly": true,
                "TmpfsOptions": { "SizeBytes": 1_048_576, "Mode": 0o1770 } })
        );
        assert_eq!(
            mount("type=bind,src=/a,dst=/b,volume-nocopy").unwrap_err(),
            "cannot mix 'volume-*' options with mount type 'bind'"
        );
    }

    #[test]
    fn reads_networks() {
        assert_eq!(network("web").unwrap().target, "web");
        let network = network("name=web,alias=a,alias=b,ip=10.0.0.5").unwrap();
        assert_eq!((network.aliases.len(), network.ip.as_str()), (2, "10.0.0.5"));
    }

    #[test]
    fn cleans_paths() {
        for (path, clean_path) in [
            ("/a/./b/../c", "/a/c"),
            ("a/..", "."),
            ("../x/", "../x"),
            ("//a//b/", "/a/b"),
            ("/..", "/"),
        ] {
            assert_eq!(clean(path), clean_path);
        }
    }
}
