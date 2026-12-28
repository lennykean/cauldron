//! Dev environments: the requests below `/cauldron/v1/environments`, and their answers.
//!
//! An environment is a container that somebody works in, and a volume with the files of the project.
//! [`LABEL`] on both says so. There is no other list, so an environment is there as long as one of
//! them is.
//!
//! Every change is an operation with the events of [`projects`](crate::projects). The names of
//! fields are in camel case, and times are milliseconds since 1970.

use crate::containers::ContainerState;
use crate::projects::{Operation, TextRange};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The label with the name of the environment.
pub const LABEL: &str = "cauldron.environment";

/// The folder of the project in the container.
pub const FOLDER: &str = "cauldron.environment.folder";

/// What the environment was made from: a [`Source`] as JSON.
pub const SOURCE: &str = "cauldron.environment.source";

/// The person's selection for the work container, kept with the project files as well.
pub const HOME_SELECTION: &str = "cauldron.environment.home";

/// The label of a volume with data that has stayed when its project was removed: where the files of the
/// project came from, as [`Source`].
pub const LEFT: &str = "cauldron.left";

/// The label of a volume with what tools keep to be faster the next time. They make it again if it is
/// gone. Its value is the name of the project that it is for.
pub const CACHE: &str = "cauldron.cache";

/// The file that said what the environment needs, from the folder of the project.
pub const CONFIGURATION: &str = "cauldron.environment.configuration";

/// The label of the container that gets the repository of a new environment, with its address.
pub const CLONES: &str = "cauldron.environment.clones";

/// The settings of `devcontainer.json` that count while the environment runs. The name and the
/// format are those of the standard.
pub const METADATA: &str = "devcontainer.metadata";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Environment {
    pub name: String,
    /// The ID of the container to work in. Not there while it is being made, and after somebody has
    /// removed it. The files are still there then, and `open` makes a new one.
    pub container: Option<String>,
    /// Only with a container, like `image`.
    pub state: Option<ContainerState>,
    /// As somebody would write it: `node:24-slim`.
    pub image: Option<String>,
    /// Where the project is in the container, usually `/workspaces/NAME`. A guess as long as there is
    /// no `volume`.
    pub folder: String,
    /// The volume with the files. Not there while they are on their way, or if they are only in the
    /// container.
    pub volume: Option<String>,
    /// Where `folder` is in this volume, usually `/`.
    pub volume_path: String,
    /// The Compose project, if other containers belong to the environment.
    pub project: Option<String>,
    /// The service of this project to work in.
    pub service: Option<String>,
    /// Somebody only wants to run its containers. There is none to work in until `open` gets `work`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub runs_only: bool,
    /// Somebody has removed the volume with its files, and its containers are still there. They can
    /// run, but nothing can be made again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub files_gone: bool,
    pub source: Option<Source>,
    /// Only names and paths. Permissions are checked again when programs start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home: Option<Home>,
    /// The file that says what the environment needs: `.devcontainer/devcontainer.json`.
    pub configuration: Option<String>,
    /// If it is `runs_only`: when all containers were compared with that file last. Whatever somebody
    /// has written into it since then waits for `rebuild`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applied: Option<u64>,
    /// Who runs the programs that people start. Without it, that is the user of the container.
    pub user: Option<String>,
    /// These programs have these variables, too.
    pub variables: BTreeMap<String, String>,
    /// The ports that the project names. Others show up when a program listens.
    pub ports: Vec<Port>,
    /// Defaults for ports not listed in `ports` (`otherPortsAttributes` in `devcontainer.json`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub other_ports_attributes: Option<PortAttributes>,
    /// What to run now, each in a terminal of its own, such as `npm run dev`. It is empty as long as
    /// something is missing that they need. `used` says for which start of the environment it is, so
    /// that nobody runs them twice.
    pub start: Vec<Program>,
    /// All containers that belong to it. The one to work in is the first, unless it is `runs_only`.
    pub containers: Vec<Container>,
    /// What people have to bring along, such as a key.
    pub needs: Vec<Need>,
    /// The features that its files add to the image of the container to work in, by their names. Their
    /// scripts run as root while the image is built.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
    /// Why the image of the container to work in is not what its files ask for. A rebuild with `noCache`
    /// can repair it, for example if a download was the reason.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_problem: Option<ImageProblem>,
    /// The IDs of the extensions of VS Code that its files and its image name. Nothing installs them:
    /// whoever works in it decides about that.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<String>,
    /// What `devcontainer.json` or the label of the image says about the variables of the person's
    /// shell, in the words of the standard. Without it, that is `loginInteractiveShell`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_env_probe: Option<String>,
    /// What its files ask for, and Cauldron does not do.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub left_out: Vec<LeftOut>,
    /// What people should know first: `needs .env`, or `is made: step 4 of 5`. Nothing if everything
    /// is as they want it.
    pub text: Option<String>,
    /// What is in the folder now.
    pub git: Option<Repository>,
    pub created: u64,
    /// Its name before somebody has given it another one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub was: Option<String>,
    /// When it was started last, or stopped if that was later.
    pub used: Option<u64>,
    /// How long it took until everything ran, the last time that something had to start.
    pub took: Option<u64>,
    /// The newest one, since the engine has started. If it has failed, it says why.
    pub operation: Option<Operation>,
    /// The container to work in does not run, and nothing is about to start it. Then nobody works in the
    /// environment, however that has happened.
    pub off: Option<Off>,
}

/// Why nobody can work in an environment now.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Off {
    /// Nothing if nobody knows.
    pub since: Option<u64>,
    pub why: Why,
    /// The name of the container in which somebody has typed a command that stopped it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Of its main program, if that has ended by itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// What went wrong, in a sentence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Why {
    /// Somebody has stopped it.
    #[default]
    Stopped,
    /// Cauldron has ended, and has not started it again.
    Engine,
    /// Its main program has ended.
    Ended,
    Memory,
    /// Somebody has removed the container. The files are still there.
    Removed,
}

/// Where the files of an environment come from. Only one of these is there, with `branch` next to
/// `git`, and `size` and `left` next to `folder`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Source {
    /// The address of a repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Only this folder of the repository is the project: `samples/web`. The rest is there as well.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The name of a folder on the PC. The input of the request is a tar archive with what is in it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// How long this archive is, in bytes, for the progress.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// What of the folder is not in it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub left: Vec<Left>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// The folder of the project is empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// They are there already, in this volume.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<String>,
    /// Next to `folder`: by this, whoever has sent the files knows the same ones again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mark: Option<String>,
}

/// A file or a folder that has stayed on the PC.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Left {
    pub path: String,
    /// In the words of whoever has left it out.
    pub reason: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImageProblem {
    /// `Feature node:1 was not installed.`
    pub text: String,
    /// How that shows: `/usr/local/share/nvm/current/bin is missing`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// What Cauldron leaves out of a file of the project. The container is there without it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LeftOut {
    /// The file, from the folder of the project.
    pub from: String,
    /// For people: `features`, `workspaceFolder /app`.
    pub parts: Vec<String>,
}

/// The words are those of `portsAttributes` in `devcontainer.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Port {
    pub port: u16,
    /// Inclusive end of a port range (`"3000-9999"`), or `None` for a single port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_port: Option<u16>,
    /// The service it belongs to, if it is not the one to work in.
    pub service: Option<String>,
    pub label: Option<String>,
    pub protocol: Option<String>,
    pub on_auto_forward: Option<String>,
}

/// Defaults for ports not named in `portsAttributes` (`otherPortsAttributes` in `devcontainer.json`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PortAttributes {
    pub label: Option<String>,
    pub protocol: Option<String>,
    pub on_auto_forward: Option<String>,
}

/// A program that the project wants to have run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    /// If the project has given it one.
    pub name: Option<String>,
    pub command: Call,
    /// Project file or image label [`METADATA`]. Older records omit this.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Call {
    /// For a shell.
    Shell(String),
    Words(Vec<String>),
}

/// A container of an environment, and what happens to it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Container {
    /// `shop-dev` for the one to work in, and otherwise the name of the service.
    pub name: String,
    /// The service of the Compose project. Not there if the container is none of them.
    pub service: Option<String>,
    /// Whether this is the one to work in.
    pub is_environment: bool,
    /// The image that it runs, as the project names it. Not there if it is built.
    pub image: Option<String>,
    /// The Dockerfile that builds it, from the folder of the project.
    pub dockerfile: Option<String>,
    /// A Dockerfile that Compose does not use, because it takes a finished image.
    pub unused_dockerfile: Option<String>,
    /// For the one to work in: the languages that it has the tools for, such as `Node.js`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub languages: Vec<String>,
    /// Its ID, as soon as it is there.
    pub container: Option<String>,
    pub state: State,
    /// `downloading python:3.13-slim`, `waits for db`, `runs`
    pub text: String,
    /// How much is downloaded, in bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// While it is downloaded: its layers. While it is built: the steps.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<Part>,
    /// The last line that the program has written that works on it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
    /// When this text has begun to be true.
    pub since: u64,
    /// How long it took until it was ready.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub took: Option<u64>,
    /// The services that have to be ready first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub waits_for: Vec<String>,
    /// What people have to bring along first: `STRIPE_KEY`, `~/.aws`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lacks: Vec<String>,
    /// Why it still runs with older settings: what the files say now could not start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept: Option<String>,
    /// Others wait until it has done its work, such as preparing a database. So it is right if it
    /// ends.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_task: bool,
    /// It can be right that a container does not run.
    #[serde(skip_serializing_if = "Starts::is_always")]
    pub starts: Starts,
    /// What is wrong with it. It can run in spite of this, for example without its packages.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
}

/// When a container starts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Starts {
    /// With the project.
    #[default]
    Always,
    /// When somebody needs it. The file `.cauldron` says so with `start: on-demand`.
    OnDemand,
    /// When somebody starts it. It has `profiles` in the Compose file.
    ByHand,
}

impl Starts {
    fn is_always(&self) -> bool {
        *self == Starts::Always
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    #[default]
    Waiting,
    Working,
    Running,
    /// It has done what it is for, and has ended.
    Done,
    Failed,
    /// Somebody has stopped it.
    Stopped,
}

/// A layer of an image, or a step of a build.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Part {
    pub state: PartState,
    /// In bytes, if it is a layer and somebody knows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PartState {
    #[default]
    Waiting,
    Working,
    Done,
    /// It was there already.
    Cached,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Problem {
    pub text: String,
    /// The place in a file of the project that it is about.
    pub range: Option<TextRange>,
    /// The end of what a program has written.
    pub output: Vec<String>,
    /// The project goes on by itself when this file is there.
    pub missing: Option<Missing>,
}

/// What people have to bring along for a project: what its file `.cauldron` has under `needs`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Need {
    pub kind: NeedKind,
    /// `STRIPE_KEY`, or a path such as `~/.aws`.
    pub name: String,
    /// What it is for, in the words of the project. It can be empty.
    pub why: String,
    /// Everything works without it, too.
    pub is_optional: bool,
    /// Its value if nobody gives another one.
    pub default: Option<String>,
    /// Whether the project may change the file.
    pub write: bool,
    pub state: NeedState,
    /// What is in the person's folder with this name: `config, credentials and 3 more`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contents: Option<String>,
    /// The file of the project that says it, from its folder.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub from: String,
}

impl Need {
    /// Whether it is not there, and nothing works without it.
    pub fn is_lacking(&self) -> bool {
        matches!(self.state, NeedState::Missing | NeedState::Offered) && !self.is_optional
    }
}

#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum NeedKind {
    #[default]
    Variable,
    /// A file or a folder.
    File,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NeedState {
    #[default]
    Missing,
    /// The person has it, and nobody has said yet that this project may have it.
    Offered,
    /// The person has it, and this project gets it.
    Allowed,
    /// Somebody has said that it has to work without this.
    Skipped,
    /// The file `.env` of the project has it.
    Given,
    /// Nobody has given another value than the one that the project has for this case.
    Default,
}

/// What happens if something is missing that nobody can do without.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IfMissing {
    /// Somebody gets a question, and what needs it waits for the answer. If nobody can be asked,
    /// this is the same as `Refuse`.
    #[default]
    Ask,
    /// Everything starts without it, and a message has the names.
    Warn,
    /// Nothing starts, and the error has the names of everything. This is for scripts.
    Refuse,
}

impl IfMissing {
    fn is_ask(&self) -> bool {
        *self == IfMissing::Ask
    }
}

/// A file that a project needs and that is not in its repository. Paths start in its folder.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Missing {
    /// `.env`
    pub file: String,
    /// `.env.example`
    pub example: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Repository {
    /// Of `origin`, without a password.
    pub address: Option<String>,
    /// Not there if no branch is checked out.
    pub branch: Option<String>,
}

/// `GET environments/templates`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Template {
    pub id: String,
    pub title: String,
    pub text: String,
    /// What it will download.
    pub images: Vec<String>,
}

/// The defaults chosen for one environment. An empty selection gives it no automatic additions.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Home {
    pub variables: Vec<String>,
    pub bindings: Vec<Binding>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    /// A path in Cauldron's home folder.
    pub source: String,
    /// An absolute path or `~/...` in the work container.
    pub target: String,
    pub read_only: bool,
}

impl Home {
    /// Only an omitted selection means all permitted variables. Reject null and invalid entries.
    fn selected<'de, D: serde::Deserializer<'de>>(data: D) -> Result<Option<Self>, D::Error> {
        let home = Self::deserialize(data)?;
        home.validate().map_err(serde::de::Error::custom)?;
        Ok(Some(home))
    }

    pub fn from_labels(labels: &crate::Labels) -> Option<Self> {
        let text = labels.get(HOME_SELECTION)?;
        // A damaged label must never turn an explicit selection into all permitted variables.
        let home = serde_json::from_str::<Self>(text).ok().filter(|it| it.validate().is_ok());
        Some(home.unwrap_or_default())
    }

    fn validate(&self) -> Result<(), &'static str> {
        for name in &self.variables {
            if name.is_empty()
                || name.len() > 300
                || name.as_bytes()[0].is_ascii_digit()
                || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                return Err("Invalid variable name.");
            }
        }
        let mut targets = BTreeSet::new();
        for binding in &self.bindings {
            let source = binding
                .source
                .strip_prefix('~')
                .or_else(|| binding.source.strip_prefix(crate::logins::HOME));
            if !source.is_some_and(valid_source) {
                return Err("Invalid home file path.");
            }
            let target = binding.target.strip_prefix('~').unwrap_or(&binding.target);
            if !valid_path(target) || !targets.insert(&binding.target) {
                return Err("Invalid or duplicate binding target.");
            }
        }
        Ok(())
    }
}

fn valid_source(path: &str) -> bool {
    // The preferences and temporary files of Cauldron Home stay on the host.
    let own = [
        "/.cauldron-variable-defaults.json",
        "/.cauldron-file-defaults.json",
        "/.cauldron-binding-",
    ];
    valid_path(path) && !own.iter().any(|prefix| path.starts_with(*prefix))
}

fn valid_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else { return false };
    !path.chars().any(char::is_control)
        && rest.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

/// `POST environments/create`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Create {
    /// Without one, it comes from the source, with a number if it is taken.
    pub name: Option<String>,
    pub from: Source,
    #[serde(default, deserialize_with = "Home::selected", skip_serializing_if = "Option::is_none")]
    pub home: Option<Home>,
    /// The file to use if the project has several, as in [`Environment::configuration`].
    pub configuration: Option<String>,
    /// For a Compose file: the service to work in.
    pub service: Option<String>,
    /// For a repository that not everybody can read. It is used once and not kept.
    pub login: Option<Login>,
    /// Get the files and see what they need, but run nothing. `open` does the rest.
    pub files_only: bool,
    /// Run what the Compose file or `.cauldron` describes, without a container to work in.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub runs_only: bool,
    #[serde(skip_serializing_if = "IfMissing::is_ask")]
    pub if_missing: IfMissing,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Login {
    pub username: String,
    /// Or a token.
    pub password: String,
}

/// `POST environments/open`: goes on with whatever is missing. That can be the files, a container, a
/// program that does not run, or a command of the project that has failed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Open {
    pub name: String,
    /// As in [`Create`], if the files could not be had without one.
    pub login: Option<Login>,
    #[serde(skip_serializing_if = "IfMissing::is_ask")]
    pub if_missing: IfMissing,
    /// Start only these, by the names in [`Environment::containers`].
    pub containers: Vec<String>,
    /// If it only runs until now, it gets a container to work in. What runs goes on.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub work: bool,
    /// Give it these volumes first, which an earlier project has left. See [`LeftData`].
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub take: Vec<String>,
    /// Passwords that nobody has chosen, by the names of their variables. They are kept with the data
    /// that begins now, because it cannot be opened without them.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub made_up: BTreeMap<String, String>,
}

/// `POST environments/left`: whether an earlier project with this name has left data.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct LeftBy {
    pub name: String,
    /// Where the files of the new one come from.
    pub from: Source,
}

/// The answer to `POST environments/left`, or `null` if there is nothing.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LeftData {
    /// The name of the earlier one. The new one needs it to have the data.
    pub project: String,
    pub volumes: Vec<LeftVolume>,
    /// Where the files of the earlier one came from. Not there if nobody knows.
    pub from: Option<Source>,
    /// Both come from the same place, or have the same files.
    pub is_same: bool,
    /// A name for the new one if it begins empty.
    pub free: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LeftVolume {
    pub name: String,
    /// As the Compose file calls it.
    pub volume: String,
}

/// `POST environments/look`: what files start, and what they need, before anything runs. Either the
/// files themselves, or a project that is there.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct LookAt {
    /// The text of each file, by its path from the folder of the project. `null` for one that is there
    /// and does not matter.
    pub files: BTreeMap<String, Option<String>>,
    pub name: Option<String>,
}

/// The answer to `POST environments/look`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Look {
    /// What the files call the project, if they do.
    pub name: Option<String>,
    /// The first file: `compose.yaml`.
    pub file: String,
    /// Why nobody can read them, and where. Then there is nothing else.
    pub mistake: Option<String>,
    pub range: Option<TextRange>,
    pub containers: Vec<LookRow>,
    /// What the files name, and what is not there.
    pub absent: Vec<Absent>,
    /// What people have to bring along for these containers, as `.cauldron` says it.
    pub needs: Vec<Need>,
    /// `.cauldron` also describes a container to work in.
    pub has_work: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LookRow {
    pub name: String,
    /// Not there if it is built.
    pub image: Option<String>,
    /// The folder with its Dockerfile, or an address.
    pub build: Option<String>,
    pub starts: Starts,
    pub waits_for: Vec<String>,
    pub ports: Vec<LookPort>,
    /// The names of the volumes in the file.
    pub volumes: Vec<String>,
    /// What it gets of Cauldron's own files, such as `/var/run/docker.sock`.
    pub outside: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LookPort {
    pub inside: u32,
    /// A number, or a range of which one is taken. Without it, any port that is free.
    pub outside: Option<String>,
    pub host_ip: Option<String>,
    /// `tcp` or `udp`.
    pub protocol: String,
}

/// Something that the files of a project name, and that is not there.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Absent {
    pub kind: AbsentKind,
    /// A path from the folder of the project, or the name of a variable.
    pub name: String,
    /// The file that shows what has to be in it.
    pub example: Option<String>,
    /// Whoever needs it cannot start without it.
    pub is_required: bool,
    /// Those that need it. Without any, nobody can say who does.
    pub containers: Vec<String>,
}

#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum AbsentKind {
    #[default]
    Folder,
    File,
    /// A file with variables: `.env`.
    Variables,
    /// One variable.
    Variable,
}

/// `POST environments/stop`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Stop {
    pub name: String,
}

/// `POST environments/rebuild`: a new container for the same files.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Rebuild {
    pub name: String,
    pub configuration: Option<String>,
    pub service: Option<String>,
    /// Get the newest images, and do not use what earlier builds have left.
    pub no_cache: bool,
    #[serde(skip_serializing_if = "IfMissing::is_ask")]
    pub if_missing: IfMissing,
}

/// `POST environments/rename`. Its containers are gone after that, and `open` makes them again.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Rename {
    pub name: String,
    pub to: String,
}

/// `POST environments/ask`: the person wants to give a project one of its needs now. The answer is the
/// [`Need`], when they have done so.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Ask {
    pub name: String,
    /// The name of the need, as in the list of environments.
    pub need: String,
}

/// `POST environments/changes`: what exists only in the project's files here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Changes {
    pub name: String,
}

/// What exists only in the project's files here, as computed by the engine.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectChanges {
    /// Display paths (up to 200; ignored folders without a trailing slash).
    pub paths: Vec<String>,
    /// True when there are more than 200 entries.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub has_more: bool,
    /// True when files changed in a folder copy without newer timestamps (e.g. `cp -p`, `tar`, `mv`, or copy).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub other_changed: bool,
    /// Unpushed commits (branches, worktree HEADs, and local tags in HEAD's reflog).
    #[serde(skip_serializing_if = "is_zero")]
    pub commits: usize,
    /// Stash entries in `refs/stash`.
    #[serde(skip_serializing_if = "is_zero")]
    pub stashes: usize,
    /// SHA-256 hex over the full sorted list of names (paths, commit hashes, stash hashes).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub names_sum: String,
    /// SHA-256 hex over the full sorted list of entries including sizes, times, and content hashes.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub all_sum: String,
    /// Set when the engine could not determine what changed; the page asks
    /// "whatever was changed in its files here" and Yes needs no check.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unknown: Option<String>,
}

impl ProjectChanges {
    /// True when the engine verified that nothing exists only in this project's files.
    pub fn is_clean(&self) -> bool {
        self.unknown.is_none()
            && self.paths.is_empty()
            && !self.has_more
            && !self.other_changed
            && self.commits == 0
            && self.stashes == 0
    }

    /// True when the current state matches what the person already agreed to remove.
    pub fn matches(&self, seen: &SeenChanges) -> bool {
        self.is_clean()
            || (self.unknown.is_none()
                && if seen.names_only {
                    self.names_sum == seen.sum
                } else {
                    self.all_sum == seen.sum
                })
    }
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

/// The state sum that the person saw before agreeing to remove the project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeenChanges {
    /// Either `allSum` (first click / first question) or `namesSum` (from the second question on).
    pub sum: String,
    /// True from the second question on so a program writing to an already-listed file still ends.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub names_only: bool,
}

/// `POST environments/rm`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Rm {
    pub name: String,
    /// Also the files of the project, and the data of its other containers.
    pub volumes: bool,
    /// Also the files, but not the data. It stays with a note where it is from.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub files: bool,
    /// Only remove the files if the project's state still matches what the person saw.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seen: Option<SeenChanges>,
}

/// `POST environments/configurations`: what could say what the environment needs.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Configurations {
    pub name: String,
}

/// One of them. The best one is the first in the list.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Configuration {
    /// From the folder of the project.
    pub file: String,
    pub kind: ConfigurationKind,
    /// The name that the file gives it.
    pub name: Option<String>,
    /// For a Compose file: the services that one can work in, the best one first.
    pub services: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfigurationKind {
    /// The file `.cauldron`.
    Cauldron,
    Devcontainer,
    Compose,
    Dockerfile,
    /// A file that belongs to a language, such as `package.json`.
    #[default]
    Language,
}

/// What an operation does right now, for people. The steps come in the order of [`StepKind`], but
/// only those that are needed. All events until the next one belong to the last one.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Step {
    pub step: StepKind,
    pub status: StepStatus,
    /// For the configuration: which one it is, and why.
    pub text: String,
    /// How far it is, if somebody knows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// Why it has failed, if a client can do something about it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    /// Fresh project changes when removal was refused because files changed or could not be checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<ProjectChanges>,
    /// Containers or Compose projects that could not be started again after a refused removal.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub restart_errors: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StepKind {
    #[default]
    Files,
    Configuration,
    Image,
    Containers,
    /// Those that the project wants to have run, such as `npm install`.
    Commands,
    /// The other containers of a project, such as a database.
    Services,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StepStatus {
    #[default]
    Working,
    Done,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    /// There is no such repository, or it wants another login. Servers do not say which.
    Login,
    /// There is no such branch.
    Branch,
    /// The server cannot be reached.
    Network,
    /// The files of the project changed after the check before removal.
    Changed,
    /// The engine could not determine whether the project's files changed.
    Unknown,
}
