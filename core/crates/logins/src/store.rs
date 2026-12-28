//! What a person has, and which project may use it.

use crate::credential;
use crate::place::{self, covers};
use crate::words;
use serde::{Deserialize, Serialize};
use std::fmt;
use wci_api::logins::{Add, Asker, HOME, Kind, Login, Permission, Project, PublicKey, Use, Want};

/// Everything, with the secrets.
#[derive(Default, Serialize, Deserialize)]
pub struct Store {
    entries: Vec<Entry>,
    /// The key of the person's files, in base64, if they are encrypted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    files: Option<Secret>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    login: Login,
    /// A password, a token, a private key or the value of a variable. Files have none: the file
    /// itself is where it belongs.
    secret: Secret,
    /// The server does not accept it any more. It stays in the list, so that people see why they are
    /// asked again.
    #[serde(default)]
    is_refused: bool,
}

/// Does not get into a log because somebody prints it.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Secret(pub String);

impl fmt::Debug for Secret {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        to.write_str("Secret")
    }
}

/// Something new.
#[derive(Clone, Debug, Default)]
pub struct New {
    pub kind: Kind,
    pub site: Option<String>,
    pub repository: Option<String>,
    pub name: String,
    pub secret: Secret,
    pub key: Option<PublicKey>,
    pub is_public: bool,
    pub created_by: Option<Asker>,
}

/// What there is for something that a project wants.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Found {
    /// The ID of the one that it may use.
    Allowed(String),
    /// Somebody has to say so. The best one is the first.
    Fitting { ids: Vec<String>, is_refused: bool },
}

/// More would only be a mistake, or somebody who wants to fill the disk.
const MOST: usize = 2000;
const LONGEST: usize = 64 << 10;

/// Where a project may use something. See [`Permission::at`].
pub fn at(want: &Want) -> Option<String> {
    match want {
        Want::Git { site, repository, .. } | Want::Registry { site, repository, .. } => {
            Some(place::place(site, repository))
        }
        Want::Ssh { is_signature: true, .. } => Some("sign:git".into()),
        Want::Ssh { site, server_key, .. } => site.clone().or_else(|| server_key.clone()),
        Want::Variable { .. }
        | Want::File { .. }
        | Want::Needs { .. }
        | Want::Act { .. }
        | Want::Project { .. }
        | Want::Access { .. }
        | Want::Unlock { .. }
        | Want::Text { .. } => None,
    }
}

pub fn writes(want: &Want) -> bool {
    match want {
        Want::Git { write, .. } | Want::Registry { write, .. } | Want::File { write, .. } => *write,
        // Nobody can see what a program does after it has signed in.
        Want::Ssh { .. } | Want::Act { .. } | Want::Access { .. } | Want::Project { .. } => true,
        Want::Variable { .. } | Want::Needs { .. } => false,
        Want::Text { .. } | Want::Unlock { .. } => false,
    }
}

/// Whether the project gets the secret itself, and can keep it.
pub fn gives(want: &Want) -> bool {
    match want {
        Want::Git { gives, .. } => *gives,
        Want::Registry { .. } | Want::Ssh { .. } | Want::Act { .. } => false,
        Want::Access { .. } | Want::Project { .. } | Want::Unlock { .. } => false,
        Want::Variable { .. } | Want::File { .. } | Want::Needs { .. } | Want::Text { .. } => true,
    }
}

impl Store {
    pub fn read(text: &str) -> Result<Store, String> {
        serde_json::from_str(text).map_err(|error| error.to_string())
    }

    pub fn write(&self) -> String {
        serde_json::to_string(self).expect("everything in here has names")
    }

    pub fn files_key(&self) -> Option<&Secret> {
        self.files.as_ref()
    }

    pub fn set_files_key(&mut self, key: Option<Secret>) {
        self.files = key;
    }

    /// Without the secrets.
    pub fn list(&self) -> Vec<Login> {
        self.entries.iter().map(|entry| entry.login.clone()).collect()
    }

    pub fn get(&self, id: &str) -> Option<&Login> {
        self.entry(id).map(|entry| &entry.login)
    }

    pub fn secret(&self, id: &str) -> Option<&Secret> {
        self.entry(id).map(|entry| &entry.secret)
    }

    /// Whether it is there, and the server has not refused it.
    pub fn is_usable(&self, id: &str) -> bool {
        self.entry(id).is_some_and(|entry| !entry.is_refused)
    }

    /// The one with this secret. Only the engine asks for this: a program must not find out whether
    /// its guess was right.
    pub fn with_secret(&self, kind: Kind, site: &str, account: &str, secret: &str) -> Option<&str> {
        let is_this = |entry: &&Entry| {
            entry.login.kind == kind
                && entry.login.site.as_deref() == Some(site)
                && is_account(Some(site), &entry.login.name, account)
                && entry.secret.0 == secret
        };
        self.entries.iter().find(is_this).map(|entry| entry.login.id.as_str())
    }

    fn entry(&self, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.login.id == id)
    }

    fn entry_mut(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.login.id == id)
    }

    /// Replaces the one with the same place and name, and its permissions stay. `new_id` is only for
    /// one that was not there. Returns the ID.
    pub fn add(&mut self, new: New, new_id: String, now: u64) -> Result<String, String> {
        let new = check(new)?;
        let known = self.same(&new).next().map(|entry| entry.login.id.clone());
        self.put(new, known, new_id, now)
    }

    /// The same for one project. If others use the one with this name, they keep theirs, and there
    /// are two.
    pub fn add_for(
        &mut self,
        new: New,
        project: &str,
        new_id: String,
        now: u64,
    ) -> Result<String, String> {
        let new = check(new)?;
        if let Some(entry) = self.same(&new).find(|entry| entry.secret.0 == new.secret.0) {
            return Ok(entry.login.id.clone());
        }
        let is_own = |entry: &&Entry| {
            let permissions = &entry.login.permissions;
            !permissions.is_empty() && permissions.iter().all(|it| it.project.id == project)
        };
        let known = self.same(&new).find(is_own).map(|entry| entry.login.id.clone());
        self.put(new, known, new_id, now)
    }

    fn same(&self, new: &New) -> impl Iterator<Item = &Entry> {
        self.entries.iter().filter(|entry| {
            let login = &entry.login;
            login.kind == new.kind
                && login.site == new.site
                && login.repository == new.repository
                && is_account(login.site.as_deref(), &login.name, &new.name)
        })
    }

    /// `known` is the one that this takes the place of.
    fn put(
        &mut self,
        new: New,
        known: Option<String>,
        new_id: String,
        now: u64,
    ) -> Result<String, String> {
        let is_secret = !new.is_public;
        let value = new.is_public.then(|| new.secret.0.clone());
        if let Some(entry) = known.and_then(|id| self.entry_mut(&id)) {
            let Login { id, permissions, used, .. } = std::mem::take(&mut entry.login);
            let New { kind, site, repository, name, key, created_by, .. } = new;
            entry.login = Login {
                id: id.clone(),
                kind,
                site,
                repository,
                name,
                key,
                is_secret,
                value,
                created: now,
                created_by,
                permissions,
                used,
            };
            entry.secret = new.secret;
            entry.is_refused = false;
            return Ok(id);
        }
        if self.entries.len() >= MOST {
            return Err(format!("There are {MOST} logins and secrets already"));
        }
        let New { kind, site, repository, name, key, created_by, .. } = new;
        self.entries.push(Entry {
            login: Login {
                id: new_id.clone(),
                kind,
                site,
                repository,
                name,
                key,
                is_secret,
                value,
                created: now,
                created_by,
                permissions: Vec::new(),
                used: None,
            },
            secret: new.secret,
            is_refused: false,
        });
        Ok(new_id)
    }

    /// Returns whether it was there.
    pub fn remove(&mut self, id: &str) -> bool {
        let before = self.entries.len();
        self.entries.retain(|entry| entry.login.id != id);
        self.entries.len() < before
    }

    /// Returns whether it is there.
    pub fn allow(&mut self, id: &str, permission: Permission) -> bool {
        let Some(entry) = self.entry_mut(id) else { return false };
        let is_same = |other: &&mut Permission| {
            other.project.id == permission.project.id && other.at == permission.at
        };
        match entry.login.permissions.iter_mut().find(is_same) {
            Some(known) => {
                known.project = permission.project;
                known.may_write |= permission.may_write;
                known.gives |= permission.gives;
            }
            None => entry.login.permissions.push(permission),
        }
        true
    }

    pub fn may_use(&self, id: &str, project: &str, want: &Want) -> bool {
        let permissions = self.get(id).map_or(&[][..], |login| &login.permissions);
        permissions.iter().any(|it| it.project.id == project && allows(it, want))
    }

    /// Without `at`, everywhere. Returns whether there is such a login.
    pub fn forbid(&mut self, id: &str, project: &str, at: Option<&str>) -> bool {
        let Some(entry) = self.entry_mut(id) else { return false };
        entry.login.permissions.retain(|permission| {
            permission.project.id != project
                || at.is_some_and(|at| permission.at.as_deref() != Some(at))
        });
        true
    }

    /// The project is gone. Another one with the same name has to ask again. Returns whether it had
    /// anything.
    pub fn forget_project(&mut self, project: &str) -> bool {
        let mut has_changed = false;
        for entry in &mut self.entries {
            let permissions = &mut entry.login.permissions;
            let before = permissions.len();
            permissions.retain(|permission| permission.project.id != project);
            has_changed |= permissions.len() < before;
        }
        has_changed
    }

    /// Finds what a project may use, or what would fit if somebody allows it.
    pub fn find(&self, project: &str, want: &Want) -> Found {
        let mut fitting: Vec<&Entry> = self.entries.iter().filter(|it| it.fits(want)).collect();
        // The best one: only for this repository, then what this project has used last, then what
        // anybody has used last.
        let place = at(want);
        let last = |used: &Option<Use>| used.as_ref().map_or(0, |used| used.time);
        fitting.sort_by_cached_key(|entry| {
            let login = &entry.login;
            let here = (login.permissions.iter())
                .filter(|permission| permission.project.id == project)
                .map(|permission| {
                    (permission.at == place, last(&permission.used).max(permission.since))
                })
                .max();
            std::cmp::Reverse((login.repository.is_some(), here, last(&login.used)))
        });
        let allowed = fitting.iter().find(|entry| {
            let is_setting = !entry.login.is_secret && !writes(want);
            let is_allowed = |permission: &Permission| {
                permission.project.id == project && allows(permission, want)
            };
            !entry.is_refused && (is_setting || entry.login.permissions.iter().any(is_allowed))
        });
        if let Some(entry) = allowed {
            return Found::Allowed(entry.login.id.clone());
        }
        let is_refused = fitting.first().is_some_and(|entry| entry.is_refused);
        Found::Fitting { ids: fitting.iter().map(|it| it.login.id.clone()).collect(), is_refused }
    }

    /// Remembers that somebody has used it, for people who look at the list.
    pub fn used(&mut self, id: &str, want: &Want, asker: &Asker, now: u64) {
        let Some(entry) = self.entry_mut(id) else { return };
        let used = Use { time: now, asker: asker.clone(), at: at(want) };
        let project = asker.project.as_ref().map(|project| project.id.as_str());
        let permission = (entry.login.permissions.iter_mut())
            .filter(|it| Some(it.project.id.as_str()) == project && allows(it, want))
            .max_by_key(|it| it.at.is_some());
        if let Some(permission) = permission {
            permission.used = Some(used.clone());
        }
        entry.login.used = Some(used);
    }

    /// The server has said that it does not accept this one.
    pub fn refused(&mut self, id: &str) {
        if let Some(entry) = self.entry_mut(id) {
            entry.is_refused = true;
        }
    }
}

impl Entry {
    fn fits(&self, want: &Want) -> bool {
        let Login { kind, site, repository, name, .. } = &self.login;
        let is_at = |wanted_site: &str, wanted: &str| {
            site.as_deref() == Some(wanted_site)
                && repository.as_ref().is_none_or(|mine| {
                    covers(&place::place(wanted_site, mine), &place::place(wanted_site, wanted))
                })
        };
        match want {
            Want::Git { site, repository, account, .. } => {
                *kind == Kind::Git
                    && is_at(site, repository)
                    && (account.as_ref())
                        .is_none_or(|account| is_account(Some(site), name, account))
            }
            Want::Registry { site, repository, .. } => {
                *kind == Kind::Registry && is_at(site, repository)
            }
            Want::Ssh { .. } => *kind == Kind::Ssh,
            Want::Variable { name: wanted } => *kind == Kind::Variable && name == wanted,
            Want::File { path, .. } => *kind == Kind::File && is_below(path, name),
            Want::Needs { .. } | Want::Act { .. } | Want::Access { .. } | Want::Project { .. } => {
                false
            }
            Want::Text { .. } | Want::Unlock { .. } => false,
        }
    }
}

/// Whether this permission is enough for what somebody wants.
fn allows(permission: &Permission, want: &Want) -> bool {
    let is_there = match (&permission.at, at(want)) {
        (None, _) => true,
        (Some(allowed), Some(wanted)) => match want {
            Want::Ssh { .. } => *allowed == wanted,
            _ => covers(allowed, &wanted),
        },
        (Some(_), None) => false,
    };
    is_there && (permission.may_write || !writes(want)) && (permission.gives || !gives(want))
}

pub fn is_below(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn is_account(site: Option<&str>, one: &str, other: &str) -> bool {
    match site.is_some_and(place::ignores_case) {
        true => one.eq_ignore_ascii_case(other),
        false => one == other,
    }
}

/// Everything in here is shown to people and given to programs, so it has to be what it looks like.
fn check(mut new: New) -> Result<New, String> {
    let kind = new.kind;
    if new.secret.0.len() > LONGEST {
        return Err("This secret is too long, 64 KB is the most".into());
    }
    if new.name.is_empty() || new.name != words::plain(&new.name, 300) {
        return Err(format!("\"{}\" is not a name", words::plain(&new.name, 60)));
    }
    match kind {
        Kind::Git | Kind::Registry => {
            let text = new.site.take().unwrap_or_default();
            let site = site(kind, &text);
            new.site = Some(site.ok_or_else(|| {
                format!("\"{}\" is not the address of a server", words::plain(&text, 60))
            })?);
            if let Some(text) = new.repository.take().filter(|text| !text.is_empty()) {
                let repository = place::repository(&text).filter(|it| !it.is_empty());
                new.repository = Some(repository.ok_or("This is not the name of a repository")?);
            }
            if !credential::is_possible(&new.name, &new.secret.0) {
                return Err("A login has a name and a password, both in one line".into());
            }
        }
        Kind::Ssh if new.key.is_none() => return Err("This key has no public half".into()),
        Kind::Ssh => {}
        Kind::Variable => {
            let is_letter = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
            if !new.name.bytes().all(is_letter)
                || new.name.starts_with(|c: char| c.is_ascii_digit())
            {
                return Err(format!("\"{}\" is not the name of a variable", new.name));
            }
            if new.secret.0.contains('\0') {
                return Err("A variable cannot have a zero byte".into());
            }
        }
        Kind::File => {
            new.name = path(&new.name).ok_or("This is not the path of a file")?;
            new.secret = Secret::default();
        }
    }
    if kind != Kind::Git && kind != Kind::Registry {
        (new.site, new.repository) = (None, None);
    }
    new.is_public &= kind == Kind::Variable || kind == Kind::File;
    Ok(new)
}

/// `~/.aws/` is `/root/.aws`: this is where the files of the host are.
pub fn path(text: &str) -> Option<String> {
    let path = match text.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{HOME}{rest}"),
        // `~ada` is the home folder of somebody else, and there is nobody else.
        Some(_) => return None,
        None => text.to_owned(),
    };
    let path = path.trim_end_matches('/');
    let is_part = |part: &str| !matches!(part, "" | "." | "..");
    path.strip_prefix('/')?.split('/').all(is_part).then(|| path.to_owned())
}

/// People paste the address of a page, or only write `github.com`.
fn site(kind: Kind, text: &str) -> Option<String> {
    let text = text.trim();
    if kind == Kind::Registry {
        return registry(text);
    }
    match text.contains("://") {
        true => place::Address::parse(text).map(|address| address.site),
        false => place::site(text, true),
    }
}

/// Registries have one name each, as in the names of images. Docker Hub has more, for historical
/// reasons: `https://index.docker.io/v1/`.
pub fn registry(address: &str) -> Option<String> {
    let host = address.split_once("://").map_or(address, |(_, rest)| rest);
    let host = host.split('/').next().unwrap_or_default().to_ascii_lowercase();
    match host.as_str() {
        ""
        | "docker.io"
        | "index.docker.io"
        | "registry-1.docker.io"
        | "hub.docker.com"
        | "www.docker.com" => Some("docker.io".into()),
        // Not all of them are encrypted, but that is for the engine to know, and the name is the same.
        host => place::site(host, true).filter(|site| !site.contains("://")),
    }
}

/// What the person has added by hand.
impl From<Add> for New {
    fn from(add: Add) -> New {
        let Add { kind, site, repository, name, secret, is_public, passphrase: _ } = add;
        let secret = Secret(secret.unwrap_or_default());
        New { kind, site, repository, name, secret, is_public, key: None, created_by: None }
    }
}

/// A permission for what somebody has just allowed.
pub fn permission(project: &Project, want: &Want, now: u64) -> Permission {
    Permission {
        project: project.clone(),
        at: at(want),
        may_write: writes(want),
        gives: gives(want),
        since: now,
        used: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(id: &str) -> Project {
        Project { id: id.into(), name: "shop".into() }
    }

    fn git(address: &str, write: bool) -> Want {
        let place::Address { site, repository, account, .. } =
            place::Address::parse(address).unwrap();
        let address = address.to_owned();
        Want::Git { site, repository, address, write, gives: false, account, realm: None }
    }

    fn login(name: &str, repository: Option<&str>) -> New {
        New {
            kind: Kind::Git,
            site: Some("github.com".into()),
            repository: repository.map(Into::into),
            name: name.into(),
            secret: Secret(format!("secret of {name}")),
            ..New::default()
        }
    }

    fn variable(name: &str) -> New {
        New {
            kind: Kind::Variable,
            name: name.into(),
            secret: Secret("x".into()),
            ..New::default()
        }
    }

    /// A store with these, whose IDs are their names.
    fn store(all: impl IntoIterator<Item = New>) -> Store {
        let mut store = Store::default();
        for new in all {
            let id = new.name.clone();
            store.add(new, id, 1).unwrap();
        }
        store
    }

    fn fitting(ids: &[&str]) -> Found {
        Found::Fitting { ids: ids.iter().map(|id| (*id).to_owned()).collect(), is_refused: false }
    }

    const SHOP: &str = "https://github.com/acme/shop.git";

    #[test]
    fn a_project_may_only_do_what_somebody_has_allowed() {
        let mut store = store([login("ada", None)]);
        assert_eq!(store.find("1", &git(SHOP, false)), fitting(&["ada"]));
        assert!(store.allow("ada", permission(&project("1"), &git(SHOP, false), 5)));

        let allowed = Found::Allowed("ada".into());
        assert_eq!(store.find("1", &git(SHOP, false)), allowed);
        assert_eq!(store.find("1", &git("https://github.com/Acme/Shop", false)), allowed);
        for (project, want, why) in [
            ("1", git(SHOP, true), "only to read"),
            ("2", git(SHOP, false), "another project, also with the same name"),
            ("1", git("https://github.com/acme/other", false), "another repository"),
            ("1", git("https://github.com/acme", false), "more than the repository"),
        ] {
            assert_eq!(store.find(project, &want), fitting(&["ada"]), "{why}");
        }
        let other = git("https://git.example.com/acme/shop", false);
        assert_eq!(store.find("1", &other), fitting(&[]), "another server");
        let other = git("http://github.com/acme/shop", false);
        assert_eq!(store.find("1", &other), fitting(&[]), "not encrypted");
    }

    #[test]
    fn to_use_a_login_is_not_to_have_it() {
        let mut store = store([login("ada", None)]);
        store.allow("ada", permission(&project("1"), &git(SHOP, true), 5));
        let mut itself = git(SHOP, true);
        if let Want::Git { gives, .. } = &mut itself {
            *gives = true;
        }
        assert_eq!(store.find("1", &itself), fitting(&["ada"]));
        store.allow("ada", permission(&project("1"), &itself, 6));
        assert_eq!(store.find("1", &itself), Found::Allowed("ada".into()));
        assert_eq!(store.list()[0].permissions.len(), 1, "one entry for each place");
    }

    #[test]
    fn permissions_end_with_the_project_or_when_somebody_takes_them_back() {
        let mut store = store([login("ada", None)]);
        let other = git("https://github.com/acme/other", false);
        for want in [&git(SHOP, false), &other] {
            store.allow("ada", permission(&project("1"), want, 5));
        }
        assert!(store.forbid("ada", "1", Some("github.com/acme/shop")));
        assert_eq!(store.find("1", &git(SHOP, false)), fitting(&["ada"]));
        assert_eq!(store.find("1", &other), Found::Allowed("ada".into()));
        assert!(store.forget_project("1"));
        assert_eq!(store.find("1", &other), fitting(&["ada"]));
        assert!(!store.forget_project("1"));
        assert!(!store.forbid("nobody", "1", None));
    }

    #[test]
    fn the_best_one_comes_first() {
        let mut store =
            store([login("ada", None), login("work", None), login("token", Some("acme/shop"))]);
        let Found::Fitting { ids, .. } = store.find("1", &git(SHOP, true)) else { panic!() };
        assert_eq!(ids[0], "token", "the one for this repository");
        let other = git("https://github.com/acme/other", true);
        let asker = Asker { project: Some(project("2")), ..Asker::default() };
        store.used("work", &other, &asker, 9);
        assert_eq!(store.find("1", &other), fitting(&["work", "ada"]), "what was used last");
        store.allow("ada", permission(&project("1"), &git(SHOP, true), 5));
        assert_eq!(store.find("1", &other), fitting(&["ada", "work"]), "what this project uses");
        let as_work = git("https://Work@github.com/acme/other", true);
        assert_eq!(store.find("1", &as_work), fitting(&["work"]), "the account in the address");
    }

    #[test]
    fn a_login_that_the_server_refuses_has_to_be_new() {
        let mut store = store([login("ada", None)]);
        store.allow("ada", permission(&project("1"), &git(SHOP, true), 5));
        store.refused("ada");
        let asked = Found::Fitting { ids: vec!["ada".into()], is_refused: true };
        assert_eq!(store.find("1", &git(SHOP, true)), asked);
        // Somebody has signed in again: nobody has to allow it a second time.
        let id = store.add(login("Ada", None), "new".into(), 7).unwrap();
        assert_eq!(id, "ada");
        assert_eq!(store.find("1", &git(SHOP, true)), Found::Allowed("ada".into()));
        assert_eq!(store.secret("ada"), Some(&Secret("secret of Ada".into())));
    }

    #[test]
    fn settings_need_no_question() {
        let setting = New { is_public: true, ..variable("EDITOR") };
        let mut store = store([setting, variable("STRIPE_KEY")]);
        let want = |name: &str| Want::Variable { name: name.into() };
        assert_eq!(store.find("1", &want("EDITOR")), Found::Allowed("EDITOR".into()));
        assert_eq!(store.find("1", &want("STRIPE_KEY")), fitting(&["STRIPE_KEY"]));
        assert_eq!(store.find("1", &want("OTHER")), fitting(&[]));
        let [editor, key] = &store.list()[..] else { panic!() };
        assert_eq!((editor.value.as_deref(), editor.is_secret), (Some("x"), false));
        assert_eq!((&key.value, key.is_secret), (&None, true));
        // Projects can read these files. If they could change them, they could run a program in all
        // others: `core.fsmonitor` in `.gitconfig`.
        let file = New {
            kind: Kind::File,
            name: "~/.gitconfig".into(),
            is_public: true,
            ..New::default()
        };
        store.add(file, "file".into(), 1).unwrap();
        let want = |write| Want::File { path: "/root/.gitconfig".into(), write, program: None };
        assert_eq!(store.find("1", &want(false)), Found::Allowed("file".into()));
        assert_eq!(store.find("1", &want(true)), fitting(&["file"]));
    }

    #[test]
    fn a_folder_has_what_is_in_it() {
        let mut store = store([]);
        let file = New { kind: Kind::File, name: "~/.aws/".into(), ..New::default() };
        store.add(file, "aws".into(), 1).unwrap();
        let want = |path: &str| Want::File { path: path.into(), write: false, program: None };
        assert_eq!(store.find("1", &want("/root/.aws")), fitting(&["aws"]));
        assert_eq!(store.find("1", &want("/root/.aws/credentials")), fitting(&["aws"]));
        assert_eq!(store.find("1", &want("/root/.aws2")), fitting(&[]));
        assert_eq!(store.find("1", &want("/root")), fitting(&[]));
    }

    #[test]
    fn a_key_for_ssh_is_for_one_server() {
        let key =
            Some(PublicKey { text: "ssh-ed25519 AAAA".into(), fingerprint: "SHA256:x".into() });
        let new = New { kind: Kind::Ssh, name: "id".into(), key, ..New::default() };
        let mut store = store([new]);
        let to = |site: Option<&str>, server_key: Option<&str>, is_signature| Want::Ssh {
            site: site.map(Into::into),
            server_key: server_key.map(Into::into),
            account: None,
            is_signature,
        };
        let github = to(Some("github.com"), Some("SHA256:a"), false);
        store.allow("id", permission(&project("1"), &github, 5));
        assert_eq!(store.find("1", &github), Found::Allowed("id".into()));
        for want in [
            to(Some("gitlab.com"), None, false),
            to(None, Some("SHA256:a"), false),
            to(None, None, false),
            to(None, None, true),
        ] {
            assert_eq!(store.find("1", &want), fitting(&["id"]), "{want:?}");
        }
    }

    #[test]
    fn whoever_has_signed_in_there_may_use_it_everywhere() {
        let mut store = store([login("ada", None)]);
        let everywhere =
            Permission { project: project("1"), may_write: true, ..Permission::default() };
        store.allow("ada", everywhere);
        assert_eq!(store.find("1", &git(SHOP, true)), Found::Allowed("ada".into()));
        assert_eq!(store.find("2", &git(SHOP, true)), fitting(&["ada"]));
    }

    #[test]
    fn only_real_names_get_in() {
        let mut store = Store::default();
        let mut add = |new: New| store.add(new, "id".into(), 1).is_ok();
        let at = |site: &str| New { site: Some(site.into()), ..login("ada", None) };
        assert!(add(at("GitHub.com")));
        assert!(add(at("https://git.example.com:3000/acme/shop.git")));
        assert!(add(New { kind: Kind::Registry, ..at("https://index.docker.io/v1/") }));
        for new in [
            at(""),
            at("ftp://x"),
            at("git hub.com"),
            login("", None),
            login("ada\u{202e}", None),
            login("ada:x", None),
            login("ada", Some("../x")),
            New { secret: Secret("a\nb".into()), ..login("ada", None) },
            New { secret: Secret::default(), ..login("ada", None) },
            New { secret: Secret("x".repeat(LONGEST + 1)), ..login("ada", None) },
            variable("1A"),
            variable("A-B"),
            variable("A=B"),
            New { secret: Secret("a\0b".into()), ..variable("A") },
            New { kind: Kind::Ssh, ..variable("key") },
            New { kind: Kind::File, name: "~/../etc".into(), ..New::default() },
            New { kind: Kind::File, name: "x".into(), ..New::default() },
            New { kind: Kind::File, name: "/".into(), ..New::default() },
            New { kind: Kind::File, name: "~x/y".into(), ..New::default() },
        ] {
            assert!(!add(new.clone()), "{new:?}");
        }
        let sites: Vec<_> = store.list().into_iter().filter_map(|login| login.site).collect();
        assert_eq!(sites, ["github.com", "git.example.com:3000", "docker.io"]);
    }

    #[test]
    fn stays_the_same_on_the_disk() {
        let mut store = store([login("ada", Some("acme/shop")), variable("KEY")]);
        store.allow("ada", permission(&project("1"), &git(SHOP, true), 5));
        store.refused("ada");
        let text = store.write();
        assert_eq!(Store::read(&text).unwrap().write(), text);
        assert!(Store::read("{").is_err());
        assert!(!format!("{:?}", store.secret("KEY")).contains('x'));
    }
}
