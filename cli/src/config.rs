//! The file `config.json` of Docker's client: logins, and what the user likes tables to look like.

use crate::failure::{Failure, Result};
use crate::json::{Get, Json, json};
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Config {
    path: PathBuf,
    /// Always an object.
    pub content: Json,
}

/// `~/.docker`
pub fn default_folder() -> String {
    match std::env::var("DOCKER_CONFIG") {
        Ok(folder) if !folder.is_empty() => folder,
        _ => std::env::var("HOME").unwrap_or_default() + "/.docker",
    }
}

impl Config {
    /// A file that is missing is empty. One that cannot be read is reported and not used.
    pub fn load(folder: &str) -> Config {
        let path = PathBuf::from(folder).join("config.json");
        let content = match std::fs::read(&path) {
            Ok(data) => match serde_json::from_slice(&data) {
                Ok(content @ Json::Object(_)) => content,
                Ok(_) => json!({}),
                Err(error) => {
                    let path = path.display();
                    crate::output::note(format!(
                        "WARNING: Error parsing config file ({path}): {error}"
                    ));
                    json!({})
                }
            },
            Err(_) => json!({}),
        };
        Config { path, content }
    }

    #[cfg(test)]
    pub fn with(content: Json) -> Config {
        Config { path: PathBuf::new(), content }
    }

    /// For example `psFormat`.
    pub fn text(&self, name: &str) -> &str {
        self.content.text(name)
    }

    pub fn path(&self) -> String {
        self.path.display().to_string()
    }

    /// Other programs may read the file at any time, so it is replaced as a whole. It can contain
    /// passwords, so nobody else may read it.
    pub fn save(&self) -> Result {
        use std::io::Write;
        use std::os::unix::fs::DirBuilderExt;
        let folder = self.path.parent().unwrap_or(&self.path);
        let write = || -> std::io::Result<()> {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
            let new = folder.join(format!("config.json{}", std::process::id()));
            let mut file = crate::files::private_file(&new)?;
            let text = crate::json::indented(&self.content.to_string(), "\t");
            file.write_all(text.as_bytes())?;
            std::fs::rename(new, &self.path)
        };
        write().map_err(|error| Failure::new(format!("Error saving credentials: {error}")))
    }
}
