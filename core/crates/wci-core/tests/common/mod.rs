//! A small client for tests. It talks to the engine directly, without messages.

#![allow(dead_code)] // Not every test needs everything.

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::Duration;
use wci_core::{Engine, Input, Request, Response, Settings};
use wci_stand_ins::{Simulation, SimulationHost};

pub const IMAGE: &str = "alpine:3.20.5";

/// An engine and everything around it.
pub struct World {
    pub simulation: Simulation,
    pub engine: Engine<SimulationHost>,
}

impl World {
    pub fn new() -> Self {
        Self::in_simulation(Simulation::new())
    }

    pub fn in_simulation(simulation: Simulation) -> Self {
        let engine = simulation.open();
        World { simulation, engine }
    }

    /// Kills the browser, and starts everything again with the same storage.
    pub fn restart(self) -> Self {
        let World { simulation, engine } = self;
        simulation.kill_browser();
        drop(engine);
        Self::in_simulation(simulation)
    }

    /// As if somebody had loaded the page again.
    pub fn reload(self) -> Self {
        let World { simulation, engine } = self;
        simulation.kill_browser();
        drop(engine);
        let engine = simulation.open_with(Settings { was_closed: true, ..Settings::default() });
        World { simulation, engine }
    }

    /// Does something as somebody else.
    pub fn act_as<T>(
        &mut self,
        engine: Engine<SimulationHost>,
        act: impl FnOnce(&World) -> T,
    ) -> T {
        let own = std::mem::replace(&mut self.engine, engine);
        let result = act(self);
        self.engine = own;
        result
    }

    pub fn pass(&self, seconds: f64) {
        self.simulation.pass(Duration::from_secs_f64(seconds));
    }

    /// Sends a request, and returns once the status is known.
    pub fn send(&self, method: &str, path: &str, body: Value, upgrade: bool) -> Response {
        let body = if body.is_null() { String::new() } else { body.to_string() };
        let (method, path, headers) = (method.into(), path.into(), BTreeMap::new());
        let request = Request { method, path, headers, body: body.into(), upgrade };
        self.simulation.run(self.engine.request(request))
    }

    /// Sends a request, and waits for the whole answer.
    pub fn call(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        let response = self.send(method, path, body, false);
        let text = String::from_utf8(self.read(response.body)).unwrap();
        (response.status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
    }

    /// Reads everything. An error in the middle fails the test.
    /// The same for somebody in the window of Cauldron itself, who may allow things.
    pub fn call_as_page(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        let request = Request {
            method: method.into(),
            path: path.into(),
            body: body.to_string().into(),
            ..Default::default()
        };
        let response = self.simulation.run(self.engine.for_page().request(request));
        let bytes = self.read(response.body);
        (response.status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    pub fn read(&self, mut body: wci_core::Body) -> Vec<u8> {
        self.simulation.run(async move {
            let mut bytes = Vec::new();
            while let Some(piece) = body.next().await {
                bytes.extend(piece.expect("the answer broke off"));
            }
            bytes
        })
    }

    pub fn get(&self, path: &str) -> Value {
        let (status, value) = self.call("GET", path, Value::Null);
        assert_eq!(status, 200, "GET {path}: {value}");
        value
    }

    pub fn post(&self, path: &str) {
        let (status, value) = self.call("POST", path, Value::Null);
        assert!(status < 300, "POST {path}: {status} {value}");
    }

    /// Sends a request that has to fail, and returns the message.
    pub fn fails(&self, status: u16, method: &str, path: &str, body: Value) -> String {
        let (actual, value) = self.call(method, path, body);
        assert_eq!(actual, status, "{method} {path}: {value}");
        value["message"].as_str().unwrap_or_else(|| panic!("no message in {value}")).into()
    }

    /// Creates a container that runs a shell script. `options` can replace anything.
    pub fn create(&self, name: &str, script: &str, options: Value) -> String {
        let mut body = json!({ "Image": IMAGE, "Cmd": ["sh", "-c", script] });
        for (key, value) in options.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        let (status, answer) = self.call("POST", &format!("/containers/create?name={name}"), body);
        assert_eq!(status, 201, "{answer}");
        assert_eq!(answer["Warnings"], json!([]));
        answer["Id"].as_str().unwrap().into()
    }

    /// Creates a container and starts it.
    pub fn run(&self, name: &str, script: &str, options: Value) -> String {
        let id = self.create(name, script, options);
        self.post(&format!("/containers/{name}/start"));
        id
    }

    pub fn inspect(&self, name: &str) -> Value {
        self.get(&format!("/containers/{name}/json"))
    }

    /// For example `exited 3`.
    pub fn state(&self, name: &str) -> String {
        let state = &self.inspect(name)["State"];
        format!("{} {}", state["Status"].as_str().unwrap(), state["ExitCode"])
    }

    /// The names of all containers, also of those that do not run.
    pub fn names(&self) -> Vec<String> {
        let list = self.get("/containers/json?all=1");
        let mut names: Vec<_> = (list.as_array().unwrap().iter())
            .map(|container| container["Names"][0].as_str().unwrap()[1..].to_owned())
            .collect();
        names.sort();
        names
    }

    pub fn remove(&self, name: &str) {
        let (status, value) =
            self.call("DELETE", &format!("/containers/{name}?force=1&v=1"), Value::Null);
        assert_eq!(status, 204, "{value}");
    }

    /// The logs in a readable form, for example `out: one\nerr: two\n`.
    pub fn logs(&self, name: &str, options: &str) -> String {
        let path = format!("/containers/{name}/logs?stdout=1&stderr=1&{options}");
        let response = self.send("GET", &path, Value::Null, false);
        assert_eq!(response.status, 200);
        let is_raw = response.headers["content-type"].ends_with("raw-stream");
        let bytes = self.read(response.body);
        if is_raw { String::from_utf8(bytes).unwrap() } else { show_streams(&bytes) }
    }

    /// Listens to events. The list grows whenever the simulation runs.
    pub fn listen(&self, filters: Value) -> Events {
        let filters: String = filters.to_string().bytes().map(|b| format!("%{b:02x}")).collect();
        let response = self.send("GET", &format!("/events?filters={filters}"), Value::Null, false);
        assert_eq!(response.status, 200);
        let events = Events(Rc::default());
        let (seen, mut body) = (events.0.clone(), response.body);
        wci_core::host::Host::spawn(
            &self.simulation.host(),
            Box::pin(async move {
                while let Some(Ok(line)) = body.next().await {
                    seen.borrow_mut().push(serde_json::from_slice(&line).unwrap());
                }
            }),
        );
        events
    }

    /// Opens a connection with a program, which goes both ways.
    pub fn connect(&self, path: &str, body: Value) -> Terminal {
        self.open(path, body, 101)
    }

    /// Opens any connection that goes both ways.
    pub fn open(&self, path: &str, body: Value, status: u16) -> Terminal {
        let response = self.send("POST", path, body, true);
        assert_eq!(response.status, status);
        let terminal = Terminal { output: Rc::default(), input: response.input };
        let (output, mut body) = (terminal.output.clone(), response.body);
        wci_core::host::Host::spawn(
            &self.simulation.host(),
            Box::pin(async move {
                while let Some(piece) = body.next().await {
                    output.borrow_mut().bytes.extend(piece.unwrap());
                }
                output.borrow_mut().has_ended = true;
            }),
        );
        terminal
    }

    pub fn type_in(&self, terminal: &mut Terminal, text: &str) {
        let input = terminal.input.as_mut().expect("the input has ended");
        self.simulation.run(input.send(text.as_bytes().to_vec())).unwrap();
        self.pass(0.01);
    }
}

pub struct Events(Rc<RefCell<Vec<Value>>>);

impl Events {
    /// The events since the last call, for example `container start`.
    pub fn take(&self) -> Vec<String> {
        let describe = |event: &Value| {
            let text = |value: &Value| value.as_str().unwrap().to_owned();
            format!("{} {}", text(&event["Type"]), text(&event["Action"]))
        };
        self.0.take().iter().map(describe).collect()
    }

    pub fn take_details(&self) -> Vec<Value> {
        self.0.take()
    }
}

/// What a client has got from a program.
#[derive(Default)]
pub struct Output {
    pub bytes: Vec<u8>,
    pub has_ended: bool,
}

pub struct Terminal {
    pub output: Rc<RefCell<Output>>,
    /// Dropping it ends the input.
    pub input: Option<Input>,
}

impl Terminal {
    pub fn text(&self) -> String {
        String::from_utf8(self.output.borrow().bytes.clone()).unwrap()
    }

    pub fn has_ended(&self) -> bool {
        self.output.borrow().has_ended
    }
}

/// Splits output into its two streams, in the order in which it came.
pub fn show_streams(mut bytes: &[u8]) -> String {
    let mut text = String::new();
    while !bytes.is_empty() {
        let (header, rest) = bytes.split_at(8);
        let length = u32::from_be_bytes(header[4..].try_into().unwrap()) as usize;
        let (data, rest) = rest.split_at(length);
        let name = if header[0] == 1 { "out" } else { "err" };
        text += &format!("{name}: {}", String::from_utf8(data.to_vec()).unwrap());
        bytes = rest;
    }
    text
}

/// Whether `list` contains all of `wanted`, in this order. There can be others in between.
pub fn contains_in_order(list: &[String], wanted: &[&str]) -> bool {
    let mut rest = list.iter();
    wanted.iter().all(|item| rest.any(|other| other == item))
}
