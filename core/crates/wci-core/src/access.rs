//! Project access settings at `/cauldron/v1/access`.

use crate::api::{ApiError, Response, Result};
use crate::asker::Asker;
use crate::limits::Foreign;
use crate::logins::Who;
use crate::project::{Project, Reach};
use crate::socket::DOCKER;
use crate::{Engine, Host};
use std::rc::Rc;
use wci_api::access::{
    Access, AskForPort, AskToAct, Change, Leftover, Line, PortAnswer, Section, State,
};
use wci_api::environments::LABEL as ENVIRONMENT;
use wci_api::logins::{self, Act, Thing, ThingKind, Want};
use wci_logins::ask::Reason;
use wci_logins::words;

/// The IDs of the lines that every project has.
const SEE: &str = "agents/see";
const CHANGE: &str = "agents/change";
pub(crate) const EVERYTHING: &str = "projects/everything";
const QUESTIONS: &str = "programs/questions";
/// Of what an agent wants to do, in letters.
const LONGEST: usize = 500;
/// What comes before the ID of another project.
pub(crate) const ONE: &str = "projects/";

pub(crate) fn describe(project: &Project) -> logins::Project {
    logins::Project { id: project.id.clone(), name: project.name() }
}

fn impossible(id: &str) -> ApiError {
    ApiError::invalid(format!("{id} cannot have this state"))
}

fn unknown(id: &str) -> ApiError {
    ApiError::not_found(format!("No such line: {id}"))
}

impl<H: Host> Engine<H> {
    /// `name` can be the name of a project, or its ID.
    pub(crate) async fn access_request(
        &self,
        method: &str,
        name: &str,
        body: &str,
    ) -> Result<Response> {
        // A project that may use everything still cannot decide what projects may use.
        if self.asker().container.is_some() || self.asker().project.is_some() {
            return Err(ApiError::forbidden(
                "Only a person can see and change this, in the window of Cauldron",
            ));
        }
        let project = self.find_project(name)?;
        match method {
            "GET" => {}
            "POST" => {
                let mut change: Change = serde_json::from_str(body).map_err(|error| {
                    ApiError::invalid(format!("The body is not valid: {error}"))
                })?;
                // Another project can have this name by the time that somebody answers.
                if change.id != EVERYTHING
                    && let Some(name) = change.id.strip_prefix(ONE)
                {
                    change.id = format!("{ONE}{}", self.find_project(name)?.id);
                }
                self.ask_to_allow(&project, &change).await?;
                self.change_access(&project, change)?;
            }
            _ => return Err(ApiError::not_found(format!("There is no {method} for access"))),
        }
        Ok(Response::json(200, &self.describe_access(&project)))
    }

    /// Answers when the agent may do it. The tools of agents ask this first. It only holds for these
    /// tools: for Docker's socket, which every program in the container can use, there is `socket.rs`.
    pub(crate) async fn ask_to_act(&self, body: &str) -> Result<Response> {
        if self.asker().program.is_some() {
            return Err(ApiError::forbidden("Only the window of Cauldron can ask for an agent"));
        }
        let AskToAct { agent, act, what, command, session } = serde_json::from_str(body)
            .map_err(|error| ApiError::invalid(format!("The body is not valid: {error}")))?;
        let what = match act {
            Act::Other => return Err(ApiError::invalid("Nobody would know what this is")),
            Act::Create => words::plain(&what, LONGEST),
            // Nobody should be asked about something that does not work anyway.
            _ => {
                let container = self.container(&what)?;
                match act {
                    Act::Stop => self.check_environment(&container, "stop")?,
                    Act::Restart => self.check_environment(&container, "restart")?,
                    Act::Remove => self.check_environment(&container, "remove")?,
                    _ => {}
                }
                container.name()
            }
        };
        let agent = words::plain(&agent, 40);
        let mut who = self.who_asks().await;
        if self.change_of(&who) == Some(State::Never) {
            let project = who.asker.project.map_or(String::new(), |project| project.name);
            return Err(ApiError::forbidden(format!(
                "Agents cannot change containers of {project}. The person can allow it: they click \
                 {project} at the top left, then Access."
            )));
        }
        who.asker.agent = Some(agent.clone());
        who.asker.session = session.map(|session| words::plain(&session, 100));
        let command = command.map(|command| words::plain(&command, LONGEST));
        self.ask_for(&who, &Want::Act { act, what, command, is_socket: false }, false).await?;
        self.note_agent(CHANGE, Some(&agent));
        Ok(Response::empty(204))
    }

    /// The machine asks this before a program reaches a port that another container publishes. The
    /// port is there for the person and their PC, and for the project that it belongs to.
    pub(crate) async fn ask_for_port(&self, body: &str) -> Result<Response> {
        // Others would learn who has a port.
        if !self.asker().signs_in {
            return Err(ApiError::forbidden("Only the machine can ask for a port"));
        }
        let AskForPort { container, port } = serde_json::from_str(body)
            .map_err(|error| ApiError::invalid(format!("The body is not valid: {error}")))?;
        let found = self.containers.borrow().get(&container).cloned();
        let found = found.ok_or_else(|| ApiError::not_found("It has just gone"))?;
        let owner = found.definition().project.clone();
        let thing = Thing { kind: ThingKind::Port, name: port.to_string() };
        self.ask_to_use(owner.clone(), thing).await;
        let project = self.asker().project.as_ref().map(|project| project.name());
        if self.sees(&owner) {
            self.note_use(&owner);
            return Ok(Response::json(
                200,
                &PortAnswer { may: true, project, owner: None, asks: false },
            ));
        }
        let asks = owner.as_deref().is_some_and(|id| self.has_to_ask_for(id));
        let owner = owner.map(|id| self.project_of(&id).name());
        let whose = owner.as_deref().unwrap_or("a container without an environment");
        let request = Some(format!("a connection to port {port} of this PC").into());
        let asker = Asker { request, ..self.asker().clone() };
        self.asked_by(asker).note_refusal("", &format!("{whose} publishes this port"));
        Ok(Response::json(200, &PortAnswer { may: false, project, owner, asks }))
    }

    fn change_of(&self, who: &Who) -> Option<State> {
        let id = &who.asker.project.as_ref()?.id;
        let change = self.projects.borrow().get(id)?.reach.borrow().change;
        Some(change)
    }

    pub(crate) fn may_act(&self, who: &Who, is_socket: bool) -> bool {
        if is_socket {
            let project = self.asker().project.as_ref();
            return project.is_some_and(|project| project.reach.borrow().docker == State::Always);
        }
        self.change_of(who) == Some(State::Always)
    }

    /// Somebody has said "Always".
    pub(crate) fn always_act(&self, project: &str, is_socket: bool) {
        let Some(project) = self.projects.borrow().get(project).cloned() else { return };
        match is_socket {
            true => project.reach.borrow_mut().docker = State::Always,
            false => project.reach.borrow_mut().change = State::Always,
        }
        // It counts now, and would only be a question again after the next start.
        if let Err(error) = self.save_project(&project) {
            self.host.warn(&error.message);
        }
    }

    fn find_project(&self, name: &str) -> Result<Rc<Project>> {
        let projects = self.projects.borrow();
        let found = projects.get(name).or_else(|| projects.values().find(|it| it.name() == name));
        found.cloned().ok_or_else(|| ApiError::not_found(format!("No such environment: {name}")))
    }

    fn describe_access(&self, project: &Project) -> Access {
        use State::{Always, Asks, Never};
        let Reach { everything, projects, asks, see, change, docker } = &*project.reach.borrow();
        let used = project.history.borrow().used.clone();
        let line = |section, id: &str, what: &str, covers: &str, state, states: &[State]| Line {
            id: id.into(),
            section,
            what: what.into(),
            covers: Some(covers.into()).filter(|covers: &String| !covers.is_empty()),
            state,
            states: states.into(),
            used: used.get(id).cloned(),
        };
        let see_covers = "Open files, selection and problems in the editor, mark lines there";
        let name = project.name();
        let change_covers =
            format!("Start, stop, create and remove containers of {name}, run commands in them");
        let mut lines = vec![
            line(Section::Agents, SEE, "See and point", see_covers, *see, &[Never, Always]),
            line(
                Section::Agents,
                CHANGE,
                "Change containers",
                &change_covers,
                *change,
                &[Never, Asks, Always],
            ),
            line(
                Section::Programs,
                DOCKER,
                "Use Docker",
                "docker, Compose and all other programs with Docker's socket",
                *docker,
                &[Never, Asks, Always],
            ),
        ];
        // Somebody has said no three times. There is nothing to say about it before that.
        if self.is_quiet(&project.id) {
            let covers = "Blocked after you said no three times";
            lines.push(line(
                Section::Programs,
                QUESTIONS,
                "Ask you",
                covers,
                Never,
                &[Never, Asks],
            ));
        }
        let mut others = self.projects();
        others.retain(|other| other.id != project.id);
        others.sort_by_key(|project| project.name());
        for other in others {
            let id = format!("{ONE}{}", other.id);
            let state = match () {
                () if projects.contains(&other.id) => Always,
                () if asks.contains(&other.id) => Asks,
                () => Never,
            };
            let covers = "Files, secrets, logins, containers and ports";
            lines.push(line(
                Section::Projects,
                &id,
                &other.name(),
                covers,
                state,
                &[Never, Asks, Always],
            ));
        }
        lines.push(line(
            Section::Projects,
            EVERYTHING,
            "Everything in Cauldron",
            "All containers, volumes and files",
            if *everything { Always } else { Never },
            &[Never, Always],
        ));
        Access {
            project: describe(project),
            lines,
            running: self.running_in(&project.id),
            leftovers: self.leftovers(&project.id),
            refused: project.history.borrow().refused.clone(),
        }
    }

    /// They go on, whatever somebody takes back. The one to work in is not among them.
    fn running_in(&self, project: &str) -> Vec<String> {
        let containers = self.containers.borrow();
        let running = containers.values().filter(|container| {
            let definition = container.definition();
            container.phase().is_active()
                && definition.project.as_deref() == Some(project)
                && !definition.config.labels.contains_key(ENVIRONMENT)
        });
        let mut names: Vec<String> = running.map(|container| container.name()).collect();
        names.sort();
        names
    }

    /// What containers of a project run with although it was taken back.
    fn leftovers(&self, project: &str) -> Vec<Leftover> {
        let containers = self.containers.borrow();
        let running = containers.values().filter(|container| {
            container.phase().is_active()
                && container.definition().project.as_deref() == Some(project)
        });
        let leftovers = running.flat_map(|container| {
            let name = container.name();
            let foreign = self.foreign_things(&container.definition());
            foreign.into_iter().map(move |thing| {
                let owner = thing.owner.map(|id| describe(&self.project_of(&id)));
                let Foreign { kind, name: what, .. } = thing;
                Leftover { container: name.clone(), kind: kind.into(), what, project: owner }
            })
        });
        leftovers.collect()
    }

    /// Everybody in the page can take something back. But before anybody allows more, the window of
    /// Cauldron itself asks the person, as for logins: whatever a project brings along can also run in
    /// the editor, as an extension, and would lift its own limits.
    async fn ask_to_allow(&self, project: &Project, change: &Change) -> Result<()> {
        let Change { id, state } = change;
        let lines = self.describe_access(project).lines;
        let line = lines.into_iter().find(|line| line.id == *id);
        let now = line.as_ref().map_or(State::Never, |line| line.state);
        if self.asker().can_answer || *state <= now {
            return Ok(());
        }
        let (id, state) = (id.clone(), *state);
        let line = line.ok_or_else(|| unknown(&id))?;
        if !line.states.contains(&state) {
            return Err(impossible(&id));
        }
        let want = Want::Access { id, what: line.what, covers: line.covers, state };
        let asker = logins::Asker { project: Some(describe(project)), ..Default::default() };
        self.ask_for(&Who { asker, ..Who::default() }, &want, false).await?;
        Ok(())
    }

    fn change_access(&self, project: &Project, change: Change) -> Result<()> {
        let Change { id, state } = change;
        if id == QUESTIONS {
            if state == State::Asks {
                self.let_ask_again(&project.id);
            }
            return Ok(());
        }
        let before = project.reach.borrow().clone();
        let mut reach = before.clone();
        match (&*id, state) {
            (SEE, State::Never | State::Always) => reach.see = state,
            (CHANGE, state) => reach.change = state,
            (DOCKER, state) => reach.docker = state,
            (EVERYTHING, State::Never) => reach.everything = false,
            (EVERYTHING, State::Always) => reach.everything = true,
            (SEE | EVERYTHING, _) => return Err(impossible(&id)),
            (id, state) => {
                // It can be gone since somebody was asked.
                let other = id
                    .strip_prefix(ONE)
                    .filter(|id| *id != project.id && self.projects.borrow().contains_key(*id));
                let other = other.ok_or_else(|| unknown(id))?.to_owned();
                reach.projects.remove(&other);
                reach.asks.remove(&other);
                match state {
                    State::Never => {}
                    State::Asks => drop(reach.asks.insert(other)),
                    State::Always => drop(reach.projects.insert(other)),
                }
            }
        }
        project.reach.replace(reach);
        // Nobody should have more than what is still there tomorrow.
        self.save_project(project).inspect_err(|_| drop(project.reach.replace(before)))?;
        if let Some(other) = id.strip_prefix(ONE) {
            self.forget_no_to(&project.id, other);
        }
        // Whoever still answers a question has read what was right before. What is on Always now needs no
        // answer any more, and this also wakes those who wait for one.
        self.end_questions(Reason::No, |from, want| {
            state == State::Never
                && from == project.id
                && match want {
                    Want::Access { id: line, .. } => *line == id,
                    Want::Act { is_socket: true, .. } => id == DOCKER,
                    Want::Act { is_socket: false, .. } => id == CHANGE,
                    Want::Project { project: other, thing } => {
                        id.strip_prefix(ONE) == Some(&*other.id)
                            || (id == DOCKER && thing.kind != ThingKind::Port)
                    }
                    _ => false,
                }
        });
        Ok(())
    }

    /// A project has another name, or is gone. An answer is only for what somebody has read.
    pub(crate) fn end_questions_about(&self, project: &str) {
        self.end_questions(Reason::Changed, |from, want| match want {
            Want::Project { project: other, .. } => from == project || other.id == project,
            Want::Access { id, .. } => from == project || id.strip_prefix(ONE) == Some(project),
            _ => false,
        });
    }
}
