//! What somebody wants to have built, and where it goes: the flags of `build`.

use super::context;
use crate::base64;
use crate::checks::csv;
use crate::cli::Cli;
use crate::engine::describe;
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::go::print::quote;
use crate::names::PRODUCT;
use crate::output::note;
use crate::proxies;
use crate::reference::Reference;
use std::collections::BTreeMap;
use std::env;
use std::fmt::Display;
use std::io::Read;
use std::path::Path;
use wci_api::build::{Build, Context};

/// The same as in BuildKit.
const LARGEST_SECRET: u64 = 500 * 1024;

/// What a message begins with if more is wrong than the command line.
pub const FAILED: &str = "failed to build: ";

fn failed(message: impl Display) -> Failure {
    Failure::new(format!("{FAILED}{message}"))
}

pub struct Order {
    /// For Cauldron's engine. Only the container with the files is missing.
    pub build: Build,
    /// The context as the user has written it.
    pub folder: String,
    /// The context, if it is an archive from the standard input.
    pub archive: Option<Vec<u8>>,
    pub outputs: Vec<Output>,
    /// Only the ID of the image is printed.
    pub is_quiet: bool,
    pub pushes: bool,
}

impl Order {
    /// Whether only the files of the image are wanted.
    pub fn has_files(&self) -> bool {
        self.outputs.iter().any(Output::is_files)
    }
}

/// Where the result goes, besides the images of the engine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Output {
    /// The files, into a folder.
    Folder(String),
    /// The files as an archive. `-` is the standard output.
    Archive(String),
    /// The image as an archive, for `load`.
    Image(String),
}

impl Output {
    fn is_files(&self) -> bool {
        !matches!(self, Output::Image(_))
    }
}

pub fn read(cli: &Cli, flags: &Flags) -> Result<Order> {
    let args = arguments(cli, flags.list("build-arg"))?;
    let labels = labels(flags.list("label"))?;
    let contexts = contexts(flags.list("build-context"))?;
    let secrets = secrets(flags.list("secret"))?;
    check(flags)?;
    if flags.on("no-cache") && flags.changed("no-cache-filter") {
        return Err(failed("--no-cache and --no-cache-filter cannot currently be used together"));
    }
    let mut tags = flags.list("tag").to_vec();
    let (outputs, pushes) = outputs(flags, &mut tags)?;
    let files = outputs.iter().any(Output::is_files);
    if files && flags.changed("iidfile") {
        return Err("local and tar exporters are incompatible with image ID file".into());
    }
    for tag in &tags {
        Reference::parse(tag).map_err(|problem| {
            // Docker's builder has its own words for this.
            let case = problem.ends_with("must be lowercase");
            let problem = if case { "repository name must be lowercase" } else { &problem };
            failed(format!("invalid tag {}: {problem}", quote(tag)))
        })?;
    }
    let hosts = flags.list("add-host");
    if let Some(host) = hosts.iter().find(|host| !host.contains([':', '='])) {
        return Err(failed(format!("invalid host {host}")));
    }
    let one = |name: &str| Some(flags.text(name).to_owned()).filter(|text| !text.is_empty());
    let mut order = Order {
        build: Build {
            contexts,
            target: one("target"),
            args,
            labels,
            tags: if files { Vec::new() } else { tags },
            platform: platform(flags.list("platform"))?,
            no_cache: flags.on("no-cache"),
            no_cache_filter: flags.list("no-cache-filter").to_vec(),
            pull: flags.on("pull"),
            secrets,
            extra_hosts: hosts.to_vec(),
            network: one("network").filter(|name| name != "default"),
            shm_size: Some(flags.int("shm-size") as u64).filter(|size| *size > 0),
            check: is_check(flags)?,
            ..Build::default()
        },
        folder: flags.args[0].clone(),
        archive: None,
        outputs,
        is_quiet: flags.on("quiet") || flags.text("progress") == "quiet",
        pushes,
    };
    files_of(&mut order, flags.text("file"))?;
    Ok(order)
}

/// Finds the context and the Dockerfile. The engine reads them, unless they come from the standard
/// input.
fn files_of(order: &mut Order, file: &str) -> Result {
    let context = &*order.folder;
    if context == "-" {
        if file == "-" {
            return Err(failed(
                "invalid argument: can't use stdin for both build context and dockerfile",
            ));
        }
        let data = input()?;
        if context::is_archive(&data) {
            order.build.dockerfile = Some(file.to_owned()).filter(|file| !file.is_empty());
            order.archive = Some(data);
        } else if file.is_empty() {
            order.build.dockerfile_inline = Some(text(data)?);
        } else {
            return Err(failed(
                "ambiguous Dockerfile source: both stdin and flag correspond to Dockerfiles",
            ));
        }
        return Ok(());
    }
    order.build.context = Some(Context { path: place(context)?, ..Context::default() });
    match file {
        "" => {}
        "-" => order.build.dockerfile_inline = Some(text(input()?)?),
        // It is not relative to the context.
        file => order.build.dockerfile = Some(absolute(file)?),
    }
    Ok(())
}

fn input() -> Result<Vec<u8>> {
    let mut data = Vec::new();
    std::io::stdin().read_to_end(&mut data)?;
    Ok(data)
}

fn text(data: Vec<u8>) -> Result<String> {
    String::from_utf8(data).map_err(|_| failed("the Dockerfile is not a text in UTF-8"))
}

/// A folder here, or an address, which the engine gets as it is.
fn place(context: &str) -> Result<String> {
    if is_remote(context) { Ok(context.into()) } else { absolute(context) }
}

pub fn is_remote(context: &str) -> bool {
    let starts = ["git@", "github.com/"];
    let is_address =
        context.contains("://") || starts.iter().any(|start| context.starts_with(start));
    is_address && !Path::new(context).exists()
}

fn absolute(path: &str) -> Result<String> {
    let path = std::path::absolute(path).map_err(|error| Failure::new(describe(&error)))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Refuses what Cauldron does not have, instead of ignoring it.
fn check(flags: &Flags) -> Result {
    let builder = flags.text("builder");
    if !matches!(builder, "" | "default") {
        return Err(format!("no builder {} found", quote(builder)).into());
    }
    for (name, reason) in [
        ("annotation", "its images have no manifest that could have annotations"),
        ("attest", "it makes no attestations"),
        ("cache-to", "its cache stays in the engine"),
        ("cgroup-parent", "it has no cgroups"),
        ("policy", "it has no policies"),
        ("ssh", "it cannot give a build any keys yet. Use --secret for a token"),
        ("ulimit", "a build has no limits of its own yet"),
    ] {
        if flags.changed(name) {
            return Err(failed(format!("{PRODUCT} has no --{name}: {reason}")));
        }
    }
    for name in ["provenance", "sbom"] {
        // Many scripts turn them off.
        if !matches!(flags.text(name), "" | "false" | "disabled=true") {
            return Err(failed(format!("{PRODUCT} has no --{name}: it makes no attestations")));
        }
    }
    // Docker says nothing about the others that it ignores, such as --memory.
    for (name, reason) in [
        ("isolation", "isolation flag is deprecated with BuildKit."),
        (
            "security-opt",
            "security-opt flag is deprecated. \"RUN --security=insecure\" should be used with BuildKit.",
        ),
        (
            "squash",
            "experimental flag squash is removed with BuildKit. You should squash inside build using a multi-stage Dockerfile for efficiency.",
        ),
    ] {
        if flags.changed(name) {
            note(format!("WARNING: {reason}"));
        }
    }
    Ok(())
}

fn is_check(flags: &Flags) -> Result<bool> {
    match flags.text("call") {
        _ if flags.on("check") => Ok(true),
        "" | "build" => Ok(false),
        "check" | "lint" => Ok(true),
        other => Err(failed(format!("{PRODUCT} has no --call={other}, only build and check"))),
    }
}

/// `NAME=VALUE`. Without a value, it is the one of the variable with this name, if there is one.
fn arguments(cli: &Cli, given: &[String]) -> Result<BTreeMap<String, String>> {
    let mut all = Vec::new();
    for argument in given {
        let (name, value) = pair(argument)?;
        let value = value.map(str::to_owned).or_else(|| env::var(name).ok());
        all.extend(value.map(|value| format!("{name}={value}")));
    }
    let all = proxies::environment(cli, all)?;
    Ok(all.iter().filter_map(|text| text.split_once('=')).map(owned).collect())
}

fn labels(given: &[String]) -> Result<BTreeMap<String, String>> {
    let read = |label: &String| {
        let (name, value) = pair(label)?;
        Ok(owned((name, value.unwrap_or_default())))
    };
    given.iter().map(read).collect()
}

fn pair(text: &str) -> Result<(&str, Option<&str>)> {
    let (name, value) = match text.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (text, None),
    };
    if name.is_empty() {
        return Err(format!("invalid key-value pair {}: empty key", quote(text)).into());
    }
    Ok((name, value))
}

fn owned((name, value): (&str, &str)) -> (String, String) {
    (name.into(), value.into())
}

fn platform(given: &[String]) -> Result<Option<String>> {
    let usual = env::var("DOCKER_DEFAULT_PLATFORM").into_iter().filter(|text| !text.is_empty());
    let given = if given.is_empty() { usual.collect() } else { given.to_vec() };
    match &given[..] {
        [] => Ok(None),
        [one] if one.split('/').count() > 3 => Err(failed(format!(
            "{}: cannot parse platform specifier: invalid argument",
            quote(one)
        ))),
        [one] if !one.contains(',') => Ok(Some(one.clone())),
        _ => Err(failed(format!("{PRODUCT} builds for one platform at a time"))),
    }
}

/// `--build-context NAME=PATH`, or `NAME=docker-image://NAME`.
fn contexts(given: &[String]) -> Result<BTreeMap<String, Context>> {
    let read = |text: &String| {
        let (name, value) = text.split_once('=').ok_or_else(|| {
            Failure::new(format!("invalid context value: {text}, expected key=value"))
        })?;
        Reference::parse(name)
            .map_err(|problem| Failure::new(format!("invalid context name {name}: {problem}")))?;
        let context = match value.strip_prefix("docker-image://") {
            Some(image) => Context { image: Some(image.into()), ..Context::default() },
            None if is_remote(value) || Path::new(value).exists() => {
                Context { path: place(value)?, ..Context::default() }
            }
            None => {
                return Err(failed(format!(
                    "failed to get build context {name}: stat {value}: no such file or directory"
                )));
            }
        };
        Ok((name.trim_end_matches(":latest").to_owned(), context))
    };
    given.iter().filter(|text| !text.is_empty()).map(read).collect()
}

/// `--secret id=NAME,src=FILE` or `--secret id=NAME,env=VARIABLE`
fn secrets(given: &[String]) -> Result<BTreeMap<String, String>> {
    let mut secrets = BTreeMap::new();
    for secret in given.iter().filter(|text| !text.is_empty()) {
        let (mut id, mut file, mut variable) = (String::new(), String::new(), String::new());
        let mut is_variable = false;
        for field in csv(secret)? {
            let (key, value) = field.split_once('=').ok_or_else(|| {
                Failure::new(format!("invalid field '{field}' must be a key=value pair"))
            })?;
            match (&*key.to_lowercase(), value) {
                ("type", "file" | "env") => is_variable = value == "env",
                ("type", _) => {
                    return Err(format!("unsupported secret type {}", quote(value)).into());
                }
                ("id", _) => id = value.into(),
                ("source" | "src", _) => file = value.into(),
                ("env", _) => variable = value.into(),
                (key, _) => return Err(format!("unexpected key '{key}' in '{field}'").into()),
            }
        }
        if id.is_empty() {
            return Err(failed("secret missing ID"));
        }
        if is_variable && variable.is_empty() {
            variable = std::mem::take(&mut file);
        }
        if file.is_empty() && variable.is_empty() {
            let place = if env::var_os(&id).is_some() { &mut variable } else { &mut file };
            place.clone_from(&id);
        }
        let data = if file.is_empty() {
            env::var(&variable).unwrap_or_default().into_bytes()
        } else {
            secret_file(&id, &file)?
        };
        secrets.insert(id, base64::encode(&data));
    }
    Ok(secrets)
}

fn secret_file(id: &str, file: &str) -> Result<Vec<u8>> {
    let unreadable = |what: &str, error: &std::io::Error| {
        failed(format!("failed to stat {file}: {what} {file}: {}", describe(error)))
    };
    let info = std::fs::metadata(file).map_err(|error| unreadable("stat", &error))?;
    if info.len() > LARGEST_SECRET {
        return Err(failed(format!("secret {id} too big. max size 500KB")));
    }
    std::fs::read(file).map_err(|error| unreadable("open", &error))
}

/// `--output`, `--load` and `--push`. Also returns whether the image goes to its registry.
fn outputs(flags: &Flags, tags: &mut Vec<String>) -> Result<(Vec<Output>, bool)> {
    let mut outputs = Vec::new();
    let mut pushes = flags.on("push");
    for text in flags.list("output") {
        let fields = csv(text)?;
        let (mut kind, mut target) = (String::new(), None);
        if let [one] = &fields[..]
            && !one.starts_with("type=")
        {
            kind = if one == "-" { "tar" } else { "local" }.into();
            target = Some(one.clone());
        } else {
            let mut unknown = None;
            let split = |field: &String| match field.split_once('=') {
                Some((key, value)) => Ok((key.trim().to_lowercase(), value.to_owned())),
                None => Err(Failure::new(format!("invalid value {field}"))),
            };
            for (key, value) in fields.iter().map(split).collect::<Result<Vec<_>>>()? {
                match &*key {
                    "type" => kind = value,
                    "dest" => target = Some(value),
                    "push" => pushes |= value == "true",
                    "name" => tags.extend(value.split(',').map(str::to_owned)),
                    _ => unknown = Some(key),
                }
            }
            if kind.is_empty() {
                return Err("type is required for output".into());
            }
            if let Some(key) = unknown {
                return Err(failed(format!("{PRODUCT} has no {key} for the output {kind}")));
            }
        }
        match (&*kind, target) {
            ("local", Some(folder)) => outputs.push(Output::Folder(folder)),
            ("tar", target) => outputs.push(Output::Archive(target.unwrap_or("-".into()))),
            ("docker", Some(file)) => outputs.push(Output::Image(file)),
            ("docker" | "image", None) => {}
            ("registry", None) => pushes = true,
            ("local", None) => return Err(failed("dest is required for local exporter")),
            (kind, _) => {
                return Err(failed(format!("{PRODUCT} has no output of the type {kind}")));
            }
        }
    }
    Ok((outputs, pushes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(list: &[&str]) -> Vec<String> {
        list.iter().map(|text| (*text).into()).collect()
    }

    #[test]
    fn reads_secrets() {
        // Cargo sets this one.
        let name = "CARGO_PKG_NAME";
        let read = |text: &str| secrets(&texts(&[text])).map_err(|failure| failure.message);
        let encoded = base64::encode(b"cauldron");
        for text in ["id=x,env=CARGO_PKG_NAME", "type=env,id=x,src=CARGO_PKG_NAME"] {
            assert_eq!(read(text).unwrap()["x"], encoded, "{text}");
        }
        assert_eq!(read(&format!("id={name}")).unwrap()[name], encoded);
        assert_eq!(read("src=x").unwrap_err(), "failed to build: secret missing ID");
        assert_eq!(
            read("id=nothing-here").unwrap_err(),
            "failed to build: failed to stat nothing-here: stat nothing-here: no such file or directory"
        );
        assert_eq!(read("id=x,type=vault").unwrap_err(), "unsupported secret type \"vault\"");
        assert_eq!(read("id").unwrap_err(), "invalid field 'id' must be a key=value pair");
    }

    #[test]
    fn finds_places() {
        let found = contexts(&texts(&["base:latest=docker-image://alpine:3", "src=/tmp"])).unwrap();
        assert_eq!(found["base"].image.as_deref(), Some("alpine:3"));
        assert_eq!(found["src"].path, "/tmp");
        assert_eq!(place("https://example.com/x.git").unwrap(), "https://example.com/x.git");
        assert!(place("some/folder").unwrap().ends_with("/some/folder"));
        assert!(place(".").unwrap().starts_with('/') && !place(".").unwrap().ends_with('.'));
    }
}
