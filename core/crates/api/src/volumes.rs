//! Volumes.

use crate::fields::{date, or_default};
use crate::kept::Spared;
use crate::{Labels, Time};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

const FOLDER: &str = "/var/lib/docker/volumes/";
/// Where Docker keeps everything.
pub const ROOT: &str = "/var/lib/docker";
const CONTENTS: &str = "/_data";

/// Where Docker keeps something that is in a volume. `path` starts at the root of the volume. wci has
/// no such folder, but clients know volumes by it, and they can mount what is in there.
pub fn path_in(volume: &str, path: &str) -> String {
    let path = path.trim_matches('/');
    let slash = if path.is_empty() { "" } else { "/" };
    format!("{FOLDER}{volume}{CONTENTS}{slash}{path}")
}

/// The volume that a path from [`path_in`] leads into, and the path in it, without slashes at the
/// ends.
pub fn split_path(path: &str) -> Option<(&str, &str)> {
    let (volume, _) = path.strip_prefix(FOLDER)?.split_once('/')?;
    let path = path[FOLDER.len() + volume.len()..].strip_prefix(CONTENTS)?;
    (path.is_empty() || path.starts_with('/')).then(|| (volume, path.trim_matches('/')))
}

/// One volume of `GET /volumes`, and `GET /volumes/{name}`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct VolumeDetails {
    #[serde(with = "date")]
    pub created_at: Time,
    pub driver: String,
    pub labels: Option<Labels>,
    pub mountpoint: String,
    pub name: String,
    pub options: Option<Labels>,
    pub scope: String,
    /// Only in `GET /system/df`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_data: Option<VolumeUsage>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct VolumeUsage {
    /// How many containers use it.
    pub ref_count: i64,
    /// In bytes.
    pub size: i64,
}

/// `GET /volumes`
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Volumes {
    #[serde(deserialize_with = "or_default")]
    pub volumes: Vec<VolumeDetails>,
    pub warnings: Option<Vec<String>>,
}

/// `POST /volumes/create`. The answer is a [`VolumeDetails`].
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct CreateVolume {
    /// Empty means that the engine chooses one.
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub driver: String,
    /// `rescue` is the name of a damaged volume. The new one gets what can still be read of it. If both
    /// names are the same, the damaged one is kept with another name.
    #[serde(deserialize_with = "or_default", skip_serializing_if = "Labels::is_empty")]
    pub driver_opts: Labels,
    #[serde(deserialize_with = "or_default")]
    pub labels: Labels,
    /// See [`HostConfig::others`](crate::containers::HostConfig::others).
    #[serde(flatten)]
    pub others: Map<String, Value>,
}

/// `POST /volumes/prune`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct VolumesPruned {
    pub volumes_deleted: Option<Vec<String>>,
    /// In bytes.
    pub space_reclaimed: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub spared: Vec<Spared>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_volume_of_a_path() {
        assert_eq!(path_in("data", "/a/b"), "/var/lib/docker/volumes/data/_data/a/b");
        assert_eq!(path_in("data", "/"), "/var/lib/docker/volumes/data/_data");
        assert_eq!(split_path(&path_in("data", "a/b/")), Some(("data", "a/b")));
        assert_eq!(split_path(&path_in("data", "")), Some(("data", "")));
        for path in [
            "/var/lib/docker/volumes/data",
            "/var/lib/docker/volumes/data/_database",
            "/var/lib/docker/volumes/data/other/_data",
            "/data/_data",
        ] {
            assert_eq!(split_path(path), None, "{path}");
        }
    }
}
