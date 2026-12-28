//! What a project says it needs, in its file `.cauldron`: who has it, and one question for all of it.

use super::given::path_of;
use crate::api::{ApiError, Result};
use crate::project::Project;
use crate::{Engine, Host};
use wci_api::environments::{Need, NeedKind, NeedState};
use wci_api::logins::{Allow, Give, Kind, Login, Needed, Question, Want};
use wci_logins::ask::{Granted, Reason};
use wci_logins::store::{Found, New, Secret};
use wci_logins::words::plain;

/// How many names say what is in a folder.
const NAMES: usize = 3;
/// A stranger has written these texts.
const LONGEST: usize = 200;

/// What a project would get.
fn want(need: &Need) -> Option<Want> {
    Some(match need.kind {
        NeedKind::Variable => Want::Variable { name: need.name.clone() },
        NeedKind::File => {
            Want::File { path: path_of(&need.name)?, write: need.write, program: None }
        }
    })
}

impl<H: Host> Engine<H> {
    /// Says of everything that is not in the files of a project whether the person has it, and
    /// whether this project may have it. `project` is an ID.
    ///
    /// If somebody does not want to unlock them, everything that is not in the files is missing.
    pub async fn look_for(&self, project: &str, needs: &mut [Need]) {
        // A project that waits looks again and again. Its person has heard the question once.
        if !needs.is_empty() && !self.logins.is_put_off.get() {
            let unlocked = self.unlocked(&self.who_asks().await, false).await;
            let is_no = unlocked.is_err_and(|refused| refused.reason == Reason::No);
            self.logins.is_put_off.set(is_no);
        }
        for need in needs.iter_mut() {
            // Whatever is in the project's own files counts more.
            if matches!(need.state, NeedState::Given | NeedState::Default) {
                continue;
            }
            (need.state, need.contents) = match want(need) {
                _ if self.is_locked() => (NeedState::Missing, None),
                Some(want) => self.state_of(project, &want).await,
                None => (NeedState::Missing, None),
            };
        }
    }

    async fn state_of(&self, project: &str, want: &Want) -> (NeedState, Option<String>) {
        let (is_there, contents) = match want {
            Want::File { path, .. } => match self.look_into(path).await {
                Ok(contents) => (true, contents),
                Err(_) => (false, None),
            },
            want => (!self.offers(project, want).is_empty(), None),
        };
        let state = match is_there {
            true if self.allowed(project, want).is_some() => NeedState::Allowed,
            true => NeedState::Offered,
            false => NeedState::Missing,
        };
        (state, contents)
    }

    /// What is in a folder, because its name alone can look harmless. Nothing if it is a file.
    async fn look_into(&self, path: &str) -> Result<Option<String>> {
        let place = self.own_files().await?;
        let (path, info) = self.find_file(&place, path).await?;
        match info.is_folder() {
            true => Ok(Some(in_words(self.file_names(&place, &path).await?))),
            false => Ok(None),
        }
    }

    /// What the person has for this, the best one first.
    fn offers(&self, project: &str, want: &Want) -> Vec<Login> {
        let store = self.logins.store.borrow();
        let ids = match store.find(project, want) {
            Found::Allowed(id) => vec![id],
            Found::Fitting { ids, .. } => ids,
        };
        ids.iter().filter_map(|id| store.get(id).cloned()).collect()
    }

    /// Asks the person for everything that is missing, in one question. Returns when they have
    /// answered. What they have left out is still missing then, and they know it.
    pub async fn ask_for_needs(
        &self,
        project: &Project,
        needs: &[Need],
        form: Option<&str>,
    ) -> Result<()> {
        let mut who = self.who_asks().await;
        who.asker.project = Some(super::project(project));
        let is_open = |need: &&Need| matches!(need.state, NeedState::Missing | NeedState::Offered);
        let needs = needs.iter().filter(is_open).map(|need| Needed {
            offers: match want(need) {
                Some(want @ Want::Variable { .. }) => self.offers(&project.id, &want),
                _ => Vec::new(),
            },
            need: Need {
                name: plain(&need.name, LONGEST),
                why: plain(&need.why, LONGEST),
                ..need.clone()
            },
        });
        let want = Want::Needs { needs: needs.collect(), form: form.map(String::from) };
        self.ask_for(&who, &want, false).await?;
        Ok(())
    }

    /// Whether somebody sees a question right now.
    pub fn can_ask(&self) -> bool {
        self.logins.readers.get() > 0
    }

    /// Somebody has filled in what a project needs. Everything counts, or nothing does.
    pub(super) async fn answer_needs(
        &self,
        question: &Question,
        needs: &[Needed],
        answer: Vec<Give>,
    ) -> Result<()> {
        let project = question.asker.project.clone().expect("only projects have needs");
        let mut found = Vec::new();
        for give in answer {
            let is_this = |it: &&Needed| (it.need.kind, &it.need.name) == (give.kind, &give.name);
            let needed = needs.iter().find(is_this);
            let asked = needed.and_then(|needed| Some((needed, want(&needed.need)?)));
            let (needed, want) = asked.ok_or_else(|| {
                ApiError::invalid(format!("Nobody has asked for {}", plain(&give.name, 60)))
            })?;
            let is_chosen = |login: &Login| give.login.as_ref() == Some(&login.id);
            if let Want::File { path, .. } = &want {
                self.find_file(&self.own_files().await?, path).await?;
            } else if give.value.is_none() && !needed.offers.iter().any(is_chosen) {
                return Err(ApiError::invalid(format!("{} needs a value", give.name)));
            }
            found.push((give, want));
        }
        for (Give { name, value, login, .. }, want) in found {
            let id = match (&want, value) {
                (Want::File { path, .. }, _) => self.keep_file(path)?,
                (_, Some(value)) => {
                    let secret = Secret(value);
                    let new = New { kind: Kind::Variable, name, secret, ..New::default() };
                    self.keep_for(new, &project.id)?
                }
                (_, None) => login.unwrap_or_default(),
            };
            self.allow(&id, &project, &want);
        }
        self.settle_question(question, Allow::Project, Ok(Granted::Yes));
        self.keep_logins().await
    }

    /// The same name can mean something else in another project, so a new value is only for this one.
    fn keep_for(&self, new: New, project: &str) -> Result<String> {
        let id = self.new_id();
        let added = self.logins.store.borrow_mut().add_for(new, project, id, self.milliseconds());
        let id = added.map_err(ApiError::invalid)?;
        self.logins_changed();
        Ok(id)
    }
}

/// `config, credentials and 3 more`
fn in_words(mut names: Vec<String>) -> String {
    names.sort();
    let more = names.len().saturating_sub(NAMES);
    names.truncate(NAMES);
    let names: Vec<String> = names.iter().map(|name| plain(name, 40)).collect();
    match (&names[..], more) {
        ([], _) => "nothing yet".into(),
        (names, 0) => names.join(", "),
        (names, more) => format!("{} and {more} more", names.join(", ")),
    }
}
