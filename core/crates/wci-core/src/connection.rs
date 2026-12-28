//! The engine's end of a message channel. One client can have many requests at the same time.

use crate::api::{Input, Request, RequestBody, Response};
use crate::http::{BodySender, body_channel};
use crate::message::{Message, ProtocolError};
use crate::ports::SOCKET;
use crate::watch::Watch;
use crate::{Engine, Host};
use futures::future::{self, Either, select};
use futures::{SinkExt, StreamExt};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::pin::pin;
use std::rc::Rc;

/// How many bytes one side may send before the other side has read them.
const WINDOW: usize = 256 << 10;
/// The largest piece of data in one message.
const PIECE: usize = 64 << 10;

/// A client. When it is dropped, all of its requests stop.
pub struct Connection<H: Host> {
    engine: Engine<H>,
    channel: Rc<Channel>,
}

struct Channel {
    send: Box<dyn Fn(Message)>,
    calls: RefCell<BTreeMap<u32, Rc<Call>>>,
}

/// A request that is being answered.
struct Call {
    id: u32,
    changed: Watch,
    is_stopped: Cell<bool>,
    /// How many bytes the client can still take.
    allowance: Cell<usize>,
    input: RefCell<Incoming>,
}

/// What the client has sent: a body, or something for a program's standard input.
#[derive(Default)]
struct Incoming {
    pieces: VecDeque<Vec<u8>>,
    /// How many bytes nobody has read yet.
    bytes: usize,
    /// How many bytes were read since the client was told last.
    unreported: usize,
    has_ended: bool,
}

impl<H: Host> Engine<H> {
    /// Connects a client. The engine passes its messages to `send`, which must not call back into
    /// the connection.
    pub fn connect(&self, send: impl Fn(Message) + 'static) -> Connection<H> {
        let channel = Channel { send: Box::new(send), calls: RefCell::default() };
        Connection { engine: self.clone(), channel: Rc::new(channel) }
    }
}

impl<H: Host> Connection<H> {
    /// Takes a message from the client. After an error, the channel should be closed.
    pub fn receive(&self, message: Message) -> Result<(), ProtocolError> {
        let call = |id| self.channel.calls.borrow().get(&id).cloned();
        match message {
            Message::Request { id, request, upload } => {
                if call(id).is_some() {
                    return Err(ProtocolError(format!("there is already a request {id}")));
                }
                if upload && request.upgrade {
                    return Err(ProtocolError("the data of an upgrade is not a body".into()));
                }
                self.start(id, request, upload);
            }
            // The other messages can arrive after the request has ended. Then they mean nothing.
            Message::Cancel { id } => {
                if let Some(call) = call(id) {
                    call.stop();
                    self.channel.calls.borrow_mut().remove(&id);
                }
            }
            Message::Data { id, data } => {
                if let Some(call) = call(id) {
                    let mut input = call.input.borrow_mut();
                    input.bytes += data.len();
                    if input.bytes > WINDOW + PIECE {
                        return Err(ProtocolError("more data than there is room for".into()));
                    }
                    input.pieces.push_back(data);
                    drop(input);
                    call.changed.notify();
                }
            }
            Message::End { id } => {
                if let Some(call) = call(id) {
                    call.input.borrow_mut().has_ended = true;
                    call.changed.notify();
                }
            }
            Message::More { id, bytes } => {
                if let Some(call) = call(id) {
                    let bytes = usize::try_from(bytes).unwrap_or(usize::MAX);
                    call.allowance.set(call.allowance.get().saturating_add(bytes));
                    call.changed.notify();
                }
            }
            Message::Response { .. } | Message::Error { .. } => {
                return Err(ProtocolError("only the engine sends this".into()));
            }
        }
        Ok(())
    }

    fn start(&self, id: u32, mut request: Request, upload: bool) {
        let call = Rc::new(Call {
            id,
            changed: Watch::default(),
            is_stopped: Cell::default(),
            allowance: Cell::new(WINDOW),
            input: RefCell::default(),
        });
        self.channel.calls.borrow_mut().insert(id, call.clone());
        let (engine, channel) = (self.engine.clone(), self.channel.clone());
        let upload = upload.then(|| {
            let (sender, body) = body_channel();
            request.body = RequestBody::Stream(body);
            sender
        });
        self.engine.spawn(async move {
            let stopped = pin!(call.changed.until(|| call.is_stopped.get().then_some(())));
            let answer = pin!(async {
                let response = engine.request(request).await;
                channel.answer(&call, response).await;
            });
            let upload = pin!(async {
                if let Some(body) = upload {
                    channel.pass_on_body(&call, body).await;
                }
                future::pending::<()>().await;
            });
            // When the client cancels, this drops the answer, and everything behind it stops.
            select(select(answer, upload), stopped).await;
            if !call.is_stopped.get() {
                channel.calls.borrow_mut().remove(&id);
            }
        });
    }
}

impl<H: Host> Drop for Connection<H> {
    fn drop(&mut self) {
        for call in std::mem::take(&mut *self.channel.calls.borrow_mut()).values() {
            call.stop();
        }
    }
}

impl Channel {
    async fn answer(&self, call: &Call, response: Response) {
        let Response { status, headers, mut body, input } = response;
        let id = call.id;
        let is_socket = headers.get("content-type").is_some_and(|kind| kind == SOCKET);
        (self.send)(Message::Response { id, status, headers, input: input.is_some() });
        let output = pin!(async {
            while let Some(piece) = body.next().await {
                match piece {
                    Ok(data) => self.send_data(call, &data).await,
                    Err(message) => {
                        (self.send)(Message::Error { id, message });
                        return false;
                    }
                }
            }
            (self.send)(Message::End { id });
            true
        });
        let input = pin!(async {
            if let Some(input) = input {
                self.pass_on_input(call, input).await;
            }
        });
        match select(output, input).await {
            // The program at the other end can still read.
            Either::Left((true, input)) if is_socket => input.await,
            Either::Left(_) => {}
            // The output can go on after the input has ended.
            Either::Right(((), output)) => drop(output.await),
        }
    }

    /// Sends data in pieces, and only as fast as the client reads it.
    async fn send_data(&self, call: &Call, mut data: &[u8]) {
        while !data.is_empty() {
            let room = call
                .changed
                .until(|| Some(call.allowance.get()).filter(|allowance| *allowance > 0))
                .await;
            let (piece, rest) = data.split_at(data.len().min(room).min(PIECE));
            call.allowance.set(room - piece.len());
            (self.send)(Message::Data { id: call.id, data: piece.to_vec() });
            data = rest;
        }
    }

    /// Passes on what the client sends. Dropping `input` at the end tells the program's side.
    async fn pass_on_input(&self, call: &Call, mut input: Input) {
        while let Some(piece) = call.next_piece().await {
            let length = piece.len();
            // If the program does not read any more, the data is lost, but the client can go on.
            let _ = input.send(piece).await;
            self.has_read(call, length);
        }
    }

    async fn pass_on_body(&self, call: &Call, mut body: BodySender) {
        while let Some(piece) = call.next_piece().await {
            let length = piece.len();
            body.send(piece).await;
            self.has_read(call, length);
        }
        body.finish().await;
    }

    /// Tells the client that it can send more, but not for every small piece.
    fn has_read(&self, call: &Call, length: usize) {
        let mut incoming = call.input.borrow_mut();
        incoming.bytes -= length;
        incoming.unreported += length;
        if incoming.unreported >= WINDOW / 4 {
            let bytes = std::mem::take(&mut incoming.unreported) as u64;
            drop(incoming);
            (self.send)(Message::More { id: call.id, bytes });
        }
    }
}

impl Call {
    /// Waits for what the client sends. `None` means that this was everything.
    async fn next_piece(&self) -> Option<Vec<u8>> {
        self.changed
            .until(|| {
                let mut incoming = self.input.borrow_mut();
                match incoming.pieces.pop_front() {
                    Some(piece) => Some(Some(piece)),
                    None => incoming.has_ended.then_some(None),
                }
            })
            .await
    }

    fn stop(&self) {
        self.is_stopped.set(true);
        self.changed.notify();
    }
}
