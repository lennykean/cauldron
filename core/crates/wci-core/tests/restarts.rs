//! Restart policies, and what is left after the browser was killed.

mod common;

use common::{World, contains_in_order};
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use wci_core::host::Clock;
use wci_stand_ins::{MemoryStorage, Simulation};

fn policy(name: &str, retries: u32) -> Value {
    json!({ "HostConfig": { "RestartPolicy": { "Name": name, "MaximumRetryCount": retries } } })
}

#[test]
fn on_failure_gives_up_after_the_maximum() {
    let world = World::new();
    let events = world.listen(json!({ "type": ["container"] }));
    world.run("flaky", "echo run; exit 3", policy("on-failure", 2));
    world.pass(10.0);
    assert_eq!(world.state("flaky"), "exited 3");
    assert_eq!(world.inspect("flaky")["RestartCount"], 2);
    assert_eq!(world.logs("flaky", ""), "out: run\n".repeat(3));

    let details = events.take_details();
    let deaths: Vec<_> = details.iter().filter(|event| event["Action"] == "die").collect();
    let restarting = |at: usize| deaths[at]["Actor"]["Attributes"]["restarting"].as_str();
    assert_eq!((restarting(0), restarting(1), restarting(2)), (Some("true"), Some("true"), None));

    world.run("fine", "exit 0", policy("on-failure", 0));
    world.pass(1.0);
    assert_eq!(world.state("fine"), "exited 0", "this is not a failure");
}

#[test]
fn the_pause_between_restarts_doubles() {
    let world = World::new();
    let events = world.listen(json!({ "event": ["start"] }));
    world.run("flaky", "exit 1", policy("always", 0));
    world.pass(270.0);
    let times: Vec<f64> = (events.take_details().iter())
        .map(|event| event["timeNano"].as_f64().unwrap() / 1e9)
        .collect();
    let pauses: Vec<f64> =
        times.windows(2).map(|pair| ((pair[1] - pair[0]) * 10.0).round() / 10.0).collect();
    assert_eq!(pauses, [0.1, 0.2, 0.4, 0.8, 1.6, 3.2, 6.4, 12.8, 25.6, 51.2, 60.0, 60.0]);
}

#[test]
fn a_container_that_ran_for_a_while_starts_again_quickly() {
    let world = World::new();
    world.run("web", "sleep 11; exit 1", policy("always", 0));
    world.pass(50.0);
    // Four runs of 11 seconds with short pauses, and the fifth has begun.
    assert_eq!(world.inspect("web")["RestartCount"], 4);
    assert_eq!(world.state("web"), "running 0");
}

#[test]
fn looks_like_docker_while_it_waits() {
    let world = World::new();
    world.run("flaky", "exit 3", policy("always", 0));
    world.pass(30.0);
    let details = world.inspect("flaky");
    let state = &details["State"];
    assert_eq!(state["Status"], "restarting");
    assert_eq!((&state["Running"], &state["Restarting"]), (&json!(true), &json!(true)));
    assert_eq!((&state["ExitCode"], &state["Pid"]), (&json!(3), &json!(0)));
    let listed = &world.get("/containers/json")[0];
    assert_eq!(listed["State"], "restarting");
    assert!(listed["Status"].as_str().unwrap().starts_with("Restarting (3) "), "{listed}");

    let (status, _) = world.call("POST", "/containers/flaky/start", Value::Null);
    assert_eq!(status, 304, "Docker takes it for running");
    let message = world.fails(409, "POST", "/containers/flaky/exec", json!({ "Cmd": ["true"] }));
    assert!(message.ends_with("is restarting, wait until the container is running"));
    world.fails(409, "POST", "/containers/flaky/attach?stream=1&stdout=1", Value::Null);
    assert!(world.fails(409, "DELETE", "/containers/flaky", Value::Null).contains("restarting"));
}

#[test]
fn stopping_ends_the_restarts() {
    let world = World::new();
    for request in ["stop", "kill"] {
        world.run("flaky", "exit 3", policy("always", 0));
        world.pass(30.0);
        let events = world.listen(json!({ "type": ["container"] }));
        world.post(&format!("/containers/flaky/{request}"));
        assert_eq!(world.state("flaky"), "exited 3", "{request}");
        world.pass(200.0);
        assert_eq!(world.state("flaky"), "exited 3", "{request}");
        let expected: &[&str] = if request == "stop" { &["container stop"] } else { &[] };
        assert_eq!(events.take(), expected);
        world.remove("flaky");
    }

    for policy_name in ["always", "unless-stopped"] {
        world.run("web", "sleep 1000", policy(policy_name, 0));
        world.post("/containers/web/stop?t=1");
        world.pass(200.0);
        assert_eq!(world.state("web"), "exited 137", "{policy_name}");
        world.remove("web");
    }
}

#[test]
fn wait_during_restart_ends_on_stop() {
    wait_during_restart("stop");
}

#[test]
fn wait_during_restart_ends_on_kill() {
    wait_during_restart("kill");
}

fn wait_during_restart(request: &str) {
    let world = World::new();
    world.run("flaky", "sleep 1; exit 3", policy("always", 0));
    world.pass(1.05);
    assert_eq!(world.state("flaky"), "restarting 3");
    let wait = |path| world.send("POST", path, Value::Null, false).body;
    let mut stopped = wait("/containers/flaky/wait");
    let mut delayed = wait("/containers/flaky/wait?condition=not-running");
    let unread = wait("/containers/flaky/wait");
    let mut next = wait("/containers/flaky/wait?condition=next-exit");
    assert!(stopped.next().now_or_never().is_none());
    assert!(delayed.next().now_or_never().is_none());
    assert!(next.next().now_or_never().is_none());
    world.post(&format!("/containers/flaky/{request}"));
    let line = stopped.next().now_or_never().expect("still waiting after restart cancelled");
    assert_eq!(line.unwrap().unwrap(), b"{\"StatusCode\":3}\n");
    assert!(next.next().now_or_never().is_none());
    world.post("/containers/flaky/start");
    assert_eq!(world.state("flaky"), "running 0");
    let line = delayed.next().now_or_never().expect("missed cancellation after start");
    assert_eq!(line.unwrap().unwrap(), b"{\"StatusCode\":3}\n");
    assert!(next.next().now_or_never().is_none());
    world.post("/containers/flaky/kill");
    assert_eq!(world.read(next), b"{\"StatusCode\":137}\n");
    assert_eq!(world.read(unread), b"{\"StatusCode\":3}\n");
}

#[test]
fn removing_ends_the_restarts() {
    let world = World::new();
    world.run("flaky", "exit 3", policy("always", 0));
    world.pass(30.0);
    world.remove("flaky");
    let calls = world.simulation.runtime().calls().len();
    world.pass(200.0);
    assert_eq!(world.simulation.runtime().calls().len(), calls, "nothing starts any more");
}

#[test]
fn a_start_by_the_user_counts_from_zero() {
    let world = World::new();
    world.run("flaky", "exit 3", policy("on-failure", 2));
    world.pass(5.0);
    assert_eq!(world.inspect("flaky")["RestartCount"], 2);
    world.post("/containers/flaky/start");
    world.pass(5.0);
    assert_eq!(world.inspect("flaky")["RestartCount"], 2, "it had two more tries");
    assert_eq!(world.logs("flaky", ""), "");
}

/// Docker's rule: without a stop signal of its own, every signal from a client means "stop".
#[test]
fn a_signal_from_a_client_can_end_the_restarts() {
    let world = World::new();
    let script = "trap 'exit 9' HUP; while true; do sleep 0.1; done";
    world.run("plain", script, policy("always", 0));
    let mut options = policy("always", 0);
    options["StopSignal"] = json!("SIGTERM");
    world.run("with-signal", script, options);
    world.pass(1.0);
    for name in ["plain", "with-signal"] {
        world.post(&format!("/containers/{name}/kill?signal=HUP"));
    }
    world.pass(1.0);
    assert_eq!(world.state("plain"), "exited 9");
    assert_eq!(world.state("with-signal"), "running 0");
    assert_eq!(world.inspect("with-signal")["RestartCount"], 1);

    // Docker starts it again here, because HUP is not its stop signal. That is a mistake: the user
    // has asked to stop it.
    world.post("/containers/with-signal/stop?signal=HUP");
    world.pass(100.0);
    assert_eq!(world.state("with-signal"), "exited 9");
}

#[test]
fn everything_is_still_there_after_a_restart() {
    let world = World::new();
    let (_, network) =
        world.call("POST", "/networks/create", json!({ "Name": "net", "Labels": { "a": "b" } }));
    world.call("POST", "/volumes/create", json!({ "Name": "data", "Labels": { "c": "d" } }));
    world.create(
        "web",
        "echo hello; exit 4",
        json!({
            "Env": ["COLOR=red"], "Labels": { "app": "web" }, "Volumes": { "/anonymous": {} },
            "HostConfig": { "NetworkMode": "net", "Binds": ["data:/data"], "Memory": 50_000_000 },
            "NetworkingConfig": { "EndpointsConfig": { "net": { "Aliases": ["www"] } } },
        }),
    );
    world.post("/containers/web/start");
    world.pass(1.0);
    let look = |world: &World| {
        let mut container = world.inspect("web");
        container["State"]["Pid"] = json!(0);
        [
            container,
            world.get("/networks/net"),
            world.get("/volumes"),
            json!(world.logs("web", "timestamps=1")),
            world.get("/info")["ID"].clone(),
        ]
    };
    let before = look(&world);
    assert_eq!(before[0]["State"]["ExitCode"], 4);

    let world = world.restart();
    assert_eq!(look(&world), before);
    assert_eq!(world.get("/networks/net")["Id"], network["Id"]);
    assert_eq!(world.simulation.warnings(), [""; 0]);

    world.post("/containers/web/start");
    world.pass(1.0);
    assert_eq!(world.logs("web", ""), "out: hello\n".repeat(2));
}

#[test]
fn the_restart_policies_decide_who_starts_again() {
    let world = World::new();
    let names = ["no", "always", "unless-stopped", "on-failure"];
    for name in names {
        world.run(name, "sleep 100000", policy(name, 0));
        let stopped = format!("{name}-stopped");
        world.run(&stopped, "sleep 100000", policy(name, 0));
        world.post(&format!("/containers/{stopped}/stop?t=0"));
        world.create(&format!("{name}-new"), "sleep 100000", policy(name, 0));
    }
    world.run("crashing", "exit 3", policy("always", 0));
    world.run("no-tries-left", "exit 3", policy("on-failure", 1));
    world.pass(30.0);
    assert_eq!(world.state("crashing"), "restarting 3");
    let temporary = json!({ "HostConfig": { "AutoRemove": true }, "Volumes": { "/x": {} } });
    world.run("temporary", "sleep 100000", temporary);

    let world = world.restart();
    world.pass(0.05);
    let state = |name: &str| world.state(name);
    assert_eq!(state("no"), "exited 255", "it was lost, as in Docker");
    assert_eq!(state("always"), "running 0");
    assert_eq!(state("unless-stopped"), "running 0");
    assert_eq!(state("on-failure"), "running 0");

    // The exit code alone does not say whether something is wrong.
    let ended_by = |name: &str| world.inspect(name)["State"]["EndedBy"].clone();
    assert_eq!((ended_by("no"), ended_by("no-stopped")), (json!("engine"), json!("user")));
    assert_eq!((ended_by("always"), ended_by("no-tries-left")), (json!(null), json!(null)));
    let listed = world.get("/containers/json?all=1");
    let in_list = |name: &str| {
        let names = json!([format!("/{name}")]);
        let found = listed.as_array().unwrap().iter().find(|it| it["Names"] == names);
        found.unwrap()["EndedBy"].clone()
    };
    assert_eq!((in_list("no"), in_list("no-tries-left")), (json!("engine"), json!(null)));

    assert_eq!(state("no-stopped"), "exited 137");
    assert_eq!(state("always-stopped"), "running 0", "as in Docker");
    assert_eq!(state("unless-stopped-stopped"), "exited 137");
    assert_eq!(state("on-failure-stopped"), "exited 137");
    for name in names {
        assert_eq!(state(&format!("{name}-new")), "created 0", "it has never run");
    }
    assert_eq!(state("no-tries-left"), "exited 3");
    world.pass(1.0);
    assert!(state("crashing").starts_with("restarting"), "it gets a new chance");
    assert!(!world.names().contains(&"temporary".to_string()));
    assert_eq!(world.get("/volumes")["Volumes"], json!([]), "its volume is gone, too");
}

/// Stops after every single change to the storage, and in the middle of it, and starts again.
#[test]
fn survives_being_killed_at_any_moment() {
    let world = World::new();
    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    let options = json!({
        "Volumes": { "/anonymous": {} },
        "HostConfig": { "Binds": ["data:/data"], "NetworkMode": "net" },
    });
    world.run("first", "echo one; echo two; exit 1", options);
    world.pass(1.0);
    world.run("second", "sleep 100000", policy("always", 0));
    world.remove("first");
    world.pass(1.0);
    world.call("DELETE", "/volumes/data", Value::Null);
    let changes = world.simulation.storage.changes();
    drop(world);

    let mut seen = std::collections::BTreeSet::new();
    for count in 0..=changes.len() {
        for part in [None, Some(0.3), Some(0.99)] {
            let mut done = changes[..count].to_vec();
            if let Some(part) = part {
                // The last change was a write, and only a part of it has happened.
                match changes.get(count) {
                    Some(wci_stand_ins::Change::Write { name, position, data }) => {
                        let (name, position) = (name.clone(), *position);
                        let data = data[..(data.len() as f64 * part) as usize].to_vec();
                        done.push(wci_stand_ins::Change::Write { name, position, data });
                    }
                    _ => continue,
                }
            }
            let simulation = Simulation::with_storage(MemoryStorage::after(&done));
            let world = World::in_simulation(simulation);
            let warnings = world.simulation.warnings();
            assert!(warnings.is_empty(), "after {count} changes: {warnings:?}");
            world.pass(0.05);
            for name in world.names() {
                world.inspect(&name);
                world.logs(&name, "");
                seen.insert(format!("{name} {}", world.state(&name)));
            }
            // It still works.
            world.run("third", "exit 7", json!({}));
            world.pass(1.0);
            assert_eq!(world.state("third"), "exited 7");
        }
    }
    let seen: Vec<_> = seen.into_iter().collect();
    assert_eq!(
        seen,
        [
            "first created 0",
            "first exited 1",
            "first exited 255",
            "second created 0",
            "second running 0"
        ]
    );
}

#[test]
fn a_full_storage_does_not_stop_containers() {
    let world = World::new();
    world.create("chatty", "while true; do echo hello; sleep 1; done", json!({}));
    world.post("/containers/chatty/start");
    world.pass(2.5);
    world.simulation.storage.set_full(true);
    world.pass(3.0);
    assert_eq!(world.state("chatty"), "running 0");
    assert_eq!(world.logs("chatty", "").matches("hello").count(), 6, "the output is in memory");
    assert!(world.simulation.warnings()[0].contains("log of chatty"));

    let message = world.fails(500, "POST", "/volumes/create", json!({ "Name": "new" }));
    assert!(message.contains("no space left"), "{message}");
    assert_eq!(world.get("/volumes")["Volumes"], json!([]));
    world.simulation.storage.set_full(false);
    world.call("POST", "/volumes/create", json!({ "Name": "new" }));
    let world = world.restart();
    assert_eq!(world.get("/volumes")["Volumes"][0]["Name"], "new");
}

#[test]
fn whoever_asks_hears_what_goes_on_with_a_container() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let own = world.listen(json!({ "type": ["container", "cauldron"] }));
    let all = world.listen(json!({}));
    let engine = world.engine.clone();
    let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let (list, log) = (engine.clone(), seen.clone());
    let mut news = world
        .send("GET", "/events?filters=%7B%22type%22:%5B%22cauldron%22%5D%7D", Value::Null, false)
        .body;
    let look = async move {
        use futures::StreamExt;
        while let Some(Ok(_)) = news.next().await {
            let path = "/containers/json?all=1".into();
            let request = wci_core::Request { method: "GET".into(), path, ..Default::default() };
            let line = list.request(request).await.body.next().await.unwrap().unwrap();
            let line: Value = serde_json::from_slice(&line).unwrap();
            log.borrow_mut().push(format!("{} {}", line[0]["State"], line[0]["Doing"]));
        }
    };
    wci_core::host::Host::spawn(&world.simulation.host(), Box::pin(look));
    world.post("/containers/web/stop?t=5");
    assert_eq!(world.inspect("web")["State"]["Doing"], Value::Null);
    world.post("/containers/web/start");
    assert_eq!(world.inspect("web")["State"]["Doing"], Value::Null);
    world.post("/containers/web/restart?t=2");
    assert_eq!(world.inspect("web")["State"]["Doing"], Value::Null);
    // Here, a start takes no time, so it is over before the list is there.
    assert_eq!(
        *seen.borrow(),
        [
            r#""running" "stopping""#,
            r#""exited" null"#,
            r#""running" null"#,
            r#""running" null"#,
            r#""running" "restarting""#,
            r#""running" null"#,
        ]
    );
    // Two for each, however many steps it has.
    let doings = || own.take().into_iter().filter(|event| event == "cauldron doing").count();
    assert_eq!(doings(), 6);
    // A start that fails has an end too. Nothing else would say so.
    world.create("wrong", "true", json!({ "Entrypoint": ["no-such-program"] }));
    world.fails(400, "POST", "/containers/wrong/start", Value::Null);
    assert_eq!(world.inspect("wrong")["State"]["Doing"], Value::Null);
    assert_eq!(doings(), 2);
    // `docker events` does not know it.
    assert!(all.take().iter().all(|event| event.starts_with("container ")));
    let _ = engine;
}

#[test]
fn events_come_after_the_change() {
    let world = World::new();
    let events = world.listen(json!({}));
    // Looks at the container each time an event arrives.
    let engine = world.engine.clone();
    let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let mut body = world.send("GET", "/events", Value::Null, false).body;
    let task = {
        let seen = seen.clone();
        async move {
            use futures::StreamExt;
            while let Some(Ok(line)) = body.next().await {
                let event: Value = serde_json::from_slice(&line).unwrap();
                let path = "/containers/json?all=1".into();
                let request =
                    wci_core::Request { method: "GET".into(), path, ..Default::default() };
                let mut answer = engine.request(request).await;
                let list = answer.body.next().await.unwrap().unwrap();
                let list: Value = serde_json::from_slice(&list).unwrap();
                let action = event["Action"].as_str().unwrap().to_owned();
                let first = &list[0];
                let ports = first["Ports"].as_array().map_or(0, Vec::len);
                seen.borrow_mut().push(format!("{action}: {} {ports}", first["State"]));
            }
        }
    };
    wci_core::host::Host::spawn(&world.simulation.host(), Box::pin(task));
    let options =
        json!({ "HostConfig": { "PortBindings": { "80/tcp": [{ "HostPort": "8080" }] } } });
    world.run("web", "sleep 1", options);
    world.pass(2.0);
    world.remove("web");
    world.pass(0.1);
    assert_eq!(
        *seen.borrow(),
        ["create: \"created\" 0", "start: \"running\" 1", "die: \"exited\" 0", "destroy: null 0",]
    );
    let all = events.take();
    assert!(contains_in_order(&all, &["container create", "container start", "container die"]));
    assert!(world.simulation.clock.now().0 > 0);
}
