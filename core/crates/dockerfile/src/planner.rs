//! Finds out which stages and images a build needs.

use crate::error::{Error, Lines, Result};
use crate::go::{quote, suggest, with_suggestion};
use crate::image::Image;
use crate::instruction::{self, Dockerfile, Instruction, Kind};
use crate::lint::{self, Linter};
use crate::mount;
use crate::pattern::Patterns;
use crate::plan::{BaseImage, NamedContext, NoCache, Options, Plan, Source, State};
use crate::platform::Platform;
use crate::shell::{Expanded, Lexer, Variables};
use crate::stage::{self, Files};
use std::collections::BTreeSet;
use wci_api::image_name::ImageName;
use wci_api::room::Room;

/// The base of an image that starts with nothing.
const SCRATCH: &str = "scratch";
/// How many variables a base image can have. Each `ENV` looks at all of them.
const MOST_VARIABLES: usize = 10_000;
/// About how many bytes an instruction takes up besides its text.
const INSTRUCTION: usize = 1000;

/// Plans a build. The base images decide about it, too: they bring variables, a user, a folder and
/// instructions. So this goes back and forth, see [`Planner::missing`].
pub struct Planner<'a> {
    pub(crate) dockerfile: &'a Dockerfile,
    pub(crate) options: &'a Options,
    /// Every `ARG` before the first `FROM`, and the ones that are always there.
    pub(crate) arguments: Variables,
    pub(crate) lexer: Lexer<'a>,
    /// The stages of the file, and after them the images that others only take files from.
    pub(crate) stages: Vec<Stage>,
    pub(crate) images: Vec<Resolved>,
    target: usize,
}

pub(crate) struct Stage {
    /// For titles. Empty if there is only one.
    pub name: String,
    pub base: Base,
    pub platform: Option<Platform>,
    pub lines: Lines,
    pub commands: Vec<Planned>,
    /// How many steps the titles count.
    pub total: usize,
    pub ignores_cache: bool,
    /// A context has taken its place, so its instructions do not count.
    pub is_replaced: bool,
    has_triggers: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Base {
    Scratch,
    Stage(usize),
    /// In [`Planner::images`].
    Image(usize),
    /// `--build-context`
    Files(String),
}

/// An instruction in a stage.
pub(crate) struct Planned {
    pub instruction: Instruction,
    /// The stages that it takes files from: one for `COPY --from`, and one for each mount.
    pub sources: Vec<Option<usize>>,
    /// The base image or stage brought it with `ONBUILD`.
    pub is_trigger: bool,
}

pub(crate) struct Resolved {
    pub image: BaseImage,
    pub config: Option<Image>,
    /// The config is only a guess.
    pub is_unknown: bool,
    /// The name with a digest, if somebody knows it.
    pub title: String,
}

impl<'a> Planner<'a> {
    pub fn new(dockerfile: &'a Dockerfile, options: &'a Options) -> Result<Self> {
        let lexer = Lexer { room: Some(&dockerfile.room), ..Lexer::new(dockerfile.escape) };
        let mut planner = Planner {
            dockerfile,
            options,
            arguments: always_there(dockerfile, options),
            lexer,
            stages: Vec::new(),
            images: Vec::new(),
            target: 0,
        };
        planner.check_defaults();
        planner.arguments = planner.read_arguments(true)?;
        for (index, stage) in dockerfile.stages.iter().enumerate() {
            let stage = planner.read_stage(index, stage)?;
            planner.stages.push(stage);
        }
        planner.target = planner.find_target()?;
        for index in 0..dockerfile.stages.len() {
            if planner.stages[index].is_replaced {
                continue;
            }
            let instructions = dockerfile.stages[index].instructions.clone();
            planner.stages[index].commands = planner.plan(instructions, false)?;
        }
        planner.check_circles()?;
        if let [only] = &mut planner.stages[..] {
            only.name.clear();
        }
        planner.add_triggers()?;
        Ok(planner)
    }

    /// The images whose config has to be there before [`Planner::finish`]. Images can have
    /// instructions for the ones that are based on them, and those can need more images. So call
    /// this again after [`Planner::provide`], until nothing is missing.
    pub fn missing(&self) -> Vec<(usize, BaseImage)> {
        let mut missing = Vec::new();
        for stage in self.needed() {
            if let Base::Image(index) = self.stages[stage].base
                && self.images[index].config.is_none()
                && !missing.iter().any(|(known, _)| *known == index)
            {
                missing.push((index, self.images[index].image.clone()));
            }
        }
        missing
    }

    /// `title` is the name of the image, with its digest if it has one.
    pub fn provide(&mut self, index: usize, config: Image, title: &str) -> Result<()> {
        let image = &mut self.images[index];
        if config.config.env.len() > MOST_VARIABLES {
            return Err(Error::at("the base image has too many variables", image.image.lines));
        }
        let wanted = &image.image.platform;
        let is = config.platform();
        let is_right = (&wanted.os, &wanted.architecture) == (&is.os, &is.architecture);
        if !is_right && !image.image.is_any {
            let message = format!(
                "Base image {} was pulled with platform {}, expected {} for current build",
                image.image.text,
                quote(&is.normal().to_string()),
                quote(&wanted.normal().to_string())
            );
            let lines = image.image.lines;
            self.linter().at(lines, &[]).warn(lint::INVALID_BASE_IMAGE_PLATFORM, message);
        }
        let image = &mut self.images[index];
        image.config = Some(config);
        image.title = title.into();
        self.add_triggers()
    }

    /// Goes on without an image, for a check when no registry answers. Nothing is wrong then that
    /// could be right with the image.
    pub fn guess(&mut self, index: usize) -> Result<()> {
        let image = &mut self.images[index];
        let mut config = Image::default();
        config.set_platform(image.image.platform.clone());
        image.config = Some(config);
        image.is_unknown = true;
        self.add_triggers()
    }

    /// The error for an image that nobody can get, perhaps because its name has a typo.
    pub fn image_error(&self, image: &BaseImage, message: &str) -> Error {
        const COMMON: [&str; 7] =
            ["alpine", "busybox", "centos", "debian", "golang", "ubuntu", "fedora"];
        let names = self.stages.iter().map(|stage| stage.name.clone());
        let names = names.chain(COMMON.map(String::from));
        let names: Vec<String> = names
            .chain(COMMON.map(|name| format!("{name}:latest")))
            .filter(|name| !name.is_empty())
            .collect();
        let suggestion = suggest(&image.text, names.iter().map(String::as_str), true);
        let message = with_suggestion(format!("{}: {message}", image.text), suggestion);
        Error::at(message, image.lines)
    }

    /// Plans every step. `ignored` is what `.dockerignore` says.
    pub fn finish(self, ignored: &Patterns) -> Result<Plan> {
        let mut plan = Plan::default();
        for image in &self.images {
            // Only the first stage of an image gives it a title with a number.
            plan.images.push((image.image.clone(), format!("FROM {}", image.title)));
        }
        let needed = self.needed();
        let mut finished: Vec<Option<Files>> = self.stages.iter().map(|_| None).collect();
        // The images that others take files from come last, but they do not depend on anything.
        let order = (self.dockerfile.stages.len()..self.stages.len())
            .chain(0..self.dockerfile.stages.len());
        for index in order.filter(|index| needed.contains(index)) {
            let files = stage::plan(&self, index, &finished, ignored, &mut plan)?;
            finished[index] = Some(files);
        }
        let Some(target) = finished[self.target].take() else {
            return Err("the target stage is not there".into());
        };
        plan.result = target.state(&mut plan);
        plan.image = target.image;
        plan.image.config.labels.extend(self.options.labels.clone());
        self.linter().finish()?;
        if let Some(platform) = &self.options.platform {
            let is = plan.image.platform();
            let same = (&platform.os, &platform.architecture) == (&is.os, &is.architecture);
            let is_exact = !same || !platform.variant.is_empty();
            let variant = if is_exact { platform.variant.clone() } else { is.variant };
            plan.image.set_platform(Platform { variant, ..platform.clone() });
        }
        plan.image.set_platform(plan.image.platform().normal());
        plan.proxies = proxies(self.options);
        plan.warnings = self.dockerfile.warnings();
        Ok(plan)
    }

    pub(crate) fn linter(&self) -> Linter<'a> {
        Linter::new(self.dockerfile.checks.clone(), &self.dockerfile.warnings)
    }

    /// What the images of this build are for.
    pub(crate) fn platform(&self) -> &Platform {
        self.options.platform.as_ref().unwrap_or(&self.options.build_platform)
    }

    /// The values of every `ARG` before the first `FROM`. `with_options` is false for a build
    /// without `--build-arg`.
    fn read_arguments(&self, with_options: bool) -> Result<Variables> {
        let room = &self.dockerfile.room;
        let mut arguments = self.arguments.clone();
        for instruction in &self.dockerfile.arguments {
            let Kind::Arg(declared) = &instruction.kind else { continue };
            for (name, value) in declared {
                let given = self.options.arguments.get(name).filter(|_| with_options);
                let value = match (room.value(given), value) {
                    (Some(given), _) => given,
                    (None, Some(value)) => {
                        let expanded = self.lexer.expand(value, &arguments);
                        expanded.map_err(|message| Error::at(message, instruction.lines))?.text
                    }
                    (None, None) => continue,
                };
                arguments.set(name, &value);
            }
        }
        room.check()?;
        Ok(arguments)
    }

    /// Warns about a base image that only has a name with `--build-arg`.
    fn check_defaults(&self) {
        let Ok(arguments) = self.read_arguments(false) else { return };
        for stage in &self.dockerfile.stages {
            let Ok(name) = self.lexer.expand(&stage.from.image, &arguments) else { return };
            if ImageName::parse(&name.text).is_err() {
                self.linter().at(stage.start.lines, &[]).warn(
                    lint::INVALID_DEFAULT_ARG_IN_FROM,
                    format!(
                        "Default value for ARG {} results in empty or invalid base image name",
                        stage.from.image
                    ),
                );
            }
        }
    }

    fn read_stage(&mut self, index: usize, stage: &instruction::Stage) -> Result<Stage> {
        let lines = stage.start.lines;
        let linter = self.linter().at(lines, &stage.start.comments);
        let from = &stage.from;
        let expand = |text: &str| {
            let expanded = self.lexer.expand(text, &self.arguments);
            let expanded = expanded.map_err(|message| Error::at(message, lines))?;
            self.check_from(&expanded, &linter);
            Ok::<_, Error>(expanded)
        };
        let image = expand(&from.image)?.text;
        if image.is_empty() {
            let message = format!("base name ({}) should not be blank", from.image);
            return Err(Error::at(message, lines));
        }
        let platform = match from.platform.as_str() {
            "" => None,
            text => {
                let expanded = expand(text)?;
                check_platform(text, &expanded, stage, &self.arguments, &linter);
                Some(self.read_platform(text, &expanded, lines)?)
            }
        };

        let earlier = &self.dockerfile.stages[..index];
        let is_known =
            |name: &str| earlier.iter().rposition(|stage| stage.from.name.as_deref() == Some(name));
        let named = from.name.as_ref().filter(|name| self.context(name).is_some());
        let base = match named {
            Some(name) => self.base(name, platform.as_ref(), lines)?,
            None => match is_known(&image) {
                Some(stage) => Base::Stage(stage),
                None => self.base(&image, platform.as_ref(), lines)?,
            },
        };
        self.dockerfile.room.check().map_err(|message| Error::at(message, lines))?;
        let is_image = matches!(base, Base::Image(_));
        let counts = |instruction: &&Instruction| {
            matches!(
                instruction.kind,
                Kind::Add(_) | Kind::Copy(_) | Kind::Run(_) | Kind::Workdir(_)
            )
        };
        let ignores_cache = match &self.options.no_cache {
            NoCache::Never => false,
            NoCache::Always => true,
            NoCache::Stages(names) => {
                names.iter().any(|name| Some(name.to_lowercase()) == from.name)
            }
        };
        Ok(Stage {
            name: from.name.clone().unwrap_or_else(|| format!("stage-{index}")),
            base,
            platform,
            lines,
            commands: Vec::new(),
            total: match named {
                Some(_) => 0,
                None => usize::from(is_image) + stage.instructions.iter().filter(counts).count(),
            },
            ignores_cache,
            is_replaced: named.is_some(),
            has_triggers: named.is_some(),
        })
    }

    /// What a name stands for that no stage has.
    fn base(&mut self, text: &str, platform: Option<&Platform>, lines: Lines) -> Result<Base> {
        let mut image = text.to_owned();
        match self.context(text) {
            Some(NamedContext::Files) => return Ok(Base::Files(short_name(text))),
            Some(NamedContext::Image(name)) => image = name.clone(),
            None if text == SCRATCH => return Ok(Base::Scratch),
            None => {}
        }
        let name = ImageName::parse(&image).map_err(|error| {
            let name = quote(&image);
            let error = error.strip_suffix(&format!(": {name}")).unwrap_or(&error);
            Error::at(format!("failed to parse stage name {name}: {error}"), lines)
        })?;
        let is_any = platform.is_none() && self.options.platform.is_none();
        let platform = platform.unwrap_or(self.platform()).clone();
        let image = BaseImage { text: image, name: name.or_latest(), platform, is_any, lines };
        let same = |known: &Resolved| {
            let is_same = known.image.is_any == is_any;
            is_same && (&known.image.name, &known.image.platform) == (&image.name, &image.platform)
        };
        let index = self.images.iter().position(same).unwrap_or(self.images.len());
        if index == self.images.len() {
            let title = image.name.to_string();
            self.images.push(Resolved { image, config: None, is_unknown: false, title });
        }
        Ok(Base::Image(index))
    }

    fn context(&self, name: &str) -> Option<&'a NamedContext> {
        let name = short_name(name);
        if ["scratch", "context"].contains(&name.to_lowercase().as_str()) {
            return None;
        }
        let contexts = &self.options.contexts;
        contexts.iter().find(|(known, _)| short_name(known) == name).map(|(_, context)| context)
    }

    /// A name that somebody has probably meant instead of a wrong one. Looking for it does not take
    /// room, but time for all names. So it counts as if it did, to have a limit.
    pub(crate) fn similar(&self, name: &str, known: &[&str]) -> Option<String> {
        let letters: usize = known.iter().map(|known| known.len()).sum();
        self.dockerfile.room.take(4 * letters).ok()?;
        suggest(name, known.iter().copied(), true)
    }

    /// Warns about variables in `FROM` that no `ARG` declares.
    fn check_from(&self, expanded: &Expanded, linter: &Linter<'_>) {
        if expanded.unset.is_empty() {
            return;
        }
        let declared = self.dockerfile.arguments.iter().flat_map(|instruction| {
            let arguments =
                if let Kind::Arg(arguments) = &instruction.kind { &arguments[..] } else { &[] };
            arguments.iter().map(|(name, _)| name.as_str())
        });
        let known: BTreeSet<&str> = self.arguments.names().chain(declared).collect();
        let names: Vec<&str> = known.iter().copied().collect();
        for name in expanded.unset.iter().filter(|name| !known.contains(name.as_str())) {
            if linter.is_full() {
                return;
            }
            let message = format!("FROM argument '{name}' is not declared");
            let suggestion = self.similar(name, &names);
            linter.warn(lint::UNDEFINED_ARG_IN_FROM, with_suggestion(message, suggestion));
        }
    }

    fn read_platform(&self, text: &str, expanded: &Expanded, lines: Lines) -> Result<Platform> {
        let error = |message: String| {
            let names: Vec<&str> = self.arguments.names().collect();
            let mut unset = expanded.unset.iter();
            let suggestion = unset.find_map(|name| self.similar(name, &names));
            Error::at(with_suggestion(message, suggestion), lines)
        };
        if expanded.text.is_empty() {
            return Err(error(format!("empty platform value from expression {text}")));
        }
        Platform::parse(&expanded.text, &self.options.build_platform)
            .map_err(|message| error(format!("failed to parse platform {text}: {message}")))
    }

    fn find(&self, name: &str) -> Option<usize> {
        let name = name.to_lowercase();
        self.dockerfile.stages.iter().rposition(|stage| stage.from.name.as_ref() == Some(&name))
    }

    fn find_target(&self) -> Result<usize> {
        let Some(target) = self.options.target.as_ref().filter(|target| !target.is_empty()) else {
            return Ok(self.stages.len() - 1);
        };
        self.find(target).ok_or_else(|| {
            let names = self.stages.iter().map(|stage| stage.name.as_str());
            let message = format!("target stage {} could not be found", quote(target));
            with_suggestion(message, suggest(target, names, true)).into()
        })
    }

    /// Finds out where the instructions of a stage get files from.
    fn plan(&mut self, instructions: Vec<Instruction>, is_trigger: bool) -> Result<Vec<Planned>> {
        let mut planned = Vec::new();
        for instruction in instructions {
            let lines = instruction.lines;
            let sources = match &instruction.kind {
                Kind::Copy(copy) => match &copy.from {
                    Some(from) => vec![Some(self.source(from, lines)?)],
                    None => Vec::new(),
                },
                Kind::Run(run) => {
                    let mut sources = Vec::new();
                    for mount in &run.mounts {
                        let from = mount::source(mount).map_err(|error| Error::at(error, lines))?;
                        sources.push(match from {
                            Some(name) if name != SCRATCH => Some(self.stage(&name, lines)?),
                            _ => None,
                        });
                    }
                    sources
                }
                _ => Vec::new(),
            };
            planned.push(Planned { instruction, sources, is_trigger });
        }
        Ok(planned)
    }

    /// The stage that `COPY --from` means.
    fn source(&mut self, from: &str, lines: Lines) -> Result<usize> {
        let expanded = self.lexer.expand(from, &Variables::default());
        let expanded = expanded.map_err(|message| Error::at(message, lines))?;
        if expanded.text != from {
            let message = "variable expansion is not supported for --from, define a new stage \
                           with FROM using ARG from global scope as a workaround";
            return Err(Error::at(message, lines));
        }
        match from.parse::<i64>() {
            Ok(index) => usize::try_from(index)
                .ok()
                .filter(|index| *index < self.dockerfile.stages.len())
                .ok_or_else(|| Error::at(format!("invalid stage index {index}"), lines)),
            Err(_) => self.stage(from, lines),
        }
    }

    /// A stage of the file, or a new one that is only an image.
    fn stage(&mut self, name: &str, lines: Lines) -> Result<usize> {
        if let Some(index) = self.find(name) {
            return Ok(index);
        }
        let base = self.base(name, None, lines)?;
        self.stages.push(Stage {
            name: String::new(),
            base,
            platform: None,
            lines,
            commands: Vec::new(),
            total: 0,
            ignores_cache: false,
            is_replaced: true,
            has_triggers: true,
        });
        Ok(self.stages.len() - 1)
    }

    /// The stages that another one needs directly, and the lines that say so.
    fn dependencies(&self, stage: usize) -> Vec<(usize, Lines)> {
        let stage = &self.stages[stage];
        let base = match stage.base {
            Base::Stage(index) => Some((index, stage.lines)),
            _ => None,
        };
        let sources = stage.commands.iter().flat_map(|command| {
            let lines = command.instruction.lines;
            command.sources.iter().flatten().map(move |source| (*source, lines))
        });
        base.into_iter().chain(sources).collect()
    }

    /// Everything that the target needs.
    fn needed(&self) -> BTreeSet<usize> {
        let mut needed = BTreeSet::new();
        let mut open = vec![self.target];
        while let Some(stage) = open.pop() {
            if needed.insert(stage) {
                open.extend(self.dependencies(stage).iter().map(|(index, _)| *index));
            }
        }
        needed
    }

    fn check_circles(&self) -> Result<()> {
        for start in 0..self.stages.len() {
            let mut seen = BTreeSet::new();
            let mut open = vec![start];
            while let Some(stage) = open.pop() {
                for (next, lines) in self.dependencies(stage) {
                    if next == start {
                        let name = &self.stages[start].name;
                        let message = format!("circular dependency detected on stage: {name}");
                        return Err(Error::at(message, lines));
                    }
                    if seen.insert(next) {
                        open.push(next);
                    }
                }
            }
        }
        Ok(())
    }

    /// Adds the instructions that base images and stages have left with `ONBUILD`. They can need
    /// more stages, which can have more of them.
    fn add_triggers(&mut self) -> Result<()> {
        loop {
            let is_open = |stage: &usize| {
                let stage = &self.stages[*stage];
                let is_there = match stage.base {
                    Base::Image(index) => self.images[index].config.is_some(),
                    _ => true,
                };
                !stage.has_triggers && is_there
            };
            let Some(index) = self.needed().into_iter().find(is_open) else { return Ok(()) };
            let texts: Vec<String> = match self.stages[index].base {
                Base::Image(image) => {
                    self.images[image].config.as_ref().map(|image| image.config.on_build.clone())
                }
                Base::Stage(base) => Some(
                    self.stages[base]
                        .commands
                        .iter()
                        .filter_map(|command| match &command.instruction.kind {
                            Kind::OnBuild(text) => Some(text.clone()),
                            _ => None,
                        })
                        .collect(),
                ),
                _ => None,
            }
            .unwrap_or_default();
            let lines = self.stages[index].lines;
            let mut triggers = Vec::new();
            for text in texts {
                let trigger = read_trigger(&text, lines, &self.dockerfile.room);
                triggers.push(trigger.map_err(|error| Error::at(error.message, lines))?);
            }
            let triggers = self.plan(triggers, true)?;
            let stage = &mut self.stages[index];
            stage.has_triggers = true;
            stage.total += triggers.len();
            stage.commands.splice(..0, triggers);
        }
    }
}

fn read_trigger(text: &str, lines: Lines, room: &Room) -> Result<Instruction> {
    // Every stage with this base gets them all.
    room.take(INSTRUCTION + text.len())?;
    let parsed = crate::parser::parse(text)?;
    let [statement] = &parsed.statements[..] else {
        return Err("onbuild trigger should be a single expression".into());
    };
    let mut statement = statement.clone();
    // The base image has no lines. What counts is who has asked for it.
    statement.lines = lines;
    instruction::read(&statement, room)
}

/// The arguments that nobody has to set.
fn always_there(dockerfile: &Dockerfile, options: &Options) -> Variables {
    let last = dockerfile.stages.last().and_then(|stage| stage.from.name.as_deref());
    let target = options.target.as_deref().filter(|target| !target.is_empty());
    let mut arguments = Variables::default();
    let ours = &options.build_platform;
    for (prefix, platform) in
        [("BUILD", ours), ("TARGET", options.platform.as_ref().unwrap_or(ours))]
    {
        for (name, value) in [
            ("PLATFORM", platform.to_string().as_str()),
            ("OS", &platform.os),
            ("OSVERSION", ""),
            ("ARCH", &platform.architecture),
            ("VARIANT", &platform.variant),
        ] {
            arguments.set(&format!("{prefix}{name}"), value);
        }
    }
    arguments.set("TARGETSTAGE", target.or(last).unwrap_or("default"));
    for (name, value) in &options.arguments {
        if arguments.get(name).is_some() {
            arguments.set(name, value);
        }
    }
    arguments
}

/// How a context and an image are compared: without `docker.io/library/` and `:latest`.
fn short_name(text: &str) -> String {
    let Ok(name) = ImageName::parse(text) else { return text.into() };
    let short = name.short();
    short.strip_suffix(":latest").map_or(short.clone(), Into::into)
}

/// Warnings about `--platform`.
fn check_platform(
    text: &str,
    expanded: &Expanded,
    stage: &instruction::Stage,
    arguments: &Variables,
    linter: &Linter<'_>,
) {
    let used: Vec<&str> = expanded.used.iter().map(String::as_str).collect();
    if used == ["TARGETPLATFORM"]
        && expanded.unset.is_empty()
        && arguments.get("TARGETPLATFORM") == Some(&expanded.text)
    {
        linter.warn(
            lint::REDUNDANT_TARGET_PLATFORM,
            format!(
                "Setting platform to predefined {text} in FROM is redundant as this is the \
                 default behavior"
            ),
        );
    }
    let Ok(platform) = Platform::parse(&expanded.text, &Platform::default()) else { return };
    let name = stage.from.name.as_deref().unwrap_or_default();
    let is_in_name = name.contains(&platform.os) || name.contains(&platform.architecture);
    if used.is_empty() && expanded.unset.is_empty() && !is_in_name {
        let message =
            format!("FROM --platform flag should not use constant value {}", quote(&expanded.text));
        linter.warn(lint::FROM_PLATFORM_FLAG_CONST_DISALLOWED, message);
    }
}

/// The proxies among the build arguments, as programs expect them: in both cases.
fn proxies(options: &Options) -> Vec<String> {
    let mut proxies = Vec::new();
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY"] {
        let given = options.arguments.iter().rfind(|(known, _)| known.eq_ignore_ascii_case(name));
        if let Some((_, value)) = given.filter(|(_, value)| !value.is_empty()) {
            proxies.push(format!("{name}={value}"));
            proxies.push(format!("{}={value}", name.to_lowercase()));
        }
    }
    proxies
}

impl Files {
    /// The files as something that steps can build on. Files from somebody else first have to be
    /// copied.
    pub(crate) fn state(&self, plan: &mut Plan) -> State {
        match &self.source {
            Source::State(state) => *state,
            source => stage::copy_everything(source.clone(), plan),
        }
    }
}
