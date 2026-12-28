//! What takes room, who needs it, and what is lost without it.

mod common;

use common::{IMAGE, World};
use serde_json::{Value, json};
use wci_api::kept::{Kept, KeptKind, KeptThing, Returns};
use wci_core::host::{Stored, StoredKind};

fn kept(world: &World) -> Kept {
    serde_json::from_value(world.get("/cauldron/v1/kept")).unwrap()
}

fn find<'a>(kept: &'a Kept, kind: KeptKind, name: &str) -> &'a KeptThing {
    let is_it = |it: &&KeptThing| {
        it.kind == kind && (name.is_empty() || it.names.iter().any(|other| other == name))
    };
    kept.things.iter().find(is_it).unwrap_or_else(|| panic!("no {kind:?} {name} in {kept:#?}"))
}

fn with_volume(name: &str) -> Value {
    json!({ "HostConfig": { "Binds": [format!("{name}:/data")] } })
}

#[test]
fn everything_on_the_disk_is_in_the_list_once() {
    let world = World::new();
    let id = world.create("web", "true", with_volume("Data"));
    let image = world.get(&format!("/images/{IMAGE}/json"));
    let layer = image["RootFS"]["Layers"][0].as_str().unwrap().to_owned();
    let stored = |kind, id: &str, size| Stored { kind, id: id.into(), size };
    world.simulation.runtime().set_stored(vec![
        stored(StoredKind::Container, &id, 1),
        stored(StoredKind::Volume, "Data", 20),
        stored(StoredKind::Volume, ".host", 300),
        stored(StoredKind::Image, image["Id"].as_str().unwrap(), 4_000),
        stored(StoredKind::Layer, &layer, 50_000),
        stored(StoredKind::Programs, "", 600_000),
        // Nobody knows these. One is of a volume that is not in the engine's list.
        stored(StoredKind::Other, "x.tmp", 7_000_000),
        stored(StoredKind::Volume, "lost", 80_000_000),
        stored(StoredKind::All, "", 100_000_000),
        stored(StoredKind::Used, "", 90_000_000),
    ]);
    let kept = kept(&world);
    let size = |kind, name| find(&kept, kind, name).size;
    assert_eq!(size(KeptKind::Container, "web"), Some(1));
    assert_eq!(size(KeptKind::Volume, "Data"), Some(20));
    assert_eq!(size(KeptKind::Home, ""), Some(300));
    assert_eq!(size(KeptKind::Image, IMAGE), Some(4_000));
    assert_eq!(size(KeptKind::Programs, ""), Some(600_000));
    assert_eq!(size(KeptKind::Other, ""), Some(87_000_000));
    let engine = size(KeptKind::Engine, "").unwrap();
    assert!(engine > 0);
    assert_eq!((kept.total, kept.used), (Some(100_000_000), Some(90_000_000)));
    assert_eq!(kept.freed_without(|_| true), 87_654_321 + engine);

    let volume = find(&kept, KeptKind::Volume, "Data");
    assert_eq!((&volume.needed_by[..], volume.returns), (&[id.clone()][..], Returns::Never));
    let image = find(&kept, KeptKind::Image, IMAGE);
    assert_eq!((&image.needed_by[..], image.returns), (&[id][..], Returns::Pull));
    assert_eq!(kept.freed_without(|it| it.kind == KeptKind::Image), 54_000);
}

#[test]
fn docker_says_the_same_numbers() {
    let world = World::new();
    let id = world.create("web", "true", with_volume("data"));
    world.call("POST", "/volumes/create", json!({ "Name": "spare" }));
    let image = world.get(&format!("/images/{IMAGE}/json"));
    let image_id = image["Id"].as_str().unwrap().to_owned();
    let layer = image["RootFS"]["Layers"][0].as_str().unwrap().to_owned();
    let stored = |kind, id: &str, size| Stored { kind, id: id.into(), size };
    world.simulation.runtime().set_stored(vec![
        stored(StoredKind::Container, &id, 1),
        stored(StoredKind::Volume, "data", 20),
        stored(StoredKind::Volume, "spare", 300),
        stored(StoredKind::Image, &image_id, 4_000),
        stored(StoredKind::Layer, &layer, 50_000),
    ]);
    let usage = world.get("/system/df");
    let sizes = |kind: &str| (usage[kind]["TotalSize"].clone(), usage[kind]["Reclaimable"].clone());
    assert_eq!(sizes("ContainerUsage"), (json!(1), json!(1)));
    assert_eq!(sizes("VolumeUsage"), (json!(320), json!(300)));
    assert_eq!(sizes("ImageUsage"), (json!(54_000), json!(0)));
    let prune = |path: &str| world.call("POST", path, Value::Null).1["SpaceReclaimed"].clone();
    assert_eq!(prune("/volumes/prune?filters={\"all\":[\"true\"]}"), json!(300));
    assert_eq!(prune("/containers/prune"), json!(1));
    assert_eq!(prune("/images/prune?filters={\"dangling\":[\"false\"]}"), json!(54_000));
}

#[test]
fn translated_programs_go_alone() {
    let world = World::new();
    let stored = |kind, size| Stored { kind, id: String::new(), size };
    let all = vec![stored(StoredKind::Programs, 600), stored(StoredKind::Other, 7)];
    world.simulation.runtime().set_stored(all);
    assert_eq!(find(&kept(&world), KeptKind::Programs, "").size, Some(600));
    assert_eq!(world.call("DELETE", "/cauldron/v1/kept/programs", Value::Null).0, 204);
    let kept = kept(&world);
    assert!(kept.things.iter().all(|it| it.kind != KeptKind::Programs));
    assert_eq!(find(&kept, KeptKind::Other, "").size, Some(7));
}

#[test]
fn a_layer_goes_with_the_last_thing_that_has_it() {
    let world = World::new();
    let id = world.create("web", "echo hi | tee /new", json!({}));
    world.post("/containers/web/start");
    world.pass(1.0);
    world.call("POST", &format!("/commit?container={id}&repo=mine"), json!({}));
    world.remove("web");
    let kept = kept(&world);
    // The machine cannot tell its sizes, so these are the ones of the archives.
    let size_of = |digest: &str| kept.layers.iter().find(|it| it.digest == digest).unwrap().size;
    let mine = find(&kept, KeptKind::Image, "mine:latest");
    assert_eq!((mine.size, mine.returns, mine.layers.len()), (None, Returns::Never, 2));
    let base = find(&kept, KeptKind::Image, IMAGE);
    assert_eq!(base.layers[..], mine.layers[..1]);
    assert_eq!(kept.freed_without(|it| it.id == base.id), 0);
    assert_eq!(kept.freed_without(|it| it.id == mine.id), size_of(&mine.layers[1]));
    let both = size_of(&mine.layers[0]) + size_of(&mine.layers[1]);
    assert_eq!(kept.freed_without(|it| it.id == base.id || it.id == mine.id), both);
}

#[test]
fn says_when_something_was_used() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "spare" }));
    world.run("web", "sleep 1000", with_volume("data"));
    let used = |world: &World, kind, name| find(&kept(world), kind, name).last_used;
    let started = used(&world, KeptKind::Volume, "data").unwrap();
    assert_eq!(used(&world, KeptKind::Volume, "spare"), None, "nobody has used it");
    let web = find(&kept(&world), KeptKind::Container, "web").clone();
    assert!(web.is_busy);

    // It was used until the container has stopped.
    world.pass(100.0);
    world.post("/containers/web/kill");
    world.pass(100.0);
    let stopped = used(&world, KeptKind::Volume, "data").unwrap();
    assert!((100_000.0..150_000.0).contains(&(stopped - started)), "{started} to {stopped}");
    assert_eq!(used(&world, KeptKind::Image, IMAGE), Some(stopped));
    let web = find(&kept(&world), KeptKind::Container, "web").clone();
    assert!(!web.is_busy && (web.last_used.unwrap() - stopped).abs() < 1000.0, "{web:?}");

    // That is still known after a restart, and forgotten with the volume.
    let world = world.restart();
    assert_eq!(used(&world, KeptKind::Volume, "data"), Some(stopped));
    // Who it was is known also when the container is gone.
    world.remove("web");
    let list = kept(&world);
    let user = find(&list, KeptKind::Volume, "data").last_user.as_ref().unwrap();
    assert_eq!((user.container.as_str(), user.image.as_str()), ("web", IMAGE));
    assert_eq!(user.project, None);
    world.call("DELETE", "/volumes/data", Value::Null);
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    assert_eq!(used(&world, KeptKind::Volume, "data"), None, "it is another one");
}

#[test]
fn an_image_in_a_registry_on_this_pc_does_not_come_back_by_itself() {
    let world = World::new();
    world.call("POST", &format!("/images/{IMAGE}/tag?repo=localhost:5000/mine"), Value::Null);
    let kept = kept(&world);
    assert_eq!(find(&kept, KeptKind::Image, IMAGE).returns, Returns::Pull);
    let names = &find(&kept, KeptKind::Image, "localhost:5000/mine:latest").names;
    assert_eq!(names.len(), 2, "both are names of one image");
}
