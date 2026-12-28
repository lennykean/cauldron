//! The questions to people, and what they have said.
//!
//! A program waits for the answer. Several can wait for the same one, and it goes away with the last
//! of them. Nothing in here is kept when the engine ends.

use crate::store::{at, gives, writes};
use crate::words;
use std::fmt;
use wci_api::logins::{Act, Allow, Asker, Project, Question, Refusal, Want};

/// The number and the start of a program. It only ever is this one.
pub type Program = (u32, u64);

/// Why a program gets nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// No window is open.
    Nobody,
    /// The program has said that nobody sits in front of it, or it works on its own.
    Silent,
    No,
    /// Somebody has said no three times in a row. The next question would only be a nuisance.
    Quiet,
    /// The project asks for too many things at the same time.
    TooMany,
    /// Somebody could see it for a long time, and has not said anything.
    Late,
    /// The command in the question has ended, and only something that it has started still waits.
    Ended,
    /// A project in the question has another name now, or is gone.
    Changed,
}

/// What a program gets if somebody says yes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Granted {
    /// It may do what it wanted. There is nothing else to say.
    Yes,
    /// It may use the login with this ID.
    Login(String),
    /// What somebody has typed, for [`Want::Text`].
    Text(String),
}

/// What somebody has said, or why nobody has.
pub type Outcome = Result<Granted, Reason>;

/// One program that waits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ticket(u64);

#[derive(Default)]
pub struct Questions {
    asked: Vec<Asked>,
    once: Vec<Once>,
    refusals: Vec<Refusal>,
    /// How often in a row somebody has said no to a project.
    nos: Vec<(String, u32)>,
    last: u64,
}

struct Asked {
    number: u64,
    question: Question,
    /// The program that the question names.
    program: Option<Program>,
    waiting: usize,
    outcome: Option<Outcome>,
    seen: Seen,
}

/// How long somebody could see a question, in milliseconds. A window says it again and again while it
/// shows one, because nothing says that a window is gone.
#[derive(Default)]
struct Seen {
    time: u64,
    last: Option<u64>,
}

/// "Only Now".
struct Once {
    project: String,
    want: Want,
    granted: Granted,
    until: Until,
}

enum Until {
    /// Until this program ends.
    Ends(Program),
    /// Nobody knows which one it was, so it is for a moment.
    Time(u64),
}

/// A project can have this many open questions. People see one of them at a time.
const OPEN: usize = 5;
/// Compose makes all of its containers at the same time.
const OPEN_ACTS: usize = 30;
const NOS: u32 = 3;
const MOMENT: u64 = 60_000;
/// An agent that has heard a no does not ask the same again for this long.
const NO_LASTS: u64 = 10 * MOMENT;
/// How long somebody can look at a question. Git and Docker have no limit of their own.
const PATIENCE: u64 = 10 * MOMENT;
/// The same for what a project needs. People first have to find it somewhere.
const PATIENCE_FOR_NEEDS: u64 = 24 * 60 * MOMENT;
/// Windows say every ten seconds what they show. After a longer pause, nobody has seen it in between.
const STILL_SEEN: u64 = 25_000;
/// Of what is only there to be looked at.
const KEPT: usize = 50;

impl Questions {
    /// Waits for an answer to this, together with everybody who wants the same. Everyone who has a
    /// ticket has to call [`leave`](Questions::leave) at the end.
    pub fn ask(&mut self, question: Question, program: Option<Program>) -> Result<Ticket, Reason> {
        let project = project_of(&question.asker);
        // This is not the project that asks, but somebody in the page.
        let is_from_page = is_from_page(&question.wants);
        if self.is_quiet(&project) && !is_from_page {
            return Err(Reason::Quiet);
        }
        let is_again = |it: &Refusal| {
            project_of(&it.asker) == project
                && is_same_act(&it.wants, &question.wants)
                && question.since < it.time + NO_LASTS
        };
        if matches!(question.wants, Want::Act { .. } | Want::Project { .. })
            && self.refusals.iter().any(is_again)
        {
            return Err(Reason::No);
        }
        let open = || self.asked.iter().filter(|it| it.outcome.is_none());
        let is_known = |asked: &&Asked| {
            project_of(&asked.question.asker) == project
                && is_same(&asked.question.wants, &question.wants)
        };
        // Two commands are two commands, also if they are the same.
        let is_joined =
            !matches!(question.wants, Want::Text { .. } | Want::Act { .. } | Want::Access { .. });
        if let Some(number) = open().find(is_known).filter(|_| is_joined).map(|it| it.number) {
            let asked = self.asked.iter_mut().find(|asked| asked.number == number);
            asked.expect("it is there").waiting += 1;
            return Ok(Ticket(number));
        }
        if open().filter(|it| project_of(&it.question.asker) == project).count()
            >= most_open(&question.wants)
        {
            return Err(Reason::TooMany);
        }
        self.last += 1;
        let number = self.last;
        self.asked.push(Asked {
            number,
            question,
            program,
            waiting: 1,
            outcome: None,
            seen: Seen::default(),
        });
        Ok(Ticket(number))
    }

    /// Nothing as long as nobody has said anything.
    pub fn outcome(&self, ticket: Ticket) -> Option<Outcome> {
        let asked = self.asked.iter().find(|asked| asked.number == ticket.0)?;
        asked.outcome.clone()
    }

    /// The program has its answer, or has ended. Returns whether people see something else now.
    pub fn leave(&mut self, ticket: Ticket) -> bool {
        let Some(at) = self.asked.iter().position(|asked| asked.number == ticket.0) else {
            return false;
        };
        self.asked[at].waiting -= 1;
        if self.asked[at].waiting > 0 {
            return false;
        }
        self.asked.remove(at).outcome.is_none()
    }

    /// What people see: the first question of each project. The next one comes after its answer.
    pub fn open(&self) -> Vec<Question> {
        let mut projects: Vec<String> = Vec::new();
        let mut questions: Vec<Question> = Vec::new();
        for asked in self.asked.iter().filter(|asked| asked.outcome.is_none()) {
            let project = project_of(&asked.question.asker);
            match projects.iter().position(|other| *other == project) {
                Some(at) => questions[at].behind += 1,
                None => {
                    projects.push(project);
                    questions.push(asked.question.clone());
                }
            }
        }
        questions
    }

    /// An open question by its ID. Only those that people see can be answered.
    pub fn get(&self, id: &str) -> Option<Question> {
        self.open().into_iter().find(|question| question.id == id)
    }

    /// A window shows this question now. Only that counts: while another one is in front of it, or no
    /// window is visible, a question does not get older. Returns whether it has ended with this.
    pub fn seen(&mut self, id: &str, now: u64) -> bool {
        let is_open = |asked: &&mut Asked| asked.question.id == id && asked.outcome.is_none();
        let Some(asked) = self.asked.iter_mut().find(is_open) else { return false };
        let since = asked.seen.last.replace(now).map_or(0, |last| now.saturating_sub(last));
        if since <= STILL_SEEN {
            asked.seen.time += since;
        }
        let patience = match asked.question.wants {
            Want::Needs { .. } => PATIENCE_FOR_NEEDS,
            _ => PATIENCE,
        };
        let is_late = asked.seen.time >= patience;
        if is_late {
            asked.outcome = Some(Err(Reason::Late));
        }
        is_late
    }

    /// The first login has changed while somebody looks at the question.
    pub fn update(&mut self, id: &str, change: impl FnOnce(&mut Question)) {
        if let Some(asked) = self.asked.iter_mut().find(|asked| asked.question.id == id) {
            change(&mut asked.question);
        }
    }

    /// Everybody who waits for this gets the answer.
    pub fn answer(&mut self, id: &str, allow: Allow, outcome: Outcome, now: u64) {
        let is_open = |asked: &&mut Asked| asked.question.id == id && asked.outcome.is_none();
        let Some(asked) = self.asked.iter_mut().find(is_open) else { return };
        let project = project_of(&asked.question.asker);
        asked.outcome = Some(outcome.clone());
        let (asker, wants, program) =
            (asked.question.asker.clone(), asked.question.wants.clone(), asked.program);
        let granted = match (allow, outcome) {
            (Allow::No, _) | (_, Err(_)) if is_from_page(&wants) => return,
            (Allow::No, _) | (_, Err(_)) => return self.refuse(asker, wants, now),
            (_, Ok(granted)) => granted,
        };
        self.nos.retain(|(other, _)| *other != project);
        self.refusals.retain(|it| project_of(&it.asker) != project || !is_same(&it.wants, &wants));
        // What somebody has typed is for one question, and so is what an agent does.
        let is_for_one = matches!(granted, Granted::Text(_))
            || matches!(wants, Want::Act { .. } | Want::Access { .. } | Want::Project { .. });
        if allow == Allow::Once && !is_for_one {
            let until = match program {
                Some(program) => Until::Ends(program),
                None => Until::Time(now + MOMENT),
            };
            self.once.push(Once { project, want: wants, granted, until });
            drop_first(&mut self.once);
        }
    }

    fn refuse(&mut self, asker: Asker, wants: Want, now: u64) {
        let project = project_of(&asker);
        let count = match self.nos.iter_mut().find(|(other, _)| *other == project) {
            Some((_, count)) => {
                *count += 1;
                *count
            }
            None => {
                self.nos.push((project.clone(), 1));
                1
            }
        };
        self.refusals.retain(|it| project_of(&it.asker) != project || !is_same(&it.wants, &wants));
        self.refusals.push(Refusal { time: now, asker, wants, is_quiet: false });
        drop_first(&mut self.refusals);
        if count >= NOS {
            // The others would only be the fourth and the fifth.
            let of_project = |asked: &&mut Asked| {
                asked.outcome.is_none() && project_of(&asked.question.asker) == project
            };
            for asked in self.asked.iter_mut().filter(of_project) {
                asked.outcome = Some(Err(Reason::Quiet));
            }
        }
    }

    /// Somebody has chosen anew what `project` may do with `other`, so its last no does not count any more.
    pub fn forget_no_to(&mut self, project: &str, other: &str) {
        self.refusals.retain(|it| {
            let is_it = matches!(&it.wants, Want::Project { project, .. } if project.id == other);
            !is_it || project_of(&it.asker) != project
        });
    }

    /// Nobody can answer these any more: somebody has decided about all of them at once, or they are not
    /// right any more. `is_such` gets the ID of the project that asks.
    pub fn end(&mut self, reason: Reason, is_such: impl Fn(&str, &Want) -> bool) {
        for asked in self.asked.iter_mut().filter(|asked| asked.outcome.is_none()) {
            if is_such(&project_of(&asked.question.asker), &asked.question.wants) {
                asked.outcome = Some(Err(reason));
            }
        }
    }

    /// Nobody can answer any more.
    pub fn give_up(&mut self, ticket: Ticket, reason: Reason) {
        if let Some(asked) = self.asked.iter_mut().find(|asked| asked.number == ticket.0) {
            asked.outcome.get_or_insert(Err(reason));
        }
    }

    /// What somebody has allowed for a program that runs, and for what it starts. `programs` are the
    /// one that asks and those that have started it.
    pub fn once(
        &mut self,
        project: &str,
        want: &Want,
        programs: &[Program],
        now: u64,
    ) -> Option<&Granted> {
        self.once.retain(|once| !matches!(once.until, Until::Time(time) if time < now));
        let is_this = |once: &&Once| {
            once.project == project
                && is_enough(&once.want, want)
                && match once.until {
                    Until::Ends(program) => programs.contains(&program),
                    Until::Time(_) => true,
                }
        };
        self.once.iter().rev().find(is_this).map(|once| &once.granted)
    }

    pub fn is_quiet(&self, project: &str) -> bool {
        self.nos.iter().any(|(other, count)| other == project && *count >= NOS)
    }

    /// The newest first.
    pub fn refusals(&self) -> Vec<Refusal> {
        let with_state = |it: &Refusal| Refusal {
            is_quiet: self.is_quiet(&project_of(&it.asker)),
            ..it.clone()
        };
        self.refusals.iter().rev().map(with_state).collect()
    }

    /// "Ask Again". Also when a project is gone.
    pub fn forget_project(&mut self, project: &str) {
        self.nos.retain(|(other, _)| other != project);
        self.refusals.retain(|it| project_of(&it.asker) != project);
    }

    /// Somebody has taken it back.
    pub fn forbid(&mut self, login: &str, project: &str) {
        self.once.retain(|once| !once.is_with(login) || once.project != project);
    }

    /// The login is gone, or is another one now.
    pub fn forget_login(&mut self, login: &str) {
        self.once.retain(|once| !once.is_with(login));
        for asked in &mut self.asked {
            asked.question.logins.retain(|other| other.id != login);
        }
    }
}

impl Once {
    fn is_with(&self, login: &str) -> bool {
        matches!(&self.granted, Granted::Login(id) if id == login)
    }
}

/// It is not about something that a project does.
fn is_from_page(want: &Want) -> bool {
    matches!(want, Want::Access { .. } | Want::Unlock { .. })
}

fn most_open(want: &Want) -> usize {
    if matches!(want, Want::Act { .. }) { OPEN_ACTS } else { OPEN }
}

/// An agent that has heard a no for one way does not try the other one.
fn is_same_act(one: &Want, other: &Want) -> bool {
    match (one, other) {
        (
            Want::Act { act: Act::Run | Act::Create | Act::Other, .. },
            Want::Act { act: Act::Run | Act::Create | Act::Other, .. },
        ) => one == other,
        (Want::Act { act, what, .. }, Want::Act { act: other, what: others, .. }) => {
            act == other && what == others
        }
        _ => is_same(one, other),
    }
}

/// Whether one answer is for both. It is about another project as a whole, whatever a program wants of it.
fn is_same(one: &Want, other: &Want) -> bool {
    match (one, other) {
        (Want::Project { project, .. }, Want::Project { project: other, .. }) => {
            project.id == other.id
        }
        (Want::Needs { needs, .. }, Want::Needs { needs: other, .. }) => needs == other,
        _ => one == other,
    }
}

fn project_of(asker: &Asker) -> String {
    asker.project.as_ref().map(|project| project.id.clone()).unwrap_or_default()
}

fn drop_first<T>(list: &mut Vec<T>) {
    if list.len() > KEPT {
        list.remove(0);
    }
}

/// Whether what somebody has allowed includes what a program wants now. `git push` reads and writes.
fn is_enough(allowed: &Want, wanted: &Want) -> bool {
    std::mem::discriminant(allowed) == std::mem::discriminant(wanted)
        && match (allowed, wanted) {
            (Want::Variable { name }, Want::Variable { name: other }) => name == other,
            (Want::File { path, .. }, Want::File { path: other, .. }) => path == other,
            // Nobody knows where this goes, so it was only for one signature.
            (Want::Ssh { .. }, _) if at(wanted).is_none() => false,
            (
                Want::Needs { .. }
                | Want::Act { .. }
                | Want::Access { .. }
                | Want::Project { .. }
                | Want::Text { .. },
                _,
            ) => false,
            _ => at(allowed) == at(wanted),
        }
        && (writes(allowed) || !writes(wanted))
        && (gives(allowed) || !gives(wanted))
}

/// What a login is called when somebody talks about it: "GitHub login".
pub fn title(site: &str) -> &str {
    match site {
        "github.com" => "GitHub",
        "gitlab.com" => "GitLab",
        "bitbucket.org" => "Bitbucket",
        "docker.io" => "Docker Hub",
        other => other,
    }
}

/// The error for the one who sits in front of the program. It says what to do, if there is something.
pub struct Sorry<'a> {
    pub reason: Reason,
    pub want: &'a Want,
    pub project: Option<&'a Project>,
}

/// `stop db`, for a sentence.
fn in_words(act: Act, what: &str, command: Option<&str>) -> String {
    let what = words::shorten(what, 60);
    match act {
        Act::Create => format!("start a container from {what}"),
        Act::Start => format!("start {what}"),
        Act::Stop => format!("stop {what}"),
        Act::Restart => format!("restart {what}"),
        Act::Remove => format!("remove {what}"),
        Act::Run => format!("run `{}` in {what}", words::shorten(command.unwrap_or(""), 60)),
        Act::Other => format!("run `{}`", words::shorten(command.unwrap_or(""), 60)),
    }
}

impl Sorry<'_> {
    /// The one who reads this is not a person, but an agent.
    fn to_agent(&self, to: &mut fmt::Formatter<'_>, what: &str) -> fmt::Result {
        let project = self.project.map_or("this container", |project| &project.name);
        match self.reason {
            Reason::Nobody => {
                write!(to, "Nobody could be asked whether you may {what}: no window is open.")
            }
            Reason::No => write!(to, "The person said no: do not {what}."),
            Reason::Quiet => write!(
                to,
                "The person has said no three times, so nobody in {project} can ask them any more. They \
                 can change that with Ask Again in Logins and Secrets."
            ),
            Reason::TooMany => write!(to, "{project} waits for {OPEN} other answers already."),
            Reason::Silent | Reason::Late | Reason::Ended | Reason::Changed => {
                write!(to, "Nobody has said whether you may {what}.")
            }
        }
    }
}

impl Sorry<'_> {
    /// For the one who sits in front of `docker`: a person, or an agent.
    fn to_program(&self, to: &mut fmt::Formatter<'_>, what: &str) -> fmt::Result {
        let project = self.project.map_or("this container", |project| &project.name);
        write!(to, "{project} has to ask before it uses Docker. ")?;
        match self.reason {
            Reason::Nobody => write!(to, "Nobody could be asked: no window of Cauldron is open."),
            Reason::No => write!(to, "The person said no: do not {what}."),
            Reason::Quiet => write!(
                to,
                "The person has said no three times, so nobody asks them any more. They can change \
                 that with Ask Again in Access."
            ),
            Reason::TooMany => write!(to, "It waits for {OPEN_ACTS} other answers already."),
            Reason::Silent | Reason::Late | Reason::Ended | Reason::Changed => {
                write!(to, "Nobody has said whether it may {what}.")
            }
        }
    }
}

impl fmt::Display for Sorry<'_> {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Want::Act { act, what, command, is_socket } = self.want {
            let what = in_words(*act, what, command.as_deref());
            return if *is_socket { self.to_program(to, &what) } else { self.to_agent(to, &what) };
        }
        if let Want::Unlock { .. } = self.want {
            let why = match self.reason {
                Reason::Nobody => "nobody could be asked: no window of Cauldron is open",
                Reason::Silent => "the program asks nobody",
                _ => "nobody has unlocked them",
            };
            return write!(
                to,
                "The logins, variables and files in Cauldron are locked, and {why}."
            );
        }
        let what = match self.want {
            Want::Git { site, .. } | Want::Registry { site, .. } => {
                format!("the {} login", title(site))
            }
            Want::Ssh { .. } => "your key for SSH".into(),
            Want::Variable { name } => name.clone(),
            Want::File { path, .. } => words::shorten(path, 60),
            Want::Needs { needs, .. } => {
                let names = needs.iter().filter(|it| !it.need.is_optional).map(|it| {
                    let name = words::shorten(&it.need.name, 60);
                    match &*it.need.why {
                        "" => name,
                        why => format!("{name} ({})", words::shorten(why, 80)),
                    }
                });
                names.collect::<Vec<_>>().join(", ")
            }
            Want::Access { what, .. } => what.clone(),
            Want::Project { project, .. } => project.name.clone(),
            Want::Act { .. } | Want::Text { .. } | Want::Unlock { .. } => "this".into(),
        };
        let project = self.project.map_or("this container", |project| &project.name);
        match self.reason {
            Reason::Nobody => {
                write!(to, "Nobody could be asked for {what}: no window of Cauldron is open.")
            }
            Reason::Silent => {
                write!(to, "{project} may not use {what} yet, and the program asks nobody.")
            }
            Reason::No => write!(to, "You have not allowed {what} for {project}."),
            Reason::Quiet => write!(
                to,
                "You have said no to {project} three times. It can ask for {what} after you click Ask \
                 Again in Logins and Secrets."
            ),
            Reason::TooMany => write!(to, "{project} waits for {OPEN} other answers already."),
            Reason::Late => write!(to, "Nobody has said whether {project} may use {what}."),
            Reason::Ended => write!(to, "The command that asked for {what} has ended."),
            Reason::Changed => write!(
                to,
                "{project} or {what} has another name now, or is gone. Please look again."
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn question(project: &str, wants: Want) -> Question {
        let project = Some(Project { id: project.into(), name: "shop".into() });
        let asker = Asker { project, command: "git push".into(), ..Asker::default() };
        let id = format!("{}{wants:?}", project_of(&asker));
        Question { id, since: 0, asker, wants, logins: Vec::new(), is_refused: false, behind: 0 }
    }

    fn image(name: &str, write: bool) -> Want {
        Want::Registry { site: "ghcr.io".into(), repository: name.into(), write }
    }

    fn yes() -> Outcome {
        Ok(Granted::Login("ada".into()))
    }

    #[test]
    fn one_question_is_for_all_who_want_the_same() {
        let mut all = Questions::default();
        let asked = question("1", image("a", true));
        let first = all.ask(asked.clone(), None).unwrap();
        let second = all.ask(asked.clone(), None).unwrap();
        assert_eq!(all.open().len(), 1);
        assert_eq!(all.outcome(first), None);
        all.answer(&asked.id, Allow::Project, yes(), 0);
        assert!(all.open().is_empty());
        assert_eq!(all.outcome(first), Some(yes()));
        all.leave(first);
        assert_eq!(all.outcome(second), Some(yes()));
        all.leave(second);
        assert_eq!(all.outcome(second), None);
    }

    #[test]
    fn it_goes_away_with_the_last_program_that_waits() {
        let mut all = Questions::default();
        let asked = question("1", image("a", true));
        let tickets = [0, 1].map(|_| all.ask(asked.clone(), None).unwrap());
        assert!(!all.leave(tickets[0]));
        assert_eq!(all.open().len(), 1);
        assert!(all.leave(tickets[1]));
        assert!(all.open().is_empty());
        assert!(all.get(&asked.id).is_none(), "nobody can answer it any more");
        assert!(!all.leave(tickets[1]));
    }

    #[test]
    fn people_see_one_question_of_each_project() {
        let mut all = Questions::default();
        let of = |project, name| question(project, image(name, true));
        for (project, name) in [("1", "a"), ("1", "b"), ("2", "a")] {
            all.ask(of(project, name), None).unwrap();
        }
        let seen = |all: &Questions| all.open().into_iter().map(|it| it.id).collect::<Vec<_>>();
        assert_eq!(seen(&all), [of("1", "a").id, of("2", "a").id]);
        assert!(all.get(&of("1", "b").id).is_none(), "nobody has seen this one");
        all.answer(&of("1", "a").id, Allow::Project, yes(), 0);
        assert_eq!(seen(&all), [of("1", "b").id, of("2", "a").id]);
    }

    #[test]
    fn a_question_says_how_many_come_after_it() {
        let mut all = Questions::default();
        for (project, name) in [("1", "a"), ("1", "b"), ("2", "a"), ("1", "c")] {
            all.ask(question(project, image(name, true)), None).unwrap();
        }
        let behind = |all: &Questions| all.open().iter().map(|it| it.behind).collect::<Vec<_>>();
        assert_eq!(behind(&all), [2, 0]);
        all.answer(&question("1", image("a", true)).id, Allow::No, Err(Reason::No), 0);
        assert_eq!(behind(&all), [1, 0]);
    }

    #[test]
    fn only_the_time_counts_in_which_somebody_can_see_it() {
        let mut all = Questions::default();
        let [front, hidden] = ["1", "2"].map(|project| question(project, image("a", true)));
        let [_, other] = [&front, &hidden].map(|it| all.ask(it.clone(), None).unwrap());
        let see = |all: &mut Questions, id: &str, from: u64| {
            (0..=60).map(|at| from + at * 10_000).find(|now| all.seen(id, *now))
        };
        assert_eq!(see(&mut all, &front.id, 0), Some(PATIENCE), "ten minutes after the first look");
        assert_eq!(all.outcome(other), None, "it was behind the first one");
        assert_eq!(all.open().len(), 1);
        // Somebody looks at it, goes away for a day, and comes back.
        assert!(!all.seen(&hidden.id, PATIENCE));
        let day = 24 * 60 * MOMENT;
        assert_eq!(see(&mut all, &hidden.id, day), Some(day + PATIENCE));
        assert_eq!(all.outcome(other), Some(Err(Reason::Late)));
        assert!(all.refusals().is_empty(), "nobody has said no");
    }

    #[test]
    fn the_no_of_a_project_is_not_that_of_another() {
        let mut all = Questions::default();
        let other = question("2", image("a", true));
        let ticket = all.ask(other.clone(), None).unwrap();
        for at in 0..NOS {
            let asked = question("1", image(&at.to_string(), true));
            all.ask(asked.clone(), None).unwrap();
            all.answer(&asked.id, Allow::No, Err(Reason::No), 0);
        }
        assert_eq!(all.ask(question("1", image("x", true)), None), Err(Reason::Quiet));
        assert!(!all.is_quiet("2"));
        assert_eq!(all.outcome(ticket), None, "it still waits for its own answer");
        all.answer(&other.id, Allow::Project, yes(), 0);
        assert_eq!(all.outcome(ticket), Some(yes()));
    }

    #[test]
    fn a_project_cannot_fill_the_list() {
        let mut all = Questions::default();
        for at in 0..OPEN {
            all.ask(question("1", image(&at.to_string(), true)), None).unwrap();
        }
        let one_more = question("1", image("x", true));
        assert_eq!(all.ask(one_more, None), Err(Reason::TooMany));
        assert!(all.ask(question("2", image("x", true)), None).is_ok());
    }

    #[test]
    fn after_three_nos_nobody_is_asked_any_more() {
        let mut all = Questions::default();
        let no = |all: &mut Questions, name: &str| {
            let asked = question("1", image(name, true));
            let ticket = all.ask(asked.clone(), None)?;
            all.answer(&asked.id, Allow::No, Err(Reason::No), 7);
            all.leave(ticket);
            Ok(())
        };
        no(&mut all, "a").unwrap();
        no(&mut all, "a").unwrap();
        let asked = question("1", image("b", true));
        let ticket = all.ask(asked.clone(), None).unwrap();
        all.answer(&asked.id, Allow::Once, yes(), 7);
        all.leave(ticket);
        // A yes in between, so it starts again.
        for name in ["a", "b"] {
            no(&mut all, name).unwrap();
        }
        // One of them waits while somebody says no for the third time.
        let waiting = all.ask(question("1", image("d", true)), None).unwrap();
        let other = all.ask(question("2", image("d", true)), None).unwrap();
        let third = question("1", image("c", true));
        all.ask(third.clone(), None).unwrap();
        all.refuse(third.asker, third.wants, 8);
        assert_eq!(all.outcome(waiting), Some(Err(Reason::Quiet)));
        assert_eq!(all.outcome(other), None);
        assert_eq!(no(&mut all, "e"), Err(Reason::Quiet), "also for something else");
        let refusals = all.refusals();
        assert_eq!(refusals.len(), 3);
        assert_eq!((&refusals[0].wants, refusals[0].is_quiet), (&image("c", true), true));

        all.forget_project("1");
        assert!(all.refusals().is_empty());
        no(&mut all, "a").unwrap();
    }

    #[test]
    fn only_now_ends_with_the_command() {
        let mut all = Questions::default();
        let push: Program = (7, 100);
        let asked = question("1", image("a", true));
        all.ask(asked.clone(), Some(push)).unwrap();
        all.answer(&asked.id, Allow::Once, yes(), 0);
        let mut once = |project: &str, want: &Want, programs: &[Program]| {
            all.once(project, want, programs, u64::MAX / 2).is_some()
        };
        assert!(once("1", &image("a", true), &[(9, 5), push, (1, 1)]));
        assert!(once("1", &image("a", false), &[push]), "to push is also to read");
        assert!(!once("1", &image("a", true), &[(7, 200)]), "another program with this number");
        assert!(!once("1", &image("a", true), &[]));
        assert!(!once("1", &image("b", true), &[push]));
        assert!(!once("2", &image("a", true), &[push]));
    }

    #[test]
    fn only_now_is_a_minute_if_nobody_knows_the_command() {
        let mut all = Questions::default();
        let asked = question("1", image("a", false));
        all.ask(asked.clone(), None).unwrap();
        all.answer(&asked.id, Allow::Once, yes(), 1000);
        assert_eq!(
            all.once("1", &image("a", false), &[(3, 4)], 1000 + MOMENT),
            yes().ok().as_ref()
        );
        assert_eq!(all.once("1", &image("a", true), &[(3, 4)], 1000), None, "it was to read");
        assert_eq!(all.once("1", &image("a", false), &[(3, 4)], 1001 + MOMENT), None);
    }

    #[test]
    fn what_somebody_takes_back_ends_only_now_as_well() {
        for take_back in
            [(|all: &mut Questions| all.forbid("ada", "1")) as fn(&mut Questions), |all| {
                all.forget_login("ada")
            }]
        {
            let mut all = Questions::default();
            let asked = question("1", image("a", false));
            all.ask(asked.clone(), None).unwrap();
            all.answer(&asked.id, Allow::Once, yes(), 0);
            take_back(&mut all);
            assert_eq!(all.once("1", &image("a", false), &[], 0), None);
        }
    }

    #[test]
    fn a_signature_for_an_unknown_server_is_only_one() {
        let ssh = |server_key: Option<&str>| Want::Ssh {
            site: None,
            server_key: server_key.map(Into::into),
            account: None,
            is_signature: false,
        };
        assert!(is_enough(&ssh(Some("SHA256:a")), &ssh(Some("SHA256:a"))));
        assert!(!is_enough(&ssh(Some("SHA256:a")), &ssh(Some("SHA256:b"))));
        assert!(!is_enough(&ssh(None), &ssh(None)));
        assert!(!is_enough(&ssh(None), &ssh(Some("SHA256:a"))));
    }

    #[test]
    fn two_programs_never_share_what_somebody_types() {
        let mut all = Questions::default();
        let text = Want::Text { text: "Passphrase: ".into(), prompt: Default::default() };
        let mut asked = question("1", text);
        all.ask(asked.clone(), None).unwrap();
        asked.id += "2";
        let second = all.ask(asked.clone(), None).unwrap();
        let first = all.open().remove(0).id;
        all.answer(&first, Allow::Once, Ok(Granted::Text("secret".into())), 0);
        assert_eq!(all.outcome(second), None);
        assert_eq!(all.open()[0].id, asked.id);
    }

    #[test]
    fn an_agent_asks_for_each_thing() {
        let mut all = Questions::default();
        let stop = |since| {
            let wants =
                Want::Act { act: Act::Stop, what: "db".into(), command: None, is_socket: false };
            Question { since, ..question("1", wants) }
        };
        let first = stop(1000);
        let tickets = [0, 1].map(|_| all.ask(first.clone(), None).unwrap());
        assert_ne!(tickets[0], tickets[1], "nobody answers two of them at once");
        all.leave(tickets[1]);
        all.answer(&first.id, Allow::Once, Ok(Granted::Yes), 2000);
        assert_eq!(all.outcome(tickets[0]), Some(Ok(Granted::Yes)));
        assert_eq!(all.once("1", &first.wants, &[], 2000), None);

        all.ask(stop(3000), None).unwrap();
        all.answer(&first.id, Allow::No, Err(Reason::No), 4000);
        assert_eq!(all.ask(stop(4000 + NO_LASTS - 1), None), Err(Reason::No));
        assert!(all.ask(stop(4000 + NO_LASTS), None).is_ok());

        let sorry = |reason| Sorry { reason, want: &first.wants, project: None }.to_string();
        assert_eq!(sorry(Reason::No), "The person said no: do not stop db.");
        let run = in_words(Act::Run, "api", Some("pytest -q"));
        assert_eq!(run, "run `pytest -q` in api");
    }

    #[test]
    fn errors_say_what_to_do() {
        let project = Project { id: "1".into(), name: "shop".into() };
        let want = Want::Git {
            site: "github.com".into(),
            repository: "acme/shop".into(),
            address: String::new(),
            write: true,
            gives: false,
            account: None,
            realm: None,
        };
        let say = |reason| Sorry { reason, want: &want, project: Some(&project) }.to_string();
        assert_eq!(
            say(Reason::Nobody),
            "Nobody could be asked for the GitHub login: no window of Cauldron is open."
        );
        assert_eq!(say(Reason::No), "You have not allowed the GitHub login for shop.");
        for reason in [Reason::Silent, Reason::Quiet, Reason::TooMany, Reason::Late] {
            assert!(!say(reason).contains('\n'), "Git shows it as one line");
        }
    }

    #[test]
    fn equal_needs_join_regardless_of_form() {
        let mut all = Questions::default();
        let needs = |form: Option<&str>| Want::Needs { needs: vec![], form: form.map(Into::into) };
        let first = question("1", needs(Some("opening")));
        let mut second = question("1", needs(None));
        second.id = "access".into();
        let one = all.ask(first.clone(), None).unwrap();
        let two = all.ask(second, None).unwrap();
        assert_eq!(all.open().len(), 1);
        all.answer(&first.id, Allow::Project, Ok(Granted::Yes), 0);
        assert!(all.open().is_empty());
        assert_eq!(all.outcome(one), Some(Ok(Granted::Yes)));
        assert_eq!(all.outcome(two), Some(Ok(Granted::Yes)));
    }
}
