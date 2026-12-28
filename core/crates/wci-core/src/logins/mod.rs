//! Logins and secrets of the person. `wci_logins` decides who may use what. This keeps them, and lets
//! programs wait until somebody has answered. `docs/logins.md` has the rules.

mod gateway;
mod given;
mod lock;
mod needs;
mod programs;
pub(crate) mod registry;
mod requests;
mod slots;
mod ssh;

use crate::api::{ApiError, Result};
use crate::container::Container;
use crate::host::{self, Clock, Runtime, Vault};
use crate::project::Project;
use crate::watch::Watch;
use crate::{Engine, Host};
use futures::future::{Either, FutureExt, pending, select};
use futures::lock::Mutex;
use slots::Slots;
use std::cell::{Cell, RefCell};
use std::pin::pin;
use std::time::Duration;
use wci_api::logins as wire;
use wci_api::logins::{Allow, Lock, Question, Want};
use wci_logins::ask::{Granted, Outcome, Questions, Reason, Sorry, Ticket};
use wci_logins::place::Address;
use wci_logins::store::{Found, Store, permission};
use wci_logins::{ask, asker};

pub use wci_logins::store::Secret;

/// How often to see whether the command in a question still runs.
const LOOK: Duration = Duration::from_secs(1);

/// How long the last window can be gone, for example while somebody loads the page again.
const ABSENCE: Duration = Duration::from_secs(5);

/// What makes a container Cauldron's own terminal. See `cli/terminal/README.md`.
const TERMINAL: &str = "cauldron.terminal";

pub(crate) struct Logins<S> {
    store: RefCell<Store>,
    questions: RefCell<Questions>,
    lock: Cell<Lock>,
    /// The list, as long as nobody has opened it.
    closed: RefCell<Option<lock::Closed>>,
    key: RefCell<Option<lock::Key>>,
    /// Somebody did not want to unlock them for a project that needs something.
    is_put_off: Cell<bool>,
    /// Nobody could read the list when the engine started.
    was_lost: bool,
    /// Only one change of the lock at a time.
    protecting: Mutex<()>,
    slots: Mutex<Saved<S>>,
    /// Goes up with every change of the store.
    version: Cell<u64>,
    changed: Watch,
    /// How many clients show questions to people right now.
    readers: Cell<usize>,
}

struct Saved<S> {
    slots: Slots<S>,
    version: u64,
}

/// Whoever asks, in the words of a question.
#[derive(Default)]
pub(crate) struct Who {
    /// Without a project, it is the person: everything is theirs already.
    pub asker: wire::Asker,
    /// The program that has sent the request, and those that have started it.
    pub programs: Vec<ask::Program>,
    /// The one that people have to decide about.
    pub command: Option<ask::Program>,
    /// The command lines of all of them.
    pub lines: Vec<Vec<String>>,
}

/// Why it gets nothing, in words for the one who sits in front of it.
#[derive(Debug)]
pub(crate) struct Refused {
    pub reason: Reason,
    pub message: String,
}

/// The name and the password for a server.
#[derive(Clone, Debug)]
pub struct Credentials {
    pub account: String,
    pub secret: Secret,
}

impl<S: host::Store> Logins<S> {
    pub async fn open<H: Host<Storage: host::Storage<Store = S>>>(
        host: &H,
    ) -> Result<Self, String> {
        let (slots, found) =
            Slots::open(host.storage()).await.map_err(|error| error.to_string())?;
        let is_new = found.is_empty();
        let mut newest = None;
        for sealed in found {
            let opened = host.vault().unseal(sealed).await;
            match opened.and_then(lock::read) {
                Ok(found) => {
                    newest = Some(found);
                    break;
                }
                Err(problem) => host.warn(&format!("The logins cannot be read: {problem}")),
            }
        }
        let (store, closed, lock) = match newest {
            Some(lock::Found::Open(store)) => (store, None, Lock::None),
            Some(lock::Found::Closed(closed)) => (Store::default(), Some(closed), Lock::Closed),
            None if is_new => (Store::default(), None, Lock::None),
            None => (Store::default(), None, Lock::Lost),
        };
        Ok(Logins {
            store: RefCell::new(store),
            questions: RefCell::default(),
            lock: Cell::new(lock),
            was_lost: lock == Lock::Lost,
            closed: RefCell::new(closed),
            key: RefCell::default(),
            is_put_off: Cell::default(),
            protecting: Mutex::default(),
            slots: Mutex::new(Saved { slots, version: 0 }),
            version: Cell::default(),
            changed: Watch::default(),
            readers: Cell::default(),
        })
    }
}

/// A program that waits. When it leaves, its question goes away, too.
struct Waiting<H: Host> {
    engine: Engine<H>,
    ticket: Ticket,
}

impl<H: Host> Drop for Waiting<H> {
    fn drop(&mut self) {
        self.engine.logins.questions.borrow_mut().leave(self.ticket);
        self.engine.logins.changed.notify();
    }
}

/// Somebody who shows questions to people.
struct Reader<H: Host>(Engine<H>);

impl<H: Host> Reader<H> {
    fn new(engine: &Engine<H>) -> Self {
        engine.logins.readers.update(|readers| readers + 1);
        engine.logins.changed.notify();
        Reader(engine.clone())
    }
}

impl<H: Host> Drop for Reader<H> {
    fn drop(&mut self) {
        self.0.logins.readers.update(|readers| readers - 1);
        self.0.logins.changed.notify();
    }
}

impl Refused {
    fn new(reason: Reason, want: &Want, who: &Who) -> Self {
        let message = Sorry { reason, want, project: who.asker.project.as_ref() }.to_string();
        Refused { reason, message }
    }
}

impl From<Refused> for ApiError {
    fn from(refused: Refused) -> Self {
        match refused.reason {
            Reason::No | Reason::Quiet => ApiError::forbidden(refused.message),
            Reason::Changed => ApiError::conflict(refused.message),
            _ => ApiError::unavailable(refused.message),
        }
    }
}

impl<H: Host> Engine<H> {
    // --- Keeping them

    /// Something is different. Tells everybody, and keeps it. Whoever has asked for the change waits
    /// for `keep_logins` in addition.
    fn logins_changed(&self) {
        self.logins.version.update(|version| version + 1);
        self.logins.changed.notify();
        let engine = self.clone();
        self.spawn(async move {
            if let Err(error) = engine.keep_logins().await {
                engine.host.warn(&error.message);
            }
        });
    }

    /// Returns when everything until now is safe.
    async fn keep_logins(&self) -> Result<()> {
        let (engine, wanted) = (self.clone(), self.logins.version.get());
        let keep = async move {
            let mut saved = engine.logins.slots.lock().await;
            // As long as nobody has opened them, there is nothing new to keep.
            if saved.version >= wanted || engine.is_locked() {
                return Ok(());
            }
            let version = engine.logins.version.get();
            let list = engine.locked_list().await?;
            let sealed = engine.host.vault().seal(list).await?;
            saved.slots.write(&sealed).map_err(|error| error.to_string())?;
            saved.version = version;
            if engine.logins.lock.get() == Lock::Lost {
                engine.logins.lock.set(Lock::None);
            }
            Ok(())
        };
        let kept: Result<(), String> = self.complete(keep).await;
        kept.map_err(|error| ApiError::internal(format!("The logins could not be kept: {error}")))
    }

    // --- Who asks

    pub(crate) async fn who_asks(&self) -> Who {
        let asker = self.asker();
        let mut who = Who::default();
        who.asker.project = asker.project.as_deref().map(project);
        let Some(id) = &asker.container else { return who };
        let container = self.container(id).ok();
        who.asker.container = container.as_ref().map(|it| it.name()).unwrap_or_default();
        let is_person = container.is_some_and(|container| self.is_own_terminal(&container));
        if who.asker.project.is_none() && !is_person {
            // It belongs to nothing, so what it may use is only for itself.
            let name = who.asker.container.clone();
            who.asker.project = Some(wire::Project { id: id.clone(), name });
        }
        let Some(program) = asker.program else { return who };
        let all = self.host.runtime().processes(id).await.unwrap_or_default();
        let all: Vec<_> = (all.into_iter())
            .map(|it| asker::Program {
                pid: it.pid,
                parent: it.parent,
                started: it.started,
                args: it.args,
            })
            .collect();
        let words = asker::describe(&all, program.pid);
        who.programs =
            asker::ancestors(&all, program.pid).into_iter().map(asker::Program::id).collect();
        who.lines = asker::lines(&all, program.pid);
        who.command = words.program;
        who.asker.command = words.command;
        who.asker.started_by = words.started_by;
        who.asker.agent = words.agent;
        who
    }

    /// The shell of the person themselves. Whoever can make a container without a project can do
    /// everything, so they can also give it this label. Images cannot: labels of Cauldron do not
    /// count there.
    pub(crate) fn is_own_terminal(&self, container: &Container<H>) -> bool {
        let definition = container.definition();
        definition.project.is_none() && definition.config.labels.contains_key(TERMINAL)
    }

    // --- Finding one, and asking

    /// Something that may be used already, without a question.
    fn known(&self, who: &Who, want: &Want) -> Option<Granted> {
        if let Want::Act { is_socket, .. } = want {
            return self.may_act(who, *is_socket).then_some(Granted::Yes);
        }
        if let Want::Access { .. } = want {
            return None;
        }
        if let Want::Project { project, .. } = want {
            let from = who.asker.project.as_ref()?;
            return self.may_use_project(&from.id, &project.id).then_some(Granted::Yes);
        }
        if let Want::Unlock { .. } = want {
            return (!self.is_locked()).then_some(Granted::Yes);
        }
        let store = self.logins.store.borrow();
        let project = who.asker.project.as_ref().map_or("", |project| &project.id);
        match store.find(project, want) {
            Found::Allowed(id) => return Some(Granted::Login(id)),
            // It is the person's own.
            Found::Fitting { ids, is_refused: false } if who.asker.project.is_none() => {
                return ids.first().cloned().map(Granted::Login);
            }
            Found::Fitting { .. } => {}
        }
        let mut questions = self.logins.questions.borrow_mut();
        let granted = questions.once(project, want, &who.programs, self.milliseconds())?;
        match granted {
            Granted::Login(id) if !store.is_usable(id) => None,
            _ => Some(granted.clone()),
        }
    }

    /// Finds something that whoever asks may use. If nobody has said so yet, the program waits until
    /// somebody has. With `is_silent`, it does not.
    pub(crate) async fn ask_for(
        &self,
        who: &Who,
        want: &Want,
        is_silent: bool,
    ) -> Result<Granted, Refused> {
        if !matches!(
            want,
            Want::Act { .. } | Want::Access { .. } | Want::Project { .. } | Want::Text { .. }
        ) {
            self.unlocked(who, is_silent).await?;
        }
        self.wait_for_answer(who, want, is_silent).await
    }

    async fn wait_for_answer(
        &self,
        who: &Who,
        want: &Want,
        is_silent: bool,
    ) -> Result<Granted, Refused> {
        let refuse = |reason| Refused::new(reason, want, who);
        let logins = &self.logins;
        if let Some(granted) = self.known(who, want) {
            return Ok(granted);
        }
        if is_silent {
            return Err(refuse(Reason::Silent));
        }
        if logins.readers.get() == 0 {
            return Err(refuse(Reason::Nobody));
        }
        let asked = logins.questions.borrow_mut().ask(self.question(who, want), who.command);
        let waiting = Waiting { engine: self.clone(), ticket: asked.map_err(refuse)? };
        logins.changed.notify();
        let answered = logins.changed.until(|| {
            let outcome = logins.questions.borrow().outcome(waiting.ticket);
            // The answer to another question can be enough for this one as well.
            outcome.or_else(|| self.known(who, want).map(Ok))
        });
        let (nobody, ends) = (pin!(self.nobody_answers()), pin!(self.command_ends(who)));
        let unanswered = select(nobody, ends).map(|first| first.factor_first().0);
        let outcome = match select(pin!(answered), unanswered).await {
            Either::Left((outcome, _)) => outcome,
            Either::Right((reason, _)) => Err(reason),
        };
        outcome.map_err(refuse)
    }

    /// Returns when no window is open any more. How long somebody looks at a question is in
    /// [`Questions::seen`].
    async fn nobody_answers(&self) -> Reason {
        let readers = &self.logins.readers;
        loop {
            self.logins.changed.until(|| (readers.get() == 0).then_some(())).await;
            let back = self.logins.changed.until(|| (readers.get() > 0).then_some(()));
            if self.within(ABSENCE, back).await.is_none() {
                return Reason::Nobody;
            }
        }
    }

    /// Returns when the command that the question names is not there any more. Somebody can kill `git`,
    /// and `git remote-http` goes on: it waits for an answer, and does not notice.
    async fn command_ends(&self, who: &Who) -> Reason {
        let (Some(command), Some(container)) = (who.command, &self.asker().container) else {
            return pending().await;
        };
        loop {
            self.host.clock().sleep(LOOK).await;
            let Ok(all) = self.host.runtime().processes(container).await else { continue };
            if !all.iter().any(|it| (it.pid, it.started.to_bits()) == command) {
                return Reason::Ended;
            }
        }
    }

    fn question(&self, who: &Who, want: &Want) -> Question {
        let store = self.logins.store.borrow();
        let project = who.asker.project.as_ref().map_or("", |project| &project.id);
        let (ids, is_refused) = match store.find(project, want) {
            Found::Allowed(id) => (vec![id], false),
            Found::Fitting { ids, is_refused } => (ids, is_refused),
        };
        Question {
            id: self.new_id(),
            since: self.milliseconds(),
            asker: who.asker.clone(),
            wants: want.clone(),
            logins: ids.iter().filter_map(|id| store.get(id).cloned()).collect(),
            is_refused,
            behind: 0,
        }
    }

    fn milliseconds(&self) -> u64 {
        self.now().0 / 1_000_000
    }

    /// Gets a login out, and remembers who has used it.
    fn take_login(&self, who: &Who, want: &Want, id: &str) -> Option<Credentials> {
        let mut store = self.logins.store.borrow_mut();
        let account = store.get(id)?.name.clone();
        let secret = store.secret(id)?.clone();
        store.used(id, want, &who.asker, self.milliseconds());
        drop(store);
        self.logins_changed();
        Some(Credentials { account, secret })
    }

    // --- For other parts of wci

    /// The login for a repository that somebody wants to have in a project, for `git clone`. People
    /// have chosen the address themselves, so nobody asks them whether the project may read it. If
    /// there is no login for it, they have to sign in, and this waits.
    pub async fn sign_in(
        &self,
        for_project: &Project,
        address: &str,
        write: bool,
    ) -> Result<Credentials> {
        let address = Address::parse(address)
            .ok_or_else(|| ApiError::invalid("This is not the address of a repository"))?;
        let want = git(&address, write, false, None);
        let mut who = self.who_asks().await;
        self.unlocked(&who, false).await?;
        who.asker.project = Some(project(for_project));
        let is_person = self.asker().container.is_none();
        if is_person
            && !write
            && let Some(id) = self.fitting(&want)
        {
            self.allow(&id, &project(for_project), &want);
        }
        self.credentials_for(&who, &want, false).await
    }

    /// A name and a password that whoever asks may use.
    async fn credentials_for(
        &self,
        who: &Who,
        want: &Want,
        is_silent: bool,
    ) -> Result<Credentials> {
        let gone = || ApiError::not_found("This login has just been removed");
        match self.ask_for(who, want, is_silent).await? {
            Granted::Login(id) => self.take_login(who, want, &id).ok_or_else(gone),
            Granted::Yes | Granted::Text(_) => Err(gone()),
        }
    }

    /// The best login that the server still accepts.
    fn fitting(&self, want: &Want) -> Option<String> {
        match self.logins.store.borrow().find("", want) {
            Found::Allowed(id) => Some(id),
            Found::Fitting { ids, is_refused } if !is_refused => ids.first().cloned(),
            Found::Fitting { .. } => None,
        }
    }

    fn allow(&self, id: &str, project: &wire::Project, want: &Want) {
        let permission = permission(project, want, self.milliseconds());
        self.logins.store.borrow_mut().allow(id, permission);
        self.logins_changed();
        self.give_files();
    }

    /// Somebody has said what a program may do.
    fn settle_question(&self, question: &Question, allow: Allow, outcome: Outcome) {
        let is_for_one = allow == Allow::Project && ssh::is_for_one(&question.wants);
        let allow = if is_for_one { Allow::Once } else { allow };
        if let (Allow::Project, Ok(Granted::Login(id)), Some(project)) =
            (allow, &outcome, &question.asker.project)
        {
            self.allow(id, project, &question.wants);
        }
        if let (Allow::Project, Want::Act { is_socket, .. }, Some(project)) =
            (allow, &question.wants, &question.asker.project)
        {
            self.always_act(&project.id, *is_socket);
        }
        if let (Allow::Project, Want::Project { project: other, .. }, Some(project)) =
            (allow, &question.wants, &question.asker.project)
        {
            self.always_use(&project.id, &other.id);
        }
        let now = self.milliseconds();
        self.logins.questions.borrow_mut().answer(&question.id, allow, outcome, now);
        self.logins.changed.notify();
    }

    pub(crate) fn forget_no_to(&self, project: &str, other: &str) {
        self.logins.questions.borrow_mut().forget_no_to(project, other);
    }

    /// Nobody has to answer these any more. `is_such` gets the ID of the project that asks.
    pub(crate) fn end_questions(&self, reason: Reason, is_such: impl Fn(&str, &Want) -> bool) {
        self.logins.questions.borrow_mut().end(reason, is_such);
        self.logins.changed.notify();
    }

    /// Somebody has said no three times, so its programs hear a no without a question.
    pub(crate) fn is_quiet(&self, project: &str) -> bool {
        self.logins.questions.borrow().is_quiet(project)
    }

    pub(crate) fn let_ask_again(&self, project: &str) {
        self.logins.questions.borrow_mut().forget_project(project);
        self.logins.changed.notify();
    }

    /// Whoever has a permission through this ID is gone. A new project with the same name has none.
    pub(crate) fn forget_permissions(&self, project: &str) {
        self.logins.questions.borrow_mut().forget_project(project);
        let has_changed = self.logins.store.borrow_mut().forget_project(project);
        if has_changed {
            self.logins_changed();
        }
    }
}

fn project(project: &Project) -> wire::Project {
    wire::Project { id: project.id.clone(), name: project.name() }
}

fn git(address: &Address, write: bool, gives: bool, realm: Option<String>) -> Want {
    Want::Git {
        site: address.site.clone(),
        repository: address.repository.clone(),
        address: address.url(),
        write,
        gives,
        account: address.account.clone(),
        realm,
    }
}
