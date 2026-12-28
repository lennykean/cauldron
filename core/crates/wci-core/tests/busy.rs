//! `GET /cauldron/v1/busy`: tells the page when the engine is busy with an operation that a reload
//! would end (such as copying files into a volume or an extension operation).

mod common;

use common::World;
use futures::StreamExt;
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_core::{Engine, Extension, Host, Request, Response};

struct BusyExtension(RefCell<Option<String>>);

impl<H: Host> Extension<H> for BusyExtension {
    fn request(
        self: Rc<Self>,
        _engine: Engine<H>,
        _request: Request,
    ) -> LocalBoxFuture<'static, Response> {
        Box::pin(async {
            Response {
                status: 200,
                headers: BTreeMap::new(),
                body: futures::stream::empty().boxed_local(),
                input: None,
            }
        })
    }

    fn doing(&self) -> Option<String> {
        self.0.borrow().clone()
    }
}

#[test]
fn idle_engine_reports_null() {
    let world = World::new();
    let body = world.get("/cauldron/v1/busy");
    assert_eq!(body, json!({ "what": null }));
}

#[test]
fn archive_upload_reports_copying_until_finished() {
    let world = World::new();
    let (status, _) = world.call("POST", "/volumes/create", json!({ "Name": "shop" }));
    assert_eq!(status, 201);

    let response =
        world.send("POST", "/cauldron/v1/files/archive?volume=shop&path=/", Value::Null, true);
    assert_eq!(response.status, 200);
    assert_eq!(world.get("/cauldron/v1/busy"), json!({ "what": "Copying files into shop" }));

    drop(response);
    assert_eq!(world.get("/cauldron/v1/busy"), json!({ "what": null }));
}

#[test]
fn file_upload_reports_copying_until_finished() {
    let world = World::new();
    let (status, _) = world.call("POST", "/volumes/create", json!({ "Name": "shop" }));
    assert_eq!(status, 201);

    let response = world.send(
        "POST",
        "/cauldron/v1/files/content?volume=shop&path=/big.bin",
        Value::Null,
        true,
    );
    assert_eq!(response.status, 200);
    assert_eq!(world.get("/cauldron/v1/busy"), json!({ "what": "Copying files into shop" }));

    drop(response);
    assert_eq!(world.get("/cauldron/v1/busy"), json!({ "what": null }));
}

#[test]
fn extension_doing_reports_active_work() {
    let world = World::new();
    let ext = Rc::new(BusyExtension(RefCell::new(Some("shop is being made".into()))));
    world.engine.extend("test-busy", ext.clone());

    assert_eq!(world.get("/cauldron/v1/busy"), json!({ "what": "shop is being made" }));

    *ext.0.borrow_mut() = None;
    assert_eq!(world.get("/cauldron/v1/busy"), json!({ "what": null }));
}
