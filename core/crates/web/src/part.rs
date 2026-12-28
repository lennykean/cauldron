//! A part of wci that is written in JavaScript, because only JavaScript has what it needs.

use crate::Browser;
use futures::future::{FutureExt, LocalBoxFuture};
use futures::stream::{self, StreamExt};
use js_sys::Reflect;
use std::collections::BTreeMap;
use std::rc::Rc;
use wasm_bindgen::JsValue;
use wci_core::{ApiError, Engine, Extension, Request, RequestBody, Response};
use wci_js::bytes;

/// An object with the method `request`. Its types are in `TYPES`.
pub struct JsPart(pub JsValue);

impl JsPart {
    async fn answer(&self, request: Request) -> Result<Response, ApiError> {
        let mut body = Vec::new();
        match request.body {
            RequestBody::Text(text) => body = text.into(),
            RequestBody::Stream(mut stream) => {
                while let Some(piece) = stream.next().await {
                    body.extend(piece.map_err(ApiError::invalid)?);
                }
            }
        }
        let body =
            String::from_utf8(body).map_err(|_| ApiError::invalid("The body is not text"))?;
        let arguments = [request.method.into(), request.path.into(), body.into()];
        let answer = wci_js::call(&self.0, "request", &arguments).await;
        let answer = answer.unwrap_or(Ok(JsValue::NULL));
        let answer = answer.map_err(|error| ApiError::internal(wci_js::message(&error)))?;
        let field = |name: &str| Reflect::get(&answer, &name.into()).unwrap_or_default();
        let status = field("status").as_f64().unwrap_or(500.0) as u16;
        let body = Some(field("body")).filter(|body| !body.is_null_or_undefined());
        let headers = body.iter().map(|_| ("content-type".into(), "application/json".into()));
        let headers = BTreeMap::from_iter(headers);
        let body = body.map_or_else(|| stream::empty().boxed_local(), bytes::from_js);
        Ok(Response { status, headers, body, input: None })
    }
}

impl Extension<Browser> for JsPart {
    fn request(
        self: Rc<Self>,
        _engine: Engine<Browser>,
        request: Request,
    ) -> LocalBoxFuture<'static, Response> {
        async move { self.answer(request).await.unwrap_or_else(Response::from) }.boxed_local()
    }
}
