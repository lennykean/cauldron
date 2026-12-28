//! What an image says about itself: its ports, its volumes and its command. Whoever wants to run it
//! needs that before there is anything of it here, so a registry is asked, but for no layer.

use crate::api::{ApiError, Response, Result};
use crate::host::{ImageError, ImageStore};
use crate::image_names::Wanted;
use crate::images::failed;
use crate::logins::registry::ForImage;
use crate::query::Query;
use crate::{Engine, Host};
use serde_json::{Map, Value};
use wci_api::image_name::ImageName;
use wci_api::images::ImageLook;

impl<H: Host> Engine<H> {
    /// As for `docker run`, an image that is here counts, even if the registry has a newer one.
    pub(crate) async fn look_at_image(&self, query: &Query) -> Result<Response> {
        let text = query.text("image").unwrap_or_default();
        let name = ImageName::parse(text).map_err(ApiError::invalid)?.or_latest();
        let platform = query.platform()?;
        if let Ok(image) = self.image_for(text, platform.as_deref()) {
            let config = settings_in(&image.image.config);
            let look = ImageLook { name: name.short(), config, is_here: true, download: 0 };
            return Ok(Response::json(200, &look));
        }
        let platforms = platform.map_or(self.machine.platforms.clone(), |platform| vec![platform]);
        let short = name.short();
        let wanted = Wanted { name, platforms, login: None };
        let ask = async |login| {
            let request = self.pull_request(&wanted, login);
            self.host.images().look(&request).await
        };
        // Somebody may still be typing the name.
        let image = ForImage { name: &wanted.name, write: false, given: None, is_silent: true };
        let found = self.with_login(image, &|_| (), ask).await.map_err(|error| match error {
            // It is no mistake of the engine that nobody can be reached.
            ImageError::Failed(message) => ApiError::unavailable(message),
            error => failed(error),
        })?;
        let config = settings_in(&found.config);
        let look = ImageLook { name: short, config, is_here: false, download: found.download };
        Ok(Response::json(200, &look))
    }
}

impl<H: Host> Engine<H> {
    /// Something in a registry that is no image, such as a feature of dev containers, with its archive.
    pub(crate) async fn artifact(&self, query: &Query) -> Result<Response> {
        let text = query.text("name").unwrap_or_default();
        let name = ImageName::parse(text).map_err(ApiError::invalid)?.or_latest();
        let wanted = Wanted { name, platforms: self.machine.platforms.clone(), login: None };
        let ask = async |login| {
            let request = self.pull_request(&wanted, login);
            self.host.images().artifact(&request).await
        };
        let image = ForImage { name: &wanted.name, write: false, given: None, is_silent: true };
        let found = self.with_login(image, &|_| (), ask).await.map_err(failed)?;
        Ok(Response::json(200, &found))
    }
}

/// What the config file of an image says about its containers. Nothing if it cannot be read.
fn settings_in(file: &str) -> Map<String, Value> {
    let mut all: Value = serde_json::from_str(file).unwrap_or_default();
    all.get_mut("config").and_then(Value::as_object_mut).map(std::mem::take).unwrap_or_default()
}
