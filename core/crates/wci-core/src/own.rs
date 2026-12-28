//! wci's own files. With Docker, containers can use those of the PC, as in `-v ~/.aws:/root/.aws`.
//! Here, wci itself is this host.

use crate::api::Result;
use crate::host::{Place, Runtime};
use crate::tar::{self, Entry, Kind};
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use wci_api::logins::HOME;

/// The volume with the files. No client can choose this name, so it is in no list, either.
pub(crate) const FILES: &str = ".host";

/// What is there from the start, below `/`. Dev environments have the folder with the settings for
/// Git, so there are no logins in it.
const FIRST_FILES: [(&str, u32, &str); 4] = [
    ("root/", 0o700, ""),
    ("root/.config/", 0o700, ""),
    ("root/.config/git/", 0o700, ""),
    ("root/.config/git/config", 0o644, "[init]\n\tdefaultBranch = main\n"),
];

impl<H: Host> Engine<H> {
    /// Where the files are. The home folder is always there.
    pub(crate) async fn own_files(&self) -> Result<Place> {
        let place = Place::Volume(FILES.into());
        self.unlocked(&self.who_asks().await, false).await?;
        let mut has_home = self.has_home.lock().await;
        if !*has_home {
            self.open_files().await?;
            match self.find_file(&place, HOME).await {
                Err(error) if error.status == 404 => {
                    let archive = stream::iter([Ok(self.first_files())]).boxed_local();
                    self.host.runtime().write_files(&place, "/", archive, true, false).await?;
                }
                found => drop(found?),
            }
            *has_home = true;
        }
        Ok(place)
    }

    fn first_files(&self) -> Vec<u8> {
        let mut archive = Vec::new();
        for (path, mode, text) in FIRST_FILES {
            archive.extend(tar::header(&Entry {
                path: path.into(),
                kind: if path.ends_with('/') { Kind::Folder } else { Kind::File },
                mode,
                size: text.len() as u64,
                modified: self.now().0 as i64,
                ..Entry::default()
            }));
            archive.extend(text.as_bytes());
            archive.extend(tar::fill_up(text.len() as u64));
        }
        archive.extend(tar::END);
        archive
    }
}
