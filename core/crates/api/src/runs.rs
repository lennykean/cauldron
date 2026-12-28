//! Containers that somebody just wants to run: the requests below `/cauldron/v1/runs`, and their
//! answers.
//!
//! The names of fields are in camel case. `settings` is the body of `POST /containers/create`, so
//! its fields have Docker's names. `finishedAt` is the UTC date from Docker's container state.

use crate::environments::Container;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// The label of a container with the names of variables whose values nobody has chosen, between commas.
/// The engine keeps these values with the volumes, because a database keeps its first password.
pub const MADE_UP: &str = "cauldron.made-up";

/// Generated variables do not make a standalone container part of a project.
pub fn is_standalone(labels: &crate::Labels) -> bool {
    !labels.contains_key("com.docker.compose.project")
        && !labels.keys().any(|name| name.starts_with(crate::OWN_LABELS) && name != MADE_UP)
}

/// What `GET runs` answers.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Runs {
    /// Those on their way: their image is downloaded, or they wait for an answer. When a container
    /// has started, it is only in the list of containers.
    pub runs: Vec<Run>,
    /// Containers without a project that have ended with an error.
    pub endings: Vec<Ending>,
    /// The variables that people had to set before an image ran, by its name without a tag.
    pub asked: BTreeMap<String, Vec<String>>,
    /// The IDs of containers that run again when the engine starts, whatever their restart policy says,
    /// if nobody has stopped them.
    pub coming_back: BTreeSet<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Run {
    /// How far it is. `lacks` has the variables that somebody has to set first.
    pub row: Container,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub platform: String,
    pub settings: Value,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub comes_back: bool,
}

/// Why a container has ended, as far as its output says it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Ending {
    /// The ID.
    pub container: String,
    #[serde(with = "crate::fields::date")]
    pub finished_at: crate::Time,
    /// The variables that it names and that are not set. The first one comes first.
    pub names: Vec<String>,
    /// What it says about them, or its last lines if it names none.
    pub lines: Vec<String>,
}

/// `POST runs/start`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Start {
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub platform: String,
    pub settings: Value,
    /// Variables that somebody has to set before it starts. The download does not wait for that.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub asks: Vec<String>,
    /// It runs again when the engine starts, unless somebody has stopped it. Without this, only its
    /// own restart policy counts, as in Docker.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub comes_back: bool,
}

/// `POST runs/answer`: the values of variables for a pending run or an exited container.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Answer {
    pub name: String,
    /// Full ID from the ending. Absent while a run waits for its first start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// The exact exit the answer belongs to, with nanosecond precision.
    #[serde(with = "crate::fields::date")]
    pub finished_at: crate::Time,
    pub variables: BTreeMap<String, String>,
    /// The names of those that nobody has chosen. See [`MADE_UP`].
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub made_up: Vec<String>,
}

impl Answer {
    pub fn made_up_label(&self, previous: &str) -> String {
        let old = previous.split(',').filter(|name| !name.is_empty());
        let all: BTreeSet<_> = old.chain(self.made_up.iter().map(String::as_str)).collect();
        Vec::from_iter(all).join(",")
    }
}

/// `POST runs/cancel`: also takes away one that has failed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Cancel {
    pub name: String,
}
