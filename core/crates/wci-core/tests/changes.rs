//! Changes to containers that exist: their name, their limits, their networks, and whether they are
//! paused. Also what `docker stats` and `docker top` show.

mod common;

use common::World;
use futures::StreamExt;
use serde_json::{Value, json};
use wci_api::machine::{Carrier, ConnectionEnd, MachineConnection, Protocol};
use wci_core::host::{Limits, RuntimeError};

#[test]
fn a_paused_container_waits() {
    let world = World::new();
    let id = world.run("web", "while true; do echo tick; sleep 1; done", json!({}));
    let events = world.listen(json!({ "container": ["web"] }));
    world.pass(2.5);
    world.post("/containers/web/pause");
    assert_eq!(world.state("web"), "paused 0");
    let before = world.logs("web", "");
    world.pass(60.0);
    assert_eq!(world.logs("web", ""), before);

    let fails = |status, method, path: &str, body| world.fails(status, method, path, body);
    let exec = fails(409, "POST", "/containers/web/exec", json!({ "Cmd": ["true"] }));
    assert_eq!(exec, "Container web is paused, unpause the container before exec");
    assert_eq!(
        fails(409, "POST", "/containers/web/pause", Value::Null),
        format!("container {id} is already paused")
    );
    assert_eq!(
        fails(409, "POST", "/containers/web/start", Value::Null),
        "cannot start a paused container, try unpause instead"
    );
    assert_eq!(
        fails(409, "DELETE", "/containers/web", Value::Null),
        "cannot remove container \"web\": container is paused and must be unpaused first"
    );
    assert!(fails(409, "POST", "/containers/web/attach", Value::Null).contains("is paused"));

    world.post("/containers/web/unpause");
    world.pass(2.0);
    assert!(world.logs("web", "").len() > before.len());
    let message = fails(500, "POST", "/containers/web/unpause", Value::Null);
    assert_eq!(message, format!("Container {id} is not paused"));

    // It can stop, although nothing in it moves.
    world.post("/containers/web/pause");
    world.post("/containers/web/stop?t=1");
    assert_eq!(world.state("web"), "exited 137");
    let message = fails(409, "POST", "/containers/web/pause", Value::Null);
    assert_eq!(message, format!("container {id} is not running"));
    let seen = events.take();
    assert_eq!(seen[..2], ["container pause", "container unpause"], "{seen:?}");
}

#[test]
fn a_new_name_counts_everywhere() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    let id = world.run("old", "sleep 1000", json!({ "HostConfig": { "NetworkMode": "net" } }));
    world.create("other", "true", json!({}));
    let rename = |from: &str, to: &str| {
        let path = format!("/containers/{from}/rename?name={to}");
        let (status, answer) = world.call("POST", &path, Value::Null);
        (status, answer["message"].as_str().unwrap_or_default().to_owned())
    };
    assert_eq!(rename("old", "new"), (204, String::new()));
    assert_eq!(world.inspect(&id)["Name"], "/new");
    world.fails(404, "GET", "/containers/old/json", Value::Null);
    let names = &world.simulation.runtime().spec(&id).unwrap().networks[0].names;
    assert!(names.contains(&"new".to_owned()) && !names.contains(&"old".to_owned()), "{names:?}");

    let (status, message) = rename("new", "other");
    assert_eq!(status, 409);
    assert!(
        message.starts_with(
            "Error when allocating new name: Conflict. The container name \"/other\" is already in use"
        ),
        "{message}"
    );
    assert_eq!(rename("new", "a%20b").0, 400);
    assert_eq!(rename("new", ""), (400, "Neither old nor new names may be empty".into()));
    let expected = "Renaming a container with the same name as its current name";
    assert_eq!(rename("new", "new"), (400, expected.into()));

    // The new name is still there after a restart.
    let world = world.restart();
    assert_eq!(world.inspect(&id)["Name"], "/new");
}

#[test]
fn limits_change_while_a_container_runs() {
    let world = World::new();
    let id = world.run("web", "sleep 1000", json!({ "HostConfig": { "Memory": 10_000_000 } }));
    let update = |body: Value| {
        let (status, answer) = world.call("POST", "/containers/web/update", body);
        (status, answer)
    };
    let body = json!({ "Memory": 20_000_000, "MemorySwap": -1, "NanoCpus": 500_000_000 });
    assert_eq!(update(body), (200, json!({ "Warnings": null })));
    assert_eq!(
        world.simulation.runtime().spec(&id).unwrap().limits,
        Limits { memory: Some(20_000_000), nano_cpus: Some(500_000_000), ..Limits::default() }
    );
    let host = &world.inspect("web")["HostConfig"];
    assert_eq!((&host["Memory"], &host["NanoCpus"]), (&json!(20_000_000), &json!(500_000_000)));

    let numbers = || {
        let host = &world.inspect("web")["HostConfig"];
        (host["PidsLimit"].clone(), host["CpusetCpus"].clone())
    };
    assert_eq!(numbers(), (Value::Null, json!("")));
    assert_eq!(update(json!({ "PidsLimit": 5, "CpusetCpus": "1" })).0, 200);
    assert_eq!(update(json!({ "CpuShares": 2 })).0, 200);
    assert_eq!(numbers(), (json!(5), json!("1")), "everything else stays");
    assert_eq!(update(json!({ "PidsLimit": -1 })).0, 200);
    assert_eq!(numbers(), (json!(0), json!("1")));

    let policy = json!({ "RestartPolicy": { "Name": "always" } });
    assert_eq!(update(policy).0, 200);
    assert_eq!(world.inspect("web")["HostConfig"]["RestartPolicy"]["Name"], "always");
    for (status, body, expected) in [
        (400, json!({ "Memory": 1000 }), "Minimum memory limit allowed is 6MB"),
        (409, json!({ "CpuQuota": 5000 }), "CPU Quota cannot be updated as NanoCPUs"),
        (400, json!({ "CpusetCpus": "x" }), "Invalid value x for cpuset cpus: invalid format: x"),
        (400, json!({ "CpusetCpus": "1-9" }), "requested 1-9, available: 0-"),
        (400, json!({ "Name": "x" }), "Name"),
    ] {
        let (actual, answer) = update(body.clone());
        assert_eq!(actual, status, "{body}: {answer}");
        assert!(answer["message"].as_str().unwrap().contains(expected), "{answer}");
    }

    let limits = world.simulation.runtime().spec(&id).unwrap().limits;
    let world = world.restart();
    world.pass(0.1);
    assert_eq!(world.state("web"), "running 0");
    assert_eq!(world.simulation.runtime().spec(&id).unwrap().limits, limits);
}

#[test]
fn limits_stay_when_the_journal_is_full() {
    rejected_update(|world| world.simulation.storage.set_full(true), "no space left", 0);
}

#[test]
fn limits_stay_when_the_journal_cannot_flush() {
    rejected_update(|world| world.simulation.storage.fail_next_flush(), "flush failed", 0);
}

#[test]
fn limits_stay_when_the_runtime_refuses_them() {
    rejected_update(
        |world| world.simulation.runtime().fail_next(RuntimeError::Failed("refused".into())),
        "refused",
        1,
    );
}

fn rejected_update(fail: impl FnOnce(&World), expected: &str, updates: usize) {
    let world = World::new();
    let id = world.run("web", "sleep 1000", json!({ "HostConfig": { "Memory": 20_000_000 } }));
    let before = world.inspect("web")["HostConfig"].clone();
    let events = world.listen(json!({ "event": ["update"] }));
    fail(&world);
    let body = json!({ "Memory": 10_000_000, "RestartPolicy": { "Name": "always" } });
    let message = world.fails(500, "POST", "/containers/web/update", body);
    assert!(message.contains(expected), "{message}");
    world.simulation.storage.set_full(false);
    let calls = world.simulation.runtime().calls();
    let update = format!("update {id}");
    assert_eq!(calls.iter().filter(|call| **call == update).count(), updates);
    assert_eq!(world.simulation.runtime().spec(&id).unwrap().limits.memory, Some(20_000_000));
    assert_eq!(world.inspect("web")["HostConfig"], before);
    assert!(events.take().is_empty());
    assert_eq!(world.restart().inspect("web")["HostConfig"], before);
}

#[test]
fn networks_come_and_go_while_a_container_runs() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    let id = world.run("web", "sleep 1000", json!({}));
    world.create("later", "sleep 1000", json!({}));
    let body = |name: &str| {
        let settings =
            json!({ "Aliases": ["www"], "IPAMConfig": { "IPv4Address": "172.18.0.77" } });
        json!({ "Container": name, "EndpointConfig": settings })
    };
    let call = |action: &str, body: Value| {
        let (status, answer) = world.call("POST", &format!("/networks/net/{action}"), body);
        (status, answer["message"].as_str().unwrap_or_default().to_owned())
    };
    assert_eq!(call("connect", body("web")), (200, String::new()));
    let networks = &world.inspect("web")["NetworkSettings"]["Networks"];
    assert_eq!(networks["net"]["IPAddress"], "172.18.0.77");
    assert_eq!(networks.as_object().unwrap().len(), 2);
    let spec = || world.simulation.runtime().spec(&id).unwrap();
    assert_eq!(spec().networks.len(), 2);
    assert!(spec().networks[1].names.contains(&"www".to_owned()));
    assert_eq!(
        call("connect", body("web")),
        (403, "endpoint with name web already exists in network net".into())
    );

    // The other one cannot have the same address, but only finds out when it starts.
    assert_eq!(call("connect", body("later")).0, 200);
    let message = world.fails(403, "POST", "/containers/later/start", Value::Null);
    assert!(message.ends_with("Address already in use"), "{message}");

    assert_eq!(call("disconnect", json!({ "Container": "web" })), (200, String::new()));
    assert_eq!(spec().networks.len(), 1);
    assert_eq!(call("disconnect", json!({ "Container": "web" })).0, 500);
    world.post("/containers/later/start");
    assert_eq!(call("connect", json!({ "Container": "nobody" })).0, 404);
}

#[test]
fn stats_show_what_a_container_uses() {
    let world = World::new();
    world.create("idle", "true", json!({}));
    let id = world.run("web", "sleep 1000", json!({ "HostConfig": { "Memory": 10_000_000 } }));
    world.pass(10.0);
    let stats = world.get("/containers/web/stats?stream=0");
    assert_eq!(stats["id"], json!(id));
    assert_eq!(stats["memory_stats"]["usage"], 1 << 20);
    assert_eq!(stats["memory_stats"]["limit"], 10_000_000);
    assert_eq!(stats["networks"]["eth0"]["rx_bytes"], 2000);
    // A tenth of one CPU, of four.
    let number = |part: &Value| part.as_f64().unwrap();
    let used = number(&stats["cpu_stats"]["cpu_usage"]["total_usage"])
        - number(&stats["precpu_stats"]["cpu_usage"]["total_usage"]);
    let all = number(&stats["cpu_stats"]["system_cpu_usage"])
        - number(&stats["precpu_stats"]["system_cpu_usage"]);
    assert!((used / all * 4.0 - 0.1).abs() < 0.001, "{used} of {all}");

    let stats = world.get("/containers/idle/stats?stream=0");
    assert_eq!(stats["read"], "0001-01-01T00:00:00Z");
    assert_eq!(stats["memory_stats"], json!({}));

    let response = world.send("GET", "/containers/web/stats", Value::Null, false);
    let mut body = response.body;
    let lines = world.simulation.run(async move {
        let mut lines = Vec::new();
        while lines.len() < 3 {
            lines.push(body.next().await.unwrap().unwrap());
        }
        lines
    });
    let last: Value = serde_json::from_slice(&lines[2]).unwrap();
    let before: Value = serde_json::from_slice(&lines[1]).unwrap();
    assert_eq!(last["precpu_stats"], before["cpu_stats"]);
}

#[test]
fn top_shows_the_programs() {
    let world = World::new();
    // Each command is on one line, with one space between words.
    world.run("web", "sleep   1000", json!({}));
    let list = world.get("/containers/web/top?ps_args=-o%20pid,cmd");
    assert_eq!(list["Titles"], json!(["PID", "CMD"]));
    assert_eq!(list["Processes"][0][1], "sh -c sleep 1000");
    let list = world.get("/containers/web/top");
    assert_eq!(list["Titles"][0], "UID");
    assert_eq!(list["Processes"][0][0], "root");
    world.post("/containers/web/stop?t=0");
    let message = world.fails(409, "GET", "/containers/web/top", Value::Null);
    assert!(message.ends_with("is not running"), "{message}");
}

#[test]
fn the_live_view_shows_everything_that_runs() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    world.create("idle", "sleep 1000", json!({}));
    let end = |container: Option<&str>, address: &str, port| ConnectionEnd {
        container: container.map(str::to_owned),
        address: address.into(),
        port,
        ..Default::default()
    };
    let connection = |closed| MachineConnection {
        id: 1,
        protocol: Protocol::Tcp,
        client: end(None, "10.0.0.1", 50_000),
        server: end(Some("web"), "172.17.0.2", 80),
        published: Some(8080),
        through: Some(Carrier::CauldronBridge),
        opened: 1000.25,
        closed,
        error: None,
        sent: 100,
        received: 2000,
        sent_at: Some(1000.5),
        received_at: None,
    };
    let runtime = world.simulation.runtime();
    runtime.show_connections(vec![connection(None)]);

    let line = world.get("/cauldron/v1/machine");
    assert_eq!(line["processes"].as_array().unwrap().len(), 1, "only web runs");
    let process = &line["processes"][0];
    assert_eq!(process["container"], world.get("/containers/web/json")["Id"]);
    assert_eq!((&process["name"], &process["user"]), (&json!("sh"), &json!("root")));
    assert_eq!(process["command"], "sh -c sleep 1000");
    assert_eq!((&process["state"], &process["cpu"]), (&json!("sleeping"), &json!(0.0)));
    assert_eq!(line["containers"].as_array().unwrap().len(), 1);
    let container = &line["containers"][0];
    assert_eq!(
        (&container["id"], &container["memory"]),
        (&process["container"], &process["memory"])
    );
    assert_eq!(line["memory"]["used"], process["memory"]);
    assert_eq!(line["connections"][0]["published"], 8080);
    assert_eq!(line["connections"][0]["through"], "cauldron-bridge");
    assert_eq!(line["connections"][0]["sentAt"], 1000.5);
    assert_eq!(line["connections"][0]["closed"], Value::Null);
    assert_eq!((&line["events"], &line["missed"]), (&json!([]), &json!(0)));

    // A connection that has ended is in one more line.
    let path = "/cauldron/v1/machine?stream=1&interval=50";
    let mut body = world.send("GET", path, Value::Null, false).body;
    let mut next = || -> Vec<Value> {
        let line = world.simulation.run(async { body.next().await.unwrap().unwrap() });
        let line: Value = serde_json::from_slice(&line).unwrap();
        let connections = line["connections"].as_array().unwrap();
        connections.iter().map(|connection| connection["closed"].clone()).collect()
    };
    assert_eq!(next(), [Value::Null]);
    runtime.show_connections(vec![connection(Some(1001.0))]);
    assert_eq!(next(), [json!(1001.0)]);
    assert_eq!(next(), [] as [Value; 0]);

    for interval in ["10", "60000"] {
        let path = format!("/cauldron/v1/machine?interval={interval}");
        let message = world.fails(400, "GET", &path, Value::Null);
        assert_eq!(message, "The interval has to be from 50 to 10000 milliseconds");
    }

    // A machine that knows nothing of this still answers.
    runtime.be_minimal();
    let line = world.get("/cauldron/v1/machine");
    assert_eq!((&line["processes"], &line["connections"]), (&json!([]), &json!([])));
}
