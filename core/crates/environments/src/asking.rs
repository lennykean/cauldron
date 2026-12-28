//! Brings along what a project needs from people. In the meantime, everything goes on that can do
//! without it.

use crate::needs::{App, asks_for};
use crate::work::Work;
use futures::future::{Either, select};
use std::cell::RefCell;
use std::pin::pin;
use std::time::Duration;
use wci_api::environments::{Need, NeedKind, NeedState};
use wci_compose::docker::Result;
use wci_compose::load::cauldron;

/// How often to look whether somebody has written a value into a file of the project, or has allowed
/// something in the list of logins.
const PAUSE: Duration = Duration::from_secs(1);

/// How many of these pauses somebody has to open a page that can ask.
const PATIENCE: usize = 10;

pub struct Asking<'a> {
    pub work: &'a Work,
    /// Of the project, in its volume. Nothing if it has no files.
    place: Option<(String, String)>,
    /// Nobody could be asked, or they have said no. This says so.
    refused: RefCell<Option<String>>,
}

impl<'a> Asking<'a> {
    pub fn new(work: &'a Work, volume: Option<&str>, folder: &str) -> Asking<'a> {
        let place = volume.map(|volume| (volume.into(), folder.into()));
        Asking { work, place, refused: RefCell::default() }
    }

    /// Whether somebody can be asked. A page that has just been opened needs a moment.
    pub async fn is_somebody_there(&self) -> bool {
        for _ in 0..PATIENCE {
            if self.work.owners.can_ask() {
                return true;
            }
            self.work.context.docker.sleep(PAUSE).await;
        }
        self.work.owners.can_ask()
    }

    pub fn needs(&self) -> Vec<Need> {
        self.work.known.records.get(&self.work.name).needs
    }

    /// The names of what is missing, and what nothing works without.
    pub fn lacking(&self) -> Vec<String> {
        let needs = self.needs().into_iter().filter(Need::is_lacking);
        needs.map(|need| need.name).collect()
    }

    /// Files that the project may not have, or that are not there. Its containers start without them.
    pub fn without(&self) -> Vec<String> {
        let is_out = |need: &Need| need.kind == NeedKind::File && need.state != NeedState::Allowed;
        self.needs().into_iter().filter(is_out).map(|need| need.name).collect()
    }

    pub fn refused(&self) -> Option<String> {
        self.refused.borrow().clone()
    }

    /// Returns when nothing is missing any more, or when nobody brings it.
    pub async fn run(&self) -> Result<()> {
        if self.lacking().is_empty() {
            return Ok(());
        }
        if self.work.is_patient {
            // The hard part is done. Whatever ends the engine before somebody answers has another reason.
            self.work.trial.take();
        }
        // A changed question needs a fresh ID for the answer, but belongs to the same open form.
        let form = self.work.context.docker.random_id(16);
        while !self.lacking().is_empty() && self.refused().is_none() {
            let needs = self.needs();
            let owners = &self.work.owners;
            if !owners.can_ask() {
                // They have closed the page, and can come back.
                self.work.context.docker.sleep(PAUSE).await;
                self.look(false).await?;
                continue;
            }
            let asked = owners.ask_for(&self.work.name, &needs, Some(&form));
            let answered = match select(asked, pin!(self.changed(&needs))).await {
                Either::Left((answer, _)) => Some(answer),
                Either::Right((changed, _)) => {
                    changed?;
                    None
                }
            };
            match answered {
                Some(Err(_)) if !owners.can_ask() => {}
                Some(Err(error)) => *self.refused.borrow_mut() = Some(error.message),
                Some(Ok(())) => self.look(true).await?,
                None => {}
            }
        }
        Ok(())
    }

    /// Returns when something else is missing than before. If the person has a file now that they did
    /// not have, the question stays: they may be about to answer it with just that.
    async fn changed(&self, before: &[Need]) -> Result<()> {
        loop {
            self.work.context.docker.sleep(PAUSE).await;
            self.look(false).await?;
            let names = |needs: &[Need]| -> Vec<String> {
                let lacking = needs.iter().filter(|need| need.is_lacking());
                lacking.map(|need| need.name.clone()).collect()
            };
            if names(&self.needs()) != names(before) {
                return Ok(());
            }
        }
    }

    /// Finds out what is there now. After somebody has `answered`, the project has to do without the
    /// rest.
    async fn look(&self, answered: bool) -> Result<()> {
        let mut needs = self.needs();
        if let Some((volume, folder)) = &self.place {
            let place = self.work.files(volume).await?;
            // Somebody may be in the middle of changing it.
            if let Ok(app) = App::read(&*place, folder).await {
                let runs_only = self.work.known.records.get(&self.work.name).runs_only;
                // Those of other files stay as they are.
                needs.retain(|need| need.from != cauldron::NAME);
                needs.extend(asks_for(&app, runs_only));
            }
        }
        self.work.look_for(&mut needs).await;
        self.work.known.records.change(&self.work.name, |record| {
            if answered {
                for need in needs.iter_mut().filter(|need| need.is_lacking()) {
                    need.state = NeedState::Skipped;
                    record.skipped.push(need.name.clone());
                }
            }
            self.work.owners.keep_needs(&self.work.name, &needs);
            if record.needs != needs {
                record.needs = needs;
                self.work.known.operations.note_change();
            }
        });
        self.work.known.records.write(&*self.work.keep).await;
        Ok(())
    }

    /// Waits until everything is there. Returns whether it is.
    pub async fn complete(&self) -> bool {
        while !self.lacking().is_empty() {
            if self.refused().is_some() {
                return false;
            }
            self.work.context.docker.sleep(PAUSE).await;
        }
        true
    }
}
