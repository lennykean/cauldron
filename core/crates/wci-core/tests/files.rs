//! The files of containers and images: `docker cp`, `diff`, `export`, `commit`, `save`, `load` and
//! `import`.

mod common;

use common::{IMAGE, World};
use futures::SinkExt;
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use wci_core::tar::{self, Entry, Kind, Reader};
use wci_core::{Request, RequestBody};

/// A file in an archive: its path, and its text or where a link leads.
type Files = BTreeMap<String, String>;

fn show(entry: &Entry, data: Vec<u8>) -> String {
    match entry.kind {
        Kind::Link => format!("-> {}", entry.target),
        _ => String::from_utf8_lossy(&data).into_owned(),
    }
}

impl World {
    fn archive(&self, path: &str) -> Vec<u8> {
        let response = self.send("GET", path, Value::Null, false);
        let status = response.status;
        let bytes = self.read(response.body);
        assert_eq!(status, 200, "{path}: {}", String::from_utf8_lossy(&bytes));
        bytes
    }

    fn files(&self, path: &str) -> Files {
        self.unpack(self.archive(path))
    }

    fn unpack(&self, archive: Vec<u8>) -> Files {
        let mut reader = Reader::new(in_pieces(archive));
        self.simulation.run(async move {
            let mut files = Files::new();
            while let Some(entry) = reader.next().await.unwrap() {
                let data = reader.all(1 << 20).await.unwrap();
                files.insert(entry.path.clone(), show(&entry, data));
            }
            files
        })
    }

    /// Sends bytes, and returns the status and the text of the answer.
    fn upload(&self, method: &str, path: &str, body: Vec<u8>) -> (u16, String) {
        let request = Request {
            method: method.into(),
            path: path.into(),
            headers: BTreeMap::new(),
            body: RequestBody::Stream(in_pieces(body)),
            upgrade: false,
        };
        let response = self.simulation.run(self.engine.request(request));
        (response.status, String::from_utf8(self.read(response.body)).unwrap())
    }

    fn output(&self, name: &str) -> String {
        self.logs(name, "")
    }
}

fn in_pieces(bytes: Vec<u8>) -> wci_core::Body {
    let pieces: Vec<_> = bytes.chunks(700).map(|piece| Ok(piece.to_vec())).collect();
    stream::iter(pieces).boxed_local()
}

fn pack(files: &[(&str, &str)]) -> Vec<u8> {
    let mut archive = Vec::new();
    for (path, text) in files {
        let kind = if path.ends_with('/') { Kind::Folder } else { Kind::File };
        let (path, size) = (path.to_string(), text.len() as u64);
        let entry = Entry { path, kind, size, mode: 0o644, uid: 500, ..Entry::default() };
        archive.extend(tar::header(&entry));
        archive.extend(text.as_bytes());
        archive.extend(tar::fill_up(size));
    }
    archive.extend(tar::END);
    archive
}

#[test]
fn copies_files_out_of_a_container() {
    let world = World::new();
    world.create("web", "true", json!({}));
    // Even before it has ever run.
    let files = world.files("/containers/web/archive?path=/etc/motd");
    assert_eq!(files, Files::from([("motd".into(), "Welcome!\n".into())]));
    let names = |path| {
        let files = world.files(&format!("/containers/web/archive?path={path}"));
        files.into_keys().collect::<Vec<_>>().join(" ")
    };
    assert_eq!(names("/etc"), "etc/ etc/group etc/motd etc/passwd");
    assert_eq!(names("/etc/"), "etc/ etc/group etc/motd etc/passwd");
    assert_eq!(names("/etc/."), "./ ./group ./motd ./passwd");
    // A link is copied as a link, unless there is a slash after it.
    let files = world.files("/containers/web/archive?path=/bin/sh");
    assert_eq!(files, Files::from([("sh".into(), "-> /bin/busybox".into())]));

    let stat = |path| {
        let path = format!("/containers/web/archive?path={path}");
        let response = world.send("HEAD", &path, Value::Null, false);
        assert_eq!(response.status, 200, "{path}");
        let text = &response.headers["x-docker-container-path-stat"];
        serde_json::from_slice::<Value>(&wci_api::base64::decode(text).unwrap()).unwrap()
    };
    let link = stat("/bin/sh");
    assert_eq!((&link["name"], &link["linkTarget"]), (&json!("sh"), &json!("/bin/busybox")));
    assert_eq!(link["mode"], 0o777 | 1 << 27);
    assert_eq!(stat("/etc")["mode"], 0o755 | 1u32 << 31);

    for (path, expected) in [
        ("web/archive?path=/nothing", "Could not find the file /nothing in container web"),
        ("web/archive", "bad parameter: path cannot be empty"),
        ("other/archive?path=/etc", "No such container: other"),
    ] {
        let (_, answer) = world.call("GET", &format!("/containers/{path}"), Value::Null);
        assert_eq!(answer["message"], expected);
    }
}

#[test]
fn copies_files_into_a_container() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({ "User": "app" }));
    let archive = pack(&[("new/", ""), ("new/file", "hello")]);
    let put = |path: &str, archive: &[u8]| {
        world.upload("PUT", &format!("/containers/web/archive?path={path}"), archive.to_vec())
    };
    assert_eq!(put("/work", &archive), (200, String::new()));
    assert_eq!(world.files("/containers/web/archive?path=/work/new/file")["file"], "hello");
    let changes = world.get("/containers/web/changes");
    assert_eq!(
        changes,
        json!([
            { "Path": "/work", "Kind": 0 },
            { "Path": "/work/new", "Kind": 1 },
            { "Path": "/work/new/file", "Kind": 1 },
        ])
    );

    // The owner comes from the archive, or is the user of the container.
    let owner = |path: &str| {
        let bytes = world.archive(&format!("/containers/web/archive?path={path}"));
        let mut reader = Reader::new(in_pieces(bytes));
        let entry = world.simulation.run(async move { reader.next().await.unwrap().unwrap() });
        (entry.uid, entry.gid)
    };
    assert_eq!(owner("/work/new/file"), (500, 0));
    assert_eq!(put("/tmp&copyUIDGID=1", &archive), (200, String::new()));
    assert_eq!(owner("/tmp/new/file"), (1000, 1001));

    let message = |text: &str| json!({ "message": text }).to_string() + "\n";
    let expected = (400, message("extraction point is not a directory"));
    assert_eq!(put("/etc/motd", &archive), expected);
    let expected = (500, message("lstat /etc/motd/: not a directory"));
    assert_eq!(put("/etc/motd/", &archive), expected);
    let expected = (404, message("Could not find the file /nothing in container web"));
    assert_eq!(put("/nothing", &archive), expected);
    assert_eq!(put("/tmp", &[1; 2000]).0, 500);
    let folder = pack(&[("file", "now a file")]);
    put("/work", &pack(&[("file/", "")]));
    assert_eq!(put("/work&noOverwriteDirNonDir=true", &folder).0, 400);
    assert_eq!(put("/work", &folder).0, 200);
}

#[test]
fn files_only_go_where_programs_can_write() {
    let world = World::new();
    let volume = |target: &str, read_only: bool| {
        let options = json!({ "Type": "volume", "Source": "data" });
        let mut mount = options.as_object().unwrap().clone();
        mount.insert("Target".into(), target.into());
        mount.insert("ReadOnly".into(), read_only.into());
        Value::Object(mount)
    };
    let mounts = json!([volume("/work", true), volume("/work/new", false), volume("/tmp", false)]);
    let archive = pack(&[("file", "hello")]);
    let put = |container: &str, path: &str| {
        let path = format!("/containers/{container}/archive?path={path}");
        let (status, text) = world.upload("PUT", &path, archive.clone());
        let message = serde_json::from_str::<Value>(&text).unwrap_or_default()["message"].take();
        (status, message.as_str().unwrap_or_default().to_owned())
    };
    let fine = (200, String::new());
    let volume_is = (400, "mounted volume is marked read-only".to_owned());
    let container_is = (400, "container rootfs is marked read-only".to_owned());
    for (name, read_only) in [("open", false), ("closed", true)] {
        let host = json!({ "Mounts": mounts, "ReadonlyRootfs": read_only });
        world.create(name, "sleep 1000", json!({ "HostConfig": host }));
        assert_eq!(put(name, "/work"), volume_is);
        assert_eq!(put(name, "/tmp"), fine);
        assert_eq!(put(name, "/etc"), if read_only { container_is.clone() } else { fine.clone() });
    }
}

#[test]
fn a_container_becomes_an_image() {
    let world = World::new();
    let config = json!({ "Env": ["A=1"], "Labels": { "a": "1" }, "WorkingDir": "/work" });
    world.run("web", "echo hello | tee /work/file; rm /etc/motd", config);
    world.pass(1.0);
    let body = json!({ "Cmd": ["cat", "/work/file"], "Env": ["B=2"] });
    let path = "/commit?container=web&repo=mine&tag=1&author=Me&comment=First";
    let (status, answer) = world.call("POST", path, body);
    assert_eq!(status, 201, "{answer}");
    let details = world.get("/images/mine:1/json");
    assert_eq!(details["Id"], answer["Id"]);
    assert_eq!(details["Config"]["Cmd"], json!(["cat", "/work/file"]));
    let env = details["Config"]["Env"].as_array().unwrap();
    assert_eq!((&env[0], &env[1]), (&json!("B=2"), &json!("A=1")));
    assert_eq!(details["Config"]["WorkingDir"], "/work");
    assert_eq!((&details["Author"], &details["Comment"]), (&json!("Me"), &json!("First")));
    assert_eq!(details["RootFS"]["Layers"].as_array().unwrap().len(), 2);

    // A container from this image has the files.
    let (_, answer) =
        world.call("POST", "/containers/create?name=copy", json!({ "Image": "mine:1" }));
    let id = answer["Id"].as_str().unwrap();
    world.post(&format!("/containers/{id}/start"));
    world.pass(1.0);
    assert_eq!(world.output("copy"), "out: hello\n");
    assert_eq!(world.get("/containers/copy/changes"), Value::Null);
    world.fails(404, "GET", "/containers/copy/archive?path=/etc/motd", Value::Null);

    let history = world.get("/images/mine:1/history");
    assert_eq!(history[0]["Tags"], json!(["mine:1"]));
    assert_eq!(history[0]["Comment"], "First");
    assert_eq!(history[0]["CreatedBy"], "sh -c echo hello | tee /work/file; rm /etc/motd");
    assert_eq!(history[1]["Id"], "<missing>");
    let message = world.fails(400, "POST", "/commit?container=web&repo=library/UPPER", json!({}));
    assert!(message.contains("must be lowercase"), "{message}");

    // Instructions see the settings of the container.
    let changes = "changes=ENV%20B%3D$A-2&changes=CMD%20echo%20$B&changes=EXPOSE%2080";
    let path = format!("/commit?container=web&repo=changed&{changes}");
    assert_eq!(world.call("POST", &path, Value::Null).0, 201);
    let config = world.get("/images/changed/json")["Config"].clone();
    assert_eq!((&config["Env"][0], &config["Env"][2]), (&json!("A=1"), &json!("B=1-2")));
    assert_eq!(config["Cmd"], json!(["/bin/sh", "-c", "echo $B"]));
    assert_eq!(config["ExposedPorts"], json!({ "80/tcp": {} }));
    assert_eq!(config["WorkingDir"], "/work");
    let message = world.fails(400, "POST", "/commit?container=web&changes=RUN%20x", Value::Null);
    assert_eq!(message, "RUN is not a valid change command");
}

#[test]
fn images_go_into_an_archive_and_come_back() {
    let world = World::new();
    let archive = pack(&[("work/", ""), ("work/file", "from an archive")]);
    let (status, text) =
        world.upload("POST", "/images/create?fromSrc=-&repo=mine&changes=USER%20me", archive);
    assert_eq!(status, 200, "{text}");
    let id = world.get("/images/mine/json")["Id"].clone();
    assert_eq!(world.get("/images/mine/json")["Config"]["User"], "me");
    assert!(text.contains(id.as_str().unwrap()), "{text}");
    let (status, _) = world.call("POST", "/images/mine/tag?repo=other&tag=2", Value::Null);
    assert_eq!(status, 201);

    let archive = world.archive("/images/get?names=mine&names=other:2");
    let files = world.unpack(archive.clone());
    let manifest: Value = serde_json::from_str(&files["manifest.json"]).unwrap();
    assert_eq!(manifest[0]["RepoTags"], json!(["mine:latest", "other:2"]));
    assert!(files.contains_key(manifest[0]["Layers"][0].as_str().unwrap()));
    let index: Value = serde_json::from_str(&files["index.json"]).unwrap();
    let name = &index["manifests"][1]["annotations"]["io.containerd.image.name"];
    assert_eq!(name, "docker.io/library/other:2");

    // Both descriptions in the archive lead to the same image.
    let without_manifest: Vec<_> = (files.iter())
        .filter(|(path, _)| *path != "manifest.json" && !path.ends_with('/'))
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect();
    for archive in [archive, pack(&without_manifest)] {
        let (status, answer) = world.call("DELETE", "/images/mine?force=1", Value::Null);
        assert_eq!(status, 200, "{answer}");
        assert_eq!(world.call("DELETE", "/images/other:2", Value::Null).0, 200);
        world.fails(404, "GET", "/images/mine/json", Value::Null);
        let (status, text) = world.upload("POST", "/images/load?quiet=1", archive);
        assert_eq!(status, 200, "{text}");
        assert!(text.contains("Loaded image: mine:latest"), "{text}");
        assert!(text.contains("Loaded image: other:2"), "{text}");
        assert_eq!(world.get("/images/mine/json")["Id"], id);
    }
    let body = json!({ "Image": "other:2", "Cmd": ["cat", "/work/file"] });
    world.call("POST", "/containers/create?name=web", body);
    world.post("/containers/web/start");
    world.pass(1.0);
    assert_eq!(world.output("web"), "out: from an archive");

    let (status, text) = world.upload("POST", "/images/load", pack(&[("a", "b")]));
    assert_eq!(status, 400);
    assert!(text.contains("no manifest.json"), "{text}");
    let message = world.fails(404, "GET", "/images/get?names=nothing", Value::Null);
    assert_eq!(message, "No such image: nothing:latest");
}

/// An archive as BuildKit writes it: one image for two platforms, with notes about how it was built.
/// `missing` is the platform whose layer is not there.
fn for_two_platforms(missing: &str) -> Vec<u8> {
    let mut files: Vec<(String, String)> = Vec::new();
    let mut add = |text: String| {
        let digits: String =
            Sha256::digest(&text).iter().map(|byte| format!("{byte:02x}")).collect();
        let description = json!({ "digest": format!("sha256:{digits}"), "size": text.len() });
        files.push((format!("blobs/sha256/{digits}"), text));
        description
    };
    let mut entries = Vec::new();
    for architecture in ["arm64", "amd64"] {
        let platform = json!({ "architecture": architecture, "os": "linux" });
        let mut layer = add(String::from_utf8(pack(&[("file", architecture)])).unwrap());
        let mut config = platform.clone();
        config["rootfs"] = json!({ "type": "layers", "diff_ids": [layer["digest"]] });
        if architecture == missing {
            layer["digest"] = json!(format!("sha256:{}", "0".repeat(64)));
        }
        let config = add(config.to_string());
        let mut image = add(json!({ "config": config, "layers": [layer] }).to_string());
        image["platform"] = platform;

        let (note, config) = (add(json!({ "about": image }).to_string()), add("{}".into()));
        let mut notes = add(json!({ "config": config, "layers": [note] }).to_string());
        notes["platform"] = json!({ "architecture": "unknown", "os": "unknown" });
        entries.extend([image, notes]);
    }
    let mut all = add(json!({ "manifests": entries }).to_string());
    all["annotations"] = json!({ "io.containerd.image.name": "docker.io/library/both:1" });
    files.push(("index.json".into(), json!({ "manifests": [all] }).to_string()));
    let files: Vec<_> = files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
    pack(&files)
}

#[test]
fn an_archive_can_have_an_image_for_several_platforms() {
    for (missing, expected) in [("", "amd64"), ("amd64", "arm64")] {
        let world = World::new();
        let before = world.get("/images/json").as_array().unwrap().len();
        let (status, text) = world.upload("POST", "/images/load", for_two_platforms(missing));
        assert_eq!((status, text.contains("Loaded image: both:1")), (200, true), "{text}");
        assert_eq!(world.get("/images/both:1/json")["Architecture"], expected);
        assert_eq!(world.get("/images/json").as_array().unwrap().len(), before + 1);
    }
    for (architecture, status) in [("amd64", 200), ("arm64", 200), ("s390x", 404)] {
        let world = World::new();
        let path = format!(
            "/images/load?platform={{\"os\":\"linux\",\"architecture\":\"{architecture}\"}}"
        );
        let (answer, text) = world.upload("POST", &path, for_two_platforms(""));
        assert_eq!(answer, status, "{text}");
        if status == 200 {
            assert_eq!(world.get("/images/both:1/json")["Architecture"], architecture);
        } else {
            assert!(text.contains("no image for linux/s390x"), "{text}");
        }
    }
}

/// These are small files, but they would keep the engine busy for years, or fill its memory.
#[test]
fn an_archive_cannot_take_all_time_and_memory() {
    let world = World::new();
    let load = |files: &[(&str, &str)]| world.upload("POST", "/images/load", pack(files));
    // A list with itself in it, and more than once.
    let itself = json!({ "manifests": vec![json!({ "digest": "a" }); 1000] });
    let itself = format!("{itself}{}", " ".repeat(1 << 20));
    let (status, text) = load(&[("blobs/a", &itself), ("index.json", &itself)]);
    assert_eq!(status, 400, "{text}");

    let (long, manifest) = (format!("{{}}{}", " ".repeat(15 << 20)), ("manifest.json", "[]"));
    let files = ["a", "b", "c", "d", "e"].map(|path| (path, long.as_str()));
    assert_eq!(load(&[&files[..1], &[manifest]].concat()).0, 200);
    let (status, text) = load(&[&files[..], &[manifest]].concat());
    assert_eq!(status, 400, "{text}");
    assert!(text.contains("too much text"), "{text}");
}

#[test]
fn prune_removes_only_what_nobody_uses() {
    let world = World::new();
    let labels = |value: &str| json!({ "Labels": { "keep": value } });
    world.run("busy", "sleep 1000", json!({ "HostConfig": { "Binds": ["used:/data"] } }));
    world.create("old", "true", labels("no"));
    world.create("wanted", "true", labels("yes"));
    world.pass(5.0);
    world.create("new", "true", json!({}));
    let prune = |kind: &str, filters: Value| {
        let filters: String = filters.to_string().bytes().map(|b| format!("%{b:02x}")).collect();
        let (status, answer) =
            world.call("POST", &format!("/{kind}/prune?filters={filters}"), Value::Null);
        assert_eq!(status, 200, "{answer}");
        answer
    };
    let answer = prune("containers", json!({ "until": ["3s"], "label!": ["keep=yes"] }));
    assert_eq!(answer["ContainersDeleted"].as_array().unwrap().len(), 1);
    assert_eq!(world.names(), ["busy", "new", "wanted"]);
    prune("containers", json!({}));
    assert_eq!(world.names(), ["busy"]);

    for name in ["used", "spare", ""] {
        world.call("POST", "/volumes/create", json!({ "Name": name }));
    }
    let answer = prune("volumes", json!({}));
    assert_eq!(answer["VolumesDeleted"].as_array().unwrap().len(), 1, "only the anonymous one");
    let answer = prune("volumes", json!({ "all": ["true"] }));
    assert_eq!(answer["VolumesDeleted"], json!(["spare"]));

    world.call("POST", "/networks/create", json!({ "Name": "net" }));
    assert_eq!(prune("networks", json!({}))["NetworksDeleted"], json!(["net"]));
    assert_eq!(prune("networks", json!({}))["NetworksDeleted"], Value::Null);

    world.upload("POST", "/images/create?fromSrc=-", pack(&[("a", "b")]));
    let answer = prune("images", json!({}));
    assert_eq!(answer["ImagesDeleted"].as_array().unwrap().len(), 2);
    assert_eq!(answer["SpaceReclaimed"], 2048);
    prune("images", json!({ "dangling": ["false"] }));
    let images = world.get("/images/json");
    assert_eq!(images.as_array().unwrap().len(), 2, "one is in use, and one is Cauldron's own");

    // One that is only mounted is in use as well.
    for name in ["tools", "spare"] {
        world.upload(
            "POST",
            &format!("/images/create?fromSrc=-&repo={name}"),
            pack(&[(name, "b")]),
        );
    }
    let mounts = json!([{ "Type": "image", "Source": "tools", "Target": "/opt/tools" }]);
    world.create("mounts", "true", json!({ "HostConfig": { "Mounts": mounts } }));
    let counts = |name: &str| {
        let usage = world.get("/system/df?type=image&verbose=1");
        let images = usage["ImageUsage"]["Items"].as_array().unwrap().clone();
        let image = images.into_iter().find(|image| image["RepoTags"][0] == name);
        image.map(|image| image["Containers"].clone())
    };
    assert_eq!(counts("tools:latest"), Some(json!(1)));
    prune("images", json!({ "dangling": ["false"] }));
    assert_eq!(counts("tools:latest"), Some(json!(1)));
    assert_eq!(counts("cauldron/everything:1"), Some(json!(0)));
    assert_eq!(counts("spare:latest"), None);
    world.call("DELETE", "/containers/mounts?force=true", Value::Null);
    world.call("DELETE", "/images/tools", Value::Null);

    let usage = world.get("/system/df");
    assert_eq!(usage["ContainerUsage"]["ActiveCount"], 1);
    assert_eq!(usage["ImageUsage"]["TotalSize"], 7_802_264);
    assert_eq!(usage["ImageUsage"]["Reclaimable"], 0);
    assert_eq!(usage["VolumeUsage"]["TotalSize"], 4096);
    assert!(usage["VolumeUsage"].get("Items").is_none());
    let usage = world.get("/v1.45/system/df?type=volume&type=image");
    assert_eq!(usage["Volumes"][0]["UsageData"]["RefCount"], 1);
    assert_eq!(usage["LayersSize"], 7_802_264);
    assert!(usage.get("Containers").is_none());
}

#[test]
fn export_has_all_files() {
    let world = World::new();
    world.create("web", "true", json!({}));
    let files = world.files("/containers/web/export");
    assert_eq!(files["etc/motd"], "Welcome!\n");
    assert_eq!(files["bin/sh"], "-> /bin/busybox");
    assert_eq!(world.inspect("web")["Config"]["Image"], IMAGE);
}

#[test]
fn editors_work_with_files_in_containers_and_volumes() {
    let world = World::new();
    world.create("web", "true", json!({}));
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    for place in ["container=web", "volume=data"] {
        let url =
            |action: &str, path: &str| format!("/cauldron/v1/files{action}?{place}&path={path}");
        let done = |method: &str, action: &str, path: &str| {
            let (status, answer) = world.call(method, &url(action, path), Value::Null);
            assert_eq!(status, 204, "{method} {action} {path}: {answer}");
        };
        let list = |path: &str| {
            let files = world.get(&url("", path));
            let files = files.as_array().unwrap().iter();
            let names = files.map(|file| file["name"].as_str().unwrap().to_owned());
            names.collect::<Vec<_>>().join(" ")
        };
        let read = |path: &str| String::from_utf8(world.archive(&url("/content", path))).unwrap();
        let write = |path: &str, text: &str| {
            let (status, answer) = world.upload("POST", &url("/content", path), text.into());
            assert_eq!(status, 204, "{answer}");
        };

        done("POST", "/folder", "/srv/app/src");
        done("POST", "/folder", "/srv/app");
        assert_eq!(list("/srv/app"), "src");
        write("/srv/app/b.txt", "hello");
        write("/srv/app/a.txt", "");
        write("/srv/app/b.txt", "hello again");
        assert_eq!(list("/srv/app/"), "a.txt b.txt src");
        assert_eq!(read("/srv/app/b.txt"), "hello again");
        let file = &world.get(&url("", "/srv/app"))[1];
        assert_eq!(
            (&file["type"], &file["size"], &file["mode"]),
            (&json!("file"), &json!(11), &json!(0o644))
        );

        // As in the messages of an editor: the contents are the input of a connection.
        let mut terminal = world.open(&url("/content", "/srv/app/c.txt"), Value::Null, 200);
        world.type_in(&mut terminal, "one, ");
        world.type_in(&mut terminal, "two");
        assert_eq!(list("/srv/app"), "a.txt b.txt src", "it is not complete");
        terminal.input = None;
        world.pass(0.1);
        assert_eq!((terminal.text().as_str(), terminal.has_ended()), ("{}\n", true));
        assert_eq!(read("/srv/app/c.txt"), "one, two");
        let mut terminal = world.open(&url("/content", "/nothing/c.txt"), Value::Null, 200);
        terminal.input = None;
        world.pass(0.1);
        assert_eq!(terminal.text(), "{\"error\":\"There is no /nothing\"}\n");

        // A client that leaves too early changes nothing.
        let mut response =
            world.send("POST", &url("/content", "/srv/app/c.txt"), Value::Null, true);
        let mut input = response.input.take().unwrap();
        world.simulation.run(async move { input.send(b"half".to_vec()).await.unwrap() });
        drop(response);
        world.pass(0.1);
        assert_eq!(read("/srv/app/c.txt"), "one, two");

        // A secret is never there for all, and it keeps its permissions.
        write("/srv/app/secret&mode=600", "one");
        write("/srv/app/secret", "two");
        let files = world.get(&url("", "/srv/app"));
        let secret = files.as_array().unwrap().iter().find(|file| file["name"] == "secret");
        assert_eq!(secret.unwrap()["mode"], 0o600);
        assert_eq!(read("/srv/app/secret"), "two");
        done("DELETE", "", "/srv/app/secret");

        done("POST", "/move", "/srv/app/c.txt&to=/srv/app/a.txt");
        assert_eq!(
            (list("/srv/app").as_str(), read("/srv/app/a.txt")),
            ("a.txt b.txt src", "one, two".into())
        );
        done("DELETE", "", "/srv/app/b.txt");
        done("DELETE", "", "/srv/app/src");
        assert_eq!(list("/srv/app"), "a.txt");

        for (status, method, action, path) in [
            (404, "GET", "", "/nothing"),
            (404, "GET", "/content", "/nothing"),
            (404, "GET", "/stat", "/nothing"),
            (404, "GET", "/stat", "/nothing/at/all&follow=1"),
            (404, "DELETE", "", "/nothing"),
            (404, "POST", "/content", "/nothing/file"),
            (404, "POST", "/move", "/nothing&to=/other"),
            (409, "GET", "", "/srv/app/a.txt"),
            (409, "GET", "/content", "/srv"),
            (409, "POST", "/content", "/srv"),
            (409, "POST", "/folder", "/srv/app/a.txt/b"),
            (400, "POST", "/move", "/srv&to=/srv/app/srv"),
            (400, "POST", "/content", "/srv/app/new&mode=999"),
            (400, "GET", "/content", "/srv/app/a.txt&mode=600"),
            (400, "DELETE", "", "/"),
            (400, "GET", "", ""),
            (404, "PUT", "", "/srv"),
        ] {
            world.fails(status, method, &url(action, path), Value::Null);
        }
    }

    // Links are only followed where somebody wants to know what is there.
    let bin = world.get("/cauldron/v1/files?container=web&path=/bin");
    let link = bin.as_array().unwrap().iter().find(|file| file["name"] == "sh").unwrap();
    assert_eq!(
        (&link["type"], &link["target"], &link["targetType"]),
        (&json!("symlink"), &json!("/bin/busybox"), &json!("file"))
    );
    let stat =
        |path: &str| world.get(&format!("/cauldron/v1/files/stat?container=web&path={path}"));
    let itself = stat("/bin/sh");
    assert_eq!((&itself, itself.get("path")), (link, None));
    let target = stat("/bin/sh&follow=1");
    assert_eq!(
        (&target["type"], &target["path"], &target["name"], target.get("target")),
        (&json!("file"), &json!("/bin/busybox"), &json!("busybox"), None)
    );
    assert_eq!(stat("/&follow=1")["path"], "/");
    let program = world.archive("/cauldron/v1/files/content?container=web&path=/bin/sh");
    assert_eq!(program, b"this is not a program");
    let (status, _) =
        world.call("DELETE", "/cauldron/v1/files?container=web&path=/bin/sh", Value::Null);
    assert_eq!(status, 204);
    assert_eq!(world.files("/containers/web/archive?path=/bin").len(), 3);

    for (status, place) in [
        (404, "container=other"),
        (404, "volume=other"),
        (400, "container=web&volume=data"),
        (400, ""),
    ] {
        world.fails(status, "GET", &format!("/cauldron/v1/files?{place}&path=/"), Value::Null);
    }
    // The contents of a volume are gone with it.
    assert_eq!(world.call("DELETE", "/volumes/data", Value::Null).0, 204);
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    assert_eq!(world.get("/cauldron/v1/files?volume=data&path=/"), json!([]));
}

fn check_relative_link(path: &str) {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "desk" }));
    let url =
        |action: &str, path: &str| format!("/cauldron/v1/files/{action}?volume=desk&path=/{path}");
    let mut archive = Vec::new();
    for (path, target) in
        [("alias", "real/sub"), ("real/sub/note", "../draft"), ("nested", "alias/../draft")]
    {
        archive.extend(tar::header(&Entry {
            path: path.into(),
            kind: Kind::Link,
            target: target.into(),
            ..Entry::default()
        }));
    }
    archive.extend(pack(&[("draft", "unrelated"), ("real/draft", "original")]));
    assert_eq!(world.upload("POST", &url("archive", ""), archive).0, 204);

    let read = |path| String::from_utf8(world.archive(&url("content", path))).unwrap();
    let stat = world.get(&format!("{}&follow=1", url("stat", path)));
    let before = read(path);
    assert_eq!(world.upload("POST", &url("content", path), b"saved".to_vec()).0, 204);
    assert_eq!(
        (&stat["path"], before.as_str(), read("real/draft").as_str(), read("draft").as_str()),
        (&json!("/real/draft"), "original", "saved", "unrelated"),
    );
}

#[test]
fn relative_link_in_a_linked_folder() {
    check_relative_link("alias/note");
}

#[test]
fn relative_link_through_a_link_then_its_parent() {
    check_relative_link("nested");
}

/// This is how a whole folder comes from the PC.
#[test]
fn an_archive_is_unpacked_into_a_volume() {
    let world = World::new();
    world.create("web", "true", json!({ "User": "app", "Volumes": { "/data": {} } }));
    world.call("POST", "/volumes/create", json!({ "Name": "shop" }));
    let url = |path: &str| format!("/cauldron/v1/files/archive?volume=shop&path={path}");
    let read = |path: &str| {
        let path = format!("/cauldron/v1/files/content?volume=shop&path={path}");
        String::from_utf8(world.archive(&path)).unwrap()
    };
    let entry = |folder: &str, name: &str| {
        let files = world.get(&format!("/cauldron/v1/files?volume=shop&path={folder}"));
        let found = files.as_array().unwrap().iter().find(|file| file["name"] == name).cloned();
        found.unwrap_or_else(|| panic!("no {name} in {files}"))
    };

    // Folders can be missing in the archive.
    let archive = pack(&[("readme", "hello"), ("src/", ""), ("src/main.py", "1"), ("a/b/c", "2")]);
    assert_eq!(world.upload("POST", &url("/"), archive.clone()), (204, String::new()));
    let texts = ["/readme", "/src/main.py", "/a/b/c"].map(read);
    assert_eq!(texts, ["hello", "1", "2"]);
    let file = entry("/src", "main.py");
    assert_eq!((&file["user"], &file["mode"]), (&json!(0), &json!(0o644)), "not user 500");

    // As in the messages of a page: the archive is the input of a connection. It can be compressed.
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    std::io::Write::write_all(&mut encoder, &pack(&[("main.py", "3")])).unwrap();
    let archive_in_gzip = encoder.finish().unwrap();
    let mut terminal = world.open(&url("/src"), Value::Null, 200);
    let mut input = terminal.input.take().unwrap();
    world.simulation.run(async move {
        for piece in archive_in_gzip.chunks(20) {
            input.send(piece.to_vec()).await.unwrap();
        }
    });
    world.pass(0.1);
    assert_eq!((terminal.text().as_str(), terminal.has_ended()), ("{}\n", true));
    assert_eq!(read("/src/main.py"), "3");

    // What is there stays, and the archive only adds to it.
    assert_eq!(read("/readme"), "hello");
    for (path, archive, expected) in [
        ("/nothing", &archive, (404, "There is no /nothing")),
        ("/readme", &archive, (409, "/readme is not a folder")),
        ("/", &pack(&[("src", "a file")]), (409, "")),
    ] {
        let (status, text) = world.upload("POST", &url(path), archive.clone());
        assert_eq!(status, expected.0, "{path}: {text}");
        assert!(text.contains(expected.1), "{path}: {text}");
    }
    let (status, _) = world.upload("POST", &url("/"), vec![1; 2000]);
    assert_eq!(status, 500);
}

#[test]
fn editors_hear_which_folders_change() {
    let world = World::new();
    world.create("web", "true", json!({ "HostConfig": { "Binds": ["data:/data"] } }));
    let follow = |place: &str| {
        let path = format!("/cauldron/v1/files/changes?{place}");
        let response = world.send("GET", &path, Value::Null, false);
        assert_eq!(response.status, 200);
        response.body
    };
    let write = |place: &str| {
        let path = format!("/cauldron/v1/files/content?{place}");
        assert_eq!(world.upload("POST", &path, b"text".into()).0, 204);
    };
    let next = |body: &mut wci_core::Body| -> Value {
        let line = world.simulation.run(async { body.next().await.unwrap().unwrap() });
        serde_json::from_slice::<Value>(&line).unwrap()["paths"].take()
    };
    let (mut container, mut volume) = (follow("container=web"), follow("volume=data"));
    assert_eq!((next(&mut container), next(&mut volume)), (json!([]), json!([])));
    let mut with_files = follow("container=web&files=1");
    assert_eq!(next(&mut with_files), json!([]));
    write("container=web&path=/etc/new");
    assert_eq!(next(&mut container), json!(["/etc"]));
    write("volume=data&path=/top");
    assert_eq!(next(&mut volume), json!(["/"]));
    // The stand-in does not say it to the container, although it has the volume.
    write("container=web&path=/bin/new");
    assert_eq!(next(&mut container), json!(["/bin"]));

    for (status, query) in [(404, "container=nothing"), (404, "volume=nothing"), (400, "path=/")] {
        let path = format!("/cauldron/v1/files/changes?{query}");
        world.fails(status, "GET", &path, Value::Null);
    }
}

#[test]
fn files_are_copied_with_everything_also_to_other_places() {
    let world = World::new();
    world.create("web", "true", json!({}));
    for name in ["shop", "data"] {
        world.call("POST", "/volumes/create", json!({ "Name": name }));
    }
    let folder = |path: &str, mode| Entry {
        path: path.into(),
        kind: Kind::Folder,
        mode,
        ..Entry::default()
    };
    let program = Entry { path: "app/run".into(), size: 2, mode: 0o755, ..Entry::default() };
    let link = Entry {
        path: "app/link".into(),
        kind: Kind::Link,
        target: "run".into(),
        ..Entry::default()
    };
    let mut archive = tar::header(&folder("app/", 0o700));
    archive.extend(tar::header(&program));
    archive.extend(b"hi");
    archive.extend(tar::fill_up(2));
    archive.extend(tar::header(&link));
    archive.extend(tar::END);
    let files = "/cauldron/v1/files";
    let unpack = format!("{files}/archive?volume=shop&path=/");
    assert_eq!(world.upload("POST", &unpack, archive).0, 204);

    let copy = |from: &str, to: &str| {
        world.call("POST", &format!("{files}/copy?{from}&{to}"), Value::Null)
    };
    let describe = |place: &str, path: &str| {
        let folder = world.get(&format!("{files}?{place}&path={path}"));
        let files = folder.as_array().unwrap().iter();
        let words = files.map(|it| {
            let mode = it["mode"].as_u64().unwrap();
            format!("{} {mode:o} {}", it["name"].as_str().unwrap(), it["target"])
        });
        words.collect::<Vec<_>>().join(", ")
    };
    let expected = describe("volume=shop", "/app");
    assert!(expected.contains("run 755") && expected.contains("\"run\""), "{expected}");
    // To a volume, to a container that does not run, to the host, and next to it with another name.
    for (from, to, place) in [
        ("volume=shop&path=/app", "toVolume=data&to=/new", "volume=data"),
        ("volume=data&path=/new", "toContainer=web&to=/etc/new", "container=web"),
        ("container=web&path=/etc/new", "toHost=1&to=/root/new", "host=1"),
        ("volume=shop&path=/app", "toVolume=shop&to=/app2", "volume=shop"),
    ] {
        let (status, answer) = copy(from, to);
        assert_eq!(status, 204, "{from} {to}: {answer}");
        let path = to.split("to=").last().unwrap();
        assert_eq!(describe(place, path), expected, "{to}");
    }
    // A link stays one.
    assert_eq!(copy("volume=shop&path=/app/link", "toVolume=data&to=/link").0, 204);
    assert!(describe("volume=data", "/").contains("\"run\""));

    for (from, to, status, words) in [
        ("volume=shop&path=/app", "toVolume=shop&to=/app/more", 400, "copied into itself"),
        ("volume=shop&path=/app", "toVolume=data&to=/new", 409, "There is already /new"),
        ("volume=shop&path=/app", "toVolume=data&to=/no/new", 404, "There is no /no"),
        ("volume=shop&path=/no", "toVolume=data&to=/x", 404, "There is no /no"),
        ("volume=shop&path=/app", "to=/x", 400, "Files are in"),
        ("volume=shop&path=/", "toVolume=data&to=/x", 400, "root folder"),
    ] {
        let (found, answer) = copy(from, to);
        assert_eq!(found, status, "{from} {to}: {answer}");
        assert!(answer.to_string().contains(words), "{from} {to}: {answer}");
    }

    let archive = world.files(&format!("{files}/archive?volume=shop&path=/app"));
    let names: Vec<_> = archive.keys().map(String::as_str).collect();
    assert_eq!(names, ["app/", "app/link", "app/run"], "{archive:?}");
    world.fails(404, "GET", &format!("{files}/archive?volume=shop&path=/no"), Value::Null);
}

#[test]
fn replacing_a_copy_keeps_aliases_and_rejects_nested_folders() {
    let world = World::new();
    let files = "/cauldron/v1/files";
    for name in ["desk", "backup"] {
        world.run(name, "sleep 1000", json!({"HostConfig":{"Binds":["notes:/work"]}}));
    }
    let initial =
        pack(&[("week/", ""), ("week/one", "original"), ("old/", ""), ("old/two", "before")]);
    let archive = format!("{files}/archive?volume=notes&path=/");
    assert_eq!(world.upload("POST", &archive, initial).0, 204);
    let saved = world.files(&archive);
    let plain = format!("{files}/move?volume=notes&path=/week&to=/old");
    world.fails(409, "POST", &plain, Value::Null);
    assert_eq!(world.files(&archive), saved);
    let transfer = |from: &str, to: &str, options: &str| {
        world.call("POST", &format!("{files}/copy?{from}&{to}&{options}"), Value::Null)
    };
    let moving = "overwrite=1&move=1";
    let mounted = "toContainer=desk&to=/work/week/one";
    for source in ["volume=notes&path=/week/one", "container=backup&path=/work/week/one"] {
        for options in [moving, "overwrite=1"] {
            let (status, answer) = transfer(source, mounted, options);
            assert_eq!(status, 400, "{answer}");
            assert!(answer.to_string().contains("same file"), "{answer}");
            assert_eq!(world.files(&archive), saved);
        }
    }
    for (from, to) in [
        ("volume=notes&path=/week", "toContainer=desk&to=/work/week/sub"),
        ("container=desk&path=/work/week/one", "toVolume=notes&to=/week"),
    ] {
        let (status, answer) = transfer(from, to, moving);
        assert_eq!(status, 400, "{answer}");
        assert_eq!(world.files(&archive), saved);
    }
    let from = "volume=notes&path=/week";
    let to = "toContainer=desk&to=/work/old";
    assert_eq!(transfer(from, to, "overwrite=1").0, 204);
    let both = world.files(&archive);
    assert_eq!(both["old/one"], "original");
    assert_eq!(both["week/one"], "original");
    assert!(!both.contains_key("old/two"));
    assert_eq!(both.len(), 4);
    assert_eq!(transfer(from, to, moving).0, 204);
    let moved = world.files(&archive);
    assert_eq!(moved["old/one"], "original");
    assert_eq!(moved.len(), 2);
}

#[test]
fn a_plain_rename_moves_a_link_even_when_both_links_have_the_same_target() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "desk" }));
    let files = "/cauldron/v1/files";
    let archive = format!("{files}/archive?volume=desk&path=/");
    let mut links = Vec::new();
    for (path, target) in [("from", "./log"), ("to", "log")] {
        links.extend(tar::header(&Entry {
            path: path.into(),
            kind: Kind::Link,
            target: target.into(),
            ..Entry::default()
        }));
    }
    links.extend(pack(&[("log", "today")]));
    assert_eq!(world.upload("POST", &archive, links).0, 204);
    let plain = format!("{files}/move?volume=desk&path=/from&to=/to");
    world.post(&plain);
    let saved = world.files(&archive);
    assert_eq!(saved.len(), 2);
    assert_eq!(saved["to"], "-> ./log");
    assert_eq!(saved["log"], "today");
}

#[test]
fn two_folders_become_one_and_nothing_is_lost() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "old" }));
    let write = |place: &str, path: &str, text: &str| {
        let folder = path.rsplit_once('/').unwrap().0;
        if !folder.is_empty() {
            world.post(&format!("/cauldron/v1/files/folder?{place}&path={folder}"));
        }
        let path = format!("/cauldron/v1/files/content?{place}&path={path}&mode=600");
        assert_eq!(world.upload("POST", &path, text.into()).0, 204);
    };
    for (path, text) in [("/a/same", "1"), ("/a/other", "old"), ("/b/c/new", "2"), ("/d", "file")] {
        write("volume=old", path, text);
    }
    for (path, text) in [("/root/a/same", "1"), ("/root/a/other", "new"), ("/root/d/in", "3")] {
        write("host=1", path, text);
    }
    let merge = || {
        let to = "toHost=1&to=/root&suffix=before";
        let path = format!("/cauldron/v1/files/merge?volume=old&path=/&{to}");
        world.call("POST", &path, Value::Null)
    };
    let (status, merged) = merge();
    assert_eq!((status, &merged["copied"]), (200, &json!(3)), "{merged}");
    let mut beside: Vec<_> = merged["beside"].as_array().unwrap().clone();
    beside.sort_by_key(Value::to_string);
    assert_eq!(beside, ["/root/a/other.before", "/root/d.before"]);
    let read = |path: &str| {
        let path = format!("/cauldron/v1/files/content?host=1&path=/root/{path}");
        String::from_utf8(world.archive(&path)).unwrap()
    };
    let texts = ["a/same", "a/other", "a/other.before", "b/c/new", "d.before", "d/in"].map(read);
    assert_eq!(texts, ["1", "new", "old", "2", "file", "3"]);
    // The second time, everything is there.
    assert_eq!(merge(), (200, json!({ "copied": 0, "beside": [] })));
    // Another one with the same name gets one more.
    write("volume=old", "/a/other", "older");
    assert_eq!(merge().1["beside"], json!(["/root/a/other.before-2"]));
}

#[test]
fn the_editor_leaves_folders_with_mounts_alone() {
    let world = World::new();
    let files = "/cauldron/v1/files";
    world.run(
        "desk",
        "sleep 1000",
        json!({"HostConfig":{"Binds":["work:/work","notes:/work/srv/notes"]}}),
    );
    let archive = format!("{files}/archive?volume=work&path=/");
    let initial = pack(&[
        ("srv/", ""),
        ("srv/aaa", "before"),
        ("srv/notes/", ""),
        ("srv/zzz", "after"),
        ("draft/", ""),
        ("draft/new", "new"),
    ]);
    assert_eq!(world.upload("POST", &archive, initial).0, 204);
    let saved = world.files(&archive);
    let source = "container=desk&path=/work/srv";
    for (method, path) in [
        ("POST", format!("{files}/move?{source}&to=/work/moved&overwrite=0")),
        ("POST", format!("{files}/copy?{source}&toVolume=work&to=/moved&move=1")),
        (
            "POST",
            format!(
                "{files}/copy?volume=work&path=/draft&toContainer=desk&to=/work/srv&overwrite=1"
            ),
        ),
        ("DELETE", format!("{files}?{source}&checkMounts=1")),
    ] {
        let (status, answer) = world.call(method, &path, Value::Null);
        assert_eq!(status, 409, "{path}: {answer}");
        assert!(answer.to_string().contains("mounted"), "{answer}");
        assert_eq!(world.files(&archive), saved);
    }
    let ordinary = format!("{files}?container=desk&path=/work/draft&checkMounts=1");
    assert_eq!(world.call("DELETE", &ordinary, Value::Null).0, 204);
    let after = world.files(&archive);
    assert_eq!(after.len(), 4);
    assert_eq!(after["srv/aaa"], "before");
    assert_eq!(after["srv/zzz"], "after");
}
