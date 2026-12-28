//! Programs that the editor starts.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};

use serde::{Deserialize, Serialize};

use crate::sys;

#[derive(Deserialize)]
pub struct Run {
    /// The program and its arguments.
    pub run: Vec<String>,
    /// Otherwise the folder that the link was started in.
    pub folder: Option<PathBuf>,
    /// Added to the variables that the link has. Null takes one away.
    #[serde(default)]
    pub environment: BTreeMap<String, Option<String>>,
    /// Whether input follows. Otherwise it is empty.
    #[serde(default)]
    pub input: bool,
}

/// How something has ended.
#[derive(Default, Serialize, Debug)]
pub struct Outcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
    /// The name of the error, if it could not begin or broke.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The file or folder that is the reason.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
}

impl Outcome {
    pub fn failed(error: &io::Error, path: Option<PathBuf>) -> Outcome {
        Outcome { error: Some(error_name(error)), path, ..Outcome::default() }
    }

    pub fn ended(status: ExitStatus) -> Outcome {
        let signal = status.signal().map(signal_name);
        Outcome { exit: status.code(), signal, ..Outcome::default() }
    }
}

pub fn start(order: &Run) -> Result<Child, Outcome> {
    let error = |kind: i32, path: &Path| {
        Outcome::failed(&io::Error::from_raw_os_error(kind), Some(path.to_owned()))
    };
    let folder = match &order.folder {
        Some(folder) => folder.clone(),
        None => std::env::current_dir().map_err(|error| Outcome::failed(&error, None))?,
    };
    match fs::metadata(&folder) {
        Ok(info) if !info.is_dir() => return Err(error(libc::ENOTDIR, &folder)),
        Ok(_) => {}
        Err(problem) => return Err(Outcome::failed(&problem, Some(folder))),
    }
    let name = order.run.first().ok_or_else(|| error(libc::ENOENT, Path::new("")))?;
    // The new program looks for others with its own variables, so it is found with them, too.
    let path = match order.environment.get("PATH") {
        Some(path) => path.clone(),
        None => std::env::var("PATH").ok(),
    };
    let program = find(name, path.as_deref().unwrap_or("/usr/bin:/bin"), &folder)
        .map_err(|number| error(number, Path::new(name)))?;

    let mut command = Command::new(program);
    command.arg0(name).args(&order.run[1..]).current_dir(&folder);
    for (name, value) in &order.environment {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
    command.stdin(if order.input { Stdio::piped() } else { Stdio::null() });
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own, so that signals reach what it starts.
    command.process_group(0);
    command.spawn().map_err(|error| Outcome::failed(&error, Some(name.into())))
}

/// Looks for a program as a shell does, or returns the number of the error.
fn find(name: &str, path: &str, folder: &Path) -> Result<PathBuf, i32> {
    let candidates: Vec<PathBuf> = if name.contains('/') {
        vec![folder.join(name)]
    } else {
        // An empty entry means the current folder.
        path.split(':').map(|entry| folder.join(entry).join(name)).collect()
    };
    let mut problem = libc::ENOENT;
    for candidate in candidates {
        match fs::metadata(&candidate) {
            Ok(info) if info.is_file() && sys::may_run(&candidate) => return Ok(candidate),
            Ok(_) => problem = libc::EACCES,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => problem = libc::EACCES,
            Err(_) => {}
        }
    }
    Err(problem)
}

const SIGNALS: &[(i32, &str)] = &[
    (libc::SIGHUP, "SIGHUP"),
    (libc::SIGINT, "SIGINT"),
    (libc::SIGQUIT, "SIGQUIT"),
    (libc::SIGILL, "SIGILL"),
    (libc::SIGTRAP, "SIGTRAP"),
    (libc::SIGABRT, "SIGABRT"),
    (libc::SIGBUS, "SIGBUS"),
    (libc::SIGFPE, "SIGFPE"),
    (libc::SIGKILL, "SIGKILL"),
    (libc::SIGUSR1, "SIGUSR1"),
    (libc::SIGSEGV, "SIGSEGV"),
    (libc::SIGUSR2, "SIGUSR2"),
    (libc::SIGPIPE, "SIGPIPE"),
    (libc::SIGALRM, "SIGALRM"),
    (libc::SIGTERM, "SIGTERM"),
    (libc::SIGCONT, "SIGCONT"),
    (libc::SIGSTOP, "SIGSTOP"),
    (libc::SIGXCPU, "SIGXCPU"),
    (libc::SIGXFSZ, "SIGXFSZ"),
    (libc::SIGSYS, "SIGSYS"),
];

fn signal_name(number: i32) -> String {
    let known = SIGNALS.iter().find(|(other, _)| *other == number);
    known.map_or_else(|| format!("SIG{number}"), |(_, name)| name.to_string())
}

pub fn signal_number(name: &str) -> Option<i32> {
    SIGNALS.iter().find(|(_, other)| *other == name).map(|(number, _)| *number)
}

const ERRORS: &[(i32, &str)] = &[
    (libc::EPERM, "EPERM"),
    (libc::ENOENT, "ENOENT"),
    (libc::EIO, "EIO"),
    (libc::E2BIG, "E2BIG"),
    (libc::ENOEXEC, "ENOEXEC"),
    (libc::EAGAIN, "EAGAIN"),
    (libc::ENOMEM, "ENOMEM"),
    (libc::EACCES, "EACCES"),
    (libc::ENOTDIR, "ENOTDIR"),
    (libc::EMFILE, "EMFILE"),
    (libc::EPIPE, "EPIPE"),
    (libc::ENAMETOOLONG, "ENAMETOOLONG"),
    (libc::ELOOP, "ELOOP"),
    (libc::ECONNRESET, "ECONNRESET"),
    (libc::ECONNREFUSED, "ECONNREFUSED"),
    (libc::EADDRINUSE, "EADDRINUSE"),
    (libc::ENETUNREACH, "ENETUNREACH"),
];

/// Names, because the numbers differ between systems.
fn error_name(error: &io::Error) -> String {
    // The standard library has given up itself, so there is no number.
    if error.kind() == io::ErrorKind::TimedOut {
        return "ETIMEDOUT".into();
    }
    let known = ERRORS.iter().find(|(number, _)| Some(*number) == error.raw_os_error());
    known.map_or_else(|| error.to_string(), |(_, name)| name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(run: &[&str]) -> Run {
        let run = run.iter().map(|text| text.to_string()).collect();
        Run { run, folder: Some("/".into()), environment: BTreeMap::new(), input: false }
    }

    fn problem(order: Run) -> (String, Option<PathBuf>) {
        let result = start(&order).expect_err("it should not start");
        (result.error.unwrap(), result.path)
    }

    #[test]
    fn programs_are_found_as_in_a_shell() {
        let output = start(&order(&["sh", "-c", "echo $0"])).unwrap().wait_with_output().unwrap();
        assert_eq!(output.stdout, b"sh\n");
        assert!(start(&order(&["bin/sh", "-c", ""])).unwrap().wait().unwrap().success());
        let mut elsewhere = order(&["sh"]);
        elsewhere.environment.insert("PATH".into(), Some("/etc:/dev".into()));
        assert_eq!(problem(elsewhere), ("ENOENT".into(), Some("sh".into())));
    }

    #[test]
    fn errors_say_what_is_missing() {
        assert_eq!(problem(order(&["no-such-program"])).0, "ENOENT");
        assert_eq!(problem(order(&["/etc/passwd"])), ("EACCES".into(), Some("/etc/passwd".into())));
        assert_eq!(problem(order(&["/etc"])).0, "EACCES");
        for (folder, name) in [("/no/such/folder", "ENOENT"), ("/etc/passwd", "ENOTDIR")] {
            let order = Run { folder: Some(folder.into()), ..order(&["sh"]) };
            assert_eq!(problem(order), (name.into(), Some(folder.into())));
        }
    }

    #[test]
    fn variables_are_added_and_taken_away() {
        let mut order = order(&["sh", "-c", "echo $ONE ${HOME-none}"]);
        order.environment.insert("ONE".into(), Some("1".into()));
        order.environment.insert("HOME".into(), None);
        let output = start(&order).unwrap().wait_with_output().unwrap();
        assert_eq!(output.stdout, b"1 none\n");
    }
}
