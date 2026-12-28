//! What all tests of environments use.

pub use crate::common::World;
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_compose::api::Projects;
use wci_core::{Request, RequestBody};
use wci_environments::Environments;

pub const SHOP: &str = "https://git.test/acme/shop";

/// Has a Compose file with `web`, `api` and `db`. `api` needs `.env`.
pub const APP: &str = "https://git.test/acme/app";

pub fn world() -> World {
    with_environments(World::new())
}

pub fn with_environments(world: World) -> World {
    world.engine.extend("projects", Rc::new(Projects::default()));
    world.engine.extend("environments", Rc::new(Environments::default()));
    world
}

/// What happens during an operation.
#[derive(Clone)]
pub struct Story(pub Rc<RefCell<Vec<Value>>>);

impl Story {
    pub fn events(&self) -> Vec<Value> {
        self.0.borrow().clone()
    }

    pub fn id(&self) -> String {
        self.0.borrow()[0]["id"].as_str().unwrap().into()
    }

    pub fn of_type(&self, kind: &str) -> Vec<Value> {
        self.events().into_iter().filter(|event| event["type"] == kind).collect()
    }

    /// The code, and the error if there is one.
    pub fn end(&self) -> (i64, String) {
        let last = self.events().pop().expect("something has happened");
        assert_eq!(last["type"], "end", "{last}");
        let error = last["error"].as_str().unwrap_or_default();
        (last["code"].as_i64().unwrap(), error.into())
    }

    /// For example `files done: Cloned git.test/acme/shop`.
    pub fn steps(&self) -> Vec<String> {
        let text = |step: &Value, key: &str| step[key].as_str().unwrap().to_string();
        let steps = self.of_type("step").into_iter().filter(|step| step["current"].is_null());
        steps
            .map(|step| {
                let [name, status, text] = ["step", "status", "text"].map(|key| text(&step, key));
                format!("{name} {status}: {text}")
            })
            .collect()
    }

    /// The containers as the last event shows them, such as `db running: runs`.
    pub fn rows(&self) -> Vec<String> {
        let last = self.of_type("containers").pop().expect("nobody has said anything about them");
        rows(&last["containers"])
    }

    /// Everything that a container has done, one after the other.
    pub fn texts(&self, name: &str) -> Vec<String> {
        let events = self.of_type("containers");
        let lists = events.iter().filter_map(|event| event["containers"].as_array());
        let rows = lists.flatten().filter(|row| row["name"] == name);
        let mut texts: Vec<String> = rows.map(|row| row["text"].as_str().unwrap().into()).collect();
        texts.dedup();
        texts
    }

    /// The environment that can be opened now.
    pub fn environment(&self) -> Value {
        let mut found = self.of_type("environment");
        assert_eq!(found.len(), 1, "{:#?}", self.events());
        found.remove(0)["environment"].take()
    }
}

pub fn rows(containers: &Value) -> Vec<String> {
    let text = |row: &Value, key: &str| row[key].as_str().unwrap().to_string();
    let rows = containers.as_array().unwrap().iter();
    rows.map(|row| {
        let [name, state, text] = ["name", "state", "text"].map(|key| text(row, key));
        format!("{name} {state}: {text}")
    })
    .collect()
}

/// Starts a command, and reads along.
pub fn begin(world: &World, command: &str, body: Value) -> Story {
    let path = format!("/cauldron/v1/environments/{command}");
    let response = world.send("POST", &path, body, false);
    let (status, mut body) = (response.status, response.body);
    let story = Story(Rc::default());
    let events = story.0.clone();
    let task = Box::pin(async move {
        while let Some(Ok(lines)) = body.next().await {
            let lines = lines.split(|byte| *byte == b'\n').filter(|line| !line.is_empty());
            events.borrow_mut().extend(lines.map(|line| serde_json::from_slice(line).unwrap()));
        }
    });
    if status == 200 {
        wci_core::Host::spawn(&world.simulation.host(), task);
    } else {
        world.simulation.run(task);
        panic!("{command}: {status} {:?}", story.events());
    }
    story
}

/// Runs a command to its end.
pub fn run(world: &World, command: &str, body: Value) -> Story {
    let story = begin(world, command, body);
    world.pass(300.0);
    story.end();
    story
}

pub fn create(world: &World, from: Value) -> Story {
    run(world, "create", json!({ "from": from }))
}

pub fn list(world: &World) -> Vec<Value> {
    let list = world.get("/cauldron/v1/environments");
    list.as_array().unwrap().clone()
}

pub fn only(world: &World) -> Value {
    let mut list = list(world);
    assert_eq!(list.len(), 1, "{list:#?}");
    list.remove(0)
}

/// Without the caches: each container to work in has one, and `cache.rs` is about them.
pub fn volumes(world: &World) -> Vec<String> {
    all_volumes(world).into_iter().filter(|name| !name.ends_with("_dev.cache")).collect()
}

pub fn all_volumes(world: &World) -> Vec<String> {
    let volumes = world.get("/volumes")["Volumes"].take();
    let volumes = volumes.as_array().into_iter().flatten();
    volumes.map(|volume| volume["Name"].as_str().unwrap().into()).collect()
}

pub fn read_file(world: &World, container: &str, path: &str) -> String {
    let path = format!("/cauldron/v1/files/content?container={container}&path={path}");
    let response = world.send("GET", &path, Value::Null, false);
    assert_eq!(response.status, 200, "{path}");
    String::from_utf8(world.read(response.body)).unwrap()
}

pub fn write(world: &World, volume: &str, path: &str, text: &str) {
    let pieces = vec![Ok(text.as_bytes().to_vec())];
    let request = Request {
        method: "POST".into(),
        path: format!("/cauldron/v1/files/content?volume={volume}&path={path}"),
        headers: BTreeMap::new(),
        body: RequestBody::Stream(stream::iter(pieces).boxed_local()),
        upgrade: false,
    };
    let response = world.simulation.run(world.engine.request(request));
    assert!(response.status < 300, "{path}: {}", response.status);
    world.read(response.body);
}
