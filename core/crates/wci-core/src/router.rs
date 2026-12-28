//! Leads each request to the code that answers it. `docs/docker-api.md` lists the endpoints.

use crate::api::{ApiError, Request, RequestBody, Response, Result, Version};
use crate::asker::Asker;
use crate::build;
use crate::extension::Extension;
use crate::history::in_words;
use crate::http::Access;
use crate::machine::LimitRequest;
use crate::query::{Query, decode};
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::logins::ThingKind;
use wci_api::{API_VERSION, ErrorMessage, OLDEST_API_VERSION, signals};

/// With this header, a request counts as one from a program in a container, by its name or ID. The
/// page needs it for the tools of agents, which run in the page.
const AS_CONTAINER: &str = "x-cauldron-as";

/// `endpoint` is the method and the path.
pub(crate) fn unknown(endpoint: &str) -> ApiError {
    ApiError::not_found(format!("{endpoint} is not part of the API that wci supports"))
}

/// Whether a request mutates engine state and should be gated by [`Engine::enter_change`] so no
/// checkpoint boundary splits or races with it. Excludes read-only requests and long-lived streams
/// or user-approval waits (which acquire their own narrower change guards around state mutations).
fn is_mutating_route(method: &str, parts: &[&str], upgrade: bool) -> bool {
    if matches!(method, "GET" | "HEAD") {
        return false;
    }
    if upgrade {
        return false;
    }
    !matches!(
        parts,
        ["containers", _, "wait" | "attach"]
            | ["exec", _, "start"]
            | ["cauldron", "v1", "terminals", _, "attach"]
            | ["cauldron", "v1", "access", "ask" | "port"]
            | ["cauldron", "v1", "connect" | "http"]
    )
}

impl<H: Host> Engine<H> {
    /// Answers a request. If something is wrong, that becomes an answer too: an HTTP status and
    /// `{"message": "..."}`, as in Docker.
    ///
    /// The answer comes as soon as the status is known. The body can take as long as a container
    /// runs. Dropping the future or the body stops the request, but never a change that has already
    /// begun.
    pub async fn request(&self, request: Request) -> Response {
        self.route(request, false).await.unwrap_or_else(Response::from)
    }

    /// The same for a request that came over HTTP already.
    pub(crate) async fn request_over_http(&self, request: Request) -> Response {
        self.route(request, true).await.unwrap_or_else(Response::from)
    }

    /// A request whose answer is JSON, for parts of wci that run next to the engine. The types are in
    /// `wci_api`. Without a body, it is `()`.
    pub async fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: &impl Serialize,
    ) -> Result<T> {
        let body = serde_json::to_string(body)
            .map_err(|error| ApiError::invalid(format!("The body is not valid: {error}")))?;
        let body = if body == "null" { String::new() } else { body };
        let (method, path, headers) = (method.into(), path.into(), BTreeMap::new());
        let request = Request { method, path, headers, body: body.into(), upgrade: false };
        let response = self.request(request).await;
        let status = response.status;
        let text = RequestBody::Stream(response.body).text().await?;
        if status >= 400 {
            let message = serde_json::from_str(&text).map_or(text, |it: ErrorMessage| it.message);
            return Err(ApiError { status, message });
        }
        let text = if text.is_empty() { "null" } else { &text };
        serde_json::from_str(text)
            .map_err(|error| ApiError::internal(format!("The answer is not valid: {error}")))
    }

    async fn route(&self, mut request: Request, is_http: bool) -> Result<Response> {
        let path = request.path.clone();
        let (path, search) = path.split_once('?').unwrap_or((&path, ""));
        let (path, version) = split_version(path)?;
        let parts: Vec<String> =
            path.trim_start_matches('/').split('/').map(decode).collect::<Result<_>>()?;
        let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
        let engine = self.for_request(&request, &parts, search)?;
        engine.check_request(&request.method, &parts)?;
        engine.ask_for_path(&request.method, &parts).await;
        let engine = engine.check_socket(&mut request, &parts, search).await?;
        if let ["cauldron", "v1", name, ..] = parts[..]
            && let Some(extension) = engine.extension(name)
        {
            return Ok(extension.request(engine, request).await);
        }
        let endpoint = format!("{} {path}", request.method);
        let query = |allowed: &[&str]| Query::parse(search, &endpoint, allowed);
        let _change = if is_mutating_route(&request.method, &parts, request.upgrade) {
            Some(engine.enter_change().await)
        } else {
            None
        };
        // It has room for every kind of request, and without a box, all of it is on the stack.
        Box::pin(engine.dispatch(&parts, version, &endpoint, query, request, is_http)).await
    }

    /// The engine for whoever sends a request.
    fn for_request(&self, request: &Request, parts: &[&str], search: &str) -> Result<Self> {
        let engine = match request.headers.get(AS_CONTAINER) {
            None => self.clone(),
            Some(_) if self.asker().container.is_some() => {
                return Err(ApiError::forbidden("A program can only ask for itself"));
            }
            Some(name) => {
                let id = &self.container(name)?.id;
                self.for_container(id).ok_or_else(|| ApiError::not_found("It has just gone"))?
            }
        };
        // A request that comes from another one, such as those of Compose, has its words already.
        if engine.asker().project.is_none() || engine.asker().request.is_some() {
            return Ok(engine);
        }
        let request = Some(in_words(&request.method, parts, search).into());
        Ok(engine.asked_by(Asker { request, ..engine.asker().clone() }))
    }

    async fn dispatch(
        &self,
        parts: &[&str],
        version: Version,
        endpoint: &str,
        query: impl Fn(&[&str]) -> Result<Query>,
        request: Request,
        is_http: bool,
    ) -> Result<Response> {
        // Most requests have no parameters.
        let nothing = || query(&[]).map(drop);
        let Request { method, headers, body, upgrade, .. } = request;
        match (method.as_str(), parts) {
            ("GET" | "HEAD", ["_ping"]) => nothing().map(|()| ping(method == "HEAD")),
            ("GET", ["version"]) => nothing().map(|()| self.version()),
            ("GET", ["info"]) => nothing().map(|()| self.info()),
            ("GET", ["system", "df"]) => {
                self.disk_usage(&query(&["type", "verbose"])?, version).await
            }
            ("GET", ["events"]) => {
                self.stream_events(&query(&["since", "until", "filters"])?, version)
            }
            (method, ["cauldron", "v1", "files", action @ ..]) if action.len() < 2 => {
                self.files_request(method, action.first().copied(), query, body, upgrade).await
            }
            // A person has no need to ask, so for them it is a project with this name.
            ("POST", ["cauldron", "v1", "access", "ask"]) if self.asker().container.is_some() => {
                nothing()?;
                self.ask_to_act(&body.text().await?).await
            }
            ("POST", ["cauldron", "v1", "access", "port"]) if self.asker().container.is_some() => {
                nothing()?;
                self.ask_for_port(&body.text().await?).await
            }
            (method, ["cauldron", "v1", "access", project]) => {
                nothing()?;
                self.access_request(method, project, &body.text().await?).await
            }
            (method, ["cauldron", "v1", "logins", action @ ..]) => {
                let is_stream = query(&["stream"])?.flag("stream");
                self.logins_request(method, action, is_stream, &body.text().await?).await
            }
            ("GET", ["cauldron", "v1", "busy"]) => {
                nothing()?;
                Ok(Response::json(200, &json!({ "what": self.doing() })))
            }
            ("GET", ["cauldron", "v1", "machine"]) => {
                self.machine(&query(&["stream", "interval"])?).await
            }
            ("POST", ["cauldron", "v1", "machine"]) => {
                nothing()?;
                self.change_machine(&body.text().await?).await
            }
            ("GET", ["cauldron", "v1", "machine", "limits"]) => {
                nothing()?;
                self.machine_limits(LimitRequest::Read).await
            }
            ("POST" | "DELETE", ["cauldron", "v1", "machine", "limits"]) => {
                nothing()?;
                let change = if method == "POST" {
                    LimitRequest::Set(body.text().await?)
                } else {
                    LimitRequest::Reset
                };
                let engine = self.clone();
                self.complete(async move { engine.machine_limits(change).await }).await
            }
            ("GET", ["cauldron", "v1", "artifact"]) => self.artifact(&query(&["name"])?).await,
            ("GET", ["cauldron", "v1", "look"]) => {
                self.look_at_image(&query(&["image", "platform"])?).await
            }
            ("GET", ["cauldron", "v1", "kept"]) => {
                nothing()?;
                self.kept().await
            }
            ("GET", ["cauldron", "v1", "kept", "passwords"]) => {
                nothing()?;
                Ok(self.kept_passwords())
            }
            ("DELETE", ["cauldron", "v1", "kept", "programs"]) => {
                nothing()?;
                self.forget_programs().await
            }
            ("DELETE", ["cauldron", "v1", "volumes", name]) => {
                let query = query(&["ifEmpty"])?;
                let (engine, name) = (self.clone(), name.to_string());
                self.complete(async move {
                    engine.remove_volume(&name, false, query.flag("ifEmpty")).await
                })
                .await
            }
            ("POST", ["cauldron", "v1", "connect"]) if upgrade => {
                self.connect_to_program(&query(&["container", "port", "connection"])?).await
            }
            ("POST", ["cauldron", "v1", "listen"]) => {
                self.listen_in_container(&query(&["container", "path", "user", "port"])?).await
            }
            ("POST", ["cauldron", "v1", "containers", id, "repair"]) => {
                nothing()?;
                Box::pin(self.repair_container(id)).await
            }
            ("POST", ["cauldron", "v1", "containers", id, "change"]) => {
                nothing()?;
                let (engine, container) = (self.clone(), self.container(id)?);
                let body = body.text().await?;
                self.complete(async move { engine.change(&container, &body).await }).await
            }
            ("POST", ["cauldron", "v1", "containers", id, "change", "back"]) => {
                nothing()?;
                let (engine, container) = (self.clone(), self.container(id)?);
                self.complete(async move { engine.change_back(&container).await }).await
            }
            ("POST", ["cauldron", "v1", "exec", id, "kill"]) => {
                self.signal_exec(&*self.exec(id)?, &query(&["signal"])?).await
            }
            ("GET", ["cauldron", "v1", "terminals"]) => {
                Ok(self.list_terminals(&query(&["stream"])?))
            }
            ("POST", ["cauldron", "v1", "terminals"]) => {
                nothing()?;
                self.create_terminal(&body.text().await?)
            }
            ("POST", ["cauldron", "v1", "terminals", id]) => {
                nothing()?;
                self.change_terminal(id, &body.text().await?)
            }
            ("DELETE", ["cauldron", "v1", "terminals", id]) => {
                nothing()?;
                self.delete_terminal(id).await
            }
            ("POST", ["cauldron", "v1", "terminals", id, "attach"]) => {
                self.attach_terminal(id, &query(&["h", "w"])?, upgrade).await
            }
            // Not again inside of itself: each level would need more of the stack.
            ("POST", ["cauldron", "v1", "http"]) if upgrade && !is_http => {
                let hosts = query(&["hosts"])?.text("hosts").map(str::to_owned);
                let hosts = hosts.iter().flat_map(|hosts| hosts.split(',')).map(str::to_owned);
                Ok(self.http_over_request(Access { token: None, hosts: hosts.collect() }))
            }

            ("GET", ["containers", "json"]) => {
                self.list_containers(&query(&["all", "limit", "size", "filters"])?, version).await
            }
            ("POST", ["containers", "create"]) => {
                let query = query(&["name", "platform"])?;
                let (engine, body) = (self.clone(), body.text().await?);
                self.complete(async move {
                    engine.create(query.text("name"), query.text("platform"), &body).await
                })
                .await
            }
            ("POST", ["containers", "prune"]) => {
                let (engine, query) = (self.clone(), query(&["filters"])?);
                self.complete(async move { engine.prune_containers(&query).await }).await
            }
            ("GET", ["containers", id, "json"]) => {
                self.inspect(&*self.container(id)?, &query(&["size"])?).await
            }
            (
                "POST",
                [
                    "containers",
                    id,
                    action @ ("start" | "stop" | "restart" | "kill" | "pause" | "unpause"),
                ],
            ) => {
                let body = body.text().await?;
                self.change_container(id, action, &body, query).await
            }
            ("POST", ["containers", id, "wait"]) => {
                self.wait(self.container(id)?, &query(&["condition"])?)
            }
            ("POST", ["containers", id, "attach"]) => {
                let query = query(&["logs", "stream", "stdin", "stdout", "stderr", "detachKeys"])?;
                self.attach(self.container(id)?, &query, upgrade).await
            }
            ("GET", ["containers", id, "logs"]) => {
                let query =
                    query(&["follow", "stdout", "stderr", "since", "until", "timestamps", "tail"])?;
                self.logs(self.container(id)?, &query).await
            }
            ("POST", ["containers", id, "resize"]) => {
                self.resize(self.container(id)?, &query(&["h", "w"])?).await
            }
            ("GET", ["containers", id, "stats"]) => {
                self.stats(self.container(id)?, &query(&["stream", "one-shot"])?).await
            }
            ("GET", ["containers", id, "top"]) => {
                self.top(&*self.container(id)?, &query(&["ps_args"])?).await
            }
            ("GET", ["containers", id, "changes"]) => {
                nothing()?;
                self.changes(&*self.container(id)?).await
            }
            ("GET", ["containers", id, "export"]) => {
                nothing()?;
                self.export(&self.container(id)?).await
            }
            ("HEAD", ["containers", id, "archive"]) => {
                self.stat_path(&*self.container(id)?, id, &query(&["path"])?).await
            }
            ("GET", ["containers", id, "archive"]) => {
                self.read_archive(&*self.container(id)?, id, &query(&["path"])?).await
            }
            ("PUT", ["containers", id, "archive"]) => {
                let query = query(&["path", "noOverwriteDirNonDir", "copyUIDGID"])?;
                self.write_archive(&*self.container(id)?, id, &query, body).await
            }
            ("POST", ["containers", id, "rename"]) => {
                let name = query(&["name"])?.text("name").unwrap_or_default().to_owned();
                let (engine, container) = (self.clone(), self.container(id)?);
                self.check_environment(&container, "rename")?;
                self.complete(async move { engine.rename(&container, &name).await }).await?;
                Ok(Response::empty(204))
            }
            ("POST", ["containers", id, "update"]) => {
                nothing()?;
                let (engine, container) = (self.clone(), self.container(id)?);
                let body = body.text().await?;
                self.complete(async move { engine.update(&container, &body).await }).await
            }
            ("DELETE", ["containers", id]) => {
                let query = query(&["v", "force"])?;
                let (force, with_volumes) = (query.flag("force"), query.flag("v"));
                let (engine, container) = (self.clone(), self.container(id)?);
                self.check_environment(&container, "remove")?;
                self.complete(async move { engine.remove(&container, force, with_volumes).await })
                    .await?;
                Ok(Response::empty(204))
            }

            ("POST", ["containers", id, "exec"]) => {
                nothing()?;
                self.create_exec(self.container(id)?, &body.text().await?)
            }
            ("POST", ["exec", id, "start"]) => {
                nothing()?;
                self.start_exec(self.exec(id)?, &body.text().await?, upgrade).await
            }
            ("POST", ["exec", id, "resize"]) => {
                self.resize_exec(self.exec(id)?, &query(&["h", "w"])?).await
            }
            ("GET", ["exec", id, "json"]) => {
                nothing()?;
                Ok(self.inspect_exec(&*self.exec(id)?))
            }

            ("GET", ["images", "json"]) => {
                // Docker only uses `all` for what its old builder leaves behind after each step, which
                // wci does not do, and always answers with the digests. With `manifests`, it tells
                // which platforms of an image are there, but only if it keeps images in the way of
                // containerd. Otherwise the field is missing, as here.
                let query = query(&["all", "filters", "digests", "manifests"])?;
                self.list_images(&query, version)
            }
            ("GET", ["images", "get"]) => {
                let query = query(&["names", "platform"])?;
                self.save_images(query.all("names"), &query)
            }
            ("POST", ["images", "load"]) => {
                let platform = query(&["quiet", "platform"])?.platform()?;
                let engine = self.clone();
                self.complete(async move { engine.load(platform, body).await }).await
            }
            ("POST", ["images", "prune"]) => {
                let (engine, query) = (self.clone(), query(&["filters"])?);
                self.complete(async move { engine.prune_images(&query).await }).await
            }
            ("GET", ["images", "search"]) => {
                let (engine, query) = (self.clone(), query(&["term", "limit", "filters"])?);
                self.complete(async move { engine.search_images(&query).await }).await
            }
            ("POST", ["images", "create"]) => {
                let import = ["fromSrc", "repo", "tag", "message", "changes", "platform"];
                let query = match query(&import) {
                    Ok(query) if query.text("fromSrc").is_some() => query,
                    _ => {
                        let query = query(&["fromImage", "tag", "platform"])?;
                        return self.pull(&query, &headers).await;
                    }
                };
                let engine = self.clone();
                self.complete(async move { engine.import(&query, body).await }).await
            }
            // The names of images can contain slashes.
            ("GET", ["images", name @ .., "json"]) if !name.is_empty() => {
                let query = query(&["manifests", "platform"])?;
                self.inspect_image(&name.join("/"), &query, version)
            }
            ("GET", ["images", name @ .., "history"]) if !name.is_empty() => {
                self.image_history(&name.join("/"), &query(&["platform"])?)
            }
            ("GET", ["images", name @ .., "get"]) if !name.is_empty() => {
                self.save_images(&[name.join("/")], &query(&["platform"])?)
            }
            ("POST", ["images", name @ .., "tag"]) if !name.is_empty() => {
                let query = query(&["repo", "tag"])?;
                let (engine, name) = (self.clone(), name.join("/"));
                self.complete(async move { engine.tag_image(&name, &query).await }).await
            }
            ("POST", ["images", name @ .., "push"]) if !name.is_empty() => {
                self.push_image(&name.join("/"), &query(&["tag", "platform"])?, &headers)
            }
            ("DELETE", ["images", name @ ..]) if !name.is_empty() => {
                // `noprune` keeps the image's parents, which images from a registry do not have.
                let query = query(&["force", "noprune"])?;
                let (engine, name) = (self.clone(), name.join("/"));
                let remove = async move { engine.remove_image(&name, query.flag("force")).await };
                Ok(Response::json(200, &self.complete(remove).await?))
            }
            ("POST", ["commit"]) => {
                let query =
                    query(&["container", "repo", "tag", "comment", "author", "pause", "changes"])?;
                let name = query.text("container").unwrap_or_default();
                self.ask_for_thing(ThingKind::Container, name).await;
                let container = self.container(name)?;
                let (engine, body) = (self.clone(), body.text().await?);
                let working = self.begin_work(format!("Committing {}", container.name()));
                self.complete(async move {
                    let _working = working;
                    engine.commit(&container, &query, &body).await
                })
                .await
            }

            ("GET", ["networks"]) => self.list_networks(&query(&["filters"])?),
            ("POST", ["networks", "create"]) => {
                nothing()?;
                self.create_network(&body.text().await?)
            }
            ("POST", ["networks", "prune"]) => self.prune_networks(&query(&["filters"])?),
            ("GET", ["networks", name]) => {
                // `verbose` and `scope` are for Swarm. wci only has local networks.
                let query = query(&["scope"])?;
                if query.text("scope").is_some_and(|scope| scope != "local") {
                    return Err(ApiError::not_found(format!("network {name} not found")));
                }
                self.inspect_network(name, version)
            }
            ("POST", ["networks", name, action @ ("connect" | "disconnect")]) => {
                nothing()?;
                let (engine, name, body) = (self.clone(), name.to_string(), body.text().await?);
                let connects = *action == "connect";
                self.complete(async move {
                    match connects {
                        true => engine.connect_network(&name, &body).await,
                        false => engine.disconnect_network(&name, &body).await,
                    }
                })
                .await
            }
            ("DELETE", ["networks", name]) => {
                nothing()?;
                self.remove_network(name)
            }

            ("GET", ["volumes"]) => self.list_volumes(&query(&["filters"])?),
            ("POST", ["volumes", "create"]) => {
                nothing()?;
                let (engine, body) = (self.clone(), body.text().await?);
                self.complete(async move { engine.create_volume(&body).await }).await
            }
            ("POST", ["volumes", "prune"]) => {
                let (engine, query) = (self.clone(), query(&["filters"])?);
                self.complete(async move { engine.prune_volumes(&query).await }).await
            }
            ("GET", ["volumes", name]) => {
                nothing()?;
                self.inspect_volume(name)
            }
            ("DELETE", ["volumes", name]) => {
                let query = query(&["force"])?;
                let (engine, name) = (self.clone(), name.to_string());
                self.complete(async move {
                    engine.remove_volume(&name, query.flag("force"), false).await
                })
                .await
            }

            ("POST", ["build"]) => self.build(&query(&build::PARAMETERS)?, &headers, body).await,
            ("POST", ["grpc"]) if upgrade => nothing().map(|()| build::refuse_buildkit()),
            ("POST", ["build", "cancel"]) => self.cancel_build(query(&["id"])?.text("id")),
            ("POST", ["build", "prune"]) => {
                let query = query(&[
                    "all",
                    "filters",
                    "keep-storage",
                    "max-used-space",
                    "min-free-space",
                    "reserved-space",
                ])?;
                let engine = self.clone();
                self.complete(async move { engine.prune_cache(&query).await }).await
            }
            ("POST", ["cauldron", "v1", "build"]) => {
                nothing()?;
                self.build_in_place(&body.text().await?, &headers).await
            }
            ("GET", ["plugins"]) => Ok(Response::json(200, &json!([]))),
            ("GET", ["plugins", name @ .., "json"]) => {
                Err(ApiError::not_found(format!("plugin \"{}\" not found", name.join("/"))))
            }
            (_, ["plugins", ..]) => Err(ApiError::unsupported("wci has no plugins")),
            ("POST", ["auth"]) => {
                nothing()?;
                self.check_login(&body.text().await?).await
            }
            ("GET", ["distribution", ..]) => {
                Err(ApiError::unsupported("wci cannot ask registries about images yet"))
            }
            ("POST", ["swarm", "init" | "join"]) => Err(ApiError::unsupported(
                "wci runs on one machine and has no swarms. Compose can run a service several times: docker compose up --scale web=3",
            )),
            // Docker's words, which clients know.
            ("POST", ["swarm", "leave"]) => {
                Err(ApiError::unavailable("This node is not part of a swarm"))
            }
            (_, ["swarm" | "nodes" | "services" | "tasks" | "secrets" | "configs", ..]) => {
                Err(ApiError::unavailable(
                    "This node is not a swarm manager. Use \"docker swarm init\" or \"docker swarm join\" to connect this node to swarm and try again.",
                ))
            }

            _ => Err(unknown(endpoint)),
        }
    }

    async fn change_container(
        &self,
        id: &str,
        action: &str,
        body: &str,
        query: impl Fn(&[&str]) -> Result<Query>,
    ) -> Result<Response> {
        let container = self.container(id)?;
        if !["start", "unpause"].contains(&action) {
            self.check_environment(&container, action)?;
        }
        let engine = self.clone();
        let signal = |query: &Query| match query.text("signal") {
            None => Ok(None),
            Some(text) => signals::parse(text).map(Some).ok_or_else(|| {
                let name = container.name();
                ApiError::invalid(format!(
                    "cannot {action} container: {name}: invalid signal: {text}"
                ))
            }),
        };
        match action {
            "start" => {
                query(&[])?;
                if !matches!(body.trim(), "" | "{}" | "null") {
                    return Err(ApiError::invalid(
                        "Options for a container belong in the request that creates it",
                    ));
                }
                let id = container.id.clone();
                let done = self.complete(async move { engine.start(&container).await }).await?;
                Ok(Response::from(done).with_warnings(&self.closed_ports_of(&id).await))
            }
            "stop" => {
                let query = query(&["t", "signal"])?;
                let (signal, timeout) = (signal(&query)?, query.number("t")?);
                let stop = async move { engine.stop(&container, signal, timeout).await };
                Ok(self.complete(stop).await?.into())
            }
            "restart" => {
                let query = query(&["t", "signal"])?;
                let (signal, timeout) = (signal(&query)?, query.number("t")?);
                let own = container.id.clone();
                let restart = async move { engine.restart(&container, signal, timeout).await };
                self.complete(restart).await.map_err(|error| ApiError {
                    message: format!("Cannot restart container {id}: {}", error.message),
                    ..error
                })?;
                Ok(Response::empty(204).with_warnings(&self.closed_ports_of(&own).await))
            }
            "pause" | "unpause" => {
                query(&[])?;
                let pauses = action == "pause";
                self.complete(async move { engine.pause(&container, pauses).await }).await?;
                Ok(Response::empty(204))
            }
            _ => {
                let signal = signal(&query(&["signal"])?)?.unwrap_or(signals::KILL);
                self.complete(async move { engine.kill(&container, signal).await }).await?;
                Ok(Response::empty(204))
            }
        }
    }

    pub(crate) fn extension(&self, name: &str) -> Option<Rc<dyn Extension<H>>> {
        self.extensions.borrow().get(name).cloned()
    }
}

/// Clients choose their version based on these headers.
fn ping(only_headers: bool) -> Response {
    let body = if only_headers { Vec::new() } else { b"OK".to_vec() };
    let body = stream::iter([Ok(body)]).boxed_local();
    let mut response = Response::stream(200, "text/plain; charset=utf-8", body);
    for (name, value) in [
        ("api-version", API_VERSION),
        ("cache-control", "no-cache, no-store, must-revalidate"),
        ("ostype", "linux"),
        ("pragma", "no-cache"),
        // Some clients ask for this before they show commands for a cluster.
        ("swarm", "inactive"),
    ] {
        response.headers.insert(name.into(), value.into());
    }
    response
}

/// Splits `/v1.45/info`. Without a version, the client gets the newest one, as in Docker.
fn split_version(path: &str) -> Result<(&str, Version)> {
    let [newest, oldest] = [API_VERSION, OLDEST_API_VERSION]
        .map(|text| Version::parse(text).expect("these are versions"));
    let after = path.strip_prefix("/v").and_then(|path| path.split_once('/'));
    let Some((version, rest)) = after.and_then(|(text, rest)| Some((Version::parse(text)?, rest)))
    else {
        return Ok((path, newest));
    };
    // Docker's messages, because clients look for them.
    let Version(major, minor) = version;
    if version < oldest {
        return Err(ApiError::invalid(format!(
            "client version {major}.{minor} is too old. Minimum supported API version is {OLDEST_API_VERSION}, please upgrade your client to a newer version"
        )));
    }
    if version > newest {
        return Err(ApiError::invalid(format!(
            "client version {major}.{minor} is too new. Maximum supported API version is {API_VERSION}"
        )));
    }
    Ok((&path[path.len() - rest.len() - 1..], version))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_version_is_optional() {
        let newest = Version::parse(API_VERSION).unwrap();
        assert_eq!(split_version("/v1.45/info"), Ok(("/info", Version(1, 45))));
        assert_eq!(split_version("/info"), Ok(("/info", newest)));
        assert_eq!(split_version("/volumes/a"), Ok(("/volumes/a", newest)));
        assert_eq!(split_version("/v1/x"), Ok(("/v1/x", newest)), "not a version");
        assert!(split_version("/v1.24/info").unwrap_err().message.contains("too old"));
        assert!(split_version("/v1.99/info").unwrap_err().message.contains("too new"));
    }
}
