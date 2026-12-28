//! Files that go to the engine, and files that come from there.

use crate::failure::{Failure, Result};
use crate::http::Response;
use crate::output;
use crate::sys::{self, INPUT, OUTPUT};
use std::fs::File;
use std::io::{Read, Write};
use std::path::PathBuf;

/// The file with this path, or the standard input if it is empty.
pub fn open(path: &str) -> Result<Box<dyn Read>> {
    Ok(match path {
        "" => Box::new(File::from(sys::duplicate(INPUT)?)),
        path => Box::new(File::open(path).map_err(|error| {
            Failure::new(format!("open {path}: {}", crate::engine::describe(&error)))
        })?),
    })
}

/// Where an archive goes: a file, or the standard output.
pub struct Target {
    file: Option<(File, PathBuf, PathBuf)>,
    complete: bool,
}

impl Target {
    /// An empty path means the standard output. Nobody wants an archive on the terminal. `failed`
    /// stands in front of all other problems.
    pub fn open(path: &str, failed: &str) -> Result<Target> {
        if path.is_empty() {
            if sys::is_terminal(OUTPUT) {
                return Err(
                    "cowardly refusing to save to a terminal. Use the -o flag or redirect".into()
                );
            }
            return Ok(Target { file: None, complete: false });
        }
        let explained = |problem: Failure| problem.map_message(|text| format!("{failed}{text}"));
        Target::file(path).map_err(explained)
    }

    fn file(path: &str) -> Result<Target> {
        let path = PathBuf::from(path);
        let shown = path.display();
        let folder = match path.parent() {
            Some(folder) if !folder.as_os_str().is_empty() => folder,
            _ => std::path::Path::new("."),
        };
        if path.is_dir() {
            return Err(format!("cannot write to a directory: {shown}").into());
        }
        if !folder.is_dir() {
            let folder = folder.display();
            return Err(
                format!("invalid output path: stat {folder}: no such file or directory").into()
            );
        }
        // The file gets its name at the end, so that nobody finds half of an archive.
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let new = folder.join(format!(".tmp-{name}{}", std::process::id()));
        let file = private_file(&new).map_err(|error| {
            Failure::new(format!("open {shown}: {}", crate::engine::describe(&error)))
        })?;
        Ok(Target { file: Some((file, new, path)), complete: false })
    }

    /// Writes the whole answer.
    pub fn take(&mut self, mut answer: Response) -> Result {
        while let Some(data) = answer.read()? {
            match &mut self.file {
                Some((file, ..)) => file.write_all(&data)?,
                None => output::write(OUTPUT, &data),
            }
        }
        if let Some((_, new, path)) = &self.file {
            std::fs::rename(new, path)?;
        }
        self.complete = true;
        Ok(())
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        if let Some((_, new, _)) = self.file.as_ref().filter(|_| !self.complete) {
            let _ = std::fs::remove_file(new);
        }
    }
}

/// A new file that only the user can read.
pub fn private_file(path: &std::path::Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)
}
