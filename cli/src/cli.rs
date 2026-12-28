//! What every command has at hand.

use crate::config::Config;
use crate::engine::Engine;
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::help;
use std::cell::OnceCell;

pub const DEFAULT_CONTEXT: &str = "default";

pub struct Cli {
    pub config: Config,
    /// From `--host`.
    host: String,
    /// From `--context`.
    context: String,
    tls: bool,
    pub debug: bool,
    engine: OnceCell<Engine>,
}

impl Cli {
    /// `flags` are those in front of the command.
    pub fn new(flags: &Flags) -> Result<Cli> {
        if flags.changed("host") && flags.changed("context") {
            return Err("conflicting options: cannot specify both --host and --context".into());
        }
        let level = flags.text("log-level");
        let levels = ["panic", "fatal", "error", "warn", "warning", "info", "debug", "trace"];
        if !levels.contains(&level.to_lowercase().as_str()) {
            return Err(Failure::new(format!("Unable to parse logging level: {level}")));
        }
        let folder = match flags.text("config") {
            "" => crate::config::default_folder(),
            folder => folder.into(),
        };
        let is_set = |name: &str| std::env::var(name).is_ok_and(|value| !value.is_empty());
        Ok(Cli {
            config: Config::load(&folder),
            host: flags.text("host").into(),
            context: flags.text("context").into(),
            tls: flags.on("tls") || flags.on("tlsverify") || is_set("DOCKER_TLS_VERIFY"),
            debug: flags.on("debug"),
            engine: OnceCell::new(),
        })
    }

    /// The connection is made when the first command needs it, so that `--help` works without.
    pub fn engine(&self) -> Result<&Engine> {
        if let Some(engine) = self.engine.get() {
            return Ok(engine);
        }
        let engine = self.connect().map_err(|failure| {
            failure.map_message(|message| format!("Failed to initialize: {message}"))
        })?;
        Ok(self.engine.get_or_init(|| engine))
    }

    fn connect(&self) -> Result<Engine> {
        let own = |name: &str| std::env::var(name).unwrap_or_default();
        let mut host = self.host.clone();
        let mut context = self.context.clone();
        if host.is_empty() && context.is_empty() {
            host = own("DOCKER_HOST");
        }
        if host.is_empty() && context.is_empty() {
            context = own("DOCKER_CONTEXT");
        }
        if host.is_empty() && context.is_empty() {
            context = self.config.text("currentContext").into();
        }
        let product = help::PRODUCT;
        if !context.is_empty() && context != DEFAULT_CONTEXT {
            return Err(Failure::new(format!(
                "unable to resolve docker endpoint: context \"{context}\": {product} has only the default context. Use --host or DOCKER_HOST for another engine"
            )));
        }
        if self.tls {
            return Err(Failure::new(format!(
                "unable to resolve docker endpoint: {product} connects without TLS. Use a Unix socket or tcp://"
            )));
        }
        if context == DEFAULT_CONTEXT {
            host = own("DOCKER_HOST");
        }
        let headers =
            self.config.content.get("HttpHeaders").and_then(|headers| headers.as_object());
        let headers = headers.into_iter().flatten();
        let headers =
            headers.filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())));
        // The program says itself who it is.
        let headers = headers.filter(|(name, _)| !name.eq_ignore_ascii_case("user-agent"));
        Engine::new(&host, headers.collect())
    }

    /// Refuses flags that this engine does not know, instead of losing them.
    pub fn check_support(&self, flags: &Flags) -> Result {
        let mut problems = Vec::new();
        for flag in flags.given() {
            let name = flag.name;
            let problem = match (flag.api, flag.only_with) {
                (Some(wanted), _) if !self.engine()?.has(wanted)? => {
                    let own = self.engine()?.version()?;
                    format!(
                        "\"--{name}\" requires API version {wanted}, but the Docker daemon API version is {own}"
                    )
                }
                (_, Some("windows")) => format!(
                    "\"--{name}\" is only supported on a Docker daemon running on windows, but the Docker daemon is running on linux"
                ),
                (_, Some("experimental")) => format!(
                    "\"--{name}\" is only supported on a Docker daemon with experimental features enabled"
                ),
                _ => continue,
            };
            problems.push(Failure::new(problem));
        }
        Failure::all(problems)
    }

    /// The filters from the command line, and those from the configuration that do not contradict.
    pub fn prune_filters(&self, given: &[String]) -> Filters {
        let mut filters = Filters::from(given);
        let own = self.config.content.get("pruneFilters").and_then(|filters| filters.as_array());
        for filter in own.into_iter().flatten().filter_map(|filter| filter.as_str()) {
            let Some((name, value)) = filter.split_once('=') else { continue };
            let opposite = match name {
                "label" => "label!",
                "label!" => "label",
                _ => "",
            };
            if !filters.has(opposite, value) {
                filters.add(name, value);
            }
        }
        filters
    }

    /// The keys to leave a session: from `--detach-keys`, if the command has that and it is not
    /// empty, or from the configuration.
    pub fn detach_keys(&self, given: &str) -> Result<String> {
        let keys = if given.is_empty() { self.config.text("detachKeys") } else { given };
        crate::stream::check_detach_keys(keys)?;
        Ok(keys.into())
    }
}
