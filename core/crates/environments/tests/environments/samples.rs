//! A repository with several Compose files, such as one with samples. Each folder is a project of its
//! own, as in Docker, and none can take the containers or the data of another one.

use crate::common::World;
use crate::limits::inside;
use crate::own_file::files;
use crate::support::*;
use serde_json::{Value, json};
use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;
use wci_core::{Host, Request};

const ONE: &str = "services:\n  db:\n    image: alpine:3.20.5\n    command: sleep 1000\n    volumes: ['data:/data']\nvolumes:\n  data:\n";
/// Another program with the same names.
const OTHER: &str = "services:\n  db:\n    image: alpine:3.20.5\n    command: sleep 2000\n    volumes: ['data:/data']\nvolumes:\n  data:\n";

/// The variables of a terminal in the container. Containers from before still have this one.
fn project(folder: &str) -> Value {
    json!({
        "container": "shop-dev",
        "folder": folder,
        "environment": { "COMPOSE_PROJECT_NAME": "shop" },
    })
}

/// Returns the last event, and all warnings.
fn compose(world: &World, command: &str, project: Value) -> (Value, String) {
    let mut body = json!({ "project": project });
    if command == "up" {
        body["detach"] = json!(true);
    }
    let path = format!("/cauldron/v1/projects/{command}");
    let response = world.send("POST", &path, body, false);
    let is_right = response.status < 300;
    let warnings = response.headers.get("x-cauldron-warnings").cloned().unwrap_or_default();
    let text = String::from_utf8(world.read(response.body)).unwrap();
    let last = text.lines().last().unwrap_or("null");
    let last: Value = serde_json::from_str(last).unwrap_or_else(|_| json!(text));
    (if is_right { last } else { json!({ "refused": last }) }, warnings + &text)
}

fn up(world: &World, folder: &str) -> String {
    let (end, all) = compose(world, "up", project(folder));
    assert_eq!(end["code"], 0, "{folder}: {all}");
    all
}

fn command(world: &World, name: &str) -> Value {
    world.inspect(name)["Config"]["Cmd"][1].clone()
}

#[test]
fn each_folder_is_a_project_of_its_own() {
    let world = world();
    files(&world, "shop", &[("/one/compose.yaml", ONE), ("/two/compose.yaml", OTHER)]);
    create(&world, json!({ "volume": "shop" }));
    up(&world, "/workspaces/shop/one");
    let id = world.inspect("one-db-1")["Id"].clone();
    up(&world, "/workspaces/shop/two");
    assert_eq!(world.names(), ["one-db-1", "shop-dev", "two-db-1"]);
    assert_eq!(world.inspect("one-db-1")["Id"], id);
    assert_eq!(
        (command(&world, "one-db-1"), command(&world, "two-db-1")),
        (json!("1000"), json!("2000"))
    );
    assert_eq!(volumes(&world), ["one_data", "shop", "two_data"]);
    // New containers do not have the variable any more.
    let made = world.inspect("shop-dev");
    let variables = made["Config"]["Env"].as_array().unwrap();
    assert!(
        !variables.iter().any(|it| it.as_str().unwrap().starts_with("COMPOSE_PROJECT_NAME")),
        "{variables:?}"
    );
}

#[test]
fn no_other_file_takes_over_the_containers_of_the_project() {
    let world = world();
    let named = format!("name: something\n{ONE}");
    files(
        &world,
        "shop",
        &[
            ("/compose.yaml", named.as_str()),
            ("/.env", "COMPOSE_PROJECT_NAME=else\n"),
            ("/examples/shop/compose.yaml", OTHER),
            ("/two/compose.yaml", OTHER),
            ("/src/a.txt", ""),
        ],
    );
    create(&world, json!({ "volume": "shop" }));
    let names = ["shop-db-1", "shop-dev"];
    assert_eq!(world.names(), names);
    let id = world.inspect("shop-db-1")["Id"].clone();
    // Its own file means the containers that are there, from below its folder as well.
    for folder in ["/workspaces/shop", "/workspaces/shop/src"] {
        up(&world, folder);
        assert_eq!(world.names(), names, "{folder}");
        assert_eq!(world.inspect("shop-db-1")["Id"], id, "{folder}");
    }
    // The folder has the same name, or somebody says it.
    let same = project("/workspaces/shop/examples/shop");
    let mut said = project("/workspaces/shop/two");
    said["name"] = json!("shop");
    said["files"] = json!(["compose.yaml"]);
    let mut variable = project("/workspaces/shop/two");
    variable["files"] = json!(["compose.yaml"]);
    variable["name"] = json!("shop");
    for (command, project) in [("up", &same), ("down", &same), ("up", &said), ("create", &variable)]
    {
        let (end, all) = compose(&world, command, project.clone());
        assert!(all.contains("shop is the project of /workspaces/shop"), "{command}: {end} {all}");
        assert_eq!(world.names(), names, "{command} {project}");
        assert_eq!((&world.inspect("shop-db-1")["Id"], command_of(&world)), (&id, json!("1000")));
    }
    assert_eq!(volumes(&world), ["shop", "shop_data"]);
}

fn command_of(world: &World) -> Value {
    command(world, "shop-db-1")
}

/// Before, all folders had the name of the environment.
#[test]
fn nothing_from_before_gets_lost() {
    let world = world();
    files(&world, "shop", &[("/one/compose.yaml", ONE), ("/two/compose.yaml", OTHER)]);
    create(&world, json!({ "volume": "shop" }));
    // What an older engine has made.
    let mut before = project("/workspaces/shop/one");
    before["name"] = json!("shop");
    let (end, all) = compose(&world, "up", before.clone());
    assert_eq!(end["code"], 0, "{all}");
    assert_eq!(volumes(&world), ["shop", "shop_data"]);

    // The folder goes on with its containers and their data, and the other one does not touch them.
    let id = world.inspect("shop-db-1")["Id"].clone();
    up(&world, "/workspaces/shop/one");
    up(&world, "/workspaces/shop/two");
    assert_eq!(world.names(), ["shop-db-1", "shop-dev", "two-db-1"]);
    assert_eq!(world.inspect("shop-db-1")["Id"], id);
    assert_eq!(volumes(&world), ["shop", "shop_data", "two_data"]);

    // Without them, nobody knows any more to which folder the data belongs. It stays, and somebody can have it.
    let (end, all) = compose(&world, "down", project("/workspaces/shop/one"));
    assert_eq!(end["code"], 0, "{all}");
    let all = up(&world, "/workspaces/shop/one");
    assert!(all.contains("shop_data") && all.contains("docker compose -p shop up"), "{all}");
    assert_eq!(volumes(&world), ["one_data", "shop", "shop_data", "two_data"]);
    compose(&world, "down", project("/workspaces/shop/one"));
    assert_eq!(compose(&world, "up", before).0["code"], 0);
    let mounts = &world.inspect("shop-db-1")["Mounts"];
    assert_eq!(mounts[0]["Name"], "shop_data", "{mounts}");
}

#[test]
fn a_folder_with_the_name_of_another_project_takes_nothing_of_it() {
    let mut world = world();
    files(&world, "shop", &[("/compose.yaml", ONE)]);
    files(&world, "blog", &[("/shop/compose.yaml", OTHER)]);
    create(&world, json!({ "volume": "shop" }));
    create(&world, json!({ "volume": "blog" }));
    let id = world.inspect("shop-db-1")["Id"].clone();
    inside(&mut world, "blog-dev", |world| {
        let project = json!({ "container": "blog-dev", "folder": "/workspaces/blog/shop" });
        let (end, all) = compose(world, "up", project);
        assert_ne!(end["code"], 0, "{all}");
        println!("{all}");
    });
    assert_eq!(world.inspect("shop-db-1")["Id"], id);
    assert_eq!(world.state("shop-db-1"), "running 0");
    let all = world.get("/containers/json?all=1&filters={\"volume\":[\"shop_data\"]}");
    assert_eq!(all.as_array().map(Vec::len), Some(1), "{all}");
}

/// Stop ends everything, so Start brings everything back, also what somebody has started in a
/// terminal.
#[test]
fn what_ran_together_runs_again_together() {
    let world = world();
    files(&world, "shop", &[("/one/compose.yaml", ONE), ("/two/compose.yaml", OTHER)]);
    create(&world, json!({ "volume": "shop" }));
    up(&world, "/workspaces/shop/one");
    up(&world, "/workspaces/shop/two");
    let mut world = world;
    inside(&mut world, "shop-dev", |world| world.run("by-hand", "sleep 1000", json!({})));
    for name in ["one-db-1", "two-db-1"] {
        // As if somebody had typed the commands in its terminal.
        assert!(world.names().contains(&name.to_string()));
    }
    world.post("/containers/two-db-1/stop");
    let shop = json!({ "name": "shop" });
    assert_eq!(run(&world, "stop", shop.clone()).end().0, 0);
    assert_eq!(run(&world, "stop", shop.clone()).end().0, 0);
    let runs = |name: &str| world.state(name).starts_with("running");
    assert!(!runs("shop-dev") && !runs("by-hand"));
    let story = run(&world, "open", shop.clone());
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert!(runs("shop-dev") && runs("by-hand") && runs("one-db-1"));
    // Somebody had stopped this one before.
    assert!(!runs("two-db-1"));

    // It only counts once.
    world.post("/containers/by-hand/stop");
    assert_eq!(run(&world, "open", shop).end().0, 0);
    assert!(!runs("by-hand"));
}

#[test]
fn a_repository_with_many_projects_gets_no_packages() {
    let world = world();
    let all = [
        ("/one/compose.yaml", ONE),
        ("/one/package.json", "{}"),
        ("/two/compose.yaml", OTHER),
        ("/two/requirements.txt", ""),
    ];
    files(&world, "shop", &all);
    let story = create(&world, json!({ "volume": "shop" }));
    let events = format!("{:?}", story.events());
    assert!(events.contains("2 folders with a project of their own"), "{events}");
    assert!(!events.contains("npm install") && !events.contains("pip install"), "{events}");
}

/// The address of a folder on the page of a server leads to a project in this folder.
#[test]
fn one_folder_of_a_repository_is_a_project() {
    let world = world();
    let repository = "https://git.test/acme/app";
    for (page, branch) in [("main/web", "main"), ("dev/web", "dev")] {
        let git = format!("{repository}/-/tree/{page}");
        let story = create(&world, json!({ "git": git }));
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        let environment = list(&world).pop().unwrap();
        let name = if branch == "main" { "web" } else { "app" };
        let source = json!({ "git": repository, "branch": branch, "path": "web" });
        assert_eq!((&environment["name"], &environment["source"]), (&json!(name), &source));
        assert_eq!(environment["folder"], "/workspaces/app/web");
        assert_eq!(
            (&environment["volumePath"], &environment["git"]["branch"]),
            (&json!("/web"), &json!(branch))
        );
        let details = world.inspect(&format!("{name}-dev"));
        let mounts = details["Mounts"].as_array().unwrap();
        assert!(mounts.iter().any(|it| it["Destination"] == "/workspaces/app"), "{mounts:?}");
        // Without its container, the volume knows it as well.
        world.call("DELETE", &format!("/containers/{name}-dev?force=1"), Value::Null);
        let environment = list(&world).pop().unwrap();
        assert_eq!(
            (&environment["folder"], &environment["volumePath"]),
            (&json!("/workspaces/app/web"), &json!("/web"))
        );
        assert_eq!(run(&world, "rm", json!({ "name": name, "volumes": true })).end().0, 0);
    }
    for (page, text) in [
        ("main/nothing", "There is no folder nothing in git.test/acme/app."),
        ("fix/cart", "There is no branch fix/cart in git.test/acme/app."),
    ] {
        let git = format!("{repository}/-/tree/{page}");
        assert_eq!(create(&world, json!({ "git": git })).end(), (1, text.into()));
        assert_eq!(volumes(&world), Vec::<String>::new());
    }
}

/// Whoever removes a project finds nothing of it afterwards, also not of what they have started in
/// its terminals.
#[test]
fn all_that_was_started_in_a_project_goes_with_it() {
    for (with_files, left) in [(false, 4), (true, 1)] {
        let mut world = world();
        files(&world, "shop", &[("/one/compose.yaml", ONE), ("/two/compose.yaml", OTHER)]);
        create(&world, json!({ "volume": "shop" }));
        world.run("else", "sleep 1000", json!({ "HostConfig": { "Binds": ["else:/data"] } }));
        inside(&mut world, "shop-dev", |world| {
            up(world, "/workspaces/shop/one");
            up(world, "/workspaces/shop/two");
        });
        let networks = || world.get("/networks").to_string().matches("_default\"").count();
        assert!(networks() >= 2);
        assert_eq!(volumes(&world).len(), 4);
        let request = json!({ "name": "shop", "volumes": with_files });
        assert_eq!(run(&world, "rm", request).end(), (0, String::new()));
        assert_eq!((world.names(), networks()), (vec!["else".to_string()], 0));
        assert_eq!(volumes(&world).len(), left, "{:?}", volumes(&world));
    }
}

/// Somebody types `docker rm -f` while the project goes.
#[test]
fn it_does_not_matter_who_removes_a_container_first() {
    let world = world();
    files(&world, "shop", &[("/one/compose.yaml", ONE)]);
    create(&world, json!({ "volume": "shop" }));
    world.simulation.runtime().remove_slowly(Duration::from_secs(5));
    let (method, path) = ("DELETE".into(), "/containers/shop-dev?force=1".into());
    let request = Request { method, path, ..Request::default() };
    let engine = world.engine.clone();
    let removal = Rc::new(Cell::new(0));
    let status = removal.clone();
    let task = async move { status.set(engine.request(request).await.status) };
    world.simulation.host().spawn(Box::pin(task));
    let story = begin(&world, "rm", json!({ "name": "shop", "volumes": true }));
    world.pass(60.0);
    assert_eq!(story.end(), (0, String::new()));
    assert_eq!((removal.get(), world.names(), volumes(&world)), (204, vec![], vec![]));
}
