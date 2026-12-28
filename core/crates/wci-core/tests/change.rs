//! Other variables and ports for a container that exists.

mod common;

use common::World;
use serde_json::{Value, json};
use wci_core::Request;
use wci_core::host::Host;

const CHANGE: &str = "/cauldron/v1/containers/web/change";
const BACK: &str = "/cauldron/v1/containers/web/change/back";

const LONG: &str = "sleep 1000";

fn port(outside: &str) -> Value {
    json!({ "80/tcp": [{ "HostIp": "", "HostPort": outside }] })
}

fn web(world: &World, script: &str) -> String {
    let host = json!({ "PortBindings": port("8080") });
    world.run("web", script, json!({ "Env": ["GREETING=hello"], "HostConfig": host }))
}

fn change(world: &World, greeting: &str, outside: &str) {
    let body = json!({ "Env": [format!("GREETING={greeting}")], "PortBindings": port(outside) });
    let (status, answer) = world.call("POST", CHANGE, body);
    assert_eq!(status, 204, "{answer}");
}

fn greeting(world: &World) -> String {
    let env = world.inspect("web")["Config"]["Env"].clone();
    let entry = env.as_array().unwrap().iter().filter_map(Value::as_str);
    entry.filter_map(|entry| entry.strip_prefix("GREETING=")).collect()
}

fn outside(world: &World) -> Value {
    world.inspect("web")["NetworkSettings"]["Ports"]["80/tcp"][0]["HostPort"].clone()
}

/// Also while it is off.
fn outside_wish(world: &World) -> Value {
    world.inspect("web")["HostConfig"]["PortBindings"]["80/tcp"][0]["HostPort"].clone()
}

fn can_go_back(world: &World) -> bool {
    changed(world) != Value::Null
}

fn changed(world: &World) -> Value {
    let all = world.get("/containers/json?all=1");
    let web = all.as_array().unwrap().iter().find(|it| it["Names"][0] == "/web").unwrap().clone();
    web["Changed"].clone()
}

#[test]
fn a_container_gets_other_variables_and_ports_and_stays_the_same_one() {
    let world = World::new();
    let id = web(&world, LONG);
    let variables = world.inspect("web")["Config"]["Env"].as_array().unwrap().len();
    change(&world, "good evening", "9090");
    let details = world.inspect("web");
    assert_eq!((&details["Id"], &details["State"]["Running"]), (&json!(id), &json!(true)));
    assert_eq!((greeting(&world).as_str(), outside(&world)), ("good evening", json!("9090")));
    // Those of the image are still there, although nobody has sent them.
    assert_eq!(details["Config"]["Env"].as_array().unwrap().len(), variables);
    assert_eq!(world.names(), ["web"]);
    // Only until it has run well, and without the values.
    assert_eq!(changed(&world), json!({ "Env": ["GREETING"], "Ports": ["9090"] }));
    world.pass(11.0);
    assert!(!can_go_back(&world));
    world.fails(409, "POST", BACK, Value::Null);
}

#[test]
fn a_container_that_is_off_stays_off() {
    let world = World::new();
    web(&world, LONG);
    world.post("/containers/web/kill");
    change(&world, "later", "9090");
    assert_eq!((world.state("web").as_str(), greeting(&world).as_str()), ("exited 137", "later"));
    // The new values cannot be the reason yet.
    assert!(!can_go_back(&world));
    world.post("/containers/web/start");
    assert_eq!(outside(&world), "9090");
}

#[test]
fn what_does_not_run_with_the_new_values_goes_back() {
    let world = World::new();
    web(&world, "if [ -z \"$GREETING\" ]; then exit 3; fi; sleep 1000");
    change(&world, "", "8080");
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 3");
    let first = world.inspect("web")["State"]["StartedAt"].clone();
    // A second try does not take the way back away.
    // It starts, because nobody has stopped it.
    change(&world, "", "9090");
    world.pass(20.0);
    assert_eq!((world.state("web").as_str(), outside_wish(&world)), ("exited 3", json!("9090")));
    let second = world.inspect("web")["State"]["StartedAt"].clone();
    assert_ne!(second, first);
    let world = world.reload();
    assert!(can_go_back(&world));
    assert_eq!(world.call("POST", BACK, Value::Null).0, 204);
    assert_eq!((world.state("web").as_str(), greeting(&world).as_str()), ("running 0", "hello"));
    assert!(!can_go_back(&world));
}

#[test]
fn nothing_stops_for_what_cannot_work() {
    let world = World::new();
    web(&world, LONG);
    let started = world.inspect("web")["State"]["StartedAt"].clone();
    let host = json!({ "PortBindings": port("9090") });
    world.run("other", "sleep 1000", json!({ "HostConfig": host }));
    let wrong = |body: Value, status: u16| world.fails(status, "POST", CHANGE, body);
    let message = wrong(json!({ "PortBindings": port("9090") }), 500);
    assert!(message.contains("container other"), "{message}");
    wrong(json!({ "PortBindings": port("many") }), 400);
    wrong(json!({ "Image": "another" }), 400);
    assert_eq!(world.inspect("web")["State"]["StartedAt"], started);
    assert_eq!((greeting(&world).as_str(), can_go_back(&world)), ("hello", false));

    let labels = json!({ "com.docker.compose.project": "shop" });
    world.create("shop-db-1", "true", json!({ "Labels": labels }));
    let path = "/cauldron/v1/containers/shop-db-1/change";
    let message = world.fails(409, "POST", path, json!({}));
    assert!(message.contains("belongs to shop"), "{message}");
}

#[test]
fn it_is_one_container_whenever_the_engine_ends() {
    let world = World::new();
    let id = web(&world, "trap 'true' TERM; while true; do sleep 0.1; done");
    let engine = world.engine.clone();
    world.simulation.host().spawn(Box::pin(async move {
        let body = json!({ "Env": ["GREETING=new"], "PortBindings": port("9090") }).to_string();
        let path = CHANGE.into();
        engine
            .request(Request { method: "POST".into(), path, body: body.into(), ..<_>::default() })
            .await;
    }));
    // The old program has ten seconds to stop.
    world.pass(5.0);
    assert_eq!(world.inspect("web")["State"]["Doing"], "restarting");
    let world = world.reload();
    let details = world.inspect("web");
    assert_eq!((world.names(), &details["Id"]), (vec!["web".into()], &json!(id)));
    assert_eq!(greeting(&world), "new");
    // As after every end of the engine, whoever brings containers back starts it.
    assert_eq!(details["State"]["EndedBy"], "engine");
    world.post("/containers/web/start");
    assert!(can_go_back(&world));
}

#[test]
fn who_is_removed_during_a_change_does_not_come_back() {
    let world = World::new();
    web(&world, "trap 'true' TERM; while true; do sleep 0.1; done");
    let engine = world.engine.clone();
    world.simulation.host().spawn(Box::pin(async move {
        let body = json!({ "Env": ["GREETING=new"] }).to_string();
        let path = CHANGE.into();
        engine
            .request(Request { method: "POST".into(), path, body: body.into(), ..<_>::default() })
            .await;
    }));
    world.pass(2.0);
    world.remove("web");
    world.pass(30.0);
    let none: Vec<String> = Vec::new();
    assert_eq!(world.names(), none);
    assert_eq!(world.reload().names(), none);
}
