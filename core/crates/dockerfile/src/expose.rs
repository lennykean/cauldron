//! The ports of `EXPOSE`, such as `80`, `53/udp` or `8000-8010`.

use crate::go::quote;
use crate::lint::{self, Linter};

/// Reads one word, and returns ports such as `80/tcp`.
///
/// Like Docker, it also accepts `127.0.0.1:8080:80`, but only the last part counts.
pub(crate) fn ports(text: &str, linter: &Linter<'_>) -> Result<Vec<String>, String> {
    let mut parts = text.rsplitn(3, ':');
    let port = parts.next().unwrap_or_default();
    let host_port = parts.next().unwrap_or_default();
    let address = parts.next().unwrap_or_default();

    let (range, protocol) = port.split_once('/').unwrap_or((port, ""));
    let invalid = |reason: &str| format!("invalid port: {}: {reason}", quote(text));
    if range.is_empty() {
        return Err(invalid("no port specified"));
    }
    let lower = match protocol.to_lowercase().as_str() {
        "" => "tcp".to_owned(),
        known @ ("tcp" | "udp" | "sctp") => known.to_owned(),
        _ => return Err(invalid(&format!("invalid proto: {protocol}"))),
    };
    if protocol != protocol.to_lowercase() {
        let message =
            format!("Defined protocol '{text}' in EXPOSE instruction should be lowercase");
        linter.warn(lint::EXPOSE_PROTO_CASING, message);
    }
    if !address.is_empty() || !host_port.is_empty() {
        linter.warn(
            lint::EXPOSE_INVALID_FORMAT,
            format!(
                "EXPOSE instruction should not define an IP address or host-port mapping, found \
                 '{text}'"
            ),
        );
    }

    let plain = address.strip_prefix('[').and_then(|rest| rest.strip_suffix(']'));
    let plain = plain.unwrap_or(address);
    if !plain.is_empty() && plain.parse::<std::net::IpAddr>().is_err() {
        return Err(format!("invalid IP address: {plain}"));
    }
    let (first, last) =
        read_range(range).ok_or_else(|| format!("invalid containerPort: {range}"))?;
    if !host_port.is_empty() {
        let (host_first, host_last) =
            read_range(host_port).ok_or_else(|| format!("invalid hostPort: {host_port}"))?;
        // One port of the container can get any free one of a range.
        if last - first != host_last - host_first && first != last {
            return Err(format!(
                "invalid ranges specified for container and host Ports: {range} and {host_port}"
            ));
        }
    }
    Ok((first..=last).map(|port| format!("{port}/{lower}")).collect())
}

fn read_range(text: &str) -> Option<(u16, u16)> {
    let port = |text: &str| text.strip_prefix('+').unwrap_or(text).parse::<u16>().ok();
    let (first, last) = text.split_once('-').unwrap_or((text, text));
    let (first, last) = (port(first)?, port(last)?);
    (first <= last).then_some((first, last))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lint::Checks;
    use std::cell::RefCell;

    #[test]
    fn reads_ports() {
        let found = RefCell::new(Vec::new());
        let linter = Linter::new(Checks::default(), &found);
        let ports = |text| ports(text, &linter);
        for (text, expected) in [
            ("80", vec!["80/tcp"]),
            ("80/tcp", vec!["80/tcp"]),
            ("53/udp", vec!["53/udp"]),
            ("8000-8002", vec!["8000/tcp", "8001/tcp", "8002/tcp"]),
            ("0", vec!["0/tcp"]),
        ] {
            assert_eq!(ports(text).unwrap(), expected, "{text}");
        }
        assert!(found.borrow().is_empty());
        assert_eq!(ports("127.0.0.1:8080:80/UDP").unwrap(), ["80/udp"]);
        assert_eq!(ports("[::1]:8080-8090:80").unwrap(), ["80/tcp"]);
        let rules: Vec<_> = found.borrow().iter().map(|found| found.rule.name).collect();
        let format = "ExposeInvalidFormat";
        assert_eq!(rules, ["ExposeProtoCasing", format, format]);

        for (text, message) in [
            ("", "invalid port: \"\": no port specified"),
            ("/tcp", "invalid port: \"/tcp\": no port specified"),
            ("80/http", "invalid port: \"80/http\": invalid proto: http"),
            ("x", "invalid containerPort: x"),
            ("70000", "invalid containerPort: 70000"),
            ("9-8", "invalid containerPort: 9-8"),
            ("x:80", "invalid hostPort: x"),
            ("somewhere:80:80", "invalid IP address: somewhere"),
            ("1-3:4-5", "invalid ranges specified for container and host Ports: 4-5 and 1-3"),
        ] {
            assert_eq!(ports(text).unwrap_err(), message, "{text}");
        }
    }
}
