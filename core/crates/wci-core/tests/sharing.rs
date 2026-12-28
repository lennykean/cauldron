//! `docker run --network container:db`: two containers with one network.

mod common;

use common::{IMAGE, World};
use serde_json::{Value, json};
use wci_core::host::ContainerSpec;

impl World {
    /// What the machine got when this container started.
    fn spec(&self, container: &str) -> ContainerSpec {
        let id = self.inspect(container)["Id"].as_str().unwrap().to_owned();
        self.simulation.runtime().spec(&id).unwrap()
    }

    fn file(&self, container: &str, path: &str) -> String {
        let files = self.spec(container).files;
        files.into_iter().find(|file| file.path == path).unwrap().text
    }
}

fn with_network_of(name: &str) -> Value {
    json!({ "HostConfig": { "NetworkMode": format!("container:{name}") } })
}

#[test]
fn two_containers_have_one_network() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "shop" }));
    world.call("POST", "/networks/create", json!({ "Name": "other" }));
    let db = world.run(
        "db",
        "sleep 1000",
        json!({
            "Hostname": "database",
            "HostConfig": {
                "NetworkMode": "shop",
                "ExtraHosts": ["elsewhere:10.0.0.9"],
                "PortBindings": { "80/tcp": [{ "HostPort": "8080" }] },
            },
        }),
    );
    world.run("web", "sleep 1000", with_network_of("db"));

    let spec = world.spec("web");
    assert_eq!(spec.network_of.as_deref(), Some(db.as_str()));
    assert!(spec.networks.is_empty() && spec.ports.is_empty());
    assert_eq!(spec.hostname, "database");
    assert!(spec.program.env.contains(&"HOSTNAME=database".to_owned()), "{:?}", spec.program.env);
    for path in ["/etc/hosts", "/etc/hostname", "/etc/resolv.conf"] {
        assert_eq!(world.file("web", path), world.file("db", path), "{path}");
    }
    let hosts = world.file("web", "/etc/hosts");
    let address = world.spec("db").networks[0].address;
    assert!(hosts.contains(&format!("10.0.0.9\telsewhere\n{address}\tdatabase\n")), "{hosts}");

    // As in Docker, only the other one shows networks and ports.
    let details = world.inspect("web");
    assert_eq!(details["HostConfig"]["NetworkMode"], format!("container:{db}"));
    assert_eq!(details["Config"]["Hostname"], "database");
    assert_eq!(details["NetworkSettings"]["Networks"], json!({}));
    assert_eq!(details["NetworkSettings"]["Ports"], json!({}));
    let body = json!({ "Container": "web" });
    assert_eq!(
        world.fails(400, "POST", "/networks/other/connect", body.clone()),
        "container sharing network namespace with another container or host cannot be connected to \
         any other network"
    );
    world.fails(500, "POST", "/networks/shop/disconnect", body);

    // A third one can have the network of the second.
    world.run("logs", "sleep 1000", with_network_of("web"));
    assert_eq!(world.inspect("logs")["Config"]["Hostname"], "database");
    assert_eq!(world.file("logs", "/etc/hosts"), hosts);
}

#[test]
fn the_other_container_has_to_run() {
    let world = World::new();
    // Docker creates the container, which can never start then.
    let create = |mode: &str| {
        let body = json!({ "Image": IMAGE, "HostConfig": { "NetworkMode": mode } });
        world.fails(400, "POST", "/containers/create", body)
    };
    assert_eq!(
        create("container:db"),
        "joining network namespace of container: No such container: db"
    );
    assert_eq!(
        create("container:"),
        "invalid network mode: invalid container format container:<name|id>"
    );

    let db = world.create("db", "sleep 1000", json!({}));
    world.create("web", "sleep 1000", with_network_of("db"));
    let start = |status| world.fails(status, "POST", "/containers/web/start", Value::Null);
    assert_eq!(
        start(409),
        "cannot join network namespace of a non running container: container db is created"
    );
    world.post("/containers/db/start");
    world.post("/containers/web/start");
    // It goes on without the other one.
    world.post("/containers/db/stop?t=0");
    assert_eq!(world.state("web"), "running 0");
    world.post("/containers/web/stop?t=0");
    assert_eq!(
        start(409),
        "cannot join network namespace of a non running container: container db is exited"
    );
    world.remove("db");
    assert_eq!(
        start(404),
        format!("joining network namespace of container: No such container: {db}")
    );
}

#[test]
fn only_the_other_container_has_settings_for_the_network() {
    let world = World::new();
    world.run("db", "sleep 1000", json!({}));
    for (options, problem) in [
        (json!({ "Hostname": "web" }), "hostname and the network mode"),
        (json!({ "ExposedPorts": { "80/tcp": {} } }), "port exposing and"),
        (json!({ "HostConfig": { "PublishAllPorts": true } }), "port publishing and"),
        (
            json!({ "HostConfig": { "PortBindings": { "80/tcp": [{}] } } }),
            "port publishing and the container type network mode",
        ),
        (json!({ "HostConfig": { "Links": ["db"] } }), "container type network can't be used with"),
        (
            json!({ "HostConfig": { "ExtraHosts": ["a:10.0.0.1"] } }),
            "custom host-to-IP mapping and the network mode",
        ),
    ] {
        let mut body = options;
        body["Image"] = IMAGE.into();
        body["HostConfig"]["NetworkMode"] = "container:db".into();
        let message = world.fails(400, "POST", "/containers/create", body);
        assert!(message.starts_with(&format!("conflicting options: {problem}")), "{message}");
    }
    let body = json!({
        "Image": IMAGE,
        "HostConfig": { "NetworkMode": "container:db", "DnsSearch": ["example.org"] },
        "NetworkingConfig": { "EndpointsConfig": { "container:db": {}, "bridge": {} } },
    });
    let (status, answer) = world.call("POST", "/containers/create?name=web", body);
    assert_eq!(status, 201, "{answer}");
    let effect = "has no effect, because the container has the network of db";
    assert_eq!(
        answer["Warnings"],
        json!([
            format!("NetworkingConfig.EndpointsConfig {effect}"),
            format!("HostConfig.DnsSearch {effect}"),
        ])
    );
}

#[test]
fn the_other_container_starts_first_when_the_engine_does() {
    let world = World::new();
    let policy = json!({ "Name": "always" });
    for (name, owner) in [("db", None), ("web", Some("db")), ("logs", Some("web"))] {
        let mut options = owner.map_or(json!({ "HostConfig": {} }), with_network_of);
        options["HostConfig"]["RestartPolicy"] = policy.clone();
        world.run(name, "sleep 1000", options);
    }
    let world = world.restart();
    world.pass(1.0);
    for name in ["db", "web", "logs"] {
        assert_eq!(world.state(name), "running 0", "{name}");
    }
}
