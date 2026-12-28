//! Finds out what a project needs. The first of these that is there decides: the file `.cauldron`,
//! `devcontainer.json`, a Compose file, a Dockerfile, and the languages of its files.

mod compose;
mod devcontainer;
pub mod languages;
mod look;
mod run_args;
mod toml;
mod tools;
mod versions;

pub use compose::{App, Mistake, Service, is_only_example};
use devcontainer::{Others, Site, Written, below, last_of};
pub use devcontainer::{offered, user_of, without_comments};
pub use languages::Language;
pub use look::{Given, NOWHERE, look};

use crate::words;
use languages::{Found, Install};
use std::collections::BTreeMap;
use tools::Tools;
use wci_api::environments::{Call, LeftOut, METADATA, Need, NeedKind, NeedState, Program, Starts};
use wci_api::logins::GivenFile;
use wci_api::references::reference;
use wci_compose::files::{Files, Kind, clean, join};
pub use wci_compose::load::cauldron::Dev;
use wci_compose::load::{
    self,
    cauldron::{self, Cauldron, Command, Need as Needed},
};
use wci_compose::project::{Service as OfProject, ServiceVolume};
use wci_compose::run::images::platform;

/// The container to work in, and what belongs to it.
#[derive(Clone, Debug)]
pub struct Needs {
    /// The file that says so, from the folder of the project. Not there if nothing does.
    pub file: Option<String>,
    /// Which one it is, and what follows from it, for people.
    pub text: String,
    pub base: Base,
    /// If `base` cannot be built, this is there anyway.
    pub simple: String,
    /// The languages whose tools the container has.
    pub languages: Vec<&'static str>,
    /// What runs before there is a container, one after the other. See `first.rs`.
    pub first: Vec<Setup>,
    /// What has to run once in a new container, one after the other.
    pub setup: Vec<Setup>,
    /// What people want to have running then.
    pub run: Vec<Program>,
    /// The services that have to be ready before one of these commands runs.
    pub waits_for: Vec<String>,
    /// What people have to bring along.
    pub asks: Vec<Need>,
    /// The variables among these that have a value: `NAME=value`.
    pub variables: Vec<String>,
    /// The files among these.
    pub files: Vec<GivenFile>,
    /// Scripts of the image that run at each start of the container.
    pub entrypoints: Vec<String>,
    /// More about the container to work in, from the file `.cauldron`.
    pub dev: Option<Dev>,
    /// The other containers.
    pub app: Option<App>,
    /// There is a Compose file or a file `.cauldron`, but nobody can read it.
    pub mistake: Option<Mistake>,
    /// The extensions of VS Code that the project and its image name. See `devcontainer::offered`.
    pub extensions: Vec<String>,
    /// Per-port attributes from `devcontainer.json` (and image `devcontainer.metadata`).
    pub ports: Vec<wci_api::environments::Port>,
    /// Default attributes for other ports from `otherPortsAttributes`.
    pub other_ports_attributes: Option<wci_api::environments::PortAttributes>,
    /// How to ask the person's shell for its variables, if somebody says it.
    pub user_env_probe: Option<String>,
    /// What Cauldron leaves out of the files of the project.
    pub left_out: Vec<LeftOut>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Base {
    Image(String),
    Build(Recipe),
    /// `dev` says how to build it. This is its Dockerfile, from the folder of the project.
    Dev(String),
}

/// A command that has to run in a new container.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setup {
    /// From the folder of the project. That one is empty.
    pub folder: String,
    /// What somebody would type: `pnpm install`.
    pub name: String,
    /// For a shell.
    pub line: String,
    /// It makes no sense in an image without this program. Nothing if the project itself wants to
    /// have the command.
    pub program: Option<&'static str>,
}

/// An image to build. It needs no files.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Recipe {
    /// The text of the Dockerfile.
    pub dockerfile: String,
    pub args: BTreeMap<String, String>,
    /// The images that it consists of, for people.
    pub images: Vec<String>,
}

const DOCKERFILE: &str = "Dockerfile";

/// What somebody has chosen before there were files.
#[derive(Clone, Debug)]
pub enum Choice {
    /// The files say everything.
    Nothing,
    /// This image, whatever the files say. Only a file `.cauldron` knows better.
    Image(String),
    /// The tools of these languages, and those that the files need besides.
    Languages(Vec<Language>),
}

impl Needs {
    /// Somebody wants to have this image, and there are no files that say anything else.
    pub fn of_image(image: &str) -> Needs {
        let language = Language::of_image(image).map(|language| language.name);
        Needs {
            file: None,
            text: String::new(),
            base: Base::Image(image.into()),
            simple: image.into(),
            languages: language.into_iter().collect(),
            first: Vec::new(),
            setup: Vec::new(),
            run: Vec::new(),
            waits_for: Vec::new(),
            asks: Vec::new(),
            variables: Vec::new(),
            files: Vec::new(),
            dev: None,
            app: None,
            mistake: None,
            extensions: Vec::new(),
            ports: Vec::new(),
            other_ports_attributes: None,
            user_env_probe: None,
            left_out: Vec::new(),
            entrypoints: Vec::new(),
        }
    }

    /// The same for the tools of these languages.
    pub fn of_languages(languages: &[Language]) -> Needs {
        let tools = languages.iter().map(|language| Tools::new(*language, language.image(None)));
        let simple = languages.first().map_or(languages::OTHER.into(), |it| it.image(None));
        let names: Vec<&str> = languages.iter().map(|language| language.name).collect();
        Needs {
            text: words::chosen(&names),
            base: tools::together(tools.collect()).unwrap_or(Base::Image(simple.clone())),
            languages: names,
            ..Needs::of_image(&simple)
        }
    }

    /// Before there are files.
    pub fn of_choice(choice: &Choice) -> Option<Needs> {
        match choice {
            Choice::Nothing => None,
            Choice::Image(image) => Some(Needs::of_image(image)),
            Choice::Languages(languages) => Some(Needs::of_languages(languages)),
        }
    }
}

impl Setup {
    fn new(command: Command) -> Setup {
        let Command { name, line } = command;
        let name = name.unwrap_or_else(|| match line.split_once('\n') {
            Some((first, _)) => format!("{} …", first.trim_end()),
            None => line.clone(),
        });
        Setup { folder: String::new(), name, line, program: None }
    }

    /// The commands that get the packages of a project.
    fn installs(found: &[Found]) -> Vec<Setup> {
        let all = found.iter().flat_map(|found| {
            let program = Some(found.language.program);
            found.folders.iter().filter_map(move |folder| {
                let Install { name, command } = folder.install.clone()?;
                Some(Setup { folder: folder.path.clone(), name, line: command, program })
            })
        });
        all.collect()
    }
}

/// What people have to bring along for a project, as far as its own files say it. `values` are those of
/// `.env`, and `from` is the file that says it.
fn needs_in(needs: &[Needed], values: &BTreeMap<String, String>, from: &str) -> Vec<Need> {
    let asks = needs.iter().cloned().map(|need| Need {
        state: match values.get(&need.name).filter(|_| need.kind == NeedKind::Variable) {
            None => NeedState::Missing,
            // Only the engine knows whether the person has it.
            Some(value) if *value == reference(&need.name) => NeedState::Missing,
            Some(value) if need.default.as_ref() == Some(value) => NeedState::Default,
            Some(_) => NeedState::Given,
        },
        kind: need.kind,
        name: need.name,
        why: need.why,
        is_optional: need.is_optional,
        default: need.default,
        write: need.write,
        contents: None,
        from: from.into(),
    });
    asks.collect()
}

/// The same for what `.cauldron` says. If somebody `runs_only` its containers, only for those.
pub fn asks_for(app: &App, runs_only: bool) -> Vec<Need> {
    let needs = app.cauldron.as_ref().map(|own| &own.needs[..]).unwrap_or_default();
    let mut asks = needs_in(needs, &app.project.environment, cauldron::NAME);
    if runs_only {
        keep_used(&mut asks, app);
    }
    asks
}

/// What only the container to work in needs can wait until there is one.
pub fn keep_used(asks: &mut Vec<Need>, app: &App) {
    asks.retain(|need| app.services.iter().any(|service| service.uses.contains(&need.name)));
}

/// Where the project is in the container of a service, if its Compose file says that. `opened` is the
/// folder that somebody wants to have open there, and `usual` ends with the name of the project.
async fn mounted_at(
    files: &dyn Files,
    folder: &str,
    service: &OfProject,
    opened: Option<&str>,
    usual: &str,
) -> Option<String> {
    let mounts = service.container.volumes.iter();
    let mounts = mounts.filter(|mount| is_whole_project(folder, mount));
    let mut targets = mounts.map(|mount| clean(&mount.target)).filter(|it| it != "/");
    let Some(opened) = opened else { return targets.next() };
    let targets: Vec<String> = targets.collect();
    for target in &targets {
        let Some(rest) = below(opened, target) else { continue };
        let kind = files.kind(&join(folder, rest.trim_start_matches('/'))).await;
        // Some mount the project at `/workspaces`, but want to open `/workspaces/shop`.
        let is_there = last_of(opened) != last_of(usual) && kind == Some(Kind::Folder);
        if rest.is_empty() || is_there {
            return Some(target.clone());
        }
    }
    (!targets.is_empty()).then(|| opened.into())
}

fn is_whole_project(folder: &str, mount: &ServiceVolume) -> bool {
    mount.kind == "bind" && clean(&mount.source) == clean(folder)
}

/// Cauldron mounts the project itself, at `place`. What the service says about that is not needed any
/// more, and would be in the way.
fn leave_project_out(folder: &str, place: &str, dev: &mut Dev) {
    let Some(service) = dev.project.services.get_mut(&dev.service) else { return };
    service.container.volumes.retain(|mount| {
        let target = clean(&mount.target);
        let is_around = is_whole_project(folder, mount) && below(place, &target).is_some();
        target != place && !is_around
    });
}

/// What the container to work in cannot take over from the service whose place it takes, for people.
fn not_taken(dev: &mut Dev, others: &Others) -> Vec<String> {
    let mut found = Vec::new();
    let name = &others.service;
    if let Some(service) = dev.project.services.get_mut(&dev.service) {
        if std::mem::take(&mut service.container.privileged) {
            found.push(format!("privileged of the service {name}"));
        }
        if !std::mem::take(&mut service.container.devices).is_empty() {
            found.push(format!("devices of the service {name}"));
        }
    }
    let command = dev.instead_of.as_ref().and_then(|old| old.container.command.0.as_ref());
    let command = command.map(|command| command.join(" ")).unwrap_or_default();
    // Nearly all of them only wait, so that the container goes on.
    let waits = ["sleep", "tail", "infinity", "/dev/null", "while"];
    if !command.is_empty() && !others.is_quiet && !waits.iter().any(|it| command.contains(it)) {
        found.push(format!("the command of the service {name}"));
    }
    found
}

/// What `devcontainer.json` says, and the project of its Compose files if it names some.
async fn of_editor(
    files: &dyn Files,
    folder: &str,
    usual: &str,
    takes_others: bool,
) -> (Option<Result<Written, LeftOut>>, Option<Result<App, Mistake>>) {
    let site = Site { is_project: true, usual, mounted: None };
    let found = devcontainer::read(files, folder, site, takes_others).await;
    let Some(Ok(written)) = &found else { return (found, None) };
    let Some(others) = &written.others else { return (found, None) };
    // A box, because these are large.
    let app = Box::pin(App::of_devcontainer(files, folder, written)).await;
    let dev = app.as_ref().ok().and_then(|app| app.cauldron.as_ref()?.dev.as_ref());
    let mounted = match dev.and_then(|dev| dev.instead_of.as_ref()) {
        Some(old) => mounted_at(files, folder, old, others.opened.as_deref(), usual).await,
        None => None,
    };
    let Some(mounted) = mounted else { return (found, Some(app)) };
    // Its variables and mounts can have the folder in them.
    let site = Site { is_project: true, usual, mounted: Some(&mounted) };
    let found = devcontainer::read(files, folder, site, takes_others).await;
    let app = match &found {
        Some(Ok(written)) => Box::pin(App::of_devcontainer(files, folder, written)).await,
        _ => app,
    };
    (found, Some(app))
}

/// Looks at the files of a project. If somebody `runs_only` its containers, only Compose files count.
pub async fn find(
    files: &dyn Files,
    folder: &str,
    usual: &str,
    choice: &Choice,
    runs_only: bool,
) -> Needs {
    let entries = files.entries(folder).await.unwrap_or_default();
    let names: Vec<String> = entries.into_iter().map(|entry| entry.name).collect();
    let has_file = compose::file_in(&names).is_some();
    let takes_others = !runs_only && !names.iter().any(|name| name == cauldron::NAME);
    let (of_editor, others) = of_editor(files, folder, usual, takes_others).await;
    let is_whole_file = others.is_some();
    let whole = match others {
        None if has_file => Some(Box::pin(App::read(files, folder)).await),
        others => others,
    };
    let (mut app, mistake) = match whole {
        Some(Ok(app)) => (Some(app), None),
        Some(Err(mistake)) => (None, Some(mistake)),
        None => (None, None),
    };
    let own_file = app.as_mut().and_then(|app| app.cauldron.take());
    let values = app.as_ref().map(|app| app.project.environment.clone()).unwrap_or_default();
    let Cauldron { dev, needs, .. } = own_file.unwrap_or_default();
    let from = match &of_editor {
        Some(Ok(written)) if is_whole_file => &written.file,
        _ => cauldron::NAME,
    };
    let asks = needs_in(&needs, &values, from);
    let of_variables = needs.iter().filter(|need| need.kind == NeedKind::Variable);
    let variables =
        of_variables.filter_map(|need| Some(format!("{}={}", need.name, values.get(&need.name)?)));
    let variables = variables.collect();
    let given = given_files(&needs);
    // The file `.cauldron` can be the only one, and say nothing about other containers.
    let app = app.filter(|app| !app.services.is_empty());
    let mut tools = Vec::new();
    let mut own = None;
    if let Some(app) = &app {
        for service in app.services.iter().filter(|service| service.starts != Starts::ByHand) {
            tools.extend(of_service(files, folder, service).await);
        }
    } else if names.iter().any(|name| name == DOCKERFILE)
        && let Some(text) = read(files, &join(folder, DOCKERFILE)).await
    {
        own = tools::of_dockerfile(&text, None, &BTreeMap::new());
        tools.extend(own.clone());
    }
    // One of each language is enough.
    let mut names = Vec::new();
    tools.retain(|tools: &Tools| {
        let name = tools.language.map(|language| language.name);
        let is_new = !names.contains(&name);
        names.push(name);
        is_new
    });

    let places = app.as_ref().map(App::folders_with_code).unwrap_or_default();
    let mut found = languages::find(files, folder, &places).await;
    // Nobody needs the tools and packages of thirty samples to look at one of them.
    let is_whole = app.is_some() || own.is_some() || found.iter().any(Found::is_at_the_top);
    let samples = if is_whole { 0 } else { languages::count_projects(files, folder).await };
    if samples > 1 {
        found.clear();
    }
    for found in &found {
        if !names.contains(&Some(found.language.name)) {
            tools.push(Tools::new(found.language, found.image()));
        }
    }
    if let Choice::Languages(chosen) = choice {
        let is_new = |language: &&Language| {
            !tools.iter().any(|tools| tools.language.is_some_and(|it| it.name == language.name))
        };
        let more: Vec<Language> = chosen.iter().filter(is_new).copied().collect();
        tools.extend(more.into_iter().map(|language| Tools::new(language, language.image(None))));
    }
    let languages: Vec<&str> =
        tools.iter().filter_map(|tools| tools.language).map(|language| language.name).collect();
    let text = match (&app, &own, &found[..]) {
        (Some(app), ..) => words::beside(&app.file, &app.names(), &languages),
        (None, Some(own), _) => {
            let others = languages
                .iter()
                .filter(|name| own.language.is_none_or(|language| language.name != **name));
            words::dockerfile(DOCKERFILE, &own.image, &others.copied().collect::<Vec<_>>())
        }
        (None, None, []) if !languages.is_empty() => words::chosen(&languages),
        (None, None, []) if samples > 1 => words::samples(samples),
        (None, None, []) => words::NO_LANGUAGE.into(),
        (None, None, found) => {
            let each = found.iter().map(|found| {
                words::language(&found.file, &found.language, found.version.as_deref())
            });
            each.collect::<Vec<_>>().join(", ")
        }
    };
    let file = match (&app, &own) {
        (Some(app), _) => Some(app.file.clone()),
        (None, Some(_)) => Some(DOCKERFILE.into()),
        (None, None) => found.first().map(|found| found.file.clone()),
    };
    let simple = match tools.iter().find_map(|tools| Some((tools.language?, &tools.image))) {
        Some((language, image)) => language.similar_image(image),
        None => languages::OTHER.into(),
    };
    let mut needs = Needs {
        file,
        text,
        base: tools::together(tools).unwrap_or(Base::Image(languages::OTHER.into())),
        simple,
        languages,
        first: Vec::new(),
        setup: Setup::installs(&found),
        run: Vec::new(),
        waits_for: Vec::new(),
        asks,
        variables,
        files: given,
        dev: None,
        app,
        mistake,
        extensions: Vec::new(),
        ports: Vec::new(),
        other_ports_attributes: None,
        user_env_probe: None,
        left_out: Vec::new(),
        entrypoints: Vec::new(),
    };
    if let Choice::Image(image) = choice {
        let Needs { base, simple, languages, .. } = Needs::of_image(image);
        (needs.base, needs.simple, needs.languages) = (base, simple, languages);
    }
    if let Some(mut dev) = dev {
        let mut name = cauldron::NAME;
        if let Some(Ok(written)) = &of_editor
            && let Written { file, others: Some(others), left_out, first, .. } = written
        {
            name = file;
            needs.extensions = written.extensions.clone();
            needs.ports = written.ports.clone();
            needs.other_ports_attributes = written.other_ports_attributes.clone();
            needs.user_env_probe = written.user_env_probe.clone();
            needs.first = first.iter().cloned().map(Setup::new).collect();
            needs.left_out.extend(left_out.clone());
            let parts = not_taken(&mut dev, others);
            if !parts.is_empty() {
                needs.left_out.push(LeftOut { from: others.file.clone(), parts });
            }
        } else if let Some(old) = &dev.instead_of
            && dev.folder.is_none()
        {
            dev.folder = mounted_at(files, folder, old, None, usual).await;
        }
        if dev.instead_of.is_some() {
            let place = dev.folder.clone().unwrap_or(usual.into());
            leave_project_out(folder, &place, &mut dev);
        }
        return Box::pin(with_dev(files, folder, needs, dev, name)).await;
    }
    match of_editor.filter(|_| !is_whole_file) {
        None => needs,
        Some(Err(left_out)) => {
            needs.left_out.push(left_out);
            needs
        }
        Some(Ok(written)) => {
            needs.left_out.extend(written.left_out);
            needs.extensions = written.extensions;
            needs.ports = written.ports;
            needs.other_ports_attributes = written.other_ports_attributes;
            needs.user_env_probe = written.user_env_probe;
            let name = needs.app.as_ref().map(|app| app.project.name.clone());
            match dev_of(files, folder, name, &written.file, written.text).await {
                Ok((dev, wishes, values)) => {
                    needs.asks.extend(needs_in(&wishes, &values, &written.file));
                    needs.files.extend(given_files(&wishes));
                    needs.first = written.first.into_iter().map(Setup::new).collect();
                    Box::pin(with_dev(files, folder, needs, dev, &written.file)).await
                }
                Err(left_out) => {
                    needs.left_out = vec![left_out];
                    needs
                }
            }
        }
    }
}

/// One for each file, so that nobody reads the name of a file twice.
pub fn by_file(all: &[LeftOut]) -> Vec<LeftOut> {
    let mut files: Vec<LeftOut> = Vec::new();
    for LeftOut { from, parts } in all {
        match files.iter_mut().find(|file| file.from == *from) {
            Some(file) => file.parts.extend(parts.iter().cloned()),
            None => files.push(LeftOut { from: from.clone(), parts: parts.clone() }),
        }
    }
    files
}

/// The files of the person that the container to work in gets as soon as somebody allows it.
fn given_files(needs: &[Needed]) -> Vec<GivenFile> {
    let files = needs.iter().filter(|need| need.kind == NeedKind::File);
    let given = files.map(|need| GivenFile {
        name: need.name.clone(),
        to: need.to.clone(),
        write: need.write,
    });
    given.collect()
}

/// Reads the text of a file `.cauldron` that nobody has written. `from` is where it comes from. Also
/// returns what it needs of the person, and the values of `.env`.
async fn dev_of(
    files: &dyn Files,
    folder: &str,
    name: Option<String>,
    from: &str,
    text: String,
) -> Result<(Dev, Vec<Needed>, BTreeMap<String, String>), LeftOut> {
    let path = join(folder, cauldron::NAME);
    let mut request = load::Request::new(folder);
    request.files = vec![path.clone()];
    request.contents = BTreeMap::from([(path, text)]);
    request.name = name;
    let loaded = load::load(&request, files).await;
    let values = loaded.project.map(|project| project.environment).unwrap_or_default();
    let own = loaded.cauldron.and_then(|own| Some((own.dev?, own.needs, values)));
    own.ok_or_else(|| {
        let problems = loaded.problems.iter().map(|problem| problem.text());
        let problems = problems.collect::<Vec<_>>().join(". ");
        let parts = vec![format!("everything, because of this: {problems}")];
        LeftOut { from: from.into(), parts }
    })
}

impl Needs {
    /// The variables that have no value, as long as nobody is asked for the file that has them.
    pub fn unset(&self) -> Vec<String> {
        let one = self.mistake.iter().filter_map(|mistake| mistake.needs.clone());
        one.chain(self.app.iter().flat_map(App::lacks_values)).collect()
    }

    /// The one that the container has to have. Empty if it does not matter.
    pub fn platform(&self) -> String {
        let service = self.dev.as_ref().map(|dev| &dev.project.services[&dev.service]);
        platform(service.map_or("", |service| &service.container.platform))
    }

    /// Ports from Compose services merged with `devcontainer.json` `portsAttributes` (project wins).
    pub fn all_ports(&self) -> Vec<wci_api::environments::Port> {
        let base = self.app.as_ref().map(App::ports).unwrap_or_default();
        merge_ports(base, self.ports.clone())
    }

    /// Adds what the label of the image says about a container of it, such as its user. The files of
    /// the project count more. `name` is that of the project.
    pub async fn add_label(&mut self, name: &str, image: &str, folder: &str, label: &str) {
        // Nobody has given that one its name.
        let image = if image == words::image(name) { words::ITS_IMAGE } else { image };
        let written = match devcontainer::of_label(image, folder, label) {
            Ok(written) => written,
            Err(left_out) => return self.left_out.push(left_out),
        };
        self.left_out.extend(written.left_out);
        self.extensions.splice(0..0, written.extensions);
        self.ports = merge_ports(written.ports, std::mem::take(&mut self.ports));
        self.other_ports_attributes = merge_port_attributes(
            written.other_ports_attributes,
            self.other_ports_attributes.take(),
        );
        self.user_env_probe = self.user_env_probe.take().or(written.user_env_probe);
        self.entrypoints = written.entrypoints;
        let name = self.dev.as_ref().map_or(name, |dev| &dev.project.name).to_string();
        let nothing = Given::new(BTreeMap::new());
        let of_image = dev_of(&nothing, NOWHERE, Some(name), image, written.text).await;
        let mut of_image = match of_image {
            Ok((of_image, ..)) => of_image,
            Err(left_out) => return self.left_out.push(left_out),
        };
        let setup = of_image.setup.take().unwrap_or_default().into_iter().map(Setup::new);
        self.setup.splice(0..0, setup);
        let run = std::mem::take(&mut of_image.run);
        self.run.splice(0..0, run.iter().map(|command| program(command, METADATA)));
        match &mut self.dev {
            Some(dev) => put_under(dev, of_image),
            None => self.dev = Some(of_image),
        }
    }
}

/// Merges two port attribute lists; entries in `over` override matching ports in `base`.
fn merge_ports(
    base: Vec<wci_api::environments::Port>,
    over: Vec<wci_api::environments::Port>,
) -> Vec<wci_api::environments::Port> {
    let mut merged = base;
    for port in over {
        match merged
            .iter_mut()
            .find(|existing| existing.port == port.port && existing.end_port == port.end_port)
        {
            Some(existing) => {
                if port.service.is_some() {
                    existing.service = port.service;
                }
                if port.label.is_some() {
                    existing.label = port.label;
                }
                if port.protocol.is_some() {
                    existing.protocol = port.protocol;
                }
                if port.on_auto_forward.is_some() {
                    existing.on_auto_forward = port.on_auto_forward;
                }
            }
            None => merged.push(port),
        }
    }
    merged
}

/// Merges two `otherPortsAttributes` records; fields in `over` win over `base`.
fn merge_port_attributes(
    base: Option<wci_api::environments::PortAttributes>,
    over: Option<wci_api::environments::PortAttributes>,
) -> Option<wci_api::environments::PortAttributes> {
    match (base, over) {
        (None, other) | (other, None) => other,
        (Some(base), Some(over)) => Some(wci_api::environments::PortAttributes {
            label: over.label.or(base.label),
            protocol: over.protocol.or(base.protocol),
            on_auto_forward: over.on_auto_forward.or(base.on_auto_forward),
        }),
    }
}

/// `dev` has everything of `other` then that it does not say itself.
fn put_under(dev: &mut Dev, mut other: Dev) {
    let Some(service) = dev.project.services.get_mut(&dev.service) else { return };
    let Some(other_service) = other.project.services.remove(&other.service) else { return };
    let (own, more) = (&mut service.container, other_service.container);
    if own.user.is_empty() {
        own.user = more.user;
    }
    for (name, value) in more.environment.0 {
        own.environment.0.entry(name).or_insert(value);
    }
    for mount in more.volumes {
        if !own.volumes.iter().any(|it| it.target == mount.target) {
            own.volumes.push(mount);
        }
    }
    for (own, more) in
        [(&mut own.cap_add, more.cap_add), (&mut own.security_opt, more.security_opt)]
    {
        let new: Vec<_> = more.into_iter().filter(|it| !own.contains(it)).collect();
        own.extend(new);
    }
    for (name, volume) in other.project.volumes {
        dev.project.volumes.entry(name).or_insert(volume);
    }
}

fn program(command: &Command, from: &str) -> Program {
    Program {
        name: command.name.clone(),
        command: Call::Shell(command.line.clone()),
        from: Some(from.into()),
    }
}

/// A file of the project describes the container to work in. What it does not say stays as it is.
async fn with_dev(files: &dyn Files, folder: &str, needs: Needs, dev: Dev, name: &str) -> Needs {
    let service = &dev.project.services[&dev.service];
    let mut needs = needs;
    let image = &service.container.image;
    let base = match compose::build_of(folder, service) {
        Some(build) => {
            let file = build.dockerfile.clone().unwrap_or(name.into());
            let own = Service { build: Some(build), ..Service::default() };
            let own = of_service(files, folder, &own).await;
            let language = own.and_then(|tools| tools.language);
            Some((Base::Dev(file.clone()), file, language))
        }
        None if image.is_empty() => None,
        None => Some((Base::Image(image.clone()), image.clone(), Language::of_image(image))),
    };
    if let Some((base, text, language)) = base {
        needs.base = base;
        needs.languages = language.iter().map(|language| language.name).collect();
        let services = needs.app.as_ref().map(App::names).unwrap_or_default();
        needs.text = words::own_file(name, &text, &services);
        needs.file = Some(name.into());
    }
    if let Some(setup) = &dev.setup {
        needs.setup = setup.iter().cloned().map(Setup::new).collect();
    }
    needs.run = dev.run.iter().map(|command| program(command, name)).collect();
    needs.waits_for = dev.waits_for.clone();
    needs.dev = Some(dev);
    needs
}

/// The tools for the code of a service. Nothing if the project has no code for it.
async fn of_service(files: &dyn Files, folder: &str, service: &Service) -> Option<Tools> {
    if let Some(build) = &service.build {
        build.folder.as_ref()?;
        let text = match (&build.inline, &build.dockerfile) {
            (Some(text), _) => Some(text.clone()),
            (None, Some(path)) => read(files, &join(folder, path)).await,
            (None, None) => None,
        };
        return tools::of_dockerfile(&text?, build.target.as_deref(), &build.args);
    }
    let image = service.image.clone().filter(|_| !service.mounts.is_empty())?;
    Some(Tools::new(Language::of_image(&image)?, image))
}

async fn read(files: &dyn Files, path: &str) -> Option<String> {
    let data = files.read(path).await.ok()?;
    Some(String::from_utf8_lossy(&data).into_owned())
}
