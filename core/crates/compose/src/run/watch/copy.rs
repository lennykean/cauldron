//! Brings changed files into the containers of a service.

use super::files::{Snapshot, inside, look};
use crate::docker::{Result, failure};
use crate::files::Files;
use crate::project::Project;
use crate::run::output::text;
use crate::run::report::Context;
use crate::run::state::Found;
use crate::run::subject::{Subject, Which};
use futures::future::{join_all, ready};
use futures::stream::{self, StreamExt};
use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::rc::Rc;
use wci_api::exec::ExecOptions;
use wci_api::files::{FileEntry, FileType};
use wci_core::RequestBody;
use wci_core::host::Bytes;
use wci_core::tar::{self, Entry, Kind};

/// Linux takes 2 MB of arguments for a program. This is far below.
const LONGEST_COMMAND: usize = 128 * 1024;

/// The files to copy, by their paths in the containers.
pub type Copies = BTreeMap<String, Source>;

#[derive(Clone, Debug)]
pub struct Source {
    /// Where the file is in the project.
    pub path: String,
    /// Nothing if it is gone. Then it goes in the containers, too.
    pub entry: Option<FileEntry>,
}

/// Copies files into all containers of a service. One that fails does not stop the others.
pub async fn copy(
    context: &Context,
    project: &Project,
    service: &str,
    files: &Rc<dyn Files>,
    copies: &Copies,
) -> Result<()> {
    let subject = Subject::new(context, project, &[]);
    let services = [service.to_string()];
    let containers = subject.containers(Which::WithoutOneOffs, true, &services).await?;
    let gone = copies.iter().filter(|(_, source)| source.entry.is_none());
    let commands = removals(gone.map(|(target, _)| target.as_str()));
    let present = with_linked_folders(files, copies).await?;
    let all = containers.iter().map(|container| async {
        let _slot = context.slot().await;
        let removed = remove(context, container, &commands).await;
        let removed = removed.map_err(|error| ("deleting paths in", error));
        let copied = write(context, container, files, &present).await;
        let copied = copied.map_err(|error| ("copying files to", error));
        let errors = [removed, copied].into_iter().filter_map(std::result::Result::err);
        let errors =
            errors.map(|(what, error)| format!("{what} {}: {}", container.id, error.message));
        errors.collect::<Vec<String>>()
    });
    let errors = join_all(all).await.concat();
    if errors.is_empty() { Ok(()) } else { Err(failure(errors.join("\n"))) }
}

/// The commands that remove files.
fn removals<'p>(paths: impl Iterator<Item = &'p str>) -> Vec<Vec<String>> {
    let mut commands: Vec<Vec<String>> = Vec::new();
    let mut length = 0;
    for path in paths {
        if commands.is_empty() || length + path.len() > LONGEST_COMMAND {
            commands.push(["rm", "-rf", "--"].map(String::from).into());
            length = 0;
        }
        length += path.len() + 1;
        commands.last_mut().expect("there is one").push(path.into());
    }
    commands
}

async fn remove(context: &Context, container: &Found, commands: &[Vec<String>]) -> Result<()> {
    let docker = &context.docker;
    for command in commands {
        let options = ExecOptions {
            cmd: Some(command.clone()),
            attach_stdout: true,
            attach_stderr: true,
            ..ExecOptions::default()
        };
        let exec = docker.create_exec(&container.id, &options).await?;
        let mut output = docker.start_exec(&exec, false).await?;
        let mut errors = Vec::new();
        while let Some(piece) = output.next().await {
            errors.extend(piece?.1);
        }
        let code = docker.exec(&exec).await?.exit_code.unwrap_or(0);
        if code != 0 {
            return Err(failure(format!("exit code {code}: {}", text(errors).trim_end())));
        }
    }
    Ok(())
}

/// The files that are there. A link to a folder becomes what is in the folder, because that is often
/// somewhere else.
async fn with_linked_folders(files: &Rc<dyn Files>, copies: &Copies) -> Result<Copies> {
    let mut found = Copies::new();
    for (target, source) in copies {
        let Some(entry) = &source.entry else { continue };
        if entry.target_type != Some(Some(FileType::Directory)) {
            found.insert(target.clone(), source.clone());
            continue;
        }
        let folder = std::slice::from_ref(&source.path);
        let inner: Snapshot = look(&**files, folder, |_| false)
            .await
            .map_err(|error| failure(format!("inspecting {:?}: {error}", source.path)))?;
        for (path, entry) in inner {
            let rest = inside(&source.path, &path).unwrap_or_default();
            let target = format!("{}/{rest}", target.trim_end_matches('/'));
            found.insert(target, Source { path, entry: Some(entry) });
        }
    }
    Ok(found)
}

async fn write(
    context: &Context,
    container: &Found,
    files: &Rc<dyn Files>,
    copies: &Copies,
) -> Result<()> {
    if copies.is_empty() {
        return Ok(());
    }
    let send = |archive: Bytes| {
        context.docker.write_archive(&container.id, "/", RequestBody::Stream(archive), true)
    };
    match send(archive(files, copies)).await {
        // A folder on the way is a link in the container. That works if the archive does not have the
        // folder itself.
        Err(error) if error.message.contains("cannot overwrite non-directory") => {
            send(archive(files, &without_folders(copies))).await
        }
        result => result,
    }
}

/// Without the folders that something else is in. They appear with it.
fn without_folders(copies: &Copies) -> Copies {
    let folders: BTreeSet<&str> =
        copies.keys().filter_map(|path| Some(path.rsplit_once('/')?.0)).collect();
    let is_needed = |(path, source): &(&String, &Source)| {
        let is_folder =
            source.entry.as_ref().is_some_and(|entry| entry.kind == FileType::Directory);
        !is_folder || !folders.contains(path.as_str())
    };
    let needed = copies.iter().filter(is_needed);
    needed.map(|(path, source)| (path.clone(), source.clone())).collect()
}

/// Reads one file after the other, when somebody wants it.
fn archive(files: &Rc<dyn Files>, copies: &Copies) -> Bytes {
    let files = files.clone();
    let pieces = stream::iter(copies.clone()).then(move |(target, source)| {
        let files = files.clone();
        async move { piece(&*files, &target, &source).await }
    });
    pieces.chain(stream::once(ready(Ok(tar::END.to_vec())))).boxed_local()
}

/// A file in the archive. Nothing if it has just gone.
async fn piece(files: &dyn Files, target: &str, source: &Source) -> Result<Vec<u8>, String> {
    let Some(entry) = &source.entry else { return Ok(Vec::new()) };
    let (kind, end) = match entry.kind {
        FileType::File => (Kind::File, ""),
        FileType::Directory => (Kind::Folder, "/"),
        FileType::Symlink => (Kind::Link, ""),
        // Nobody can copy these.
        FileType::Device | FileType::Pipe | FileType::Socket => return Ok(Vec::new()),
    };
    let data = match kind {
        Kind::File => match files.read(&source.path).await {
            Ok(data) => data,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(format!("archiving {:?}: {error}", source.path)),
        },
        _ => Vec::new(),
    };
    let header = Entry {
        path: format!("{}{end}", target.trim_start_matches('/')),
        kind,
        mode: entry.mode,
        uid: entry.user,
        gid: entry.group,
        // It can be longer or shorter by now.
        size: data.len() as u64,
        modified: entry.modified * 1_000_000,
        target: entry.target.clone().unwrap_or_default(),
        ..Entry::default()
    };
    let mut bytes = tar::header(&header);
    bytes.extend(&data);
    bytes.extend(tar::fill_up(header.size));
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::super::files::tests::Texts;
    use super::*;
    use futures::executor::block_on;

    #[test]
    fn splits_long_commands() {
        assert!(removals([].into_iter()).is_empty());
        assert_eq!(removals(["/a", "/-b"].into_iter()), [["rm", "-rf", "--", "/a", "/-b"]]);
        let long = "/x".repeat(LONGEST_COMMAND / 4);
        let commands = removals([long.as_str(); 3].into_iter());
        assert_eq!(commands.iter().map(Vec::len).collect::<Vec<_>>(), [4, 4, 4]);
    }

    /// Everything in the folder `/p`, as it comes into `/app`.
    fn copies(files: &Texts) -> Copies {
        let found = block_on(look(files, &["/p".into()], |_| false)).unwrap();
        let copies = found.into_iter().map(|(path, entry)| {
            (path.replacen("/p", "/app", 1), Source { path, entry: Some(entry) })
        });
        copies.collect()
    }

    fn names(files: &Texts, copies: &Copies) -> Vec<(String, u64)> {
        let files: Rc<dyn Files> = Rc::new(files.clone());
        block_on(async {
            let mut reader = tar::Reader::new(archive(&files, copies));
            let mut names = Vec::new();
            while let Some(entry) = reader.next().await.unwrap() {
                names.push((entry.path, entry.size));
            }
            names
        })
    }

    #[test]
    fn writes_an_archive() {
        let mut files = Texts::new(&[("/p/a", "text"), ("/p/b/c", ""), ("/p/gone", "")]);
        let all = copies(&files);
        files.0.remove("/p/gone");
        let found = |path: &str, size| (path.to_string(), size);
        assert_eq!(
            names(&files, &all),
            [found("app/a", 4), found("app/b/", 0), found("app/b/c", 0)]
        );
        assert_eq!(names(&files, &without_folders(&all)), [found("app/a", 4), found("app/b/c", 0)]);
    }
}
