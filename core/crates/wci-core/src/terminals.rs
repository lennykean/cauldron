//! Terminals that stay when nobody looks at them: the requests below `/cauldron/v1/terminals`.
//!
//! Such a terminal is a program from `exec`, with a [`Screen`] that knows what it shows. Clients come
//! and go. Each one gets a picture of the screen, and then everything that the program writes.

use crate::api::{ApiError, JSON, Response, Result, json_line};
use crate::engine::ProcessOf;
use crate::exec::{Exec, ExecPhase, terminal_size};
use crate::host::{Clock, Process, TerminalSize};
use crate::lifecycle::start_error;
use crate::query::Query;
use crate::watch::Watch;
use crate::{Engine, Host, Time, options};
use futures::channel::mpsc;
use futures::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;
use wci_api::output::RAW;
use wci_api::terminals::{self, ChangeTerminal, CreateTerminal, TerminalState};
use wci_api::{Created, Labels, signals};
use wci_screen::{Screen, Size, is_answer};

/// How much is kept of the lines that have left the screen, in bytes: usually, and at most.
const HISTORY: usize = 1 << 20;
const LONGEST_HISTORY: usize = 4 << 20;
/// How many programs can run in terminals, and how long the labels of one can be, in bytes.
const MOST: usize = 128;
const LONGEST_LABELS: usize = 16 << 10;
/// The program has to wait when a client has not read so many bytes yet.
const BEHIND: usize = 256 << 10;
/// But not longer than this. Then the client misses something, and gets a new picture later.
const PATIENCE: Duration = Duration::from_secs(1);
/// How long a program can take to end when its terminal is closed.
const LAST_WORDS: Duration = Duration::from_secs(5);
/// How often clients hear of changes, at most.
const INTERVAL: Duration = Duration::from_millis(250);

pub(crate) struct Terminal {
    created: Time,
    labels: RefCell<Labels>,
    history: usize,
    screen: RefCell<Screen>,
    /// Whose person has typed last is the last one.
    clients: RefCell<Vec<Rc<Client>>>,
    /// There is something to read, or it is over.
    has_output: Watch,
    /// A client has read something, or is gone.
    has_room: Watch,
    /// Something passes on the screen's answers to the program.
    is_answering: Cell<bool>,
}

/// Persisted terminal metadata and screen picture for live reattachment across Resume.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptTerminal {
    pub created: Time,
    pub labels: Labels,
    pub size: TerminalSize,
    pub history: usize,
    pub picture: Vec<u8>,
}

/// Somebody who looks at a terminal.
struct Client {
    /// What it has not read yet.
    output: RefCell<Vec<u8>>,
    /// It has missed something, so it needs a new picture.
    is_lost: Cell<bool>,
    is_gone: Cell<bool>,
    can_type: bool,
}

/// Counts the changes of all terminals, for clients that want to hear of each one.
#[derive(Default)]
pub(crate) struct Changes {
    count: Cell<u64>,
    watch: Watch,
}

impl Changes {
    pub fn add(&self) {
        self.count.set(self.count.get() + 1);
        self.watch.notify();
    }

    /// Waits until there are more than `seen`. Returns how many there are.
    async fn after(&self, seen: Option<u64>) -> u64 {
        let count = || Some(self.count.get()).filter(|count| Some(*count) > seen);
        self.watch.until(count).await
    }
}

impl Terminal {
    fn new(created: Time, labels: Labels, size: TerminalSize, history: usize) -> Self {
        Terminal {
            created,
            labels: RefCell::new(labels),
            history,
            screen: RefCell::new(Screen::new(size_of(size), history)),
            clients: RefCell::default(),
            has_output: Watch::default(),
            has_room: Watch::default(),
            is_answering: Cell::default(),
        }
    }

    pub(crate) fn snapshot(&self) -> KeptTerminal {
        KeptTerminal {
            created: self.created,
            labels: self.labels.borrow().clone(),
            size: self.size(),
            history: self.history,
            picture: self.screen.borrow().picture(),
        }
    }

    pub(crate) fn restore(kept: KeptTerminal, ended: bool) -> Self {
        let mut screen = Screen::new(size_of(kept.size), kept.history);
        screen.write(&kept.picture);
        if ended {
            screen.end();
        }
        Terminal {
            created: kept.created,
            labels: RefCell::new(kept.labels),
            history: kept.history,
            screen: RefCell::new(screen),
            clients: RefCell::default(),
            has_output: Watch::default(),
            has_room: Watch::default(),
            is_answering: Cell::default(),
        }
    }

    pub fn size(&self) -> TerminalSize {
        let Size { rows, columns } = self.screen.borrow().size();
        TerminalSize { height: rows, width: columns }
    }

    fn write(&self, output: &[u8], now: Time) {
        let mut screen = self.screen.borrow_mut();
        screen.set_time(now.milliseconds());
        screen.write(output);
        drop(screen);
        for client in self.clients.borrow().iter().filter(|client| !client.is_lost.get()) {
            client.output.borrow_mut().extend_from_slice(output);
        }
        self.has_output.notify();
    }

    fn attach(&self, can_type: bool) -> Rc<Client> {
        let client = Rc::new(Client {
            output: RefCell::new(self.screen.borrow().picture()),
            is_lost: Cell::default(),
            is_gone: Cell::default(),
            can_type,
        });
        self.clients.borrow_mut().push(client.clone());
        client
    }

    fn detach(&self, client: &Rc<Client>) {
        client.is_gone.set(true);
        self.clients.borrow_mut().retain(|other| !Rc::ptr_eq(other, client));
        self.has_output.notify();
        self.has_room.notify();
    }

    /// What is new for a client. `None` if there is nothing.
    fn read(&self, client: &Client) -> Option<Vec<u8>> {
        let output = if client.is_lost.take() {
            // It begins again, wherever it was.
            let mut output = b"\x18\x1bc".to_vec();
            output.extend(self.screen.borrow().picture());
            output
        } else {
            client.output.take()
        };
        if output.is_empty() {
            return None;
        }
        self.has_room.notify();
        Some(output)
    }

    /// The clients that are too slow.
    fn is_behind(&self) -> bool {
        self.clients.borrow().iter().any(|client| client.output.borrow().len() > BEHIND)
    }

    fn give_up(&self) {
        for client in self.clients.borrow().iter() {
            if client.output.borrow().len() > BEHIND {
                client.output.take();
                client.is_lost.set(true);
            }
        }
        self.has_output.notify();
    }

    /// The program has ended.
    pub fn end(&self) {
        self.screen.borrow_mut().end();
        self.has_output.notify();
    }

    /// Whether the program should get what a client sends. All of them answer when it asks something,
    /// but it expects one answer. That is the one of the client that somebody uses.
    fn accepts(&self, client: &Rc<Client>, input: &[u8]) -> bool {
        let mut clients = self.clients.borrow_mut();
        let Some(at) = clients.iter().position(|other| Rc::ptr_eq(other, client)) else {
            return false;
        };
        if clients[at + 1..].iter().all(|other| !other.can_type) {
            return true;
        }
        if is_answer(input) {
            return false;
        }
        let client = clients.remove(at);
        clients.push(client);
        true
    }

    /// What the screen has to say to the program. If somebody is there, their terminal does it.
    fn take_answers(&self) -> Vec<u8> {
        let is_seen = self.clients.borrow().iter().any(|client| client.can_type);
        self.screen.borrow_mut().take_answers(is_seen).into_bytes()
    }
}

fn size_of(TerminalSize { height, width }: TerminalSize) -> Size {
    Size { rows: height, columns: width }
}

/// A client for as long as somebody reads its output.
struct Attached<H: Host> {
    engine: Engine<H>,
    exec: Rc<Exec<H>>,
    terminal: Rc<Terminal>,
    client: Rc<Client>,
}

impl<H: Host> Attached<H> {
    async fn next(&self) -> Option<Vec<u8>> {
        let look = || match self.terminal.read(&self.client) {
            Some(output) => Some(Some(output)),
            None if self.client.is_gone.get() || self.exec.phase() == ExecPhase::Finished => {
                Some(None)
            }
            None => None,
        };
        self.terminal.has_output.until(look).await
    }
}

impl<H: Host> Drop for Attached<H> {
    fn drop(&mut self) {
        self.terminal.detach(&self.client);
        self.engine.terminals.add();
    }
}

impl<H: Host> Engine<H> {
    pub(crate) fn resize_terminal(&self, terminal: &Terminal, size: TerminalSize) {
        let before = terminal.size();
        terminal.screen.borrow_mut().resize(size_of(size));
        if terminal.size() != before {
            self.note_engine_change();
        }
    }

    pub(crate) fn create_terminal(&self, body: &str) -> Result<Response> {
        let (request, _) = options::parse::<CreateTerminal>(options::TERMINAL, body)?;
        let CreateTerminal { container, mut exec, labels, history } = request;
        check_labels(&labels)?;
        let history = history.unwrap_or(HISTORY);
        if history > LONGEST_HISTORY {
            let message = format!("The history can have at most {LONGEST_HISTORY} bytes");
            return Err(ApiError::invalid(message));
        }
        let is_running = |exec: &&Rc<Exec<H>>| exec.phase() != ExecPhase::Finished;
        let execs = self.execs.borrow();
        let count =
            execs.values().filter(is_running).filter(|it| it.terminal.get().is_some()).count();
        drop(execs);
        if count >= MOST {
            return Err(ApiError::conflict(format!("There are already {MOST} terminals")));
        }

        exec.tty = true;
        (exec.attach_stdin, exec.attach_stdout, exec.attach_stderr) = (true, true, true);
        let (height, width) = exec.console_size.unwrap_or_default();
        let size = TerminalSize { width, height };
        let exec = self.add_exec(self.container(&container)?, exec, body.len())?;
        let terminal = Terminal::new(self.unique_time(), labels, size, history);
        let _ = exec.terminal.set(Rc::new(terminal));
        self.terminals.add();
        Ok(Response::json(201, &Created { id: exec.id.clone() }))
    }

    pub(crate) fn list_terminals(&self, query: &Query) -> Response {
        if !query.flag("stream") {
            return Response::json(200, &self.all_terminals());
        }
        let lines = stream::unfold((self.clone(), None), |(engine, seen)| async move {
            if seen.is_some() {
                engine.host.clock().sleep(INTERVAL).await;
            }
            let seen = engine.terminals.after(seen).await;
            Some((Ok(json_line(&engine.all_terminals())), (engine, Some(seen))))
        });
        Response::stream(200, JSON, lines.boxed_local())
    }

    /// The oldest one first.
    fn all_terminals(&self) -> Vec<terminals::Terminal> {
        let execs = self.execs.borrow();
        let now = self.now();
        let mut terminals: Vec<_> = (execs.values())
            .filter(|exec| !exec.is_forgotten(now))
            .filter_map(|exec| Some((exec, exec.terminal.get()?)))
            .collect();
        terminals.sort_by_key(|(_, terminal)| terminal.created);
        terminals.into_iter().map(|(exec, terminal)| describe(exec, terminal)).collect()
    }

    pub(crate) fn change_terminal(&self, id: &str, body: &str) -> Result<Response> {
        let (_, terminal) = self.terminal(id)?;
        let (change, _) = options::parse::<ChangeTerminal>(options::TERMINAL_CHANGE, body)?;
        let mut labels = terminal.labels.borrow().clone();
        for (name, value) in change.labels {
            match value {
                Some(value) => labels.insert(name, value),
                None => labels.remove(&name),
            };
        }
        check_labels(&labels)?;
        if *terminal.labels.borrow() != labels {
            *terminal.labels.borrow_mut() = labels;
            self.note_engine_change();
            self.terminals.add();
        }
        Ok(Response::empty(204))
    }

    /// Somebody has closed it, and the program ends.
    pub(crate) async fn delete_terminal(&self, id: &str) -> Result<Response> {
        let (exec, terminal) = self.terminal(id)?;
        let engine = self.clone();
        self.complete(async move {
            engine.has_started(&exec).await;
            if let Some(process) = exec.process() {
                process.signal(signals::HUP).await;
                let ended = async || {
                    let is_over = || (exec.phase() == ExecPhase::Finished).then_some(());
                    exec.changed.until(is_over).await;
                };
                if engine.within(LAST_WORDS, ended()).await.is_none() {
                    process.signal(signals::KILL).await;
                    ended().await;
                }
            }
            engine.execs.borrow_mut().remove(&exec.id);
            engine.note_engine_change();
            for client in terminal.clients.take() {
                terminal.detach(&client);
            }
            engine.terminals.add();
        })
        .await;
        Ok(Response::empty(204))
    }

    /// Connects a client, and starts the program for the first one.
    pub(crate) async fn attach_terminal(
        &self,
        id: &str,
        query: &Query,
        upgrade: bool,
    ) -> Result<Response> {
        let (exec, terminal) = self.terminal(id)?;
        let has_size = query.text("h").is_some() || query.text("w").is_some();
        let size = has_size.then(|| terminal_size(query)).transpose()?;
        if let Some(size) = size {
            self.resize_terminal(&terminal, size);
        }
        let client = terminal.attach(upgrade);
        let attached = Attached {
            engine: self.clone(),
            exec: exec.clone(),
            terminal: terminal.clone(),
            client: client.clone(),
        };
        self.terminals.add();

        if exec.phase() == ExecPhase::Created {
            let (engine, exec, terminal) = (self.clone(), exec.clone(), terminal.clone());
            self.complete(async move { engine.start_terminal(&exec, &terminal).await }).await?;
        } else if let (Some(process), Some(size)) = (exec.process(), size) {
            process.resize(size).await;
        }
        self.has_started(&exec).await;

        let body = stream::unfold(attached, |attached| async move {
            let output = attached.next().await?;
            Some((Ok(output), attached))
        });
        let status = if upgrade { 101 } else { 200 };
        let mut response = Response::stream(status, RAW, body.boxed_local());
        if upgrade {
            let (sender, mut receiver) = mpsc::channel::<Vec<u8>>(0);
            response.input = Some(sender);
            self.spawn(async move {
                while let Some(input) = receiver.next().await {
                    let Some(process) = exec.process() else { break };
                    if terminal.accepts(&client, &input) {
                        process.input(input).await;
                    }
                }
                terminal.detach(&client);
            });
        }
        Ok(response)
    }

    async fn start_terminal(&self, exec: &Rc<Exec<H>>, terminal: &Terminal) -> Result<()> {
        if exec.phase() != ExecPhase::Created {
            return Ok(()); // Another client was faster.
        }
        let size = terminal.size();
        let process = match self.launch_exec(exec, (size.height, size.width)).await {
            Ok(started) => started?,
            Err(error) => {
                let error = start_error(&error);
                terminal.write(format!("{}\r\n", error.message).as_bytes(), self.now());
                self.terminals.add();
                return Err(error);
            }
        };
        if terminal.size() != size {
            process.resize(terminal.size()).await;
        }
        let (engine, exec) = (self.clone(), exec.clone());
        self.spawn(async move {
            engine.finish_exec(&exec, &process, async |_| {}).await;
        });
        Ok(())
    }

    async fn has_started(&self, exec: &Exec<H>) {
        let is_ready = || (exec.phase() != ExecPhase::Starting).then_some(());
        exec.changed.until(is_ready).await;
    }

    /// Applies output to the terminal screen synchronously and returns whether slow clients need
    /// backpressure wait. Splitting the synchronous write from the async wait lets `finish_exec`
    /// advance `Running::has_received` atomically with the screen update before any `.await`.
    pub(crate) fn write_terminal_output(
        &self,
        terminal: &Rc<Terminal>,
        process: Option<Rc<ProcessOf<H>>>,
        output: &[u8],
    ) -> bool {
        terminal.write(output, self.now());
        if terminal.screen.borrow_mut().take_news() {
            self.terminals.add();
        }
        if let Some(process) = process {
            self.answer(terminal, process);
        }
        terminal.is_behind()
    }

    pub(crate) async fn wait_terminal_room(&self, terminal: &Rc<Terminal>) {
        let has_room = terminal.has_room.until(|| (!terminal.is_behind()).then_some(()));
        if self.within(PATIENCE, has_room).await.is_none() {
            terminal.give_up();
        }
    }

    /// The program may not read the answer before somebody has taken its output, so nobody waits for
    /// that here.
    fn answer(&self, terminal: &Rc<Terminal>, process: Rc<ProcessOf<H>>) {
        if terminal.is_answering.get() {
            return;
        }
        let mut answers = terminal.take_answers();
        if answers.is_empty() {
            return;
        }
        terminal.is_answering.set(true);
        let terminal = terminal.clone();
        self.spawn(async move {
            while !answers.is_empty() {
                process.input(answers).await;
                answers = terminal.take_answers();
            }
            terminal.is_answering.set(false);
        });
    }

    fn terminal(&self, id: &str) -> Result<(Rc<Exec<H>>, Rc<Terminal>)> {
        let exec = self.execs.borrow().get(id).cloned();
        let found = exec.and_then(|exec| {
            let terminal = exec.terminal.get()?.clone();
            Some((exec, terminal))
        });
        found.ok_or_else(|| ApiError::not_found(format!("No such terminal: {id}")))
    }
}

fn check_labels(labels: &Labels) -> Result<()> {
    let length: usize = labels.iter().map(|(name, value)| name.len() + value.len()).sum();
    if length > LONGEST_LABELS {
        let message = format!("The labels can have at most {LONGEST_LABELS} bytes together");
        return Err(ApiError::invalid(message));
    }
    Ok(())
}

fn describe<H: Host>(exec: &Exec<H>, terminal: &Terminal) -> terminals::Terminal {
    let screen = terminal.screen.borrow();
    let Size { rows, columns } = screen.size();
    let (pid, exit_code) = exec.outcome();
    terminals::Terminal {
        id: exec.id.clone(),
        container: exec.container.id.clone(),
        command: exec.args().to_vec(),
        labels: terminal.labels.borrow().clone(),
        state: match exec.phase() {
            ExecPhase::Created | ExecPhase::Starting => TerminalState::Created,
            ExecPhase::Running => TerminalState::Running,
            ExecPhase::Finished => TerminalState::Ended,
        },
        pid,
        exit_code,
        rows,
        columns,
        clients: terminal.clients.borrow().len(),
        title: screen.title().into(),
        status: screen.status().cloned().collect(),
        created: terminal.created.milliseconds(),
    }
}
