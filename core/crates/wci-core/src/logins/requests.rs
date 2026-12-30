//! The requests below `/cauldron/v1/logins`.

use super::{Reader, git};
use crate::api::{ApiError, Body, JSON, Response, Result, json_line};
use crate::host::{ImageStore, Tried, Vault};
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::json;
use wci_api::base64;
use wci_api::logins::{
    Add, AddVariables, Allow, Answer, Answered, Askpass, Change, Credential, Kind, Login, Logins,
    Permission, Problem, Protect, SignIn, StartProgram, Unlock, Want,
};
use wci_logins::ask::{Granted, Reason};
use wci_logins::credential::{self, Part};
use wci_logins::store::{New, Secret};
use wci_logins::{env, words};

/// The text of a question from a program is cut off after this many letters.
const LONGEST_TEXT: usize = 500;

impl<H: Host> Engine<H> {
    pub(crate) async fn logins_request(
        &self,
        method: &str,
        action: &[&str],
        is_stream: bool,
        body: &str,
    ) -> Result<Response> {
        // Programs in containers can ask. This is all that a project gets to see of the logins.
        match (method, action) {
            ("POST", ["git"]) => return self.git_credential(body).await,
            ("POST", ["askpass"]) => return self.askpass(body).await,
            ("POST", ["programs", id]) => {
                let container = read::<StartProgram>(body)?.container;
                return Ok(Response::json(200, &self.prepare_program(&container, id).await?));
            }
            ("POST", ["sign-in"]) => return self.sign_in_for_git(read(body)?).await,
            _ => {}
        }
        if self.who_asks().await.asker.project.is_some() {
            return Err(ApiError::forbidden("Only the person can see and change their logins"));
        }
        let is_change = method != "GET"
            && !matches!(action, ["questions" | "refusals" | "unlock" | "protection", ..]);
        if is_change {
            // Whoever replaces a login gets its permissions. To take something back is always fine.
            if !matches!(action, [_, "forbid"]) {
                self.check_can_answer()?;
            }
            self.unlocked(&self.who_asks().await, false).await?;
        }
        match (method, action) {
            ("POST", ["unlock"]) => {
                self.check_can_answer()?;
                self.unlock(&read::<Unlock>(body)?.key).await?;
                Ok(Response::empty(204))
            }
            ("PUT", ["protection"]) => {
                self.check_can_answer()?;
                self.protect(read::<Protect>(body)?).await?;
                Ok(Response::empty(204))
            }
            ("DELETE", ["protection"]) => {
                self.check_can_answer()?;
                self.start_again().await?;
                Ok(Response::empty(204))
            }
            ("GET", []) if is_stream => Ok(self.follow(None, Engine::all_logins)),
            ("GET", []) => Ok(Response::stream(200, JSON, once(self.all_logins()))),
            ("POST", []) => {
                let id = self.add_login(read::<Add>(body)?).await?;
                self.keep_logins().await?;
                let login = self.logins.store.borrow().get(&id).cloned();
                Ok(Response::json(201, &login))
            }
            ("POST", ["variables"]) => {
                let added = self.add_variables(&read::<AddVariables>(body)?.text)?;
                self.keep_logins().await?;
                Ok(Response::json(201, &added))
            }
            ("GET", ["questions"]) => {
                self.check_can_answer()?;
                match is_stream {
                    // Programs only wait while somebody can see their questions.
                    true => Ok(self.follow(Some(Reader::new(self)), Engine::open_questions)),
                    false => Ok(Response::stream(200, JSON, once(self.open_questions()))),
                }
            }
            ("POST", ["questions", id, "seen"]) => {
                self.check_can_answer()?;
                if self.logins.questions.borrow_mut().seen(id, self.milliseconds()) {
                    self.logins.changed.notify();
                }
                Ok(Response::empty(204))
            }
            ("POST", ["questions", id]) => {
                self.check_can_answer()?;
                let answered = self.answer_question(id, read::<Answer>(body)?).await?;
                Ok(Response::json(200, &answered))
            }
            ("DELETE", ["refusals", project]) => {
                self.check_can_answer()?;
                self.let_ask_again(project);
                Ok(Response::empty(204))
            }
            ("DELETE", [id]) => {
                if !self.logins.store.borrow_mut().remove(id) {
                    return Err(no_login(id));
                }
                self.logins.questions.borrow_mut().forget_login(id);
                self.logins_changed();
                self.give_files();
                self.keep_logins().await?;
                Ok(Response::empty(204))
            }
            ("POST", [id, action @ ("allow" | "forbid")]) => {
                self.change_permission(id, *action == "allow", read::<Change>(body)?)?;
                self.keep_logins().await?;
                Ok(Response::empty(204))
            }
            _ => Err(ApiError::not_found("page not found")),
        }
    }

    /// Without this, a program could allow itself what it wants: whatever a project brings along can
    /// also run in the editor, as an extension.
    fn check_can_answer(&self) -> Result<()> {
        match self.asker().can_answer {
            true => Ok(()),
            false => {
                Err(ApiError::forbidden("Only a person can answer this, in the window of Cauldron"))
            }
        }
    }

    // --- Lists

    fn all_logins(&self) -> Vec<u8> {
        let list = Logins {
            logins: self.logins.store.borrow().list(),
            lock: self.logins.lock.get(),
            protection: self.protection(),
            refusals: self.logins.questions.borrow().refusals(),
        };
        json_line(&list)
    }

    fn open_questions(&self) -> Vec<u8> {
        json_line(&self.logins.questions.borrow().open())
    }

    /// A line now, and another one whenever it would be different.
    fn follow(&self, reader: Option<Reader<H>>, look: fn(&Self) -> Vec<u8>) -> Response {
        let start = (self.clone(), reader, None);
        let lines = stream::unfold(start, move |(engine, reader, last)| async move {
            let line = engine
                .logins
                .changed
                .until(|| Some(look(&engine)).filter(|line| last.as_ref() != Some(line)))
                .await;
            Some((Ok(line.clone()), (engine, reader, Some(line))))
        });
        Response::stream(200, JSON, lines.boxed_local())
    }

    // --- What people change

    async fn add_login(&self, add: Add) -> Result<String> {
        if add.kind == Kind::Ssh {
            let new = self.new_ssh_key(add).await?;
            return self.keep(new);
        }
        self.keep(New::from(add))
    }

    pub(super) fn keep(&self, new: New) -> Result<String> {
        let id = self.new_id();
        let added = self.logins.store.borrow_mut().add(new, id, self.milliseconds());
        let id = added.map_err(ApiError::invalid)?;
        self.logins_changed();
        Ok(id)
    }

    fn add_variables(&self, text: &str) -> Result<Vec<Login>> {
        let (variables, wrong) = env::read(text);
        if let Some(line) = wrong.first() {
            return Err(ApiError::invalid(format!(
                "Line {line} is not a variable, such as NAME=value"
            )));
        }
        let mut added = Vec::new();
        for (name, value) in variables {
            let id = self.keep(New {
                kind: Kind::Variable,
                name,
                secret: Secret(value),
                ..New::default()
            })?;
            added.extend(self.logins.store.borrow().get(&id).cloned());
        }
        Ok(added)
    }

    fn change_permission(&self, id: &str, is_allowed: bool, change: Change) -> Result<()> {
        let Change { project, at, may_write, gives } = change;
        if !is_allowed {
            let mut store = self.logins.store.borrow_mut();
            if !store.forbid(id, &project, at.as_deref()) {
                return Err(no_login(id));
            }
            drop(store);
            self.logins.questions.borrow_mut().forbid(id, &project);
            self.logins_changed();
            self.give_files();
            return Ok(());
        }
        self.check_can_answer()?;
        let known = self.projects.borrow().get(&project).cloned();
        let known =
            known.ok_or_else(|| ApiError::not_found(format!("No such environment: {project}")))?;
        let permission = Permission {
            project: super::project(&known),
            at,
            may_write,
            gives,
            since: self.milliseconds(),
            used: None,
        };
        if !self.logins.store.borrow_mut().allow(id, permission) {
            return Err(no_login(id));
        }
        self.logins_changed();
        self.give_files();
        Ok(())
    }

    // --- Answers

    async fn answer_question(&self, id: &str, answer: Answer) -> Result<Answered> {
        let gone = || ApiError::not_found("No program waits for this answer any more");
        let question = self.logins.questions.borrow().get(id).ok_or_else(gone)?;
        let Answer { allow, login, sign_in, text, needs } = answer;
        if allow == Allow::No {
            self.settle_question(&question, allow, Err(Reason::No));
            return Ok(Answered::default());
        }
        if let Want::Text { .. } = question.wants {
            let text = text.ok_or_else(|| ApiError::invalid("The program waits for a text"))?;
            self.settle_question(&question, Allow::Once, Ok(Granted::Text(text)));
            return Ok(Answered::default());
        }
        if let Want::Needs { needs: asked, .. } = &question.wants {
            self.answer_needs(&question, asked, needs).await?;
            return Ok(Answered::default());
        }
        if let Want::Unlock { .. } = question.wants {
            return Err(ApiError::invalid("Only the key can open them"));
        }
        if let Want::Project { .. } = question.wants
            && allow != Allow::Project
        {
            return Err(ApiError::invalid("Only a whole environment can use another one"));
        }
        if let Want::Act { .. } | Want::Access { .. } | Want::Project { .. } = question.wants {
            self.settle_question(&question, allow, Ok(Granted::Yes));
            return Ok(Answered::default());
        }
        let login = match (sign_in, login) {
            (Some(sign_in), _) => {
                let new = match self.try_sign_in(&question.wants, sign_in).await? {
                    Ok(new) => new,
                    Err(problem) => return Ok(Answered { problem: Some(problem) }),
                };
                let who = question.asker.clone();
                self.keep(New { created_by: Some(who), ..new })?
            }
            // Somebody has just made it for this question.
            (None, Some(id)) if matches!(question.wants, Want::Ssh { .. }) => {
                let store = self.logins.store.borrow();
                let is_key = store.get(&id).is_some_and(|it| it.kind == Kind::Ssh);
                is_key.then_some(id.clone()).ok_or_else(|| no_login(&id))?
            }
            (None, chosen) => {
                let fits = |login: &&Login| chosen.as_ref().is_none_or(|id| login.id == *id);
                let login = question.logins.iter().find(fits);
                let id = login.map(|login| login.id.clone());
                id.filter(|id| self.logins.store.borrow().is_usable(id)).ok_or_else(|| {
                    ApiError::invalid(
                        "This needs a login that the server accepts, so somebody has to sign in",
                    )
                })?
            }
        };
        // The program can have ended while the server was asked. The login stays, and nobody has it.
        let question = self.logins.questions.borrow().get(id).ok_or_else(gone)?;
        self.settle_question(&question, allow, Ok(Granted::Login(login)));
        self.keep_logins().await?;
        Ok(Answered::default())
    }

    /// Asks the server whether it accepts a new login. Without a network, it counts: then the program
    /// cannot reach the server either, and says so.
    async fn try_sign_in(&self, want: &Want, sign_in: SignIn) -> Result<Result<New, Problem>> {
        let SignIn { account, secret, repository } = sign_in;
        let (account, secret) = (account.trim().to_owned(), secret.trim().to_owned());
        if !credential::is_possible(&account, &secret) {
            return Err(ApiError::invalid("A login has a name and a password, both in one line"));
        }
        let new = |kind, site: &str| New {
            kind,
            site: Some(site.to_owned()),
            repository: repository.clone(),
            name: account.clone(),
            secret: Secret(secret.clone()),
            ..New::default()
        };
        match want {
            Want::Git { site, address, write, .. } => {
                let tried = self.host.vault().try_git(address, *write, &account, &secret).await;
                Ok(match tried {
                    Tried::Works | Tried::Unknown => Ok(new(Kind::Git, site)),
                    Tried::Refused => Err(Problem::Refused),
                    Tried::Hidden => Err(Problem::Hidden),
                })
            }
            Want::Registry { site, .. } => {
                let login = json!({ "username": account, "password": secret }).to_string();
                let login = base64::encode(login.as_bytes());
                match self.host.images().check_login(site, &login).await {
                    Err(crate::host::ImageError::Denied(_)) => Ok(Err(Problem::Refused)),
                    _ => Ok(Ok(new(Kind::Registry, site))),
                }
            }
            _ => Err(ApiError::invalid("Nobody can sign in for this")),
        }
    }

    // --- From programs in containers

    /// What Git says to a credential helper. Then it wants the token itself, and the project can keep
    /// it. Where Cauldron can sign in on the way out, Git never comes here.
    async fn git_credential(&self, body: &str) -> Result<Response> {
        let Credential { action, text, is_silent } = read(body)?;
        let who = self.who_asks().await;
        let nothing = || Ok(plain(String::new()));
        let Some(asked) = credential::read(&text, &who.lines) else { return nothing() };
        let credential::Credential { address, secret, realm } = asked;
        match action.as_str() {
            "get" => {
                let want = git(&address, true, true, realm);
                let login = self.credentials_for(&who, &want, is_silent).await?;
                Ok(plain(credential::answer(&login.account, &login.secret.0)))
            }
            // The server has refused something. If it was one of these, people have to sign in again.
            // Any program can say this, so the server has to say it as well.
            "erase" => {
                let account = address.account.clone().unwrap_or_default();
                let secret = secret.unwrap_or_default();
                let known = {
                    let store = self.logins.store.borrow();
                    let known = store.with_secret(Kind::Git, &address.site, &account, &secret);
                    known.map(str::to_owned)
                };
                if let Some(id) = known {
                    let vault = self.host.vault();
                    if vault.try_git(&address.url(), false, &account, &secret).await
                        == Tried::Refused
                    {
                        self.login_refused(&id);
                    }
                }
                nothing()
            }
            // Git has a login that works. It has got it from here, or from somebody else, and then it
            // is none of our business.
            "store" => nothing(),
            _ => Err(ApiError::invalid(format!("Git does not call it with \"{action}\""))),
        }
    }

    pub(super) fn login_refused(&self, id: &str) {
        self.logins.store.borrow_mut().refused(id);
        self.logins_changed();
    }

    /// Older versions of Git and SSH start a program that asks a person, in their words.
    async fn askpass(&self, body: &str) -> Result<Response> {
        let Askpass { text, prompt, is_silent } = read(body)?;
        let who = self.who_asks().await;
        if let Some((part, address)) = credential::read_sentence(&text) {
            // The sentence only has the server, and Git's own command line the repository.
            let scheme = if address.site.starts_with("http://") { "http" } else { "https" };
            let host = address.site.trim_start_matches("http://");
            let lines = format!("protocol={scheme}\nhost={host}\n");
            let known = credential::read(&lines, &who.lines).map(|asked| asked.address);
            let mut whole = known.unwrap_or_else(|| address.clone());
            whole.account = address.account;
            let login =
                self.credentials_for(&who, &git(&whole, true, true, None), is_silent).await?;
            return Ok(plain(match part {
                Part::Account => login.account,
                Part::Secret => login.secret.0,
            }));
        }
        let want = Want::Text { text: words::plain(&text, LONGEST_TEXT), prompt };
        match self.ask_for(&who, &want, is_silent).await? {
            Granted::Text(text) => Ok(plain(text)),
            _ => Err(ApiError::internal("nobody has typed anything")),
        }
    }
}

fn no_login(id: &str) -> ApiError {
    ApiError::not_found(format!("No such login: {}", words::plain(id, 60)))
}

fn read<T: DeserializeOwned>(body: &str) -> Result<T> {
    serde_json::from_str(body)
        // The message could have a part of the body in it, and that is a secret.
        .map_err(|error| {
            ApiError::invalid(format!("The body is not valid: column {}", error.column()))
        })
}

fn once(line: Vec<u8>) -> Body {
    stream::iter([Ok(line)]).boxed_local()
}

fn plain(text: String) -> Response {
    Response::stream(200, "text/plain; charset=utf-8", once(text.into_bytes()))
}
