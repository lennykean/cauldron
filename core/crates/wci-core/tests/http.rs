//! The API over HTTP, as it arrives at `/var/run/docker.sock`.

mod common;

use common::World;
use futures::channel::mpsc;
use futures::{SinkExt, StreamExt};
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wci_core::Access;

/// A connection to the engine. The test writes one side of it and reads the other.
struct Wire {
    input: Option<mpsc::UnboundedSender<Vec<u8>>>,
    output: Rc<RefCell<Vec<u8>>>,
    has_ended: Rc<Cell<bool>>,
}

impl Wire {
    fn open(world: &World) -> Self {
        let (input, from_client) = mpsc::unbounded();
        let (sender, mut to_client) = mpsc::channel(0);
        let engine = world.engine.clone();
        world.engine.spawn(async move {
            let input = from_client.map(Ok).boxed_local();
            engine.serve_http(input, sender, &Access::default()).await;
        });
        let (output, has_ended) = (Rc::new(RefCell::new(Vec::new())), Rc::new(Cell::new(false)));
        let (bytes, ended) = (output.clone(), has_ended.clone());
        world.engine.spawn(async move {
            while let Some(piece) = to_client.next().await {
                bytes.borrow_mut().extend(piece);
            }
            ended.set(true);
        });
        Wire { input: Some(input), output, has_ended }
    }

    fn send(&self, text: &str) {
        let input = self.input.as_ref().expect("the test has closed its side");
        input.unbounded_send(text.as_bytes().to_vec()).expect("the engine still reads");
    }

    /// Everything that has arrived since the last call.
    fn take(&self) -> String {
        String::from_utf8_lossy(&self.output.take()).into_owned()
    }

    fn close(&mut self) {
        self.input = None;
    }
}

const FIXED: &str = "Api-Version: 1.53\r\nDocker-Experimental: false\r\nOstype: linux\r\nServer: Cauldron/0.1.0 (linux)\r\n";

#[test]
fn answers_several_requests_on_one_connection() {
    let world = World::new();
    let wire = Wire::open(&world);
    wire.send("GET /_ping HTTP/1.1\r\nHost: docker\r\n\r\n");
    world.pass(0.1);
    let ping = format!(
        "HTTP/1.1 200 OK\r\n{FIXED}Cache-Control: no-cache, no-store, must-revalidate\r\nContent-Type: text/plain; charset=utf-8\r\nPragma: no-cache\r\nSwarm: inactive\r\nContent-Length: 2\r\n\r\nOK"
    );
    assert_eq!(wire.take(), ping);

    // Two at once, and the first one has a body in chunks.
    wire.send("POST /volumes/create HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n");
    wire.send("7\r\n{\"Name\"\r\n9\r\n: \"data\"}\r\n0\r\n\r\nHEAD /_ping HTTP/1.1\r\n\r\n");
    world.pass(0.1);
    let answers = wire.take();
    assert!(answers.starts_with("HTTP/1.1 201 Created\r\n"), "{answers}");
    assert!(answers.contains(r#""Name":"data""#), "{answers}");
    let (_, head) = answers.split_once("}\n").unwrap();
    assert!(head.starts_with("HTTP/1.1 200 OK\r\n") && head.ends_with("\r\n\r\n"), "{head}");

    // An error is an answer like any other. This time, the client wants no more.
    wire.send("DELETE /volumes/nothing HTTP/1.1\r\nConnection: close\r\n\r\n");
    world.pass(0.1);
    let answer = wire.take();
    assert!(answer.starts_with("HTTP/1.1 404 Not Found\r\n"), "{answer}");
    assert!(answer.contains("\r\nConnection: close\r\n"), "{answer}");
    assert!(wire.has_ended.get());

    let wire = Wire::open(&world);
    wire.send("DELETE /volumes/data HTTP/1.1\r\n\r\n");
    world.pass(0.1);
    assert_eq!(wire.take(), format!("HTTP/1.1 204 No Content\r\n{FIXED}\r\n"));
    assert!(!wire.has_ended.get());

    wire.send("nonsense\r\n\r\n");
    world.pass(0.1);
    assert!(wire.take().starts_with("HTTP/1.1 400 Bad Request\r\n"));
    assert!(wire.has_ended.get());
}

#[test]
fn sends_long_answers_in_chunks_and_stops_when_the_client_leaves() {
    let world = World::new();
    let mut wire = Wire::open(&world);
    wire.send("GET /events HTTP/1.1\r\n\r\n");
    world.pass(0.1);
    let head = wire.take();
    assert!(head.ends_with("Transfer-Encoding: chunked\r\n\r\n"), "it has not begun: {head}");
    world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    world.pass(0.1);
    let events = wire.take();
    assert!(events.contains(r#""Action":"create""#) && events.ends_with("}\n\r\n"), "{events}");
    assert!(!wire.has_ended.get());
    wire.close();
    world.pass(2.0);
    assert!(wire.has_ended.get(), "nobody listens any more");
    assert_eq!(wire.take(), "");

    // Somebody who closes its side right away still gets the answer.
    let mut wire = Wire::open(&world);
    wire.send("GET /volumes/data HTTP/1.0\r\n\r\n");
    wire.close();
    world.pass(0.1);
    let answer = wire.take();
    assert!(answer.contains(r#""Name":"data""#) && wire.has_ended.get(), "{answer}");
}

#[test]
fn turns_into_a_connection_with_a_program() {
    let world = World::new();
    world.run("web", "sleep 1000", json!({}));
    let exec = |options| world.call("POST", "/containers/web/exec", options).1["Id"].clone();
    for (headers, first) in [
        ("Connection: Upgrade\r\nUpgrade: tcp\r\n", "HTTP/1.1 101 UPGRADED\r\n"),
        ("", "HTTP/1.1 200 OK\r\n"),
    ] {
        let options = json!({
            "Cmd": ["sh", "-c", "cat; sleep 5; echo end"], "AttachStdin": true, "AttachStdout": true,
        });
        let id = exec(options);
        let id = id.as_str().unwrap();
        let mut wire = Wire::open(&world);
        wire.send(&format!(
            "POST /v1.45/exec/{id}/start HTTP/1.1\r\n{headers}Content-Length: 2\r\n\r\n{{}}first"
        ));
        world.pass(0.1);
        let answer = wire.take();
        assert!(answer.starts_with(first), "{answer}");
        let is_upgrade = answer.contains("Connection: Upgrade\r\nUpgrade: tcp\r\n");
        assert_eq!(is_upgrade, !headers.is_empty(), "{answer}");
        assert!(!answer.contains("Content-Length") && !answer.contains("chunked"), "{answer}");
        assert!(answer.ends_with("\r\n\r\n\x01\0\0\0\0\0\0\x05first"), "{answer:?}");
        wire.send("second");
        world.pass(0.1);
        assert_eq!(wire.take(), "\x01\0\0\0\0\0\0\x06second");
        // The end of the input is not the end of the output.
        wire.close();
        world.pass(3.0);
        assert!(!wire.has_ended.get());
        world.pass(3.0);
        assert_eq!(wire.take(), "\x01\0\0\0\0\0\0\x04end\n");
        assert!(wire.has_ended.get());
    }
}

/// The engine reads the start of a file before it writes, and a small file ends in there.
#[test]
fn takes_the_contents_of_files() {
    let world = World::new();
    world.call("POST", "/volumes/create", json!({ "Name": "project" }));
    let wire = Wire::open(&world);
    for text in ["", "hello", &"long ".repeat(30_000)] {
        let path = "/cauldron/v1/files/content?volume=project&path=/file";
        let length = text.len();
        let chunks =
            if text.is_empty() { String::new() } else { format!("{length:x}\r\n{text}\r\n") };
        for body in [
            format!("Content-Length: {length}\r\n\r\n{text}"),
            format!("Transfer-Encoding: chunked\r\n\r\n{chunks}0\r\n\r\n"),
        ] {
            wire.send(&format!("POST {path} HTTP/1.1\r\n{body}"));
            world.pass(0.1);
            let answer = wire.take();
            assert!(answer.starts_with("HTTP/1.1 204 "), "{length} bytes: {answer}");
            let reader = Wire::open(&world);
            reader.send(&format!("GET {path} HTTP/1.0\r\n\r\n"));
            world.pass(0.1);
            let answer = reader.take();
            let (head, body) = answer.split_once("\r\n\r\n").unwrap();
            assert!(body == text, "{length} bytes: {head}, and {} bytes", body.len());
        }
    }
}

/// A client that speaks messages can open a whole connection for HTTP. The Docker host in Node does
/// that.
#[test]
fn goes_through_a_request() {
    let world = World::new();
    let response = world.send("POST", "/cauldron/v1/http?hosts=localhost", json!(null), true);
    assert_eq!(response.status, 101);
    let (mut input, body) = (response.input.unwrap(), response.body);
    world.simulation.run(async move {
        let request = "GET /_ping HTTP/1.1\r\nHost: localhost:2375\r\n\r\n";
        let from_a_page = "GET /_ping HTTP/1.1\r\nHost: a.example:2375\r\n\r\n";
        let send = async move {
            for text in [request, from_a_page] {
                input.send(text.as_bytes().to_vec()).await.unwrap();
            }
        };
        let pieces = futures::future::join(send, body.collect::<Vec<_>>()).await.1;
        let bytes: Vec<u8> = pieces.into_iter().flat_map(Result::unwrap).collect();
        let text = String::from_utf8(bytes).unwrap();
        assert!(text.contains("\r\n\r\nOKHTTP/1.1 403 Forbidden\r\n"), "{text}");
    });
}

/// Each connection inside of another one would need more of the stack, until there is no more.
#[test]
fn a_connection_cannot_have_others_inside() {
    let world = World::new();
    let wire = Wire::open(&world);
    let another = "POST /cauldron/v1/http HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n";
    wire.send(&another.repeat(10_000));
    wire.send("GET /_ping HTTP/1.1\r\nConnection: close\r\n\r\n");
    world.pass(0.1);
    let answers = wire.take();
    assert_eq!(answers.matches("HTTP/1.1 404 Not Found\r\n").count(), 10_000);
    assert!(answers.ends_with("\r\n\r\nOK"), "it goes on");
}
