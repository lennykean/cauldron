//! Folders in `--volume` and `--mount`. For Docker, they are on the computer of the engine. Cauldron's
//! engine has no such files: whoever types `-v ./src:/app` is in a container, and means a folder that
//! is there. If a volume has it, the engine can give it to other containers, too. It only needs the
//! path where Docker keeps volumes. For Compose files, wci does the same itself.

use crate::checks::clean;
use crate::engine::{Engine, id};
use crate::failure::{Failure, Result};
use crate::go::print::quote;
use crate::http::Query;
use crate::json::{Get, Json};
use crate::output::note;
use crate::sys;
use std::env;
use std::path::Path;
use wci_api::volumes::{path_in, split_path};

/// The variable with the name of the container in which this program runs, if the name of the host
/// is another one.
const CONTAINER: &str = "CAULDRON_CONTAINER";

/// The engine answers here in every container that mounts it.
const SOCKETS: [&str; 2] = ["/var/run/docker.sock", "/run/docker.sock"];

/// People mount these, so that a container has the time zone of the PC.
const TIME_ZONE: [&str; 2] = ["/etc/localtime", "/etc/timezone"];

/// The container of Cauldron in which this program runs. Its host name is the beginning of its ID,
/// unless somebody has chosen another one. Elsewhere, there is none.
pub fn own_container() -> Option<String> {
    let given = env::var(CONTAINER).ok().filter(|name| !name.is_empty());
    given.or_else(|| cfg!(target_vendor = "wosix").then(sys::host_name))
}

enum Origin {
    /// A volume, and the path in it.
    Volume(String, String),
    /// Files of the person, such as `/root/.aws`. The engine knows whether this project may have them.
    Person(String),
}

/// Something that the container of this program has mounted.
struct Mount {
    target: String,
    /// Nothing for what is only in memory, for example.
    source: Option<Origin>,
}

/// Changes the request for a new container, so that its folders are the ones that the user sees.
pub fn settle(engine: &Engine, request: &mut Json) -> Result {
    let host = &mut request["HostConfig"];
    let Some(container) = own_container().filter(|_| has_folder(host)) else { return Ok(()) };
    let path = format!("/containers/{}/json", id("container", &container)?);
    match engine.read(&path, &Query::new()) {
        Ok(details) => change(host, &mounts(&details)),
        // The engine is another one, so folders are on its computer.
        Err(failure) if failure.is_not_found() => Ok(()),
        Err(failure) => Err(failure),
    }
}

/// Neither the name of a volume, nor something that the engine knows by this path.
fn is_folder(source: &str) -> bool {
    source.starts_with('/') && !SOCKETS.contains(&source) && split_path(source).is_none()
}

/// `source:target:options`
fn source_of(bind: &Json) -> &str {
    let bind = bind.as_str().unwrap_or_default();
    bind.split_once(':').map_or(bind, |(source, _)| source)
}

fn is_bind(mount: &Json) -> bool {
    mount.text("Type") == "bind" && is_folder(mount.text("Source"))
}

fn has_folder(host: &Json) -> bool {
    host.list("Binds").iter().any(|bind| is_folder(source_of(bind)))
        || host.list("Mounts").iter().any(is_bind)
}

fn mounts(details: &Json) -> Vec<Mount> {
    // Docker does not say which part of a volume is mounted, except in the wishes of the user.
    let wishes = details.at("HostConfig").list("Mounts");
    let part = |target: &str| {
        let wish = wishes.iter().find(|wish| clean(wish.text("Target")) == target)?;
        wish.at("VolumeOptions").at("Subpath").as_str()
    };
    let mounts = details.list("Mounts").iter().map(|mount| {
        let target = clean(mount.text("Destination"));
        let path = mount.text("Source");
        let source = match split_path(path) {
            Some((volume, path)) => {
                Some(Origin::Volume(volume.into(), part(&target).unwrap_or(path).into()))
            }
            None if mount.text("Type") == "bind" && path.starts_with('/') => {
                Some(Origin::Person(path.into()))
            }
            None => None,
        };
        Mount { target, source }
    });
    mounts.collect()
}

fn change(host: &mut Json, mounts: &[Mount]) -> Result {
    if let Some(binds) = host["Binds"].as_array_mut() {
        binds.retain(|bind| {
            let options = bind.as_str().unwrap_or_default().split(':').nth(2).unwrap_or_default();
            !is_time_zone(source_of(bind), options.split(',').any(|option| option == "ro"))
        });
        for bind in binds.iter_mut().filter(|bind| is_folder(source_of(bind))) {
            let source = source_of(bind);
            let place = place(source, mounts)?;
            let rest = &bind.as_str().unwrap_or_default()[source.len()..];
            *bind = format!("{place}{rest}").into();
        }
    }
    if let Some(all) = host["Mounts"].as_array_mut() {
        all.retain(|mount| {
            !is_bind(mount) || !is_time_zone(mount.text("Source"), mount.flag("ReadOnly"))
        });
        for mount in all.iter_mut().filter(|mount| is_bind(mount)) {
            let source = mount.text("Source");
            let place = place(source, mounts)?;
            // The engine would say this about a path that nobody has typed.
            if !mount.at("BindOptions").flag("CreateMountpoint") && !Path::new(source).exists() {
                return Err(format!("invalid mount config for type \"bind\": bind source path does not exist: {source}").into());
            }
            mount["Source"] = place.into();
        }
    }
    Ok(())
}

/// There is no time zone to share, and the one of the image is just as good.
fn is_time_zone(source: &str, read_only: bool) -> bool {
    let is_time_zone = read_only && TIME_ZONE.contains(&source);
    if is_time_zone {
        note(format!(
            "WARNING: {source} is not mounted. The container keeps the time zone of its image"
        ));
    }
    is_time_zone
}

/// Where Docker would keep this folder of a volume.
fn place(path: &str, mounts: &[Mount]) -> Result<String> {
    let real = real(path);
    let inside = |mount: &Mount| match real.strip_prefix(mount.target.trim_end_matches('/')) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => Some(rest.to_owned()),
        _ => None,
    };
    let found = mounts.iter().filter(|mount| inside(mount).is_some());
    let Some(mount) = found.max_by_key(|mount| mount.target.len()) else {
        return Err(nowhere(path, mounts));
    };
    let rest = inside(mount).unwrap_or_default();
    match &mount.source {
        Some(Origin::Volume(volume, folder)) => {
            Ok(path_in(volume, &format!("{}{rest}", folder.trim_end_matches('/'))))
        }
        Some(Origin::Person(place)) => Ok(format!("{place}{rest}")),
        None => Err(nowhere(path, mounts)),
    }
}

fn nowhere(path: &str, mounts: &[Mount]) -> Failure {
    let volumes = mounts.iter().filter(|mount| matches!(mount.source, Some(Origin::Volume(..))));
    let volumes: Vec<&str> = volumes.map(|mount| mount.target.as_str()).collect();
    let places = match volumes.as_slice() {
        [] => "This one has no volume".to_owned(),
        volumes => format!("Here, volumes are at {}", volumes.join(", ")),
    };
    Failure::new(format!(
        "cannot mount {}, because it is not in a volume. Containers can only share what is in one. {places}",
        quote(path)
    ))
}

/// Without links, as far as there are files already.
fn real(path: &str) -> String {
    let path = Path::new(path);
    let known = path.ancestors().find_map(|known| {
        let real = known.canonicalize().ok()?;
        let rest = path.strip_prefix(known).ok()?;
        Some(if rest.as_os_str().is_empty() { real } else { real.join(rest) })
    });
    clean(&known.as_deref().unwrap_or(path).to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    fn terminal() -> Vec<Mount> {
        let volume = |name: &str, path: &str, target: &str| json!({ "Type": "volume", "Source": path_in(name, path), "Destination": target });
        mounts(&json!({
            "HostConfig": { "Mounts": [
                { "Type": "volume", "Target": "/no-such-place/part/", "VolumeOptions": { "Subpath": "a/b" } },
            ]},
            "Mounts": [
                volume("home", "", "/root"),
                volume("shop", "", "/no-such-place/shop"),
                volume("deep", "x", "/no-such-place/shop/deep"),
                volume("part", "", "/no-such-place/part"),
                { "Type": "tmpfs", "Source": "", "Destination": "/no-such-place/shop/memory" },
                { "Type": "bind", "Source": "/root/.aws", "Destination": "/no-such-place/home/.aws" },
            ],
        }))
    }

    #[test]
    fn finds_the_volume() {
        for (path, volume, inside) in [
            ("/no-such-place/shop", "shop", ""),
            ("/no-such-place/shop/src/a", "shop", "src/a"),
            ("/no-such-place/shop/deep/y", "deep", "x/y"),
            ("/no-such-place/part/c", "part", "a/b/c"),
        ] {
            assert_eq!(place(path, &terminal()).unwrap(), path_in(volume, inside), "{path}");
        }
        for path in
            ["/no-such-place", "/no-such-place/shopping", "/no-such-place/shop/memory/x", "/"]
        {
            assert!(place(path, &terminal()).is_err(), "{path}");
        }
        // What the person has given to this container, the engine knows by another path.
        let given = place("/no-such-place/home/.aws/config", &terminal()).unwrap();
        assert_eq!(given, "/root/.aws/config");
    }

    #[test]
    fn changes_only_folders() {
        let mut host = json!({
            "Binds": [
                "/no-such-place/shop/src:/app:ro", "data:/data", "/var/run/docker.sock:/var/run/docker.sock",
                "/var/lib/docker/volumes/a/_data:/a", "/etc/localtime:/etc/localtime:ro",
            ],
            "Mounts": [
                { "Type": "volume", "Source": "data", "Target": "/b" },
                {
                    "Type": "bind", "Source": "/no-such-place/shop/new", "Target": "/c",
                    "BindOptions": { "CreateMountpoint": true },
                },
            ],
        });
        assert!(has_folder(&host));
        change(&mut host, &terminal()).unwrap();
        assert_eq!(
            host["Binds"],
            json!([
                "/var/lib/docker/volumes/shop/_data/src:/app:ro",
                "data:/data",
                "/var/run/docker.sock:/var/run/docker.sock",
                "/var/lib/docker/volumes/a/_data:/a",
            ])
        );
        assert_eq!(host["Mounts"][0]["Source"], "data");
        assert_eq!(host["Mounts"][1]["Source"], "/var/lib/docker/volumes/shop/_data/new");
        assert!(!has_folder(&host));
    }

    #[test]
    fn says_what_is_possible() {
        let mut host = json!({ "Binds": ["/nowhere/x:/x"] });
        let problem = change(&mut host, &terminal()).unwrap_err().message;
        assert!(problem.starts_with("cannot mount \"/nowhere/x\", because it is not in a volume."));
        assert!(problem.contains("/root, /no-such-place/shop"));
        let mount = json!({ "Type": "bind", "Source": "/no-such-place/shop/new", "Target": "/c" });
        let problem = change(&mut json!({ "Mounts": [mount] }), &terminal()).unwrap_err().message;
        assert!(problem.ends_with("bind source path does not exist: /no-such-place/shop/new"));
    }
}
