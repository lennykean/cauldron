//! Terminals that stay when nobody looks at them.

mod common;

use common::{Terminal, World};
use futures::StreamExt;
use serde_json::{Value, json};

const TERMINALS: &str = "/cauldron/v1/terminals";

fn world() -> World {
    let world = World::new();
    world.run("web", "sleep 100000", json!({}));
    world
}

fn create(world: &World, cmd: Value, more: Value) -> String {
    let mut body = json!({ "container": "web", "exec": { "Cmd": cmd } });
    for (key, value) in more.as_object().into_iter().flatten() {
        body[key] = value.clone();
    }
    let (status, answer) = world.call("POST", TERMINALS, body);
    assert_eq!(status, 201, "{answer}");
    answer["Id"].as_str().unwrap().into()
}

fn attach(world: &World, id: &str, size: &str) -> Terminal {
    let terminal = world.connect(&format!("{TERMINALS}/{id}/attach?{size}"), Value::Null);
    world.pass(0.01);
    terminal
}

/// The oldest terminal.
fn details(world: &World) -> Value {
    world.get(TERMINALS)[0].clone()
}

#[test]
fn a_shell_stays_when_its_client_leaves() {
    let world = world();
    let id = create(&world, json!(["sh"]), json!({ "labels": { "name": "Shell" } }));
    let list = details(&world);
    assert_eq!(
        (&list["id"], &list["state"], &list["pid"]),
        (&json!(id), &json!("created"), &json!(0))
    );

    let mut client = attach(&world, &id, "h=10&w=40");
    world.type_in(&mut client, "stty size\r");
    assert_eq!(client.text(), "/ # stty size\r\n10 40\r\n/ # ");
    let list = details(&world);
    assert_eq!((&list["state"], &list["clients"]), (&json!("running"), &json!(1)));
    assert_eq!((&list["rows"], &list["columns"]), (&json!(10), &json!(40)));
    assert_eq!((&list["command"], &list["labels"]), (&json!(["sh"]), &json!({ "name": "Shell" })));
    assert!(list["pid"].as_u64() > Some(0));

    drop(client);
    world.pass(1.0);
    assert_eq!(details(&world)["clients"], 0);
    let mut client = attach(&world, &id, "h=10&w=40");
    // Nobody can see the space at the end, so only the cursor is behind it.
    assert_eq!(client.text(), "/ # stty size\r\n10 40\r\n/ #\x1b[3;5H\x1b[0m");
    world.type_in(&mut client, "exit 3\r");
    world.pass(0.1);
    assert!(client.has_ended());
    let list = details(&world);
    assert_eq!((&list["state"], &list["exitCode"]), (&json!("ended"), &json!(3)));

    // Its last screen can still be seen for some time.
    let client = attach(&world, &id, "");
    assert!(client.has_ended() && client.text().contains("exit 3"), "{:?}", client.text());
    world.pass(400.0);
    assert_eq!(world.get(TERMINALS), json!([]));
}

#[test]
fn several_clients_see_the_same() {
    let world = world();
    let id = create(&world, json!(["sh"]), json!({}));
    let mut one = attach(&world, &id, "h=10&w=40");
    let mut two = attach(&world, &id, "h=20&w=50");
    assert_eq!(details(&world)["clients"], 2);
    let start = two.text();
    world.type_in(&mut one, "stty size\r");
    world.type_in(&mut two, "echo two\r");
    let text = "stty size\r\n20 50\r\n/ # echo two\r\ntwo\r\n/ # ";
    assert_eq!(one.text(), format!("/ # {text}"));
    assert_eq!(two.text(), format!("{start}{text}"));

    // Both of their terminals answer when the program asks something. It gets one answer. The
    // terminal of the simulation shows whatever is typed.
    world.type_in(&mut one, "\x1b[?1;2c");
    assert_eq!(two.text(), format!("{start}{text}"), "the other one is in front");
    world.type_in(&mut two, "\x1b[?1;2c");
    assert_eq!(one.text(), format!("/ # {text}\x1b[?1;2c"));
}

#[test]
fn a_program_gets_answers_without_a_client() {
    let world = world();
    let script = "sleep 1; echo '\x1b[c\x1b]7501;?\x1b\\'; sleep 100";
    let id = create(&world, json!(["sh", "-c", script]), json!({}));
    drop(attach(&world, &id, ""));
    world.pass(2.0);
    let sent = world.connect(&format!("{TERMINALS}/{id}/attach"), Value::Null);
    world.pass(0.1);
    // Both answers were typed in, and the simulation has shown them. The screen does not repeat the
    // sequences, and the picture has none that make a terminal answer.
    assert!(!sent.text().contains("\x1b[c"), "{:?}", sent.text());

    // If somebody is there, their terminal answers. Only the status is ours. Its title is in base64.
    let script =
        "echo '\x1b[c\x1b]7501;?\x1b\\\x1b]7501;state=working:title=VGVzdHM=\x07'; sleep 5";
    let id = create(&world, json!(["sh", "-c", script]), json!({}));
    let client = attach(&world, &id, "");
    let output = client.text();
    assert!(!output.contains("1;2c"), "{output:?}");
    // The simulation shows it, and it looks like a question. That goes on only once.
    assert!(output.ends_with("\r\n\x1b]7501;?\x1b\\\x1b]7501;?\x1b\\"), "{output:?}");
    let status = &world.get(TERMINALS)[1]["status"][0];
    assert_eq!((&status["state"], &status["title"]), (&json!("working"), &json!("Tests")));
    assert!(status["since"].as_u64() > Some(0) && status["since"] == status["began"], "{status}");
    world.pass(6.0);
    assert_eq!(world.get(TERMINALS)[1]["status"], json!([]), "it has ended");
}

#[test]
fn a_client_that_does_not_read_misses_something() {
    let world = world();
    let script = "yes | head -c 3000000; echo; echo the end; sleep 50";
    let id = create(&world, json!(["sh", "-c", script]), json!({ "history": 1000 }));
    let slow = world.send("POST", &format!("{TERMINALS}/{id}/attach"), Value::Null, true);
    let fast = attach(&world, &id, "");
    world.pass(30.0);
    assert!(fast.text().contains("the end\r\n"), "it does not wait for the slow one for ever");
    let mut body = slow.body;
    let first = world.simulation.run(body.next()).unwrap().unwrap();
    let text = String::from_utf8(first).unwrap();
    assert!(text.starts_with("\x18\x1bcy\r\ny\r\n"), "{:?}", &text[..100]);
    assert!(text.contains("the end") && text.len() < 2000, "{}", text.len());
}

#[test]
fn says_why_a_program_does_not_start() {
    let world = world();
    let id = create(&world, json!(["nosuch"]), json!({}));
    let path = format!("{TERMINALS}/{id}/attach");
    let message = world.fails(400, "POST", &path, Value::Null);
    assert!(message.contains("not found in $PATH"), "{message}");
    let list = details(&world);
    assert_eq!((&list["state"], &list["exitCode"]), (&json!("ended"), &json!(127)));
    let client = attach(&world, &id, "");
    assert!(
        client.has_ended() && client.text().contains("not found in $PATH"),
        "{}",
        client.text()
    );

    let id = create(&world, json!(["sh"]), json!({}));
    world.post("/containers/web/kill");
    let message = world.fails(409, "POST", &format!("{TERMINALS}/{id}/attach"), Value::Null);
    assert!(message.ends_with("is not running"), "{message}");
    world.remove("web");
    assert_eq!(world.get(TERMINALS), json!([]));
}

#[test]
fn closing_one_ends_its_program() {
    let world = world();
    let id = create(&world, json!(["sh"]), json!({}));
    let client = attach(&world, &id, "");
    let path = format!("{TERMINALS}/{id}");
    assert_eq!(world.call("DELETE", &path, Value::Null).0, 204);
    world.pass(0.01);
    assert!(client.has_ended());
    assert_eq!(world.get(TERMINALS), json!([]));
    assert_eq!(world.fails(404, "DELETE", &path, Value::Null), format!("No such terminal: {id}"));

    // This one does not listen to the first signal.
    let script = "trap 'echo no' HUP; while true; do sleep 1; done";
    let id = create(&world, json!(["sh", "-c", script]), json!({}));
    let client = attach(&world, &id, "");
    assert_eq!(world.call("DELETE", &format!("{TERMINALS}/{id}"), Value::Null).0, 204);
    world.pass(0.01);
    assert!(client.has_ended() && client.text().contains("no\r\n"), "{:?}", client.text());

    // Nobody has started this one.
    let id = create(&world, json!(["sh"]), json!({}));
    assert_eq!(world.call("DELETE", &format!("{TERMINALS}/{id}"), Value::Null).0, 204);

    // Programs from Docker's `exec` are no such terminals.
    let (_, exec) =
        world.call("POST", "/containers/web/exec", json!({ "Cmd": ["sh"], "Tty": true }));
    let path = format!("{TERMINALS}/{}", exec["Id"].as_str().unwrap());
    world.fails(404, "DELETE", &path, Value::Null);
}

#[test]
fn clients_hear_of_changes() {
    let world = world();
    let mut lists = world.send("GET", &format!("{TERMINALS}?stream=1"), Value::Null, false).body;
    let mut next = || -> Value {
        let line = world.simulation.run(lists.next()).unwrap().unwrap();
        serde_json::from_slice(&line).unwrap()
    };
    assert_eq!(next(), json!([]));
    let script = "sleep 1; echo '\x1b]2;one\x07'; sleep 1; exit 2";
    let id = create(&world, json!(["sh", "-c", script]), json!({}));
    assert_eq!(next()[0]["state"], "created");
    let _client = attach(&world, &id, "");
    let list = next();
    assert_eq!((&list[0]["state"], &list[0]["clients"]), (&json!("running"), &json!(1)));
    assert_eq!(next()[0]["title"], "one");
    assert_eq!(next()[0]["exitCode"], 2);
}

#[test]
fn labels_can_change() {
    let world = world();
    let labels = json!({ "name": "Shell", "color": "red" });
    let id = create(&world, json!(["sh"]), json!({ "labels": labels }));
    let path = format!("{TERMINALS}/{id}");
    let change = json!({ "labels": { "name": "Tests", "color": null, "icon": "beaker" } });
    assert_eq!(world.call("POST", &path, change).0, 204);
    assert_eq!(details(&world)["labels"], json!({ "name": "Tests", "icon": "beaker" }));
    let long = "x".repeat(20_000);
    let message = world.fails(400, "POST", &path, json!({ "labels": { "name": long } }));
    assert!(message.starts_with("The labels can have at most"), "{message}");
    world.fails(400, "POST", &path, json!({ "name": "Tests" }));
}

#[test]
fn a_terminal_can_change_its_size_at_any_time() {
    let world = world();
    let options = json!({ "exec": { "Cmd": ["sh"], "ConsoleSize": [5, 6] } });
    let id = create(&world, json!(["sh"]), options);
    let list = details(&world);
    assert_eq!((&list["rows"], &list["columns"]), (&json!(5), &json!(6)));
    let resize = |size: &str| world.post(&format!("/exec/{id}/resize?{size}"));
    resize("h=30&w=60");
    let mut client = attach(&world, &id, "");
    world.type_in(&mut client, "stty size\r");
    resize("h=31&w=61");
    world.type_in(&mut client, "stty size\r");
    let text = client.text();
    assert!(text.contains("\r\n30 60\r\n") && text.contains("\r\n31 61\r\n"), "{text:?}");
    let path = format!("{TERMINALS}/{id}/attach?h=9");
    assert_eq!(world.fails(400, "POST", &path, Value::Null), "invalid resize width \"\"");
}

#[test]
fn there_are_limits() {
    let world = world();
    let body = json!({ "container": "web", "exec": { "Cmd": ["sh"] }, "history": 100_000_000 });
    let message = world.fails(400, "POST", TERMINALS, body);
    assert!(message.starts_with("The history can have at most"), "{message}");
    let body = json!({ "container": "nosuch", "exec": { "Cmd": ["sh"] } });
    world.fails(404, "POST", TERMINALS, body);
    let message = world.fails(400, "POST", TERMINALS, json!({ "container": "web" }));
    assert_eq!(message, "No exec command specified");
    for _ in 0..128 {
        create(&world, json!(["sh"]), json!({}));
    }
    let body = json!({ "container": "web", "exec": { "Cmd": ["sh"] } });
    assert_eq!(world.fails(409, "POST", TERMINALS, body), "There are already 128 terminals");
}
