//! Images.

use crate::containers::GraphDriver;
use crate::fields::{date, or_default};
use crate::kept::Spared;
use crate::{Labels, Time};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// One image of `GET /images/json`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImageSummary {
    pub id: String,
    pub parent_id: String,
    /// For example `nginx:latest`.
    #[serde(deserialize_with = "or_default")]
    pub repo_tags: Vec<String>,
    /// For example `nginx@sha256:...`.
    #[serde(deserialize_with = "or_default")]
    pub repo_digests: Vec<String>,
    /// In seconds since 1970.
    pub created: i64,
    /// In bytes, not compressed.
    pub size: i64,
    /// -1 means that nobody has asked for it.
    pub shared_size: i64,
    pub labels: Option<Labels>,
    /// How many containers use it, or -1.
    pub containers: i64,
}

/// `GET /images/{name}/json`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImageDetails {
    pub id: String,
    #[serde(deserialize_with = "or_default")]
    pub repo_tags: Vec<String>,
    #[serde(deserialize_with = "or_default")]
    pub repo_digests: Vec<String>,
    pub parent: String,
    pub comment: String,
    /// As the image has it. Empty if it does not say.
    pub created: String,
    pub docker_version: String,
    pub author: String,
    /// The settings from the image, with the names from [`Config`](crate::containers::Config).
    pub config: Map<String, Value>,
    pub architecture: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub variant: String,
    pub os: String,
    /// In bytes.
    pub size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph_driver: Option<GraphDriver>,
    #[serde(rename = "RootFS")]
    pub root_fs: RootFs,
    pub metadata: ImageMetadata,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct RootFs {
    /// Always `layers`.
    #[serde(rename = "Type")]
    pub kind: String,
    /// The digests of the unpacked layers, the lowest one first.
    #[serde(deserialize_with = "or_default")]
    pub layers: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImageMetadata {
    #[serde(with = "date")]
    pub last_tag_time: Time,
}

/// `GET /cauldron/v1/look?image=NAME`: what an image says about itself, also before it is pulled.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImageLook {
    /// As users know it, with its tag: `nginx:latest`.
    pub name: String,
    /// The same as in [`ImageDetails`].
    pub config: Map<String, Value>,
    /// Whether a container can start without a download.
    pub is_here: bool,
    /// How much a pull would download, in bytes.
    pub download: u64,
}

/// One step of `GET /images/{name}/history`, the newest first.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImageStep {
    /// `<missing>` for steps that are not images themselves.
    pub id: String,
    /// In seconds since 1970.
    pub created: i64,
    pub created_by: String,
    pub tags: Option<Vec<String>>,
    /// In bytes. 0 if the step only changed settings.
    pub size: i64,
    pub comment: String,
}

/// One entry of `DELETE /images/{name}`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RemovedImage {
    /// A name that is gone.
    Untagged(String),
    /// The ID of an image or the digest of a layer.
    Deleted(String),
}

/// One line of `POST /images/create`, and of other requests that take a while.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Progress {
    /// Output of a build.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    /// For example `Downloading`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_detail: Option<ProgressDetail>,
    /// What it is about, for example the short digest of a layer. A client replaces the line that
    /// has the same one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The request has failed, although the status was fine. There are no more lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<ErrorDetail>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// A result for programs, such as the ID of an image.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aux: Option<Value>,
}

/// In bytes. Empty if there is nothing to count.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ProgressDetail {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    /// How much there is to download, together with `Pulling fs layer`. Docker does not say that.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ErrorDetail {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    pub message: String,
}

/// `POST /images/prune`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct ImagesPruned {
    pub images_deleted: Option<Vec<RemovedImage>>,
    /// In bytes.
    pub space_reclaimed: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub spared: Vec<Spared>,
}
