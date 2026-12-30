//! Projects that describe their environment in a file `.cauldron`.

use crate::runs::names;
use crate::support::*;
use serde_json::{Value, json};

const COMPOSE: &str = r#"
services:
  db:
    image: busybox:1.36.1-uclibc
    command: sh -c 'sleep 3; touch /ready; sleep 1000000'
    healthcheck: { test: [CMD, test, -f, /ready], interval: 1s }
    stop_signal: KILL
  admin:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    profiles: [tools]
    stop_signal: KILL
"#;

const OWN: &str = r#"
dev:
  image: busybox:1.36.1-uclibc
  environment: { MODE: development }
  volumes: ['packages:/packages', '.:/code']
  setup: [touch /packages/one, 'test -f /code/compose.yaml && touch /two']
  run: { web: npm run dev }
  depends_on: [db]
services:
  mail:
    image: alpine:3.20.5
    command: sleep 1000000
    stop_signal: KILL
    start: on-demand
volumes:
  packages:
"#;

/// A volume with these files.
pub fn files(world: &World, name: &str, files: &[(&str, &str)]) {
    world.call("POST", "/volumes/create", json!({ "Name": name }));
    for (path, text) in files {
        if let Some((folder, _)) = path.rsplit_once('/').filter(|(folder, _)| !folder.is_empty()) {
            let request = format!("/cauldron/v1/files/folder?volume={name}&path={folder}");
            world.call("POST", &request, Value::Null);
        }
        write(world, name, path, text);
    }
}

fn open(world: &World, containers: Value) -> Story {
    run(world, "open", json!({ "name": "team", "containers": containers }))
}

#[test]
fn a_project_describes_the_container_to_work_in() {
    let world = world();
    files(&world, "team", &[("/compose.yaml", COMPOSE), ("/.cauldron", OWN)]);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let expected =
        "configuration done: .cauldron: busybox:1.36.1-uclibc. You work next to db and mail";
    assert_eq!(story.steps()[1], expected);
    let texts = [
        "starts",
        "runs, and its setup waits for db",
        "runs",
        "runs touch /packages/one",
        "runs test -f /code/compose.yaml && touch /two",
    ];
    let seen = story.texts("team-dev");
    assert!(texts.iter().all(|text| seen.iter().any(|other| other == text)), "{seen:#?}");
    let rows = [
        "team-dev running: runs",
        "db running: healthy",
        "admin stopped: starts by hand",
        "mail stopped: ready",
    ];
    assert_eq!(story.rows(), rows);
    assert_eq!(world.names(), ["team-db-1", "team-dev", "team-mail-1"]);

    let made = world.inspect("team-dev");
    let config = &made["Config"];
    assert_eq!(config["WorkingDir"], "/workspaces/team");
    let variables = config["Env"].as_array().unwrap();
    assert!(variables.contains(&json!("MODE=development")), "{variables:?}");
    let mounts = made["Mounts"].as_array().unwrap();
    let mut targets: Vec<&str> =
        mounts.iter().map(|mount| mount["Destination"].as_str().unwrap()).collect();
    targets.sort();
    assert_eq!(
        targets,
        ["/code", "/packages", "/root/.cache", "/var/run/docker.sock", "/workspaces/team"]
    );
    assert_eq!(volumes(&world), ["team", "team_packages"]);
    assert!(config["Labels"]["com.docker.compose.project"].is_null());

    // Only now, because it needs what the setup has made.
    assert_eq!(story.environment()["start"], json!([]));
    let environment = only(&world);
    assert_eq!(
        environment["start"],
        json!([{ "name": "web", "command": "npm run dev", "from": ".cauldron" }])
    );
    assert_eq!(environment["configuration"], ".cauldron");
    let starts: Vec<&Value> =
        environment["containers"].as_array().unwrap().iter().map(|row| &row["starts"]).collect();
    assert_eq!(starts, [&json!(null), &json!(null), &json!("byHand"), &json!("onDemand")]);
}

#[test]
fn startup_source_is_independent_of_the_inferred_image() {
    let world = world();
    files(&world, "team", &[("/.cauldron", "dev: { run: npm run dev }"), ("/package.json", "{}")]);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let environment = only(&world);
    assert_eq!(environment["image"], "node:lts-slim");
    assert_eq!(environment["configuration"], "package.json");
    assert_eq!(environment["start"][0]["command"], "npm run dev");
    assert_eq!(environment["start"][0]["from"], ".cauldron");
}

#[test]
fn startup_source_follows_the_command_on_an_existing_container() {
    let world = world();
    let own = "dev: { image: 'alpine:3.20.5', run: top }";
    let hook = r#"{"image":"alpine:3.20.5","postStartCommand":"top"}"#;
    files(&world, "team", &[("/.cauldron", own), ("/.devcontainer.json", hook)]);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let before = only(&world);
    for (text, from) in [("{}", ".devcontainer.json"), (own, ".cauldron")] {
        write(&world, "team", "/.cauldron", text);
        let story = open(&world, json!(["team-dev"]));
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        let now = only(&world);
        assert_eq!(now["container"], before["container"]);
        assert_eq!(now["configuration"], ".cauldron");
        assert_eq!(now["start"][0]["command"], "top");
        assert_eq!(now["start"][0]["from"], from);
    }
}

#[test]
fn startup_source_distinguishes_an_image_hook_from_the_project_command() {
    let world = world();
    let own = "dev: { build: ., run: top }";
    let label = r#"{"postAttachCommand":"top"}"#;
    let dockerfile = format!("FROM alpine:3.20.5\nLABEL devcontainer.metadata='{label}'\n");
    files(&world, "team", &[("/.cauldron", own), ("/Dockerfile", &dockerfile)]);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let start = only(&world)["start"].take();
    assert_eq!(start[0]["command"], "top");
    assert_eq!(start[1]["command"], "top");
    assert_eq!(start[0]["from"], "devcontainer.metadata");
    assert_eq!(start[1]["from"], ".cauldron");
}

#[test]
fn some_containers_start_when_somebody_wants_them() {
    let world = world();
    files(&world, "team", &[("/compose.yaml", COMPOSE), ("/.cauldron", OWN)]);
    create(&world, json!({ "volume": "team" }));
    for name in ["mail", "admin"] {
        let story = open(&world, json!([name]));
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        assert_eq!(world.inspect(&format!("team-{name}-1"))["State"]["Status"], "running");
        let rows = rows(&only(&world)["containers"]);
        assert!(rows.contains(&format!("{name} running: runs")), "{rows:#?}");
        // By hand means by hand.
        world.post(&format!("/containers/team-{name}-1/stop"));
        let rows = self::rows(&only(&world)["containers"]);
        assert!(rows.contains(&format!("{name} stopped: stopped")), "{rows:#?}");
        assert_eq!(open(&world, json!([name])).end().0, 0);
    }
    // With the project, they are off again.
    let team = json!({ "name": "team" });
    assert_eq!(run(&world, "stop", team.clone()).end().0, 0);
    assert_eq!(only(&world)["start"], json!([]));
    let story = run(&world, "open", team);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let rows = rows(&only(&world)["containers"]);
    let expected = ["admin stopped: starts by hand", "mail stopped: ready"];
    assert_eq!(rows[2..], expected);
    // What has worked does not run again.
    assert!(story.texts("team-dev").iter().all(|text| !text.contains("touch")));

    let message = open(&world, json!(["nobody"])).end();
    assert_eq!(message, (1, "team has no container nobody.".into()));
}

#[test]
fn what_fails_in_the_setup_can_run_again() {
    let world = world();
    let own = |setup: &str| {
        format!(
            "dev: {{ image: 'alpine:3.20.5', setup: ['touch /a', '{setup}', 'touch /c'], run: top }}"
        )
    };
    files(&world, "team", &[("/.cauldron", &own("false")), ("/package.json", "{}")]);
    let story = create(&world, json!({ "volume": "team" }));
    let text = "team-dev: false ended with code 1. Everything else works.";
    assert_eq!(story.end(), (1, text.into()), "{:#?}", story.events());
    // What comes after it needs it.
    let steps = story.steps();
    assert!(steps.iter().all(|step| !step.contains("touch /c")), "{steps:#?}");
    assert_eq!(only(&world)["start"], json!([]));

    write(&world, "team", "/.cauldron", &own("true"));
    let story = open(&world, json!(["team-dev"]));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let steps = ["commands done: true", "commands done: touch /c"];
    let done: Vec<String> =
        story.steps().into_iter().filter(|step| step.contains("done")).collect();
    assert_eq!(done, steps);
    assert_eq!(
        only(&world)["start"],
        json!([{ "name": null, "command": "top", "from": ".cauldron" }])
    );
}

#[test]
fn builds_the_container_to_work_in() {
    let world = world();
    let own = "dev: { build: { context: ., dockerfile: Dev.Dockerfile } }";
    let dockerfile = "FROM alpine:3.20.5\nCOPY Dev.Dockerfile /made-with\nRUN touch /made\n";
    files(&world, "team", &[("/.cauldron", own), ("/Dev.Dockerfile", dockerfile)]);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(world.inspect("team-dev")["Config"]["Image"], "team-dev");
    assert_eq!(read_file(&world, "team-dev", "/made-with"), dockerfile);
    let row = &only(&world)["containers"][0];
    assert_eq!((&row["dockerfile"], &row["image"]), (&json!("Dev.Dockerfile"), &json!(null)));
}

#[test]
fn a_mistake_in_it_does_not_stop_anybody() {
    let world = world();
    files(&world, "team", &[("/.cauldron", "dev:\n  imagee: alpine"), ("/package.json", "{}")]);
    let story = create(&world, json!({ "volume": "team" }));
    let (code, text) = story.end();
    assert_eq!(code, 1);
    assert!(text.starts_with(".cauldron:2: ") && text.contains("did you mean"), "{text}");
    assert_eq!(world.inspect("team-dev")["State"]["Status"], "running");
}

#[test]
fn says_what_people_have_to_bring_along() {
    let world = world();
    let own = "
dev: { image: 'alpine:3.20.5' }
needs:
  env:
    STRIPE_KEY: Test key from dashboard.stripe.com
    LEVEL: { default: info }
    DSN: { optional: true }
  files: [~/.aws]
";
    files(&world, "team", &[("/.cauldron", own)]);
    // A script does not get half of it.
    let story =
        run(&world, "create", json!({ "from": { "volume": "team" }, "ifMissing": "refuse" }));
    let text = "team needs STRIPE_KEY (Test key from dashboard.stripe.com) and ~/.aws, and they are \
                not here. Variables can be in .env.";
    assert_eq!(story.end(), (1, text.into()));
    // It is the same if nobody has a page open.
    let story = run(&world, "open", json!({ "name": "team" }));
    assert_eq!(story.end(), (1, text.into()));
    assert!(world.names().is_empty());

    write(&world, "team", "/.env", "STRIPE_KEY=sk_test\n");
    let story = run(&world, "open", json!({ "name": "team", "ifMissing": "warn" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let message = story.of_type("message").pop().unwrap();
    assert_eq!(message["text"], "team needs ~/.aws, and it is not here.");
    let made = world.inspect("team-dev");
    let variables = made["Config"]["Env"].as_array().unwrap();
    for variable in ["STRIPE_KEY=sk_test", "LEVEL=info"] {
        assert!(variables.contains(&json!(variable)), "{variables:?}");
    }
    let environment = only(&world);
    let needs = environment["needs"].as_array().unwrap().iter();
    let states: Vec<_> = needs.map(|need| (&need["name"], &need["state"])).collect();
    let expected = [
        (json!("STRIPE_KEY"), json!("given")),
        (json!("LEVEL"), json!("default")),
        (json!("DSN"), json!("missing")),
        (json!("~/.aws"), json!("skipped")),
    ];
    assert_eq!(states, expected.iter().map(|(name, state)| (name, state)).collect::<Vec<_>>());
}

#[test]
fn everything_starts_again_after_the_page_was_closed() {
    let world = world();
    files(&world, "team", &[("/compose.yaml", COMPOSE), ("/.cauldron", "dev: { run: top }")]);
    create(&world, json!({ "volume": "team" }));
    let world = with_environments(world.restart());
    // The stand-in forgets the files of volumes.
    write(&world, "team", "/compose.yaml", COMPOSE);
    write(&world, "team", "/.cauldron", "dev: { run: top }");
    let story = run(&world, "open", json!({ "name": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let environment = only(&world);
    let rows = rows(&environment["containers"]);
    assert_eq!(rows[..2], ["team-dev running: runs", "db running: healthy"]);
    assert_eq!(
        environment["start"],
        json!([{ "name": null, "command": "top", "from": ".cauldron" }])
    );
}

#[test]
fn what_ran_comes_back_with_the_engine() {
    let own = "dev: { run: top }";
    // The stand-in forgets the files of volumes.
    let restart = |world: World| {
        let world = with_environments(world.restart());
        write(&world, "team", "/compose.yaml", COMPOSE);
        write(&world, "team", "/.cauldron", own);
        world
    };
    let world = world();
    files(&world, "team", &[("/compose.yaml", COMPOSE), ("/.cauldron", own)]);
    create(&world, json!({ "volume": "team" }));

    // Nobody sees it without what happens to it.
    let world = restart(world);
    let first = only(&world);
    assert_eq!(first["operation"]["command"], "open");
    assert!(first["operation"]["ended"].is_null(), "{first:#?}");
    world.pass(60.0);
    let environment = only(&world);
    assert_eq!(environment["operation"]["code"], 0, "{environment:#?}");
    assert_eq!(
        rows(&environment["containers"])[..2],
        ["team-dev running: runs", "db running: healthy"]
    );

    // The page can break because of it, and then the next one has to work.
    let world = restart(world);
    only(&world);
    let world = restart(world);
    world.pass(60.0);
    assert_eq!(only(&world)["state"], "exited");

    // What somebody has stopped stays so.
    assert_eq!(run(&world, "open", json!({ "name": "team" })).end().0, 0);
    assert_eq!(run(&world, "stop", json!({ "name": "team" })).end().0, 0);
    let world = restart(world);
    only(&world);
    world.pass(60.0);
    let environment = only(&world);
    assert_eq!(
        (&environment["state"], &environment["operation"]),
        (&json!("exited"), &json!(null))
    );
}

#[test]
fn says_why_something_does_not_start_again() {
    let world = world();
    files(&world, "team", &[("/compose.yaml", COMPOSE), ("/.cauldron", "")]);
    create(&world, json!({ "volume": "team" }));
    world.post("/containers/team-db-1/stop");
    assert_eq!(rows(&only(&world)["containers"])[1], "db stopped: stopped");
    let error = wci_core::host::RuntimeError::Failed("The volume is damaged".into());
    world.simulation.runtime().fail_next(error);
    world.fails(500, "POST", "/containers/team-db-1/start", Value::Null);
    let environment = only(&world);
    assert_eq!(rows(&environment["containers"])[1], "db failed: The volume is damaged");
    assert_eq!(environment["containers"][1]["problem"]["text"], "The volume is damaged");
}

#[test]
fn a_slow_database_does_not_stop_others() {
    let world = world();
    let compose = "
services:
  api:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    depends_on: { db: { condition: service_healthy } }
  db:
    image: busybox:1.36.1-uclibc
    command: sh -c 'sleep 60; touch /ready; sleep 1000000'
    healthcheck: { test: [CMD, test, -f, /ready], interval: 1s, retries: 2 }
";
    files(&world, "team", &[("/compose.yaml", compose), ("/.cauldron", "")]);
    let story = begin(&world, "create", json!({ "from": { "volume": "team" } }));
    world.pass(30.0);
    let row = "db working: started, not ready yet";
    assert!(story.rows().iter().any(|it| it.starts_with(row)), "{:#?}", story.rows());
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.rows());
    assert_eq!(world.state("team-api-1"), "running 0");
}

#[test]
fn a_build_that_fails_says_why_and_stops_nobody_else() {
    let world = world();
    let compose = "
services:
  web:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    depends_on: [api]
  api:
    build: { dockerfile: Api.Dockerfile }
    depends_on: { db: { condition: service_healthy } }
  db:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    healthcheck: { test: [CMD, 'true'], interval: 1s }
";
    let dockerfile = "FROM alpine:3.20.5\nRUN echo no such package; exit 1\n";
    let own = "dev: { image: 'alpine:3.20.5' }";
    let all = [("/compose.yaml", compose), ("/Api.Dockerfile", dockerfile), ("/.cauldron", own)];
    files(&world, "team", &all);
    let story = create(&world, json!({ "volume": "team" }));
    let (code, error) = story.end();
    assert!(code == 1 && error.starts_with("api: "), "{error}");
    let rows = story.rows();
    assert_eq!(rows[3], "db running: healthy", "{rows:#?}");
    assert_eq!(rows[1], "web waiting: waits for api");
    let environment = only(&world);
    let api = environment["containers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["name"] == "api")
        .unwrap();
    assert_eq!(api["text"], "step 2 of 2 failed: echo no such package; exit 1", "{api:#?}");
    let problem = &api["problem"];
    assert_ne!(problem["text"], api["text"], "{problem:#?}");
    assert_eq!(problem["output"], json!(["no such package"]), "{problem:#?}");
    assert_eq!(problem["range"]["file"], "Api.Dockerfile", "{problem:#?}");
}

#[test]
fn a_rebuild_takes_the_container_of_devcontainer_json() {
    let world = world();
    files(&world, "team", &[("/package.json", "{}")]);
    create(&world, json!({ "volume": "team" }));
    let file = r#"{
        // Written by hand, after the project was opened.
        "image": "alpine:3.20.5",
        "containerEnv": { "TEAM": "owls" },
        "runArgs": ["--gpus=all", "--cap-add", "SYS_PTRACE", "-m2g", "--sysctl=net.core.somaxconn=9", "--ulimit", "nofile=5:9", "--add-host=here:host-gateway", "--env-file", ".env.dev", "--env-file", "gone.env", "-v", "cache:/cache"],
        "postCreateCommand": "make tools",
    }"#;
    files(&world, "team", &[("/.devcontainer/devcontainer.json", file), ("/.env.dev", "PRICE=5$")]);
    let story = run(&world, "rebuild", json!({ "name": "team" }));
    let events = format!("{:?}", story.events());
    assert!(
        events.contains("leaves this out of .devcontainer/devcontainer.json: runArgs --gpus all"),
        "{events}"
    );
    assert!(events.contains("make tools") && !events.contains("npm install"), "{events}");
    let details = world.inspect("team-dev");
    assert_eq!(details["Config"]["Image"], "alpine:3.20.5");
    let variables = details["Config"]["Env"].as_array().unwrap();
    assert!(variables.contains(&json!("TEAM=owls")), "{variables:?}");
    assert!(variables.contains(&json!("PRICE=5$")), "{variables:?}");
    let host = &details["HostConfig"];
    assert_eq!(host["CapAdd"], json!(["CAP_SYS_PTRACE"]), "{host}");
    assert_eq!(host["Memory"], 2_u64 << 30);
    assert_eq!(host["Sysctls"], json!({ "net.core.somaxconn": "9" }));
    assert_eq!(host["Ulimits"], json!([{ "Name": "nofile", "Soft": 5, "Hard": 9 }]));
    assert!(host["ExtraHosts"][0].as_str().unwrap().starts_with("here"), "{host}");
    assert!(volumes(&world).contains(&"team_cache".into()), "{:?}", volumes(&world));
    let environment = only(&world);
    assert_eq!(environment["configuration"], ".devcontainer/devcontainer.json");
    let left =
        json!([{ "from": ".devcontainer/devcontainer.json", "parts": ["runArgs --gpus all"] }]);
    assert_eq!(environment["leftOut"], left);
    // The next container has it, or nobody wants it any more.
    let file = r#"{ "image": "alpine:3.20.5" }"#;
    write(&world, "team", "/.devcontainer/devcontainer.json", file);
    // Nobody has written on the volume that it belongs to a project. It is still there all the time.
    let story = begin(&world, "rebuild", json!({ "name": "team" }));
    for _ in 0..200 {
        world.pass(0.01);
        assert_eq!(only(&world)["name"], "team");
    }
    world.pass(300.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(only(&world)["leftOut"].is_null());
    let file = r#"{ "image": "alpine:3.20.5", "runArgs": ["--sysctl", "vm.swappiness=1"] }"#;
    write(&world, "team", "/.devcontainer/devcontainer.json", file);
    assert_eq!(run(&world, "rebuild", json!({ "name": "team" })).end().0, 1);
    assert_eq!(only(&world)["volume"], "team");
    write(&world, "team", "/.devcontainer/devcontainer.json", r#"{ "image": "alpine:3.20.5" }"#);
    assert_eq!(run(&world, "open", json!({ "name": "team" })).end().0, 0);
}

#[test]
fn a_project_is_where_its_files_want_it() {
    let world = world();
    let story = begin(&world, "create", json!({ "from": { "git": "git.test/acme/placed" } }));
    // Windows open as soon as there is a volume, and need the right folder then.
    let mut folders = Vec::new();
    while world.names().is_empty() {
        world.pass(0.1);
        let project = only(&world);
        if !project["volume"].is_null() {
            folders.push(project["folder"].clone());
        }
    }
    world.pass(300.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    folders.dedup();
    assert_eq!(folders, ["/src/placed"]);
    let details = world.inspect("placed-dev");
    assert_eq!(details["Config"]["WorkingDir"], "/src/placed");
    assert_eq!(details["Mounts"][1]["Destination"], "/src/placed", "{details}");
    let project = only(&world);
    assert_eq!((&project["folder"], &project["volumePath"]), (&json!("/src/placed"), &json!("/")));
    assert!(project["leftOut"].is_null(), "{project}");

    // Without its container, it is still there. The next one has what the files say then.
    world.send("DELETE", "/containers/placed-dev?force=1", Value::Null, false);
    assert_eq!(only(&world)["folder"], "/src/placed");
    write(&world, "placed", "/.cauldron", "dev: { image: 'alpine:3.20.5', working_dir: /app/ }");
    run(&world, "open", json!({ "name": "placed" }));
    assert_eq!(only(&world)["folder"], "/app");
    assert_eq!(world.inspect("placed-dev")["Config"]["WorkingDir"], "/app");
    write(&world, "placed", "/.cauldron", "dev: { image: 'alpine:3.20.5', working_dir: app }");
    // The editor underlines it.
    run(&world, "rebuild", json!({ "name": "placed" }));
    assert_eq!(only(&world)["folder"], "/workspaces/placed");
}

/// The database is at `localhost`, as in the templates of Dev Containers.
const NEXT_TO_IT: &str = r#"
services:
  app:
    image: alpine:3.20.5
    command: sleep infinity
    network_mode: service:db
    environment: { DB_HOST: localhost }
    volumes: ['../..:/workspaces:cached', 'cache:/cache']
    privileged: true
  db:
    image: busybox:1.36.1-uclibc
    command: sh -c 'sleep 3; touch /ready; sleep 1000000'
    healthcheck: { test: [CMD, test, -f, /ready], interval: 1s }
    stop_signal: KILL
  admin:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    stop_signal: KILL
  mail:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    stop_signal: KILL
volumes:
  cache:
"#;

#[test]
fn the_container_takes_the_place_of_a_service() {
    let world = world();
    let file = r#"{
        "dockerComposeFile": "docker-compose.yml",
        "service": "app",
        "runServices": ["mail"],
        "workspaceFolder": "/workspaces/${localWorkspaceFolderBasename}",
        "postCreateCommand": "touch /data",
    }"#;
    let all = [
        ("/.devcontainer/devcontainer.json", file),
        ("/.devcontainer/docker-compose.yml", NEXT_TO_IT),
        // Somebody uses this one without an editor.
        ("/compose.yaml", COMPOSE),
    ];
    files(&world, "team", &all);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let environment = only(&world);
    assert_eq!(
        rows(&environment["containers"]),
        [
            "team-dev running: runs",
            "db running: healthy",
            "admin stopped: starts by hand",
            "mail running: runs",
        ]
    );
    assert_eq!(environment["configuration"], ".devcontainer/devcontainer.json");
    assert_eq!(environment["folder"], "/workspaces/team");
    let left = json!([{
        "from": ".devcontainer/docker-compose.yml",
        "parts": ["privileged of the service app"],
    }]);
    assert_eq!(environment["leftOut"], left);
    // It is the service, only with the project in it.
    let details = world.inspect("team-dev");
    assert!(details["Config"]["Env"].to_string().contains("DB_HOST=localhost"), "{details}");
    let mounts = details["Mounts"].as_array().unwrap().iter();
    let mounts: Vec<_> = mounts.map(|it| it["Destination"].as_str().unwrap()).collect();
    assert!(mounts.contains(&"/cache") && mounts.contains(&"/workspaces/team"), "{mounts:?}");
    assert!(!mounts.contains(&"/workspaces"), "{mounts:?}");
    let network = |id: &Value| json!(format!("container:{}", id.as_str().unwrap()));
    let mode = |name: &str| world.inspect(name)["HostConfig"]["NetworkMode"].take();
    assert_eq!(mode("team-db-1"), network(&details["Id"]));
    let place = &details["NetworkSettings"]["Networks"]["team_default"];
    let aliases = place["Aliases"].as_array().unwrap();
    assert!(aliases.contains(&json!("app")) && aliases.contains(&json!("db")), "{place}");
    // The setup needs the database.
    let texts = story.texts("team-dev");
    assert!(texts.contains(&"runs, and its setup waits for db".into()), "{texts:?}");

    // The next container has another network, and the services come along.
    run(&world, "rebuild", json!({ "name": "team" }));
    let next = world.inspect("team-dev")["Id"].take();
    assert_ne!(next, details["Id"]);
    assert_eq!(mode("team-db-1"), network(&next));
    assert_eq!(rows(&only(&world)["containers"])[1], "db running: healthy");
    run(&world, "stop", json!({ "name": "team" }));
    run(&world, "open", json!({ "name": "team" }));
    assert_eq!(rows(&only(&world)["containers"])[1], "db running: healthy");

    // A service that is not there is a mistake in the file, and the project opens all the same.
    let file = file.replace(r#""app""#, r#""web""#);
    write(&world, "team", "/.devcontainer/devcontainer.json", &file);
    let story = run(&world, "rebuild", json!({ "name": "team" }));
    assert_eq!(story.end(), (1, "dev.service: there is no service web".into()));
    assert_eq!(rows(&only(&world)["containers"])[0], "team-dev running: runs");
}

#[test]
fn features_are_added_to_the_image() {
    let world = world();
    let file = r#"{
        "image": "alpine:3.20.5",
        "remoteUser": "nobody",
        "features": { "Features.test/tools/hello:1": { "greeting": "it's me" }, "./own": {} },
    }"#;
    let all = [
        ("/.devcontainer/devcontainer.json", file),
        ("/.devcontainer/own/devcontainer-feature.json", r#"{ "id": "own", "init": true }"#),
        ("/.devcontainer/own/install.sh", "echo own"),
    ];
    files(&world, "team", &all);
    let story = create(&world, json!({ "volume": "team" }));
    let events = format!("{:?}", story.events());
    assert_eq!(story.end(), (0, String::new()), "{events}");
    let adding = "Adding own from the environment, hello:1 from features.test/tools";
    assert!(events.contains(adding), "{events}");
    assert!(events.contains("step 4 of 4: adding hello:1"), "{events}");
    let environment = only(&world);
    let names =
        json!(["/.devcontainer/own", "features.test/tools/base:1", "features.test/tools/hello:1"]);
    assert_eq!(environment["features"], names);
    assert!(environment["leftOut"].is_null(), "{environment}");
    let details = world.inspect("team-dev");
    let (config, host) = (&details["Config"], &details["HostConfig"]);
    assert_eq!(config["User"], "nobody");
    assert!(config["Env"].as_array().unwrap().contains(&json!("BASE=yes")), "{config}");
    assert_eq!(host["CapAdd"], json!(["CAP_SYS_PTRACE"]), "{host}");
    let start = "/usr/local/share/hello.sh\nexec sleep 2147483647";
    assert_eq!(config["Entrypoint"], json!(["/bin/sh", "-c", start]));
    assert!(events.contains("hello feature"), "{events}");

    // One that nobody has any more leaves a container without it, and says why.
    let file = r#"{ "image": "alpine:3.20.5", "features": { "features.test/old/gone:1": {} } }"#;
    write(&world, "team", "/.devcontainer/devcontainer.json", file);
    run(&world, "rebuild", json!({ "name": "team" }));
    let environment = only(&world);
    let problem = environment["containers"][0]["problem"]["text"].as_str().unwrap().to_string();
    assert!(problem.contains("features.test/old/gone:1 not found"), "{problem}");
    assert!(problem.ends_with("manifest unknown."), "{problem}");
    assert_eq!(world.inspect("team-dev")["Config"]["Image"], "alpine:3.20.5");
}

/// Some do not know the newest Debian. The others have nothing to do with that.
#[test]
fn a_feature_that_fails_takes_only_those_along_that_need_it() {
    let world = world();
    let file = r#"{
        "image": "alpine:3.20.5",
        "features": { "features.test/tools/hello:1": {}, "features.test/tools/needy:1": {}, "features.test/old/gone:1": {} },
        "containerEnv": { "PATH": "/opt/hello/bin:${containerEnv:PATH}", "HERE": "${containerEnv:NOTHING}." },
        "mounts": [{ "type": "volume", "target": "/cache" }],
        "postCreateCommand": "make-it"
    }"#;
    files(&world, "team", &[("/.devcontainer/devcontainer.json", file)]);
    let story = create(&world, json!({ "volume": "team" }));
    let events = format!("{:?}", story.events());
    let details = world.inspect("team-dev");
    let env = details["Config"]["Env"].as_array().unwrap();
    assert!(env.contains(&json!("BASE=yes")), "{env:?}");
    let path = "PATH=/opt/hello/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    assert!(env.contains(&json!(path)), "{env:?}");
    assert!(env.contains(&json!("HERE=.")), "{env:?}");
    assert!(events.contains("hello feature"), "{events}");
    let mounts = details["Mounts"].as_array().unwrap();
    assert!(mounts.iter().any(|it| it["Destination"] == "/cache" && it["Type"] == "volume"));

    // The first problem stays in front, because it can be the reason for the next one.
    let problem = only(&world)["containers"][0]["problem"].take();
    let text = problem["text"].as_str().unwrap();
    let parts = [
        "features.test/old/gone:1 not found",
        "broken:1 failed with code 3, so needy:1 is missing too.",
        " After that, ",
        "make-it",
    ];
    let places: Vec<_> = parts.iter().map(|part| text.find(part)).collect();
    assert!(places.is_sorted() && places[0].is_some(), "{text}");
    assert!(format!("{}", problem["output"]).contains("This system is too new"), "{problem}");
}

/// Some scripts ignore that a download has failed. A project without Node then looks like a mistake in
/// its own code.
#[test]
fn a_feature_that_has_brought_nothing_is_named_until_it_is_built_again() {
    let world = world();
    let dev = |features: &str, command: &str| {
        format!(
            r#"{{ "image": "alpine:3.20.5", "features": {{ {features} }}, "postCreateCommand": "{command}" }}"#
        )
    };
    let path = "/.devcontainer/devcontainer.json";
    let hollow = r#""features.test/tools/hollow:1": {}"#;
    let partly = r#""features.test/tools/partly:1": {}"#;
    files(&world, "team", &[(path, &dev(&format!("{hollow}, {partly}"), "true"))]);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "it still works for everything else");
    let text = "Feature hollow:1 was not installed.";
    let detail = "/opt/none/bin and /opt/hollow are missing";
    let about_image = json!({ "text": text, "detail": detail });
    let log = format!("Feature hollow:1 was not installed: {detail}.");
    assert!(format!("{:?}", story.events()).contains(&log), "{:#?}", story.events());
    assert_eq!(only(&world)["imageProblem"], about_image);
    assert_eq!(only(&world)["containers"][0]["problem"], Value::Null);

    // It is about this container, so the next start does not change that. The next container does.
    run(&world, "stop", json!({ "name": "team" }));
    run(&world, "open", json!({ "name": "team" }));
    assert_eq!(only(&world)["imageProblem"], about_image);
    // The cache has the same. And what fails now can have its reason there.
    write(&world, "team", path, &dev(hollow, "make-it"));
    run(&world, "rebuild", json!({ "name": "team" }));
    let environment = only(&world);
    assert_eq!(environment["imageProblem"], about_image);
    let problem = environment["containers"][0]["problem"]["text"].as_str().unwrap();
    assert!(problem.starts_with(text) && problem.contains("After that, make-it"), "{problem}");
    write(&world, "team", path, &dev(partly, "true"));
    run(&world, "rebuild", json!({ "name": "team" }));
    assert_eq!(only(&world)["imageProblem"], Value::Null);
}

/// Its shell ends with 127 then, as if something were missing in the image.
#[test]
fn no_feature_is_to_blame_when_the_browser_gives_no_memory() {
    let world = world();
    let file = r#"{ "image": "alpine:3.20.5", "features": { "features.test/tools/broken:1": {}, "features.test/tools/hello:1": {} } }"#;
    files(&world, "team", &[("/.devcontainer/devcontainer.json", file)]);
    world.simulation.runtime().lose_room();
    create(&world, json!({ "volume": "team" }));
    let problem = only(&world)["containers"][0]["problem"].take();
    let text = "The browser gives this tab no more memory, so no feature was added.";
    assert_eq!(problem["text"], text, "{problem}");
}

/// It is meant for the PC, and mostly makes a file that the containers need.
#[test]
fn a_command_for_the_pc_runs_in_a_container_of_the_project() {
    let world = world();
    let file = r#"{
        "dockerComposeFile": "../compose.yaml",
        "service": "app",
        "initializeCommand": { "env": "echo WHO=owls | tee ${localWorkspaceFolder}/.env", "wait": ["sleep", "5"], "pc": "echo no such thing; exit 3" }
    }"#;
    let compose = "services: { app: { image: 'alpine:3.20.5', env_file: .env } }";
    let all = [("/.devcontainer/devcontainer.json", file), ("/compose.yaml", compose)];
    files(&world, "team", &all);
    let story = begin(&world, "create", json!({ "from": { "volume": "team" } }));
    world.pass(4.0);
    let helper = names(&world).into_iter().find(|name| name.starts_with("cauldron-helper-"));
    let details = world.inspect(&helper.expect("it runs before the others"));
    // So it has the rights of the project, and not those of the person.
    assert_eq!(details["Config"]["Labels"]["cauldron.project"], "team");
    let mounts = details["Mounts"].as_array().unwrap();
    let has = |target: &str| mounts.iter().any(|it| it["Destination"] == target);
    assert!(has("/workspaces/team") && has("/var/run/docker.sock"), "{mounts:?}");
    assert_eq!(names(&world).len(), 1, "nothing else is there yet");

    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let env = world.inspect("team-dev")["Config"]["Env"].to_string();
    assert!(env.contains("WHO=owls"), "{env}");
    assert_eq!(names(&world), ["team-dev"]);
    let events = format!("{:?}", story.events());
    assert!(events.contains("exit 3 did not work: no such thing."), "{events}");
    assert!(!events.contains("leaves this out"), "{events}");
    let failed = "echo no such thing; exit 3, which does not work in a container";
    let left_out = json!([{ "from": ".devcontainer/devcontainer.json", "parts": [failed] }]);
    assert_eq!(only(&world)["leftOut"], left_out);
    assert_eq!(run(&world, "open", json!({ "name": "team" })).end(), (0, String::new()));
    assert_eq!(only(&world)["leftOut"], left_out, "it is the same container");

    // The files are not there to run something when somebody only wants to look at them.
    files(&world, "look", &all);
    let look = json!({ "from": { "volume": "look" }, "filesOnly": true });
    let story = run(&world, "create", look);
    assert!(!format!("{:?}", story.events()).contains("Before the container"));
}

/// One of seven repositories has one, and Docker takes none in the names of images.
#[test]
fn a_project_can_have_capital_letters() {
    let world = world();
    let file = r#"{ "build": { "dockerfile": "Dockerfile" },
        "features": { "features.test/tools/hello:1": {} } }"#;
    let compose = "services: { web: { build: { dockerfile_inline: 'FROM alpine:3.20.5' }, command: sleep 1000000, stop_signal: KILL } }";
    let all = [
        ("/.devcontainer/devcontainer.json", file),
        ("/.devcontainer/Dockerfile", "FROM alpine:3.20.5\n"),
        ("/compose.yaml", compose),
    ];
    files(&world, "My.Shop", &all);
    let story = create(&world, json!({ "volume": "My.Shop" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(names(&world), ["My.Shop-dev", "My.Shop-web-1"]);
    assert_eq!(world.inspect("My.Shop-dev")["Config"]["Image"], "my.shop-dev");
    assert_eq!(world.inspect("My.Shop-web-1")["Config"]["Image"], "my.shop-web");
    let rows = only(&world)["containers"].take();
    let states: Vec<_> = rows.as_array().unwrap().iter().map(|row| &row["state"]).collect();
    assert_eq!(states, ["running", "running"]);

    // The page sends the name back that it has read in the list.
    let (status, list) = world.call("GET", "/cauldron/v1/projects", Value::Null);
    assert_eq!((status, &list[0]["name"]), (200, &json!("My.Shop")), "{list}");
    let end = run(&world, "stop", json!({ "name": "My.Shop" })).end();
    assert_eq!(end, (0, String::new()));
}

#[test]
fn the_label_of_an_image_says_who_works_there() {
    let world = world();
    let file = r#"{ "build": { "dockerfile": "Dockerfile" }, "containerEnv": { "B": "file" },
        "customizations": { "vscode": { "extensions": ["-one.one", "three.three"] } } }"#;
    let label = r#"[{ "customizations": { "vscode": { "extensions": ["one.one", "two.two@2.0.0"] } } }, { "remoteUser": "root", "containerEnv": { "A": "image", "B": "image" } }, { "remoteUser": "nobody", "postCreateCommand": "make it", "privileged": true }]"#;
    let dockerfile = format!("FROM alpine:3.20.5\nLABEL devcontainer.metadata='{label}'\n");
    let all =
        [("/.devcontainer/devcontainer.json", file), ("/.devcontainer/Dockerfile", &*dockerfile)];
    files(&world, "team", &all);
    let story = create(&world, json!({ "volume": "team" }));
    let events = format!("{:?}", story.events());
    assert!(events.contains("make it") && events.contains("privileged"), "{events}");
    let details = world.inspect("team-dev");
    assert_eq!(details["Config"]["User"], "nobody");
    let variables = details["Config"]["Env"].as_array().unwrap();
    for wanted in ["A=image", "B=file"] {
        assert!(variables.contains(&json!(wanted)), "{variables:?}");
    }
    assert_eq!(only(&world)["leftOut"][0]["parts"], json!(["privileged"]));
    assert_eq!(only(&world)["extensions"], json!(["two.two", "three.three"]));

    // It is the same after the next start, and what the file says counts more.
    run(&world, "stop", json!({ "name": "team" }));
    run(&world, "open", json!({ "name": "team" }));
    assert_eq!(only(&world)["leftOut"][0]["parts"], json!(["privileged"]));
    assert_eq!(only(&world)["extensions"], json!(["two.two", "three.three"]));
    let file = r#"{ "build": { "dockerfile": "Dockerfile" }, "remoteUser": "root" }"#;
    write(&world, "team", "/.devcontainer/devcontainer.json", file);
    run(&world, "rebuild", json!({ "name": "team" }));
    assert_eq!(world.inspect("team-dev")["Config"]["User"], "root");
}

#[test]
fn a_second_try_in_the_same_operation_says_why_it_fails() {
    let world = world();
    let compose = "services: { api: { image: 'redis:999', env_file: .env }, db: { image: 'busybox:1.36.1-uclibc', command: sleep 1000000 } }";
    let own = "dev: { image: 'alpine:3.20.5' }";
    files(
        &world,
        "team",
        &[("/compose.yaml", compose), ("/.env.example", "A=\n"), ("/.cauldron", own)],
    );
    let story = begin(&world, "create", json!({ "from": { "volume": "team" } }));
    world.pass(30.0);
    let api = || {
        let environment = only(&world);
        let all = environment["containers"].as_array().unwrap();
        all.iter().find(|it| it["name"] == "api").unwrap().clone()
    };
    let before = api();
    assert_eq!(before["state"], "failed", "{before:#}");
    assert_eq!(before["text"], "no image", "{before:#}");
    write(&world, "team", "/.env", "A=1\n");
    world.pass(300.0);
    let (code, error) = story.end();
    assert_eq!(code, 1, "expected failure, got code {code} ({error:?})");
    let row = api();
    assert_eq!(row["state"], "failed", "{row:#}");
    assert_eq!(row["text"], "no image", "{row:#}");
    let text = row["problem"]["text"].as_str().unwrap_or_default();
    assert!(text.contains("redis"), "the reason is missing: {row:#}");
    let downloads =
        story.texts("api").into_iter().filter(|step| step.contains("downloading")).count();
    assert_eq!(downloads, 2, "expected second download attempt: {:?}", story.texts("api"));
}

#[test]
fn a_second_try_in_the_same_operation_can_succeed() {
    let world = world();
    let compose = "services: { api: { image: '${IMG}', command: sleep 1000000, env_file: .env }, db: { image: 'busybox:1.36.1-uclibc', command: sleep 1000000 } }";
    let own = "dev: { image: 'alpine:3.20.5' }";
    files(
        &world,
        "team",
        &[("/compose.yaml", compose), ("/.env.example", "IMG=redis:999\n"), ("/.cauldron", own)],
    );
    let story = begin(&world, "create", json!({ "from": { "volume": "team" } }));
    world.pass(30.0);
    let api = || {
        let environment = only(&world);
        let all = environment["containers"].as_array().unwrap();
        all.iter().find(|it| it["name"] == "api").unwrap().clone()
    };
    let before = api();
    assert_eq!(before["state"], "failed", "{before:#}");
    assert_eq!(before["text"], "no image", "{before:#}");
    write(&world, "team", "/.env", "IMG=busybox:1.36.1-uclibc\n");
    world.pass(300.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let row = api();
    assert_eq!(row["state"], "running", "{row:#}");
    assert_eq!(row["text"], "runs", "{row:#}");
    assert!(row["problem"].is_null(), "{row:#}");
    let steps = story.texts("api");
    assert!(
        steps.iter().any(|step| step == "no image")
            && steps.last().map(String::as_str) == Some("runs"),
        "{steps:?}"
    );
}
