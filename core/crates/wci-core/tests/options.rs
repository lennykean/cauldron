//! No option is ever ignored silently.

#![recursion_limit = "256"]

mod common;

use common::{IMAGE, World};
use serde_json::{Value, json};
use wci_core::host::{Limits, Mount, TerminalSize, Ulimit};

/// Every option of Docker's API 1.45 for creating a container, with a value that means something.
/// The third column says what wci does: keep it, refuse it, or warn about it.
fn all_options() -> Vec<(&'static str, Value, &'static str)> {
    vec![
        ("Hostname", json!("db"), "keep"),
        ("Domainname", json!("example.org"), "keep"),
        ("User", json!("app"), "keep"),
        ("AttachStdin", json!(true), "keep"),
        ("AttachStdout", json!(true), "keep"),
        ("AttachStderr", json!(true), "keep"),
        ("ExposedPorts", json!({ "81/tcp": {} }), "keep"),
        ("Tty", json!(true), "keep"),
        ("OpenStdin", json!(true), "keep"),
        ("StdinOnce", json!(true), "keep"),
        ("Env", json!(["A=1", "PATH=/bin"]), "keep"),
        ("Cmd", json!(["ls"]), "keep"),
        (
            "Healthcheck",
            json!({ "Test": ["CMD", "true"], "Interval": 5_000_000_000u64, "Timeout": 6_000_000_000u64, "StartPeriod": 7_000_000_000u64, "StartInterval": 8_000_000_000u64, "Retries": 9 }),
            "keep",
        ),
        ("ArgsEscaped", json!(true), "warn"),
        ("Volumes", json!({ "/data": {} }), "keep"),
        ("WorkingDir", json!("/srv"), "keep"),
        ("Entrypoint", json!(["sh"]), "keep"),
        ("NetworkDisabled", json!(true), "refuse"),
        ("MacAddress", json!("02:42:ac:11:00:02"), "refuse"),
        ("OnBuild", json!(["RUN x"]), "warn"),
        ("Labels", json!({ "a": "b" }), "keep"),
        ("StopSignal", json!("SIGINT"), "keep"),
        ("StopTimeout", json!(7), "keep"),
        ("Shell", json!(["bash", "-c"]), "keep"),
        ("HostConfig.Binds", json!(["data:/data:ro", "/srv/data:/more"]), "keep"),
        ("HostConfig.Binds", json!(["/proc:/host/proc:ro"]), "refuse"),
        ("HostConfig.ContainerIDFile", json!("/tmp/id"), "keep"),
        ("HostConfig.LogConfig", json!({ "Type": "syslog" }), "warn"),
        ("HostConfig.LogConfig", json!({ "Config": { "max-size": "1m" } }), "warn"),
        ("HostConfig.NetworkMode", json!("none"), "keep"),
        // That of another container becomes its ID: see tests/sharing.rs.
        ("HostConfig.NetworkMode", json!("host"), "refuse"),
        (
            "HostConfig.PortBindings",
            json!({ "80/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "8080" }] }),
            "keep",
        ),
        (
            "HostConfig.RestartPolicy",
            json!({ "Name": "on-failure", "MaximumRetryCount": 3 }),
            "keep",
        ),
        ("HostConfig.AutoRemove", json!(true), "keep"),
        ("HostConfig.VolumeDriver", json!("nfs"), "refuse"),
        ("HostConfig.VolumesFrom", json!(["other:ro"]), "keep"),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "volume", "Source": "data", "Target": "/data", "ReadOnly": true, "VolumeOptions": { "NoCopy": true, "Labels": { "a": "b" }, "Subpath": "src" } }]),
            "keep",
        ),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "tmpfs", "Target": "/run", "TmpfsOptions": { "SizeBytes": 5, "Mode": 1023 } }]),
            "keep",
        ),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "bind", "Source": "/root", "Target": "/data", "ReadOnly": true }]),
            "keep",
        ),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "bind", "Source": "/sys", "Target": "/data" }]),
            "refuse",
        ),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "volume", "Target": "/data", "VolumeOptions": { "DriverConfig": { "Name": "nfs" } } }]),
            "refuse",
        ),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "image", "Source": common::IMAGE, "Target": "/tools", "ImageOptions": { "Subpath": "etc" } }]),
            "keep",
        ),
        (
            "HostConfig.Mounts",
            json!([{ "Type": "image", "Source": common::IMAGE, "Target": "/tools", "ImageOptions": { "Subpath": "../etc" } }]),
            "refuse",
        ),
        ("HostConfig.ConsoleSize", json!([24, 80]), "keep"),
        ("HostConfig.Annotations", json!({ "a": "b" }), "warn"),
        ("HostConfig.CapAdd", json!(["NET_ADMIN"]), "keep"),
        ("HostConfig.CapDrop", json!(["ALL"]), "keep"),
        ("HostConfig.CgroupnsMode", json!("host"), "refuse"),
        ("HostConfig.Dns", json!(["1.1.1.1"]), "refuse"),
        ("HostConfig.DnsOptions", json!(["ndots:1"]), "keep"),
        ("HostConfig.DnsSearch", json!(["example.org"]), "keep"),
        ("HostConfig.ExtraHosts", json!(["db:10.0.0.5"]), "keep"),
        ("HostConfig.GroupAdd", json!(["audio"]), "keep"),
        ("HostConfig.IpcMode", json!("host"), "refuse"),
        ("HostConfig.Cgroup", json!("x"), "refuse"),
        ("HostConfig.Links", json!(["db"]), "refuse"),
        ("HostConfig.OomScoreAdj", json!(500), "warn"),
        ("HostConfig.PidMode", json!("host"), "refuse"),
        ("HostConfig.Privileged", json!(true), "refuse"),
        ("HostConfig.PublishAllPorts", json!(true), "keep"),
        ("HostConfig.ReadonlyRootfs", json!(true), "keep"),
        ("HostConfig.SecurityOpt", json!(["no-new-privileges"]), "keep"),
        ("HostConfig.StorageOpt", json!({ "size": "1g" }), "refuse"),
        ("HostConfig.Tmpfs", json!({ "/run": "size=64m" }), "keep"),
        ("HostConfig.UTSMode", json!("host"), "refuse"),
        ("HostConfig.UsernsMode", json!("host"), "refuse"),
        ("HostConfig.ShmSize", json!(1_000_000), "keep"),
        ("HostConfig.Sysctls", json!({ "net.core.somaxconn": "1024" }), "keep"),
        ("HostConfig.Runtime", json!("nvidia"), "refuse"),
        ("HostConfig.Isolation", json!("hyperv"), "refuse"),
        ("HostConfig.CpuShares", json!(512), "keep"),
        ("HostConfig.Memory", json!(100_000_000), "keep"),
        ("HostConfig.NanoCpus", json!(1_500_000_000), "keep"),
        ("HostConfig.CgroupParent", json!("/x"), "refuse"),
        ("HostConfig.BlkioWeight", json!(500), "warn"),
        ("HostConfig.BlkioWeightDevice", json!([{ "Path": "/dev/sda", "Weight": 5 }]), "warn"),
        ("HostConfig.BlkioDeviceReadBps", json!([{ "Path": "/dev/sda", "Rate": 5 }]), "warn"),
        ("HostConfig.BlkioDeviceWriteBps", json!([{ "Path": "/dev/sda", "Rate": 5 }]), "warn"),
        ("HostConfig.BlkioDeviceReadIOps", json!([{ "Path": "/dev/sda", "Rate": 5 }]), "warn"),
        ("HostConfig.BlkioDeviceWriteIOps", json!([{ "Path": "/dev/sda", "Rate": 5 }]), "warn"),
        ("HostConfig.CpuPeriod", json!(50_000), "keep"),
        ("HostConfig.CpuQuota", json!(25_000), "keep"),
        ("HostConfig.CpuRealtimePeriod", json!(5), "refuse"),
        ("HostConfig.CpuRealtimeRuntime", json!(5), "refuse"),
        ("HostConfig.CpusetCpus", json!("0-1"), "keep"),
        ("HostConfig.CpusetMems", json!("0"), "refuse"),
        ("HostConfig.Devices", json!([{ "PathOnHost": "/dev/fuse" }]), "refuse"),
        ("HostConfig.DeviceCgroupRules", json!(["c 1:3 mr"]), "refuse"),
        ("HostConfig.DeviceRequests", json!([{ "Count": -1 }]), "refuse"),
        ("HostConfig.KernelMemoryTCP", json!(5), "refuse"),
        ("HostConfig.MemoryReservation", json!(50_000_000), "keep"),
        ("HostConfig.MemorySwap", json!(-1), "keep"),
        ("HostConfig.MemorySwappiness", json!(50), "warn"),
        ("HostConfig.OomKillDisable", json!(true), "refuse"),
        ("HostConfig.Init", json!(true), "keep"),
        ("HostConfig.PidsLimit", json!(100), "keep"),
        ("HostConfig.Ulimits", json!([{ "Name": "nofile", "Soft": 5, "Hard": 5 }]), "keep"),
        ("HostConfig.CpuCount", json!(2), "warn"),
        ("HostConfig.CpuPercent", json!(50), "warn"),
        ("HostConfig.IOMaximumIOps", json!(5), "warn"),
        ("HostConfig.IOMaximumBandwidth", json!(5), "warn"),
        ("HostConfig.MaskedPaths", json!(["/proc/kcore"]), "warn"),
        ("HostConfig.ReadonlyPaths", json!(["/proc/sys"]), "warn"),
        ("NetworkingConfig.EndpointsConfig", json!({ "net": { "Aliases": ["www"] } }), "keep"),
        (
            "NetworkingConfig.EndpointsConfig",
            json!({ "net": {
                "Aliases": ["www"], "Links": ["db"], "IPAMConfig": { "IPv4Address": "172.18.0.9" },
                "MacAddress": "02:42:ac:12:00:09"
            } }),
            "keep",
        ),
        (
            "NetworkingConfig.EndpointsConfig",
            json!({ "net": { "IPAMConfig": { "IPv6Address": "fd00::9" } } }),
            "refuse",
        ),
        (
            "NetworkingConfig.EndpointsConfig",
            json!({ "net": { "DriverOpts": { "a": "b" } } }),
            "refuse",
        ),
        ("NetworkingConfig.EndpointsConfig", json!({ "net": { "GwPriority": 5 } }), "refuse"),
        // One that Docker may add some day.
        ("Teleport", json!(true), "refuse"),
        ("HostConfig.Teleport", json!("mars"), "refuse"),
    ]
}

/// Builds a request with only this option.
fn request(option: &str, value: &Value) -> Value {
    let mut body = json!({ "Image": IMAGE });
    match option.split_once('.') {
        None => body[option] = value.clone(),
        Some((group, name)) => body[group] = json!({ (name): value }),
    }
    body
}

#[test]
fn each_option_is_kept_refused_or_warned_about() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    world.create("other", "true", json!({}));
    for (option, value, expected) in all_options() {
        let body = request(option, &value);
        let (status, answer) = world.call("POST", "/containers/create", body);
        let actual = match (status, answer["Warnings"].as_array()) {
            (201, Some(warnings)) if warnings.is_empty() => "keep",
            (201, _) => "warn",
            (400, _) => "refuse",
            _ => panic!("{option}: {status} {answer}"),
        };
        assert_eq!(actual, expected, "{option}: {answer}");

        if actual == "keep" {
            let details = world.inspect(answer["Id"].as_str().unwrap());
            let shown = match option.split_once('.') {
                None => &details["Config"][option],
                Some(("HostConfig", name)) => &details["HostConfig"][name],
                Some(_) => {
                    assert_eq!(
                        details["NetworkSettings"]["Networks"]["net"]["Aliases"],
                        json!(["www"])
                    );
                    continue;
                }
            };
            assert_eq!(shown, &value, "{option} does not look the same in the details");
        } else {
            // The message has to name the option.
            let text = answer["message"].as_str().or(answer["Warnings"][0].as_str()).unwrap();
            assert!(text.contains(option), "{option}: {text}");
            // Upper and lower case do not matter, because they do not matter in Docker either.
            let lower = |text: &str| request(&text.to_lowercase(), &value);
            let (group, name) = option.split_once('.').unwrap_or(("", option));
            let mut body =
                if group.is_empty() { lower(name) } else { json!({ (group): lower(name) }) };
            if !group.is_empty() {
                body[group].as_object_mut().unwrap().remove("Image");
            }
            body["Image"] = json!(IMAGE);
            let (status, answer) = world.call("POST", "/containers/create", body);
            assert!(status == 400 || answer["Warnings"] != json!([]), "{name}: {answer}");
        }
    }
}

/// What `docker run` 29.10 sends for a container without any options.
#[test]
fn accepts_what_the_docker_command_sends() {
    let world = World::new();
    let body = json!({
        "Hostname": "", "Domainname": "", "User": "", "AttachStdin": false, "AttachStdout": true,
        "AttachStderr": true, "Tty": false, "OpenStdin": false, "StdinOnce": false, "Env": null,
        "Cmd": ["true"], "Image": IMAGE, "Volumes": {}, "WorkingDir": "", "Entrypoint": null,
        "Labels": {},
        "HostConfig": {
            "Binds": null, "ContainerIDFile": "", "LogConfig": { "Type": "", "Config": {} },
            "NetworkMode": "default", "PortBindings": {},
            "RestartPolicy": { "Name": "no", "MaximumRetryCount": 0 }, "AutoRemove": false,
            "VolumeDriver": "", "VolumesFrom": null, "ConsoleSize": [0, 0], "CapAdd": null,
            "CapDrop": null, "CgroupnsMode": "", "Dns": [], "DnsOptions": [], "DnsSearch": [],
            "ExtraHosts": null, "GroupAdd": null, "IpcMode": "", "Cgroup": "", "Links": null,
            "OomScoreAdj": 0, "PidMode": "", "Privileged": false, "PublishAllPorts": false,
            "ReadonlyRootfs": false, "SecurityOpt": null, "UTSMode": "", "UsernsMode": "",
            "ShmSize": 0, "Isolation": "", "CpuShares": 0, "Memory": 0, "NanoCpus": 0,
            "CgroupParent": "", "BlkioWeight": 0, "BlkioWeightDevice": [], "CpuPeriod": 0,
            "CpuQuota": 0, "CpuRealtimePeriod": 0, "CpuRealtimeRuntime": 0, "CpusetCpus": "",
            "CpusetMems": "", "Devices": [], "DeviceCgroupRules": null, "DeviceRequests": null,
            "MemoryReservation": 0, "MemorySwap": 0, "MemorySwappiness": -1,
            "OomKillDisable": false, "PidsLimit": 0, "Ulimits": [], "CpuCount": 0,
            "CpuPercent": 0, "IOMaximumIOps": 0, "IOMaximumBandwidth": 0, "MaskedPaths": null,
            "ReadonlyPaths": null
        },
        "NetworkingConfig": { "EndpointsConfig": { "default": {
            "IPAMConfig": null, "Links": null, "Aliases": null, "MacAddress": "",
            "DriverOpts": null, "GwPriority": 0, "NetworkID": "", "EndpointID": "",
            "Gateway": "", "IPAddress": "", "IPPrefixLen": 0, "IPv6Gateway": "",
            "GlobalIPv6Address": "", "GlobalIPv6PrefixLen": 0, "DNSNames": null
        } } }
    });
    let (status, answer) = world.call("POST", "/containers/create?name=web&platform=", body);
    assert_eq!((status, &answer["Warnings"]), (201, &json!([])), "{answer}");
}

/// Some tools copy a container: they look at the details and create a new one from that.
#[test]
fn the_details_can_be_used_to_create_a_copy() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    let body = json!({
        "Image": "cauldron/everything:1", "Tty": true, "Env": ["A=1"],
        "HostConfig": {
            "Binds": ["data:/more:ro"], "Memory": 50_000_000, "NetworkMode": "net",
            "Mounts": [{ "Type": "tmpfs", "Target": "/run" }], "Tmpfs": { "/tmp": "" },
            "PortBindings": { "80/tcp": [{ "HostPort": "8080" }] },
            "RestartPolicy": { "Name": "always" }
        }
    });
    world.call("POST", "/containers/create?name=original", body);
    world.post("/containers/original/start");
    let copy = |details: &Value| {
        let mut body = details["Config"].clone();
        body["HostConfig"] = details["HostConfig"].clone();
        body["NetworkingConfig"] =
            json!({ "EndpointsConfig": details["NetworkSettings"]["Networks"] });
        body
    };
    let original = world.inspect("original");
    world.remove("original");
    let (status, answer) = world.call("POST", "/containers/create?name=copy", copy(&original));
    assert_eq!((status, &answer["Warnings"]), (201, &json!([])), "{answer}");
    world.post("/containers/copy/start");
    let details = world.inspect("copy");
    assert_eq!(details["Config"], original["Config"]);
    assert_eq!(details["HostConfig"], original["HostConfig"]);
}

#[test]
fn the_runtime_gets_everything() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    let body = json!({
        "Image": IMAGE, "Cmd": ["sleep", "5"], "Entrypoint": "/bin/sh", "User": "app:web",
        "Env": ["A=1", "PATH=/bin", "TERM"], "WorkingDir": "/srv", "Tty": true, "OpenStdin": true,
        "Hostname": "db", "Domainname": "example.org",
        "HostConfig": {
            "NetworkMode": "net", "Binds": ["data:/data:ro"], "ConsoleSize": [24, 80],
            "Mounts": [{ "Type": "volume", "Source": "code", "Target": "/app",
                         "VolumeOptions": { "Subpath": "web", "NoCopy": true } }],
            "Tmpfs": { "/data/tmp": "size=1m,mode=700" },
            "ExtraHosts": ["db2:10.0.0.5", "host.docker.internal:host-gateway"],
            "Memory": 10_000_000, "CpuPeriod": 100_000, "CpuQuota": 50_000, "CpuShares": 512,
            "PidsLimit": 100, "CpusetCpus": "0,2-3", "Sysctls": { "net.core.somaxconn": "5" }, "ShmSize": 1000, "Init": true, "ReadonlyRootfs": true, "GroupAdd": ["audio", "20"],
            "Ulimits": [
                { "Name": "nofile", "Soft": 5, "Hard": 6 }, { "Name": "nofile", "Soft": 7, "Hard": 8 },
                { "Name": "core", "Soft": -1, "Hard": -1 }
            ],
            "DnsSearch": ["a.example", "b.example"], "DnsOptions": ["timeout:3"],
            "CapDrop": ["ALL"], "CapAdd": ["KILL"], "SecurityOpt": ["no-new-privileges"],
            "PortBindings": { "80/tcp": [{ "HostPort": "8080" }], "53/udp": [{ "HostIp": "0.0.0.0", "HostPort": "53" }] },
            "OpenPorts": true
        },
        "NetworkingConfig": { "EndpointsConfig": { "net": { "Aliases": ["www"] } } }
    });
    let (status, answer) = world.call("POST", "/containers/create?name=web", body);
    assert_eq!(status, 201, "{answer}");
    let id = answer["Id"].as_str().unwrap();
    world.post("/containers/web/start");
    let spec = world.simulation.runtime().spec(id).unwrap();

    assert_eq!(spec.program.args, ["/bin/sh", "sleep", "5"]);
    assert_eq!(spec.program.env, ["HOSTNAME=db", "A=1", "PATH=/bin"], "TERM was taken away");
    assert_eq!(spec.program.working_dir, "/srv");
    assert_eq!(spec.program.user, "app:web");
    assert_eq!(spec.program.terminal, Some(TerminalSize { width: 80, height: 24 }));
    assert_eq!(spec.program.groups, ["audio", "20"]);
    assert!(spec.program.input && spec.init && spec.read_only && spec.no_new_privileges);
    assert!(spec.last_pid >= 300, "a lock file of the last start would name a program of this one");
    assert_eq!(spec.capabilities, 1 << 5);
    let limit = |name: &str, soft, hard| Ulimit { name: name.into(), soft, hard };
    assert_eq!(spec.ulimits, [limit("core", -1, -1), limit("nofile", 7, 8)], "the last one counts");
    assert_eq!((spec.hostname.as_str(), spec.domainname.as_str()), ("db", "example.org"));
    assert_eq!(spec.shm_size, 1000);
    assert_eq!(spec.sysctls, [("net.core.somaxconn".into(), "5".into())].into());
    assert_eq!(
        spec.limits,
        Limits {
            memory: Some(10_000_000),
            memory_swap: None,
            nano_cpus: Some(500_000_000),
            cpu_shares: Some(512),
            memory_reservation: None,
            threads: Some(100),
            processors: [0, 2, 3].into(),
        }
    );
    let volume = |name: &str, target: &str, read_only, subpath: Option<&str>, copy| Mount::Volume {
        name: name.into(),
        target: target.into(),
        read_only,
        subpath: subpath.map(Into::into),
        copy,
        file: false,
        fake_owner: false,
    };
    assert_eq!(
        spec.mounts,
        [
            volume("code", "/app", false, Some("web"), false),
            volume("data", "/data", true, None, true),
            Mount::Tmpfs {
                target: "/data/tmp".into(),
                read_only: false,
                size: Some(1 << 20),
                mode: Some(0o700),
                uid: None,
                gid: None,
            },
        ]
    );
    let ports: Vec<_> =
        spec.ports.iter().map(|it| (it.host_address.to_string(), it.host_port)).collect();
    assert_eq!(ports, [("0.0.0.0".into(), 53), ("127.0.0.1".into(), 8080)]);
    assert!(spec.open_ports);

    let network = &spec.networks[0];
    assert_eq!(network.address.to_string(), "172.18.0.2");
    assert_eq!(network.gateway.unwrap().to_string(), "172.18.0.1");
    assert_eq!(network.names, ["web", "www", &id[..12], "db"]);
    let hosts = &spec.files.iter().find(|file| file.path == "/etc/hosts").unwrap().text;
    for line in
        ["10.0.0.5\tdb2", "192.168.65.254\thost.docker.internal", "172.18.0.2\tdb.example.org db"]
    {
        assert!(hosts.lines().any(|other| other == line), "{line:?} is not in:\n{hosts}");
    }
    let hostname = spec.files.iter().find(|file| file.path == "/etc/hostname").unwrap();
    assert_eq!(hostname.text, "db\n");
    let resolv_conf = spec.files.iter().find(|file| file.path == "/etc/resolv.conf").unwrap();
    assert_eq!(
        resolv_conf.text,
        "nameserver 127.0.0.11\nsearch a.example b.example\noptions timeout:3 ndots:0\n"
    );
}

#[test]
fn swarms_and_plugins_are_refused() {
    let world = World::new();
    let message = world.fails(501, "POST", "/swarm/init", json!({ "ListenAddr": "0.0.0.0:2377" }));
    assert!(message.contains("--scale"), "{message}");
    let message = world.fails(503, "POST", "/swarm/leave", Value::Null);
    assert_eq!(message, "This node is not part of a swarm");
    let message = world.fails(503, "GET", "/services", Value::Null);
    assert!(message.starts_with("This node is not a swarm manager."), "{message}");
    assert_eq!(world.get("/plugins"), json!([]));
    let message = world.fails(404, "GET", "/plugins/a/b/json", Value::Null);
    assert_eq!(message, "plugin \"a/b\" not found");
    world.fails(501, "GET", "/plugins/privileges?remote=a", Value::Null);
}

#[test]
fn nonsense_in_these_options_is_refused() {
    let world = World::new();
    world.create("web", "true", json!({}));
    let limit = |name: &str, soft: i64, hard: i64| json!({ "Ulimits": [{ "Name": name, "Soft": soft, "Hard": hard }] });
    for (host, expected) in [
        (limit("files", 5, 5), "invalid ulimit type: files"),
        (
            limit("nofile", 6, 5),
            "ulimit soft limit must be less than or equal to hard limit: 6 > 5",
        ),
        (
            limit("nofile", -1, 5),
            "ulimit soft limit must be less than or equal to hard limit: -1 > 5",
        ),
        (json!({ "DnsSearch": ["a b"] }), "invalid DNS option: \"a b\""),
        (json!({ "DnsOptions": ["x\nnameserver 9.9.9.9"] }), "invalid DNS option"),
        (json!({ "VolumesFrom": ["nobody"] }), "No such container: nobody"),
        (
            json!({ "VolumesFrom": ["web:upside-down"] }),
            "invalid mode for volumes-from: upside-down",
        ),
    ] {
        let body = json!({ "Image": IMAGE, "HostConfig": host });
        let message = world.fails(400, "POST", "/containers/create", body);
        assert!(message.contains(expected), "{message}");
    }
    let body = json!({ "Ulimits": [{ "Name": "nofile", "Soft": 5, "Hard": 5 }] });
    let message = world.fails(400, "POST", "/containers/web/update", body);
    assert!(message.starts_with("Ulimits is not supported"), "{message}");
}

/// The volumes of another container, also the ones without a name.
#[test]
fn volumes_can_come_from_other_containers() {
    let world = World::new();
    let options = json!({
        "Volumes": { "/anonymous": {} },
        "HostConfig": { "Binds": ["data:/data", "conf:/conf:ro"] },
    });
    world.create("first", "true", options);
    let mount = |container: &str, target: &str| {
        let details = world.inspect(container);
        let mounts = details["Mounts"].as_array().unwrap().iter();
        let mut found = mounts.filter(|mount| mount["Destination"] == target).cloned();
        let mount = found.next().unwrap_or_else(|| panic!("{container} has nothing at {target}"));
        assert!(found.next().is_none(), "{container} has two things at {target}");
        mount
    };
    let anonymous = mount("first", "/anonymous")["Name"].clone();

    let options = json!({
        // The image wants a volume where the other container has one. That one is good enough.
        "Volumes": { "/data": {}, "/own": {} },
        "HostConfig": { "VolumesFrom": ["first"], "Binds": ["mine:/conf"] },
    });
    world.create("second", "true", options);
    assert_eq!(mount("second", "/data")["Name"], "data");
    assert_eq!(mount("second", "/anonymous")["Name"], anonymous);
    let own = mount("second", "/conf");
    assert_eq!((&own["Name"], &own["RW"]), (&json!("mine"), &json!(true)), "its own one counts");
    assert_ne!(mount("second", "/own")["Name"], "");

    let options = json!({ "HostConfig": { "VolumesFrom": ["second:ro"] } });
    world.create("third", "true", options);
    assert_eq!(mount("third", "/data")["RW"], false);
    let id = world.inspect("third")["Id"].as_str().unwrap().to_owned();
    let is_filled = |mount: &Mount| matches!(mount, Mount::Volume { copy: true, .. });
    assert!(!world.simulation.runtime().spec(&id).unwrap().mounts.iter().any(is_filled));

    // An anonymous volume goes with the last container that uses it.
    let names = || -> Vec<String> {
        let volumes = world.get("/volumes");
        let volumes = volumes["Volumes"].as_array().unwrap().iter();
        volumes.map(|volume| volume["Name"].as_str().unwrap().into()).collect()
    };
    let anonymous = anonymous.as_str().unwrap().to_owned();
    for name in ["first", "second"] {
        world.call("DELETE", &format!("/containers/{name}?v=1"), Value::Null);
        assert!(names().contains(&anonymous));
    }
    world.call("DELETE", "/containers/third?v=1", Value::Null);
    assert_eq!(names(), ["conf", "data", "mine"]);
}

/// Clients know where Docker keeps the files of volumes, and mount parts of them by this path.
#[test]
fn mounts_folders_of_volumes_by_their_path() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "project" }));
    let path = |path: &str| format!("/var/lib/docker/volumes/project/_data/{path}");
    let folder = |name: &str| {
        let request = format!("/cauldron/v1/files/folder?volume=project&path=/{name}");
        assert_eq!(world.call("POST", &request, Value::Null).0, 204);
    };
    folder("src");
    let strict = json!({ "Type": "bind", "Source": path("src"), "Target": "/strict" });
    let new = json!({
        "Type": "bind", "Source": path("other/new"), "Target": "/new", "ReadOnly": true,
        "BindOptions": { "CreateMountpoint": true }
    });
    let options = json!({
        "Binds": [format!("{}:/app:ro", path("src")), format!("{}:/made", path("made/by/docker"))],
        "Mounts": [strict, new]
    });
    let id = world.create("web", "true", json!({ "HostConfig": options }));

    let spec = world.simulation.runtime().spec(&id).unwrap();
    let mounts: Vec<_> = (spec.mounts.iter())
        .map(|mount| match mount {
            Mount::Volume { name, target, read_only, subpath, copy, .. } => {
                (target.as_str(), name.as_str(), subpath.as_deref().unwrap(), *read_only, *copy)
            }
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(
        mounts,
        [
            ("/app", "project", "src", true, false),
            ("/made", "project", "made/by/docker", false, false),
            ("/new", "project", "other/new", true, false),
            ("/strict", "project", "src", false, false),
        ]
    );
    let made = world.get("/cauldron/v1/files?volume=project&path=/made/by");
    assert_eq!((&made[0]["name"], &made[0]["type"]), (&json!("docker"), &json!("directory")));
    let mount = &world.inspect("web")["Mounts"][0];
    assert_eq!((&mount["Name"], &mount["Source"]), (&json!("project"), &json!(path("src"))));
    let message = world.fails(409, "DELETE", "/volumes/project", Value::Null);
    assert!(message.contains("volume is in use"), "{message}");

    for source in [path("gone"), "/var/lib/docker/volumes/other/_data/src".into()] {
        let mount = json!({ "Type": "bind", "Source": source, "Target": "/x" });
        let body = json!({ "Image": IMAGE, "HostConfig": { "Mounts": [mount] } });
        let message = world.fails(400, "POST", "/containers/create", body);
        assert!(message.ends_with(&format!("does not exist: {source}")), "{message}");
    }
}

#[test]
fn other_requests_refuse_options_too() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    for (path, body, expected) in [
        ("/networks/create", json!({ "Name": "n", "Driver": "macvlan" }), "Driver"),
        ("/networks/create", json!({ "Name": "n", "EnableIPv6": true }), "EnableIPv6"),
        ("/networks/create", json!({ "Name": "n", "EnableIPv4": false }), "EnableIPv4"),
        (
            "/networks/create",
            json!({ "Name": "n", "IPAM": { "Config": [{ "Subnet": "10.0.0.1/8" }] } }),
            "invalid subnet 10.0.0.1/8",
        ),
        (
            "/networks/create",
            json!({ "Name": "n", "IPAM": { "Config": [{ "AuxiliaryAddresses": { "a": "b" } }] } }),
            "IPAM.Config[0].AuxiliaryAddresses",
        ),
        ("/networks/create", json!({ "Name": "n", "IPAM": { "Driver": "null" } }), "IPAM.Driver"),
        ("/networks/create", json!({ "Name": "n", "Options": { "a": "b" } }), "Options.a"),
        ("/volumes/create", json!({ "Name": "vv", "Driver": "nfs" }), "Driver"),
        ("/volumes/create", json!({ "Name": "vv", "DriverOpts": { "type": "nfs" } }), "DriverOpts"),
        ("/containers/web/exec", json!({ "Cmd": ["ls"], "Privileged": true }), "Privileged"),
        ("/containers/web/exec", json!({ "Cmd": ["ls"], "Foo": true }), "Foo"),
        ("/containers/web/exec", json!({ "Cmd": ["ls"], "DetachKeys": "ctrl-" }), "detach keys"),
    ] {
        let message = world.fails(400, "POST", path, body);
        assert!(message.contains(expected), "{path}: {message}");
    }
    // Nothing was created.
    assert_eq!(world.get("/networks").as_array().unwrap().len(), 2);
    assert_eq!(world.get("/volumes")["Volumes"], json!([]));

    let (status, answer) =
        world.call("POST", "/networks/create", json!({ "Name": "n", "Attachable": true }));
    assert_eq!(status, 201);
    assert!(answer["Warning"].as_str().unwrap().starts_with("Attachable has no effect"));

    for (method, path) in [
        ("POST", "/containers/web/start?checkpoint=x"),
        ("DELETE", "/containers/web?link=1"),
        ("POST", "/images/create?fromSrc=-&fromImage=a&tag=b"),
    ] {
        let message = world.fails(400, method, path, Value::Null);
        assert!(message.contains("is not supported for"), "{path}: {message}");
    }
    let message = world.fails(
        400,
        "GET",
        "/containers/json?filters=%7B%22foo%22%3A%5B%22a%22%5D%7D",
        Value::Null,
    );
    assert_eq!(message, "invalid filter 'foo'");
}

#[test]
fn says_what_the_machine_cannot_do_yet() {
    let world = World::new();
    world.simulation.runtime().be_minimal();
    world.run("web", "sleep 1000", json!({}));
    for (method, path, name) in [
        ("POST", "/containers/web/pause", "pause"),
        ("GET", "/containers/web/stats?stream=0", "usage"),
        ("GET", "/containers/web/top", "processes"),
        ("GET", "/containers/web/changes", "changes"),
        ("GET", "/containers/web/export", "readFiles"),
        ("GET", "/containers/web/archive?path=/etc", "stat"),
        ("POST", "/commit?container=web&pause=0", "readLayer"),
        ("GET", "/containers/json?size=1", "size"),
        ("GET", "/containers/web/json?size=1", "size"),
    ] {
        let message = world.fails(501, method, path, Value::Null);
        assert!(message.ends_with(&format!("has no \"{name}\"")), "{path}: {message}");
    }
    assert_eq!(world.get("/containers/web/json")["State"]["Status"], "running");
}

#[test]
fn endpoints_that_do_not_exist_say_so() {
    let world = World::new();
    for (method, path) in [
        ("POST", "/session"),
        ("POST", "/containers/web/checkpoints"),
        ("PUT", "/containers/json"),
        ("GET", "/"),
    ] {
        let message = world.fails(404, method, path, Value::Null);
        assert!(message.starts_with(method), "{message}");
    }
    let message = world.fails(400, "GET", "/v1.30/info", Value::Null);
    let start = "client version 1.30 is too old. Minimum supported API version is 1.44,";
    assert!(message.starts_with(start), "{message}");
    let message = world.fails(400, "GET", "/v1.99/info", Value::Null);
    assert_eq!(message, "client version 1.99 is too new. Maximum supported API version is 1.53");
    for version in ["1.44", "1.45", "1.53"] {
        assert_eq!(world.get(&format!("/v{version}/info"))["OSType"], "linux");
    }
}
