//! Commands that wait for each other, on a Docker that does not always answer.

#[path = "../../wci-core/tests/common/mod.rs"]
mod common;

use common::World;
use futures::future::{FutureExt, LocalBoxFuture, pending};
use std::rc::Rc;
use std::time::Duration;
use wci_api::projects::Operation;
use wci_compose::api::operations::{Answers, Operations, Settings, Turn, Watches};
use wci_compose::docker::{Client, Docker};
use wci_core::host::Clock;
use wci_core::{Engine, Host, Request, Response, Time};
use wci_stand_ins::SimulationHost;

/// The engine, but nobody ever hears whether a container has started.
struct Stuck(Engine<SimulationHost>);

impl Docker for Stuck {
    fn request(&self, request: Request) -> LocalBoxFuture<'static, Response> {
        if request.path.ends_with("/start") {
            return pending().boxed_local();
        }
        let engine = self.0.clone();
        async move { engine.request(request).await }.boxed_local()
    }

    fn spawn(&self, task: LocalBoxFuture<'static, ()>) {
        self.0.spawn(task);
    }

    fn sleep(&self, time: Duration) -> LocalBoxFuture<'static, ()> {
        let engine = self.0.clone();
        async move { engine.host().clock().sleep(time).await }.boxed_local()
    }

    fn now(&self) -> Time {
        self.0.host().clock().now()
    }

    fn random(&self, buffer: &mut [u8]) {
        self.0.host().random(buffer);
    }
}

fn settings() -> Settings {
    Settings {
        command: "up",
        project: "shop".into(),
        turn: Turn::Next,
        answers: Answers::Default,
        parallel: 4,
        shows_time: false,
        needs_client: false,
        watches: Watches::No,
    }
}

#[test]
fn a_request_without_an_answer_does_not_lock_a_project() {
    let world = World::new();
    let docker = Client::new(Rc::new(Stuck(world.engine.clone())));
    let operations = Rc::new(Operations::default());
    let first = operations.start(&docker, settings(), |context| async move {
        let started = context.unless_interrupted(context.docker.start("web")).await;
        Ok(if started.is_some() { 0 } else { 130 })
    });
    world.pass(1.0);
    first.interrupt();
    let second = operations.start(&docker, settings(), |_| async { Ok(0) });
    let ends = || {
        let list = operations.describe(&docker).into_iter().rev();
        let codes = list.map(|it: Operation| it.code);
        codes.collect::<Vec<_>>()
    };

    // The request can still come to its end, so the other command waits, and says so.
    world.pass(20.0);
    assert_eq!(ends(), [Some(130), None]);
    world.pass(20.0);
    assert_eq!(ends(), [Some(130), Some(0)]);
    let story = world.read(second.watch(docker, None).body);
    let story = String::from_utf8(story).unwrap();
    assert!(story.contains("Waiting until `up` has ended"), "{story}");
}
