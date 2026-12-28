//! The file `.cauldron`, in which a project says what its dev environment needs. For Compose, it is one
//! more file that lies on top of the others. These words in it are not for Compose: `dev`, `needs`,
//! and `start` for a service. `docs/cauldron-file.md` describes them.

use super::canonical::set_defaults;
use super::check;
use super::model::{Loader, Model, Scope, resolve_environment};
use super::normalize::normalize;
use super::schema;
use crate::env_file::Variables;
use crate::files::{clean, name_of};
use crate::path::{Path, Step};
use crate::problem::{Problem, Problems, Result};
use crate::project::{Project, Service, locate};
use crate::value::{Map, Node, Span, Value};
use crate::yaml::Document;
use serde_json::Value as Json;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::environments::NeedKind;
use wci_api::references::reference;

pub const NAME: &str = ".cauldron";

/// `dev` is read as a service with this name, which no real one has.
const DEV: &str = ".dev";

/// Compose wants an image for every service, but this one can come from the files of the project.
const NO_IMAGE: &str = "cauldron.invalid/none";

/// Words of a service that have no effect in `dev`, and what to use instead.
const USELESS: [(&str, &str); 15] = [
    ("attach", ""),
    ("command", "`run` starts a program each time that somebody opens the project"),
    ("container_name", ""),
    ("develop", "its container sees every change of a file"),
    ("entrypoint", "`run` starts a program each time that somebody opens the project"),
    ("links", "it reaches all services by their names"),
    ("network_mode", "it is in the networks of all services"),
    ("networks", "it is in the networks of all services"),
    ("post_start", "use `setup` or `run`"),
    ("pre_start", "use `setup`"),
    ("pre_stop", ""),
    ("profiles", ""),
    ("restart", ""),
    ("scale", ""),
    ("volumes_from", ""),
];

/// What `dev` does not take over from a service that it extends. That one runs next to it, and there
/// can be only one of these.
const STAYS: [&str; 4] = ["expose", "healthcheck", "labels", "ports"];

/// `setup` and `run` wait for these services. The container itself never does.
const WAITS_FOR: &str = "depends_on";

/// Where the project is in the container. For a service, it is where its program begins.
const FOLDER: &str = "working_dir";

/// The service in whose place people work.
const SERVICE: &str = "service";

/// The name of the container to work in.
pub fn container(project: &str) -> String {
    format!("{project}-dev")
}

/// What only this file can say.
#[derive(Clone, Debug, Default)]
pub struct Cauldron {
    /// The path of the file.
    pub file: String,
    pub dev: Option<Dev>,
    /// In the order of the file.
    pub needs: Vec<Need>,
    /// The services that are made, but do not start with the others.
    pub on_demand: BTreeSet<String>,
}

/// The container in which people work.
#[derive(Clone, Debug, Default)]
pub struct Dev {
    /// A project that has this container as its only service. The service has no image if the file
    /// does not say one.
    pub project: Project,
    pub service: String,
    /// Not there if the file says nothing about it. An empty list means that nothing has to run.
    pub setup: Option<Vec<Command>>,
    pub run: Vec<Command>,
    /// The services that have to be ready before one of these commands runs.
    pub waits_for: Vec<String>,
    /// The service whose place it takes. The project does not have that one any more.
    pub instead_of: Option<Service>,
    /// How the others call it: by that name, and by those of the services in its network.
    pub aliases: Vec<String>,
    /// Where the project is in it, if that is not the usual place.
    pub folder: Option<String>,
    /// What is added to its image.
    pub features: Vec<Feature>,
    /// The names of features that come before the others.
    pub feature_order: Vec<String>,
}

/// Something that is added to an image, by a script from a registry or from the project. The words are
/// those of `features` in `devcontainer.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Feature {
    /// `ghcr.io/devcontainers/features/node:1`, or `./FOLDER` of the project.
    pub name: String,
    pub options: BTreeMap<String, String>,
}

impl Feature {
    /// Instead of its options, there can be only its version. Nothing if somebody has switched it off.
    pub fn read(name: &str, options: &Json) -> Option<Feature> {
        let options = match options {
            Json::Bool(false) => return None,
            Json::Object(all) => all
                .iter()
                .filter_map(|(name, value)| Some((name.clone(), Feature::text(value)?)))
                .collect(),
            Json::String(version) => BTreeMap::from([("version".into(), version.clone())]),
            _ => BTreeMap::new(),
        };
        Some(Feature { name: name.into(), options })
    }

    /// The value of an option, as a script has it.
    pub fn text(value: &Json) -> Option<String> {
        match value {
            Json::String(text) => Some(text.clone()),
            Json::Bool(_) | Json::Number(_) => Some(value.to_string()),
            _ => None,
        }
    }

    fn of(name: &str, node: &Node) -> Option<Feature> {
        let options = match node.map() {
            Some(map) => map.iter().map(|(name, node)| (name.to_string(), plain(node))).collect(),
            None => plain(node),
        };
        Feature::read(name, &options)
    }
}

fn plain(node: &Node) -> Json {
    match &node.value {
        Value::Bool(value) => Json::Bool(*value),
        Value::Null => Json::Null,
        other => Json::String(other.to_string()),
    }
}

/// A line for a shell.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Command {
    pub name: Option<String>,
    pub line: String,
}

/// Something that people have to bring along.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Need {
    pub kind: NeedKind,
    /// The name of a variable, or a path such as `~/.aws`.
    pub name: String,
    /// What it is for. It can be empty.
    pub why: String,
    pub is_optional: bool,
    pub default: Option<String>,
    /// Where a container has the file, if that is not the same place.
    pub to: Option<String>,
    /// Whether the project may change the file.
    pub write: bool,
}

/// A file as far as it can be read without the others.
#[derive(Default)]
pub(super) struct Parts {
    pub cauldron: Cauldron,
    /// What is for Compose.
    documents: Vec<Document>,
    /// What `dev` says to Compose.
    dev: Vec<Document>,
    /// The services that `dev` waits for, and where it says so.
    waits_for: Vec<(String, Span)>,
    /// The service whose place it takes, and where it says so.
    instead_of: Option<(String, Span)>,
}

impl Loader<'_> {
    /// Reads the file if it is one of those of the project. This comes before everything else,
    /// because the others can use its variables.
    pub(super) fn read_cauldron(&self, files: &[String]) -> Result<()> {
        let Some(path) = files.iter().find(|path| name_of(path) == NAME) else { return Ok(()) };
        let (number, text) = self.opened(path).expect("the files are open");
        let mut parts = Parts::default();
        parts.cauldron.file = path.clone();
        for document in self.documents(path, number, &text, true)? {
            if self.request.validate {
                let problems = schema::check_cauldron(&document.node, self.deadline())?.into_iter();
                let problems = problems.map(|problem| {
                    let full = format!("validating {path}: {}", problem.text());
                    problem.in_full(full)
                });
                self.report(problems.collect())?;
            }
            self.report(parts.take(document))?;
        }
        *self.parts.borrow_mut() = Some(parts);
        Ok(())
    }

    /// The variables that the project needs, for those that have no other value. If there is no
    /// default, this is a place for the value: only the engine knows that, and it fills it in when a
    /// program starts. So the value is in no file and in no settings of a container.
    pub(super) fn needed_variables(&self) -> Variables {
        let parts = self.parts.borrow();
        let needs = parts.iter().flat_map(|parts| &parts.cauldron.needs);
        let needs = needs.filter(|need| need.kind == NeedKind::Variable);
        let value = |need: &Need| need.default.clone().unwrap_or_else(|| reference(&need.name));
        needs.map(|need| (need.name.clone(), value(need))).collect()
    }

    /// What Compose has to read of this file. Nothing if it is another one, which is all for
    /// Compose.
    pub(super) fn part_for_compose(&self, path: &str) -> Option<Vec<Document>> {
        let mut parts = self.parts.borrow_mut();
        let parts = parts.as_mut().filter(|parts| parts.cauldron.file == path)?;
        Some(std::mem::take(&mut parts.documents))
    }

    /// Reads what `dev` says to Compose. `all` and `project` are the project without it. If it takes
    /// the place of a service, `project` loses that one.
    pub(super) async fn read_dev(
        &self,
        all: &Model,
        project: &mut Project,
        scope: &Scope,
    ) -> Result<()> {
        let instead_of;
        let documents = match &mut *self.parts.borrow_mut() {
            Some(parts) if parts.cauldron.dev.is_some() => {
                let is_there = |name: &str| {
                    project.services.contains_key(name)
                        || project.disabled_services.contains_key(name)
                };
                let unknown = parts.waits_for.iter().filter(|(name, _)| !is_there(name));
                let problems = unknown.map(|(name, place)| {
                    let text = format!("dev.{WAITS_FOR}: there is no service {name}");
                    Problem::error(text).at(*place).field(&Path::of("dev").key(WAITS_FOR))
                });
                let mut problems: Vec<_> = problems.collect();
                instead_of = parts.instead_of.take();
                if let Some((name, place)) = instead_of.as_ref().filter(|it| !is_there(&it.0)) {
                    let text = format!("dev.{SERVICE}: there is no service {name}");
                    let field = Path::of("dev").key(SERVICE);
                    problems.push(Problem::error(text).at(*place).field(&field));
                }
                Problems::check(problems)?;
                std::mem::take(&mut parts.dev)
            }
            _ => return Ok(()),
        };
        let mut root = Node::new(Map::default(), Span::NOWHERE);
        for document in documents {
            root = self.add_dev(document, all, scope, root).await?;
        }
        let map = root.map_mut().expect("it has services");
        // It can use everything that the services share.
        for kind in ["networks", "volumes", "secrets", "configs", "models"] {
            if let Some(shared) = all.root.get(kind) {
                map.insert(kind, shared.clone());
            }
        }
        let own = self.finish_dev(Model { root, ..all.clone() }, scope).await?;
        if let Some(parts) = &mut *self.parts.borrow_mut()
            && let Some(dev) = &mut parts.cauldron.dev
        {
            (dev.project, dev.service) = (own, DEV.into());
            let name = instead_of.map(|(name, _)| name).unwrap_or_default();
            if let Some((service, together)) = project.replace(&name, &container(&all.name)) {
                if dev.waits_for.is_empty() {
                    dev.waits_for = service.workload.depends_on.0.keys().cloned().collect();
                }
                dev.aliases = together.into_iter().collect();
                dev.instead_of = Some(service);
            }
        }
        Ok(())
    }

    async fn add_dev(
        &self,
        document: Document,
        all: &Model,
        scope: &Scope,
        root: Node,
    ) -> Result<Node> {
        let (mut node, replaced, mut problems) = self.prepare(document, &scope.environment)?;
        // `extends` can name every service of the project.
        let others = all.root.get("services").and_then(Node::map);
        if let Some(services) = node.get_mut("services").and_then(Node::map_mut) {
            for (name, service) in others.into_iter().flat_map(Map::iter) {
                let mut service = service.clone();
                if let Some(service) = service.map_mut() {
                    STAYS.iter().for_each(|word| _ = service.remove(word));
                }
                services.insert(name, service);
            }
        }
        problems.extend(self.extend(&mut node, scope, &replaced).await);
        if let Some(services) = node.get_mut("services").and_then(Node::map_mut) {
            services.retain(|name, _| name == DEV);
            if let Some(dev) = services.get_mut(DEV).and_then(Node::map_mut) {
                // Another service can have them, and `dev` extends it.
                for word in USELESS.into_iter().map(|(word, _)| word).chain([WAITS_FOR, FOLDER]) {
                    dev.remove(word);
                }
                if !dev.contains("image") && !dev.contains("build") {
                    dev.insert("image", Node::new(NO_IMAGE, Span::NOWHERE));
                }
            }
        }
        self.put_over(root, node, problems, NAME, false)
    }

    async fn finish_dev(&self, mut model: Model, scope: &Scope) -> Result<Project> {
        let root = &mut model.root;
        let report = |mut problems: Vec<Problem>, root: &Node| {
            locate(&mut problems, root);
            self.report(problems)
        };
        set_defaults(root);
        report(check::check(root), root)?;
        let problems = self.folders(&scope.folder).resolve(root);
        report(problems, root)?;
        let lookup = |name: &str| self.room.value(scope.environment.get(name));
        resolve_environment(root, &lookup);
        let problems = normalize(root, &model.name, &lookup, &self.room);
        self.room.check()?;
        report(problems, root)?;
        // Nobody has to wait for a file to work on the project, or to write this file.
        let dev = root.get_mut("services").and_then(|services| services.get_mut(DEV));
        let files = dev.and_then(|dev| dev.get_mut("env_file")).and_then(Node::list_mut);
        for file in files.into_iter().flatten().filter_map(Node::map_mut) {
            file.insert("required", Node::new(false, Span::NOWHERE));
        }
        let result = self.typed(&model, &[DEV.into()], true).await;
        let mut project = result.map_err(|mut problems| {
            locate(&mut problems.0, &model.root);
            problems
        })?;
        project.forget_unused();
        if let Some(service) = project.services.get_mut(DEV)
            && service.container.image == NO_IMAGE
        {
            service.container.image.clear();
        }
        Ok(project)
    }
}

impl Parts {
    /// Takes a document apart. Returns what has no effect.
    fn take(&mut self, mut document: Document) -> Vec<Problem> {
        let mut problems = Vec::new();
        let Some(map) = document.node.map_mut() else {
            self.documents.push(document);
            return problems;
        };
        let (dev_key, dev) = (map.key_span("dev"), map.remove("dev"));
        if let Some(needs) = map.remove("needs") {
            for need in read_needs(&needs) {
                self.cauldron.needs.retain(|old| (old.kind, &old.name) != (need.kind, &need.name));
                self.cauldron.needs.push(need);
            }
        }
        if let Some(services) = map.get_mut("services").and_then(Node::map_mut) {
            let names: Vec<String> = services.keys().map(String::from).collect();
            for name in names {
                let service = services.get_mut(&name).and_then(Node::map_mut);
                if service.is_some_and(|service| service.remove("start").is_some()) {
                    self.cauldron.on_demand.insert(name);
                }
            }
        }
        if !map.is_empty() {
            self.documents.push(document);
        }
        let Some(mut dev) = dev.filter(|dev| dev.map().is_some()) else { return problems };
        let own = self.cauldron.dev.get_or_insert_default();
        let map = dev.map_mut().expect("this has been checked");
        if let Some(setup) = map.remove("setup").filter(|setup| !setup.is_null()) {
            own.setup = Some(commands(&setup));
        }
        if let Some(run) = map.remove("run").filter(|run| !run.is_null()) {
            own.run = commands(&run);
        }
        if let Some(services) = map.remove(WAITS_FOR) {
            self.waits_for = names(&services);
            own.waits_for = self.waits_for.iter().map(|(name, _)| name.clone()).collect();
        }
        let place = map.key_span(FOLDER);
        if let Some(folder) = map.remove(FOLDER).and_then(|folder| folder.text().map(clean)) {
            if folder.starts_with('/') && folder != "/" && !folder.contains('$') {
                own.folder = Some(folder);
            } else {
                let text = "dev.working_dir has to be a whole path, such as /app".to_string();
                let field = Path::of("dev").key(FOLDER);
                problems.push(Problem::warning(text).at(place).field(&field));
            }
        }
        if let Some(service) = map.remove(SERVICE)
            && let Some(name) = service.text()
        {
            self.instead_of = Some((name.into(), service.span));
            if !map.contains("extends") {
                map.insert("extends", service);
            }
        }
        if let Some(features) = map.remove("features") {
            let all = features.map().map(in_order).unwrap_or_default();
            own.features =
                all.into_iter().filter_map(|(name, node)| Feature::of(name, node)).collect();
        }
        if let Some(order) = map.remove("feature_order") {
            let names = order.list().into_iter().flatten().filter_map(Node::text);
            own.feature_order = names.map(String::from).collect();
        }
        for (word, instead) in USELESS {
            let place = map.key_span(word);
            if map.remove(word).is_some() {
                let end = if instead.is_empty() { "" } else { ": " };
                let text = format!("dev.{word} has no effect{end}{instead}");
                let field = Path::of("dev").key(word);
                problems.push(Problem::warning(text).at(place).field(&field));
            }
        }
        let mut services = Map::default();
        services.insert_at(DEV, dev_key, dev);
        let mut root = Map::default();
        root.insert("services", Node::new(services, dev_key));
        let node = Node::new(root, dev_key);
        self.dev.push(Document { node, replaced: Vec::new() });
        problems
    }
}

/// The entries of a map as somebody has written them.
fn in_order(map: &Map) -> Vec<(&str, &Node)> {
    let mut entries: Vec<_> = map.iter().collect();
    entries.sort_by_key(|(key, _)| map.key_span(key).start);
    entries
}

/// The names in a list, or the keys of a map, with the places where they are written.
fn names(node: &Node) -> Vec<(String, Span)> {
    if let Some(list) = node.list() {
        return list.iter().filter_map(|node| Some((node.text()?.into(), node.span))).collect();
    }
    let map = node.map().map(|map| (map, in_order(map)));
    let entries = map.into_iter().flat_map(|(map, entries)| {
        entries.into_iter().map(|(name, _)| (name.to_string(), map.key_span(name)))
    });
    entries.collect()
}

/// One command, a list of them, or some with names.
fn commands(node: &Node) -> Vec<Command> {
    let command = |name: Option<&str>, node: &Node| {
        let line = node.text()?.trim();
        (!line.is_empty()).then(|| Command { name: name.map(String::from), line: line.into() })
    };
    if let Some(list) = node.list() {
        return list.iter().filter_map(|node| command(None, node)).collect();
    }
    match node.map() {
        Some(map) => {
            in_order(map).into_iter().filter_map(|(name, node)| command(Some(name), node)).collect()
        }
        None => command(None, node).into_iter().collect(),
    }
}

fn read_needs(node: &Node) -> Vec<Need> {
    let mut found = Vec::new();
    for (word, kind) in [("env", NeedKind::Variable), ("files", NeedKind::File)] {
        let Some(node) = node.get(word) else { continue };
        for name in node.list().into_iter().flatten().filter_map(Node::text) {
            found.push(Need { kind, name: name.into(), ..Need::default() });
        }
        for (name, node) in node.map().map(in_order).unwrap_or_default() {
            let is = |word: &str| node.get(word).is_some_and(|it| it.value.to_string() == "true");
            let text = |word: &str| node.text_of(word).map(|text| text.trim().to_string());
            let default = node.get("default").filter(|value| !value.is_null());
            found.push(Need {
                kind,
                name: name.into(),
                why: node.text().map(|text| text.trim().into()).or(text("why")).unwrap_or_default(),
                is_optional: is("optional"),
                default: default.map(|value| value.value.to_string()),
                to: text("to"),
                write: is("write"),
            });
        }
    }
    found
}

/// People have written `dev`, and nothing about a service.
pub(super) fn in_their_words(problems: &mut [Problem]) {
    let own = Path::of("services").key(DEV);
    for problem in problems {
        let field = problem.field.as_ref().map(Path::steps).unwrap_or_default();
        let is_inside = field.len() >= 2 && field[..2] == *own.steps();
        if !is_inside && !problem.text().contains(DEV) {
            continue;
        }
        if is_inside {
            let steps: Vec<Step> =
                [Step::Key("dev".into())].into_iter().chain(field[2..].iter().cloned()).collect();
            problem.field = Some(steps.into());
        }
        let own = [own.to_string(), format!("{DEV:?}"), DEV.into()];
        problem.change_texts(|text| own.iter().fold(text.into(), |it, own| it.replace(own, "dev")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Severity;
    use crate::load::Loaded;
    use crate::load::limits::read;
    use crate::project::fields::Format;

    const COMPOSE: &str = "
services:
  api:
    image: python:3.13-slim
    command: python main.py
    environment:
      LEVEL: ${LOG_LEVEL}
      KEY: ${STRIPE_KEY}
    volumes: [./api:/app]
    depends_on: [db]
  db:
    image: postgres:17
volumes:
  packages:
";

    fn cauldron(loaded: &Loaded) -> &Cauldron {
        loaded.cauldron.as_ref().expect("there is such a file")
    }

    /// For example `2:3 error: ...`.
    fn problems(loaded: &Loaded) -> Vec<String> {
        let problems = loaded.problems.iter().map(|problem| {
            let place = problem.span.unwrap_or(Span::NOWHERE).start;
            let kind = match problem.severity {
                Severity::Error => "error",
                Severity::Warning => "warning",
            };
            let field = problem.field.as_ref().map(ToString::to_string).unwrap_or_default();
            format!("{}:{} {kind} {field}: {}", place.line, place.column, problem.message)
        });
        problems.collect()
    }

    fn names(project: &Project) -> Vec<&str> {
        project.services.keys().map(String::as_str).collect()
    }

    #[test]
    fn one_line_is_enough() {
        let file = "needs: { env: [STRIPE_KEY] }";
        let loaded = read(&[("compose.yaml", COMPOSE), (NAME, file)]);
        let need = Need { kind: NeedKind::Variable, name: "STRIPE_KEY".into(), ..Need::default() };
        assert_eq!(cauldron(&loaded).needs, [need]);
        assert!(cauldron(&loaded).dev.is_none());
        let project = loaded.project.as_ref().unwrap();
        assert_eq!((names(project), &project.files[1][..]), (vec!["api", "db"], "/p/.cauldron"));

        // It also works without any other file.
        let loaded = read(&[(NAME, file)]);
        assert!(loaded.is_good(), "{:?}", loaded.problems);
        assert!(loaded.project.unwrap().services.is_empty());
    }

    #[test]
    fn reads_what_people_have_to_bring_along() {
        let file = r"
needs:
  files:
    ~/.config/gcloud: { why: To deploy, to: ~/gcloud, write: true }
    /etc/hosts:
  env:
    STRIPE_KEY: Test key from dashboard.stripe.com
    A_DSN: { why: Reports errors, optional: true }
    LOG_LEVEL: { default: 3 }
";
        let loaded = read(&[("compose.yaml", COMPOSE), (NAME, file)]);
        let variable = |name: &str, why: &str| Need {
            kind: NeedKind::Variable,
            name: name.into(),
            why: why.into(),
            ..Need::default()
        };
        assert_eq!(
            cauldron(&loaded).needs,
            [
                variable("STRIPE_KEY", "Test key from dashboard.stripe.com"),
                Need { is_optional: true, ..variable("A_DSN", "Reports errors") },
                Need { default: Some("3".into()), ..variable("LOG_LEVEL", "") },
                Need {
                    kind: NeedKind::File,
                    name: "~/.config/gcloud".into(),
                    why: "To deploy".into(),
                    to: Some("~/gcloud".into()),
                    write: true,
                    ..Need::default()
                },
                Need { kind: NeedKind::File, name: "/etc/hosts".into(), ..Need::default() },
            ]
        );
        // The other files can use the value.
        let api = &loaded.project.as_ref().unwrap().services["api"];
        assert_eq!(api.container.environment.0["LEVEL"].as_deref(), Some("3"));
    }

    #[test]
    fn dev_is_like_a_service_and_is_none() {
        let file = r"
dev:
  image: node:${VERSION:-26}
  environment: { NODE_ENV: development }
  volumes: ['packages:/packages', './cache:/cache']
  setup: |
    npm ci
    echo $HOME
  run: { web: npm run dev, api: npm run api }
  depends_on: [db]
services:
  mail:
    image: axllent/mailpit
    start: on-demand
";
        let loaded = read(&[("compose.yaml", COMPOSE), (NAME, file)]);
        assert_eq!(problems(&loaded).len(), 2, "only LOG_LEVEL and STRIPE_KEY have no value");
        let project = loaded.project.as_ref().unwrap();
        assert_eq!(names(project), ["api", "db", "mail"]);
        assert_eq!(project.on_demand, BTreeSet::from(["mail".into()]));
        // What Docker Compose does not know is not in its form of the project.
        let written = format!("{:?}", project.write(Format::Json));
        assert!(!written.contains("on-demand") && !written.contains(DEV), "{written}");

        let dev = cauldron(&loaded).dev.as_ref().unwrap();
        let command = |name: Option<&str>, line: &str| Command {
            name: name.map(String::from),
            line: line.into(),
        };
        // The variable is for the shell.
        assert_eq!(dev.setup, Some(vec![command(None, "npm ci\necho $HOME")]));
        let run = [command(Some("web"), "npm run dev"), command(Some("api"), "npm run api")];
        assert_eq!(dev.run, run);
        assert_eq!(dev.waits_for, ["db"]);
        let service = &dev.project.services[&dev.service];
        assert_eq!(service.container.image, "node:26");
        let sources = service.container.volumes.iter().map(|volume| &volume.source[..]);
        assert_eq!(sources.collect::<Vec<_>>(), ["packages", "/p/cache"]);
        assert_eq!(dev.project.volumes["packages"].name, "p_packages");
    }

    #[test]
    fn dev_can_extend_a_service() {
        let file = "dev: { extends: api, setup: [], environment: { LEVEL: debug } }";
        let loaded = read(&[("compose.yaml", COMPOSE), (NAME, file)]);
        let dev = cauldron(&loaded).dev.as_ref().expect("there is one");
        assert!(loaded.is_good(), "{:?}", problems(&loaded));
        let container = &dev.project.services[&dev.service].container;
        assert_eq!(container.image, "python:3.13-slim");
        assert_eq!(container.environment.0["LEVEL"].as_deref(), Some("debug"));
        assert_eq!((container.volumes[0].source.as_str(), &container.command.0), ("/p/api", &None));
        assert_eq!(dev.setup, Some(Vec::new()));

        // Without an image, the files of the project say which one it is.
        let loaded = read(&[(NAME, "dev: { setup: make }")]);
        let dev = cauldron(&loaded).dev.as_ref().unwrap();
        assert_eq!(dev.project.services[&dev.service].container.image, "");
    }

    #[test]
    fn dev_can_take_the_place_of_a_service() {
        let compose = "
services:
  app:
    image: node:22
    command: sleep infinity
    network_mode: service:db
    volumes: ['..:/workspace']
  db: { image: 'postgres:17', ports: ['5432:5432'], hostname: database }
  mail: { image: axllent/mailpit, network_mode: 'service:app', depends_on: [app] }
  cache: { image: 'redis:7', links: ['app:web'] }
";
        let loaded = read(&[("compose.yaml", compose), (NAME, "dev: { service: app }")]);
        assert!(loaded.is_good(), "{:?}", problems(&loaded));
        let project = loaded.project.as_ref().unwrap();
        assert_eq!(names(project), ["cache", "db", "mail"]);
        let dev = cauldron(&loaded).dev.as_ref().unwrap();
        assert_eq!(dev.project.services[&dev.service].container.image, "node:22");
        assert!(dev.instead_of.as_ref().unwrap().container.command.0.is_some());
        assert_eq!(
            (&dev.waits_for[..], &dev.aliases[..]),
            (&["db".to_string()][..], &["app".to_string(), "db".into(), "mail".into()][..],)
        );
        // Everything that shares its network comes into that of the container.
        for name in ["db", "mail"] {
            let service = &project.services[name];
            assert_eq!(service.container.network_mode, "container:p-dev", "{name}");
            assert!(service.container.networks.is_empty() && service.workload.ports.is_empty());
            assert!(service.container.hostname.is_empty());
            assert!(service.workload.depends_on.0.is_empty(), "{name}");
        }
        let cache = &project.services["cache"];
        assert!(cache.links.is_empty() && cache.container.network_mode.is_empty());

        // It can still say something else than the service.
        let file = "dev: { service: app, image: 'node:24', depends_on: [db] }";
        let loaded = read(&[("compose.yaml", compose), (NAME, file)]);
        let dev = cauldron(&loaded).dev.as_ref().unwrap();
        assert_eq!(dev.project.services[&dev.service].container.image, "node:24");
        assert_eq!(dev.waits_for, ["db"]);
    }

    #[test]
    fn says_what_is_wrong_and_where() {
        for (file, expected) in [
            (
                "dev:\n  imagee: x",
                "2:3 error dev: dev additional properties 'imagee' not allowed, did you mean \
                 'image'?",
            ),
            (
                "dev:\n  image: x\n  volumes: ['nothing:/x']",
                "3:13 error dev.volumes[0]: service dev refers to undefined volume nothing",
            ),
            (
                "dev:\n  command: npm start",
                "2:3 warning dev.command: dev.command has no effect: `run` starts a program each \
                 time that somebody opens the project",
            ),
            (
                "dev:\n  depends_on: [db, cache]",
                "2:20 error dev.depends_on: dev.depends_on: there is no service cache",
            ),
            (
                "dev:\n  service: web",
                "2:12 error dev.service: dev.service: there is no service web",
            ),
            (
                "needs:\n  env:\n    STRIPE-KEY: x",
                "3:5 error needs.env: needs.env additional properties 'STRIPE-KEY' not allowed",
            ),
            (
                "needs:\n  files: [.env]",
                "2:11 error needs.files[0]: needs.files[0] '.env' does not match pattern \
                 '^(~/|/).'",
            ),
            (
                "needs:\n  env:\n    A: { optinal: true }",
                "3:10 error needs.env.A: needs.env.A additional properties 'optinal' not allowed, \
                 did you mean 'optional'?",
            ),
            (
                "services:\n  db:\n    start: never",
                "3:12 error services.db.start: services.db.start must be 'on-demand'",
            ),
        ] {
            let loaded = read(&[("compose.yaml", COMPOSE), (NAME, file)]);
            let found = problems(&loaded);
            assert!(found.iter().any(|problem| problem == expected), "{file}\n{found:#?}");
        }
    }
}
