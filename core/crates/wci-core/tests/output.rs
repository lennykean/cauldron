//! Logs, attach and exec.

mod common;

use common::World;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use wci_core::host::Clock;

#[test]
fn logs_keep_the_two_streams_apart() {
    let world = World::new();
    world.run("web", "echo one; echo two >&2; echo three", json!({}));
    world.pass(1.0);
    assert_eq!(world.logs("web", ""), "out: one\nerr: two\nout: three\n");
    assert_eq!(world.logs("web", "tail=2"), "err: two\nout: three\n");
    assert_eq!(world.logs("web", "tail=0"), "");
    for all in ["all", "foo", "-1", "99"] {
        assert_eq!(world.logs("web", &format!("tail={all}")).lines().count(), 3, "{all}");
    }

    let only = |options: &str| {
        let path = format!("/containers/web/logs?{options}");
        common::show_streams(&world.read(world.send("GET", &path, Value::Null, false).body))
    };
    assert_eq!(only("stdout=1"), "out: one\nout: three\n");
    assert_eq!(only("stderr=1"), "err: two\n");
    assert_eq!(only("stderr=1&tail=1"), "", "as in Docker, lines of both streams count");
    let message = world.fails(400, "GET", "/containers/web/logs", Value::Null);
    assert_eq!(message, "must specify at least one of 'stdout' or 'stderr'");
}

#[test]
fn a_terminal_has_only_one_stream() {
    let world = World::new();
    world.run("web", "echo one; echo two >&2", json!({ "Tty": true }));
    world.pass(1.0);
    assert_eq!(world.logs("web", ""), "one\r\ntwo\r\n");
    let path = "/containers/web/logs?stdout=1";
    let response = world.send("GET", path, Value::Null, false);
    assert_eq!(response.headers["content-type"], "application/vnd.docker.raw-stream");
}

#[test]
fn logs_can_be_limited_in_time() {
    let world = World::new();
    let start = world.simulation.clock.now().0 as f64 / 1e9;
    world.run("web", "echo a; sleep 10; echo b; sleep 10; echo c; echo d", json!({}));
    world.pass(30.0);
    let at = |seconds: f64| format!("{:.3}", start + seconds);
    assert_eq!(world.logs("web", &format!("since={}", at(5.0))), "out: b\nout: c\nout: d\n");
    assert_eq!(world.logs("web", &format!("until={}", at(15.0))), "out: a\nout: b\n");
    let between = format!("since={}&until={}", at(5.0), at(15.0));
    assert_eq!(world.logs("web", &between), "out: b\n");
    assert_eq!(world.logs("web", &format!("tail=1&since={}", at(5.0))), "out: d\n");
    assert_eq!(world.logs("web", "since=0&until=0").lines().count(), 4);
    let message = world.fails(400, "GET", "/containers/web/logs?stdout=1&since=foo", Value::Null);
    assert_eq!(message, "invalid value for \"since\": invalid timestamp \"foo\"");

    let lines = world.logs("web", "timestamps=1");
    let times: Vec<&str> = lines.lines().map(|line| line.split(' ').nth(1).unwrap()).collect();
    assert!(times[0].starts_with("2026-01-01T00:00:00."), "{lines}");
    assert!(times[1].starts_with("2026-01-01T00:00:10."), "{lines}");
    assert!(times[2].len() == 30 && times[2].ends_with('Z'), "{lines}");
}

/// Programs do not always write whole lines, and the two streams can mix.
#[test]
fn a_line_that_arrives_in_pieces_is_still_one_line() {
    let world = World::new();
    let script = "echo -n 'par'; sleep 1; echo oops >&2; sleep 1; echo t; echo last; echo -n rest";
    world.run("web", script, json!({}));
    world.pass(5.0);
    assert_eq!(world.logs("web", ""), "out: parerr: oops\nout: t\nout: last\nout: rest");
    assert_eq!(world.logs("web", "tail=2"), "out: last\nout: rest");
    assert_eq!(world.logs("web", "tail=3"), "err: oops\nout: last\nout: rest");
    let lines = world.logs("web", "timestamps=1");
    assert_eq!(lines.matches("2026-01-01T").count(), 4, "each line has one time:\n{lines}");
    assert!(lines.contains("out: t\n"), "{lines}");

    // The next run starts with a new line.
    world.post("/containers/web/start");
    world.pass(5.0);
    let lines = world.logs("web", "timestamps=1&tail=4");
    assert_eq!(lines.matches("2026-01-01T").count(), 4, "{lines}");
}

#[test]
fn followed_logs_end_with_the_container() {
    let world = World::new();
    let script = "echo a; sleep 5; echo b; sleep 5; echo c";
    world.run("web", script, json!({}));
    let path = "/containers/web/logs?stdout=1&stderr=1&follow=1&tail=1";
    let mut body = world.send("GET", path, Value::Null, false).body;
    let mut next = || world.simulation.run(body.next());
    assert_eq!(common::show_streams(&next().unwrap().unwrap()), "out: a\n");
    let before = world.simulation.clock.now();
    assert_eq!(common::show_streams(&next().unwrap().unwrap()), "out: b\n");
    assert_eq!(common::show_streams(&next().unwrap().unwrap()), "out: c\n");
    assert!(next().is_none());
    let seconds = world.simulation.clock.now().since(before).as_secs();
    assert_eq!(seconds, 10, "they arrive while the program runs");
    assert_eq!(world.state("web"), "exited 0", "the answer ends when everything is done");

    assert_eq!(world.logs("web", "follow=1").lines().count(), 3, "it does not run any more");
    let end = before.0 as f64 / 1e9 + 1000.0;
    world.post("/containers/web/start");
    assert_eq!(world.logs("web", &format!("follow=1&until={end:.0}")).lines().count(), 6);
    world.post("/containers/web/start");
    let soon = world.simulation.clock.now().0 as f64 / 1e9 + 6.0;
    let lines = world.logs("web", &format!("follow=1&until={soon:.3}"));
    assert_eq!(lines.lines().count(), 8, "it stops at this time, not at the end");
}

/// The container prints far more than is kept, and a client of its log reads nothing for a while.
#[test]
fn old_output_is_thrown_away_and_nobody_waits() {
    let world = World::new();
    let line = "x".repeat(999);
    world.run("web", &format!("yes {line} | head -c 30000000; echo end"), json!({}));
    let path = "/containers/web/logs?stdout=1&follow=1";
    let body = world.send("GET", path, Value::Null, false).body;
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 0", "a slow client does not hold up the program");
    let bytes = world.read(body);
    assert!(bytes.len() > 8_000_000 && bytes.len() < 17_000_000, "{}", bytes.len());
    assert!(bytes.ends_with(b"end\n"));

    let last = world.logs("web", "tail=3");
    assert_eq!(last.matches('x').count(), 2 * 999);
    assert!(
        last.ends_with("out: end\n") || last.ends_with("\nend\n"),
        "{}",
        &last[last.len() - 20..]
    );
    let stored: usize = (world.simulation.storage.changes().iter())
        .map(|change| match change {
            wci_stand_ins::Change::Write { data, .. } => data.len(),
            _ => 0,
        })
        .sum();
    assert!(stored > 30_000_000, "everything went through the storage");
}

/// More than the log keeps, so what the client has not read must not be printed yet.
const FLOOD: &str = "yes 123456789 | head -c 30000000; echo end";

#[test]
fn a_program_waits_for_those_who_are_attached() {
    let world = World::new();
    world.create("web", FLOOD, json!({}));
    let path = "/containers/web/attach?stream=1&stdout=1&stderr=1";
    let slow = world.send("POST", path, Value::Null, true).body;
    let fast = world.connect(path, Value::Null);
    world.post("/containers/web/start");
    world.pass(60.0);
    assert_eq!(world.state("web"), "running 0", "it waits for the slow one");
    let start = fast.text().len();
    assert!(start < 1_000_000, "{start}");
    let text = common::show_streams(&world.read(slow));
    let output = text.replace("out: ", "");
    assert_eq!(output.len(), 30_000_004, "nothing is missing");
    assert!(output.ends_with("\nend\n"));
    assert_eq!(world.state("web"), "exited 0");
    assert!(fast.has_ended());
}

/// With `--rm`, the container is gone as soon as its program is, but not what it has printed last.
#[test]
fn clients_can_read_to_the_end_after_the_container_is_removed() {
    let attach = ("POST", "/containers/web/attach?stream=1&stdout=1&stderr=1");
    let follow = ("GET", "/containers/web/logs?stdout=1&follow=1");
    // The program would wait for somebody who is attached with more. That much is in two files.
    for (count, clients) in [(200_000, vec![attach, follow]), (12_000_000, vec![follow])] {
        let world = World::new();
        let script = format!("sleep 1; yes 123456789 | head -c {count}; echo end");
        world.run("web", &script, json!({ "HostConfig": { "AutoRemove": true } }));
        let open = |(method, path)| world.send(method, path, Value::Null, method == "POST").body;
        let bodies: Vec<_> = clients.into_iter().map(open).collect();
        world.pass(5.0);
        assert_eq!(world.names(), [""; 0], "it is removed");
        for body in bodies {
            let output = common::show_streams(&world.read(body)).replace("out: ", "");
            assert_eq!(output.len(), count + 4);
            assert!(output.ends_with("\nend\n"));
        }
    }
}

/// In Docker, not even `docker kill` comes to its end before such a client is gone.
#[test]
fn a_client_that_never_reads_holds_nobody_up_once_it_is_gone_or_the_program_is_killed() {
    let world = World::new();
    let path = "/containers/web/attach?stream=1&stdout=1&stderr=1";
    world.create("web", FLOOD, json!({}));
    let stuck = world.send("POST", path, Value::Null, true).body;
    world.post("/containers/web/start");
    world.pass(60.0);
    assert_eq!(world.state("web"), "running 0");
    drop(stuck);
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 0", "the client is gone");

    let stuck = world.send("POST", path, Value::Null, true).body;
    world.post("/containers/web/start");
    world.pass(60.0);
    world.post("/containers/web/kill");
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 137", "nobody has read anything yet");
    drop(stuck);

    // Whoever only sends input does not hold it up either.
    let _input = world.send("POST", "/containers/web/attach?stream=1&stdin=1", Value::Null, true);
    world.post("/containers/web/start");
    world.pass(1.0);
    assert_eq!(world.state("web"), "exited 0");
}

#[test]
fn attach_shows_what_comes_and_passes_on_input() {
    let world = World::new();
    let options = json!({ "OpenStdin": true, "StdinOnce": true });
    world.create("web", "cat; echo end; sleep 1; echo bye", options);
    let mut client =
        world.connect("/containers/web/attach?stream=1&stdin=1&stdout=1&stderr=1", Value::Null);
    world.post("/containers/web/start");
    world.type_in(&mut client, "hello\n");
    assert_eq!(common::show_streams(client.text().as_bytes()), "out: hello\n");
    client.input = None;
    world.pass(5.0);
    assert_eq!(common::show_streams(client.text().as_bytes()), "out: hello\nout: end\nout: bye\n");
    assert!(client.has_ended());
}

#[test]
fn without_stdin_once_the_input_stays_open_for_the_next_client() {
    let world = World::new();
    let options = json!({ "OpenStdin": true });
    world.run("web", "read x; echo got $x; read y; echo got $y; sleep 1", options);
    let path = "/containers/web/attach?stream=1&stdin=1&stdout=1&stderr=1";
    let mut first = world.connect(path, Value::Null);
    world.type_in(&mut first, "one\n");
    first.input = None;
    world.pass(0.1);
    assert!(first.has_ended(), "as in Docker, this client is done");
    assert_eq!(world.state("web"), "running 0");

    let mut second = world.connect(&format!("{path}&logs=1"), Value::Null);
    world.type_in(&mut second, "two\n");
    world.pass(5.0);
    let text = common::show_streams(second.text().as_bytes());
    assert_eq!(text, "out: got one\nout: got two\n");
    assert!(second.has_ended());
}

#[test]
fn a_terminal_can_be_left_with_two_keys() {
    let world = World::new();
    let events = world.listen(json!({ "event": ["detach", "attach"] }));
    let options = json!({ "Cmd": ["sh"], "Tty": true, "OpenStdin": true });
    world.run("web", "", options);
    let path = "/containers/web/attach?stream=1&stdin=1&stdout=1";
    let mut client = world.connect(path, Value::Null);
    world.type_in(&mut client, "echo hi\n");
    assert!(client.text().ends_with("echo hi\r\nhi\r\n/ # "), "{:?}", client.text());
    world.type_in(&mut client, "\x10");
    world.type_in(&mut client, "\x11");
    assert!(client.has_ended());
    assert_eq!(world.state("web"), "running 0");

    let mut client = world.connect(&format!("{path}&detachKeys=ctrl-x,q"), Value::Null);
    world.type_in(&mut client, "\x18q");
    assert!(client.has_ended());
    let names = ["container attach", "container detach"];
    assert_eq!(events.take(), [names, names].concat());
    world.fails(400, "POST", "/containers/web/attach?detachKeys=foo", Value::Null);
}

#[test]
fn a_terminal_can_change_its_size() {
    let world = World::new();
    let events = world.listen(json!({ "event": ["resize"] }));
    world.create("web", "", json!({ "Cmd": ["sh"], "Tty": true, "OpenStdin": true }));
    let message = world.fails(409, "POST", "/containers/web/resize?h=5&w=6", Value::Null);
    assert!(message.ends_with("is not running"));
    let path = "/containers/web/attach?stream=1&stdin=1&stdout=1";
    let mut client = world.connect(path, Value::Null);
    world.post("/containers/web/start");
    world.post("/containers/web/resize?h=25&w=90");
    world.type_in(&mut client, "stty size\n");
    assert!(client.text().contains("25 90\r\n"), "{:?}", client.text());
    for bad in ["h=x&w=5", "h=5", "h=5&w=99999"] {
        let path = format!("/containers/web/resize?{bad}");
        assert!(world.fails(400, "POST", &path, Value::Null).starts_with("invalid resize"));
    }
    let details = events.take_details();
    let attributes = &details[0]["Actor"]["Attributes"];
    assert_eq!((&attributes["height"], &attributes["width"]), (&json!("25"), &json!("90")));
}

fn exec(world: &World, options: Value) -> String {
    let (status, answer) = world.call("POST", "/containers/web/exec", options);
    assert_eq!(status, 201, "{answer}");
    answer["Id"].as_str().unwrap().into()
}

#[test]
fn exec_runs_another_program() {
    let world = World::new();
    let events = world.listen(json!({ "event": ["exec_create", "exec_start", "exec_die"] }));
    world.run("web", "sleep 1000", json!({ "Env": ["A=1"], "WorkingDir": "/srv" }));
    let script = "pwd; echo $A$B; echo err >&2; exit 4";
    let id = exec(
        &world,
        json!({ "Cmd": ["sh", "-c", script], "Env": ["B=2"], "AttachStdout": true, "AttachStderr": true }),
    );
    let details = world.get(&format!("/exec/{id}/json"));
    assert_eq!((&details["Running"], &details["ExitCode"]), (&json!(false), &Value::Null));
    assert_eq!(details["ProcessConfig"]["entrypoint"], "sh");

    let client = world.connect(&format!("/exec/{id}/start"), json!({ "Detach": false }));
    world.pass(1.0);
    assert_eq!(common::show_streams(client.text().as_bytes()), "out: /srv\nout: 12\nerr: err\n");
    assert!(client.has_ended());
    assert_eq!(world.get(&format!("/exec/{id}/json"))["ExitCode"], 4);
    let expected = format!("container exec_create: sh -c {script}");
    assert_eq!(events.take()[0], expected);

    let message = world.fails(409, "POST", &format!("/exec/{id}/start"), json!({ "Detach": true }));
    assert!(message.ends_with("has already run"), "{message}");
    world.fails(404, "GET", "/exec/abc/json", Value::Null);
    let message = world.fails(400, "POST", "/containers/web/exec", json!({}));
    assert_eq!(message, "No exec command specified");

    // The results are kept for a while, but not forever.
    world.pass(400.0);
    exec(&world, json!({ "Cmd": ["true"] }));
    world.fails(404, "GET", &format!("/exec/{id}/json"), Value::Null);
}

#[test]
fn exec_only_sends_what_the_client_wants() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let command = json!(["sh", "-c", "echo out; echo err >&2"]);
    let id = exec(&world, json!({ "Cmd": command, "AttachStderr": true }));
    let client = world.connect(&format!("/exec/{id}/start"), json!({}));
    world.pass(1.0);
    assert_eq!(common::show_streams(client.text().as_bytes()), "err: err\n");
}

#[test]
fn exec_shows_why_a_program_does_not_start() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let id = exec(&world, json!({ "Cmd": ["nosuch"], "AttachStdout": true }));
    let client = world.connect(&format!("/exec/{id}/start"), json!({}));
    world.pass(1.0);
    let text = common::show_streams(client.text().as_bytes());
    assert_eq!(text, "out: exec: \"nosuch\": executable file not found in $PATH\r\n");
    assert!(client.has_ended());
    assert_eq!(world.get(&format!("/exec/{id}/json"))["ExitCode"], 127);

    let id = exec(&world, json!({ "Cmd": ["nosuch"] }));
    let message = world.fails(400, "POST", &format!("/exec/{id}/start"), json!({ "Detach": true }));
    assert!(message.contains("not found in $PATH"));
}

#[test]
fn a_program_goes_on_when_its_client_leaves() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let id = exec(
        &world,
        json!({ "Cmd": ["sh", "-c", "yes | head -c 9000000; exit 6"], "AttachStdout": true }),
    );
    let response = world.send("POST", &format!("/exec/{id}/start"), json!({}), true);
    world.pass(1.0);
    let details = world.get(&format!("/exec/{id}/json"));
    assert_eq!(details["Running"], true, "it waits, because the client does not read");
    assert_eq!(world.inspect("web")["ExecIDs"], json!([id]));
    drop(response);
    world.pass(1.0);
    assert_eq!(world.get(&format!("/exec/{id}/json"))["ExitCode"], 6);
}

#[test]
fn everything_in_a_container_ends_with_it() {
    let world = World::new();
    let events = world.listen(json!({ "event": ["exec_die", "die"] }));
    world.run("web", "sleep 1000", json!({}));
    let id = exec(&world, json!({ "Cmd": ["sleep", "500"], "AttachStdout": true }));
    let client = world.connect(&format!("/exec/{id}/start"), json!({}));
    world.post("/containers/web/kill");
    world.pass(0.1);
    assert!(client.has_ended());
    assert_eq!(world.get(&format!("/exec/{id}/json"))["ExitCode"], 137);
    assert_eq!(events.take(), ["container exec_die", "container die"]);
    let message = world.fails(409, "POST", "/containers/web/exec", json!({ "Cmd": ["true"] }));
    assert!(message.ends_with("is not running"));
    world.remove("web");
    world.fails(404, "GET", &format!("/exec/{id}/json"), Value::Null);
}

#[test]
fn signals_go_to_programs_that_run() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let script = "trap 'echo bye; exit 5' TERM; echo ready; while true; do sleep 1; done";
    for (query, code, text) in
        [("", 5, "out: ready\nout: bye\n"), ("?signal=KILL", 137, "out: ready\n")]
    {
        let id = exec(&world, json!({ "Cmd": ["sh", "-c", script], "AttachStdout": true }));
        let kill = format!("/cauldron/v1/exec/{id}/kill{query}");
        let message = world.fails(409, "POST", &kill, Value::Null);
        assert_eq!(message, format!("exec command {id} is not running"));
        let client = world.connect(&format!("/exec/{id}/start"), json!({}));
        world.pass(0.5);
        world.fails(400, "POST", &format!("/cauldron/v1/exec/{id}/kill?signal=NO"), Value::Null);
        assert_eq!(world.call("POST", &kill, Value::Null).0, 204);
        world.pass(2.0);
        assert_eq!(common::show_streams(client.text().as_bytes()), text);
        assert_eq!(world.get(&format!("/exec/{id}/json"))["ExitCode"], code);
        world.fails(409, "POST", &kill, Value::Null);
    }
    assert_eq!(world.state("web"), "running 0");
}

#[test]
fn clients_connect_to_ports_in_containers() {
    let world = World::new();
    let id = world.create("web", "sleep 1000", json!({}));
    let path = |container: &str, port: &str| {
        format!("/cauldron/v1/connect?container={container}&port={port}")
    };
    let fails = |status: u16, path: &str| {
        let response = world.send("POST", path, Value::Null, true);
        assert_eq!(response.status, status, "{path}");
        serde_json::from_slice::<Value>(&world.read(response.body)).unwrap()
    };
    fails(409, &path("web", "7"));
    world.post("/containers/web/start");
    for name in ["web", &id] {
        let mut client = world.connect(&path(name, "7"), Value::Null);
        world.type_in(&mut client, "one, ");
        world.type_in(&mut client, "two");
        assert_eq!((client.text().as_str(), client.has_ended()), ("one, two", false));
        client.input = None;
        world.pass(0.1);
        assert!(client.has_ended());
    }
    let refused = fails(502, &path("web", "8"));
    assert_eq!(refused, json!({ "code": "ECONNREFUSED", "message": "Port 8: connection refused" }));
    fails(404, &path("other", "7"));
    fails(400, &path("web", ""));
    fails(400, &path("web", "70000"));
    fails(400, "/cauldron/v1/connect?container=web");
}

#[test]
fn programs_connect_to_a_client_that_listens() {
    let world = World::new();
    let id = world.create("web", "sleep 1000", json!({ "User": "1000:7" }));
    world.create("db", "sleep 1000", json!({}));
    let listen = |rest: &str| format!("/cauldron/v1/listen?container={rest}");
    world.fails(409, "POST", &listen("web&path=/tmp/editor"), Value::Null);
    world.post("/containers/web/start");
    world.post("/containers/db/start");
    world.fails(404, "POST", &listen("other&path=/tmp/editor"), Value::Null);
    world.fails(400, "POST", &listen("web"), Value::Null);
    world.fails(400, "POST", &listen("web&path=editor"), Value::Null);

    let program = || {
        let connection = world.simulation.runtime().connect_to_socket(&id, "/tmp/editor");
        world.pass(0.1);
        connection
    };
    let mut client = world.send("POST", &listen("web&path=/tmp/editor"), Value::Null, false).body;
    let mut line = || {
        let line = client.next().now_or_never().flatten().unwrap().unwrap();
        serde_json::from_slice::<Value>(&line).unwrap()
    };
    assert_eq!(line(), json!({ "path": "/tmp/editor" }));
    // Only the user of the container can connect.
    assert_eq!(world.simulation.runtime().calls().last().unwrap(), "listen /tmp/editor 1000:7");
    let mut first = program().unwrap();
    let _second = program().unwrap();
    assert_eq!(line(), json!({ "connection": 1 }));
    assert_eq!(line(), json!({ "connection": 2 }));

    // Whoever takes a connection can talk with the program. Nobody can take it again.
    let take = |container: &str, number: u32| {
        format!("/cauldron/v1/connect?container={container}&connection={number}")
    };
    let missing = |path: &str| assert_eq!(world.send("POST", path, Value::Null, true).status, 404);
    missing(&take("db", 1));
    let mut taken = world.connect(&take("web", 1), Value::Null);
    missing(&take("web", 1));
    taken.input.as_mut().unwrap().try_send(b"hello".to_vec()).unwrap();
    assert_eq!(first.input.next().now_or_never().flatten(), Some(Ok(b"hello".to_vec())));
    first.output.try_send(b"yes".to_vec()).unwrap();
    world.pass(0.1);
    assert_eq!(taken.text(), "yes");

    // The socket goes with the client. What it has taken stays.
    drop(client);
    world.pass(0.1);
    assert!(program().is_none());
    missing(&take("web", 2));
    first.output.try_send(b", still".to_vec()).unwrap();
    world.pass(0.1);
    assert_eq!(taken.text(), "yes, still");

    // A port works in the same way, and several clients can each have one.
    let mut client = world.send("POST", &listen("web&port=0"), Value::Null, false).body;
    let line = client.next().now_or_never().flatten().unwrap().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&line).unwrap(), json!({ "port": 32768 }));
    let (status, answer) = world.call("POST", &listen("web&port=32768"), Value::Null);
    assert_eq!((status, &answer["code"]), (409, &json!("EADDRINUSE")));
    drop(client);
    world.open(&listen("web&port=32768"), Value::Null, 200);
    world.fails(400, "POST", &listen("web&port=70000"), Value::Null);

    // The answer ends with the container.
    let client = world.open(&listen("web&path=/tmp/editor&user=0"), Value::Null, 200);
    assert!(!client.has_ended());
    world.post("/containers/web/kill");
    world.pass(1.0);
    assert!(client.has_ended());
}

#[test]
fn ctrl_c_ends_the_command_but_not_the_shell() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let options = json!({ "Cmd": ["sh"], "Tty": true, "AttachStdin": true, "AttachStdout": true });
    let id = exec(&world, options);
    let path = format!("/exec/{id}/start");
    let mut client = world.connect(&path, json!({ "Tty": true, "ConsoleSize": [10, 20] }));
    world.type_in(&mut client, "stty size\nsleep 500\n");
    world.type_in(&mut client, "\x03");
    world.type_in(&mut client, "exit 3\n");
    world.pass(0.1);
    assert!(
        client.text().contains("10 20\r\n") && client.text().contains("^C"),
        "{:?}",
        client.text()
    );
    assert!(client.has_ended());
    assert_eq!(world.get(&format!("/exec/{id}/json"))["ExitCode"], 3);
}
