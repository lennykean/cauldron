//! Reads what clients want to have built: `POST /build` from Docker's client, which sends the files
//! along, and `POST /cauldron/v1/build` for files that are in a container or a volume.

use super::output::Format;
use super::{Folder, Order, Text};
use crate::api::{ApiError, RequestBody, Response, Result};
use crate::host::Place;
use crate::images::image_name;
use crate::logins::registry::stands_for_one;
use crate::query::Query;
use crate::{Engine, Host, config};
use futures::stream::{self, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::BTreeMap;
use wci_api::base64;
use wci_api::build::{Build, Context};
use wci_dockerfile::plan::{NamedContext, NoCache, Options};
use wci_dockerfile::platform::Platform;

/// The parameters of `POST /build` that this knows. `rm` and `forcerm` are about containers that
/// stay behind, which never happens here. `cachefrom` only makes builds faster.
pub(crate) const PARAMETERS: [&str; 21] = [
    "buildargs",
    "buildid",
    "cachefrom",
    "dockerfile",
    "extrahosts",
    "forcerm",
    "isolation",
    "labels",
    "networkmode",
    "nocache",
    "platform",
    "pull",
    "q",
    "remote",
    "rm",
    "session",
    "shmsize",
    "t",
    "target",
    "ulimits",
    "version",
];

impl<H: Host> Engine<H> {
    /// What `docker build` sends without BuildKit. The body is an archive with the files.
    pub(crate) async fn build(
        &self,
        query: &Query,
        headers: &BTreeMap<String, String>,
        body: RequestBody,
    ) -> Result<Response> {
        if query.text("version") == Some("2") {
            return Err(ApiError::unsupported(
                "wci builds images itself, and does not have BuildKit's protocol. With Docker's client, set DOCKER_BUILDKIT=0",
            ));
        }
        for name in ["isolation", "ulimits"] {
            // Clients send them although nobody has asked for anything.
            if !matches!(query.text(name), None | Some("default" | "null" | "[]")) {
                return Err(ApiError::invalid(format!("wci does not support {name} for a build")));
            }
        }
        if let Some(remote) = query.text("remote") {
            return Err(is_remote(remote));
        }
        let arguments: BTreeMap<String, Option<String>> = json(query, "buildargs")?;
        let arguments = arguments.into_iter().filter_map(|(name, value)| Some((name, value?)));
        let order = Order {
            context: Folder::Archive(body.stream()),
            contexts: BTreeMap::new(),
            dockerfile: Text::File(query.text("dockerfile").unwrap_or_default().into()),
            options: Options {
                arguments: arguments.collect(),
                target: query.text("target").map(str::to_owned),
                labels: json(query, "labels")?,
                build_platform: self.build_platform()?,
                platform: self.wanted_platform(query.text("platform"))?,
                no_cache: if query.flag("nocache") { NoCache::Always } else { NoCache::Never },
                contexts: BTreeMap::new(),
            },
            names: names(query.all("t"))?,
            pulls: query.flag("pull"),
            logins: logins(headers)?,
            secrets: BTreeMap::new(),
            extra_hosts: extra_hosts(query.all("extrahosts"))?,
            shm_size: query.number("shmsize")?.filter(|size| *size > 0),
            has_network: has_network(query.text("networkmode"))?,
            only_checks: false,
        };
        let format = if query.flag("q") { Format::Quiet } else { Format::Classic };
        self.start_build(order, format, query.text("buildid").map(str::to_owned)).await
    }

    /// What the `cauldron` command and Compose send. The files stay where they are.
    pub(crate) async fn build_in_place(
        &self,
        body: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<Response> {
        let wanted: Build = serde_json::from_str(body)
            .map_err(|error| ApiError::invalid(format!("The body is not valid: {error}")))?;
        let files = wanted.context.as_ref();
        let engine = self.for_files(
            files.and_then(|files| files.container.as_deref()),
            files.and_then(|files| files.volume.as_deref()),
        );
        let dockerfile = match (wanted.dockerfile, wanted.dockerfile_inline) {
            (Some(_), Some(_)) => {
                return Err(ApiError::invalid("There is a dockerfile and a dockerfileInline"));
            }
            (file, None) => Text::File(file.unwrap_or_default()),
            (None, Some(text)) => Text::Inline(text),
        };
        let mut options = Options {
            arguments: wanted.args,
            target: wanted.target,
            labels: wanted.labels,
            build_platform: self.build_platform()?,
            platform: self.wanted_platform(wanted.platform.as_deref())?,
            no_cache: match wanted.no_cache_filter {
                _ if wanted.no_cache => NoCache::Always,
                stages if stages.is_empty() => NoCache::Never,
                stages => NoCache::Stages(stages),
            },
            contexts: BTreeMap::new(),
        };
        let mut contexts = BTreeMap::new();
        for (name, context) in wanted.contexts {
            let named = match context.image {
                Some(image) => NamedContext::Image(image),
                None => {
                    let folder = match context.archive {
                        Some(archive) => {
                            let data = base64::decode(&archive).ok_or_else(|| {
                                ApiError::invalid(format!("context {name}: no Base64"))
                            })?;
                            Folder::Archive(stream::iter([Ok(data)]).boxed_local())
                        }
                        None => engine.folder(context)?,
                    };
                    contexts.insert(name.clone(), folder);
                    NamedContext::Files
                }
            };
            options.contexts.insert(name, named);
        }
        let secrets = wanted.secrets.into_iter().map(|(id, data)| {
            let data = base64::decode(&data);
            let data = data.ok_or_else(|| ApiError::invalid(format!("secret {id}: no Base64")));
            Ok((id, data?))
        });
        let order = Order {
            context: wanted.context.map_or(Ok(Folder::Nothing), |it| engine.folder(it))?,
            contexts,
            dockerfile,
            options,
            names: names(&wanted.tags)?,
            pulls: wanted.pull,
            logins: logins(headers)?,
            secrets: secrets.collect::<Result<_>>()?,
            extra_hosts: extra_hosts(&wanted.extra_hosts)?,
            shm_size: wanted.shm_size.filter(|size| *size > 0),
            has_network: has_network(wanted.network.as_deref())?,
            only_checks: wanted.check,
        };
        engine.start_build(order, Format::News, None).await
    }

    /// Stops a build of the same project, by the ID that its client has chosen. As in Docker, it is
    /// fine if there is none.
    pub(crate) fn cancel_build(&self, id: Option<&str>) -> Result<Response> {
        let id = id.ok_or_else(|| ApiError::invalid("build ID not provided"))?;
        if let Some(stop) = self.cache.builds.borrow().get(&(self.owner(), id.into())) {
            stop.set();
        }
        Ok(Response::empty(200))
    }

    fn folder(&self, context: Context) -> Result<Folder> {
        let path = &context.path;
        if path.contains("://") || path.starts_with("git@") || path.starts_with("github.com/") {
            return Err(is_remote(path));
        }
        if !path.starts_with('/') {
            let message = format!("the path of a context is not absolute: {path:?}");
            return Err(ApiError::invalid(message));
        }
        let place = match (&context.container, &context.volume, &context.image) {
            (Some(container), None, None) => {
                Place::Container(self.container(container)?.id.clone())
            }
            (None, Some(volume), None) => Place::Volume(self.volume(volume)?.name.clone()),
            _ => {
                return Err(ApiError::invalid(
                    "A context is either in a container or in a volume, and only a named one can be an image",
                ));
            }
        };
        Ok(Folder::At(place, context.path))
    }

    fn build_platform(&self) -> Result<Platform> {
        let ours = self.machine.platforms.first().map_or("linux/amd64", String::as_str);
        Platform::parse(ours, &Platform::default()).map_err(ApiError::internal)
    }

    fn wanted_platform(&self, text: Option<&str>) -> Result<Option<Platform>> {
        let Some(text) = text.filter(|text| !text.is_empty()) else { return Ok(None) };
        if text.contains(',') {
            return Err(ApiError::invalid("wci builds an image for one platform at a time"));
        }
        Platform::parse(text, &self.build_platform()?).map(Some).map_err(ApiError::invalid)
    }
}

fn is_remote(context: &str) -> ApiError {
    ApiError::unsupported(format!(
        "wci cannot load a build context from {context} yet. Download it first"
    ))
}

/// Reads a parameter that has JSON in it.
fn json<T: DeserializeOwned + Default>(query: &Query, name: &str) -> Result<T> {
    let text = query.text(name).filter(|text| *text != "null");
    text.map_or(Ok(T::default()), serde_json::from_str)
        .map_err(|error| ApiError::invalid(format!("error reading {name}: {error}")))
}

fn names(texts: &[String]) -> Result<Vec<wci_api::image_name::ImageName>> {
    let texts = texts.iter().filter(|text| !text.is_empty());
    texts.map(|text| image_name(text, None)).collect()
}

/// `docker build --add-host` also takes `name=address`.
fn extra_hosts(texts: &[String]) -> Result<Vec<String>> {
    let read = |text: &String| {
        let text = match text.split_once('=') {
            Some((name, address)) if !name.contains(':') => format!("{name}:{address}"),
            _ => text.clone(),
        };
        config::parse_extra_host(&text)?;
        Ok(text)
    };
    texts.iter().filter(|text| !text.is_empty()).map(read).collect()
}

fn has_network(name: Option<&str>) -> Result<bool> {
    match name {
        None | Some("" | "default" | "bridge" | "host") => Ok(true),
        Some("none") => Ok(false),
        Some(other) => Err(ApiError::invalid(format!(
            "network mode \"{other}\" is not supported for a build, only default, host and none"
        ))),
    }
}

/// Clients send every login that they have, by the address of the registry. Returns them by the
/// start of the names of the images that are there, in the form of the header `X-Registry-Auth`.
fn logins(headers: &BTreeMap<String, String>) -> Result<BTreeMap<String, String>> {
    let Some(text) = headers.get("x-registry-config") else { return Ok(BTreeMap::new()) };
    let invalid = || ApiError::invalid("The header X-Registry-Config is not valid");
    let all: BTreeMap<String, Value> = match &base64::decode(text).ok_or_else(invalid)?[..] {
        [] => return Ok(BTreeMap::new()),
        data => serde_json::from_slice(data).map_err(|_| invalid())?,
    };
    let login = |(address, login): (String, Value)| {
        let address = address.trim_start_matches("https://").trim_start_matches("http://");
        let registry = match address.split('/').next().unwrap_or_default() {
            "index.docker.io" | "registry-1.docker.io" => "docker.io",
            registry => registry,
        };
        (format!("{registry}/"), base64::encode(login.to_string().as_bytes()))
    };
    let all = all.into_iter().map(login);
    Ok(all.filter(|(_, login)| !stands_for_one(login)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_logins_for_registries() {
        let config = r#"{"https://index.docker.io/v1/": {"username": "a"},
            "ghcr.io": {"username": "b"}, "http://127.0.0.1:5000/v2/": {}}"#;
        let headers =
            BTreeMap::from([("x-registry-config".into(), base64::encode(config.as_bytes()))]);
        let logins = logins(&headers).unwrap();
        assert_eq!(
            logins.keys().collect::<Vec<_>>(),
            ["127.0.0.1:5000/", "docker.io/", "ghcr.io/"]
        );
        assert_eq!(base64::decode(&logins["docker.io/"]).unwrap(), br#"{"username":"a"}"#);
        assert!(super::logins(&BTreeMap::new()).unwrap().is_empty());
        let headers = BTreeMap::from([("x-registry-config".into(), "e30=".into())]);
        assert!(super::logins(&headers).unwrap().is_empty());
        let headers = BTreeMap::from([("x-registry-config".into(), "?".into())]);
        assert!(super::logins(&headers).is_err());
    }

    #[test]
    fn reads_hosts_in_two_forms() {
        let read = |text: &str| extra_hosts(&[text.into()]).map(|mut hosts| hosts.remove(0));
        assert_eq!(read("db:10.0.0.5").unwrap(), "db:10.0.0.5");
        assert_eq!(read("db=10.0.0.5").unwrap(), "db:10.0.0.5");
        assert_eq!(read("pc=host-gateway").unwrap(), "pc:host-gateway");
        assert!(read("db").is_err());
    }
}
