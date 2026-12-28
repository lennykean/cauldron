//! The config file of an image.

use serde::Deserialize;
use std::collections::BTreeSet;
use wci_api::Labels;
use wci_api::containers::HealthCheck;
use wci_api::fields::{keys, or_default, words};

/// Fields that wci does not use are left out. `inspect` shows them from the original.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct ImageFile {
    pub architecture: String,
    pub os: String,
    #[serde(deserialize_with = "or_default")]
    pub variant: String,
    #[serde(deserialize_with = "or_default")]
    pub created: String,
    #[serde(deserialize_with = "or_default")]
    pub author: String,
    #[serde(deserialize_with = "or_default")]
    pub config: ImageSettings,
    #[serde(deserialize_with = "or_default")]
    pub rootfs: RootFs,
    #[serde(deserialize_with = "or_default")]
    pub history: Vec<Step>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct RootFs {
    #[serde(deserialize_with = "or_default")]
    pub diff_ids: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Step {
    #[serde(deserialize_with = "or_default")]
    pub created: String,
    #[serde(deserialize_with = "or_default")]
    pub created_by: String,
    #[serde(deserialize_with = "or_default")]
    pub comment: String,
    /// It only changed settings.
    #[serde(deserialize_with = "or_default")]
    pub empty_layer: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct ImageSettings {
    #[serde(deserialize_with = "or_default")]
    pub user: String,
    #[serde(deserialize_with = "keys::deserialize")]
    pub exposed_ports: BTreeSet<String>,
    #[serde(deserialize_with = "or_default")]
    pub env: Vec<String>,
    #[serde(deserialize_with = "words")]
    pub cmd: Option<Vec<String>>,
    #[serde(deserialize_with = "words")]
    pub entrypoint: Option<Vec<String>>,
    #[serde(deserialize_with = "or_default")]
    pub healthcheck: Option<HealthCheck>,
    #[serde(deserialize_with = "keys::deserialize")]
    pub volumes: BTreeSet<String>,
    #[serde(deserialize_with = "or_default")]
    pub working_dir: String,
    #[serde(deserialize_with = "or_default")]
    pub labels: Labels,
    #[serde(deserialize_with = "or_default")]
    pub stop_signal: String,
    #[serde(deserialize_with = "or_default")]
    pub shell: Vec<String>,
}

impl ImageFile {
    /// For example `linux/amd64` or `linux/arm/v7`.
    pub fn platform(&self) -> String {
        let variant = if self.variant.is_empty() { "" } else { "/" };
        format!("{}/{}{variant}{}", self.os, self.architecture, self.variant)
    }

    /// Whether this is what somebody means who asks for `platform`. `arm64` means `linux/arm64`,
    /// and `linux/arm64/v8` is the same thing.
    pub fn is_for(&self, platform: &str) -> bool {
        let parts: Vec<&str> = platform.split('/').collect();
        let (os, architecture, variant) = match parts[..] {
            [architecture] => ("linux", architecture, ""),
            [os, architecture] => (os, architecture, ""),
            [os, architecture, variant] => (os, architecture, variant),
            _ => return false,
        };
        let architecture = match architecture {
            "x86_64" | "x86-64" => "amd64",
            "aarch64" => "arm64",
            other => other,
        };
        let same_variant = variant.is_empty()
            || variant == self.variant
            || (architecture, variant, self.variant.as_str()) == ("arm64", "v8", "");
        os.eq_ignore_ascii_case(&self.os) && architecture == self.architecture && same_variant
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_files_with_and_without_nulls() {
        let file: ImageFile = serde_json::from_str(
            r#"{"architecture": "amd64", "os": "linux", "config": {"Cmd": null, "Env": null,
                "Volumes": null, "Entrypoint": ["x"], "ExposedPorts": {"80/tcp": {}},
                "Healthcheck": null, "OnBuild": null}, "rootfs": {"type": "layers", "diff_ids":
                ["sha256:1"]}, "history": null}"#,
        )
        .unwrap();
        assert_eq!(file.config.cmd, None);
        assert_eq!(file.config.entrypoint, Some(vec!["x".into()]));
        assert!(file.config.exposed_ports.contains("80/tcp"));
        assert!(file.config.healthcheck.is_none());
        assert_eq!(file.rootfs.diff_ids, ["sha256:1"]);
    }

    #[test]
    fn recognises_platforms() {
        let file = |architecture: &str, variant: &str| ImageFile {
            os: "linux".into(),
            architecture: architecture.into(),
            variant: variant.into(),
            ..Default::default()
        };
        assert!(file("amd64", "").is_for("linux/amd64"));
        assert!(file("amd64", "").is_for("x86_64"));
        assert!(!file("amd64", "").is_for("linux/arm64"));
        assert!(!file("amd64", "").is_for("windows/amd64"));
        assert!(file("arm64", "v8").is_for("linux/arm64"));
        assert!(file("arm64", "").is_for("linux/arm64/v8"));
        assert!(!file("arm", "v7").is_for("linux/arm/v6"));
        assert_eq!(file("arm", "v7").platform(), "linux/arm/v7");
    }
}
