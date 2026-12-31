//! What the programs of a project may do with Docker's socket: always, ask first, or never. A person
//! chooses that for each project.
//!
//! - **It holds for the whole project.** The kernel says which program has connected, but not who
//!   sits in front of it. An agent runs as the same user as the terminal of the person: it can write
//!   to their shell's memory and to its settings, and it often runs in their terminal itself. So a
//!   rule that lets the person's terminal through would let every agent through that wants to. See
//!   `docs/docker-api.md#environment-access-limits`.
//! - **Every request on the socket comes through here,** before anything else happens. New ones ask,
//!   until somebody has put them on the list of those that change nothing.
//! - **The page is not a program.** What people do there, and the tools that agents have from it, have
//!   other rules.

use crate::api::{ApiError, Request, RequestBody, Result};
use crate::asker::Asker;
use crate::history::in_words;
use crate::project::Project;
use crate::{Engine, Host, config, options};
use wci_api::access::State;
use wci_api::exec::ExecOptions;
use wci_api::logins::{Act, Want};
use wci_logins::ask::Program;
use wci_logins::words;

/// The ID of the line in what a project may use.
pub(crate) const DOCKER: &str = "containers/docker";
/// Of a command, in letters.
const LONGEST: usize = 500;
/// How many new things the engine remembers together with the program that has made them.
const MOST: usize = 500;

/// A container or an `exec`, and the program that somebody has allowed to make it. It may go on with
/// it: `docker run` makes a container, connects to it and starts it.
pub(crate) struct Made {
    by: Program,
    id: String,
}

/// These say who is there, and logins have questions of their own. About ports, only the machine
/// itself can ask.
fn is_always_open(parts: &[&str]) -> bool {
    matches!(
        parts,
        ["_ping" | "version"]
            | ["cauldron", "v1", "logins", ..]
            | ["cauldron", "v1", "access", "port"]
    )
}

/// Requests of Docker's API that are no `GET`, but change nothing, or only add something that does
/// nothing yet.
fn is_harmless(parts: &[&str]) -> bool {
    matches!(
        parts,
        ["auth"]
            | ["containers", _, "wait" | "resize"]
            // Whoever has made it was asked, and it only runs what was in the question.
            | ["exec", _, "start" | "resize"]
            | ["images", "create"]
            | ["networks" | "volumes", "create"]
    )
}

/// As somebody would type it, so that a space in a word does not look like two words.
fn quoted(words: &[String]) -> impl Iterator<Item = String> + '_ {
    let is_plain = |letter: char| letter.is_alphanumeric() || "-_./:=@%+,".contains(letter);
    words.iter().map(move |word| match !word.is_empty() && word.chars().all(is_plain) {
        true => word.clone(),
        false => format!("'{}'", word.replace('\'', r"'\''")),
    })
}

impl<H: Host> Engine<H> {
    /// Refuses a request from a socket, or waits until somebody has allowed it. Returns the engine
    /// for all that comes out of the request.
    pub(crate) async fn check_socket(
        self,
        request: &mut Request,
        parts: &[&str],
        search: &str,
    ) -> Result<Self> {
        let asker = self.asker();
        let (Some(_), Some(project)) = (asker.program, asker.project.clone()) else {
            return Ok(self);
        };
        let (method, is_upgrade) = (&*request.method, request.upgrade);
        // The requests inside of this one come here on their own.
        if is_always_open(parts) || matches!(parts, ["cauldron", "v1", "http"]) {
            return Ok(self);
        }
        let state = project.reach.borrow().docker;
        if state == State::Never {
            return Err(self.never(&project));
        }
        if asker.is_settled || self.changes_nothing(method, parts, is_upgrade) {
            return Ok(self);
        }
        let mut maker = None;
        if state == State::Asks {
            maker = self.ask_for_socket(&project, request, parts, search).await?;
        }
        self.note_agent(DOCKER, None);
        let asker = Asker { is_settled: true, maker, ..self.asker().clone() };
        Ok(self.asked_by(asker))
    }

    fn never(&self, project: &Project) -> ApiError {
        let name = project.name();
        let problem = format!("Programs in the containers of {name} may not use Docker");
        self.note_refusal("", &problem);
        ApiError::forbidden(format!(
            "{problem}. A person can change that: click {name} at the top left, then Access."
        ))
    }

    fn changes_nothing(&self, method: &str, parts: &[&str], is_upgrade: bool) -> bool {
        // A `GET` that becomes a connection could carry anything.
        if matches!(method, "GET" | "HEAD") && !is_upgrade {
            return true;
        }
        match parts {
            ["cauldron", "v1", name, rest @ ..] => {
                self.extension(name).is_some_and(|it| it.changes_nothing(method, rest))
            }
            _ => method == "POST" && is_harmless(parts),
        }
    }

    /// Returns the program that has got the permission.
    async fn ask_for_socket(
        &self,
        project: &Project,
        request: &mut Request,
        parts: &[&str],
        search: &str,
    ) -> Result<Option<Program>> {
        let who = self.who_asks().await;
        // Only the program itself, and not what has started it: that can be an agent.
        let program = who.programs.first().copied();
        let target = self.target(parts)?;
        if let (Some(program), Some(id)) = (program, &target)
            && self.made.borrow().iter().any(|made| made.by == program && made.id == *id)
        {
            return Ok(Some(program));
        }
        // As long as a body waits, nobody notices that the program has ended. Files can be large.
        let is_json = request.headers.get("content-type").is_some_and(|it| it.contains("json"));
        if is_json || matches!(parts, ["cauldron", "v1", "projects", ..]) {
            self.read(request).await?;
        }
        let want = self.want_of(request, parts, search).await?;
        self.ask_for(&who, &want, false).await.inspect_err(|refused| {
            self.note_refusal("", &refused.message);
        })?;
        // Things can have changed while somebody was reading.
        if project.reach.borrow().docker == State::Never {
            return Err(self.never(project));
        }
        if self.target(parts)? != target {
            return Err(ApiError::conflict("This name belongs to another container now"));
        }
        Ok(program)
    }

    /// The ID of the container or the `exec` that a request is about.
    fn target(&self, parts: &[&str]) -> Result<Option<String>> {
        Ok(match parts {
            ["containers", "create" | "prune"] => None,
            ["containers", name, ..] => Some(self.container(name)?.id.clone()),
            ["exec", id, ..] | ["cauldron", "v1", "exec", id, ..] => {
                Some(self.exec(id)?.id.clone())
            }
            _ => None,
        })
    }

    async fn want_of(&self, request: &mut Request, parts: &[&str], search: &str) -> Result<Want> {
        let mut command = in_words(&request.method, parts, search);
        let (act, what) = match (&*request.method, parts) {
            ("POST", ["containers", "create"]) => {
                let text = self.read(request).await?;
                let (body, _) = config::parse(&text)?;
                command = run_in_words(&body);
                (Act::Create, body.config.image)
            }
            ("POST", ["containers", name, "exec"]) => {
                let container = self.container(name)?;
                let text = self.read(request).await?;
                let (body, _) = options::parse::<ExecOptions>(options::EXEC, &text)?;
                command = quoted(&body.cmd.unwrap_or_default()).collect::<Vec<_>>().join(" ");
                (Act::Run, container.name())
            }
            ("POST", ["containers", name, action @ ("start" | "stop" | "kill" | "restart")]) => {
                let container = self.container(name)?;
                let act = match *action {
                    "start" => Act::Start,
                    "restart" => Act::Restart,
                    _ => Act::Stop,
                };
                if act != Act::Start {
                    self.check_environment(&container, action)?;
                }
                (act, container.name())
            }
            ("DELETE", ["containers", name]) => {
                let container = self.container(name)?;
                self.check_environment(&container, "remove")?;
                let is_volumes =
                    |it: &str| it.starts_with("v=") && !matches!(it, "v=" | "v=0" | "v=false");
                if search.split('&').any(is_volumes) {
                    command = format!("docker rm -v {}", container.name());
                }
                (Act::Remove, container.name())
            }
            _ => (Act::Other, String::new()),
        };
        let (what, command) = (words::plain(&what, LONGEST), words::plain(&command, LONGEST));
        Ok(Want::Act { act, what, command: Some(command), is_socket: true })
    }

    /// Reads the body of a request, which stays as it is.
    async fn read(&self, request: &mut Request) -> Result<String> {
        let text = std::mem::take(&mut request.body).text().await?;
        request.body = RequestBody::Text(text.clone());
        Ok(text)
    }

    /// Something is new. If somebody has allowed it, the program that has made it can go on with it.
    pub(crate) fn note_made(&self, id: &str) {
        let Some(by) = self.asker().maker else { return };
        let mut made = self.made.borrow_mut();
        if made.len() >= MOST {
            made.remove(0);
        }
        made.push(Made { by, id: id.into() });
    }
}

/// What somebody would have typed. The mounts come first: they say what else it gets.
fn run_in_words(body: &wci_api::containers::CreateContainer) -> String {
    let host = &body.host_config;
    let mut words = vec!["docker".to_owned(), "run".into()];
    let mut option = |name: &str, value: &str| words.extend([name.into(), value.to_owned()]);
    for bind in host.binds.iter().flatten() {
        option("-v", bind);
    }
    for mount in &host.mounts {
        option("-v", &format!("{}:{}", mount.source, mount.target));
    }
    for other in host.volumes_from.iter().flatten() {
        option("--volumes-from", other);
    }
    let entrypoint = body.config.entrypoint.iter().flatten();
    let entrypoint: Vec<String> = entrypoint.cloned().collect();
    if let Some(first) = entrypoint.first() {
        option("--entrypoint", first);
    }
    words.push(body.config.image.clone());
    words.extend(entrypoint.into_iter().skip(1));
    words.extend(body.config.cmd.iter().flatten().cloned());
    quoted(&words).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_keeps_its_words_apart() {
        let words = ["psql", "-c", "select 1; it's", ""].map(str::to_owned);
        let text = quoted(&words).collect::<Vec<_>>().join(" ");
        assert_eq!(text, r"psql -c 'select 1; it'\''s' ''");
    }
}
