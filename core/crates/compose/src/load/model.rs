//! Puts all files of a project together into one model.

use super::canonical::{canonical, entries, set_defaults};
use super::cauldron::{self, Cauldron, Parts};
use super::find::{Request, is_on};
use super::interpolate::interpolate;
use super::merge::merge;
use super::normalize::normalize;
use super::paths::Folders;
use super::unique::unique_everywhere;
use super::{check, schema, swarm};
use crate::env_file::{self, Variables};
use crate::files::{Files, Kind, Sources, join};
use crate::path::{Path, Step};
use crate::problem::{MOST_PROBLEMS, Problem, Problems, Result, Severity, sort_out};
use crate::project::{self, Follow, Project, Service, locate};
use crate::room::{Deadline, Room, room};
use crate::template::Lookup;
use crate::value::{Map, Node, Span, Value};
use crate::yaml::{self, Document};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet};

/// What came out of reading a project.
#[derive(Clone, Debug)]
pub struct Loaded {
    pub sources: Sources,
    /// Everything that is wrong or strange. There is a project if none of this is an error.
    pub problems: Vec<Problem>,
    pub model: Option<Model>,
    /// Not there if something is wrong, or without interpolation.
    pub project: Option<Project>,
    /// What the file `.cauldron` says besides this, if there is one.
    pub cauldron: Option<Cauldron>,
    pub origin: Origin,
    is_good: bool,
}

/// How somebody has chosen the project. Commands that can do without its files need to know.
#[derive(Clone, Debug, Default)]
pub struct Origin {
    /// The name from the request or from `COMPOSE_PROJECT_NAME`.
    pub name: Option<String>,
    /// The request or `COMPOSE_FILE` names the files. Otherwise they are the ones that are there.
    pub names_files: bool,
    pub has_files: bool,
}

impl Loaded {
    pub fn is_good(&self) -> bool {
        self.is_good
    }
}

/// A project as it is written, with everything in its long form and all files put together.
#[derive(Clone, Debug)]
pub struct Model {
    pub name: String,
    /// Where relative paths start.
    pub folder: String,
    pub files: Vec<String>,
    /// The files with variables that somebody has named, so not `.env`.
    pub env_files: Vec<String>,
    pub environment: Variables,
    pub profiles: Vec<String>,
    /// Whether names have `_` in between, and not `-`.
    pub is_compatible: bool,
    pub root: Node,
}

/// A few files that belong together: those of the project, or those of one entry of `include`.
#[derive(Clone, Debug, PartialEq)]
pub struct Scope {
    /// Where the paths in the model start. For included files this can be relative itself.
    pub folder: String,
    /// The same folder as a path of the file system.
    pub place: String,
    pub files: Vec<String>,
    pub environment: Variables,
}

impl Scope {
    pub fn of_project(folder: &str, files: Vec<String>, environment: Variables) -> Scope {
        Scope { folder: folder.into(), place: folder.into(), files, environment }
    }
}

/// No file of a project that makes sense is longer than this, in bytes.
const LONGEST_FILE: usize = 4 << 20;

/// What replaces the values of earlier files instead of being merged with them.
pub type Replaced = HashSet<Path>;

pub struct Loader<'a> {
    pub request: &'a Request,
    pub(super) room: Room,
    files: &'a dyn Files,
    sources: RefCell<Sources>,
    /// The numbers of the files that have been read.
    numbers: RefCell<BTreeMap<String, u32>>,
    problems: RefCell<Vec<Problem>>,
    model: RefCell<Option<Model>>,
    project: RefCell<Option<Project>>,
    pub(super) parts: RefCell<Option<Parts>>,
    pub(super) origin: RefCell<Origin>,
    /// What has been included. A project can reach the same files in several ways.
    pub(super) included: RefCell<Vec<(Scope, Node)>>,
}

impl<'a> Loader<'a> {
    pub fn new(request: &'a Request, files: &'a dyn Files) -> Loader<'a> {
        Loader {
            request,
            room: room(),
            files,
            sources: RefCell::default(),
            numbers: RefCell::default(),
            problems: RefCell::default(),
            model: RefCell::default(),
            project: RefCell::default(),
            parts: RefCell::default(),
            origin: RefCell::default(),
            included: RefCell::default(),
        }
    }

    pub fn finish(self, result: Result<()>) -> Loaded {
        let mut problems = self.problems.into_inner();
        let is_good = result.is_ok();
        problems.extend(result.err().into_iter().flat_map(|problems| problems.0));
        let model = self.model.into_inner();
        if let Some(model) = &model {
            locate(&mut problems, &model.root);
        }
        cauldron::in_their_words(&mut problems);
        // Files with problems are read from the top.
        problems.sort_by_key(|problem| {
            (problem.severity == Severity::Error, problem.span.unwrap_or_default())
        });
        Loaded {
            sources: self.sources.into_inner(),
            problems: sort_out(problems),
            model,
            project: self.project.into_inner().filter(|_| is_good),
            cauldron: self.parts.into_inner().map(|parts| parts.cauldron),
            origin: self.origin.into_inner(),
            is_good,
        }
    }

    pub fn warn(&self, message: impl Into<String>) {
        self.problems.borrow_mut().push(Problem::warning(message));
    }

    /// Keeps the warnings. Fails if there are errors, too.
    pub fn report(&self, problems: Vec<Problem>) -> Result<()> {
        let is_error = |problem: &Problem| problem.severity == Severity::Error;
        let (errors, warnings) = problems.into_iter().partition(is_error);
        let mut kept = self.problems.borrow_mut();
        kept.extend::<Vec<_>>(warnings);
        // Every service that reads a file has the same ones.
        if kept.len() > 2 * MOST_PROBLEMS {
            *kept = sort_out(std::mem::take(&mut *kept));
        }
        Problems::check(errors)
    }

    /// Keeps the warnings, and returns the errors.
    fn failure(&self, problems: Vec<Problem>) -> Problems {
        self.report(problems).err().unwrap_or(Problems(Vec::new()))
    }

    pub fn files(&self) -> &dyn Files {
        self.files
    }

    pub fn deadline(&self) -> Option<&Deadline> {
        self.request.deadline.as_ref()
    }

    pub fn check_time(&self) -> Result<()> {
        if let Some(deadline) = self.deadline() {
            deadline.check()?;
        }
        Ok(())
    }

    pub async fn kind(&self, path: &str) -> Option<Kind> {
        if self.request.contents.contains_key(path) {
            return Some(Kind::File);
        }
        self.files.kind(path).await
    }

    /// The number and the text of a file. `place` is where somebody has written its name.
    pub async fn open(&self, path: &str, place: Option<Span>) -> Result<(u32, String)> {
        self.check_time()?;
        if let Some((number, text)) = self.opened(path) {
            self.room.take(1000 + text.len())?;
            return Ok((number, text));
        }
        let fail = |message: String| Problem::error(message).at(place.unwrap_or_default());
        let text = match self.request.contents.get(path) {
            Some(text) => text.clone(),
            None if path == "-" => return Err("there is no standard input to read from".into()),
            None => {
                if self.files.kind(path).await == Some(Kind::Folder) {
                    return Err(fail(format!("{path} is a directory")).into());
                }
                let bytes = self.files.read(path).await.map_err(|error| {
                    let reason = match error.kind() {
                        std::io::ErrorKind::NotFound => "no such file or directory".into(),
                        std::io::ErrorKind::PermissionDenied => "permission denied".into(),
                        _ => error.to_string(),
                    };
                    fail(format!("open {path}: {reason}"))
                })?;
                String::from_utf8(bytes).map_err(|_| fail(format!("{path} is not UTF-8 text")))?
            }
        };
        if text.len() > LONGEST_FILE {
            return Err(fail(format!("{path} is too large")).into());
        }
        self.room.take(1000 + text.len())?;
        let number = self.sources.borrow_mut().add(path, text.clone());
        self.numbers.borrow_mut().insert(path.into(), number);
        Ok((number, text))
    }

    /// All documents of a file. `is_main` says that nothing else in the project refers to it.
    pub fn documents(
        &self,
        path: &str,
        number: u32,
        text: &str,
        is_main: bool,
    ) -> Result<Vec<Document>> {
        self.check_time()?;
        // Docker Compose first looks for a name in the main files, and does not say then in which
        // one it has found an error.
        let looks_for_name = is_main && self.origin.borrow().name.is_none();
        let documents = yaml::read_until(text, number, self.deadline()).map_err(|problems| {
            if self.deadline().is_some_and(Deadline::is_over) {
                return problems;
            }
            problems.in_full(|text| {
                let has_no_file = text.starts_with("non-string key")
                    || looks_for_name && text.starts_with(yaml::SYNTAX);
                if has_no_file { text.into() } else { format!("failed to parse {path}: {text}") }
            })
        })?;
        self.room.take(documents.iter().map(|document| document.node.size()).sum())?;
        Ok(documents)
    }

    /// The path of the file where something is written.
    pub fn path_of(&self, place: Span) -> String {
        let sources = self.sources.borrow();
        sources.get(place.file).map_or(String::new(), |source| source.path.clone())
    }

    /// The number and the text of a file that has been read before.
    pub fn opened(&self, path: &str) -> Option<(u32, String)> {
        let number = *self.numbers.borrow().get(path)?;
        let text = self.sources.borrow().get(number)?.text.clone();
        Some((number, text))
    }

    /// The variables of several files. They can use each other, and those of `environment`.
    pub async fn read_env_files(
        &self,
        files: &[String],
        environment: &Variables,
    ) -> Result<Variables> {
        let mut found = Variables::new();
        for path in files {
            self.check_time()?;
            if self.kind(path).await.is_none() {
                return Err(format!("couldn't find env file: {path}").into());
            }
            let (number, text) = self.open(path, None).await?;
            self.room.take(env_file::size(&found))?;
            let before = found.clone();
            let value = |name: &str| environment.get(name).or_else(|| before.get(name));
            let lookup = |name: &str| self.room.value(value(name));
            let mut problems = Vec::new();
            let result =
                env_file::read(&text, number, &self.room, &lookup, &mut found, &mut problems);
            self.report(problems)?;
            result?;
        }
        Ok(found)
    }

    pub async fn load_project(
        &self,
        scope: Scope,
        name: String,
        profiles: Vec<String>,
    ) -> Result<()> {
        let request = self.request;
        let environment = scope.environment.clone();
        let mut scope = scope;
        // Without interpolation, only the name of the project gets into the model.
        if !self.request.interpolate {
            scope.environment.retain(|name, _| name == "COMPOSE_PROJECT_NAME");
        }
        *self.model.borrow_mut() = Some(Model {
            name: name.clone(),
            folder: scope.folder.clone(),
            files: scope.files.clone(),
            env_files: request.env_files.iter().map(|file| join(&request.folder, file)).collect(),
            is_compatible: request.compatible || is_on(&environment, "COMPOSE_COMPATIBILITY"),
            environment,
            profiles,
            root: Node::new(Map::default(), Span::NOWHERE),
        });
        let mut root = self.read(&scope, &[], self.request.resolve_paths).await?;
        // A file `.cauldron` does not need to have anything for Compose.
        if root.map().is_none_or(Map::is_empty) && self.parts.borrow().is_none() {
            return Err("empty compose file".into());
        }
        if name.is_empty() {
            return Err("project name must not be empty".into());
        }
        if request.warns_about_swarm {
            self.report(swarm::warnings(&root))?;
        }
        if self.request.normalize {
            self.check_time()?;
            if let Some(map) = root.map_mut() {
                map.insert("name", Node::new(name.as_str(), Span::NOWHERE));
            }
            let lookup = |name: &str| self.room.value(scope.environment.get(name));
            let result = normalize(&mut root, &name, &lookup, &self.room);
            self.room.check()?;
            self.keep(&root);
            self.report(result)?;
        }
        self.keep(&root);
        // A model with variables in it has no types.
        if self.request.interpolate {
            let model = self.model.borrow().clone().expect("there is a model");
            let resolves = self.request.resolve_environment;
            let mut project = self.typed(&model, &self.request.services, resolves).await?;
            // A box, because it reads a whole project once more.
            Box::pin(self.read_dev(&model, &mut project, &scope)).await?;
            if let Some(parts) = &*self.parts.borrow() {
                project.on_demand = parts.cauldron.on_demand.clone();
            }
            *self.project.borrow_mut() = Some(project);
        }
        Ok(())
    }

    /// The project of a model, with these services and all that they need. Without names, it has all
    /// of them.
    pub(super) async fn typed(
        &self,
        model: &Model,
        services: &[String],
        resolves: bool,
    ) -> Result<Project> {
        // Each one has all fields then, also those that nobody has written.
        let kinds = ["services", "jobs"].map(|kind| model.root.get(kind).and_then(Node::map));
        for service in kinds.into_iter().flatten().flat_map(Map::values) {
            self.check_time()?;
            let hooks = service.get("pre_start").and_then(Node::list).map_or(0, Vec::len);
            self.room.take(2 * size_of::<Service>() * (1 + hooks))?;
        }
        self.check_time()?;
        let (mut project, problems) = Project::read(model);
        self.report(problems)?;
        for service in project.services.values_mut().chain(project.disabled_services.values_mut()) {
            // The scale is the number of replicas, if both are there.
            if let (Some(scale), Some(deploy)) = (service.scale, &mut service.deploy)
                && deploy.replicas.is_none()
            {
                deploy.replicas = Some(scale);
            }
        }
        if self.request.check_consistency {
            self.report(project::check(&project))?;
        }
        if self.request.with_jobs {
            for name in services {
                project.use_job(name)?;
            }
        }
        project.enable(services);
        project.select(services, Follow::Dependencies)?;
        if !self.request.all_resources {
            project.forget_unused();
        }
        self.read_service_files(&mut project, resolves).await?;
        Ok(project)
    }

    /// Remembers the model as far as it is, so that there is an outline if something goes wrong.
    fn keep(&self, root: &Node) {
        if let Some(model) = &mut *self.model.borrow_mut() {
            model.root = root.clone();
        }
    }

    /// Reads all files of a scope into one model. `open` are the files that include it.
    pub async fn read(&self, scope: &Scope, open: &[String], resolve_paths: bool) -> Result<Node> {
        let mut model = Node::new(Map::default(), Span::NOWHERE);
        for path in &scope.files {
            let (number, text) = self.open(path, None).await?;
            let mut open = open.to_vec();
            open.push(path.clone());
            let is_main = open.len() == 1;
            let documents = match self.part_for_compose(path).filter(|_| is_main) {
                Some(documents) => documents,
                None => self.documents(path, number, &text, is_main)?,
            };
            for document in documents {
                self.check_time()?;
                model = self.add(document, scope, &open, model).await?;
                if open.len() == 1 {
                    self.keep(&model);
                }
            }
        }
        self.check_time()?;
        set_defaults(&mut model);
        if self.request.validate {
            self.report(check::check(&model))?;
        }
        if resolve_paths {
            self.report(self.folders(&scope.folder).resolve(&mut model))?;
        }
        resolve_environment(&mut model, &|name| self.room.value(scope.environment.get(name)));
        self.room.check()?;
        Ok(model)
    }

    pub fn folders<'f>(&'f self, base: &'f str) -> Folders<'f> {
        Folders {
            base,
            home: self.request.environment.get("HOME").map(String::as_str),
            name: self.model.borrow().as_ref().map(|it| it.name.clone()).unwrap_or_default(),
            is_volume: self.files.owner().is_some_and(|(kind, _)| kind == "volume"),
        }
    }

    /// Puts a document over what other files say already. `open` ends with the file it is in.
    async fn add(
        &self,
        document: Document,
        scope: &Scope,
        open: &[String],
        mut model: Node,
    ) -> Result<Node> {
        let root = Path::root();
        let (mut node, replaced, mut problems) = self.prepare(document, &scope.environment)?;
        if let Some(include) = node.map_mut().and_then(|map| map.remove("include")) {
            problems.extend(self.include(include, &mut node, scope, open, &replaced).await);
        }
        remove(&mut model, &root, &replaced);
        problems.extend(self.extend(&mut node, scope, &replaced).await);
        let file = open.last().expect("it ends with the file");
        self.put_over(model, node, problems, file, open.len() == 1)
    }

    /// Merges a document with what other files say already. `problems` are those that it has until
    /// now. Everybody can see the result if `is_main` is set.
    pub(super) fn put_over(
        &self,
        model: Node,
        node: Node,
        mut problems: Vec<Problem>,
        file: &str,
        is_main: bool,
    ) -> Result<Node> {
        let root = Path::root();
        let merged = merge(model, node, &root).and_then(|mut model| {
            unique_everywhere(&mut model, &root)?;
            Ok(model)
        });
        let mut model = match merged {
            Ok(model) => model,
            Err(more) => {
                problems.extend(more.0);
                return Err(self.failure(problems));
            }
        };
        // Every document costs as much time as everything before it.
        self.room.take(model.size())?;
        self.check_time()?;
        if self.request.validate {
            let checked = schema::check_until(&model, self.deadline())?;
            problems.extend(checked.into_iter().map(|problem| {
                let full = format!("validating {file}: {}", problem.text());
                problem.in_full(full)
            }));
        }
        self.check_time()?;
        if is_main {
            self.keep(&model);
        }
        self.report(problems)?;
        if self.request.validate
            && let Some(map) = model.map_mut()
            && map.contains("version")
        {
            let message = "the attribute `version` is obsolete, it will be ignored, please remove \
                           it to avoid potential confusion";
            let problem = Problem::warning(message).at(map.key_span("version"));
            let problem = problem.in_full(format!("{file}: {message}"));
            self.report(vec![problem.field(&root.key("version"))])?;
            map.remove("version");
        }
        self.report(canonical(&mut model, !self.request.interpolate))?;
        omit_empty(&mut model);
        unique_everywhere(&mut model, &root)?;
        Ok(model)
    }

    /// Replaces the variables of a document, and renames the fields that were extensions before.
    /// Returns what replaces the values of earlier files, and what is wrong.
    pub fn prepare(
        &self,
        document: Document,
        environment: &Variables,
    ) -> Result<(Node, Replaced, Vec<Problem>)> {
        let Document { mut node, mut replaced } = document;
        if node.map().is_none() {
            let problem = Problem::error("top-level object must be a mapping").at(node.span);
            return Err(problem.into());
        }
        let mut problems = Vec::new();
        if self.request.interpolate {
            self.check_time()?;
            let lookup = |name: &str| self.room.value(environment.get(name));
            interpolate(&mut node, &Path::root(), &lookup, &mut problems);
            self.room.check()?;
            self.check_time()?;
        }
        promote(&mut node)?;
        let aliases: Vec<Path> = replaced.iter().filter_map(promoted).collect();
        replaced.extend(aliases);
        Ok((node, replaced.into_iter().collect(), problems))
    }
}

/// `x-develop` and `x-initialSync` had these names before the specification took them over.
fn promote(node: &mut Node) -> Result<()> {
    for (name, service) in entries(node.get_mut("services")) {
        let path = Path::of("services").key(name).key("develop");
        rename(service, "x-develop", "develop", &path)?;
        let watch = service.get_mut("develop").and_then(|develop| develop.get_mut("watch"));
        for (index, item) in super::canonical::items(watch).enumerate() {
            let path = path.key("watch").item(index).key("initial_sync");
            rename(item, "x-initialSync", "initial_sync", &path)?;
        }
    }
    Ok(())
}

/// If both names are there, the new one counts more.
fn rename(node: &mut Node, from: &str, to: &str, path: &Path) -> Result<()> {
    let Some(map) = node.map_mut() else { return Ok(()) };
    let key = map.key_span(from);
    let Some(old) = map.remove(from) else { return Ok(()) };
    let node = match map.remove(to).filter(|node| !node.is_null()) {
        Some(new) => merge(old, new, path)?,
        None => old,
    };
    map.insert_at(to, key, node);
    Ok(())
}

/// The path that a field has after `promote`, if that changes it.
fn promoted(path: &Path) -> Option<Path> {
    let mut steps = path.steps().to_vec();
    let key = |step: Option<&Step>, name: &str| step == Some(&Step::Key(name.into()));
    let mut changed = false;
    if key(steps.first(), "services") && key(steps.get(2), "x-develop") {
        steps[2] = Step::Key("develop".into());
        changed = true;
    }
    if key(steps.get(3), "watch") && key(steps.get(5), "x-initialSync") {
        steps[5] = Step::Key("initial_sync".into());
        changed = true;
    }
    changed.then(|| steps.into())
}

/// Removes the entries that a later file replaces as a whole. Items of lists stay.
pub fn remove(node: &mut Node, path: &Path, replaced: &Replaced) {
    if replaced.is_empty() {
        return;
    }
    if let Some(map) = node.map_mut() {
        map.retain(|key, node| {
            let path = path.key(key);
            let keep = !replaced.contains(&path);
            if keep {
                remove(node, &path, replaced);
            }
            keep
        });
    }
}

pub fn omit_empty(model: &mut Node) {
    for kind in ["services", "jobs"] {
        for (_, service) in entries(model.get_mut(kind)) {
            if let Some(servers) = service.get_mut("dns").and_then(Node::list_mut) {
                servers.retain(|server| !server.is_null() && server.text() != Some(""));
            }
        }
    }
}

/// Fills in the values of variables that have only a name, and those of secrets and configs.
pub(super) fn resolve_environment(model: &mut Node, lookup: Lookup) {
    for kind in ["services", "jobs"] {
        for (_, service) in entries(model.get_mut(kind)) {
            for variable in super::canonical::items(service.get_mut("environment")) {
                if let Some(name) = variable.text()
                    && let Some(value) = lookup(name)
                {
                    variable.value = format!("{name}={value}").into();
                }
            }
        }
    }
    for (kind, field) in [("secrets", SECRET), ("configs", "content")] {
        for (_, resource) in entries(model.get_mut(kind)) {
            let value = resource.text_of("environment").and_then(lookup);
            if let (Some(value), Value::Map(map)) = (value, &mut resource.value) {
                map.insert(field, Node::new(value, Span::NOWHERE));
            }
        }
    }
}

/// Where the value of a secret is. It must not be written into any output.
pub const SECRET: &str = "x-#value";
