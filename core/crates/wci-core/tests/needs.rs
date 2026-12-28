//! What a project says that it needs from people: one question for all of it, and containers that then
//! have it. No setting of a container has a value in it. `docs/logins.md` has the rules.

mod common;

use common::World;
use futures::StreamExt;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;
use wci_api::environments::{Need, NeedKind, NeedState};
use wci_core::host::RuntimeError;
use wci_core::{Engine, Project};
use wci_stand_ins::SimulationHost;

fn need(kind: NeedKind, name: &str) -> Need {
    Need { kind, name: name.into(), why: "Test key".into(), ..Need::default() }
}

/// `STRIPE_KEY`, `~/.aws`, and `DSN`, which is not important.
fn needs() -> Vec<Need> {
    let dsn = Need { is_optional: true, ..need(NeedKind::Variable, "DSN") };
    vec![need(NeedKind::Variable, "STRIPE_KEY"), need(NeedKind::File, "~/.aws"), dsn]
}

fn look(world: &World, project: &Project) -> Vec<(String, NeedState)> {
    let mut needs = needs();
    world.simulation.run(world.engine.look_for(&project.id, &mut needs));
    needs.into_iter().map(|need| (need.name, need.state)).collect()
}

fn call(world: &World, engine: &Engine<SimulationHost>, path: &str, body: Value) -> (u16, Value) {
    let method = if body.is_null() { "GET" } else { "POST" };
    let request = wci_core::Request {
        method: method.into(),
        path: format!("/cauldron/v1/logins{path}"),
        body: body.to_string().into(),
        ..Default::default()
    };
    let response = world.simulation.run(engine.request(request));
    let text = String::from_utf8(world.read(response.body)).unwrap();
    (response.status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

/// Somebody looks at Cauldron.
fn open_page(world: &World) -> Engine<SimulationHost> {
    let page = world.engine.for_page();
    let request = wci_core::Request {
        method: "GET".into(),
        path: "/cauldron/v1/logins/questions?stream=1".into(),
        ..Default::default()
    };
    let mut body = world.simulation.run(page.request(request)).body;
    world.engine.spawn(async move { while body.next().await.is_some() {} });
    world.pass(0.1);
    page
}

type Asked = Rc<RefCell<Option<Result<(), String>>>>;

fn ask(world: &World, project: &Rc<Project>) -> Asked {
    let asked = Asked::default();
    let (engine, project, answer) = (world.engine.clone(), project.clone(), asked.clone());
    world.engine.spawn(async move {
        let mut needs = needs();
        engine.look_for(&project.id, &mut needs).await;
        let result = engine.ask_for_needs(&project, &needs, None).await;
        *answer.borrow_mut() = Some(result.map_err(|error| error.message));
    });
    world.pass(0.1);
    asked
}

impl World {
    /// Runs a program in a container, and returns its output.
    fn exec(&self, name: &str, command: &[&str]) -> String {
        let body = json!({ "Cmd": command, "AttachStdout": true });
        let (_, answer) = self.call("POST", &format!("/containers/{name}/exec"), body);
        let path = format!("/exec/{}/start", answer["Id"].as_str().unwrap());
        let terminal = self.connect(&path, json!({ "Tty": false }));
        self.pass(0.1);
        let output = terminal.output.borrow();
        common::show_streams(&output.bytes).replace("out: ", "")
    }

    /// The person has a file in the home folder.
    fn write(&self, file: &str, text: &str) {
        let folder = file.rsplit_once('/').unwrap().0;
        let binds = json!({ "HostConfig": { "Binds": [format!("{folder}:{folder}")] } });
        self.run("writer", &format!("echo {text} | tee {file}"), binds);
        self.pass(1.0);
        self.remove("writer");
    }
}

/// Starts a container of a project, as Cauldron does it for an environment.
fn start(world: &mut World, project: &Rc<Project>, name: &str, command: &str, settings: Value) {
    let engine = world.engine.for_environment(project);
    world.act_as(engine, |world| world.run(name, command, settings));
}

const PLACE: &str = "STRIPE_KEY=${cauldron:STRIPE_KEY}";

#[test]
fn one_question_for_everything() {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    let missing = "Nobody could be asked for STRIPE_KEY (Test key), ~/.aws (Test key): no window of \
                   Cauldron is open.";
    assert_eq!(ask(&world, &shop).take(), Some(Err(missing.into())));

    world.write("/root/.aws/credentials", "key-1");
    world.write("/root/.aws/config", "region");
    let (_, other) = call(
        &world,
        &world.engine.for_page(),
        "",
        json!({"kind": "variable", "name": "DSN", "secret": "d"}),
    );
    let page = open_page(&world);
    let asked = ask(&world, &shop);
    assert_eq!(*asked.borrow(), None, "it waits");
    let question = call(&world, &page, "/questions", Value::Null).1[0].clone();
    assert_eq!(question["asker"]["project"]["name"], "shop");
    let wants = &question["wants"]["needs"];
    let state = |at: usize| (&wants[at]["need"]["name"], &wants[at]["need"]["state"]);
    assert_eq!(state(0), (&json!("STRIPE_KEY"), &json!("missing")));
    assert_eq!(state(1), (&json!("~/.aws"), &json!("offered")));
    assert_eq!(wants[1]["need"]["contents"], "config, credentials");
    assert_eq!(state(2), (&json!("DSN"), &json!("offered")));
    assert_eq!(wants[2]["offers"][0]["id"], other["id"]);

    // Nothing counts if a part of it is wrong.
    let path = format!("/questions/{}", question["id"].as_str().unwrap());
    let key = json!({ "kind": "variable", "name": "STRIPE_KEY", "value": "sk_1" });
    let stranger = json!({ "kind": "variable", "name": "GITHUB_TOKEN" });
    let answer = json!({ "allow": "project", "needs": [key, stranger] });
    assert_eq!(call(&world, &page, &path, answer).0, 400);
    assert_eq!(look(&world, &shop)[0].1, NeedState::Missing);

    let aws = json!({ "kind": "file", "name": "~/.aws" });
    let answer = json!({ "allow": "project", "needs": [key, aws] });
    assert_eq!(call(&world, &world.engine, &path, answer.clone()).0, 403, "only the page can");
    assert_eq!(call(&world, &page, &path, answer).0, 200);
    world.pass(0.1);
    assert_eq!(asked.take(), Some(Ok(())));
    let states: Vec<NeedState> = look(&world, &shop).into_iter().map(|(_, state)| state).collect();
    assert_eq!(states, [NeedState::Allowed, NeedState::Allowed, NeedState::Offered]);

    // Another project has to ask, and what it says does not change the value of the first one.
    let blog = world.engine.create_project("blog").unwrap();
    assert_eq!(look(&world, &blog)[0].1, NeedState::Offered);
    let asked = ask(&world, &blog);
    let question = call(&world, &page, "/questions", Value::Null).1[0].clone();
    let path = format!("/questions/{}", question["id"].as_str().unwrap());
    let key = json!({ "kind": "variable", "name": "STRIPE_KEY", "value": "sk_2" });
    call(&world, &page, &path, json!({ "allow": "project", "needs": [key] }));
    world.pass(0.1);
    assert_eq!(asked.take(), Some(Ok(())));
    for (project, value) in [(&shop, "sk_1"), (&blog, "sk_2")] {
        let name = format!("{}-api", project.name());
        start(&mut world, project, &name, "env", json!({ "Env": [PLACE] }));
        world.pass(1.0);
        assert!(world.logs(&name, "").contains(&format!("STRIPE_KEY={value}\n")), "{name}");
    }
}

/// Lets a project have a variable, as somebody does it in the list.
fn give(world: &World, project: &Project, login: Value) -> String {
    let (status, login) = call(world, &world.engine.for_page(), "", login);
    assert_eq!(status, 201, "{login}");
    let id = login["id"].as_str().unwrap().to_owned();
    let change = json!({ "project": project.id, "gives": true });
    let page = world.engine.for_page();
    assert_eq!(call(world, &page, &format!("/{id}/allow"), change).0, 204);
    world.pass(0.1);
    id
}

#[test]
fn values_come_when_a_program_starts() {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    let url = "URL=redis://:${cauldron:STRIPE_KEY}@cache";
    let settings = json!({ "Env": [PLACE, url, "DSN"] });
    start(&mut world, &shop, "api", "sleep 1000", settings);
    let dev = json!({ "Labels": { "cauldron.environment": "shop" } });
    start(&mut world, &shop, "shop-dev", "sleep 1000", dev);
    let env = |container: &str| world.exec(container, &["env"]);
    assert!(!env("api").contains("STRIPE_KEY"), "{}", env("api"));
    assert!(env("api").contains("URL=redis://:@cache\n"));

    let key = json!({ "kind": "variable", "name": "STRIPE_KEY", "secret": "sk_1" });
    let id = give(&world, &shop, key);
    let setting = json!({
        "kind": "variable", "name": "EDITOR", "secret": "vim", "isPublic": true
    });
    call(&world, &world.engine.for_page(), "", setting);
    assert!(env("api").contains("STRIPE_KEY=sk_1\nURL=redis://:sk_1@cache\n"), "{}", env("api"));
    assert!(!env("api").contains("EDITOR"), "only the container to work in has everything");
    assert!(env("shop-dev").contains("STRIPE_KEY=sk_1\n"), "{}", env("shop-dev"));
    assert!(env("shop-dev").contains("EDITOR=vim\n"));
    // Nobody finds the value in what Docker says.
    let all = [
        world.inspect("api"),
        world.get("/containers/json?all=1"),
        world.call("POST", "/commit?container=api&repo=copy", Value::Null).1,
        world.get("/images/copy/json"),
        world.get("/cauldron/v1/logins"),
    ];
    for answer in all {
        assert!(!answer.to_string().contains("sk_1"), "{answer}");
    }

    // A container of nobody, with the same image.
    world.run("stranger", "sleep 1000", json!({ "Image": "copy", "Env": [PLACE] }));
    assert!(!env("stranger").contains("sk_1"));
    // The person has asked for it by its name.
    world.run("own", "sleep 1000", json!({ "Env": ["STRIPE_KEY"] }));
    assert!(env("own").contains("STRIPE_KEY=sk_1\n"), "{}", env("own"));

    let page = world.engine.for_page();
    let change = json!({ "project": shop.id });
    assert_eq!(call(&world, &page, &format!("/{id}/forbid"), change).0, 204);
    assert!(!env("api").contains("sk_1") && !env("shop-dev").contains("sk_1"));
}

/// The second one is there within the ten minutes in which the first one is not noted again.
#[test]
fn each_project_has_its_own_last_use() {
    let mut world = World::new();
    for name in ["shop", "blog"] {
        let project = world.engine.create_project(name).unwrap();
        let variable = json!({ "kind": "variable", "name": "STRIPE_KEY", "secret": "sk_1" });
        give(&world, &project, variable);
        let settings = json!({ "Env": ["STRIPE_KEY"] });
        start(&mut world, &project, &format!("{name}-dev"), "sleep 1000", settings);
    }
    let login = &world.get("/cauldron/v1/logins")["logins"][0];
    let by = |i: usize| login["permissions"][i]["used"]["asker"]["container"].clone();
    assert_eq!([by(0), by(1)], [json!("shop-dev"), json!("blog-dev")]);
}

#[test]
fn files_come_as_soon_as_somebody_allows_them() {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    world.write("/root/.aws/credentials", "key-1");
    let files = json!([
        { "name": "~/.aws", "write": false },
        { "name": "~/.npmrc", "to": "/etc/npmrc", "write": false },
    ]);
    let settings = json!({ "Labels": { "cauldron.files": files.to_string() } });
    start(&mut world, &shop, "shop-dev", "sleep 1000", settings);
    let read = |world: &World| world.exec("shop-dev", &["cat", "/root/.aws/credentials"]);
    assert!(!read(&world).contains("key-1"));

    // The project cannot take them itself.
    let engine = world.engine.for_project(&shop);
    let mount = |world: &mut World, bind: &str| {
        let body = json!({ "Image": common::IMAGE, "HostConfig": { "Binds": [bind] } });
        world.act_as(engine.clone(), |world| world.call("POST", "/containers/create", body).0)
    };
    assert_eq!(mount(&mut world, "/root/.aws:/x:ro"), 403);

    let id = give(&world, &shop, json!({ "kind": "file", "name": "~/.aws" }));
    assert_eq!(read(&world), "key-1\n", "without a new start");
    let file = &world.get("/cauldron/v1/logins")["logins"][0];
    assert_eq!(file["used"]["asker"]["container"], "shop-dev");
    assert!(!file["permissions"][0]["used"].is_null());
    assert_eq!(mount(&mut world, "/root/.aws:/x:ro"), 201, "somebody has allowed it");
    assert_eq!(mount(&mut world, "/root/.aws:/x"), 403, "only to read it");

    world.post("/containers/shop-dev/restart?t=0");
    assert_eq!(read(&world), "key-1\n");
    let change = json!({ "project": shop.id });
    let page = world.engine.for_page();
    assert_eq!(call(&world, &page, &format!("/{id}/forbid"), change).0, 204);
    world.pass(0.1);
    assert!(!read(&world).contains("key-1"));
}

fn nested_files() -> (World, Rc<Project>) {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    world.write("/root/settings/profile", "blue");
    let files = json!([
        { "name": "~/settings", "to": "/config" },
        { "name": "~/settings/profile", "to": "/config/active" },
    ]);
    let settings = json!({ "Labels": { "cauldron.files": files.to_string() } });
    start(&mut world, &shop, "dev", "sleep 1000", settings);
    (world, shop)
}

fn change_file(world: &World, shop: &Project, id: &str, action: &str) {
    let change = json!({ "project": shop.id, "gives": true });
    let page = world.engine.for_page();
    assert_eq!(call(world, &page, &format!("/{id}/{action}"), change).0, 204);
    world.pass(0.1);
}

#[test]
fn nested_home_mounts_come_off_inside_first() {
    let (world, shop) = nested_files();
    let id = give(&world, &shop, json!({ "kind": "file", "name": "~/settings" }));
    let runtime = world.simulation.runtime();
    let before = runtime.calls().len();
    change_file(&world, &shop, &id, "forbid");
    assert_eq!(&runtime.calls()[before..], ["unmount /config/active", "unmount /config"]);
    assert_eq!(world.inspect("dev")["Mounts"], json!([]));
}

#[test]
fn nested_home_mounts_keep_an_independent_child() {
    let (world, shop) = nested_files();
    give(&world, &shop, json!({ "kind": "file", "name": "~/settings/profile" }));
    let runtime = world.simulation.runtime();
    let before = runtime.calls().len();
    let id = give(&world, &shop, json!({ "kind": "file", "name": "~/settings" }));
    change_file(&world, &shop, &id, "forbid");
    assert_eq!(
        &runtime.calls()[before..],
        [
            "unmount /config/active",
            "mount /config",
            "mount /config/active",
            "unmount /config/active",
            "unmount /config",
            "mount /config/active",
        ]
    );
    assert_eq!(world.exec("dev", &["cat", "/config/active"]), "blue\n");
    assert!(!world.exec("dev", &["cat", "/config/profile"]).contains("blue"));
}

#[test]
fn nested_home_mounts_restore_a_child_after_a_failed_parent_change() {
    for adding in [true, false] {
        let (world, shop) = nested_files();
        give(&world, &shop, json!({ "kind": "file", "name": "~/settings/profile" }));
        let parent = || give(&world, &shop, json!({ "kind": "file", "name": "~/settings" }));
        let runtime = world.simulation.runtime();
        let fail = || runtime.fail_after(1, RuntimeError::Failed("busy".into()));
        let id = if adding {
            fail();
            parent()
        } else {
            let id = parent();
            fail();
            change_file(&world, &shop, &id, "forbid");
            id
        };
        assert!(world.simulation.warnings().iter().any(|warning| warning.contains("busy")));
        assert_eq!(world.exec("dev", &["cat", "/config/active"]), "blue\n", "adding={adding}");
        let mounts = world.inspect("dev")["Mounts"].take();
        assert!(mounts.as_array().unwrap().iter().any(|it| it["Destination"] == "/config/active"));
        change_file(&world, &shop, &id, if adding { "allow" } else { "forbid" });
        assert!(world.simulation.warnings().is_empty());
        assert_eq!(world.exec("dev", &["cat", "/config/active"]), "blue\n");
        assert_eq!(world.exec("dev", &["cat", "/config/profile"]).contains("blue"), adding);
    }
}

#[test]
fn nested_home_mounts_report_both_parent_and_child_failures() {
    let (world, shop) = nested_files();
    give(&world, &shop, json!({ "kind": "file", "name": "~/settings/profile" }));
    let runtime = world.simulation.runtime();
    runtime.fail_after(1, RuntimeError::Failed("parent busy".into()));
    runtime.fail_after(2, RuntimeError::Failed("child busy".into()));
    let id = give(&world, &shop, json!({ "kind": "file", "name": "~/settings" }));
    let warnings = world.simulation.warnings().join(" ");
    assert!(warnings.contains("parent busy") && warnings.contains("child busy"), "{warnings}");
    assert_eq!(world.inspect("dev")["Mounts"], json!([]));
    change_file(&world, &shop, &id, "allow");
    assert_eq!(world.exec("dev", &["cat", "/config/active"]), "blue\n");
    assert_eq!(world.exec("dev", &["cat", "/config/profile"]), "blue\n");
}

#[test]
fn nested_home_mounts_can_resume_after_a_partial_failure() {
    let (world, shop) = nested_files();
    let runtime = world.simulation.runtime();
    let fail_second = || runtime.fail_after(1, RuntimeError::Failed("busy".into()));
    let check_parent_only = || {
        assert!(world.simulation.warnings().iter().any(|warning| warning.contains("busy")));
        let mounts = world.inspect("dev")["Mounts"].take();
        assert_eq!(mounts.as_array().unwrap().len(), 1, "{mounts}");
        assert_eq!(mounts[0]["Destination"], "/config");
        assert_eq!(world.exec("dev", &["cat", "/config/profile"]), "blue\n");
        assert!(!world.exec("dev", &["cat", "/config/active"]).contains("blue"));
    };

    fail_second();
    let id = give(&world, &shop, json!({ "kind": "file", "name": "~/settings" }));
    check_parent_only();
    change_file(&world, &shop, &id, "allow");
    assert_eq!(world.exec("dev", &["cat", "/config/active"]), "blue\n");

    fail_second();
    change_file(&world, &shop, &id, "forbid");
    check_parent_only();
    change_file(&world, &shop, &id, "forbid");
    assert!(world.simulation.warnings().is_empty());
    assert_eq!(world.inspect("dev")["Mounts"], json!([]));
    assert!(!world.exec("dev", &["cat", "/config/profile"]).contains("blue"));
}

fn public_text_files() -> World {
    let world = World::new();
    for (name, text) in [("/root/first.txt", "one"), ("/root/second.txt", "two")] {
        world.write(name, text);
        let file = json!({ "kind": "file", "name": name, "isPublic": true });
        assert_eq!(world.call_as_page("POST", "/cauldron/v1/logins", file).0, 201);
    }
    world
}

fn home_bindings() -> (World, Value) {
    let mut world = public_text_files();
    let project = world.engine.create_project("shop").unwrap();
    world.engine = world.engine.for_environment(&project);
    let home = json!({ "variables": [], "bindings": [
        { "source": "~/first.txt", "target": "~/.alpha", "readOnly": true },
        { "source": "~/second.txt", "target": "/root/.alpha", "readOnly": true }
    ]});
    let labels =
        json!({ "cauldron.environment": "shop", "cauldron.environment.home": home.to_string() });
    (world, labels)
}

fn check_duplicate_mount(world: &World, id: &str, target: &str) {
    let (status, response) = world.call("POST", "/containers/dev/start", Value::Null);
    assert_eq!(
        status,
        400,
        "{response} {:?}, read {target} = {:?}",
        world.simulation.runtime().spec(id).unwrap().mounts,
        (status == 204).then(|| world.exec("dev", &["cat", target]))
    );
    assert_eq!(response["message"], format!("Duplicate Home mount at {target}."));
}

#[test]
fn home_bindings_cannot_share_a_resolved_target() {
    let (world, labels) = home_bindings();
    let id = world.create("dev", "sleep 100", json!({ "Labels": labels }));
    check_duplicate_mount(&world, &id, "/root/.alpha");
}

fn run_bindings(target: &str) -> Value {
    // Run sends explicit mounts in cauldron.files, without any environment labels.
    let files = json!([
        { "name": "~/first.txt", "to": "~/.alpha", "write": false },
        { "name": "~/second.txt", "to": target, "write": false }
    ]);
    json!({ "cauldron.files": files.to_string() })
}

#[test]
fn home_bindings_in_standalone_run() {
    let world = public_text_files();
    let labels = run_bindings("/root/.alpha");
    world.run("app", "sleep 100", json!({ "Labels": labels, "User": "app" }));
    assert_eq!(world.exec("app", &["cat", "/home/.alpha", "/root/.alpha"]), "one\ntwo\n");
    let id = world.create("dev", "sleep 100", json!({ "Labels": labels }));
    check_duplicate_mount(&world, &id, "/root/.alpha");
}

#[test]
fn conflicting_project_mounts_and_duplicate_run_mounts_are_rejected() {
    for (standalone, name, write) in
        [(false, "~/second.txt", false), (false, "~/first.txt", true), (true, "~/first.txt", false)]
    {
        let mut world = public_text_files();
        let files = json!([
            { "name": "~/first.txt" },
            { "name": name, "to": "/root/first.txt", "write": write }
        ]);
        let mut labels = json!({ "cauldron.files": files.to_string() });
        if !standalone {
            let project = world.engine.create_project("shop").unwrap();
            world.engine = world.engine.for_environment(&project);
            labels["cauldron.environment"] = "shop".into();
            labels["cauldron.environment.configuration"] = ".cauldron".into();
        }
        let id = world.create("dev", "sleep 100", json!({ "Labels": labels }));
        check_duplicate_mount(&world, &id, "/root/first.txt");
    }
}

fn check_home_ending_in_slash(home: &str, target: &str) {
    let world = public_text_files();
    let settings = json!({ "Labels": run_bindings(target), "User": "app" });
    let id = world.create("dev", "sleep 100", settings);
    let passwd = wci_core::Request {
        method: "POST".into(),
        path: "/cauldron/v1/files/content?container=dev&path=/etc/passwd".into(),
        body: format!("app:x:1000:1001::{home}:/bin/sh\n").into(),
        ..Default::default()
    };
    assert_eq!(world.simulation.run(world.engine.request(passwd)).status, 204);
    check_duplicate_mount(&world, &id, target);
}

#[test]
fn home_bindings_with_a_trailing_slash_in_passwd() {
    check_home_ending_in_slash("/home/app/", "/home/app/.alpha");
}

#[test]
fn home_bindings_with_the_root_directory_as_home() {
    check_home_ending_in_slash("/", "/.alpha");
}

#[test]
fn home_bindings_use_the_container_users_home() {
    let (world, labels) = home_bindings();
    world.run("dev", "sleep 100", json!({ "Labels": labels, "User": "app" }));
    assert_eq!(world.exec("dev", &["cat", "/home/.alpha", "/root/.alpha"]), "one\ntwo\n");
}

#[test]
fn home_bindings_yield_to_a_project_file() {
    let (world, mut labels) = home_bindings();
    let files = json!([{ "name": "~/second.txt", "to": "/home/.alpha" }]);
    labels["cauldron.files"] = files.to_string().into();
    world.run("dev", "sleep 100", json!({ "Labels": labels, "User": "app" }));
    assert_eq!(world.exec("dev", &["cat", "/home/.alpha", "/root/.alpha"]), "two\ntwo\n");
}

// --- The logins of programs

const CLAUDE: &str = "/root/.claude/.credentials.json";

type Prepared = Rc<RefCell<Option<Value>>>;

/// Somebody is about to start Claude Code there. The answer comes when it can start.
fn prepare(world: &World, container: &str) -> Prepared {
    let prepared = Prepared::default();
    let (engine, answer) = (world.engine.for_page(), prepared.clone());
    let request = wci_core::Request {
        method: "POST".into(),
        path: "/cauldron/v1/logins/programs/claude".into(),
        body: json!({ "container": container }).to_string().into(),
        ..Default::default()
    };
    world.engine.spawn(async move {
        let mut body = engine.request(request).await.body;
        let mut text = Vec::new();
        while let Some(piece) = body.next().await {
            text.extend(piece.unwrap());
        }
        *answer.borrow_mut() = serde_json::from_slice(&text).ok();
    });
    world.pass(0.5);
    prepared
}

fn questions(world: &World) -> Vec<Value> {
    let (_, list) = call(world, &world.engine.for_page(), "/questions", Value::Null);
    list.as_array().unwrap().clone()
}

fn answer(world: &World, allow: &str) {
    let question = questions(world).remove(0);
    let body = json!({ "allow": allow, "login": question["logins"][0]["id"] });
    let path = format!("/questions/{}", question["id"].as_str().unwrap());
    assert_eq!(call(world, &world.engine.for_page(), &path, body).0, 200);
    world.pass(0.5);
}

fn environment(world: &mut World, name: &str) -> Rc<Project> {
    let project = world.engine.create_project(name).unwrap();
    let settings = json!({ "Labels": { "cauldron.environment": name } });
    start(world, &project, &format!("{name}-dev"), "sleep 1000", settings);
    project
}

fn login_in(world: &World, container: &str) -> String {
    world.exec(container, &["cat", CLAUDE])
}

fn sign_in(world: &World, container: &str, text: &str) {
    world.exec(container, &["sh", "-c", &format!("echo {text} | tee {CLAUDE}")]);
}

#[test]
fn whoever_has_signed_in_in_one_project_only_says_yes_in_the_next() {
    let mut world = World::new();
    let shop = environment(&mut world, "shop");
    let blog = environment(&mut world, "blog");
    let page = open_page(&world);
    let shared = Some(json!({ "login": "shared" }));

    assert_eq!(*prepare(&world, "shop-dev").borrow(), shared, "there is nothing to ask for");
    assert!(!login_in(&world, "shop-dev").contains("login-1"));
    let welcome = |container: &str| world.exec(container, &["cat", "/root/.claude.json"]);
    assert!(!welcome("shop-dev").contains("Onboarding"), "it asks for the login itself");
    sign_in(&world, "shop-dev", "login-1");
    assert_eq!(login_in(&world, "shop-dev"), "login-1\n");

    // Nothing has it before somebody has said yes, and a no is only for this start.
    let prepared = prepare(&world, "blog-dev");
    assert_eq!(*prepared.borrow(), None);
    let [question] = &questions(&world)[..] else { panic!("one question") };
    let wants = json!({ "kind": "file", "path": CLAUDE, "write": true, "program": "Claude Code" });
    assert_eq!(question["wants"], wants);
    assert_eq!(question["asker"]["command"], "Claude Code");
    assert_eq!(question["logins"][0]["permissions"][0]["project"]["name"], "shop");
    assert!(!login_in(&world, "blog-dev").contains("login-1"));
    answer(&world, "no");
    assert_eq!(*prepared.borrow(), Some(json!({ "login": "own" })));
    assert!(!login_in(&world, "blog-dev").contains("login-1"));

    let prepared = prepare(&world, "blog-dev");
    answer(&world, "project");
    assert_eq!(*prepared.borrow(), shared);
    assert_eq!(login_in(&world, "blog-dev"), "login-1\n");
    assert_eq!(
        world.exec("blog-dev", &["cat", "/root/.claude.json"]),
        "{\"hasCompletedOnboarding\":true}\n"
    );
    // A program that renews its login does it for all.
    sign_in(&world, "blog-dev", "login-2");
    assert_eq!(login_in(&world, "shop-dev"), "login-2\n");
    assert_eq!(*prepare(&world, "blog-dev").borrow(), shared);
    world.post("/containers/blog-dev/restart?t=0");
    assert_eq!(login_in(&world, "blog-dev"), "login-2\n");

    let (_, list) = call(&world, &page, "", Value::Null);
    let id = list["logins"][0]["id"].as_str().unwrap().to_owned();
    let change = json!({ "project": blog.id });
    assert_eq!(call(&world, &page, &format!("/{id}/forbid"), change).0, 204);
    world.pass(0.1);
    assert!(!login_in(&world, "blog-dev").contains("login-2"));
    assert_eq!(login_in(&world, "shop-dev"), "login-2\n");

    // A program of the project cannot ask for the container of another one.
    let engine = world.engine.for_project(&shop);
    let body = json!({ "container": "blog-dev" });
    assert_eq!(call(&world, &engine, "/programs/claude", body).0, 403);
}

#[test]
fn a_login_from_before_is_for_all_from_the_next_start_on() {
    let mut world = World::new();
    let shop = environment(&mut world, "shop");
    environment(&mut world, "blog");
    environment(&mut world, "docs");
    let page = open_page(&world);
    for name in ["shop", "docs"] {
        world.exec(&format!("{name}-dev"), &["mkdir", "-p", "/root/.claude"]);
        sign_in(&world, &format!("{name}-dev"), &format!("of-{name}"));
    }
    assert_eq!(*prepare(&world, "shop-dev").borrow(), Some(json!({ "login": "shared" })));
    assert_eq!(login_in(&world, "shop-dev"), "of-shop\n");
    prepare(&world, "blog-dev");
    answer(&world, "project");
    assert_eq!(login_in(&world, "blog-dev"), "of-shop\n");

    // This one has its own already, so there is nothing to ask.
    assert_eq!(*prepare(&world, "docs-dev").borrow(), Some(json!({ "login": "own" })));
    assert_eq!(login_in(&world, "docs-dev"), "of-docs\n");

    // The container has no copy.
    let (_, list) = call(&world, &page, "", Value::Null);
    let id = list["logins"][0]["id"].as_str().unwrap().to_owned();
    call(&world, &page, &format!("/{id}/forbid"), json!({ "project": shop.id }));
    world.pass(0.1);
    assert!(!login_in(&world, "shop-dev").contains("of-shop"));
}
