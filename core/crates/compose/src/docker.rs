//! A Docker that projects run on. For wci this is its own engine, and requests go there without
//! HTTP. The tests also use a real Docker.

use crate::accounts::Accounts;
use futures::channel::oneshot;
use futures::future::LocalBoxFuture;
use futures::stream::{self, LocalBoxStream, StreamExt};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::Duration;
use wci_api::build::{Build, News};
use wci_api::containers::{
    ContainerCreated, ContainerDetails, ContainerSummary, PathStat, Processes, WaitResult,
};
use wci_api::environments::Need;
use wci_api::exec::{ExecDetails, ExecOptions};
use wci_api::files::FileEntry;
use wci_api::images::{ImageDetails, ImageSummary, Progress, RemovedImage};
use wci_api::networks::NetworkDetails;
use wci_api::output::{Frames, Stream};
use wci_api::projects;
use wci_api::system::{Event, Info, Version};
use wci_api::volumes::{VolumeDetails, Volumes};
use wci_api::{Created, ErrorMessage, Time, base64};
use wci_core::host::Artifact;
use wci_core::{ApiError, Body, Request, RequestBody, Response, Watch};

pub type Result<T, E = ApiError> = std::result::Result<T, E>;

/// Everything that this crate needs from the outside.
pub trait Docker {
    /// Answers a request of Docker's API. Dropping the future or the body means that nobody wants
    /// the answer any more.
    fn request(&self, request: Request) -> LocalBoxFuture<'static, Response>;

    /// Runs a task next to everything else.
    fn spawn(&self, task: LocalBoxFuture<'static, ()>);

    fn sleep(&self, time: Duration) -> LocalBoxFuture<'static, ()>;

    fn now(&self) -> Time;

    fn random(&self, buffer: &mut [u8]);

    // --- Only wci's own engine knows who asks, and what they can use.

    /// Where something new belongs, by the ID.
    fn owner(&self) -> Option<String> {
        None
    }

    /// Whether something exists for whoever asks. `owner` is what it belongs to.
    fn sees(&self, _owner: &Option<String>) -> bool {
        true
    }

    /// Why a container could not publish a port on the PC now. `leaving` has the IDs of the
    /// containers that stop before that. Another Docker only says so when the container starts.
    fn why_port_is_taken(
        &self,
        _protocol: &str,
        _address: &str,
        _number: u16,
        _leaving: &[String],
    ) -> Option<String> {
        None
    }

    /// The same Docker for what these files ask for. Nothing if that makes no difference.
    fn for_files(&self, _files: &Owner) -> Option<Rc<dyn Docker>> {
        None
    }

    /// What the project of whoever asks needs from people, and what became of it.
    fn needs(&self) -> Vec<Need> {
        Vec::new()
    }
}

/// The requests that projects need.
#[derive(Clone)]
pub struct Client {
    docker: Rc<dyn Docker>,
    changes: Rc<Changes>,
    accounts: Rc<Accounts>,
}

/// The requests that change something right now.
#[derive(Default)]
struct Changes {
    running: Cell<usize>,
    ended: Watch,
}

/// How a container is removed. Its anonymous volumes can go with it.
#[derive(Clone, Copy, Debug, Default)]
pub struct Removal {
    pub force: bool,
    pub volumes: bool,
}

/// What happens in a Docker.
pub type Events = LocalBoxStream<'static, Result<Event>>;

/// Whose files a request is about: `container` or `volume`, and which one.
pub type Owner = (&'static str, String);

/// Which output of a container to read.
#[derive(Clone, Debug, Default)]
pub struct LogOptions {
    pub follow: bool,
    /// How many lines to start with. Nothing means all of them.
    pub tail: Option<u64>,
    pub since: Option<Time>,
    pub until: Option<Time>,
    pub timestamps: bool,
}

/// An image. Dockers that keep images for several platforms list them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Image {
    #[serde(flatten)]
    pub details: ImageDetails,
    manifests: Option<Vec<Manifest>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Manifest {
    #[serde(rename = "ID")]
    id: String,
    /// `image`, or something about one, such as an attestation.
    kind: String,
    /// Whether it is on this PC.
    available: bool,
    image_data: Option<ImageData>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct ImageData {
    platform: Platform,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct Platform {
    os: String,
    architecture: String,
    variant: String,
}

impl Image {
    fn images(&self) -> Vec<&Manifest> {
        let all = self.manifests.iter().flatten();
        all.filter(|manifest| manifest.kind == "image" && manifest.available).collect()
    }

    /// What changes when the image for this platform changes. Nothing if it is not on this PC.
    /// Without a platform, this is the one of the Docker.
    pub fn digest_for(&self, platform: &str) -> Option<String> {
        let wanted = Platform::parse(platform);
        let own = Platform {
            os: self.details.os.clone(),
            architecture: self.details.architecture.clone(),
            variant: self.details.variant.clone(),
        };
        let images = self.images();
        let fits = |manifest: &&&Manifest| {
            manifest.image_data.as_ref().is_some_and(|data| data.platform.fits(&wanted))
        };
        if let Some(manifest) = images.iter().find(fits) {
            return Some(manifest.id.clone());
        }
        if !own.fits(&wanted) {
            return None;
        }
        match images[..] {
            [] if self.manifests.as_ref().is_none_or(Vec::is_empty) => {
                Some(self.details.id.clone())
            }
            [manifest] if manifest.image_data.is_none() => Some(manifest.id.clone()),
            _ => None,
        }
    }

    /// The same for an image that does not fit the platform.
    pub fn only_digest(&self) -> String {
        match self.images()[..] {
            [manifest] => manifest.id.clone(),
            _ => self.details.id.clone(),
        }
    }
}

impl Platform {
    /// Reads `linux/arm64/v8`, or a part of it.
    fn parse(text: &str) -> Platform {
        let mut parts = text.split('/');
        let mut next = || parts.next().unwrap_or_default().to_lowercase();
        let mut platform = Platform { os: next(), architecture: next(), variant: next() };
        if platform.architecture.is_empty() && platform.os != "linux" {
            platform.architecture = std::mem::replace(&mut platform.os, "linux".into());
        }
        platform
    }

    fn fits(&self, wanted: &Platform) -> bool {
        // There are several names for the same thing.
        let normal = |platform: &Platform| {
            let architecture = match platform.architecture.as_str() {
                "x86_64" | "x86-64" => "amd64",
                "aarch64" => "arm64",
                other => other,
            };
            let variant = match (architecture, platform.variant.as_str()) {
                ("arm64", "v8" | "8") | ("amd64", "v1") => "",
                ("arm", "") => "v7",
                (_, variant) => variant,
            };
            (architecture.to_string(), variant.to_string())
        };
        self.os == wanted.os && normal(self) == normal(wanted)
    }
}

/// Pieces of output, and which stream each one belongs to.
pub type Output = LocalBoxStream<'static, Result<(Stream, Vec<u8>)>>;

impl Client {
    pub fn new(docker: Rc<dyn Docker>) -> Client {
        Client { docker, changes: Rc::default(), accounts: Rc::default() }
    }

    /// The same Docker, but with accounts for the registries that images come from.
    pub fn with_accounts(&self, accounts: Accounts) -> Client {
        Client { accounts: Rc::new(accounts), ..self.clone() }
    }

    pub fn owner(&self) -> Option<String> {
        self.docker.owner()
    }

    pub fn sees(&self, owner: &Option<String>) -> bool {
        self.docker.sees(owner)
    }

    pub fn needs(&self) -> Vec<Need> {
        self.docker.needs()
    }

    pub fn why_port_is_taken(
        &self,
        protocol: &str,
        address: &str,
        number: u16,
        leaving: &[String],
    ) -> Option<String> {
        self.docker.why_port_is_taken(protocol, address, number, leaving)
    }

    pub fn for_files(&self, files: &Owner) -> Client {
        let docker = self.docker.for_files(files).unwrap_or_else(|| self.docker.clone());
        Client { docker, ..self.clone() }
    }

    pub fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.docker.spawn(Box::pin(task));
    }

    pub fn sleep(&self, time: Duration) -> LocalBoxFuture<'static, ()> {
        self.docker.sleep(time)
    }

    pub fn now(&self) -> Time {
        self.docker.now()
    }

    /// Runs `change` to its end, even if nobody waits for it any more.
    async fn complete<T: 'static>(&self, change: impl Future<Output = T> + 'static) -> T {
        let (sender, receiver) = oneshot::channel();
        let changes = self.changes.clone();
        changes.running.set(changes.running.get() + 1);
        self.spawn(async move {
            let _ = sender.send(change.await);
            changes.running.set(changes.running.get() - 1);
            changes.ended.notify();
        });
        receiver.await.expect("a task always runs to its end")
    }

    /// Waits until everything has changed that this client has asked for.
    pub async fn settled(&self) {
        self.changes.ended.until(|| (self.changes.running.get() == 0).then_some(())).await;
    }

    /// Random hexadecimal digits, two for each byte.
    pub fn random_id(&self, bytes: usize) -> String {
        let mut buffer = vec![0; bytes];
        self.docker.random(&mut buffer);
        buffer.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    // --- Requests

    /// Sends a request. An answer that is an error becomes one.
    pub async fn send(
        &self,
        method: &str,
        path: String,
        headers: BTreeMap<String, String>,
        body: RequestBody,
    ) -> Result<Response> {
        let request = Request { method: method.into(), path, headers, body, upgrade: false };
        let response = self.docker.request(request).await;
        if response.status < 400 {
            return Ok(response);
        }
        let status = response.status;
        let body = read_all(response.body).await.unwrap_or_default();
        let message = match serde_json::from_slice::<ErrorMessage>(&body) {
            Ok(error) => error.message,
            Err(_) => String::from_utf8_lossy(&body).trim().into(),
        };
        Err(ApiError { status, message: format!("{DAEMON}{message}") })
    }

    async fn json(&self, method: &str, path: String, body: &impl Serialize) -> Result<Response> {
        let text = serde_json::to_string(body).expect("requests are always valid JSON");
        let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
        self.send(method, path, headers, text.into()).await
    }

    async fn get<T: DeserializeOwned>(&self, path: String) -> Result<T> {
        read_json(self.send("GET", path, BTreeMap::new(), "".into()).await?).await
    }

    /// Creates something.
    async fn post<T: DeserializeOwned + 'static>(&self, path: String, body: Value) -> Result<T> {
        let client = self.clone();
        self.complete(async move { read_json(client.json("POST", path, &body).await?).await }).await
    }

    /// Changes something that says no more than whether it has worked.
    async fn act(&self, method: &'static str, path: String, body: Option<Value>) -> Result<()> {
        let client = self.clone();
        self.complete(async move {
            let response = match body {
                Some(body) => client.json(method, path, &body).await?,
                None => client.send(method, path, BTreeMap::new(), "".into()).await?,
            };
            read_all(response.body).await.map(drop)
        })
        .await
    }

    // --- Containers

    pub async fn containers(
        &self,
        filters: &[(&str, String)],
        all: bool,
    ) -> Result<Vec<ContainerSummary>> {
        let query = query(&[("all", flag(all)), ("filters", labels(filters))]);
        self.get(format!("/containers/json{query}")).await
    }

    pub async fn container(&self, id: &str) -> Result<ContainerDetails> {
        self.get(format!("/containers/{}/json", encode(id))).await
    }

    pub async fn create_container(
        &self,
        name: &str,
        platform: &str,
        settings: &Value,
    ) -> Result<ContainerCreated> {
        let query = query(&[("name", name.into()), ("platform", platform.into())]);
        self.post(format!("/containers/create{query}"), settings.clone()).await
    }

    /// Returns what people should know, although it runs.
    pub async fn start(&self, id: &str) -> Result<Vec<String>> {
        let (client, path) = (self.clone(), format!("/containers/{id}/start"));
        self.complete(async move {
            let response = client.send("POST", path, BTreeMap::new(), "".into()).await?;
            let warnings = response.warnings();
            read_all(response.body).await.map(|_| warnings)
        })
        .await
    }

    /// `timeout` is in seconds. Without it, the container's own one counts.
    pub async fn stop(&self, id: &str, timeout: Option<i64>) -> Result<()> {
        self.act("POST", format!("/containers/{id}/stop{}", query(&[("t", number(timeout))])), None)
            .await
    }

    pub async fn restart(&self, id: &str, timeout: Option<i64>) -> Result<()> {
        self.act(
            "POST",
            format!("/containers/{id}/restart{}", query(&[("t", number(timeout))])),
            None,
        )
        .await
    }

    pub async fn kill(&self, id: &str, signal: &str) -> Result<()> {
        self.act(
            "POST",
            format!("/containers/{id}/kill{}", query(&[("signal", signal.into())])),
            None,
        )
        .await
    }

    pub async fn pause(&self, id: &str) -> Result<()> {
        self.act("POST", format!("/containers/{id}/pause"), None).await
    }

    pub async fn unpause(&self, id: &str) -> Result<()> {
        self.act("POST", format!("/containers/{id}/unpause"), None).await
    }

    pub async fn rename(&self, id: &str, name: &str) -> Result<()> {
        self.act(
            "POST",
            format!("/containers/{id}/rename{}", query(&[("name", name.into())])),
            None,
        )
        .await
    }

    pub async fn remove(&self, id: &str, how: Removal) -> Result<()> {
        let query = query(&[("force", flag(how.force)), ("v", flag(how.volumes))]);
        self.act("DELETE", format!("/containers/{id}{query}"), None).await
    }

    /// Removes a container, whatever it does. If somebody else removes it already, this waits for
    /// them: what comes next, such as its volumes, needs it to be gone.
    pub async fn clear(&self, id: &str) -> Result<()> {
        let Err(error) = self.remove(id, Removal { force: true, volumes: true }).await else {
            return Ok(());
        };
        if is_missing(&error) {
            return Ok(());
        }
        // Docker has no other sign for it.
        if !is_conflict(&error) || !error.message.ends_with("is already in progress") {
            return Err(error);
        }
        let end = match self.wait(id, "removed").await {
            Ok(end) => end.await,
            Err(error) => Err(error),
        };
        match end {
            Ok(WaitResult { error: Some(_), .. }) => Err(error),
            Err(other) if !is_missing(&other) => Err(other),
            _ => Ok(()),
        }
    }

    pub async fn processes(&self, id: &str) -> Result<Processes> {
        self.get(format!("/containers/{id}/top")).await
    }

    /// Waits until a container has ended. The first answer says that the Docker watches it. With
    /// the condition `next-exit`, the container can start after that.
    pub async fn wait(
        &self,
        id: &str,
        condition: &str,
    ) -> Result<impl Future<Output = Result<WaitResult>> + 'static> {
        let path = format!("/containers/{id}/wait{}", query(&[("condition", condition.into())]));
        Ok(read_json(self.send("POST", path, BTreeMap::new(), "".into()).await?))
    }

    /// The output of a container, which has to say whether it has a terminal.
    pub async fn logs(&self, id: &str, has_terminal: bool, options: &LogOptions) -> Result<Output> {
        let query = query(&[
            ("stdout", flag(true)),
            ("stderr", flag(true)),
            ("follow", flag(options.follow)),
            ("timestamps", flag(options.timestamps)),
            ("tail", options.tail.map_or("all".into(), |tail| tail.to_string())),
            ("since", time(options.since)),
            ("until", time(options.until)),
        ]);
        let path = format!("/containers/{id}/logs{query}");
        let response = self.send("GET", path, BTreeMap::new(), "".into()).await?;
        Ok(output(response.body, has_terminal))
    }

    /// What is at a path in a container.
    pub async fn stat(&self, id: &str, path: &str) -> Result<PathStat> {
        let path = format!("/containers/{}/archive{}", encode(id), query(&[("path", path.into())]));
        let response = self.send("HEAD", path, BTreeMap::new(), "".into()).await?;
        let header = response.headers.get("x-docker-container-path-stat");
        header
            .and_then(|text| base64::decode(text))
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| ApiError::internal("Docker did not say what is at this path"))
    }

    /// A file or a folder of a container as a tar archive.
    pub async fn read_archive(&self, id: &str, path: &str) -> Result<Body> {
        let path = format!("/containers/{}/archive{}", encode(id), query(&[("path", path.into())]));
        Ok(self.send("GET", path, BTreeMap::new(), "".into()).await?.body)
    }

    /// Unpacks a tar archive into a folder of a container.
    pub async fn write_archive(
        &self,
        id: &str,
        folder: &str,
        archive: RequestBody,
        keeps_owner: bool,
    ) -> Result<()> {
        let query = query(&[
            ("path", folder.into()),
            ("noOverwriteDirNonDir", flag(true)),
            ("copyUIDGID", flag(keeps_owner)),
        ]);
        let headers = BTreeMap::from([("content-type".into(), "application/x-tar".into())]);
        let path = format!("/containers/{}/archive{query}", encode(id));
        let response = self.send("PUT", path, headers, archive).await?;
        read_all(response.body).await.map(drop)
    }

    // --- Programs in containers

    pub async fn create_exec(&self, container: &str, options: &ExecOptions) -> Result<String> {
        let options = serde_json::to_value(options).expect("requests are always valid JSON");
        let created: Created = self.post(format!("/containers/{container}/exec"), options).await?;
        Ok(created.id)
    }

    /// Starts a program, and returns its output.
    pub async fn start_exec(&self, id: &str, has_terminal: bool) -> Result<Output> {
        let options = json!({"Detach": false, "Tty": has_terminal});
        let response = self.json("POST", format!("/exec/{id}/start"), &options).await?;
        Ok(output(response.body, has_terminal))
    }

    pub async fn start_exec_detached(&self, id: &str) -> Result<()> {
        let options = json!({"Detach": true, "Tty": false});
        self.act("POST", format!("/exec/{id}/start"), Some(options)).await
    }

    pub async fn exec(&self, id: &str) -> Result<ExecDetails> {
        self.get(format!("/exec/{id}/json")).await
    }

    // --- Networks and volumes

    pub async fn networks(&self, filters: Value) -> Result<Vec<NetworkDetails>> {
        self.get(format!("/networks{}", query(&[("filters", filters.to_string())]))).await
    }

    pub async fn network(&self, name: &str) -> Result<NetworkDetails> {
        self.get(format!("/networks/{}", encode(name))).await
    }

    pub async fn create_network(&self, settings: &Value) -> Result<Created> {
        self.post("/networks/create".into(), settings.clone()).await
    }

    pub async fn remove_network(&self, name: &str) -> Result<()> {
        self.act("DELETE", format!("/networks/{}", encode(name)), None).await
    }

    /// With `aliases`, the others in the network also find it by these names.
    pub async fn connect(&self, network: &str, container: &str, aliases: &[String]) -> Result<()> {
        let body = json!({"Container": container, "EndpointConfig": {"Aliases": aliases}});
        self.act("POST", format!("/networks/{}/connect", encode(network)), Some(body)).await
    }

    pub async fn disconnect(&self, network: &str, container: &str) -> Result<()> {
        let body = json!({"Container": container, "Force": true});
        self.act("POST", format!("/networks/{}/disconnect", encode(network)), Some(body)).await
    }

    pub async fn volumes(&self, filters: &[(&str, String)]) -> Result<Vec<VolumeDetails>> {
        let volumes: Volumes =
            self.get(format!("/volumes{}", query(&[("filters", labels(filters))]))).await?;
        Ok(volumes.volumes)
    }

    pub async fn volume(&self, name: &str) -> Result<VolumeDetails> {
        self.get(format!("/volumes/{}", encode(name))).await
    }

    pub async fn create_volume(&self, settings: &Value) -> Result<VolumeDetails> {
        self.post("/volumes/create".into(), settings.clone()).await
    }

    pub async fn remove_volume(&self, name: &str) -> Result<()> {
        self.act("DELETE", format!("/volumes/{}?force=1", encode(name)), None).await
    }

    // --- Files. Only wci has these requests.

    /// What is in a folder.
    pub async fn folder(&self, owner: &Owner, path: &str) -> Result<Vec<FileEntry>> {
        let query = query(&[(owner.0, owner.1.clone()), ("path", path.into())]);
        self.get(format!("/cauldron/v1/files{query}")).await
    }

    /// A file that is not longer than [`LONGEST_FILE`].
    pub async fn file(&self, owner: &Owner, path: &str) -> Result<Vec<u8>> {
        let query = query(&[(owner.0, owner.1.clone()), ("path", path.into())]);
        let path = format!("/cauldron/v1/files/content{query}");
        let response = self.send("GET", path, BTreeMap::new(), "".into()).await?;
        read_until(response.body, LONGEST_FILE).await
    }

    /// Writes a whole file. Its folder has to be there.
    pub async fn write_file(&self, owner: &Owner, path: &str, text: String) -> Result<()> {
        let query = query(&[(owner.0, owner.1.clone()), ("path", path.into())]);
        let path = format!("/cauldron/v1/files/content{query}");
        let response = self.send("POST", path, BTreeMap::new(), text.into()).await?;
        read_all(response.body).await.map(drop)
    }

    // --- Operations of wci, such as `projects/up`. They go on without the one who has started them.

    /// Starts one, and returns what happens in it. The first event has its ID.
    pub async fn operate(
        &self,
        path: &str,
        body: &impl Serialize,
    ) -> Result<LocalBoxStream<'static, Result<projects::Event>>> {
        let text = serde_json::to_string(body).expect("requests are always valid JSON");
        let mut headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
        headers.extend(self.accounts.all().map(|accounts| ("x-registry-config".into(), accounts)));
        let response =
            self.send("POST", format!("/cauldron/v1/{path}"), headers, text.into()).await?;
        Ok(json_lines(response.body))
    }

    /// As Ctrl+C does. `path` is `projects` or `environments`.
    pub async fn interrupt(&self, path: &str, operation: &str) -> Result<()> {
        let path = format!("/cauldron/v1/{path}/operations/{operation}/interrupt");
        self.act("POST", path, None).await
    }

    // --- Images

    pub async fn images(&self, filters: Value) -> Result<Vec<ImageSummary>> {
        self.get(format!("/images/json{}", query(&[("filters", filters.to_string())]))).await
    }

    pub async fn image(&self, name: &str) -> Result<Image> {
        self.get(format!("/images/{}/json?manifests=1", encode_path(name))).await
    }

    /// Ask the engine to match the platform as it does for container creation.
    /// Image inspection takes a JSON object instead of the platform string and excludes manifests.
    pub async fn image_for(&self, name: &str, platform: &str) -> Result<Image> {
        if platform.is_empty() {
            return self.image(name).await;
        }
        let (os, rest) = platform.split_once('/').unwrap_or(("linux", platform));
        let (architecture, variant) = rest.split_once('/').unwrap_or((rest, ""));
        if os.is_empty() || architecture.is_empty() || variant.contains('/') {
            return Err(failure("Invalid image platform."));
        }
        let wanted = json!({ "os": os, "architecture": architecture, "variant": variant });
        let query = query(&[("platform", wanted.to_string())]);
        self.get(format!("/images/{}/json{query}", encode_path(name))).await
    }

    /// Downloads an image. The lines say how far it is.
    pub async fn pull(
        &self,
        repository: &str,
        tag: &str,
        platform: &str,
    ) -> Result<LocalBoxStream<'static, Result<Progress>>> {
        let query = query(&[
            ("fromImage", repository.into()),
            ("tag", tag.into()),
            ("platform", platform.into()),
        ]);
        let path = format!("/images/create{query}");
        let response = self.send("POST", path, self.account_for(repository), "".into()).await?;
        Ok(json_lines(response.body))
    }

    /// Builds an image. Dropping the news ends that. Only wci has this request.
    pub async fn build(&self, build: &Build) -> Result<LocalBoxStream<'static, Result<News>>> {
        let text = serde_json::to_string(build).expect("requests are always valid JSON");
        let mut headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
        headers.extend(self.accounts.all().map(|all| ("x-registry-config".into(), all)));
        let path = "/cauldron/v1/build".into();
        Ok(json_lines(self.send("POST", path, headers, text.into()).await?.body))
    }

    /// Something in a registry that is no image, with its archive.
    pub async fn artifact(&self, name: &str) -> Result<Artifact> {
        self.get(format!("/cauldron/v1/artifact?name={}", encode(name))).await
    }

    /// What the name of an image stands for in its registry.
    pub async fn digest(&self, name: &str) -> Result<String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "PascalCase")]
        struct Distribution {
            descriptor: Descriptor,
        }
        #[derive(Deserialize)]
        struct Descriptor {
            digest: String,
        }
        let path = format!("/distribution/{}/json", encode_path(name));
        let response = self.send("GET", path, self.account_for(name), "".into()).await?;
        Ok(read_json::<Distribution>(response).await?.descriptor.digest)
    }

    fn account_for(&self, image: &str) -> BTreeMap<String, String> {
        let account = self.accounts.for_image(image);
        account.map(|account| ("x-registry-auth".into(), account)).into_iter().collect()
    }

    pub async fn remove_image(&self, name: &str, force: bool) -> Result<Vec<RemovedImage>> {
        let path = format!("/images/{}{}", encode_path(name), query(&[("force", flag(force))]));
        let client = self.clone();
        self.complete(async move {
            read_json(client.send("DELETE", path, BTreeMap::new(), "".into()).await?).await
        })
        .await
    }

    // --- The Docker itself

    /// Its clock can differ from ours.
    pub async fn time(&self) -> Result<Time> {
        let info: Info = self.get("/info".into()).await?;
        Time::parse_date(&info.system_time).ok_or_else(|| {
            ApiError::internal(format!("{:?} is not the time of a Docker", info.system_time))
        })
    }

    pub async fn version(&self) -> Result<Version> {
        self.get("/version".into()).await
    }

    /// The newest version of the API that the Docker speaks, such as 1 and 53.
    pub async fn api_version(&self) -> Result<(u32, u32)> {
        let version = self.version().await?.api_version;
        let parts = version
            .split_once('.')
            .and_then(|(major, minor)| Some((major.parse().ok()?, minor.parse().ok()?)));
        parts.ok_or_else(|| ApiError::internal(format!("{version:?} is no version of an API")))
    }

    /// What happens to everything that fits the filters, from now on or from `since`.
    pub async fn events(
        &self,
        filters: Value,
        since: Option<Time>,
        until: Option<Time>,
    ) -> Result<Events> {
        let query = query(&[
            ("since", time(since)),
            ("until", time(until)),
            ("filters", filters.to_string()),
        ]);
        let path = format!("/events{query}");
        let response = self.send("GET", path, BTreeMap::new(), "".into()).await?;
        Ok(json_lines(response.body))
    }
}

/// Whether something is not there.
pub fn is_missing(error: &ApiError) -> bool {
    error.status == 404
}

/// Whether something is in a state that does not allow this.
pub fn is_conflict(error: &ApiError) -> bool {
    error.status == 409
}

/// What the `docker` command writes before the reason of a refusal.
const DAEMON: &str = "Error response from daemon: ";

/// Why the Docker has refused a request, without who says it.
pub fn cause(error: &ApiError) -> &str {
    error.message.strip_prefix(DAEMON).unwrap_or(&error.message)
}

/// Why something failed that has nothing to do with a request.
pub fn failure(message: impl Into<String>) -> ApiError {
    ApiError::invalid(message)
}

impl From<crate::Problems> for ApiError {
    fn from(problems: crate::Problems) -> ApiError {
        failure(problems.to_string())
    }
}

// --- Bodies

/// The files of projects are texts. Images and volumes can have much longer ones.
const LONGEST_FILE: usize = 16 << 20;

/// Only for what comes from Docker itself.
pub async fn read_all(body: Body) -> Result<Vec<u8>> {
    read_until(body, usize::MAX).await
}

/// Reads a body that somebody else can make as long as they want.
async fn read_until(mut body: Body, longest: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(piece) = body.next().await {
        bytes.extend(piece.map_err(ApiError::internal)?);
        if bytes.len() > longest {
            return Err(failure("the file is too large"));
        }
    }
    Ok(bytes)
}

async fn read_json<T: DeserializeOwned>(response: Response) -> Result<T> {
    let bytes = read_all(response.body).await?;
    serde_json::from_slice(&bytes)
        .map_err(|error| ApiError::internal(format!("Docker's answer makes no sense: {error}")))
}

/// The lines of a body, wherever it was cut.
fn lines(body: Body) -> LocalBoxStream<'static, Result<Vec<u8>>> {
    stream::unfold((body, Vec::new(), false), |(mut body, mut waiting, mut has_ended)| async move {
        loop {
            if let Some(end) = waiting.iter().position(|byte| *byte == b'\n') {
                let rest = waiting.split_off(end + 1);
                waiting.pop();
                return Some((Ok(waiting), (body, rest, has_ended)));
            }
            if has_ended {
                let last = std::mem::take(&mut waiting);
                return (!last.is_empty()).then_some((Ok(last), (body, waiting, true)));
            }
            match body.next().await {
                Some(Ok(piece)) => waiting.extend(piece),
                Some(Err(message)) => {
                    let error = Err(ApiError::internal(message));
                    return Some((error, (body, Vec::new(), true)));
                }
                None => has_ended = true,
            }
        }
    })
    .boxed_local()
}

fn json_lines<T: DeserializeOwned + 'static>(body: Body) -> LocalBoxStream<'static, Result<T>> {
    let lines = lines(body).filter(|line| {
        let is_empty = line.as_ref().is_ok_and(|line| line.trim_ascii().is_empty());
        async move { !is_empty }
    });
    lines
        .map(|line| {
            serde_json::from_slice(&line?).map_err(|error| {
                ApiError::internal(format!("Docker's answer makes no sense: {error}"))
            })
        })
        .boxed_local()
}

fn output(body: Body, has_terminal: bool) -> Output {
    if has_terminal {
        let pieces = body.map(|piece| Ok((Stream::Stdout, piece.map_err(ApiError::internal)?)));
        return pieces.boxed_local();
    }
    let mut frames = Frames::default();
    body.flat_map(move |piece| {
        let pieces = piece.and_then(|piece| {
            let pieces = frames.read(&piece)?;
            Ok(pieces.into_iter().map(|(stream, data)| Ok((stream, data.to_vec()))).collect())
        });
        let pieces: Vec<_> = pieces.unwrap_or_else(|error| vec![Err(ApiError::internal(error))]);
        stream::iter(pieces)
    })
    .boxed_local()
}

// --- Paths

/// The parameters of a request. Empty ones are left out.
fn query(parameters: &[(&str, String)]) -> String {
    let parts: Vec<String> = parameters
        .iter()
        .filter(|(_, value)| !value.is_empty())
        .map(|(name, value)| format!("{name}={}", encode(value)))
        .collect();
    if parts.is_empty() { String::new() } else { format!("?{}", parts.join("&")) }
}

fn flag(value: bool) -> String {
    if value { "1".into() } else { String::new() }
}

fn number(value: Option<i64>) -> String {
    value.map_or(String::new(), |value| value.to_string())
}

/// Seconds with a fraction.
fn time(time: Option<Time>) -> String {
    time.map_or(String::new(), |time| format!("{}.{:09}", time.seconds(), time.0 % 1_000_000_000))
}

fn labels(filters: &[(&str, String)]) -> String {
    let labels: Vec<String> = filters
        .iter()
        .map(
            |(name, value)| {
                if value.is_empty() { (*name).into() } else { format!("{name}={value}") }
            },
        )
        .collect();
    json!({ "label": labels }).to_string()
}

fn encode(text: &str) -> String {
    let is_plain = |byte: &u8| byte.is_ascii_alphanumeric() || b"-_.~".contains(byte);
    let encoded = text.bytes().map(|byte| {
        if is_plain(&byte) { char::from(byte).to_string() } else { format!("%{byte:02X}") }
    });
    encoded.collect()
}

/// The names of images have slashes and colons, which stay as they are.
fn encode_path(text: &str) -> String {
    encode(text).replace("%2F", "/").replace("%3A", ":").replace("%40", "@")
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;

    fn body(pieces: &[&str]) -> Body {
        let pieces: Vec<_> = pieces.iter().map(|piece| Ok(piece.as_bytes().to_vec())).collect();
        stream::iter(pieces).boxed_local()
    }

    #[test]
    fn finds_lines_wherever_the_data_is_cut() {
        for pieces in [&["{\"a\":1}\n{\"a\":2}\n"][..], &["{\"a\"", ":1}\r\n\n{", "\"a\":2}"]] {
            let found: Vec<Value> =
                block_on(json_lines(body(pieces)).map(Result::unwrap).collect::<Vec<_>>());
            assert_eq!(found, [json!({"a": 1}), json!({"a": 2})]);
        }
    }

    #[test]
    fn writes_parameters() {
        let filters = labels(&[("a", String::new()), ("b", "c d".into())]);
        assert_eq!(filters, r#"{"label":["a","b=c d"]}"#);
        assert_eq!(query(&[("a", "x y/ü".into()), ("b", String::new())]), "?a=x%20y%2F%C3%BC");
        assert_eq!(encode_path("127.0.0.1:5001/a/b:c@sha256:d"), "127.0.0.1:5001/a/b:c@sha256:d");
    }

    #[test]
    fn finds_the_image_for_a_platform() {
        let manifest = |id: &str, architecture: &str, available: bool| {
            json!({
                "ID": id, "Kind": "image", "Available": available,
                "ImageData": {"Platform": {"os": "linux", "architecture": architecture}},
            })
        };
        let image: Image = serde_json::from_value(json!({
            "Id": "index", "Os": "linux", "Architecture": "arm64",
            "Manifests": [manifest("arm", "arm64", true), manifest("intel", "amd64", false)],
        }))
        .unwrap();
        assert_eq!(image.digest_for("linux/arm64/v8"), Some("arm".into()));
        assert_eq!(image.digest_for("arm64"), Some("arm".into()));
        assert_eq!(image.digest_for("linux/amd64"), None);
        assert_eq!(image.only_digest(), "arm");

        let details = json!({"Id": "config", "Os": "linux", "Architecture": "arm64"});
        let image: Image = serde_json::from_value(details).unwrap();
        assert_eq!(image.digest_for("linux/arm64"), Some("config".into()));
        assert_eq!(image.digest_for("linux/amd64"), None);
    }
}
