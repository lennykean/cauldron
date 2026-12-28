//! Git's requests to servers outside. In a container where people work, they leave without
//! encryption, and the machine sends them on over HTTPS (`machine/src/git-requests.ts`). If a server
//! wants a login, the machine asks here. So the container never sees it, and Git does not either.

use super::{Credentials, git, project};
use crate::api::{ApiError, Response, Result};
use crate::container::Container;
use crate::{Engine, Host};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::rc::Rc;
use wci_api::environments::{CLONES, SOURCE, Source};
use wci_api::logins::Kind;
use wci_logins::ask::{Granted, Reason};
use wci_logins::place::Address;

/// Those that most people use. The others are known from logins and from the project's own address.
const USUAL: [&str; 4] = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"];

/// What the machine says when a server wants a login.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Wanted {
    address: String,
    /// It is for a push.
    write: bool,
    /// What the server calls itself.
    realm: Option<String>,
    /// The ID of the login that the server has just refused.
    refused: Option<String>,
    is_silent: bool,
}

#[derive(Serialize)]
struct Given {
    id: String,
    account: String,
    secret: String,
}

impl<H: Host> Engine<H> {
    /// The servers where Cauldron signs in for the programs of a container. Only where people work:
    /// all others have what somebody gives them, as in Docker.
    pub(crate) fn git_hosts(&self, container: &Container<H>) -> Vec<String> {
        let definition = container.definition();
        let labels = &definition.config.labels;
        if !self.is_workplace(container) {
            return Vec::new();
        }
        let source = labels.get(SOURCE).and_then(|text| serde_json::from_str::<Source>(text).ok());
        let source = labels.get(CLONES).cloned().or(source.and_then(|source| source.git));
        let own = source.and_then(|address| Address::parse(&address)).map(|address| address.site);
        let store = self.logins.store.borrow();
        let known = store.list().into_iter().filter(|login| login.kind == Kind::Git);
        let all = known.filter_map(|login| login.site).chain(own);
        // Servers without encryption are on this PC or next to it. Their requests go the usual way.
        let all = all.filter(|site| !site.contains("://")).chain(USUAL.map(String::from));
        all.collect::<BTreeSet<_>>().into_iter().collect()
    }

    /// Only the machine itself can ask for this, because the answer has the token in it.
    pub(super) async fn sign_in_for_git(&self, wanted: Wanted) -> Result<Response> {
        if !self.asker().signs_in {
            return Err(ApiError::forbidden("No program gets a login this way"));
        }
        let Wanted { address, write, realm, refused, is_silent } = wanted;
        let address = Address::parse(&address)
            .ok_or_else(|| ApiError::invalid("This is not the address of a repository"))?;
        let mut who = self.who_asks().await;
        self.unlocked(&who, is_silent).await?;
        if let Some(id) = refused {
            self.login_refused(&id);
        }
        let want = git(&address, write, false, realm);
        let mut declined = None;
        if let (Some(owner), Some((container, chosen))) = (&self.asker().project, self.clones()) {
            // This container is only there for the clone, and nobody has typed its command.
            who.asker.container = owner.name();
            who.asker.started_by = None;
            let is_chosen = chosen.place() == address.place();
            who.asker.command = if is_chosen { "git clone" } else { "git submodule update" }.into();
            // Somebody has just asked for this repository, so the project may read it. The others that
            // it brings along are the choice of a stranger.
            if !write
                && is_chosen
                && let Some(id) = self.fitting(&want)
            {
                self.allow(&id, &project(owner), &want);
            }
            declined = Some((container, format!("{}/{}", address.site, address.repository)));
        }
        if let Some((container, place)) = &declined
            && container.declined.borrow().contains(place)
        {
            return Err(ApiError::forbidden("You have not allowed this"));
        }
        let granted = self.ask_for(&who, &want, is_silent).await;
        if let (Some((container, place)), Err(error)) = (declined, &granted)
            && error.reason == Reason::No
        {
            container.declined.borrow_mut().insert(place);
        }
        let granted = granted?;
        let gone = || ApiError::unavailable("This login has just been removed");
        let Granted::Login(id) = granted else { return Err(gone()) };
        let Credentials { account, secret } = self.take_login(&who, &want, &id).ok_or_else(gone)?;
        Ok(Response::json(200, &Given { id, account, secret: secret.0 }))
    }

    /// This container and the repository that it is there to get, if it only clones.
    fn clones(&self) -> Option<(Rc<Container<H>>, Address)> {
        let container = self.container(self.asker().container.as_ref()?).ok()?;
        let address = Address::parse(container.definition().config.labels.get(CLONES)?)?;
        Some((container, address))
    }
}
