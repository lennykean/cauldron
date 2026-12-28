//! The programs that the stand-in runtime imitates.

use crate::git;
use crate::pipe::Pipe;
use crate::runtime::Running;
use crate::shell::{self, Command, Part, Script, Then, Word};
use futures::future::{Either, LocalBoxFuture, join_all, select};
use md5::{Digest, Md5};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_core::host::{Clock, Stream};

/// Where a program reads from, and where it writes to.
#[derive(Clone)]
pub(crate) struct Io {
    pub input: Rc<Pipe<Vec<u8>>>,
    pub output: Sink,
    pub errors: Sink,
}

#[derive(Clone)]
pub(crate) enum Sink {
    /// To the engine.
    Out(Stream),
    /// To the next program.
    Pipe(Rc<Pipe<Vec<u8>>>),
}

/// Whether a path or a name stands for one of the programs below.
pub(crate) fn exists(program: &str) -> bool {
    let name = program.rsplit_once('/').map_or(program, |(folder, name)| {
        if ["/bin", "/usr/bin", "/sbin", "/usr/sbin"].contains(&folder) { name } else { "" }
    });
    [
        "sh", "echo", "printf", "cat", "sleep", "true", "false", "test", "[", "touch", "rm",
        "md5sum", "yes", "head", "tail", "stty", "pwd", "env", "hostname", "ls", "tee", "mkdir",
        "git", "npm",
    ]
    .contains(&name)
}

/// Runs a program to its end, and returns its exit code.
pub(crate) async fn run<C: Clock + 'static>(
    running: Rc<Running<C>>,
    args: Vec<String>,
    io: Io,
) -> i32 {
    let environment = running.program.env.iter().filter_map(|entry| entry.split_once('='));
    let shell = Shell {
        variables: RefCell::new(
            environment.map(|(name, value)| (name.into(), value.into())).collect(),
        ),
        status: Cell::new(0),
        running,
    };
    match shell.program(&args, &io).await {
        Flow::Next(status) | Flow::Exit(status) => status,
    }
}

/// A shell, or any other program. Those only use the part that runs a single command.
struct Shell<C> {
    running: Rc<Running<C>>,
    variables: RefCell<BTreeMap<String, String>>,
    status: Cell<i32>,
}

enum Flow {
    /// The command has ended with this status.
    Next(i32),
    /// The whole shell ends.
    Exit(i32),
}

impl<C: Clock + 'static> Shell<C> {
    fn script<'a>(&'a self, script: &'a Script, io: &'a Io) -> LocalBoxFuture<'a, Flow> {
        Box::pin(async move {
            let mut runs = true;
            for (pipeline, then) in script {
                if runs {
                    if let Flow::Exit(status) = self.pipeline(pipeline, io).await {
                        return Flow::Exit(status);
                    }
                    if let Some(status) = self.handle_signals(io).await {
                        return Flow::Exit(status);
                    }
                }
                runs = match then {
                    Then::Always => true,
                    Then::IfOk => self.status.get() == 0,
                    Then::IfFailed => self.status.get() != 0,
                };
            }
            Flow::Next(self.status.get())
        })
    }

    /// As in a real shell, handlers run between two commands.
    async fn handle_signals(&self, io: &Io) -> Option<i32> {
        loop {
            let handler = self.running.next_handler()?;
            let script = shell::parse(&handler).unwrap_or_default();
            if let Flow::Exit(status) = self.script(&script, io).await {
                return Some(status);
            }
        }
    }

    async fn pipeline(&self, pipeline: &[Command], io: &Io) -> Flow {
        if let [command] = pipeline {
            return self.command(command, io).await;
        }
        let mut input = io.input.clone();
        let mut parts = Vec::new();
        for (at, command) in pipeline.iter().enumerate() {
            let next = Pipe::new();
            let is_last = at + 1 == pipeline.len();
            let output = if is_last { io.output.clone() } else { Sink::Pipe(next.clone()) };
            let part = Io { input, output, errors: io.errors.clone() };
            input = next;
            parts.push(async move {
                let status = match self.command(command, &part).await {
                    Flow::Next(status) | Flow::Exit(status) => status,
                };
                // The programs on both sides notice that this one is gone.
                if at > 0 {
                    part.input.abandon();
                }
                if let Sink::Pipe(pipe) = &part.output {
                    pipe.end();
                }
                status
            });
        }
        let status = join_all(parts).await.pop().unwrap_or_default();
        self.status.set(status);
        Flow::Next(status)
    }

    async fn command(&self, command: &Command, io: &Io) -> Flow {
        let flow = match command {
            Command::Simple { words, to_stderr } => {
                let words: Vec<String> = words.iter().map(|word| self.expand(word)).collect();
                let mut io = io.clone();
                if *to_stderr {
                    io.output = io.errors.clone();
                }
                self.program(&words, &io).await
            }
            Command::While { condition, body } => loop {
                match self.script(condition, io).await {
                    Flow::Next(0) => {}
                    Flow::Next(_) => break Flow::Next(0),
                    exit => break exit,
                }
                if let Flow::Exit(status) = self.script(body, io).await {
                    break Flow::Exit(status);
                }
                // A loop must not keep everybody else from running.
                self.running.clock.sleep(Duration::ZERO).await;
            },
            Command::If { condition, then, otherwise } => match self.script(condition, io).await {
                Flow::Next(0) => self.script(then, io).await,
                Flow::Next(_) => self.script(otherwise, io).await,
                exit => exit,
            },
        };
        if let Flow::Next(status) = flow {
            self.status.set(status);
        }
        flow
    }

    fn expand(&self, word: &Word) -> String {
        let parts = word.iter().map(|part| match part {
            Part::Text(text) => text.clone(),
            Part::Variable(name) if name == "?" => self.status.get().to_string(),
            Part::Variable(name) => self.variables.borrow().get(name).cloned().unwrap_or_default(),
        });
        parts.collect()
    }

    fn program<'a>(&'a self, words: &'a [String], io: &'a Io) -> LocalBoxFuture<'a, Flow> {
        Box::pin(async move {
            let args: Vec<&str> = words.iter().map(String::as_str).collect();
            let name = args[0].rsplit('/').next().unwrap_or_default();
            let files_at = |path: &str| self.running.container.files_at(path);
            let now = || self.running.clock.now().0 as i64;
            let status = match (name, &args[1..]) {
                // The script of a dev container's feature.
                ("sh", ["/tmp/install/feature", name]) if name.contains("broken") => {
                    self.write(&io.errors, b"This system is too new\n".to_vec()).await;
                    3
                }
                ("sh", rest) => return self.shell(rest, io).await,
                // All programs are a part of this shell, so it ends together with the next one.
                ("exec", [_, ..]) => {
                    return match self.program(&words[1..], io).await {
                        Flow::Next(status) | Flow::Exit(status) => Flow::Exit(status),
                    };
                }
                ("exit", []) => return Flow::Exit(self.status.get()),
                ("exit", [status, ..]) => return Flow::Exit(status.parse().unwrap_or(2)),
                ("trap", [script, signals @ ..]) => {
                    for signal in signals {
                        self.running.set_handler(signal, script);
                    }
                    0
                }
                ("read", names) => match self.line(io).await {
                    None => 1,
                    Some(line) => {
                        if let Some(name) = names.first() {
                            self.variables.borrow_mut().insert(name.to_string(), line);
                        }
                        0
                    }
                },
                ("true", _) => 0,
                ("false", _) => 1,
                ("echo", rest) => {
                    let (rest, end) =
                        if rest.first() == Some(&"-n") { (&rest[1..], "") } else { (rest, "\n") };
                    self.print(io, &(rest.join(" ") + end)).await;
                    0
                }
                ("printf", [text, ..]) => {
                    self.print(io, text).await;
                    0
                }
                ("export", assignments) => {
                    for assignment in assignments {
                        if let Some((name, value)) = assignment.split_once('=') {
                            self.variables.borrow_mut().insert(name.into(), value.into());
                        }
                    }
                    0
                }
                ("pwd", _) => {
                    self.print(io, &format!("{}\n", self.running.program.working_dir)).await;
                    0
                }
                ("env", _) => {
                    self.print(io, &(self.running.program.env.join("\n") + "\n")).await;
                    0
                }
                ("hostname", _) => {
                    self.print(io, &format!("{}\n", self.running.container.hostname)).await;
                    0
                }
                ("sleep", [seconds]) => match seconds.parse::<f64>() {
                    Ok(seconds) if seconds >= 0.0 => {
                        self.running.clock.sleep(Duration::from_secs_f64(seconds)).await;
                        0
                    }
                    _ => 1,
                },
                ("cat", []) => {
                    while let Some(data) = io.input.read().await {
                        if !self.write(&io.output, data).await {
                            break;
                        }
                    }
                    0
                }
                ("cat", paths) => {
                    let mut status = 0;
                    for path in paths {
                        if *path == "/proc/self/environ" {
                            let mut bytes = Vec::new();
                            for (name, value) in self.variables.borrow().iter() {
                                bytes.extend_from_slice(name.as_bytes());
                                bytes.push(b'=');
                                bytes.extend_from_slice(value.as_bytes());
                                bytes.push(0);
                            }
                            self.write(&io.output, bytes).await;
                            continue;
                        }
                        let (files, inside) = files_at(path);
                        let contents = files.borrow().read(&inside);
                        match contents {
                            Some(contents) => {
                                self.write(&io.output, contents.to_vec()).await;
                            }
                            None => {
                                let text = format!(
                                    "cat: can't open '{path}': No such file or directory\n"
                                );
                                self.write(&io.errors, text.into_bytes()).await;
                                status = 1;
                            }
                        }
                    }
                    status
                }
                ("md5sum", []) => {
                    let mut hash = Md5::new();
                    while let Some(data) = io.input.read().await {
                        hash.update(&data);
                    }
                    let digest: String =
                        hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect();
                    self.print(io, &format!("{digest}  -\n")).await;
                    0
                }
                ("yes", words) => {
                    let line = if words.is_empty() { "y".into() } else { words.join(" ") } + "\n";
                    let block = line.repeat(8192 / line.len() + 1).into_bytes();
                    while self.write(&io.output, block.clone()).await {}
                    1
                }
                ("head", ["-c", count]) => {
                    let mut left = count.parse().unwrap_or(0);
                    while left > 0 {
                        let Some(mut data) = io.input.read().await else { break };
                        data.truncate(left);
                        left -= data.len();
                        self.write(&io.output, data).await;
                    }
                    0
                }
                // The usual way to use up all memory.
                ("tail", ["/dev/zero"]) => {
                    self.running.run_out_of_memory();
                    futures::future::pending().await
                }
                ("stty", ["size"]) => {
                    if self.running.program.terminal.is_none() {
                        self.write(&io.errors, b"stty: standard input\n".to_vec()).await;
                        1
                    } else {
                        let size = self.running.size.get();
                        self.print(io, &format!("{} {}\n", size.height, size.width)).await;
                        0
                    }
                }
                ("test", ["-f" | "-e", path]) | ("[", ["-f" | "-e", path, "]"]) => {
                    let (files, path) = files_at(path);
                    i32::from(!files.borrow().has(&path))
                }
                ("test", ["-z", text]) | ("[", ["-z", text, "]"]) => i32::from(!text.is_empty()),
                ("test", ["-d", path]) => {
                    let here = self.running.program.working_dir.trim_end_matches('/');
                    let whole = if path.starts_with('/') { "" } else { here };
                    let (files, path) = files_at(&format!("{whole}/{path}"));
                    // An empty folder does not count here.
                    i32::from(files.borrow().list(&path).is_empty())
                }
                ("test", ["-x", path]) | ("[", ["-x", path, "]"]) => i32::from(!exists(path)),
                ("touch", paths) => {
                    for path in paths {
                        let (files, path) = files_at(path);
                        files.borrow_mut().touch(&path, now());
                    }
                    0
                }
                ("mkdir", ["-p", paths @ ..] | paths) => {
                    for path in paths {
                        let (files, path) = files_at(path);
                        files.borrow_mut().make_folders(&format!("{path}/"), now());
                    }
                    0
                }
                ("ls", paths) => {
                    let folder = self.running.program.working_dir.as_str();
                    let (files, path) = files_at(paths.first().unwrap_or(&folder));
                    let names = files.borrow().list(&path);
                    let lines: String = names.iter().map(|name| format!("{name}\n")).collect();
                    self.print(io, &lines).await;
                    0
                }
                // The only way to write something here: `echo text | tee /file`.
                ("tee", ["-a", path] | [path]) => {
                    let (files, path) = files_at(path);
                    let before = files.borrow().read(&path).filter(|_| args[1] == "-a");
                    let mut all = before.map(|before| before.to_vec()).unwrap_or_default();
                    while let Some(data) = io.input.read().await {
                        all.extend(&data);
                        self.write(&io.output, data).await;
                    }
                    files.borrow_mut().write(&path, all, now());
                    0
                }
                ("git", args) => self.git(args, io).await,
                ("npm", args) => self.npm(args, io).await,
                ("rm", ["-rf" | "-r" | "-f", paths @ ..] | paths) => {
                    for path in paths {
                        let (files, path) = files_at(path);
                        files.borrow_mut().remove(&path);
                    }
                    0
                }
                _ => {
                    let text = format!("sh: {}: not found\n", args[0]);
                    self.write(&io.errors, text.into_bytes()).await;
                    127
                }
            };
            Flow::Next(status)
        })
    }

    /// Only clones.
    async fn git(&self, args: &[&str], io: &Io) -> i32 {
        let Some(at) = args.iter().position(|arg| *arg == "clone") else { return 0 };
        let clone = git::clone(&args[at..], &self.running.program.env);
        for (pause, line) in clone.lines {
            self.running.clock.sleep(pause).await;
            self.write(&io.errors, line.into_bytes()).await;
        }
        let folder = self.running.program.working_dir.trim_end_matches('/');
        for (path, contents) in clone.files {
            let (files, path) = self.running.container.files_at(&format!("{folder}/{path}"));
            let now = self.running.clock.now().0 as i64;
            files.borrow_mut().make_folders(&path, now);
            files.borrow_mut().write(&path, contents.into_bytes(), now);
        }
        clone.code
    }

    /// Installs packages in the working directory, unless the project is called `broken`.
    async fn npm(&self, args: &[&str], io: &Io) -> i32 {
        let folder = self.running.program.working_dir.trim_end_matches('/');
        let (files, path) = self.running.container.files_at(&format!("{folder}/package.json"));
        let project = files.borrow().read(&path).map(|text| text.to_vec()).unwrap_or_default();
        if !matches!(args, ["ci" | "install"]) || project.is_empty() {
            self.write(&io.errors, b"npm error code ENOENT\n".to_vec()).await;
            return 254;
        }
        self.running.clock.sleep(Duration::from_secs(2)).await;
        if String::from_utf8_lossy(&project).contains("\"broken\"") {
            self.write(&io.errors, b"npm error code E404\nnpm error 404 left-pad\n".to_vec()).await;
            return 1;
        }
        let (files, path) = self.running.container.files_at(&format!("{folder}/node_modules/a.js"));
        let now = self.running.clock.now().0 as i64;
        files.borrow_mut().make_folders(&path, now);
        files.borrow_mut().write(&path, Vec::new(), now);
        self.print(io, "\nadded 3 packages in 2s\n").await;
        0
    }

    /// Another shell. For the caller, it is a program like any other.
    async fn shell(&self, mut args: &[&str], io: &Io) -> Flow {
        let mut is_login = false;
        while let Some((first, rest)) = args.split_first() {
            match *first {
                "-l" => is_login = true,
                "-i" => {}
                "-il" | "-li" => is_login = true,
                _ => break,
            }
            args = rest;
        }
        if is_login {
            let home =
                self.variables.borrow().get("HOME").cloned().unwrap_or_else(|| "/root".into());
            let profile = format!("{}/.profile", home.trim_end_matches('/'));
            let (files, inside) = self.running.container.files_at(&profile);
            let contents = files.borrow().read(&inside).map(|bytes| bytes.to_vec());
            if let Some(bytes) = contents
                && let Ok(script) = shell::parse(&String::from_utf8_lossy(&bytes))
                && let Flow::Exit(status) = self.script(&script, io).await
            {
                return Flow::Next(status);
            }
        }
        let status = match args {
            ["-c", text, ..] => match shell::parse(text) {
                Ok(script) => self.script(&script, io).await,
                Err(error) => {
                    self.write(&io.errors, format!("sh: {error}\n").into_bytes()).await;
                    Flow::Next(2)
                }
            },
            _ => self.interactive(io).await,
        };
        match status {
            Flow::Next(status) | Flow::Exit(status) => Flow::Next(status),
        }
    }

    /// Reads commands from its input, line by line.
    async fn interactive(&self, io: &Io) -> Flow {
        let has_terminal = self.running.program.terminal.is_some();
        loop {
            if has_terminal {
                self.write(&io.output, b"/ # ".to_vec()).await;
            }
            let Some(line) = self.line(io).await else { return Flow::Next(self.status.get()) };
            let script = match shell::parse(&line) {
                Ok(script) => script,
                Err(error) => {
                    self.write(&io.errors, format!("sh: {error}\n").into_bytes()).await;
                    continue;
                }
            };
            // Ctrl-C ends the command, but not the shell.
            let commands = pin!(self.script(&script, io));
            match select(commands, pin!(self.running.interrupted())).await {
                Either::Left((Flow::Exit(status), _)) => return Flow::Exit(status),
                Either::Left(_) => {}
                Either::Right(_) => self.status.set(130),
            }
        }
    }

    /// Reads one line, without its end. Returns `None` at the end of the input.
    async fn line(&self, io: &Io) -> Option<String> {
        let mut line = Vec::new();
        while let Some(data) = io.input.read().await {
            if let Some(end) = data.iter().position(|byte| *byte == b'\n') {
                line.extend_from_slice(&data[..end]);
                let rest = data[end + 1..].to_vec();
                if !rest.is_empty() {
                    let length = rest.len();
                    io.input.unread(rest, length);
                }
                return Some(String::from_utf8_lossy(&line).into_owned());
            }
            line.extend(data);
        }
        (!line.is_empty()).then(|| String::from_utf8_lossy(&line).into_owned())
    }

    async fn print(&self, io: &Io, text: &str) {
        self.write(&io.output, text.as_bytes().to_vec()).await;
    }

    /// Returns false if nobody reads the output any more.
    async fn write(&self, sink: &Sink, data: Vec<u8>) -> bool {
        if data.is_empty() {
            return true;
        }
        match sink {
            Sink::Out(stream) => self.running.write(*stream, data).await,
            Sink::Pipe(pipe) => {
                let bytes = data.len();
                pipe.write(data, bytes).await
            }
        }
    }
}
