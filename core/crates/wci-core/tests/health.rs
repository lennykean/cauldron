//! Health checks.

mod common;

use common::World;
use serde_json::{Value, json};

const SECOND: u64 = 1_000_000_000;

fn check(test: Value, more: Value) -> Value {
    let mut check =
        json!({ "Test": test, "Interval": 10 * SECOND, "Timeout": 2 * SECOND, "Retries": 2 });
    for (key, value) in more.as_object().into_iter().flatten() {
        check[key] = value.clone();
    }
    json!({ "Healthcheck": check })
}

fn health(world: &World) -> String {
    let health = &world.inspect("web")["State"]["Health"];
    let results = health["Log"].as_array().unwrap().len();
    format!("{} {} {results}", health["Status"].as_str().unwrap(), health["FailingStreak"])
}

#[test]
fn follows_the_container() {
    let world = World::new();
    let events = world.listen(json!({ "type": ["container"] }));
    let id = world.run("web", "sleep 1000", check(json!(["CMD", "test", "-f", "/ok"]), json!({})));
    let status = |world: &World| world.get("/containers/json")[0]["Status"].clone();
    assert_eq!(health(&world), "starting 0 0");
    assert_eq!(status(&world), "Up Less than a second (health: starting)");
    world.pass(10.5);
    assert_eq!(health(&world), "starting 1 1");
    world.pass(10.0);
    assert_eq!(health(&world), "unhealthy 2 2");
    assert_eq!(status(&world), "Up 20 seconds (unhealthy)");

    world.simulation.runtime().touch(&id, "/ok");
    world.pass(10.0);
    assert_eq!(health(&world), "healthy 0 3");
    assert_eq!(status(&world), "Up 30 seconds (healthy)");
    let list = |status: &str| {
        let filter = format!("/containers/json?filters=%7B%22health%22%3A%5B%22{status}%22%5D%7D");
        world.get(&filter).as_array().unwrap().len()
    };
    assert_eq!((list("healthy"), list("unhealthy"), list("none")), (1, 0, 0));

    let events: Vec<_> =
        events.take().into_iter().filter(|event| event.contains("health_status")).collect();
    assert_eq!(events, ["container health_status: unhealthy", "container health_status: healthy"]);
}

#[test]
fn a_check_that_takes_too_long_has_failed() {
    let world = World::new();
    world.run(
        "web",
        "sleep 1000",
        check(json!(["CMD-SHELL", "echo waiting; sleep 60"]), json!({})),
    );
    world.pass(12.5);
    let result = world.inspect("web")["State"]["Health"]["Log"][0].clone();
    assert_eq!(result["ExitCode"], -1);
    assert_eq!(result["Output"], "Health check exceeded timeout (2s): waiting\n");
    // The next one starts 10 seconds after this one has ended.
    world.pass(9.0);
    assert_eq!(health(&world), "starting 1 1");
    world.pass(3.0);
    assert_eq!(health(&world), "unhealthy 2 2");
    assert_eq!(world.inspect("web")["ExecIDs"], Value::Null, "nothing was left behind");
}

#[test]
fn failures_do_not_count_while_the_container_starts() {
    let world = World::new();
    let options = json!({ "StartPeriod": 30 * SECOND, "StartInterval": 5 * SECOND });
    let id = world.run("web", "sleep 1000", check(json!(["CMD", "test", "-f", "/ok"]), options));
    world.pass(16.0);
    assert_eq!(health(&world), "starting 0 3", "it checks every 5 seconds");
    world.simulation.runtime().touch(&id, "/ok");
    world.pass(5.0);
    assert_eq!(health(&world), "healthy 0 4");
    world.pass(8.0);
    assert_eq!(health(&world), "healthy 0 4", "now it checks every 10 seconds");
    world.pass(2.0);
    assert_eq!(health(&world), "healthy 0 5");
}

#[test]
fn keeps_the_last_five_results_and_not_too_much_output() {
    let world = World::new();
    let command = format!("yes {} | head -c 100000", "x".repeat(99));
    world.run("web", "sleep 100000", check(json!(["CMD-SHELL", command]), json!({})));
    world.pass(100.0);
    assert_eq!(health(&world), "healthy 0 5");
    let output = world.inspect("web")["State"]["Health"]["Log"][4]["Output"].clone();
    assert_eq!(output.as_str().unwrap().len(), 4096);
}

/// An image can ask for a check every millisecond, with a very long command.
#[test]
fn a_check_leaves_nothing_behind() {
    let world = World::new();
    let events = world.listen(json!({ "event": ["exec_die"] }));
    world.run("web", "sleep 1000", check(json!(["CMD", "true"]), json!({})));
    world.pass(15.0);
    let event = &events.take_details()[0];
    let id = event["Actor"]["Attributes"]["execID"].as_str().unwrap();
    world.fails(404, "GET", &format!("/exec/{id}/json"), Value::Null);
}

#[test]
fn a_program_that_is_missing_makes_it_unhealthy() {
    let world = World::new();
    world.run("web", "sleep 1000", check(json!(["CMD", "nosuch"]), json!({ "Retries": 1 })));
    world.pass(11.0);
    assert_eq!(health(&world), "unhealthy 1 1");
    let output = world.inspect("web")["State"]["Health"]["Log"][0]["Output"].clone();
    assert!(output.as_str().unwrap().contains("executable file not found"), "{output}");
}

#[test]
fn stops_and_starts_with_the_container() {
    let world = World::new();
    world.run("web", "sleep 1000", check(json!(["CMD", "false"]), json!({ "Retries": 1 })));
    world.pass(11.0);
    assert_eq!(health(&world), "unhealthy 1 1");
    world.post("/containers/web/stop?t=0");
    world.pass(100.0);
    assert_eq!(health(&world), "unhealthy 1 1", "nobody checks a container that does not run");
    world.post("/containers/web/start");
    assert_eq!(health(&world), "starting 0 1");
    world.pass(11.0);
    assert_eq!(health(&world), "unhealthy 1 2");
}

#[test]
fn a_check_ends_when_its_container_ends() {
    let world = World::new();
    world.run("web", "sleep 11; exit 5", check(json!(["CMD-SHELL", "sleep 60"]), json!({})));
    world.pass(20.0);
    assert_eq!(world.state("web"), "exited 5");
    assert_eq!(health(&world), "starting 0 0", "this was not the program's fault");
}

#[test]
fn comes_from_the_image_unless_the_user_says_something_else() {
    let world = World::new();
    let image = json!({ "Image": "cauldron/everything:1", "Entrypoint": ["sh", "-c"], "Cmd": ["sleep 1000"] });
    let id = world.run("web", "", image.clone());
    world.pass(31.0);
    assert_eq!(health(&world), "starting 1 1", "every 30 seconds, as in Docker");
    world.simulation.runtime().touch(&id, "/healthy");
    world.pass(30.0);
    assert_eq!(health(&world), "healthy 0 2");
    world.remove("web");

    let mut without = image;
    without["Healthcheck"] = json!({ "Test": ["NONE"] });
    world.run("web", "", without);
    assert_eq!(world.inspect("web")["State"]["Health"], Value::Null);
    assert_eq!(world.get("/containers/json")[0]["Status"], "Up Less than a second");
}
