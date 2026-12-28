//! Calls into JavaScript objects. Structures pass as plain objects, by way of JSON.

use js_sys::{Array, Function, JSON, Promise, Reflect};
use serde::Serialize;
use serde::de::DeserializeOwned;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

pub fn to_js(value: &impl Serialize) -> JsValue {
    let text = serde_json::to_string(value).expect("our own structures are always valid JSON");
    JSON::parse(&text).expect("this was valid JSON")
}

pub fn from_js<T: DeserializeOwned>(value: &JsValue) -> Result<T, String> {
    // Nothing at all is not JSON, but `()` and options read it as `null`.
    let text = JSON::stringify(value).ok().and_then(|text| text.as_string());
    serde_json::from_str(text.as_deref().unwrap_or("null")).map_err(|error| error.to_string())
}

/// Calls a method, and waits for its result. `None` if the object has no such method.
pub async fn call(
    object: &JsValue,
    method: &str,
    arguments: &[JsValue],
) -> Option<Result<JsValue, JsValue>> {
    let function: Function = Reflect::get(object, &method.into()).ok()?.dyn_into().ok()?;
    let arguments: Array = arguments.iter().collect();
    Some(match function.apply(object, &arguments) {
        Ok(result) => JsFuture::from(Promise::resolve(&result)).await,
        Err(error) => Err(error),
    })
}

#[wasm_bindgen]
extern "C" {
    type AbortController;
    #[wasm_bindgen(constructor)]
    fn new() -> AbortController;
    #[wasm_bindgen(method, getter)]
    fn signal(this: &AbortController) -> JsValue;
    #[wasm_bindgen(method)]
    fn abort(this: &AbortController);
}

/// Stops a request to a server when it is dropped.
pub struct Cancel(AbortController);

impl Default for Cancel {
    fn default() -> Self {
        Cancel(AbortController::new())
    }
}

impl Cancel {
    /// The `AbortSignal` for the request.
    pub fn signal(&self) -> JsValue {
        self.0.signal()
    }
}

impl Drop for Cancel {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// An error for JavaScript, with a property `kind`.
pub fn error(kind: &str, message: &str) -> JsValue {
    let error: JsValue = js_sys::Error::new(message).into();
    // This cannot fail: the object is new, and nobody has made it read-only.
    let _ = Reflect::set(&error, &"kind".into(), &kind.into());
    error
}

/// The text of whatever JavaScript has thrown.
pub fn message(error: &JsValue) -> String {
    match error.dyn_ref::<js_sys::Error>() {
        Some(error) => error.message().into(),
        None => format!("{error:?}"),
    }
}

/// The number in a property of an object.
pub fn number(object: &JsValue, name: &str) -> Option<f64> {
    Reflect::get(object, &name.into()).ok()?.as_f64()
}

/// The text in a property of an object.
pub fn text(object: &JsValue, name: &str) -> Option<String> {
    Reflect::get(object, &name.into()).ok()?.as_string()
}
