//! The image store, as an object from JavaScript.

use futures::future::{Either, select};
use serde::de::DeserializeOwned;
use serde_json::json;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::pin::pin;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wci_core::Watch;
use wci_core::host::{
    Artifact, Bytes, FoundImage, Image, ImageError, ImageStore, Layer, LoginCheck, Look,
    PullProgress, PullRequest, PushProgress, PushRequest, Pushed,
};
use wci_js::{Cancel, bytes};

pub struct JsImages(pub JsValue);

fn failed(error: &JsValue) -> ImageError {
    let message = wci_js::message(error);
    match wci_js::text(error, "kind").as_deref() {
        Some("notFound") => ImageError::NotFound(message),
        Some("denied") => ImageError::Denied(message),
        _ => ImageError::Failed(message),
    }
}

impl JsImages {
    async fn call(
        &self,
        method: &'static str,
        arguments: &[JsValue],
    ) -> Result<JsValue, ImageError> {
        match wci_js::call(&self.0, method, arguments).await {
            Some(result) => result.map_err(|error| failed(&error)),
            None => Err(ImageError::Unsupported(method)),
        }
    }

    /// Also reads the result.
    async fn ask<T: DeserializeOwned>(
        &self,
        method: &'static str,
        arguments: &[JsValue],
    ) -> Result<T, ImageError> {
        let result = self.call(method, arguments).await?;
        wci_js::from_js(&result).map_err(|error| {
            ImageError::Failed(format!(
                "the image store's answer to {method} is not valid: {error}"
            ))
        })
    }

    /// The same for something that takes a while. It tells how far it is, and stops when nobody waits
    /// for the result any more.
    async fn follow<T: DeserializeOwned, P: DeserializeOwned + 'static>(
        &self,
        method: &'static str,
        request: &serde_json::Value,
        progress: &dyn Fn(P),
    ) -> Result<T, ImageError> {
        let news = Rc::new((RefCell::new(VecDeque::new()), Watch::default()));
        // JavaScript could keep this function for longer than `progress` lives.
        let report = {
            let news = news.clone();
            Closure::<dyn Fn(JsValue)>::new(move |step: JsValue| {
                if let Ok(step) = wci_js::from_js(&step) {
                    news.0.borrow_mut().push_back(step);
                    news.1.notify();
                }
            })
        };
        let (waiting, changed) = &*news;
        let cancel = Cancel::default();
        let arguments = [wci_js::to_js(request), report.as_ref().clone(), cancel.signal()];
        let mut result = pin!(self.ask(method, &arguments));
        loop {
            let next = pin!(changed.until(|| waiting.borrow_mut().pop_front()));
            match select(next, result.as_mut()).await {
                Either::Left((step, _)) => progress(step),
                Either::Right((result, _)) => return result,
            }
        }
    }
}

fn pull_request(request: &PullRequest) -> serde_json::Value {
    let PullRequest { name, platforms, login, owner } = request;
    json!({ "name": name, "platforms": platforms, "login": login, "owner": owner })
}

impl ImageStore for JsImages {
    async fn list(&self) -> Result<Vec<Image>, ImageError> {
        self.ask("list", &[]).await
    }

    async fn pull(
        &self,
        request: &PullRequest,
        progress: &dyn Fn(PullProgress),
    ) -> Result<Image, ImageError> {
        self.follow("pull", &pull_request(request), progress).await
    }

    async fn look(&self, request: &PullRequest) -> Result<Look, ImageError> {
        let cancel = Cancel::default();
        let request = wci_js::to_js(&pull_request(request));
        self.ask("look", &[request, cancel.signal()]).await
    }

    async fn artifact(&self, request: &PullRequest) -> Result<Artifact, ImageError> {
        let cancel = Cancel::default();
        let request = wci_js::to_js(&pull_request(request));
        self.ask("artifact", &[request, cancel.signal()]).await
    }

    async fn push(
        &self,
        request: &PushRequest,
        progress: &dyn Fn(PushProgress),
    ) -> Result<Pushed, ImageError> {
        let request = json!({ "id": request.id, "name": request.name, "login": request.login });
        self.follow("push", &request, progress).await
    }

    async fn check_login(&self, registry: &str, login: &str) -> Result<LoginCheck, ImageError> {
        let request = json!({ "registry": registry, "login": login });
        let cancel = Cancel::default();
        self.ask("checkLogin", &[wci_js::to_js(&request), cancel.signal()]).await
    }

    async fn search(
        &self,
        registry: &str,
        term: &str,
        limit: u32,
    ) -> Result<Vec<FoundImage>, ImageError> {
        let request = json!({ "registry": registry, "term": term, "limit": limit });
        let cancel = Cancel::default();
        self.ask("search", &[wci_js::to_js(&request), cancel.signal()]).await
    }

    async fn complete(&self, id: &str) -> Result<(), ImageError> {
        self.call("complete", &[id.into()]).await.map(|_| ())
    }

    async fn untag(&self, name: &str) -> Result<(), ImageError> {
        self.call("untag", &[name.into()]).await.map(|_| ())
    }

    async fn remove(&self, id: &str) -> Result<Vec<String>, ImageError> {
        self.ask("remove", &[id.into()]).await
    }

    async fn tag(&self, id: &str, name: &str) -> Result<(), ImageError> {
        self.call("tag", &[id.into(), name.into()]).await.map(|_| ())
    }

    async fn read_layer(&self, digest: &str) -> Result<Bytes, ImageError> {
        self.call("readLayer", &[digest.into()]).await.map(bytes::from_js)
    }

    async fn add_layer(&self, archive: Bytes) -> Result<Layer, ImageError> {
        self.ask("addLayer", &[bytes::to_js(archive)]).await
    }

    async fn add_image(&self, config: &str) -> Result<Image, ImageError> {
        self.ask("addImage", &[config.into()]).await
    }
}
