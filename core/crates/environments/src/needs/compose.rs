//! What a Compose file says about the containers of a project.

use super::devcontainer::Written as Translated;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::environments::{Missing, Need, Port, Starts};
use wci_api::projects::TextRange;
use wci_api::references;
use wci_compose::env_file::{required_variable, unset_variable};
use wci_compose::files::{Files, Kind, folder_of, is_in, join, name_of, relative};
use wci_compose::load::cauldron::{self, Cauldron};
use wci_compose::load::{self, Loaded, NAMES};
use wci_compose::project::{Project, Service as Written};
use wci_compose::{Problem, Severity};

/// How projects call the file that shows what has to be in `.env`.
const EXAMPLES: [&str; 8] = [
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.defaults",
    ".env.local.example",
    "env.example",
    "example.env",
];

/// A project that runs next to the container to work in.
#[derive(Clone, Debug, Default)]
pub struct App {
    /// The first Compose file, from the folder of the project: `compose.yaml`.
    pub file: String,
    pub project: Project,
    /// In the order of the files.
    pub services: Vec<Service>,
    /// What only the file `.cauldron` can say.
    pub cauldron: Option<Cauldron>,
    /// Variables without a value that no example has either, and the services that use them.
    pub unset: BTreeMap<String, BTreeSet<String>>,
    /// The text of a file `.cauldron` that nobody has written, which the project is made of.
    pub text: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Service {
    pub name: String,
    /// Not there if it is built.
    pub image: Option<String>,
    pub build: Option<Build>,
    /// A Dockerfile that looks as if it was for this service, but its image is finished.
    pub unused_dockerfile: Option<String>,
    /// The folders of the project that its container sees.
    pub mounts: Vec<String>,
    /// The services that have to be ready before it starts.
    pub waits_for: Vec<String>,
    /// Another one waits until it has done its work, so it is right if it ends.
    pub is_task: bool,
    pub starts: Starts,
    pub missing: Option<Missing>,
    /// What it uses of what the project needs: `STRIPE_KEY`, `~/.aws`.
    pub uses: Vec<String>,
    /// What it cannot have yet, of these.
    pub lacks: Vec<String>,
}

/// Paths start in the folder of the project.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Build {
    /// Not there if it is somewhere else.
    pub folder: Option<String>,
    /// Not there if it is in the Compose file, or somewhere else.
    pub dockerfile: Option<String>,
    pub inline: Option<String>,
    pub target: Option<String>,
    pub args: BTreeMap<String, String>,
}

/// Why there is no project.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Mistake {
    pub text: String,
    pub range: Option<TextRange>,
    /// The variable that only has to get a value.
    pub needs: Option<String>,
}

/// The first file in a folder that says something about containers.
pub fn file_in(names: &[String]) -> Option<&'static str> {
    let all = NAMES.into_iter().chain([cauldron::NAME]);
    let mut there = all.filter(|name| names.iter().any(|it| it == name));
    there.next()
}

/// Reads the project in a folder.
async fn read(
    files: &dyn Files,
    folder: &str,
    variables: &BTreeMap<String, String>,
    text: Option<&String>,
) -> Result<App, Mistake> {
    let mut request = load::Request::new(folder);
    request.environment.extend(variables.clone());
    if let Some(text) = text {
        let path = join(folder, cauldron::NAME);
        request.files = vec![path.clone()];
        request.contents = BTreeMap::from([(path, text.clone())]);
    }
    // Files that are missing are no reason to know nothing about the project.
    request.resolve_environment = false;
    request.warns_about_swarm = false;
    let mut loaded = load::load(&request, files).await;
    let missing = missing_variables(files, folder, &mut request, &mut loaded).await;
    let Some(project) = loaded.project.take() else { return Err(mistake(&loaded, folder)) };
    let place = |service: &str| {
        let model = loaded.model.as_ref()?;
        let span = model.root.get("services")?.map()?.key_span(service);
        Some((span.file, span.start))
    };
    let mut services = Vec::new();
    for (name, service) in project.services.iter().chain(&project.disabled_services) {
        let mut outline = outline(files, folder, name, service).await;
        if let Some((missing, users)) = &missing
            && (users.is_empty() || users.contains(name))
        {
            outline.missing = Some(missing.clone());
        }
        outline.uses = uses(&loaded, &project, name, service);
        let has_condition = |other: &Written, condition: &str| {
            let dependency = other.workload.depends_on.0.get(name);
            dependency.is_some_and(|it| it.condition == condition)
        };
        let mut others = project.services.values();
        outline.is_task = others.any(|it| has_condition(it, "service_completed_successfully"));
        outline.starts = match name {
            _ if project.disabled_services.contains_key(name) => Starts::ByHand,
            _ if project.on_demand.contains(name) => Starts::OnDemand,
            _ => Starts::Always,
        };
        // Nobody waits for a program that only starts when it is needed.
        outline.waits_for.retain(|other| {
            !project.on_demand.contains(other)
                || service.workload.depends_on.0[other].condition != "service_started"
        });
        services.push(outline);
    }
    services.sort_by_key(|service| place(&service.name));
    let first = project.files.first().map_or("", String::as_str);
    let file = inside(folder, first).unwrap_or_default();
    let unset = unset(&loaded);
    let cauldron = loaded.cauldron.take();
    Ok(App { file, services, project, cauldron, unset, text: text.cloned() })
}

/// What a service uses of what the project needs from people.
fn uses(loaded: &Loaded, project: &Project, name: &str, service: &Written) -> Vec<String> {
    let mut names = BTreeSet::new();
    let services = loaded.model.as_ref().and_then(|model| model.root.get("services"));
    if let Some(node) = services.and_then(|services| services.get(name)) {
        node.each_text(&mut |text| names.extend(references::names(text)));
    }
    let binds = service.container.volumes.iter().filter(|mount| mount.kind == "bind");
    names.extend(binds.map(|mount| mount.source.clone()));
    names.extend(passed_on(project, service));
    let needs = loaded.cauldron.iter().flat_map(|own| &own.needs).map(|need| need.name.clone());
    needs.filter(|need| names.iter().any(|name| is_in(name, need))).collect()
}

/// The variables that a service gets by their names alone, without a `$`: `environment: [STRIPE_KEY]`.
fn passed_on(project: &Project, service: &Written) -> Vec<String> {
    let args = service.workload.build.as_ref().map(|build| &build.args);
    let pairs = [&service.container.environment].into_iter().chain(args).flat_map(|it| &it.0);
    let names = pairs.filter(|(_, value)| value.is_none()).map(|(name, _)| name.clone());
    let container = &service.container;
    let secrets = container.secrets.iter().filter_map(|it| project.secrets.get(&it.source));
    let configs = container.configs.iter().filter_map(|it| project.configs.get(&it.source));
    let objects = secrets.chain(configs).map(|object| object.environment.clone());
    names.chain(objects.filter(|name| !name.is_empty())).collect()
}

/// Whether the project uses variables that only an example of `.env` has. Then this reads the project
/// again with those, and returns the services that use them. Without any, everything does.
async fn missing_variables(
    files: &dyn Files,
    folder: &str,
    request: &mut load::Request,
    loaded: &mut Loaded,
) -> Option<(Missing, BTreeSet<String>)> {
    let unset = unset(loaded);
    if unset.is_empty() || files.kind(&join(folder, ".env")).await.is_some() {
        return None;
    }
    let example = example_for(files, folder, ".env").await?;
    request.env_files = vec![join(folder, &example)];
    let with_example = load::load(request, files).await;
    let still_unset = self::unset(&with_example);
    let found: BTreeMap<_, _> =
        unset.into_iter().filter(|(name, _)| !still_unset.contains_key(name)).collect();
    if found.is_empty() {
        return None;
    }
    if with_example.project.is_some() || loaded.project.is_none() {
        *loaded = with_example;
    }
    let is_everywhere = found.values().any(|services| services.is_empty());
    let users = found.into_values().flatten().filter(|_| !is_everywhere).collect();
    Some((Missing { file: ".env".into(), example: Some(example) }, users))
}

/// The variables without a value, and the services that use them. Without any, something else does.
fn unset(loaded: &Loaded) -> BTreeMap<String, BTreeSet<String>> {
    let mut found: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut elsewhere = BTreeSet::new();
    for problem in &loaded.problems {
        let Some(variable) = unset_variable(&problem.message) else { continue };
        let services = found.entry(variable.into()).or_default();
        let field = problem.field.as_ref().map(ToString::to_string).unwrap_or_default();
        match field.strip_prefix("services.").and_then(|rest| rest.split(['.', '[']).next()) {
            Some(service) => _ = services.insert(service.into()),
            None => _ = elsewhere.insert(variable.to_string()),
        }
    }
    for variable in elsewhere {
        found.insert(variable, BTreeSet::new());
    }
    found
}

/// The file that shows what has to be in another one, which is not there.
async fn example_for(files: &dyn Files, folder: &str, file: &str) -> Option<String> {
    let entries = files.entries(&folder_of(&join(folder, file))).await.ok()?;
    let has = |name: &str| entries.iter().any(|entry| entry.name == name);
    let own = name_of(file);
    let usual = if own == ".env" { &EXAMPLES[..] } else { &[] };
    let usual = usual.iter().map(ToString::to_string);
    let ends = ["example", "sample", "template", "dist"];
    let mut names = usual.chain(ends.iter().map(|end| format!("{own}.{end}")));
    let name = names.find(|name| has(name))?;
    Some(relative(folder, &join(&folder_of(&join(folder, file)), &name)))
}

fn mistake(loaded: &Loaded, folder: &str) -> Mistake {
    let is_error = |problem: &&Problem| problem.severity == Severity::Error;
    let Some(problem) = loaded.problems.iter().find(is_error) else {
        return Mistake { text: "There are no services in it".into(), ..Mistake::default() };
    };
    let range = problem.span.and_then(|span| loaded.sources.range(span));
    let range = range.map(|range| TextRange {
        file: inside(folder, &range.file).unwrap_or(range.file),
        line: range.line,
        column: range.column,
        end_line: range.end_line,
        end_column: range.end_column,
    });
    let place = range.as_ref().map(|range| format!("{}:{}: ", range.file, range.line));
    Mistake {
        text: format!("{}{}", place.unwrap_or_default(), problem.message),
        range,
        needs: required_variable(&problem.message).map(String::from),
    }
}

/// A path from the folder of the project. Nothing if it leads out of it.
pub fn inside(folder: &str, path: &str) -> Option<String> {
    let rest = path.strip_prefix(folder.trim_end_matches('/'))?;
    (rest.is_empty() || rest.starts_with('/')).then(|| rest.trim_start_matches('/').into())
}

/// The other way around.
pub fn at(folder: &str, path: &str) -> String {
    join(folder, path)
}

/// How the image of a service is built.
pub fn build_of(folder: &str, service: &Written) -> Option<Build> {
    let build = service.workload.build.as_ref()?;
    let is_here = build.dockerfile_inline.is_empty();
    let dockerfile = match &*build.dockerfile {
        "" => "Dockerfile",
        file => file,
    };
    let some = |text: &String| Some(text.clone()).filter(|text| !text.is_empty());
    let args = build.args.0.iter();
    Some(Build {
        folder: inside(folder, &build.context),
        dockerfile: inside(folder, &join(&build.context, dockerfile)).filter(|_| is_here),
        inline: some(&build.dockerfile_inline),
        target: some(&build.target),
        args: args.filter_map(|(name, value)| Some((name.clone(), value.clone()?))).collect(),
    })
}

async fn outline(files: &dyn Files, folder: &str, name: &str, service: &Written) -> Service {
    let image = Some(service.container.image.clone()).filter(|image| !image.is_empty());
    let build = build_of(folder, service);
    let mut unused_dockerfile = None;
    if build.is_none() {
        let own = format!("{name}/Dockerfile");
        if files.kind(&join(folder, &own)).await == Some(Kind::File) {
            unused_dockerfile = Some(own);
        }
    }
    let mut missing = None;
    for file in service.container.env_file.iter().filter(|file| file.required.0) {
        if files.kind(&file.path).await.is_none() {
            let file = inside(folder, &file.path).unwrap_or_else(|| file.path.clone());
            let example = example_for(files, folder, &file).await;
            missing = Some(Missing { file, example });
            break;
        }
    }
    let mut mounts = Vec::new();
    for mount in service.container.volumes.iter().filter(|mount| mount.kind == "bind") {
        if let Some(path) = inside(folder, &mount.source)
            && files.kind(&mount.source).await == Some(Kind::Folder)
        {
            mounts.push(path);
        }
    }
    let dependencies = service.workload.depends_on.0.iter();
    Service {
        name: name.into(),
        image: image.filter(|_| build.is_none()),
        build,
        unused_dockerfile,
        mounts,
        waits_for: dependencies
            .filter(|(_, dependency)| dependency.required.0)
            .map(|(name, _)| name.clone())
            .collect(),
        is_task: false,
        starts: Starts::Always,
        missing,
        uses: Vec::new(),
        lacks: Vec::new(),
    }
}

/// Whether somebody still has to fill something in: a file is only a copy of its example, and values
/// are empty there.
pub fn is_only_example(text: &str, example: &str) -> bool {
    let is_empty = |line: &str| match line.split_once('=') {
        Some((name, value)) => {
            let value = value.trim().trim_matches(['"', '\'']);
            value.is_empty() && !name.trim_start().starts_with('#')
        }
        None => false,
    };
    text.trim() == example.trim() && text.lines().any(is_empty)
}

impl App {
    /// The variables without a value. Nothing as long as somebody has to bring the file `.env`: if it
    /// was there, nobody would ask for it any more.
    pub fn lacks_values(&self) -> Vec<String> {
        let mut missing = self.services.iter().filter_map(|service| service.missing.as_ref());
        match missing.any(|missing| missing.file == ".env") {
            true => Vec::new(),
            false => self.unset.keys().cloned().collect(),
        }
    }

    /// Reads the project in a folder.
    pub async fn read(files: &dyn Files, folder: &str) -> Result<App, Mistake> {
        read(files, folder, &BTreeMap::new(), None).await
    }

    /// The same, if it is made of this.
    pub async fn of_text(files: &dyn Files, folder: &str, text: &String) -> Result<App, Mistake> {
        let app = read(files, folder, &BTreeMap::new(), Some(text)).await;
        app.map_err(|mistake| match mistake.range.as_ref().map(|range| &*range.file) {
            // Nobody finds that file.
            Some(cauldron::NAME) => {
                let text = mistake.text.splitn(3, ':').last().unwrap_or_default().trim().into();
                Mistake { text, range: None, ..mistake }
            }
            _ => mistake,
        })
    }

    /// The project of the Compose files that `devcontainer.json` names.
    pub async fn of_devcontainer(
        files: &dyn Files,
        folder: &str,
        written: &Translated,
    ) -> Result<App, Mistake> {
        let mut app = App::of_text(files, folder, &written.text).await?;
        let Some(others) = &written.others else { return Ok(app) };
        app.file = others.file.clone();
        if let Some(starts) = &others.starts {
            let dev = app.cauldron.as_ref().and_then(|own| own.dev.as_ref());
            let first = starts.iter().chain(dev.into_iter().flat_map(|dev| &dev.waits_for));
            let mut wanted: BTreeSet<String> = first.cloned().collect();
            loop {
                let needs = app.services.iter().filter(|service| wanted.contains(&service.name));
                let more: Vec<_> = needs.flat_map(|service| service.waits_for.clone()).collect();
                let before = wanted.len();
                wanted.extend(more);
                if wanted.len() == before {
                    break;
                }
            }
            for service in app.services.iter_mut().filter(|it| !wanted.contains(&it.name)) {
                service.starts = Starts::ByHand;
            }
        }
        Ok(app)
    }

    /// The same, as if these variables had these values.
    pub async fn read_with(
        files: &dyn Files,
        folder: &str,
        variables: &BTreeMap<String, String>,
    ) -> Result<App, Mistake> {
        read(files, folder, variables, None).await
    }

    /// The names of its services, without those that nobody has enabled.
    pub fn names(&self) -> Vec<&str> {
        let own = self.services.iter().filter(|service| service.starts != Starts::ByHand);
        own.map(|service| service.name.as_str()).collect()
    }

    /// When a service starts. Nothing if there is no such service.
    pub fn starts(&self, name: &str) -> Option<Starts> {
        self.services.iter().find(|service| service.name == name).map(|service| service.starts)
    }

    /// These services, and all that need them.
    pub fn with_dependents(&self, names: BTreeSet<&str>) -> BTreeSet<String> {
        let mut found: BTreeSet<String> = names.into_iter().map(String::from).collect();
        loop {
            let needs = |service: &&Service| service.waits_for.iter().any(|it| found.contains(it));
            let new: Vec<String> = self
                .services
                .iter()
                .filter(|service| !found.contains(&service.name))
                .filter(needs)
                .map(|service| service.name.clone())
                .collect();
            if new.is_empty() {
                return found;
            }
            found.extend(new);
        }
    }

    /// The folders of the project whose files are in its containers.
    pub fn folders_with_code(&self) -> Vec<String> {
        let built = |service: &Service| service.build.as_ref()?.folder.clone();
        let used = self.services.iter().filter(|service| service.starts != Starts::ByHand);
        used.flat_map(|it| built(it).into_iter().chain(it.mounts.clone())).collect()
    }

    /// The names of the networks that its containers are in.
    pub fn networks(&self) -> Vec<String> {
        let used = self.project.services.values().flat_map(|it| it.container.networks.keys());
        let used: BTreeSet<&String> = used.collect();
        let networks = used.into_iter().filter_map(|name| self.project.networks.get(name));
        networks.map(|network| network.name.clone()).collect()
    }

    /// Notes which services cannot start yet, because people have to bring something along first.
    pub fn compare(&mut self, needs: &[Need]) {
        let lacking: Vec<&Need> = needs.iter().filter(|need| need.is_lacking()).collect();
        for service in &mut self.services {
            let uses = |need: &&&Need| service.uses.contains(&need.name);
            service.lacks = lacking.iter().filter(uses).map(|need| need.name.clone()).collect();
        }
    }

    /// The services that start in this way, and can do it, because they and everything before them
    /// have their files, and what people have to bring along.
    pub fn ready(&self, starts: Starts) -> Vec<String> {
        let lacks = |service: &&Service| service.missing.is_some() || !service.lacks.is_empty();
        let waiting = self.services.iter().filter(lacks);
        let waiting = self.with_dependents(waiting.map(|service| service.name.as_str()).collect());
        let own = self.services.iter().filter(|service| service.starts == starts);
        own.map(|service| service.name.clone()).filter(|name| !waiting.contains(name)).collect()
    }

    /// What people have to bring along for its services, as far as it is not there yet.
    pub fn lacks(&self) -> BTreeSet<&str> {
        self.services.iter().flat_map(|service| &service.lacks).map(String::as_str).collect()
    }

    /// The ports of its services.
    pub fn ports(&self) -> Vec<Port> {
        let services = self.project.services.iter();
        let ports = services.flat_map(|(name, service)| {
            service.workload.ports.iter().map(move |port| (name, port))
        });
        let is_open = ports.filter(|(_, port)| port.protocol != "udp");
        is_open
            .filter_map(|(name, port)| {
                Some(Port {
                    port: u16::try_from(port.target).ok()?,
                    service: Some(name.clone()),
                    label: Some(port.name.clone()).filter(|name| !name.is_empty()),
                    protocol: Some(port.app_protocol.clone())
                        .filter(|it| ["http", "https"].contains(&it.as_str())),
                    ..Port::default()
                })
            })
            .collect()
    }
}
