//! Finds the files of a project, its environment and its name.

use super::cauldron;
use super::model::{Loaded, Loader, Origin, Scope};
use crate::env_file::{self, Variables};
use crate::files::{Files, Kind, folder_of, join, name_of};
use crate::problem::{Problem, Result};
use crate::room::Deadline;
use crate::value::Value;
use crate::yaml;
use std::collections::BTreeMap;

const PROJECT_NAME: &str = "COMPOSE_PROJECT_NAME";

pub const NAMES: [&str; 4] =
    ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
pub const OVERRIDES: [&str; 4] = [
    "compose.override.yml",
    "compose.override.yaml",
    "docker-compose.override.yml",
    "docker-compose.override.yaml",
];

/// Which project somebody means, and how to read it.
#[derive(Clone, Debug)]
pub struct Request {
    /// The folder where they are. Relative paths of the request start here.
    pub folder: String,
    /// The Compose files. Without any, it looks for them in the folder and above it.
    pub files: Vec<String>,
    /// Where the relative paths in the files start, if that is not the folder of the first file.
    pub directory: Option<String>,
    pub name: Option<String>,
    pub profiles: Vec<String>,
    pub env_files: Vec<String>,
    pub environment: Variables,
    /// What to use instead of a file, by its path. `-` is the standard input.
    pub contents: BTreeMap<String, String>,
    /// Which services this is about, with what they depend on. All of them without names.
    pub services: Vec<String>,
    /// Whether they can be jobs, too. Those become services.
    pub with_jobs: bool,
    /// Keeps the networks, volumes and so on that no service uses.
    pub all_resources: bool,
    /// Names with `_` in between, as they were before Docker Compose 2.
    pub compatible: bool,
    /// Compares the files with the schema. Only the list of variables does without.
    pub validate: bool,
    /// Says which settings only mean something to Docker Swarm.
    pub warns_about_swarm: bool,
    pub interpolate: bool,
    pub normalize: bool,
    pub resolve_paths: bool,
    pub resolve_environment: bool,
    pub check_consistency: bool,
    /// Stops reading if the clock reaches this limit. Nothing means no time limit.
    pub deadline: Option<Deadline>,
}

impl Request {
    pub fn new(folder: &str) -> Request {
        Request {
            folder: folder.into(),
            files: Vec::new(),
            directory: None,
            name: None,
            profiles: Vec::new(),
            env_files: Vec::new(),
            environment: Variables::new(),
            contents: BTreeMap::new(),
            services: Vec::new(),
            with_jobs: false,
            all_resources: false,
            compatible: false,
            validate: true,
            warns_about_swarm: true,
            interpolate: true,
            normalize: true,
            resolve_paths: true,
            resolve_environment: true,
            check_consistency: true,
            deadline: None,
        }
    }
}

/// Reads a project. What it returns has the warnings and the files even if something is wrong.
pub async fn load(request: &Request, files: &dyn Files) -> Loaded {
    let loader = Loader::new(request, files);
    let result = find_and_load(&loader).await;
    loader.finish(result)
}

async fn find_and_load(loader: &Loader<'_>) -> Result<()> {
    let request = loader.request;
    let here = |path: &str| join(&request.folder, path);
    let directory = request.directory.as_deref().map(here);
    let mut environment = request.environment.clone();
    // The containers of older environments have this variable, and then every folder would be the
    // same project.
    if environment.get(PROJECT_NAME).cloned() == loader.files().environment() {
        environment.remove(PROJECT_NAME);
    }
    let chosen = environment.get(PROJECT_NAME).filter(|name| !name.is_empty()).cloned();
    environment.entry("PWD".into()).or_insert_with(|| request.folder.clone());

    let mut files: Vec<String> = request
        .files
        .iter()
        .map(|file| if file == "-" { file.clone() } else { here(file) })
        .collect();
    let folder = |files: &[String]| {
        let first = files.iter().find(|file| *file != "-");
        directory.clone().or_else(|| first.map(|file| folder_of(file)))
    };
    let current = folder(&files).unwrap_or_else(|| request.folder.clone());
    add_env_files(loader, &mut environment, &current).await?;
    let is_set = |name: &str| environment.get(name).filter(|value| !value.is_empty());
    let asked = request.name.clone().filter(|name| !name.is_empty()).or(chosen);
    let mut known = asked.clone();
    if known.is_none() {
        known = loader.files().own_project(&current).await;
    }
    *loader.origin.borrow_mut() = Origin {
        name: known.or_else(|| is_set(PROJECT_NAME).cloned()),
        names_files: !files.is_empty() || is_set("COMPOSE_FILE").is_some(),
        has_files: true,
    };
    let mut origin = "";
    if files.is_empty() {
        files = from_variable(loader, &environment).await?;
        origin = " set by COMPOSE_FILE environment variable";
    }
    if files.is_empty() {
        files = by_name(loader, &current).await?;
    }
    if files.is_empty() {
        loader.origin.borrow_mut().has_files = false;
        return Err("no configuration file provided: not found".into());
    }
    let folder = folder(&files).unwrap_or_else(|| request.folder.clone());
    add_env_files(loader, &mut environment, &folder).await?;

    let mut profiles = request.profiles.clone();
    if profiles.is_empty() {
        let names = environment.get("COMPOSE_PROFILES").map_or("", String::as_str);
        profiles = names.split(',').map(|name| name.trim().into()).collect();
    }
    for file in &files {
        loader.open(file, None).await.map_err(|problems| {
            problems.in_full(|text| format!("compose file {file:?}{origin} is invalid: {text}"))
        })?;
    }
    loader.read_cauldron(&files)?;
    add_missing(&mut environment, loader.needed_variables());
    let name = name(loader, asked, &files, &environment, &folder).await?;
    if let Some(reason) = loader.files().refuses(&name, &folder).await {
        return Err(reason.into());
    }
    environment.insert(PROJECT_NAME.into(), name.clone());

    let scope = Scope::of_project(&folder, files, environment);
    loader.load_project(scope, name, profiles).await
}

/// Adds the variables of `--env-file`, or of the file `.env` in the folder.
async fn add_env_files(
    loader: &Loader<'_>,
    environment: &mut Variables,
    folder: &str,
) -> Result<()> {
    let request = loader.request;
    let mut files: Vec<String> =
        request.env_files.iter().map(|file| join(&request.folder, file)).collect();
    if files.is_empty() {
        if is_on(&request.environment, "COMPOSE_DISABLE_ENV_FILE") {
            return Ok(());
        }
        let file = join(folder, ".env");
        if !matches!(loader.kind(&file).await, Some(Kind::File | Kind::Other)) {
            return Ok(());
        }
        files.push(file);
    }
    let found = loader.read_env_files(&files, environment).await?;
    add_missing(environment, found);
    Ok(())
}

/// Whether a variable switches something on.
pub fn is_on(environment: &Variables, name: &str) -> bool {
    let value = environment.get(name).map_or("", String::as_str);
    matches!(value.trim().to_lowercase().as_str(), "1" | "t" | "true" | "y")
}

/// Adds the variables that are not there yet.
pub fn add_missing(environment: &mut Variables, more: Variables) {
    for (name, value) in more {
        environment.entry(name).or_insert(value);
    }
}

/// The files that the variable `COMPOSE_FILE` names.
async fn from_variable(loader: &Loader<'_>, environment: &Variables) -> Result<Vec<String>> {
    let Some(names) = environment.get("COMPOSE_FILE") else { return Ok(Vec::new()) };
    let separator = environment.get("COMPOSE_PATH_SEPARATOR").filter(|text| !text.is_empty());
    let mut files = Vec::new();
    for name in names.split(separator.map_or(":", String::as_str)) {
        if name == "-" {
            files.push(name.into());
            continue;
        }
        let file = join(&loader.request.folder, name);
        let reason = match loader.kind(&file).await {
            Some(Kind::File) => {
                files.push(file);
                continue;
            }
            Some(Kind::Folder) => format!("{file} is a directory"),
            Some(Kind::Other) => format!("{file} is not a regular file"),
            None => format!("stat {file}: no such file or directory"),
        };
        return Err(format!(
            "compose file {name:?} set by COMPOSE_FILE environment variable is invalid: {reason}"
        )
        .into());
    }
    Ok(files)
}

/// Looks for files with the usual names, in the folder and above it. A `.cauldron` file is the last
/// one, because it lies on top of the others.
async fn by_name(loader: &Loader<'_>, folder: &str) -> Result<Vec<String>> {
    let mut folder = folder.to_string();
    loop {
        loader.check_time()?;
        let mut files = Vec::new();
        for (kind, names) in [("config", NAMES), ("override", OVERRIDES)] {
            let mut found = Vec::new();
            for name in names {
                let file = join(&folder, name);
                if loader.kind(&file).await.is_some() {
                    found.push(file);
                }
            }
            if found.len() > 1 {
                loader.warn(format!(
                    "Found multiple {kind} files with supported names: {}",
                    found.join(", ")
                ));
                loader.warn(format!("Using {}", found[0]));
            }
            files.extend(found.into_iter().next());
            if files.is_empty() {
                break;
            }
        }
        let own = join(&folder, cauldron::NAME);
        // Some projects have a folder with this name.
        if loader.kind(&own).await == Some(Kind::File) {
            files.push(own);
        }
        let above = folder_of(&folder);
        if !files.is_empty() || above == folder {
            return Ok(files);
        }
        folder = above;
    }
}

/// The name of the project: as somebody has asked for, as the files say, or that of the folder.
async fn name(
    loader: &Loader<'_>,
    asked: Option<String>,
    files: &[String],
    environment: &Variables,
    folder: &str,
) -> Result<String> {
    // A file of the project's own could say something else, but its containers are there already.
    if asked.is_none()
        && let Some(own) = loader.files().own_project(folder).await
    {
        return Ok(own);
    }
    let variable = environment.get(PROJECT_NAME).filter(|name| !name.is_empty()).cloned();
    if let Some(name) = asked.or(variable) {
        if !is_name(&name) {
            return Err(format!(
                "invalid project name {name:?}: must consist only of alphanumeric characters, \
                 hyphens, underscores, and dots as well as start with a letter or number"
            )
            .into());
        }
        return Ok(name);
    }
    let mut written = None;
    for file in files {
        loader.check_time()?;
        let (number, text) = loader.opened(file).expect("the files are open");
        // Problems with the file come up again when it is read as a whole.
        let Ok(documents) = yaml::read_until(&text, number, loader.deadline()) else {
            loader.check_time()?;
            continue;
        };
        for document in documents {
            let name = document
                .node
                .get("name")
                .filter(|name| !matches!(name.value, Value::Null | Value::List(_) | Value::Map(_)));
            written = name.map(|name| (name.value.to_string(), name.span)).or(written);
        }
    }
    let Some((mut name, span)) = written.filter(|(name, _)| !name.is_empty()) else {
        let known = loader.files().project_name(folder).await.filter(|name| is_name(name));
        return Ok(known.unwrap_or_else(|| normalized(name_of(folder))));
    };
    if loader.request.interpolate {
        let lookup = |name: &str| loader.room.value(environment.get(name));
        name = crate::template::substitute(&name, &lookup, &mut Vec::new()).map_err(|failure| {
            let message = match failure {
                crate::template::Failure::Invalid => "invalid interpolation format for name".into(),
                crate::template::Failure::Required { variable, reason } => {
                    env_file::required(&variable, &reason)
                }
            };
            Problem::error(message).at(span)
        })?;
    }
    if loader.request.normalize {
        name = normalized(&name);
    }
    Ok(name)
}

/// Whether a project of Cauldron can have this name. Compose wants small letters only, because it makes
/// names of images out of them. But many repositories have others, and their projects are called the same.
fn is_name(name: &str) -> bool {
    name.starts_with(|letter: char| letter.is_ascii_alphanumeric())
        && name.chars().all(|letter| letter.is_ascii_alphanumeric() || "_.-".contains(letter))
}

/// Leaves out what cannot be in the name of a project of Compose.
pub fn normalized(name: &str) -> String {
    let name = name.to_lowercase();
    let good = |c: &char| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '-');
    name.chars().filter(good).collect::<String>().trim_start_matches(['_', '-']).into()
}
