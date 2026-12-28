//! wci's own files: `-v /root/.aws:/root/.aws`.

mod common;

use common::{IMAGE, World};
use serde_json::{Value, json};
use wci_core::host::Mount;

const FILES: &str = "/cauldron/v1/files";

impl World {
    /// The contents of a file of the host.
    fn on_host(&self, path: &str) -> String {
        let response =
            self.send("GET", &format!("{FILES}/content?host=1&path={path}"), Value::Null, false);
        assert_eq!(response.status, 200, "{path}");
        String::from_utf8(self.read(response.body)).unwrap()
    }

    /// What is in a folder of the host, for example `.aws/ .npmrc`.
    fn list_host(&self, path: &str) -> String {
        let files = self.get(&format!("{FILES}?host=1&path={path}"));
        let names = files.as_array().unwrap().iter().map(|file| {
            let slash = if file["type"] == "directory" { "/" } else { "" };
            format!("{}{slash}", file["name"].as_str().unwrap())
        });
        names.collect::<Vec<_>>().join(" ")
    }

    /// What a container has written.
    fn output(&self, name: &str) -> String {
        self.logs(name, "").replace("out: ", "")
    }

    /// Runs a program in a container, and returns its output.
    fn exec(&self, name: &str, options: Value) -> String {
        let mut body = json!({ "Cmd": ["env"], "AttachStdout": true });
        for (key, value) in options.as_object().unwrap() {
            body[key] = value.clone();
        }
        let (status, answer) = self.call("POST", &format!("/containers/{name}/exec"), body);
        assert_eq!(status, 201, "{answer}");
        let path = format!("/exec/{}/start", answer["Id"].as_str().unwrap());
        let terminal = self.connect(&path, json!({ "Tty": false }));
        self.pass(0.1);
        let output = terminal.output.borrow();
        common::show_streams(&output.bytes).replace("out: ", "")
    }
}

fn binds(binds: &[&str]) -> Value {
    json!({ "HostConfig": { "Binds": binds } })
}

#[test]
fn containers_share_files_of_the_host() {
    let world = World::new();
    let events = world.listen(json!({}));
    let script = "echo secret | tee /root/.aws/credentials; sleep 100";
    let id = world.run("writer", script, binds(&["/root/.aws:/root/.aws"]));
    world.pass(1.0);
    assert_eq!(world.on_host("/root/.aws/credentials"), "secret\n");
    let options = binds(&["/root/.aws/credentials:/c:ro", "/root/.aws/:/aws"]);
    world.run("reader", "cat /c /aws/credentials; sleep 100", options);
    world.pass(1.0);
    assert_eq!(world.output("reader"), "secret\nsecret\n");

    // On the way back: what an editor creates is there in a container that runs.
    world.post(&format!("{FILES}/folder?host=1&path=/root/.aws/more"));
    assert_eq!(world.exec("writer", json!({ "Cmd": ["ls", "/root/.aws"] })), "credentials\nmore\n");

    // For Docker, these are folders of the computer, and no volumes.
    for path in ["/volumes", "/system/df"] {
        let volumes = &world.get(path)["Volumes"];
        assert!(volumes.as_array().is_none_or(Vec::is_empty), "{path}: {volumes}");
    }
    assert_eq!(
        world.inspect("reader")["Mounts"],
        json!([
            { "Type": "bind", "Source": "/root/.aws", "Destination": "/aws", "Mode": "",
              "RW": true, "Propagation": "rprivate" },
            { "Type": "bind", "Source": "/root/.aws/credentials", "Destination": "/c",
              "Mode": "ro", "RW": false, "Propagation": "rprivate" },
        ])
    );
    let filters = "%7B%22volume%22%3A%5B%22%2Froot%2F.aws%2Fcredentials%22%5D%7D";
    let found = world.get(&format!("/containers/json?filters={filters}"));
    assert_eq!((found.as_array().unwrap().len(), &found[0]["Names"][0]), (1, &json!("/reader")));
    let spec = world.simulation.runtime().spec(&id).unwrap();
    let Mount::Volume { fake_owner, file, copy, .. } = &spec.mounts[0] else { panic!() };
    assert_eq!((*fake_owner, *file, *copy), (true, false, false));

    // Nobody can get them as a volume, or remove them.
    let body = json!({ "Image": IMAGE, "HostConfig": { "Binds": [".host:/x"] } });
    let message = world.fails(400, "POST", "/containers/create", body);
    assert!(message.contains("invalid characters for a local volume name"), "{message}");
    world.fails(404, "DELETE", "/volumes/.host", Value::Null);
    world.fails(404, "GET", &format!("{FILES}?volume=.host&path=/"), Value::Null);
    for name in ["reader", "writer"] {
        world.remove(name);
    }
    assert_eq!(world.on_host("/root/.aws/credentials"), "secret\n");
    assert!(events.take().iter().all(|event| !event.starts_with("volume")));
}

#[test]
fn missing_files_of_the_host_are_as_in_docker() {
    let world = World::new();
    world.create("folders", "true", binds(&["/srv/new/folder:/x", "/srv/new:/y:ro"]));
    assert_eq!(world.list_host("/srv/new"), "folder/");

    let mount = |options: Value| {
        let mount = json!({
            "Type": "bind", "Source": "/srv/gone", "Target": "/x", "BindOptions": options
        });
        json!({ "Image": IMAGE, "HostConfig": { "Mounts": [mount] } })
    };
    let message = world.fails(400, "POST", "/containers/create", mount(Value::Null));
    assert_eq!(
        message,
        "invalid mount config for type \"bind\": bind source path does not exist: /srv/gone"
    );
    let body = mount(json!({ "CreateMountpoint": true }));
    assert_eq!(world.call("POST", "/containers/create", body).0, 201);
    assert_eq!(world.list_host("/srv"), "gone/ new/");

    // Docker looks again at each start.
    let path = format!("{FILES}?host=1&path=/srv/new");
    assert_eq!(world.call("DELETE", &path, Value::Null).0, 204);
    world.post("/containers/folders/start");
    assert_eq!(world.list_host("/srv/new"), "folder/");

    for source in ["/proc/1", "/dev/null", "/sys"] {
        let options = binds(&[&format!("{source}:/x")]);
        let body = json!({ "Image": IMAGE, "HostConfig": options["HostConfig"] });
        let message = world.fails(400, "POST", "/containers/create", body);
        assert!(message.contains("containers cannot have"), "{message}");
    }
}

#[test]
fn there_is_no_time_zone_to_share() {
    let world = World::new();
    let options = binds(&["/etc/localtime:/etc/localtime:ro", "/etc/timezone:/etc/timezone:ro"]);
    let body = json!({ "Image": IMAGE, "HostConfig": options["HostConfig"] });
    let (status, answer) = world.call("POST", "/containers/create?name=web", body.clone());
    assert_eq!((status, answer["Warnings"].as_array().unwrap().len()), (201, 2), "{answer}");
    assert_eq!(world.inspect("web")["Mounts"], json!([]));
    assert_eq!(world.list_host("/"), "root/");

    // Unless somebody has set one.
    world.post(&format!("{FILES}/folder?host=1&path=/etc"));
    let path = format!("{FILES}/content?host=1&path=/etc/timezone");
    assert_eq!(world.call("POST", &path, json!("Asia/Tokyo")).0, 204);
    let (_, answer) = world.call("POST", "/containers/create?name=tokyo", body);
    assert_eq!(answer["Warnings"].as_array().unwrap().len(), 1, "{answer}");
    assert_eq!(world.inspect("tokyo")["Mounts"][0]["Source"], "/etc/timezone");
}

/// Somebody's first `npm login` happens in a container, and the file is not there before that.
#[test]
fn a_file_can_be_mounted_before_it_exists() {
    let world = World::new();
    let options = binds(&["/root/.config/npm/npmrc:/home/node/.npmrc:file"]);
    let id = world.run("first", "echo token | tee /home/node/.npmrc", options);
    world.pass(1.0);
    assert_eq!(world.on_host("/root/.config/npm/npmrc"), "token\n");
    let spec = world.simulation.runtime().spec(&id).unwrap();
    let Mount::Volume { file, subpath, .. } = &spec.mounts[0] else { panic!() };
    assert_eq!((*file, subpath.as_deref()), (true, Some("root/.config/npm/npmrc")));
    assert_eq!(world.inspect("first")["Mounts"][0]["Mode"], "file");

    let body = json!({ "Image": IMAGE, "HostConfig": { "Binds": ["/root/.config:/x:file"] } });
    let message = world.fails(400, "POST", "/containers/create", body);
    assert_eq!(message, "/root/.config is a folder, not a file");
}

#[test]
fn the_host_has_a_home_folder_with_settings_for_git() {
    let world = World::new();
    let modes = |path: &str| {
        let files = world.get(&format!("{FILES}?host=1&path={path}"));
        let files = files.as_array().unwrap().iter();
        let shown = files.map(|file| {
            let mode = file["mode"].as_u64().unwrap();
            format!("{mode:o} {}", file["name"].as_str().unwrap())
        });
        shown.collect::<Vec<_>>().join(", ")
    };
    assert_eq!(modes("/"), "700 root");
    assert_eq!(modes("/root"), "700 .config");
    assert_eq!(modes("/root/.config/git"), "644 config");
    assert_eq!(world.on_host("/root/.config/git/config"), "[init]\n\tdefaultBranch = main\n");

    // What somebody removes does not come back.
    let path = format!("{FILES}?host=1&path=/root/.config");
    assert_eq!(world.call("DELETE", &path, Value::Null).0, 204);
    world.create("web", "true", binds(&["/root:/root"]));
    assert_eq!(modes("/root"), "");
}

#[test]
fn project_files_and_caches_belong_to_whoever_looks() {
    let world = World::new();
    let volume = |name: &str, labels: Value| {
        let (status, answer) =
            world.call("POST", "/volumes/create", json!({ "Name": name, "Labels": labels }));
        assert_eq!(status, 201, "{answer}");
    };
    volume("shop", json!({ "cauldron.environment": "shop" }));
    volume("shop_dev.cache", json!({ "cauldron.cache": "shop" }));
    volume("cauldron-agent-downloads", json!({ "cauldron.cache": "1" }));
    volume(
        "shop_pgdata",
        json!({ "com.docker.compose.project": "shop", "cauldron.project": "shop" }),
    );
    volume("plain", json!({}));

    let id = world.create(
        "dev",
        "true",
        binds(&[
            "shop:/workspaces/shop",
            "shop_dev.cache:/home/node/.cache",
            "cauldron-agent-downloads:/opt/downloads:ro",
            "shop_pgdata:/var/lib/postgresql/data",
            "plain:/data",
        ]),
    );
    let spec = world.simulation.runtime().spec(&id).unwrap();
    let flags: Vec<(&str, bool)> = spec
        .mounts
        .iter()
        .filter_map(|mount| match mount {
            Mount::Volume { name, fake_owner, .. } => Some((name.as_str(), *fake_owner)),
            _ => None,
        })
        .collect();
    assert_eq!(
        flags,
        vec![
            ("plain", false),
            ("shop_dev.cache", true),
            ("cauldron-agent-downloads", true),
            ("shop_pgdata", false),
            ("shop", true),
        ]
    );
}
