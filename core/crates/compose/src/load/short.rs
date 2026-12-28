//! The short forms: `127.0.0.1:8080:80/tcp`, `./src:/app:ro` and the like.

use crate::value::{Map, Node, Span};
use std::net::IpAddr;

type Result<T> = std::result::Result<T, String>;

/// A port, or several if there is a range on both sides.
pub fn ports(text: &str, span: Span) -> Result<Vec<Node>> {
    let (host, container) = text.rsplit_once(':').unwrap_or(("", text));
    let (ip, published) = host.rsplit_once(':').unwrap_or(("", host));
    let (container, protocol) = container.split_once('/').unwrap_or((container, "tcp"));
    // More slashes count as nothing, like for Docker.
    let protocol = protocol.split('/').next().filter(|protocol| !protocol.is_empty());
    let protocol = protocol.unwrap_or("tcp").to_lowercase();
    let ip = ip_address(ip)?;
    if container.is_empty() {
        return Err(format!("no port specified: {text}<empty>"));
    }
    let (first, last) =
        range(container).ok_or_else(|| format!("invalid containerPort: {container}"))?;
    let on_host = match published {
        "" => None,
        published => {
            Some(range(published).ok_or_else(|| format!("invalid hostPort: {published}"))?)
        }
    };
    if let Some((first_on_host, last_on_host)) = on_host
        && last > first
        && last - first != last_on_host - first_on_host
    {
        return Err(format!(
            "invalid ranges specified for container and host Ports: {container} and {published}"
        ));
    }
    if !matches!(protocol.as_str(), "tcp" | "udp" | "sctp") {
        return Err(format!("invalid proto: {protocol}"));
    }
    let mut ports: Vec<(String, Node)> = (0..=last - first)
        .map(|offset| {
            let target = first + offset;
            let mut port = Map::default();
            port.insert("mode", Node::new("ingress", span));
            port.insert("protocol", Node::new(protocol.clone(), span));
            if target > 0 {
                port.insert("target", Node::new(target as i64, span));
            }
            if !ip.is_empty() {
                port.insert("host_ip", Node::new(ip, span));
            }
            if let Some((first_on_host, last_on_host)) = on_host {
                let mut published = (first_on_host + offset).to_string();
                if first == last && first_on_host != last_on_host {
                    published = format!("{published}-{last_on_host}");
                }
                port.insert("published", Node::new(published, span));
            }
            (target.to_string(), Node::new(port, span))
        })
        .collect();
    // Docker sorts them as texts, so port 100 comes before port 99.
    ports.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(ports.into_iter().map(|(_, port)| port).collect())
}

fn ip_address(text: &str) -> Result<&str> {
    let ip = text.strip_prefix('[').and_then(|text| text.strip_suffix(']')).unwrap_or(text);
    if ip.is_empty() || ip.parse::<IpAddr>().is_ok() {
        return Ok(ip);
    }
    Err(format!("invalid IP address: {text}"))
}

/// `80` or `80-82`.
pub fn range(text: &str) -> Option<(u16, u16)> {
    let number = |text: &str| {
        text.bytes().all(|byte| byte.is_ascii_digit()).then(|| text.parse::<u16>().ok())?
    };
    let (first, last) = text.split_once('-').unwrap_or((text, text));
    let (first, last) = (number(first)?, number(last)?);
    (first <= last).then_some((first, last))
}

const PROPAGATIONS: [&str; 6] = ["rprivate", "private", "rshared", "shared", "rslave", "slave"];

/// `[SOURCE:]TARGET[:OPTIONS]`
pub fn volume(text: &str, span: Span) -> Result<Map> {
    let mut volume = Map::default();
    let set = |map: &mut Map, key: &str, value: &str| map.insert(key, Node::new(value, span));
    if text.is_empty() {
        return Err("invalid empty volume spec".into());
    }
    if text.len() <= 2 {
        set(&mut volume, "type", "volume");
        set(&mut volume, "target", text);
        return Ok(volume);
    }
    let sections = sections(text);
    if sections.iter().any(|section| section.is_empty()) {
        return Err(format!("invalid spec: {text}: empty section between colons"));
    }
    let (source, target, options) = match sections[..] {
        [target] => ("", target, ""),
        [source, target] => (source, target, ""),
        [source, target, options] => (source, target, options),
        _ => return Err(format!("invalid spec: {text}: too many colons")),
    };
    let mut bind = Map::default();
    let mut settings = Map::default();
    let mut read_only = false;
    for option in options.split(',') {
        match option {
            "ro" => read_only = true,
            "rw" => read_only = false,
            "nocopy" => settings.insert("nocopy", Node::new(true, span)),
            "z" | "Z" => set(&mut bind, "selinux", option),
            _ if PROPAGATIONS.contains(&option) => set(&mut bind, "propagation", option),
            _ => {}
        }
    }
    let is_bind = is_file_path(source);
    set(&mut volume, "type", if is_bind { "bind" } else { "volume" });
    if !source.is_empty() {
        set(&mut volume, "source", source);
    }
    set(&mut volume, "target", target);
    if read_only {
        volume.insert("read_only", Node::new(true, span));
    }
    if is_bind {
        bind.insert("create_host_path", Node::new(true, span));
    }
    if is_bind || !bind.is_empty() {
        volume.insert("bind", Node::new(bind, span));
    }
    if !is_bind || !settings.is_empty() {
        volume.insert("volume", Node::new(settings, span));
    }
    Ok(volume)
}

/// The parts between colons. The colons in `C:\folder` and in `${NAME:-value}` do not count.
fn sections(text: &str) -> Vec<&str> {
    let mut sections = Vec::new();
    let mut start = 0;
    let mut variables = 0;
    for (index, c) in text.char_indices() {
        match c {
            '$' if text[index + 1..].starts_with('{') => variables += 1,
            '}' if variables > 0 => variables -= 1,
            ':' if variables == 0 && !is_drive(&text[start..index]) => {
                sections.push(&text[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    sections.push(&text[start..]);
    sections
}

/// A single letter, as in `C:`.
fn is_drive(text: &str) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(char::is_alphabetic) && chars.next().is_none()
}

/// A path of a file, and not the name of a volume.
fn is_file_path(source: &str) -> bool {
    source.starts_with(['.', '/', '~'])
        || source.starts_with("\\\\")
        || source.split_once(':').is_some_and(|(start, _)| is_drive(start))
}

/// `SOURCE[:TARGET[:PERMISSIONS]]`
pub fn device(text: &str, span: Span) -> Result<Map> {
    let parts: Vec<&str> = text.split(':').collect();
    let (source, target, permissions) = match parts[..] {
        [source] => (source, source, "rwm"),
        [source, target] => (source, target, "rwm"),
        [source, target, permissions] => (source, target, permissions),
        _ => return Err(format!("confusing device mapping, please use long syntax: {text}")),
    };
    let mut device = Map::default();
    device.insert("source", Node::new(source, span));
    device.insert("target", Node::new(if target.is_empty() { source } else { target }, span));
    device.insert("permissions", Node::new(permissions, span));
    Ok(device)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{json, out::Out, value::Value};

    fn written(value: impl Into<Value>) -> String {
        json::compact(&Out::from(&value.into())).replace('"', "")
    }

    #[test]
    fn reads_ports() {
        let cases = [
            ("80", "[{mode:ingress,protocol:tcp,target:80}]"),
            ("8080:80/UDP", "[{mode:ingress,protocol:udp,published:8080,target:80}]"),
            ("127.0.0.1::80", "[{host_ip:127.0.0.1,mode:ingress,protocol:tcp,target:80}]"),
            ("8080-8090:80", "[{mode:ingress,protocol:tcp,published:8080-8090,target:80}]"),
            ("[::1]:1:2/", "[{host_ip:::1,mode:ingress,protocol:tcp,published:1,target:2}]"),
            ("0", "[{mode:ingress,protocol:tcp}]"),
        ];
        for (text, expected) in cases {
            assert_eq!(written(ports(text, Span::NOWHERE).unwrap()), expected, "{text}");
        }
        let range = ports("99-101:99-101", Span::NOWHERE).unwrap();
        let targets: Vec<_> =
            range.iter().map(|port| port.get("target").unwrap().value.to_string()).collect();
        assert_eq!(targets, ["100", "101", "99"]);
        let cases = [
            ("1:2:3:4", "invalid IP address: 1:2"),
            ("a:80", "invalid hostPort: a"),
            ("80:b", "invalid containerPort: b"),
            ("80/foo", "invalid proto: foo"),
            ("8080:", "no port specified: 8080:<empty>"),
            ("70000", "invalid containerPort: 70000"),
            ("81-80", "invalid containerPort: 81-80"),
            ("8080:80-81", "invalid ranges specified for container and host Ports: 80-81 and 8080"),
        ];
        for (text, message) in cases {
            assert_eq!(ports(text, Span::NOWHERE).unwrap_err(), message);
        }
    }

    #[test]
    fn reads_volumes() {
        let cases = [
            ("/a", "{target:/a,type:volume}"),
            ("/data", "{target:/data,type:volume,volume:{}}"),
            ("db:/data", "{source:db,target:/data,type:volume,volume:{}}"),
            (
                "./src:/app:ro",
                "{bind:{create_host_path:true},read_only:true,source:./src,target:/app,type:bind}",
            ),
            ("db:/data:nocopy", "{source:db,target:/data,type:volume,volume:{nocopy:true}}"),
            (
                "C:\\src:/app",
                "{bind:{create_host_path:true},source:C:\\\\src,target:/app,type:bind}",
            ),
            (
                "/a:/b:z,rshared,what",
                "{bind:{create_host_path:true,propagation:rshared,selinux:z},source:/a,target:/b,\
                 type:bind}",
            ),
            ("${A:-x}:/b", "{source:${A:-x},target:/b,type:volume,volume:{}}"),
        ];
        for (text, expected) in cases {
            assert_eq!(written(volume(text, Span::NOWHERE).unwrap()), expected, "{text}");
        }
        assert!(volume("db::/b", Span::NOWHERE).unwrap_err().contains("empty section"));
        assert!(volume("db:/b:ro:d", Span::NOWHERE).unwrap_err().contains("too many colons"));
    }
}
