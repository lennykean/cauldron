//! Commands that change a project: flags in, a request out, and then the progress.

use super::Compose;
use super::logs::Printer;
use super::operation::{self, Options};
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::go::print::quote;
use crate::go::units::parse_int;
use crate::json::{Get, Json};
use crate::names::PRODUCT;
use crate::output::{line, note};
use crate::style::{RED, Style};
use crate::sys::{ERRORS, INPUT, OUTPUT, Signals, is_terminal};
use std::collections::BTreeMap;
use wci_api::projects::{self, Level};

/// A flag that wci only gets if the user has set it.
pub fn text(flags: &Flags, name: &str) -> Option<String> {
    Some(flags.text(name).to_owned()).filter(|text| !text.is_empty())
}

fn timeout(flags: &Flags) -> Option<i64> {
    flags.changed("timeout").then(|| flags.int("timeout"))
}

/// `--pull` and others say `policy` in their help, which means: as the files say.
pub fn pull_policy(flags: &Flags) -> Result<Option<String>> {
    if !flags.changed("pull") {
        return Ok(None);
    }
    match flags.text("pull") {
        "if_not_present" => Ok(Some("missing".into())),
        policy @ ("always" | "never" | "build" | "missing") => Ok(Some(policy.into())),
        other => Err(format!("invalid --pull option {}", quote(other)).into()),
    }
}

/// `--scale web=3`
fn scale_flags(flags: &Flags) -> Result<BTreeMap<String, i64>> {
    let read = |text: &String| {
        let (name, count) = text.split_once('=').unwrap_or((text, ""));
        if name.is_empty() || count.is_empty() {
            let text = quote(text);
            return Err(Failure::new(format!(
                "invalid --scale option {text}. Should be SERVICE=NUM"
            )));
        }
        let count = parse_int(count, 10).map_err(|problem| {
            format!("strconv.Atoi: parsing {}: {}", quote(count), reason(&problem))
        })?;
        Ok((name.to_owned(), count))
    };
    flags.list("scale").iter().map(read).collect()
}

/// The end of a message: `invalid syntax`.
fn reason(problem: &str) -> &str {
    problem.rsplit(": ").next().unwrap_or(problem)
}

/// The variable counts if there is no flag.
pub fn remove_orphans(flags: &Flags) -> Result<bool> {
    let wanted = match flags.changed("remove-orphans") {
        true => flags.on("remove-orphans"),
        false => super::is_on("COMPOSE_REMOVE_ORPHANS"),
    };
    if wanted && super::is_on("COMPOSE_IGNORE_ORPHANS") {
        return Err("cannot combine COMPOSE_IGNORE_ORPHANS and --remove-orphans".into());
    }
    Ok(wanted)
}

/// Somebody has to be there for an answer.
pub fn can_ask(flags: &Flags) -> bool {
    !flags.on("yes")
}

fn warn(compose: &Compose, text: &str) {
    super::display::Display::new(compose.look, false).message(Level::Warning, text);
}

fn warn_about_yes(compose: &Compose, flags: &Flags) {
    if flags.changed("y") {
        warn(compose, "--y is deprecated, please use --yes instead");
    }
}

fn incompatible(flags: &Flags, a: &str, b: &str) -> Result {
    if flags.on(a) && flags.on(b) {
        return Err(format!("--{a} and --{b} are incompatible").into());
    }
    Ok(())
}

pub fn create(compose: &Compose, flags: &Flags) -> Result {
    warn_about_yes(compose, flags);
    incompatible(flags, "build", "no-build")?;
    incompatible(flags, "force-recreate", "no-recreate")?;
    let request = projects::Create {
        services: flags.args.clone(),
        build: flags.on("build"),
        no_build: flags.on("no-build"),
        pull: pull_policy(flags)?,
        quiet_pull: flags.on("quiet-pull"),
        force_recreate: flags.on("force-recreate"),
        no_recreate: flags.on("no-recreate"),
        remove_orphans: remove_orphans(flags)?,
        scale: scale_flags(flags)?,
        yes: flags.on("yes"),
        ask: can_ask(flags),
        project: compose.project()?,
    };
    compose.change("create", &request, Options::new("create")).map(|_| ())
}

fn check_up(flags: &Flags, stops_on_exit: bool) -> Result {
    if flags.int("wait-timeout") < 0 {
        return Err("--wait-timeout must be a non-negative integer".into());
    }
    let stops_on_failure = flags.on("abort-on-container-failure");
    if stops_on_exit && stops_on_failure {
        return Err(
            "--abort-on-container-failure cannot be combined with --abort-on-container-exit".into(),
        );
    }
    incompatible(flags, "build", "no-build")?;
    let needs_output = flags.on("attach-dependencies")
        || stops_on_exit
        || stops_on_failure
        || !flags.list("attach").is_empty()
        || flags.on("watch");
    for name in ["wait", "detach"] {
        if flags.on(name) && needs_output {
            return Err(format!("--{name} cannot be combined with --abort-on-container-exit, --abort-on-container-failure, --attach, --attach-dependencies or --watch").into());
        }
    }
    for (a, b) in [
        ("no-recreate", "renew-anon-volumes"),
        ("force-recreate", "no-recreate"),
        ("always-recreate-deps", "no-recreate"),
        ("no-build", "watch"),
    ] {
        incompatible(flags, a, b)?;
    }
    if !flags.list("attach").is_empty() && flags.on("attach-dependencies") {
        return Err("cannot combine --attach and --attach-dependencies".into());
    }
    Ok(())
}

pub fn up(compose: &Compose, flags: &Flags) -> Result {
    warn_about_yes(compose, flags);
    let exit_code_from = text(flags, "exit-code-from");
    let stops_on_exit = flags.on("abort-on-container-exit")
        || exit_code_from.is_some() && !flags.on("abort-on-container-failure");
    check_up(flags, stops_on_exit)?;
    let request = projects::Up {
        services: flags.args.clone(),
        build: flags.on("build"),
        no_build: flags.on("no-build"),
        pull: pull_policy(flags)?,
        quiet_pull: flags.on("quiet-pull"),
        force_recreate: flags.on("force-recreate"),
        no_recreate: flags.on("no-recreate"),
        remove_orphans: remove_orphans(flags)?,
        scale: scale_flags(flags)?,
        yes: flags.on("yes"),
        ask: can_ask(flags),
        detach: flags.on("detach"),
        no_start: flags.on("no-start"),
        no_deps: flags.on("no-deps"),
        always_recreate_deps: flags.on("always-recreate-deps"),
        renew_anon_volumes: flags.on("renew-anon-volumes"),
        timeout: timeout(flags),
        wait: flags.on("wait"),
        wait_timeout: wait_timeout(flags),
        attach: flags.list("attach").to_vec(),
        no_attach: flags.list("no-attach").to_vec(),
        attach_dependencies: flags.on("attach-dependencies"),
        abort_on_container_exit: stops_on_exit,
        abort_on_container_failure: flags.on("abort-on-container-failure"),
        exit_code_from,
        timestamps: flags.on("timestamps"),
        watch: flags.on("watch"),
        early: false,
        patience: None,
        project: compose.project()?,
    };
    let is_attached = !request.detach && !request.no_start;
    let has_colors = compose.look.has_colors && !flags.on("no-color");
    let printer = is_attached.then(|| Printer::new(has_colors, !flags.on("no-log-prefix")));
    let hides_steps = flags.on("quiet-build");
    let options = Options { printer, hides_steps, ..Options::new("up") };
    compose.change("up", &request, options).map(|_| ())
}

fn wait_timeout(flags: &Flags) -> Option<u64> {
    u64::try_from(flags.int("wait-timeout")).ok().filter(|seconds| *seconds > 0)
}

pub fn down(compose: &Compose, flags: &Flags) -> Result {
    if flags.changed("volume") {
        warn(compose, "--volume is deprecated, please use --volumes");
    }
    let rmi = flags.text("rmi");
    if !matches!(rmi, "" | "local" | "all") {
        let rmi = quote(rmi);
        return Err(format!(
            "invalid value for --rmi: {rmi} (legal values are \"local\", \"all\")"
        )
        .into());
    }
    let remove_orphans = remove_orphans(flags)?;
    let request = projects::Down {
        project: compose.project()?,
        services: flags.args.clone(),
        volumes: flags.on("volumes"),
        remove_orphans,
        rmi: text(flags, "rmi"),
        timeout: timeout(flags),
    };
    compose.change_existing("down", &request, Options::new("down")).map(|_| ())
}

pub fn start(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Start {
        project: compose.project()?,
        services: flags.args.clone(),
        wait: flags.on("wait"),
        wait_timeout: wait_timeout(flags),
    };
    compose.change_existing("start", &request, Options::new("start")).map(|_| ())
}

pub fn stop(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Stop {
        project: compose.project()?,
        services: flags.args.clone(),
        timeout: timeout(flags),
    };
    compose.change_existing("stop", &request, Options::new("stop")).map(|_| ())
}

pub fn restart(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Restart {
        project: compose.project()?,
        services: flags.args.clone(),
        timeout: timeout(flags),
        no_deps: flags.on("no-deps"),
    };
    compose.change_existing("restart", &request, Options::new("restart")).map(|_| ())
}

pub fn pause(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Pause { project: compose.project()?, services: flags.args.clone() };
    compose.change_existing("pause", &request, Options::new("pause")).map(|_| ())
}

pub fn unpause(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Unpause { project: compose.project()?, services: flags.args.clone() };
    compose.change_existing("unpause", &request, Options::new("unpause")).map(|_| ())
}

pub fn kill(compose: &Compose, flags: &Flags) -> Result {
    let remove_orphans = remove_orphans(flags)?;
    let request = projects::Kill {
        project: compose.project()?,
        services: flags.args.clone(),
        signal: flags.changed("signal").then(|| flags.text("signal").into()),
        remove_orphans,
    };
    let outcome = compose.change_existing("kill", &request, Options::new("kill"))?;
    if !outcome.has_changed {
        compose.info("No container to kill");
    }
    Ok(())
}

pub fn rm(compose: &Compose, flags: &Flags) -> Result {
    if flags.on("stop") {
        stop_all(compose, flags)?;
    }
    let request = projects::Ps {
        project: compose.project()?,
        services: flags.args.clone(),
        all: true,
        orphans: None,
    };
    let containers = compose.ask("ps", &request)?;
    let has_stopped = |container: &&Json| {
        // Those of `run` have no number, and `rm` leaves them alone.
        let is_running = matches!(container.text("state"), "running" | "paused" | "restarting");
        !is_running && container.get("number").is_some()
    };
    let containers = containers.as_array().into_iter().flatten().filter(has_stopped);
    let names: Vec<&str> = containers.map(|container| container.text("name")).collect();
    if names.is_empty() {
        compose.info("No stopped containers");
        return Ok(());
    }
    let question = format!("Going to remove {}", names.join(", "));
    if flags.on("force") {
        line(question);
    } else {
        let mut signals = Signals::catch(&["INT", "TERM"])?;
        if !operation::ask(&question, false, &mut signals)? {
            return Ok(());
        }
    }
    let request = projects::Rm {
        project: compose.project()?,
        services: flags.args.clone(),
        stop: false,
        volumes: flags.on("volumes"),
    };
    compose.change_existing("rm", &request, Options::new("remove")).map(|_| ())
}

fn stop_all(compose: &Compose, flags: &Flags) -> Result {
    let request =
        projects::Stop { project: compose.project()?, services: flags.args.clone(), timeout: None };
    compose.change_existing("stop", &request, Options::new("stop")).map(|_| ())
}

pub fn scale(compose: &Compose, flags: &Flags) -> Result {
    let read = |text: &String| {
        let Some((name, count)) = text.split_once('=') else {
            return Err(Failure::new(format!("invalid scale specifier: {text}")));
        };
        let count = parse_int(count, 10).map_err(|_| {
            format!("invalid scale specifier: can't parse replica value as int: {text}")
        })?;
        Ok((name.to_owned(), count))
    };
    let request = projects::Scale {
        scale: flags.args.iter().map(read).collect::<Result<_>>()?,
        no_deps: flags.on("no-deps"),
        project: compose.project()?,
    };
    compose.change("scale", &request, Options::new("scale")).map(|_| ())
}

pub fn pull(compose: &Compose, flags: &Flags) -> Result {
    let style = Style::of(ERRORS);
    for name in ["no-parallel", "parallel"] {
        if flags.changed(name) {
            let text = format!("option '--{name}' is DEPRECATED and will be ignored.");
            note(style.paint(&[RED], &text));
        }
    }
    let request = projects::Pull {
        services: flags.args.clone(),
        include_deps: flags.on("include-deps"),
        ignore_buildable: flags.on("ignore-buildable"),
        ignore_pull_failures: flags.on("ignore-pull-failures"),
        policy: text(flags, "policy"),
        quiet: flags.on("quiet"),
        project: compose.project()?,
    };
    let options = Options { quiet: flags.on("quiet"), ..Options::new("pull") };
    compose.change("pull", &request, options).map(|_| ())
}

pub fn build(compose: &Compose, flags: &Flags) -> Result {
    for name in ["print", "ssh"] {
        if flags.changed(name) {
            return Err(format!("{PRODUCT} has no --{name} for compose build").into());
        }
    }
    let request = projects::Build {
        services: flags.args.clone(),
        build_arg: flags.list("build-arg").to_vec(),
        no_cache: flags.on("no-cache"),
        pull: flags.on("pull"),
        with_dependencies: flags.on("with-dependencies"),
        check: flags.on("check"),
        project: compose.project()?,
    };
    let options = Options { hides_steps: flags.on("quiet"), ..Options::new("build") };
    compose.change("build", &request, options)?;
    if flags.on("push") {
        return super::containers::push_images(compose, flags, &flags.args);
    }
    Ok(())
}

/// The program's exit code becomes that of the command.
pub fn wait(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Wait {
        project: compose.project()?,
        services: flags.args.clone(),
        down_project: flags.on("down-project"),
    };
    let options = Options { prints: true, ..Options::new("down") };
    compose.change_existing("wait", &request, options).map(|_| ())
}

pub fn watch(compose: &Compose, flags: &Flags) -> Result {
    let request = projects::Watch {
        services: flags.args.clone(),
        no_up: flags.on("no-up"),
        prune: flags.on("prune"),
        project: compose.project()?,
        ..projects::Watch::default()
    };
    let printer = Some(Printer::new(false, false));
    compose.change("watch", &request, Options { printer, ..Options::new("up") }).map(|_| ())
}

/// Whether a program in a container gets a terminal, if the flags do not say it. Compose gives it
/// one whenever there is one here.
pub fn wants_terminal(flags: &Flags) -> Result<bool> {
    if flags.changed("tty") {
        if flags.changed("no-tty") {
            return Err("--tty and --no-tty can't be used together".into());
        }
        return Ok(flags.on("tty"));
    }
    if flags.changed("no-tty") {
        return Ok(!flags.on("no-tty"));
    }
    Ok(is_terminal(OUTPUT) && (flags.changed("interactive") || is_terminal(INPUT)))
}
