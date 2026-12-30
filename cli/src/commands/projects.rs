//! Projects: a container to work in, a volume with the files, and the other containers that belong to
//! them. The engine calls them environments, and `docs/docker-api.md` describes the requests.

use super::containers::age;
use super::run;
use crate::cli::Cli;
use crate::compose::display::Look;
use crate::compose::logs::Printer;
use crate::compose::operation::{self, Options, Outcome, Worker};
use crate::engine::{Engine, json};
use crate::failure::{Failure, Result};
use crate::flags::{Flags, Stop};
use crate::format::{self, Titles};
use crate::go::time::{SECOND, Time};
use crate::go::value::Object;
use crate::http::Query;
use crate::json::{Get, Json};
use crate::names::program;
use crate::output::{line, note, show};
use crate::prompt;
use crate::reference::Reference;
use crate::spec;
use crate::sys::{INPUT, OUTPUT, is_terminal};
use serde::{Deserialize, Serialize};
use wci_api::containers::ContainerState;
use wci_api::environments::{
    self, Create, Environment, LABEL, Login, Open, Reason, Rebuild, Rm, Source,
};

const TITLES: Titles = &[
    ("Name", "NAME"),
    ("Status", "STATUS"),
    ("Branch", "BRANCH"),
    ("Image", "IMAGE"),
    ("Source", "FROM"),
    ("Folder", "FOLDER"),
    ("Container", "CONTAINER ID"),
    ("Volume", "VOLUME"),
    ("CreatedAt", "CREATED AT"),
    ("UsedSince", "USED"),
];

/// The best shell that there is. Our own `sh` is there in any case.
const SHELL: &str = "command -v bash > /dev/null && exec bash; exec sh";

fn all(engine: &Engine) -> Result<Vec<Environment>> {
    let answer = json(engine.own("GET", "environments", &Query::new(), &[], None)?)?;
    Vec::deserialize(answer).map_err(|error| Failure::new(error.to_string()))
}

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let all = all(cli.engine()?)?;
    let format = match flags.text("format") {
        _ if flags.on("quiet") => "{{.Name}}",
        "" | "table" => "table {{.Name}}\t{{.Status}}\t{{.Branch}}\t{{.Image}}\t{{.Source}}",
        own => own,
    };
    format::print(format, TITLES, all.iter().map(row).collect())
}

fn since(time: u64) -> String {
    format!("{} ago", age((time / 1000) as i64))
}

fn row(project: &Environment) -> Object {
    let created = Time::from_nanoseconds(project.created as i64 * (SECOND / 1000));
    let branch = project.git.as_ref().and_then(|git| git.branch.as_deref());
    Object::row(
        "*formatter.projectContext",
        vec![
            ("Name", project.name.as_str().into()),
            ("Status", status(project).into()),
            ("Branch", branch.unwrap_or_default().into()),
            ("Image", project.image.as_deref().unwrap_or_default().into()),
            ("Source", project.source.as_ref().map(origin).unwrap_or_default().into()),
            ("Folder", project.folder.as_str().into()),
            ("Container", project.container.as_deref().unwrap_or_default().into()),
            ("Volume", project.volume.as_deref().unwrap_or_default().into()),
            ("CreatedAt", created.local().display().into()),
            ("UsedSince", project.used.map(since).unwrap_or_default().into()),
        ],
    )
}

/// In the same words as the views of the editor.
fn status(project: &Environment) -> String {
    let newest = project.operation.as_ref();
    if let Some(operation) = newest.filter(|operation| operation.ended.is_none()) {
        return match operation.command.as_str() {
            "create" => "is made".into(),
            "open" => "starts".into(),
            "stop" => "stops".into(),
            "rebuild" => "is made again".into(),
            "rm" => "is removed".into(),
            command => format!("{command} runs"),
        };
    }
    if project.files_gone {
        return "its files are gone".into();
    }
    match project.state {
        Some(ContainerState::Running) => return "running".into(),
        Some(ContainerState::Paused) => return "paused".into(),
        Some(ContainerState::Restarting) => return "starts".into(),
        _ => {}
    }
    if let Some(error) = newest.and_then(|operation| operation.error.as_deref()) {
        return format!("failed: {}", error.lines().next().unwrap_or_default());
    }
    match (project.state, project.used) {
        // `open` makes a container for them.
        (None, _) => "only files".into(),
        (Some(_), Some(used)) => format!("stopped {}", since(used)),
        (Some(_), None) => "stopped".into(),
    }
}

/// `github.com/acme/shop`, or the name of an image or a volume.
fn origin(source: &Source) -> String {
    let Source { git, folder, template, image, volume, .. } = source;
    if let Some(address) = git {
        let address = address.split_once("://").map_or(address.as_str(), |(_, rest)| rest);
        return address.strip_suffix(".git").unwrap_or(address).into();
    }
    [folder, template, image, volume].into_iter().flatten().next().cloned().unwrap_or_default()
}

/// Opens what is there, and makes what is not.
///
/// The editor's first view has a field that does the same. The engine will decide for both of them:
/// `POST environments/open {"what": "acme/shop"}`.
pub fn open(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let (what, command) = (&flags.args[0], &flags.args[1..]);
    if is_path(what) {
        return Err(no_folder(what).into());
    }
    let wanted = source(what, flags.text("branch"));
    let outcome = match find(&all(engine)?, what, flags.text("name"), &wanted) {
        Some(project) => {
            check_known(project, flags, &wanted)?;
            operate(
                engine,
                "open",
                &Open { name: project.name.clone(), ..Open::default() },
                "open",
                true,
            )?
        }
        None => make(engine, flags, wanted)?,
    };
    match finish(outcome)?.environment {
        Some(project) => run::exec(cli, &shell(&project, command)?),
        None => Err(format!("the engine has not opened {what}").into()),
    }
}

/// `.`, `./api`, `/work` and `~/shop`. They are neither names nor addresses.
fn is_path(what: &str) -> bool {
    matches!(what, "." | ".." | "~")
        || ["./", "../", "/", "~/"].iter().any(|it| what.starts_with(it))
}

/// The editor of a desktop opens folders like this. Here, a project brings its folder along.
fn no_folder(what: &str) -> String {
    let program = program();
    format!(
        "{what} is a folder, and this opens an environment, a repository or an image.\n\
         For a new, empty environment: {program} open --name shop python+node\n\
         For what is there: {program} project-ls"
    )
}

/// `python+node`: an empty project with the tools of several languages. No image can have this name.
fn template(what: &str) -> Option<String> {
    let is_word = |word: &str| !word.is_empty() && word.bytes().all(|it| it.is_ascii_lowercase());
    (what.contains('+') && what.split('+').all(is_word)).then(|| what.replace('+', "-"))
}

/// `github.com/acme/shop` and `acme/shop` are repositories, `node:24` is an image. The engine finds
/// out where an address leads to.
fn source(what: &str, branch: &str) -> Source {
    if let Some(template) = template(what) {
        return Source { template: Some(template), ..Source::default() };
    }
    let what = Some(what.to_owned());
    if looks_like_image(what.as_deref().unwrap_or_default()) {
        return Source { image: what, ..Source::default() };
    }
    let branch = Some(branch.to_owned()).filter(|branch| !branch.is_empty());
    Source { git: what, branch, ..Source::default() }
}

/// True for `node`, `node:24`, `acme/app:1`, `ghcr.io/acme/app` and `localhost:5000/app`. `acme/shop`
/// is a repository on GitHub.
fn looks_like_image(text: &str) -> bool {
    const REGISTRIES: &[&str] = &["docker.io", "ghcr.io", "quay.io", "gcr.io", "mcr.microsoft.com"];
    if text.contains("@sha256:") {
        return true;
    }
    // `https://...` and `git@github.com:acme/shop`
    if text.contains("://") || text.contains('@') || text.ends_with(".git") {
        return false;
    }
    match text.split_once('/') {
        None => true,
        Some((server, _)) if REGISTRIES.contains(&server) => true,
        Some((server, _)) if server.starts_with("localhost") => true,
        Some((_, path)) => path.contains(':'),
    }
}

/// The project with this name, or else the one from the same place that was used last.
fn find<'a>(
    all: &'a [Environment],
    what: &str,
    name: &str,
    wanted: &Source,
) -> Option<&'a Environment> {
    let by_name = |name: &str| all.iter().find(|project| project.name == name);
    if !name.is_empty() {
        return by_name(name);
    }
    let same =
        |project: &&Environment| project.source.as_ref().is_some_and(|it| is_from(it, wanted));
    let newest = |project: &&Environment| project.used.unwrap_or(project.created);
    by_name(what).or_else(|| all.iter().filter(same).max_by_key(newest))
}

fn is_from(source: &Source, wanted: &Source) -> bool {
    let same_branch = wanted.branch.is_none() || wanted.branch == source.branch;
    if wanted.template.is_some() {
        return source.template == wanted.template;
    }
    match (&source.git, &wanted.git, &source.image, &wanted.image) {
        (Some(git), Some(other), ..) => same_branch && place(git) == place(other),
        (.., Some(image), Some(other)) => image_name(image) == image_name(other),
        _ => false,
    }
}

/// `https://github.com/acme/shop.git`, `git@github.com:acme/shop` and `acme/shop` are the same.
fn place(address: &str) -> String {
    let address = address.trim().trim_end_matches('/');
    let address = address.strip_suffix(".git").unwrap_or(address);
    if let Some((_, rest)) = address.split_once("://") {
        return without_user(rest).into();
    }
    if address.contains('@') {
        return without_user(address).replacen(':', "/", 1);
    }
    match address.split_once('/') {
        Some((owner, name)) if !owner.contains(['.', ':']) && !name.contains('/') => {
            format!("github.com/{address}")
        }
        _ => address.into(),
    }
}

fn without_user(address: &str) -> &str {
    address.split_once('@').map_or(address, |(_, rest)| rest)
}

fn image_name(image: &str) -> String {
    let reference = Reference::parse(image).map(Reference::or_latest);
    reference.map_or(image.into(), |reference| reference.familiar())
}

/// What only counts for new projects must not get lost in silence.
fn check_known(project: &Environment, flags: &Flags, wanted: &Source) -> Result {
    let name = &project.name;
    if !flags.text("name").is_empty()
        && !project.source.as_ref().is_some_and(|it| is_from(it, wanted))
    {
        let origin = project.source.as_ref().map(origin).unwrap_or_default();
        return Err(
            format!("There is already an environment {name}, and it comes from {origin}.").into()
        );
    }
    let kept = [
        ("branch", project.source.as_ref().and_then(|source| source.branch.as_ref())),
        ("configuration", project.configuration.as_ref()),
        ("service", project.service.as_ref()),
    ];
    for (flag, value) in kept {
        let given = flags.text(flag);
        if !given.is_empty() && value.map(String::as_str) != Some(given) {
            return Err(
                format!("{name} is there already, and --{flag} is for new environments.").into()
            );
        }
    }
    Ok(())
}

fn given(flags: &Flags, name: &str) -> Option<String> {
    Some(flags.text(name).to_owned()).filter(|text| !text.is_empty())
}

fn make(engine: &Engine, flags: &Flags, from: Source) -> Result<Outcome> {
    let what = &flags.args[0];
    if from.git.is_none() && !flags.text("branch").is_empty() {
        return Err(format!("--branch is for repositories, and {what} is none.").into());
    }
    let mut request = Create {
        name: given(flags, "name"),
        from,
        configuration: given(flags, "configuration"),
        service: given(flags, "service"),
        login: None,
        ..Create::default()
    };
    let mut outcome = operate(engine, "create", &request, "open", true)?;
    // Everybody can read the images whose names are only one word. So it is not there.
    if outcome.reason.is_some_and(|reason| reason != Reason::Network) && is_name(what) {
        let program = program();
        return Err(format!(
            "There is no environment {what}, and no image {what}.\n\
             For a new, empty environment: {program} open --name {what} python+node"
        )
        .into());
    }
    while outcome.reason == Some(Reason::Login) && request.from.git.is_some() && is_terminal(INPUT)
    {
        note(outcome.failure.take().unwrap_or_default());
        let Some(login) = ask_for_login() else { return Err(Failure::code(1)) };
        request.login = Some(login);
        outcome = operate(engine, "create", &request, "open", true)?;
    }
    Ok(outcome)
}

fn is_name(text: &str) -> bool {
    !text.contains(['/', ':', '@'])
}

/// Nothing if the user does not want to.
fn ask_for_login() -> Option<Login> {
    show("Username: ");
    let username = prompt::read_line()?.trim().to_owned();
    if username.is_empty() {
        return None;
    }
    let password = prompt::password("Password or token: ")?.trim().to_owned();
    Some(Login { username, password }).filter(|login| !login.password.is_empty())
}

/// The words of `docker exec` that lead into a project.
fn shell(project: &Environment, command: &[String]) -> Result<Flags> {
    let mut words = vec!["-i".to_owned(), "-w".into(), project.folder.clone()];
    if is_terminal(INPUT) && is_terminal(OUTPUT) {
        words.push("-t".into());
    }
    if let Some(user) = &project.user {
        words.extend(["-u".into(), user.clone()]);
    }
    for (name, value) in &project.variables {
        words.extend(["-e".into(), format!("{name}={value}")]);
    }
    words.push(project.container.clone().unwrap_or_else(|| project.name.clone()));
    match command {
        [] => words.extend(["sh", "-c", SHELL].map(Into::into)),
        command => words.extend_from_slice(command),
    }
    let name = "container exec";
    let command = spec::find(name).ok_or_else(|| Failure::new("nothing is behind exec"))?;
    let mut flags = Flags::new(command, name);
    match flags.read(&words) {
        Ok(()) => Ok(flags),
        Err(Stop::Problem(problem)) => Err(problem.into()),
        Err(Stop::Help) => Err(Failure::code(1)),
    }
}

/// Says how a project starts, if `docker exec` has failed because its container does not run.
pub fn with_advice(failure: Failure, container: &Json) -> Failure {
    let project = container["Config"]["Labels"].text(LABEL);
    if failure.status != 409 || project.is_empty() {
        return failure;
    }
    let program = program();
    failure.map_message(|message| {
        format!(
            "{message}\n{project} is stopped. To start it, run '{program} project-start {project}'"
        )
    })
}

pub fn start(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    each(&flags.args, |name| {
        operate(
            engine,
            "open",
            &Open { name: name.into(), ..Open::default() },
            "project-start",
            false,
        )
    })
}

pub fn stop(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    each(&flags.args, |name| {
        let request = environments::Stop { name: name.into() };
        operate(engine, "stop", &request, "project-stop", false)
    })
}

pub fn rebuild(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    each(&flags.args, |name| {
        let request = Rebuild {
            name: name.into(),
            configuration: given(flags, "configuration"),
            service: given(flags, "service"),
            no_cache: flags.on("no-cache"),
            ..Rebuild::default()
        };
        operate(engine, "rebuild", &request, "project-rebuild", false)
    })
}

pub fn rm(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let volumes = flags.on("volumes");
    let question = format!(
        "WARNING! This removes all files of {}, also what is not pushed, and the data of its containers.\nAre you sure you want to continue?",
        flags.args.join(", ")
    );
    if volumes && !flags.on("force") && !prompt::confirm(&question) {
        return Ok(());
    }
    each(&flags.args, |name| {
        operate(
            engine,
            "rm",
            &Rm { name: name.into(), volumes, ..Rm::default() },
            "project-rm",
            false,
        )
    })
}

/// Does the same with several projects, and prints the names of those where it has worked.
fn each(names: &[String], act: impl Fn(&str) -> Result<Outcome>) -> Result {
    let act = |name: &String| {
        finish(act(name)?)?;
        line(name);
        Ok(())
    };
    Failure::all(names.iter().map(act).filter_map(Result::err).collect())
}

/// Shows an operation. If `leaves`, it goes on without this program as soon as somebody can work.
fn operate(
    engine: &Engine,
    command: &str,
    request: &impl Serialize,
    title: &'static str,
    leaves: bool,
) -> Result<Outcome> {
    let look = Look::new("auto", "")?;
    let body = serde_json::to_string(request).map_err(|error| Failure::new(error.to_string()))?;
    let path = format!("environments/{command}");
    let answer = engine.own("POST", &path, &Query::new(), &[], Some(&body))?;
    let printer = Some(Printer::new(look.has_colors, true));
    let options = Options { printer, leaves, ..Options::new(title) };
    operation::follow(Worker { engine, of: "environments" }, look, answer, options)
}

fn finish(mut outcome: Outcome) -> Result<Outcome> {
    outcome.failure.take().map_or(Ok(outcome), Err)
}

/// What the shell can offer: names, and where the projects come from.
pub fn suggestions(engine: &Engine) -> Result<Vec<String>> {
    let with_origin = |project: Environment| {
        let origin = project.source.as_ref().map(origin).unwrap_or_default();
        format!("{}\t{origin}", project.name)
    };
    Ok(all(engine)?.into_iter().map(with_origin).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wci_api::projects::Operation;

    #[test]
    fn tells_repositories_from_images() {
        for image in [
            "node",
            "node:24",
            "acme/app:1",
            "acme/app@sha256:0123",
            "ghcr.io/acme/app",
            "docker.io/library/node",
            "localhost:5000/app",
            "registry.example.org/team/app:2",
        ] {
            assert!(looks_like_image(image), "{image}");
        }
        for repository in [
            "acme/shop",
            "github.com/acme/shop",
            "https://github.com/acme/shop",
            "git@github.com:acme/shop.git",
            "git@github.com:acme/shop",
            "ssh://git@example.org:22/shop",
            "git.example.org/team/app",
            "example.org:8443/team/app",
        ] {
            assert!(!looks_like_image(repository), "{repository}");
        }
    }

    #[test]
    fn knows_folders_and_languages() {
        for path in [".", "..", "./api", "../shop", "/work", "~", "~/shop"] {
            assert!(is_path(path), "{path}");
        }
        assert!(!is_path("shop") && !is_path(".env") && !is_path("acme/shop"));
        assert_eq!(template("python+node").as_deref(), Some("python-node"));
        for other in ["python", "python+", "c++", "a+b:1", "acme/a+b"] {
            assert_eq!(template(other), None, "{other}");
        }
    }

    #[test]
    fn says_where_projects_come_from() {
        let git = |address: &str| Source { git: Some(address.into()), ..Source::default() };
        assert_eq!(origin(&git("https://github.com/acme/shop.git")), "github.com/acme/shop");
        assert_eq!(origin(&git("git@github.com:acme/shop.git")), "git@github.com:acme/shop");
        assert_eq!(origin(&source("node:24", "")), "node:24");
    }

    #[test]
    fn finds_the_project_that_somebody_means() {
        let project = |name: &str, what: &str, branch: &str, used| Environment {
            name: name.into(),
            source: Some(source(what, branch)),
            used: Some(used),
            ..Environment::default()
        };
        let all = [
            project("shop", "https://github.com/acme/shop", "", 1),
            project("shop-2", "https://github.com/acme/shop.git", "dev", 2),
            project("api", "https://git.example.org:8443/acme/api", "", 3),
            project("node", "node:24", "", 4),
        ];
        let found = |what: &str, name: &str, branch: &str| {
            find(&all, what, name, &source(what, branch)).map(|project| project.name.as_str())
        };
        assert_eq!(found("shop", "", ""), Some("shop"));
        // Of several, the one that was used last.
        for what in [
            "acme/shop",
            "github.com/acme/shop/",
            "git@github.com:acme/shop.git",
            "ssh://git@github.com/acme/shop",
            "https://me@github.com/acme/shop.git",
        ] {
            assert_eq!(found(what, "", ""), Some("shop-2"), "{what}");
            assert_eq!(found(what, "", "dev"), Some("shop-2"), "{what}");
            assert_eq!(found(what, "", "main"), None, "{what}");
        }
        assert_eq!(found("git.example.org:8443/acme/api", "", ""), Some("api"));
        assert_eq!(found("docker.io/library/node:24", "", ""), Some("node"));
        assert_eq!(found("node:26", "", ""), None);
        assert_eq!(found("acme/shop", "third", ""), None);
        assert_eq!(found("acme/shop", "shop", ""), Some("shop"));
    }

    #[test]
    fn says_what_projects_do() {
        let project = |state, command: &str, ended, error: Option<&str>| Environment {
            state,
            operation: Some(Operation {
                command: command.into(),
                ended,
                error: error.map(Into::into),
                ..Operation::default()
            }),
            ..Environment::default()
        };
        let running = Some(ContainerState::Running);
        assert_eq!(status(&project(running, "open", Some(1), None)), "running");
        assert_eq!(status(&project(running, "rebuild", None, None)), "is made again");
        assert_eq!(status(&project(None, "create", None, None)), "is made");
        let error = Some("api ended with code 1\nand more");
        assert_eq!(
            status(&project(None, "create", Some(1), error)),
            "failed: api ended with code 1"
        );
        assert_eq!(status(&Environment::default()), "only files");
    }
}
