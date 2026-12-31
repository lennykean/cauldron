//! Projects in the engine. The stand-ins take the place of the machine and of the registry.

#[path = "../../wci-core/tests/common/mod.rs"]
mod common;

use common::World;
use futures::future::{AbortHandle, abortable};
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_compose::api::Projects;
use wci_core::{Project, Request, RequestBody};

/// Has a folder and a file of its own, a volume, a network, a health check and an order.
const COUNTER: &str = r#"
services:
  web:
    image: alpine:3.20.5
    command: sleep 1000
    volumes:
      - ./src:/app:ro
      - ./settings.ini:/etc/settings.ini
    ports: ["8000:80"]
    depends_on:
      numbers: { condition: service_healthy }
      setup: { condition: service_completed_successfully }
  setup:
    image: alpine:3.20.5
    command: echo ready
  numbers:
    image: alpine:3.20.5
    command: sh -c "sleep 3; touch /healthy; sleep 1000"
    volumes: ["data:/data"]
    healthcheck: { test: [CMD, test, -f, /healthy], interval: 1s, retries: 9 }
volumes:
  data:
"#;

/// What happened during a command.
struct Story(Vec<Value>);

impl Story {
    fn code(&self) -> i64 {
        let last = self.0.last().expect("there is an end");
        assert_eq!(last["type"], "end", "{last}");
        last["code"].as_i64().unwrap()
    }

    fn error(&self) -> &str {
        self.0.last().unwrap()["error"].as_str().unwrap_or_default()
    }

    /// For example `Container counter-web-1 Started`.
    fn progress(&self) -> Vec<String> {
        let progress = self.0.iter().filter(|event| event["type"] == "progress");
        let text = |event: &Value, key: &str| event[key].as_str().unwrap().to_string();
        progress.map(|event| format!("{} {}", text(event, "id"), text(event, "text"))).collect()
    }

    fn of_type(&self, kind: &str) -> Vec<&Value> {
        self.0.iter().filter(|event| event["type"] == kind).collect()
    }
}

fn world() -> World {
    let world = World::new();
    world.engine.extend("projects", Rc::new(Projects::default()));
    world
}

fn write(world: &World, volume: &str, path: &str, text: &str) {
    let pieces = vec![Ok(text.as_bytes().to_vec())];
    let request = Request {
        method: "POST".into(),
        path: format!("/cauldron/v1/files/content?volume={volume}&path={path}"),
        headers: BTreeMap::new(),
        body: RequestBody::Stream(stream::iter(pieces).boxed_local()),
        upgrade: false,
    };
    let response = world.simulation.run(world.engine.request(request));
    let status = response.status;
    let answer = String::from_utf8(world.read(response.body)).unwrap();
    assert!(status < 300, "{path}: {status} {answer}");
}

/// A volume with files, as an example gets into the editor.
fn volume(world: &World, name: &str, files: &[(&str, &str)]) {
    let (status, answer) = world.call("POST", "/volumes/create", json!({ "Name": name }));
    assert_eq!(status, 201, "{answer}");
    for (path, text) in files {
        if let Some((folder, _)) = path.rsplit_once('/').filter(|(folder, _)| !folder.is_empty()) {
            world.post(&format!("/cauldron/v1/files/folder?volume={name}&path={folder}"));
        }
        write(world, name, path, text);
    }
}

fn counter(world: &World) {
    let files =
        [("/compose.yaml", COUNTER), ("/src/app.py", "print(1)"), ("/settings.ini", "[main]")];
    volume(world, "counter", &files);
}

/// Runs a command to its end.
fn run(world: &World, command: &str, body: Value) -> Story {
    let (status, answer) = world.call("POST", &format!("/cauldron/v1/projects/{command}"), body);
    assert_eq!(status, 200, "{command}: {answer}");
    let text = answer.as_str().map(str::to_string).unwrap_or_else(|| answer.to_string());
    Story(text.lines().map(|line| serde_json::from_str(line).unwrap()).collect())
}

/// A command that goes on.
struct Running {
    seen: Rc<RefCell<Vec<Value>>>,
    client: AbortHandle,
}

impl Running {
    fn id(&self) -> String {
        self.seen.borrow()[0]["id"].as_str().unwrap().into()
    }

    /// What `watch` has said.
    fn says(&self) -> Vec<String> {
        let story = Story(self.seen.borrow().clone());
        let own = story.of_type("log").into_iter().filter(|log| log["name"] == "#watch");
        own.map(|log| log["text"].as_str().unwrap().into()).collect()
    }
}

/// Starts a command, and reads along.
fn begin(world: &World, command: &str, body: Value) -> Running {
    let path = format!("/cauldron/v1/projects/{command}");
    let response = world.send("POST", &path, body, false);
    assert_eq!(response.status, 200);
    let seen = Rc::new(RefCell::new(Vec::new()));
    let (list, mut body) = (seen.clone(), response.body);
    let (task, client) = abortable(async move {
        while let Some(Ok(lines)) = body.next().await {
            let lines = lines.split(|byte| *byte == b'\n').filter(|line| !line.is_empty());
            list.borrow_mut().extend(lines.map(|line| serde_json::from_slice(line).unwrap()));
        }
    });
    let task = Box::pin(async move {
        // It ends when the client leaves.
        let _ = task.await;
    });
    wci_core::Host::spawn(&world.simulation.host(), task);
    Running { seen, client }
}

fn ask(world: &World, command: &str, body: Value) -> Value {
    let (status, answer) = world.call("POST", &format!("/cauldron/v1/projects/{command}"), body);
    assert_eq!(status, 200, "{command}: {answer}");
    answer
}

/// The place of an item in a list that has it only once.
fn place(list: &[String], item: &str) -> usize {
    let mut places = list.iter().enumerate().filter(|(_, other)| *other == item);
    let (place, _) = places.next().unwrap_or_else(|| panic!("no {item:?} in {list:#?}"));
    assert!(places.next().is_none(), "{item:?} is more than once in {list:#?}");
    place
}

#[test]
fn starts_a_project_in_a_volume() {
    let world = world();
    counter(&world);
    let project = json!({ "volume": "counter", "folder": "/" });
    let up = run(&world, "up", json!({ "project": project, "detach": true }));
    assert_eq!(up.code(), 0, "{:#?}", up.0);
    assert_eq!(up.0[0]["type"], "operation");
    assert_eq!((&up.0[0]["command"], &up.0[0]["project"]), (&json!("up"), &json!("counter")));

    // Everything has its turn.
    let progress = up.progress();
    let order = [
        "Network counter_default Created",
        "Container counter-numbers-1 Started",
        "Container counter-numbers-1 Healthy",
        "Container counter-web-1 Starting",
        "Container counter-web-1 Started",
    ];
    let places = order.map(|item| place(&progress, item));
    assert!(places.is_sorted(), "{progress:#?}");
    place(&progress, "Volume counter_data Created");
    assert!(place(&progress, "Container counter-setup-1 Exited") < places[3]);
    assert_eq!(world.state("counter-web-1"), "running 0");
    assert_eq!(world.state("counter-setup-1"), "exited 0");

    // The paths are those where Docker keeps volumes, and the machine gets folders in the volume.
    let web = world.inspect("counter-web-1");
    let labels = &web["Config"]["Labels"];
    let kept = "/var/lib/docker/volumes/counter/_data";
    assert_eq!(labels["com.docker.compose.project.working_dir"], kept);
    let file = format!("{kept}/compose.yaml");
    assert_eq!(labels["com.docker.compose.project.config_files"], file);
    let binds =
        [format!("{kept}/src:/app:ro"), format!("{kept}/settings.ini:/etc/settings.ini:rw")];
    assert_eq!(web["HostConfig"]["Binds"], json!(binds));
    let spec = world.simulation.runtime().spec(web["Id"].as_str().unwrap()).unwrap();
    let mounts = serde_json::to_value(&spec.mounts).unwrap().to_string();
    assert!(mounts.contains("\"src\"") && mounts.contains("\"settings.ini\""), "{mounts}");

    // The second time, there is nothing to do. The container of `setup` has to run each time.
    let again = run(&world, "up", json!({ "project": project, "detach": true }));
    assert_eq!(again.code(), 0);
    let progress = again.progress();
    place(&progress, "Container counter-web-1 Running");
    place(&progress, "Container counter-numbers-1 Running");
    assert!(!progress.iter().any(|line| line.contains("Recreate")), "{progress:#?}");
    assert_eq!(world.inspect("counter-web-1")["Id"], web["Id"]);

    let list = world.get("/cauldron/v1/projects");
    assert_eq!(list[0]["name"], "counter");
    assert_eq!(list[0]["status"], "exited(1), running(2)");
    assert_eq!(list.as_array().unwrap().len(), 1);

    let down = run(&world, "down", json!({ "project": { "name": "counter" }, "volumes": true }));
    assert_eq!(down.code(), 0, "{:#?}", down.0);
    assert_eq!(world.names(), Vec::<String>::new());
    let volumes = world.get("/volumes");
    let names: Vec<_> =
        volumes["Volumes"].as_array().unwrap().iter().map(|it| &it["Name"]).collect();
    assert_eq!(names, ["counter"]);
}

#[test]
fn the_terminal_and_the_editor_have_the_same_project() {
    let world = world();
    counter(&world);
    let terminal = json!({ "HostConfig": { "Binds": ["counter:/work/counter"] } });
    world.run("terminal", "sleep 9999", terminal);
    let project = json!({ "container": "terminal", "folder": "/work/counter/src" });
    let up = run(&world, "up", json!({ "project": project, "detach": true }));
    assert_eq!(up.code(), 0, "{:#?}", up.0);
    let id = world.inspect("counter-web-1")["Id"].clone();

    // What the list says about the files is enough to read them again.
    let files = world.get("/cauldron/v1/projects")[0]["files"].clone();
    assert_eq!(files["volume"], "counter");
    assert_eq!(files["files"], json!(["/compose.yaml"]));
    let again = run(&world, "up", json!({ "project": files, "detach": true }));
    place(&again.progress(), "Container counter-web-1 Running");
    assert_eq!(world.inspect("counter-web-1")["Id"], id);
}

#[test]
fn says_what_is_wrong_before_anything_happens() {
    let world = world();
    volume(&world, "wrong", &[("/app/compose.yaml", "services: {}")]);
    let check = |text: &str| {
        let contents = json!({ "compose.yaml": text });
        let project = json!({ "volume": "wrong", "folder": "/app", "contents": contents });
        let checked = ask(&world, "check", json!({ "project": project }));
        let problems = checked["problems"].as_array().unwrap().iter().map(|problem| {
            let text = |key: &str| problem[key].as_str().unwrap_or("-").to_string();
            let line = &problem["range"]["line"];
            format!("{line} {} {}: {}", text("severity"), text("field"), text("message"))
        });
        problems.collect::<Vec<_>>()
    };
    let service = |more: &str| format!("services:\n  web:\n    image: alpine\n    {more}\n");
    assert_eq!(check(&service("command: sleep 1")), Vec::<String>::new());
    assert_eq!(check(&service("volumes: ['../other:/other']")), Vec::<String>::new());
    let socket = "volumes: ['/var/run/docker.sock:/var/run/docker.sock']";
    assert_eq!(check(&service(socket)), Vec::<String>::new());

    let cases = [
        ("volumes: ['../../other:/other']", "../../other leads out of the volume with the project"),
        (
            "volumes: ['/proc:/host/proc:ro']",
            "cannot mount /proc: the volume wrong does not have it",
        ),
    ];
    for (more, message) in cases {
        let field = "services.web.volumes[0]";
        assert_eq!(check(&service(more)), [format!("4 error {field}: {field}: {message}")]);
    }
    let warnings = check(&service("volumes: ['/etc/localtime:/etc/localtime:ro']"));
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].starts_with("4 warning services.web.volumes[0]"), "{warnings:?}");

    // The same with a command.
    let contents = json!({ "compose.yaml": service("volumes: ['/proc:/proc']") });
    let project = json!({ "volume": "wrong", "folder": "/app", "contents": contents });
    let (status, answer) =
        world.call("POST", "/cauldron/v1/projects/up", json!({ "project": project }));
    assert_eq!(status, 400);
    assert_eq!(answer["problems"][0]["range"]["line"], 4, "{answer}");
    assert_eq!(world.names(), Vec::<String>::new());

    for (project, status, message) in [
        (json!({ "volume": "nothing", "folder": "/" }), 404, "get nothing: no such volume"),
        (json!({ "container": "nothing", "folder": "/" }), 404, "No such container: nothing"),
        (json!({ "folder": "/" }), 400, "either in a container or in a volume"),
    ] {
        let path = "/cauldron/v1/projects/up";
        let actual = world.fails(status, "POST", path, json!({ "project": project }));
        assert!(actual.contains(message), "{actual}");
    }
}

/// An editor shows the message at its place. A terminal needs the name of the file, too, and gets the
/// words of Docker Compose.
#[test]
fn names_the_file_in_messages() {
    let world = world();
    volume(&world, "wrong", &[("/app/base.yaml", "services: {}"), ("/app/list.yaml", "[")]);
    let request = |project: Value| {
        let path = "/cauldron/v1/projects/config".to_string();
        let body = json!({ "project": project }).to_string();
        let request =
            Request { method: "POST".into(), path, body: body.into(), ..Request::default() };
        let mut response = world.simulation.run(world.engine.request(request));
        assert_eq!(response.status, 400);
        let warnings = response.headers.remove("x-cauldron-warnings").unwrap_or_default();
        let answer: Value = serde_json::from_slice(&world.read(response.body)).unwrap();
        (answer, warnings)
    };
    let project =
        |contents: Value| json!({ "volume": "wrong", "folder": "/app", "contents": contents });
    let service = |more: &str| format!("services:\n  web:\n    image: alpine\n    {more}\n");
    let cases = [
        (
            service("extends: web: a"),
            "yaml: line 4: mapping values are not allowed in this context",
        ),
        (service("hostname: 1"), "services.web.hostname must be a string"),
        (service("networks: [other]"), "service \"web\" refers to undefined network other"),
        (service("env_file: a.env"), "env file /app/a.env not found"),
        (
            service("extends: { service: base, file: base.yaml }"),
            "cannot extend service \"web\": service \"base\" not found in base.yaml",
        ),
    ];
    let full = [
        "MESSAGE",
        "validating /app/compose.yaml: MESSAGE",
        "MESSAGE: invalid compose project",
        "MESSAGE: stat /app/a.env: no such file or directory",
        "cannot extend service \"web\" in /app/compose.yaml: service \"base\" not found in base.yaml",
    ];
    for ((text, short), full) in cases.into_iter().zip(full) {
        let (answer, _) = request(project(json!({ "compose.yaml": text })));
        assert_eq!(answer["message"], full.replace("MESSAGE", short), "{answer}");
        let problem = &answer["problems"][0];
        assert!(short.ends_with(problem["message"].as_str().unwrap()), "{answer}");
        assert_eq!(problem["range"]["line"], 4, "{answer}");
    }

    let (answer, _) = request(json!({ "volume": "wrong", "files": ["/app/none.yaml"] }));
    let missing = "compose file \"/app/none.yaml\" is invalid: open /app/none.yaml: no such file or \
                   directory";
    assert_eq!(answer["message"], missing);

    // What was strange before that.
    let old = format!("version: '3'\n{}", service("networks: [other]"));
    let (_, warnings) = request(project(json!({ "compose.yaml": old })));
    assert!(warnings.starts_with("[\"/app/compose.yaml: the attribute `version`"), "{warnings}");
}

/// They come from containers and from strangers, and the engine has to go on for everybody else.
#[test]
fn requests_and_files_have_a_limit() {
    let world = world();
    let endless = stream::repeat_with(|| Ok(vec![b' '; 1 << 20])).boxed_local();
    let request = Request {
        method: "POST".into(),
        path: "/cauldron/v1/projects/check".into(),
        body: RequestBody::Stream(endless),
        ..Request::default()
    };
    assert_eq!(world.simulation.run(world.engine.request(request)).status, 413);

    let project = "services: { web: { image: alpine, env_file: long.env } }";
    let long = "x".repeat(17 << 20);
    volume(&world, "long", &[("/compose.yaml", project), ("/long.env", &long)]);
    let project = json!({ "volume": "long", "folder": "/" });
    let checked = ask(&world, "check", json!({ "project": project }));
    let problem = &checked["problems"][0]["message"];
    assert_eq!(problem, "open /long.env: the file is too large");
}

#[test]
fn warns_about_files() {
    let world = world();
    let text = r#"
services:
  web:
    image: alpine:3.20.5
    command: sleep 1000
    labels: ["owner=${NOBODY}"]
    configs: [{ source: settings, uid: "5", mode: 0400 }, { source: inline, uid: "5" }]
configs:
  settings: { file: ./settings.ini }
  inline: { content: a }
"#;
    volume(&world, "odd", &[("/compose.yaml", text), ("/settings.ini", "[main]")]);
    let project = json!({ "volume": "odd", "folder": "/" });
    let up = run(&world, "up", json!({ "project": project, "detach": true }));
    assert_eq!(up.code(), 0, "{:#?}", up.0);
    let unset = r#"The "NOBODY" variable is not set. Defaulting to a blank string."#;
    let ignored = |field: &str| {
        format!(
            "service \"web\": configs.settings.{field}: {field} is not supported outside Swarm \
             mode and will be ignored"
        )
    };
    let warnings: Vec<&Value> = up.of_type("message").iter().map(|event| &event["text"]).collect();
    assert_eq!(warnings, [unset, &ignored("uid"), &ignored("mode")]);

    // An answer has no place for them.
    let warnings = |project: Value| {
        let body = json!({ "project": project }).to_string();
        let path = "/cauldron/v1/projects/ps".to_string();
        let request =
            Request { method: "POST".into(), path, body: body.into(), ..Request::default() };
        let mut response = world.simulation.run(world.engine.request(request));
        assert_eq!(response.status, 200);
        response.headers.remove("x-cauldron-warnings")
    };
    assert_eq!(warnings(project), Some(json!([unset]).to_string()));
    assert_eq!(warnings(json!({ "name": "odd" })), None);
}

/// The new container has another name for a moment, which nobody should see.
#[test]
fn replaces_containers_with_their_volumes() {
    let world = world();
    let text =
        "services: { web: { image: 'alpine:3.20.5', command: sleep 1000, volumes: [/own] } }";
    volume(&world, "own", &[("/compose.yaml", text)]);
    let project = json!({ "volume": "own", "folder": "/" });
    let up = |options: Value| {
        let mut body = json!({ "project": project, "detach": true });
        body.as_object_mut().unwrap().extend(options.as_object().unwrap().clone());
        let up = run(&world, "up", body);
        assert_eq!(up.code(), 0, "{:#?}", up.0);
        up.progress()
    };
    let own = || world.inspect("own-web-1")["Mounts"][0]["Name"].clone();
    up(json!({}));
    let first = own();
    let expected = ["Recreate", "Recreated", "Starting", "Started"]
        .map(|state| format!("Container own-web-1 {state}"));
    assert_eq!(up(json!({ "forceRecreate": true })), expected);
    assert_eq!(own(), first);
    assert_eq!(up(json!({ "renewAnonVolumes": true })), expected);
    assert_ne!(own(), first);
}

#[test]
fn a_port_can_be_taken() {
    let world = world();
    counter(&world);
    let taken = json!({ "HostConfig": { "PortBindings": { "80/tcp": [{ "HostPort": "8000" }] } } });
    world.run("other", "sleep 9999", taken);
    let project = json!({ "volume": "counter", "folder": "/" });
    let up = run(&world, "up", json!({ "project": project, "detach": true }));
    assert_eq!(up.code(), 1);
    assert!(up.error().contains("port is already allocated"), "{}", up.error());
    let rows = up.of_type("progress");
    let row = rows.iter().rev().find(|row| row["name"] == "counter-web-1").unwrap();
    assert_eq!(row["status"], "error", "{row}");

    // Who comes too late can still see it.
    let operations = world.get("/cauldron/v1/projects/operations");
    assert_eq!((&operations[0]["command"], &operations[0]["code"]), (&json!("up"), &json!(1)));
    assert_eq!(operations[0]["error"], up.error());
    let id = operations[0]["id"].as_str().unwrap();
    let (_, story) =
        world.call("GET", &format!("/cauldron/v1/projects/operations/{id}"), Value::Null);
    let story = story.as_str().unwrap();
    assert!(story.lines().last().unwrap().contains("port is already allocated"), "{story}");
}

/// Docker Compose would have removed the old one before it finds out.
#[test]
fn what_runs_stays_if_the_new_one_would_have_no_port() {
    let world = world();
    let text = |port: u16| {
        format!(
            "services:\n  web: {{ image: 'alpine:3.20.5', command: sleep 1000, ports: ['{port}:80'] }}\n  \
             other: {{ image: 'alpine:3.20.5', command: sleep {port} }}\n"
        )
    };
    volume(&world, "shop", &[("/compose.yaml", &text(8000))]);
    let project = json!({ "volume": "shop", "folder": "/" });
    let up = |contents: Value| {
        let mut project = project.clone();
        project["contents"] = contents;
        run(&world, "up", json!({ "project": project, "detach": true }))
    };
    let ids = || ["shop-web-1", "shop-other-1"].map(|name| world.inspect(name)["Id"].clone());
    assert_eq!(up(json!({})).code(), 0);
    let before = ids();
    let taken = json!({ "HostConfig": { "PortBindings": { "80/tcp": [{ "HostPort": "8080" }] } } });
    world.run("nginx", "sleep 9999", taken);

    let failed = up(json!({ "/compose.yaml": text(8080) }));
    assert_eq!(failed.code(), 1);
    assert!(failed.error().contains("0.0.0.0:8080 failed: port is already"), "{}", failed.error());
    let rows = failed.of_type("progress");
    let row = rows.iter().rev().find(|row| row["name"] == "shop-web-1").unwrap();
    assert_eq!(row["status"], "error", "{row}");
    // Also the other one, although nothing is wrong with its change.
    assert_eq!(ids(), before);
    assert_eq!(world.inspect("shop-web-1")["State"]["Running"], true);

    // Its own port does not count: it is free when the old one has stopped.
    let more = text(8000).replace("sleep 1000", "sleep 2000");
    assert_eq!(up(json!({ "/compose.yaml": more })).code(), 0);
    world.post("/containers/nginx/stop");
    assert_eq!(up(json!({ "/compose.yaml": text(8080) })).code(), 0);
    assert_ne!(ids(), before);
}

#[test]
fn an_operation_goes_on_without_its_client() {
    let world = world();
    counter(&world);
    let project = json!({ "volume": "counter", "folder": "/" });
    let body = json!({ "project": project });
    drop(world.send("POST", "/cauldron/v1/projects/up", body, false));
    world.pass(1.0);
    let list = world.get("/cauldron/v1/projects");
    assert_eq!(list[0]["operations"][0]["command"], "up", "{list}");
    world.pass(20.0);
    assert_eq!(world.state("counter-web-1"), "running 0");
    let operations = world.get("/cauldron/v1/projects/operations");
    assert_eq!(operations[0]["ended"], Value::Null);

    // Ctrl+C stops the containers.
    let path =
        format!("/cauldron/v1/projects/operations/{}", operations[0]["id"].as_str().unwrap());
    world.post(&format!("{path}/interrupt"));
    world.pass(30.0);
    assert_eq!(world.state("counter-web-1").split(' ').next(), Some("exited"));
    let operations = world.get("/cauldron/v1/projects/operations");
    assert_ne!(operations[0]["ended"], Value::Null, "{operations}");
    let (_, story) = world.call("GET", &path, Value::Null);
    let lines = story.as_str().unwrap().lines();
    let story = Story(lines.map(|line| serde_json::from_str(line).unwrap()).collect());
    assert_eq!(story.code(), 130, "{:#?}", story.0);
    assert!(story.of_type("log").iter().any(|log| log["text"] == "ready"), "{:#?}", story.0);
}

#[test]
fn asks_before_data_is_lost() {
    let world = world();
    counter(&world);
    let project = json!({ "volume": "counter", "folder": "/" });
    assert_eq!(run(&world, "up", json!({ "project": project, "detach": true })).code(), 0);
    let changed = COUNTER.replace("  data:\n", "  data: { labels: { new: label } }\n");
    write(&world, "counter", "/compose.yaml", &changed);

    let body = json!({ "project": project, "detach": true, "ask": true });
    let up = begin(&world, "up", body);
    world.pass(60.0);
    let question = up.seen.borrow().last().unwrap().clone();
    assert_eq!(question["type"], "question", "{:#?}", up.seen);
    assert_eq!(question["default"], false);
    let path = format!("/cauldron/v1/projects/operations/{}/answer", up.id());
    let answer = json!({ "question": question["question"], "yes": true });
    assert_eq!(world.call("POST", &path, answer.clone()).0, 204);
    world.fails(409, "POST", &path, answer);
    world.pass(60.0);
    let story = Story(up.seen.take());
    assert_eq!(story.code(), 0, "{:#?}", story.0);
    assert_eq!(story.of_type("answer").len(), 1);
    let volume = world.get("/volumes/counter_data");
    assert_eq!(volume["Labels"]["new"], "label");
}

#[test]
fn downloads_images() {
    let world = world();
    let files = r#"
services:
  new: { image: "busybox:1.36.1-musl" }
  same: { image: "busybox:1.36.1-musl" }
  there: { image: "alpine:3.20.5", pull_policy: missing }
  built: { build: . }
  unknown: { image: "nobody:has-this", profiles: [broken] }
"#;
    volume(&world, "images", &[("/compose.yaml", files)]);
    let project = json!({ "volume": "images", "folder": "/" });
    let pull = run(&world, "pull", json!({ "project": project }));
    assert_eq!(pull.code(), 0, "{:#?}", pull.0);
    let progress = pull.progress();
    place(&progress, "built Skipped");
    place(&progress, "Image alpine:3.20.5 Skipped");
    place(&progress, "Image busybox:1.36.1-musl Pulled");
    assert_eq!(world.get("/images/json").as_array().unwrap().len(), 3);

    let project = json!({ "volume": "images", "folder": "/", "profiles": ["broken"] });
    let pull = run(&world, "pull", json!({ "project": project, "services": ["unknown"] }));
    assert_eq!(pull.code(), 1);
    let rows = pull.of_type("progress");
    assert_eq!(rows.last().unwrap()["status"], "error", "{:#?}", pull.0);
    let body = json!({ "project": project, "ignorePullFailures": true });
    assert_eq!(run(&world, "pull", body).code(), 0);
}

#[test]
fn starts_services_before_all_images_are_there() {
    let text = |late: &str| {
        format!(
            r#"
services:
  web: {{ image: "alpine:3.20.5", command: sleep 1000 }}
  late: {{ image: "{late}", command: sleep 1000 }}
  last: {{ image: "alpine:3.20.5", command: sleep 1000, depends_on: [late] }}
"#
        )
    };
    let up = |late: &str, early: bool| {
        let world = world();
        volume(&world, "early", &[("/compose.yaml", &text(late))]);
        let project = json!({ "volume": "early", "folder": "/" });
        let request = json!({ "project": project, "detach": true, "early": early });
        let up = run(&world, "up", request);
        (world, up)
    };
    let (started, pulled) = ("Container early-web-1 Started", "Image busybox:1.36.1-musl Pulled");
    for early in [true, false] {
        let (world, up) = up("busybox:1.36.1-musl", early);
        assert_eq!(up.code(), 0, "{:#?}", up.0);
        let progress = up.progress();
        assert_eq!(place(&progress, started) < place(&progress, pulled), early, "{progress:#?}");
        assert!(place(&progress, pulled) < place(&progress, "Container early-last-1 Created"));
        assert_eq!(world.names(), ["early-last-1", "early-late-1", "early-web-1"]);
        // It says from which image the container is, so the next `up` leaves it alone.
        let id = world.inspect("early-late-1")["Id"].clone();
        let project = json!({ "volume": "early", "folder": "/" });
        let again = run(&world, "up", json!({ "project": project, "detach": true }));
        place(&again.progress(), "Container early-late-1 Running");
        assert_eq!(world.inspect("early-late-1")["Id"], id);
    }

    // What runs already goes on.
    let (world, up) = up("nobody:has-this", true);
    assert_eq!(up.code(), 1);
    assert!(up.error().contains("nobody"), "{}", up.error());
    assert_eq!(world.names(), ["early-web-1"]);
    assert_eq!(world.state("early-web-1"), "running 0");
    let last = up.of_type("progress").into_iter().rfind(|row| row["name"] == "early-last-1");
    assert_eq!(last.unwrap()["status"], "error", "{:#?}", up.0);
}

#[test]
fn starts_services_before_all_images_are_built() {
    let build = |run: &str| {
        let text = format!("FROM alpine:3.20.5\\nRUN {run}\\n");
        format!(r#"build: {{ context: ., dockerfile_inline: "{text}" }}, command: sleep 1000"#)
    };
    let text = |slow: &str| {
        format!(
            r#"
services:
  slow: {{ {} }}
  quick: {{ {} }}
  db: {{ image: "alpine:3.20.5", command: sleep 1000 }}
  last: {{ image: "alpine:3.20.5", command: sleep 1000, depends_on: [slow] }}
"#,
            build(slow),
            build("true")
        )
    };
    let world = world();
    volume(&world, "early", &[("/compose.yaml", &text("sleep 20"))]);
    let project = json!({ "volume": "early", "folder": "/" });
    let request = json!({ "project": project, "detach": true, "early": true });
    let up = run(&world, "up", request.clone());
    assert_eq!(up.code(), 0, "{:#?}", up.0);
    let progress = up.progress();
    let built = place(&progress, "Image early-slow Built");
    for name in ["quick", "db"] {
        let started = place(&progress, &format!("Container early-{name}-1 Started"));
        assert!(started < built, "{progress:#?}");
    }
    assert!(built < place(&progress, "Container early-slow-1 Created"));
    assert!(built < place(&progress, "Container early-last-1 Started"));

    // The containers say from which images they are.
    let id = |name: &str| world.inspect(name)["Id"].clone();
    let before = [id("early-slow-1"), id("early-quick-1")];
    assert_eq!(run(&world, "up", request).code(), 0);
    assert_eq!([id("early-slow-1"), id("early-quick-1")], before);

    // What does not need the broken one runs.
    let world = self::world();
    volume(&world, "early", &[("/compose.yaml", &text("sleep 20; exit 3"))]);
    let up = run(&world, "up", json!({ "project": project, "detach": true, "early": true }));
    assert_eq!(up.code(), 1);
    assert!(up.error().contains("exit code: 3"), "{}", up.error());
    assert_eq!(world.names(), ["early-db-1", "early-quick-1"]);
}

/// The contents of a file in a container.
fn read_file(world: &World, container: &str, path: &str) -> Option<String> {
    let path = format!("/cauldron/v1/files/content?container={container}&path={path}");
    let response = world.send("GET", &path, Value::Null, false);
    let is_there = response.status == 200;
    let text = String::from_utf8(world.read(response.body)).unwrap();
    is_there.then_some(text)
}

const BUILT: &str = r#"
services:
  web:
    build: { context: ./web, args: { GREETING: hello } }
    command: sleep 1000
    depends_on: [same]
    develop:
      watch:
        - { action: sync, path: ./web/src, target: /src, ignore: ["*.log"] }
        - { action: sync+restart, path: ./web/settings.ini, target: /settings.ini }
        - { action: rebuild, path: ./web/Dockerfile }
  same: { build: ./web, image: "named:1", command: sleep 1000 }
  broken: { build: { context: ./web, target: broken }, profiles: [broken] }
"#;

const DOCKERFILE: &str = "\
FROM alpine:3.20.5 AS broken
RUN echo wrong; exit 3
FROM alpine:3.20.5
ARG GREETING=none
RUN echo $GREETING | tee /greeting
COPY settings.ini /
COPY src/ /src/
";

fn built(world: &World) -> Value {
    let files = [
        ("/compose.yaml", BUILT),
        ("/web/Dockerfile", DOCKERFILE),
        ("/web/settings.ini", "old"),
        ("/web/src/a.txt", "one"),
        ("/web/src/b.txt", "one"),
    ];
    volume(world, "built", &files);
    json!({ "volume": "built", "folder": "/" })
}

#[test]
fn builds_images() {
    let world = world();
    let project = built(&world);
    let up = |more: Value| {
        let mut body = json!({ "project": project, "detach": true });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let up = run(&world, "up", body);
        assert_eq!(up.code(), 0, "{:#?}", up.0);
        up
    };
    let story = up(json!({}));
    let progress = story.progress();
    for image in ["built-web", "named:1"] {
        let places = [
            place(&progress, &format!("Image {image} Building")),
            place(&progress, &format!("Image {image} Built")),
            place(&progress, "Container built-same-1 Starting"),
        ];
        assert!(places.is_sorted(), "{progress:#?}");
    }
    let news = story.of_type("build");
    let mut steps = news.iter().filter_map(|news| news["vertexes"].as_array()).flatten();
    assert!(steps.any(|step| step["name"].as_str().unwrap().starts_with("[web ")), "{news:#?}");
    // For a display with one line for each image.
    let now = |news: &&&Value| news["now"]["name"].as_str().is_some_and(|it| it.contains("RUN"));
    let running = news.iter().find(now).unwrap_or_else(|| panic!("{news:#?}"));
    assert!(running["now"]["started"].as_u64().is_some(), "{running}");
    assert!(news.last().unwrap()["now"].is_null());
    assert_eq!(read_file(&world, "built-web-1", "/greeting").unwrap(), "hello\n");
    assert_eq!(read_file(&world, "built-same-1", "/greeting").unwrap(), "none\n");
    let image = world.get("/images/built-web/json");
    let labels = &image["Config"]["Labels"];
    assert_eq!(labels["com.docker.compose.service"], "web", "{image}");
    let first = world.inspect("built-web-1");
    assert_eq!(first["Image"], image["Id"]);

    // Only a request builds them again, and only new files make new containers.
    write(&world, "built", "/web/src/a.txt", "two");
    assert!(up(json!({})).of_type("build").is_empty());
    assert_eq!(world.inspect("built-web-1")["Id"], first["Id"]);
    up(json!({ "build": true, "services": ["web"] }));
    assert_ne!(world.inspect("built-web-1")["Id"], first["Id"]);
    assert_eq!(read_file(&world, "built-web-1", "/src/a.txt").unwrap(), "two");
    let second = world.inspect("built-web-1")["Id"].clone();
    up(json!({ "build": true, "services": ["web"] }));
    assert_eq!(world.inspect("built-web-1")["Id"], second);

    let body = json!({ "project": project, "services": ["broken"] });
    let build = run(&world, "build", body);
    assert_eq!(build.code(), 1);
    let message = "failed to solve: process \"/bin/sh -c echo wrong; exit 3\" did not complete \
                   successfully: exit code: 3";
    assert!(build.error().starts_with("Dockerfile:2\n---"), "{}", build.error());
    assert!(build.error().ends_with(message), "{}", build.error());

    // A check only reads.
    let ids = || world.get("/images/json").as_array().unwrap().len();
    let before = ids();
    write(&world, "built", "/web/Dockerfile", "FROM alpine:3.20.5 as x\nRUN exit 3\n");
    let body = json!({ "project": project, "services": ["same"], "check": true });
    let check = run(&world, "build", body.clone());
    assert_eq!((check.code(), check.error()), (1, ""), "{:#?}", check.0);
    let warnings = check.of_type("build").into_iter().find(|news| news["warnings"].is_array());
    assert_eq!(warnings.unwrap()["warnings"][0]["rule"], "FromAsCasing");
    write(&world, "built", "/web/Dockerfile", "FROM alpine:3.20.5\nRUN exit 3\n");
    assert_eq!(run(&world, "build", body).code(), 0);
    assert_eq!(ids(), before);

    // Everything goes that was built for the project, also with a name of its own.
    let down = run(&world, "down", json!({ "project": project, "rmi": "local" }));
    assert_eq!(down.code(), 0, "{:#?}", down.0);
    for (image, status) in [("built-web", 404), ("named:1", 404), ("alpine:3.20.5", 200)] {
        let path = format!("/images/{image}/json");
        assert_eq!(world.call("GET", &path, Value::Null).0, status, "{image}");
    }
}

#[test]
fn watches_files() {
    let world = world();
    let project = built(&world);
    let request = json!({ "project": project });
    let watch = begin(&world, "watch", request.clone());
    world.pass(60.0);
    let mut expected = vec!["Watch enabled".to_string()];
    assert_eq!(watch.says(), expected, "{:#?}", watch.seen);
    let first = world.inspect("built-web-1");
    let file = |path: &str| read_file(&world, "built-web-1", path);
    let mut expect = |lines: &[&str]| {
        world.pass(60.0);
        expected.extend(lines.iter().map(ToString::to_string));
        assert_eq!(watch.says(), expected, "{:#?}", watch.seen);
    };

    // Files that are ignored cause nothing.
    write(&world, "built", "/web/src/a.log", "ignored");
    write(&world, "built", "/web/other", "not watched");
    expect(&[]);
    write(&world, "built", "/web/src/a.txt", "two");
    world.post("/cauldron/v1/files/folder?volume=built&path=/web/src/new");
    world.post("/cauldron/v1/files/move?volume=built&path=/web/src/b.txt&to=/web/src/new/b.txt");
    expect(&["Syncing service \"web\" after 4 changes were detected"]);
    assert_eq!(file("/src/a.txt").as_deref(), Some("two"));
    assert_eq!(file("/src/new/b.txt").as_deref(), Some("one"));
    assert_eq!((file("/src/b.txt"), file("/src/a.log")), (None, None));
    assert_eq!(world.inspect("built-web-1")["State"]["StartedAt"], first["State"]["StartedAt"]);

    write(&world, "built", "/web/settings.ini", "new");
    let copied = "Syncing service \"web\" after 1 changes were detected";
    expect(&[copied, "service(s) [\"web\"] restarted"]);
    assert_eq!(file("/settings.ini").as_deref(), Some("new"));
    let restarted = world.inspect("built-web-1");
    assert_eq!(restarted["Id"], first["Id"]);
    assert_ne!(restarted["State"]["StartedAt"], first["State"]["StartedAt"]);

    // A mistake in the Dockerfile does not end it.
    let rebuild = "Rebuilding service(s) [\"web\"] after changes were detected...";
    write(&world, "built", "/web/Dockerfile", "FROM alpine:3.20.5\nRUN exit 3\n");
    expect(&[
        rebuild,
        "Build failed. Error: Dockerfile:2",
        "--------------------",
        "   1 |     FROM alpine:3.20.5",
        "   2 | >>> RUN exit 3",
        "   3 |     ",
        "--------------------",
        "failed to solve: process \"/bin/sh -c exit 3\" did not complete successfully: exit code: 3",
    ]);
    assert_eq!(world.inspect("built-web-1")["Id"], first["Id"]);
    write(&world, "built", "/web/Dockerfile", &format!("{DOCKERFILE}RUN echo a | tee /a\n"));
    expect(&[rebuild, "service(s) [\"web\"] successfully built"]);
    assert_ne!(world.inspect("built-web-1")["Id"], first["Id"]);
    assert_eq!(file("/a").as_deref(), Some("a\n"));
    assert_eq!(file("/src/a.txt").as_deref(), Some("two"));

    // Somebody has to be there for whom it does all that.
    let message = world.fails(409, "POST", "/cauldron/v1/projects/watch", request);
    let start = "cannot take exclusive lock for project \"built\"";
    assert!(message.starts_with(start), "{message}");
    watch.client.abort();
    world.pass(1.0);
    let operations = world.get("/cauldron/v1/projects/operations");
    assert_eq!(operations[0]["command"], "watch");
    assert_eq!(operations[0]["code"], 130, "{operations}");
}

#[test]
fn watches_files_next_to_the_output() {
    let world = world();
    let project = built(&world);
    let up = begin(&world, "up", json!({ "project": project, "watch": true }));
    world.pass(60.0);
    assert_eq!(up.says(), ["Watch enabled"], "{:#?}", up.seen);
    write(&world, "built", "/web/src/a.txt", "two");
    world.pass(60.0);
    let copied = "Syncing service \"web\" after 1 changes were detected";
    assert_eq!(up.says(), ["Watch enabled", copied], "{:#?}", up.seen);
    assert_eq!(read_file(&world, "built-web-1", "/src/a.txt").as_deref(), Some("two"));
    assert_eq!(run(&world, "down", json!({ "project": project })).code(), 0);
    world.pass(60.0);
    let story = Story(up.seen.take());
    assert_eq!(story.code(), 0, "{:#?}", story.0);
    assert_eq!(story.of_type("log").last().unwrap()["text"], "Watch disabled");
}

#[test]
fn watches_files_although_nobody_looks() {
    let world = world();
    let project = built(&world);
    world.pass(1.0);
    let up = run(&world, "up", json!({ "project": project, "detach": true }));
    assert_eq!(up.code(), 0, "{:#?}", up.0);
    let since = up.0[0]["time"].clone();
    let file = || read_file(&world, "built-web-1", "/src/a.txt").unwrap();
    // The image has an older version of this one.
    write(&world, "built", "/web/src/a.txt", "two");
    let request = json!({ "project": project, "noUp": true, "stays": true, "since": since });
    let watch = begin(&world, "watch", request.clone());
    world.pass(0.1);
    let id = watch.id();
    watch.client.abort();
    world.pass(60.0);
    assert_eq!(file(), "two");

    // It rests as long as somebody watches who has typed the command.
    let typed = begin(&world, "watch", json!({ "project": project }));
    world.pass(60.0);
    write(&world, "built", "/web/src/a.txt", "three");
    world.pass(60.0);
    let copied = "Syncing service \"web\" after 1 changes were detected";
    assert_eq!(typed.says(), ["Watch enabled", copied], "{:#?}", typed.seen);
    typed.client.abort();
    world.pass(60.0);
    write(&world, "built", "/web/src/a.txt", "four");
    world.pass(60.0);
    assert_eq!(file(), "four");

    assert_eq!(run(&world, "stop", json!({ "project": project })).code(), 0);
    world.pass(60.0);
    let (_, answer) =
        world.call("GET", &format!("/cauldron/v1/projects/operations/{id}"), Value::Null);
    let lines = answer.as_str().unwrap().lines();
    let story = Story(lines.map(|line| serde_json::from_str(line).unwrap()).collect());
    let copies = story.of_type("log").into_iter().filter(|log| log["text"] == copied);
    assert_eq!((copies.count(), story.code()), (2, 130), "{:#?}", story.0);
}

#[test]
fn runs_a_single_command() {
    let world = world();
    counter(&world);
    write(&world, "counter", "/more.env", "FROM_FILE=file ${GIVEN}\nGIVEN=file");
    let project = json!({ "volume": "counter", "folder": "/" });
    let body = json!({
        "project": project,
        "service": "web",
        "command": ["echo", "hello"],
        "env": ["GIVEN=flag"],
        "envFromFile": ["more.env"],
        "volume": ["./src:/more"],
        "tty": false,
    });
    let story = run(&world, "run", body.clone());
    assert_eq!(story.code(), 0, "{:#?}", story.0);
    place(&story.progress(), "Container counter-numbers-1 Healthy");
    let ready = story.of_type("ready")[0];
    let name = ready["name"].as_str().unwrap();
    assert!(name.starts_with("counter-web-run-"), "{name}");

    // The client starts it.
    let details = world.inspect(name);
    assert_eq!(
        (&details["Id"], &details["State"]["Status"]),
        (&ready["container"], &json!("created"))
    );
    assert_eq!(details["Config"]["Cmd"], json!(["echo", "hello"]));
    assert_eq!(details["HostConfig"]["PortBindings"], json!({}));
    let env = details["Config"]["Env"].to_string();
    assert!(env.contains("GIVEN=flag") && env.contains("FROM_FILE=file flag"), "{env}");
    let binds = details["HostConfig"]["Binds"].to_string();
    assert!(binds.contains("/volumes/counter/_data/src:/more:rw"), "{binds}");
    assert_eq!(details["Config"]["Labels"]["com.docker.compose.oneoff"], "True");
    world.post(&format!("/containers/{name}/start"));
    world.pass(1.0);
    assert_eq!(world.state(name), "exited 0");

    // `down` removes it together with the others.
    let ps = ask(&world, "ps", json!({ "project": project, "all": true }));
    let names: Vec<_> = ps.as_array().unwrap().iter().map(|it| &it["name"]).collect();
    assert_eq!(names, ["counter-numbers-1", "counter-setup-1", name]);

    // Somebody could still work in it, so it only goes if they say so.
    assert_eq!(run(&world, "down", json!({ "project": project })).code(), 0);
    assert_eq!(world.names(), [name]);
    let down = json!({ "project": project, "removeOrphans": true });
    assert_eq!(run(&world, "down", down).code(), 0);
    assert_eq!(world.names(), Vec::<String>::new());

    let mut wrong = body;
    wrong["volume"] = json!(["/proc:/proc"]);
    let path = "/cauldron/v1/projects/run";
    let message = world.fails(400, "POST", path, wrong);
    assert_eq!(message, "--volume: cannot mount /proc: the volume counter does not have it");
}

/// Such as migrations and tests, which people run many times a day.
#[test]
fn runs_commands_next_to_what_is_running() {
    let world = world();
    let files = r#"
services:
  db: { image: "alpine:3.20.5", command: sleep 1000 }
  api: { image: "alpine:3.20.5", command: sleep 1000, depends_on: [db], links: ["db:database"] }
  alone: { image: "alpine:3.20.5", command: sleep 1000, network_mode: bridge }
"#;
    volume(&world, "shop", &[("/compose.yaml", files)]);
    let project = json!({ "volume": "shop", "folder": "/" });
    assert_eq!(run(&world, "up", json!({ "project": project, "detach": true })).code(), 0);
    let links = |name: &str| {
        let id = world.inspect(name)["Id"].as_str().unwrap().to_string();
        let spec = world.simulation.runtime().spec(&id).unwrap();
        spec.networks.into_iter().flat_map(|network| network.links).collect::<Vec<_>>()
    };
    let link = |name: &str, other: &str| (name.to_string(), other.to_string());
    assert!(links("shop-api-1").contains(&link("database", "shop-db-1")));

    for service in ["db", "api", "alone"] {
        for no_deps in [false, true] {
            let body = json!({
                "project": project, "service": service, "command": ["sleep", "1000"],
                "name": "once", "noDeps": no_deps, "detach": true,
            });
            let story = run(&world, "run", body);
            assert_eq!(story.code(), 0, "{service}: {:#?}", story.0);
            let links = links("once");
            // It finds the running container of its service, whose name it does not have itself.
            let own = link(service, &format!("shop-{service}-1"));
            assert_eq!(links.contains(&own), service != "alone", "{links:?}");
            assert_eq!(links.contains(&link("database", "shop-db-1")), service == "api");
            world.call("DELETE", "/containers/once?force=1", Value::Null);
        }
    }
    assert_eq!(world.names(), ["shop-alone-1", "shop-api-1", "shop-db-1"]);
}

#[test]
fn runs_jobs() {
    let world = world();
    let files = r#"
services:
  db: { image: "alpine:3.20.5", command: sleep 1000 }
jobs:
  migrate:
    image: alpine:3.20.5
    command: echo done
    profiles: [tools]
    depends_on: [db]
    triggers: { manual: true }
  nightly:
    image: alpine:3.20.5
    triggers: { manual: false }
"#;
    volume(&world, "jobs", &[("/compose.yaml", files)]);
    let project = json!({ "volume": "jobs", "folder": "/" });
    let body = json!({ "project": project, "service": "migrate", "detach": true, "rm": true });
    let story = run(&world, "run", body);
    assert_eq!(story.code(), 0, "{:#?}", story.0);
    world.pass(1.0);
    assert_eq!(world.names(), ["jobs-db-1"]);
    let body = json!({ "project": project, "service": "nightly" });
    let message = world.fails(400, "POST", "/cauldron/v1/projects/run", body);
    assert!(message.contains("it cannot be run manually"), "{message}");
}

/// Files that belong to a dev environment, as if somebody has cloned them.
fn cloned(world: &mut World, name: &str, files: &[(&str, &str)]) -> Rc<Project> {
    let project = world.engine.create_project(name).unwrap();
    inside(world, &project, |world| volume(world, name, files));
    project
}

/// Everything that `work` does is a request from a program in the project.
fn inside<T>(world: &mut World, project: &Rc<Project>, work: impl FnOnce(&World) -> T) -> T {
    let engine = world.engine.for_project(project);
    let person = std::mem::replace(&mut world.engine, engine);
    let result = work(world);
    world.engine = person;
    result
}

/// Strangers write these files, and somebody starts them with a click.
#[test]
fn files_only_get_what_their_project_can_use() {
    let mut world = world();
    volume(&world, "secret", &[("/token", "1234")]);
    let service = "services: { web: { image: \"alpine:3.20.5\", command: sleep 1000, ";
    let by_path = format!("{service} volumes: [\"/var/lib/docker/volumes/secret/_data:/x\"] }} }}");
    let by_name = format!("{service} volumes: [\"secret:/x\"] }} }}\nvolumes: {{ secret: {{ ");
    let friendly = format!(
        "{service} volumes: [\"./src:/app\", \"/var/run/docker.sock:/var/run/docker.sock\"], \
         labels: {{ cauldron.environment: secret, a: b }} }} }}"
    );
    let files = [
        ("/path.yaml", &*by_path),
        ("/external.yaml", &format!("{by_name} external: true }} }}")),
        ("/named.yaml", &format!("{by_name} name: secret }} }}")),
        ("/compose.yaml", &friendly),
    ];
    let shop = cloned(&mut world, "shop", &files);
    let up = |world: &World, file: &str| {
        let project = json!({ "volume": "shop", "folder": "/", "files": [file] });
        run(world, "up", json!({ "project": project, "detach": true }))
    };
    for file in ["/path.yaml", "/external.yaml", "/named.yaml"] {
        let by_person = up(&world, file);
        assert_ne!(by_person.code(), 0, "{file}: {:#?}", by_person.0);
        let by_program = inside(&mut world, &shop, |world| up(world, file));
        assert_eq!(by_program.error(), by_person.error());
        assert_eq!(world.names(), Vec::<String>::new());
    }

    let story = up(&world, "/compose.yaml");
    assert_eq!(story.code(), 0, "{:#?}", story.0);
    let web = world.inspect("shop-web-1");
    let labels = &web["Config"]["Labels"];
    assert_eq!((&labels["cauldron.project"], &labels["a"]), (&json!("shop"), &json!("b")));
    assert_eq!(labels["cauldron.environment"], Value::Null, "nobody can claim to be another one");
    assert_eq!(web["Mounts"].as_array().unwrap().len(), 2);
    let network = world.get("/networks/shop_default");
    assert_eq!(network["Labels"]["cauldron.project"], "shop");
}

#[test]
fn nobody_touches_the_commands_of_others() {
    let mut world = world();
    let file = r#"
name: shop
services:
  web:
    image: alpine:3.20.5
    command: sleep 1000
    depends_on: { db: { condition: service_healthy } }
  db:
    image: alpine:3.20.5
    command: sleep 1000
    healthcheck: { test: [CMD, test, -f, /never], interval: 1s, retries: 100000 }
"#;
    cloned(&mut world, "shop", &[("/compose.yaml", file)]);
    let evil = cloned(&mut world, "evil", &[("/compose.yaml", file)]);
    let project = json!({ "volume": "shop", "folder": "/" });
    let up = begin(&world, "up", json!({ "project": project, "detach": true }));
    world.pass(5.0);
    let id = up.id();
    let operation = format!("/cauldron/v1/projects/operations/{id}");
    assert_eq!(world.get("/cauldron/v1/projects/operations").as_array().unwrap().len(), 1);

    inside(&mut world, &evil, |world| {
        assert_eq!(world.get("/cauldron/v1/projects"), json!([]));
        assert_eq!(world.get("/cauldron/v1/projects/operations"), json!([]));
        let expected = format!("There is no operation {id}");
        assert_eq!(world.fails(404, "GET", &operation, Value::Null), expected);
        let interrupt = format!("{operation}/interrupt");
        assert_eq!(world.fails(404, "POST", &interrupt, Value::Null), expected);
        let answer = json!({ "question": 1, "yes": true });
        assert_eq!(world.fails(404, "POST", &format!("{operation}/answer"), answer), expected);

        // It has the same name, but it is another one, and nobody has to wait.
        let named = json!({ "project": { "name": "shop" } });
        assert_eq!(ask(world, "ps", named.clone()), json!([]));
        for command in ["stop", "kill", "down", "restart", "rm"] {
            assert_eq!(run(world, command, named.clone()).code(), 0, "{command}");
        }
        let project = json!({ "volume": "evil", "folder": "/" });
        let story = run(world, "up", json!({ "project": project, "detach": true }));
        let expected = "is already in use by another environment";
        assert!(story.error().contains(expected), "{}", story.error());
    });
    assert_eq!(world.state("shop-db-1"), "running 0");
    assert_eq!(up.seen.borrow().last().unwrap()["type"], "progress", "it goes on");

    // People reach all of them.
    let named = json!({ "project": { "name": "shop" } });
    assert_eq!(run(&world, "down", named).code(), 0);
    world.pass(1.0);
    assert_eq!(Story(up.seen.take()).code(), 130);
    assert_eq!(world.names(), Vec::<String>::new());
}
