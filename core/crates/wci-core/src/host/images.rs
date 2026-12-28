use super::Bytes;
use serde::{Deserialize, Serialize};

/// Downloads images and keeps them.
///
/// Names are always complete, for example `docker.io/library/nginx:latest`. The engine turns them
/// into the short names that users know.
///
/// The methods with a body can be left out. The engine then refuses the requests that need them.
#[allow(async_fn_in_trait, unused_variables)]
pub trait ImageStore {
    /// Returns all images. The engine asks once, when it starts. After that, it is the only one who
    /// changes them.
    async fn list(&self) -> Result<Vec<Image>, ImageError>;

    /// Downloads an image, or does nothing if the newest version is already there. Either way, the
    /// name belongs to this image from now on, and no longer to another one.
    ///
    /// If the client stops the request, the engine drops the future. What is left of the download
    /// must not get in the way of the next attempt. Several pulls can run at the same time, and they
    /// can have layers in common.
    async fn pull(
        &self,
        request: &PullRequest,
        progress: &dyn Fn(PullProgress),
    ) -> Result<Image, ImageError>;

    /// Asks the registry about an image, but not for its layers. Nothing is kept.
    async fn look(&self, request: &PullRequest) -> Result<Look, ImageError> {
        Err(ImageError::Unsupported("look"))
    }

    /// Downloads something that is no image, such as a feature of dev containers: a small archive that
    /// a registry keeps under a name. The platforms do not matter. Nothing is kept.
    async fn artifact(&self, request: &PullRequest) -> Result<Artifact, ImageError> {
        Err(ImageError::Unsupported("artifact"))
    }

    /// Downloads those parts of an image again that the browser has lost. The engine asks for this before
    /// it starts a container from an image that `is_damaged`.
    async fn complete(&self, id: &str) -> Result<(), ImageError> {
        Err(ImageError::Unsupported("complete"))
    }

    /// Takes a name away from its image. The image itself stays, even without any name.
    async fn untag(&self, name: &str) -> Result<(), ImageError>;

    /// Deletes an image, and every layer that no other image needs. The engine only does this when
    /// no container uses the image. Returns the digests of the layers that are gone.
    async fn remove(&self, id: &str) -> Result<Vec<String>, ImageError>;

    /// Gives an image a name. The name belongs to this image from now on, and to no other.
    async fn tag(&self, id: &str, name: &str) -> Result<(), ImageError> {
        Err(ImageError::Unsupported("tag"))
    }

    /// Uploads an image, so that others can pull it under this name. From then on, the image also has
    /// the name with the digest that this returns. If the client stops the request, the engine drops
    /// the future.
    async fn push(
        &self,
        request: &PushRequest,
        progress: &dyn Fn(PushProgress),
    ) -> Result<Pushed, ImageError> {
        Err(ImageError::Unsupported("push"))
    }

    /// Asks a registry, for example `ghcr.io`, whether it accepts this user. `login` is the same as
    /// for a pull.
    async fn check_login(&self, registry: &str, login: &str) -> Result<LoginCheck, ImageError> {
        Err(ImageError::Unsupported("checkLogin"))
    }

    /// Asks a registry, for example `docker.io`, which images have this word in their name or description.
    async fn search(
        &self,
        registry: &str,
        term: &str,
        limit: u32,
    ) -> Result<Vec<FoundImage>, ImageError> {
        Err(ImageError::Unsupported("search"))
    }

    /// Reads a layer's archive, with exactly the bytes that belong to its digest.
    async fn read_layer(&self, digest: &str) -> Result<Bytes, ImageError> {
        Err(ImageError::Unsupported("readLayer"))
    }

    /// Keeps a layer for `add_image`. The archive can be compressed with gzip or zstd. The store
    /// deletes layers that no image uses the next time it opens, so that a build which was
    /// interrupted leaves nothing behind.
    async fn add_layer(&self, archive: Bytes) -> Result<Layer, ImageError> {
        Err(ImageError::Unsupported("addLayer"))
    }

    /// Makes an image. Its config names the layers in `rootfs.diff_ids`, and all of them are there.
    async fn add_image(&self, config: &str) -> Result<Image, ImageError> {
        Err(ImageError::Unsupported("addImage"))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Layer {
    /// `sha256:` and the digest of the tar archive, not compressed. An image's config calls it a
    /// `diff_id`.
    pub digest: String,
    /// In bytes, not compressed.
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Image {
    /// `sha256:` and the digest of the image's config file, as in Docker.
    pub id: String,
    /// With their tag, for example `docker.io/library/nginx:latest`. The engine puts owners in front,
    /// and gives names such as `OWNER!sha256:...`. To a store, it is only text.
    pub names: Vec<String>,
    /// With the digest from the registry, for example `docker.io/library/nginx@sha256:...`.
    pub digests: Vec<String>,
    /// The lowest one comes first.
    pub layers: Vec<Layer>,
    /// The image's config file, with exactly the bytes that belong to the ID.
    pub config: String,
    /// A part of a layer is missing. See [`ImageStore::complete`].
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_damaged: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullRequest {
    /// With a tag or a digest.
    pub name: String,
    /// For example `linux/arm64`. The best one comes first, and the first one that the image has
    /// counts.
    pub platforms: Vec<String>,
    /// The `X-Registry-Auth` header, as the client sent it. The design does not say yet how users
    /// sign in. A store that cannot use it should say so when the registry refuses the download.
    pub login: Option<String>,
    /// Whose name the image gets, instead of one for everybody: `OWNER!docker.io/library/nginx:latest`.
    /// The name with the digest has no owner.
    pub owner: Option<String>,
}

/// An archive from a registry that is no image.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Artifact {
    /// Of its manifest: what the name stands for now.
    pub digest: String,
    /// The archive in Base64. It is as large as a document, and not as a layer of an image.
    pub data: String,
}

/// What a search finds. The names are the short ones, such as `nginx`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundImage {
    pub name: String,
    pub description: String,
    pub stars: u64,
    /// Docker looks after it.
    pub is_official: bool,
}

/// What a registry says about an image.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Look {
    /// The image's config file.
    pub config: String,
    /// How much a pull would download, in bytes. Layers that are here already do not count.
    pub download: u64,
}

/// News about one layer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullProgress {
    /// The digest of the layer.
    pub layer: String,
    #[serde(flatten)]
    pub step: PullStep,
}

/// The steps of a layer, in order. A store that downloads and unpacks at the same time can leave
/// out `Unpacking`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "camelCase")]
pub enum PullStep {
    /// The image has this layer. Report all layers before the first download, so that clients know
    /// how many there are, and how much there is to download. In bytes.
    Found {
        size: u64,
    },
    /// The layer is already here. Nothing else follows.
    Exists,
    /// In bytes.
    Downloading {
        done: u64,
        total: u64,
    },
    Downloaded,
    Unpacking {
        done: u64,
        total: u64,
    },
    /// The layer is ready.
    Finished,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushRequest {
    pub id: String,
    /// With a tag. The image has this name.
    pub name: String,
    /// The `X-Registry-Auth` header, as the client sent it.
    pub login: Option<String>,
}

/// News about one layer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushProgress {
    /// The digest of the layer.
    pub layer: String,
    #[serde(flatten)]
    pub step: PushStep,
}

/// The steps of a layer, in order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "camelCase")]
pub enum PushStep {
    /// The image has this layer. Report all layers before the first upload.
    Found,
    /// The registry has it already. Nothing else follows.
    Exists,
    /// The registry has taken it over from another repository, such as `docker.io/library/alpine`.
    /// Nothing else follows.
    Mounted {
        from: String,
    },
    /// In bytes.
    Uploading {
        done: u64,
        total: u64,
    },
    Finished,
}

/// The manifest of an image that is in a registry now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pushed {
    pub digest: String,
    /// In bytes.
    pub size: u64,
}

/// What a registry says about a user that it accepts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginCheck {
    /// Replaces the password from now on. Often empty.
    pub identity_token: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ImageError {
    /// The registry has no such image or no such architecture, or only shows it after signing in.
    NotFound(String),
    /// The registry does not accept this user.
    Denied(String),
    /// The store does not have this method yet.
    Unsupported(&'static str),
    Failed(String),
}

impl ImageError {
    pub fn message(&self) -> String {
        match self {
            Self::NotFound(text) | Self::Denied(text) | Self::Failed(text) => text.clone(),
            Self::Unsupported(method) => {
                format!("wci cannot do this yet, because its image store has no \"{method}\"")
            }
        }
    }
}
