//! Projects that somebody only wants to run, and may work on later.

use crate::limits::inside;
use crate::support::*;
use serde_json::{Value, json};

const COMPOSE: &str = r#"
services:
  web:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    ports: ["8080:80"]
    stop_signal: KILL
    depends_on: [db]
  db:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    volumes: ["data:/data"]
    stop_signal: KILL
volumes:
  data:
"#;

/// Makes one from a folder with these files.
fn from_folder(world: &World, name: &str, files: &[(&str, &str)]) -> Story {
    let from = json!({ "from": { "folder": name }, "runsOnly": true });
    assert_eq!(run(world, "create", from).end(), (0, String::new()));
    for (path, text) in files {
        write(world, name, path, text);
    }
    run(world, "open", json!({ "name": name }))
}

fn look(world: &World, files: Value) -> Value {
    world.call("POST", "/cauldron/v1/environments/look", json!({ "files": files })).1
}

pub fn names(world: &World) -> Vec<String> {
    let all = world.get("/containers/json?all=1");
    let names = all.as_array().unwrap().iter();
    let mut names: Vec<String> =
        names.map(|it| it["Names"][0].as_str().unwrap().trim_start_matches('/').into()).collect();
    names.sort();
    names
}

#[test]
fn runs_a_compose_file_without_a_container_to_work_in() {
    let world = world();
    let story = from_folder(&world, "blog", &[("/compose.yaml", COMPOSE)]);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(story.steps()[1], "configuration done: compose.yaml: web and db");
    assert_eq!(names(&world), ["blog-db-1", "blog-web-1"]);
    let environment = only(&world);
    assert_eq!(rows(&environment["containers"]), ["web running: runs", "db running: runs"]);
    let keys = ["runsOnly", "container", "state", "project", "text"];
    let expected = [json!(true), Value::Null, json!("running"), json!("blog"), Value::Null];
    assert_eq!(keys.map(|key| environment[key].clone()), expected);
    assert_eq!(environment["configuration"], "compose.yaml");

    // Stopping, starting and removing are the same as for all projects.
    assert_eq!(run(&world, "stop", json!({ "name": "blog" })).end().0, 0);
    let environment = only(&world);
    assert_eq!(environment["state"], "exited");
    assert_eq!(rows(&environment["containers"]), ["web stopped: stopped", "db stopped: stopped"]);
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end().0, 0);
    assert_eq!(names(&world), ["blog-db-1", "blog-web-1"]);
    assert_eq!(only(&world)["state"], "running");
    assert_eq!(run(&world, "rm", json!({ "name": "blog", "volumes": true })).end().0, 0);
    assert_eq!((names(&world), volumes(&world)), (vec![], vec![]));
}

#[test]
fn work_begins_without_a_restart() {
    let world = world();
    from_folder(&world, "blog", &[("/compose.yaml", COMPOSE)]);
    let ids = || ["blog-web-1", "blog-db-1"].map(|name| world.inspect(name)["Id"].clone());
    let started = || {
        ["blog-web-1", "blog-db-1"].map(|name| world.inspect(name)["State"]["StartedAt"].clone())
    };
    let before = (ids(), started());

    // Something else has the name of the container to work in. Then nothing changes.
    let settings = json!({ "Image": "busybox:1.36.1-uclibc", "Cmd": ["sh"] });
    world.call("POST", "/containers/create?name=blog-dev", settings);
    let work = json!({ "name": "blog", "work": true });
    let (status, answer) = world.call("POST", "/cauldron/v1/environments/open", work.clone());
    let text = "There is already a blog-dev. Choose another name.";
    assert_eq!((status, answer["message"].as_str()), (400, Some(text)));
    assert_eq!(only(&world)["runsOnly"], true);
    world.call("DELETE", "/containers/blog-dev", Value::Null);

    let story = run(&world, "open", work);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let environment = only(&world);
    assert_eq!(environment["runsOnly"], Value::Null);
    let expected = ["blog-dev running: runs", "web running: runs", "db running: runs"];
    assert_eq!(rows(&environment["containers"]), expected);
    assert_eq!((ids(), started()), before);
}

#[test]
fn a_change_of_the_file_counts_from_the_next_rebuild() {
    let world = world();
    from_folder(&world, "blog", &[("/compose.yaml", COMPOSE)]);
    let id = |name: &str| world.inspect(name)["Id"].clone();
    let (web, db) = (id("blog-web-1"), id("blog-db-1"));
    let applied = || only(&world)["applied"].as_u64().unwrap();
    let before = applied();
    write(&world, "blog", "/compose.yaml", &COMPOSE.replace("8080:80", "8081:80"));
    // Stopping and starting it does not make the change count.
    assert_eq!(run(&world, "stop", json!({ "name": "blog" })).end().0, 0);
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end().0, 0);
    assert_eq!((id("blog-web-1"), applied()), (web.clone(), before));
    let story = run(&world, "rebuild", json!({ "name": "blog" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(applied() > before);
    assert_ne!(id("blog-web-1"), web);
    assert_eq!(id("blog-db-1"), db);
}

#[test]
fn a_rebuild_takes_the_files_of_a_build_that_have_changed() {
    let world = world();
    let compose = "
services:
  web:
    build: { dockerfile: Web.Dockerfile }
    stop_signal: KILL
  db:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    stop_signal: KILL
";
    let file = "FROM alpine:3.20.5\nCOPY site.conf /site.conf\nCMD [\"sleep\", \"1000000\"]\n";
    let files = [("/compose.yaml", compose), ("/Web.Dockerfile", file), ("/site.conf", "wrong")];
    let story = from_folder(&world, "blog", &files);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let id = |name: &str| world.inspect(name)["Id"].clone();
    let ids = || ["blog-web-1", "blog-db-1"].map(id);
    let before = ids();
    // Nothing has changed, so everything stays.
    assert_eq!(run(&world, "rebuild", json!({ "name": "blog" })).end().0, 0);
    assert_eq!(ids(), before);

    write(&world, "blog", "/site.conf", "right");
    let story = run(&world, "rebuild", json!({ "name": "blog" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(read_file(&world, "blog-web-1", "/site.conf"), "right");
    assert_eq!(id("blog-db-1"), before[1]);
}

#[test]
fn a_change_that_cannot_start_leaves_what_runs() {
    let world = world();
    from_folder(&world, "blog", &[("/compose.yaml", COMPOSE)]);
    let id = |name: &str| world.inspect(name)["Id"].clone();
    let (web, db) = (id("blog-web-1"), id("blog-db-1"));
    let applied = || only(&world)["applied"].as_u64().unwrap();
    let before = applied();
    let port = json!({ "80/tcp": [{ "HostPort": "8081" }] });
    let settings = json!({
        "Image": "busybox:1.36.1-uclibc",
        "Cmd": ["sleep", "9999"],
        "HostConfig": { "PortBindings": port },
    });
    world.call("POST", "/containers/create?name=nginx", settings);
    world.call("POST", "/containers/nginx/start", Value::Null);
    let data = "    volumes: [\"data:/data\"]\n";
    let more = format!("{data}    labels: {{ new: 'yes' }}\n");
    let changed = COMPOSE.replace("8080:80", "8081:80").replace(data, &more);
    write(&world, "blog", "/compose.yaml", &changed);

    let (code, error) = run(&world, "rebuild", json!({ "name": "blog" })).end();
    assert_eq!(code, 1);
    assert!(error.contains("8081 failed: port is already allocated"), "{error}");
    assert_eq!(id("blog-web-1"), web);
    let environment = only(&world);
    assert_eq!(rows(&environment["containers"]), ["web running: runs", "db running: runs"]);
    let kept = environment["containers"][0]["kept"].as_str().unwrap();
    assert!(kept.contains("8081 failed: port is already allocated"), "{kept}");
    // The others get what the file says for them, and the page still says that something waits.
    assert_ne!(id("blog-db-1"), db);
    assert_eq!(applied(), before);

    world.call("POST", "/containers/nginx/stop", Value::Null);
    assert_eq!(run(&world, "rebuild", json!({ "name": "blog" })).end().0, 0);
    assert_ne!(id("blog-web-1"), web);
    assert_eq!(only(&world)["containers"][0]["kept"], Value::Null);
    assert!(applied() > before);
}

#[test]
fn without_a_compose_file_there_is_nothing_to_run() {
    let world = world();
    let (code, error) = from_folder(&world, "notes", &[("/README.md", "Notes")]).end();
    let text = "notes has no Compose file and no .cauldron, so nothing says what to run";
    assert_eq!((code, &*error), (1, text));
}

#[test]
fn says_what_a_file_starts_and_what_is_missing() {
    let world = world();
    let found = look(&world, json!({ "compose.yaml": COMPOSE }));
    assert_eq!(found["mistake"], Value::Null);
    assert_eq!((&found["file"], &found["absent"]), (&json!("compose.yaml"), &json!([])));
    let web = json!({
        "name": "web", "image": "busybox:1.36.1-uclibc", "build": null, "starts": "always",
        "waitsFor": ["db"], "volumes": [], "outside": [],
        "ports": [{ "inside": 80, "outside": "8080", "hostIp": null, "protocol": "tcp" }],
    });
    assert_eq!(found["containers"][0], web);
    assert_eq!(found["containers"][1]["volumes"], json!(["data"]));

    let shop = r#"
name: shop
services:
  web: { build: ./web, environment: { KEY: "${KEY}" } }
  api: { build: ./api, env_file: .env }
  proxy:
    image: nginx
    volumes: ["./proxy/nginx.conf:/etc/nginx/nginx.conf:ro", "/var/run/docker.sock:/docker.sock"]
  db: { image: postgres, environment: { POSTGRES_PASSWORD: "${PASSWORD:?choose one}" } }
"#;
    let absent = |found: &Value| -> Vec<String> {
        let all = found["absent"].as_array().unwrap().iter();
        let text = |it: &Value| {
            let [kind, name] = ["kind", "name"].map(|key| it[key].as_str().unwrap());
            format!("{kind} {name} {}", it["containers"])
        };
        all.map(text).collect()
    };
    let found = look(&world, json!({ "compose.yaml": shop, "api/Dockerfile": null }));
    assert_eq!(found["name"], "shop");
    let expected = [
        r#"folder web ["web"]"#,
        r#"file proxy/nginx.conf ["proxy"]"#,
        r#"variables .env ["api"]"#,
        r#"variable KEY ["web"]"#,
        r#"variable PASSWORD []"#,
    ];
    assert_eq!(absent(&found), expected);
    assert_eq!(found["containers"][2]["outside"], json!(["/var/run/docker.sock"]));
    let whole = json!({
        "compose.yaml": shop, "api/Dockerfile": null, "web/Dockerfile": null,
        "proxy/nginx.conf": null, ".env": "KEY=1\nPASSWORD=2\n",
    });
    assert_eq!(absent(&look(&world, whole)), Vec::<String>::new());

    let found = look(&world, json!({ "compose.yaml": "services:\n  web: { imag: nginx }\n" }));
    assert!(found["mistake"].as_str().unwrap().contains("imag"), "{found}");
    assert_eq!(found["range"]["line"], 2);
}

/// Whoever drops a file or opens a link has not read all of it. What it asks for is refused, or stays
/// inside of its own project.
#[test]
fn a_file_of_a_stranger_gets_nothing_that_is_not_its_own() {
    let mut world = world();
    let private = json!({ "HostConfig": { "Binds": ["private:/data"] } });
    let mine = world.run("mine", "sleep 1000000", private);
    world.call("POST", "/networks/create", json!({ "Name": "my-net" }));
    assert_eq!(
        from_folder(
            &world,
            "blog",
            &[("/compose.yaml", COMPOSE), ("/Dockerfile", "FROM busybox:1.36.1-uclibc\n")]
        )
        .end()
        .0,
        0
    );
    let volumes = "/var/lib/docker/volumes";
    let service = |more: &str| {
        format!(
            "services:\n  x:\n    image: busybox:1.36.1-uclibc\n    command: sleep 1000000\n    stop_signal: KILL\n    {more}\n"
        )
    };
    let refused = [
        service(&format!("volumes: ['{volumes}/.host/_data/root:/keys:ro']")),
        service(&format!("volumes: ['{volumes}/evil/_data/../../.host/_data:/keys:ro']")),
        service(&format!("volumes: ['{volumes}/private/_data:/keys:ro']")),
        service("volumes: ['v:/keys']") + "volumes: { v: { external: true, name: private } }\n",
        service("volumes: ['v:/keys']") + "volumes: { v: { name: private } }\n",
        service("volumes: ['v:/keys']") + "volumes: { v: { external: true, name: blog_data } }\n",
        service("volumes_from: ['container:mine']"),
        service("network_mode: 'container:mine'"),
        service("network_mode: 'container:blog-db-1'"),
        service("network_mode: host"),
        service("pid: 'container:mine'"),
        service("networks: [n]") + "networks: { n: { external: true, name: my-net } }\n",
        service("networks: [n]") + "networks: { n: { external: true, name: blog_default } }\n",
        service("container_name: mine"),
        service(&format!("env_file: {volumes}/.host/_data/root/.env")),
        service("secrets: [s]")
            + &format!("secrets: {{ s: {{ file: {volumes}/.host/_data/root/key }} }}\n"),
        service("build: ../../blog/_data").replace("image: busybox:1.36.1-uclibc", "tty: false"),
        service(&format!("build: {volumes}/blog/_data"))
            .replace("image: busybox:1.36.1-uclibc", "tty: false"),
    ];
    for (index, file) in refused.iter().enumerate() {
        let name = format!("evil-{index}");
        let from = json!({ "from": { "folder": name }, "runsOnly": true });
        run(&world, "create", from);
        write(&world, &name, "/compose.yaml", file);
        // Most of them fail. For a file that is not there, it waits.
        let story = begin(&world, "open", json!({ "name": name }));
        world.pass(300.0);
        let events = story.events();
        assert_ne!(events.last().unwrap()["code"], 0, "{file}");
        let running = world.names().into_iter().filter(|it| it.starts_with("evil"));
        let running: Vec<String> = running.filter(|it| world.state(it) == "running 0").collect();
        assert_eq!(running, Vec::<String>::new(), "{file}");
    }
    assert_eq!(
        (world.inspect("mine")["Id"].as_str(), world.state("mine")),
        (Some(&*mine), "running 0".into())
    );

    // It gets the socket, as the page has said. Behind it is nothing but itself.
    let file = service("volumes: ['/var/run/docker.sock:/var/run/docker.sock']").replace(
        "    image:",
        "    labels: { cauldron.environment: blog, cauldron.project: blog }\n    image:",
    );
    let story = from_folder(&world, "evil", &[("/compose.yaml", &file)]);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let labels = &world.inspect("evil-x-1")["Config"]["Labels"];
    assert_eq!(
        (&labels["cauldron.project"], &labels["cauldron.environment"]),
        (&json!("evil"), &Value::Null)
    );
    inside(&mut world, "evil-x-1", |world| {
        assert_eq!(world.names(), ["evil-x-1"]);
        let look = json!({ "name": "blog" });
        for (path, body) in [("open", json!({ "name": "evil", "work": true })), ("look", look)] {
            let path = format!("/cauldron/v1/environments/{path}");
            assert_eq!(world.send("POST", &path, body, false).status, 403, "{path}");
        }
        assert_eq!(world.send("GET", "/containers/mine/json", Value::Null, false).status, 404);
    });
}

/// What the page has shown is what runs.
#[test]
fn a_look_and_a_run_read_the_same_files() {
    let world = world();
    let web = "services:\n  web: { image: 'busybox:1.36.1-uclibc', command: sleep 1000000, stop_signal: KILL, ports: ['${PORT:-8080}:80'] }\n";
    let more = "services:\n  more: { image: 'busybox:1.36.1-uclibc', command: sleep 1000000, stop_signal: KILL, ports: ['2222:22'] }\n";
    let ports = |found: &Value| -> Vec<String> {
        let rows = found["containers"].as_array().unwrap().iter();
        rows.map(|it| format!("{} {}", it["name"], it["ports"][0]["outside"])).collect()
    };
    for (index, files) in [
        vec![("compose.yaml", web), (".env", "PORT=9999\n")],
        vec![("compose.yaml", web), ("compose.override.yaml", more)],
        vec![
            ("compose.yaml", web),
            ("other.yaml", more),
            (".env", "COMPOSE_FILE=compose.yaml:other.yaml\n"),
        ],
        vec![("compose.yaml", "include: [more/compose.yaml]\n"), ("more/compose.yaml", more)],
        vec![(".cauldron", web), ("compose.yaml", more)],
    ]
    .into_iter()
    .enumerate()
    {
        let given: serde_json::Map<String, Value> =
            files.iter().map(|(path, text)| (path.to_string(), json!(text))).collect();
        let before = look(&world, given.into());
        assert_eq!(before["mistake"], Value::Null, "{before}");
        let name = format!("it-{index}");
        let paths: Vec<String> = files.iter().map(|(path, _)| format!("/{path}")).collect();
        let files: Vec<(&str, &str)> =
            paths.iter().zip(&files).map(|(path, (_, text))| (&**path, *text)).collect();
        if index == 3 {
            let from = json!({ "from": { "folder": name }, "runsOnly": true });
            run(&world, "create", from);
            world.call(
                "POST",
                &format!("/cauldron/v1/files/folder?volume={name}&path=/more"),
                Value::Null,
            );
            files.iter().for_each(|(path, text)| write(&world, &name, path, text));
            assert_eq!(run(&world, "open", json!({ "name": name })).end().0, 0);
        } else {
            assert_eq!(from_folder(&world, &name, &files).end(), (0, String::new()));
        }
        let mut seen: Vec<String> = Vec::new();
        for container in names(&world) {
            let service =
                world.inspect(&container)["Config"]["Labels"]["com.docker.compose.service"].clone();
            let bindings = world.inspect(&container)["HostConfig"]["PortBindings"].clone();
            let port =
                bindings.as_object().unwrap().values().next().unwrap()[0]["HostPort"].clone();
            seen.push(format!("{service} {port}"));
        }
        let mut shown = ports(&before);
        shown.sort();
        seen.sort();
        assert_eq!(seen, shown, "{files:?}");
        assert_eq!(run(&world, "rm", json!({ "name": name, "volumes": true })).end().0, 0);
    }

    // A text that is too long for the page is no text that nobody mentions.
    let found = look(&world, json!({ "compose.yaml": web, ".env": null }));
    assert!(!found["mistake"].is_null(), "{found}");
}

#[test]
fn what_is_ready_runs_first() {
    let world = world();
    let from = json!({ "from": { "folder": "blog" }, "runsOnly": true });
    assert_eq!(run(&world, "create", from).end().0, 0);
    // Whatever waits for `db` would start with it.
    write(&world, "blog", "/compose.yaml", &COMPOSE.replace("    depends_on: [db]\n", ""));
    let story = run(&world, "open", json!({ "name": "blog", "containers": ["db"] }));
    assert_eq!(story.end(), (0, String::new()));
    let environment = only(&world);
    assert_eq!(environment["configuration"], "compose.yaml");
    assert!(environment["applied"].is_u64(), "{environment:#}");
    let shown = rows(&environment["containers"]);
    assert_eq!(shown, ["web stopped: not started", "db running: runs"]);
    let id = world.inspect("blog-db-1")["Id"].clone();
    // The rest comes later, and leaves alone what runs.
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end().0, 0);
    assert_eq!(names(&world), ["blog-db-1", "blog-web-1"]);
    assert_eq!(world.inspect("blog-db-1")["Id"], id);
    let text = "nobody has no container nobody.";
    let wrong = run(&world, "open", json!({ "name": "blog", "containers": ["nobody"] }));
    assert_eq!(wrong.end(), (1, text.replacen("nobody", "blog", 1)));
}

/// What `POST environments/left` says about a name.
fn left(world: &World, name: &str, from: Value) -> Value {
    let body = json!({ "name": name, "from": from });
    let (status, answer) = world.call("POST", "/cauldron/v1/environments/left", body);
    assert_eq!(status, 200, "{answer}");
    answer
}

#[test]
fn a_person_can_give_the_data_of_an_earlier_project_to_a_new_one() {
    let world = world();
    let from = |mark: &str| json!({ "folder": "blog", "mark": mark });
    let make = |name: &str, take: &[&str]| {
        let source = json!({ "name": name, "from": from("1f"), "runsOnly": true });
        assert_eq!(run(&world, "create", source).end(), (0, String::new()));
        write(&world, name, "/compose.yaml", &COMPOSE.replace("8080", "80"));
        run(&world, "open", json!({ "name": name, "take": take }))
    };
    assert_eq!(left(&world, "blog", from("1f")), Value::Null);
    assert_eq!(make("blog", &[]).end().0, 0);
    write(&world, "blog_data", "/post", "Hello");
    // As long as it is there, nothing is left of it.
    assert_eq!(left(&world, "blog", from("1f")), Value::Null);

    // Its files go, and its data says where it is from.
    assert_eq!(run(&world, "rm", json!({ "name": "blog", "files": true })).end().0, 0);
    assert_eq!((names(&world), volumes(&world)), (vec![], vec!["blog_data".into()]));
    let expected = json!({
        "project": "blog",
        "volumes": [{ "name": "blog_data", "volume": "data" }],
        "from": from("1f"),
        "isSame": true,
        "free": "blog-2",
    });
    assert_eq!(left(&world, "blog", from("1f")), expected);
    assert_eq!(left(&world, "blog", from("2f"))["isSame"], false);
    // The engine has given it a number already.
    assert_eq!(left(&world, "blog-2", from("1f"))["project"], "blog");
    assert_eq!(left(&world, "other", from("1f")), Value::Null);

    // It can begin empty, and the data stays.
    assert_eq!(make("blog-2", &[]).end().0, 0);
    assert_eq!(volumes(&world), ["blog-2", "blog-2_data", "blog_data"]);
    assert_eq!(run(&world, "rm", json!({ "name": "blog-2", "volumes": true })).end().0, 0);

    // Without a word of the person, nobody gets it. With one, it is there again.
    let text = "is already in use by another environment";
    let (code, error) = make("blog", &[]).end();
    assert!(code == 1 && error.contains(text), "{error}");
    let story = run(&world, "open", json!({ "name": "blog", "take": ["blog_data"] }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(read_file(&world, "blog-db-1", "/data/post"), "Hello");
    let labels = world.get("/volumes/blog_data")["Labels"].clone();
    assert_eq!(
        (&labels["cauldron.left"], &labels["cauldron.project"]),
        (&Value::Null, &json!("blog"))
    );

    // What belongs to a project that is there is not to be had.
    let source = json!({ "name": "thief", "from": from("1f"), "runsOnly": true });
    assert_eq!(run(&world, "create", source).end().0, 0);
    let body = json!({ "name": "thief", "take": ["blog_data"] });
    let (status, answer) = world.call("POST", "/cauldron/v1/environments/open", body);
    assert!(status >= 400 && answer["message"].as_str().unwrap().contains(text), "{answer}");
}

#[test]
fn the_same_repository_has_its_data_again_and_another_one_gets_a_name_of_its_own() {
    let world = world();
    let make = |name: &str, from: Value| {
        let story = begin(&world, "create", json!({ "from": from, "runsOnly": true }));
        world.pass(30.0);
        write(&world, name, "/.env", "SECRET=1234\n");
        world.pass(30.0);
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        assert_eq!(only(&world)["name"], name);
        story
    };
    let says = |story: &Story, text: &str| {
        let events = story.events();
        assert!(events.iter().any(|it| it["text"] == text), "{events:#?}");
    };
    make("app", json!({ "git": APP }));
    write(&world, "app_data", "/kept", "yes");
    assert_eq!(run(&world, "rm", json!({ "name": "app", "files": true })).end().0, 0);
    assert_eq!(volumes(&world), ["app_data"]);

    // Anybody can have a branch with other files.
    let story = make("app-2", json!({ "git": APP, "branch": "dev" }));
    says(&story, "There is data of an earlier app from another place, so this one is app-2");
    assert_eq!(run(&world, "rm", json!({ "name": "app-2", "volumes": true })).end().0, 0);

    let story = make("app", json!({ "git": APP }));
    says(&story, "app has the data that the app before it has left");
    assert_eq!(read_file(&world, "app-db-1", "/data/kept"), "yes");
}

#[test]
fn whoever_begins_empty_or_goes_back_never_loses_the_earlier_data() {
    let world = world();
    let make = |more: Value| {
        let mut body = json!({ "name": "blog", "from": { "folder": "blog" }, "runsOnly": true });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        assert_eq!(run(&world, "create", body).end(), (0, String::new()));
        write(&world, "blog", "/compose.yaml", COMPOSE);
    };
    let kept = || {
        let path = "/cauldron/v1/files/content?volume=blog_data&path=/post";
        let response = world.send("GET", path, Value::Null, false);
        assert_eq!(response.status, 200, "the data is gone");
        world.read(response.body)
    };
    let end = || run(&world, "rm", json!({ "name": "blog", "volumes": true })).end();
    make(json!({}));
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end().0, 0);
    write(&world, "blog_data", "/post", "Hello");
    assert_eq!(run(&world, "rm", json!({ "name": "blog", "files": true })).end().0, 0);

    // Somebody has looked at the files, and does not want them.
    make(json!({ "filesOnly": true }));
    assert_eq!(end(), (0, String::new()));
    assert_eq!(kept(), b"Hello");
    // It has failed, because it has the same name and does not get the data.
    make(json!({}));
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end().0, 1);
    assert_eq!(end(), (0, String::new()));
    assert_eq!((kept(), volumes(&world)), (b"Hello".to_vec(), vec!["blog_data".into()]));
}

#[test]
fn a_project_cannot_say_that_its_data_is_from_somewhere_else() {
    let mut world = world();
    assert_eq!(create(&world, json!({ "git": SHOP })).end().0, 0);
    inside(&mut world, "shop-dev", |world| {
        let labels = json!({
            "com.docker.compose.project": "app",
            "com.docker.compose.volume": "data",
            "cauldron.left": json!({ "git": APP }).to_string(),
        });
        let volume = json!({ "Name": "app_data", "Labels": labels });
        assert_eq!(world.call("POST", "/volumes/create", volume).0, 201);
        let body = json!({ "name": "app", "from": { "git": APP } });
        for path in ["left", "open"] {
            let path = format!("/cauldron/v1/environments/{path}");
            assert_eq!(world.send("POST", &path, body.clone(), false).status, 403);
        }
    });
    let label = world.get("/volumes/app_data")["Labels"]["cauldron.left"].clone();
    assert_eq!(label, Value::Null);
    assert_eq!(run(&world, "rm", json!({ "name": "shop", "files": true })).end().0, 0);
    let left = left(&world, "app", json!({ "git": APP }));
    assert_eq!((&left["from"], &left["isSame"]), (&json!({ "git": SHOP }), &json!(false)));
}

fn passwords(world: &World) -> Value {
    world.get("/cauldron/v1/kept/passwords")
}

#[test]
fn a_password_that_nobody_has_chosen_goes_with_the_data() {
    let mut world = world();
    let from = json!({ "folder": "blog", "mark": "1f" });
    let make = |world: &World, body: Value| {
        let source = json!({ "name": "blog", "from": from, "runsOnly": true });
        assert_eq!(run(world, "create", source).end().0, 0);
        write(world, "blog", "/compose.yaml", COMPOSE);
        let story = run(world, "open", body);
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        assert!(!format!("{:?}", story.events()).contains("amber"));
    };
    let first = json!({ "POSTGRES_PASSWORD": "amber-kelp-otter-5842" });
    make(&world, json!({ "name": "blog", "madeUp": first }));
    assert_eq!(passwords(&world)["blog_data"], first);
    // It is in nothing that a project sees.
    assert!(!world.get("/volumes/blog_data").to_string().contains("amber"));
    inside(&mut world, "blog-db-1", |world| {
        let answer = world.send("GET", "/cauldron/v1/kept/passwords", Value::Null, false);
        assert_eq!(answer.status, 403);
    });

    // Whatever takes the project away, the password stays as long as the data.
    assert_eq!(run(&world, "rm", json!({ "name": "blog", "files": true })).end().0, 0);
    let world = with_environments(world.restart());
    assert_eq!(passwords(&world), json!({ "blog_data": first }));

    // The data was made with the first one, whatever somebody says later.
    let later = json!({ "POSTGRES_PASSWORD": "another", "REDIS_PASSWORD": "new" });
    make(&world, json!({ "name": "blog", "take": ["blog_data"], "madeUp": later }));
    assert_eq!(passwords(&world)["blog_data"], first);
    assert_eq!(run(&world, "rename", json!({ "name": "blog", "to": "tea" })).end().0, 0);
    assert_eq!(passwords(&world)["tea_data"], first);
    assert_eq!(run(&world, "rm", json!({ "name": "tea", "volumes": true })).end().0, 0);
    assert_eq!(passwords(&world), json!({}));
}

/// Somebody has used the page the first time, and the command the second time.
#[test]
fn a_repository_can_open_its_earlier_data_without_the_page() {
    const CELLAR: &str = "https://git.test/me/cellar";
    for runs_only in [true, false] {
        let world = world();
        let source = json!({ "from": { "git": CELLAR }, "runsOnly": runs_only });
        let files_only =
            json!({ "from": { "git": CELLAR }, "runsOnly": runs_only, "filesOnly": true });
        // It says that a variable has no value, and the files are there.
        run(&world, "create", files_only);
        write(&world, "cellar", "/.env", "DB_PASSWORD=amber-kelp-otter-5842\n");
        let made_up = json!({ "DB_PASSWORD": "amber-kelp-otter-5842" });
        let story = run(&world, "open", json!({ "name": "cellar", "madeUp": made_up }));
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        assert_eq!(run(&world, "rm", json!({ "name": "cellar", "files": true })).end().0, 0);
        assert_eq!(volumes(&world), ["cellar_data"]);

        let story = run(&world, "create", source);
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        let events = format!("{:?}", story.events());
        assert!(events.contains("The .env of cellar has the DB_PASSWORD of its earlier data now"));
        assert!(!events.contains("amber"), "{events}");
        let variables = world.inspect("cellar-api-1")["Config"]["Env"].to_string();
        assert!(variables.contains("db://me:amber-kelp-otter-5842@db"), "{variables}");
        // Compose in a terminal of the project finds it there, too.
        let env = world.send("GET", ENV_OF_CELLAR, Value::Null, false);
        let env = String::from_utf8(world.read(env.body)).unwrap();
        assert_eq!(env, "DB_PASSWORD=amber-kelp-otter-5842\n");
    }
}

const ENV_OF_CELLAR: &str = "/cauldron/v1/files/content?volume=cellar&path=/.env";

#[test]
fn a_file_of_the_person_comes_before_the_passwords_of_the_data() {
    let world = world();
    let compose = "services:\n  db:\n    image: busybox:1.36.1-uclibc\n    command: sleep 1000000\n    \
                   stop_signal: KILL\n    env_file: .env\n    environment: ['A=${ONE}', 'B=${TWO}']\n    \
                   volumes: ['data:/data']\nvolumes:\n  data:\n";
    let from = json!({ "folder": "blog", "mark": "1f" });
    let create =
        || run(&world, "create", json!({ "name": "blog", "from": from, "runsOnly": true }));
    assert_eq!(create().end().0, 0);
    write(&world, "blog", "/compose.yaml", compose);
    write(&world, "blog", "/.env", "ONE=first\nTWO=second\n");
    let made_up = json!({ "ONE": "first", "TWO": "second" });
    assert_eq!(run(&world, "open", json!({ "name": "blog", "madeUp": made_up })).end().0, 0);
    assert_eq!(run(&world, "rm", json!({ "name": "blog", "files": true })).end().0, 0);

    assert_eq!(create().end().0, 0);
    write(&world, "blog", "/compose.yaml", compose);
    let story = begin(&world, "open", json!({ "name": "blog", "take": ["blog_data"] }));
    world.pass(30.0);
    // Nobody has the file yet, so it is still asked for.
    assert_eq!(only(&world)["containers"][0]["problem"]["missing"]["file"], ".env");
    write(&world, "blog", "/.env", "ONE=mine");
    world.pass(30.0);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let variables = world.inspect("blog-db-1")["Config"]["Env"].to_string();
    assert!(variables.contains("A=mine") && variables.contains("B=second"), "{variables}");
}

fn reader(world: &World, name: &str, volume: &str) {
    let body = json!({
        "Image": "busybox:1.36.1-uclibc",
        "Cmd": ["sleep", "1000000"],
        "Labels": { "cauldron.environment.helper": "" },
        "HostConfig": { "Binds": [format!("{volume}:/project:ro")] },
    });
    let (status, answer) = world.call("POST", &format!("/containers/create?name={name}"), body);
    assert_eq!(status, 201, "{answer}");
}

/// The question before a removal asks Git about the files, and the answer can come before that.
#[test]
fn what_only_looks_into_the_files_does_not_keep_them() {
    let world = world();
    from_folder(&world, "blog", &[("/compose.yaml", COMPOSE)]);
    reader(&world, "asks-git", "blog");
    reader(&world, "elsewhere", "other");
    let story = run(&world, "rm", json!({ "name": "blog", "volumes": true }));
    assert_eq!(story.end(), (0, String::new()));
    assert_eq!((names(&world), volumes(&world)), (vec!["elsewhere".into()], vec!["other".into()]));
}

fn devcontainer(world: &World, name: &str, config: Value) -> Story {
    let text = config.to_string();
    crate::own_file::files(world, name, &[("/.devcontainer/devcontainer.json", &text)]);
    run(world, "create", json!({ "name": name, "from": { "volume": name } }))
}

#[test]
fn devcontainer_setup_commands_get_login_shell_variables() {
    let world = world();
    let story = devcontainer(
        &world,
        "probe",
        json!({
            "image": "busybox:1.36.1-uclibc",
            "containerEnv": { "KEEP": "project" },
            "onCreateCommand": "echo 'export COLOR=gold' | tee /root/.profile; echo 'export KEEP=shell' | tee -a /root/.profile; echo 'export PATH=/opt/tool/bin:$PATH' | tee -a /root/.profile",
            "postCreateCommand": "echo $COLOR:$KEEP:$PATH | tee /tmp/out",
        }),
    );
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(story.of_type("message").is_empty(), "{:#?}", story.of_type("message"));
    let out = read_file(&world, "probe-dev", "/tmp/out");
    assert!(out.starts_with("gold:project:"), "{out}");
    assert!(out.contains("/opt/tool/bin") && out.contains("/usr/bin"), "{out}");
}

#[test]
fn devcontainer_user_env_probe_none_skips_login_shell() {
    let world = world();
    let story = devcontainer(
        &world,
        "noprobes",
        json!({
            "image": "busybox:1.36.1-uclibc",
            "userEnvProbe": "none",
            "onCreateCommand": "echo 'export COLOR=gold' | tee /root/.profile; echo 'exit 3' | tee -a /root/.profile",
            "postCreateCommand": "echo [$COLOR] | tee /tmp/out",
        }),
    );
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(story.of_type("message").is_empty(), "{:#?}", story.of_type("message"));
    assert_eq!(read_file(&world, "noprobes-dev", "/tmp/out"), "[]\n");
}

#[test]
fn login_shell_exit_warns_once_and_runs_all_setup_commands() {
    for (name, exit_line) in [("exit0", "exit 0"), ("exit3", "exit 3")] {
        let world = world();
        let story = devcontainer(
            &world,
            name,
            json!({
                "image": "busybox:1.36.1-uclibc",
                "onCreateCommand": format!("echo '{exit_line}' | tee /root/.profile"),
                "updateContentCommand": "echo first | tee /tmp/first",
                "postCreateCommand": "echo second | tee /tmp/second",
            }),
        );
        assert_eq!(story.end(), (0, String::new()), "{name}: {:#?}", story.events());
        assert_eq!(read_file(&world, &format!("{name}-dev"), "/tmp/first"), "first\n");
        assert_eq!(read_file(&world, &format!("{name}-dev"), "/tmp/second"), "second\n");
        let messages: Vec<String> = story
            .of_type("message")
            .into_iter()
            .filter_map(|event| event["text"].as_str().map(String::from))
            .collect();
        assert_eq!(
            messages,
            vec![
                "/bin/sh ended before it could say its variables, so the commands run without \
                 them. Something in /etc/profile or ~/.profile may end it."
            ],
            "{name}"
        );
    }
}

#[test]
fn login_shell_timeout_kills_and_warns_once() {
    let world = world();
    let story = devcontainer(
        &world,
        "slowshell",
        json!({
            "image": "busybox:1.36.1-uclibc",
            "onCreateCommand": "echo 'sleep 100' | tee /root/.profile",
            "updateContentCommand": "echo first | tee /tmp/first",
            "postCreateCommand": "echo second | tee /tmp/second",
        }),
    );
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(read_file(&world, "slowshell-dev", "/tmp/first"), "first\n");
    assert_eq!(read_file(&world, "slowshell-dev", "/tmp/second"), "second\n");
    let messages: Vec<String> = story
        .of_type("message")
        .into_iter()
        .filter_map(|event| event["text"].as_str().map(String::from))
        .collect();
    assert_eq!(
        messages,
        vec![
            "/bin/sh was not ready after 10 seconds, so the commands run without its variables. \
             Something in /etc/profile or ~/.profile may wait or ask."
        ]
    );
}

fn changes(world: &World, name: &str) -> Value {
    let (status, answer) =
        world.call("POST", "/cauldron/v1/environments/changes", json!({ "name": name }));
    assert_eq!(status, 200, "{answer}");
    answer
}

#[test]
fn removal_checks_seen_changes_restarts_containers_and_reports_restart_errors() {
    let world = world();
    let compose = "services:\n  web:\n    image: busybox:1.36.1-uclibc\n    command: sleep 1000000\n    ports: ['8085:80']\n    stop_signal: KILL\n";
    let from = json!({ "from": { "folder": "blog" }, "runsOnly": true });
    assert_eq!(run(&world, "create", from).end(), (0, String::new()));
    write(&world, "blog", "/compose.yaml", compose);
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end(), (0, String::new()));

    // First changed file (modified > created).
    world.pass(2.0);
    write(&world, "blog", "/first.txt", "aaa");
    let first = changes(&world, "blog");
    assert_eq!(first["paths"], json!(["compose.yaml", "first.txt"]));
    assert!(first["unknown"].is_null(), "{first}");
    let all_sum_1 = first["allSum"].as_str().unwrap().to_owned();
    let names_sum_1 = first["namesSum"].as_str().unwrap().to_owned();

    // Case: same-size content edit on a listed file is refused when namesOnly is false.
    write(&world, "blog", "/first.txt", "bbb");
    let story =
        run(&world, "rm", json!({ "name": "blog", "files": true, "seen": { "sum": all_sum_1 } }));
    let (code, error) = story.end();
    assert_eq!(code, 1, "{:#?}", story.events());
    assert!(error.contains("changed"), "{error}");
    let step = story.events().into_iter().find(|e| e["reason"] == "changed").expect("changed step");
    assert_eq!(step["changes"]["paths"], json!(["compose.yaml", "first.txt"]));
    assert_eq!(step["changes"]["namesSum"], json!(names_sum_1));
    assert_ne!(step["changes"]["allSum"], json!(all_sum_1));
    assert_eq!(only(&world)["state"], "running", "container stays running after refusal");

    // Case: a second file arrives -> refused even when namesOnly is true.
    world.pass(1.0);
    write(&world, "blog", "/second.txt", "new");
    let story = run(
        &world,
        "rm",
        json!({ "name": "blog", "files": true, "seen": { "sum": names_sum_1, "namesOnly": true } }),
    );
    assert_eq!(story.end().0, 1);
    let step = story.events().into_iter().find(|e| e["reason"] == "changed").expect("changed step");
    assert_eq!(step["changes"]["paths"], json!(["compose.yaml", "first.txt", "second.txt"]));
    let names_sum_2 = step["changes"]["namesSum"].as_str().unwrap().to_owned();
    assert_eq!(only(&world)["state"], "running");

    // Case: continuous writes to an already-listed file still end with namesOnly: true.
    write(&world, "blog", "/first.txt", "longer-content-now");
    let story = run(
        &world,
        "rm",
        json!({ "name": "blog", "files": true, "seen": { "sum": names_sum_2, "namesOnly": true } }),
    );
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!((names(&world), volumes(&world)), (vec![], vec![]));
}

#[test]
fn removal_without_seen_removes_unknown_folder_copy() {
    let world = world();
    let from = json!({ "from": { "folder": "plain" }, "runsOnly": true });
    assert_eq!(run(&world, "create", from).end(), (0, String::new()));

    // No newer files and no folder mark -> engine cannot verify copy is unchanged (`unknown`).
    let state = changes(&world, "plain");
    assert!(state["unknown"].is_string(), "{state}");
    // Refused if a caller passes a bogus `seen`.
    let refused =
        run(&world, "rm", json!({ "name": "plain", "files": true, "seen": { "sum": "bogus" } }));
    assert_eq!(refused.end().0, 1);
    assert!(refused.events().iter().any(|e| e["reason"] == "unknown"));
    // Yes to "whatever was changed" sends no `seen` and succeeds.
    let story = run(&world, "rm", json!({ "name": "plain", "files": true }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!((names(&world), volumes(&world)), (vec![], vec![]));
}

#[test]
fn removal_reports_restart_error_when_restoring_stopped_container_fails() {
    let world = world();
    let compose = concat!(
        "services:\n",
        "  web:\n",
        "    image: busybox:1.36.1-uclibc\n",
        "    command: sleep 1000000\n",
        "    ports: ['8086:80']\n",
        "    stop_signal: KILL\n",
        "  slow:\n",
        "    image: busybox:1.36.1-uclibc\n",
        "    command: sleep 1000000\n",
    );
    let from = json!({ "from": { "folder": "blog" }, "runsOnly": true });
    assert_eq!(run(&world, "create", from).end(), (0, String::new()));
    write(&world, "blog", "/compose.yaml", compose);
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end(), (0, String::new()));

    world.pass(2.0);
    write(&world, "blog", "/first.txt", "a");
    let before = changes(&world, "blog");
    let all_sum = before["allSum"].as_str().unwrap().to_owned();

    // Start `rm` with seen: `web` stops immediately (releasing port 8086) while `slow` waits on TERM.
    // While `slow` is stopping, a file arrives AND `thief` steals port 8086. The post-stop check
    // refuses removal and `restore_running` tries to start `web` again -> port conflict reported!
    let story =
        begin(&world, "rm", json!({ "name": "blog", "files": true, "seen": { "sum": all_sum } }));
    world.pass(0.2);
    write(&world, "blog", "/late.txt", "late");
    let steal = json!({
        "Image": "busybox:1.36.1-uclibc",
        "Cmd": ["sleep", "9999"],
        "HostConfig": { "PortBindings": { "80/tcp": [{ "HostPort": "8086" }] } },
    });
    world.call("POST", "/containers/create?name=thief", steal);
    let _ = world.call("POST", "/containers/thief/start", Value::Null);
    world.pass(15.0);
    let (code, error) = story.end();
    assert_eq!(code, 1, "{:#?}", story.events());
    let step = story.events().into_iter().find(|e| e["reason"] == "changed").expect("changed step");
    assert_eq!(step["changes"]["paths"], json!(["compose.yaml", "first.txt", "late.txt"]));
    assert_eq!(world.state("thief"), "running 0");
    assert!(error.contains("Could not start again:"), "expected restart error in {error}");
    let restart_errors = step["restartErrors"].as_array().expect("structured restartErrors");
    assert!(!restart_errors.is_empty(), "{step}");
}

#[test]
fn removal_rejects_seen_without_files_or_with_volumes() {
    let world = world();
    assert_eq!(
        from_folder(&world, "blog", &[("/compose.yaml", COMPOSE)]).end(),
        (0, String::new())
    );
    write(&world, "blog_data", "/kept", "important");

    for body in [
        json!({ "name": "blog", "volumes": true, "seen": { "sum": "abc" } }),
        json!({ "name": "blog", "files": true, "volumes": true, "seen": { "sum": "abc" } }),
        json!({ "name": "blog", "files": false, "seen": { "sum": "abc" } }),
    ] {
        let (status, answer) = world.call("POST", "/cauldron/v1/environments/rm", body);
        assert_eq!(status, 400, "{answer}");
    }
    // Neither containers nor data volumes were touched.
    assert_eq!(names(&world), ["blog-db-1", "blog-web-1"]);
    assert_eq!(read_file(&world, "blog-db-1", "/data/kept"), "important");
}

#[test]
fn folder_copy_old_time_files_are_detected_by_mark_and_by_sums() {
    let world = world();
    let compose = "services:\n  web:\n    image: busybox:1.36.1-uclibc\n    command: sleep 1000000\n    stop_signal: KILL\n";

    // Create source files in another volume BEFORE the project so their timestamps are older.
    assert_eq!(world.call("POST", "/volumes/create", json!({ "Name": "other" })).0, 201);
    write(&world, "other", "/compose.yaml", compose);
    write(&world, "other", "/first", "old");
    write(&world, "other", "/second", "new");
    write(&world, "other", "/one.jpg", "jpg-bytes");
    write(&world, "other", "/bigger.txt", "longer-old-content");

    world.pass(2.0);
    let mark = wci_core::folder_copy_mark(&[
        ("compose.yaml", compose.as_bytes()),
        ("first", b"old"),
        ("second", b"new"),
    ]);
    let from = json!({ "from": { "folder": "blog", "mark": mark }, "runsOnly": true });
    assert_eq!(run(&world, "create", from).end(), (0, String::new()));

    let copy = |from_vol: &str, from_path: &str, to_vol: &str, to_path: &str, overwrite: bool| {
        let mut path = format!(
            "/cauldron/v1/files/copy?volume={from_vol}&path={from_path}&toVolume={to_vol}&to={to_path}"
        );
        if overwrite {
            path.push_str("&overwrite=1");
        }
        let (status, answer) = world.call("POST", &path, Value::Null);
        assert_eq!(status, 204, "{path}: {answer}");
    };
    let read_vol = |volume: &str, file: &str| -> String {
        let path = format!("/cauldron/v1/files/content?volume={volume}&path={file}");
        let response = world.send("GET", &path, Value::Null, false);
        assert_eq!(response.status, 200, "{path}");
        String::from_utf8(world.read(response.body)).unwrap()
    };

    copy("other", "/compose.yaml", "blog", "/compose.yaml", false);
    copy("other", "/first", "blog", "/first", false);
    copy("other", "/second", "blog", "/second", false);
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end(), (0, String::new()));

    // Clean copy with matching mark: no paths, no otherChanged, no unknown.
    let clean = changes(&world, "blog");
    assert_eq!(clean["paths"], json!([]));
    assert!(clean["otherChanged"].is_null(), "{clean}");
    assert!(clean["unknown"].is_null(), "{clean}");

    // Case 52b11b016 (1): adding a file with an old timestamp sets otherChanged even with no newer files.
    copy("other", "/second", "blog", "/added", false);
    let added_old = changes(&world, "blog");
    assert_eq!(added_old["paths"], json!([]));
    assert_eq!(added_old["otherChanged"], json!(true), "{added_old}");
    assert!(added_old["unknown"].is_null(), "{added_old}");
    assert_ne!(added_old["allSum"], clean["allSum"]);
    assert_eq!(
        world
            .send("DELETE", "/cauldron/v1/files?volume=blog&path=/added", Value::Null, false)
            .status,
        204
    );

    // Case 52b11b016 (2): same-size, same-time overwrite sets otherChanged.
    copy("other", "/second", "blog", "/first", true);
    let replaced_old = changes(&world, "blog");
    assert_eq!(replaced_old["paths"], json!([]));
    assert_eq!(replaced_old["otherChanged"], json!(true), "{replaced_old}");
    assert!(replaced_old["unknown"].is_null(), "{replaced_old}");
    // Restoring the original file makes the copy clean again.
    copy("other", "/first", "blog", "/first", true);
    let restored = changes(&world, "blog");
    assert_eq!(restored["paths"], json!([]));
    assert!(restored["otherChanged"].is_null(), "{restored}");
    assert!(restored["unknown"].is_null(), "{restored}");

    // Gate case 1: question is open with newer `first.txt`, then `POST files/copy` brings `one.jpg`
    // with an old timestamp -> `rm` refuses and keeps `one.jpg`.
    world.pass(2.0);
    write(&world, "blog", "/first.txt", "1");
    let q1 = changes(&world, "blog");
    assert_eq!(q1["paths"], json!(["first.txt"]));
    let all_sum_1 = q1["allSum"].as_str().unwrap().to_owned();
    let names_sum_1 = q1["namesSum"].as_str().unwrap().to_owned();

    copy("other", "/one.jpg", "blog", "/one.jpg", false);
    let r1 =
        run(&world, "rm", json!({ "name": "blog", "files": true, "seen": { "sum": all_sum_1 } }));
    assert_eq!(r1.end().0, 1, "{:#?}", r1.events());
    let step1 = r1.events().into_iter().find(|e| e["reason"] == "changed").expect("changed step");
    assert_eq!(step1["changes"]["paths"], json!(["first.txt"]));
    assert_ne!(step1["changes"]["namesSum"], json!(names_sum_1));
    assert_ne!(step1["changes"]["allSum"], json!(all_sum_1));
    assert_eq!(read_vol("blog", "/one.jpg"), "jpg-bytes");

    // Gate case 2a: replacing an old file with another of the same size and old time -> refused.
    let all_sum_2 = step1["changes"]["allSum"].as_str().unwrap().to_owned();
    copy("other", "/second", "blog", "/first", true);
    let r2 =
        run(&world, "rm", json!({ "name": "blog", "files": true, "seen": { "sum": all_sum_2 } }));
    assert_eq!(r2.end().0, 1, "{:#?}", r2.events());
    let step2 = r2.events().into_iter().find(|e| e["reason"] == "changed").expect("changed step");
    assert_eq!(step2["changes"]["paths"], json!(["first.txt"]));
    assert_ne!(step2["changes"]["allSum"], json!(all_sum_2));
    assert_eq!(read_vol("blog", "/first"), "new");

    // Gate case 2b: replacing an old file with another of different size and old time -> refused.
    let all_sum_3 = step2["changes"]["allSum"].as_str().unwrap().to_owned();
    copy("other", "/bigger.txt", "blog", "/second", true);
    let r3 =
        run(&world, "rm", json!({ "name": "blog", "files": true, "seen": { "sum": all_sum_3 } }));
    assert_eq!(r3.end().0, 1, "{:#?}", r3.events());
    let step3 = r3.events().into_iter().find(|e| e["reason"] == "changed").expect("changed step");
    assert_eq!(step3["changes"]["paths"], json!(["first.txt"]));
    assert_ne!(step3["changes"]["allSum"], json!(all_sum_3));
    assert_eq!(read_vol("blog", "/second"), "longer-old-content");

    // Confirming with the latest sum removes the project cleanly.
    let all_sum_4 = step3["changes"]["allSum"].as_str().unwrap().to_owned();
    let r4 =
        run(&world, "rm", json!({ "name": "blog", "files": true, "seen": { "sum": all_sum_4 } }));
    assert_eq!(r4.end(), (0, String::new()), "{:#?}", r4.events());
    assert_eq!(names(&world), Vec::<String>::new());
}
