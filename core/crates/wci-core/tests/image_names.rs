//! Names of images: what a project gives to one must not reach anybody else.

mod common;

use common::{IMAGE, World};
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_core::tar::{self, Entry, Kind};
use wci_core::{Project, Request, RequestBody};

const OTHER: &str = "busybox:1.36.1-musl";
const NOT_FOUND: &str = "No such image: node:24";

/// Everything that `work` does happens for a project.
fn inside<T>(world: &mut World, project: &Rc<Project>, work: impl FnOnce(&World) -> T) -> T {
    let engine = world.engine.for_project(project);
    let person = std::mem::replace(&mut world.engine, engine);
    let result = work(world);
    world.engine = person;
    result
}

/// Two projects that both have the usual image.
fn two() -> (World, Rc<Project>, Rc<Project>) {
    let mut world = World::new();
    pull(&world, OTHER, "");
    let projects = ["evil", "shop"].map(|name| world.engine.create_project(name).unwrap());
    for project in &projects {
        let name = format!("{}-dev", project.name());
        inside(&mut world, project, |world| world.run(&name, "sleep 1000", json!({})));
    }
    let [evil, shop] = projects;
    (world, evil, shop)
}

fn request(path: String, headers: BTreeMap<String, String>, bytes: Vec<u8>) -> Request {
    let body = RequestBody::Stream(stream::iter([Ok(bytes)]).boxed_local());
    Request { method: "POST".into(), path, headers, body, upgrade: false }
}

fn pull(world: &World, name: &str, login: &str) {
    let (name, tag) = name.split_once(':').unwrap();
    let mut headers = BTreeMap::new();
    if !login.is_empty() {
        headers.insert("x-registry-auth".into(), login.into());
    }
    let path = format!("/images/create?fromImage={name}&tag={tag}");
    let answer = world.simulation.run(world.engine.request(request(path, headers, Vec::new())));
    let text = String::from_utf8(world.read(answer.body)).unwrap();
    assert!(text.contains("Status: "), "{text}");
}

fn tag(world: &World, from: &str, to: &str) -> (u16, Value) {
    let (name, tag) = to.split_once(':').unwrap();
    world.call("POST", &format!("/images/{from}/tag?repo={name}&tag={tag}"), Value::Null)
}

fn id_of(world: &World, name: &str) -> String {
    world.get(&format!("/images/{name}/json"))["Id"].as_str().unwrap().into()
}

/// The ID of the image that a container with this name would have.
fn started(world: &World, name: &str) -> Result<String, String> {
    let (status, answer) = world.call(
        "POST",
        "/containers/create?name=new",
        json!({ "Image": name, "Cmd": ["true"] }),
    );
    if status != 201 {
        return Err(answer["message"].as_str().unwrap().into());
    }
    let image = world.inspect("new")["Image"].as_str().unwrap().into();
    world.remove("new");
    Ok(image)
}

fn listed(world: &World) -> Vec<String> {
    let images = world.get("/images/json");
    let tags = images.as_array().unwrap().iter().flat_map(|image| {
        let tags = image["RepoTags"].as_array().unwrap().clone();
        if tags.is_empty() { vec![json!("<none>")] } else { tags }
    });
    let mut tags: Vec<_> = tags.map(|tag| tag.as_str().unwrap().to_owned()).collect();
    // It comes with the simulation.
    tags.retain(|tag| !tag.starts_with("cauldron/"));
    tags.sort();
    tags
}

/// Builds `app:1`.
fn build(world: &World, dockerfile: &str) -> String {
    let (path, size) = ("Dockerfile".into(), dockerfile.len() as u64);
    let entry = Entry { path, kind: Kind::File, mode: 0o644, size, ..Entry::default() };
    let mut archive = tar::header(&entry);
    archive.extend(dockerfile.as_bytes());
    archive.extend(tar::fill_up(size));
    archive.extend(tar::END);
    let request = request("/build?t=app:1".into(), BTreeMap::new(), archive);
    let answer = world.simulation.run(world.engine.request(request));
    String::from_utf8(world.read(answer.body)).unwrap()
}

#[test]
fn a_name_is_only_there_for_the_project_that_has_given_it() {
    let (mut world, evil, shop) = two();
    let bad = id_of(&world, OTHER);
    inside(&mut world, &evil, |world| {
        assert_eq!(tag(world, OTHER, "node:24").0, 201);
        assert_eq!(started(world, "node:24"), Ok(bad.clone()));
    });
    let in_shop = inside(&mut world, &shop, |world| started(world, "node:24"));
    assert_eq!(in_shop, Err(NOT_FOUND.into()));
    let hint = format!(
        "{NOT_FOUND}. Only an environment has one with this name. Its ID is {}",
        &bad[7..19]
    );
    assert_eq!(started(&world, "node:24"), Err(hint.clone()));

    // Both can have the same name.
    let good = id_of(&world, IMAGE);
    inside(&mut world, &shop, |world| assert_eq!(tag(world, IMAGE, "node:24").0, 201));
    assert_eq!(inside(&mut world, &shop, |world| started(world, "node:24")), Ok(good));
    assert_eq!(inside(&mut world, &evil, |world| started(world, "node:24")), Ok(bad.clone()));
    assert_eq!(inside(&mut world, &evil, listed), [IMAGE, OTHER, "node:24"]);
    assert_eq!(inside(&mut world, &shop, listed), [IMAGE, "node:24"]);

    // It is the same after a restart.
    let mut world = world.restart();
    let evil = world.engine.project_named("evil").unwrap();
    assert_eq!(inside(&mut world, &evil, |world| started(world, "node:24")), Ok(bad));
    assert!(started(&world, "node:24").is_err());
}

#[test]
fn a_project_cannot_replace_what_everybody_has() {
    let (mut world, evil, shop) = two();
    let (good, bad) = (id_of(&world, IMAGE), id_of(&world, OTHER));
    inside(&mut world, &evil, |world| {
        assert_eq!(tag(world, OTHER, IMAGE).0, 201);
        assert_eq!(started(world, IMAGE), Ok(bad));
    });
    assert_eq!(inside(&mut world, &shop, |world| started(world, IMAGE)), Ok(good.clone()));
    assert_eq!(started(&world, IMAGE), Ok(good.clone()));

    // Whoever pulls gets what the registry has.
    inside(&mut world, &evil, |world| {
        pull(world, IMAGE, "");
        assert_eq!(started(world, IMAGE), Ok(good));
    });
}

#[test]
fn nobody_can_give_or_take_the_names_of_cauldron() {
    let (mut world, evil, _) = two();
    let name = "cauldron/terminal:latest";
    pull(&world, name, "");
    let ours = id_of(&world, name);
    inside(&mut world, &evil, |world| {
        for name in [name, "cauldron/tools:latest"] {
            let (status, answer) = tag(world, OTHER, name);
            assert_eq!(status, 403, "{answer}");
        }
        for name in [name, &ours] {
            world.call("DELETE", &format!("/images/{name}?force=true"), Value::Null);
        }
        world.call("POST", r#"/images/prune?filters={"dangling":["false"]}"#, Value::Null);
    });
    assert_eq!(started(&world, name), Ok(ours));
}

#[test]
fn an_image_of_another_project_does_not_exist() {
    let (mut world, evil, shop) = two();
    inside(&mut world, &shop, |world| {
        world.call("POST", "/commit?container=shop-dev&repo=secret&tag=1", json!({}));
        world.call("POST", "/commit?container=shop-dev&comment=unnamed", json!({}));
    });
    let secret = id_of(&world, "secret:1");
    inside(&mut world, &evil, |world| {
        for name in ["secret:1", &secret, &secret[7..19]] {
            world.fails(404, "GET", &format!("/images/{name}/json"), Value::Null);
            world.fails(404, "GET", &format!("/images/{name}/history"), Value::Null);
            world.fails(404, "GET", &format!("/images/get?names={name}"), Value::Null);
            world.fails(404, "DELETE", &format!("/images/{name}?force=true"), Value::Null);
            assert!(started(world, name).is_err());
            assert_eq!(tag(world, name, "mine:1").0, 404);
            assert!(!build(world, &format!("FROM {name}")).contains("Successfully"));
        }
        assert_eq!(listed(world), [IMAGE]);
        world.call("POST", "/images/prune", Value::Null);
    });
    // People see all of them.
    assert_eq!(listed(&world), ["<none>", IMAGE, OTHER, "secret:1"]);
    assert_eq!(inside(&mut world, &shop, listed), ["<none>", IMAGE, "secret:1"]);
}

#[test]
fn what_others_need_stays() {
    let (mut world, evil, shop) = two();
    let id = id_of(&world, IMAGE);
    let path = format!("/images/{IMAGE}?force=true");
    inside(&mut world, &evil, |world| {
        world.remove("evil-dev");
        let (status, answer) = world.call("DELETE", &path, Value::Null);
        assert_eq!((status, answer), (200, json!([{ "Untagged": IMAGE }])));
        assert_eq!(listed(world), Vec::<String>::new());
    });
    assert_eq!(inside(&mut world, &shop, listed), [IMAGE]);
    assert_eq!(inside(&mut world, &shop, |world| started(world, IMAGE)), Ok(id.clone()));

    // The last one who has it really removes it.
    inside(&mut world, &shop, |world| {
        world.remove("shop-dev");
        let (_, answer) = world.call("DELETE", &path, Value::Null);
        let deleted = json!({ "Deleted": id });
        assert!(answer.as_array().unwrap().contains(&deleted), "{answer}");
    });
    assert_eq!(listed(&world), [OTHER]);
}

#[test]
fn a_build_uses_no_layer_of_another_project() {
    let (mut world, evil, shop) = two();
    let dockerfile = format!("FROM {IMAGE}\nRUN echo hello | tee /greeting");
    let is_cached = |text: String| {
        assert!(text.contains("Successfully tagged app:1"), "{text}");
        text.contains("Using cache")
    };
    for (project, expected) in [(&evil, false), (&evil, true), (&shop, false), (&shop, true)] {
        let text = inside(&mut world, project, |world| build(world, &dockerfile));
        assert_eq!(is_cached(text), expected, "{}", project.name());
    }
    assert!(!is_cached(build(&world, &dockerfile)));

    // The folder of a cache belongs to the project, too.
    let shared = format!(
        "FROM {IMAGE}\nRUN --mount=type=cache,target=/cache echo NAME | tee -a /cache/log\nRUN --mount=type=cache,target=/cache cat /cache/log"
    );
    let log = |world: &mut World, project: &Rc<Project>| {
        let dockerfile = shared.replace("NAME", &project.name());
        let text = inside(world, project, |world| build(world, &dockerfile));
        assert!(text.contains("Successfully tagged app:1"), "{text}");
        text
    };
    assert!(log(&mut world, &evil).contains("evil\\n"));
    let text = log(&mut world, &shop);
    assert!(text.contains("shop\\n") && !text.contains("evil"), "{text}");

    // Nobody can see or delete the cache of others, either.
    let count = |world: &World| {
        let usage = world.get("/system/df?type=build-cache");
        usage["BuildCacheUsage"]["TotalCount"].as_u64().unwrap()
    };
    let in_shop = inside(&mut world, &shop, count);
    assert!(in_shop > 0);
    inside(&mut world, &evil, |world| {
        world.call("POST", "/build/prune?all=true", Value::Null);
        assert_eq!(count(world), 0);
    });
    assert_eq!(inside(&mut world, &shop, count), in_shop);
}

#[test]
fn an_image_that_needed_a_login_is_only_for_whoever_had_it() {
    let (mut world, evil, shop) = two();
    let name = "debian:stable-slim";
    inside(&mut world, &shop, |world| {
        pull(world, name, "eyJ1c2VybmFtZSI6ImFkYSJ9");
        assert_eq!(started(world, name).err(), None);
    });
    assert!(inside(&mut world, &evil, |world| started(world, name)).is_err());
    // Without one, it is there for everybody.
    inside(&mut world, &shop, |world| pull(world, name, ""));
    assert!(inside(&mut world, &evil, |world| started(world, name)).is_ok());
}

#[test]
fn a_project_that_is_gone_leaves_no_names() {
    let (mut world, evil, _) = two();
    inside(&mut world, &evil, |world| {
        world.call("POST", "/commit?container=evil-dev&repo=node&tag=24", json!({}));
        world.remove("evil-dev");
    });
    assert_eq!(listed(&world), [IMAGE, OTHER, "node:24"]);
    world.engine.remove_project(&evil.id).unwrap();
    assert_eq!(listed(&world), ["<none>", IMAGE, OTHER]);
    world.call("POST", "/images/prune", Value::Null);
    assert_eq!(listed(&world), [IMAGE, OTHER]);
}
