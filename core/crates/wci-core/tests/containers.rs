//! The life of a container.

mod common;

use common::{IMAGE, World};
use serde_json::{Value, json};
use wci_core::host::RuntimeError;

#[test]
fn starts_stops_and_disappears() {
    let world = World::new();
    let id = world.create("web", "trap 'exit 5' TERM; while true; do sleep 0.1; done", json!({}));
    assert_eq!(world.state("web"), "created 0");
    assert_eq!(world.get("/containers/json"), json!([]), "it does not run yet");

    world.post("/containers/web/start");
    assert_eq!(world.state("web"), "running 0");
    let (status, _) = world.call("POST", "/containers/web/start", Value::Null);
    assert_eq!(status, 304, "it already runs");
    assert_eq!(world.get("/containers/json")[0]["Id"], json!(id));

    world.pass(3.0);
    world.post("/containers/web/stop");
    assert_eq!(world.state("web"), "exited 5");
    let (status, _) = world.call("POST", "/containers/web/stop", Value::Null);
    assert_eq!(status, 304);

    let (status, _) = world.call("DELETE", "/containers/web", Value::Null);
    assert_eq!(status, 204);
    let message = world.fails(404, "GET", "/containers/web/json", Value::Null);
    assert_eq!(message, "No such container: web");
    assert!(world.simulation.runtime().calls().contains(&format!("remove {id}")));
    assert!(!world.simulation.storage.names().iter().any(|name| name.starts_with("log-")));
}

#[test]
fn an_image_that_is_mounted_is_in_use() {
    let world = World::new();
    let (_, made) = world.call("POST", "/commit?container=nothing", Value::Null);
    assert_eq!(made["message"], "No such container: nothing");
    world.create("first", "true", json!({}));
    let (status, made) = world.call("POST", "/commit?container=first&repo=tools", json!({}));
    assert_eq!(status, 201, "{made}");
    let mounts = json!([{ "Type": "image", "Source": "tools", "Target": "/opt/tools" }]);
    world.create("web", "true", json!({ "HostConfig": { "Mounts": mounts } }));
    let mount = &world.get("/containers/web/json")["Mounts"][0];
    assert_eq!(
        (&mount["Type"], &mount["Source"], &mount["RW"]),
        (&json!("image"), &made["Id"], &json!(false))
    );
    let message = world.fails(409, "DELETE", "/images/tools", Value::Null);
    assert!(message.contains("container"), "{message}");

    let mounts = json!([{ "Type": "image", "Source": "nothing", "Target": "/opt/tools" }]);
    let body = json!({ "Image": IMAGE, "HostConfig": { "Mounts": mounts } });
    let message = world.fails(404, "POST", "/containers/create", body);
    assert_eq!(message, "No such image: nothing:latest");
}

#[test]
fn can_be_found_by_name_and_by_the_start_of_the_id() {
    let world = World::new();
    let id = world.create("web", "true", json!({}));
    for name in ["web", "/web", &id, &id[..12], &id[..5]] {
        assert_eq!(world.inspect(&name.replace('/', "%2F"))["Id"], json!(id), "{name}");
    }
    let others: Vec<String> =
        (0..40).map(|n| world.create(&format!("other{n}"), "true", json!({}))).collect();
    let digit = others
        .iter()
        .map(|id| &id[..1])
        .find(|start| others.iter().filter(|other| other.starts_with(*start)).count() > 1);
    let path = format!("/containers/{}/json", digit.unwrap());
    assert!(world.fails(400, "GET", &path, Value::Null).starts_with("multiple IDs found"));
}

#[test]
fn names_are_unique_and_valid() {
    let world = World::new();
    let id = world.create("web", "true", json!({}));
    let body = || json!({ "Image": IMAGE });
    let message = world.fails(409, "POST", "/containers/create?name=web", body());
    assert_eq!(
        message,
        format!(
            "Conflict. The container name \"/web\" is already in use by container \"{id}\". You have to remove (or rename) that container to be able to reuse that name."
        )
    );
    for bad in ["a%20b", "a", "-a", "a%2Fb"] {
        let path = format!("/containers/create?name={bad}");
        assert!(world.fails(400, "POST", &path, body()).starts_with("Invalid container name"));
    }

    // Without a name, wci chooses one.
    let (status, answer) = world.call("POST", "/containers/create", body());
    assert_eq!(status, 201);
    let name = world.inspect(answer["Id"].as_str().unwrap())["Name"].as_str().unwrap().to_owned();
    assert!(name.starts_with('/') && name.contains('_'), "{name}");

    world.remove("web");
    world.create("web", "true", json!({}));
}

#[test]
fn a_program_that_ignores_the_signal_is_killed_after_the_timeout() {
    let world = World::new();
    // Process 1 ignores signals that it has no handler for.
    world.run("stubborn", "sleep 1000", json!({}));
    let seconds = |path: &str| {
        let before = world.engine_time();
        world.post(path);
        (world.engine_time() - before).round()
    };
    assert_eq!(seconds("/containers/stubborn/stop"), 10.0, "Docker's default");
    assert_eq!(world.state("stubborn"), "exited 137");

    world.post("/containers/stubborn/start");
    assert_eq!(seconds("/containers/stubborn/stop?t=3"), 3.0);
    world.post("/containers/stubborn/start");
    assert_eq!(seconds("/containers/stubborn/stop?t=0"), 0.0);
    world.post("/containers/stubborn/start");
    assert_eq!(seconds("/containers/stubborn/restart?t=2"), 2.0);
    assert_eq!(world.state("stubborn"), "running 0");

    world.run("own-timeout", "sleep 1000", json!({ "StopTimeout": 4 }));
    assert_eq!(seconds("/containers/own-timeout/stop"), 4.0);
}

#[test]
fn a_negative_timeout_means_forever() {
    let world = World::new();
    world.run("patient", "trap 'exit 0' TERM; sleep 100000; true", json!({}));
    let before = world.engine_time();
    world.post("/containers/patient/stop?t=-1");
    assert_eq!(world.state("patient"), "exited 0");
    assert_eq!((world.engine_time() - before).round(), 100_000.0);
}

#[test]
fn uses_the_stop_signal() {
    let world = World::new();
    let script = "trap 'exit 1' TERM; trap 'exit 2' QUIT; while true; do sleep 0.1; done";
    world.run("quit", script, json!({ "StopSignal": "SIGQUIT" }));
    world.post("/containers/quit/stop");
    assert_eq!(world.state("quit"), "exited 2");
    world.post("/containers/quit/start");
    world.pass(1.0);
    world.post("/containers/quit/stop?signal=TERM");
    assert_eq!(world.state("quit"), "exited 1", "the request can choose another one");
}

#[test]
fn kill_sends_any_signal() {
    let world = World::new();
    world.run("web", "trap 'echo reload' HUP; while true; do sleep 0.1; done", json!({}));
    world.pass(1.0);
    world.post("/containers/web/kill?signal=SIGHUP");
    world.pass(1.0);
    assert_eq!(world.logs("web", ""), "out: reload\n");
    assert_eq!(world.state("web"), "running 0");
    let message = world.fails(400, "POST", "/containers/web/kill?signal=FOO", Value::Null);
    assert_eq!(message, "cannot kill container: web: invalid signal: FOO");

    world.post("/containers/web/kill");
    assert_eq!(world.state("web"), "exited 137", "it is gone when the answer comes");
    let message = world.fails(409, "POST", "/containers/web/kill", Value::Null);
    assert!(message.starts_with("cannot kill container: web: container "), "{message}");
}

#[test]
fn a_running_container_is_only_removed_by_force() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let message = world.fails(409, "DELETE", "/containers/web", Value::Null);
    assert_eq!(
        message,
        "cannot remove container \"web\": container is running: stop the container before removing or force remove"
    );
    let events = world.listen(json!({ "type": ["container"] }));
    let (status, _) = world.call("DELETE", "/containers/web?force=1", Value::Null);
    assert_eq!(status, 204);
    world.pass(0.1);
    assert_eq!(events.take(), ["container kill", "container die", "container destroy"]);
}

#[test]
fn wait_answers_at_the_right_moment() {
    let world = World::new();
    world.create("web", "sleep 5; exit 3", json!({}));
    let wait = |condition: &str| {
        let path = format!("/containers/web/wait?condition={condition}");
        world.send("POST", &path, Value::Null, false)
    };
    let answer = |response: wci_core::Response| {
        let text = String::from_utf8(world.read(response.body)).unwrap();
        serde_json::from_str::<Value>(&text).unwrap()
    };
    assert_eq!(answer(wait("not-running")), json!({ "StatusCode": 0 }), "it does not run");

    let (next_exit, removed) = (wait("next-exit"), wait("removed"));
    world.post("/containers/web/start");
    let not_running = wait("not-running");
    let before = world.engine_time();
    assert_eq!(answer(next_exit), json!({ "StatusCode": 3 }));
    assert_eq!(answer(not_running), json!({ "StatusCode": 3 }));
    assert_eq!((world.engine_time() - before).round(), 5.0);

    world.pass(5.0);
    world.remove("web");
    let gone = world.engine_time();
    assert_eq!(answer(removed), json!({ "StatusCode": 3 }));
    assert!(world.engine_time() - gone < 0.1);

    world.create("web", "true", json!({}));
    let message = world.fails(400, "POST", "/containers/web/wait?condition=foo", Value::Null);
    assert_eq!(message, "invalid condition: \"foo\"");
}

#[test]
fn a_program_that_cannot_start_leaves_the_reason() {
    let world = World::new();
    for (name, program, code) in [("missing", "nosuch", 127), ("denied", "/etc/passwd", 126)] {
        world.create(name, "", json!({ "Cmd": [program] }));
        let path = format!("/containers/{name}/start");
        let message = world.fails(400, "POST", &path, Value::Null);
        assert!(message.starts_with(&format!("exec: \"{program}\": ")), "{message}");
        let state = &world.inspect(name)["State"];
        assert_eq!(state["Status"], "created", "as in Docker");
        assert_eq!(state["ExitCode"], code);
        assert_eq!(state["Error"], json!(message));
        let (_, answer) = world.call("POST", &format!("/containers/{name}/wait"), Value::Null);
        assert_eq!(answer, json!({ "StatusCode": code, "Error": { "Message": message } }));
    }

    let options = json!({ "Cmd": ["nosuch"], "HostConfig": { "AutoRemove": true } });
    world.create("once", "", options);
    let removed = world.send("POST", "/containers/once/wait?condition=removed", Value::Null, false);
    let message = world.fails(400, "POST", "/containers/once/start", Value::Null);
    assert!(message.starts_with("exec: \"nosuch\": "), "{message}");
    assert_eq!(world.read(removed.body), b"{\"StatusCode\":127}\n", "the client knows the reason");

    world.create("trouble", "true", json!({}));
    world.simulation.runtime().fail_next(RuntimeError::Failed("no worker is free".into()));
    let message = world.fails(500, "POST", "/containers/trouble/start", Value::Null);
    assert_eq!(message, "no worker is free");
    assert_eq!(world.state("trouble"), "created 128");
    world.post("/containers/trouble/start");
    world.pass(1.0);
    let state = &world.inspect("trouble")["State"];
    assert_eq!((&state["Status"], &state["Error"]), (&json!("exited"), &json!("")));
}

#[test]
fn a_failed_creation_leaves_nothing_behind() {
    let world = World::new();
    world.simulation.runtime().fail_next(RuntimeError::Failed("the layers are gone".into()));
    let events = world.listen(json!({}));
    let body = json!({
        "Image": IMAGE, "Volumes": { "/anonymous": {} }, "HostConfig": { "Binds": ["new:/named"] },
    });
    let message = world.fails(500, "POST", "/containers/create?name=web", body);
    assert_eq!(message, "the layers are gone");
    assert_eq!(world.names(), [""; 0]);
    assert_eq!(world.get("/volumes")["Volumes"], json!([]));
    world.pass(0.1);
    assert!(!events.take().contains(&"container create".to_string()));
    world.create("web", "true", json!({}));
}

#[test]
fn automatic_removal_takes_the_anonymous_volumes_too() {
    let world = World::new();
    let events = world.listen(json!({}));
    let options = json!({
        "Volumes": { "/anonymous": {} },
        "HostConfig": { "AutoRemove": true, "Binds": ["named:/named"] },
    });
    world.run("once", "sleep 1; exit 2", options);
    let removed = world.send("POST", "/containers/once/wait?condition=removed", Value::Null, false);
    let answer = String::from_utf8(world.read(removed.body)).unwrap();
    assert_eq!(answer, "{\"StatusCode\":2}\n");
    assert_eq!(world.names(), [""; 0]);
    let volumes = world.get("/volumes");
    assert_eq!(volumes["Volumes"].as_array().unwrap().len(), 1);
    assert_eq!(volumes["Volumes"][0]["Name"], "named");
    world.pass(0.1);
    assert_eq!(
        events.take(),
        [
            "volume create",
            "volume create",
            "container create",
            "volume mount",
            "volume mount",
            "container start",
            "volume unmount",
            "volume unmount",
            "container die",
            "volume destroy",
            "container destroy",
        ]
    );
}

#[test]
fn whoever_waits_for_the_removal_hears_that_it_failed() {
    let world = World::new();
    world.run("once", "sleep 1; exit 2", json!({ "HostConfig": { "AutoRemove": true } }));
    let wait =
        || world.send("POST", "/containers/once/wait?condition=removed", Value::Null, false).body;
    let removed = wait();
    world.simulation.runtime().fail_next(RuntimeError::Failed("the files are busy".into()));
    let answer: Value = serde_json::from_slice(&world.read(removed)).unwrap();
    let message = "cannot remove container \"once\": the files are busy";
    assert_eq!(answer, json!({ "StatusCode": 2, "Error": { "Message": message } }));
    assert_eq!(world.state("once"), "exited 2");
    // Whoever tries it again does not hear of that.
    let removed = wait();
    world.remove("once");
    assert_eq!(world.read(removed), b"{\"StatusCode\":2}\n");
}

#[test]
fn restarting_does_not_trigger_the_automatic_removal() {
    let world = World::new();
    let options = json!({ "HostConfig": { "AutoRemove": true } });
    let script = "trap 'exit 0' TERM; while true; do sleep 0.1; done";
    let id = world.run("web", script, options);
    world.post("/containers/web/restart");
    world.pass(5.0);
    assert_eq!(world.inspect("web")["Id"], json!(id));
    assert_eq!(world.state("web"), "running 0");
    world.post("/containers/web/stop");
    world.pass(0.1);
    assert_eq!(world.names(), [""; 0]);
}

#[test]
fn removing_and_starting_at_the_same_time_is_safe() {
    let world = World::new();
    world.create("web", "sleep 1000", json!({}));
    let request = |method: &str, path: &str| {
        let engine = world.engine.clone();
        let (method, path) = (method.to_owned(), path.to_owned());
        async move {
            let request = wci_core::Request { method, path, ..Default::default() };
            engine.request(request).await.status
        }
    };
    // Whoever comes first wins, and the other one hears about it.
    let both = futures::future::join3(
        request("POST", "/containers/web/start"),
        request("DELETE", "/containers/web?force=1"),
        request("DELETE", "/containers/web?force=1"),
    );
    assert_eq!(world.simulation.run(both), (204, 204, 409));
    assert_eq!(world.names(), [""; 0]);
}

#[test]
fn says_when_the_memory_was_not_enough() {
    let world = World::new();
    let limit = json!({ "HostConfig": { "Memory": 10_000_000 } });
    let events = world.listen(json!({ "type": ["container"] }));
    world.run("hungry", "tail /dev/zero", limit);
    world.pass(1.0);
    assert_eq!(world.state("hungry"), "exited 137");
    assert_eq!(world.inspect("hungry")["State"]["OOMKilled"], true);
    assert!(events.take().contains(&"container oom".to_string()));
}

impl World {
    /// Seconds since 1970, with a fraction.
    fn engine_time(&self) -> f64 {
        use wci_core::host::Clock;
        self.simulation.clock.now().0 as f64 / 1e9
    }
}

#[test]
fn a_restart_policy_does_not_break_the_engine_forever() {
    let mut world = World::new();
    world.run(
        "web",
        "sleep 1000",
        json!({ "HostConfig": { "RestartPolicy": { "Name": "always" } } }),
    );
    for runs in [true, true, false, true] {
        world = world.restart();
        world.pass(2.5);
        assert_eq!(world.inspect("web")["State"]["Running"], runs);
    }
}
