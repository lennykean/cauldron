//! Builds the images of services. The engine does the work. This says what it has to build, and in
//! which order.

use super::labels::{self, Row};
use super::order;
use super::report::Context;
use crate::docker::{Result, failure};
use crate::env_file::Variables;
use crate::files::Files;
use crate::project::{Build, Follow, Project, Service};
use futures::stream::StreamExt;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use wci_api::build::{self as api, News};
use wci_api::projects::{self, BuildNews, BuildStep, Kind, What};
use wci_api::{Labels, Time, base64};
use wci_core::ApiError;

/// In front of the name of a service, for a context that is the image of this service.
const SERVICE: &str = "service:";

const IMAGE: &str = "docker-image://";

/// What a command says about its builds, besides the files.
#[derive(Clone, Debug, Default)]
pub struct Options {
    /// `NAME=value`, or only `NAME` for the value in the shell.
    pub args: Vec<String>,
    pub no_cache: bool,
    pub pull: bool,
    /// Builds for all platforms in the files, and not only for the one that a container needs.
    pub all_platforms: bool,
    /// Only looks for mistakes in the Dockerfiles.
    pub only_checks: bool,
}

/// `build`: makes the images of the services that the request names, or of all. Returns the exit code
/// of the command.
pub async fn command(
    context: &Context,
    mut project: Project,
    request: &projects::Build,
) -> Result<i64> {
    for service in project.services.values_mut().chain(project.disabled_services.values_mut()) {
        // Nobody has a use for the others.
        service.workload.depends_on.0.retain(|_, dependency| dependency.required.0);
    }
    let follow = if request.with_dependencies { Follow::Dependencies } else { Follow::Nothing };
    let mut names = project.with_related(&request.services, follow)?;
    names.extend(with_sources(&project, &names).into_keys().map(String::from));
    names.retain(|name| service(&project, name).is_some_and(|it| it.workload.build.is_some()));
    if names.is_empty() {
        context.warn("No services to build");
        return Ok(0);
    }
    let options = Options {
        args: request.build_arg.clone(),
        no_cache: request.no_cache,
        pull: request.pull,
        all_platforms: true,
        only_checks: request.check,
    };
    let warnings = build(context, &project, &names, &options).await?;
    Ok(i64::from(request.check && warnings > 0))
}

/// The services that need a new image before the project can run.
pub fn needed(project: &Project, is_there: impl Fn(&str) -> bool) -> BTreeSet<String> {
    let names = project.services.keys().cloned().collect();
    let services = with_sources(project, &names).into_iter().filter(|(name, service)| {
        let image = project.image_of(name, &service.container);
        service.workload.build.is_some()
            && (service.container.pull_policy == "build" || !is_there(&image))
    });
    services.map(|(name, _)| name.into()).collect()
}

/// The names of the images that these services get.
pub fn images_of(project: &Project, names: &BTreeSet<String>) -> BTreeSet<String> {
    let services = names.iter().filter_map(|name| project.services.get_key_value(name));
    services.map(|(name, service)| project.image_of(name, &service.container)).collect()
}

/// Divides services into groups. Nobody in one group has to wait for a build of another one.
pub fn groups(project: &Project, names: &BTreeSet<String>) -> Result<Vec<BTreeSet<String>>> {
    let mut groups: Vec<BTreeSet<String>> = Vec::new();
    for (name, before) in befores(project, &with_sources(project, names))? {
        let mut own: BTreeSet<String> = before.into_iter().chain([name]).map(Into::into).collect();
        groups.retain(|group| {
            let is_apart = group.is_disjoint(&own);
            if !is_apart {
                own.extend(group.iter().cloned());
            }
            is_apart
        });
        groups.push(own);
    }
    // What nobody has asked for comes with those that start from it.
    groups.iter_mut().for_each(|group| group.retain(|name| names.contains(name)));
    Ok(groups)
}

/// A service, also if nobody has enabled it.
fn service<'p>(project: &'p Project, name: &str) -> Option<&'p Service> {
    project.services.get(name).or_else(|| project.disabled_services.get(name))
}

/// The services whose images the build of this one starts from.
fn sources(service: &Service) -> impl Iterator<Item = &str> {
    let contexts = service.workload.build.iter().flat_map(|it| it.additional_contexts.values());
    contexts.filter_map(|context| context.strip_prefix(SERVICE))
}

/// These services, and all those that their builds start from.
fn with_sources<'p>(
    project: &'p Project,
    names: &BTreeSet<String>,
) -> BTreeMap<&'p str, &'p Service> {
    let mut found = BTreeMap::new();
    let mut open: Vec<&str> = names.iter().map(String::as_str).collect();
    while let Some(name) = open.pop() {
        let all = project.services.get_key_value(name);
        let all = all.or_else(|| project.disabled_services.get_key_value(name));
        if let Some((name, service)) = all
            && found.insert(name.as_str(), service).is_none()
        {
            open.extend(sources(service));
        }
    }
    found
}

/// Builds the images of these services. They start from others, which come first. Returns how much
/// could be better in the Dockerfiles.
pub async fn build(
    context: &Context,
    project: &Project,
    names: &BTreeSet<String>,
    options: &Options,
) -> Result<usize> {
    let files = context.files.clone();
    let files = files.ok_or_else(|| ApiError::internal("nobody knows where the files are"))?;
    let services = with_sources(project, names);
    let before = befores(project, &services)?;
    let builds = Builds {
        context,
        project,
        names,
        options,
        files,
        services,
        ids: RefCell::default(),
        warnings: Cell::new(0),
    };
    for name in builds.services.keys().filter(|name| builds.has_name(name)) {
        context.working(&builds.row(name), "Building");
    }
    order::in_order(before, |name| builds.one(name)).await?;
    builds.remove_nameless().await;
    Ok(builds.warnings.get())
}

/// What the engine has to do for the image of one service, which starts from no other one.
pub async fn request(context: &Context, project: &Project, name: &str) -> Result<api::Build> {
    let (files, names) = (context.files.clone(), [name.to_string()].into());
    let files = files.ok_or_else(|| ApiError::internal("nobody knows where the files are"))?;
    let service = &project.services[name];
    let build = service.workload.build.as_ref();
    let build = build.ok_or_else(|| ApiError::internal("nobody has to build this image"))?;
    let (options, services) = (&Options::default(), with_sources(project, &names));
    let (ids, warnings) = (RefCell::default(), Cell::new(0));
    let names = &names;
    let builds = Builds { context, project, names, options, files, services, ids, warnings };
    for option in unsupported(build) {
        context.warn(format!("build.{option} is not supported"));
    }
    builds.request(name, service, build).await
}

/// For each service the ones that are built before it: those that it starts from, and the last one
/// with the same name for its image. If builds have the same steps, the engine does them only once.
fn befores<'p>(
    project: &Project,
    services: &BTreeMap<&'p str, &'p Service>,
) -> Result<BTreeMap<&'p str, BTreeSet<&'p str>>> {
    let mut before: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut last: BTreeMap<String, &str> = BTreeMap::new();
    while before.len() < services.len() {
        let is_next = |(name, service): &(&&str, &&Service)| {
            !before.contains_key(**name) && sources(service).all(|it| before.contains_key(it))
        };
        let Some((name, service)) = services.iter().find(is_next) else {
            let rest = services.keys().filter(|name| !before.contains_key(**name));
            let rest: Vec<&str> = rest.copied().collect();
            return Err(failure(format!(
                "these services cannot be built, because they start from each other: {}",
                rest.join(", ")
            )));
        };
        let mut own: BTreeSet<&str> = sources(service).collect();
        // The last one of several services with the same image gives it its name.
        own.extend(last.insert(project.image_of(name, &service.container), name));
        before.insert(name, own);
    }
    Ok(before)
}

struct Builds<'a> {
    context: &'a Context,
    project: &'a Project,
    /// The services that somebody wants to have images of.
    names: &'a BTreeSet<String>,
    options: &'a Options,
    files: Rc<dyn Files>,
    /// These services, and the ones that they start from.
    services: BTreeMap<&'a str, &'a Service>,
    /// The IDs of the new images, by service.
    ids: RefCell<BTreeMap<String, String>>,
    /// How many there were.
    warnings: Cell<usize>,
}

impl Builds<'_> {
    /// Whether the new image replaces the old one of the service. That of an active service stays as
    /// it is if only others need a new one to start from.
    fn has_name(&self, name: &str) -> bool {
        self.names.contains(name) || !self.project.services.contains_key(name)
    }

    fn row(&self, name: &str) -> Row {
        let image = self.project.image_of(name, &self.services[name].container);
        Row { service: Some(name.into()), ..Row::new(Kind::Image, image) }
    }

    async fn one(&self, name: &str) -> Result<()> {
        let service = self.services[name];
        // The files of the project have been checked. Then only a service with an image is left.
        let Some(build) = &service.workload.build else { return Ok(()) };
        let _slot = self.context.slot().await;
        for option in unsupported(build) {
            self.context.warn(format!(
                "service {name:?}: build.{option} is not supported, and the image is built without \
                 it"
            ));
        }
        let request = self.request(name, service, build).await?;
        let before = self.warnings.get();
        if let Some(id) = self.run(name, &request).await? {
            self.ids.borrow_mut().insert(name.into(), id);
        }
        // Docker Compose says it like this for a check, too.
        let is_good = !self.options.only_checks || self.warnings.get() == before;
        if self.has_name(name) && is_good {
            self.context.done(&self.row(name), "Built");
        }
        Ok(())
    }

    async fn request(&self, name: &str, service: &Service, build: &Build) -> Result<api::Build> {
        let some = |text: &String| Some(text.clone()).filter(|text| !text.is_empty());
        let shell = &self.project.environment;
        let contexts = build.additional_contexts.iter();
        let contexts = contexts.map(|(key, source)| (key.clone(), self.named_context(source)));
        let mut tags = Vec::new();
        if self.has_name(name) {
            tags.extend(build.tags.iter().cloned());
            tags.push(self.project.image_of(name, &service.container));
        }
        Ok(api::Build {
            context: Some(self.folder(&build.context)),
            contexts: contexts.collect(),
            dockerfile: some(&build.dockerfile),
            dockerfile_inline: some(&build.dockerfile_inline),
            target: some(&build.target),
            args: arguments(build, &self.options.args, shell),
            labels: self.labels(name, build),
            tags,
            platform: platform(service, build, self.options.all_platforms),
            no_cache: build.no_cache || self.options.no_cache,
            no_cache_filter: build.no_cache_filter.clone(),
            pull: build.pull || self.options.pull,
            secrets: self.secrets(build).await?,
            extra_hosts: build.extra_hosts.list('='),
            network: some(&build.network),
            shm_size: u64::try_from(build.shm_size.0).ok().filter(|size| *size > 0),
            check: self.options.only_checks,
        })
    }

    fn folder(&self, path: &str) -> api::Context {
        let mut context = api::Context { path: path.into(), ..api::Context::default() };
        match self.files.owner() {
            Some(("container", id)) => context.container = Some(id),
            Some((_, name)) => context.volume = Some(name),
            None => {}
        }
        context
    }

    fn named_context(&self, source: &str) -> api::Context {
        let image = match source.strip_prefix(SERVICE) {
            Some(service) => {
                let id = self.ids.borrow().get(service).cloned();
                // A check makes no images, so it has to use an older one.
                id.or_else(|| {
                    let service = self.services.get_key_value(service);
                    service.map(|(name, it)| self.project.image_of(name, &it.container))
                })
            }
            None => source.strip_prefix(IMAGE).map(String::from),
        };
        match image {
            Some(_) => api::Context { image, ..api::Context::default() },
            None => self.folder(source),
        }
    }

    fn labels(&self, name: &str, build: &Build) -> Labels {
        let mut labels: Labels = build.labels.clone().into_iter().collect();
        labels.insert(labels::VERSION.into(), labels::OUR_VERSION.into());
        labels.insert(labels::PROJECT.into(), self.project.name.clone());
        labels.insert(labels::SERVICE.into(), name.into());
        labels
    }

    async fn secrets(&self, build: &Build) -> Result<BTreeMap<String, String>> {
        let mut secrets = BTreeMap::new();
        for mount in &build.secrets {
            let Some(secret) = self.project.secrets.get(&mount.source) else { continue };
            let id = if mount.target.is_empty() { &mount.source } else { &mount.target };
            let data = if !secret.environment.is_empty() {
                let value = self.project.environment.get(&secret.environment);
                value.cloned().unwrap_or_default().into_bytes()
            } else if !secret.file.is_empty() {
                let read = self.files.read(&secret.file).await;
                read.map_err(|error| {
                    failure(format!("secret {id}: cannot read {}: {error}", secret.file))
                })?
            } else {
                continue;
            };
            secrets.insert(id.clone(), base64::encode(&data));
        }
        Ok(secrets)
    }

    /// Returns the ID of the image, or nothing after a check.
    async fn run(&self, name: &str, request: &api::Build) -> Result<Option<String>> {
        let prefix = (self.services.len() > 1).then_some(name);
        let (id, warnings) = image(self.context, name, prefix, request).await?;
        self.warnings.set(self.warnings.get() + warnings);
        Ok(id)
    }

    /// Images that others start from are only there for their layers, which these have, too.
    async fn remove_nameless(&self) {
        let ids = self.ids.take();
        for id in ids.iter().filter(|(name, _)| !self.has_name(name)).map(|(_, id)| id) {
            // It can be the same as another image.
            let _ = self.context.docker.remove_image(id, false).await;
        }
    }
}

/// Builds one image, and tells everybody how it goes. `prefix` stands in front of the names of steps
/// if there are several builds. Returns the ID of the image, or nothing after a check, and how much
/// could be better in the Dockerfile.
pub async fn image(
    context: &Context,
    service: &str,
    prefix: Option<&str>,
    request: &api::Build,
) -> Result<(Option<String>, usize)> {
    // `watch` builds the same image again and again.
    let number = context.docker.random_id(4);
    let mut lines = context.docker.build(request).await?;
    let mut work = Work::default();
    let mut warnings = 0;
    while let Some(line) = lines.next().await {
        let news = line?;
        work.add(&news);
        let (is_last, image) = (news.is_last(), news.image.clone());
        let error = news.error.as_ref().map(|error| failure(explain(error, prefix)));
        warnings += news.warnings.len();
        let news = in_operation(news, &number, prefix);
        let news = Box::new(BuildNews { service: service.into(), now: work.now(), news });
        context.tell(What::Build(news));
        if is_last {
            return error.map_or(Ok((image, warnings)), Err);
        }
    }
    Err(ApiError::internal("The build has ended without a result"))
}

/// What the files ask for, but the engine cannot do.
fn unsupported(build: &Build) -> impl Iterator<Item = &'static str> {
    let is_secure = |name: &String| name == "network.host";
    let options = [
        ("cache_from", !build.cache_from.is_empty()),
        ("cache_to", !build.cache_to.is_empty()),
        ("entitlements", !build.entitlements.iter().all(is_secure)),
        ("privileged", build.privileged),
        ("provenance", !matches!(build.provenance.as_str(), "" | "false")),
        ("sbom", !matches!(build.sbom.as_str(), "" | "false")),
        ("ssh", !build.ssh.0.is_empty()),
        ("ulimits", !build.ulimits.is_empty()),
    ];
    options.into_iter().filter(|(_, is_used)| *is_used).map(|(name, _)| name)
}

/// The arguments of the files, and over them those of the command. One without a value takes that of
/// the shell, and if there is none, the default in the Dockerfile counts.
fn arguments(build: &Build, given: &[String], shell: &Variables) -> BTreeMap<String, String> {
    let mut arguments = build.args.0.clone();
    for text in given {
        let (name, value) = match text.split_once('=') {
            Some((name, value)) => (name, Some(value.to_string())),
            None => (text.as_str(), None),
        };
        arguments.insert(name.into(), value);
    }
    let known = arguments.into_iter().filter_map(|(name, value)| {
        let value = value.or_else(|| shell.get(&name).cloned())?;
        Some((name, value))
    });
    known.collect()
}

/// The platforms with commas in between, or nothing for the one of the engine.
fn platform(service: &Service, build: &Build, all: bool) -> Option<String> {
    let own = &service.container.platform;
    match &build.platforms[..] {
        [] => Some(own.clone()).filter(|platform| !platform.is_empty()),
        [platform] => Some(platform.clone()),
        platforms if all => Some(platforms.join(",")),
        // The engine takes the one that it runs best.
        _ => Some(own.clone()).filter(|platform| !platform.is_empty()),
    }
}

/// The steps of a build that are at work. The last one is the one that something was heard of last.
#[derive(Default)]
struct Work(Vec<(String, BuildStep)>);

impl Work {
    fn add(&mut self, news: &News) {
        for vertex in &news.vertexes {
            let known = self.take(&vertex.digest);
            let started = vertex.started.as_deref().and_then(Time::parse_date);
            if let (Some(started), None, "") = (started, &vertex.completed, &*vertex.error) {
                let output = known.and_then(|step| step.output);
                let (name, started) = (vertex.name.clone(), started.milliseconds());
                self.0.push((vertex.digest.clone(), BuildStep { name, started, output }));
            }
        }
        for log in &news.logs {
            let text = base64::decode(&log.data).unwrap_or_default();
            if let Some(line) = last_line(&text)
                && let Some(step) = self.take(&log.vertex)
            {
                self.0.push((log.vertex.clone(), BuildStep { output: Some(line), ..step }));
            }
        }
    }

    fn take(&mut self, digest: &str) -> Option<BuildStep> {
        let index = self.0.iter().position(|(other, _)| other == digest)?;
        Some(self.0.remove(index).1)
    }

    fn now(&self) -> Option<BuildStep> {
        self.0.last().map(|(_, step)| step.clone())
    }
}

/// How much of a line fits on one line of a display.
const WIDTH: usize = 200;

/// The last line that is not empty, without colors. Programs that draw how far they are go back to
/// the start of a line. Then only what they have written after that counts.
fn last_line(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    let lines = text.split(['\n', '\r']).rev();
    let mut lines = lines.map(|line| without_colors(line).trim().to_string());
    let line = lines.find(|line| !line.is_empty())?;
    Some(line.chars().take(WIDTH).collect())
}

/// Leaves out everything that only a terminal understands.
fn without_colors(text: &str) -> String {
    let mut plain = String::new();
    let mut characters = text.chars();
    while let Some(character) = characters.next() {
        match character {
            // Such as `ESC [ 3 1 m`. Others have only one character more.
            '\u{1b}' if characters.next() == Some('[') => {
                characters.by_ref().find(|end| matches!(end, '@'..='~'));
            }
            '\t' => plain.push(' '),
            _ if character.is_control() => {}
            _ => plain.push(character),
        }
    }
    plain
}

/// Makes news of one build unique among those of others.
fn in_operation(mut news: News, build: &str, service: Option<&str>) -> News {
    let unique = |digest: &mut String| *digest = format!("{build}/{digest}");
    for step in &mut news.vertexes {
        unique(&mut step.digest);
        if let Some(service) = service {
            // As in `docker buildx bake`.
            step.name = match step.name.strip_prefix('[') {
                Some(rest) => format!("[{service} {rest}"),
                None => format!("[{service}] {}", step.name),
            };
        }
    }
    news.statuses.iter_mut().for_each(|status| unique(&mut status.vertex));
    news.logs.iter_mut().for_each(|log| unique(&mut log.vertex));
    news
}

/// The words of Docker Compose: the lines of the Dockerfile, and what is wrong with them.
fn explain(error: &api::Error, service: Option<&str>) -> String {
    let api::Error { message, excerpt, .. } = error;
    if message.starts_with("unable to prepare context") {
        return message.clone();
    }
    let service = service.map_or(String::new(), |service| format!("target {service}: "));
    format!("{excerpt}{service}failed to solve: {message}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::Environment;
    use wci_api::build::{Log, Vertex};

    /// Services that start from others, and the folders with their files.
    fn project(services: &[(&str, &str, &[&str])]) -> Project {
        let mut project = Project { name: "p".into(), ..Project::default() };
        for (name, folder, sources) in services {
            let contexts = sources.iter().map(|name| (name.to_string(), format!("service:{name}")));
            let build = Build {
                context: folder.to_string(),
                additional_contexts: contexts.collect(),
                ..Build::default()
            };
            let mut service = Service::default();
            service.workload.build = Some(build);
            project.services.insert(name.to_string(), service);
        }
        project
    }

    fn order(project: &Project, names: &[&str]) -> Result<Vec<String>> {
        let names = names.iter().map(|name| name.to_string()).collect();
        let before = befores(project, &with_sources(project, &names))?;
        let show = |(name, before): (&str, BTreeSet<&str>)| {
            format!("{name}: {}", before.into_iter().collect::<Vec<_>>().join(" "))
        };
        Ok(before.into_iter().map(show).collect())
    }

    #[test]
    fn starts_with_what_others_need() {
        let services = project(&[
            ("a", "/a", &["b"]),
            ("b", "/b", &["d"]),
            ("c", "/b", &[]),
            ("d", "/d", &[]),
            ("e", "/e", &[]),
        ]);
        assert_eq!(order(&services, &["a"]).unwrap(), ["a: b", "b: d", "d: "]);
        // Two services with the same files do not wait for each other.
        assert_eq!(order(&services, &["b", "c"]).unwrap(), ["b: d", "c: ", "d: "]);
        let services = project(&[("a", "/a", &["b"]), ("b", "/b", &["a"]), ("c", "/c", &[])]);
        let error = order(&services, &["a", "c"]).unwrap_err().message;
        assert!(error.ends_with("start from each other: a, b"), "{error}");
    }

    #[test]
    fn finds_groups_that_have_nothing_to_do_with_each_other() {
        let mut services = project(&[
            ("a", "/a", &["base"]),
            ("b", "/b", &[]),
            ("c", "/c", &["base"]),
            ("d", "/d", &[]),
            ("e", "/e", &[]),
            ("base", "/base", &[]),
        ]);
        for name in ["d", "e"] {
            services.services.get_mut(name).unwrap().container.image = "same".into();
        }
        let show = |names: &[&str]| {
            let names = names.iter().map(ToString::to_string).collect();
            let groups = groups(&services, &names).unwrap().into_iter();
            let mut groups: Vec<String> =
                groups.map(|group| group.into_iter().collect::<Vec<_>>().join(" ")).collect();
            groups.sort();
            groups
        };
        assert_eq!(show(&["a", "b", "c", "d", "e"]), ["a c", "b", "d e"]);
        assert_eq!(show(&["a", "base", "e"]), ["a base", "e"]);
        assert_eq!(show(&[]), [""; 0]);
    }

    #[test]
    fn builds_only_what_is_missing() {
        let mut services = project(&[("a", "/a", &["base"]), ("b", "/b", &[]), ("c", "/c", &[])]);
        services.services.get_mut("c").unwrap().container.pull_policy = "build".into();
        services.disabled_services.extend(project(&[("base", "/base", &[])]).services);
        let needed = |images: &[&str]| {
            let names = needed(&services, |image| images.contains(&image));
            names.into_iter().collect::<Vec<_>>().join(" ")
        };
        assert_eq!(needed(&[]), "a b base c");
        assert_eq!(needed(&["p-a", "p-base", "p-c"]), "b c");
    }

    #[test]
    fn arguments_come_from_three_places() {
        let pairs = [("A", Some("file")), ("B", Some("file")), ("C", None), ("D", None)];
        let pairs = pairs.map(|(name, value)| (name.to_string(), value.map(String::from)));
        let build = Build { args: Environment(pairs.into()), ..Build::default() };
        let shell = ["B", "C", "E"].map(|name| (name.to_string(), "shell".to_string()));
        let given = ["B".to_string(), "E=flag=1".into()];
        let found: Vec<_> = arguments(&build, &given, &shell.into()).into_iter().collect();
        let expected = [("A", "file"), ("B", "shell"), ("C", "shell"), ("E", "flag=1")];
        assert_eq!(found, expected.map(|(name, value)| (name.to_string(), value.to_string())));
    }

    #[test]
    fn builds_for_the_platform_of_the_container() {
        let find = |own: &str, all: &[&str], for_all: bool| {
            let mut service = Service::default();
            service.container.platform = own.into();
            let platforms = all.iter().map(|platform| platform.to_string()).collect();
            platform(&service, &Build { platforms, ..Build::default() }, for_all)
        };
        assert_eq!(find("", &[], true), None);
        assert_eq!(find("linux/amd64", &[], true).unwrap(), "linux/amd64");
        assert_eq!(find("", &["linux/arm64"], false).unwrap(), "linux/arm64");
        assert_eq!(find("", &["linux/arm64", "linux/amd64"], false), None);
        assert_eq!(find("linux/b", &["linux/a", "linux/b"], false).unwrap(), "linux/b");
        assert_eq!(find("", &["linux/a", "linux/b"], true).unwrap(), "linux/a,linux/b");
    }

    #[test]
    fn says_what_a_build_does_now() {
        let step = |digest: &str, started: Option<&str>, completed: Option<&str>| Vertex {
            digest: digest.into(),
            name: format!("RUN {digest}"),
            started: started.map(Into::into),
            completed: completed.map(Into::into),
            ..Vertex::default()
        };
        let steps = |vertexes: Vec<Vertex>| News { vertexes, ..News::default() };
        let says = |digest: &str, text: &str| {
            let (vertex, data) = (digest.into(), base64::encode(text.as_bytes()));
            News { logs: vec![Log { vertex, data, ..Log::default() }], ..News::default() }
        };
        let (one, two) = ("1970-01-01T00:00:01Z", "1970-01-01T00:00:02.5Z");
        let mut work = Work::default();
        let mut after = |news: News| {
            work.add(&news);
            work.now().map(|step| (step.name, step.started, step.output.unwrap_or_default()))
        };
        let is = |name: &str, started, output: &str| {
            Some((name.to_string(), started, output.to_string()))
        };
        assert_eq!(after(steps(vec![step("a", None, None), step("b", None, None)])), None);
        assert_eq!(after(steps(vec![step("a", Some(one), None)])), is("RUN a", 1000, ""));
        assert_eq!(after(steps(vec![step("b", Some(two), None)])), is("RUN b", 2500, ""));
        assert_eq!(after(says("a", "one\ntwo\n\n")), is("RUN a", 1000, "two"));
        assert_eq!(after(says("b", "10%\r\u{1b}[32m 20%\u{1b}[0m\r")), is("RUN b", 2500, "20%"));
        // Somebody hears of a step again when it goes on.
        assert_eq!(after(steps(vec![step("a", Some(one), None)])), is("RUN a", 1000, "two"));
        assert_eq!(after(steps(vec![step("a", Some(one), Some(two))])), is("RUN b", 2500, "20%"));
        assert_eq!(after(says("a", "too late")), is("RUN b", 2500, "20%"));
        assert_eq!(after(steps(vec![step("b", Some(two), Some(two))])), None);
    }

    #[test]
    fn steps_belong_to_a_service() {
        let step =
            |name: &str| Vertex { digest: "s".into(), name: name.into(), ..Vertex::default() };
        let news = News {
            vertexes: vec![step("[build 1/2] FROM a"), step("exporting to image")],
            logs: vec![Log { vertex: "s".into(), ..Log::default() }],
            ..News::default()
        };
        let names = |service| {
            let news = in_operation(news.clone(), "1f", service);
            assert_eq!((&*news.vertexes[0].digest, &*news.logs[0].vertex), ("1f/s", "1f/s"));
            news.vertexes.into_iter().map(|step| step.name).collect::<Vec<_>>()
        };
        assert_eq!(names(None), ["[build 1/2] FROM a", "exporting to image"]);
        assert_eq!(names(Some("web")), ["[web build 1/2] FROM a", "[web] exporting to image"]);
    }
}
