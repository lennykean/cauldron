//! Turns the instructions of one stage into steps and settings.

use crate::error::{Error, Lines, Result};
use crate::expose;
use crate::go::with_suggestion;
use crate::go::{base, clean, duration_text, join, quote, quote_all, quote_number};
use crate::image::{History, Image};
use crate::instruction::{Command, Copy, Kind, Pair, Run};
use crate::lint::{self, Linter};
use crate::mode::Mode;
use crate::mount::{self, Mount, MountKind};
use crate::parser::Document;
use crate::pattern::Patterns;
use crate::plan::{
    Action, Content, CopyAction, Download, Item, Plan, RunAction, RunMount, Source, State, Step,
};
use crate::planner::{Base, Planned, Planner, Stage};
use crate::platform::Platform;
use crate::shell::{Lexer, Variables};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{Debug, Write};
use wci_api::containers::HealthCheck;
use wci_api::image_name::is_digest;
use wci_api::signals;

const PATH: &str = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/// The history says with this who has written a line.
const COMMENT: &str = "buildkit.dockerfile.v0";
/// These only say something to BuildKit.
const NO_VARIABLES: [&str; 2] = ["BUILDKIT_SBOM_SCAN_CONTEXT", "BUILDKIT_SBOM_SCAN_STAGE"];
/// Linux has no longer paths.
const LONGEST_PATH: usize = 4095;
/// About how many bytes a port takes up in a list.
const PORT: usize = 40;

/// What a stage has when it ends. The next one can go on from here.
#[derive(Clone, Debug)]
pub(crate) struct Files {
    pub source: Source,
    pub image: Image,
    /// What instructions and programs can use: from `ENV` and `ARG`.
    variables: Variables,
    /// Every `ARG`, for the history, and which one it is.
    arguments: BTreeMap<String, (usize, Option<String>)>,
    platform: Platform,
    /// The Dockerfile has set a folder, so a relative one does not depend on the base image.
    has_folder: bool,
    /// The base image can have variables that nobody knows about.
    is_unknown: bool,
}

struct Builder<'a> {
    planner: &'a Planner<'a>,
    stage: &'a Stage,
    finished: &'a [Option<Files>],
    ignored: &'a Patterns,
    plan: &'a mut Plan,
    files: Files,
    linter: Linter<'a>,
    /// How many titles there are already.
    titles: usize,
    /// Where these instructions were last, because only the last one of each counts.
    cmd: Option<Lines>,
    entrypoint: Option<Lines>,
    healthcheck: Option<Lines>,
}

/// Adds the steps of a stage to the plan.
pub(crate) fn plan(
    planner: &Planner<'_>,
    index: usize,
    finished: &[Option<Files>],
    ignored: &Patterns,
    plan: &mut Plan,
) -> Result<Files> {
    let stage = &planner.stages[index];
    let room = &planner.dockerfile.room;
    let files = base_files(planner, stage, finished);
    room.take(size(&files)).map_err(|message| Error::at(message, stage.lines))?;
    let mut builder = Builder {
        planner,
        stage,
        finished,
        ignored,
        plan,
        files,
        linter: planner.linter(),
        titles: 0,
        cmd: None,
        entrypoint: None,
        healthcheck: None,
    };
    if let Base::Image(image) = stage.base {
        builder.name_image(image);
    }
    if !stage.is_replaced {
        builder.start();
        for command in &stage.commands {
            let instruction = &command.instruction;
            builder.linter = planner.linter().at(instruction.lines, &instruction.comments);
            builder.follow(command).map_err(|error| error.or_at(instruction.lines))?;
            room.check().map_err(|message| Error::at(message, instruction.lines))?;
        }
    }
    Ok(builder.files)
}

fn base_files(planner: &Planner<'_>, stage: &Stage, finished: &[Option<Files>]) -> Files {
    let mut platform = stage.platform.as_ref().unwrap_or(planner.platform()).clone();
    let (source, image) = match &stage.base {
        Base::Stage(index) => {
            let mut files = finished[*index].clone().expect("a base comes before its stage");
            // They were for this stage, and are commands now.
            files.image.config.on_build.clear();
            return files;
        }
        Base::Scratch => (Source::State(State::Empty), empty_image(&platform)),
        Base::Files(name) => (Source::Named(name.clone()), empty_image(&platform)),
        Base::Image(index) => {
            let config = planner.images[*index].config.clone().expect("somebody has provided it");
            if planner.images[*index].image.is_any {
                platform = config.platform();
            }
            let image = Image { created: String::new(), ..config };
            let is_empty = image.rootfs.diff_ids.is_empty();
            (Source::State(if is_empty { State::Empty } else { State::Image(*index) }), image)
        }
    };
    let mut files = Files {
        source,
        image,
        variables: Variables::default(),
        arguments: BTreeMap::new(),
        platform,
        has_folder: false,
        is_unknown: matches!(stage.base, Base::Image(index) if planner.images[index].is_unknown),
    };
    if !stage.is_replaced {
        files.image.config.on_build.clear();
    }
    files
}

fn empty_image(platform: &Platform) -> Image {
    let mut image = Image::default();
    image.set_platform(platform.clone());
    image.config.working_dir = "/".into();
    image.config.env = vec![PATH.into()];
    image
}

/// A step that turns files from somebody else into an image.
pub(crate) fn copy_everything(source: Source, plan: &mut Plan) -> State {
    let path = "/".to_owned();
    let copy = CopyAction {
        items: vec![Item::Files { source, path: path.clone(), unpacks: false, inside: None }],
        destination: path,
        ..Default::default()
    };
    plan.steps.push(Step {
        title: "[internal] load a build context as an image".into(),
        lines: Lines::default(),
        before: State::Empty,
        action: Action::Copy(copy),
        ignores_cache: false,
    });
    State::Step(plan.steps.len() - 1)
}

impl Builder<'_> {
    /// The first stage of an image gives it a title with a number.
    fn name_image(&mut self, index: usize) {
        let text = format!("FROM {}", self.planner.images[index].title);
        let title = self.title(&text, false);
        let known = &mut self.plan.images[index].1;
        if !known.starts_with('[') {
            *known = title;
        }
    }

    /// Takes over what the base has.
    fn start(&mut self) {
        let config = &mut self.files.image.config;
        if !config.env.iter().any(|variable| variable.starts_with("PATH=")) {
            config.env.push(PATH.into());
        }
        for variable in &config.env {
            let (name, value) = variable.split_once('=').unwrap_or((variable, ""));
            self.files.variables.set(name, value);
        }
        if !config.working_dir.is_empty() {
            config.working_dir = folder(&config.working_dir, &config.working_dir);
        }
    }

    fn follow(&mut self, command: &Planned) -> Result<()> {
        let instruction = &command.instruction;
        let name = &instruction.name;
        match &instruction.kind {
            Kind::Add(copy) => self.copy("ADD", copy, command)?,
            Kind::Arg(arguments) => self.arg(arguments)?,
            Kind::Cmd(cmd) => {
                self.count(name, instruction.lines, |builder| &mut builder.cmd);
                let words = self.command(cmd, name);
                self.write(format!("CMD {}", quote_all(&words)));
                self.files.image.config.cmd = Some(words);
                self.files.image.config.args_escaped = true;
            }
            Kind::Copy(copy) => self.copy("COPY", copy, command)?,
            Kind::Entrypoint(entrypoint) => {
                self.count(name, instruction.lines, |builder| &mut builder.entrypoint);
                let words = self.command(entrypoint, name);
                self.write(format!("ENTRYPOINT {}", quote_all(&words)));
                self.files.image.config.entrypoint = Some(words);
                // The command of the base image was for another program.
                if self.cmd.is_none() {
                    self.files.image.config.cmd = None;
                }
            }
            Kind::Env(pairs) => {
                let pairs = self.pairs(name, pairs)?;
                let mut text = String::from("ENV");
                for (name, value) in &pairs {
                    self.check_secret("ENV", name);
                    text += &format!(" {name}={value}");
                    self.files.variables.set(name, value);
                    set_variable(&mut self.files.image.config.env, name, value);
                }
                self.write(text);
            }
            Kind::Expose(ports) => {
                let mut all = Vec::new();
                for port in ports {
                    for word in self.planner.lexer.words(port, &self.files.variables)? {
                        let ports = expose::ports(&word, &self.linter)?;
                        self.planner.dockerfile.room.take(PORT * ports.len())?;
                        all.extend(ports);
                    }
                }
                self.write(format!("EXPOSE [{}]", all.join(" ")));
                self.files.image.config.exposed_ports.extend(all);
            }
            Kind::From(_) => return Err("FROM is not an instruction of a stage".into()),
            Kind::Healthcheck(check) => {
                self.count(name, instruction.lines, |builder| &mut builder.healthcheck);
                self.write(format!("HEALTHCHECK {}", describe_check(check)));
                self.files.image.config.healthcheck = Some(check.clone());
            }
            Kind::Label(pairs) => {
                let mut text = String::from("LABEL");
                for (name, value) in self.pairs(name, pairs)? {
                    text += &format!(" {name}={value}");
                    self.files.image.config.labels.insert(name, value);
                }
                self.write(text);
            }
            Kind::Maintainer(author) => {
                self.files.image.author = author.clone();
                self.write(format!("MAINTAINER {author}"));
            }
            Kind::OnBuild(text) => self.files.image.config.on_build.push(text.clone()),
            Kind::Run(run) => self.run(run, command)?,
            Kind::Shell(words) => {
                self.write(format!("SHELL [{}]", words.join(" ")));
                self.files.image.config.shell = words.clone();
            }
            Kind::StopSignal(signal) => {
                let signal = self.expand(signal)?;
                if signals::parse(&signal).is_none() {
                    return Err(format!("invalid signal: {signal}").into());
                }
                self.write(format!("STOPSIGNAL {signal}"));
                self.files.image.config.stop_signal = signal;
            }
            Kind::User(user) => {
                let user = self.expand(user)?;
                self.write(format!("USER {user}"));
                self.files.image.config.user = user;
            }
            Kind::Volume(paths) => {
                let mut volumes = Vec::new();
                for path in paths {
                    volumes.push(self.expand(path)?);
                }
                if volumes.iter().any(String::is_empty) {
                    return Err("VOLUME specified can not be an empty string".into());
                }
                self.write(format!("VOLUME [{}]", volumes.join(" ")));
                self.files.image.config.volumes.extend(volumes);
            }
            Kind::Workdir(path) => self.workdir(path, command)?,
        }
        Ok(())
    }

    /// Everything that is there once for each step or each line of the history takes room. If there
    /// is not enough, [`plan`] says so after the instruction.
    fn take(&self, thing: &impl Debug) {
        let _ = self.planner.dockerfile.room.take(size(thing));
    }

    /// Adds a line to the history that only changes settings.
    fn write(&mut self, created_by: String) {
        let comment = COMMENT.into();
        let line = History { created_by, comment, empty_layer: true, ..Default::default() };
        self.take(&line);
        self.files.image.history.push(line);
    }

    /// Adds a step, and its line in the history.
    fn step(&mut self, title: String, action: Action, created_by: String, command: &Planned) {
        let before = self.files.state(self.plan);
        // A new folder is always the same.
        let is_folder = matches!(action, Action::MakeFolder { .. });
        let lines = command.instruction.lines;
        let ignores_cache = self.stage.ignores_cache && !is_folder;
        let step = Step { title, lines, before, action, ignores_cache };
        self.take(&step);
        self.plan.steps.push(step);
        self.files.source = Source::State(State::Step(self.plan.steps.len() - 1));
        self.write(created_by);
        self.files.image.history.last_mut().expect("it was just added").empty_layer = false;
    }

    fn title(&mut self, text: &str, is_trigger: bool) -> String {
        let (name, rest) = text.split_once(' ').unwrap_or((text, ""));
        let mut text = name.to_uppercase();
        if !rest.is_empty() {
            text = format!("{text} {rest}");
        }
        let total = self.stage.total.to_string();
        if total == "0" {
            return text;
        }
        self.titles += 1;
        let stage = match self.stage.name.as_str() {
            "" => String::new(),
            name => format!("{name} "),
        };
        let trigger = if is_trigger { "ONBUILD " } else { "" };
        format!("[{stage}{:>width$}/{total}] {trigger}{text}", self.titles, width = total.len())
    }

    /// The title of an instruction, with the values of its variables.
    fn title_of(&mut self, command: &Planned) -> String {
        let text = &command.instruction.text;
        let expanded = self.planner.lexer.expand(text, &self.files.variables);
        let text = expanded.map_or_else(|_| text.clone(), |expanded| expanded.text);
        self.title(&text, command.is_trigger)
    }

    fn expand(&self, text: &str) -> Result<String> {
        let expanded = self.planner.lexer.expand(text, &self.files.variables)?;
        self.check_variables(&expanded.unset);
        Ok(expanded.text)
    }

    /// Warns about variables that nobody has declared.
    fn check_variables(&self, unset: &BTreeSet<String>) {
        if self.files.is_unknown {
            return;
        }
        let names: Vec<&str> = self.files.variables.names().collect();
        for name in unset {
            let is_declared = self.files.arguments.contains_key(name);
            if is_declared || NO_VARIABLES.contains(&name.as_str()) {
                continue;
            }
            if self.linter.is_full() {
                return;
            }
            let suggestion = self.planner.similar(name, &names);
            self.linter.warn(
                lint::UNDEFINED_VAR,
                with_suggestion(
                    format!("Usage of undefined variable '${name}'"),
                    suggestion.map(|name| format!("${name}")),
                ),
            );
        }
    }

    fn check_secret(&self, instruction: &str, name: &str) {
        const SECRETS: [&str; 10] = [
            "apikey",
            "auth",
            "credential",
            "credentials",
            "key",
            "password",
            "pword",
            "passwd",
            "secret",
            "token",
        ];
        let lower = name.to_lowercase();
        let mut words = lower.split('_');
        if words.clone().any(|word| SECRETS.contains(&word)) && words.all(|word| word != "public") {
            self.linter.warn(
                lint::SECRETS_USED_IN_ARG_OR_ENV,
                format!(
                    "Do not use ARG or ENV instructions for sensitive data ({instruction} {})",
                    quote(name)
                ),
            );
        }
    }

    /// Warns if an instruction was already there, because then only the last one counts.
    fn count(&mut self, name: &str, lines: Lines, last: impl Fn(&mut Self) -> &mut Option<Lines>) {
        if let Some(lines) = last(self).replace(lines) {
            let message = format!(
                "Multiple {name} instructions should not be used in the same stage because only \
                 the last one will be used"
            );
            self.planner
                .linter()
                .at(lines, &[])
                .warn(lint::MULTIPLE_INSTRUCTIONS_DISALLOWED, message);
        }
    }

    fn pairs(&self, instruction: &str, pairs: &[Pair]) -> Result<Vec<(String, String)>> {
        let mut expanded = Vec::new();
        for pair in pairs {
            if pair.is_old {
                self.linter.warn(
                    lint::LEGACY_KEY_VALUE_FORMAT,
                    format!(
                        "\"{instruction} key=value\" should be used instead of legacy \
                         \"{instruction} key value\" format"
                    ),
                );
            }
            expanded.push((self.expand(&pair.name)?, self.expand(&pair.value)?));
        }
        Ok(expanded)
    }

    fn with_shell(&self, text: String) -> Vec<String> {
        let mut words = self.files.image.config.shell.clone();
        if words.is_empty() {
            words = vec!["/bin/sh".into(), "-c".into()];
        }
        words.push(text);
        words
    }

    /// `CMD` or `ENTRYPOINT`.
    fn command(&self, command: &Command, name: &str) -> Vec<String> {
        if !command.needs_shell {
            return command.words.clone();
        }
        if self.files.image.config.shell.is_empty() {
            self.linter.warn(
                lint::JSON_ARGS_RECOMMENDED,
                format!(
                    "JSON arguments recommended for {name} to prevent unintended behavior related \
                     to OS signals"
                ),
            );
        }
        self.with_shell(command.words.join(" "))
    }

    fn arg(&mut self, arguments: &[(String, Option<String>)]) -> Result<()> {
        let room = &self.planner.dockerfile.room;
        let mut texts = Vec::new();
        for (name, default) in arguments {
            self.check_secret("ARG", name);
            let value = match (self.planner.options.arguments.get(name), default) {
                (Some(value), _) => room.value(Some(value)),
                (None, Some(default)) => Some(self.expand(default)?),
                (None, None) => room.value(self.planner.arguments.get(name)),
            };
            texts.push(match &value {
                Some(value) => format!("{name}={value}"),
                None => name.clone(),
            });
            if let Some(value) = &value
                && !NO_VARIABLES.contains(&name.as_str())
            {
                self.files.variables.set(name, value);
            }
            let next = self.files.arguments.len();
            self.files.arguments.entry(name.clone()).or_insert((next, None)).1 = value;
        }
        self.write(format!("ARG {}", texts.join(" ")));
        Ok(())
    }

    fn workdir(&mut self, path: &str, command: &Planned) -> Result<()> {
        let path = self.expand(path)?;
        if !self.files.has_folder && !path.starts_with('/') {
            self.linter.warn(
                lint::WORKDIR_RELATIVE_PATH,
                format!(
                    "Relative workdir {} can have unexpected results if the base image changes",
                    quote(&path)
                ),
            );
        }
        self.files.has_folder = true;
        let config = &mut self.files.image.config;
        config.working_dir = folder(&config.working_dir, &path);
        let path = config.working_dir.clone();
        check_path(&path)?;
        let created_by = format!("WORKDIR {path}");
        if path == "/" {
            self.write(created_by);
            return Ok(());
        }
        let owner = config.user.clone();
        let title = self.title_of(command);
        self.step(title, Action::MakeFolder { path: clean(&path), owner }, created_by, command);
        Ok(())
    }

    fn copy(&mut self, name: &str, copy: &Copy, command: &Planned) -> Result<()> {
        let is_add = name == "ADD";
        let owner = self.expand(&copy.owner)?;
        let mode = self.expand(&copy.mode)?;
        let checksum = self.expand(&copy.checksum)?;
        let mut sources = Vec::new();
        for source in &copy.sources {
            let source = self.expand(source)?;
            check_path(&source)?;
            sources.push(source);
        }
        let destination = self.expand(&copy.destination)?;

        let files = match command.sources[..] {
            [Some(source)] => match &self.finished[source] {
                Some(files) => files.source.clone(),
                None => {
                    return Err(format!(
                        "cannot copy from stage {}, it needs to be defined before current stage {}",
                        quote(copy.from.as_deref().unwrap_or_default()),
                        quote(&self.stage.name)
                    )
                    .into());
                }
            },
            _ => Source::Context,
        };
        if !checksum.is_empty() {
            let [source] = &sources[..] else {
                return Err("checksum can't be specified for multiple sources".into());
            };
            if !is_url(source) && !is_git(source) {
                return Err("checksum requires HTTP(S) or Git sources".into());
            }
            if !is_digest(&checksum) {
                let is_other = checksum.split_once(':').is_some_and(|(kind, digits)| {
                    !matches!(kind, "" | "sha256" | "sha384" | "sha512") && !digits.is_empty()
                });
                return Err(match is_other {
                    true => "unsupported digest algorithm".into(),
                    false => "invalid checksum digest format".into(),
                });
            }
        }
        let mut action = CopyAction {
            items: Vec::new(),
            destination: from_folder(&self.files.image.config.working_dir, &destination),
            mode: (!mode.is_empty()).then(|| Mode::parse(&mode)).transpose()?,
            excludes: copy.excludes.clone(),
            // BuildKit has to look at the files for `--chmod`, and does not make a layer then.
            is_link: copy.is_link && mode.is_empty(),
            owner,
        };
        check_path(&action.destination)?;
        Patterns::new(&action.excludes)?;
        for source in &sources {
            action.items.push(self.item(name, copy, source, &files, &checksum)?);
        }
        let lexer = Lexer { escape: '\\', ignores_quotes: true, ..self.planner.lexer };
        for document in &copy.documents {
            let mut text = document.content();
            if document.expands {
                let expanded = lexer.expand(&text, &self.files.variables)?;
                self.check_variables(&expanded.unset);
                text = expanded.text;
            }
            action.items.push(Item::Text { name: document.name.clone(), text });
        }

        let mut created_by = name.to_owned();
        if copy.keeps_parents {
            created_by += " --parents";
        }
        if !action.owner.is_empty() {
            created_by += &format!(" --chown={}", action.owner);
        }
        if !mode.is_empty() {
            created_by += &format!(" --chmod={mode}");
        }
        for source in &sources {
            created_by += &format!(" {source}");
        }
        for document in &copy.documents {
            created_by += &format!(" <<{}", document.name);
        }
        created_by += &format!(" {destination} # buildkit");
        debug_assert!(is_add || copy.unpacks.is_none());
        let title = self.title_of(command);
        self.step(title, Action::Copy(action), created_by, command);
        Ok(())
    }

    /// One source of `COPY` or `ADD`.
    fn item(
        &self,
        name: &str,
        copy: &Copy,
        text: &str,
        files: &Source,
        checksum: &str,
    ) -> Result<Item> {
        let is_add = name == "ADD";
        if is_git(text) {
            return Err(match is_add {
                true => "wci cannot download Git repositories yet".into(),
                false => "source can't be a git ref for COPY".into(),
            });
        }
        if is_url(text) {
            if !is_add {
                return Err("source can't be a URL for COPY".into());
            }
            let path = text.split(['?', '#']).next().unwrap_or_default();
            let path = path.split_once("://").and_then(|(_, rest)| rest.split_once('/'));
            let name = match path.map(|(_, path)| base(path)) {
                None | Some("." | "/") => "__unnamed__",
                Some(name) => name,
            };
            let name = decode(name);
            let path = join("/", &literal(&name));
            let (url, checksum) = (text.into(), checksum.into());
            return Ok(Item::Files {
                source: Source::Web(Download { url, name, checksum }),
                path,
                unpacks: copy.unpacks.unwrap_or(false),
                inside: None,
            });
        }
        if *files == Source::Context {
            let path = clean(text);
            if self.ignored.find(&path) {
                let verb = if is_add { "Add" } else { "Copy" };
                self.linter.warn(
                    lint::COPY_IGNORED_FILE,
                    format!(
                        "Attempting to {verb} file {} that is excluded by .dockerignore",
                        quote(&path)
                    ),
                );
            }
        }
        // `/./` says which folders above the files are left out.
        let (path, inside) = match (copy.keeps_parents, text.split_once("/./")) {
            (false, _) => (text, None),
            (true, None) => ("/", Some(text)),
            (true, Some((path, inside))) => (path, Some(inside)),
        };
        let inside = inside.map(|inside| clean(&join("/", inside))[1..].to_owned());
        Ok(Item::Files {
            source: files.clone(),
            path: join("/", path),
            unpacks: copy.unpacks.unwrap_or(is_add),
            inside,
        })
    }

    fn run(&mut self, run: &Run, command: &Planned) -> Result<()> {
        if run.is_privileged {
            return Err("RUN --security=insecure is not allowed: every container of wci has the \
                        same rights"
                .into());
        }
        if !run.devices.is_empty() {
            return Err("RUN --device is not supported: there are no devices".into());
        }
        let mut action = RunAction {
            environment: self.files.variables.list(),
            user: self.files.image.config.user.clone(),
            folder: match self.files.image.config.working_dir.as_str() {
                "" => "/".into(),
                folder => clean(folder),
            },
            network: run.network,
            platform: self.files.platform.clone(),
            ..Default::default()
        };
        let mut hidden = self.files.variables.clone();
        for (text, source) in run.mounts.iter().zip(&command.sources) {
            let mount = mount::read(text, |value| self.expand(value).map_err(|e| e.message))?;
            if let Some(name) = &mount.variable {
                hidden.set(name, "****");
            }
            action.mounts.push(self.mount(&mount, *source)?);
        }

        let mut title = command.instruction.text.clone();
        let mut words = run.command.words.clone();
        if run.command.needs_shell {
            let mut text = words.join(" ");
            match (Document::start(&text), &run.documents[..]) {
                (Ok(Some(_)), [document, ..]) => {
                    title += &format!(" ({})", summary(&document.text));
                    let content = document.content();
                    if content.starts_with("#!") {
                        let path = format!("/dev/pipes/{}", document.name);
                        action.script = Some((path.clone(), content));
                        text = path;
                    } else {
                        text = content;
                    }
                }
                // The shell reads them itself.
                (_, documents) => {
                    for document in documents {
                        text += &format!("\n{}{}", document.text, document.name);
                    }
                }
            }
            words = self.with_shell(text);
        }
        action.arguments = words;

        let created_by = self.describe_run(&action.arguments);
        let lexer = Lexer { keeps_quotes: true, keeps_unset: true, ..self.planner.lexer };
        let expanded = lexer.expand(&title, &hidden);
        let title = expanded.map_or(title, |expanded| expanded.text);
        let title = self.title(&title, command.is_trigger);
        self.step(title, Action::Run(action), created_by, command);
        Ok(())
    }

    /// The history shows the arguments of the build that a program could see.
    fn describe_run(&self, words: &[String]) -> String {
        let mut arguments: Vec<_> = self.files.arguments.iter().collect();
        arguments.sort_unstable_by_key(|(_, (number, _))| *number);
        let mut text = String::from("RUN ");
        if !arguments.is_empty() {
            text += &format!("|{} ", arguments.len());
        }
        for (name, (_, value)) in arguments {
            let value = self.files.variables.get(name).or(value.as_deref()).unwrap_or_default();
            text += &format!("{name}={value} ");
        }
        text + &words.join(" ") + " # buildkit"
    }

    fn mount(&self, mount: &Mount, source: Option<usize>) -> Result<RunMount> {
        let is_variable = mount.kind == MountKind::Secret && mount.variable.is_some();
        let id = [&mount.source, &mount.id].into_iter().find(|id| !id.is_empty()).cloned();
        let mut target = mount.target.clone();
        if mount.kind == MountKind::Secret && target.is_empty() && !is_variable {
            target = format!("/run/secrets/{}", base(id.as_deref().unwrap_or_default()));
        }
        if !(target.is_empty() && is_variable) {
            let folder = &self.files.image.config.working_dir;
            target = if target.starts_with('/') {
                clean(&target)
            } else {
                join("/", &join(folder, &target))
            };
            if target == "/" && mount.kind != MountKind::Ssh {
                return Err(format!("invalid mount target {}", quote(&target)).into());
            }
        }

        let source = match (source, &mount.from) {
            (Some(source), _) => match &self.finished[source] {
                Some(files) => files.source.clone(),
                None => {
                    return Err(format!(
                        "cannot mount from stage {} to {}, stage needs to be defined before \
                         current command",
                        quote(mount.from.as_deref().unwrap_or_default()),
                        quote(&mount.target)
                    )
                    .into());
                }
            },
            // `from=scratch`
            (None, Some(_)) => Source::State(State::Empty),
            (None, None) => Source::Context,
        };
        let path = join("/", &mount.source);
        check_path(&target)?;
        check_path(&path)?;
        let owner = (mount.user.unwrap_or(0), mount.group.unwrap_or(0));
        let content = match mount.kind {
            MountKind::Bind => Content::Files { source, path },
            MountKind::Cache => Content::Cache {
                id: self.cache_id(mount, &target),
                sharing: mount.sharing.unwrap_or_default(),
                start: mount.from.is_some().then_some((source, path)),
                owner,
                mode: mount.mode.unwrap_or(0o755),
            },
            MountKind::Tmpfs => Content::Memory { size: mount.size },
            MountKind::Secret => Content::Secret {
                id: id.unwrap_or_else(|| base(&mount.target).into()),
                is_required: mount.is_required,
                variable: mount.variable.clone(),
                owner,
                mode: mount.mode.unwrap_or(0o400),
            },
            MountKind::Ssh => Content::Ssh {
                id: id.unwrap_or_else(|| "default".into()),
                is_required: mount.is_required,
            },
        };
        Ok(RunMount { target, is_read_only: mount.is_read_only, content })
    }

    fn cache_id(&self, mount: &Mount, target: &str) -> String {
        let id = if mount.id.is_empty() { target } else { &mount.id };
        match self.planner.options.arguments.get("BUILDKIT_CACHE_MOUNT_NS") {
            Some(space) if !space.is_empty() => format!("{space}/{id}"),
            _ => id.into(),
        }
    }
}

/// About how many bytes something takes up in memory. What Rust prints for it is good enough, and
/// has everything.
fn size(thing: &impl Debug) -> usize {
    struct Count(usize);

    impl Write for Count {
        fn write_str(&mut self, text: &str) -> std::fmt::Result {
            self.0 += text.len();
            Ok(())
        }
    }

    let mut count = Count(0);
    write!(count, "{thing:?}").expect("counting never fails");
    count.0
}

/// We look at every folder on the way, and remember it.
fn check_path(path: &str) -> Result<()> {
    if path.len() <= LONGEST_PATH { Ok(()) } else { Err("file name too long".into()) }
}

/// The folder that `WORKDIR` means.
fn folder(current: &str, path: &str) -> String {
    match path {
        "" if current.is_empty() => "/".into(),
        "" => folder(current, current),
        path if path.starts_with('/') => path.into(),
        path => join(&join("/", current), path),
    }
}

/// An absolute path that still says whether it has to be a folder.
fn from_folder(folder: &str, path: &str) -> String {
    let path = if matches!(path, "" | ".") { "./" } else { path };
    let mut absolute = match path.starts_with('/') {
        true => clean(path),
        false => join(&join("/", folder), path),
    };
    let end = [("/", "/"), ("/.", "/.")].iter().find(|(end, _)| path.ends_with(end));
    if let Some((_, end)) = end {
        absolute = format!("{}{end}", absolute.trim_end_matches('/'));
    }
    absolute
}

fn set_variable(list: &mut Vec<String>, name: &str, value: &str) {
    let variable = format!("{name}={value}");
    let is_same = |known: &&mut String| known.split('=').next() == Some(name);
    match list.iter_mut().find(is_same) {
        Some(known) => *known = variable,
        None => list.push(variable),
    }
}

/// As Go writes it.
fn describe_check(check: &HealthCheck) -> String {
    let time = |nanoseconds: i64| quote(&duration_text(nanoseconds));
    format!(
        "&{{{} {} {} {} {} {}}}",
        quote_all(&check.test),
        time(check.interval),
        time(check.timeout),
        time(check.start_period),
        time(check.start_interval),
        quote_number(check.retries)
    )
}

/// The first line of a here-document.
fn summary(text: &str) -> String {
    let text = text.trim();
    let (first, more) = text.split_once('\n').map_or((text, ""), |(first, _)| (first, "..."));
    format!("{}{more}", first.trim_end_matches('\r'))
}

fn is_url(text: &str) -> bool {
    text.starts_with("http://") || text.starts_with("https://")
}

/// `git@github.com:a/b`, `ssh://...`, `git://...`, or a web address that ends with `.git`.
fn is_git(text: &str) -> bool {
    if let Some((protocol, rest)) = text.split_once("://") {
        return match protocol.to_lowercase().as_str() {
            "git" | "ssh" => true,
            "http" | "https" => rest.split(['?', '#']).next().unwrap_or_default().ends_with(".git"),
            _ => false,
        };
    }
    let is_name = |text: &str, others: &[u8]| {
        !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || others.contains(&b))
    };
    text.split_once('@')
        .and_then(|(user, rest)| Some((user, rest.split_once(':')?.0)))
        .is_some_and(|(user, host)| is_name(user, b"-") && is_name(host, b"-."))
}

/// A pattern that only fits this name.
fn literal(name: &str) -> String {
    let mut pattern = String::new();
    for letter in name.chars() {
        if matches!(letter, '*' | '?' | '[' | '\\') {
            pattern.push('\\');
        }
        pattern.push(letter);
    }
    pattern
}

/// Turns `%20` in a web address back into a space.
fn decode(text: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = text.as_bytes();
    while let Some((first, more)) = rest.split_first() {
        let digits = more.get(..2).and_then(|digits| std::str::from_utf8(digits).ok());
        match digits.filter(|_| *first == b'%').and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(byte) => {
                bytes.push(byte);
                rest = &more[2..];
            }
            None => {
                bytes.push(*first);
                rest = more;
            }
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| text.into())
}
