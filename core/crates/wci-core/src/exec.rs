//! Runs other programs in a container that is already running.

use crate::api::{ApiError, Response, Result};
use crate::attach::{Detach, Session, frame};
use crate::container::{Container, Phase};
use crate::engine::ProcessOf;
use crate::host::{Exit, Output, Process, Program, Runtime, Stream, TerminalSize};
use crate::lifecycle::{exit_code_of, start_error};
use crate::query::Query;
use crate::running::{KeptProgram, Running};
use crate::terminals::{KeptTerminal, Terminal};
use crate::watch::Watch;
use crate::{Engine, Host, Time, options};
use futures::channel::mpsc;
use futures::stream::{self, StreamExt};
use futures::{SinkExt, future};
use serde::{Deserialize, Serialize};
use std::cell::{OnceCell, RefCell};
use std::rc::Rc;
use std::time::Duration;
use wci_api::exec::{ExecDetails, ExecOptions, ProcessConfig, StartExec};
use wci_api::{Created, signals};

/// How long clients can ask for the exit code of a program that has ended.
const KEPT: Duration = Duration::from_secs(5 * 60);
/// How long the requests for all programs can be together, in bytes. Those that nobody starts are
/// there for as long as the engine.
const LONGEST: usize = 32 << 20;

pub(crate) struct Exec<H: Host> {
    pub id: String,
    pub container: Rc<Container<H>>,
    options: ExecOptions,
    /// How long the request for it was, in bytes.
    length: usize,
    state: RefCell<State>,
    process: RefCell<Option<Rc<ProcessOf<H>>>>,
    /// Another phase has begun.
    pub changed: Watch,
    /// For a program that goes on when its client leaves, and shows the next one what was there.
    pub terminal: OnceCell<Rc<Terminal>>,
}

#[derive(Default)]
struct State {
    phase: ExecPhase,
    exit_code: Option<i32>,
    pid: u32,
    finished: Time,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ExecPhase {
    #[default]
    Created,
    /// The runtime is starting it.
    Starting,
    Running,
    Finished,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptExec {
    pub id: String,
    pub container: String,
    pub options: ExecOptions,
    pub length: usize,
    pub phase: ExecPhase,
    pub exit_code: Option<i32>,
    pub pid: u32,
    pub finished: Time,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<KeptProgram>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<KeptTerminal>,
}

impl<H: Host> Exec<H> {
    pub(crate) fn snapshot(&self) -> KeptExec {
        let state = self.state.borrow();
        let program = self.process.borrow().as_ref().map(|process| KeptProgram::new(process));
        let terminal = self.terminal.get().map(|terminal| terminal.snapshot());
        KeptExec {
            id: self.id.clone(),
            container: self.container.id.clone(),
            options: self.options.clone(),
            length: self.length,
            phase: state.phase,
            exit_code: state.exit_code,
            pid: state.pid,
            finished: state.finished,
            program,
            terminal,
        }
    }

    pub(crate) fn restore(kept: KeptExec, container: Rc<Container<H>>) -> Rc<Self> {
        let terminal = OnceCell::new();
        if let Some(saved) = kept.terminal {
            let restored = Rc::new(Terminal::restore(saved, kept.phase == ExecPhase::Finished));
            let _ = terminal.set(restored);
        }
        Rc::new(Exec {
            id: kept.id,
            container,
            options: kept.options,
            length: kept.length,
            state: RefCell::new(State {
                phase: kept.phase,
                exit_code: kept.exit_code,
                pid: kept.pid,
                finished: kept.finished,
            }),
            process: RefCell::default(),
            changed: Watch::default(),
            terminal,
        })
    }

    pub(crate) fn attach_restored(&self, process: Rc<ProcessOf<H>>) {
        let mut state = self.state.borrow_mut();
        state.phase = ExecPhase::Running;
        state.pid = process.pid();
        drop(state);
        *self.process.borrow_mut() = Some(process);
        self.changed.notify();
    }

    /// The program and its arguments. There is always at least the program.
    pub fn args(&self) -> &[String] {
        self.options.cmd.as_deref().unwrap_or_default()
    }

    pub fn phase(&self) -> ExecPhase {
        self.state.borrow().phase
    }

    /// Only while it runs.
    pub fn process(&self) -> Option<Rc<ProcessOf<H>>> {
        self.process.borrow().clone()
    }

    /// Its number, and its exit code once it has ended.
    pub fn outcome(&self) -> (u32, Option<i32>) {
        let state = self.state.borrow();
        (state.pid, state.exit_code)
    }

    /// Whether it has ended so long ago that nobody can ask for it any more.
    pub fn is_forgotten(&self, now: Time) -> bool {
        let state = self.state.borrow();
        state.phase == ExecPhase::Finished && now.since(state.finished) >= KEPT
    }

    /// The command as it appears in events: `exec_start: sh -c ls`.
    fn title(&self) -> String {
        let (program, args) = self.args().split_first().expect("checked when it was created");
        format!("{program} {}", args.join(" "))
    }

    fn running_process(&self) -> Result<Rc<ProcessOf<H>>> {
        self.process()
            .ok_or_else(|| ApiError::conflict(format!("exec command {} is not running", self.id)))
    }
}

impl<H: Host> Engine<H> {
    pub(crate) fn create_exec(&self, container: Rc<Container<H>>, body: &str) -> Result<Response> {
        let (options, warnings) = options::parse::<ExecOptions>(options::EXEC, body)?;
        debug_assert!(warnings.is_empty(), "Docker's answer has no place for them");
        let id = self.add_exec(container, options, body.len())?.id.clone();
        Ok(Response::json(201, &Created { id }))
    }

    /// Prepares a program, without starting it.
    pub(crate) fn add_exec(
        &self,
        container: Rc<Container<H>>,
        options: ExecOptions,
        length: usize,
    ) -> Result<Rc<Exec<H>>> {
        check_running(&container)?;
        if options.cmd.as_ref().is_none_or(Vec::is_empty) {
            return Err(ApiError::invalid("No exec command specified"));
        }
        Detach::parse(&options.detach_keys)?;

        let now = self.now();
        let mut execs = self.execs.borrow_mut();
        execs.retain(|_, exec| !exec.is_forgotten(now));
        if execs.values().map(|exec| exec.length).sum::<usize>() + length > LONGEST {
            return Err(ApiError::conflict("There are too many exec commands"));
        }
        let exec = Rc::new(Exec {
            id: self.new_id(),
            container,
            options,
            length,
            state: RefCell::default(),
            process: RefCell::default(),
            changed: Watch::default(),
            terminal: OnceCell::new(),
        });
        execs.insert(exec.id.clone(), exec.clone());
        drop(execs);
        self.note_engine_change();
        self.note_made(&exec.id);
        let action = format!("exec_create: {}", exec.title());
        self.emit_container(&exec.container, action, [("execID".into(), exec.id.clone())]);
        Ok(exec)
    }

    pub(crate) fn exec(&self, id: &str) -> Result<Rc<Exec<H>>> {
        let exec = self.execs.borrow().get(id).cloned();
        exec.filter(|exec| self.sees(&exec.container.definition().project))
            .ok_or_else(|| ApiError::not_found(format!("No such exec instance: {id}")))
    }

    pub(crate) async fn start_exec(
        &self,
        exec: Rc<Exec<H>>,
        body: &str,
        upgrade: bool,
    ) -> Result<Response> {
        let (start, _) = options::parse::<StartExec>(options::EXEC_START, body)?;
        let size = start.console_size.or(exec.options.console_size).unwrap_or_default();
        let result = {
            let (engine, exec) = (self.clone(), exec.clone());
            self.complete(async move { engine.launch_exec(&exec, size).await }).await
        };
        if start.detach {
            let process = result.map_err(|error| start_error(&error))??;
            let (engine, exec) = (self.clone(), exec.clone());
            self.spawn(async move {
                engine.finish_exec(&exec, &process, async |_| {}).await;
            });
            return Ok(Response::empty(200));
        }

        let status = if upgrade { 101 } else { 200 };
        // As in Docker, the client says here in which format it wants the output.
        let raw = start.tty;
        let process = match result {
            Ok(started) => started?,
            // As in Docker, the reason goes to the client's screen, and the exit code says the same.
            Err(error) => {
                let text = format!("{}\r\n", start_error(&error).message);
                let output = Output { stream: Stream::Stdout, data: text.into_bytes(), at: 0 };
                let body = stream::iter([Ok(frame(&output, raw))]).boxed_local();
                let session = Session::new(status, raw, upgrade);
                return Ok(session.answer(body));
            }
        };

        // One piece at a time, so that the program waits if the client does not read.
        let (mut sender, receiver) = mpsc::channel::<Output>(0);
        let (engine, running) = (self.clone(), (exec.clone(), process.clone()));
        self.spawn(async move {
            let (exec, process) = running;
            let forward = async |output: Output| {
                let wants = match output.stream {
                    Stream::Stdout => exec.options.attach_stdout,
                    Stream::Stderr => exec.options.attach_stderr,
                };
                if wants {
                    // If the client has left, the program goes on, and nobody sees its output.
                    let _ = sender.send(output).await;
                }
            };
            engine.finish_exec(&exec, &process, forward).await;
        });

        let mut session = Session::new(status, raw, upgrade);
        if exec.options.attach_stdin {
            let detach = exec.options.tty.then(|| Detach::parse(&exec.options.detach_keys));
            let on_detach = {
                let (engine, exec) = (self.clone(), exec.clone());
                move || {
                    let id = [("execID".into(), exec.id.clone())];
                    engine.emit_container(&exec.container, "exec_detach", id);
                }
            };
            let find_process = async move { Some(process) };
            // Without a terminal, the program should notice that the input has ended.
            let ends_input = !exec.options.tty;
            session.forward_input(self, find_process, ends_input, detach.transpose()?, on_detach);
        }
        let body = receiver.map(move |output| Ok(frame(&output, raw))).boxed_local();
        Ok(session.answer(body))
    }

    /// Asks the runtime to start a program. The inner error is about the request, and the outer one
    /// about the program itself.
    pub(crate) async fn launch_exec(
        &self,
        exec: &Exec<H>,
        (height, width): (u16, u16),
    ) -> Result<Result<Rc<ProcessOf<H>>>, crate::host::RuntimeError> {
        let _change = self.enter_change().await;
        if let Err(error) = check_running(&exec.container) {
            return Ok(Err(error));
        }
        if exec.state.borrow().phase != ExecPhase::Created {
            let id = &exec.id;
            return Ok(Err(ApiError::conflict(format!("exec command {id} has already run"))));
        }
        exec.state.borrow_mut().phase = ExecPhase::Starting;
        self.note_engine_change();
        let mut size = TerminalSize { width, height };
        if let Some(terminal) = exec.terminal.get() {
            if size != TerminalSize::default() {
                self.resize_terminal(terminal, size);
            }
            size = terminal.size();
        }

        let options = &exec.options;
        let definition = exec.container.definition();
        let config = &definition.config;
        let or =
            |ours: &String, theirs: &String| if ours.is_empty() { theirs } else { ours }.clone();
        let program = Program {
            args: self.arguments_of(&exec.container, exec.args()),
            env: self.environment_of(&exec.container, &options.env, options.tty),
            working_dir: or(&options.working_dir, &config.working_dir),
            user: or(&options.user, &config.user),
            // As in Docker, another user does not get them.
            groups: match options.user.is_empty() {
                true => definition.host_config.group_add.clone().unwrap_or_default(),
                false => Vec::new(),
            },
            terminal: options.tty.then_some(size),
            input: options.attach_stdin,
            git_hosts: self.git_hosts(&exec.container),
        };
        let process = match self.host.runtime().exec(&exec.container.id, &program).await {
            Ok(process) => Rc::new(Running::new(process, 0)),
            Err(error) => {
                let mut state = exec.state.borrow_mut();
                state.phase = ExecPhase::Finished;
                state.exit_code = Some(exit_code_of(&error).unwrap_or(126));
                state.finished = self.now();
                drop(state);
                exec.changed.notify();
                return Err(error);
            }
        };
        {
            let mut state = exec.state.borrow_mut();
            state.phase = ExecPhase::Running;
            state.pid = process.pid();
        }
        *exec.process.borrow_mut() = Some(process.clone());
        exec.changed.notify();
        let action = format!("exec_start: {}", exec.title());
        self.emit_container(&exec.container, action, [("execID".into(), exec.id.clone())]);
        Ok(Ok(process))
    }

    /// Waits until a program has ended, and records how.
    pub(crate) async fn finish_exec(
        &self,
        exec: &Exec<H>,
        process: &ProcessOf<H>,
        mut on_output: impl AsyncFnMut(Output),
    ) -> Exit {
        let pass_on = async |output: Output| {
            let end = output.at.saturating_add(output.data.len() as u64);
            if let Some(terminal) = exec.terminal.get() {
                // Write screen bytes and advance `received` synchronously before awaiting room or
                // client forwarding so a checkpoint never splits terminal screen from byte offset.
                let wait = self.write_terminal_output(terminal, exec.process(), &output.data);
                process.has_received(end);
                if wait {
                    self.wait_terminal_room(terminal).await;
                }
            } else {
                process.has_received(end);
            }
            on_output(output).await;
        };
        let exit = self.run_to_end(process, pass_on).await;
        {
            let mut state = exec.state.borrow_mut();
            state.phase = ExecPhase::Finished;
            state.exit_code = Some(exit.code);
            state.finished = self.now();
        }
        exec.process.borrow_mut().take();
        self.note_engine_change();
        let attributes =
            [("execID".into(), exec.id.clone()), ("exitCode".into(), exit.code.to_string())];
        self.emit_container(&exec.container, "exec_die", attributes);
        exec.changed.notify();
        if let Some(terminal) = exec.terminal.get() {
            terminal.end();
            self.terminals.add();
        }
        exit
    }

    /// For health checks: runs a program and returns its output, at most `limit` bytes of it. After
    /// `timeout`, the program is killed, and there is no exit code.
    pub(crate) async fn run_probe(
        &self,
        container: &Rc<Container<H>>,
        args: Vec<String>,
        timeout: Duration,
        limit: usize,
    ) -> Result<(Option<i32>, Vec<u8>)> {
        let length = args.iter().map(String::len).sum();
        let options = ExecOptions {
            cmd: Some(args),
            attach_stdout: true,
            attach_stderr: true,
            ..ExecOptions::default()
        };
        let exec = self.add_exec(container.clone(), options, length)?;
        let result = self.probe(&exec, timeout, limit).await;
        // Nobody will ask for it, and there can be a thousand checks in a second.
        self.execs.borrow_mut().remove(&exec.id);
        self.note_engine_change();
        result
    }

    async fn probe(
        &self,
        exec: &Exec<H>,
        timeout: Duration,
        limit: usize,
    ) -> Result<(Option<i32>, Vec<u8>)> {
        let process =
            self.launch_exec(exec, (0, 0)).await.map_err(|error| start_error(&error))??;
        let output = RefCell::new(Vec::new());
        let collect = async |piece: Output| {
            let mut output = output.borrow_mut();
            let room = limit - output.len();
            output.extend_from_slice(&piece.data[..piece.data.len().min(room)]);
        };
        let mut run = std::pin::pin!(self.finish_exec(exec, &process, collect));
        let code = match self.within(timeout, run.as_mut()).await {
            Some(exit) => Some(exit.code),
            None => {
                process.signal(wci_api::signals::KILL).await;
                run.await;
                None
            }
        };
        Ok((code, output.take()))
    }

    /// Waits until no program from `exec` runs in the container any more.
    pub(crate) async fn execs_finished(&self, container: &Container<H>) {
        let execs: Vec<_> = (self.execs.borrow().values())
            .filter(|exec| exec.container.id == container.id)
            .cloned()
            .collect();
        future::join_all(
            execs.iter().map(|exec| {
                exec.changed.until(|| (exec.phase() != ExecPhase::Running).then_some(()))
            }),
        )
        .await;
    }

    pub(crate) async fn resize_exec(&self, exec: Rc<Exec<H>>, query: &Query) -> Result<Response> {
        let size = terminal_size(query)?;
        if let Some(terminal) = exec.terminal.get() {
            self.resize_terminal(terminal, size);
            self.terminals.add();
            if matches!(exec.phase(), ExecPhase::Created | ExecPhase::Starting) {
                return Ok(Response::empty(200)); // The program gets it when it starts.
            }
        }
        exec.running_process()?.resize(size).await;
        Ok(Response::empty(200))
    }

    /// Docker has no request for this. Without a name, the signal is the one of the command `kill`,
    /// and not SIGKILL as for a container.
    pub(crate) async fn signal_exec(&self, exec: &Exec<H>, query: &Query) -> Result<Response> {
        let signal = match query.text("signal") {
            None => signals::TERM,
            Some(text) => signals::parse(text)
                .ok_or_else(|| ApiError::invalid(format!("invalid signal: {text}")))?,
        };
        exec.running_process()?.signal(signal).await;
        Ok(Response::empty(204))
    }

    pub(crate) fn inspect_exec(&self, exec: &Exec<H>) -> Response {
        let state = exec.state.borrow();
        let options = &exec.options;
        let (program, arguments) = exec.args().split_first().expect("checked before");
        let container = exec.container.definition();
        let user = if options.user.is_empty() { &container.config.user } else { &options.user };
        let details = ExecDetails {
            id: exec.id.clone(),
            running: state.phase == ExecPhase::Running,
            exit_code: state.exit_code,
            process_config: ProcessConfig {
                tty: options.tty,
                entrypoint: program.clone(),
                arguments: arguments.to_vec(),
                privileged: false,
                user: user.clone(),
            },
            open_stdin: options.attach_stdin,
            open_stderr: options.attach_stderr,
            open_stdout: options.attach_stdout,
            can_remove: false,
            container_id: exec.container.id.clone(),
            detach_keys: options.detach_keys.clone(),
            pid: state.pid,
        };
        Response::json(200, &details)
    }

    /// The IDs of all programs from `exec` that run in a container.
    pub(crate) fn running_execs(&self, container: &Container<H>) -> Vec<String> {
        (self.execs.borrow().values())
            .filter(|exec| exec.container.id == container.id)
            .filter(|exec| exec.phase() == ExecPhase::Running)
            .map(|exec| exec.id.clone())
            .collect()
    }
}

pub(crate) fn check_running<H: Host>(container: &Container<H>) -> Result<()> {
    let id = &container.id;
    match container.phase() {
        Phase::Running => Ok(()),
        Phase::Restarting => Err(ApiError::conflict(format!(
            "Container {id} is restarting, wait until the container is running"
        ))),
        Phase::Paused => Err(ApiError::conflict(format!(
            "Container {} is paused, unpause the container before exec",
            container.name()
        ))),
        _ => Err(ApiError::conflict(format!("container {id} is not running"))),
    }
}

pub(crate) fn terminal_size(query: &Query) -> Result<TerminalSize> {
    let number = |name, what| {
        let number = query.number::<u16>(name).ok().flatten();
        number.ok_or_else(|| {
            let text = query.text(name).unwrap_or_default();
            ApiError::invalid(format!("invalid resize {what} \"{text}\""))
        })
    };
    Ok(TerminalSize { height: number("h", "height")?, width: number("w", "width")? })
}
