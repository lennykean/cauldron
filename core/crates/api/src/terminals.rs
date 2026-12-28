//! Terminals that stay when nobody looks at them: the requests below `/cauldron/v1/terminals`.
//!
//! In Docker, a program from `exec` belongs to one connection, and whoever comes later sees nothing
//! of it. Here, any number of clients can attach at any time, and each one gets the screen as it is.
//! The ID of a terminal also works for Docker's requests below `/exec`.
//!
//! The names of fields are in camel case, and times are milliseconds since 1970.

use crate::Labels;
use crate::exec::ExecOptions;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// `POST terminals`. The answer is a [`Created`](crate::Created). The program starts when the first
/// client attaches.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateTerminal {
    pub container: String,
    /// As for Docker's `exec`. `Tty` and the three with `Attach` are always on.
    pub exec: ExecOptions,
    /// What the client wants to know about it later, such as a name.
    pub labels: Labels,
    /// How much is kept of the lines that have left the screen, in bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<usize>,
}

/// `POST terminals/{id}`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChangeTerminal {
    /// `null` removes one. Those that are not here stay as they are.
    pub labels: BTreeMap<String, Option<String>>,
}

/// `GET terminals` answers with a list of these, the oldest first.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Terminal {
    pub id: String,
    /// The ID of the container.
    pub container: String,
    pub command: Vec<String>,
    pub labels: Labels,
    pub state: TerminalState,
    /// Of the program, as in `docker top`. 0 before it has started.
    pub pid: u32,
    /// Only after it has ended.
    pub exit_code: Option<i32>,
    pub rows: u16,
    pub columns: u16,
    /// How many are attached.
    pub clients: usize,
    /// The one that the program has given to its window.
    pub title: String,
    /// What the program says about its work. It can have several parts, such as an agent with others
    /// that work for it. The newest is the last.
    pub status: Vec<Status>,
    pub created: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TerminalState {
    /// Nobody has attached yet.
    #[default]
    Created,
    Running,
    /// Its last screen stays for some minutes.
    Ended,
}

/// From the Program Status Protocol, OSC 7501, which Claude Code, Codex and others speak.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    /// Empty for the program as a whole. `a/b` is a part of `a`.
    pub id: String,
    pub state: Activity,
    /// What it waits for. Only if it is blocked.
    pub kind: Option<BlockedBy>,
    /// From 0 to 100.
    pub progress: Option<u8>,
    /// The name of the program: `claude-code`.
    pub app: Option<String>,
    pub title: Option<String>,
    pub message: Option<String>,
    /// When this began. For one that waits, that is when it asked this. One that is idle after its
    /// work was done keeps the time when that was.
    pub since: u64,
    /// When it began with its work, or with the last one if it is done. A client that shows how long
    /// that took needs both. Nothing if it has not worked yet.
    pub began: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Activity {
    #[default]
    Idle,
    Working,
    /// Waits for the person.
    Blocked,
    Done,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockedBy {
    Permission,
    Question,
    /// Somebody has to sign in.
    Auth,
}
