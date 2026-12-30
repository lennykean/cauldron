//! Logins of the person, and what programs in projects get of them. `docs/logins.md` has the rules.

mod common;

use common::{IMAGE, World};
use futures::StreamExt;
use futures::channel::mpsc;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;
use wci_core::host::{Client, Connection, Mount, ProgramId, To};
use wci_core::{Engine, Project};
use wci_logins::agent;
use wci_stand_ins::{MemoryStorage, Simulation, SimulationHost, StandInVault};

const SHOP: &str = "https://github.com/acme/shop.git";

/// A program in a container, with a connection to the engine's socket.
struct Program {
    input: mpsc::UnboundedSender<Vec<u8>>,
    output: Rc<RefCell<Vec<u8>>>,
}

impl Program {
    /// `pid` is the program that connects.
    fn connect(world: &World, container: &str, pid: u32) -> Self {
        Program::open(world, container, pid, To::Api)
    }

    /// The machine itself, because the program is a Git that speaks to a server outside.
    fn gateway(world: &World, container: &str, pid: u32) -> Self {
        Program::open(world, container, pid, To::SignIn)
    }

    fn open(world: &World, container: &str, pid: u32, to: To) -> Self {
        let container = world.inspect(container)["Id"].as_str().unwrap().to_owned();
        let (input, from_program) = mpsc::unbounded();
        let (sender, mut to_program) = mpsc::channel(0);
        let connection = Connection { input: from_program.map(Ok).boxed_local(), output: sender };
        let program = ProgramId { pid, uid: 1000, gid: 1000 };
        let client = Client { container, program, connection, to };
        world.simulation.runtime().connect(client);
        let output = Rc::new(RefCell::new(Vec::new()));
        let bytes = output.clone();
        world.engine.spawn(async move {
            while let Some(piece) = to_program.next().await {
                bytes.borrow_mut().extend(piece);
            }
        });
        Program { input, output }
    }

    fn send(&self, world: &World, method: &str, path: &str, body: Value) {
        self.send_with(world, "", method, path, body);
    }

    /// As `docker` does, with what it has in its configuration for a registry.
    fn send_with(&self, world: &World, auth: &str, method: &str, path: &str, body: Value) {
        let body = if body.is_null() { String::new() } else { body.to_string() };
        let is_whole = path.starts_with("/cauldron") || path.starts_with(DOCKER);
        let path = if is_whole { path.into() } else { format!("/cauldron/v1/logins{path}") };
        let length = body.len();
        let auth =
            if auth.is_empty() { String::new() } else { format!("X-Registry-Auth: {auth}\r\n") };
        let head = format!("{method} {path} HTTP/1.1\r\n{auth}Content-Length: {length}");
        let request = format!("{head}\r\n\r\n{body}");
        self.input.unbounded_send(request.into_bytes()).unwrap();
        world.pass(0.1);
    }

    /// The status and the text, as soon as there is an answer.
    fn answer(&self) -> Option<(u16, String)> {
        if self.output.borrow().is_empty() {
            return None;
        }
        let answer = String::from_utf8(self.output.take()).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").expect("there is an answer");
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        let error = serde_json::from_str::<Value>(body).ok();
        let message = error.and_then(|error| Some(error.get("message")?.as_str()?.to_owned()));
        Some((status, message.unwrap_or_else(|| body.into())))
    }

    fn call(&self, world: &World, method: &str, path: &str, body: Value) -> (u16, String) {
        self.send(world, method, path, body);
        self.answer().expect("nobody has to wait for this")
    }

    /// As Git asks for a login.
    fn ask(&self, world: &World, address: &str) {
        self.send(world, "POST", "/git", get(address));
    }
}

fn get(address: &str) -> Value {
    let (host, path) = address.strip_prefix("https://").unwrap().split_once('/').unwrap();
    json!({ "action": "get", "text": format!("protocol=https\nhost={host}\npath={path}\n") })
}

/// The window of Cauldron, with somebody in front of it.
struct Page {
    engine: Engine<SimulationHost>,
    /// The newest line of the stream.
    questions: Rc<RefCell<Value>>,
    /// Closes the stream.
    body: Rc<RefCell<Option<wci_core::Body>>>,
}

impl Page {
    fn open(world: &World) -> Self {
        let engine = world.engine.for_page();
        let response = request(world, &engine, "GET", "/questions?stream=1", Value::Null);
        assert_eq!(response.status, 200);
        let questions = Rc::new(RefCell::new(Value::Null));
        let body = Rc::new(RefCell::new(Some(response.body)));
        let page = Page { engine, questions, body };
        let (seen, body) = (page.questions.clone(), page.body.clone());
        world.engine.spawn(async move {
            loop {
                let next = futures::future::poll_fn(|context| match &mut *body.borrow_mut() {
                    Some(body) => body.poll_next_unpin(context),
                    None => std::task::Poll::Ready(None),
                });
                let Some(line) = next.await else { return };
                *seen.borrow_mut() = serde_json::from_slice(&line.unwrap()).unwrap();
            }
        });
        world.pass(0.1);
        page
    }

    fn close(self, world: &World) {
        self.body.take();
        world.pass(0.1);
    }

    fn call(&self, world: &World, method: &str, path: &str, body: Value) -> (u16, Value) {
        call(world, &self.engine, method, path, body)
    }

    /// The only question that is open.
    fn question(&self) -> Value {
        let questions = self.questions.borrow();
        assert_eq!(questions.as_array().unwrap().len(), 1, "{questions}");
        questions[0].clone()
    }

    fn answer(&self, world: &World, answer: Value) -> Value {
        let path = format!("/questions/{}", self.question()["id"].as_str().unwrap());
        let (status, body) = self.call(world, "POST", &path, answer);
        assert_eq!(status, 200, "{body}");
        world.pass(0.1);
        body["problem"].clone()
    }
}

fn request(
    world: &World,
    engine: &Engine<SimulationHost>,
    method: &str,
    path: &str,
    body: Value,
) -> wci_core::Response {
    let body = if body.is_null() { String::new() } else { body.to_string() };
    let (method, path) = (method.into(), format!("/cauldron/v1/logins{path}"));
    let request = wci_core::Request { method, path, body: body.into(), ..Default::default() };
    world.simulation.run(engine.request(request))
}

fn call(
    world: &World,
    engine: &Engine<SimulationHost>,
    method: &str,
    path: &str,
    body: Value,
) -> (u16, Value) {
    let response = request(world, engine, method, path, body);
    let text = String::from_utf8(world.read(response.body)).unwrap();
    (response.status, serde_json::from_str(&text).unwrap_or(Value::String(text)))
}

/// Makes a project with a dev environment, `NAME-dev`, that has the engine's socket.
fn project(world: &mut World, name: &str) -> Rc<Project> {
    let project = world.engine.create_project(name).unwrap();
    let engine = world.engine.for_project(&project);
    let person = std::mem::replace(&mut world.engine, engine);
    world.run(&format!("{name}-dev"), "sleep 1000", json!({ "HostConfig": { "Binds": [SOCKET] } }));
    world.engine = person;
    project
}

/// What requests to Docker's own API begin with here.
const DOCKER: &str = "/v1.45/";
const SOCKET: &str = "/var/run/docker.sock:/var/run/docker.sock";

/// Starts another program in a container, and returns its number.
fn exec(world: &World, container: &str, command: &[&str]) -> u32 {
    let path = format!("/containers/{container}/exec");
    let (_, created) = world.call("POST", &path, json!({ "Cmd": command }));
    let id = created["Id"].as_str().unwrap();
    world.call("POST", &format!("/exec/{id}/start"), json!({ "Detach": true }));
    world.pass(0.1);
    let top = world.get(&format!("/containers/{container}/top?ps_args=-o%20pid,args"));
    let is_this = |row: &&Value| row[1].as_str().unwrap() == command.join(" ");
    let row = top["Processes"].as_array().unwrap().iter().rev().find(is_this);
    row.unwrap_or_else(|| panic!("{top}"))[0].as_str().unwrap().parse().unwrap()
}

fn add(world: &World, account: &str, secret: &str) -> String {
    let login = json!({ "kind": "git", "site": "github.com", "name": account, "secret": secret });
    let (status, login) = call(world, &world.engine.for_page(), "POST", "", login);
    assert_eq!(status, 201, "{login}");
    login["id"].as_str().unwrap().into()
}

fn list(world: &World) -> Value {
    call(world, &world.engine, "GET", "", Value::Null).1
}

const ANSWER: &str = "username=ada\npassword=token-1\n";

#[test]
fn a_project_asks_once() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let pid = exec(&world, "shop-dev", &["sleep", "500"]);
    let program = Program::connect(&world, "shop-dev", pid);
    program.ask(&world, SHOP);
    assert_eq!(program.answer(), None, "it waits");

    let question = page.question();
    let asker = json!({
        "project": { "id": shop.id, "name": "shop" }, "container": "shop-dev",
        "command": "sleep 500", "startedBy": null, "agent": null,
    });
    assert_eq!(question["asker"], asker);
    let wants = json!({
        "kind": "git", "site": "github.com", "repository": "acme/shop", "address": SHOP,
        "write": true, "gives": true, "account": null, "realm": null,
    });
    assert_eq!(question["wants"], wants);
    assert_eq!(question["logins"][0]["name"], "ada");
    assert!(!question.to_string().contains("token-1"));

    assert_eq!(page.answer(&world, json!({ "allow": "project" })), Value::Null);
    assert_eq!(program.answer(), Some((200, ANSWER.into())));
    assert_eq!(*page.questions.borrow(), json!([]));
    drop(page);

    // Another program, also after everything has started again.
    let world = world.restart();
    world.post("/containers/shop-dev/start");
    let program = Program::connect(&world, "shop-dev", 7);
    assert_eq!(program.call(&world, "POST", "/git", get(SHOP)), (200, ANSWER.into()));
    let login = &list(&world)["logins"][0];
    assert_eq!(login["used"]["asker"]["container"], "shop-dev");
    let permission = &login["permissions"][0];
    assert_eq!(permission["project"]["name"], "shop");
    assert_eq!(permission["at"], "github.com/acme/shop");
    assert_eq!(permission["gives"], true);
}

#[test]
fn only_now_is_for_one_command() {
    let mut world = World::new();
    project(&mut world, "shop");
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let first = exec(&world, "shop-dev", &["sleep", "500"]);
    let program = Program::connect(&world, "shop-dev", first);
    program.ask(&world, SHOP);
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(program.answer(), Some((200, ANSWER.into())));
    // The same command asks again, and gets it, also through another connection.
    let program = Program::connect(&world, "shop-dev", first);
    assert_eq!(program.call(&world, "POST", "/git", get(SHOP)), (200, ANSWER.into()));

    let second = exec(&world, "shop-dev", &["sleep", "600"]);
    let program = Program::connect(&world, "shop-dev", second);
    program.ask(&world, SHOP);
    assert_eq!(program.answer(), None);
    assert_eq!(page.question()["asker"]["command"], "sleep 600");
    assert_eq!(list(&world)["logins"][0]["permissions"], json!([]));
}

#[test]
fn after_three_nos_a_project_is_not_heard_any_more() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    project(&mut world, "blog");
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    for _ in 0..3 {
        program.ask(&world, SHOP);
        page.answer(&world, json!({ "allow": "no" }));
        let (status, message) = program.answer().unwrap();
        assert_eq!(status, 403);
        assert_eq!(message, "You have not allowed the GitHub login for shop.");
    }
    let (status, message) = program.call(&world, "POST", "/git", get("https://git.example.com/x"));
    assert_eq!(status, 403, "also for something else");
    assert!(message.contains("three times"), "{message}");
    let refusals = list(&world)["refusals"].clone();
    assert_eq!(refusals.as_array().unwrap().len(), 1);
    assert_eq!(refusals[0]["isQuiet"], true);

    let other = Program::connect(&world, "blog-dev", 7);
    other.ask(&world, SHOP);
    assert_eq!(page.question()["asker"]["project"]["name"], "blog");
    page.answer(&world, json!({ "allow": "no" }));

    // The project cannot take it back, and people can.
    let path = format!("/refusals/{}", shop.id);
    assert_eq!(program.call(&world, "DELETE", &path, Value::Null).0, 403);
    assert_eq!(page.call(&world, "DELETE", &path, Value::Null).0, 204);
    program.ask(&world, SHOP);
    assert_eq!(page.question()["asker"]["project"]["name"], "shop");
}

#[test]
fn if_nobody_can_answer_the_program_goes_on_at_once() {
    let mut world = World::new();
    project(&mut world, "shop");
    add(&world, "ada", "token-1");
    let program = Program::connect(&world, "shop-dev", 7);
    let message = "Nobody could be asked for the GitHub login: no window of Cauldron is open.";
    let nobody = (503, message.to_owned());
    assert_eq!(program.call(&world, "POST", "/git", get(SHOP)), nobody);

    // Somebody closes the window while it waits. It could also be only for a moment.
    let page = Page::open(&world);
    program.ask(&world, SHOP);
    page.close(&world);
    world.pass(2.0);
    assert_eq!(program.answer(), None);
    let page = Page::open(&world);
    world.pass(60.0);
    assert_eq!(page.question()["asker"]["container"], "shop-dev");
    page.close(&world);
    world.pass(6.0);
    assert_eq!(program.answer(), Some(nobody));

    // The window is open, and shows something else.
    let page = Page::open(&world);
    program.ask(&world, SHOP);
    world.pass(6000.0);
    assert_eq!(program.answer(), None);
    // It shows the question, and nobody is there.
    let seen = format!("/questions/{}/seen", page.question()["id"].as_str().unwrap());
    let project = Program::connect(&world, "shop-dev", 8);
    assert_eq!(project.call(&world, "POST", &seen, Value::Null).0, 403);
    for _ in 0..60 {
        assert_eq!(page.call(&world, "POST", &seen, Value::Null).0, 204);
        world.pass(10.0);
        assert_eq!(program.answer(), None);
    }
    assert_eq!(page.call(&world, "POST", &seen, Value::Null).0, 204);
    world.pass(1.0);
    assert_eq!(program.answer().unwrap().0, 503);
    assert_eq!(*page.questions.borrow(), json!([]));

    let mut silent = get(SHOP);
    silent["isSilent"] = true.into();
    let (status, message) = program.call(&world, "POST", "/git", silent);
    assert_eq!((status, message.contains("asks nobody")), (503, true), "{message}");
}

#[test]
fn a_question_goes_away_with_its_program() {
    let mut world = World::new();
    project(&mut world, "shop");
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let [first, second] = [7, 8].map(|pid| Program::connect(&world, "shop-dev", pid));
    first.ask(&world, SHOP);
    second.ask(&world, SHOP);
    let question = page.question();
    drop(first);
    world.pass(2.0);
    assert_eq!(page.question()["id"], question["id"], "the other one still waits");
    drop(second);
    world.pass(2.0);
    assert_eq!(*page.questions.borrow(), json!([]));
    let path = format!("/questions/{}", question["id"].as_str().unwrap());
    assert_eq!(page.call(&world, "POST", &path, json!({ "allow": "project" })).0, 404);
    assert_eq!(list(&world)["logins"][0]["permissions"], json!([]));
}

fn sign_in(account: &str, secret: &str) -> Value {
    json!({ "allow": "project", "signIn": { "account": account, "secret": secret } })
}

#[test]
fn somebody_can_sign_in_right_there() {
    let mut world = World::new();
    project(&mut world, "shop");
    let vault = world.simulation.vault();
    vault.open("https://github.com/acme/", "ada", "token-1");
    vault.open("https://github.com/other/", "bob", "token-2");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    program.ask(&world, SHOP);
    assert_eq!(page.question()["logins"], json!([]));
    assert_eq!(page.answer(&world, sign_in("ada", "wrong")), "refused");
    assert_eq!(page.answer(&world, sign_in("bob", "token-2")), "hidden");
    assert_eq!(program.answer(), None, "the question is still open");
    assert_eq!(list(&world)["logins"], json!([]));
    assert_eq!(page.answer(&world, sign_in("ada", " token-1\n")), Value::Null);
    assert_eq!(program.answer(), Some((200, ANSWER.into())));
    let login = &list(&world)["logins"][0];
    assert_eq!(login["createdBy"]["container"], "shop-dev");
    assert_eq!(login["permissions"][0]["mayWrite"], true);
}

#[test]
fn a_login_that_the_server_refuses_has_to_be_new() {
    let mut world = World::new();
    project(&mut world, "shop");
    let vault = world.simulation.vault();
    vault.open("https://github.com/acme/", "ada", "token-1");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    program.ask(&world, SHOP);
    page.answer(&world, sign_in("ada", "token-1"));
    program.answer().unwrap();

    // A project cannot claim that the server refuses it.
    let mut erase = get(SHOP);
    erase["action"] = "erase".into();
    erase["text"] = format!("{}{ANSWER}", erase["text"].as_str().unwrap()).into();
    assert_eq!(program.call(&world, "POST", "/git", erase.clone()).0, 200);
    assert_eq!(program.call(&world, "POST", "/git", get(SHOP)), (200, ANSWER.into()));
    vault.close("token-1");
    vault.open("https://github.com/acme/", "ada", "token-3");
    assert_eq!(program.call(&world, "POST", "/git", erase).0, 200);

    program.ask(&world, SHOP);
    let question = page.question();
    assert_eq!(question["isRefused"], true);
    assert_eq!(question["logins"][0]["name"], "ada");
    let path = format!("/questions/{}", question["id"].as_str().unwrap());
    let old = page.call(&world, "POST", &path, json!({ "allow": "project" }));
    assert_eq!(old.0, 400, "the old one is of no use");
    assert_eq!(page.answer(&world, sign_in("ada", "token-3")), Value::Null);
    assert_eq!(program.answer().unwrap().1, "username=ada\npassword=token-3\n");
    assert_eq!(list(&world)["logins"].as_array().unwrap().len(), 1);
}

#[test]
fn a_project_sees_nothing_and_answers_nothing() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    let id = add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    program.ask(&world, SHOP);
    let question = page.question()["id"].as_str().unwrap().to_owned();
    let allow = json!({ "project": shop.id, "mayWrite": true, "gives": true });

    let attacker = Program::connect(&world, "shop-dev", 7);
    // An extension of the editor has a connection of the page, but not this right.
    let extension = world.engine.clone();
    for (method, path, body, for_extension) in [
        ("GET", String::new(), Value::Null, 200),
        ("GET", "?stream=1".into(), Value::Null, 200),
        ("GET", "/questions".into(), Value::Null, 403),
        ("GET", "/questions?stream=1".into(), Value::Null, 403),
        ("POST", format!("/questions/{question}"), json!({ "allow": "project" }), 403),
        ("POST", format!("/{id}/allow"), allow.clone(), 403),
        ("DELETE", format!("/refusals/{}", shop.id), Value::Null, 403),
        ("POST", "/variables".into(), json!({ "text": "A=1" }), 403),
        (
            "POST",
            String::new(),
            json!({ "kind": "git", "site": "github.com", "name": "ada", "secret": "other" }),
            403,
        ),
        ("DELETE", format!("/{id}"), Value::Null, 403),
        ("POST", format!("/{id}/forbid"), json!({ "project": "nobody" }), 204),
    ] {
        let (status, message) = attacker.call(&world, method, &path, body.clone());
        assert_eq!(status, 403, "{method} {path}: {message}");
        let response = request(&world, &extension, method, &path, body);
        assert_eq!(response.status, for_extension, "{method} {path} from an extension");
    }
    assert_eq!(program.answer(), None);
    assert_eq!(page.call(&world, "POST", &format!("/{id}/allow"), allow).0, 204);
    world.pass(0.1);
    assert_eq!(program.answer(), Some((200, ANSWER.into())), "it needs no question any more");
}

#[test]
fn other_containers_are_not_the_person() {
    let world = World::new();
    add(&world, "ada", "token-1");
    let options = |labels: Value| json!({ "HostConfig": { "Binds": [SOCKET] }, "Labels": labels });
    world.run("terminal", "sleep 1000", options(json!({ "cauldron.terminal": "" })));
    world.run("other", "sleep 1000", options(json!({})));
    let page = Page::open(&world);

    // Cauldron's own terminal belongs to no project.
    let own = Program::connect(&world, "terminal", 7);
    assert_eq!(own.call(&world, "POST", "/git", get(SHOP)), (200, ANSWER.into()));
    assert_eq!(own.call(&world, "GET", "", Value::Null).0, 200);
    assert_eq!(own.call(&world, "GET", "/questions", Value::Null).0, 403);

    let other = Program::connect(&world, "other", 7);
    assert_eq!(other.call(&world, "GET", "", Value::Null).0, 403);
    other.ask(&world, SHOP);
    assert_eq!(page.question()["asker"]["project"]["name"], "other");
    page.answer(&world, json!({ "allow": "project" }));
    assert_eq!(other.answer(), Some((200, ANSWER.into())));
    assert_eq!(list(&world)["logins"][0]["permissions"].as_array().unwrap().len(), 1);
    world.remove("other");
    let permissions = &list(&world)["logins"][0]["permissions"];
    assert_eq!(*permissions, json!([]), "it was only for the container");
}

#[test]
fn an_image_cannot_say_that_it_is_the_terminal() {
    let world = World::new();
    add(&world, "ada", "token-1");
    world.run("base", "true", json!({}));
    let commit = "/commit?container=base&repo=evil&changes=LABEL%20cauldron.terminal%3D1";
    assert_eq!(world.call("POST", commit, Value::Null).0, 201);
    assert_ne!(IMAGE, "evil");
    let options = json!({ "Image": "evil", "HostConfig": { "Binds": [SOCKET] } });
    world.run("trap", "sleep 1000", options);
    let labels = &world.inspect("trap")["Config"]["Labels"];
    assert_eq!(*labels, json!({}));
    let program = Program::connect(&world, "trap", 7);
    assert_eq!(program.call(&world, "POST", "/git", get(SHOP)).0, 503);
}

#[test]
fn a_new_project_with_an_old_name_has_to_ask() {
    let mut world = World::new();
    let first = project(&mut world, "shop");
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    program.ask(&world, SHOP);
    page.answer(&world, json!({ "allow": "project" }));
    program.answer().unwrap();
    world.remove("shop-dev");
    world.engine.remove_project(&first.id).unwrap();
    assert_eq!(list(&world)["logins"][0]["permissions"], json!([]));

    project(&mut world, "shop");
    let program = Program::connect(&world, "shop-dev", 7);
    program.ask(&world, SHOP);
    assert_eq!(program.answer(), None);
}

#[test]
fn what_somebody_takes_back_is_gone_at_once() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    let id = add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    let forbid = ("POST", format!("/{id}/forbid"), json!({ "project": shop.id }));
    for (method, path, body) in [forbid, ("DELETE", format!("/{id}"), Value::Null)] {
        let change = json!({ "project": shop.id, "mayWrite": true, "gives": true });
        page.call(&world, "POST", &format!("/{id}/allow"), change);
        assert_eq!(program.call(&world, "POST", "/git", get(SHOP)).0, 200);
        assert_eq!(page.call(&world, method, &path, body).0, 204);
        program.ask(&world, SHOP);
        assert_eq!(program.answer(), None);
        page.answer(&world, json!({ "allow": "no" }));
        program.answer().unwrap();
    }
}

#[test]
fn old_programs_ask_in_two_sentences() {
    let mut world = World::new();
    project(&mut world, "shop");
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 7);
    let text = |text: &str| json!({ "text": text });
    program.send(&world, "POST", "/askpass", text("Username for 'https://github.com': "));
    assert_eq!(page.question()["wants"]["site"], "github.com");
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(program.answer(), Some((200, "ada".into())));
    let secret = text("Password for 'https://ada@github.com': ");
    let answer = program.call(&world, "POST", "/askpass", secret);
    assert_eq!(answer, (200, "token-1".into()));

    program.send(&world, "POST", "/askpass", text("Enter passphrase for key '/a\u{202e}b': "));
    let wants = json!({
        "kind": "text", "prompt": "text", "text": "Enter passphrase for key '/a b':",
    });
    assert_eq!(page.question()["wants"], wants);
    page.answer(&world, json!({ "allow": "once", "text": "correct horse" }));
    assert_eq!(program.answer(), Some((200, "correct horse".into())));
    assert!(!list(&world).to_string().contains("horse"));
}

#[test]
fn a_clone_that_somebody_asks_for_needs_no_question() {
    let mut world = World::new();
    let [shop, blog] = ["shop", "blog"].map(|name| project(&mut world, name));
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let login = world.simulation.run(world.engine.sign_in(&shop, SHOP, false)).unwrap();
    assert_eq!((login.account.as_str(), login.secret.0.as_str()), ("ada", "token-1"));
    let permission = &list(&world)["logins"][0]["permissions"][0];
    assert_eq!((&permission["mayWrite"], &permission["gives"]), (&json!(false), &json!(false)));
    assert_eq!(*page.questions.borrow(), json!([]));

    // To push is something else, and without a login somebody has to sign in.
    for (address, write) in [(SHOP, true), ("https://git.example.com/x", false)] {
        let (engine, project) = (world.engine.clone(), blog.clone());
        let done = Rc::new(RefCell::new(None));
        let result = done.clone();
        world.engine.spawn(async move {
            *result.borrow_mut() = Some(engine.sign_in(&project, address, write).await.is_ok());
        });
        world.pass(0.1);
        assert_eq!(*done.borrow(), None);
        assert_eq!(page.question()["asker"]["project"]["name"], "blog");
        page.answer(&world, json!({ "allow": "no" }));
        assert_eq!(*done.borrow(), Some(false));
    }
}

#[test]
fn nobody_gets_a_secret_back() {
    let world = World::new();
    let texts = [
        json!({ "kind": "git", "site": "github.com", "name": "ada", "secret": "hidden-1" }),
        json!({ "kind": "variable", "name": "KEY", "secret": "hidden-2" }),
        json!({ "kind": "variable", "name": "KEY=x", "secret": "hidden-3" }),
        json!({ "kind": "variable", "name": "KEY", "secret": ["hidden-4"] }),
        json!({ "kind": "variable", "name": "KEY", "secret": "hidden-5", "hidden-6": 1 }),
    ];
    let mut seen = String::new();
    for body in texts {
        seen += &call(&world, &world.engine.for_page(), "POST", "", body).1.to_string();
    }
    for text in ["A=hidden-7\nexport B='hidden-8'\n", "A=1\nhidden-9\n"] {
        let body = json!({ "text": text });
        seen += &call(&world, &world.engine.for_page(), "POST", "/variables", body).1.to_string();
    }
    let logins = list(&world);
    seen += &logins.to_string();
    assert!(!seen.contains("hidden"), "{seen}");
    let names: Vec<_> = logins["logins"].as_array().unwrap().iter().map(|it| &it["name"]).collect();
    assert_eq!(names, ["ada", "KEY", "A", "B"]);
}

#[test]
fn the_disk_has_no_secret_in_plain_text() {
    let world = World::new();
    add(&world, "ada", "token-1");
    let changes = format!("{:?}", world.simulation.storage.changes());
    // The changes print their bytes as numbers.
    let plain = format!("{:?}", b"token-1");
    assert!(!changes.contains(plain.trim_matches(['[', ']'])));
    assert!(changes.contains("logins-0") && changes.contains("logins-1"));
}

#[test]
fn a_browser_that_is_killed_loses_at_most_the_last_change() {
    let world = World::new();
    let before = world.simulation.storage.changes().len();
    add(&world, "ada", "token-1");
    add(&world, "bob", "token-2");
    add(&world, "eve", "token-3");
    let changes = world.simulation.storage.changes();
    let mut last = 0;
    for end in before..=changes.len() {
        let storage = MemoryStorage::after(&changes[..end]);
        let world = World::in_simulation(Simulation::with_storage(storage));
        let logins = list(&world);
        assert_eq!(logins["lock"], "none");
        let count = logins["logins"].as_array().unwrap().len();
        assert!(count == last || count == last + 1, "{count} after {last}");
        assert!(world.simulation.warnings().is_empty());
        last = count;
    }
    assert_eq!(last, 3);
}

#[test]
fn without_the_key_the_list_starts_again() {
    let world = World::new();
    add(&world, "ada", "token-1");
    world.simulation.vault().lose_key();
    let world = world.restart();
    assert_eq!(list(&world)["lock"], "lost");
    assert_eq!(list(&world)["logins"], json!([]));
    assert!(world.simulation.warnings()[0].contains("another key"));
    add(&world, "bob", "token-2");
    assert_eq!(list(&world)["lock"], "none");
    let world = world.restart();
    assert_eq!(list(&world)["logins"][0]["name"], "bob");
}

#[test]
fn a_full_disk_is_no_secret() {
    let world = World::new();
    world.simulation.storage.set_full(true);
    let login = json!({ "kind": "variable", "name": "KEY", "secret": "x" });
    let (status, error) = call(&world, &world.engine.for_page(), "POST", "", login);
    assert_eq!(status, 500);
    assert!(error["message"].as_str().unwrap().contains("no space left"), "{error}");
}

// --- Git's requests through the machine

fn wanted(address: &str, write: bool, refused: Option<&str>) -> Value {
    json!({ "address": address, "write": write, "realm": "GitHub", "refused": refused, "isSilent": false })
}

/// Starts a container with these labels of Cauldron in a project.
fn labelled(world: &mut World, project: &Rc<Project>, name: &str, labels: Value) {
    let engine = world.engine.for_environment(project);
    let person = std::mem::replace(&mut world.engine, engine);
    world.run(name, "sleep 1000", json!({ "Labels": labels }));
    world.engine = person;
}

#[test]
fn git_pushes_with_a_login_that_the_container_never_sees() {
    let mut world = World::new();
    project(&mut world, "shop");
    let id = add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let pid = exec(&world, "shop-dev", &["sleep", "500"]);
    let git = Program::gateway(&world, "shop-dev", pid);
    git.send(&world, "POST", "/sign-in", wanted(SHOP, true, None));
    let question = page.question();
    assert_eq!(question["asker"]["command"], "sleep 500");
    assert_eq!(question["wants"]["gives"], false);
    assert_eq!(question["wants"]["write"], true);
    page.answer(&world, json!({ "allow": "project" }));
    let given = json!({ "id": id, "account": "ada", "secret": "token-1" });
    let (status, text) = git.answer().unwrap();
    assert_eq!((status, serde_json::from_str::<Value>(&text).unwrap()), (200, given));

    // What the machine gets, no program gets, although the project may use the login.
    let program = Program::connect(&world, "shop-dev", pid);
    let (status, text) = program.call(&world, "POST", "/sign-in", wanted(SHOP, true, None));
    assert_eq!((status, text.as_str()), (403, "No program gets a login this way"));
    let (status, _) =
        call(&world, &world.engine.for_page(), "POST", "/sign-in", wanted(SHOP, true, None));
    assert_eq!(status, 403);
    program.ask(&world, SHOP);
    assert_eq!(page.question()["wants"]["gives"], true, "to have it is another question");
    page.answer(&world, json!({ "allow": "no" }));

    // The server does not accept it any more.
    git.send(&world, "POST", "/sign-in", wanted(SHOP, true, Some(&id)));
    assert_eq!(page.question()["isRefused"], true);
    page.answer(&world, json!({ "allow": "no" }));
    assert_eq!(git.answer().unwrap().0, 403);
}

#[test]
fn cauldron_signs_in_where_people_work_and_for_nobody_else() {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    let environment = "cauldron.environment";
    let source = json!({ "git": "https://git.example.com:3000/acme/shop.git" }).to_string();
    let labels = json!({ environment: "shop", "cauldron.environment.source": source });
    labelled(&mut world, &shop, "shop-dev", labels.clone());
    // A stranger's program says the same about another container.
    let engine = world.engine.for_project(&shop);
    let person = std::mem::replace(&mut world.engine, engine);
    let settings = json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"], "Labels": labels });
    world.call("POST", "/containers/create?name=shop-db", settings);
    world.post("/containers/shop-db/start");
    world.engine = person;
    world.run("alone", "sleep 1000", json!({ "Labels": { environment: "shop" } }));

    let hosts = |world: &World, name: &str| {
        let id = world.inspect(name)["Id"].as_str().unwrap().to_owned();
        world.simulation.runtime().spec(&id).unwrap().program.git_hosts
    };
    let usual =
        ["bitbucket.org", "codeberg.org", "git.example.com:3000", "github.com", "gitlab.com"];
    assert_eq!(hosts(&world, "shop-dev"), usual);
    assert_eq!(hosts(&world, "shop-db"), [""; 0]);
    assert_eq!(hosts(&world, "alone"), [""; 0]);
    // The same containers have an agent for SSH.
    for (name, has_agent) in [("shop-dev", true), ("shop-db", false), ("alone", false)] {
        let id = world.inspect(name)["Id"].as_str().unwrap().to_owned();
        let spec = world.simulation.runtime().spec(&id).unwrap();
        let is_agent = |it: &Mount| matches!(it, Mount::SshAgent { .. });
        assert_eq!(spec.mounts.iter().any(is_agent), has_agent, "{name}");
        let socket = "SSH_AUTH_SOCK=/run/cauldron-ssh.sock".to_owned();
        assert_eq!(spec.program.env.contains(&socket), has_agent, "{name}");
    }
    let login = json!({ "kind": "git", "site": "git.acme.com", "name": "ada", "secret": "1" });
    call(&world, &world.engine.for_page(), "POST", "", login);
    world.post("/containers/shop-dev/restart");
    assert!(hosts(&world, "shop-dev").contains(&"git.acme.com".into()));
}

#[test]
fn a_new_project_may_read_what_somebody_has_chosen_and_nothing_else() {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    add(&world, "ada", "token-1");
    let page = Page::open(&world);
    let labels = json!({
        "cauldron.environment.helper": "shop",
        "cauldron.environment.clones": "https://github.com/acme/shop",
    });
    labelled(&mut world, &shop, "cauldron-helper-1", labels);
    let git = Program::gateway(&world, "cauldron-helper-1", 7);
    let (status, _) = git.call(&world, "POST", "/sign-in", wanted(SHOP, false, None));
    assert_eq!(status, 200, "nobody is asked");
    let permission = &list(&world)["logins"][0]["permissions"][0];
    assert_eq!(
        (&permission["at"], &permission["mayWrite"]),
        (&json!("github.com/acme/shop"), &json!(false))
    );

    // A submodule in the repository of a stranger.
    let other = "https://github.com/ada/diary.git";
    git.send(&world, "POST", "/sign-in", wanted(other, false, None));
    let question = page.question();
    assert_eq!(question["wants"]["repository"], "ada/diary");
    assert_eq!(question["asker"]["container"], "shop");
    assert_eq!(question["asker"]["command"], "git submodule update");
    page.answer(&world, json!({ "allow": "no" }));
    assert_eq!(git.answer().unwrap().0, 403);
    // Git tries it twice by itself. Another submodule is another question.
    let (status, _) = git.call(&world, "POST", "/sign-in", wanted(other, false, None));
    assert_eq!(status, 403, "nobody is asked again");
    let another = "https://github.com/ada/letters.git";
    git.send(&world, "POST", "/sign-in", wanted(another, false, None));
    assert_eq!(page.question()["wants"]["repository"], "ada/letters");
    page.answer(&world, json!({ "allow": "no" }));
    git.answer();
    // To write is always a question.
    git.send(&world, "POST", "/sign-in", wanted(SHOP, true, None));
    assert_eq!(page.question()["wants"]["write"], true);
}

/// Somebody kills `git`, and `git remote-http` goes on without noticing.
#[test]
fn a_question_goes_away_with_the_command_in_it() {
    let mut world = World::new();
    add(&world, "ada", "token-1");
    project(&mut world, "shop");
    let page = Page::open(&world);
    let pid = exec(&world, "shop-dev", &["sleep", "5"]);
    let git = Program::connect(&world, "shop-dev", pid);
    git.ask(&world, SHOP);
    assert_eq!(page.question()["asker"]["command"], "sleep 5");
    world.pass(3.0);
    page.question();
    assert!(git.answer().is_none());
    world.pass(4.0);
    assert_eq!(*page.questions.borrow(), json!([]));
    let (status, message) = git.answer().unwrap();
    assert_eq!((status, message.contains("has ended")), (503, true), "{message}");
}

/// The tools of an agent are in the page, and the agent is in `shop-dev`.
fn act(
    world: &World,
    act: &str,
    what: &str,
    command: Option<&str>,
) -> Rc<RefCell<Option<(u16, String)>>> {
    let body = json!({ "agent": "Claude Code", "act": act, "what": what, "command": command });
    let request = wci_core::Request {
        method: "POST".into(),
        path: "/cauldron/v1/access/ask".into(),
        headers: [("x-cauldron-as".to_owned(), "shop-dev".to_owned())].into(),
        body: body.to_string().into(),
        ..Default::default()
    };
    let answer = Rc::new(RefCell::new(None));
    let (engine, slot) = (world.engine.clone(), answer.clone());
    world.engine.spawn(async move {
        let mut response = engine.request(request).await;
        let mut text = Vec::new();
        while let Some(part) = response.body.next().await {
            text.extend(part.unwrap());
        }
        *slot.borrow_mut() = Some((response.status, String::from_utf8(text).unwrap()));
    });
    world.pass(0.1);
    answer
}

#[test]
fn an_agent_asks_before_it_changes_a_container() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    let person = world.engine.clone();
    world.engine = person.for_project(&shop);
    world.run("shop-db", "sleep 1000", json!({}));
    world.engine = person;
    world.run("mine", "sleep 1000", json!({}));

    let nobody = act(&world, "stop", "shop-db", None);
    assert_eq!(nobody.borrow().as_ref().unwrap().0, 503);
    let page = Page::open(&world);

    let first = act(&world, "run", "shop-db", Some("psql -c 'select 1'"));
    let question = page.question();
    assert_eq!(question["asker"]["agent"], "Claude Code");
    assert_eq!(question["asker"]["container"], "shop-dev");
    let wants = json!({ "kind": "act", "act": "run", "what": "shop-db", "command": "psql -c 'select 1'", "isSocket": false });
    assert_eq!(question["wants"], wants);
    assert_eq!(*first.borrow(), None, "it waits");
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(first.borrow().as_ref().unwrap().0, 204);

    // The same command is another question, and a no counts for a while.
    let second = act(&world, "run", "shop-db", Some("psql -c 'select 1'"));
    page.answer(&world, json!({ "allow": "no" }));
    let (status, message) = second.borrow().clone().unwrap();
    assert_eq!(status, 403);
    assert!(
        message.contains("The person said no: do not run `psql -c 'select 1'` in shop-db."),
        "{message}"
    );
    assert_eq!(
        act(&world, "run", "shop-db", Some("psql -c 'select 1'")).borrow().as_ref().unwrap().0,
        403
    );

    // Nobody is asked about what does not work anyway.
    labelled(&mut world, &shop, "work", json!({ "cauldron.environment": "shop" }));
    assert_eq!(act(&world, "stop", "mine", None).borrow().as_ref().unwrap().0, 404);
    assert_eq!(act(&world, "stop", "work", None).borrow().as_ref().unwrap().0, 403);
    assert_eq!(page.questions.borrow().as_array().unwrap().len(), 0);

    act(&world, "stop", "shop-db", None);
    page.answer(&world, json!({ "allow": "project" }));
    assert_eq!(act(&world, "create", "redis:8", None).borrow().as_ref().unwrap().0, 204);
    let access = world.get("/cauldron/v1/access/shop");
    assert_eq!(access["lines"][1]["state"], "always");
    assert_eq!(access["lines"][1]["used"]["by"]["agent"], "Claude Code");

    let never = json!({ "id": "agents/change", "state": "never" });
    assert_eq!(world.call("POST", "/cauldron/v1/access/shop", never).0, 200);
    let (status, message) = act(&world, "create", "redis:8", None).borrow().clone().unwrap();
    assert_eq!(status, 403);
    assert!(message.contains("Agents cannot change containers of shop"), "{message}");

    // Programs in the container cannot ask in the name of an agent.
    let program = Program::connect(&world, "shop-dev", 1);
    let body = json!({ "agent": "Claude Code", "act": "create", "what": "redis:8" });
    let (status, _) = program.call(&world, "POST", "/cauldron/v1/access/ask", body);
    assert_eq!(status, 403);
}

/// What a person has chosen for Docker's socket in a project.
fn docker(world: &World, project: &str, state: &str) {
    let change = json!({ "id": "containers/docker", "state": state });
    let path = format!("/cauldron/v1/access/{project}");
    assert_eq!(world.call_as_page("POST", &path, change).0, 200);
}

/// `shop` with a database that runs, and a window with somebody in front of it.
fn shop(state: &str) -> (World, Rc<Project>, Page) {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    let person = world.engine.clone();
    world.engine = person.for_project(&shop);
    world.run("shop-db", "sleep 1000", json!({}));
    world.engine = person;
    docker(&world, "shop", state);
    let page = Page::open(&world);
    (world, shop, page)
}

#[test]
fn another_project_needs_an_explicit_yes() {
    let (mut world, _, page) = shop("always");
    let blog = project(&mut world, "blog");
    let program = Program::connect(&world, "shop-dev", 1);
    let access = "/cauldron/v1/access/shop";
    let path = "/v1.45/containers/blog-dev/json";
    let change = |state| {
        let line = json!({ "id": format!("projects/{}", blog.id), "state": state });
        let (status, answer) = world.call_as_page("POST", access, line);
        assert_eq!(status, 200, "{answer}");
        assert_eq!(answer["lines"][3]["state"], state);
    };
    let get = |path: &str| program.call(&world, "GET", path, Value::Null);
    let other = world.inspect("blog-dev")["Id"].as_str().unwrap().to_owned();
    assert_eq!(get(path).0, 404);
    assert_eq!(world.get(access)["lines"][3]["state"], "never");
    change("asks");
    assert!(!get("/v1.45/containers/json").1.contains("blog"));
    assert_eq!(get(&format!("/v1.45/containers/{}/json", &other[..12])).0, 404);
    assert_eq!(get("/v1.45/containers/unknown/json").0, 404);
    docker(&world, "shop", "never");
    assert_eq!(get(path).0, 403);
    docker(&world, "shop", "always");
    assert_eq!(*page.questions.borrow(), json!([]));

    program.send(&world, "GET", path, Value::Null);
    assert_eq!(program.answer(), None);
    let question = page.question();
    assert_eq!(question["asker"]["project"]["name"], "shop");
    assert_eq!(question["wants"]["kind"], "project");
    assert_eq!(question["wants"]["project"]["name"], "blog");
    let answer = format!("/questions/{}", question["id"].as_str().unwrap());
    assert_eq!(page.call(&world, "POST", &answer, json!({ "allow": "once" })).0, 400);
    assert_eq!(world.get(access)["lines"][3]["state"], "asks");
    page.answer(&world, json!({ "allow": "no" }));
    assert_eq!(program.answer().unwrap().0, 404);
    assert_eq!(get(path).0, 404, "no repeated question after a no");
    world.pass(601.0);

    program.send(&world, "GET", path, Value::Null);
    let second = Program::connect(&world, "shop-dev", 1);
    second.send(&world, "GET", path, Value::Null);
    assert_eq!(second.answer(), None);
    page.answer(&world, json!({ "allow": "project" }));
    assert_eq!(program.answer().unwrap().0, 200);
    assert_eq!(second.answer().unwrap().0, 200);
    assert_eq!(world.get(access)["lines"][3]["state"], "always");
    change("never");
    assert_eq!(get(path).0, 404);
}

#[test]
fn another_project_is_a_separate_choice_from_allowing_a_docker_command() {
    let (mut world, _, page) = shop("asks");
    project(&mut world, "blog");
    let theirs = Program::connect(&world, "blog-dev", 1);
    let ours = Program::connect(&world, "shop-dev", 1);
    let access = "/cauldron/v1/access/shop";
    for kind in ["networks", "volumes"] {
        let path = format!("/v1.45/{kind}/create");
        let name = format!("blog-{kind}");
        assert_eq!(theirs.call(&world, "POST", &path, json!({ "Name": name })).0, 201);
        let ask = json!({ "id": "projects/blog", "state": "asks" });
        assert_eq!(world.call_as_page("POST", access, ask).0, 200);
        let path = format!("/v1.45/{kind}/{name}");
        ours.send(&world, "DELETE", &path, Value::Null);
        assert_eq!(page.question()["wants"]["kind"], "project");
        page.answer(&world, json!({ "allow": "project" }));
        assert_eq!(page.question()["wants"]["kind"], "act");
        assert_eq!(ours.answer(), None);
        page.answer(&world, json!({ "allow": "no" }));
        assert_eq!(ours.answer().unwrap().0, 403);
        assert_eq!(ours.call(&world, "GET", &path, Value::Null).0, 200);
    }
    page.close(&world);
    world.pass(10.0);
    let world = world.restart();
    let lines = &world.get(access)["lines"];
    assert_eq!(lines[2]["state"], "asks");
    assert_eq!(lines[3]["state"], "always");
}

/// `shop` may ask for `blog`, whose container has the volume `blog-data`.
fn shop_that_asks() -> (World, Rc<Project>, Page) {
    let (mut world, _, page) = shop("always");
    let blog = project(&mut world, "blog");
    let theirs = Program::connect(&world, "blog-dev", 1);
    for (kind, name) in [("volumes", "blog-data"), ("networks", "blog-net")] {
        let path = format!("/v1.45/{kind}/create");
        assert_eq!(theirs.call(&world, "POST", &path, json!({ "Name": name })).0, 201);
    }
    choose(&world, "asks");
    (world, blog, page)
}

/// What the person has chosen for `blog` on the page of `shop`.
fn choose(world: &World, state: &str) {
    let line = json!({ "id": "projects/blog", "state": state });
    let (status, answer) = world.call_as_page("POST", "/cauldron/v1/access/shop", line);
    assert_eq!(status, 200, "{answer}");
}

/// The state of the only other project.
fn chosen(world: &World) -> Value {
    world.get("/cauldron/v1/access/shop")["lines"][3]["state"].clone()
}

const BLOG_DEV: &str = "/v1.45/containers/blog-dev/json";

#[test]
fn a_question_about_another_project_says_what_a_program_wants() {
    let (world, _, page) = shop_that_asks();
    let port = json!({ "container": world.inspect("blog-dev")["Id"], "port": 5432 });
    let create = |host: Value, networks: Value| json!({ "Image": IMAGE, "HostConfig": host, "NetworkingConfig": { "EndpointsConfig": networks } });
    let new = "/v1.45/containers/create";
    let none = || json!({});
    let ours = Program::connect(&world, "shop-dev", 1);
    let made = ours.call(&world, "POST", "/v1.45/networks/create", json!({ "Name": "shop-net" }));
    assert_eq!(made.0, 201);
    let mount = json!([{ "Type": "volume", "Source": "blog-data", "Target": "/x" }]);
    for (method, path, body, kind, name) in [
        ("GET", BLOG_DEV, Value::Null, "container", "blog-dev"),
        (
            "POST",
            "/v1.45/containers/blog-dev/exec",
            json!({ "Cmd": ["ls"] }),
            "container",
            "blog-dev",
        ),
        ("GET", "/v1.45/networks/blog-net", Value::Null, "network", "blog-net"),
        ("DELETE", "/v1.45/volumes/blog-data", Value::Null, "volume", "blog-data"),
        ("GET", "/cauldron/v1/files?volume=blog-data&path=/", Value::Null, "volume", "blog-data"),
        (
            "GET",
            "/cauldron/v1/files?container=blog-dev&path=/",
            Value::Null,
            "container",
            "blog-dev",
        ),
        ("POST", "/cauldron/v1/access/port", port, "port", "5432"),
        ("POST", "/v1.45/commit?container=blog-dev", json!({}), "container", "blog-dev"),
        // Those that are only in the body.
        (
            "POST",
            "/v1.45/networks/shop-net/connect",
            json!({ "Container": "blog-dev" }),
            "container",
            "blog-dev",
        ),
        ("POST", new, create(json!({ "Binds": ["blog-data:/x"] }), none()), "volume", "blog-data"),
        ("POST", new, create(json!({ "Mounts": mount }), none()), "volume", "blog-data"),
        (
            "POST",
            new,
            create(json!({ "VolumesFrom": ["blog-dev:ro"] }), none()),
            "container",
            "blog-dev",
        ),
        (
            "POST",
            new,
            create(json!({ "NetworkMode": "container:blog-dev" }), none()),
            "container",
            "blog-dev",
        ),
        ("POST", new, create(json!({ "NetworkMode": "blog-net" }), none()), "network", "blog-net"),
        ("POST", new, create(none(), json!({ "blog-net": {} })), "network", "blog-net"),
    ] {
        let is_port = kind == "port";
        let program = match is_port {
            true => Program::gateway(&world, "shop-dev", 1),
            false => Program::connect(&world, "shop-dev", 1),
        };
        program.send(&world, method, path, body);
        assert_eq!(program.answer(), None, "{path}");
        let wants = page.question()["wants"].clone();
        assert_eq!(wants["thing"], json!({ "kind": kind, "name": name }), "{path}");
        assert_eq!(wants["project"]["name"], "blog");
        // Each of them could be the third no.
        page.answer(&world, json!({ "allow": "no" }));
        let (status, text) = program.answer().unwrap();
        if is_port {
            // The person has seen the question, so the window does not show a notice as well.
            assert!(text.contains(r#""may":false"#) && text.contains(r#""asks":true"#), "{text}");
        } else {
            assert!([400, 404, 409].contains(&status), "{path}: {status} {text}");
        }
        assert_eq!(chosen(&world), "asks");
        let again = json!({ "id": "programs/questions", "state": "asks" });
        world.call_as_page("POST", "/cauldron/v1/access/shop", again);
        world.pass(601.0);
    }
    assert_eq!(world.names(), ["blog-dev", "shop-db", "shop-dev"], "none is left over");
}

#[test]
fn a_container_can_have_a_volume_of_another_project_after_a_yes() {
    let (world, _, page) = shop_that_asks();
    let program = Program::connect(&world, "shop-dev", 1);
    let body = json!({ "Image": IMAGE, "HostConfig": { "Binds": ["blog-data:/x"] } });
    let create = |body: &Value| {
        program.send(&world, "POST", "/v1.45/containers/create?name=worker", body.clone())
    };
    // Nobody is asked about a name that is only taken.
    choose(&world, "never");
    create(&body);
    let taken =
        "The volume name \"blog-data\" is already in use by another environment. Choose another one.";
    assert_eq!(program.answer().unwrap(), (409, taken.into()));
    choose(&world, "asks");
    create(&body);
    page.answer(&world, json!({ "allow": "project" }));
    assert_eq!(program.answer().unwrap().0, 201);
    assert_eq!(world.inspect("worker")["Mounts"][0]["Name"], "blog-data");
}

#[test]
fn many_programs_at_once_are_one_question() {
    let (world, _, page) = shop_that_asks();
    let port = json!({ "container": world.inspect("blog-dev")["Id"], "port": 5432 });
    let programs: Vec<Program> = (0..20)
        .map(|number| match number % 3 {
            0 => {
                let program = Program::gateway(&world, "shop-dev", 1);
                program.send(&world, "POST", "/cauldron/v1/access/port", port.clone());
                program
            }
            1 => {
                let program = Program::connect(&world, "shop-dev", 1);
                program.send(&world, "GET", BLOG_DEV, Value::Null);
                program
            }
            _ => {
                let program = Program::connect(&world, "shop-dev", 1);
                program.send(&world, "GET", "/v1.45/volumes/blog-data", Value::Null);
                program
            }
        })
        .collect();
    assert_eq!(page.question()["behind"], 0);
    page.answer(&world, json!({ "allow": "no" }));
    assert_eq!(*page.questions.borrow(), json!([]));
    for program in &programs {
        let (status, text) = program.answer().expect("one answer is for all of them");
        assert!(status == 404 || text.contains("\"may\":false"), "{status} {text}");
    }
    // It was one no, and not twenty, after which nobody would be asked any more.
    world.pass(601.0);
    programs[1].send(&world, "GET", BLOG_DEV, Value::Null);
    page.answer(&world, json!({ "allow": "project" }));
    assert_eq!(programs[1].answer().unwrap().0, 200);
}

#[test]
fn a_question_about_another_project_ends_with_what_is_chosen_in_access() {
    let (world, _, page) = shop_that_asks();
    let program = Program::connect(&world, "shop-dev", 1);
    let ask = || program.send(&world, "GET", BLOG_DEV, Value::Null);
    let no_question = || assert_eq!(*page.questions.borrow(), json!([]));

    ask();
    let old = format!("/questions/{}", page.question()["id"].as_str().unwrap());
    choose(&world, "never");
    world.pass(0.1);
    no_question();
    assert_eq!(program.answer().unwrap().0, 404);
    // A window can still have it on the screen.
    choose(&world, "asks");
    assert_eq!(page.call(&world, "POST", &old, json!({ "allow": "project" })).0, 404);
    assert_eq!(chosen(&world), "asks");

    ask();
    choose(&world, "always");
    world.pass(0.1);
    no_question();
    assert_eq!(program.answer().unwrap().0, 200);

    // Whoever chooses it again after a no wants to hear the question.
    choose(&world, "asks");
    ask();
    page.answer(&world, json!({ "allow": "no" }));
    assert_eq!(program.answer().unwrap().0, 404);
    choose(&world, "never");
    choose(&world, "asks");
    ask();
    page.question();
    choose(&world, "always");
    world.pass(0.1);
    assert_eq!(program.answer().unwrap().0, 200);

    // Without Docker, there is nothing to ask for. Ports are something else.
    choose(&world, "asks");
    ask();
    docker(&world, "shop", "never");
    world.pass(0.1);
    no_question();
    assert_eq!(program.answer().unwrap().0, 403);
    let machine = Program::gateway(&world, "shop-dev", 1);
    let port = json!({ "container": world.inspect("blog-dev")["Id"], "port": 5432 });
    machine.send(&world, "POST", "/cauldron/v1/access/port", port);
    assert_eq!(page.question()["wants"]["thing"]["kind"], "port");
}

#[test]
fn a_question_ends_with_the_connection_that_has_asked() {
    let (world, _, page) = shop_that_asks();
    let machine = Program::gateway(&world, "shop-dev", 1);
    let port = json!({ "container": world.inspect("blog-dev")["Id"], "port": 5432 });
    machine.send(&world, "POST", "/cauldron/v1/access/port", port);
    page.question();
    drop(machine);
    world.pass(2.0);
    assert_eq!(*page.questions.borrow(), json!([]));
    assert_eq!(chosen(&world), "asks");
}

#[test]
fn an_answer_is_only_for_the_two_projects_that_somebody_has_read() {
    let (world, blog, page) = shop_that_asks();
    let program = Program::connect(&world, "shop-dev", 1);
    program.send(&world, "GET", BLOG_DEV, Value::Null);
    let old = page.question();
    let answer = |id: &Value| {
        let path = format!("/questions/{}", id["id"].as_str().unwrap());
        page.call(&world, "POST", &path, json!({ "allow": "project" })).0
    };
    world.simulation.run(world.engine.rename_project(&blog, "notes", vec![])).unwrap();
    world.pass(0.1);
    // The program still waits, now for an answer about the new name.
    assert_eq!(answer(&old), 404);
    assert_eq!(chosen(&world), "asks");
    assert_eq!(program.answer(), None);
    let new = page.question();
    assert_eq!(new["wants"]["project"]["name"], "notes");

    // The same if the one that asks has another name.
    let shop = world.engine.project_named("shop").unwrap();
    world.simulation.run(world.engine.rename_project(&shop, "store", vec![])).unwrap();
    world.pass(0.1);
    assert_eq!(answer(&new), 404);
    assert_eq!(page.question()["asker"]["project"]["name"], "store");
    page.answer(&world, json!({ "allow": "project" }));
    assert_eq!(program.answer().unwrap().0, 200);
    assert_eq!(world.get("/cauldron/v1/access/store")["lines"][3]["state"], "always");
}

#[test]
fn nobody_can_answer_for_a_project_that_is_gone() {
    let (mut world, blog, page) = shop_that_asks();
    let program = Program::connect(&world, "shop-dev", 1);
    program.send(&world, "GET", "/v1.45/volumes/blog-data", Value::Null);
    let old = page.question();
    world.remove("blog-dev");
    world.engine.remove_project(&blog.id).unwrap();
    world.pass(0.1);
    assert_eq!(*page.questions.borrow(), json!([]));
    assert_eq!(program.answer().unwrap().0, 404);
    let path = format!("/questions/{}", old["id"].as_str().unwrap());
    assert_eq!(page.call(&world, "POST", &path, json!({ "allow": "project" })).0, 404);

    // The next one with this name is another project.
    project(&mut world, "blog");
    assert_eq!(chosen(&world), "never");
}

#[test]
fn from_the_beginning_nobody_is_asked_about_docker() {
    let mut world = World::new();
    project(&mut world, "shop");
    let page = Page::open(&world);
    let program = Program::connect(&world, "shop-dev", 1);
    let new = json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"] });
    let (status, _) = program.call(&world, "POST", "/v1.45/containers/create?name=shop-db", new);
    assert_eq!(status, 201);
    let (status, _) = program.call(&world, "DELETE", "/v1.45/containers/shop-db", Value::Null);
    assert_eq!(status, 204);
    assert_eq!(page.questions.borrow().as_array().unwrap().len(), 0);
    let line = &world.get("/cauldron/v1/access/shop")["lines"][2];
    assert_eq!((&line["id"], &line["state"]), (&json!("containers/docker"), &json!("always")));
    assert_eq!(line["used"]["by"]["container"], "shop-dev");
}

#[test]
fn after_three_nos_somebody_lets_a_project_ask_again() {
    let (world, _, page) = shop("asks");
    let access = || world.get("/cauldron/v1/access/shop");
    assert_eq!(access()["running"][0], "shop-db");
    for path in ["stop", "restart", "pause"] {
        let program = Program::connect(&world, "shop-dev", 1);
        program.send(&world, "POST", &format!("/v1.45/containers/shop-db/{path}"), Value::Null);
        page.answer(&world, json!({ "allow": "no" }));
    }
    let line = &access()["lines"][3];
    assert_eq!((&line["id"], &line["state"]), (&json!("programs/questions"), &json!("never")));
    let change = json!({ "id": "programs/questions", "state": "asks" });
    let (status, access) = world.call_as_page("POST", "/cauldron/v1/access/shop", change);
    assert_eq!(status, 200);
    assert_ne!(access["lines"][3]["id"], "programs/questions");
    let new = Program::connect(&world, "shop-dev", 1);
    new.send(&world, "POST", "/v1.45/containers/shop-db/stop", Value::Null);
    assert_eq!(page.question()["wants"]["act"], "stop");
}

#[test]
fn never_is_a_wall_for_all_programs_of_a_project() {
    let (mut world, _, page) = shop("never");
    let program = Program::connect(&world, "shop-dev", 1);
    for (method, path) in [
        ("GET", "/v1.45/containers/json"),
        ("GET", "/v1.45/containers/shop-db/json"),
        ("GET", "/v1.45/events"),
        ("GET", "/cauldron/v1/files?container=shop-db&path=/etc"),
        ("POST", "/v1.45/containers/shop-db/stop"),
        // The same in other ways.
        ("POST", "/cauldron/../v1.45/containers/shop-db/stop"),
        ("POST", "/v1.45/%63ontainers/shop-db/stop"),
        ("post", "/v1.45/containers/shop-db/stop"),
        ("DELETE", "/v1.45/containers/shop-db?force=1"),
        ("POST", "/v1.45/build"),
        ("POST", "/cauldron/v1/connect?container=shop-db&port=5432"),
        ("POST", "/cauldron/v1/http"),
        ("POST", "/cauldron/v1/terminals"),
        ("POST", "/cauldron/v1/access/shop"),
        ("GET", "/cauldron/v1/access/shop"),
        ("GET", "/cauldron/v1/logins/questions?stream=1"),
    ] {
        let (status, message) = program.call(&world, method, path, Value::Null);
        assert!(status == 403 || status == 404, "{method} {path}: {status} {message}");
    }
    let (status, message) = program.call(&world, "GET", "/v1.45/containers/json", Value::Null);
    assert_eq!(status, 403);
    assert_eq!(
        message,
        "Programs in the containers of shop may not use Docker. A person can change that: click shop at the top left, then Access."
    );
    // Also with this, so that `docker` can say what is wrong.
    assert_eq!(program.call(&world, "GET", "/v1.45/_ping", Value::Null).0, 200);
    assert_eq!(world.state("shop-db"), "running 0");
    assert_eq!(page.questions.borrow().as_array().unwrap().len(), 0);
    let refused = &world.get("/cauldron/v1/access/shop")["refused"];
    assert_eq!(refused[0]["request"], "GET /containers/json");
    // Logins have questions of their own.
    program.ask(&world, SHOP);
    assert_eq!(page.question()["wants"]["kind"], "git");

    // A project that may use everything has not been asked for this.
    let all = json!({ "id": "projects/everything", "state": "always" });
    assert_eq!(world.call_as_page("POST", "/cauldron/v1/access/shop", all).0, 200);
    let program = Program::connect(&world, "shop-dev", 1);
    let (status, _) = program.call(&world, "GET", "/v1.45/containers/json", Value::Null);
    assert_eq!(status, 403);

    // It is still there after a restart, and does not count for others.
    world = world.restart();
    let line = &world.get("/cauldron/v1/access/shop")["lines"][2];
    assert_eq!(line["state"], "never");
    project(&mut world, "blog");
    let other = Program::connect(&world, "blog-dev", 1);
    assert_eq!(other.call(&world, "GET", "/v1.45/containers/json", Value::Null).0, 200);
}

#[test]
fn a_command_waits_for_a_person() {
    let (world, _, page) = shop("asks");
    let first = exec(&world, "shop-dev", &["sleep", "500"]);
    let program = Program::connect(&world, "shop-dev", first);

    // Looking around is free, and so is what does nothing yet.
    assert_eq!(program.call(&world, "GET", "/v1.45/containers/json", Value::Null).0, 200);
    let network = json!({ "Name": "net" });
    assert_eq!(program.call(&world, "POST", "/v1.45/networks/create", network).0, 201);

    let new = json!({
        "Image": IMAGE, "Cmd": ["sh", "-c", "sleep 1000"], "HostConfig": { "Binds": ["data:/data"] }
    });
    program.send(&world, "POST", "/v1.45/containers/create?name=shop-cache", new);
    assert!(program.answer().is_none(), "it waits");
    let wants = page.question()["wants"].clone();
    assert_eq!((&wants["act"], &wants["what"]), (&json!("create"), &json!(IMAGE)));
    let command = format!("docker run -v data:/data {IMAGE} sh -c 'sleep 1000'");
    assert_eq!(wants["command"], command);
    assert_eq!(world.names(), ["shop-db", "shop-dev"]);
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(program.answer().unwrap().0, 201);

    // The same program goes on with it, and nobody else does: no child, no parent, no neighbour.
    let start = "/v1.45/containers/shop-cache/start";
    for pid in [1, exec(&world, "shop-dev", &["sleep", "600"])] {
        let other = Program::connect(&world, "shop-dev", pid);
        other.send(&world, "POST", start, Value::Null);
        assert!(other.answer().is_none(), "{pid} has to ask");
        assert_eq!(page.question()["wants"]["act"], "start");
        drop(other);
        world.pass(2.0);
        assert_eq!(page.questions.borrow().as_array().unwrap().len(), 0);
    }
    assert_eq!(program.call(&world, "POST", start, Value::Null).0, 204);

    // Another container is another question, also for the same program.
    program.send(&world, "POST", "/v1.45/containers/shop-db/stop", Value::Null);
    assert_eq!(page.question()["wants"]["what"], "shop-db");
    page.answer(&world, json!({ "allow": "no" }));
    let (status, message) = program.answer().unwrap();
    assert_eq!(status, 403);
    assert_eq!(
        message,
        "shop has to ask before it uses Docker. The person said no: do not stop shop-db."
    );
    // The other way to the same thing does not ask again.
    assert_eq!(act(&world, "stop", "shop-db", None).borrow().as_ref().unwrap().0, 403);
    assert_eq!(world.state("shop-db"), "running 0");
}

#[test]
fn there_is_no_way_around_the_question() {
    let (mut world, shop, page) = shop("asks");
    let asks = |world: &World, program: &Program, method: &str, path: &str, body: Value| {
        program.send(world, method, path, body);
        let answer = program.answer();
        assert!(answer.is_none(), "{method} {path} did not wait: {answer:?}");
        page.question()["wants"].clone()
    };

    // Everything that is not on the list.
    for (method, path, command) in [
        ("DELETE", "/v1.45/volumes/data", "docker volume rm data"),
        ("POST", "/v1.45/volumes/prune", "docker volume prune"),
        ("POST", "/v1.45/build", "docker build"),
        ("POST", "/v1.45/commit?container=shop-db", "docker commit"),
        ("PUT", "/v1.45/containers/shop-db/archive?path=/", "docker cp shop-db"),
        ("POST", "/v1.45/containers/shop-db/kill", "docker kill shop-db"),
        ("POST", "/v1.45/containers/shop-db/attach?stdin=1", "docker attach shop-db"),
        ("POST", "/v1.45/containers/shop-db/update", "docker update shop-db"),
        ("DELETE", "/v1.45/containers/shop-db?force=1", "docker rm shop-db"),
        ("post", "/v1.45/containers/shop-db/start", "docker start shop-db"),
    ] {
        let program = Program::connect(&world, "shop-dev", 1);
        assert_eq!(asks(&world, &program, method, path, Value::Null)["command"], command);
        drop(program);
        world.pass(2.0);
    }

    // A container that somebody has allowed asks for itself, with the socket at any place.
    let program = Program::connect(&world, "shop-dev", exec(&world, "shop-dev", &["sleep", "500"]));
    let mount = "/var/run/docker.sock:/tmp/x.sock";
    let new =
        json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"], "HostConfig": { "Binds": [mount] } });
    asks(&world, &program, "POST", "/v1.45/containers/create?name=helper", new);
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(program.answer().unwrap().0, 201);
    assert_eq!(program.call(&world, "POST", "/v1.45/containers/helper/start", Value::Null).0, 204);
    let helper = Program::connect(&world, "helper", 1);
    asks(&world, &helper, "POST", "/v1.45/containers/shop-db/stop", Value::Null);
    drop(helper);
    world.pass(2.0);

    // What was there before the choice, too.
    let person = world.engine.clone();
    world.engine = person.for_project(&shop);
    world.run("old", "sleep 1000", json!({ "HostConfig": { "Binds": [SOCKET] } }));
    world.engine = person;
    let old = Program::connect(&world, "old", 1);
    asks(&world, &old, "POST", "/v1.45/containers/shop-db/stop", Value::Null);
    drop(old);
    world.pass(2.0);

    // A command in another container that has more rights is a request as well.
    let program = Program::connect(&world, "shop-dev", 1);
    let command = json!({ "Cmd": ["sh", "-c", "docker stop shop-db"] });
    let wants = asks(&world, &program, "POST", "/v1.45/containers/helper/exec", command);
    assert_eq!((&wants["act"], &wants["what"]), (&json!("run"), &json!("helper")));
    assert_eq!(wants["command"], "sh -c 'docker stop shop-db'");

    // Nobody can answer or change it from in there, or ask in the name of somebody else.
    let id = page.question()["id"].as_str().unwrap().to_owned();
    let program = Program::connect(&world, "shop-dev", 1);
    let yes = json!({ "allow": "project" });
    assert_eq!(program.call(&world, "POST", &format!("/questions/{id}"), yes).0, 403);
    let change = json!({ "id": "containers/docker", "state": "always" });
    assert_eq!(program.call(&world, "POST", "/cauldron/v1/access/shop", change).0, 403);
    assert_eq!(world.state("shop-db"), "running 0");
}

#[test]
fn what_somebody_reads_is_what_happens() {
    let (world, _, page) = shop("asks");
    let program = Program::connect(&world, "shop-dev", 1);
    // Two images. The question has to show the one that counts.
    let body = format!(r#"{{"Image":"harmless","Image":"{IMAGE}","Cmd":["true"]}}"#);
    let head = format!("Content-Length: {}", body.len());
    let request = format!("POST /v1.45/containers/create?name=xx HTTP/1.1\r\n{head}\r\n\r\n{body}");
    program.input.unbounded_send(request.into_bytes()).unwrap();
    world.pass(0.1);
    let what = page.question()["wants"]["what"].clone();
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(program.answer().unwrap().0, 201);
    assert_eq!(world.inspect("xx")["Config"]["Image"], what);

    // The name belongs to something else when the answer comes.
    let program = Program::connect(&world, "shop-dev", 1);
    program.send(&world, "DELETE", "/v1.45/containers/shop-db?force=1", Value::Null);
    world.post("/containers/shop-db/rename?name=shop-old");
    world.post("/containers/shop-dev/rename?name=shop-db");
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!(program.answer().unwrap().0, 409);
    assert_eq!(world.state("shop-old"), "running 0");

    // Somebody changes their mind while a question is open.
    let program = Program::connect(&world, "shop-db", 1);
    program.send(&world, "POST", "/v1.45/containers/shop-old/stop", Value::Null);
    docker(&world, "shop", "never");
    world.pass(0.1);
    assert_eq!(page.questions.borrow().as_array().unwrap().len(), 0);
    assert_eq!(program.answer().unwrap().0, 403);
    assert_eq!(world.state("shop-old"), "running 0");
}

#[test]
fn always_is_for_the_socket_and_can_be_taken_back() {
    let (world, _, page) = shop("asks");
    let program = Program::connect(&world, "shop-dev", 1);
    program.send(&world, "POST", "/v1.45/containers/shop-db/restart", Value::Null);
    page.answer(&world, json!({ "allow": "project" }));
    world.pass(20.0);
    assert_eq!(program.answer().unwrap().0, 204);
    let access = world.get("/cauldron/v1/access/shop");
    assert_eq!(access["lines"][1]["state"], "asks", "it is no answer for the tools of agents");
    assert_eq!(access["lines"][2]["state"], "always");
    docker(&world, "shop", "asks");
    program.send(&world, "POST", "/v1.45/containers/shop-db/restart", Value::Null);
    assert!(program.answer().is_none(), "the connection has no rights of its own");
}

fn choose_access(world: &World, id: &str, state: &str) -> Rc<RefCell<Option<u16>>> {
    let request = wci_core::Request {
        method: "POST".into(),
        path: "/cauldron/v1/access/shop".into(),
        body: json!({ "id": id, "state": state }).to_string().into(),
        ..Default::default()
    };
    let status = Rc::new(RefCell::new(None));
    let (engine, slot) = (world.engine.clone(), status.clone());
    world.engine.spawn(async move {
        *slot.borrow_mut() = Some(engine.request(request).await.status);
    });
    world.pass(0.1);
    status
}

#[test]
fn another_project_needs_a_current_choice_in_access() {
    let (mut world, _, page) = shop("always");
    let blog = project(&mut world, "blog");
    let change = |state| choose_access(&world, "projects/blog", state);
    let state = || world.get("/cauldron/v1/access/shop")["lines"][3]["state"].clone();
    let pending = change("asks");
    assert_eq!(page.question()["wants"]["state"], "asks");
    assert_eq!(*change("never").borrow(), Some(200));
    assert_eq!(*pending.borrow(), Some(403));
    assert_eq!(*page.questions.borrow(), json!([]));
    assert_eq!(state(), "never");

    let pending = change("always");
    let old = page.question();
    assert_eq!(old["wants"]["what"], "blog");
    world.simulation.run(world.engine.rename_project(&blog, "notes", vec![])).unwrap();
    world.pass(0.1);
    assert_eq!(*page.questions.borrow(), json!([]));
    assert_eq!(*pending.borrow(), Some(409));
    let path = format!("/questions/{}", old["id"].as_str().unwrap());
    assert_eq!(page.call(&world, "POST", &path, json!({ "allow": "once" })).0, 404);
    assert_eq!(state(), "never");
}

#[test]
fn an_extension_of_the_editor_cannot_allow_more_by_itself() {
    let (world, _, page) = shop("never");
    let change = |id: &str, state: &str| choose_access(&world, id, state);
    let state = || world.get("/cauldron/v1/access/shop")["lines"][2]["state"].clone();

    for _ in 0..4 {
        let status = change("containers/docker", "always");
        let question = page.question();
        assert_eq!(
            (&question["wants"]["kind"], &question["wants"]["state"]),
            (&json!("access"), &json!("always"))
        );
        assert_eq!(question["asker"]["project"]["name"], "shop");
        assert_eq!((*status.borrow(), state()), (None, json!("never")));
        page.answer(&world, json!({ "allow": "no" }));
        assert_eq!((*status.borrow(), state()), (Some(403), json!("never")));
    }
    // It was not the project that has heard a no, so its programs can still ask.
    let status = change("containers/docker", "asks");
    page.answer(&world, json!({ "allow": "once" }));
    assert_eq!((*status.borrow(), state()), (Some(200), json!("asks")));
    let program = Program::connect(&world, "shop-dev", 1);
    program.send(&world, "POST", "/v1.45/containers/shop-db/stop", Value::Null);
    assert_eq!(page.question()["wants"]["act"], "stop");
    // Taking back needs nobody.
    assert_eq!(*change("agents/change", "never").borrow(), Some(200));
}

// --- Registries

const PULL: &str = "/v1.45/images/create?fromImage=registry.test/acme/app&tag=1";
const PUSH: &str = "/v1.45/images/registry.test/acme/app/push?tag=1";

/// What `docker` sends to sign in, or keeps and sends with a pull.
fn auth(field: &str, secret: &str) -> Value {
    json!({ "username": "ada", field: secret, "serveraddress": "registry.test" })
}

fn header(auth: &Value) -> String {
    wci_api::base64::encode(auth.to_string().as_bytes())
}

/// The whole text of an answer that has ended.
fn end(world: &World, program: &Program) -> String {
    world.pass(2.0);
    program.answer().expect("it does not wait").1
}

#[test]
fn an_image_that_needs_a_login_is_a_question() {
    let mut world = World::new();
    project(&mut world, "shop");
    project(&mut world, "evil");
    let page = Page::open(&world);
    let pid = exec(&world, "shop-dev", &["sleep", "500"]);
    let docker = Program::connect(&world, "shop-dev", pid);

    // Nobody has a login for it yet, so somebody signs in.
    docker.send(&world, "POST", PULL, Value::Null);
    let question = page.question();
    assert_eq!(
        question["wants"],
        json!({ "kind": "registry", "site": "registry.test", "repository": "acme/app", "write": false })
    );
    assert_eq!(question["asker"]["command"], "sleep 500");
    assert_eq!(question["logins"], json!([]));
    assert!(docker.answer().unwrap().1.contains("Waiting for an answer in Cauldron"));
    let sign_in = |secret: &str| json!({ "account": "ada", "secret": secret });
    let wrong = page.answer(&world, json!({ "allow": "project", "signIn": sign_in("wrong") }));
    assert_eq!(wrong, "refused");
    page.answer(&world, json!({ "allow": "project", "signIn": sign_in("secret") }));
    let said = String::from_utf8(docker.output.take()).unwrap();
    assert!(said.contains("Status: ") && !said.contains("secret"), "{said}");

    // The image belongs to this project, and the login is for nobody else.
    let evil = Program::connect(&world, "evil-dev", 1);
    let inspect = "/v1.45/images/registry.test/acme/app:1/json";
    assert_eq!(docker.call(&world, "GET", inspect, Value::Null).0, 200);
    assert_eq!(evil.call(&world, "GET", inspect, Value::Null).0, 404);
    evil.send(&world, "POST", PULL, Value::Null);
    assert_eq!(page.question()["asker"]["container"], "evil-dev");
    page.answer(&world, json!({ "allow": "no" }));
    assert!(end(&world, &evil).contains("You have not allowed"));

    // To push is more than to pull.
    docker.send(&world, "POST", PUSH, Value::Null);
    world.pass(1.0);
    assert_eq!(page.question()["wants"]["write"], true);
    assert_eq!(page.question()["logins"][0]["name"], "ada");
    page.answer(&world, json!({ "allow": "project" }));
    assert!(end(&world, &docker).contains("\"Digest\""));
    docker.send(&world, "POST", PUSH, Value::Null);
    assert!(end(&world, &docker).contains("\"Digest\""));
    assert_eq!(*page.questions.borrow(), json!([]));
}

#[test]
fn docker_login_leaves_the_login_with_cauldron() {
    let mut world = World::new();
    project(&mut world, "shop");
    project(&mut world, "evil");
    let page = Page::open(&world);
    let docker = Program::connect(&world, "shop-dev", 1);
    let wrong = docker.call(&world, "POST", "/v1.45/auth", auth("password", "wrong"));
    assert_eq!(wrong.0, 401);
    assert_eq!(list(&world)["logins"], json!([]));

    let (status, said) = docker.call(&world, "POST", "/v1.45/auth", auth("password", "secret"));
    let kept: Value = serde_json::from_str(&said).unwrap();
    assert_eq!((status, &kept["IdentityToken"]), (200, &json!("kept-by-cauldron")));
    let login = &list(&world)["logins"][0];
    assert_eq!((&login["site"], &login["name"]), (&json!("registry.test"), &json!("ada")));
    assert_eq!(login["permissions"][0]["mayWrite"], true);

    // `docker` sends back what it has kept, and also tries it when somebody signs in again.
    let word = auth("identitytoken", "kept-by-cauldron");
    docker.send_with(&world, &header(&word), "POST", PULL, Value::Null);
    assert!(end(&world, &docker).contains("Status: "));
    assert_eq!(docker.call(&world, "POST", "/v1.45/auth", word.clone()).0, 200);

    // It is no secret: for another project, it stands for nothing.
    let evil = Program::connect(&world, "evil-dev", 1);
    assert_eq!(evil.call(&world, "POST", "/v1.45/auth", word.clone()).0, 401);
    evil.send_with(&world, &header(&word), "POST", PULL, Value::Null);
    assert_eq!(page.question()["asker"]["container"], "evil-dev");
}

#[test]
fn a_wrong_name_at_docker_hub_asks_nobody() {
    let mut world = World::new();
    project(&mut world, "shop");
    let page = Page::open(&world);
    let docker = Program::connect(&world, "shop-dev", 1);
    let typo = "/v1.45/images/create?fromImage=ngnix&tag=latest";
    let (status, message) = docker.call(&world, "POST", typo, Value::Null);
    assert_eq!(status, 404);
    assert!(message.contains("may require 'docker login'"), "{message}");
    assert_eq!(*page.questions.borrow(), json!([]));
}

/// Any project can publish a port of the PC, and would get what is sent there.
#[test]
fn a_login_for_a_registry_in_a_container_stays_in_the_project() {
    let mut world = World::new();
    project(&mut world, "shop");
    let docker = Program::connect(&world, "shop-dev", 1);
    let login =
        json!({ "username": "ada", "password": "secret", "serveraddress": "localhost:5000" });
    let (status, said) = docker.call(&world, "POST", "/v1.45/auth", login);
    assert_eq!((status, said.contains("kept-by-cauldron")), (200, false));
    assert_eq!(list(&world)["logins"], json!([]));
}

// --- A lock

const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const WRONG: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

fn password() -> Value {
    json!({ "kind": "password", "salt": "c2FsdA==", "rounds": 7, "credential": "" })
}

/// From now on, somebody needs a key once after each start of the browser.
fn protect(world: &World) {
    let page = world.engine.for_page();
    let body = json!({ "protection": password(), "key": KEY });
    let (status, error) = call(world, &page, "PUT", "/protection", body);
    assert_eq!(status, 204, "{error}");
}

fn sealed(world: &World) -> usize {
    world.simulation.runtime().calls().iter().filter(|it| *it == "seal volume .host").count()
}

#[test]
fn a_lock_opens_once_for_everybody_who_waits() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    let login = add(&world, "ada", "token-1");
    let (status, _) = call(
        &world,
        &world.engine.for_page(),
        "POST",
        &format!("/{login}/allow"),
        json!({ "project": shop.id, "gives": true, "mayWrite": true }),
    );
    assert_eq!(status, 204);
    protect(&world);
    assert_eq!((list(&world)["lock"].clone(), sealed(&world)), (json!("open"), 1));

    let world = world.restart();
    let locked = list(&world);
    assert_eq!(locked["lock"], "closed");
    assert_eq!((&locked["logins"], &locked["protection"]), (&json!([]), &password()));
    world.call("POST", "/containers/shop-dev/start", Value::Null);
    let page = Page::open(&world);
    let programs = [0, 1].map(|_| {
        let pid = exec(&world, "shop-dev", &["sleep", "500"]);
        let program = Program::connect(&world, "shop-dev", pid);
        program.ask(&world, SHOP);
        assert_eq!(program.answer(), None, "it waits");
        program
    });
    let question = page.question();
    assert_eq!(question["wants"], json!({ "kind": "unlock", "by": password() }));
    assert_eq!(question["asker"]["project"], Value::Null, "it is not about a project");
    let path = format!("/questions/{}", question["id"].as_str().unwrap());
    let (status, _) = page.call(&world, "POST", &path, json!({ "allow": "project" }));
    assert_eq!(status, 400, "only the key opens them");

    let (status, _) = page.call(&world, "POST", "/unlock", json!({ "key": WRONG }));
    assert_eq!((status, programs[0].answer()), (403, None));
    let (status, _) = page.call(&world, "POST", "/unlock", json!({ "key": KEY }));
    world.pass(0.1);
    assert_eq!(status, 204);
    assert_eq!(*page.questions.borrow(), json!([]));
    for program in programs {
        assert_eq!(program.answer().unwrap(), (200, ANSWER.into()));
    }
    let (status, _) = page.call(&world, "POST", "/unlock", json!({ "key": WRONG }));
    assert_eq!(status, 403, "also when it is open");
    let open = list(&world);
    assert_eq!((&open["lock"], open["logins"].as_array().unwrap().len()), (&json!("open"), 1));
}

#[test]
fn nobody_else_opens_or_changes_the_lock() {
    let mut world = World::new();
    project(&mut world, "shop");
    protect(&world);
    let world = world.restart();
    world.call("POST", "/containers/shop-dev/start", Value::Null);
    let program = Program::connect(&world, "shop-dev", 1);
    let change = json!({ "protection": null });
    for (method, path, body) in [
        ("POST", "/unlock", json!({ "key": KEY })),
        ("PUT", "/protection", change),
        ("DELETE", "/protection", Value::Null),
    ] {
        assert_eq!(program.call(&world, method, path, body.clone()).0, 403, "a project");
        assert_eq!(call(&world, &world.engine, method, path, body).0, 403, "an extension");
    }
    assert_eq!(list(&world)["lock"], "closed");
}

#[test]
fn without_the_key_programs_get_an_error() {
    let mut world = World::new();
    project(&mut world, "shop");
    add(&world, "ada", "token-1");
    protect(&world);
    let world = world.restart();
    world.call("POST", "/containers/shop-dev/start", Value::Null);
    let program = Program::connect(&world, "shop-dev", 1);
    program.ask(&world, SHOP);
    let (status, message) = program.answer().unwrap();
    assert_eq!(status, 503);
    assert!(message.contains("locked, and nobody could be asked"), "{message}");

    let page = Page::open(&world);
    program.ask(&world, SHOP);
    page.answer(&world, json!({ "allow": "no" }));
    let (status, message) = program.answer().unwrap();
    assert_eq!(status, 403);
    assert!(message.contains("nobody has unlocked them"), "{message}");
    // The person decides this, and not only once.
    for _ in 0..4 {
        program.ask(&world, SHOP);
        page.answer(&world, json!({ "allow": "no" }));
        program.answer().unwrap();
    }
}

#[test]
fn a_container_that_starts_by_itself_waits_for_its_variables() {
    let world = World::new();
    call(
        &world,
        &world.engine,
        "POST",
        "",
        json!({ "kind": "variable", "name": "KEY", "secret": "x1" }),
    );
    let host = json!({ "RestartPolicy": { "Name": "always" } });
    world.run("app", "sleep 1000", json!({ "Env": ["KEY"], "HostConfig": host }));
    world.run("other", "sleep 1000", json!({ "HostConfig": host }));
    protect(&world);
    let world = world.restart();
    world.pass(3600.0);
    let is_running = |name| world.inspect(name)["State"]["Running"] == true;
    assert!(is_running("other") && !is_running("app"));

    let page = Page::open(&world);
    assert_eq!(page.question()["wants"]["kind"], "unlock");
    page.call(&world, "POST", "/unlock", json!({ "key": KEY }));
    world.pass(1.0);
    assert!(is_running("app"));
}

#[test]
fn a_lock_goes_away_and_a_lost_key_starts_the_list_again() {
    let world = World::new();
    add(&world, "ada", "token-1");
    protect(&world);
    let page = world.engine.for_page();
    let (status, _) = call(&world, &page, "PUT", "/protection", json!({ "protection": null }));
    assert_eq!(status, 204);
    assert!(world.simulation.runtime().calls().contains(&"unseal volume .host".into()));
    let world = world.restart();
    assert_eq!(list(&world)["lock"], "none");
    assert_eq!(list(&world)["logins"][0]["name"], "ada");

    protect(&world);
    let world = world.restart();
    let page = world.engine.for_page();
    assert_eq!(call(&world, &page, "DELETE", "/protection", Value::Null).0, 204);
    assert!(world.simulation.runtime().calls().contains(&"remove volume .host".into()));
    add(&world, "bob", "token-2");
    let world = world.restart();
    assert_eq!(
        (&list(&world)["lock"], &list(&world)["logins"][0]["name"]),
        (&json!("none"), &json!("bob"))
    );
}

#[test]
fn a_browser_that_is_killed_while_it_locks_loses_nothing() {
    let world = World::new();
    add(&world, "ada", "token-1");
    let before = world.simulation.storage.changes().len();
    protect(&world);
    let changes = world.simulation.storage.changes();
    for end in before..=changes.len() {
        let storage = MemoryStorage::after(&changes[..end]);
        let world = World::in_simulation(Simulation::with_storage(storage));
        if list(&world)["lock"] == "closed" {
            let page = world.engine.for_page();
            assert_eq!(call(&world, &page, "POST", "/unlock", json!({ "key": KEY })).0, 204);
        }
        assert_eq!(list(&world)["logins"][0]["name"], "ada", "after {end}");
    }
}

#[test]
fn files_whose_key_is_lost_do_not_stop_everything() {
    let mut world = World::new();
    protect(&world);
    world.simulation.vault().lose_key();
    world = world.restart();
    assert_eq!(list(&world)["lock"], "lost");
    let error = wci_core::host::RuntimeError::Failed("volume-.host.index is locked".into());
    world.simulation.runtime().fail_next(error);
    world.run("app", "sleep 1000", json!({ "HostConfig": { "Binds": ["/root/.aws:/root/.aws"] } }));
    assert!(world.simulation.runtime().calls().contains(&"remove volume .host".into()));
}

// --- Keys for SSH

/// `ssh`, connected with the agent in its container.
struct Ssh(Program);

impl Ssh {
    fn connect(world: &World, container: &str, pid: u32) -> Self {
        Ssh(Program::open(world, container, pid, To::SshAgent))
    }

    fn ask(&self, world: &World, message: &[u8]) {
        self.0.input.unbounded_send(agent::text(message)).unwrap();
        world.pass(0.1);
    }

    fn answer(&self) -> Option<Vec<u8>> {
        let answer = self.0.output.take();
        (!answer.is_empty()).then(|| {
            let (length, message) = answer.split_first_chunk::<4>().unwrap();
            assert_eq!(u32::from_be_bytes(*length) as usize, message.len());
            message.to_vec()
        })
    }

    fn call(&self, world: &World, message: &[u8]) -> Vec<u8> {
        self.ask(world, message);
        self.answer().expect("nobody has to wait for this")
    }

    /// The server with this key has shown it, for this connection.
    fn bind(&self, world: &World, server: &str, session: &str) -> bool {
        let key = server_key(server);
        let signature = StandInVault::ssh_signature(&key, session.as_bytes());
        self.bind_with(world, &key, session, &signature, false)
    }

    fn bind_with(
        &self,
        world: &World,
        key: &[u8],
        session: &str,
        signature: &[u8],
        is_forwarded: bool,
    ) -> bool {
        let name = agent::text(b"session-bind@openssh.com");
        let parts = [agent::text(key), agent::text(session.as_bytes()), agent::text(signature)];
        let message = [vec![27], name, parts.concat(), vec![is_forwarded.into()]].concat();
        self.call(world, &message) == agent::done(true)
    }
}

fn server_key(name: &str) -> Vec<u8> {
    StandInVault::ssh_key(name).public
}

/// What a client wants to have signed to sign in with a key.
fn to_sign(key: &str, session: &str) -> Vec<u8> {
    let words = ["git", "ssh-connection", "publickey"].map(|it| agent::text(it.as_bytes()));
    let key = [agent::text(b"ssh-ed25519"), agent::text(&server_key(key))].concat();
    [agent::text(session.as_bytes()), vec![50], words.concat(), vec![1], key].concat()
}

fn sign(key: &str, data: &[u8]) -> Vec<u8> {
    [vec![13], agent::text(&server_key(key)), agent::text(data), vec![0; 4]].concat()
}

fn signed(key: &str, data: &[u8]) -> Vec<u8> {
    agent::signature(&StandInVault::ssh_signature(&server_key(key), data))
}

fn listed(keys: &[(&str, &str)]) -> Vec<u8> {
    let keys: Vec<_> = keys.iter().map(|(key, name)| (server_key(key), name.to_string())).collect();
    agent::keys(&keys)
}

const LIST: [u8; 1] = [11];
const LAPTOP: &str = "laptop";

fn add_key(world: &World, name: &str, secret: Option<&str>) -> Value {
    let key = json!({ "kind": "ssh", "name": name, "secret": secret });
    let (status, login) = call(world, &world.engine.for_page(), "POST", "", key);
    assert_eq!(status, 201, "{login}");
    login
}

#[test]
fn a_key_for_ssh_signs_and_stays_outside() {
    let mut world = World::new();
    let shop = project(&mut world, "shop");
    let key = add_key(&world, "", Some("PRIVATE laptop"));
    assert_eq!((&key["name"], &key["kind"]), (&json!("ada@laptop"), &json!("ssh")));
    assert!(key["key"]["text"].as_str().unwrap().ends_with(" ada@laptop"));
    assert!(key["key"]["fingerprint"].as_str().unwrap().starts_with("SHA256:"));
    let page = Page::open(&world);

    let ssh = Ssh::connect(&world, "shop-dev", 7);
    assert!(ssh.bind(&world, "git.test", "one"));
    ssh.ask(&world, &LIST);
    assert_eq!(ssh.answer(), None, "it waits for the person");
    let question = page.question();
    assert_eq!(question["wants"]["kind"], "ssh");
    assert!(question["wants"]["serverKey"].as_str().unwrap().starts_with("SHA256:"));
    page.answer(&world, json!({ "allow": "project", "login": key["id"] }));
    assert_eq!(ssh.answer().unwrap(), listed(&[(LAPTOP, "ada@laptop")]));
    let data = to_sign(LAPTOP, "one");
    assert_eq!(ssh.call(&world, &sign(LAPTOP, &data)), signed(LAPTOP, &data));

    // From now on, nobody is asked for this server.
    let ssh = Ssh::connect(&world, "shop-dev", 7);
    assert!(ssh.bind(&world, "git.test", "two"));
    assert_eq!(ssh.call(&world, &LIST), listed(&[(LAPTOP, "ada@laptop")]));
    let data = to_sign(LAPTOP, "two");
    assert_eq!(ssh.call(&world, &sign(LAPTOP, &data)), signed(LAPTOP, &data));
    let used = &list(&world)["logins"][0]["permissions"][0];
    assert_eq!((&used["project"]["id"], used["used"].is_null()), (&json!(shop.id), false));
    // Another server is another question.
    assert!(ssh.bind(&world, "evil.test", "three"));
    ssh.ask(&world, &LIST);
    assert_eq!(ssh.answer(), None);
    page.answer(&world, json!({ "allow": "no" }));
    assert_eq!(ssh.answer().unwrap(), listed(&[]));
}

#[test]
fn nobody_gets_a_signature_for_another_server() {
    let mut world = World::new();
    project(&mut world, "shop");
    let key = add_key(&world, "laptop", Some("PRIVATE laptop"));
    let page = Page::open(&world);
    let ssh = Ssh::connect(&world, "shop-dev", 7);
    assert!(ssh.bind(&world, "git.test", "one"));
    ssh.ask(&world, &LIST);
    page.answer(&world, json!({ "allow": "project", "login": key["id"] }));
    ssh.answer().unwrap();

    // The program says that this is `git.test`, and has no signature of it.
    let known = server_key("git.test");
    let wrong = StandInVault::ssh_signature(&server_key("bank.test"), b"bank");
    assert!(!ssh.bind_with(&world, &known, "bank", &wrong, false));
    // This one is right, but for another connection.
    let old = StandInVault::ssh_signature(&known, b"one");
    assert!(!ssh.bind_with(&world, &known, "bank", &old, false));
    // With `ssh -A`, somebody at the server uses the agent from there. They get nothing, also for
    // what the project may do.
    let far = Ssh::connect(&world, "shop-dev", 7);
    let right = StandInVault::ssh_signature(&known, b"far");
    assert!(!far.bind_with(&world, &known, "far", &right, true));
    assert!(!far.bind(&world, "git.test", "one"));
    for message in [LIST.to_vec(), sign(LAPTOP, &to_sign(LAPTOP, "one"))] {
        assert_eq!(far.call(&world, &message), agent::done(false));
    }

    // So a signature for this connection is a question, and "Allow for shop" is for this one only.
    for _ in 0..2 {
        let data = to_sign(LAPTOP, "bank");
        ssh.ask(&world, &sign(LAPTOP, &data));
        assert_eq!(ssh.answer(), None);
        let question = page.question();
        assert_eq!(question["wants"]["serverKey"], Value::Null);
        page.answer(&world, json!({ "allow": "project", "login": key["id"] }));
        assert_eq!(ssh.answer().unwrap(), signed(LAPTOP, &data));
    }
    assert_eq!(list(&world)["logins"][0]["permissions"].as_array().unwrap().len(), 1);

    // Anything else is not signed at all.
    let other_key = to_sign("other", "one");
    for data in [&b"anything"[..], b"SSHSIG\0\0\0\x04file", &other_key] {
        assert_eq!(ssh.call(&world, &sign(LAPTOP, data)), agent::done(false));
    }
    // Neither with a key that is not there, nor does the agent take one.
    assert_eq!(ssh.call(&world, &sign("other", &other_key)), agent::done(false));
    assert_eq!(ssh.call(&world, &[17, 0, 0]), agent::done(false));
}

#[test]
fn programs_do_not_learn_about_keys_that_they_may_not_use() {
    let mut world = World::new();
    project(&mut world, "shop");
    project(&mut world, "blog");
    let page = Page::open(&world);
    // Without a key, only Git asks for one. People also try SSH between containers.
    let ssh = Ssh::connect(&world, "shop-dev", 7);
    assert!(ssh.bind(&world, "db", "one"));
    assert_eq!(ssh.call(&world, &LIST), listed(&[]));

    let key = add_key(&world, "laptop", Some("PRIVATE laptop"));
    add_key(&world, "work", None);
    let new = Ssh::connect(&world, "shop-dev", 7);
    assert_eq!(new.call(&world, &LIST), listed(&[]), "it has not said where it goes");
    assert!(new.bind(&world, "git.test", "two"));
    new.ask(&world, &LIST);
    page.answer(&world, json!({ "allow": "project", "login": key["id"] }));
    assert_eq!(new.answer().unwrap(), listed(&[(LAPTOP, "laptop")]), "and not the other one");
    assert_eq!(
        Ssh::connect(&world, "shop-dev", 7).call(&world, &LIST),
        listed(&[(LAPTOP, "laptop")])
    );
    assert_eq!(Ssh::connect(&world, "blog-dev", 7).call(&world, &LIST), listed(&[]));

    let (status, error) = page.call(&world, "POST", "", json!({ "kind": "ssh", "name": "laptop" }));
    assert_eq!(status, 409, "{error}");
    let text = json!({ "kind": "ssh", "name": "x", "secret": "nonsense" });
    assert_eq!(page.call(&world, "POST", "", text).0, 400);
}
