//! Runs what a project wants to have done on the PC before it has containers: `initializeCommand` of
//! `devcontainer.json`. Mostly, that writes `.env` or makes folders. Nothing of it runs on the PC. It
//! gets a container of its own, which has the files of the project, and only its rights.

use crate::create::{Site, has_tools, mounts_of, top_of, with_tools};
use crate::helper::{self, LABEL, WAIT};
use crate::list::folder_of;
use crate::needs::{Setup, languages};
use crate::programs;
use crate::steps::{self, Stage};
use crate::words;
use crate::work::Work;
use serde_json::{Map, Value, json};
use wci_api::environments::StepKind;
use wci_api::exec::ExecOptions;
use wci_api::projects::{Log, Stream, What};
use wci_compose::docker::{Result, cause};

/// Runs the commands in their order. If one does not work, the project gets its container anyway: the
/// command was written for a PC, and can want what only that has. Returns those that did not work.
pub async fn run(work: &Work, site: &Site, commands: &[Setup]) -> Vec<String> {
    let Some(volume) = &site.volume else { return Vec::new() };
    let context = &work.context;
    let folder = site.folder.clone().unwrap_or_else(|| folder_of(&work.name, &site.source));
    let name = format!("cauldron-helper-{}", context.docker.random_id(4));
    let all = async {
        // One can be left of a page that was closed.
        helper::remove_readers(&context.docker, volume).await?;
        steps::image(context, languages::OTHER, "").await?;
        let has_tools = has_tools(context).await?;
        let path = if has_tools { vec![with_tools(None, &Map::new())] } else { Vec::new() };
        let settings = json!({
            "Image": languages::OTHER,
            "Entrypoint": WAIT,
            "Cmd": [],
            "User": "0:0",
            "WorkingDir": folder,
            "Env": path,
            // Without a name, because the files of the project are complete.
            "Labels": { LABEL: "" },
            "HostConfig": {
                "Init": true,
                "Mounts": mounts_of(volume, top_of(site, &folder), has_tools),
            },
        });
        run_in(work, &name, &settings, commands).await
    };
    let result = context.unless_interrupted(all).await.unwrap_or(Ok(Vec::new()));
    let cleared = helper::remove_readers(&context.docker, volume).await;
    result.and_then(|failed| cleared.map(|()| failed)).unwrap_or_else(|error| {
        let names: Vec<String> = commands.iter().map(|command| command.name.clone()).collect();
        context.warn(words::first_failed(&names.join(", "), cause(&error)));
        names
    })
}

async fn run_in(
    work: &Work,
    name: &str,
    settings: &Value,
    commands: &[Setup],
) -> Result<Vec<String>> {
    let docker = &work.context.docker;
    let id = docker.create_container(name, "", settings).await?.id;
    docker.start(&id).await?;
    let mut failed = Vec::new();
    for command in commands {
        if !one(work, &id, command).await {
            failed.push(command.name.clone());
        }
    }
    Ok(failed)
}

/// Whether it worked.
async fn one(work: &Work, container: &str, command: &Setup) -> bool {
    let context = &work.context;
    let stage = Stage::begin(context, StepKind::Commands, words::runs_first(&command.name));
    let options = ExecOptions {
        cmd: Some(["sh", "-c", &command.line].map(String::from).to_vec()),
        ..ExecOptions::default()
    };
    let mut last = String::new();
    let end = programs::run(&context.docker, container, options, |line| {
        let text = line.text.trim_end();
        if text.is_empty() || line.is_temporary {
            return;
        }
        last = text.into();
        context.tell(What::Log(Log {
            container: container.into(),
            name: command.name.clone(),
            service: String::new(),
            stream: if line.is_error { Stream::Stderr } else { Stream::Stdout },
            text: text.into(),
            timestamp: None,
        }));
    });
    let problem = match end.await {
        Ok(0) => None,
        Ok(code) if last.is_empty() => Some(words::ended(code, false)),
        Ok(_) => Some(last),
        Err(error) => Some(cause(&error).into()),
    };
    stage.done(&words::runs_first(&command.name));
    if let Some(problem) = &problem {
        context.warn(words::first_failed(&command.name, problem.trim_end_matches('.')));
    }
    problem.is_none()
}
