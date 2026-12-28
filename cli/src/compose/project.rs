//! Which project a command is about, and how to ask wci about it.

use super::Compose;
use super::containers;
use super::display::Display;
use super::operation::{self, Options, Outcome, Worker};
use crate::engine::{json, warnings};
use crate::failure::{Failure, Result};
use crate::http::{Query, Response};
use crate::json::{Get, Json};
use crate::mounts;
use crate::sys;
use serde::Serialize;
use std::collections::BTreeMap;
use std::env;
use std::io::Read;
use std::path::Path;
use wci_api::projects::{self, Level, Reference};

impl Compose {
    /// The project whose files are here, or where the flags say.
    pub fn project(&self) -> Result<Reference> {
        if let Some(project) = self.project.get() {
            return Ok(project.clone());
        }
        // The standard input can only be read once.
        let project = self.read_project()?;
        Ok(self.project.get_or_init(|| project).clone())
    }

    fn read_project(&self) -> Result<Reference> {
        let folder = current_folder()?;
        let text =
            |name: &str| Some(self.root.text(name).to_owned()).filter(|text| !text.is_empty());
        let mut contents = BTreeMap::new();
        if self.root.list("file").iter().any(|file| file == "-") {
            let mut text = String::new();
            std::io::stdin().read_to_string(&mut text)?;
            contents.insert("-".into(), text);
        }
        let env_files = match env::var("COMPOSE_ENV_FILES") {
            Ok(files) if !self.root.changed("env-file") => {
                files.split(',').filter(|file| !file.is_empty()).map(Into::into).collect()
            }
            _ => self.root.list("env-file").to_vec(),
        };
        Ok(Reference {
            // The files are there, and wci reads them itself.
            container: Some(mounts::own_container().unwrap_or_else(sys::host_name)),
            volume: None,
            files: self.root.list("file").to_vec(),
            directory: text("project-directory").or_else(|| text("workdir")),
            name: text("project-name"),
            profiles: self.root.list("profile").to_vec(),
            env_files: env_files.iter().map(|file| absolute(&folder, file)).collect(),
            environment: environment(&folder),
            all_resources: self.root.on("all-resources"),
            compatibility: self.root.on("compatibility"),
            contents,
            folder,
            // The engine says so if it runs the project itself.
            without: Vec::new(),
        })
    }

    /// Whether the user has said which file it is.
    fn has_file(&self) -> bool {
        self.root.changed("file") || env::var("COMPOSE_FILE").is_ok_and(|files| !files.is_empty())
    }

    /// Sends a request to the project's part of wci. For something that exists already, the files do
    /// not have to be there any more if the project has a name. wci finds that out.
    pub fn send(&self, path: &str, body: &impl Serialize) -> Result<Response> {
        self.send_with(path, body, &[])
    }

    fn send_with(
        &self,
        path: &str,
        body: &impl Serialize,
        headers: &[(String, String)],
    ) -> Result<Response> {
        let body = serde_json::to_string(body).map_err(|error| Failure::new(error.to_string()))?;
        let path = format!("projects/{path}");
        let answer = self.cli.engine()?.own("POST", &path, &Query::new(), headers, Some(&body));
        let warnings = match &answer {
            Ok(answer) => warnings(answer),
            Err(failure) => failure.warnings.clone(),
        };
        if !self.is_completing && !warnings.is_empty() {
            let mut display = Display::new(self.look, false);
            warnings.iter().for_each(|warning| display.message(Level::Warning, warning));
        }
        answer
    }

    /// Changes a project according to its files.
    pub fn change(
        &self,
        command: &str,
        body: &impl Serialize,
        options: Options,
    ) -> Result<Outcome> {
        // It can need images that only the user may see.
        let answer = self.send_with(command, body, &containers::accounts(self))?;
        self.follow(answer, options)
    }

    /// Changes what is there of a project.
    pub fn change_existing(
        &self,
        command: &str,
        body: &impl Serialize,
        options: Options,
    ) -> Result<Outcome> {
        self.follow(self.send(command, body)?, options)
    }

    fn follow(&self, answer: Response, options: Options) -> Result<Outcome> {
        let worker = Worker { engine: self.cli.engine()?, of: "projects" };
        let mut outcome = operation::follow(worker, self.look, answer, options)?;
        outcome.failure.take().map_or(Ok(outcome), Err)
    }

    /// Asks for something about a project that exists.
    pub fn ask(&self, path: &str, body: &impl Serialize) -> Result<Json> {
        json(self.send(path, body)?)
    }

    /// The name of the project, for requests of Docker's API.
    pub fn name(&self) -> Result<String> {
        let given = self.root.text("project-name");
        if !given.is_empty() && !self.has_file() {
            return Ok(given.into());
        }
        let checked = json(self.send("check", &projects::Check { project: self.project()? })?)?;
        let known = env::var("COMPOSE_PROJECT_NAME").unwrap_or_default();
        let names = [checked.text("name"), given, &known];
        if let Some(name) = names.into_iter().find(|name| !name.is_empty()) {
            return Ok(name.into());
        }
        let problems = checked.list("problems").iter().filter(|it| it.text("severity") == "error");
        let messages: Vec<&str> = problems.map(|problem| problem.text("message")).collect();
        Err(messages.join("\n").into())
    }
}

/// As the user sees it, with links. The shell knows this way, and the system does not.
fn current_folder() -> Result<String> {
    let real = env::current_dir()
        .map_err(|error| format!("getwd: {}", crate::engine::describe(&error)))?;
    let shown = env::var("PWD").unwrap_or_default();
    let is_same = Path::new(&shown).is_absolute()
        && std::fs::canonicalize(&shown).is_ok_and(|path| path == real);
    Ok(if is_same { shown } else { real.to_string_lossy().into_owned() })
}

fn environment(folder: &str) -> BTreeMap<String, String> {
    let text = |text: std::ffi::OsString| text.to_string_lossy().into_owned();
    let mut all: BTreeMap<String, String> =
        env::vars_os().map(|(name, value)| (text(name), text(value))).collect();
    all.entry("PWD".into()).or_insert_with(|| folder.into());
    all
}

fn absolute(folder: &str, file: &str) -> String {
    let home = env::var("HOME").unwrap_or_default();
    let file = match file.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
        _ => file.into(),
    };
    if file.starts_with('/') { file } else { format!("{folder}/{file}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_paths_absolute() {
        assert_eq!(absolute("/work", ".env"), "/work/.env");
        assert_eq!(absolute("/work", "/etc/env"), "/etc/env");
        assert!(!absolute("/work", "~/env").contains('~'));
        assert_eq!(absolute("/work", "~user/env"), "/work/~user/env");
    }
}
