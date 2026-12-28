//! Every environment is a project of the engine, and only reaches what belongs to it.

use crate::support::*;
use serde_json::{Value, json};

/// What a program in a container sees and can do, with the socket that is mounted there.
pub fn inside<T>(world: &mut World, container: &str, work: impl FnOnce(&World) -> T) -> T {
    let id = world.inspect(container)["Id"].as_str().unwrap().to_string();
    let engine = world.engine.for_container(&id).unwrap();
    let person = std::mem::replace(&mut world.engine, engine);
    let result = work(world);
    world.engine = person;
    result
}

fn volume(world: &World, name: &str, files: &[(&str, &str)]) {
    world.call("POST", "/volumes/create", json!({ "Name": name }));
    for (path, text) in files {
        write(world, name, path, text);
    }
}

const COMPOSE: &str = "
services:
  db: { image: 'busybox:1.36.1-uclibc', command: sleep 1000000, stop_signal: KILL, volumes: ['data:/data'] }
volumes: { data: }
";

fn owner(world: &World, container: &str) -> Value {
    world.inspect(container)["Config"]["Labels"]["cauldron.project"].clone()
}

#[test]
fn programs_only_reach_their_own_project() {
    let mut world = world();
    for name in ["blog", "shop"] {
        volume(&world, name, &[("/compose.yaml", COMPOSE)]);
        assert_eq!(create(&world, json!({ "volume": name })).end(), (0, String::new()));
    }
    let own = ["shop-db-1", "shop-dev"];
    assert_eq!(world.names(), ["blog-db-1", "blog-dev", own[0], own[1]]);
    for name in own {
        assert_eq!(owner(&world, name), "shop");
    }
    inside(&mut world, "shop-dev", |world| {
        assert_eq!(world.names(), own);
        let volumes = volumes(world);
        assert_eq!(volumes, ["shop", "shop_data"]);
        for name in ["blog-dev", "blog-db-1"] {
            let request = format!("/containers/{name}?force=1");
            assert_eq!(world.send("DELETE", &request, Value::Null, false).status, 404);
        }
        let all = world.send("GET", "/cauldron/v1/environments", Value::Null, false);
        assert_eq!(all.status, 403);

        let files = "/var/lib/docker/volumes";
        for source in [
            format!("{files}/.host/_data/root"),
            format!("{files}/shop/_data/../../.host/_data/root"),
            format!("{files}/blog/_data"),
            "blog".into(),
        ] {
            let host = json!({ "Binds": [format!("{source}:/stolen:ro")] });
            let options = json!({ "Image": "alpine:3.20.5", "HostConfig": host });
            let answer = world.send("POST", "/containers/create", options, false);
            assert!(answer.status >= 400, "{source}: {}", answer.status);
        }

        // Its own project works as with Docker.
        let project = json!({ "container": "shop-dev", "folder": "/workspaces/shop" });
        let body = json!({ "project": project, "detach": true, "forceRecreate": true });
        let response = world.send("POST", "/cauldron/v1/projects/up", body, false);
        let events = String::from_utf8(world.read(response.body)).unwrap();
        assert!(events.contains("\"code\":0"), "{events}");
    });
    assert_eq!(owner(&world, "shop-db-1"), "shop");

    // The page can still do everything, also with what somebody has started in a terminal.
    inside(&mut world, "shop-dev", |world| world.run("by-hand", "sleep 1000", json!({})));
    assert_eq!(run(&world, "stop", json!({ "name": "shop" })).end().0, 0);
    assert_eq!(world.state("by-hand"), "exited 137");
    assert_eq!(world.state("blog-dev"), "running 0");
    assert_eq!(run(&world, "open", json!({ "name": "shop" })).end().0, 0);
    assert_eq!(run(&world, "rm", json!({ "name": "shop", "volumes": true })).end().0, 0);
    assert_eq!(world.names(), ["blog-db-1", "blog-dev"]);
    let projects: Vec<String> =
        world.engine.projects().iter().map(|project| project.name()).collect();
    assert_eq!(projects, ["blog"]);
}

#[test]
fn what_was_made_before_becomes_a_project() {
    let world = world();
    volume(&world, "shop", &[("/compose.yaml", COMPOSE)]);
    let labels = json!({
        "cauldron.environment": "shop",
        "cauldron.environment.folder": "/workspaces/shop",
    });
    let binds = ["shop:/workspaces/shop", "/var/run/docker.sock:/var/run/docker.sock"];
    let options = json!({ "Labels": labels, "HostConfig": { "Binds": binds } });
    let id = world.run("shop-dev", "sleep 1000000", options);
    let project = json!({ "volume": "shop", "folder": "/" });
    let body = json!({ "project": project, "detach": true });
    let response = world.send("POST", "/cauldron/v1/projects/up", body, false);
    world.read(response.body);
    let db = world.inspect("shop-db-1")["Id"].clone();
    assert!(owner(&world, "shop-db-1").is_null());

    let mut world = with_environments(world.restart());
    write(&world, "shop", "/compose.yaml", COMPOSE);
    let story = run(&world, "open", json!({ "name": "shop" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    // They are still the same.
    assert_eq!(world.inspect("shop-dev")["Id"], id);
    assert_eq!(world.inspect("shop-db-1")["Id"], db);
    for name in ["shop-dev", "shop-db-1"] {
        assert_eq!((owner(&world, name), world.state(name)), (json!("shop"), "running 0".into()));
    }
    inside(&mut world, "shop-dev", |world| {
        assert_eq!(world.names(), ["shop-db-1", "shop-dev"]);
        assert_eq!(volumes(world), ["shop", "shop_data"]);
        let network = world.get("/networks/shop_default");
        assert_eq!(network["Containers"].as_object().unwrap().len(), 2, "{network}");
    });
    // Also after the next start.
    let world = with_environments(world.restart());
    assert_eq!(owner(&world, "shop-dev"), "shop");
}

#[test]
fn a_file_cannot_ask_for_what_belongs_to_cauldron() {
    let world = world();
    volume(&world, "blog", &[]);
    assert_eq!(create(&world, json!({ "volume": "blog" })).end(), (0, String::new()));
    let files = "/var/lib/docker/volumes";
    for (index, (mount, reason)) in [
        (format!("{files}/.host/_data/root:/keys:ro"), "cannot mount"),
        (format!("{files}/evil/_data/../../.host/_data:/keys:ro"), "cannot mount"),
        (format!("{files}/blog/_data:/blog:ro"), "blog"),
    ]
    .into_iter()
    .enumerate()
    {
        let name = format!("evil-{index}");
        let own = format!(
            "dev: {{ image: 'alpine:3.20.5', volumes: ['{mount}'], labels: {{ cauldron.shared: '' }} }}"
        );
        volume(&world, &name, &[("/.cauldron", &own)]);
        let story = create(&world, json!({ "volume": name }));
        let (code, error) = story.end();
        assert!(code == 1 && error.contains(reason), "{mount}: {error}");
        assert!(!world.names().contains(&format!("{name}-dev")), "{mount}");
    }

    // Without a place, a path means the files of the project, and never those of the Mac.
    let own = "
dev:
  image: 'alpine:3.20.5'
  volumes: ['/root/.ssh:/keys:ro']
  labels: { cauldron.environment: blog, a: b }
";
    volume(&world, "fine", &[("/.cauldron", own)]);
    assert_eq!(create(&world, json!({ "volume": "fine" })).end().0, 0);
    let labels = &world.inspect("fine-dev")["Config"]["Labels"];
    assert_eq!((&labels["cauldron.environment"], &labels["a"]), (&json!("fine"), &json!("b")));
    let binds = &world.inspect("fine-dev")["HostConfig"]["Binds"];
    assert_eq!(binds, &json!([format!("{files}/fine/_data/root/.ssh:/keys:ro")]));
    // Nobody can take over the volume of another project.
    let from = json!({ "from": { "volume": "blog" }, "name": "other" });
    let answer = world.send("POST", "/cauldron/v1/environments/create", from, false);
    assert!(answer.status >= 400);
}
