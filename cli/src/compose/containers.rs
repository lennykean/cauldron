//! Commands for single containers of a project. wci says which ones they are, and the rest goes
//! through Docker's API.

use super::Compose;
use super::changes::{remove_orphans, text, wants_terminal};
use super::display::{Display, Mode};
use super::lists::items;
use super::operation::Options;
use crate::commands::{containers, copy, images, run as docker};
use crate::credentials;
use crate::engine::json;
use crate::failure::{Failure, Result};
use crate::files::Target;
use crate::flags::Flags;
use crate::go::print::quote;
use crate::go::units::human_size;
use crate::http::Query;
use crate::json::{Get, Json, Stream, json};
use crate::output::line;
use crate::reference::Reference as Image;
use crate::sys::{OUTPUT, is_terminal};
use wci_api::projects::{self, Progress, Status};

/// The containers of a service, the first one first, and at the end those that `run` has made.
fn of_service<'a>(all: &'a Json, service: &str, index: i64) -> Vec<&'a Json> {
    let is_wanted = |container: &&Json| {
        container.text("service") == service && (index <= 0 || container.int("number") == index)
    };
    let mut containers: Vec<&Json> = items(all).iter().filter(is_wanted).collect();
    containers.sort_by_key(|it| (is_one_off(it), it.int("number")));
    containers
}

fn is_one_off(container: &Json) -> bool {
    !container.at("number").is_number()
}

fn all(compose: &Compose) -> Result<Json> {
    let request = projects::Ps { project: compose.project()?, all: true, ..Default::default() };
    compose.ask("ps", &request)
}

fn not_running(service: &str, index: i64) -> Failure {
    let number = if index > 0 { format!(" container #{index}") } else { String::new() };
    Failure::new(format!("service {} is not running{number}", quote(service)))
}

/// A container of this service that runs. Without an index, any will do.
pub fn find(compose: &Compose, service: &str, index: i64) -> Result<Json> {
    let all = all(compose)?;
    let is_running =
        |container: &&Json| matches!(container.text("state"), "running" | "paused" | "restarting");
    let found = of_service(&all, service, index).into_iter().find(is_running);
    found.cloned().ok_or_else(|| not_running(service, index))
}

/// News about something that this program does itself.
fn news(id: &str, status: Status, text: &str, details: &str) -> Progress {
    Progress {
        id: id.into(),
        status,
        text: text.into(),
        details: Some(details.to_owned()).filter(|details| !details.is_empty()),
        ..Progress::default()
    }
}

/// Shows that this program does something with a container.
fn show_work<T>(
    compose: &Compose,
    title: &str,
    work: impl FnOnce(&mut Display) -> Result<T>,
) -> Result<T> {
    let mut display = Display::new(compose.look, false);
    display.begin(title);
    let result = work(&mut display);
    display.end();
    result
}

pub fn attach(compose: &Compose, flags: &Flags) -> Result {
    let container = find(compose, &flags.args[0], flags.int("index"))?;
    docker::attach_container(&compose.cli, flags, container.text("id"))
}

pub fn commit(compose: &Compose, flags: &Flags) -> Result {
    show_work(compose, "commit", |display| {
        let container = find(compose, &flags.args[0], flags.int("index"))?;
        let name = container.text("name");
        display.show(&news(name, Status::Working, "Committing", ""));
        let id = container.text("id");
        let image = containers::commit_container(&compose.cli, flags, id, !flags.on("pause"))?;
        display.show(&news(name, Status::Done, &format!("Committed as {image}"), ""));
        Ok(())
    })
}

pub fn export(compose: &Compose, flags: &Flags) -> Result {
    show_work(compose, "export", |display| {
        let container = find(compose, &flags.args[0], flags.int("index"))?;
        let output = flags.text("output");
        if output.is_empty() && is_terminal(OUTPUT) {
            return Err("output option is required when exporting to terminal".into());
        }
        let mut target = Target::open(output, "failed to export container: ")?;
        let name = container.text("name");
        display.show(&news(name, Status::Working, "Exporting", ""));
        let path = format!("/containers/{}/export", container.text("id"));
        target.take(compose.cli.engine()?.get(&path, &Query::new())?)?;
        if !output.is_empty() {
            display.show(&news(name, Status::Done, "Exported", ""));
        }
        Ok(())
    })
}

/// Files come and go through this program, because it can also read them from its standard input.
pub fn cp(compose: &Compose, flags: &Flags) -> Result {
    let [source, target] = flags.args.as_slice() else { return Ok(()) };
    if source.is_empty() {
        return Err("source can not be empty".into());
    }
    if target.is_empty() {
        return Err("destination can not be empty".into());
    }
    show_work(compose, "copy", |display| {
        let ((from, source), (to, target)) = (copy::split(source), copy::split(target));
        let service = match (from, to) {
            (Some(_), Some(_)) => {
                return Err("copying between services is not supported".into());
            }
            (Some(service), None) | (None, Some(service)) => service,
            (None, None) => return Err("unknown copy direction".into()),
        };
        let index = flags.int("index");
        let all = all(compose)?;
        let mut containers = of_service(&all, service, index);
        containers.retain(|container| flags.on("all") || !is_one_off(container));
        if containers.is_empty() && index > 0 {
            return Err(not_running(service, index));
        }
        if containers.is_empty() {
            return Err(format!("no container found for service {}", quote(service)).into());
        }
        if from.is_some() {
            containers.truncate(1);
        }
        let mut problems = Vec::new();
        for container in containers {
            let (id, name) = (container.text("id"), container.text("name"));
            let details = match from {
                Some(_) => format!("{name}:{source} to {target}"),
                None => format!("{source} to {name}:{target}"),
            };
            display.show(&news(name, Status::Working, "Copying", &details));
            let copied = match from {
                Some(_) => copy::from_container(&compose.cli, flags, id, source, target, true),
                None => copy::to_container(&compose.cli, flags, source, id, target, true),
            };
            match copied {
                Ok(()) => display.show(&news(name, Status::Done, "Copied", &details)),
                Err(problem) => problems.push(problem),
            }
        }
        Failure::all(problems)
    })
}

/// `NAME` gets the value that it has here, as with `docker run`.
fn with_values(variables: &[String]) -> Vec<String> {
    let resolve = |variable: &String| match std::env::var(variable) {
        Ok(value) if !variable.contains('=') => format!("{variable}={value}"),
        _ => variable.clone(),
    };
    variables.iter().map(resolve).collect()
}

fn index(flags: &Flags) -> Option<u32> {
    u32::try_from(flags.int("index")).ok().filter(|index| *index > 0)
}

pub fn exec(compose: &Compose, flags: &Flags) -> Result {
    let detach = flags.on("detach");
    let tty = if flags.changed("no-tty") { !flags.on("no-tty") } else { is_terminal(OUTPUT) };
    let input = flags.on("interactive") && !detach;
    let detach_keys = compose.cli.detach_keys("")?;
    if !detach {
        docker::check_terminal(input, tty)?;
    }
    let request = projects::Exec {
        project: compose.project()?,
        service: flags.args[0].clone(),
        command: flags.args[1..].to_vec(),
        index: index(flags),
        detach,
        tty,
        env: with_values(flags.list("env")),
        user: text(flags, "user"),
        workdir: text(flags, "workdir"),
        privileged: flags.on("privileged"),
    };
    let ready = compose.ask("exec", &request)?;
    let path = format!("/exec/{}", ready.text("exec"));
    let mut request = json!({ "Detach": detach, "Tty": tty });
    let size = crate::create::console_size();
    if tty && size[0] != 0 {
        request["ConsoleSize"] = size;
    }
    if detach {
        let engine = compose.cli.engine()?;
        return engine.post(&format!("{path}/start"), &Query::new(), Some(&request)).map(|_| ());
    }
    docker::start_exec(&compose.cli, path, input, detach_keys, &request)
}

pub fn run(compose: &Compose, flags: &Flags) -> Result {
    if !flags.list("publish").is_empty() && flags.on("service-ports") {
        return Err("--service-ports and --publish are incompatible".into());
    }
    if flags.list("label").iter().any(|label| !label.contains('=')) {
        return Err("label must be set as KEY=VALUE".into());
    }
    let tty = wants_terminal(flags)?;
    let detach = flags.on("detach");
    let interactive = flags.on("interactive");
    let detach_keys = compose.cli.detach_keys("")?;
    docker::check_terminal(interactive, tty)?;
    let request = projects::Run {
        service: flags.args[0].clone(),
        command: flags.args[1..].to_vec(),
        detach,
        rm: flags.on("rm"),
        tty: Some(tty),
        interactive: Some(interactive),
        env: with_values(flags.list("env")),
        env_from_file: flags.list("env-from-file").to_vec(),
        // An empty one takes the image's away.
        entrypoint: flags.changed("entrypoint").then(|| flags.text("entrypoint").into()),
        user: text(flags, "user"),
        workdir: text(flags, "workdir"),
        name: text(flags, "name"),
        label: flags.list("label").to_vec(),
        publish: flags.list("publish").to_vec(),
        service_ports: flags.on("service-ports"),
        use_aliases: flags.on("use-aliases"),
        volume: flags.list("volume").to_vec(),
        cap_add: flags.list("cap-add").to_vec(),
        cap_drop: flags.list("cap-drop").to_vec(),
        build: flags.on("build"),
        pull: flags.changed("pull").then(|| flags.text("pull").into()),
        quiet_pull: flags.on("quiet-pull"),
        no_deps: flags.on("no-deps"),
        no_recreate: flags.on("no-recreate"),
        remove_orphans: remove_orphans(flags)?,
        yes: false,
        ask: true,
        project: compose.project()?,
    };
    let hides_steps = flags.on("quiet-build");
    let quiet = flags.on("quiet");
    let options = Options { quiet, detach, hides_steps, ..Options::new("run") };
    let outcome = compose.change("run", &request, options)?;
    match outcome.container {
        Some(id) if detach => line(id),
        Some(id) => docker::start_attached(&compose.cli, &id, interactive, detach_keys)?,
        None if detach => {}
        None => return Err("the engine has made no container".into()),
    }
    Ok(())
}

pub fn push(compose: &Compose, flags: &Flags) -> Result {
    if flags.changed("ignore-missing") && flags.changed("ignore-push-failures") {
        return Err("if any flags in the group [ignore-push-failures ignore-missing] are set none of the others can be; [ignore-missing ignore-push-failures] were all set".into());
    }
    push_images(compose, flags, &flags.args)
}

/// Pushes what the project builds. The images of others are not ours to push.
pub fn push_images(compose: &Compose, flags: &Flags, services: &[String]) -> Result {
    let request = projects::Config {
        services: services.to_vec(),
        format: Some("json".into()),
        project: compose.project()?,
        ..Default::default()
    };
    let config = json(compose.send("config", &request)?)?;
    let config: Json = serde_json::from_str(config.text("text")).unwrap_or_default();
    let mut look = compose.look;
    if flags.on("quiet") {
        look.mode = Mode::Quiet;
    }
    let mut display = Display::new(look, false);
    display.begin("push");
    let mut problems = Vec::new();
    for (name, service) in config.entries("services") {
        let is_dependency = !services.is_empty() && !services.iter().any(|it| it == name);
        if is_dependency && !flags.on("include-deps") {
            continue;
        }
        let build = service.at("build");
        let image = service.text("image");
        if build.is_null() || image.is_empty() {
            display.show(&news(name, Status::Done, "Skipped", ""));
            continue;
        }
        let tags = build.list("tags").iter().filter_map(Json::as_str);
        for tag in std::iter::once(image).chain(tags) {
            if flags.on("ignore-missing") && is_missing(compose, tag)? {
                display.show(&news(tag, Status::Done, "Skipped", "No local image"));
                continue;
            }
            display.show(&news(tag, Status::Working, "Pushing", ""));
            match push_image(compose, &mut display, tag) {
                Ok(()) => display.show(&news(tag, Status::Done, "Pushed", "")),
                Err(problem) if flags.on("ignore-push-failures") => {
                    display.show(&news(tag, Status::Warning, &problem.message, ""));
                }
                Err(problem) => {
                    display.show(&news(tag, Status::Error, &problem.message, ""));
                    problems.push(problem);
                }
            }
        }
    }
    display.end();
    problems.into_iter().next().map_or(Ok(()), Err)
}

fn is_missing(compose: &Compose, image: &str) -> Result<bool> {
    let path = format!("/images/{}/json", crate::engine::id("image", image)?);
    let found = compose.cli.engine()?.get(&path, &Query::new());
    Ok(found.is_err_and(|failure| failure.is_not_found()))
}

fn push_image(compose: &Compose, display: &mut Display, image: &str) -> Result {
    let name = Image::parse(image)?.or_latest();
    let mut answer = images::request_push(&compose.cli, &name, "")?;
    let mut messages = Stream::default();
    while let Some(data) = answer.read()? {
        for message in messages.add(&data)? {
            let error = message.at("errorDetail").text("message");
            if !error.is_empty() {
                return Err(error.into());
            }
            if !message.text("id").is_empty() {
                display.show(&layer(image, &message));
            }
        }
        display.step();
    }
    Ok(())
}

/// What Docker says about a layer that it pushes.
fn layer(image: &str, message: &Json) -> Progress {
    let is_done =
        matches!(message.text("status").to_lowercase().as_str(), "pushed" | "layer already exists");
    let detail = message.at("progressDetail");
    let (current, total) = (detail.int("current"), detail.int("total"));
    let size = |bytes: i64| human_size(bytes as f64);
    let text = match (current, total) {
        (..=0, ..=0) => String::new(),
        _ if total <= 0 || total > current => format!("{:>8}", size(current)),
        _ => format!("{:>8}/{}", size(current), size(total)),
    };
    let known = |count: i64| u64::try_from(count).ok().filter(|_| total != 0);
    Progress {
        id: message.text("id").into(),
        parent: Some(image.into()),
        status: if is_done { Status::Done } else { Status::Working },
        text,
        current: known(current),
        total: known(total),
        percent: match total {
            1.. => Some((current * 100 / total).clamp(0, 100) as u32),
            _ => is_done.then_some(100),
        },
        ..Progress::default()
    }
}

/// The user's accounts at registries, for requests after which wci pulls images.
pub fn accounts(compose: &Compose) -> Vec<(String, String)> {
    credentials::header_with_all(&compose.cli.config).into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_containers_of_a_service() {
        let all = json!([
            { "name": "demo-web-run-1", "service": "web" },
            { "name": "demo-web-2", "service": "web", "number": 2 },
            { "name": "demo-db-1", "service": "db", "number": 1 },
            { "name": "demo-web-1", "service": "web", "number": 1 },
        ]);
        let names = |index| {
            let found = of_service(&all, "web", index);
            found.iter().map(|container| container.text("name")).collect::<Vec<_>>().join(" ")
        };
        assert_eq!(names(0), "demo-web-1 demo-web-2 demo-web-run-1");
        assert_eq!(names(2), "demo-web-2");
        assert_eq!(names(3), "");
    }

    #[test]
    fn shows_layers_like_docker_compose() {
        let working = json!({ "status": "Pushing", "progressDetail": { "current": 512, "total": 2048 }, "id": "a" });
        let news = layer("app", &working);
        assert_eq!((news.text.as_str(), news.percent), ("    512B", Some(25)));
        let done = layer("app", &json!({ "status": "Layer already exists", "id": "a" }));
        assert_eq!((done.status, done.text.as_str()), (Status::Done, ""));
        assert_eq!(done.percent, Some(100));
    }
}
