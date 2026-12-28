//! Connections between clients and programs in containers. With `/cauldron/v1/connect`, the editor
//! reaches debuggers and language servers without a published port. With `/cauldron/v1/listen`, it
//! has a socket of its own there, where programs connect to the editor.

use crate::api::{ApiError, JSON, Response, Result, json_line};
use crate::container::{Container, Phase};
use crate::exec::check_running;
use crate::host::{Connection, Connections, Listening, Runtime, RuntimeError, ServerPlace};
use crate::query::Query;
use crate::{Engine, Host};
use futures::future::{Either, select};
use futures::stream::{self, StreamExt};
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::pin::pin;
use std::rc::Rc;

/// The type of an answer that is one end of a socket. Each direction ends by itself. With those of
/// Docker, a program is at the other end, and nobody reads the input when it has ended.
pub(crate) const SOCKET: &str = "application/vnd.cauldron.socket";

/// Programs that have connected to a socket of a client, until this client takes the connection.
#[derive(Default)]
pub(crate) struct Waiting {
    next: Cell<u64>,
    /// By number, with the ID of the container.
    all: RefCell<BTreeMap<u64, (String, Connection)>>,
}

/// A client that listens. When it goes, nobody can take its connections any more.
struct Listener<H: Host> {
    engine: Engine<H>,
    container: Rc<Container<H>>,
    connections: Connections,
    numbers: Vec<u64>,
}

impl<H: Host> Drop for Listener<H> {
    fn drop(&mut self) {
        let mut all = self.engine.waiting.all.borrow_mut();
        let left: Vec<_> = self.numbers.iter().filter_map(|number| all.remove(number)).collect();
        // Their end can lead back here.
        drop(all);
        drop(left);
    }
}

impl<H: Host> Listener<H> {
    /// The number of the next connection. `None` when the container does not run any more.
    async fn next(&mut self) -> Option<u64> {
        let runs = || matches!(self.container.phase(), Phase::Running | Phase::Paused);
        let over = self.container.changed.until(|| (!runs()).then_some(()));
        let connection = match select(self.connections.next(), pin!(over)).await {
            Either::Left((connection, _)) => connection?,
            Either::Right(_) => return None,
        };
        let waiting = &self.engine.waiting;
        let number = waiting.next.get() + 1;
        waiting.next.set(number);
        waiting.all.borrow_mut().insert(number, (self.container.id.clone(), connection));
        self.numbers.push(number);
        Some(number)
    }
}

impl<H: Host> Engine<H> {
    pub(crate) async fn connect_to_program(&self, query: &Query) -> Result<Response> {
        let container = self.container(query.text("container").unwrap_or_default())?;
        if let Some(number) = query.number::<u64>("connection")? {
            return self.take_connection(&container.id, number).map(both_ways);
        }
        let port = query.number("port")?.ok_or_else(|| ApiError::invalid("port is missing"))?;
        check_running(&container)?;
        match self.host.runtime().connect(&container.id, port).await {
            // Clients wait for a program that has just started, so they have to know this one.
            Err(RuntimeError::Refused(message)) => Ok(failure(502, "ECONNREFUSED", &message)),
            connection => Ok(both_ways(connection?)),
        }
    }

    fn take_connection(&self, container: &str, number: u64) -> Result<Connection> {
        let mut all = self.waiting.all.borrow_mut();
        // Numbers are easy to guess, and the container is what somebody may use or not.
        let is_there = all.get(&number).is_some_and(|(owner, _)| owner == container);
        let found = is_there.then(|| all.remove(&number)).flatten();
        let missing = || ApiError::not_found(format!("No connection {number} waits here"));
        found.map(|(_, connection)| connection).ok_or_else(missing)
    }

    /// Opens a socket, and says who comes. It is there as long as the client reads the answer.
    pub(crate) async fn listen_in_container(&self, query: &Query) -> Result<Response> {
        let container = self.container(query.text("container").unwrap_or_default())?;
        let place = match query.number("port")? {
            Some(port) => ServerPlace::Port { port },
            None => self.socket_place(&container, query).await?,
        };
        check_running(&container)?;
        let listening = match self.host.runtime().listen(&container.id, &place).await {
            // Clients can try another one.
            Err(RuntimeError::Taken(message)) => return Ok(failure(409, "EADDRINUSE", &message)),
            listening => listening?,
        };
        let Listening { port, connections } = listening;
        let place = match place {
            ServerPlace::Path { path, .. } => json!({ "path": path }),
            ServerPlace::Port { .. } => json!({ "port": port }),
        };
        let first = stream::iter([Ok(json_line(&place))]);
        let listener = Listener { engine: self.clone(), container, connections, numbers: vec![] };
        let rest = stream::unfold(listener, |mut listener| async {
            let number = listener.next().await?;
            Some((Ok(json_line(&json!({ "connection": number }))), listener))
        });
        Ok(Response::stream(200, JSON, first.chain(rest).boxed_local()))
    }

    /// A Unix socket for the user of the container, or for the one that the client names.
    async fn socket_place(
        &self,
        container: &Rc<Container<H>>,
        query: &Query,
    ) -> Result<ServerPlace> {
        let path = query.text("path").filter(|path| path.starts_with('/'));
        let path = path.ok_or_else(|| ApiError::invalid("path has to be an absolute path"))?;
        check_running(container)?;
        let user = query.text("user").unwrap_or(&container.definition().config.user).to_owned();
        let owner = match user.as_str() {
            "" => Default::default(),
            user => self.find_owner(container, user).await?,
        };
        Ok(ServerPlace::Path { path: path.into(), mode: 0o600, uid: owner.uid, gid: owner.gid })
    }
}

/// An error that programs can tell from others.
fn failure(status: u16, code: &str, message: &str) -> Response {
    Response::json(status, &json!({ "code": code, "message": message }))
}

fn both_ways(Connection { input, output }: Connection) -> Response {
    let headers = BTreeMap::from([("content-type".into(), SOCKET.into())]);
    Response { status: 101, headers, body: input, input: Some(output) }
}
