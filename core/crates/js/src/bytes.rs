//! Streams of bytes, in both directions.

use futures::channel::mpsc;
use futures::stream::{self, StreamExt};
use js_sys::{Promise, Reflect, Uint8Array};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};
use wci_core::host::Bytes;

use crate::{message, to_js as value};

#[wasm_bindgen]
extern "C" {
    type ReadableStream;
    #[wasm_bindgen(constructor)]
    fn new(source: ByteSource, strategy: &JsValue) -> ReadableStream;
    #[wasm_bindgen(method, catch, js_name = getReader)]
    fn get_reader(this: &ReadableStream) -> Result<Reader, JsValue>;

    type Reader;
    #[wasm_bindgen(method)]
    fn read(this: &Reader) -> Promise;
    #[wasm_bindgen(method)]
    fn cancel(this: &Reader) -> Promise;

    type WritableStream;
    #[wasm_bindgen(method, catch, js_name = getWriter)]
    fn get_writer(this: &WritableStream) -> Result<Writer, JsValue>;

    type Writer;
    #[wasm_bindgen(method)]
    fn write(this: &Writer, data: Uint8Array) -> Promise;
    #[wasm_bindgen(method)]
    fn close(this: &Writer) -> Promise;

    pub type Controller;
    #[wasm_bindgen(method, catch)]
    fn enqueue(this: &Controller, data: Uint8Array) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn close(this: &Controller) -> Result<(), JsValue>;
    #[wasm_bindgen(method, js_name = error)]
    fn fail(this: &Controller, reason: js_sys::Error);
}

/// A stream from JavaScript.
pub fn from_js(stream: JsValue) -> Bytes {
    let reader = match stream.unchecked_into::<ReadableStream>().get_reader() {
        Ok(reader) => Reading { reader, is_over: false },
        Err(error) => return stream::iter([Err(message(&error))]).boxed_local(),
    };
    stream::unfold(reader, |mut reading| async move {
        if reading.is_over {
            return None;
        }
        let piece = JsFuture::from(reading.reader.read()).await;
        reading.is_over = match &piece {
            Ok(piece) => Reflect::get(piece, &"done".into()).is_ok_and(|done| done.is_truthy()),
            Err(_) => true,
        };
        let data = match piece {
            Ok(_) if reading.is_over => return None,
            Ok(piece) => Reflect::get(&piece, &"value".into()),
            Err(error) => Err(error),
        };
        let data = data.map(|data| Uint8Array::new(&data).to_vec());
        Some((data.map_err(|error| message(&error)), reading))
    })
    .boxed_local()
}

struct Reading {
    reader: Reader,
    is_over: bool,
}

impl Drop for Reading {
    fn drop(&mut self) {
        if !self.is_over {
            // Nobody waits for this, but an error that nobody catches would be reported.
            let cancelled = JsFuture::from(self.reader.cancel());
            wasm_bindgen_futures::spawn_local(async move { drop(cancelled.await) });
        }
    }
}

/// Passes everything on to a `WritableStream`, and closes it in the end. If the other side does not
/// want any more, nobody receives from the channel.
pub fn write_to_js(stream: JsValue) -> mpsc::Sender<Vec<u8>> {
    let (sender, mut pieces) = mpsc::channel::<Vec<u8>>(0);
    wasm_bindgen_futures::spawn_local(async move {
        let Ok(writer) = stream.unchecked_into::<WritableStream>().get_writer() else { return };
        while let Some(piece) = pieces.next().await {
            let written = writer.write(Uint8Array::from(&piece[..]));
            if JsFuture::from(written).await.is_err() {
                return;
            }
        }
        let _ = JsFuture::from(writer.close()).await;
    });
    sender
}

/// A stream for JavaScript.
pub fn to_js(bytes: Bytes) -> JsValue {
    let source =
        Rc::new(Source { bytes: RefCell::new(Some(bytes)), is_cancelled: Cell::new(false) });
    // Do not read ahead: whoever has the other end does that already.
    let strategy = value(&serde_json::json!({ "highWaterMark": 0 }));
    ReadableStream::new(ByteSource(source), &strategy).into()
}

struct Source {
    /// Missing while a piece is being read, and at the end.
    bytes: RefCell<Option<Bytes>>,
    is_cancelled: Cell<bool>,
}

/// What a `ReadableStream` calls when somebody reads from it.
#[wasm_bindgen]
pub struct ByteSource(Rc<Source>);

#[wasm_bindgen]
impl ByteSource {
    pub fn pull(&self, controller: Controller) -> Promise {
        let source = self.0.clone();
        future_to_promise(async move {
            let bytes = source.bytes.borrow_mut().take();
            let Some(mut bytes) = bytes else { return Ok(JsValue::UNDEFINED) };
            let next = loop {
                match bytes.next().await {
                    // A piece without anything in it would look as if nothing had come.
                    Some(Ok(data)) if data.is_empty() => {}
                    next => break next,
                }
            };
            if source.is_cancelled.get() {
                return Ok(JsValue::UNDEFINED);
            }
            match next {
                Some(Ok(data)) => {
                    controller.enqueue(Uint8Array::from(&data[..]))?;
                    *source.bytes.borrow_mut() = Some(bytes);
                }
                Some(Err(reason)) => controller.fail(js_sys::Error::new(&reason)),
                None => controller.close()?,
            }
            Ok(JsValue::UNDEFINED)
        })
    }

    pub fn cancel(&self) {
        self.0.is_cancelled.set(true);
        self.0.bytes.borrow_mut().take();
    }
}
