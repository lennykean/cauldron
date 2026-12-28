//! Builds of images: `POST /cauldron/v1/build`, and what Docker's API says about the build cache.
//! `docs/docker-api.md` describes the requests.

use crate::fields::{is_unset, or_default};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Why a step has failed that could not start its programs, at the end of the message. No step is to blame.
pub const NO_ROOM: &str = "the browser gives this tab no more memory";

/// The body of `POST /cauldron/v1/build`. Everything can be left out, but without a `context`, there
/// has to be a `dockerfileInline`. The answer has one [`News`] in each line.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Build {
    /// The folder that `COPY` takes files from.
    #[serde(skip_serializing_if = "is_unset")]
    pub context: Option<Context>,
    /// `--build-context`: more folders and images, by the name that the Dockerfile uses.
    #[serde(skip_serializing_if = "is_unset")]
    pub contexts: BTreeMap<String, Context>,
    /// `--file`. A path in the context, or an absolute one in the same container or volume. Without
    /// it, `Dockerfile`.
    #[serde(skip_serializing_if = "is_unset")]
    pub dockerfile: Option<String>,
    /// The text of the Dockerfile, instead of a file.
    #[serde(skip_serializing_if = "is_unset")]
    pub dockerfile_inline: Option<String>,
    /// `--target`
    #[serde(skip_serializing_if = "is_unset")]
    pub target: Option<String>,
    /// `--build-arg`
    #[serde(skip_serializing_if = "is_unset")]
    pub args: BTreeMap<String, String>,
    /// `--label`
    #[serde(skip_serializing_if = "is_unset")]
    pub labels: BTreeMap<String, String>,
    /// `--tag`
    #[serde(skip_serializing_if = "is_unset")]
    pub tags: Vec<String>,
    /// `--platform`
    #[serde(skip_serializing_if = "is_unset")]
    pub platform: Option<String>,
    /// `--no-cache`
    #[serde(skip_serializing_if = "is_unset")]
    pub no_cache: bool,
    /// `--no-cache-filter`: only for these stages.
    #[serde(skip_serializing_if = "is_unset")]
    pub no_cache_filter: Vec<String>,
    /// `--pull`
    #[serde(skip_serializing_if = "is_unset")]
    pub pull: bool,
    /// `--secret`: the contents in Base64, by ID.
    #[serde(skip_serializing_if = "is_unset")]
    pub secrets: BTreeMap<String, String>,
    /// `--add-host`, as `NAME:ADDRESS` or `NAME=ADDRESS`
    #[serde(skip_serializing_if = "is_unset")]
    pub extra_hosts: Vec<String>,
    /// `--network`: `none`, or anything else for the usual network.
    #[serde(skip_serializing_if = "is_unset")]
    pub network: Option<String>,
    /// `--shm-size`, in bytes
    #[serde(skip_serializing_if = "is_unset")]
    pub shm_size: Option<u64>,
    /// `--check`: only looks for mistakes in the Dockerfile. No step runs, and there is no image.
    #[serde(skip_serializing_if = "is_unset")]
    pub check: bool,
}

/// Where files come from: a folder in a container or in a volume, or an image by its name or ID.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Context {
    #[serde(skip_serializing_if = "is_unset")]
    pub container: Option<String>,
    #[serde(skip_serializing_if = "is_unset")]
    pub volume: Option<String>,
    /// An absolute path in the container or the volume.
    #[serde(skip_serializing_if = "is_unset")]
    pub path: String,
    /// Only for `contexts`.
    #[serde(skip_serializing_if = "is_unset")]
    pub image: Option<String>,
    /// Only for `contexts`: the files themselves, as a tar archive in Base64. It can be compressed.
    #[serde(skip_serializing_if = "is_unset")]
    pub archive: Option<String>,
}

/// One line of the answer. The lists look like those of `docker buildx build --progress=rawjson`,
/// except that all of them can be missing. The last line has `image` or `error`, or `checked`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct News {
    #[serde(skip_serializing_if = "is_unset")]
    pub vertexes: Vec<Vertex>,
    #[serde(skip_serializing_if = "is_unset")]
    pub statuses: Vec<Status>,
    #[serde(skip_serializing_if = "is_unset")]
    pub logs: Vec<Log>,
    #[serde(skip_serializing_if = "is_unset")]
    pub warnings: Vec<Warning>,
    /// The ID of the new image.
    #[serde(skip_serializing_if = "is_unset")]
    pub image: Option<String>,
    /// For a `check`: the Dockerfile works. What could be better is in the `warnings`.
    #[serde(skip_serializing_if = "is_unset")]
    pub checked: bool,
    #[serde(skip_serializing_if = "is_unset")]
    pub error: Option<Error>,
}

/// A step. It comes again whenever something about it changes. Times are dates as in JSON.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Vertex {
    /// The same for all news about this step.
    pub digest: String,
    /// For example `[build 2/4] RUN make`.
    pub name: String,
    /// Where it is in the Dockerfile. For an image, where the Dockerfile asks for it first. Missing
    /// for what is not in there, such as `exporting to image`.
    #[serde(skip_serializing_if = "is_unset")]
    pub first_line: usize,
    #[serde(skip_serializing_if = "is_unset")]
    pub last_line: usize,
    #[serde(skip_serializing_if = "is_unset")]
    pub started: Option<String>,
    #[serde(skip_serializing_if = "is_unset")]
    pub completed: Option<String>,
    /// An earlier build has done this.
    #[serde(skip_serializing_if = "is_unset")]
    pub cached: bool,
    /// `context canceled` if it had to stop because of another step.
    #[serde(skip_serializing_if = "is_unset")]
    pub error: String,
}

/// How far a part of a step is, such as the download of a layer.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Status {
    /// The start of the ID of a layer, or a text such as `naming to docker.io/library/app:latest`.
    pub id: String,
    /// The `digest` of the step.
    pub vertex: String,
    /// What happens to a layer, for example `downloading`. Empty if `id` says everything.
    pub name: String,
    /// In bytes. The total is 0 if nobody knows it.
    pub total: u64,
    pub current: u64,
    pub timestamp: String,
    #[serde(skip_serializing_if = "is_unset")]
    pub started: Option<String>,
    #[serde(skip_serializing_if = "is_unset")]
    pub completed: Option<String>,
}

/// What a program has printed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Log {
    /// The `digest` of the step.
    pub vertex: String,
    /// 1 for the standard output, and 2 for errors.
    pub stream: u8,
    /// In Base64.
    pub data: String,
    pub timestamp: String,
}

/// What may be wrong with a Dockerfile that works.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Warning {
    /// The rule, for example `StageNameCasing`.
    pub rule: String,
    /// What the rule is good for.
    pub description: String,
    pub message: String,
    /// A page about the rule.
    #[serde(skip_serializing_if = "is_unset")]
    pub url: String,
    pub file: String,
    pub first_line: usize,
    pub last_line: usize,
    /// These lines and the ones around them, ready to be printed.
    pub excerpt: String,
}

/// Why there is no image.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Error {
    pub message: String,
    /// The Dockerfile. This and the lines are missing if the error is not about one of them. They
    /// count from 1.
    #[serde(skip_serializing_if = "is_unset")]
    pub file: String,
    #[serde(skip_serializing_if = "is_unset")]
    pub first_line: usize,
    #[serde(skip_serializing_if = "is_unset")]
    pub last_line: usize,
    /// These lines and the ones around them, ready to be printed.
    #[serde(skip_serializing_if = "is_unset")]
    pub excerpt: String,
    /// What the program returned, if a `RUN` has failed.
    #[serde(skip_serializing_if = "is_unset")]
    pub exit_code: Option<i32>,
}

/// Something that the build cache keeps. `docker system df --verbose` lists them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct CacheRecord {
    #[serde(rename = "ID")]
    pub id: String,
    #[serde(deserialize_with = "or_default", skip_serializing_if = "Vec::is_empty")]
    pub parents: Vec<String>,
    /// `regular` for the files of a step, and `exec.cachemount` for a folder of `RUN --mount`.
    #[serde(rename = "Type")]
    pub kind: String,
    pub description: String,
    /// A build needs it at the moment.
    pub in_use: bool,
    /// An image has the same files.
    pub shared: bool,
    pub size: i64,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub usage_count: u64,
}

/// The answer to `POST /build/prune`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct CachePruned {
    pub caches_deleted: Option<Vec<String>>,
    pub space_reclaimed: u64,
}

impl News {
    pub fn is_last(&self) -> bool {
        self.image.is_some() || self.error.is_some() || self.checked
    }
}
