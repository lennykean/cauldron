//! `docker commit`: makes an image from a container.

use crate::api::{ApiError, Response, Result};
use crate::container::{Container, Phase};
use crate::host::{ImageStore, Layer, Runtime};
use crate::image_file::ImageSettings;
use crate::images::{failed, image_name};
use crate::query::Query;
use crate::{Engine, Host, config};
use serde_json::{Map, Value, json};
use std::rc::Rc;
use wci_api::Created;
use wci_api::containers::Config;

impl<H: Host> Engine<H> {
    pub(crate) async fn commit(
        &self,
        container: &Rc<Container<H>>,
        query: &Query,
        body: &str,
    ) -> Result<Response> {
        let name = match query.text("repo") {
            Some(repository) => Some(image_name(repository, query.text("tag"))?),
            None => None,
        };
        let definition = container.definition();
        let wanted: Config = match body.trim() {
            "" | "null" => definition.config.clone(),
            body => serde_json::from_str(body).map_err(invalid)?,
        };
        let changed = change(image_settings(&wanted), query.all("changes"))?;
        let settings = merge(changed, &definition.config)?;

        let _lock = container.lock.lock().await;
        // Otherwise a program could change its files in the meantime.
        let pauses = query.text("pause").is_none_or(|_| query.flag("pause"));
        let pauses = pauses && container.phase() == Phase::Running;
        if pauses {
            self.host.runtime().pause(&container.id).await?;
        }
        let layer = self.layer_of(container).await;
        if pauses {
            self.host.runtime().unpause(&container.id).await?;
        }

        let base = self.image_by_id(&definition.image)?;
        let step = json!({
            "created": self.now().json(),
            "created_by": definition.config.command().join(" "),
            "author": query.text("author"),
            "comment": query.text("comment"),
        });
        let author = query.text("author");
        let file = add_step(&base.image.config, settings, Some(&layer?), step, author);
        let image = self.host.images().add_image(&file).await.map_err(failed)?;
        let image = self.mark_image(self.keep_image(image).0).await?;
        if let Some(name) = &name {
            self.name_image(image.id(), name).await?;
        }
        let attributes = [
            ("comment".into(), query.text("comment").unwrap_or_default().into()),
            ("imageID".into(), image.id().into()),
            ("imageRef".into(), name.map(|name| name.short()).unwrap_or_default()),
        ];
        self.emit_container(container, "commit", attributes);
        Ok(Response::json(201, &Created { id: image.id().into() }))
    }

    /// Everything that a container has changed, as a layer in the image store.
    pub(crate) async fn layer_of(&self, container: &Container<H>) -> Result<Layer> {
        let archive = self.host.runtime().read_layer(&container.id).await?;
        self.host.images().add_layer(archive).await.map_err(failed)
    }
}

/// Changes settings with instructions such as `CMD ["sh"]`.
pub(crate) fn change(
    settings: Map<String, Value>,
    instructions: &[String],
) -> Result<Map<String, Value>> {
    if instructions.iter().all(|text| text.trim().is_empty()) {
        return Ok(settings);
    }
    let settings = serde_json::from_value(Value::Object(settings)).map_err(invalid)?;
    let changed = wci_dockerfile::change(settings, instructions)
        .map_err(|error| ApiError::invalid(error.message))?;
    match serde_json::to_value(changed) {
        Ok(Value::Object(settings)) => Ok(settings),
        _ => unreachable!("settings are always an object"),
    }
}

fn invalid(error: serde_json::Error) -> ApiError {
    ApiError::invalid(format!("invalid settings: {error}"))
}

/// The settings of a container that an image can have, too.
fn image_settings(config: &Config) -> Map<String, Value> {
    let mut settings = Map::new();
    let mut set = |name: &str, value: Value| {
        let is_empty = match &value {
            Value::Null => true,
            Value::String(text) => text.is_empty(),
            Value::Array(list) => list.is_empty(),
            Value::Object(fields) => fields.is_empty(),
            _ => false,
        };
        if !is_empty {
            settings.insert(name.into(), value);
        }
    };
    let places = |names: &std::collections::BTreeSet<String>| {
        Value::Object(names.iter().map(|name| (name.clone(), json!({}))).collect())
    };
    set("User", json!(config.user));
    set("ExposedPorts", places(&config.exposed_ports));
    set("Env", json!(config.env));
    set("Entrypoint", json!(config.entrypoint));
    set("Cmd", json!(config.cmd));
    set("Healthcheck", json!(config.healthcheck));
    set("Volumes", places(&config.volumes));
    set("WorkingDir", json!(config.working_dir));
    set("Labels", json!(config.labels));
    set("StopSignal", json!(config.stop_signal));
    set("Shell", json!(config.shell));
    settings
}

/// Whatever is not set comes from the container.
fn merge(settings: Map<String, Value>, container: &Config) -> Result<Map<String, Value>> {
    let read = |settings: Value| serde_json::from_value::<ImageSettings>(settings).map_err(invalid);
    let ours = read(Value::Object(settings.clone()))?;
    let theirs = read(Value::Object(image_settings(container)))?;
    let mut merged = Config::default();
    config::fill_in(&mut merged, &ours);
    config::fill_in(&mut merged, &theirs);
    let mut merged = image_settings(&merged);
    // For the images that are built from this one.
    merged.extend(settings.get("OnBuild").map(|on_build| ("OnBuild".to_owned(), on_build.clone())));
    Ok(merged)
}

/// The config file for an image that is based on another one. Without a layer, only its settings are
/// different.
pub(crate) fn add_step(
    base: &str,
    settings: Map<String, Value>,
    layer: Option<&Layer>,
    mut step: Value,
    author: Option<&str>,
) -> String {
    let mut file: Value = serde_json::from_str(base).unwrap_or_default();
    // Empty fields only make the file longer.
    if let Some(fields) = step.as_object_mut() {
        fields.retain(|_, value| !value.is_null());
        if layer.is_none() {
            fields.insert("empty_layer".into(), true.into());
        }
    }
    file["created"] = step["created"].clone();
    file["config"] = Value::Object(settings);
    if let Some(author) = author {
        file["author"] = author.into();
    }
    // What older versions of Docker have written about the container of the last step.
    if let Some(fields) = file.as_object_mut() {
        for name in ["container", "container_config", "docker_version", "id", "parent"] {
            fields.remove(name);
        }
    }
    let push = |list: &mut Value, value: Value| match list.as_array_mut() {
        Some(list) => list.push(value),
        None => *list = Value::Array(vec![value]),
    };
    push(&mut file["history"], step);
    if let Some(layer) = layer {
        file["rootfs"]["type"] = "layers".into();
        push(&mut file["rootfs"]["diff_ids"], layer.digest.clone().into());
    }
    file.to_string()
}
