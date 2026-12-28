//! A container that works on the files of an environment before that has a container of its own.

use crate::programs::{self, Line};
use serde_json::json;
use std::collections::BTreeMap;
use wci_api::containers::ContainerSummary;
use wci_api::environments::CLONES;
use wci_api::exec::ExecOptions;
use wci_compose::docker::{Client, Result};

/// The label of these containers, with the name of the environment. It also says that the files are
/// not complete yet: this container goes when they are.
pub const LABEL: &str = "cauldron.environment.helper";

/// Keeps a container running, although nobody has started a program yet.
pub const WAIT: [&str; 2] = ["sleep", "2147483647"];

/// How much of what a program has said is kept, in bytes.
const KEPT: usize = 16 * 1024;

pub struct Helper {
    docker: Client,
    id: String,
}

/// The end of a program.
pub struct End {
    pub code: i64,
    /// The end of what it has written to its error output.
    pub errors: String,
}

impl Helper {
    /// Creates a volume for an environment, with these labels, and a container that has it at
    /// `folder`. `clones` is the address of the repository that somebody wants to have in there.
    pub async fn new(
        docker: &Client,
        name: &str,
        image: &str,
        folder: &str,
        labels: &BTreeMap<String, String>,
        clones: &str,
    ) -> Result<Helper> {
        let settings = json!({
            "Image": image,
            "Entrypoint": WAIT,
            "Cmd": [],
            "User": "0:0",
            "WorkingDir": folder,
            "Labels": { LABEL: name, CLONES: clones },
            "HostConfig": { "Mounts": [{
                "Type": "volume",
                "Source": name,
                "Target": folder,
                "VolumeOptions": { "NoCopy": true, "Labels": labels },
            }] },
        });
        let own = format!("cauldron-helper-{}", docker.random_id(4));
        let id = docker.create_container(&own, "", &settings).await?.id;
        docker.start(&id).await?;
        Ok(Helper { docker: docker.clone(), id })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// Runs a program to its end, in the folder. `show` gets each line of its output.
    pub async fn run(
        &self,
        command: &[String],
        variables: &[String],
        show: &mut impl FnMut(Line),
    ) -> Result<End> {
        let options = ExecOptions {
            env: variables.to_vec(),
            cmd: Some(command.to_vec()),
            ..ExecOptions::default()
        };
        let mut errors = String::new();
        let code = programs::run(&self.docker, &self.id, options, |line| {
            show(line);
            if line.is_error && !line.is_temporary {
                keep(&mut errors, line.text);
            }
        });
        Ok(End { code: code.await?, errors })
    }
}

fn keep(text: &mut String, line: &str) {
    text.push_str(line);
    text.push('\n');
    if text.len() > 2 * KEPT {
        let start = (text.len() - KEPT..).find(|index| text.is_char_boundary(*index));
        text.replace_range(..start.unwrap_or(0), "");
    }
}

/// The containers that still work on files. Without a name, those of all environments.
pub async fn all(docker: &Client, name: &str) -> Result<Vec<ContainerSummary>> {
    docker.containers(&[(LABEL, name.into())], true).await
}

/// Removes the helpers of an environment, with the empty volume that Git's image wants for `/git`.
pub async fn remove(docker: &Client, name: &str) -> Result<()> {
    remove_each(docker, all(docker, name).await?).await
}

/// Removes those that only look into a volume. They belong to no environment, because one with a
/// name says that the files are not complete.
pub async fn remove_readers(docker: &Client, volume: &str) -> Result<()> {
    let mut readers = all(docker, "").await?;
    readers.retain(|container| {
        container.labels.get(LABEL).is_some_and(String::is_empty)
            && container.mounts.iter().any(|mount| mount.name == volume)
    });
    remove_each(docker, readers).await
}

async fn remove_each(docker: &Client, containers: Vec<ContainerSummary>) -> Result<()> {
    for container in containers {
        docker.clear(&container.id).await?;
    }
    Ok(())
}
