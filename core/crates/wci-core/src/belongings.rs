//! What belongs to a project, and stays although no container needs it right now. Docker calls such
//! things unused, and removes them when somebody cleans up.
//!
//! The files of a project are never unused, whoever asks and with whatever flags: nobody else has what
//! somebody has written there. They only go with the project, through
//! [`Engine::remove_files_of_project`]. What
//! else belongs to a project that is still there stays when somebody cleans up from the outside, as in
//! the page Space. The project itself can clean up its own things as with Docker.
//!
//! All other files of Cauldron, such as the logins and the settings, are in volumes that Docker's
//! requests do not know at all, see `own.rs`.

use crate::api::{ApiError, Result};
use crate::container::Container;
use crate::files::{failed, kind_of};
use crate::host::{Place, Runtime, RuntimeError};
use crate::images::StoredImage;
use crate::networks::Network;
use crate::repairs::is_about;
use crate::tar::Reader;
use crate::volumes::{ANONYMOUS, RemovalClaim, Volume};
use crate::{Engine, Host};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use wci_api::environments::{LABEL as ENVIRONMENT, ProjectChanges};
use wci_api::files::FileType;
use wci_api::kept::{Returns, Spared, SparedKind};
use wci_api::{Labels, RESCUED};

/// Maximum entries returned by name for the confirmation dialog; sums cover all entries.
const MOST_SHOWN: usize = 200;
/// Budget for hashing file bytes to catch same-size, same-timestamp content edits.
const HASH_BUDGET: u64 = 64 << 20;
const MOST_WALK_FOLDERS: usize = 5000;
const MOST_WALK_ENTRIES: usize = 10_000;

/// Metadata for one entry that exists only in a project's volume.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VolumeEntryMeta {
    pub path: String,
    pub is_ignored_dir: bool,
    pub exists: bool,
    pub size: u64,
    pub modified: i64,
    pub mode: u32,
    pub hash: Option<String>,
}

/// Builds a canonical `ProjectChanges` with both `names_sum` and `all_sum` over all entries.
pub fn build_project_changes(
    entries: Vec<VolumeEntryMeta>,
    commits: Vec<String>,
    stashes: Vec<String>,
) -> ProjectChanges {
    let shown: Vec<String> = entries.iter().map(|entry| entry.path.clone()).collect();
    build_changes(entries, shown, commits, stashes, false)
}

fn build_folder_copy_changes(
    all_entries: Vec<VolumeEntryMeta>,
    newer_paths: Vec<String>,
    other_changed: bool,
) -> ProjectChanges {
    build_changes(all_entries, newer_paths, Vec::new(), Vec::new(), other_changed)
}

fn build_changes(
    mut entries: Vec<VolumeEntryMeta>,
    mut shown: Vec<String>,
    mut commits: Vec<String>,
    mut stashes: Vec<String>,
    other_changed: bool,
) -> ProjectChanges {
    entries.sort_by(|one, other| {
        one.path
            .encode_utf16()
            .cmp(other.path.encode_utf16())
            .then(one.is_ignored_dir.cmp(&other.is_ignored_dir))
    });
    entries.dedup_by(|later, kept| {
        later.path == kept.path && later.is_ignored_dir == kept.is_ignored_dir
    });
    shown.sort_by(|one, other| one.encode_utf16().cmp(other.encode_utf16()));
    shown.dedup();
    commits.sort();
    commits.dedup();
    stashes.sort();
    let has_more = shown.len() > MOST_SHOWN;
    let paths = shown.into_iter().take(MOST_SHOWN).collect();
    let names_payload: Vec<_> =
        entries.iter().map(|entry| (&entry.path, entry.is_ignored_dir)).collect();
    let all_payload: Vec<_> = entries
        .iter()
        .map(|entry| {
            (
                &entry.path,
                entry.is_ignored_dir,
                entry.exists,
                entry.size,
                entry.modified,
                entry.mode,
                &entry.hash,
            )
        })
        .collect();
    let names_json = serde_json::to_string(&("names", &names_payload, &commits, &stashes))
        .expect("names serialize");
    let all_json = serde_json::to_string(&("all", &all_payload, &commits, &stashes))
        .expect("entries serialize");
    ProjectChanges {
        paths,
        has_more,
        other_changed,
        commits: commits.len(),
        stashes: stashes.len(),
        names_sum: sha256_hex(names_json.as_bytes()),
        all_sum: sha256_hex(all_json.as_bytes()),
        unknown: None,
    }
}

fn sha256_hex(data: &[u8]) -> String {
    use std::fmt::Write;
    let digest = Sha256::digest(data);
    let mut text = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut text, "{byte:02x}");
    }
    text
}

/// Computes the same import mark as `desktop/src/model/folder/mark.ts` over `(path, bytes)` pairs.
pub fn folder_copy_mark(files: &[(&str, &[u8])]) -> String {
    let mut sums: Vec<(String, String)> =
        files.iter().map(|(path, data)| ((*path).to_owned(), sha256_hex(data))).collect();
    sums.sort_by(|one, other| one.0.encode_utf16().cmp(other.0.encode_utf16()));
    let encoded = serde_json::to_string(&sums).expect("strings serialize");
    sha256_hex(encoded.as_bytes())
}

/// By these, Compose finds its containers.
const COMPOSE_PROJECT: &str = "com.docker.compose.project";
const ONE_OFF: &str = "com.docker.compose.oneoff";

impl<H: Host> Engine<H> {
    /// The name of the project whose files are in a volume. Only Cauldron and people can write the
    /// label that says so.
    pub(crate) fn project_with_files(&self, volume: &Volume) -> Option<String> {
        let definition = &volume.definition;
        let name = definition.labels.get(ENVIRONMENT).filter(|name| !name.is_empty())?;
        // Older versions of Cauldron have left the label on the damaged one, too.
        let is_repaired = |labels: &Labels| {
            labels.get(ENVIRONMENT) == Some(name)
                && labels.get(RESCUED).is_some_and(|text| is_about(text, &volume.name))
        };
        if self.volumes.borrow().values().any(|other| is_repaired(&other.definition.labels)) {
            return None;
        }
        // It can have another name since then.
        let project = self.name_of_project(definition.project.as_deref());
        Some(project.unwrap_or_else(|| name.clone()))
    }

    /// The same for the name of a volume that may be gone.
    pub(crate) fn has_files_of_project(&self, volume: &str) -> bool {
        let volume = self.volumes.borrow().get(volume).cloned();
        volume.is_some_and(|volume| self.project_with_files(&volume).is_some())
    }

    /// Refuses to remove the files of a project.
    pub(crate) fn check_files(&self, volume: &Volume) -> Result<()> {
        let Some(project) = self.project_with_files(volume) else { return Ok(()) };
        let name = &volume.name;
        Err(ApiError::conflict(format!(
            "remove {name}: volume is in use - it has the files of the environment {project}. To remove the environment with all of its files and data: cauldron project-rm --volumes {project}"
        )))
    }

    /// Removes the files of a project, because the project goes, or was never finished. Whoever calls
    /// this has asked the person. It does not matter if they are gone already.
    pub async fn remove_files_of_project(&self, volume: &str) -> Result<()> {
        if !self.volumes.borrow().contains_key(volume) {
            return Ok(());
        }
        self.check_unused(volume)?;
        self.delete_volume(volume).await
    }

    /// Computes local changes for a non-Git folder copy project.
    ///
    /// Both sums cover every walked entry (path, size, mtime, mode, and within budget content
    /// hashes) so files arriving or replacing old ones with preserved timestamps (`cp -p`, `tar`,
    /// `mv`, `files/copy`) are always detected. `paths` lists only entries newer than `created`;
    /// when there are none, the import `mark` distinguishes an untouched copy from old-time edits
    /// (`other_changed: true`).
    pub async fn inspect_folder_copy(
        &self,
        volume: &str,
        volume_path: &str,
        created: u64,
        mark: Option<&str>,
    ) -> Result<ProjectChanges> {
        struct WalkedEntry {
            path: String,
            full: String,
            kind: FileType,
            size: u64,
            modified: i64,
            mode: u32,
            target: Option<String>,
            is_newer: bool,
        }

        let Some(found) = self.volumes.borrow().get(volume).cloned() else {
            return Ok(build_project_changes(Vec::new(), Vec::new(), Vec::new()));
        };
        if found.definition.labels.contains_key(RESCUED)
            || found.definition.created == wci_api::Time::NEVER
        {
            return Ok(ProjectChanges {
                unknown: Some("The volume was repaired or its age is unknown".into()),
                ..ProjectChanges::default()
            });
        }
        let place = Place::Volume(volume.to_owned());
        let base = if volume_path == "/" { "" } else { volume_path.trim_end_matches('/') };
        let mut folders = VecDeque::from([String::new()]);
        let mut folder_count = 0usize;
        let mut entry_count = 0usize;
        let mut older_regular_count = 0usize;
        let mut walked = Vec::new();
        let mut can_compare_mark = mark.is_some() && volume_path == "/";

        while let Some(folder) = folders.pop_front() {
            folder_count += 1;
            if folder_count > MOST_WALK_FOLDERS || entry_count > MOST_WALK_ENTRIES {
                return Ok(ProjectChanges {
                    unknown: Some("Too many files to check".into()),
                    ..ProjectChanges::default()
                });
            }
            let dir = format!("{base}{folder}");
            let dir = if dir.is_empty() { "/" } else { &dir };
            let entries = match self.host.runtime().list_files(&place, dir).await {
                Ok(entries) => entries,
                Err(RuntimeError::NotFound(_)) => {
                    return Ok(ProjectChanges {
                        unknown: Some("The environment folder is missing".into()),
                        ..ProjectChanges::default()
                    });
                }
                Err(error) => return Err(failed(error)),
            };
            if entries.is_empty() {
                can_compare_mark = false;
            }
            for entry in entries {
                entry_count += 1;
                if entry_count > MOST_WALK_ENTRIES {
                    return Ok(ProjectChanges {
                        unknown: Some("Too many files to check".into()),
                        ..ProjectChanges::default()
                    });
                }
                let kind = kind_of(entry.info.mode);
                let perm = entry.info.mode & 0o7777;
                let rel = format!("{folder}/{}", entry.name);
                let display = rel[1..].to_owned();
                let full = format!("{base}{rel}");
                if kind == FileType::Directory {
                    if perm != 0o755 || entry.info.uid != 0 || entry.info.gid != 0 {
                        can_compare_mark = false;
                    }
                    walked.push(WalkedEntry {
                        path: display,
                        full,
                        kind,
                        size: entry.info.size,
                        modified: entry.info.modified,
                        mode: entry.info.mode,
                        target: None,
                        is_newer: false,
                    });
                    folders.push_back(rel);
                    continue;
                }
                let is_newer = entry.info.modified > created as i64;
                if is_newer {
                    can_compare_mark = false;
                } else {
                    if kind != FileType::File || entry.info.uid != 0 || entry.info.gid != 0 {
                        can_compare_mark = false;
                    }
                    if kind == FileType::File {
                        older_regular_count += 1;
                    }
                }
                walked.push(WalkedEntry {
                    path: display,
                    full,
                    kind,
                    size: entry.info.size,
                    modified: entry.info.modified,
                    mode: entry.info.mode,
                    target: entry.info.target,
                    is_newer,
                });
            }
        }
        if older_regular_count > MOST_SHOWN {
            can_compare_mark = false;
        }

        let mut hash_budget = HASH_BUDGET;
        let mut hashes: Vec<Option<String>> = vec![None; walked.len()];
        let newer_paths: Vec<String> =
            walked.iter().filter(|entry| entry.is_newer).map(|entry| entry.path.clone()).collect();
        let hash_newer = newer_paths.len() <= MOST_SHOWN;
        let hash_older = hash_newer && older_regular_count <= MOST_SHOWN;
        for (idx, entry) in walked.iter().enumerate() {
            if entry.is_newer {
                hashes[idx] = match entry.kind {
                    FileType::File if hash_newer && entry.size <= hash_budget => {
                        hash_budget -= entry.size;
                        self.read_file_hash(&place, &entry.full, entry.size).await?
                    }
                    FileType::Symlink => entry.target.as_deref().map(|t| sha256_hex(t.as_bytes())),
                    _ => None,
                };
            } else if entry.kind == FileType::Symlink {
                hashes[idx] = entry.target.as_deref().map(|t| sha256_hex(t.as_bytes()));
            }
        }

        let mut mark_sums: Vec<(String, String)> = Vec::new();
        let mut mark_bytes: u64 = 0;
        if hash_older {
            for (idx, entry) in walked.iter().enumerate() {
                if entry.is_newer || entry.kind != FileType::File {
                    continue;
                }
                mark_bytes = mark_bytes.saturating_add(entry.size);
                if mark_bytes > HASH_BUDGET {
                    can_compare_mark = false;
                }
                if entry.size > hash_budget {
                    can_compare_mark = false;
                    continue;
                }
                hash_budget -= entry.size;
                let Some(data) = self.read_file_exact(&place, &entry.full, entry.size).await?
                else {
                    can_compare_mark = false;
                    continue;
                };
                let digest = sha256_hex(&data);
                if can_compare_mark {
                    let perm = entry.mode & 0o7777;
                    let expected_mode = if data.starts_with(b"#!") { 0o755 } else { 0o644 };
                    if perm != expected_mode {
                        can_compare_mark = false;
                    } else {
                        mark_sums.push((entry.path.clone(), digest.clone()));
                    }
                }
                hashes[idx] = Some(digest);
            }
        }

        let all_entries: Vec<VolumeEntryMeta> = walked
            .into_iter()
            .zip(hashes)
            .map(|(entry, hash)| VolumeEntryMeta {
                path: entry.path,
                is_ignored_dir: entry.kind == FileType::Directory,
                exists: true,
                size: entry.size,
                modified: entry.modified,
                mode: entry.mode,
                hash,
            })
            .collect();

        if !newer_paths.is_empty() {
            return Ok(build_folder_copy_changes(all_entries, newer_paths, false));
        }
        if let Some(expected) = mark
            && can_compare_mark
            && !mark_sums.is_empty()
        {
            mark_sums.sort_by(|one, other| one.0.encode_utf16().cmp(other.0.encode_utf16()));
            let encoded = serde_json::to_string(&mark_sums).expect("strings serialize");
            let other_changed = sha256_hex(encoded.as_bytes()) != expected;
            return Ok(build_folder_copy_changes(all_entries, Vec::new(), other_changed));
        }
        Ok(ProjectChanges {
            unknown: Some("Could not verify that the folder copy is unchanged".into()),
            ..ProjectChanges::default()
        })
    }

    /// Returns `(started_writes, active_writers)` for a project's files volume so Git removal
    /// can detect a file write that started or finished while the look ran.
    pub fn files_write_state(&self, volume: &str) -> Option<(u64, usize)> {
        self.volumes.borrow().get(volume).map(|found| (found.writes.get(), found.writers.get()))
    }

    /// Claims a project's files volume so no new file writes or containers can touch it while
    /// removal inspects it and deletes its containers. Dropping the returned claim releases it.
    pub fn claim_files_of_project(&self, volume: &str) -> Result<Option<RemovalClaim>> {
        let Some(found) = self.volumes.borrow().get(volume).cloned() else {
            return Ok(None);
        };
        if found.is_being_removed.get() {
            return Err(ApiError::conflict(format!("The volume {volume} is being removed")));
        }
        if found.writers.get() > 0 {
            return Err(ApiError::conflict(format!("Files are being written to {volume}")));
        }
        found.is_being_removed.set(true);
        Ok(Some(RemovalClaim(found.is_being_removed.clone())))
    }

    /// Finishes deleting a project's files volume using a claim already held since inspection.
    pub async fn finish_remove_files_of_project(
        &self,
        volume: &str,
        claim: RemovalClaim,
    ) -> Result<()> {
        let Some(found) = self.volumes.borrow().get(volume).cloned() else {
            return Ok(());
        };
        self.check_unused(volume)?;
        self.finish_delete_volume(found, claim).await
    }

    async fn read_file_exact(
        &self,
        place: &Place,
        path: &str,
        expected_size: u64,
    ) -> Result<Option<Vec<u8>>> {
        let archive = match self.host.runtime().read_files(place, path, "file").await {
            Ok(archive) => archive,
            Err(RuntimeError::NotFound(_)) => return Ok(None),
            Err(error) => return Err(failed(error)),
        };
        let mut reader = Reader::new(archive);
        let Some(header) = reader.next().await.map_err(ApiError::internal)? else {
            return Ok(None);
        };
        if header.size != expected_size {
            return Ok(None);
        }
        let Ok(data) = reader.all(expected_size).await else {
            return Ok(None);
        };
        if data.len() as u64 != expected_size {
            return Ok(None);
        }
        Ok(Some(data))
    }

    async fn read_file_hash(
        &self,
        place: &Place,
        path: &str,
        expected_size: u64,
    ) -> Result<Option<String>> {
        Ok(self.read_file_exact(place, path, expected_size).await?.map(|data| sha256_hex(&data)))
    }

    /// The name of the project that something belongs to, if somebody else cleans up. One whose
    /// containers and files are all gone is no project any more, although the engine still knows it.
    fn project_of_others(&self, project: Option<&str>) -> Option<String> {
        let id = project.filter(|id| self.owner().as_deref() != Some(id))?;
        let has_files = |volume: &Volume| {
            volume.definition.project.as_deref() == Some(id)
                && self.project_with_files(volume).is_some()
        };
        let project = self.projects.borrow().get(id).cloned()?;
        let is_there = self.has_containers(&project)
            || self.volumes.borrow().values().any(|volume| has_files(volume));
        is_there.then(|| project.name())
    }

    /// Nobody has given a name to an anonymous volume, so nobody finds it again without its container.
    pub(crate) fn spare_volume(&self, volume: &Volume) -> Option<Spared> {
        let definition = &volume.definition;
        let spared = |kind, project| Spared { kind, name: volume.name.clone(), project };
        if let Some(project) = self.project_with_files(volume) {
            return Some(spared(SparedKind::Files, project));
        }
        if definition.labels.contains_key(ANONYMOUS) {
            return None;
        }
        self.project_of_others(definition.project.as_deref())
            .map(|project| spared(SparedKind::Data, project))
    }

    /// The container to work in, and those of the project's own Compose file. They wait until somebody
    /// opens the project again. What somebody has started in its terminal goes as with Docker.
    pub(crate) fn spare_container(&self, container: &Container<H>) -> Option<Spared> {
        let definition = container.definition();
        let labels = &definition.config.labels;
        let spared =
            |project| Spared { kind: SparedKind::Container, name: container.name(), project };
        if let Some(name) = labels.get(ENVIRONMENT) {
            let project = self.name_of_project(definition.project.as_deref());
            return Some(spared(project.unwrap_or_else(|| name.clone())));
        }
        let project = self.project_of_others(definition.project.as_deref())?;
        let is_service = labels.get(COMPOSE_PROJECT) == Some(&project)
            && labels.get(ONE_OFF).is_none_or(|it| it != "True");
        is_service.then(|| spared(project))
    }

    /// One that nothing brings back: no registry has it, and no build has made it here.
    pub(crate) fn spare_image(&self, image: &StoredImage) -> Option<Spared> {
        let names = self.names_of(image);
        if self.returns(image) != Returns::Never || names.is_empty() {
            return None;
        }
        let project = self.owner_of_image(image)?;
        let project = self.project_of_others(Some(&project))?;
        let name = wci_api::image_name::short(&names[0]);
        Some(Spared { kind: SparedKind::Image, name, project })
    }

    /// Containers that stay could not start any more without their network.
    pub(crate) fn needs_network(&self, network: &Network) -> bool {
        let all: Vec<_> = self.containers.borrow().values().cloned().collect();
        let uses = |container: &Container<H>| {
            container.definition().networks.iter().any(|used| used.id == network.id)
        };
        all.iter().any(|container| uses(container) && self.spare_container(container).is_some())
    }
}
