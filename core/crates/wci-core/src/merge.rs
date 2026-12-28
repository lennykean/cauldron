//! Brings two folders together, without losing anything that is in one of them.

use crate::api::{ApiError, Result};
use crate::files::{failed, kind_of};
use crate::host::{FileInfo, Place, Runtime};
use crate::tar::Reader;
use crate::{Engine, Host};
use sha2::{Digest, Sha256};
use wci_api::files::{FileType, Merged};

/// A folder, or something in it.
pub(crate) struct Spot {
    pub place: Place,
    pub path: String,
}

impl Spot {
    fn below(&self, name: &str) -> Spot {
        let path = format!("{}/{name}", self.path.trim_end_matches('/'));
        Spot { place: self.place.clone(), path }
    }
}

impl<H: Host> Engine<H> {
    /// Copies everything from `from` that is not in `to` yet. Something else with the same name stays,
    /// and the copy next to it gets `suffix`. It does nothing the second time.
    pub(crate) async fn merge(&self, from: Spot, to: Spot, suffix: &str) -> Result<Merged> {
        // Two at the same time would both make the same copy.
        let _lock = self.merges.lock().await;
        let mut merged = Merged::default();
        let mut folders = vec![(from, to)];
        while let Some((from, to)) = folders.pop() {
            for name in self.file_names(&from.place, &from.path).await? {
                let source = from.below(&name);
                let Some(info) = self.info_of(&source).await? else { continue };
                let mut target = to.below(&name);
                let mut number = 1;
                while let Some(there) = self.info_of(&target).await? {
                    if info.is_folder() && there.is_folder() {
                        break;
                    }
                    if self.are_same((&source, &info), (&target, &there)).await? {
                        break;
                    }
                    let count = if number > 1 { format!("-{number}") } else { String::new() };
                    target = to.below(&format!("{name}.{suffix}{count}"));
                    number += 1;
                }
                match self.info_of(&target).await? {
                    Some(_) if info.is_folder() => folders.push((source, target)),
                    Some(_) => {}
                    None => {
                        let (place, path) = (&source.place, &source.path);
                        self.copy_file(place, path, &target.place, &target.path).await?;
                        merged.copied += 1;
                        if number > 1 {
                            merged.beside.push(target.path);
                        }
                    }
                }
            }
        }
        Ok(merged)
    }

    /// What is there itself, and not where it leads.
    async fn info_of(&self, spot: &Spot) -> Result<Option<FileInfo>> {
        self.host.runtime().stat(&spot.place, &spot.path).await.map_err(failed)
    }

    async fn are_same(
        &self,
        (one, info): (&Spot, &FileInfo),
        (other, there): (&Spot, &FileInfo),
    ) -> Result<bool> {
        if kind_of(info.mode) != kind_of(there.mode) || info.target != there.target {
            return Ok(false);
        }
        if kind_of(info.mode) != FileType::File {
            return Ok(true);
        }
        Ok(info.size == there.size && self.digest_of(one).await? == self.digest_of(other).await?)
    }

    async fn digest_of(&self, Spot { place, path }: &Spot) -> Result<Vec<u8>> {
        let archive = self.host.runtime().read_files(place, path, "file").await.map_err(failed)?;
        let mut reader = Reader::new(archive);
        let mut digest = Sha256::new();
        reader.next().await.map_err(ApiError::internal)?;
        while let Some(piece) = reader.data().await.map_err(ApiError::internal)? {
            digest.update(&piece);
        }
        Ok(digest.finalize().to_vec())
    }
}
