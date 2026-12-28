//! What no label says about environments: how far they were made, and why something has failed. The
//! engine keeps it for the next start. If it gets lost, the environments are still there, and `open`
//! finds out again what is missing.

use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use wci_api::environments::{Container, Environment, ImageProblem, LeftOut, Need, Port, Program};
use wci_core::Keep;

/// The name of the store in the engine.
pub const STORE: &str = "environments";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Record {
    /// As long as there is neither a container nor a volume with a label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft: Option<Environment>,
    /// The containers as they were at the end of the last operation. The one to work in is the first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub containers: Vec<Container>,
    /// The container in which the commands of the project have run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// Where the project is in its container, if its files want another place than the usual one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// There is one, unless somebody has removed it since then.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub has_container: bool,
    /// Somebody has begun something that makes or opens it, and that has not ended.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_busy: bool,
    /// Nobody works on it, so there is no container for that.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub runs_only: bool,
    /// The file that says what runs, if nobody works on it. Otherwise, a label of that container has it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configuration: Option<String>,
    /// When all containers were compared with this file last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub applied: Option<u64>,
    /// Its name before somebody has given it another one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub was: Option<String>,
    /// These commands, with their folders.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub done: Vec<String>,
    /// How long it took until everything ran, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub took: Option<u64>,
    /// Those that the project names.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<Port>,
    /// Defaults for ports not listed in `ports` (`otherPortsAttributes` in `devcontainer.json`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub other_ports_attributes: Option<wci_api::environments::PortAttributes>,
    /// What people have to bring along.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<Need>,
    /// What is added to the image of its container, or was.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
    /// Why the image of its container is not what its files ask for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_problem: Option<ImageProblem>,
    /// The extensions of VS Code that its files name.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<String>,
    /// See the field with this name in [`wci_api::environments::Environment`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_env_probe: Option<String>,
    /// What its files ask for, and the container does not have.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub left_out: Vec<LeftOut>,
    /// Somebody has said that it has to work without these.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
    /// What people want to have running now. Until everything is there for it, this is empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub start: Vec<Program>,
    /// The containers that ran when somebody stopped the environment, by their IDs. They run again when
    /// somebody opens it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub stopped: Vec<String>,
    /// Somebody has opened it, and nobody has stopped it. So it comes back with the engine.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub comes_back: bool,
}

/// By the names of the environments.
type All = BTreeMap<String, Record>;

#[derive(Default)]
pub struct Records {
    all: RefCell<All>,
    is_read: Cell<bool>,
    is_writing: Cell<bool>,
    has_changed: Cell<bool>,
    /// How often an environment has begun or ended to be a draft.
    turns: Cell<usize>,
}

impl Records {
    /// Everything else here only makes sense after this.
    pub async fn read(&self, keep: &dyn Keep) {
        if self.is_read.replace(true) {
            return;
        }
        let data = keep.read().await.unwrap_or_default();
        let old: All = serde_json::from_slice(&data).unwrap_or_default();
        let mut all = self.all.borrow_mut();
        for (name, record) in old {
            all.entry(name).or_insert(record);
        }
    }

    pub fn get(&self, name: &str) -> Record {
        self.all.borrow().get(name).cloned().unwrap_or_default()
    }

    /// The names of those that come back when the engine starts. Without its files, there is nothing
    /// that could.
    pub fn coming_back(&self) -> Vec<String> {
        let all = self.all.borrow();
        let own = all.iter().filter(|(_, record)| record.comes_back && record.draft.is_none());
        own.map(|(name, _)| name.clone()).collect()
    }

    pub fn drafts(&self) -> Vec<Environment> {
        self.all.borrow().values().filter_map(|record| record.draft.clone()).collect()
    }

    /// If this has changed while somebody has read the containers, and the drafts after them, an
    /// environment can be missing in both.
    pub fn turns(&self) -> usize {
        self.turns.get()
    }

    pub fn change(&self, name: &str, change: impl FnOnce(&mut Record)) {
        let mut all = self.all.borrow_mut();
        let record = all.entry(name.into()).or_default();
        let before = record.clone();
        change(record);
        if *record != before {
            self.has_changed.set(true);
        }
        if record.draft.is_some() != before.draft.is_some() {
            self.turns.set(self.turns.get() + 1);
        }
        if *record == Record::default() {
            all.remove(name);
        }
    }

    pub fn remove(&self, name: &str) {
        self.change(name, |record| *record = Record::default());
    }

    /// Writes down what has changed. If somebody does that already, they do this as well.
    pub async fn write(&self, keep: &dyn Keep) {
        if self.is_writing.replace(true) {
            return;
        }
        while self.has_changed.replace(false) {
            let data = serde_json::to_vec(&*self.all.borrow()).expect("this is always valid JSON");
            keep.write(data).await;
        }
        self.is_writing.set(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;
    use futures::future::{FutureExt, LocalBoxFuture, ready};

    #[derive(Default)]
    struct Memory(RefCell<Vec<Vec<u8>>>);

    impl Keep for Memory {
        fn read(&self) -> LocalBoxFuture<'_, Option<Vec<u8>>> {
            ready(self.0.borrow().last().cloned()).boxed_local()
        }

        fn write(&self, data: Vec<u8>) -> LocalBoxFuture<'_, ()> {
            self.0.borrow_mut().push(data);
            ready(()).boxed_local()
        }
    }

    #[test]
    fn comes_back_after_a_restart() {
        block_on(async {
            let memory = Memory::default();
            let records = Records::default();
            records.read(&memory).await;
            records.change("shop", |record| record.done.push("npm ci".into()));
            records.change("blog", |record| record.container = Some("c1".into()));
            records.change("nothing", |_| {});
            records.write(&memory).await;
            records.write(&memory).await;
            assert_eq!(memory.0.borrow().len(), 1);

            let records = Records::default();
            records.read(&memory).await;
            assert_eq!(records.get("shop").done, ["npm ci"]);
            assert_eq!(records.get("blog").container.as_deref(), Some("c1"));
            records.remove("blog");
            assert_eq!(records.get("blog"), Record::default());
            assert_eq!(records.all.borrow().len(), 1);
        });
    }
}
