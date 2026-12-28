//! Runs what has to happen once in a new container before somebody can work there, such as `npm ci`.

use crate::login;
use crate::needs::{Needs, Setup};
use crate::programs;
use crate::rows::{Rows, add_lines};
use crate::steps::Stage;
use crate::words;
use crate::work::Work;
use std::collections::VecDeque;
use std::time::Duration;
use wci_api::environments::{Problem, State, StepKind};
use wci_api::exec::ExecOptions;
use wci_api::projects::{Log, Stream, What};
use wci_compose::docker::cause;
use wci_compose::files::join;

/// How often to look whether other containers are ready.
const PAUSE: Duration = Duration::from_millis(100);

/// The exit code of a shell that does not know a program.
const NOT_FOUND: i64 = 127;

/// Runs the commands that have not succeeded yet in this container, one after the other. `root` is
/// the folder of the project. Returns whether all of them have worked.
pub async fn run(work: &Work, rows: &Rows, own: &str, root: &str, needs: &Needs) -> bool {
    let records = &work.known.records;
    let record = records.get(&work.name);
    let done = if record.container.as_deref() == Some(own) { record.done } else { Vec::new() };
    let key = |setup: &Setup| format!("{}: {}", setup.folder, setup.line);
    let open: Vec<&Setup> =
        needs.setup.iter().filter(|setup| !done.contains(&key(setup))).collect();
    let row = words::container(&work.name);
    if !(open.is_empty() && needs.run.is_empty())
        && let Err(other) = wait_for(work, rows, &needs.waits_for).await
    {
        let names: Vec<&str> = match &open[..] {
            [] => needs.run.iter().map(words::program).collect(),
            open => open.iter().map(|setup| &*setup.name).collect(),
        };
        let text = words::did_not_run(&names, &other);
        rows.add_problem(&row, Problem { text, ..Problem::default() });
        return false;
    }
    let mut has_worked = true;
    let probe_mode = needs.user_env_probe.as_deref().unwrap_or("loginInteractiveShell");
    let mut probe_ok = probe_mode != "none";
    let mut project_keys: Vec<String> = needs
        .dev
        .as_ref()
        .and_then(|dev| dev.project.services.get(&dev.service))
        .map(|service| {
            service
                .container
                .environment
                .0
                .iter()
                .filter_map(|(key, value)| value.as_ref().map(|_| key.clone()))
                .collect()
        })
        .unwrap_or_default();
    for entry in &needs.variables {
        if let Some((key, _)) = entry.split_once('=') {
            project_keys.push(key.into());
        }
    }
    for setup in open {
        let text = words::command(&setup.name, &setup.folder);
        let stage = Stage::begin(&work.context, StepKind::Commands, text.clone());
        // What is wrong with the image stays: it can be why this fails.
        rows.change(&row, |row| row.text = words::runs_command(&text));
        let folder = join(root, &setup.folder);
        let env = if probe_ok {
            match Box::pin(login::probe(
                &work.context.docker,
                own,
                &folder,
                probe_mode,
                &project_keys,
            ))
            .await
            {
                Ok(Some(env)) => env,
                Ok(None) => Vec::new(),
                Err(warning) => {
                    work.context.warn(warning);
                    probe_ok = false;
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        let result = one(work, rows, own, &folder, setup, env).await;
        // The problem stays, although the container runs.
        rows.change(&row, |row| row.text = words::RUNS.into());
        let left_out = match result {
            Ok(left_out) => left_out,
            Err(problem) => {
                has_worked = false;
                stage.failed(None, problem.text.clone());
                rows.add_problem(&row, after_image(work, rows, &row, *problem));
                if setup.program.is_none() {
                    // The project says in which order they come.
                    break;
                }
                continue;
            }
        };
        match left_out {
            Some(program) => stage.done(&words::left_out(&text, program)),
            None => stage.done(&text),
        }
        records.change(&work.name, |record| {
            if record.container.as_deref() != Some(own) {
                record.container = Some(own.into());
                record.done.clear();
            }
            record.done.push(key(setup));
        });
    }
    has_worked
}

/// If something is wrong with the image, that can be why this has failed.
fn after_image(work: &Work, rows: &Rows, row: &str, problem: Problem) -> Problem {
    let is_first = rows.list().iter().all(|it| it.name != row || it.problem.is_none());
    match work.known.records.get(&work.name).image_problem.filter(|_| is_first) {
        Some(first) => Problem { text: words::after_that(&first.text, &problem.text), ..problem },
        None => problem,
    }
}

/// Waits until these services are ready. If one of them does not run, this is its name.
async fn wait_for(work: &Work, rows: &Rows, services: &[String]) -> Result<(), String> {
    let row = words::container(&work.name);
    let is_ready = |name: &&String| match rows.state(name) {
        None | Some(State::Running | State::Done) => Ok(true),
        Some(State::Waiting | State::Working) => Ok(false),
        Some(State::Failed | State::Stopped) => Err(name.to_string()),
    };
    let mut waits = false;
    loop {
        let mut are_ready = true;
        for name in services {
            are_ready &= is_ready(&name)?;
        }
        if are_ready {
            if waits {
                rows.change(&row, |row| row.text = words::RUNS.into());
            }
            return Ok(());
        }
        if !waits {
            waits = true;
            rows.change(&row, |row| row.text = words::setup_waits_for(services));
        }
        work.context.docker.sleep(PAUSE).await;
    }
}

/// Runs one command. If the container does not have what it needs, this is the name of that.
async fn one(
    work: &Work,
    rows: &Rows,
    own: &str,
    folder: &str,
    setup: &Setup,
    env: Vec<String>,
) -> Result<Option<&'static str>, Box<Problem>> {
    let options = |line: &str| ExecOptions {
        cmd: Some(["sh", "-c", line].map(String::from).to_vec()),
        env: env.clone(),
        working_dir: folder.into(),
        ..ExecOptions::default()
    };
    let docker = &work.context.docker;
    let mut output = VecDeque::new();
    let row = words::container(&work.name);
    let result = programs::run(docker, own, options(&setup.line), |line| {
        let text = line.text.trim_end();
        if text.is_empty() {
            return;
        }
        rows.change(&row, |row| row.line = Some(text.into()));
        if line.is_temporary {
            return;
        }
        add_lines(&mut output, text);
        work.context.tell(What::Log(Log {
            container: own.into(),
            name: setup.name.clone(),
            service: String::new(),
            stream: if line.is_error { Stream::Stderr } else { Stream::Stdout },
            text: text.into(),
            timestamp: None,
        }));
    });
    let text = match result.await {
        Ok(0) => return Ok(None),
        Ok(code) => {
            if let Some(program) = setup.program.filter(|_| code == NOT_FOUND) {
                let look = options(&format!("command -v {program}"));
                if programs::run(docker, own, look, |_| {}).await.is_ok_and(|code| code != 0) {
                    return Ok(Some(program));
                }
            }
            words::command_failed(&setup.name, code)
        }
        Err(error) => words::command_not_started(&setup.name, cause(&error)),
    };
    Err(Box::new(Problem { text, output: output.into(), ..Problem::default() }))
}
