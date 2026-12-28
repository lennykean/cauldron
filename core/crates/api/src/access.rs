//! What the programs of a project can use: the requests below `/cauldron/v1/access`, and their
//! answers. They are for people, and no program in a project can send them.
//!
//! The names of fields are in camel case, and times are milliseconds since 1970.

use crate::logins::{Act, Asker, Project};
use serde::{Deserialize, Serialize};

/// `GET access/PROJECT`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Access {
    pub project: Project,
    /// In the order in which people see them. Those of one section are next to each other.
    pub lines: Vec<Line>,
    /// The names of its containers that run, without the one to work in.
    pub running: Vec<String>,
    /// Its containers that run with something that was taken back in the meantime. They cannot start
    /// with it again.
    pub leftovers: Vec<Leftover>,
    /// What its programs have tried in vain. The newest one comes first.
    pub refused: Vec<Refusal>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Leftover {
    /// The name.
    pub container: String,
    /// `volume` or `network`
    pub kind: String,
    /// `blog-data`
    pub what: String,
    /// Whose it is. Not there if it belongs to no project.
    pub project: Option<Project>,
}

/// `POST access/port`, from the machine: a program in one container wants to reach a port that
/// another one publishes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskForPort {
    /// The ID of the one that publishes it.
    pub container: String,
    /// Its number on the PC.
    pub port: u16,
}

/// The names are for the person. The program only learns that nobody listens there.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortAnswer {
    pub may: bool,
    /// The one that has asked.
    pub project: Option<String>,
    /// The one that the port belongs to, if it may not have it. Not there if it is of no project.
    pub owner: Option<String>,
    /// The person gets a question about it, so nobody else has to tell them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub asks: bool,
}

/// Something that a project may use, or not. A page can show it without knowing what it is.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Line {
    /// Names it in a [`Change`].
    pub id: String,
    pub section: Section,
    /// `Change containers`, or the name of another project.
    pub what: String,
    /// What this means, if the name does not say it.
    pub covers: Option<String>,
    pub state: State,
    /// Those that make sense here.
    pub states: Vec<State>,
    /// The last time, if there was one.
    pub used: Option<Use>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Section {
    #[default]
    Agents,
    /// Everything that runs in the containers of the project.
    Programs,
    Projects,
    Logins,
    Files,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    // Each one allows more than those before.
    Never,
    /// Somebody has to allow it first.
    #[default]
    Asks,
    Always,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Use {
    pub time: u64,
    pub by: Asker,
}

/// `POST access/PROJECT`. The answer is the new [`Access`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    /// That of a [`Line`]. Another project gets one in this way, too: `projects/NAME`.
    pub id: String,
    pub state: State,
}

/// `POST access/ask`: an agent in a container wants to do this, and waits until a person has said
/// whether it may. Its tools are in the page, so the page asks for it, with `X-Cauldron-As`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AskToAct {
    /// What people call it: `Claude Code`.
    pub agent: String,
    pub act: Act,
    /// A container, or the image for a new one.
    pub what: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// What the window calls its session, so that people see which agent waits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}

/// Something that a program has tried, but may not do.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Refusal {
    /// In the words of the `docker` command, such as `docker rm blog-db`, also if the program does
    /// not use this command.
    pub request: String,
    pub reason: String,
    pub by: Asker,
    /// The last time.
    pub time: u64,
    pub count: u32,
}
