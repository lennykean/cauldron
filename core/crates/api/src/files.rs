//! Files in containers and volumes: `/cauldron/v1/files`. Docker has nothing like it, so the names
//! are in camel case.

use serde::{Deserialize, Serialize};

/// Something in a folder.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: FileType,
    /// In bytes.
    pub size: u64,
    /// The permissions, for example `0o644`.
    pub mode: u32,
    pub user: u32,
    pub group: u32,
    /// Milliseconds since 1970.
    pub modified: i64,
    /// Inode number, when known. Changes when a file is replaced by a new one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ino: Option<u64>,
    /// Only for a symlink: where it leads, and what is there. That is null if there is nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_type: Option<Option<FileType>>,
}

/// `GET files/stat`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDetails {
    #[serde(flatten)]
    pub entry: FileEntry,
    /// Only with `follow`: where the file really is, without any links.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileType {
    File,
    Directory,
    Symlink,
    Device,
    Pipe,
    Socket,
}

/// `POST files/merge`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Merged {
    /// How many files, or folders with everything in them, were missing.
    pub copied: u32,
    /// Those that have a new name, because there was something else with theirs.
    pub beside: Vec<String>,
}
