//! Compose as a part of wci. The engine asks it, and it asks the engine.

use super::places::Volumes;
use super::{Projects, World};
use crate::docker::{Docker, Owner};
use futures::future::{FutureExt, LocalBoxFuture};
use std::rc::Rc;
use std::time::Duration;
use wci_api::environments::Need;
use wci_core::host::Clock;
use wci_core::{Engine, Extension, Host, Request, Response, Time};

/// Everything is new for each request, because `Projects` must not hold the engine: they would keep
/// each other alive.
impl<H: Host> Extension<H> for Projects {
    fn request(
        self: Rc<Self>,
        engine: Engine<H>,
        request: Request,
    ) -> LocalBoxFuture<'static, Response> {
        Projects::request(self, World::of_engine(engine), request).boxed_local()
    }

    /// Everything comes from the engine, except for the operations. They know who can see them.
    fn is_for_projects(&self, _method: &str, _parts: &[&str]) -> bool {
        true
    }

    fn changes_nothing(&self, method: &str, parts: &[&str]) -> bool {
        let reads =
            ["check", "config", "ps", "images", "volumes", "top", "port", "exec", "events", "logs"];
        method == "POST" && matches!(parts, [command] if reads.contains(command))
    }

    fn doing(&self) -> Option<String> {
        let (command, project) = self.operations.active()?;
        Some(format!("{project} is running docker compose {command}"))
    }
}

impl World {
    /// Everything is in the volumes and containers of this engine.
    pub fn of_engine<H: Host>(engine: Engine<H>) -> World {
        World::new(Rc::new(Own(engine)), Rc::new(Volumes))
    }
}

/// wci's engine, without HTTP.
struct Own<H: Host>(Engine<H>);

impl<H: Host> Docker for Own<H> {
    fn request(&self, request: Request) -> LocalBoxFuture<'static, Response> {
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

    fn owner(&self) -> Option<String> {
        self.0.owner()
    }

    fn sees(&self, owner: &Option<String>) -> bool {
        self.0.sees(owner)
    }

    fn needs(&self) -> Vec<Need> {
        self.0.needs()
    }

    fn why_port_is_taken(
        &self,
        protocol: &str,
        address: &str,
        number: u16,
        leaving: &[String],
    ) -> Option<String> {
        self.0.why_port_is_taken(protocol, address, number, leaving)
    }

    fn for_files(&self, (kind, name): &Owner) -> Option<Rc<dyn Docker>> {
        let engine = match *kind {
            "volume" => self.0.for_files(None, Some(name)),
            _ => self.0.for_files(Some(name), None),
        };
        Some(Rc::new(Own(engine)))
    }
}
