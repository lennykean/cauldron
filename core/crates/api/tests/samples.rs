//! Compares the types with what a real Docker answers. `samples` has answers of Docker 29.2.1 to
//! requests of version 1.45, recorded from containers that were made for this.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use wci_api::Time;
use wci_api::containers::*;
use wci_api::exec::ExecDetails;
use wci_api::images::*;
use wci_api::networks::*;
use wci_api::system::*;
use wci_api::volumes::*;
use wci_api::{Created, ErrorMessage};

fn sample(name: &str) -> String {
    let path = format!("{}/tests/samples/{name}.json", env!("CARGO_MANIFEST_DIR"));
    std::fs::read_to_string(path).unwrap()
}

/// Reads a sample, and checks that writing it again gives the same. `skipped` are the fields that
/// the type leaves out on purpose.
fn check<T: DeserializeOwned + Serialize>(name: &str, skipped: &[&str]) -> T {
    check_text(name, &sample(name), skipped)
}

fn check_text<T: DeserializeOwned + Serialize>(name: &str, text: &str, skipped: &[&str]) -> T {
    let ours: T = serde_json::from_str(text).unwrap_or_else(|error| panic!("{name}: {error}"));
    let mut differences = Vec::new();
    let theirs: Value = serde_json::from_str(text).unwrap();
    compare("", &theirs, &serde_json::to_value(&ours).unwrap(), &mut differences);
    differences.retain(|(path, _)| !skipped.contains(&path.as_str()));
    assert!(differences.is_empty(), "{name}: {differences:#?}");
    ours
}

fn compare(path: &str, theirs: &Value, ours: &Value, differences: &mut Vec<(String, String)>) {
    match (theirs, ours) {
        (Value::Object(theirs), Value::Object(ours)) => {
            let mut names: Vec<&String> = theirs.keys().chain(ours.keys()).collect();
            names.sort();
            names.dedup();
            for name in names {
                let path = if path.is_empty() { name.clone() } else { format!("{path}.{name}") };
                match (theirs.get(name), ours.get(name)) {
                    (Some(theirs), Some(ours)) => compare(&path, theirs, ours, differences),
                    (Some(theirs), None) => {
                        differences.push((path, format!("only Docker has it: {theirs}")));
                    }
                    (None, ours) => differences.push((path, format!("only we have it: {ours:?}"))),
                }
            }
        }
        (Value::Array(theirs), Value::Array(ours)) if theirs.len() == ours.len() => {
            for (theirs, ours) in theirs.iter().zip(ours) {
                compare(path, theirs, ours, differences);
            }
        }
        (Value::String(theirs), Value::String(ours)) if Time::parse_date(theirs).is_some() => {
            // The same time can be written in another time zone.
            if Time::parse_date(theirs) != Time::parse_date(ours) {
                differences.push((path.into(), format!("{theirs} is not {ours}")));
            }
        }
        // Docker says `null` for some empty lists, and `[]` for others.
        (Value::Null, Value::Array(ours)) if ours.is_empty() => {}
        (theirs, ours) if theirs == ours => {}
        _ => differences.push((path.into(), format!("{theirs} is not {ours}"))),
    }
}

#[test]
fn containers() {
    let list: Vec<ContainerSummary> = check("containers", &[]);
    let web = list.iter().find(|it| it.names == ["/cauldron-engine-sample-web"]).unwrap();
    assert_eq!(web.state, ContainerState::Running);
    assert_eq!((web.ports[0].private_port, web.ports[0].kind.as_str()), (80, "tcp"));
    assert_eq!(web.host_config.network_mode, "cauldron-engine-sample-net");
    assert_eq!(web.labels["color"], "red");

    let details: ContainerDetails = check("container", &[]);
    assert_eq!(details.host_config.restart_policy.name, PolicyName::OnFailure);
    assert_eq!(details.host_config.memory, 64 << 20);
    assert_eq!(details.host_config.others["Privileged"], false);
    assert_eq!(details.state.health.as_ref().unwrap().log.len(), 5);
    assert_eq!(details.config.command()[0], "sh");
    let network = &details.network_settings.networks["cauldron-engine-sample-net"];
    assert_eq!(network.aliases, Some(vec!["web".into()]));
    assert_eq!(network.ip_prefix_len, 16);
    assert_eq!(check::<ContainerDetails>("container-size", &[]).size_rw, Some(24576));
    // The places in the first network, which Docker keeps for clients from before 2015.
    let old = ["EndpointID", "Gateway", "GlobalIPv6Address", "GlobalIPv6PrefixLen", "IPAddress"]
        .into_iter()
        .chain(["IPPrefixLen", "IPv6Gateway", "MacAddress"])
        .map(|name| format!("NetworkSettings.{name}"))
        .collect::<Vec<_>>();
    let old: Vec<&str> = old.iter().map(String::as_str).collect();
    let ended: ContainerDetails = check("container-ended", &old);
    assert_eq!((ended.state.status, ended.state.exit_code), (ContainerState::Exited, 3));
}

#[test]
fn answers_about_containers() {
    assert!(check::<ContainerCreated>("container-created", &[]).warnings.is_empty());
    assert_eq!(check::<WaitResult>("wait", &[]).status_code, 3);
    assert_eq!(check::<ContainerUpdated>("update", &[]).warnings, None);
    let changes: Vec<FileChange> = check("changes", &[]);
    assert!(changes.contains(&FileChange { path: "/etc/motd".into(), kind: DELETED }));
    let processes: Processes = check("top", &[]);
    assert_eq!(processes.titles.len(), processes.processes[0].len());
    let link: PathStat = check("path-stat", &[]);
    assert_eq!((link.mode & GO_SYMLINK, link.mode & 0o777), (GO_SYMLINK, 0o777));
    assert_eq!(link.link_target, "/proc/mounts");
    let stats: Stats = check("stats", &[]);
    assert_eq!(stats.cpu_stats.online_cpus, Some(8));
    assert!(stats.networks.unwrap()["eth0"].rx_bytes > 0);
    check::<ContainersPruned>("containers-prune", &[]);
    assert_eq!(check::<ExecDetails>("exec", &[]).process_config.arguments, ["5"]);
    assert!(check::<ErrorMessage>("error", &[]).message.starts_with("No such container"));
}

#[test]
fn images() {
    let list: Vec<ImageSummary> = check("images", &[]);
    assert_eq!(list[0].repo_tags, ["127.0.0.1:5001/library/alpine:latest"]);
    let details: ImageDetails = check("image", &[]);
    assert_eq!((details.architecture.as_str(), details.variant.as_str()), ("arm64", "v8"));
    assert_eq!(details.root_fs.layers.len(), 1);
    let steps: Vec<ImageStep> = check("history", &[]);
    assert_eq!(steps[1].id, "<missing>");
    let removed: Vec<RemovedImage> = check("image-removed", &[]);
    assert_eq!(removed[0], RemovedImage::Untagged("cauldron-engine-sample-image:1".into()));
    check::<ImagesPruned>("images-prune", &[]);
    assert!(check::<Created>("commit", &[]).id.starts_with("sha256:"));
}

#[test]
fn networks_and_volumes() {
    check::<Vec<NetworkDetails>>("networks", &[]);
    let network: NetworkDetails = check("network", &[]);
    assert_eq!(network.ipam.config.unwrap()[0].gateway, "172.18.0.1");
    assert_eq!(network.containers.unwrap().len(), 1);
    check::<NetworkCreated>("network-created", &[]);
    assert_eq!(check::<NetworksPruned>("networks-prune", &[]).networks_deleted.unwrap().len(), 1);
    assert_eq!(check::<Volumes>("volumes", &[]).volumes.len(), 1);
    check::<VolumeDetails>("volume", &[]);
    check::<VolumeDetails>("volume-created", &[]);
    check::<VolumesPruned>("volumes-prune", &[]);
}

#[test]
fn system() {
    let skipped = ["GitCommit", "GoVersion", "BuildTime"];
    assert_eq!(check::<Version>("version", &skipped).min_api_version, "1.44");
    for line in sample("events").lines() {
        let event: Event = check_text("events", line, &[]);
        assert_eq!(event.status, Some(event.action));
    }
}

/// What a client sends is what the engine reads.
#[test]
fn requests() {
    let create = CreateContainer {
        config: Config { image: "alpine".into(), tty: true, ..Config::default() },
        host_config: HostConfig { auto_remove: true, ..HostConfig::default() },
        ..CreateContainer::default()
    };
    let json = serde_json::to_value(&create).unwrap();
    assert_eq!(
        (&json["Image"], &json["HostConfig"]["AutoRemove"]),
        (&"alpine".into(), &true.into())
    );
    assert_eq!(serde_json::from_value::<CreateContainer>(json).unwrap(), create);
}
