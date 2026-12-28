//! Commands for networks.

use super::containers::natural_order;
use super::prune::Pruned;
use super::volumes::shown_labels;
use crate::checks::Network;
use crate::cli::Cli;
use crate::create::{endpoint, pairs};
use crate::engine::{id, json};
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles};
use crate::go::print::quote;
use crate::go::time::Local;
use crate::go::value::Object;
use crate::http::Query;
use crate::inspect;
use crate::json::{Get, Json, Map, json};
use crate::output::{line, note};
use crate::prompt;
use crate::reference::short_id;
use std::net::IpAddr;

const TITLES: Titles = &[
    ("ID", "NETWORK ID"),
    ("Name", "NAME"),
    ("Driver", "DRIVER"),
    ("Scope", "SCOPE"),
    ("IPv4", "IPV4"),
    ("IPv6", "IPV6"),
    ("Internal", "INTERNAL"),
    ("Labels", "LABELS"),
    ("CreatedAt", "CREATED AT"),
];

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let filters = Filters::from(flags.list("filter")).json();
    let list = cli.engine()?.read("/networks", &Query::new().text("filters", &filters))?;
    let mut networks: Vec<&Json> = list.as_array().into_iter().flatten().collect();
    networks.sort_by(|a, b| natural_order(a.text("Name"), b.text("Name")));
    let quiet = flags.on("quiet");
    let format = match (flags.text("format"), cli.config.text("networksFormat")) {
        ("", own) if !own.is_empty() && !quiet => own,
        ("", _) => "table",
        (format, _) => format,
    };
    let format = match format {
        "table" if quiet => "{{.ID}}",
        "table" => "table {{.ID}}\t{{.Name}}\t{{.Driver}}\t{{.Scope}}",
        "raw" if quiet => "network_id: {{.ID}}",
        "raw" => {
            "network_id: {{.ID}}\\nname: {{.Name}}\\ndriver: {{.Driver}}\\nscope: {{.Scope}}\\n"
        }
        format => format,
    };
    let truncate = !flags.on("no-trunc");
    format::print(format, TITLES, networks.into_iter().map(|item| row(item, truncate)).collect())
}

fn row(network: &Json, truncate: bool) -> Object {
    let id = network.text("Id");
    let labels = network.texts("Labels");
    let created = Local::parse(network.text("Created"));
    let mut row = Object::row(
        "*network.networkContext",
        vec![
            ("ID", if truncate { short_id(id) } else { id }.into()),
            ("Name", network.text("Name").into()),
            ("Driver", network.text("Driver").into()),
            ("Scope", network.text("Scope").into()),
            ("IPv4", network.flag("EnableIPv4").to_string().into()),
            ("IPv6", network.flag("EnableIPv6").to_string().into()),
            ("Internal", network.flag("Internal").to_string().into()),
            ("Labels", shown_labels(&labels).into()),
            ("CreatedAt", created.map(|time| time.display()).unwrap_or_default().into()),
        ],
    );
    row.labels = Some(labels);
    row
}

pub fn create(cli: &Cli, flags: &Flags) -> Result {
    let on = |name: &str| flags.changed(name).then(|| flags.on(name));
    let mut body = json!({
        "Name": flags.args[0],
        "Driver": flags.text("driver"),
        "Scope": flags.text("scope"),
        "IPAM": {
            "Driver": flags.text("ipam-driver"),
            "Options": pairs(flags.list("ipam-opt")),
            "Config": subnets(flags)?,
        },
        "Internal": flags.on("internal"),
        "Attachable": flags.on("attachable"),
        "Ingress": flags.on("ingress"),
        "ConfigOnly": flags.on("config-only"),
        "ConfigFrom": null,
        "Options": pairs(flags.list("opt")),
        "Labels": pairs(flags.list("label")),
    });
    if let Some(on) = on("ipv4") {
        body["EnableIPv4"] = on.into();
    }
    if let Some(on) = on("ipv6") {
        body["EnableIPv6"] = on.into();
    }
    if !flags.text("config-from").is_empty() {
        body["ConfigFrom"] = json!({ "Network": flags.text("config-from") });
    }
    let network = json(cli.engine()?.post("/networks/create", &Query::new(), Some(&body))?)?;
    line(network.text("Id"));
    Ok(())
}

/// An address and how many bits of it name the network.
#[derive(Clone, Copy)]
struct Subnet {
    address: IpAddr,
    bits: u8,
}

impl Subnet {
    fn parse(text: &str) -> std::result::Result<Subnet, String> {
        let invalid = |problem: String| format!("netip.ParsePrefix({}): {problem}", quote(text));
        let (address, bits) = text.rsplit_once('/').ok_or_else(|| invalid("no '/'".into()))?;
        let unknown = format!("ParseAddr({}): unable to parse IP", quote(address));
        let address: IpAddr = address.parse().map_err(|_| invalid(unknown))?;
        let bad = || invalid(format!("bad bits after slash: {}", quote(bits)));
        if bits.starts_with(['+', '-']) || bits.len() > 1 && bits.starts_with('0') {
            return Err(bad());
        }
        let bits: u32 = bits.parse().map_err(|_| bad())?;
        if bits > if address.is_ipv4() { 32 } else { 128 } {
            return Err(invalid("prefix length out of range".into()));
        }
        Ok(Subnet { address, bits: bits as u8 })
    }

    fn contains(&self, address: IpAddr) -> bool {
        let same = |a: u128, b: u128, all: u32| {
            u32::from(self.bits) == 0 || (a ^ b) >> (all - u32::from(self.bits)) == 0
        };
        match (self.address, address) {
            (IpAddr::V4(a), IpAddr::V4(b)) => same(u32::from(a).into(), u32::from(b).into(), 32),
            (IpAddr::V6(a), IpAddr::V6(b)) => same(a.into(), b.into(), 128),
            _ => false,
        }
    }
}

/// `10.0.0.0` of `10.0.0.0/24`
fn address_in(text: &str) -> Option<IpAddr> {
    text.split('/').next().unwrap_or(text).parse().ok()
}

fn subnets(flags: &Flags) -> Result<Vec<Json>> {
    let names = flags.list("subnet");
    let (ranges, gateways) = (flags.list("ip-range"), flags.list("gateway"));
    if names.len() < ranges.len() || names.len() < gateways.len() {
        return Err("every ip-range or gateway must have a corresponding subnet".into());
    }
    let mut subnets: Vec<(Subnet, Map<String, Json>)> = Vec::new();
    for name in names {
        let subnet = Subnet::parse(name)?;
        for (other, _) in &subnets {
            if other.contains(subnet.address) || subnet.contains(other.address) {
                return Err("multiple overlapping subnet configuration is not supported".into());
            }
        }
        let mut fields = Map::new();
        fields.insert("Subnet".into(), name.as_str().into());
        fields.insert("IPRange".into(), "".into());
        fields.insert("Gateway".into(), "".into());
        subnets.push((subnet, fields));
    }
    for (values, field, what, several, on) in [
        (ranges, "IPRange", "range", "ranges", "on"),
        (gateways, "Gateway", "gateway", "gateways", "for"),
    ] {
        for value in values {
            let mut found = false;
            for ((subnet, fields), name) in subnets.iter_mut().zip(names) {
                if !address_in(value).is_some_and(|address| subnet.contains(address)) {
                    continue;
                }
                let before = fields[field].as_str().unwrap_or_default();
                if !before.is_empty() {
                    return Err(format!(
                        "cannot configure multiple {several} ({value}, {before}) {on} the same subnet ({name})"
                    )
                    .into());
                }
                fields[field] = value.as_str().into();
                found = true;
            }
            if !found {
                return Err(format!("no matching subnet for {what} {value}").into());
            }
        }
    }
    for (name, address) in pairs(flags.list("aux-address")) {
        let text = address.as_str().unwrap_or_default();
        if text.is_empty() {
            continue;
        }
        let address: IpAddr = text
            .parse()
            .map_err(|_| Failure::new(format!("ParseAddr({}): unable to parse IP", quote(text))))?;
        let mut found = false;
        for (_, fields) in subnets.iter_mut().filter(|(subnet, _)| subnet.contains(address)) {
            fields.entry("AuxiliaryAddresses").or_insert_with(|| json!({}))[&name] =
                address.to_string().into();
            found = true;
        }
        if !found {
            return Err(format!("no matching subnet for aux-address {text}").into());
        }
    }
    let used = |(_, mut fields): (_, Map<String, Json>)| {
        fields.retain(|_, value| value.as_str() != Some(""));
        fields.into()
    };
    Ok(subnets.into_iter().map(used).collect())
}

pub fn connect(cli: &Cli, flags: &Flags) -> Result {
    let mut network = Network {
        aliases: flags.list("alias").to_vec(),
        ip: flags.text("ip").into(),
        ip6: flags.text("ip6").into(),
        link_local: flags.list("link-local-ip").to_vec(),
        priority: flags.int("gw-priority"),
        ..Network::default()
    };
    for option in flags.list("driver-opt") {
        let pair = option.split_once('=').map(|(name, value)| (name.trim(), value.trim()));
        let (name, value) = pair
            .filter(|(name, _)| !name.is_empty())
            .ok_or("invalid key/value pair format in driver options")?;
        network.driver_options.insert(name.into(), value.into());
    }
    let mut endpoint = endpoint(&network, flags.list("link"))?;
    if endpoint["IPAMConfig"].is_null() {
        endpoint["IPAMConfig"] = json!({});
    }
    let (name, container) = (id("network", &flags.args[0])?, id("container", &flags.args[1])?);
    let body = json!({ "Container": container, "EndpointConfig": endpoint });
    cli.engine()?.post(&format!("/networks/{name}/connect"), &Query::new(), Some(&body))?;
    Ok(())
}

pub fn disconnect(cli: &Cli, flags: &Flags) -> Result {
    let (name, container) = (id("network", &flags.args[0])?, id("container", &flags.args[1])?);
    let body = json!({ "Container": container, "Force": flags.on("force") });
    cli.engine()?.post(&format!("/networks/{name}/disconnect"), &Query::new(), Some(&body))?;
    Ok(())
}

pub fn rm(cli: &Cli, flags: &Flags) -> Result {
    let mut failed = false;
    for name in &flags.args {
        let removed = id("network", name)
            .and_then(|name| cli.engine()?.delete(&format!("/networks/{name}"), &Query::new()));
        match removed {
            Ok(_) => line(name),
            Err(problem) if flags.on("force") && problem.is_not_found() => {}
            Err(problem) => {
                note(problem);
                failed = true;
            }
        }
    }
    if failed { Err("exit status 1".into()) } else { Ok(()) }
}

pub fn inspect(cli: &Cli, flags: &Flags) -> Result {
    inspect::print(&flags.args, flags.text("format"), |name| {
        let name = id("network", name)?;
        let query = Query::new().text("verbose", if flags.on("verbose") { "true" } else { "" });
        let text = cli.engine()?.read_text(&format!("/networks/{name}"), &query)?;
        Ok((text, "network.Inspect"))
    })
}

pub fn prune(cli: &Cli, flags: &Flags) -> Result {
    const WARNING: &str = "WARNING! This will remove all custom networks not used by at least one container.\nAre you sure you want to continue?";
    if !flags.on("force") && !prompt::confirm(WARNING) {
        return Ok(());
    }
    prune_now(cli, &cli.prune_filters(flags.list("filter")))?.show(false);
    Ok(())
}

pub fn prune_now(cli: &Cli, filters: &Filters) -> Result<Pruned> {
    let query = Query::new().text("filters", &filters.json());
    let report = json(cli.engine()?.post("/networks/prune", &query, None)?)?;
    let deleted = report.list("NetworksDeleted").iter();
    let names = deleted.map(|it| it.as_str().unwrap_or_default().into());
    Ok(Pruned::new(&report, "Deleted Networks", names))
}
