//! Reads the files that `env_file` and `label_file` name.

use super::model::Loader;
use crate::env_file::{self, Variables};
use crate::files::join;
use crate::json;
use crate::path::Path;
use crate::problem::{Problem, Result};
use crate::project::{Container, EnvFile, Project};

impl Loader<'_> {
    /// Fills in the labels of all services that are in use, and their environment if `resolves`.
    pub async fn read_service_files(&self, project: &mut Project, resolves: bool) -> Result<()> {
        let outside = project.environment.clone();
        let folder = project.folder.clone();
        let mut problems = Vec::new();
        for (name, service) in &mut project.services {
            self.check_time()?;
            let path = Path::of("services").key(name);
            let hooks = service
                .pre_start
                .iter_mut()
                .enumerate()
                .map(|(index, hook)| (&mut hook.container, path.key("pre_start").item(index)));
            let containers = [(&mut service.container, path.clone())].into_iter().chain(hooks);
            for (container, path) in containers {
                let mut result = Ok(());
                if resolves {
                    result = self.read_environment(container, &path, &folder, &outside).await;
                }
                if result.is_ok() {
                    result = self.read_labels(container, &path, &folder).await;
                }
                problems.extend(result.err().into_iter().flat_map(|problems| problems.0));
                for profile in container.security_opt.iter().filter_map(|it| seccomp_file(it)) {
                    // A missing file only matters when a container is created.
                    if let Ok(bytes) = self.files().read(&join(&folder, profile)).await {
                        self.room.take(bytes.len())?;
                        let text = String::from_utf8_lossy(&bytes);
                        project.seccomp.insert(profile.into(), json::squeeze(&text));
                    }
                }
            }
        }
        self.report(problems)
    }

    async fn read_environment(
        &self,
        container: &mut Container,
        path: &Path,
        folder: &str,
        outside: &Variables,
    ) -> Result<()> {
        for (name, value) in &mut container.environment.0 {
            if value.is_none() {
                *value = self.room.value(outside.get(name));
            }
        }
        let own: Variables = {
            let variables = container.environment.0.iter();
            variables.filter_map(|(name, value)| Some((name.clone(), value.clone()?))).collect()
        };
        let mut found = own.clone();
        let value = |name: &str| outside.get(name).or_else(|| own.get(name));
        let lookup = |name: &str| self.room.value(value(name));
        for (index, file) in std::mem::take(&mut container.env_file).into_iter().enumerate() {
            let field = path.key("env_file").item(index);
            self.read_env_file(&file, folder, &field, &lookup, &mut found).await?;
        }
        self.room.check()?;
        for (name, value) in found {
            container.environment.0.entry(name).or_insert(Some(value));
        }
        Ok(())
    }

    async fn read_labels(
        &self,
        container: &mut Container,
        path: &Path,
        folder: &str,
    ) -> Result<()> {
        let mut labels = Variables::new();
        for (index, file) in container.label_file.iter().enumerate() {
            let field = path.key("label_file").item(index);
            let file = join(folder, file);
            if self.kind(&file).await.is_none() {
                return Err(not_found("label", &file).field(&field).into());
            }
            let (number, text) = self.open(&file, None).await?;
            self.room.take(env_file::size(&labels))?;
            let before = labels.clone();
            let lookup = |name: &str| self.room.value(before.get(name));
            let mut warnings = Vec::new();
            env_file::read(&text, number, &self.room, &lookup, &mut labels, &mut warnings)?;
            self.report(warnings)?;
        }
        for (name, value) in labels {
            container.labels.entry(name).or_insert(value);
        }
        Ok(())
    }

    async fn read_env_file(
        &self,
        file: &EnvFile,
        folder: &str,
        field: &Path,
        lookup: crate::template::Lookup<'_>,
        found: &mut Variables,
    ) -> Result<()> {
        let path = join(folder, &file.path);
        if self.kind(&path).await.is_none() {
            if !file.required.0 {
                return Ok(());
            }
            return Err(not_found("env", &path).field(field).into());
        }
        let (number, text) = self.open(&path, None).await?;
        match file.format.as_str() {
            "" => {
                let mut warnings = Vec::new();
                let result =
                    env_file::read(&text, number, &self.room, lookup, found, &mut warnings);
                self.report(warnings)?;
                result
            }
            "raw" => env_file::read_raw(&text, number, lookup, found),
            format => {
                let message = format!("unsupported env_file format {format:?}");
                Err(Problem::error(message).field(field).into())
            }
        }
    }
}

fn not_found(kind: &str, file: &str) -> Problem {
    let message = format!("{kind} file {file} not found");
    let full = format!("{message}: stat {file}: no such file or directory");
    Problem::error(message).in_full(full)
}

/// The file with the profile, if this option of `security_opt` names one.
pub fn seccomp_file(option: &str) -> Option<&str> {
    let (name, file) = option.split_once('=').or_else(|| option.split_once(':'))?;
    (name == "seccomp" && !matches!(file, "unconfined" | "builtin")).then_some(file)
}
