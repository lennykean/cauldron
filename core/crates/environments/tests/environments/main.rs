//! Dev environments in the engine. The stand-ins take the place of the machine, of the registry, and
//! of a Git server with a few repositories.

#[path = "../../../wci-core/tests/common/mod.rs"]
mod common;

mod cache;
mod cleaning;
mod limits;
mod own_file;
mod people;
mod runs;
mod samples;
mod support;

use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::rc::Rc;
use support::*;
use wci_core::{Request, RequestBody};

#[test]
fn makes_one_from_a_repository() {
    let world = world();
    let story = create(&world, json!({ "git": SHOP }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(
        story.steps(),
        [
            "files working: Cloning git.test/acme/shop",
            "files done: Cloned git.test/acme/shop, branch main",
            "configuration working: package.json: Node.js",
            "configuration done: package.json: Node.js",
            "image working: Downloading node:lts-slim",
            "image done: Downloaded node:lts-slim",
            "containers working: Starting shop-dev",
            "containers done: shop-dev runs",
            "commands working: npm install",
            "commands done: npm install",
        ]
    );
    let texts = ["downloading node:lts-slim", "starts", "runs npm install", "runs"];
    assert_eq!(story.texts("shop-dev"), texts);
    let first = &story.events()[0];
    assert_eq!((&first["command"], &first["project"]), (&json!("create"), &json!("shop")));
    let far = story.of_type("step").into_iter().filter_map(|step| step["current"].as_u64());
    // What is not new any more when a client comes to it is left out.
    assert_eq!(far.collect::<Vec<_>>(), [20, 80]);
    let logs = story.of_type("log");
    let logs: Vec<&str> = logs.iter().map(|log| log["text"].as_str().unwrap()).collect();
    // How far it is does not become a line each time.
    let expected = [
        "Cloning into '.'...",
        "remote: Enumerating objects: 4, done.",
        "Receiving objects: 100% (4/4), done.",
        "added 3 packages in 2s",
    ];
    assert_eq!(logs, expected);

    let mut environment = story.environment();
    let expected = json!({
        "name": "shop",
        "container": world.inspect("shop-dev")["Id"],
        "state": "running",
        "image": "node:lts-slim",
        "folder": "/workspaces/shop",
        "volume": "shop",
        "volumePath": "/",
        "project": null,
        "service": null,
        "source": { "git": SHOP },
        "configuration": "package.json",
        "user": null,
        "variables": {},
        "ports": [],
        "start": [],
        "needs": [],
        "containers": [{
            "name": "shop-dev",
            "service": null,
            "isEnvironment": true,
            "image": "node:lts-slim",
            "dockerfile": null,
            "unusedDockerfile": null,
            "languages": ["Node.js"],
            "container": world.inspect("shop-dev")["Id"],
            "state": "running",
            "text": "runs",
            "since": environment["containers"][0]["since"],
            "took": environment["containers"][0]["took"],
        }],
        "text": null,
        "git": { "address": SHOP, "branch": "main" },
        "created": environment["created"],
        "used": environment["used"],
        "took": null,
        "off": null,
        "operation": null,
    });
    assert!(environment["created"].as_u64() > Some(0) && environment["used"].as_u64() > Some(0));
    assert_eq!(environment, expected);

    // The list says the same, and what has happened.
    let mut listed = only(&world);
    let operation = listed["operation"].take();
    assert_eq!((&operation["command"], &operation["code"]), (&json!("create"), &json!(0)));
    environment["created"] = listed["created"].clone();
    // The packages came after that.
    assert!(listed["took"].as_u64() >= Some(2000), "{listed}");
    environment["took"] = listed["took"].clone();
    environment["containers"][0]["since"] = listed["containers"][0]["since"].clone();
    assert_eq!(listed, environment);

    // Only the environment is left, and Docker shows everything about it.
    assert_eq!((world.names(), volumes(&world)), (vec!["shop-dev".into()], vec!["shop".into()]));
    assert!(read_file(&world, "shop-dev", "/workspaces/shop/README.md").contains("shop"));
    let container = world.inspect("shop-dev");
    assert_eq!(container["Config"]["WorkingDir"], "/workspaces/shop");
    assert_eq!(container["Config"]["Hostname"], "shop-dev");
    let labels = &container["Config"]["Labels"];
    assert_eq!(labels["cauldron.environment"], "shop");
    assert_eq!(labels["cauldron.environment.folder"], "/workspaces/shop");
    let mounts = container["Mounts"].as_array().unwrap();
    assert!(mounts.iter().any(|mount| mount["Destination"] == "/var/run/docker.sock"));
    assert_eq!(container["HostConfig"]["OpenPorts"], true);
}

#[test]
fn follows_an_address_to_a_branch() {
    let world = world();
    let story = create(&world, json!({ "git": SHOP, "branch": "dev" }));
    assert_eq!(story.steps()[1], "files done: Cloned git.test/acme/shop, branch dev");
    let environment = only(&world);
    assert_eq!(environment["git"]["branch"], "dev");
    assert_eq!(environment["source"], json!({ "git": SHOP, "branch": "dev" }));
}

#[test]
fn starts_the_other_containers_of_a_project() {
    let world = world();
    let story = begin(&world, "create", json!({ "from": { "git": APP } }));
    world.pass(30.0);
    let configuration = "compose.yaml: web, api and db. You work next to them, with Node.js";
    assert_eq!(story.steps()[3], format!("configuration done: {configuration}"));
    // Everything that can happen without the file has happened.
    assert_eq!(
        story.rows(),
        [
            "app-dev running: runs",
            "web waiting: waits for api",
            "api waiting: needs .env",
            "db running: runs",
        ]
    );
    let events = story.of_type("containers");
    let first = events[0]["containers"][2].clone();
    let problem = json!({
        "text": "compose.yaml needs .env, which is not there. There is a .env.example.",
        "range": null,
        "output": [],
        "missing": { "file": ".env", "example": ".env.example" },
    });
    assert_eq!((&first["name"], &first["problem"]), (&json!("api"), &problem));
    let images = world.get("/images/json").to_string();
    assert!(images.contains("app-web:latest"), "{images}");
    // The shell came before them, and is in the same network.
    let all = story.events();
    let place = |key: &str, value: &str| all.iter().position(|event| event[key] == value).unwrap();
    assert!(place("type", "environment") < place("step", "services"));
    let networks = world.inspect("app-dev")["NetworkSettings"]["Networks"].take();
    assert!(networks["app_default"].is_object(), "{networks}");

    let environment = only(&world);
    assert_eq!(environment["text"], "needs .env");
    assert_eq!((&environment["took"], &environment["project"]), (&json!(null), &json!("app")));

    // Somebody takes the example, but has to fill something in.
    let example = "# From the page of the shop.\nSECRET=\n";
    write(&world, "app", "/.env", example);
    world.pass(30.0);
    assert_eq!(story.rows()[2], "api waiting: needs .env");
    let last = story.of_type("containers").pop().unwrap();
    let text = ".env is still the same as .env.example, where some values are empty.";
    assert_eq!(last["containers"][2]["problem"]["text"], text);

    write(&world, "app", "/.env", "SECRET=1234\n");
    world.pass(30.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.rows());
    let expected =
        ["app-dev running: runs", "web running: runs", "api running: healthy", "db running: runs"];
    assert_eq!(story.rows(), expected);
    assert!(world.inspect("app-api-1")["Config"]["Env"].to_string().contains("SECRET=1234"));

    let environment = only(&world);
    assert_eq!(rows(&environment["containers"]), expected);
    assert_eq!(environment["text"], json!(null));
    let port = json!({
        "port": 80, "service": "web", "label": null, "protocol": null, "onAutoForward": null,
    });
    assert_eq!(environment["ports"], json!([port]));
    // Nobody counts the time that people need.
    let took = environment["took"].as_u64().unwrap();
    assert!((2000..20_000).contains(&took), "{took}");
}

#[test]
fn stops_and_opens_everything_together() {
    let world = world();
    let story = begin(&world, "create", json!({ "from": { "git": APP } }));
    world.pass(30.0);
    write(&world, "app", "/.env", "SECRET=1234\n");
    world.pass(30.0);
    story.end();
    let app = json!({ "name": "app" });
    let before = only(&world);

    let story = run(&world, "stop", app.clone());
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let environment = only(&world);
    let stopped = [
        "app-dev stopped: stopped",
        "web stopped: stopped",
        "api stopped: stopped",
        "db stopped: stopped",
    ];
    assert_eq!(rows(&environment["containers"]), stopped);
    assert_eq!((&environment["state"], &environment["text"]), (&json!("exited"), &json!(null)));

    // The same containers start again, and nothing is built or installed.
    let story = run(&world, "open", app.clone());
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(
        story.steps(),
        [
            "containers working: Starting app-dev",
            "containers done: app-dev runs",
            "services working: Starting web, api and db",
            "services done: web, api and db run",
        ]
    );
    let after = only(&world);
    let ids = |environment: &Value| {
        let rows = environment["containers"].as_array().unwrap().iter();
        rows.map(|row| row["container"].clone()).collect::<Vec<_>>()
    };
    assert_eq!(ids(&after), ids(&before));
    assert!(after["took"].as_u64() > Some(0));

    // It is new, and it is in the network of the others again.
    let story = run(&world, "rebuild", app.clone());
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let rebuilt = only(&world);
    assert_ne!(ids(&rebuilt)[0], ids(&before)[0]);
    assert_eq!(ids(&rebuilt)[1..], ids(&before)[1..]);
    let networks = world.inspect("app-dev")["NetworkSettings"]["Networks"].take();
    assert!(networks["app_default"].is_object(), "{networks}");

    let story = run(&world, "rm", json!({ "name": "app", "volumes": true }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(list(&world).is_empty());
    assert_eq!((world.names(), volumes(&world)), (vec![], vec![]));
    assert!(!world.get("/networks").to_string().contains("app_default"));
}

#[test]
fn nobody_has_to_wait_for_a_file() {
    let world = world();
    let app = json!({ "name": "app" });
    let story = begin(&world, "create", json!({ "from": { "git": APP } }));
    world.pass(30.0);
    // What waits ends as soon as somebody wants something else.
    let stopped = run(&world, "stop", app.clone());
    assert_eq!((story.end().0, stopped.end()), (130, (0, String::new())));
    let environment = only(&world);
    assert_eq!(environment["text"], "needs .env");
    assert_eq!(rows(&environment["containers"]), WITHOUT_FILE);
    write(&world, "app", "/.env", "SECRET=1234\n");
    let story = run(&world, "open", app);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let expected =
        ["app-dev running: runs", "web running: runs", "api running: healthy", "db running: runs"];
    assert_eq!(story.rows(), expected);
}

/// The project with a file missing, after somebody has stopped it.
const WITHOUT_FILE: [&str; 4] = [
    "app-dev stopped: stopped",
    "web stopped: not started",
    "api stopped: needs .env",
    "db stopped: stopped",
];

#[test]
fn a_new_engine_knows_what_is_missing() {
    let world = world();
    let _story = begin(&world, "create", json!({ "from": { "git": APP } }));
    world.pass(30.0);
    run(&world, "stop", json!({ "name": "app" }));
    let world = with_environments(world.restart());
    let environment = only(&world);
    assert_eq!(rows(&environment["containers"]), WITHOUT_FILE);
    assert_eq!(environment["text"], "needs .env");
}

#[test]
fn can_get_only_the_files() {
    let world = world();
    let body = json!({ "from": { "git": APP }, "filesOnly": true });
    let story = run(&world, "create", body);
    assert_eq!(story.end(), (0, String::new()));
    assert_eq!(story.steps().last().unwrap().split(' ').next(), Some("configuration"));
    let environment = only(&world);
    assert_eq!((&environment["container"], &environment["volume"]), (&json!(null), &json!("app")));
    let expected = [
        "app-dev stopped: not started",
        "web stopped: not started",
        "api stopped: needs .env",
        "db stopped: not started",
    ];
    assert_eq!(rows(&environment["containers"]), expected);
    assert!(world.names().is_empty());
    let story = begin(&world, "open", json!({ "name": "app" }));
    world.pass(30.0);
    assert_eq!(story.rows()[3], "db running: runs");
}

#[test]
fn works_in_spite_of_mistakes_in_the_project() {
    let world = world();
    let story = create(&world, json!({ "git": "git.test/acme/broken" }));
    let (code, error) = story.end();
    assert_eq!(code, 1);
    assert!(error.contains("prots"), "{error}");
    assert_eq!(story.environment()["state"], "running");
    let environment = only(&world);
    let own = &environment["containers"][0];
    assert_eq!((&own["state"], &own["text"]), (&json!("running"), &json!("runs")));
    let problem = &own["problem"];
    let text = "npm install ended with code 1. Everything else works.";
    assert_eq!(problem["text"], text);
    assert_eq!(problem["output"], json!(["npm error code E404", "npm error 404 left-pad"]));
    // Trying again is enough, and only for what has failed.
    write(&world, "broken", "/package.json", "{ \"name\": \"better\" }");
    write(&world, "broken", "/compose.yaml", "services: {}");
    let story = run(&world, "open", json!({ "name": "broken" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(story.steps()[..2], ["commands working: npm install", "commands done: npm install"]);
    assert!(only(&world)["containers"][0].get("problem").is_none());
    let steps = run(&world, "open", json!({ "name": "broken" })).steps();
    assert!(!steps.iter().any(|step| step.starts_with("commands")), "{steps:?}");
}

#[test]
fn nothing_stays_of_a_repository_that_cannot_be_had() {
    let world = world();
    for (from, reason, text) in [
        (
            json!({ "git": "https://git.test/acme/private" }),
            json!("login"),
            "git.test does not show acme/private without a login. It is private, or it does not \
             exist.",
        ),
        (
            json!({ "git": "https://you:wrong@git.test/acme/private" }),
            json!("login"),
            "git.test does not show acme/private to you. It does not exist, or you may not see it.",
        ),
        (
            json!({ "git": "https://git.test/acme/nothing" }),
            json!("login"),
            "git.test does not show acme/nothing without a login. It is private, or it does not \
             exist.",
        ),
        (
            json!({ "git": SHOP, "branch": "old" }),
            json!("branch"),
            "There is no branch old in git.test/acme/shop.",
        ),
        (
            json!({ "git": "https://nowhere.test/a/b" }),
            json!("network"),
            "nowhere.test cannot be reached. Git says: unable to access \
             'https://nowhere.test/a/b/': Could not resolve host: nowhere.test",
        ),
    ] {
        let story = create(&world, from.clone());
        assert_eq!(story.end(), (1, text.into()), "{from}");
        let step = story.of_type("step").pop().unwrap();
        assert_eq!(step["step"], "files");
        assert_eq!((&step["status"], &step["reason"]), (&json!("error"), &reason), "{from}");
        assert_eq!(step["text"], text);
        assert!(world.names().is_empty() && volumes(&world).is_empty(), "{from}");

        // Its page stays, so that somebody can try again, for example with a login.
        let environment = only(&world);
        assert_eq!(environment["source"]["git"].as_str().map(|it| it.contains('@')), Some(false));
        assert_eq!(
            (&environment["volume"], &environment["container"]),
            (&json!(null), &json!(null))
        );
        assert_eq!(
            (&environment["text"], &environment["operation"]["error"]),
            (&json!(text), &json!(text))
        );
        let name = environment["name"].clone();
        run(&world, "rm", json!({ "name": name }));
        assert!(list(&world).is_empty(), "{from}");
    }
}

#[test]
fn tries_again_with_a_login() {
    let world = world();
    create(&world, json!({ "git": "https://git.test/acme/private" }));
    // Also after the page was closed in the meantime.
    let world = with_environments(world.restart());
    let environment = only(&world);
    assert!(environment["operation"]["error"].as_str().unwrap().contains("without a login"));
    let login = json!({ "username": "me", "password": "secret" });
    let story = run(&world, "open", json!({ "name": "private", "login": login }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let environment = only(&world);
    assert_eq!(
        (&environment["state"], &environment["volume"]),
        (&json!("running"), &json!("private"))
    );
    assert_eq!(environment["operation"]["command"], "open");
}

#[test]
fn nobody_finds_a_password_later() {
    let world = world();
    let login = json!({ "username": "me", "password": "secret" });
    for (name, body) in [
        ("one", json!({ "from": { "git": "https://me:secret@git.test/acme/private" } })),
        ("two", json!({ "from": { "git": "https://git.test/acme/private" }, "login": login })),
    ] {
        let mut body = body;
        body["name"] = name.into();
        let story = run(&world, "create", body);
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        let places = [
            world.inspect(&format!("{name}-dev")),
            world.get(&format!("/volumes/{name}")),
            world.get("/cauldron/v1/environments"),
            world.get("/cauldron/v1/environments/operations"),
            Value::Array(story.events()),
        ];
        for place in places {
            assert!(!place.to_string().contains("secret"), "{place:#}");
        }
    }
}

#[test]
fn an_interrupted_clone_leaves_nothing() {
    let world = world();
    let story = begin(&world, "create", json!({ "from": { "git": "git.test/acme/slow" } }));
    world.pass(50.0);
    let environment = only(&world);
    assert_eq!((&environment["name"], &environment["container"]), (&json!("slow"), &json!(null)));
    let operation = &environment["operation"];
    assert_eq!((&operation["command"], &operation["code"]), (&json!("create"), &json!(null)));
    // Somebody else can read along, and end it.
    world.post(&format!("/cauldron/v1/environments/operations/{}/interrupt", story.id()));
    world.pass(5.0);
    assert_eq!(story.end(), (130, String::new()));
    assert!(list(&world).is_empty());
    assert!(world.names().is_empty() && volumes(&world).is_empty());
}

#[test]
fn half_a_repository_is_gone_when_the_engine_comes_back() {
    let world = world();
    create(&world, json!({ "git": SHOP }));
    begin(&world, "create", json!({ "from": { "git": "git.test/acme/slow" } }));
    world.pass(50.0);
    assert_eq!(volumes(&world), ["shop", "slow"]);
    let world = with_environments(world.restart());
    let list = list(&world);
    assert_eq!((&list[0]["name"], &list[1]["name"]), (&json!("shop"), &json!("slow")));
    assert_eq!((world.names(), volumes(&world)), (vec!["shop-dev".into()], vec!["shop".into()]));
    // Whoever opens its page again gets it.
    assert_eq!((&list[1]["volume"], &list[1]["operation"]), (&json!(null), &json!(null)));
    let story = run(&world, "open", json!({ "name": "slow" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(volumes(&world), ["shop", "slow"]);
}

#[test]
fn makes_one_from_an_image() {
    let world = world();
    let story = create(&world, json!({ "image": "alpine:3.20.5" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(
        story.steps(),
        [
            "image working: alpine:3.20.5 is already here",
            "image done: alpine:3.20.5 is already here",
            "containers working: Starting alpine-dev",
            "containers done: alpine-dev runs",
        ]
    );
    let environment = story.environment();
    assert_eq!(environment["folder"], "/workspaces/alpine");
    assert_eq!(environment["source"], json!({ "image": "alpine:3.20.5" }));
    assert_eq!((&environment["configuration"], &environment["git"]), (&json!(null), &json!(null)));

    // Nothing stays if the image cannot be had.
    let story = create(&world, json!({ "image": "nobody:has-this" }));
    let text =
        "nobody:has-this cannot be had without a login. It is private, or it does not exist.";
    assert_eq!(story.end(), (1, text.into()));
    assert_eq!(story.of_type("step").pop().unwrap()["reason"], "login");
    assert_eq!(world.names(), ["alpine-dev"]);
    assert_eq!(list(&world).len(), 1);
}

#[test]
fn built_in_linux_starts_offline() {
    let world = world();
    world.post("/images/create?fromImage=cauldron/terminal&tag=latest");
    world.simulation.images().set_offline(true);
    let story = create(&world, json!({ "template": "terminal" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(only(&world)["image"], "cauldron/terminal:latest");
    assert_eq!(world.names(), ["terminal-dev"]);
}

#[test]
fn makes_an_empty_one_with_a_name_and_languages() {
    let world = world();
    let templates = world.get("/cauldron/v1/environments/templates");
    let first = &templates[0];
    assert_eq!(first["id"], "terminal");
    assert_eq!(first["title"], "Linux (built in)");
    assert_eq!(first["images"], json!(["cauldron/terminal:latest"]));
    let body = json!({ "name": "reading-list", "from": { "template": "linux" } });
    let story = run(&world, "create", body);
    let environment = only(&world);
    assert_eq!(environment["name"], "reading-list", "{:#?}", story.events());
    assert_eq!(environment["volume"], "reading-list");
    assert_eq!(environment["source"], json!({ "template": "linux" }));

    // What cannot work leaves nothing behind.
    for from in [json!({ "template": "cobol" }), json!({ "image": "." })] {
        let path = "/cauldron/v1/environments/create";
        world.fails(400, "POST", path, json!({ "from": from }));
    }
    assert_eq!(list(&world).len(), 1);
}

#[test]
fn an_empty_project_gets_containers_from_its_files() {
    let world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    let compose = "services: { db: { image: 'alpine:3.20.5', command: sleep 100000 } }";
    write(&world, "alpine", "/compose.yaml", compose);
    let story = run(&world, "open", json!({ "name": "alpine" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let rows = rows(&only(&world)["containers"]);
    assert_eq!(rows, ["alpine-dev running: runs", "db running: runs"]);
}

#[test]
fn only_what_ran_comes_back_after_a_reload() {
    let service = |name: &str| {
        format!(
            "  {name}: {{ image: 'alpine:3.20.5', command: sleep 100000, stop_signal: KILL }}\n"
        )
    };
    let compose = |names: &[&str]| -> String {
        let services: String = names.iter().map(|name| service(name)).collect();
        format!("services:\n{services}")
    };
    let world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    write(&world, "alpine", "/compose.yaml", &compose(&["api", "db"]));
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    let (status, answer) = world.call("POST", "/containers/alpine-api-1/stop", Value::Null);
    assert_eq!(status, 204, "{answer}");
    let world = with_environments(world.restart());
    // The stand-in forgets the files of volumes. Somebody has added one, and not started it.
    write(&world, "alpine", "/compose.yaml", &compose(&["api", "db", "new"]));
    let word = |environment: &Value, name: &str| -> String {
        let all = environment["containers"].as_array().unwrap();
        let row = all.iter().find(|row| row["name"] == name).unwrap();
        format!("{} {}", row["state"].as_str().unwrap(), row["text"].as_str().unwrap())
    };
    let first = only(&world);
    assert!(!word(&first, "db").starts_with("failed"), "{first:#?}");
    world.pass(60.0);
    let environment = only(&world);
    assert_eq!(environment["operation"]["code"], 0, "{environment:#?}");
    assert_eq!(word(&environment, "db"), "running runs");
    assert!(word(&environment, "api").starts_with("stopped"), "{environment:#?}");
    assert_eq!(word(&environment, "new"), "stopped not started");

    // Whoever opens it wants all of it.
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    let environment = only(&world);
    assert_eq!(["api", "db", "new"].map(|name| word(&environment, name)), ["running runs"; 3]);
}

#[test]
fn containers_lost_when_the_machine_ends_come_back_after_reload() {
    let compose = r#"
services:
  db: { image: 'alpine:3.20.5', command: sleep 100000, restart: always, stop_signal: KILL }
  backend: { image: 'alpine:3.20.5', command: sleep 100000, stop_signal: KILL }
  proxy: { image: 'alpine:3.20.5', command: sleep 100000, stop_signal: KILL }
  crashed: { image: 'alpine:3.20.5', command: 'sh -c "sleep 2; exit 255"', stop_signal: KILL }
"#;
    let world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    write(&world, "alpine", "/compose.yaml", compose);
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    // Let `crashed` exit 255 on its own, then simulate the machine worker ending
    // before the engine worker during browser shutdown (producing lost exit code 255).
    world.pass(5.0);
    world.simulation.runtime().lose_machine();
    world.pass(1.0);

    let world = with_environments(world.reload());
    write(&world, "alpine", "/compose.yaml", compose);
    let word = |environment: &Value, name: &str| -> String {
        let all = environment["containers"].as_array().unwrap();
        let row = all.iter().find(|row| row["name"] == name).unwrap();
        format!("{} {}", row["state"].as_str().unwrap(), row["text"].as_str().unwrap())
    };
    let first = only(&world);
    assert_eq!(word(&first, "crashed"), "failed ended with code 255");
    assert!(!word(&first, "backend").starts_with("failed"), "{first:#?}");
    assert!(!word(&first, "proxy").starts_with("failed"), "{first:#?}");
    world.pass(60.0);
    let environment = only(&world);
    assert_eq!(word(&environment, "db"), "running runs");
    assert_eq!(word(&environment, "backend"), "running runs");
    assert_eq!(word(&environment, "proxy"), "running runs");
    assert_eq!(word(&environment, "crashed"), "failed ended with code 255");
}

#[test]
fn a_project_that_breaks_the_engine_stays_off_and_says_why() {
    let state = |world: &World| world.get("/containers/alpine-dev/json")["State"].take();
    let mut world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    for _ in 0..4 {
        world = with_environments(world.reload());
        only(&world);
        world.pass(3.0);
        assert_eq!(state(&world)["Running"], true);
    }
    // The engine of the last reload breaks, and the next one as well.
    world = with_environments(world.restart());
    only(&world);
    world.pass(3.0);
    assert_eq!(state(&world)["Running"], true);
    for _ in 0..2 {
        world = with_environments(world.restart());
        only(&world);
        world.pass(60.0);
        assert_eq!(state(&world)["Running"], false);
        let error = state(&world)["Error"].take();
        assert_eq!(error, "stays off, because Cauldron broke twice right after starting it");
    }
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    let world = with_environments(world.restart());
    only(&world);
    world.pass(3.0);
    assert_eq!(state(&world)["Running"], true);
}

/// Why nobody can work in it, without the time.
fn off(world: &World) -> Value {
    let mut off = only(world)["off"].take();
    if let Some(off) = off.as_object_mut() {
        off.remove("since");
    }
    off
}

#[test]
fn says_why_it_is_off_and_stays_off_until_somebody_starts_it() {
    let mut world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    assert_eq!(off(&world), Value::Null);
    let change = |world: &World, what: &str| {
        let (status, answer) =
            world.call("POST", &format!("/containers/alpine-dev/{what}"), Value::Null);
        assert_eq!(status, 204, "{answer}");
        world.pass(1.0);
    };
    let reload = |world: World| {
        let world = with_environments(world.reload());
        only(&world);
        world.pass(3.0);
        world
    };

    change(&world, "stop?t=0");
    assert_eq!(off(&world), json!({ "why": "stopped" }));
    world = reload(world);
    assert_eq!(off(&world), json!({ "why": "stopped" }));

    // What somebody has started with Docker's commands comes back like everything else.
    change(&world, "start");
    assert_eq!(off(&world), Value::Null);
    world = reload(world);
    assert_eq!(off(&world), Value::Null);

    change(&world, "kill");
    assert_eq!(off(&world)["why"], "stopped");
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    assert_eq!(off(&world), Value::Null);

    let (status, _) = world.call("DELETE", "/containers/alpine-dev?force=true", Value::Null);
    assert_eq!(status, 204);
    assert_eq!(off(&world), json!({ "why": "removed" }));
    world = reload(world);
    assert_eq!(off(&world), json!({ "why": "removed" }));
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    assert_eq!(off(&world), Value::Null);
}

#[test]
fn another_name_keeps_the_files_and_the_data() {
    let world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    let compose = "services: { db: { image: 'alpine:3.20.5', command: sleep 100000, stop_signal: KILL, volumes: ['data:/data'] } }\nvolumes: { data: {} }";
    write(&world, "alpine", "/compose.yaml", compose);
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    write(&world, "alpine_data", "/one", "1");

    let error = |to: &str| -> String {
        let request = json!({ "name": "alpine", "to": to });
        let (status, answer) = world.call("POST", "/cauldron/v1/environments/rename", request);
        assert_eq!(status, 400, "{answer}");
        answer["message"].as_str().unwrap().into()
    };
    assert!(error("a b").contains("not a possible name"));
    let _ = world.call("POST", "/volumes/create", json!({ "Name": "tea" }));
    for name in ["tea", "alpine"] {
        assert_eq!(error(name), format!("There is already a {name}. Choose another name."));
    }

    let end = run(&world, "rename", json!({ "name": "alpine", "to": "shop" })).end();
    assert_eq!(end, (0, String::new()));
    world.pass(60.0);
    let environment = only(&world);
    let about = ["name", "was", "folder", "volume", "state"].map(|key| &environment[key]);
    assert_eq!(about, ["shop", "alpine", "/workspaces/shop", "shop", "running"]);
    assert_eq!(rows(&environment["containers"]), ["shop-dev running: runs", "db running: runs"]);
    let mut names = all_volumes(&world);
    names.sort_unstable();
    // The cache of the old one is gone, and this is a new one.
    assert_eq!(names, ["shop", "shop_data", "shop_dev.cache", "tea"]);
    let one =
        world.call("GET", "/cauldron/v1/files/content?volume=shop_data&path=/one", Value::Null);
    assert_eq!(one, (200, json!(1)));
    let projects: Vec<String> = world.engine.projects().iter().map(|it| it.name()).collect();
    assert_eq!(projects, ["shop"]);
}

#[test]
fn what_somebody_has_removed_does_not_come_back() {
    let world = world();
    create(&world, json!({ "image": "alpine:3.20.5" }));
    world.remove("alpine-dev");
    let text = "only its files are left";
    assert_eq!(only(&world)["containers"][0]["text"], text);
    let world = with_environments(world.restart());
    only(&world);
    world.pass(60.0);
    let left = only(&world);
    assert_eq!((&left["container"], &left["operation"]), (&json!(null), &json!(null)));
    assert_eq!(left["containers"][0]["text"], text);

    // Until somebody opens it.
    assert_eq!(run(&world, "open", json!({ "name": "alpine" })).end().0, 0);
    assert_eq!(only(&world)["state"], "running");
}

#[test]
fn opens_an_image_with_files_as_it_is() {
    let world = world();
    let from = json!({ "Image": "alpine:3.20.5", "WorkingDir": "/app" });
    let (_, made) = world.call("POST", "/containers/create?name=app", from);
    let id = made["Id"].as_str().unwrap();
    let path = "/cauldron/v1/files/content?container=app&path=/app/main.py";
    let folder = "/cauldron/v1/files/folder?container=app&path=/app";
    let (status, answer) = world.call("POST", folder, Value::Null);
    assert!(status < 300 || status == 409, "{answer}");
    let pieces = vec![Ok(b"print(1)".to_vec())];
    let request = Request {
        method: "POST".into(),
        path: path.into(),
        headers: BTreeMap::new(),
        body: RequestBody::Stream(stream::iter(pieces).boxed_local()),
        upgrade: false,
    };
    assert!(world.simulation.run(world.engine.request(request)).status < 300);
    world.call("POST", &format!("/commit?container={id}&repo=me/app"), json!({}));
    world.remove("app");

    let environment = create(&world, json!({ "image": "me/app" })).environment();
    assert_eq!((&environment["name"], &environment["folder"]), (&json!("app"), &json!("/app")));
    assert_eq!(read_file(&world, "app-dev", "/app/main.py"), "print(1)");
    assert_eq!(environment["volume"], "app");
}

#[test]
fn takes_the_next_name() {
    let world = world();
    world.create("shop", "true", json!({}));
    let story = create(&world, json!({ "git": SHOP }));
    let environment = story.environment();
    assert_eq!(environment["name"], "shop-2");
    assert_eq!(environment["folder"], "/workspaces/shop-2");
    let message = story.of_type("message").pop().unwrap();
    assert_eq!(message["text"], "There is already a shop, so this one is shop-2");

    let body = json!({ "name": "shop-2", "from": { "image": "alpine:3.20.5" } });
    assert_eq!(run(&world, "create", body).environment()["name"], "shop-3");
    // Two at the same time do not get in each other's way.
    let body = json!({ "name": "both", "from": { "git": SHOP } });
    let two = [begin(&world, "create", body.clone()), begin(&world, "create", body)];
    world.pass(60.0);
    let names = two.map(|story| story.environment()["name"].take());
    assert_eq!(names, ["both", "both-2"]);
}

#[test]
fn takes_over_files_that_are_there() {
    let world = world();
    world.call("POST", "/volumes/create", json!({ "Name": "work" }));
    write(&world, "work", "/index.html", "<h1>Hello</h1>");
    // Its window can open while the image is on its way, and also if the engine stops then.
    begin(&world, "create", json!({ "from": { "volume": "work" } }));
    world.pass(50.0);
    assert_eq!(list(&world)[0]["volume"], "work");
    let world = with_environments(world.restart());
    assert_eq!(list(&world)[0]["volume"], "work");
    let story = run(&world, "open", json!({ "name": "work" }));
    let environment = story.environment();
    assert_eq!((&environment["name"], &environment["volume"]), (&json!("work"), &json!("work")));
    assert_eq!(environment["configuration"], "index.html");
    assert_eq!(read_file(&world, "work-dev", "/workspaces/work/index.html"), "<h1>Hello</h1>");

    // They are not ours, so they stay if something goes wrong.
    let body = json!({ "name": "other", "from": { "volume": "nothing" } });
    let message = world.fails(404, "POST", "/cauldron/v1/environments/create", body);
    assert!(message.contains("nothing"), "{message}");
}

#[test]
fn stops_opens_rebuilds_and_removes() {
    let world = world();
    create(&world, json!({ "git": SHOP }));
    let shop = json!({ "name": "shop" });
    assert_eq!(run(&world, "open", shop.clone()).steps(), Vec::<String>::new());

    assert_eq!(run(&world, "stop", shop.clone()).end(), (0, String::new()));
    let stopped = only(&world);
    assert_eq!(stopped["state"], "exited");
    let story = run(&world, "open", shop.clone());
    let steps = ["containers working: Starting shop-dev", "containers done: shop-dev runs"];
    assert_eq!(story.steps(), steps);
    let opened = story.environment();
    assert_eq!(
        (&opened["state"], &opened["container"]),
        (&json!("running"), &stopped["container"])
    );
    assert!(opened["used"].as_u64() > stopped["used"].as_u64());

    // Another container for the same files.
    write(&world, "shop", "/new.txt", "new");
    let rebuilt = run(&world, "rebuild", shop.clone()).environment();
    assert_ne!(rebuilt["container"], opened["container"]);
    assert_eq!(read_file(&world, "shop-dev", "/workspaces/shop/new.txt"), "new");

    // Somebody has removed the container with `docker rm`.
    world.remove("shop-dev");
    let files = only(&world);
    assert_eq!((&files["container"], &files["state"]), (&json!(null), &json!(null)));
    assert_eq!((&files["volume"], &files["git"]["branch"]), (&json!("shop"), &json!("main")));
    assert_eq!(files["source"], json!({ "git": SHOP }));
    let opened = run(&world, "open", shop.clone()).environment();
    assert_eq!((&opened["state"], &opened["volume"]), (&json!("running"), &json!("shop")));

    assert_eq!(run(&world, "rm", shop).end(), (0, String::new()));
    assert_eq!(only(&world)["container"], json!(null));
    let story = run(&world, "rm", json!({ "name": "shop", "volumes": true }));
    assert_eq!(story.end(), (0, String::new()));
    assert!(list(&world).is_empty());
    assert!(world.names().is_empty() && volumes(&world).is_empty());
}

#[test]
fn sends_a_new_list_after_each_change() {
    let world = world();
    let response = world.send("GET", "/cauldron/v1/environments?stream=1", Value::Null, false);
    let lists = Story(Rc::default());
    let (seen, mut body) = (lists.0.clone(), response.body);
    let task = Box::pin(async move {
        while let Some(Ok(lines)) = body.next().await {
            let lines = lines.split(|byte| *byte == b'\n').filter(|line| !line.is_empty());
            seen.borrow_mut().extend(lines.map(|line| serde_json::from_slice(line).unwrap()));
        }
    });
    wci_core::Host::spawn(&world.simulation.host(), task);
    world.pass(1.0);
    assert_eq!(lists.events(), [json!([])]);
    begin(&world, "create", json!({ "from": { "git": SHOP } }));
    world.pass(60.0);
    let states = |environment: &Value| environment[0]["state"].clone();
    let events = lists.events();
    // It is there from the first moment, so that nobody makes it twice.
    assert_eq!((&events[1][0]["name"], states(&events[1])), (&json!("shop"), json!(null)));
    let last = events.last().unwrap();
    assert_eq!((states(last), &last[0]["operation"]["code"]), (json!("running"), &json!(0)));
    let before = events.len();
    world.post("/containers/shop-dev/stop");
    world.pass(20.0);
    assert!(lists.events().len() > before);
    assert_eq!(states(lists.events().last().unwrap()), "exited");
}

#[test]
fn refuses_what_makes_no_sense() {
    let world = world();
    let fails = |status: u16, command: &str, body: Value| {
        world.fails(status, "POST", &format!("/cauldron/v1/environments/{command}"), body)
    };
    for from in [
        json!({}),
        json!({ "git": SHOP, "image": "alpine" }),
        json!({ "git": "ext::sh -c whoami" }),
        json!({ "git": "--upload-pack=x" }),
        json!({ "git": SHOP, "branch": "--upload-pack=x" }),
        json!({ "image": "alpine", "color": "red" }),
    ] {
        fails(400, "create", json!({ "from": from }));
    }
    let from = json!({ "image": "alpine:3.20.5" });
    let message = fails(400, "create", json!({ "name": "my shop", "from": from }));
    assert!(message.starts_with("my shop is not a possible name."), "{message}");
    for command in ["open", "stop", "rebuild", "rm"] {
        let message = fails(404, command, json!({ "name": "shop" }));
        assert_eq!(message, "There is no environment shop.");
    }
    assert_eq!(world.call("POST", "/cauldron/v1/environments/dance", json!({})).0, 404);
    assert!(list(&world).is_empty() && world.names().is_empty());
}
