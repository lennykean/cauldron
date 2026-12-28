//! Commands that the editor carries out: `code FILE`, for example. They send what they were called
//! with, show the answer, and end with its exit code. What a command means is up to the editor.

use std::collections::BTreeMap;
use std::env;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;

use serde::{Deserialize, Serialize};

use crate::sys::{self, Watch};

/// Where the link listens.
const SOCKET: &str = "CAULDRON_EDITOR";

/// The editor gets the variables that it has set itself, to recognize the terminal, for example.
/// The other name is how ssh says that it only wants a yes or no.
fn is_for_editor(name: &str) -> bool {
    name.starts_with("CAULDRON_") || name == "SSH_ASKPASS_PROMPT"
}

#[derive(Serialize)]
struct Question<'a> {
    command: &'a str,
    arguments: Vec<String>,
    folder: String,
    environment: BTreeMap<String, String>,
    /// Whether the command's input follows.
    input: bool,
}

/// One line of the answer.
#[derive(Default, Deserialize)]
#[serde(default)]
struct Answer {
    output: String,
    errors: String,
    exit: Option<i32>,
}

const USAGE: &str = "\
Usage: tell-editor [--quiet] [--input] COMMAND [ARGUMENT...]

Sends a command to the editor that this terminal belongs to, and shows its answer.

  --input   The command gets the standard input
  --quiet   Without an editor, do nothing and succeed";

/// For the hooks of agents, and for scripts.
pub fn tell(mut arguments: Vec<String>) -> i32 {
    let mut options = Options::default();
    while let Some(argument) = arguments.first() {
        match argument.as_str() {
            "--input" => options.has_input = true,
            "--quiet" => options.is_quiet = true,
            option if option.starts_with('-') => break,
            _ => {
                let command = arguments.remove(0);
                return run(&command, arguments, options);
            }
        }
        arguments.remove(0);
    }
    eprintln!("{USAGE}");
    2
}

#[derive(Clone, Copy, Default)]
pub struct Options {
    pub has_input: bool,
    /// Without an editor, nothing happens.
    pub is_quiet: bool,
}

pub fn run(command: &str, arguments: Vec<String>, options: Options) -> i32 {
    let Options { has_input, is_quiet } = options;
    let fail = |reason: &str| {
        if is_quiet {
            return 0;
        }
        eprintln!("{command}: {reason}");
        1
    };
    let Some(path) = env::var_os(SOCKET).filter(|path| !path.is_empty()) else {
        return fail("this terminal does not belong to an editor");
    };
    let Ok(mut socket) = UnixStream::connect(path) else {
        return fail("the editor of this terminal does not answer");
    };
    let folder = env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
    let environment = env::vars_os()
        .map(|(name, value)| {
            (name.to_string_lossy().into_owned(), value.to_string_lossy().into_owned())
        })
        .filter(|(name, _)| is_for_editor(name))
        .collect();
    let question = Question { command, arguments, folder, environment, input: has_input };
    let mut line = serde_json::to_vec(&question).expect("our own structure can be written");
    line.push(b'\n');
    match socket.write_all(&line).and_then(|()| converse(&mut socket, has_input)) {
        Ok(Some(code)) => code,
        Ok(None) | Err(_) => fail("the editor has not finished this"),
    }
}

/// Returns the exit code, or nothing if the connection ended before.
fn converse(socket: &mut UnixStream, mut has_input: bool) -> io::Result<Option<i32>> {
    let mut buffer = vec![0; 64 << 10];
    let mut rest = Vec::new();
    loop {
        let watches = [
            Watch { file: socket.as_raw_fd(), read: true, write: false },
            Watch { file: io::stdin().as_raw_fd(), read: true, write: false },
        ];
        let ready = sys::wait(&watches[..1 + usize::from(has_input)], None);
        if has_input && ready[1].read {
            match sys::read(io::stdin().as_raw_fd(), &mut buffer).unwrap_or(0) {
                0 => {
                    has_input = false;
                    socket.shutdown(Shutdown::Write)?;
                }
                count => socket.write_all(&buffer[..count])?,
            }
        }
        if !ready[0].read {
            continue;
        }
        let count = socket.read(&mut buffer)?;
        if count == 0 {
            return Ok(None);
        }
        rest.extend_from_slice(&buffer[..count]);
        while let Some(end) = rest.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = rest.drain(..=end).collect();
            let answer: Answer = serde_json::from_slice(&line)?;
            // Nobody may read this any more.
            let _ = io::stderr().write_all(answer.errors.as_bytes());
            let _ = io::stdout().write_all(answer.output.as_bytes());
            let _ = io::stdout().flush();
            if answer.exit.is_some() {
                return Ok(answer.exit);
            }
        }
    }
}
