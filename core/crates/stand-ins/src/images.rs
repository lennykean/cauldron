use crate::files::{Layers, Shelf};
use crate::runtime::in_pieces;
use futures::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::Duration;
use wci_core::host::{
    Artifact, Bytes, Clock, FoundImage, Image, ImageError, ImageStore, Layer, LoginCheck, Look,
    PullProgress, PullRequest, PullStep, PushProgress, PushRequest, PushStep, Pushed,
};
use wci_core::tar::{END, Entry, fill_up, header};

/// Pretends to download images. It knows a few small ones, and none of them has files. `alpine` and
/// `busybox:1.36.1-uclibc` have the same IDs and settings as in Docker, so that the answers can be
/// compared. The others are made up. Images that somebody makes do have files.
pub struct StandInImages<C> {
    clock: C,
    shelf: Shelf,
    images: RefCell<Vec<Image>>,
    /// The archives that somebody has added.
    layers: RefCell<BTreeMap<String, Rc<Vec<u8>>>>,
    /// The layers that the registry has got from here.
    pushed: RefCell<BTreeSet<String>>,
    is_offline: Cell<bool>,
}

/// Whether the password is right.
fn is_accepted(login: &str) -> bool {
    let login = wci_api::base64::decode(login).unwrap_or_default();
    let login: Value = serde_json::from_slice(&login).unwrap_or_default();
    login["password"] == "secret"
}

#[derive(Clone, Copy)]
struct Known {
    name: &'static str,
    digest: &'static str,
    id: &'static str,
    layer: &'static str,
    /// The size of the download.
    compressed: u64,
    size: u64,
    config: fn() -> Value,
}

/// All images are made for this one.
pub(crate) const PLATFORM: &str = "linux/amd64";

const PATH: &str = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

fn known() -> [Known; 8] {
    [
        Known {
            name: "docker.io/library/alpine:3.20.5",
            digest: "sha256:31687a2fdd021f85955bf2d0c2682e9c0949827560e1db546358ea094f740f12",
            id: "sha256:e29df9b510ff9f27454808bb092413353f812683d0ff9d628546e6470faac198",
            layer: "sha256:ce5a8cde9eeef09160653b9c3d14f0c1c0e2900033476a5f2a9fc950161c0eb2",
            compressed: 3_630_321,
            size: 7_800_264,
            config: || {
                json!({
                    "architecture": "amd64",
                    "os": "linux",
                    "created": "2025-01-08T12:08:14Z",
                    "config": { "Env": [PATH], "Cmd": ["/bin/sh"], "WorkingDir": "/" },
                    "history": [{ "comment": "buildkit.dockerfile.v0" }],
                })
            },
        },
        Known {
            name: "docker.io/library/busybox:1.36.1-musl",
            digest: "sha256:3c6ae8008e2c2eedd141725c30b20d9c36b026eb796688f88205845ef17aa213",
            id: "sha256:df1ba4a6ab4ea6eb4b8a3a2c7ab5ec3a7b4c1a6b5c6b9f4a4c2f1d8e7b6a5940",
            layer: "sha256:9e1e0a2c5b8d7f6a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2",
            compressed: 859_143,
            size: 1_455_514,
            config: busybox,
        },
        Known {
            name: "docker.io/library/busybox:1.36.1-uclibc",
            digest: "sha256:0872fb3a7632ba9d0ae46a8e832a62b30ce83a6f220b8bb52903d9cf477dabe3",
            id: "sha256:8a0c41bbe6af66789973033222a24b58f804ced733112162447a96c503846850",
            layer: "sha256:b29d3669ae4f54e72b0d376a6aec075ba7510d36a9781200bdc2eb0cfbc603b4",
            compressed: 755_327,
            size: 1_227_533,
            config: busybox,
        },
        // Those that dev environments use if a project does not say anything else.
        Known {
            name: "docker.io/alpine/git:latest",
            digest: "sha256:4444444444444444444444444444444444444444444444444444444444444444",
            id: "sha256:5555555555555555555555555555555555555555555555555555555555555555",
            layer: "sha256:6666666666666666666666666666666666666666666666666666666666666666",
            compressed: 1000,
            size: 2000,
            config: || settings(json!({ "Entrypoint": ["git"], "WorkingDir": "/git" })),
        },
        Known {
            name: "docker.io/library/node:lts-slim",
            digest: "sha256:7777777777777777777777777777777777777777777777777777777777777777",
            id: "sha256:8888888888888888888888888888888888888888888888888888888888888888",
            layer: "sha256:9999999999999999999999999999999999999999999999999999999999999999",
            compressed: 1000,
            size: 2000,
            config: || settings(json!({ "Env": [PATH, "NODE_VERSION=24.0.0"] })),
        },
        Known {
            name: "docker.io/library/debian:stable-slim",
            digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            id: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            layer: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            compressed: 1000,
            size: 2000,
            config: || settings(json!({ "Env": [PATH] })),
        },
        // The real one is in cli/terminal, and comes with the machine.
        Known {
            name: "docker.io/cauldron/terminal:latest",
            digest: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            id: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            layer: "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
            compressed: 1_000_000,
            size: 2_000_000,
            config: || {
                json!({
                    "architecture": "amd64",
                    "os": "linux",
                    "created": "2026-12-24T00:00:00Z",
                    "config": {
                        "Env": [PATH, "TERM=xterm-256color"],
                        "Cmd": ["/bin/sh", "-l"],
                        "WorkingDir": "/root",
                        "Volumes": { "/root": {} },
                        "Labels": { "cauldron.own": "cauldron/terminal" },
                    },
                })
            },
        },
        // Has every setting that a container can take over from its image.
        Known {
            name: "docker.io/cauldron/everything:1",
            digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
            id: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
            layer: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
            compressed: 1000,
            size: 2000,
            config: || {
                json!({
                    "architecture": "amd64",
                    "os": "linux",
                    "created": "2026-01-01T00:00:00Z",
                    "config": {
                        "Env": [PATH, "FROM_IMAGE=yes"],
                        "Entrypoint": ["sh", "-c"],
                        "Cmd": ["sleep 60"],
                        "WorkingDir": "/work",
                        "User": "app",
                        "ExposedPorts": { "80/tcp": {} },
                        "Volumes": { "/data": {} },
                        "Labels": { "from": "image" },
                        "StopSignal": "SIGQUIT",
                        "Healthcheck": { "Test": ["CMD", "test", "-f", "/healthy"] },
                    },
                })
            },
        },
    ]
}

fn settings(config: Value) -> Value {
    json!({
        "architecture": "amd64",
        "os": "linux",
        "created": "2026-01-01T00:00:00Z",
        "config": config,
    })
}

fn busybox() -> Value {
    json!({
        "architecture": "amd64",
        "os": "linux",
        "created": "2023-05-18T22:34:17Z",
        "config": { "Env": [PATH], "Cmd": ["sh"] },
    })
}

impl Known {
    fn image(&self) -> Image {
        let mut config = (self.config)();
        config["rootfs"] = json!({ "type": "layers", "diff_ids": [self.layer] });
        let repository = self.name.split_once(':').map_or(self.name, |(name, _)| name);
        Image {
            id: self.id.into(),
            names: vec![self.name.into()],
            digests: vec![format!("{repository}@{}", self.digest)],
            layers: vec![Layer { digest: self.layer.into(), size: self.size }],
            config: config.to_string(),
            is_damaged: false,
        }
    }
}

impl<C: Clock> StandInImages<C> {
    /// `present` are the images that are already there. The files of new ones go to the `shelf`.
    pub fn new(clock: C, shelf: Shelf, present: &[&str]) -> Self {
        let known = known();
        let images = known.iter().filter(|it| present.contains(&it.name)).map(Known::image);
        let images = RefCell::new(images.collect());
        let (layers, pushed, is_offline) = Default::default();
        StandInImages { clock, shelf, images, layers, pushed, is_offline }
    }

    /// Every image loses a part. The engine finds that out with its next start.
    pub fn damage(&self) {
        self.images.borrow_mut().iter_mut().for_each(|image| image.is_damaged = true);
    }

    /// Whether the registry can be reached, for what is missing.
    pub fn set_offline(&self, is_offline: bool) {
        self.is_offline.set(is_offline);
    }

    fn name(&self, id: &str, name: Option<&str>) -> Result<Image, ImageError> {
        let mut images = self.images.borrow_mut();
        if let Some(name) = name {
            images.iter_mut().for_each(|image| image.names.retain(|other| other != name));
        }
        let image = images.iter_mut().find(|image| image.id == id);
        let image = image.ok_or_else(|| ImageError::NotFound(format!("No such image: {id}")))?;
        image.names.extend(name.map(str::to_owned));
        Ok(image.clone())
    }

    /// This registry only has images for people with the password `secret`, and only `acme/app:1`.
    fn at_work(&self, name: &str, login: &Option<String>) -> Result<Known, ImageError> {
        if !is_accepted(login.as_deref().unwrap_or_default()) {
            return Err(ImageError::Denied("pull access denied for registry.test/acme/app".into()));
        }
        let known = known().into_iter().next().filter(|_| name == "registry.test/acme/app:1");
        known.ok_or_else(|| ImageError::NotFound(format!("manifest for {name} not found")))
    }

    /// What the registry says about an image.
    async fn ask(&self, request: &PullRequest) -> Result<Known, ImageError> {
        self.clock.sleep(Duration::from_millis(20)).await;
        let (registry, rest) = request.name.split_once('/').unwrap_or_default();
        if registry == "registry.test" {
            return self.at_work(&request.name, &request.login);
        }
        if registry != "docker.io" {
            return Err(ImageError::Failed(format!(
                "Get \"https://{registry}/v2/\": lookup {registry}: no such host"
            )));
        }
        let known = known();
        let is_wanted = |it: &&Known| {
            let image = it.image();
            it.name == request.name || image.digests.contains(&request.name)
        };
        let Some(found) = known.iter().find(is_wanted) else {
            let repository = rest.split([':', '@']).next().unwrap_or_default();
            let exists =
                known.iter().any(|it| it.name.starts_with(&format!("docker.io/{repository}:")));
            return Err(if exists {
                ImageError::NotFound(format!("manifest for {rest} not found: manifest unknown"))
            } else {
                ImageError::Denied(format!(
                    "pull access denied for {repository}, repository does not exist or may require 'docker login'"
                ))
            });
        };
        if !request.platforms.iter().any(|platform| platform == PLATFORM) {
            let platforms = request.platforms.join(", ");
            return Err(ImageError::NotFound(format!("no matching manifest for {platforms}")));
        }
        Ok(*found)
    }
}

impl<C: Clock> ImageStore for StandInImages<C> {
    async fn list(&self) -> Result<Vec<Image>, ImageError> {
        Ok(self.images.borrow().clone())
    }

    async fn pull(
        &self,
        request: &PullRequest,
        progress: &dyn Fn(PullProgress),
    ) -> Result<Image, ImageError> {
        let found = self.ask(request).await?;
        let name = match &request.owner {
            Some(owner) => format!("{owner}!{}", request.name),
            None => request.name.clone(),
        };
        let name = Some(&*name).filter(|name| !name.contains('@'));
        let image = Image { names: Vec::new(), ..found.image() };
        if self.images.borrow().iter().any(|other| other.id == image.id) {
            return self.name(&image.id, name);
        }

        let report = |step| progress(PullProgress { layer: found.layer.into(), step });
        let (step, total) = (Duration::from_millis(20), found.compressed);
        report(PullStep::Found { size: total });
        for quarter in 1..=4 {
            self.clock.sleep(step).await;
            report(PullStep::Downloading { done: total * quarter / 4, total });
        }
        report(PullStep::Downloaded);
        self.clock.sleep(step).await;
        report(PullStep::Unpacking { done: total, total });
        report(PullStep::Finished);
        if !self.images.borrow().iter().any(|other| other.id == image.id) {
            self.images.borrow_mut().push(image.clone());
        }
        self.name(&image.id, name)
    }

    async fn look(&self, request: &PullRequest) -> Result<Look, ImageError> {
        let known = self.ask(request).await?;
        Ok(Look { config: known.image().config, download: known.compressed })
    }

    /// `hello` needs `base`, and `needy` needs `broken`, whose script fails. No script makes a folder, so
    /// `hollow` has none of those that it names, and `partly` one of two.
    async fn artifact(&self, request: &PullRequest) -> Result<Artifact, ImageError> {
        self.clock.sleep(Duration::from_millis(20)).await;
        let name = request.name.strip_prefix("features.test/");
        let about = match name {
            Some("tools/base:1") => json!({
                "id": "base",
                "containerEnv": { "BASE": "yes" },
                "capAdd": ["SYS_PTRACE"],
            }),
            Some("tools/hello:1") => json!({
                "id": "hello",
                "options": { "greeting": { "type": "string", "default": "hi" } },
                "dependsOn": { "features.test/tools/base:1": {} },
                "entrypoint": "/usr/local/share/hello.sh",
                "postCreateCommand": "echo hello feature",
            }),
            Some("tools/broken:1") => json!({ "id": "broken" }),
            Some("tools/hollow:1") => json!({
                "id": "hollow",
                "containerEnv": { "HOLLOW": "/opt/hollow", "PATH": "/opt/none/bin:${HOLLOW}:${PATH}" },
            }),
            Some("tools/partly:1") => json!({
                "id": "partly",
                "containerEnv": { "PATH": "/opt/partly/bin:/tmp:${PATH}" },
            }),
            Some("tools/needy:1") => json!({
                "id": "needy",
                "dependsOn": { "features.test/tools/broken:1": {} },
            }),
            _ => {
                let message = format!("manifest for {} not found: manifest unknown", request.name);
                return Err(ImageError::NotFound(message));
            }
        };
        let mut data = Vec::new();
        for (path, text) in
            [("./devcontainer-feature.json", about.to_string()), ("./install.sh", "echo".into())]
        {
            let size = text.len() as u64;
            data.extend(header(&Entry { path: path.into(), size, mode: 0o755, ..<_>::default() }));
            data.extend(text.into_bytes());
            data.extend(fill_up(size));
        }
        data.extend(END);
        let digest = format!("sha256:{:x}", Sha256::digest(&data));
        Ok(Artifact { digest, data: wci_api::base64::encode(&data) })
    }

    /// Only pretends to have a registry. It wants a login, and takes any.
    async fn push(
        &self,
        request: &PushRequest,
        progress: &dyn Fn(PushProgress),
    ) -> Result<Pushed, ImageError> {
        let image = self.name(&request.id, None)?;
        let (registry, rest) = request.name.split_once('/').unwrap_or_default();
        let is_at_work = registry == "registry.test";
        if registry != "docker.io" && !is_at_work {
            return Err(ImageError::Failed(format!(
                "Get \"https://{registry}/v2/\": lookup {registry}: no such host"
            )));
        }
        for layer in &image.layers {
            progress(PushProgress { layer: layer.digest.clone(), step: PushStep::Found });
        }
        let step = Duration::from_millis(20);
        self.clock.sleep(step).await;
        let login = request.login.as_deref();
        if login.is_none_or(|login| is_at_work && !is_accepted(login)) {
            return Err(ImageError::Denied(
                "push access denied, repository does not exist or may require authorization".into(),
            ));
        }
        for Layer { digest, size: total } in image.layers {
            let report = |step| progress(PushProgress { layer: digest.clone(), step });
            if self.pushed.borrow().contains(&digest) {
                report(PushStep::Exists);
                continue;
            }
            for quarter in 1..=4 {
                self.clock.sleep(step).await;
                report(PushStep::Uploading { done: total * quarter / 4, total });
            }
            report(PushStep::Finished);
            self.pushed.borrow_mut().insert(digest);
        }
        let digest = digest(format!("the manifest of {}", image.id).as_bytes());
        let repository = rest.split(':').next().unwrap_or_default();
        let name = format!("{registry}/{repository}@{digest}");
        for image in self.images.borrow_mut().iter_mut().filter(|other| other.id == request.id) {
            image.digests.retain(|other| *other != name);
            image.digests.push(name.clone());
        }
        Ok(Pushed { digest, size: 1025 })
    }

    /// Only the password `secret` is right. `ghcr.io` has a token to use instead.
    async fn check_login(&self, registry: &str, login: &str) -> Result<LoginCheck, ImageError> {
        if !is_accepted(login) {
            let reason = "unauthorized: incorrect username or password";
            return Err(ImageError::Denied(format!("Get \"https://{registry}/v2/\": {reason}")));
        }
        let identity_token = if registry == "ghcr.io" { "a-token".into() } else { String::new() };
        Ok(LoginCheck { identity_token })
    }

    async fn search(
        &self,
        registry: &str,
        term: &str,
        limit: u32,
    ) -> Result<Vec<FoundImage>, ImageError> {
        self.clock.sleep(Duration::from_millis(20)).await;
        if self.is_offline.get() || registry != "docker.io" {
            return Err(ImageError::Failed(format!("Cannot reach {registry}: no such host")));
        }
        let mut names: Vec<String> = known()
            .iter()
            .filter_map(|image| {
                let name = image.name.strip_prefix("docker.io/")?.split(':').next()?;
                Some(name.strip_prefix("library/").unwrap_or(name).to_owned())
            })
            .filter(|name| name.contains(term))
            .collect();
        names.dedup();
        names.truncate(limit as usize);
        let describe = |name: String| FoundImage {
            description: format!("The image {name}"),
            stars: 12,
            is_official: !name.contains('/'),
            name,
        };
        Ok(names.into_iter().map(describe).collect())
    }

    async fn complete(&self, id: &str) -> Result<(), ImageError> {
        if self.is_offline.get() {
            return Err(ImageError::Failed("no such host".into()));
        }
        let mut images = self.images.borrow_mut();
        images.iter_mut().filter(|it| it.id == id).for_each(|image| image.is_damaged = false);
        Ok(())
    }

    async fn untag(&self, name: &str) -> Result<(), ImageError> {
        for image in self.images.borrow_mut().iter_mut() {
            image.names.retain(|other| other != name);
            image.digests.retain(|other| other != name);
        }
        Ok(())
    }

    async fn remove(&self, id: &str) -> Result<Vec<String>, ImageError> {
        let mut images = self.images.borrow_mut();
        let Some(at) = images.iter().position(|image| image.id == id) else {
            return Ok(Vec::new());
        };
        let layers = images.remove(at).layers;
        let is_unused = |layer: &Layer| !images.iter().any(|image| image.layers.contains(layer));
        let gone: Vec<_> = layers.into_iter().filter(is_unused).map(|layer| layer.digest).collect();
        self.layers.borrow_mut().retain(|digest, _| !gone.contains(digest));
        Ok(gone)
    }

    async fn tag(&self, id: &str, name: &str) -> Result<(), ImageError> {
        self.name(id, Some(name)).map(|_| ())
    }

    async fn read_layer(&self, digest: &str) -> Result<Bytes, ImageError> {
        let layer = self.layers.borrow().get(digest).cloned();
        if layer.is_none() && !known().iter().any(|it| it.layer == digest) {
            return Err(ImageError::NotFound(format!("No such layer: {digest}")));
        }
        // The layers that come from a registry have no files here. Their digests are not right.
        Ok(in_pieces(layer.map_or(wci_core::tar::END.to_vec(), |layer| layer.to_vec())))
    }

    async fn add_layer(&self, archive: Bytes) -> Result<Layer, ImageError> {
        let mut data = Vec::new();
        let mut pieces = wci_core::compression::decompress(archive);
        while let Some(piece) = pieces.next().await {
            data.extend(piece.map_err(ImageError::Failed)?);
        }
        // Also finds out whether it is an archive.
        let mut reader = wci_core::tar::Reader::new(in_pieces(data.clone()));
        while reader.next().await.map_err(ImageError::Failed)?.is_some() {}
        let (digest, size) = (digest(&data), data.len() as u64);
        self.layers.borrow_mut().insert(digest.clone(), Rc::new(data));
        Ok(Layer { digest, size })
    }

    async fn add_image(&self, config: &str) -> Result<Image, ImageError> {
        let id = digest(config.as_bytes());
        if self.images.borrow().iter().any(|image| image.id == id) {
            return self.name(&id, None);
        }
        let file: Value = serde_json::from_str(config)
            .map_err(|error| ImageError::Failed(format!("the config is not valid: {error}")))?;
        let known = known();
        let digests = file["rootfs"]["diff_ids"].as_array().cloned().unwrap_or_default();
        let (mut layers, mut archives) = (Vec::new(), Layers::new());
        for digest in digests.iter().filter_map(Value::as_str) {
            let archive = self.layers.borrow().get(digest).cloned();
            let size = match &archive {
                Some(archive) => archive.len() as u64,
                None => {
                    known.iter().find(|it| it.layer == digest).map(|it| it.size).ok_or_else(
                        || ImageError::Failed(format!("the layer {digest} is missing")),
                    )?
                }
            };
            layers.push(Layer { digest: digest.into(), size });
            archives.extend(archive);
        }
        self.shelf.put(&id, archives);
        let (names, digests) = (Vec::new(), Vec::new());
        let image = Image { id, names, digests, layers, config: config.into(), is_damaged: false };
        self.images.borrow_mut().push(image.clone());
        Ok(image)
    }
}

fn digest(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    let digits: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256:{digits}")
}
