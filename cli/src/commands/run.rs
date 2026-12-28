//! Commands that start programs in containers and connect the user with them.

use super::containers::{inspect, own_name};
use super::images;
use super::projects;
use crate::cli::Cli;
use crate::engine::{Engine, Later, id, json, warnings};
use crate::failure::{Failure, Result};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::http::{Query, Response};
use crate::json::{Get, Json, json};
use crate::names::program;
use crate::output::{line, note};
use crate::reference::Reference;
use crate::stream::{self, End, Session};
use crate::sys::{self, INPUT, OUTPUT};
use crate::tar::with_file;
use crate::{create, mounts, proxies};
use std::fs::File;
use std::io::Write;

/// The label with the service that a container belongs to.
const SERVICE: &str = "com.docker.compose.service";

/// Exit codes that say that the program in the container was not even started.
const NOT_CREATED: i32 = 125;
const NOT_EXECUTABLE: i32 = 126;
const NOT_FOUND: i32 = 127;

/// A message with the hint that Docker gives after problems with `run`.
fn with_hint(failure: Failure, command: &str, code: i32) -> Failure {
    let program = program();
    let message = failure.message;
    Failure::with_code(
        format!("{program}: {message}\n\nRun '{program} {command} --help' for more information"),
        code,
    )
}

/// Scripts can tell from the exit code why the program did not start.
fn not_started(failure: Failure) -> Failure {
    let says = |texts: &[&str]| texts.iter().any(|text| failure.message.contains(text));
    let code = if says(&["executable file not found", "no such file or directory"]) {
        NOT_FOUND
    } else if says(&["permission denied", "is a directory"]) {
        NOT_EXECUTABLE
    } else {
        NOT_CREATED
    };
    with_hint(failure, "run", code)
}

/// A terminal in the container needs one outside, too, if the user wants to type something.
pub fn check_terminal(input: bool, tty: bool) -> Result {
    if input && tty && !sys::is_terminal(INPUT) {
        return Err(
            "cannot attach stdin to a TTY-enabled container because stdin is not a terminal".into(),
        );
    }
    Ok(())
}

/// The flags as a configuration. Problems have the exit code 125 in `create`, too.
fn configuration(cli: &Cli, flags: &Flags, command: &str) -> Result<Json> {
    let pull = flags.text("pull");
    if !matches!(pull, "always" | "missing" | "never" | "") {
        let problem = Failure::new(format!(
            "invalid pull option: '{pull}': must be one of \"always\", \"missing\" or \"never\""
        ));
        return Err(with_hint(problem, command, NOT_CREATED));
    }
    let mut request = create::request(flags)
        .map_err(|problem| with_hint(problem.into(), command, NOT_CREATED))?;
    let env = create::environment(flags).unwrap_or_default();
    request["Env"] = proxies::environment(cli, env)?.into();
    Ok(request)
}

pub fn run(cli: &Cli, flags: &Flags) -> Result {
    let mut request = configuration(cli, flags, "run")?;
    let detach = flags.on("detach");
    let tty = request.flag("Tty");
    if !detach {
        check_terminal(request.flag("AttachStdin"), tty)?;
    } else {
        if !flags.list("attach").is_empty() {
            return Err("conflicting options: cannot specify both --attach and --detach".into());
        }
        for field in ["AttachStdin", "AttachStdout", "AttachStderr", "StdinOnce"] {
            request[field] = false.into();
        }
    }
    let detach_keys = cli.detach_keys(flags.text("detach-keys"))?;
    let engine = cli.engine()?;
    let id = create_container(cli, flags, &mut request).map_err(not_started)?;
    let path = format!("/containers/{id}");
    let input = request.flag("AttachStdin");
    let output = request.flag("AttachStdout") || request.flag("AttachStderr");
    let remove = flags.on("rm");
    if !(input || output) {
        line(&id);
        return start(engine, &path).map_err(not_started);
    }
    let forward = flags.on("sig-proxy");
    let signals = stream::catch_signals(forward, tty)?;
    let query = Query::new()
        .set("stream", "1")
        .flag("stdin", input)
        .flag("stdout", request.flag("AttachStdout"))
        .flag("stderr", request.flag("AttachStderr"))
        .text("detachKeys", &detach_keys);
    let attached = engine.attach(&format!("{path}/attach"), &query, None)?;
    let end = wait_for_end(engine, &path, remove)?;
    if let Err(problem) = start(engine, &path) {
        drop(attached);
        if remove {
            let _ = engine.finish(end);
        }
        return Err(not_started(problem));
    }
    let resize = tty && sys::is_terminal(OUTPUT);
    let session = Session { engine, path, attached, tty, input, output, detach_keys, resize };
    match session.run(signals, forward, Some(end.file()))? {
        End::Detached => Ok(()),
        End::Closed => exit_status(engine, end),
    }
}

fn start(engine: &Engine, path: &str) -> Result {
    let answer = engine.post(&format!("{path}/start"), &Query::new(), None)?;
    show_warnings(&answer);
    Ok(())
}

/// What is wrong although the container runs, such as a port that another program on the PC has.
/// Docker's own engine does not start it then.
pub fn show_warnings(answer: &Response) {
    for warning in warnings(answer) {
        note(format!("WARNING: {warning}"));
    }
}

/// With `cauldron`, the name of a service is enough, as people know it from the files of a project.
/// Its container can be there without running from the beginning.
fn start_by_name(engine: &Engine, name: &str) -> Result {
    let missing =
        match id("container", name).and_then(|id| start(engine, &format!("/containers/{id}"))) {
            Err(failure) if failure.status == 404 && program() == "cauldron" => failure,
            result => return result,
        };
    let filters = Filters::from(&[format!("label={SERVICE}={name}")]);
    let query = Query::new().set("all", "1").text("filters", &filters.json());
    let found = engine.read("/containers/json", &query)?;
    match found.as_array().map_or(&[][..], Vec::as_slice) {
        [] => Err(missing),
        [container] => start(engine, &format!("/containers/{}", container.text("Id"))),
        several => {
            let names: Vec<&str> = several.iter().map(own_name).collect();
            Err(format!(
                "Several containers belong to {name}: {}. Name one of them.",
                names.join(", ")
            )
            .into())
        }
    }
}

/// Asks for the end of a container before it starts. Later it could be over already, and with
/// `--rm` nobody would know the container any more.
fn wait_for_end(engine: &Engine, path: &str, removed: bool) -> Result<Later> {
    let condition = if removed { "removed" } else { "next-exit" };
    engine.post_and_go_on(&format!("{path}/wait"), &Query::new().set("condition", condition))
}

/// The exit code of the container becomes that of the command.
fn exit_status(engine: &Engine, end: Later) -> Result {
    let result = engine.finish(end).and_then(json);
    let status = match &result {
        Ok(result) if !result.at("Error").is_null() => {
            let problem = result.at("Error").text("Message");
            note(format!("Error waiting for container: {problem}"));
            NOT_CREATED
        }
        Ok(result) => result.int("StatusCode") as i32,
        Err(problem) => {
            note(format!("error waiting for container: {problem}"));
            NOT_CREATED
        }
    };
    if status == 0 { Ok(()) } else { Err(Failure::code(status)) }
}

pub fn create(cli: &Cli, flags: &Flags) -> Result {
    let mut request = configuration(cli, flags, "create")?;
    let id = create_container(cli, flags, &mut request)?;
    line(id);
    Ok(())
}

/// Creates a container, and gets its image first if it is missing. Returns the ID.
fn create_container(cli: &Cli, flags: &Flags, request: &mut Json) -> Result<String> {
    let platform = images::check_platform(flags.text("platform"))?;
    let mut id_file = IdFile::new(flags.text("cidfile"))?;
    let image = flags.args[0].clone();
    let is_id = image.len() == 64 && image.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let name = if is_id { None } else { Some(Reference::parse(&image)?.or_latest()) };
    let quiet = flags.on("quiet");
    let pull = || images::pull_for_container(cli, &image, &platform, quiet);
    if flags.text("pull") == "always" {
        pull()?;
    }
    mounts::settle(cli.engine()?, request)?;
    request["HostConfig"]["ConsoleSize"] = create::console_size();
    let accounts = if flags.on("use-api-socket") { mount_socket(cli, request) } else { None };
    let query = Query::new().text("name", flags.text("name")).text("platform", &platform);
    let engine = cli.engine()?;
    let create = || json(engine.post("/containers/create", &query, Some(request))?);
    let created = match (create(), &name) {
        (Err(problem), Some(name)) if problem.is_not_found() && flags.text("pull") == "missing" => {
            if !quiet {
                note(format!("Unable to find image '{}' locally", name.familiar()));
            }
            pull()?;
            create()?
        }
        (result, _) => result?,
    };
    for warning in created.list("Warnings").iter().filter_map(Json::as_str) {
        note(format!("WARNING: {warning}"));
    }
    let id = created.text("Id");
    id_file.write(id)?;
    if let Some(accounts) = accounts {
        let data = with_file("/run/secrets/docker/config.json", 0o600, accounts.as_bytes());
        let query = Query::new().set("path", "/").set("noOverwriteDirNonDir", "true");
        let path = format!("/containers/{id}/archive");
        let source = Box::new(std::io::Cursor::new(data));
        engine.upload("PUT", &path, &query, &[], source, "application/x-tar").map_err(
            |problem| {
                problem.map_message(|text| {
                    format!("copying config.json into container failed: {text}")
                })
            },
        )?;
    }
    Ok(id.into())
}

/// Gives the container the engine's socket. Returns the user's accounts at registries for the
/// clients in the container, unless there are none or it has a configuration of its own.
fn mount_socket(cli: &Cli, request: &mut Json) -> Option<String> {
    const SOCKET: &str = "/var/run/docker.sock";
    let mount = json!({"Type": "bind", "Source": SOCKET, "Target": SOCKET, "BindOptions": {}});
    let mounts = &mut request["HostConfig"]["Mounts"];
    match mounts.as_array_mut() {
        Some(mounts) => mounts.push(mount),
        None => *mounts = json!([mount]),
    }
    let accounts = cli.config.content.get("auths")?.as_object().filter(|all| !all.is_empty())?;
    let variables = &mut request["Env"];
    let is_config =
        |text: &Json| text.as_str().is_some_and(|text| text.starts_with("DOCKER_CONFIG="));
    if variables.as_array().into_iter().flatten().any(is_config) {
        return None;
    }
    let folder = json!("DOCKER_CONFIG=/run/secrets/docker");
    match variables.as_array_mut() {
        Some(variables) => variables.push(folder),
        None => *variables = json!([folder]),
    }
    Some(json!({ "auths": accounts }).to_string())
}

/// The file from `--cidfile`. It must be new, and it goes away again if there is no container.
struct IdFile {
    file: Option<(File, String)>,
    written: bool,
}

impl IdFile {
    fn new(path: &str) -> Result<IdFile> {
        if path.is_empty() {
            return Ok(IdFile { file: None, written: true });
        }
        if std::path::Path::new(path).exists() {
            return Err(format!(
                "container ID file found, make sure the other container isn't running or delete {path}"
            )
            .into());
        }
        let file = File::create(path).map_err(|error| {
            let error = crate::engine::describe(&error);
            Failure::new(format!("failed to create the container ID file: open {path}: {error}"))
        })?;
        Ok(IdFile { file: Some((file, path.into())), written: false })
    }

    fn write(&mut self, id: &str) -> Result {
        if let Some((file, _)) = &mut self.file {
            file.write_all(id.as_bytes())?;
        }
        self.written = true;
        Ok(())
    }
}

impl Drop for IdFile {
    fn drop(&mut self) {
        if let Some((_, path)) = self.file.as_ref().filter(|_| !self.written) {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn start_containers(cli: &Cli, flags: &Flags) -> Result {
    let detach_keys = cli.detach_keys(flags.text("detach-keys"))?;
    let engine = cli.engine()?;
    if !(flags.on("attach") || flags.on("interactive")) {
        let mut failed = Vec::new();
        for name in &flags.args {
            match start_by_name(engine, name) {
                Ok(()) => line(name),
                Err(problem) => {
                    note(problem);
                    failed.push(name.as_str());
                }
            }
        }
        if failed.is_empty() {
            return Ok(());
        }
        return Err(format!("failed to start containers: {}", failed.join(", ")).into());
    }
    if flags.args.len() > 1 {
        return Err("you cannot start and attach multiple containers at once".into());
    }
    start_attached(cli, &flags.args[0], flags.on("interactive"), detach_keys)
}

/// Starts a container, and shows what it prints until it ends.
pub fn start_attached(cli: &Cli, name: &str, interactive: bool, detach_keys: String) -> Result {
    let engine = cli.engine()?;
    let container = inspect(cli, name)?;
    let path = format!("/containers/{}", container.text("Id"));
    let tty = container.at("Config").flag("Tty");
    let input = interactive && container.at("Config").flag("OpenStdin");
    let signals = stream::catch_signals(!tty, tty)?;
    let attached = attach_to(engine, &path, input, &detach_keys)?;
    let remove = container.at("HostConfig").flag("AutoRemove");
    let end = wait_for_end(engine, &path, remove)?;
    if let Err(problem) = start(engine, &path) {
        drop(attached);
        if remove {
            let _ = engine.finish(end);
        }
        return Err(problem);
    }
    let resize = tty && sys::is_terminal(OUTPUT);
    let session = Session { engine, path, attached, tty, input, output: true, detach_keys, resize };
    match session.run(signals, !tty, None)? {
        End::Detached => Ok(()),
        End::Closed => exit_status(engine, end),
    }
}

fn attach_to(
    engine: &Engine,
    path: &str,
    input: bool,
    detach_keys: &str,
) -> Result<crate::engine::Attached> {
    let query = Query::new()
        .set("stream", "1")
        .flag("stdin", input)
        .set("stdout", "1")
        .set("stderr", "1")
        .text("detachKeys", detach_keys);
    engine.attach(&format!("{path}/attach"), &query, None)
}

/// What Docker says when the user leaves a session and the program goes on.
fn left() -> Failure {
    Failure::new("read escape sequence")
}

pub fn attach(cli: &Cli, flags: &Flags) -> Result {
    attach_container(cli, flags, &flags.args[0])
}

pub fn attach_container(cli: &Cli, flags: &Flags, name: &str) -> Result {
    let detach_keys = cli.detach_keys(flags.text("detach-keys"))?;
    let engine = cli.engine()?;
    let path = format!("/containers/{}", id("container", name)?);
    let end = engine.post_and_go_on(&format!("{path}/wait"), &Query::new())?;
    let container = running(cli, name)?;
    let config = container.at("Config");
    let tty = config.flag("Tty");
    let wants_input = !flags.on("no-stdin");
    check_terminal(wants_input, tty)?;
    let input = wants_input && config.flag("OpenStdin");
    let forward = flags.on("sig-proxy") && !tty;
    let signals = stream::catch_signals(forward, tty)?;
    let attached = attach_to(engine, &path, input, &detach_keys)?;
    // It could have ended in the meantime, and then nothing would ever come.
    running(cli, name)?;
    let resize = tty && sys::is_terminal(OUTPUT);
    if let Some(size) = sys::window_size(OUTPUT).filter(|_| resize) {
        // Programs only draw their window again if the size changes.
        stream::set_size(engine, &path, size.rows + 1, size.columns + 1);
    }
    let session = Session { engine, path, attached, tty, input, output: true, detach_keys, resize };
    if session.run(signals, forward, None)? == End::Detached {
        return Err(left());
    }
    let result = json(engine.finish(end)?)?;
    match result.at("Error").text("Message") {
        "" => match result.int("StatusCode") {
            0 => Ok(()),
            status => Err(Failure::code(status as i32)),
        },
        problem => Err(problem.into()),
    }
}

fn running(cli: &Cli, name: &str) -> Result<Json> {
    let container = inspect(cli, name)?;
    let state = container.at("State");
    let problem = if !state.flag("Running") {
        "cannot attach to a stopped container, start it first"
    } else if state.flag("Paused") {
        "cannot attach to a paused container, unpause it first"
    } else if state.flag("Restarting") {
        "cannot attach to a restarting container, wait until it is running"
    } else {
        return Ok(container);
    };
    Err(problem.into())
}

pub fn exec(cli: &Cli, flags: &Flags) -> Result {
    let env = create::environment(flags)
        .map_err(|problem| problem.trim_start_matches("--env-file: ").to_owned())?;
    let detach_keys = cli.detach_keys(flags.text("detach-keys"))?;
    let detach = flags.on("detach");
    let tty = flags.on("tty");
    let input = flags.on("interactive") && !detach;
    let details = inspect(cli, &flags.args[0])?;
    if !detach {
        check_terminal(input, tty)?;
    }
    let size = Some(create::console_size()).filter(|size| tty && size[0] != 0);
    let mut request = json!({
        "User": flags.text("user"),
        "Privileged": flags.on("privileged"),
        "Tty": tty,
        "ConsoleSize": size,
        "AttachStdin": input,
        "AttachStderr": !detach,
        "AttachStdout": !detach,
        "DetachKeys": detach_keys,
        "Env": if env.is_empty() { Json::Null } else { env.into() },
        "WorkingDir": flags.text("workdir"),
        "Cmd": flags.args[1..],
    });
    if size.is_none()
        && let Some(request) = request.as_object_mut()
    {
        request.remove("ConsoleSize");
    }
    let engine = cli.engine()?;
    let container = id("container", &flags.args[0])?;
    let path = format!("/containers/{container}/exec");
    let created = engine
        .post(&path, &Query::new(), Some(&request))
        .map_err(|failure| projects::with_advice(failure, &details))?;
    let created = json(created)?;
    let path = format!("/exec/{}", created.text("Id"));
    if created.text("Id").is_empty() {
        return Err("exec ID empty".into());
    }
    let mut request = json!({ "Detach": detach, "Tty": tty });
    if let Some(size) = size {
        request["ConsoleSize"] = size;
    }
    if detach {
        engine.post(&format!("{path}/start"), &Query::new(), Some(&request))?;
        return Ok(());
    }
    start_exec(cli, path, input, detach_keys, &request)
}

/// Starts a program that is ready in a container, and connects the user with it.
pub fn start_exec(
    cli: &Cli,
    path: String,
    input: bool,
    detach_keys: String,
    request: &Json,
) -> Result {
    let engine = cli.engine()?;
    let tty = request.flag("Tty");
    let signals = stream::catch_signals(false, tty)?;
    let attached = engine.attach(&format!("{path}/start"), &Query::new(), Some(request))?;
    let resize = tty && sys::is_terminal(INPUT);
    let session = Session {
        engine,
        path: path.clone(),
        attached,
        tty,
        input,
        output: true,
        detach_keys,
        resize,
    };
    if session.run(signals, false, None)? == End::Detached {
        return Err(left());
    }
    match engine.read(&format!("{path}/json"), &Query::new())?.int("ExitCode") {
        0 => Ok(()),
        status => Err(Failure::code(status as i32)),
    }
}
