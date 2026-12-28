//! What tools keep in `~/.cache` is still there in the next container, and nowhere else.

use crate::own_file::files;
use crate::support::*;
use serde_json::{Value, json};

const CACHE: &str = "team_dev.cache";

fn open(world: &World, name: &str, file: &str) {
    files(world, name, &[("/.devcontainer/devcontainer.json", file)]);
    let story = create(world, json!({ "volume": name }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
}

fn rebuild(world: &World, options: Value) {
    let story = run(world, "rebuild", options);
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
}

/// `VOLUME:FOLDER`
fn cache_of(world: &World, container: &str) -> Vec<String> {
    let details = world.inspect(container);
    let mounts = details["Mounts"].as_array().unwrap().iter();
    let text = |mount: &Value, name: &str| mount[name].as_str().unwrap_or_default().to_owned();
    mounts
        .map(|mount| format!("{}:{}", text(mount, "Name"), text(mount, "Destination")))
        .filter(|mount| mount.contains("cache"))
        .collect()
}

fn has(world: &World, volume: &str) -> bool {
    let path = format!("/cauldron/v1/files?volume={volume}&path=/");
    let (status, files) = world.call("GET", &path, Value::Null);
    let files = files.as_array().cloned().unwrap_or_default();
    status == 200 && files.iter().any(|file| file["name"] == "kept")
}

#[test]
fn it_stays_when_the_container_is_made_again() {
    let world = world();
    open(&world, "team", r#"{ "image": "alpine:3.20.5" }"#);
    assert_eq!(cache_of(&world, "team-dev"), [format!("{CACHE}:/root/.cache")]);
    write(&world, CACHE, "/kept", "by a tool");
    rebuild(&world, json!({ "name": "team" }));
    assert!(has(&world, CACHE));
    // It is not one of the files of the project, and comes back by itself.
    let kept = world.get("/cauldron/v1/kept");
    let kept = kept["things"].as_array().unwrap().iter().find(|it| it["id"] == CACHE).unwrap();
    let expected = (&json!("team"), &json!("byItself"), &json!(true));
    assert_eq!((&kept["project"], &kept["returns"], &kept["isCache"]), expected);

    rebuild(&world, json!({ "name": "team", "noCache": true }));
    assert_eq!(cache_of(&world, "team-dev"), [format!("{CACHE}:/root/.cache")]);
    assert!(!has(&world, CACHE));
    // Without its files, there is nobody for whom it could make anything faster.
    assert_eq!(run(&world, "rm", json!({ "name": "team" })).end().0, 0);
    assert_eq!(all_volumes(&world), ["team"]);
}

#[test]
fn every_project_has_its_own() {
    let world = world();
    open(&world, "team", r#"{ "image": "alpine:3.20.5" }"#);
    open(&world, "other", r#"{ "image": "alpine:3.20.5" }"#);
    assert_eq!(cache_of(&world, "other-dev"), ["other_dev.cache:/root/.cache"]);
    assert_eq!(cache_of(&world, "team-dev"), [format!("{CACHE}:/root/.cache")]);
}

#[test]
fn what_the_project_says_about_this_place_counts() {
    let world = world();
    let mount = |target: &str| {
        let mounts = json!([format!("source=own-cache,target={target},type=volume")]);
        json!({ "image": "alpine:3.20.5", "mounts": mounts }).to_string()
    };
    open(&world, "team", &mount("/root/.cache"));
    assert_eq!(cache_of(&world, "team-dev"), ["team_own-cache:/root/.cache"]);
    open(&world, "other", &mount("/root"));
    assert_eq!(cache_of(&world, "other-dev"), ["other_own-cache:/root"]);
    // Only a part of it.
    open(&world, "third", &mount("/root/.cache/pip"));
    let expected = ["third_dev.cache:/root/.cache", "third_own-cache:/root/.cache/pip"];
    let mut all = cache_of(&world, "third-dev");
    all.sort();
    assert_eq!(all, expected);
}

#[test]
fn it_is_in_the_home_folder_of_whoever_works_there() {
    let world = world();
    let file = r#"{ "image": "alpine:3.20.5", "containerEnv": { "HOME": "/work/" } }"#;
    open(&world, "team", file);
    assert_eq!(cache_of(&world, "team-dev"), [format!("{CACHE}:/work/.cache")]);
    // Nobody has a home folder there, or it is the root of all files.
    for (name, home) in [("other", "/nonexistent"), ("third", "/")] {
        let variables = json!({ "HOME": home });
        let file = json!({ "image": "alpine:3.20.5", "containerEnv": variables }).to_string();
        open(&world, name, &file);
        assert_eq!(cache_of(&world, &format!("{name}-dev")), Vec::<String>::new());
    }
}

#[test]
fn whoever_only_runs_a_project_has_none() {
    let world = world();
    let from = json!({ "from": { "folder": "blog" }, "runsOnly": true });
    assert_eq!(run(&world, "create", from).end().0, 0);
    let compose =
        "services:\n  web:\n    image: busybox:1.36.1-uclibc\n    command: sleep 1000000\n";
    write(&world, "blog", "/compose.yaml", compose);
    let story = run(&world, "open", json!({ "name": "blog" }));
    assert_eq!(story.end(), (0, String::new()), "{:#?}", story.events());
    assert_eq!(all_volumes(&world), ["blog"]);
}
