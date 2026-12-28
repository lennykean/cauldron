//! The command line of Docker Compose for our own code and the real Docker of this computer. The
//! tests in `core/test/compose` compare the two.
//!
//! ```text
//! compose [-f compose.yaml] [-p name] up -d --scale web=2
//! ```

mod disk;
mod flags;
mod socket;

use disk::Disk;
use futures::stream::StreamExt;
use serde_json::Value;
use socket::Socket;
use std::cell::RefCell;
use std::process::{Command, exit};
use std::rc::Rc;
use wci_api::output::Stream;
use wci_api::projects::{ContainerState, Event, Level, What};
use wci_compose::api::{Projects, World};
use wci_compose::docker::Client;
use wci_core::{Request, Response};

fn main() {
    let call = flags::read(std::env::args().skip(1));
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
    let runtime = runtime.expect("tokio can start");
    let code = tokio::task::LocalSet::new().block_on(&runtime, run(call));
    exit(code);
}

struct Compose {
    projects: Rc<Projects>,
    docker: Rc<Socket>,
}

impl Compose {
    async fn request(&self, method: &str, path: &str, body: &Value) -> Response {
        let world = World::new(self.docker.clone(), Rc::new(Disk));
        let request = Request {
            method: method.into(),
            path: format!("/cauldron/v1/projects{path}"),
            body: body.to_string().into(),
            ..Request::default()
        };
        self.projects.clone().request(world, request).await
    }
}

/// Where the Docker listens.
fn host() -> String {
    std::env::var("DOCKER_HOST").unwrap_or_else(|_| {
        // `tools/env.sh` selects the machine of this project by the name of its context.
        let output = Command::new("docker")
            .args(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
            .output()
            .expect("the command docker is there");
        String::from_utf8_lossy(&output.stdout).trim().into()
    })
}

async fn run(call: flags::Call) -> i32 {
    let docker = Rc::new(Socket { host: host() });
    let compose = Rc::new(Compose { projects: Rc::default(), docker });
    let answer = match call.command.as_str() {
        "ls" => compose.request("GET", "", &Value::Null).await,
        command => compose.request("POST", &format!("/{command}"), &call.body).await,
    };
    if let Some(warnings) = answer.headers.get("x-cauldron-warnings") {
        show_warnings(&serde_json::from_str(warnings).expect("this is JSON"));
    }
    let (status, mut body) = (answer.status, answer.body);
    let is_stream = status == 200
        && !matches!(
            call.command.as_str(),
            "check"
                | "config"
                | "events"
                | "exec"
                | "images"
                | "ls"
                | "port"
                | "ps"
                | "top"
                | "volumes"
        );
    let mut code = i32::from(status >= 400);
    let operation = Rc::new(RefCell::new(String::new()));
    tokio::task::spawn_local(interrupt(compose.clone(), operation.clone()));
    let mut waiting = Vec::new();
    while let Some(piece) = body.next().await {
        waiting.extend(piece.expect("the answer is complete"));
        while let Some(end) = waiting.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = waiting.drain(..=end).collect();
            if call.command == "exec" && status == 200 {
                code = exec(&compose, &line).await;
                continue;
            }
            if !is_stream {
                show_answer(&call.command, status, &line);
                continue;
            }
            let event: Event = serde_json::from_slice(&line).expect("this is an event");
            match event.what {
                What::Operation { id, .. } => *operation.borrow_mut() = id,
                What::Ready { container, .. } if call.body["detach"] == true => {
                    println!("{container}");
                }
                What::Ready { container, .. } => {
                    // Docker's own command has everything that a terminal needs.
                    let mut start = Command::new("docker");
                    let start = start.args(["start", "--attach", "--interactive", &container]);
                    code = start.status().ok().and_then(|status| status.code()).unwrap_or(1);
                }
                What::End { code: 0, error: None } => {}
                What::End { code: own, error } => {
                    if let Some(error) = error {
                        eprintln!("{error}");
                    }
                    code = own.max(1) as i32;
                }
                what => show(what, call.command != "watch"),
            }
        }
    }
    code
}

/// Ctrl+C ends an operation. Everything else just ends.
async fn interrupt(compose: Rc<Compose>, operation: Rc<RefCell<String>>) {
    while tokio::signal::ctrl_c().await.is_ok() {
        let id = operation.borrow().clone();
        if id.is_empty() {
            exit(130);
        }
        compose.request("POST", &format!("/operations/{id}/interrupt"), &Value::Null).await;
    }
}

/// Starts the program that wci has prepared, and shows its output.
async fn exec(compose: &Compose, answer: &[u8]) -> i32 {
    let ready: Value = serde_json::from_slice(answer).expect("this is JSON");
    let id = ready["exec"].as_str().expect("it has an ID");
    let docker = Client::new(compose.docker.clone());
    let mut output = docker.start_exec(id, false).await.expect("it starts");
    while let Some(piece) = output.next().await {
        let (stream, data) = piece.expect("the output is complete");
        let text = String::from_utf8_lossy(&data);
        if stream == Stream::Stderr { eprint!("{text}") } else { print!("{text}") }
    }
    let end = docker.exec(id).await.expect("it is still known");
    end.exit_code.unwrap_or(0) as i32
}

fn show_warnings(warnings: &Value) {
    for warning in warnings.as_array().into_iter().flatten() {
        eprintln!("Warning: {}", warning.as_str().unwrap_or_default());
    }
}

fn show_answer(command: &str, status: u16, line: &[u8]) {
    let value: Value = serde_json::from_slice(line).expect("this is JSON");
    if status >= 400 {
        eprintln!("{}", value["message"].as_str().unwrap_or_default());
    } else if command == "config" {
        show_warnings(&value["warnings"]);
        print!("{}", value["text"].as_str().unwrap_or_default());
    } else {
        println!("{value}");
    }
}

/// In the style of `docker compose --progress plain`.
fn show(what: What, has_prefix: bool) {
    match what {
        What::Progress(news) => {
            eprintln!(" {} {} {}", news.id, news.text, news.details.unwrap_or_default());
        }
        What::Message { level, text } => {
            let level = match level {
                Level::Info => "Info",
                Level::Warning => "Warning",
                Level::Error => "Error",
            };
            eprintln!("{level}: {text}");
        }
        What::Attach { names } => println!("Attaching to {}", names.join(", ")),
        What::Log(log) => {
            let prefix = match log.name.as_str() {
                _ if !has_prefix => String::new(),
                "#watch" => " ⦿ ".into(),
                name => format!("{name}  | "),
            };
            let time = log.timestamp.map(|time| format!("{time} ")).unwrap_or_default();
            println!("{prefix}{time}{}", log.text);
        }
        What::Container(change) => match change.state {
            ContainerState::Exited => {
                let restarting = if change.restarting { " (restarting)" } else { "" };
                let code = change.code.unwrap_or(0);
                println!("{} exited with code {code}{restarting}", change.name);
            }
            ContainerState::Recreated => println!("{} has been recreated", change.name),
            _ => {}
        },
        What::Question { text, default, .. } => eprintln!("{text} {default}"),
        What::Build(build) => {
            for step in build.news.vertexes.iter().filter(|step| step.completed.is_some()) {
                println!("#1 {}", step.name);
            }
        }
        _ => {}
    }
}
