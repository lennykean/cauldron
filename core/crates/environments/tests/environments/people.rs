//! Projects that need something from people: one question, and everything else goes on meanwhile.

use crate::own_file::files;
use crate::support::*;
use futures::StreamExt;
use serde_json::{Value, json};
use std::cell::Cell;
use std::rc::Rc;
use wci_core::{Engine, Request};
use wci_stand_ins::SimulationHost;

const OWN: &str = "
dev:
  image: alpine:3.20.5
  run: { web: npm run dev }
needs:
  env: { STRIPE_KEY: Test key from the dashboard }
  files: { ~/.aws: Deploys to the test account, ~/.npmrc: { optional: true } }
services:
  api:
    image: alpine:3.20.5
    command: sleep 1000000
    environment: { KEY: $STRIPE_KEY }
    volumes: ['~/.aws:/root/.aws:ro', '~/.npmrc:/root/.npmrc:ro']
    stop_signal: KILL
  db:
    image: alpine:3.20.5
    command: sleep 1000000
    stop_signal: KILL
";

/// Somebody looks at Cauldron.
struct Page(Engine<SimulationHost>);

impl Page {
    fn open(world: &World) -> Page {
        let page = Page(world.engine.for_page());
        let mut body = page.send(world, "GET", "/questions?stream=1", Value::Null).body;
        world.engine.spawn(async move { while body.next().await.is_some() {} });
        world.pass(0.1);
        page
    }

    fn send(&self, world: &World, method: &str, path: &str, body: Value) -> wci_core::Response {
        let request = Request {
            method: method.into(),
            path: format!("/cauldron/v1/logins{path}"),
            body: body.to_string().into(),
            ..Default::default()
        };
        world.simulation.run(self.0.request(request))
    }

    fn questions(&self, world: &World) -> Vec<Value> {
        let answer = self.send(world, "GET", "/questions", Value::Null);
        let text = String::from_utf8(world.read(answer.body)).unwrap();
        let found: Value = serde_json::from_str(&text).unwrap();
        found.as_array().or(found["questions"].as_array()).unwrap().clone()
    }

    fn answer(&self, world: &World, answer: Value) {
        let id = self.questions(world)[0]["id"].as_str().unwrap().to_string();
        let answer = self.send(world, "POST", &format!("/questions/{id}"), answer);
        assert!(answer.status < 300, "{} {:?}", answer.status, world.read(answer.body));
    }
}

fn write_files(world: &World) {
    write_folder(world);
    write(world, "team", "/.cauldron", OWN);
}

fn write_folder(world: &World) {
    world.run(
        "writer",
        "echo key | tee /root/.aws/credentials",
        json!({ "HostConfig": { "Binds": ["/root/.aws:/root/.aws"] } }),
    );
    world.pass(1.0);
    world.remove("writer");
}

/// The person has a folder `~/.aws`, and there is a project that wants it.
fn project() -> World {
    let world = world();
    world.call("POST", "/volumes/create", json!({ "Name": "team" }));
    write_files(&world);
    world
}

fn begin_project(world: &World) -> Story {
    let story = begin(world, "create", json!({ "from": { "volume": "team" } }));
    world.pass(60.0);
    story
}

fn sources(world: &World, name: &str) -> Vec<String> {
    let mounts = world.inspect(name)["Mounts"].as_array().unwrap().clone();
    mounts.iter().map(|mount| mount["Destination"].as_str().unwrap().into()).collect()
}

const BOTH: &str = r#"[{ "kind": "variable", "name": "STRIPE_KEY", "value": "sk_1" },
    { "kind": "file", "name": "~/.aws" }]"#;

fn both() -> Value {
    json!({ "allow": "project", "needs": serde_json::from_str::<Value>(BOTH).unwrap() })
}

#[test]
fn one_question_and_the_rest_goes_on() {
    let world = project();
    let page = Page::open(&world);
    let story = begin_project(&world);
    let rows = [
        "team-dev running: runs",
        "api waiting: waits for STRIPE_KEY and ~/.aws",
        "db running: runs",
    ];
    assert_eq!(story.rows(), rows, "{:#?}", story.of_type("end"));
    let environment = only(&world);
    assert_eq!(environment["text"], "needs STRIPE_KEY and ~/.aws");
    // Its program could need them, too.
    assert_eq!(environment["start"], json!([]));

    let questions = page.questions(&world);
    assert_eq!(questions.len(), 1, "{questions:#?}");
    let needs = questions[0]["wants"]["needs"].as_array().unwrap().clone();
    let asked = needs.iter().map(|it| {
        let need = &it["need"];
        format!("{} {}: {}", need["name"], need["state"], need["contents"]).replace('"', "")
    });
    let expected =
        ["STRIPE_KEY missing: null", "~/.aws offered: credentials", "~/.npmrc missing: null"];
    assert_eq!(asked.collect::<Vec<_>>(), expected);

    page.answer(&world, both());
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(story.rows().contains(&"api running: runs".into()), "{:#?}", story.rows());
    // What is optional and not there is not mounted.
    assert_eq!(sources(&world, "team-api-1"), ["/root/.aws"]);
    let variables = &world.inspect("team-api-1")["Config"]["Env"];
    assert!(!variables.to_string().contains("sk_1"), "{variables}");
    assert_eq!(
        only(&world)["start"],
        json!([{ "name": "web", "command": "npm run dev", "from": ".cauldron" }])
    );
    assert_eq!(only(&world)["text"], Value::Null);

    // Nobody asks again, also not in the page after a reload: editor/tests has that.
    let story = run(&world, "open", json!({ "name": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(page.questions(&world).is_empty());
}

#[test]
fn dev_service_and_needs_can_request_the_same_folder() {
    let compose = "
services:
  app:
    image: alpine:3.20.5
    volumes: ['~/.aws:/root/.aws:ro']
";
    let own = "
dev: { service: app }
needs:
  files:
    ~/.aws: Deploy
";
    let world = world();
    files(&world, "team", &[("/compose.yaml", compose), ("/.cauldron", own)]);
    write_folder(&world);
    let page = Page::open(&world);
    let story = begin_project(&world);
    page.answer(
        &world,
        json!({ "allow": "project", "needs": [{ "kind": "file", "name": "~/.aws" }] }),
    );
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let check_mount = || {
        let details = world.inspect("team-dev");
        let mounts = details["Mounts"].as_array().unwrap().iter();
        let aws: Vec<_> = mounts.filter(|mount| mount["Destination"] == "/root/.aws").collect();
        assert_eq!(aws.len(), 1, "{details}");
        assert_eq!(aws[0]["RW"], false);
        assert_eq!(read_file(&world, "team-dev", "/root/.aws/credentials"), "key\n");
    };
    check_mount();
    world.post("/containers/team-dev/restart?t=0");
    check_mount();
    assert!(world.simulation.warnings().is_empty());
}

#[test]
fn people_can_start_without_it() {
    let world = project();
    let page = Page::open(&world);
    let story = begin_project(&world);
    page.answer(&world, json!({ "allow": "project", "needs": [] }));
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(story.rows().contains(&"api running: runs".into()), "{:#?}", story.rows());
    assert!(sources(&world, "team-api-1").is_empty());
    let needs = only(&world)["needs"].as_array().unwrap().clone();
    let states: Vec<&Value> = needs.iter().map(|need| &need["state"]).collect();
    assert_eq!(states, ["skipped", "skipped", "missing"]);
    // This stays as it is.
    let story = run(&world, "open", json!({ "name": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(page.questions(&world).is_empty());
}

#[test]
fn people_can_say_not_now() {
    let world = project();
    let page = Page::open(&world);
    let story = begin_project(&world);
    page.answer(&world, json!({ "allow": "no" }));
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let row = "api stopped: needs STRIPE_KEY and ~/.aws".to_string();
    assert!(story.rows().contains(&row), "{:#?}", story.rows());
    assert!(rows(&only(&world)["containers"]).contains(&row));

    // Whoever starts it gets the question again.
    let story = begin(&world, "open", json!({ "name": "team", "containers": ["api"] }));
    world.pass(5.0);
    page.answer(&world, both());
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(sources(&world, "team-api-1"), ["/root/.aws"]);
}

/// What `docker compose up` in the project does. Returns everything that it says.
fn compose_up(world: &World) -> String {
    let id = world.inspect("team-dev")["Id"].as_str().unwrap().to_owned();
    let project = json!({
        "container": id, "folder": "/workspaces/team", "environment": { "HOME": "/root" },
    });
    let request = Request {
        method: "POST".into(),
        path: "/cauldron/v1/projects/up".into(),
        body: json!({ "project": project, "services": ["api"], "detach": true }).to_string().into(),
        ..Default::default()
    };
    let engine = world.engine.for_container(&id).unwrap();
    let answer = world.simulation.run(engine.request(request));
    String::from_utf8(world.read(answer.body)).unwrap()
}

#[test]
fn compose_in_the_project_knows_what_it_does_without() {
    let world = project();
    let page = Page::open(&world);
    begin_project(&world);
    page.answer(&world, json!({ "allow": "no" }));
    world.pass(60.0);
    let said = compose_up(&world);
    let expected = "the project does not have ~/.aws yet. Start api with its button in Cauldron";
    assert!(said.contains(expected), "{said}");

    begin(&world, "open", json!({ "name": "team", "containers": ["api"] }));
    world.pass(5.0);
    page.answer(&world, json!({ "allow": "project", "needs": [] }));
    world.pass(60.0);
    world.remove("team-api-1");
    let said = compose_up(&world);
    assert!(said.contains("~/.aws is not mounted, because the project does without it"), "{said}");
    assert!(sources(&world, "team-api-1").is_empty(), "{said}");
}

#[test]
fn a_value_in_a_file_is_an_answer_too() {
    let world = project();
    let page = Page::open(&world);
    let story = begin_project(&world);
    let first = &page.questions(&world)[0];
    write(&world, "team", "/.env", "STRIPE_KEY=sk_file\n");
    world.pass(5.0);
    let next = &page.questions(&world)[0];
    assert_ne!(first["id"], next["id"]);
    assert!(first["wants"]["form"].is_string());
    assert_eq!(first["wants"]["form"], next["wants"]["form"]);
    let needs = &next["wants"]["needs"];
    assert!(!needs.to_string().contains("STRIPE_KEY"), "{needs:#}");
    page.answer(
        &world,
        json!({ "allow": "project", "needs": [{ "kind": "file", "name": "~/.aws" }] }),
    );
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let variables = world.inspect("team-api-1")["Config"]["Env"].to_string();
    assert!(variables.contains("KEY=sk_file"), "{variables}");
}

#[test]
fn a_question_stays_while_somebody_answers_it() {
    let world = world();
    world.call("POST", "/volumes/create", json!({ "Name": "team" }));
    write(&world, "team", "/.cauldron", OWN);
    let page = Page::open(&world);
    let story = begin_project(&world);
    let question = page.questions(&world)[0]["id"].clone();
    // The page does this first, with the files that somebody has chosen.
    write_folder(&world);
    world.pass(30.0);
    assert_eq!(page.questions(&world)[0]["id"], question);
    page.answer(&world, both());
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
}

#[test]
fn a_question_comes_back_after_a_reload() {
    let world = project();
    let page = Page::open(&world);
    begin_project(&world);
    drop(page);
    // Twice, because the second time the engine itself has opened the project.
    let mut world = world;
    for _ in 0..2 {
        world = with_environments(world.restart());
        // The stand-in forgets the files of volumes.
        write_files(&world);
        list(&world);
        let page = Page::open(&world);
        world.pass(60.0);
        let questions = page.questions(&world);
        assert_eq!(questions.len(), 1, "{questions:#?}");
        let rows = rows(&only(&world)["containers"]);
        let expected = ["team-dev running: runs", "api waiting: waits for STRIPE_KEY and ~/.aws"];
        assert_eq!(rows[..2], expected);
    }
}

#[test]
fn a_name_without_a_dollar_uses_a_variable_too() {
    for uses in [
        "environment: [STRIPE_KEY]",
        "environment: { STRIPE_KEY: }",
        "build: { context: ., args: [STRIPE_KEY] }",
        "secrets: [key]",
        "configs: [key]",
    ] {
        let world = project();
        let image = if uses.contains("build") { "" } else { "image: alpine:3.20.5" };
        let own = format!(
            "
needs:
  env: {{ STRIPE_KEY: Test key }}
secrets: {{ key: {{ environment: STRIPE_KEY }} }}
configs: {{ key: {{ environment: STRIPE_KEY }} }}
services:
  api:
    {image}
    {uses}
    command: sleep 1000000
  db:
    image: alpine:3.20.5
    command: sleep 1000000
"
        );
        write(&world, "team", "/.cauldron", &own);
        write(&world, "team", "/Dockerfile", "FROM alpine:3.20.5\nARG STRIPE_KEY\n");
        let _page = Page::open(&world);
        let story = begin_project(&world);
        let rows = story.rows();
        assert!(
            rows.iter().any(|row| row == "api waiting: waits for STRIPE_KEY"),
            "{uses}: {rows:?}"
        );
        assert!(rows.iter().any(|row| row == "db running: runs"), "{uses}: {rows:?}");
    }
}

/// The person clicks on Give It… on the page of a project.
fn ask(world: &World, need: &str) -> Rc<Cell<u16>> {
    let request = Request {
        method: "POST".into(),
        path: "/cauldron/v1/environments/ask".into(),
        body: json!({ "name": "team", "need": need }).to_string().into(),
        ..Default::default()
    };
    let (engine, answer) = (world.engine.clone(), Rc::new(Cell::new(0)));
    let status = answer.clone();
    world.engine.spawn(async move { status.set(engine.request(request).await.status) });
    world.pass(1.0);
    answer
}

/// What a project only could use, or what somebody has left out, they can give later.
#[test]
fn somebody_gives_it_later() {
    let world = project();
    let page = Page::open(&world);
    begin_project(&world);
    page.answer(&world, json!({ "allow": "project", "needs": [] }));
    world.pass(60.0);
    assert_eq!(rows(&only(&world)["containers"])[1], "api running: runs");
    let state = |world: &World, name: &str| {
        let needs = only(world)["needs"].as_array().unwrap().clone();
        needs.iter().find(|need| need["name"] == name).unwrap()["state"].clone()
    };
    assert_eq!(
        (state(&world, "STRIPE_KEY"), state(&world, "~/.npmrc")),
        (json!("skipped"), json!("missing"))
    );

    let ask = |need: &str| ask(&world, need);
    assert_eq!(ask("HOME_KEY").get(), 404);
    let answer = ask("STRIPE_KEY");
    let asked = page.questions(&world)[0]["wants"]["needs"].clone();
    assert_eq!(
        (asked.as_array().unwrap().len(), &asked[0]["need"]["from"]),
        (1, &json!(".cauldron"))
    );
    page.answer(&world, json!({ "allow": "no" }));
    world.pass(1.0);
    assert_eq!((answer.get(), state(&world, "STRIPE_KEY")), (403, json!("skipped")));

    let answer = ask("STRIPE_KEY");
    let value = json!([{ "kind": "variable", "name": "STRIPE_KEY", "value": "sk_1" }]);
    page.answer(&world, json!({ "allow": "project", "needs": value }));
    world.pass(1.0);
    assert_eq!((answer.get(), state(&world, "STRIPE_KEY")), (200, json!("allowed")));
    assert!(page.questions(&world).is_empty());
    let answer = ask("~/.aws");
    let folder = json!([{ "kind": "file", "name": "~/.aws" }]);
    page.answer(&world, json!({ "allow": "project", "needs": folder }));
    world.pass(1.0);
    assert_eq!(answer.get(), 200);
    // What runs goes on as it is. When somebody starts it again, it has the folder.
    assert_eq!(run(&world, "open", json!({ "name": "team" })).end().0, 0);
    assert!(sources(&world, "team-api-1").is_empty());
    let again = json!({ "name": "team", "containers": ["api"] });
    assert_eq!(run(&world, "open", again).end().0, 0);
    assert_eq!(sources(&world, "team-api-1"), ["/root/.aws"]);
}

/// `devcontainer.json` takes it from the PC of whoever opens it. A browser has none, so the person can
/// give it, and is not asked before that.
#[test]
fn what_devcontainer_json_takes_from_the_pc_is_optional() {
    const FILE: &str = r#"{
        "image": "alpine:3.20.5",
        "containerEnv": { "GH_TOKEN": "${localEnv:GITHUB_TOKEN}" },
        "mounts": ["source=${localEnv:HOME}/.aws,target=/aws,type=bind,readonly"],
    }"#;
    let world = world();
    files(&world, "team", &[("/.devcontainer/devcontainer.json", FILE)]);
    write_folder(&world);
    let page = Page::open(&world);
    let story = begin_project(&world);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(page.questions(&world).is_empty());
    let environment = only(&world);
    assert_eq!(environment["leftOut"], Value::Null);
    let needs = environment["needs"].as_array().unwrap().clone();
    let needs: Vec<String> = needs
        .iter()
        .map(|it| format!("{} {} {} {}", it["name"], it["state"], it["isOptional"], it["from"]))
        .map(|text| text.replace('"', ""))
        .collect();
    let from = ".devcontainer/devcontainer.json";
    let expected =
        [format!("GITHUB_TOKEN missing true {from}"), format!("~/.aws offered true {from}")];
    assert_eq!(needs, expected);

    let answers = [
        json!({ "kind": "variable", "name": "GITHUB_TOKEN", "value": "gh_1" }),
        json!({ "kind": "file", "name": "~/.aws" }),
    ];
    for gift in answers {
        let need = gift["name"].as_str().unwrap().to_owned();
        let answer = ask(&world, &need);
        page.answer(&world, json!({ "allow": "project", "needs": [gift] }));
        world.pass(1.0);
        assert_eq!(answer.get(), 200, "{need}");
    }
    // The programs that start from now on have both, see `wci-core/tests/needs.rs`.
    let config = world.inspect("team-dev")["Config"].take();
    let variables = config["Env"].as_array().unwrap();
    assert!(variables.contains(&json!("GH_TOKEN=${cauldron:GITHUB_TOKEN}")), "{variables:?}");
    assert!(sources(&world, "team-dev").contains(&"/aws".to_owned()));
    let settings = world.inspect("team-dev").to_string();
    assert!(!settings.contains("gh_1"), "{settings}");
}

/// As the page does it: a folder without files, then the files, then a start.
#[test]
fn somebody_who_only_runs_it_is_asked_as_well() {
    const ONLY_RUN: &str = "
dev:
  image: alpine:3.20.5
needs:
  env: { SHOP_KEY: Any word will do }
services:
  shop:
    image: alpine:3.20.5
    command: sh -c 'echo $$SHOP_KEY; sleep 1000000'
    environment: [SHOP_KEY]
  mail:
    image: alpine:3.20.5
    command: sleep 1000000
    start: on-demand
";
    for containers in [json!([]), json!(["shop"])] {
        let world = world();
        let page = Page::open(&world);
        let from = json!({ "from": { "folder": "shop" }, "runsOnly": true });
        assert_eq!(run(&world, "create", from).end().0, 0);
        write(&world, "shop", "/.cauldron", ONLY_RUN);
        let story = begin(&world, "open", json!({ "name": "shop", "containers": containers }));
        world.pass(60.0);
        assert_eq!(page.questions(&world).len(), 1, "{containers}: {:?}", story.events());
        let need = json!([{ "kind": "variable", "name": "SHOP_KEY", "value": "owl" }]);
        page.answer(&world, json!({ "allow": "project", "needs": need }));
        world.pass(60.0);
        assert_eq!(rows(&only(&world)["containers"])[0], "shop running: runs", "{containers}");
        // What it is stands nowhere that a container could read.
        let env = world.inspect("shop-shop-1")["Config"]["Env"].to_string();
        assert!(env.contains("SHOP_KEY=${cauldron:SHOP_KEY}"), "{containers}: {env}");
    }
}

/// A project waits for one value, and somebody presses Give It for the same value on Access.
#[test]
fn the_same_thing_is_asked_once() {
    let world = world();
    world.call("POST", "/volumes/create", json!({ "Name": "team" }));
    write(
        &world,
        "team",
        "/.cauldron",
        "
dev:
  image: alpine:3.20.5
needs:
  env: { STRIPE_KEY: Test key from the dashboard }
services:
  api:
    image: alpine:3.20.5
    command: sleep 1000000
    environment: { KEY: $STRIPE_KEY }
    stop_signal: KILL
",
    );
    let page = Page::open(&world);
    let story = begin_project(&world);
    let status = ask(&world, "STRIPE_KEY");
    world.pass(3.0);
    let open = page.questions(&world);
    assert_eq!(open.len(), 1);
    assert_eq!(open[0]["behind"], 0);
    page.answer(
        &world,
        json!({ "allow": "project", "needs": [{ "kind": "variable", "name": "STRIPE_KEY", "value": "sk_1" }] }),
    );
    world.pass(60.0);
    assert_eq!(story.end().0, 0);
    assert_eq!(status.get(), 200);
    assert!(page.questions(&world).is_empty(), "it is asked again after the answer");
}
