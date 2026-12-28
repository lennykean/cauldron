//! Containers that somebody just wants to run. The stand-ins take the place of the machine and of the
//! registry.

#[path = "../../wci-core/tests/common/mod.rs"]
mod common;

use common::{IMAGE, World};
use serde_json::{Value, json};
use std::rc::Rc;
use wci_core::host::ImageStore;
use wci_runs::Runs;
use wci_stand_ins::Simulation;

/// It has to be pulled first. The other one is there from the beginning.
const FAR: &str = "busybox:1.36.1-uclibc";

/// Ends at once without its variable, like many databases.
const PICKY: &str = "if test -z \"$APP_PASSWORD\"; then echo \"You must specify APP_PASSWORD, or APP_TRUST=yes\"; exit 1; fi; echo hello; sleep 1000";

fn world() -> World {
    with_runs(World::new())
}

fn with_runs(world: World) -> World {
    world.engine.extend("runs", Rc::new(Runs::default()));
    world
}

fn picky() -> Value {
    json!({ "Image": IMAGE, "Cmd": ["sh", "-c", PICKY] })
}

impl World {
    fn runs(&self) -> Value {
        self.get("/cauldron/v1/runs")
    }

    fn answer_for(&self, name: &str, variables: Value) -> Value {
        let details = self.inspect(name);
        json!({
            "name": name, "container": details["Id"],
            "finishedAt": details["State"]["FinishedAt"], "variables": variables
        })
    }

    fn ask(&self, what: &str, body: Value) {
        let (status, answer) = self.call("POST", &format!("/cauldron/v1/runs/{what}"), body);
        assert_eq!(status, 204, "{what}: {answer}");
    }

    /// For example `db working: downloading alpine:3.20.5`.
    fn rows(&self) -> Vec<String> {
        let text = |value: &Value| value.as_str().unwrap().to_string();
        let runs = self.runs()["runs"].take();
        let row = |run: &Value| {
            let row = &run["row"];
            format!("{} {}: {}", text(&row["name"]), text(&row["state"]), text(&row["text"]))
        };
        runs.as_array().unwrap().iter().map(row).collect()
    }
}

#[test]
fn says_what_an_image_needs_before_it_is_there() {
    let world = world();
    let look = || world.get("/cauldron/v1/look?image=cauldron/everything:1");
    let (status, _) = world.call("DELETE", "/images/cauldron/everything:1", Value::Null);
    assert_eq!(status, 200);
    let count = world.get("/images/json").as_array().unwrap().len();
    let first = look();
    assert_eq!(first["name"], "cauldron/everything:1");
    assert_eq!((&first["isHere"], &first["download"]), (&json!(false), &json!(1000)));
    assert_eq!(first["config"]["ExposedPorts"], json!({ "80/tcp": {} }));
    assert_eq!(world.get("/images/json").as_array().unwrap().len(), count, "nothing is kept");
    let (status, _) =
        world.call("POST", "/images/create?fromImage=cauldron/everything&tag=1", Value::Null);
    assert_eq!(status, 200);
    let second = look();
    assert_eq!((&second["isHere"], &second["download"]), (&json!(true), &json!(0)));
    assert_eq!(second["config"]["ExposedPorts"], first["config"]["ExposedPorts"]);
    let wrong = "/cauldron/v1/look?image=postgress";
    assert!(world.fails(404, "GET", wrong, Value::Null).contains("postgress"));
}

#[test]
fn pulls_and_starts_and_then_it_is_only_a_container() {
    let world = world();
    let settings = json!({ "Image": FAR, "Cmd": ["sleep", "1000"] });
    world.ask("start", json!({ "name": "web", "settings": settings }));
    world.pass(0.06);
    assert_eq!(world.rows(), [format!("web working: downloading {FAR}")]);
    let row = world.runs()["runs"][0]["row"].take();
    assert_eq!(row["total"], 755_327);
    assert!(row["current"].as_u64().unwrap() < 755_327);
    assert_eq!(
        world.fails(
            409,
            "POST",
            "/cauldron/v1/runs/start",
            json!({ "name": "web", "settings": settings })
        ),
        "Another container has the name web already"
    );
    world.pass(1.0);
    assert_eq!(world.rows(), [""; 0]);
    assert_eq!(world.state("web"), "running 0");
}

fn with_arm64_image() -> World {
    let simulation = Simulation::new();
    // Without an explicit platform the stand-in registry would get only arm64 and refuse the pull.
    simulation.runtime().set_platforms(&["linux/arm64"]);
    let images = simulation.images();
    let config = json!({ "os": "linux", "architecture": "arm64", "variant": "v8" });
    let image = simulation.run(images.add_image(&config.to_string())).unwrap();
    simulation.run(images.tag(&image.id, &format!("docker.io/library/{FAR}"))).unwrap();
    with_runs(World::in_simulation(simulation))
}

#[test]
fn pulls_the_requested_platform_once_before_creation() {
    let world = with_arm64_image();
    let image = || world.get(&format!("/images/{FAR}/json"));
    assert_eq!(image()["Architecture"], "arm64");
    let events = world.listen(json!({ "event": ["pull", "create", "start"] }));
    // Detached commands with and without --pull=missing send the same order.
    let settings = json!({ "Image": FAR, "Cmd": ["sleep", "1000"] });
    let order = json!({ "name": "web", "platform": "linux/amd64", "settings": settings });
    world.ask("start", order);
    world.pass(1.0);
    assert_eq!(world.rows(), [""; 0]);
    assert_eq!(events.take(), ["image pull", "container create", "container start"]);
    assert_eq!(image()["Architecture"], "amd64");
    assert_eq!(world.inspect("web")["Image"], image()["Id"]);
    assert_eq!(world.state("web"), "running 0");
}

#[test]
fn reuses_a_matching_image_or_one_without_a_platform_request() {
    let world = with_arm64_image();
    let events = world.listen(json!({ "event": ["pull", "create", "start"] }));
    let settings = json!({ "Image": FAR, "Cmd": ["sleep", "1000"] });
    for (name, platform) in [("web", "linux/arm64"), ("alias", "aarch64"), ("other", "")] {
        world.ask("start", json!({ "name": name, "platform": platform, "settings": settings }));
        world.pass(1.0);
        assert_eq!(world.rows(), [""; 0]);
        assert_eq!(events.take(), ["container create", "container start"]);
        assert_eq!(world.state(name), "running 0");
    }
}

#[test]
fn reports_a_failed_pull_or_a_failed_create_without_retrying() {
    let world = with_arm64_image();
    let events = world.listen(json!({ "event": ["pull", "create", "start"] }));
    let settings = json!({
        "Image": FAR, "Cmd": ["sleep", "1000"], "HostConfig": { "NetworkMode": "absent" },
    });
    let run = |platform: &str| {
        world.ask("start", json!({ "name": "web", "platform": platform, "settings": settings }));
        world.pass(1.0);
        assert_eq!(world.names(), [""; 0]);
        world.runs()["runs"][0]["row"]["problem"]["text"].take()
    };
    assert_eq!(run("linux/arm64/v9"), "no matching manifest for linux/arm64/v9");
    assert!(events.take().is_empty());
    assert_eq!(run("linux/arm64/v8/extra"), "Invalid image platform.");
    assert!(events.take().is_empty());
    assert_eq!(run("linux/s390x"), "no matching manifest for linux/s390x");
    assert!(events.take().is_empty());
    assert_eq!(run("linux/amd64"), "network absent not found");
    assert_eq!(events.take(), ["image pull"]);
}

#[test]
fn retry_keeps_the_requested_platform_after_a_failed_pull() {
    let world = with_arm64_image();
    let events = world.listen(json!({ "event": ["pull", "create", "start"] }));
    let settings =
        json!({ "Image": FAR, "Cmd": ["sleep", "1000"], "Tty": true, "OpenStdin": true });
    let order = json!({ "name": "web", "platform": "linux/s390x", "settings": settings });
    world.ask("start", order);
    world.pass(1.0);
    let failed = world.runs()["runs"][0].take();
    let problem = "no matching manifest for linux/s390x";
    assert_eq!(failed["row"]["problem"]["text"], problem);
    assert_eq!(failed["settings"], settings);

    // Try Again only has the order returned by the engine.
    let name = &failed["row"]["name"];
    world.ask("cancel", json!({ "name": name }));
    let mut retry = json!({ "name": name, "settings": failed["settings"] });
    if let Some(platform) = failed.get("platform") {
        retry["platform"] = platform.clone();
    }
    world.ask("start", retry);
    world.pass(1.0);
    assert_eq!(world.names(), [""; 0]);
    assert!(events.take().is_empty());
    let again = world.runs()["runs"][0].take();
    assert_eq!(again["row"]["problem"]["text"], problem);
    assert_eq!(again["platform"], "linux/s390x");
}

#[test]
fn asks_for_the_variable_that_the_output_names() {
    let world = world();
    world.ask("start", json!({ "name": "db", "settings": picky() }));
    world.pass(1.0);
    assert_eq!(world.state("db"), "exited 1");
    let original = world.inspect("db");
    let old = &original["Id"];
    let ending = world.runs()["endings"][0].take();
    assert_eq!(&ending["container"], old);
    assert_eq!(ending["names"], json!(["APP_PASSWORD", "APP_TRUST"]));
    assert_eq!(ending["lines"], json!(["You must specify APP_PASSWORD, or APP_TRUST=yes"]));

    world.ask("answer", world.answer_for("db", json!({ "APP_PASSWORD": "x=y" })));
    world.pass(1.0);
    assert_eq!(world.state("db"), "running 0");
    assert_eq!(world.names(), ["db"]);
    let new = world.inspect("db");
    assert_eq!(&new["Id"], old);
    assert!(new["Config"]["Env"].as_array().unwrap().contains(&json!("APP_PASSWORD=x=y")));
    assert_eq!(new["Config"]["Hostname"], original["Config"]["Hostname"]);
    assert_eq!(new["Config"]["Hostname"], &old.as_str().unwrap()[..12]);
    assert_eq!(world.runs()["endings"], json!([]));
    assert_eq!(world.runs()["asked"], json!({ "alpine": ["APP_PASSWORD"] }));
}

#[test]
fn an_answer_can_come_while_the_image_arrives() {
    let world = world();
    let order = json!({ "name": "db", "settings": picky(), "asks": ["APP_PASSWORD"] });
    world.ask("start", order.clone());
    world.pass(1.0);
    assert_eq!(world.rows(), ["db waiting: waits for you"]);
    assert_eq!(world.runs()["runs"][0]["row"]["lacks"], json!(["APP_PASSWORD"]));
    assert_eq!(world.names(), [""; 0]);
    world.ask("answer", json!({ "name": "db", "variables": { "APP_PASSWORD": "x" } }));
    world.pass(0.5);
    assert_eq!(world.state("db"), "running 0");

    world.remove("db");
    world.ask("start", order);
    world.ask("answer", json!({ "name": "db", "variables": { "APP_PASSWORD": "x" } }));
    world.pass(1.0);
    assert_eq!(world.state("db"), "running 0");
}

#[test]
fn nothing_is_left_of_one_that_is_cancelled() {
    let world = world();
    world.ask("start", json!({ "name": "web", "settings": { "Image": FAR } }));
    world.pass(0.05);
    world.ask("cancel", json!({ "name": "web" }));
    world.pass(1.0);
    assert_eq!((world.rows(), world.names()), (vec![], vec![]));
    world.fails(404, "POST", "/cauldron/v1/runs/cancel", json!({ "name": "web" }));
}

#[test]
fn says_why_it_does_not_start_and_can_try_again() {
    let world = world();
    let settings = json!({ "Image": IMAGE, "Cmd": ["nothing"] });
    world.ask("start", json!({ "name": "web", "settings": settings }));
    world.pass(1.0);
    let run = world.runs()["runs"][0].take();
    assert_eq!(run["row"]["state"], "failed");
    assert!(run["row"]["problem"]["text"].as_str().unwrap().contains("nothing"), "{run}");
    assert_eq!(run["settings"], settings);
    assert!(run.get("platform").is_none());
    assert_eq!(world.names(), [""; 0], "the name is free again");
    let settings = json!({ "Image": IMAGE, "Cmd": ["sleep", "9"] });
    world.ask("start", json!({ "name": "web", "settings": settings }));
    world.pass(1.0);
    assert_eq!((world.rows(), world.names()), (vec![], vec!["web".into()]));
}

#[test]
fn goes_on_after_the_browser_was_closed() {
    let world = world();
    let settings = json!({ "Image": FAR, "Cmd": ["sleep", "1000"] });
    let order =
        |name: &str, asks: Value| json!({ "name": name, "settings": settings, "asks": asks });
    world.ask("start", order("web", json!([])));
    world.ask("start", order("db", json!(["APP_KEY"])));
    world.pass(0.05);
    let world = with_runs(world.restart());
    world.runs();
    world.pass(1.0);
    assert_eq!(world.rows(), ["db waiting: waits for you"]);
    assert_eq!(world.state("web"), "running 0");
}

#[test]
fn what_nobody_has_stopped_comes_back_after_a_reload() {
    let world = world();
    for (name, comes_back) in [("web", true), ("stopped", true), ("docker", false), ("gone", true)]
    {
        let settings = json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"] });
        world.ask("start", json!({ "name": name, "settings": settings, "comesBack": comes_back }));
    }
    world.ask("start", json!({ "name": "db", "settings": picky(), "comesBack": true }));
    world.pass(1.0);
    world.ask("answer", world.answer_for("db", json!({ "APP_PASSWORD": "x" })));
    world.pass(1.0);
    assert_eq!(world.call("POST", "/containers/stopped/stop?t=0", Value::Null).0, 204);
    assert_eq!(world.call("DELETE", "/containers/gone?force=1", Value::Null).0, 204);
    let id = |name: &str| world.get(&format!("/containers/{name}/json"))["Id"].clone();
    let coming_back = world.runs()["comingBack"].clone();
    let comes_back = |name: &str| coming_back.as_array().unwrap().contains(&id(name));
    assert_eq!(["web", "db", "docker"].map(comes_back), [true, true, false]);
    let mut world = world;
    // It is not only the first time.
    for _ in 0..2 {
        world = with_runs(world.restart());
        world.runs();
        world.pass(0.1);
        let states = ["web", "db"].map(|name| world.state(name));
        assert_eq!(states, ["running 0", "running 0"]);
        assert!(world.state("stopped").starts_with("exited"));
        assert!(world.state("docker").starts_with("exited"));
    }
}

#[test]
fn what_could_have_broken_the_engine_stays_off_after_two_tries() {
    let start = |world: &World, name: &str| {
        let settings = json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"] });
        world.ask("start", json!({ "name": name, "settings": settings, "comesBack": true }));
        world.pass(1.0);
    };
    let again = |world: World, seconds: f64| {
        let world = with_runs(world.restart());
        world.runs();
        world.pass(seconds);
        world
    };
    let mut world = world();
    start(&world, "web");
    // Somebody loads the page again and again, in a hurry.
    for _ in 0..5 {
        world = with_runs(world.reload());
        world.runs();
        world.pass(0.5);
        assert_eq!(world.state("web"), "running 0");
    }
    // It runs for longer than a moment, so nothing counts.
    for _ in 0..3 {
        world = again(world, 11.0);
        assert_eq!(world.state("web"), "running 0");
    }
    for _ in 0..2 {
        world = again(world, 1.0);
        assert_eq!(world.state("web"), "running 0");
    }
    // The page can be loaded again before anybody asks for the list.
    world = with_runs(with_runs(world.restart()).reload());
    world.runs();
    world.pass(2.5);
    assert!(world.state("web").starts_with("exited"));
    let error = world.get("/containers/web/json")["State"]["Error"].take();
    assert_eq!(error, "stays off, because Cauldron broke twice right after starting it");
    // Start is enough, and the reason is gone.
    assert_eq!(world.call("POST", "/containers/web/start", Value::Null).0, 204);
    assert_eq!(world.get("/containers/web/json")["State"]["Error"], "");
    // The next one comes back as always.
    start(&world, "next");
    world = again(world, 1.0);
    assert_eq!(world.state("next"), "running 0");
}

#[test]
fn leaves_alone_what_has_a_project_or_has_ended_well() {
    let world = world();
    world.call("POST", "/images/create?fromImage=alpine&tag=3.20.5", Value::Null);
    let labels = json!({ "Labels": { "com.docker.compose.project": "shop" } });
    world.run("shop-db-1", PICKY, labels);
    world.run("fine", "echo set APP_KEY; exit 0", json!({}));
    world.run("quiet", "echo one; echo two; exit 3", json!({}));
    world.pass(0.5);
    let endings = world.runs()["endings"].take();
    assert_eq!(endings.as_array().unwrap().len(), 1, "{endings}");
    assert_eq!((&endings[0]["names"], &endings[0]["lines"]), (&json!([]), &json!(["one", "two"])));
    let answer = world.answer_for("shop-db-1", json!({ "APP_PASSWORD": "x" }));
    world.fails(400, "POST", "/cauldron/v1/runs/answer", answer);
}

#[test]
fn a_password_that_nobody_has_chosen_goes_with_the_volume() {
    let world = world();
    let mut settings = picky();
    settings["HostConfig"] = json!({ "Binds": ["db-data:/data"] });
    world.ask("start", json!({ "name": "db", "settings": settings }));
    world.pass(1.0);
    let variables = json!({ "APP_PASSWORD": "amber-kelp", "APP_USER": "me" });
    let mut answer = world.answer_for("db", variables);
    answer["madeUp"] = json!(["APP_PASSWORD"]);
    world.ask("answer", answer);
    world.pass(1.0);
    assert_eq!(world.state("db"), "running 0");
    // What somebody has typed is not in it.
    let expected = json!({ "db-data": { "APP_PASSWORD": "amber-kelp" } });
    assert_eq!(world.get("/cauldron/v1/kept/passwords"), expected);
    let labels = world.inspect("db")["Config"]["Labels"].clone();
    assert_eq!(labels["cauldron.made-up"], "APP_PASSWORD");
    world.remove("db");
    assert_eq!(world.get("/cauldron/v1/kept/passwords"), expected);
    world.call("DELETE", "/volumes/db-data", Value::Null);
    assert_eq!(world.get("/cauldron/v1/kept/passwords"), json!({}));
}

#[test]
fn older_data_does_not_get_a_new_password() {
    let world = world();
    let mut settings = picky();
    settings["HostConfig"] = json!({ "Binds": ["db-data:/data"] });
    let order = |world: &World| {
        world.ask("start", json!({ "name": "db", "settings": settings }));
        world.pass(1.0);
        let variables = json!({ "APP_PASSWORD": "amber-kelp" });
        let mut answer = world.answer_for("db", variables);
        answer["madeUp"] = json!(["APP_PASSWORD"]);
        world.ask("answer", answer);
        world.pass(1.0);
        assert_eq!(world.state("db"), "running 0");
        world.remove("db");
    };
    // Somebody has made this one before, but there is nothing in it.
    world.call("POST", "/volumes/create", json!({ "Name": "db-data" }));
    world.run(
        "folders",
        "mkdir -p /data/one/two",
        json!({ "HostConfig": { "Binds": ["db-data:/data"] } }),
    );
    world.pass(0.5);
    order(&world);
    let kept = || world.get("/cauldron/v1/kept/passwords");
    assert_eq!(kept(), json!({ "db-data": { "APP_PASSWORD": "amber-kelp" } }));

    world.remove("folders");
    world.call("DELETE", "/volumes/db-data", Value::Null);
    world.run(
        "writer",
        "mkdir -p /data/one; touch /data/one/file",
        json!({ "HostConfig": { "Binds": ["db-data:/data"] } }),
    );
    world.pass(0.5);
    order(&world);
    assert_eq!(kept(), json!({}));
}

#[test]
fn answer_keeps_the_writable_layer_and_anonymous_volume() {
    check_answer(false);
}

#[test]
fn answer_keeps_the_files_even_if_start_is_refused() {
    check_answer(true);
}

fn check_answer(block_port: bool) {
    let world = world();
    let script = r#"if test -z "$APP_MODE"; then echo "Missing APP_MODE"; exit 1; fi; sleep 1000"#;
    let host = json!({ "PortBindings": { "80/tcp": [{ "HostPort": "8080" }] } });
    let options = json!({ "Volumes": { "/data": {} }, "HostConfig": host, "Env": ["KEEP=yes"] });
    world.call("POST", "/images/create?fromImage=alpine&tag=3.20.5", Value::Null);
    let id = world.run("web", script, options);
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 1");
    let ending = &world.runs()["endings"][0];
    assert_eq!(ending["names"], json!(["APP_MODE"]));
    assert_eq!(ending["container"], id);
    let original = world.inspect("web");
    let volume = original["Mounts"][0]["Name"].as_str().unwrap();
    let markers = [format!("container={id}"), format!("volume={volume}")]
        .map(|place| format!("/cauldron/v1/files/content?{place}&path=/marker"));
    for path in &markers {
        assert_eq!(world.call("POST", path, json!("draft")).0, 204);
        assert_eq!(world.get(path), "draft");
    }
    if block_port {
        world.run("other", "sleep 1000", json!({ "HostConfig": host }));
    }
    let events = world.listen(json!({ "event": ["destroy", "create", "start"] }));
    let answer = world.answer_for("web", json!({ "APP_MODE": "prod" }));
    let (status, message) = world.call("POST", "/cauldron/v1/runs/answer", answer);
    world.pass(1.0);
    let saved = markers.map(|path| world.call("GET", &path, Value::Null));
    let current = world.inspect("web");
    assert_eq!(saved, [(200, json!("draft")), (200, json!("draft"))]);
    assert_eq!(current["Id"], id);
    assert_eq!(current["Mounts"], original["Mounts"]);
    assert_eq!(current["HostConfig"], original["HostConfig"]);
    if block_port {
        assert_eq!(status, 500, "{message}");
        assert!(message["message"].as_str().unwrap().contains("container other"), "{message}");
        assert!(events.take().is_empty());
        assert_eq!(world.state("web"), "exited 1");
    } else {
        assert_eq!(status, 204, "{message}");
        assert_eq!(events.take(), ["container start"]);
        assert_eq!(world.state("web"), "running 0");
        let env = current["Config"]["Env"].as_array().unwrap();
        assert!(env.contains(&json!("KEEP=yes")));
        assert!(env.contains(&json!("APP_MODE=prod")));
    }
}

#[test]
fn an_answer_cannot_follow_a_reused_name_or_restart_a_running_container() {
    let world = world();
    let path = "/cauldron/v1/runs/answer";
    let order = json!({ "name": "db", "settings": picky() });
    world.ask("start", order.clone());
    world.pass(1.0);
    let old = world.runs()["endings"][0]["container"].take();
    world.post("/containers/db/rename?name=old");
    world.ask("start", order);
    world.pass(1.0);
    let next = world.inspect("db")["Id"].take();
    let mut answer = json!({ "name": "db", "variables": { "APP_PASSWORD": "original" } });
    world.fails(400, "POST", path, answer.clone());
    answer["container"] = next.clone();
    world.fails(409, "POST", path, answer.clone());
    answer["finishedAt"] = world.inspect("db")["State"]["FinishedAt"].take();
    answer["container"] = old;
    world.fails(409, "POST", path, answer.clone());
    assert_eq!(world.state("old"), "exited 1");
    assert_eq!(world.state("db"), "exited 1");
    assert_eq!(world.runs()["asked"], json!({}));
    answer["container"] = next;
    world.ask("answer", answer.clone());
    answer["variables"]["APP_PASSWORD"] = json!("changed");
    world.fails(409, "POST", path, answer);
    let env = world.inspect("db")["Config"]["Env"].take();
    assert!(env.as_array().unwrap().contains(&json!("APP_PASSWORD=original")));
}

#[test]
fn a_generated_answer_can_be_followed_by_another_question() {
    let world = world();
    let script = r#"
        if test -z "$APP_PASSWORD"; then echo "Missing APP_PASSWORD"; exit 1; fi
        if test -z "$APP_MODE"; then echo "Missing APP_MODE"; exit 1; fi
        sleep 1000"#;
    world.ask(
        "start",
        json!({ "name": "db", "settings": { "Image": IMAGE, "Cmd": ["sh", "-c", script] } }),
    );
    world.pass(1.0);
    let ending = world.runs()["endings"][0].take();
    assert_eq!(ending["names"], json!(["APP_PASSWORD"]));
    let id = &ending["container"];
    world.ask(
        "answer",
        json!({
            "name": "db", "container": id, "finishedAt": ending["finishedAt"],
            "variables": { "APP_PASSWORD": "amber-kelp" }, "madeUp": ["APP_PASSWORD"]
        }),
    );
    world.pass(1.0);
    assert_eq!(world.runs()["endings"][0]["names"], json!(["APP_MODE"]));
    world.ask("answer", world.answer_for("db", json!({ "APP_MODE": "prod" })));
    world.pass(1.0);
    assert_eq!(world.state("db"), "running 0");
    assert_eq!(&world.inspect("db")["Id"], id);
}

#[test]
fn retry_after_a_failed_pull_keeps_questions_and_restart_choice() {
    let world = world();
    let settings = json!({ "Image": "test-retry:1", "Cmd": ["sleep", "1000"] });
    world.ask(
        "start",
        json!({
            "name": "web", "settings": settings, "asks": ["APP_MODE"], "comesBack": true
        }),
    );
    world.ask("start", json!({ "name": "command", "settings": settings }));
    world.pass(1.0);
    let failed = world.runs()["runs"].take();
    assert_eq!(failed.as_array().unwrap().len(), 2);
    world.call("POST", "/images/create?fromImage=alpine&tag=3.20.5", Value::Null);
    world.post("/images/alpine:3.20.5/tag?repo=test-retry&tag=1");
    for run in failed.as_array().unwrap() {
        let row = &run["row"];
        assert_eq!(row["state"], "failed");
        let name = &row["name"];
        world.ask("cancel", json!({ "name": name }));
        let mut retry = json!({ "name": name, "settings": run["settings"] });
        if let Some(asks) = row.get("lacks") {
            retry["asks"] = asks.clone();
        }
        if let Some(comes_back) = run.get("comesBack") {
            retry["comesBack"] = comes_back.clone();
        }
        world.ask("start", retry);
    }
    world.pass(1.0);
    assert_eq!(world.rows(), ["web waiting: waits for you"]);
    world.ask("answer", json!({ "name": "web", "variables": { "APP_MODE": "prod" } }));
    world.pass(1.0);
    assert_eq!(world.state("web"), "running 0");
    assert_eq!(world.state("command"), "running 0");
    let world = with_runs(world.reload());
    world.runs();
    world.pass(1.0);
    assert_eq!(world.state("web"), "running 0");
    assert!(world.state("command").starts_with("exited"));
}

const TWO_QUESTIONS: &str = r#"
    if test -z "$APP_PASSWORD"; then echo "Missing APP_PASSWORD or APP_TRUST"; exit 1; fi
    if test -z "$APP_MODE"; then echo "Missing APP_MODE"; exit 1; fi
    sleep 1000"#;

fn first_question(script: &str) -> (World, Value) {
    let world = world();
    world.call("POST", "/images/create?fromImage=alpine&tag=3.20.5", Value::Null);
    world.run("db", script, json!({}));
    world.post("/containers/db/wait");
    let ending = world.runs()["endings"][0].take();
    assert_eq!(ending["names"], json!(["APP_PASSWORD", "APP_TRUST"]));
    let answer = json!({
        "name": "db", "container": ending["container"], "finishedAt": ending["finishedAt"],
        "variables": { "APP_PASSWORD": "A" }
    });
    (world, answer)
}

#[test]
fn a_second_exit_asks_only_about_its_own_log() {
    let (world, answer) = first_question(TWO_QUESTIONS);
    world.ask("answer", answer);
    world.post("/containers/db/wait");
    let second = world.runs()["endings"][0].take();
    assert_eq!(second["names"], json!(["APP_MODE"]));
    assert_eq!(second["lines"], json!(["Missing APP_MODE"]));
    assert!(world.logs("db", "").contains("APP_TRUST"));
}

#[test]
fn an_unrelated_failure_does_not_repeat_an_old_question() {
    let script = r#"
        if test -z "$APP_PASSWORD"; then echo "Missing APP_PASSWORD or APP_TRUST"; exit 1; fi
        echo "Error opening database"; exit 2"#;
    let (world, answer) = first_question(script);
    world.pass(1.0);
    world.ask("answer", answer);
    world.post("/containers/db/wait");
    let world = with_runs(world.reload());
    let second = world.runs()["endings"][0].take();
    assert_eq!(second["names"], json!([]));
    assert_eq!(second["lines"], json!(["Error opening database"]));
}

#[test]
fn an_answer_from_another_tab_cannot_overwrite_an_earlier_answer() {
    let (world, mut answer) = first_question(TWO_QUESTIONS);
    world.ask("answer", answer.clone());
    world.post("/containers/db/wait");
    answer["variables"]["APP_PASSWORD"] = json!("B");
    let events = world.listen(json!({ "event": ["start", "update"] }));
    world.fails(409, "POST", "/cauldron/v1/runs/answer", answer);
    world.pass(1.0);
    assert!(events.take().is_empty());
    let env = world.inspect("db")["Config"]["Env"].take();
    assert!(env.as_array().unwrap().contains(&json!("APP_PASSWORD=A")));
}

#[test]
fn an_answer_from_another_tab_cannot_undo_a_manual_stop() {
    let (world, answer) = first_question(PICKY);
    world.ask("answer", answer.clone());
    world.post("/containers/db/stop?t=0");
    world.fails(409, "POST", "/cauldron/v1/runs/answer", answer);
    assert_eq!(world.inspect("db")["State"]["EndedBy"], "user");
}
