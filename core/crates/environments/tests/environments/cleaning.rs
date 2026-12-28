//! Whoever cleans up with Docker's commands does not lose a project.

use crate::limits::inside;
use crate::own_file::files;
use crate::support::*;
use serde_json::{Value, json};

const COMPOSE: &str = r#"
services:
  web:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    stop_signal: KILL
    volumes: ["/cache"]
    depends_on: [db]
  db:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    volumes: ["data:/data"]
    stop_signal: KILL
volumes:
  data:
"#;

/// One that nobody works in, with the containers of its Compose file.
fn stack(world: &World, name: &str) {
    let from = json!({ "from": { "folder": name }, "runsOnly": true });
    assert_eq!(run(world, "create", from).end().0, 0);
    write(world, name, "/compose.yaml", COMPOSE);
    let story = run(world, "open", json!({ "name": name }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
}

/// One with a container to work in, and nothing else.
fn workplace(world: &World, name: &str) {
    let story = run(world, "create", json!({ "name": name, "from": { "template": "node" } }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
}

fn prune(world: &World, kind: &str, filters: Value) -> Value {
    let (status, answer) =
        world.call("POST", &format!("/{kind}/prune?filters={filters}"), Value::Null);
    assert_eq!(status, 200, "{answer}");
    answer
}

/// `files blog of blog`
fn spared(answer: &Value) -> Vec<String> {
    let all = answer["Spared"].as_array().into_iter().flatten();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    all.map(|it| format!("{} {} of {}", text(&it["Kind"]), text(&it["Name"]), text(&it["Project"])))
        .collect()
}

/// `docker system prune -a --volumes -f`, and then `docker volume prune -af`.
fn prune_everything(world: &World) {
    prune(world, "containers", json!({}));
    prune(world, "networks", json!({}));
    prune(world, "volumes", json!({}));
    prune(world, "images", json!({ "dangling": ["false"] }));
    assert_eq!(world.call("POST", "/build/prune?all=1", Value::Null).0, 200);
    prune(world, "volumes", json!({ "all": ["true"] }));
}

fn has_file(world: &World, volume: &str) -> bool {
    let path = format!("/cauldron/v1/files?volume={volume}&path=/");
    let (status, files) = world.call("GET", &path, Value::Null);
    let files = files.as_array().cloned().unwrap_or_default();
    status == 200 && files.iter().any(|file| file["name"] == "compose.yaml")
}

#[test]
fn volume_prune_keeps_the_files_of_a_project_without_a_container_to_work_in() {
    let world = world();
    stack(&world, "blog");
    world.call("POST", "/volumes/create", json!({ "Name": "spare" }));
    for filters in [
        json!({}),
        json!({ "all": ["true"] }),
        json!({ "all": ["true"], "label": ["cauldron.environment=blog"] }),
        json!({ "all": ["1"], "label!": ["keep"] }),
    ] {
        prune(&world, "volumes", filters);
        assert!(has_file(&world, "blog"));
    }
    assert!(!volumes(&world).contains(&"spare".to_string()));
    let answer = prune(&world, "volumes", json!({ "all": ["true"] }));
    assert_eq!(spared(&answer), ["files blog of blog"]);
    // As Docker says it, and only Cauldron's own commands read the rest.
    assert_eq!((&answer["VolumesDeleted"], &answer["SpaceReclaimed"]), (&Value::Null, &json!(0)));
    // Without the flag, nobody expects it to go, so nobody has to hear of it.
    assert_eq!(spared(&prune(&world, "volumes", json!({}))), Vec::<String>::new());
    let dangling = world.get(r#"/volumes?filters={"dangling":["true"]}"#);
    assert_eq!(dangling["Volumes"], json!([]), "scripts remove these one by one");
}

#[test]
fn a_stopped_project_survives_everything_that_cleans_up() {
    let world = world();
    stack(&world, "blog");
    write(&world, "blog_data", "/post", "Hello");
    workplace(&world, "shop");
    world.run("mine", "exit 0", json!({}));
    let before = (volumes(&world), world.names());
    assert_eq!(run(&world, "stop", json!({ "name": "blog" })).end().0, 0);
    assert_eq!(run(&world, "stop", json!({ "name": "shop" })).end().0, 0);

    let answer = prune(&world, "containers", json!({}));
    let expected = [
        "container blog-db-1 of blog",
        "container blog-web-1 of blog",
        "container shop-dev of shop",
    ];
    let mut kept = spared(&answer);
    kept.sort();
    assert_eq!(kept, expected);
    assert_eq!(answer["ContainersDeleted"].as_array().unwrap().len(), 1, "{answer}");
    prune_everything(&world);

    let expected: Vec<String> = before.1.into_iter().filter(|name| name != "mine").collect();
    assert_eq!((volumes(&world), world.names()), (before.0, expected));
    for name in ["blog", "shop"] {
        let story = run(&world, "open", json!({ "name": name }));
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    }
    assert_eq!(read_file(&world, "blog-db-1", "/data/post"), "Hello");
}

#[test]
fn nobody_removes_the_files_of_a_project_by_their_name() {
    let mut world = world();
    stack(&world, "blog");
    workplace(&world, "shop");
    // Now nothing uses its files.
    world.remove("shop-dev");
    for name in ["blog", "shop"] {
        for path in [format!("/volumes/{name}"), format!("/volumes/{name}?force=1")] {
            let message = world.fails(409, "DELETE", &path, Value::Null);
            let expected = [
                format!("remove {name}: volume is in use"),
                format!("cauldron project-rm --volumes {name}"),
            ];
            assert!(expected.iter().all(|text| message.contains(text)), "{message}");
        }
    }
    // The project itself cannot, either.
    inside(&mut world, "blog-web-1", |world| {
        world.fails(409, "DELETE", "/volumes/blog?force=1", Value::Null);
        prune(world, "volumes", json!({ "all": ["true"] }));
    });
    assert!(has_file(&world, "blog"));

    // The way that asks before.
    for name in ["blog", "shop"] {
        assert_eq!(run(&world, "rm", json!({ "name": name, "volumes": true })).end().0, 0);
    }
    assert_eq!((volumes(&world), list(&world)), (vec![], vec![]));
}

#[test]
fn compose_down_takes_the_data_and_not_the_files() {
    let world = world();
    stack(&world, "blog");
    let down = json!({ "project": { "name": "blog" }, "volumes": true, "removeOrphans": true });
    let response = world.send("POST", "/cauldron/v1/projects/down", down, false);
    assert_eq!(response.status, 200);
    world.read(response.body);
    assert_eq!((world.names(), volumes(&world)), (vec![], vec!["blog".to_string()]));
    assert!(has_file(&world, "blog"));
    assert_eq!(run(&world, "open", json!({ "name": "blog" })).end(), (0, String::new()));
    assert_eq!(world.names(), ["blog-db-1", "blog-web-1"]);
}

#[test]
fn a_project_cleans_up_its_own_things_as_with_docker() {
    let mut world = world();
    workplace(&world, "shop");
    let used = json!({ "HostConfig": { "Binds": ["shop-notes:/notes"] } });
    inside(&mut world, "shop-dev", |world| world.run("once", "exit 0", used));
    // Somebody else cleans up. Its data stays, and what was tried out in its terminal goes.
    prune(&world, "containers", json!({}));
    assert_eq!(world.names(), ["shop-dev"]);
    let answer = prune(&world, "volumes", json!({ "all": ["true"] }));
    assert_eq!(spared(&answer), ["data shop-notes of shop"]);
    // In its own terminal, somebody means exactly this.
    let answer =
        inside(&mut world, "shop-dev", |world| prune(world, "volumes", json!({ "all": ["true"] })));
    assert_eq!(answer["VolumesDeleted"], json!(["shop-notes"]));
    assert_eq!(volumes(&world), ["shop"]);
}

#[test]
fn a_volume_that_somebody_has_made_before_has_the_files_too() {
    let world = world();
    world.call("POST", "/volumes/create", json!({ "Name": "work" }));
    write(&world, "work", "/index.html", "<h1>Hello</h1>");
    let story = create(&world, json!({ "volume": "work" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    world.remove("work-dev");
    prune_everything(&world);
    world.fails(409, "DELETE", "/volumes/work", Value::Null);
    // It is still in the list, and opens again.
    assert_eq!(only(&world)["volume"], "work");
    assert_eq!(run(&world, "open", json!({ "name": "work" })).end().0, 0);
    assert_eq!(read_file(&world, "work-dev", "/workspaces/work/index.html"), "<h1>Hello</h1>");
}

/// What an older version of Cauldron did with `docker volume prune -af`.
fn lose_files(world: &World, name: &str) {
    let (engine, name) = (world.engine.clone(), name.to_string());
    let remove = async move { engine.remove_files_of_project(&name).await.unwrap() };
    wci_core::Host::spawn(&world.simulation.host(), Box::pin(remove));
    world.pass(1.0);
}

#[test]
fn a_project_without_its_files_says_so_and_its_containers_come_back() {
    let world = world();
    stack(&world, "blog");
    lose_files(&world, "blog");
    let says_so = |world: &World| {
        let blog = only(world);
        assert_eq!((&blog["name"], &blog["volume"]), (&json!("blog"), &Value::Null), "{blog:#}");
        assert_eq!((&blog["filesGone"], &blog["runsOnly"]), (&json!(true), &json!(true)));
        assert_eq!(blog["text"], "its files are gone");
        rows(&blog["containers"])
    };
    let all = ["web running: runs", "db running: runs"];
    assert_eq!(says_so(&world), all);

    // All of them, also those that no policy starts again.
    let world = with_environments(world.restart());
    list(&world);
    world.pass(60.0);
    assert_eq!(says_so(&world), all);

    let blog = json!({ "name": "blog" });
    assert_eq!(run(&world, "stop", blog.clone()).end().0, 0);
    assert_eq!(run(&world, "open", blog.clone()).end(), (0, String::new()));
    assert_eq!(says_so(&world), all);
    // Without the files, nobody could make these again.
    let (code, error) = run(&world, "rebuild", blog.clone()).end();
    assert!(code == 1 && error.contains("The files of blog are gone"), "{error}");
    assert_eq!(world.names(), ["blog-db-1", "blog-web-1"]);
    let (code, _) = run(&world, "open", json!({ "name": "blog", "work": true })).end();
    assert_eq!((code, says_so(&world)), (1, all.map(String::from).to_vec()));

    assert_eq!(run(&world, "rm", json!({ "name": "blog", "files": true })).end().0, 0);
    assert_eq!((list(&world), world.names()), (vec![], vec![]));
    assert!(volumes(&world).contains(&"blog_data".to_string()));
}

/// The images without a name.
fn unnamed(world: &World) -> Vec<Value> {
    let all = world.get(&format!("/images/json?filters={}", json!({ "dangling": ["true"] })));
    all.as_array().unwrap().iter().map(|image| image["Id"].clone()).collect()
}

/// Somebody who builds ten times has ten of them otherwise, and each can have a gigabyte.
#[test]
fn an_image_goes_when_the_project_has_built_a_new_one() {
    let world = world();
    let dev = r#"{ "build": { "dockerfile": "Dockerfile" } }"#;
    let web = "services: { web: { build: { dockerfile: Web.Dockerfile }, command: sleep 1000000, stop_signal: KILL } }";
    let write_version = |version: usize| {
        let recipe =
            |name: &str| format!("FROM busybox:1.36.1-uclibc\nENV VERSION={name}-{version}\n");
        let (own, service) = (recipe("dev"), recipe("web"));
        let all = [
            ("/.devcontainer/devcontainer.json", dev),
            ("/.devcontainer/Dockerfile", &own),
            ("/compose.yaml", web),
            ("/Web.Dockerfile", &service),
        ];
        files(&world, "team", &all);
    };
    write_version(0);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    for version in 1..4 {
        write_version(version);
        let story = run(&world, "rebuild", json!({ "name": "team" }));
        assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
        let environment = world.inspect("team-dev")["Config"]["Env"].to_string();
        assert!(environment.contains(&format!("dev-{version}")), "{environment}");
        assert_eq!(unnamed(&world), Vec::<Value>::new(), "after {version}");
    }
}

/// One that is built on the project's image has its labels.
#[test]
fn an_image_stays_if_it_is_somebody_elses_or_still_in_use() {
    let mut world = world();
    let write_version = |world: &World, version: &str| {
        let recipe = format!("FROM busybox:1.36.1-uclibc\nENV VERSION={version}\n");
        let dev = r#"{ "build": { "dockerfile": "Dockerfile" } }"#;
        let all =
            [("/.devcontainer/devcontainer.json", dev), ("/.devcontainer/Dockerfile", &recipe)];
        files(world, "team", &all);
    };
    let rebuild =
        |world: &World| assert_eq!(run(world, "rebuild", json!({ "name": "team" })).end().0, 0);
    write_version(&world, "1");
    assert_eq!(create(&world, json!({ "volume": "team" })).end().0, 0);
    inside(&mut world, "team-dev", |world| {
        let theirs = json!({ "dockerfileInline": "FROM team-dev\nENV MINE=yes\n" });
        let news = world.send("POST", "/cauldron/v1/build", theirs, false);
        world.read(news.body);
    });
    let mine = unnamed(&world);
    assert_eq!(mine.len(), 1);
    write_version(&world, "2");
    rebuild(&world);
    assert_eq!(unnamed(&world), mine);

    let second = inside(&mut world, "team-dev", |world| {
        world.create("other", "sleep 1000000", json!({ "Image": "team-dev" }));
        world.get("/images/team-dev/json")["Id"].take()
    });
    write_version(&world, "3");
    rebuild(&world);
    let left = unnamed(&world);
    assert!(left.len() == 2 && left.contains(&mine[0]) && left.contains(&second), "{left:?}");
}

#[test]
fn renaming_a_project_leaves_no_old_built_images_behind() {
    let mut world = world();
    let dev = r#"{ "build": { "dockerfile": "Dockerfile" } }"#;
    let web = "services: { web: { build: { dockerfile: Web.Dockerfile }, command: sleep 1000000, stop_signal: KILL } }";
    let all = [
        ("/.devcontainer/devcontainer.json", dev),
        ("/.devcontainer/Dockerfile", "FROM busybox:1.36.1-uclibc\nENV PART=dev\n"),
        ("/compose.yaml", web),
        ("/Web.Dockerfile", "FROM busybox:1.36.1-uclibc\nENV PART=web\n"),
    ];
    files(&world, "team", &all);
    let story = create(&world, json!({ "volume": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());

    // Somebody else's named image built FROM team-web inherits Compose labels and must stay.
    let custom_id = inside(&mut world, "team-dev", |world| {
        let theirs = json!({
            "dockerfileInline": "FROM team-web\nENV MINE=yes\n",
            "tags": ["custom-web:latest"],
        });
        let news = world.send("POST", "/cauldron/v1/build", theirs, false);
        world.read(news.body);
        world.get("/images/custom-web:latest/json")["Id"].as_str().unwrap().to_owned()
    });

    let story = run(&world, "rename", json!({ "name": "team", "to": "shop" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    world.pass(60.0);
    let story = run(&world, "rebuild", json!({ "name": "shop" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());

    let tags_of = |world: &World| -> Vec<String> {
        world
            .get("/images/json")
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|image| {
                image["RepoTags"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|tag| tag.as_str().map(String::from))
            })
            .collect()
    };
    let ids_of = |world: &World| -> Vec<String> {
        world
            .get("/images/json")
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|image| image["Id"].as_str().map(String::from))
            .collect()
    };
    let tags = tags_of(&world);
    assert!(!tags.iter().any(|tag| tag.starts_with("team-")), "old images left behind: {tags:?}");
    assert!(tags.iter().any(|tag| tag == "shop-dev:latest"), "missing shop-dev: {tags:?}");
    assert!(tags.iter().any(|tag| tag == "shop-web:latest"), "missing shop-web: {tags:?}");
    assert!(tags.iter().any(|tag| tag == "custom-web:latest"), "custom image lost: {tags:?}");
    assert_eq!(unnamed(&world), Vec::<Value>::new());

    // Removing the renamed project cleans up shop-dev and shop-web too while keeping custom-web's image.
    let story = run(&world, "rm", json!({ "name": "shop", "files": true }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    let tags = tags_of(&world);
    assert!(
        !tags.iter().any(|tag| tag.starts_with("shop-")),
        "removed project images left: {tags:?}"
    );
    assert!(ids_of(&world).contains(&custom_id), "custom image ID lost on rm");
}

/// Somebody has written `cauldron.environment` into a Compose file of their own and manages its
/// images themselves (`environment.service` is set).
#[test]
fn images_of_a_compose_file_of_a_person_stay() {
    let world = world();
    for service in ["web", "tool"] {
        let build = json!({
            "dockerfileInline": format!(
                "FROM busybox:1.36.1-uclibc\nENV PART={service}\nLABEL com.docker.compose.project=team com.docker.compose.service={service}\n"
            ),
            "tags": [format!("team-{service}:latest")],
        });
        let news = world.send("POST", "/cauldron/v1/build", build, false);
        world.read(news.body);
    }
    let labels = json!({
        "cauldron.environment": "team",
        "com.docker.compose.project": "team",
        "com.docker.compose.service": "web",
        "com.docker.compose.oneoff": "False",
        "com.docker.compose.container-number": "1",
    });
    world.run("team-web-1", "sleep 1000000", json!({ "Labels": labels }));
    assert_eq!(only(&world)["service"], "web");

    let story = run(&world, "rm", json!({ "name": "team" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());

    let images = world.get("/images/json");
    let tags: Vec<&Value> = images.as_array().unwrap().iter().map(|it| &it["RepoTags"]).collect();
    for name in ["team-web:latest", "team-tool:latest"] {
        assert!(tags.iter().any(|it| it.to_string().contains(name)), "{name} is gone: {tags:?}");
    }
}
