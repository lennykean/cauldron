//! Networks, volumes, images, lists and events.

mod common;

use common::{IMAGE, World};
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wci_core::{Message, Request};

/// Encodes filters for a URL.
fn filters(filters: Value) -> String {
    filters.to_string().bytes().map(|byte| format!("%{byte:02x}")).collect()
}

#[test]
fn networks_give_addresses_and_names() {
    let world = World::new();
    let (status, answer) =
        world.call("POST", "/networks/create", json!({ "Name": "net", "Internal": true }));
    assert_eq!((status, &answer["Warning"]), (201, &json!("")));
    let id = answer["Id"].as_str().unwrap();
    let message = world.fails(409, "POST", "/networks/create", json!({ "Name": "net" }));
    assert_eq!(message, "network with name net already exists");
    world.fails(400, "POST", "/networks/create", json!({ "Name": " " }));
    world.fails(403, "POST", "/networks/create", json!({ "Name": "bridge" }));
    world.fails(403, "DELETE", "/networks/bridge", Value::Null);

    let in_net = |more: Value| {
        let mut options = json!({ "HostConfig": { "NetworkMode": "net" } });
        for (key, value) in more.as_object().into_iter().flatten() {
            options[key] = value.clone();
        }
        options
    };
    let web = world.run("web", "sleep 1000", in_net(json!({})));
    world.run("db", "sleep 1000", in_net(json!({ "Hostname": "postgres" })));
    let endpoint = |name: &str| world.inspect(name)["NetworkSettings"]["Networks"]["net"].clone();
    assert_eq!(endpoint("web")["IPAddress"], "172.18.0.2");
    assert_eq!(endpoint("web")["Gateway"], "", "an internal network has no way out");
    assert_eq!(endpoint("db")["IPAddress"], "172.18.0.3");
    assert_eq!(endpoint("db")["DNSNames"][2], "postgres");

    let details = world.get("/networks/net");
    assert_eq!(details["Containers"][&web]["Name"], "web");
    assert_eq!(details["Containers"][&web]["IPv4Address"], "172.18.0.2/16");
    assert_eq!(world.get(&format!("/networks/{}", &id[..10]))["Name"], "net");

    let message = world.fails(403, "DELETE", "/networks/net", Value::Null);
    assert!(
        message
            .starts_with("error while removing network: network net has active endpoints (name:\"")
    );
    world.post("/containers/web/kill");
    world.run("next", "sleep 1000", in_net(json!({})));
    assert_eq!(endpoint("next")["IPAddress"], "172.18.0.2", "the address is free again");
    for name in ["db", "next"] {
        world.post(&format!("/containers/{name}/kill"));
    }

    // Containers that do not run are no obstacle, but then they cannot start any more.
    let (status, _) = world.call("DELETE", "/networks/net", Value::Null);
    assert_eq!(status, 204);
    let message = world.fails(404, "POST", "/containers/web/start", Value::Null);
    assert_eq!(message, format!("failed to set up container networking: network {id} not found"));
    assert_eq!(world.state("web"), "exited 137");
    let body = json!({ "Image": IMAGE, "HostConfig": { "NetworkMode": "net" } });
    let message = world.fails(404, "POST", "/containers/create", body);
    assert_eq!(message, "network net not found");
}

#[test]
fn ports_of_other_programs_are_left_alone() {
    let world = World::new();
    for port in [8080, 8081, 49153] {
        world.simulation.runtime().take_port(port);
    }
    let publish = |bindings: Value| json!({ "HostConfig": { "PortBindings": bindings } });
    let ports = |name: &str| {
        let ports = world.inspect(name)["NetworkSettings"]["Ports"].clone();
        ["80/tcp", "81/tcp"].map(|port| ports[port][0]["HostPort"].clone())
    };
    let range = json!({ "80/tcp": [{ "HostPort": "8080-8090" }], "81/tcp": [{ "HostPort": "" }] });
    world.run("web", "sleep 1000", publish(range));
    assert_eq!(ports("web"), [json!("8082"), json!("49154")]);

    // Somebody who asks for a certain port wants no other one. In previews, the container has it.
    world.run("chosen", "sleep 1000", publish(json!({ "80/tcp": [{ "HostPort": "8080" }] })));
    assert_eq!(ports("chosen")[0], "8080");
    // Whoever has typed that hears why the port does not lead there.
    let warnings =
        |method: &str, path: &str| world.send(method, path, Value::Null, false).warnings();
    assert_eq!(warnings("GET", "/containers/json"), ["chosen: Port 8080 is taken."]);
    world.post("/containers/chosen/kill");
    assert!(warnings("GET", "/containers/json?all=1").is_empty());
    assert_eq!(warnings("POST", "/containers/chosen/start"), ["Port 8080 is taken."]);
    assert_eq!(warnings("POST", "/containers/chosen/restart?t=0"), ["Port 8080 is taken."]);
    assert!(warnings("POST", "/containers/web/restart?t=0").is_empty());
}

/// The numbers are those of Docker 29.2.1 with the same networks and containers.
#[test]
fn a_network_says_how_many_addresses_are_left() {
    let world = World::new();
    let networks = [
        ("whole", json!({ "Subnet": "10.231.0.0/24" })),
        ("range", json!({ "Subnet": "10.232.0.0/24", "IPRange": "10.232.0.128/28" })),
        (
            "other",
            json!({
                "Subnet": "10.233.0.0/24", "IPRange": "10.233.0.128/28", "Gateway": "10.233.0.1",
            }),
        ),
        ("small", json!({ "Subnet": "10.234.0.0/30" })),
    ];
    for (name, config) in &networks {
        let body = json!({ "Name": name, "IPAM": { "Config": [config] } });
        assert_eq!(world.call("POST", "/networks/create", body).0, 201);
    }
    let chosen = json!({ "range": { "IPAMConfig": { "IPv4Address": "10.232.0.5" } } });
    let options = json!({
        "HostConfig": { "NetworkMode": "range" }, "NetworkingConfig": { "EndpointsConfig": chosen },
    });
    world.run("chooses", "sleep 1000", options);
    world.run("any", "sleep 1000", json!({ "HostConfig": { "NetworkMode": "other" } }));

    let expected = [("whole", 3, 253), ("range", 4, 15), ("other", 4, 15), ("small", 3, 1)];
    for ((name, in_use, available), (_, config)) in expected.into_iter().zip(&networks) {
        let status = json!({ "IPsInUse": in_use, "DynamicIPsAvailable": available });
        let subnets = json!({ config["Subnet"].as_str().unwrap(): status });
        let answer = world.get(&format!("/v1.52/networks/{name}"));
        assert_eq!(answer["Status"], json!({ "IPAM": { "Subnets": subnets } }), "{name}");
    }
    assert_eq!(world.get("/v1.52/networks/none")["Status"], json!({ "IPAM": {} }));
    assert_eq!(world.get("/v1.51/networks/whole")["Status"], Value::Null, "too old");
}

#[test]
fn a_container_can_be_in_several_networks_or_in_none() {
    let world = World::new();
    for name in ["front", "back"] {
        world.call("POST", "/networks/create", json!({ "Name": name }));
    }
    let endpoints = json!({ "front": { "Aliases": ["www"] }, "back": null });
    let options = json!({ "NetworkingConfig": { "EndpointsConfig": endpoints } });
    let id = world.run("web", "sleep 1000", options);
    let networks = world.inspect("web")["NetworkSettings"]["Networks"].clone();
    let names: Vec<_> = networks.as_object().unwrap().keys().cloned().collect();
    assert_eq!(names, ["back", "front"], "the default network is not among them");
    assert_eq!(networks["front"]["DNSNames"], json!(["web", "www", &id[..12]]));
    assert_eq!(networks["back"]["IPAddress"], "172.19.0.2");

    world.run("alone", "sleep 1000", json!({ "HostConfig": { "NetworkMode": "none" } }));
    let settings = &world.inspect("alone")["NetworkSettings"];
    assert_eq!(settings["Networks"]["none"]["IPAddress"], "");
    let details = world.inspect("alone");
    let spec = world.simulation.runtime().spec(details["Id"].as_str().unwrap());
    assert!(spec.unwrap().networks.is_empty());

    let body = json!({ "Image": IMAGE, "HostConfig": { "NetworkMode": "none", "PortBindings": { "80/tcp": [{}] } } });
    let (_, answer) = world.call("POST", "/containers/create", body);
    assert_eq!(
        answer["Warnings"][0],
        "Published ports have no effect, because the container has no network"
    );

    for endpoints in [json!({ "front": {}, "none": {} }), json!({ "bridge": { "Aliases": ["x"] } })]
    {
        let body = json!({ "Image": IMAGE, "NetworkingConfig": { "EndpointsConfig": endpoints } });
        world.fails(400, "POST", "/containers/create", body);
    }
}

#[test]
fn ports_are_only_given_away_once() {
    let world = World::new();
    let publish = |bindings: Value| json!({ "HostConfig": { "PortBindings": bindings } });
    world.run(
        "web",
        "sleep 1000",
        publish(json!({ "80/tcp": [{ "HostPort": "8080" }], "80/udp": [{ "HostPort": "8080" }] })),
    );
    let ports = world.inspect("web")["NetworkSettings"]["Ports"].clone();
    assert_eq!(ports["80/tcp"], json!([{ "HostIp": "127.0.0.1", "HostPort": "8080" }]));
    let listed = world.get("/containers/json")[0]["Ports"][0].clone();
    assert_eq!(
        listed,
        json!({ "IP": "127.0.0.1", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp" })
    );

    world.create(
        "second",
        "sleep 1000",
        publish(json!({ "80/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "8080" }] })),
    );
    let message = world.fails(500, "POST", "/containers/second/start", Value::Null);
    assert_eq!(
        message,
        "failed to set up container networking: Bind for 0.0.0.0:8080 failed: port is already allocated by container web"
    );
    assert_eq!(world.state("second"), "created 128");
    assert_eq!(world.inspect("second")["NetworkSettings"]["Networks"]["bridge"]["IPAddress"], "");
    world.run(
        "elsewhere",
        "sleep 1000",
        publish(json!({ "80/tcp": [{ "HostIp": "127.0.0.2", "HostPort": "8080" }] })),
    );
    world.run("range", "sleep 1000", publish(json!({ "80/tcp": [{ "HostPort": "8080-8090" }] })));
    let port = |name: &str| {
        world.inspect(name)["NetworkSettings"]["Ports"]["80/tcp"][0]["HostPort"].clone()
    };
    assert_eq!(port("range"), "8081");

    for name in ["web", "elsewhere"] {
        world.post(&format!("/containers/{name}/kill"));
    }
    world.post("/containers/second/start");
    assert_eq!(port("second"), "8080");

    // Any free port, also if the image only says which ports there are.
    let options = json!({ "Image": "cauldron/everything:1", "Entrypoint": [""], "HostConfig": { "PublishAllPorts": true } });
    world.run("all", "sleep 1000", options);
    world.run("any", "sleep 1000", publish(json!({ "80/tcp": null })));
    assert_eq!((port("all"), port("any")), (json!("49153"), json!("49154")));
}

#[test]
fn volumes_belong_to_whoever_uses_them() {
    let world = World::new();
    let labels = json!({ "Name": "data", "Labels": { "a": "b" } });
    let (status, volume) = world.call("POST", "/volumes/create", labels);
    assert_eq!((status, &volume["Labels"]["a"]), (201, &json!("b")));
    let (_, again) =
        world.call("POST", "/volumes/create", json!({ "Name": "data", "Labels": { "c": "d" } }));
    assert_eq!(again, volume, "as in Docker, an existing volume stays as it is");
    for bad in ["x", "a b", "/data", "../x"] {
        let message = world.fails(400, "POST", "/volumes/create", json!({ "Name": bad }));
        assert!(message.contains("is not a valid name"), "{message}");
    }
    let (_, anonymous) = world.call("POST", "/volumes/create", Value::Null);
    assert_eq!(anonymous["Name"].as_str().unwrap().len(), 64);

    let id = world.create(
        "web",
        "true",
        json!({ "HostConfig": { "Binds": ["data:/data"] }, "Volumes": { "/own": {} } }),
    );
    for path in ["/volumes/data", "/volumes/data?force=1"] {
        let message = world.fails(409, "DELETE", path, Value::Null);
        assert_eq!(message, format!("remove data: volume is in use - [{id}]"));
    }
    let dangling = |yes: bool| {
        let filters = filters(json!({ "dangling": [yes.to_string()] }));
        world.get(&format!("/volumes?filters={filters}"))["Volumes"].as_array().unwrap().len()
    };
    assert_eq!((dangling(true), dangling(false)), (1, 2));

    // Only the volume without a name goes together with the container, and only if the client asks.
    let (status, _) = world.call("DELETE", "/containers/web?v=1", Value::Null);
    assert_eq!((status, dangling(true)), (204, 2));
    let (status, _) = world.call("DELETE", "/volumes/data", Value::Null);
    assert_eq!(status, 204);
    assert!(world.simulation.runtime().calls().contains(&"remove volume data".to_string()));
    world.fails(404, "DELETE", "/volumes/data", Value::Null);
    let (status, _) = world.call("DELETE", "/volumes/data?force=1", Value::Null);
    assert_eq!(status, 204);
}

#[test]
fn removing_an_empty_volume_refuses_once_a_file_arrives() {
    use futures::SinkExt;

    let world = World::new();
    for name in ["empty", "written", "nested", "uploading"] {
        world.call("POST", "/volumes/create", json!({ "Name": name }));
    }
    let read_file = |path: &str| {
        let response = world.send("GET", path, Value::Null, false);
        assert_eq!(response.status, 200, "{path}");
        world.read(response.body)
    };
    let write_file = |path: &str, bytes: &[u8]| {
        let mut response = world.send("POST", path, Value::Null, true);
        assert_eq!(response.status, 200, "{path}");
        let mut input = response.input.take().unwrap();
        world.simulation.run(async move {
            input.send(bytes.to_vec()).await.unwrap();
        });
        assert_eq!(String::from_utf8(world.read(response.body)).unwrap().trim(), "{}");
    };

    // A volume with a file is refused by ifEmpty and keeps its file.
    let written = "/cauldron/v1/files/content?volume=written&path=/note";
    write_file(written, b"kept");
    let message = world.fails(409, "DELETE", "/cauldron/v1/volumes/written?ifEmpty=1", Value::Null);
    assert!(message.contains("not empty"), "{message}");
    assert_eq!(read_file(written), b"kept");

    // A volume with an empty subfolder is also not empty and is refused.
    assert_eq!(
        world.call("POST", "/cauldron/v1/files/folder?volume=nested&path=/sub", Value::Null).0,
        204
    );
    let message = world.fails(409, "DELETE", "/cauldron/v1/volumes/nested?ifEmpty=1", Value::Null);
    assert!(message.contains("not empty"), "{message}");

    // A volume with an in-flight upload (still 0 files on disk) is refused as busy, and the upload completes intact.
    let uploading = "/cauldron/v1/files/content?volume=uploading&path=/arrived";
    let mut in_flight = world.send("POST", uploading, Value::Null, true);
    assert_eq!(in_flight.status, 200);
    let busy = world.fails(409, "DELETE", "/cauldron/v1/volumes/uploading?ifEmpty=1", Value::Null);
    assert!(busy.contains("busy"), "{busy}");
    let mut input = in_flight.input.take().unwrap();
    world.simulation.run(async move {
        input.send(b"arrived".to_vec()).await.unwrap();
    });
    assert_eq!(String::from_utf8(world.read(in_flight.body)).unwrap().trim(), "{}");
    assert_eq!(read_file(uploading), b"arrived");

    // A genuinely empty volume is removed cleanly; plain delete still removes non-empty ones when confirmed.
    assert_eq!(world.call("DELETE", "/cauldron/v1/volumes/empty?ifEmpty=1", Value::Null).0, 204);
    world.fails(404, "GET", "/volumes/empty", Value::Null);
    assert_eq!(world.call("DELETE", "/volumes/written", Value::Null).0, 204);
}

#[test]
fn an_upload_stays_known_when_the_volume_gets_new_labels() {
    use futures::SinkExt;
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    let path = "/cauldron/v1/files/content?volume=data&path=/arrived";
    let mut upload = world.send("POST", path, Value::Null, true);
    assert_eq!(upload.status, 200);
    // Rescue redefines `data` with new labels while the upload is open.
    assert_eq!(
        world
            .call(
                "POST",
                "/volumes/create",
                json!({ "Name": "data", "DriverOpts": { "rescue": "data" } })
            )
            .0,
        201
    );
    let busy = world.fails(409, "DELETE", "/cauldron/v1/volumes/data?ifEmpty=1", Value::Null);
    assert!(busy.contains("busy"), "{busy}");
    let mut input = upload.input.take().unwrap();
    world.simulation.run(async move {
        input.send(b"arrived".to_vec()).await.unwrap();
    });
    assert_eq!(String::from_utf8(world.read(upload.body)).unwrap().trim(), "{}");
    let response = world.send("GET", path, Value::Null, false);
    assert_eq!(response.status, 200);
    assert_eq!(world.read(response.body), b"arrived");
}

#[test]
fn if_empty_claim_blocks_writes_and_mounts_across_redefine_and_releases_after() {
    use futures::SinkExt;
    use std::time::Duration;
    let world = World::new();
    let project = world.engine.create_project("shop").unwrap();
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    world.engine.give_volume("data", &project).unwrap();
    let path = "/cauldron/v1/files/content?volume=data&path=/existing";
    let mut upload = world.send("POST", path, Value::Null, true);
    let mut input = upload.input.take().unwrap();
    world.simulation.run(async move {
        input.send(b"keep".to_vec()).await.unwrap();
    });
    assert_eq!(String::from_utf8(world.read(upload.body)).unwrap().trim(), "{}");

    world.simulation.runtime().list_slowly(Duration::from_secs(5));
    let (connection, messages) = connect(&world);
    connection
        .receive(request(1, "DELETE", "/cauldron/v1/volumes/data?ifEmpty=1", Value::Null, false))
        .unwrap();
    world.pass(0.5);
    assert!(messages.borrow().is_empty(), "ifEmpty should still be waiting on list_files");

    let mount_spec = json!({
        "Image": IMAGE,
        "Cmd": ["true"],
        "HostConfig": { "Binds": ["data:/d"] },
    });
    // (a) Writing a file and (b) creating a container with this volume are both refused while claimed.
    world.fails(409, "POST", "/cauldron/v1/files/folder?volume=data&path=/late", Value::Null);
    world.fails(409, "POST", "/containers/create?name=during", mount_spec.clone());

    // Redefining the volume's labels (as project removal does via leave_volumes) must NOT drop the claim.
    world.engine.leave_volumes(&project, "shop").unwrap();
    world.fails(
        409,
        "POST",
        "/cauldron/v1/files/folder?volume=data&path=/after-redefine",
        Value::Null,
    );
    world.fails(409, "POST", "/containers/create?name=after-redefine", mount_spec.clone());

    // Finish the slow listing: volume is not empty, so ifEmpty returns 409 and releases the claim.
    world.pass(6.0);
    let status = messages.borrow().iter().find_map(|msg| match msg {
        Message::Response { id: 1, status, .. } => Some(*status),
        _ => None,
    });
    assert_eq!(status, Some(409), "{:?}", messages.borrow());

    // After the claim is released, both writing and mounting succeed again.
    world.simulation.runtime().list_slowly(Duration::ZERO);
    assert_eq!(
        world.call("POST", "/cauldron/v1/files/folder?volume=data&path=/after", Value::Null).0,
        204
    );
    assert_eq!(world.call("POST", "/containers/create?name=after", mount_spec).0, 201);
}

#[test]
fn volumes_stay_in_list_while_if_empty_checks_them() {
    use futures::SinkExt;
    use std::time::Duration;
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    world.call("POST", "/volumes/create", json!({ "Name": "empty" }));
    let path = "/cauldron/v1/files/content?volume=data&path=/existing";
    let mut upload = world.send("POST", path, Value::Null, true);
    let mut input = upload.input.take().unwrap();
    world.simulation.run(async move {
        input.send(b"keep".to_vec()).await.unwrap();
    });
    assert_eq!(String::from_utf8(world.read(upload.body)).unwrap().trim(), "{}");

    let listed = || -> Vec<String> {
        let (status, body) = world.call("GET", "/volumes", Value::Null);
        assert_eq!(status, 200);
        body["Volumes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|volume| volume["Name"].as_str().unwrap().into())
            .collect()
    };

    // 1. Volume with data: visible in GET /volumes and GET /volumes/data during the check,
    // while writes, mounts, and concurrent deletes are refused.
    world.simulation.runtime().list_slowly(Duration::from_secs(5));
    let (connection, messages) = connect(&world);
    connection
        .receive(request(1, "DELETE", "/cauldron/v1/volumes/data?ifEmpty=1", Value::Null, false))
        .unwrap();
    world.pass(0.5);
    assert!(messages.borrow().is_empty(), "ifEmpty should still be waiting on list_files");
    assert!(
        listed().contains(&String::from("data")),
        "data vanished from GET /volumes during check"
    );
    assert_eq!(world.call("GET", "/volumes/data", Value::Null).0, 200);
    world.fails(409, "POST", "/cauldron/v1/files/folder?volume=data&path=/late", Value::Null);
    world.fails(
        409,
        "POST",
        "/containers/create?name=during-data",
        json!({ "Image": IMAGE, "Cmd": ["true"], "HostConfig": { "Binds": ["data:/d"] } }),
    );
    world.fails(409, "DELETE", "/volumes/data", Value::Null);
    world.fails(409, "DELETE", "/volumes/data?force=1", Value::Null);
    world.pass(6.0);
    let status = messages.borrow().iter().find_map(|msg| match msg {
        Message::Response { id: 1, status, .. } => Some(*status),
        _ => None,
    });
    assert_eq!(status, Some(409), "{:?}", messages.borrow());
    assert!(listed().contains(&String::from("data")));

    // 2. Empty volume: still listed during the check (while blocked from use), then gone once deleted.
    connection
        .receive(request(2, "DELETE", "/cauldron/v1/volumes/empty?ifEmpty=1", Value::Null, false))
        .unwrap();
    world.pass(0.5);
    let done = messages.borrow().iter().any(|msg| matches!(msg, Message::Response { id: 2, .. }));
    assert!(!done, "ifEmpty on empty volume should still be waiting on list_files");
    assert!(
        listed().contains(&String::from("empty")),
        "empty vanished from GET /volumes before removal finished"
    );
    assert_eq!(world.call("GET", "/volumes/empty", Value::Null).0, 200);
    world.fails(409, "POST", "/cauldron/v1/files/folder?volume=empty&path=/late", Value::Null);
    world.fails(
        409,
        "POST",
        "/containers/create?name=during-empty",
        json!({ "Image": IMAGE, "Cmd": ["true"], "HostConfig": { "Binds": ["empty:/d"] } }),
    );
    world.fails(409, "DELETE", "/volumes/empty", Value::Null);
    world.pass(6.0);
    let status = messages.borrow().iter().find_map(|msg| match msg {
        Message::Response { id: 2, status, .. } => Some(*status),
        _ => None,
    });
    assert_eq!(status, Some(204), "{:?}", messages.borrow());
    assert!(!listed().contains(&String::from("empty")));
    world.fails(404, "GET", "/volumes/empty", Value::Null);
}

#[test]
fn files_write_state_counts_writes_across_redefine_and_blocks_during_claim() {
    use futures::SinkExt;
    let world = World::new();
    let project = world.engine.create_project("shop").unwrap();
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    world.engine.give_volume("data", &project).unwrap();
    assert_eq!(world.engine.files_write_state("data"), Some((0, 0)));

    // An upload increments both started writes and active writers, and persists across redefine.
    let path = "/cauldron/v1/files/content?volume=data&path=/note";
    let mut upload = world.send("POST", path, Value::Null, true);
    assert_eq!(world.engine.files_write_state("data"), Some((1, 1)));
    assert!(world.engine.claim_files_of_project("data").is_err());
    world.engine.leave_volumes(&project, "shop").unwrap();
    assert_eq!(world.engine.files_write_state("data"), Some((1, 1)));

    // Finishing the upload drops active writers to 0 while keeping the started-write count at 1.
    let mut input = upload.input.take().unwrap();
    world.simulation.run(async move {
        input.send(b"saved".to_vec()).await.unwrap();
    });
    assert_eq!(String::from_utf8(world.read(upload.body)).unwrap().trim(), "{}");
    assert_eq!(world.engine.files_write_state("data"), Some((1, 0)));

    // Once claimed, new writes are refused and do not bump the counter until the claim drops.
    let claim = world.engine.claim_files_of_project("data").unwrap().expect("claim");
    world.fails(409, "POST", "/cauldron/v1/files/folder?volume=data&path=/late", Value::Null);
    assert_eq!(world.engine.files_write_state("data"), Some((1, 0)));
    drop(claim);

    assert_eq!(
        world.call("POST", "/cauldron/v1/files/folder?volume=data&path=/ok", Value::Null).0,
        204
    );
    assert_eq!(world.engine.files_write_state("data"), Some((2, 0)));
}

#[test]
fn an_unreadable_volume_returns_500_and_stays() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    world.simulation.runtime().fail_next(wci_core::host::RuntimeError::Failed("damaged".into()));
    let message = world.fails(500, "DELETE", "/cauldron/v1/volumes/data?ifEmpty=1", Value::Null);
    assert!(message.contains("damaged"), "{message}");
    assert_eq!(world.call("GET", "/volumes/data", Value::Null).0, 200);
    // Claim was released on error, so the volume remains usable.
    assert_eq!(
        world.call("POST", "/cauldron/v1/files/folder?volume=data&path=/ok", Value::Null).0,
        204
    );
}

#[test]
fn a_damaged_volume_can_be_rescued() {
    let world = World::new();
    let create = |name: &str, from: &str| {
        let options =
            json!({ "Name": name, "DriverOpts": { "rescue": from }, "Labels": { "a": "b" } });
        world.call("POST", "/volumes/create", options)
    };
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    let (status, new) = create("new", "data");
    assert_eq!((status, &new["Labels"]["a"]), (201, &json!("b")));
    assert_eq!(
        new["Labels"]["cauldron.rescued"],
        "All files of data (1), as they were at 2001-09-09T01:46:40Z."
    );
    assert_eq!(world.get("/volumes/new"), new);
    assert_eq!((create("new", "data").0, create("other", "nothing").0), (409, 404));

    // With the same name, containers find what was rescued.
    world.create("web", "true", json!({ "HostConfig": { "Binds": ["data:/data"] } }));
    let (status, same) = create("data", "data");
    let text = same["Labels"]["cauldron.rescued"].as_str().unwrap();
    assert!(status == 201 && text.starts_with("All files of data-damaged"), "{same}");
    // It must never be missing, or an editor that asks for its files would make an empty one.
    let calls = world.simulation.runtime().calls();
    assert!(calls.iter().any(|call| call == "rescue volume data data"), "{calls:?}");
    assert!(!calls.iter().any(|call| call == "remove volume data"), "{calls:?}");

    // If nothing is left, nothing changes.
    let error = wci_core::host::RuntimeError::Failed("nothing is left".into());
    world.simulation.runtime().fail_next(error);
    assert_eq!(create("third", "data").0, 500);
    world.fails(404, "GET", "/volumes/third", Value::Null);
}

#[test]
fn the_files_of_a_damaged_container_can_be_repaired() {
    let world = World::new();
    let id = world.create("web", "true", json!({}));
    let path = "/cauldron/v1/containers/web/repair";
    let (status, answer) = world.call("POST", path, Value::Null);
    let text = "What was left of web: 7 files, the newest from 2001-09-09T01:46:40Z. Something that \
                was changed between 2001-09-09T01:46:40Z and 2001-09-09T01:46:50Z is missing, with \
                up to 2 new files. 1 with zeros where data is gone: etc/hosts.";
    assert_eq!((status, &answer["found"]), (200, &json!(text)));
    let labels = &world.get(&format!("/containers/{id}/json"))["Config"]["Labels"];
    assert_eq!(labels["cauldron.rescued"], text);
    assert_eq!(
        labels["cauldron.rescued.names"],
        "changes 2001-09-09T01:46:40Z 2001-09-09T01:46:50Z 2\nincomplete etc/hosts\n"
    );

    // It is there after a restart, and the next repair replaces it.
    assert_eq!(world.call("POST", path, Value::Null).0, 200);
    world.fails(404, "POST", "/cauldron/v1/containers/nothing/repair", Value::Null);
}

/// The engine's own list has a damaged line in the middle. That must not cost what was made after it, and
/// nobody may lose sight of the volume that the line was about.
#[test]
fn a_damaged_list_loses_no_volume() {
    let world = World::new();
    for name in ["first", "second", "third"] {
        world.call("POST", "/volumes/create", json!({ "Name": name }));
        let options = json!({ "HostConfig": { "Binds": [format!("{name}:/data")] } });
        let id = world.create(name, "true", options);
        world.call("POST", &format!("/containers/{id}/start"), Value::Null);
    }
    assert!(world.simulation.storage.damage("volume/second") > 0);
    let world = world.restart();
    let labels = |name: &str| world.get(&format!("/volumes/{name}"))["Labels"].clone();
    let text = labels("second")["cauldron.rescued"].as_str().unwrap().to_owned();
    assert!(text.contains("found again with all of its files"), "{text}");
    assert_eq!(labels("third")["cauldron.rescued"], Value::Null);
    assert_eq!(world.get("/containers/json?all=1").as_array().unwrap().len(), 3);

    // It stays on the list, and when somebody removes it, it does not come back.
    let world = world.restart();
    world.call("DELETE", "/containers/second?force=1", Value::Null);
    assert_eq!(world.call("DELETE", "/volumes/second", Value::Null).0, 204);
    world.restart().fails(404, "GET", "/volumes/second", Value::Null);
}

/// Otherwise the project could not use its own volume any more.
#[test]
fn a_volume_that_was_found_again_belongs_to_its_project() {
    let mut world = World::new();
    let projects = ["shop", "blog"].map(|name| world.engine.create_project(name).unwrap());
    let engine = world.engine.for_environment(&projects[0]);
    let labels = json!({ "cauldron.environment": "shop", "com.docker.compose.project": "shop" });
    let options =
        json!({ "Labels": labels, "HostConfig": { "Binds": ["shop_db:/data", "code:/code"] } });
    let id = world.act_as(engine, |world| {
        let start = |id: &str| world.call("POST", &format!("/containers/{id}/start"), Value::Null);
        let binds = json!({ "HostConfig": { "Binds": ["shop_unused:/data"] } });
        start(&world.create("gone", "true", binds));
        world.call("DELETE", "/containers/gone?force=1", Value::Null);
        let id = world.create("db", "true", options);
        start(&id);
        id
    });
    for name in ["shop_db", "code", "shop_unused"] {
        assert!(world.simulation.storage.damage(&format!("volume/{name}\"")) > 0, "{name}");
    }
    let mut world = world.restart();
    let labels = |name: &str| world.get(&format!("/volumes/{name}"))["Labels"].clone();
    assert_eq!(labels("shop_db")["com.docker.compose.volume"], "db");
    assert_eq!(labels("code")["cauldron.environment"], "shop");
    assert_eq!(labels("code")["com.docker.compose.volume"], Value::Null);
    let [shop, blog] = projects.map(|project| {
        let project = world.engine.project_named(&project.name()).unwrap();
        world.engine.for_environment(&project)
    });
    world.act_as(shop, |world| {
        assert_eq!(world.call("POST", &format!("/containers/{id}/start"), Value::Null).0, 204);
        world.get("/volumes/shop_unused");
    });
    world.act_as(blog, |world| world.fails(404, "GET", "/volumes/shop_db", Value::Null));
}

#[test]
fn a_damaged_image_is_completed_before_a_start() {
    let world = World::new();
    world.create("web", "true", json!({}));
    world.simulation.images().damage();
    world.simulation.images().set_offline(true);
    let world = world.restart();
    let message = world.fails(500, "POST", "/containers/web/start", Value::Null);
    assert!(
        message.contains("is damaged, and it cannot be downloaded again: no such host"),
        "{message}"
    );
    world.simulation.images().set_offline(false);
    assert_eq!(world.call("POST", "/containers/web/start", Value::Null).0, 204);
}

#[test]
fn a_volume_that_cannot_be_deleted_stays() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    let error = wci_core::host::RuntimeError::Failed("a file is open".into());
    world.simulation.runtime().fail_next(error);
    let message = world.fails(500, "DELETE", "/volumes/data", Value::Null);
    assert_eq!(message, "remove data: a file is open");
    assert_eq!(world.get("/volumes/data")["Name"], "data");
}

fn pull(world: &World, query: &str) -> Vec<Value> {
    let response = world.send("POST", &format!("/images/create?{query}"), Value::Null, false);
    assert_eq!(response.status, 200);
    let text = String::from_utf8(world.read(response.body)).unwrap();
    text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

#[test]
fn images_can_be_pulled_and_removed() {
    let world = World::new();
    let events = world.listen(json!({ "type": ["image"] }));
    let messages = pull(&world, "fromImage=busybox&tag=1.36.1-uclibc");
    let status = |at: usize| messages[at]["status"].as_str().unwrap();
    assert_eq!(status(0), "Pulling from library/busybox");
    assert_eq!((status(1), &messages[1]["id"]), ("Pulling fs layer", &json!("b29d3669ae4f")));
    assert_eq!(messages[1]["progressDetail"], json!({ "size": 755_327 }));
    let last = messages.len() - 1;
    assert_eq!(status(last), "Status: Downloaded newer image for busybox:1.36.1-uclibc");
    assert!(status(last - 1).starts_with("Digest: sha256:0872fb3a"));

    let messages = pull(&world, "fromImage=busybox&tag=1.36.1-uclibc");
    assert_eq!(messages.len(), 3, "it is already there");
    assert!(messages[2]["status"].as_str().unwrap().contains("Image is up to date"));

    let id = world.get("/images/busybox:1.36.1-uclibc/json")["Id"].as_str().unwrap().to_owned();
    for name in [&id, &id[7..19], "docker.io/library/busybox:1.36.1-uclibc"] {
        assert_eq!(world.get(&format!("/images/{name}/json"))["Id"], json!(id));
    }
    let list = |filter: Value| -> Vec<Value> {
        let list = world.get(&format!("/images/json?filters={}", filters(filter)));
        list.as_array().unwrap().iter().map(|image| image["RepoTags"][0].clone()).collect()
    };
    assert_eq!(list(json!({ "reference": ["busybox"] })), ["busybox:1.36.1-uclibc"]);
    assert_eq!(list(json!({ "reference": ["*:3.20.?"] })), ["alpine:3.20.5"]);
    assert_eq!(list(json!({ "label": ["from=image"] })), ["cauldron/everything:1"]);

    let (status, answer) = world.call("DELETE", "/images/busybox:1.36.1-uclibc", Value::Null);
    assert_eq!(status, 200);
    assert_eq!(answer[0]["Untagged"], "busybox:1.36.1-uclibc");
    assert_eq!(answer[2]["Deleted"], json!(id));
    let message = world.fails(404, "DELETE", "/images/busybox:1.36.1-uclibc", Value::Null);
    assert_eq!(message, "No such image: busybox:1.36.1-uclibc");
    assert_eq!(events.take(), ["image pull", "image pull", "image untag", "image delete"]);
}

/// Pushes, with a login, and returns the lines of the answer.
fn push(world: &World, path: &str) -> Vec<Value> {
    let login = "eyJ1c2VybmFtZSI6ImFsaWNlIn0=";
    let request = Request {
        method: "POST".into(),
        path: format!("/images/{path}"),
        headers: BTreeMap::from([("x-registry-auth".into(), login.into())]),
        body: String::new().into(),
        upgrade: false,
    };
    let response = world.simulation.run(world.engine.request(request));
    assert_eq!(response.status, 200);
    let text = String::from_utf8(world.read(response.body)).unwrap();
    text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

#[test]
fn images_can_be_pushed() {
    let world = World::new();
    for tag in ["1", "2"] {
        let path = format!("/images/alpine:3.20.5/tag?repo=alice/mine&tag={tag}");
        assert_eq!(world.call("POST", &path, Value::Null).0, 201);
    }
    let events = world.listen(json!({ "type": ["image"] }));
    let lines = push(&world, "alice/mine/push?tag=1");
    let status = |at: usize| lines[at]["status"].as_str().unwrap_or_default();
    assert_eq!(status(0), "The push refers to repository [docker.io/alice/mine]");
    assert_eq!((status(1), &lines[1]["id"]), ("Preparing", &json!("ce5a8cde9eee")));
    let detail = json!({ "current": 1_950_066, "total": 7_800_264 });
    assert_eq!((status(2), &lines[2]["progressDetail"]), ("Pushing", &detail));
    assert_eq!(status(6), "Pushed");
    let result = &lines[8]["aux"];
    let digest = result["Digest"].as_str().unwrap();
    assert_eq!(status(7), format!("1: digest: {digest} size: 1025"));
    assert_eq!((&result["Tag"], &result["Size"]), (&json!("1"), &json!(1025)));
    assert_eq!(lines.len(), 9);

    // From now on, the image can be found by what the registry calls it.
    let name = format!("alice/mine@{digest}");
    let image = world.get(&format!("/images/{name}/json"));
    assert!(image["RepoDigests"].as_array().unwrap().contains(&json!(name)), "{image}");
    let listed = |filter| {
        let list = world.get(&format!("/images/json?filters={}", filters(filter)));
        let mut it = list.as_array().unwrap().iter().filter(|it| it["Id"] == image["Id"]);
        it.next().map(|it| (it["RepoTags"].clone(), it["RepoDigests"].clone())).unwrap()
    };
    assert_eq!(listed(json!({})), (image["RepoTags"].clone(), image["RepoDigests"].clone()));
    // Only the names that were asked for, although the image is the same as `alpine`.
    assert_eq!(
        listed(json!({ "reference": ["alice/mine"] })),
        (json!(["alice/mine:1", "alice/mine:2"]), json!([name]))
    );

    // Without a tag, all of them. The registry has the layer now.
    let lines = push(&world, "alice/mine:ignored/push");
    let texts: Vec<_> = lines.iter().skip(1).filter_map(|line| line["status"].as_str()).collect();
    let [one, two] = ["1", "2"].map(|tag| format!("{tag}: digest: {digest} size: 1025"));
    let (before, there) = ("Preparing", "Layer already exists");
    assert_eq!(texts, [before, there, &one, before, there, &two]);
    world.pass(0.1);
    assert_eq!(events.take(), ["image push", "image push", "image push"]);
}

#[test]
fn pushes_fail_with_a_reason() {
    let world = World::new();
    world.call("POST", "/images/alpine:3.20.5/tag?repo=example.invalid/x&tag=1", Value::Null);
    let other = r#"{"os":"linux","architecture":"arm64"}"#.replace('"', "%22");
    for (path, expected) in [
        ("nothing/push?tag=1", "tag does not exist: nothing:1"),
        ("nothing/push", "An image does not exist locally with the tag: nothing"),
        ("example.invalid/x/push?tag=1", "Get \"https://example.invalid/v2/\""),
        (&format!("alpine/push?tag=3.20.5&platform={other}"), "image with reference alpine:3.20.5"),
    ] {
        let lines = push(&world, path);
        let last = lines.last().unwrap();
        let message = last["error"].as_str().unwrap();
        assert!(message.starts_with(expected), "{path}: {message}");
        assert_eq!(last["errorDetail"]["message"], message);
    }
    let without_login = world.send("POST", "/images/alpine/push?tag=3.20.5", Value::Null, false);
    let text = String::from_utf8(world.read(without_login.body)).unwrap();
    assert!(text.contains("push access denied"), "{text}");
    world.fails(400, "POST", "/images/Alpine/push?tag=1", Value::Null);
    let path = format!("/images/alpine@sha256:{}/push", "1".repeat(64));
    let message = world.fails(400, "POST", &path, Value::Null);
    assert_eq!(message, "cannot push a digest reference");
}

#[test]
fn clients_can_ask_for_the_image_of_a_platform() {
    let world = World::new();
    let with = |platform: Value| platform.to_string().replace('"', "%22");
    let own = with(json!({ "os": "linux", "architecture": "amd64" }));
    let other = with(json!({ "os": "linux", "architecture": "arm64", "variant": "v8" }));
    for action in ["json", "history", "get"] {
        let path = |platform: &str| format!("/images/alpine:3.20.5/{action}?platform={platform}");
        assert_eq!(world.call("GET", &path(&own), Value::Null).0, 200, "{action}");
        let message = world.fails(404, "GET", &path(&other), Value::Null);
        assert_eq!(
            message,
            "image with reference alpine:3.20.5 was found but its platform (linux/amd64) does not match the specified platform (linux/arm64/v8)"
        );
        world.fails(400, "GET", &path("linux"), Value::Null);
    }
    // Compose asks for this. Docker leaves the field away, unless it keeps images like containerd.
    assert!(world.get("/images/alpine:3.20.5/json?manifests=1").get("Manifests").is_none());
}

#[test]
fn an_image_in_use_is_kept() {
    let world = World::new();
    let id = world.create("web", "exit 3", json!({}));
    let image = world.inspect("web")["Image"].as_str().unwrap().to_owned();
    let users = |version: &str| {
        let images = world.get(&format!("{version}/images/json"));
        let mut images = images.as_array().unwrap().iter();
        images.find(|it| it["Id"] == image.as_str()).unwrap()["Containers"].clone()
    };
    assert_eq!((users(""), users("/v1.50")), (json!(1), json!(-1)));
    let message = world.fails(409, "DELETE", "/images/alpine:3.20.5", Value::Null);
    let expected = format!(
        "conflict: unable to remove repository reference \"alpine:3.20.5\" (must force) - container {} is using its referenced image {}",
        &id[..12],
        &image[7..19]
    );
    assert_eq!(message, expected);
    world.fails(409, "DELETE", &format!("/images/{image}"), Value::Null);

    // By force, only the name goes away. The container still works.
    let (status, answer) = world.call("DELETE", "/images/alpine:3.20.5?force=1", Value::Null);
    assert_eq!(status, 200);
    assert!(
        answer.as_array().unwrap().iter().all(|item| item.get("Deleted").is_none()),
        "{answer}"
    );
    world.post("/containers/web/start");
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 3");
    let listed = world.get("/containers/json?all=1")[0].clone();
    assert_eq!(listed["Image"], json!(image), "the name would mean nothing now");
    world.fails(404, "POST", "/containers/create", json!({ "Image": IMAGE }));

    world.remove("web");
    let (status, answer) = world.call("DELETE", &format!("/images/{image}"), Value::Null);
    assert_eq!((status, &answer[0]["Deleted"]), (200, &json!(image)));
}

#[test]
fn pulls_fail_with_a_reason() {
    let world = World::new();
    for (query, status, expected) in [
        ("fromImage=busybox&tag=nothing", 404, "manifest for library/busybox:nothing not found"),
        ("fromImage=nothing-here&tag=latest", 404, "pull access denied"),
        ("fromImage=example.invalid/x&tag=1", 500, "Get \"https://example.invalid/v2/\""),
        ("fromImage=busybox", 400, "The image needs a tag"),
        ("fromImage=Busybox&tag=1", 400, "invalid reference format"),
        ("fromImage=busybox&tag=1.36.1-uclibc&platform=linux/arm64", 404, "no matching manifest"),
    ] {
        let path = format!("/images/create?{query}");
        let message = world.fails(status, "POST", &path, Value::Null);
        assert!(message.starts_with(expected), "{query}: {message}");
    }
    let message = world.fails(404, "POST", "/containers/create", json!({ "Image": "nothing" }));
    assert_eq!(message, "No such image: nothing:latest");
    let path = "/containers/create?platform=linux/arm64";
    let message = world.fails(404, "POST", path, json!({ "Image": IMAGE }));
    assert!(message.contains("its platform (linux/amd64) does not match"), "{message}");
}

#[test]
fn a_pull_stops_when_its_client_leaves() {
    let world = World::new();
    let path = "/images/create?fromImage=busybox&tag=1.36.1-uclibc";
    let mut body = world.send("POST", path, Value::Null, false).body;
    world.simulation.run(body.next());
    drop(body);
    world.pass(10.0);
    world.fails(404, "GET", "/images/busybox:1.36.1-uclibc/json", Value::Null);
    assert!(pull(&world, "fromImage=busybox&tag=1.36.1-uclibc").len() > 5, "and can start again");
}

#[test]
fn everybody_sees_what_is_downloaded_and_for_whom() {
    let mut world = World::new();
    let id = world.run("terminal", "sleep 1000", json!({}));
    let pulls = |world: &World| world.get("/cauldron/v1/machine")["pulls"].clone();
    assert_eq!(pulls(&world), Value::Null);
    let engine = world.engine.for_container(&id).unwrap();
    let person = std::mem::replace(&mut world.engine, engine);
    let path = "/images/create?fromImage=busybox&tag=1.36.1-uclibc";
    let mut body = world.send("POST", path, Value::Null, false).body;
    world.engine = person;
    world.simulation.run(body.next());
    world.simulation.run(body.next());
    let seen = pulls(&world);
    assert_eq!((&seen[0]["image"], &seen[0]["by"]), (&json!("busybox:1.36.1-uclibc"), &json!(id)));
    assert_eq!(seen[0]["total"], 755_327);
    assert!(seen[0]["done"].as_u64() < Some(755_327), "{seen}");
    // Ctrl+C
    drop(body);
    assert_eq!(pulls(&world), Value::Null);
}

#[test]
fn logins_are_checked() {
    let world = World::new();
    let login = |password: &str, address: &str| json!({ "username": "alice", "password": password, "serveraddress": address });
    let hub = "https://index.docker.io/v1/";
    let answer = world.call("POST", "/auth", login("secret", hub));
    assert_eq!(answer, (200, json!({ "Status": "Login Succeeded" })));
    let answer = world.call("POST", "/auth", login("secret", "ghcr.io"));
    assert_eq!(answer.1, json!({ "Status": "Login Succeeded", "IdentityToken": "a-token" }));
    let message = world.fails(401, "POST", "/auth", login("wrong", hub));
    let reason = "unauthorized: incorrect username or password";
    assert_eq!(message, format!("Get \"https://docker.io/v2/\": {reason}"));
    world.fails(400, "POST", "/auth", json!("nonsense"));
}

#[test]
fn images_can_be_searched() {
    let world = World::new();
    let search = |query: &str| world.call("GET", &format!("/images/search?{query}"), Value::Null).1;
    let found = search("term=busy");
    assert_eq!(
        found,
        json!([{ "name": "busybox", "description": "The image busybox", "star_count": 12, "is_official": true, "is_automated": false }])
    );
    assert_eq!(search("term=docker.io/library/busy"), found);
    assert_eq!(search("term=busy&filters=%7B%22stars%22%3A%5B%2213%22%5D%7D"), json!([]));
    assert_eq!(search("term=busy&filters=%7B%22is-official%22%3A%5B%22true%22%5D%7D"), found);
    let limit = world.fails(400, "GET", "/images/search?term=a&limit=101", Value::Null);
    assert_eq!(limit, "limit 101 is outside the range of [1, 100]");
    world.fails(400, "GET", "/images/search?term=", Value::Null);
    let elsewhere = world.fails(503, "GET", "/images/search?term=quay.io/redis", Value::Null);
    assert_eq!(elsewhere, "Cannot reach quay.io: no such host");
}

#[test]
fn lists_can_be_filtered() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    world.run("web", "sleep 1000", json!({
        "Labels": { "app": "shop", "tier": "front" },
        "HostConfig": { "PortBindings": { "80/tcp": [{ "HostPort": "8080" }] }, "Binds": ["data:/data"] }
    }));
    world.run(
        "db",
        "sleep 1000",
        json!({ "Labels": { "app": "shop" }, "HostConfig": { "NetworkMode": "net" } }),
    );
    world.run("done", "exit 3", json!({}));
    world.pass(1.0);
    world.create("new", "true", json!({ "Image": "cauldron/everything:1", "Entrypoint": ["sh"] }));
    let list = |path: &str| -> Vec<String> {
        let list = world.get(path);
        let name = |it: &Value| it["Names"][0].as_str().unwrap()[1..].to_owned();
        list.as_array().unwrap().iter().map(name).collect()
    };
    let filtered =
        |filter: Value| list(&format!("/containers/json?all=1&filters={}", filters(filter)));
    assert_eq!(list("/containers/json"), ["db", "web"], "the newest comes first");
    assert_eq!(list("/containers/json?all=1").len(), 4);
    assert_eq!(list("/containers/json?limit=2"), ["new", "done"]);

    for (filter, expected) in [
        (json!({ "name": ["^web$", "db"] }), vec!["db", "web"]),
        (json!({ "name": ["^/web$"] }), vec!["web"]),
        (json!({ "label": ["app=shop", "tier"] }), vec!["web"]),
        (json!({ "status": ["exited", "created"] }), vec!["new", "done"]),
        (json!({ "exited": ["3"] }), vec!["done"]),
        (json!({ "network": ["net"] }), vec!["db"]),
        (json!({ "volume": ["data"] }), vec!["web"]),
        (json!({ "volume": ["/data"] }), vec!["new", "web"]),
        (json!({ "publish": ["8080"] }), vec!["web"]),
        (json!({ "expose": ["80/tcp"] }), vec!["web"]),
        (json!({ "publish": ["80"] }), vec![]),
        (json!({ "ancestor": ["cauldron/everything:1"] }), vec!["new"]),
        (json!({ "before": ["done"] }), vec!["db", "web"]),
        (json!({ "since": ["db"] }), vec!["new", "done"]),
        (json!({ "health": ["none"] }), vec!["new", "done", "db", "web"]),
    ] {
        assert_eq!(filtered(filter.clone()), expected, "{filter}");
    }
    assert_eq!(
        list(&format!("/containers/json?filters={}", filters(json!({ "status": ["exited"] })))),
        ["done"]
    );
    for filter in
        [json!({ "status": ["x"] }), json!({ "exited": ["x"] }), json!({ "expose": ["x"] })]
    {
        let path = format!("/containers/json?filters={}", filters(filter));
        assert!(world.fails(400, "GET", &path, Value::Null).starts_with("invalid filter"));
    }
    let path = format!("/containers/json?filters={}", filters(json!({ "health": ["x"] })));
    assert_eq!(
        world.fails(400, "GET", &path, Value::Null),
        "invalid filter 'health=x': invalid value for health (x): must be one of none, starting, healthy, unhealthy"
    );
    world.fails(
        404,
        "GET",
        &format!("/containers/json?filters={}", filters(json!({ "since": ["x"] }))),
        Value::Null,
    );

    let networks = |filter: Value| {
        let list = world.get(&format!("/networks?filters={}", filters(filter)));
        list.as_array()
            .unwrap()
            .iter()
            .map(|it| it["Name"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(networks(json!({ "type": ["custom"] })), ["net"]);
    assert_eq!(networks(json!({ "driver": ["null"] })), ["none"]);
    assert_eq!(networks(json!({ "dangling": ["true"] })), [""; 0]);
}

#[test]
fn events_can_be_filtered_and_repeated() {
    let world = World::new();
    let start = wci_core::host::Clock::now(&world.simulation.clock).0 as f64 / 1e9;
    let web = world.run("web", "sleep 5", json!({ "Labels": { "app": "shop" } }));
    world.run("other", "sleep 5", json!({}));
    world.pass(10.0);
    let now = wci_core::host::Clock::now(&world.simulation.clock).0 as f64 / 1e9;
    let past = |filter: Value, since: f64, until: f64| -> Vec<String> {
        let path = format!("/events?since={since:.6}&until={until:.6}&filters={}", filters(filter));
        let text = String::from_utf8(world.read(world.send("GET", &path, Value::Null, false).body))
            .unwrap();
        let describe = |line: &str| {
            let event: Value = serde_json::from_str(line).unwrap();
            let name = event["Actor"]["Attributes"]["name"].as_str().unwrap_or_default();
            format!("{} {name}", event["Action"].as_str().unwrap())
        };
        text.lines().map(describe).collect()
    };
    let all = past(json!({}), start, now);
    assert_eq!(
        all,
        ["create web", "start web", "create other", "start other", "die web", "die other"]
    );
    assert_eq!(past(json!({}), start, start + 4.0).len(), 4);
    assert_eq!(past(json!({}), start + 4.0, now), ["die web", "die other"]);
    for (filter, expected) in [
        (json!({ "container": ["web"] }), 3),
        (json!({ "container": [&web[..10]] }), 3),
        (json!({ "event": ["die"] }), 2),
        (json!({ "label": ["app=shop"] }), 3),
        (json!({ "image": [IMAGE] }), 6),
        (json!({ "type": ["volume"] }), 0),
        (json!({ "container": ["web"], "event": ["start", "die"] }), 2),
    ] {
        assert_eq!(past(filter.clone(), start, now).len(), expected, "{filter}");
    }

    // The answer ends at the given time, also if nothing happens.
    let path = format!("/events?until={:.3}", now + 5.0);
    assert!(world.read(world.send("GET", &path, Value::Null, false).body).is_empty());
    let later = wci_core::host::Clock::now(&world.simulation.clock).0 as f64 / 1e9;
    assert!((later - now - 5.0).abs() < 0.1);
}

/// Each event repeats all labels of its container, and an image can have very long ones.
#[test]
fn long_events_are_only_kept_for_a_while() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({ "Labels": { "long": "x".repeat(1 << 20) } }));
    for _ in 0..12 {
        world.call("POST", "/containers/web/exec", json!({ "Cmd": ["true"] }));
    }
    let now = wci_core::host::Clock::now(&world.simulation.clock).0 as f64 / 1e9;
    let path = format!("/events?since=1&until={:.3}", now + 1.0);
    let past = world.read(world.send("GET", &path, Value::Null, false).body);
    let count = past.iter().filter(|byte| **byte == b'\n').count();
    assert!((5..10).contains(&count), "{count} events of 1 MB are left");
}

#[test]
fn a_client_hears_when_it_missed_events() {
    let world = World::new();
    let mut body = world.send("GET", "/events", Value::Null, false).body;
    for _ in 0..2100 {
        world.call("POST", "/volumes/create", json!({ "Name": "data" }));
        world.call("DELETE", "/volumes/data", Value::Null);
    }
    let first = world.simulation.run(body.next()).unwrap();
    assert!(first.unwrap_err().starts_with("Some events were lost"));
    assert!(world.simulation.run(body.next()).is_none());
}

// --- The message channel

/// Collects what the engine sends.
fn connect(
    world: &World,
) -> (
    wci_core::Connection<wci_stand_ins::SimulationHost>,
    std::rc::Rc<std::cell::RefCell<Vec<Message>>>,
) {
    let messages = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sent = messages.clone();
    (world.engine.connect(move |message| sent.borrow_mut().push(message)), messages)
}

fn request(id: u32, method: &str, path: &str, body: Value, upgrade: bool) -> Message {
    let body = if body.is_null() { String::new() } else { body.to_string() };
    let (method, path) = (method.into(), path.into());
    let request =
        wci_core::Request { method, path, body: body.into(), upgrade, ..Default::default() };
    Message::Request { id, request, upload: false }
}

fn received(messages: &[Message]) -> usize {
    messages
        .iter()
        .map(|message| if let Message::Data { data, .. } = message { data.len() } else { 0 })
        .sum()
}

#[test]
fn the_engine_waits_for_a_client_that_reads_slowly() {
    let world = World::new();
    world.run("web", "yes | head -c 2000000", json!({}));
    world.pass(1.0);
    let (connection, messages) = connect(&world);
    connection
        .receive(request(7, "GET", "/containers/web/logs?stdout=1", Value::Null, false))
        .unwrap();
    world.pass(1.0);
    assert_eq!(received(&messages.borrow()), 256 << 10, "not a byte more than allowed");
    let largest = messages.borrow().iter().map(|it| received(std::slice::from_ref(it))).max();
    assert_eq!(largest, Some(64 << 10));

    // Other requests are not affected.
    connection.receive(request(8, "GET", "/_ping", Value::Null, false)).unwrap();
    world.pass(0.1);
    assert!(messages.borrow().iter().any(|it| matches!(it, Message::End { id: 8 })));

    connection.receive(Message::More { id: 7, bytes: 1000 }).unwrap();
    world.pass(0.1);
    assert_eq!(received(&messages.borrow()), (256 << 10) + 1000 + 2);
    connection.receive(Message::More { id: 7, bytes: 9_000_000 }).unwrap();
    world.pass(1.0);
    assert!(received(&messages.borrow()) > 2_000_000);
    assert!(matches!(messages.borrow().last(), Some(Message::End { id: 7 })));
}

#[test]
fn input_goes_through_the_channel_and_is_limited_too() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let options = json!({ "Cmd": ["sh", "-c", "sleep 5; md5sum"], "AttachStdin": true, "AttachStdout": true });
    let (_, exec) = world.call("POST", "/containers/web/exec", options);
    let path = format!("/exec/{}/start", exec["Id"].as_str().unwrap());
    let (connection, messages) = connect(&world);
    connection.receive(request(1, "POST", &path, json!({}), true)).unwrap();
    world.pass(0.1);
    assert!(matches!(
        messages.borrow()[0],
        Message::Response { id: 1, status: 101, input: true, .. }
    ));

    // The program does not read yet, so the engine does not ask for more.
    let piece = || Message::Data { id: 1, data: vec![b'x'; 64 << 10] };
    for _ in 0..4 {
        connection.receive(piece()).unwrap();
    }
    world.pass(1.0);
    let more = || {
        let messages = messages.borrow();
        messages
            .iter()
            .map(|it| if let Message::More { bytes, .. } = it { *bytes } else { 0 })
            .sum::<u64>()
    };
    let before = more();
    assert!(before <= 192 << 10, "{before}");
    world.pass(5.0);
    assert_eq!(more(), 256 << 10);
    connection.receive(Message::End { id: 1 }).unwrap();
    world.pass(1.0);
    let answer: Vec<u8> = (messages.borrow().iter())
        .flat_map(|it| if let Message::Data { data, .. } = it { data.clone() } else { vec![] })
        .collect();
    // From: head -c 262144 /dev/zero | tr '\0' x | md5sum
    assert_eq!(common::show_streams(&answer), "out: 1566aa66d825eb4354d3e9533b753995  -\n");
}

#[test]
fn a_cancelled_request_stops_without_an_answer() {
    let world = World::new();
    world.run("web", "sleep 5; exit 3", json!({}));
    let (connection, messages) = connect(&world);
    connection.receive(request(1, "POST", "/containers/web/wait", Value::Null, false)).unwrap();
    connection.receive(request(2, "GET", "/events", Value::Null, false)).unwrap();
    connection.receive(request(3, "POST", "/containers/web/wait", Value::Null, false)).unwrap();
    world.pass(0.1);
    connection.receive(Message::Cancel { id: 1 }).unwrap();
    connection.receive(Message::Cancel { id: 2 }).unwrap();
    connection.receive(Message::Cancel { id: 99 }).unwrap();
    messages.borrow_mut().clear();
    world.pass(10.0);
    let ids: Vec<u32> = (messages.borrow().iter())
        .map(|message| match message {
            Message::Data { id, .. } | Message::End { id } => *id,
            other => panic!("unexpected {other:?}"),
        })
        .collect();
    assert_eq!(ids, [3, 3]);

    // The number can be used again.
    connection.receive(request(1, "GET", "/_ping", Value::Null, false)).unwrap();
    // A change goes on, even if nobody waits for it any more.
    connection.receive(request(4, "POST", "/containers/web/start", Value::Null, false)).unwrap();
    connection.receive(request(5, "POST", "/containers/web/stop?t=2", Value::Null, false)).unwrap();
    world.pass(0.5);
    drop(connection);
    world.pass(5.0);
    assert_eq!(world.state("web"), "exited 137");
}

#[test]
fn nonsense_closes_the_channel() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let (connection, _) = connect(&world);
    connection.receive(request(1, "GET", "/events", Value::Null, false)).unwrap();
    assert!(connection.receive(request(1, "GET", "/events", Value::Null, false)).is_err());
    assert!(connection.receive(Message::Error { id: 1, message: "x".into() }).is_err());
    let mut result = Ok(());
    for _ in 0..6 {
        result = result.and(connection.receive(Message::Data { id: 1, data: vec![0; 64 << 10] }));
    }
    assert!(result.is_err(), "more data than there is room for");
}
