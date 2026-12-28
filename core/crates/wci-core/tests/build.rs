//! Builds of images.

mod common;

use common::World;
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wci_core::tar::{self, Entry, Kind};
use wci_core::{Request, RequestBody, Response};
use wci_stand_ins::Simulation;

/// An archive with files. The names of folders end with a slash.
fn archive(files: &[(&str, &str)]) -> Vec<u8> {
    archive_from(files, 1_700_000_000)
}

/// `modified` is in seconds.
fn archive_from(files: &[(&str, &str)], modified: i64) -> Vec<u8> {
    let mut archive = Vec::new();
    for (path, data) in files {
        let is_folder = path.ends_with('/');
        let (kind, mode) = if is_folder { (Kind::Folder, 0o755) } else { (Kind::File, 0o644) };
        let (path, size, modified) =
            (path.to_string(), data.len() as u64, modified * 1_000_000_000);
        let entry = Entry { path, kind, mode, size, modified, ..Entry::default() };
        archive.extend(tar::header(&entry));
        archive.extend(data.as_bytes());
        archive.extend(tar::fill_up(size));
    }
    archive.extend(tar::END);
    archive
}

fn start(world: &World, parameters: &str, archive: Vec<u8>) -> Response {
    let body = RequestBody::Stream(stream::iter([Ok(archive)]).boxed_local());
    let (path, headers) = (format!("/build?{parameters}"), BTreeMap::new());
    let request = Request { method: "POST".into(), path, headers, body, upgrade: false };
    world.simulation.run(world.engine.request(request))
}

/// What a client shows of an answer: the text, or the error in the last line.
fn show(world: &World, response: Response) -> Result<String, String> {
    let is_started = response.status == 200;
    let text = String::from_utf8(world.read(response.body)).unwrap();
    if !is_started {
        let error: Value = serde_json::from_str(&text).unwrap();
        return Err(error["message"].as_str().unwrap().into());
    }
    let mut shown = String::new();
    for line in text.lines() {
        let line: Value = serde_json::from_str(line).unwrap();
        if let Some(error) = line["error"].as_str() {
            assert_eq!(line["errorDetail"]["message"], error);
            return Err(shown + error);
        }
        shown += line["stream"].as_str().unwrap_or_default();
    }
    Ok(shown)
}

/// Builds the image `app`.
fn build(world: &World, files: &[(&str, &str)]) -> Result<String, String> {
    show(world, start(world, "t=app", archive(files)))
}

/// Runs a script in a container of the image `app`.
fn run_app(world: &World, script: &str) -> String {
    world.run("check", script, json!({ "Image": "app" }));
    world.pass(5.0);
    let logs = world.logs("check", "");
    world.remove("check");
    logs
}

fn id_of(world: &World, name: &str) -> String {
    world.get(&format!("/images/{name}/json"))["Id"].as_str().unwrap().into()
}

const DOCKERFILE: &str = r#"FROM alpine:3.20.5
ENV GREETING=hello
RUN echo $GREETING | tee /greeting
COPY src/ /app/
WORKDIR /app
CMD ["cat", "/greeting"]
"#;

#[test]
fn builds_an_image_and_runs_it() {
    let world = World::new();
    let images = world.get("/images/json").as_array().unwrap().len();
    let files = [("Dockerfile", DOCKERFILE), ("src/", ""), ("src/a.txt", "one\n")];
    let output = build(&world, &files).unwrap();
    let steps: Vec<_> = output.lines().filter(|line| line.starts_with("Step")).collect();
    assert_eq!(
        steps,
        [
            "Step 1/4 : FROM docker.io/library/alpine:3.20.5@sha256:31687a2fdd021f85955bf2d0c2682e9c0949827560e1db546358ea094f740f12",
            "Step 2/4 : RUN echo hello | tee /greeting",
            "Step 3/4 : COPY src/ /app/",
            "Step 4/4 : WORKDIR /app",
        ]
    );
    assert!(output.contains(" ---> Running in "), "{output}");
    assert!(output.contains("\nhello\n"), "{output}");
    let id = id_of(&world, "app");
    let end = format!("Successfully built {}\nSuccessfully tagged app:latest\n", &id[7..19]);
    assert!(output.ends_with(&end), "{output}");

    let image = world.get("/images/app/json");
    assert_eq!(image["Config"]["Cmd"], json!(["cat", "/greeting"]));
    assert_eq!(image["Config"]["WorkingDir"], "/app");
    assert_eq!(image["Config"]["Env"][1], "GREETING=hello");
    assert_eq!(run_app(&world, "cat /greeting /app/a.txt"), "out: hello\nout: one\n");

    // Nothing is left of the build.
    assert_eq!(world.names(), Vec::<String>::new());
    assert_eq!(world.get("/images/json").as_array().unwrap().len(), images + 1);
    assert_eq!(world.get("/volumes")["Volumes"], json!([]));
    let calls = world.simulation.runtime().calls();
    let count = |name: &str| calls.iter().filter(|call| call.starts_with(name)).count();
    let removed = count("remove ") - count("remove volume ");
    assert_eq!(count("create "), removed, "{calls:#?}");
}

#[test]
fn does_nothing_twice() {
    let world = World::new();
    let files = |text| [("Dockerfile", DOCKERFILE), ("src/", ""), ("src/a.txt", text)];
    build(&world, &files("one\n")).unwrap();
    let first = id_of(&world, "app");

    // Another time of a file means nothing.
    world.pass(60.0);
    let response = start(&world, "t=app", archive_from(&files("one\n"), 1_800_000_000));
    let output = show(&world, response).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 3, "{output}");
    assert_eq!(id_of(&world, "app"), first);

    // The files have changed, but the step before them has not.
    let output = build(&world, &files("two\n")).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 1, "{output}");
    assert_ne!(id_of(&world, "app"), first);
    assert_eq!(run_app(&world, "cat /app/a.txt"), "out: two\n");

    // The cache survives the browser.
    let world = world.restart();
    let output = build(&world, &files("one\n")).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 3, "{output}");
    assert_eq!(id_of(&world, "app"), first);

    let response = start(&world, "t=app&nocache=1", archive(&files("one\n")));
    let output = show(&world, response).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 0, "{output}");
}

#[test]
fn takes_files_from_other_stages() {
    let world = World::new();
    let dockerfile = "\
FROM alpine:3.20.5 AS one
RUN echo 1 | tee /one
FROM alpine:3.20.5 AS two
RUN echo 2 | tee /two
FROM alpine:3.20.5 AS never
RUN exit 1
FROM alpine:3.20.5
COPY --from=one --chown=app /one /files/
COPY --from=two --chmod=600 /two /files/2
";
    let output = build(&world, &[("Dockerfile", dockerfile)]).unwrap();
    assert!(!output.contains("exit 1"), "{output}");
    assert_eq!(run_app(&world, "cat /files/one /files/2"), "out: 1\nout: 2\n");
}

#[test]
fn says_what_is_wrong() {
    let world = World::new();
    let error = build(&world, &[("Dockerfile", "FROM alpine:3.20.5\nRUNN x\n")]).unwrap_err();
    assert_eq!(
        error,
        "Dockerfile:2\n--------------------\n   1 |     FROM alpine:3.20.5\n   2 | >>> RUNN x\n   3 |     \n--------------------\ndockerfile parse error on line 2: unknown instruction: RUNN (did you mean RUN?)"
    );
    let error = build(&world, &[("other", "")]).unwrap_err();
    assert_eq!(error, "failed to read dockerfile: open Dockerfile: no such file or directory");

    let dockerfile = "FROM alpine:3.20.5\nRUN echo before; exit 3\nRUN echo after\n";
    let error = build(&world, &[("Dockerfile", dockerfile)]).unwrap_err();
    assert!(error.contains("before\n"), "{error}");
    assert!(!error.contains("after\n\n"), "{error}");
    let end =
        "process \"/bin/sh -c echo before; exit 3\" did not complete successfully: exit code: 3";
    assert!(error.ends_with(end), "{error}");
    assert_eq!(world.names(), Vec::<String>::new());

    let error = build(&world, &[("Dockerfile", "FROM alpine:3.20.5\nCOPY a b\n")]).unwrap_err();
    assert!(error.ends_with("\"/a\": not found"), "{error}");
}

// --- Files

#[test]
fn copies_files_like_docker() {
    let world = World::new();
    let dockerfile = "\
# syntax=docker/dockerfile:1
FROM alpine:3.20.5
COPY *.txt /all/
COPY --exclude=*.log src /src
COPY --parents src/deep/a.txt /parents/
COPY --chmod=750 --chown=app:app b.txt /b
COPY --link a.txt /linked/
COPY <<one <<two /texts/
1
one
2
two
ADD archive.tar /unpacked/
COPY archive.tar /copied/
";
    let inner = String::from_utf8(archive(&[("x/", ""), ("x/y", "y\n")])).unwrap();
    let files = [
        ("Dockerfile", dockerfile),
        (".dockerignore", "ignored.txt\nsrc/no*\n!src/note.txt\n"),
        ("a.txt", "a\n"),
        ("b.txt", "b\n"),
        ("ignored.txt", "!"),
        ("archive.tar", &inner),
        ("src/", ""),
        ("src/a.log", "!"),
        ("src/no.txt", "!"),
        ("src/note.txt", "note\n"),
        ("src/deep/", ""),
        ("src/deep/a.txt", "deep\n"),
    ];
    build(&world, &files).unwrap();
    let output = run_app(
        &world,
        "ls /all; ls /src; ls /src/deep; cat /parents/src/deep/a.txt /b /linked/a.txt \
         /texts/one /texts/two /unpacked/x/y; ls /copied",
    );
    let expected = [
        "a.txt",
        "b.txt",
        "deep",
        "note.txt",
        "a.txt",
        "deep",
        "b",
        "a",
        "1",
        "2",
        "y",
        "archive.tar",
    ];
    let lines: Vec<_> = output.lines().map(|line| line.trim_start_matches("out: ")).collect();
    assert_eq!(lines, expected);

    // The permissions are in the layers.
    let image = &world.get("/images/app/json")["RootFS"]["Layers"];
    assert_eq!(image.as_array().unwrap().len(), 9);
}

// --- Mounts

#[test]
fn mounts_folders_and_files_for_a_step() {
    let world = World::new();
    let dockerfile = r#"FROM alpine:3.20.5 AS tool
RUN echo tool | tee /tool
FROM alpine:3.20.5
RUN --mount=type=bind,source=src,target=/src cat /src/a.txt | tee /a
RUN --mount=from=tool,source=/tool,target=/opt/tool cat /opt/tool | tee /b
RUN --mount=type=cache,target=/cache echo more | tee -a /cache/log
RUN --mount=type=cache,target=/cache cat /cache/log | tee /c
RUN --mount=type=tmpfs,target=/tmp/x echo gone | tee /tmp/x/y
RUN <<END
echo script
echo d | tee /d
END
"#;
    let files = [("Dockerfile", dockerfile), ("src/", ""), ("src/a.txt", "one\n")];
    let output = build(&world, &files).unwrap();
    assert!(output.contains("script\n"), "{output}");
    let output = run_app(&world, "cat /a /b /c /d; ls /; ls /tmp");
    let lines: Vec<_> = output.lines().map(|line| line.trim_start_matches("out: ")).collect();
    assert_eq!(lines[..4], ["one", "tool", "more", "d"]);
    // The places of the mounts are not in the image.
    for name in ["src", "opt", "cache", "x"] {
        assert!(!lines.contains(&name), "{name}: {output}");
    }

    // The folder of the cache stays for the next build, and only that.
    let usage = world.get("/system/df?type=build-cache&verbose=1")["BuildCacheUsage"].clone();
    let items = usage["Items"].as_array().unwrap();
    let mounts: Vec<_> = items.iter().filter(|it| it["Type"] == "exec.cachemount").collect();
    assert_eq!(mounts.len(), 1, "{usage}");
    assert_eq!(world.get("/volumes")["Volumes"], json!([]), "nobody else sees it");
    let more = dockerfile.replace("echo more", "echo again");
    build(&world, &[("Dockerfile", &more), files[1], files[2]]).unwrap();
    assert_eq!(run_app(&world, "cat /c"), "out: more\nagain\n");
}

#[test]
fn mounts_images_without_copying_them() {
    let world = World::new();
    let runtime = world.simulation.runtime();
    let volume_removals =
        || runtime.calls().into_iter().filter(|call| call.starts_with("remove volume ")).count();

    // Whole base image, a file subpath from a stage, and a directory subpath all mount read-only
    // directly from their images without creating temporary volumes (the 1 volume is the build
    // context archive itself).
    let creates = || runtime.calls().into_iter().filter(|call| call.starts_with("create ")).count();
    let simple = "FROM alpine:3.20.5\nRUN --mount=from=alpine:3.20.5,target=/from cat /from/etc/motd | tee /motd\n";
    let (vols_before, creates_before) = (volume_removals(), creates());
    build(&world, &[("Dockerfile", simple)]).unwrap();
    assert_eq!(
        volume_removals(),
        vols_before + 1,
        "read-only image mount should not create a temp volume"
    );
    assert_eq!(
        creates(),
        creates_before + 1,
        "base image mount should not open an extra container to hash the image"
    );
    assert_eq!(run_app(&world, "cat /motd"), "out: Welcome!\n");

    let dockerfile = r#"FROM alpine:3.20.5 AS tool
RUN mkdir -p /dir && echo from-stage | tee /dir/item && echo single | tee /one
FROM alpine:3.20.5
RUN --mount=from=alpine:3.20.5,target=/from cat /from/etc/motd | tee /a
RUN --mount=from=tool,source=/dir,target=/mounted cat /mounted/item | tee /b
RUN --mount=from=tool,source=/one,target=/opt/one cat /opt/one | tee /c
"#;
    let before = volume_removals();
    build(&world, &[("Dockerfile", dockerfile)]).unwrap();
    assert_eq!(
        volume_removals(),
        before + 1,
        "read-only image mounts should not create temp volumes"
    );
    let output = run_app(&world, "cat /a /b /c; ls /");
    let lines: Vec<_> = output.lines().map(|line| line.trim_start_matches("out: ")).collect();
    assert_eq!(lines[..3], ["Welcome!", "from-stage", "single"]);
    for name in ["from", "mounted", "opt"] {
        assert!(!lines.contains(&name), "{name}: {output}");
    }

    // Repeat build hits cache for all steps.
    let output = build(&world, &[("Dockerfile", dockerfile)]).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 4, "{output}");

    // Read-write mount still gets a temporary volume of its own and discards writes after the step.
    let rw = "FROM alpine:3.20.5\nRUN --mount=from=alpine:3.20.5,rw,target=/from echo temp | tee /from/x && cat /from/x | tee /out\n";
    let before = volume_removals();
    build(&world, &[("Dockerfile", rw)]).unwrap();
    assert_eq!(
        volume_removals(),
        before + 2,
        "rw mount needs a temporary volume besides the context"
    );
    assert_eq!(run_app(&world, "cat /out"), "out: temp\n");

    // A missing subpath in a mounted image fails the build.
    let missing = "FROM alpine:3.20.5\nRUN --mount=from=alpine:3.20.5,source=/no/such/path,target=/from true\n";
    let error = build(&world, &[("Dockerfile", missing)]).unwrap_err();
    assert!(error.contains("no such file") || error.contains("not found"), "{error}");

    // Mixing a context bind mount with a base image mount still hashes the context (and invalidates
    // on change) without opening an inspection container for the base image.
    let mixed = "FROM alpine:3.20.5\nRUN --mount=type=bind,source=src,target=/src --mount=from=alpine:3.20.5,target=/from cat /src/a.txt /from/etc/motd | tee /both\n";
    let creates_before = creates();
    build(&world, &[("Dockerfile", mixed), ("src/", ""), ("src/a.txt", "first\n")]).unwrap();
    assert_eq!(creates(), creates_before + 1, "base image in mixed mount should not be hashed");
    assert_eq!(run_app(&world, "cat /both"), "out: first\nWelcome!\n");
    let output =
        build(&world, &[("Dockerfile", mixed), ("src/", ""), ("src/a.txt", "first\n")]).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 1, "{output}");
    let output =
        build(&world, &[("Dockerfile", mixed), ("src/", ""), ("src/a.txt", "second\n")]).unwrap();
    assert_eq!(output.matches(" ---> Using cache").count(), 0, "{output}");
    assert_eq!(run_app(&world, "cat /both"), "out: second\nWelcome!\n");
}

// --- Projects

/// Writes a file in a volume.
fn write(world: &World, volume: &str, path: &str, text: &str) {
    if let Some((folder, _)) = path.rsplit_once('/').filter(|(folder, _)| !folder.is_empty()) {
        world.post(&format!("/cauldron/v1/files/folder?volume={volume}&path={folder}"));
    }
    let path = format!("/cauldron/v1/files/content?volume={volume}&path={path}");
    let (method, headers, body) = ("POST".into(), BTreeMap::new(), RequestBody::from(text));
    let request = Request { method, path, headers, body, upgrade: false };
    assert_eq!(world.simulation.run(world.engine.request(request)).status, 204);
}

/// Returns all news about a build.
fn build_in_place(world: &World, body: Value) -> Vec<Value> {
    let response = world.send("POST", "/cauldron/v1/build", body, false);
    let text = String::from_utf8(world.read(response.body)).unwrap();
    assert_eq!(response.status, 200, "{text}");
    text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

#[test]
fn builds_a_folder_in_a_volume() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "work" }));
    let dockerfile = "\
FROM base AS build
ARG WHO=nobody
RUN --mount=type=secret,id=key,target=/key echo $WHO | tee /who; cat /key
from alpine:3.20.5
COPY --from=build /who /who
COPY --from=shared x.txt /x.txt
COPY . /all
";
    write(&world, "work", "/app/docker/Dockerfile", dockerfile);
    write(&world, "work", "/app/docker/Dockerfile.dockerignore", "docker\n");
    write(&world, "work", "/app/main.py", "print(1)\n");
    write(&world, "work", "/shared/x.txt", "x\n");
    let body = json!({
        "context": { "volume": "work", "path": "/app" },
        "contexts": {
            "shared": { "volume": "work", "path": "/shared" },
            "base": { "image": "alpine:3.20.5" },
        },
        "dockerfile": "docker/Dockerfile",
        "args": { "WHO": "me" },
        "secrets": { "key": "c2VjcmV0" },
        "tags": ["app", "app:2"],
        "labels": { "a": "b" },
    });
    let news = build_in_place(&world, body.clone());
    let image = news.last().unwrap()["image"].as_str().unwrap_or_else(|| panic!("{news:#?}"));
    assert_eq!(image, id_of(&world, "app"));
    assert_eq!(image, id_of(&world, "app:2"));
    assert_eq!(world.get("/images/app/json")["Config"]["Labels"], json!({ "a": "b" }));
    let output = run_app(&world, "cat /who /x.txt /all/main.py; ls /all");
    assert_eq!(output, "out: me\nout: x\nout: print(1)\nout: main.py\n");

    // What the steps are, what they print, and what somebody could do better.
    let all = |list: &str| -> Vec<Value> {
        news.iter().flat_map(|news| news[list].as_array().cloned().unwrap_or_default()).collect()
    };
    let is_run = |vertex: &&Value| {
        vertex["name"]
            == "[build 2/2] RUN --mount=type=secret,id=key,target=/key echo me | tee /who; cat /key"
    };
    let runs = all("vertexes").into_iter().filter(|vertex| is_run(&vertex)).collect::<Vec<_>>();
    assert_eq!(runs.len(), 3, "planned, started and completed: {news:#?}");
    assert_eq!(all("logs")[0]["vertex"], runs[0]["digest"]);
    assert_eq!(all("logs")[0]["data"], "bWUK");
    assert_eq!(all("logs")[1]["data"], "c2VjcmV0", "only who looks at the log sees the secret");
    let warning = &all("warnings")[0];
    assert_eq!(warning["rule"], "ConsistentInstructionCasing", "{news:#?}");
    assert_eq!(
        (&warning["file"], &warning["first_line"]),
        (&json!("docker/Dockerfile"), &json!(4))
    );

    // Everything is known now. An error tells where it is.
    let news = build_in_place(&world, body.clone());
    let cached = news.iter().filter(|news| news["vertexes"][0]["cached"] == true).count();
    assert_eq!(cached, 4, "{news:#?}");
    let mut wrong = body;
    wrong["contexts"]["shared"]["path"] = "/app".into();
    let news = build_in_place(&world, wrong);
    let error = &news.last().unwrap()["error"];
    assert_eq!((&error["file"], &error["first_line"]), (&json!("docker/Dockerfile"), &json!(6)));
    assert!(error["message"].as_str().unwrap().ends_with("\"/x.txt\": not found"), "{error}");
    assert!(error["excerpt"].as_str().unwrap().contains(">>> COPY --from=shared"), "{error}");

    // The Dockerfile can be anywhere in the same volume, with its own list of what to ignore.
    write(&world, "work", "/other/Dockerfile", "FROM alpine:3.20.5\nCOPY . /all\n");
    write(&world, "work", "/other/Dockerfile.dockerignore", "*.py\n");
    write(&world, "work", "/app/.dockerignore", "docker\n");
    for path in ["../other/Dockerfile", "/other/Dockerfile"] {
        let context = json!({ "volume": "work", "path": "/app" });
        let body = json!({ "context": context, "dockerfile": path, "tags": ["app"] });
        let news = build_in_place(&world, body);
        assert!(news.last().unwrap()["image"].is_string(), "{news:#?}");
        assert_eq!(run_app(&world, "ls /all"), "out: .dockerignore\ndocker\n");
    }

    // An image by its ID is always one from here.
    let body = json!({
        "dockerfileInline": "FROM base\nRUN echo 1 | tee /one\n",
        "contexts": { "base": { "image": id_of(&world, "app") } },
        "pull": true,
        "tags": ["app"],
    });
    let news = build_in_place(&world, body);
    assert!(news.last().unwrap()["image"].is_string(), "{news:#?}");
    assert_eq!(run_app(&world, "ls /all; cat /one"), "out: .dockerignore\ndocker\nout: 1\n");

    for path in ["https://github.com/a/b.git", "git@github.com:a/b", "github.com/a/b"] {
        let body = json!({ "context": { "volume": "work", "path": path } });
        let message = world.fails(501, "POST", "/cauldron/v1/build", body);
        assert!(message.starts_with("wci cannot load a build context from "), "{message}");
    }
    let body = json!({ "context": { "volume": "work", "path": "app" } });
    let message = world.fails(400, "POST", "/cauldron/v1/build", body);
    assert_eq!(message, "the path of a context is not absolute: \"app\"");
    let message = world.fails(400, "POST", "/cauldron/v1/build", json!({ "foo": 1 }));
    assert!(message.contains("unknown field `foo`"), "{message}");
    let body = json!({ "context": { "volume": "nothing", "path": "/" } });
    world.fails(404, "POST", "/cauldron/v1/build", body);
}

#[test]
fn tells_what_happens() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "work" }));
    let order = |more: Value| {
        let mut order = json!({ "context": { "volume": "work", "path": "/app/" } });
        order.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        order
    };
    write(&world, "work", "/app/Dockerfile", "FROM alpine:3.20.5 AS One\nWORKDIR /a\n");
    let news = build_in_place(&world, order(json!({ "tags": ["app", "ghcr.io/a/b:1"] })));
    let export = &news[news.len() - 2];
    let step = &export["vertexes"][0];
    assert_eq!(step["name"], "exporting to image", "{news:#?}");
    assert!(step["completed"].is_string());
    let lines = |step: &Value| (step["first_line"].as_u64(), step["last_line"].as_u64());
    let last = |name: &str| {
        let mut steps = news.iter().filter_map(|news| news["vertexes"].as_array()).flatten();
        lines(steps.rfind(|step| step["name"].as_str().unwrap().contains(name)).unwrap())
    };
    assert_eq!(lines(step), (None, None));
    assert_eq!(last("FROM docker.io/library/alpine"), (Some(1), Some(1)));
    assert_eq!(last("WORKDIR /a"), (Some(2), Some(2)));
    let statuses = export["statuses"].as_array().unwrap();
    let texts: Vec<_> = statuses.iter().map(|status| status["id"].as_str().unwrap()).collect();
    let writing = format!("writing image {}", id_of(&world, "app"));
    let names = ["naming to docker.io/library/app:latest", "naming to ghcr.io/a/b:1"];
    assert_eq!(texts, ["exporting layers", &writing, names[0], names[1]]);

    // Only a look at the Dockerfile.
    let calls = || world.simulation.runtime().calls().len();
    let before = calls();
    let check = order(json!({ "check": true, "dockerfile": "/app/Dockerfile", "tags": ["no"] }));
    let news = build_in_place(&world, check.clone());
    assert_eq!(news.last().unwrap(), &json!({ "checked": true }));
    let warning = &news[news.len() - 2]["warnings"][0];
    assert_eq!(
        warning,
        &json!({
            "rule": "StageNameCasing",
            "description": "Stage names should be lowercase",
            "message": "Stage name 'One' should be lowercase",
            "url": "https://docs.docker.com/go/dockerfile/rule/stage-name-casing/",
            "file": "Dockerfile",
            "first_line": 1,
            "last_line": 1,
            "excerpt": "Dockerfile:1\n--------------------\n   1 | >>> FROM alpine:3.20.5 AS One\n   2 |     WORKDIR /a\n   3 |     \n--------------------\n",
        })
    );
    assert_eq!(calls(), before);
    world.fails(404, "GET", "/images/no/json", Value::Null);
    let complain = |dockerfile: &str| -> String {
        write(&world, "work", "/app/Dockerfile", dockerfile);
        let news = build_in_place(&world, check.clone());
        let error = news.last().unwrap()["error"]["message"].as_str().map(str::to_owned);
        error.unwrap_or_else(|| {
            let warnings = news.iter().filter_map(|news| news["warnings"].as_array()).flatten();
            let texts = warnings.map(|warning| warning["message"].as_str().unwrap().to_owned());
            texts.collect::<Vec<_>>().join(", ")
        })
    };
    let error = complain("FROM alpine:3.20.5\nCOPPY . .\n");
    assert!(error.contains("unknown instruction: COPPY"), "{error}");
    // It asks what an image is, but does not download it. The image has a PATH.
    let dockerfile = "FROM busybox:1.36.1-musl\nWORKDIR a\nLABEL a=$PATH b=$OTHER\n";
    let expected = "Relative workdir \"a\" can have unexpected results if the base image changes, \
                    Usage of undefined variable '$OTHER'";
    assert_eq!(complain(dockerfile), expected);
    world.fails(404, "GET", "/images/busybox:1.36.1-musl/json", Value::Null);
    let error = complain("FROM alpin:3.20.5\n");
    assert!(error.starts_with("alpin:3.20.5: pull access denied for library/alpin"), "{error}");
    // Nobody answers there, so nobody knows which variables are missing.
    let warnings = complain(&dockerfile.replace("busybox", "ghcr.io/a/b"));
    assert_eq!(Some(warnings.as_str()), expected.split(", ").next());

    // When a step fails, the others stop. Nobody should look for a mistake in them.
    let dockerfile = "\
FROM alpine:3.20.5 AS slow
RUN sleep 1000
FROM alpine:3.20.5
RUN sleep 1; exit 2
COPY --from=slow /a /a
";
    write(&world, "work", "/app/Dockerfile", dockerfile);
    let news = build_in_place(&world, order(json!({})));
    let steps = news.iter().filter_map(|news| news["vertexes"].as_array()).flatten();
    let errors: Vec<_> = steps.filter_map(|step| step["error"].as_str()).collect();
    let failed =
        "process \"/bin/sh -c sleep 1; exit 2\" did not complete successfully: exit code: 2";
    assert_eq!(errors, [failed, "context canceled"], "{news:#?}");
    let error = &news.last().unwrap()["error"];
    assert_eq!((&error["message"], &error["exit_code"]), (&json!(failed), &json!(2)));
}

#[test]
fn too_many_steps_in_a_row() {
    let world = World::new();
    let chain = |steps: usize| {
        let steps: String =
            (0..steps).map(|step| format!("RUN echo {step} | tee /step\n")).collect();
        format!("FROM alpine:3.20.5\n{steps}")
    };
    let error = build(&world, &[("Dockerfile", &chain(5000))]).unwrap_err();
    assert!(error.ends_with("max depth exceeded: more than 500 steps in a row"), "{error}");
    // Stages can be as many, and they can also wait for each other.
    let stages: String = (0..900)
        .map(|stage| match stage {
            0 => "FROM alpine:3.20.5 AS s0\n".into(),
            _ => format!("FROM alpine:3.20.5 AS s{stage}\nCOPY --from=s{} /a /a\n", stage - 1),
        })
        .collect();
    let error = build(&world, &[("Dockerfile", &stages)]).unwrap_err();
    assert!(error.ends_with("max depth exceeded: more than 500 steps in a row"), "{error}");
    build(&world, &[("Dockerfile", &chain(200))]).unwrap();
}

// --- What stays, and what does not

#[test]
fn a_build_ends_with_its_client() {
    let world = World::new();
    let dockerfile = "FROM alpine:3.20.5\nRUN sleep 1000\n";
    let response = start(&world, "t=app", archive(&[("Dockerfile", dockerfile)]));
    world.pass(1.0);
    let runtime = world.simulation.runtime();
    assert!(runtime.calls().iter().any(|call| call.starts_with("start ")));
    drop(response);
    world.pass(1.0);
    let calls = runtime.calls();
    assert!(calls.last().unwrap().starts_with("remove "), "{calls:#?}");
    assert_eq!(world.get("/system/df?type=build-cache")["BuildCacheUsage"]["TotalCount"], 0);

    // By the ID that the client has chosen.
    let response = start(&world, "buildid=mine", archive(&[("Dockerfile", dockerfile)]));
    world.pass(1.0);
    world.post("/build/cancel?id=mine");
    let error = show(&world, response).unwrap_err();
    assert!(error.ends_with("the build was canceled"), "{error}");
}

#[test]
fn cleans_up_after_a_crash() {
    let world = World::new();
    let images = world.get("/images/json").as_array().unwrap().len();
    let dockerfile = "FROM alpine:3.20.5\nRUN echo 1 | tee /1\nCOPY a /a\nRUN sleep 1000\n";
    let _response = start(&world, "t=app", archive(&[("Dockerfile", dockerfile), ("a", "a")]));
    world.pass(1.0);
    let runtime = world.simulation.runtime();
    let count = |name: &str| runtime.calls().iter().filter(|it| it.starts_with(name)).count();
    let (created, removed) = (count("create "), count("remove "));
    assert!(created > removed);

    let world = world.restart();
    world.pass(1.0);
    let runtime = world.simulation.runtime();
    let calls = runtime.calls();
    let removed = calls.iter().filter(|call| call.starts_with("remove ")).count();
    assert!(removed > 0, "{calls:#?}");
    assert_eq!(world.get("/images/json").as_array().unwrap().len(), images);
    // The steps that were done count.
    let usage = world.get("/system/df?type=build-cache")["BuildCacheUsage"].clone();
    assert_eq!(usage["TotalCount"], 2, "{usage}");
}

#[test]
fn prunes_the_cache() {
    let world = World::new();
    let files = [("Dockerfile", DOCKERFILE), ("src/", ""), ("src/a.txt", "one\n")];
    build(&world, &files).unwrap();
    let usage = || world.get("/system/df?type=build-cache&verbose=1")["BuildCacheUsage"].clone();
    let items = usage()["Items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["Description"], "[2/4] RUN echo hello | tee /greeting");
    assert_eq!(items[1]["Parents"], json!([items[0]["ID"]]));
    assert!(items.iter().all(|item| item["Shared"] == true && item["InUse"] == false));
    assert_eq!(usage()["TotalSize"], 0, "it is a part of the image");

    // Whatever an image has takes no room.
    let prune =
        |parameters: &str| world.call("POST", &format!("/build/prune?{parameters}"), Value::Null).1;
    assert_eq!(prune(""), json!({ "CachesDeleted": null, "SpaceReclaimed": 0 }));
    world.call("DELETE", "/images/app", Value::Null);
    assert!(usage()["TotalSize"].as_u64().unwrap() > 0);
    let pruned = prune("");
    assert_eq!(pruned["CachesDeleted"].as_array().unwrap().len(), 3, "{pruned}");
    assert!(pruned["SpaceReclaimed"].as_u64().unwrap() > 0);
    assert_eq!(usage()["TotalCount"], 0);

    // The last step goes first.
    build(&world, &files).unwrap();
    world.call("DELETE", "/images/app", Value::Null);
    let all = usage()["TotalSize"].as_u64().unwrap();
    let pruned = prune(&format!("keep-storage={}", all - 1));
    assert_eq!(pruned["CachesDeleted"].as_array().unwrap().len(), 1, "{pruned}");
    let output = build(&world, &files).unwrap();
    assert_eq!(output.matches("Using cache").count(), 2, "{output}");

    let pruned = prune("all=1");
    assert_eq!(pruned["CachesDeleted"].as_array().unwrap().len(), 3, "{pruned}");
    assert_eq!(run_app(&world, "cat /app/a.txt"), "out: one\n", "the image keeps its files");
}

#[test]
fn downloads_files() {
    let world = World::new();
    let runtime = world.simulation.runtime();
    let asked = || {
        let calls = runtime.calls().into_iter();
        calls.filter(|call| call.contains("http")).collect::<Vec<_>>().join(", ")
    };
    let url = "https://example.com/a%20b.txt?x=1";
    let dockerfile = format!("FROM alpine:3.20.5\nADD {url} /got/\nRUN echo done\n");
    let files = [("Dockerfile", dockerfile.as_str())];

    runtime.publish(url, Some("one"), "1");
    build(&world, &files).unwrap();
    assert_eq!(run_app(&world, "cat '/got/a b.txt'"), "out: 1");
    assert_eq!(asked(), format!("GET {url}"));
    let layers = world.get("/images/app/json")["RootFS"]["Layers"].clone();
    // The server says that nothing has changed.
    let output = build(&world, &files).unwrap();
    assert_eq!(output.matches(" ---> Using cache\n").count(), 2, "{output}");
    assert_eq!(asked(), format!("GET {url}, HEAD {url}"));
    // Now it has something else.
    runtime.publish(url, Some("two"), "2");
    build(&world, &files).unwrap();
    assert_eq!(run_app(&world, "cat '/got/a b.txt'"), "out: 2");
    assert_ne!(world.get("/images/app/json")["RootFS"]["Layers"], layers);
    // Not every server says anything. The same contents are still the same step.
    runtime.publish(url, None, "2");
    let output = build(&world, &files).unwrap();
    assert_eq!(output.matches(" ---> Using cache\n").count(), 2, "{output}");

    // The digest of "2". With it, nobody has to ask the server.
    let sum = "sha256:d4735e3a265e16eee03f59718b9b5d03019c07d8b6c51f90da3a666eec13ab35";
    let before = asked();
    let dockerfile = format!("FROM alpine:3.20.5\nADD --checksum={sum} --chmod=644 {url} /two\n");
    let files = [("Dockerfile", dockerfile.as_str())];
    build(&world, &files).unwrap();
    assert_eq!(run_app(&world, "cat /two"), "out: 2");
    build(&world, &files).unwrap();
    assert_eq!(asked(), before, "it is the file that is already here");

    let wrong = sum.replace("d47", "000");
    let dockerfile = format!("FROM alpine:3.20.5\nADD --checksum={wrong} {url} /two\n");
    let error = build(&world, &[("Dockerfile", &dockerfile)]).unwrap_err();
    assert!(error.contains(&format!("digest mismatch {sum}: {wrong}")), "{error}");
    let dockerfile = "FROM alpine:3.20.5\nADD https://example.com/nothing /\n";
    let error = build(&world, &[("Dockerfile", dockerfile)]).unwrap_err();
    assert!(error.contains("https://example.com/nothing: invalid response status 404"), "{error}");
}

#[test]
fn a_layer_that_several_steps_have_counts_once() {
    let world = World::new();
    let file = "FROM alpine:3.20.5\nRUN echo hi | tee /a\nRUN true\nRUN true && true\n";
    build(&world, &[("Dockerfile", file)]).unwrap();
    let kept: wci_api::kept::Kept = serde_json::from_value(world.get("/cauldron/v1/kept")).unwrap();
    let is_build = |it: &&wci_api::kept::KeptThing| it.kind == wci_api::kept::KeptKind::Build;
    let steps: Vec<_> = kept.things.iter().filter(is_build).collect();
    assert_eq!(steps.len(), 3, "{kept:#?}");
    let app = kept.things.iter().find(|it| it.names.iter().any(|name| name == "app:latest"));
    assert_eq!(app.unwrap().returns, wci_api::kept::Returns::Build);

    // Without the image, the cache is all that has the layers.
    world.call("DELETE", "/images/app", Value::Null);
    let usage = world.get("/system/df?type=build-cache")["BuildCacheUsage"].clone();
    let layers = |it: &wci_api::kept::KeptThing| it.layers.clone();
    let mut own: Vec<_> = steps.iter().flat_map(|it| layers(it)).collect();
    own.sort();
    own.dedup();
    let size = |digest: &String| kept.layers.iter().find(|it| it.digest == *digest).unwrap().size;
    let expected: u64 = own.iter().map(size).sum();
    assert_eq!(usage["TotalSize"], expected);
    let (_, pruned) = world.call("POST", "/build/prune?all=1", Value::Null);
    assert_eq!(pruned["SpaceReclaimed"], expected);
}

#[test]
fn a_base_image_can_be_for_the_other_processor_that_the_machine_runs() {
    let simulation = Simulation::new();
    simulation.runtime().set_platforms(&["linux/arm64", "linux/amd64"]);
    let world = World::in_simulation(simulation);
    // There is no other one, and nobody has asked for one.
    let text = "FROM alpine:3.20.5\nCOPY note /\nRUN cat /note\nFROM alpine:3.20.5\nCOPY --from=0 /note /\n";
    let shown = build(&world, &[("Dockerfile", text), ("note", "made\n")]).unwrap();
    assert!(!shown.contains("InvalidBaseImagePlatform"), "{shown}");
    assert_eq!(world.get("/images/app/json")["Architecture"], "amd64");
    assert_eq!(run_app(&world, "cat /note"), "out: made\n");
    // Whoever asks for one gets that, or nothing.
    let text = "FROM --platform=linux/arm64 alpine:3.20.5\n";
    let error = build(&world, &[("Dockerfile", text)]).unwrap_err();
    assert!(error.contains("no matching manifest for linux/arm64"), "{error}");
}

#[test]
fn updated_image_keeps_cache_for_copy_and_partial_mount() {
    let world = World::new();
    let make = |other: &str| {
        let text = format!(
            "FROM alpine:3.20.5\nRUN mkdir /tool && echo same | tee /tool/a && echo {other} | tee /other\n"
        );
        show(&world, start(&world, "t=tools", archive(&[("Dockerfile", &text)]))).unwrap();
    };

    let copy = "FROM alpine:3.20.5\nCOPY --from=tools /tool /tool\nRUN echo expensive | tee /x\n";
    make("one");
    build(&world, &[("Dockerfile", copy)]).unwrap();
    make("two");
    let shown = build(&world, &[("Dockerfile", copy)]).unwrap();
    assert_eq!(shown.matches("Using cache").count(), 2, "{shown}");

    let mount = "FROM alpine:3.20.5\nRUN --mount=from=tools,source=/tool,target=/from cat /from/a | tee /x\n";
    make("three");
    build(&world, &[("Dockerfile", mount)]).unwrap();
    make("four");
    let shown = build(&world, &[("Dockerfile", mount)]).unwrap();
    assert_eq!(shown.matches("Using cache").count(), 1, "{shown}");

    let missing =
        "FROM alpine:3.20.5\nRUN --mount=from=tools,source=/no/such,target=/from ls /from\n";
    let error = build(&world, &[("Dockerfile", missing)]).unwrap_err();
    assert!(error.contains("failed to calculate checksum: \"/no/such\": not found"), "{error}");
}
