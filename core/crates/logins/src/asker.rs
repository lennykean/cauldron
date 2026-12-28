//! Who wants to use a login. A question that names the command can be answered.
//!
//! The kernel says which program has connected and what it was started with. Every program chooses
//! its own command line, so this is only a hint, and never decides anything.

use crate::words;

/// A program that runs in the container.
#[derive(Clone, Debug, Default)]
pub struct Program {
    pub pid: u32,
    pub parent: u32,
    /// In milliseconds, with a fraction. Together with the number, it is only ever one program.
    pub started: f64,
    pub args: Vec<String>,
}

impl Program {
    /// No other program ever has the same.
    pub fn id(&self) -> (u32, u64) {
        (self.pid, self.started.to_bits())
    }
}

/// What to say about it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Description {
    /// As somebody would type it: `git push`.
    pub command: String,
    pub started_by: Option<String>,
    pub agent: Option<String>,
    /// The program that `command` is about. "Only Now" lasts until it ends.
    pub program: Option<(u32, u64)>,
}

/// Their names say nothing, only what they run.
const SHELLS: [&str; 7] = ["sh", "bash", "dash", "ash", "zsh", "fish", "busybox"];
const RUNNERS: [&str; 7] = ["node", "python", "python3", "env", "npx", "sudo", "bun"];

/// Images and Cauldron keep a container running with these. Whatever has lost its parent belongs to them
/// then, but they have not started it.
const IDLE: [&str; 5] = ["sleep", "tail", "tini", "docker-init", "catatonit"];

/// Agents, by the name of their program.
const AGENTS: [(&str, &str); 5] = [
    ("claude", "Claude Code"),
    ("codex", "Codex"),
    ("opencode", "opencode"),
    ("gemini", "Gemini CLI"),
    ("aider", "Aider"),
];

/// Cauldron's own programs, between the command and the engine.
const OURS: &str = "/opt/cauldron/libexec/";

const LONGEST: usize = 60;

/// The options of `ssh` that something comes after.
const SSH_WITH_VALUE: &str = "BbcDEeFIiJLlmOoPpQRSWw";

/// The option after these is a secret in many programs. What people see is also kept.
const SECRETS: [&str; 6] = ["--password", "--token", "--secret", "--api-key", "--auth", "-p"];

/// The command lines from the program `pid` up to the first one in the container.
pub fn lines(programs: &[Program], pid: u32) -> Vec<Vec<String>> {
    ancestors(programs, pid).into_iter().map(|program| program.args.clone()).collect()
}

/// The program itself, and everything that has started it.
pub fn ancestors(programs: &[Program], pid: u32) -> Vec<&Program> {
    let mut found: Vec<&Program> = Vec::new();
    let mut next = pid;
    while let Some(program) = programs.iter().find(|program| program.pid == next) {
        // A list from a moment in which something changes could go in a circle.
        if found.iter().any(|other| other.pid == program.pid) {
            break;
        }
        found.push(program);
        next = program.parent;
    }
    found
}

pub fn describe(programs: &[Program], pid: u32) -> Description {
    let all = ancestors(programs, pid);
    let is_ours = |line: &[String]| line.first().is_some_and(|path| path.starts_with(OURS));
    let mut chain: Vec<&Program> = (all.into_iter())
        .filter(|it| !it.args.is_empty() && !is_ours(&it.args))
        .filter(|it| !SHELLS.contains(&name_of(&it.args).as_str()) || is_script(&it.args))
        .collect();
    // `git push` starts `git-remote-https`, and `git pull` starts `git fetch`: the last one in a row
    // is what somebody has typed.
    let is_git = |program: Option<&&Program>| {
        program.is_some_and(|it| matches!(name_of(&it.args).split_once("git"), Some(("", rest)) if rest.is_empty() || rest.starts_with('-')))
    };
    while is_git(chain.first()) && is_git(chain.get(1)) {
        chain.remove(0);
    }
    let agent = chain.iter().find_map(|program| agent_of(&program.args));
    let Some(first) = chain.first() else {
        return Description { command: "A program".into(), ..Description::default() };
    };
    let has_started =
        |args: &[String]| agent_of(args).is_none() && !IDLE.contains(&name_of(args).as_str());
    let started_by = chain.get(1).filter(|program| has_started(&program.args));
    Description {
        command: text_of(&first.args),
        started_by: started_by.map(|program| text_of(&program.args)),
        agent: agent.map(str::to_owned),
        program: Some(first.id()),
    }
}

/// `npm run release` gives itself another command line, which is one word: "npm run release".
fn words_of(args: &[String]) -> Vec<&str> {
    match args {
        [one] if !one.starts_with('/') => one.split(' ').filter(|word| !word.is_empty()).collect(),
        _ => args.iter().map(String::as_str).collect(),
    }
}

fn name_of(args: &[String]) -> String {
    let words = words_of(args);
    let base = |path: &str| {
        let name = path.rsplit('/').next().unwrap_or_default();
        // A shell that somebody has logged in with is called `-bash`.
        name.strip_prefix('-').unwrap_or(name).to_owned()
    };
    let name = base(words.first().copied().unwrap_or_default());
    match words.get(1) {
        // `node /usr/local/bin/claude`
        Some(script) if RUNNERS.contains(&name.as_str()) && !script.starts_with('-') => {
            let script = base(script);
            let end = [".js", ".mjs", ".cjs", ".py"].iter().find(|end| script.ends_with(**end));
            end.map_or(script.clone(), |end| script[..script.len() - end.len()].to_owned())
        }
        _ => name,
    }
}

/// `sh release.sh` says something, and `sh -c "git push"` only repeats what comes next.
fn is_script(args: &[String]) -> bool {
    args.get(1).is_some_and(|script| !script.starts_with('-'))
}

fn agent_of(args: &[String]) -> Option<&'static str> {
    let name = name_of(args);
    AGENTS.iter().find(|(program, _)| *program == name).map(|(_, title)| *title)
}

/// As somebody would type it: `/usr/bin/git -c color.ui=false push origin main` is
/// `git push origin main`.
fn text_of(args: &[String]) -> String {
    let name = name_of(args);
    let words = words_of(args);
    let has_runner = words
        .first()
        .is_some_and(|first| RUNNERS.contains(&first.rsplit('/').next().unwrap_or_default()))
        && words.get(1).is_some_and(|script| !script.starts_with('-'));
    let mut rest = &words[(1 + usize::from(has_runner)).min(words.len())..];
    // Options before the subcommand, some of them with a value of their own.
    if name == "git" || name == "docker" || name == "cauldron" {
        while let Some(option) = rest.first().filter(|word| word.starts_with('-')) {
            let has_value = matches!(*option, "-c" | "-C" | "--git-dir" | "--work-tree" | "--host");
            rest = &rest[(1 + usize::from(has_value)).min(rest.len())..];
        }
    }
    // Git and people give it many options, and what counts is the server.
    if name == "ssh" {
        while let Some(option) = rest.first().filter(|word| word.starts_with('-')) {
            let has_value = option.len() == 2 && SSH_WITH_VALUE.contains(&option[1..]);
            rest = &rest[(1 + usize::from(has_value)).min(rest.len())..];
        }
    }
    // There, it is a port or a project, except for `docker login -p`.
    let has_ports = matches!(&*name, "docker" | "cauldron") && rest.first() != Some(&"login");
    let mut text = name;
    let mut is_secret = false;
    for word in rest {
        text.push(' ');
        text += &match is_secret {
            true => "…".to_owned(),
            false => without_secret(word),
        };
        is_secret = SECRETS.contains(word) && !(has_ports && *word == "-p");
    }
    words::plain(&text, LONGEST)
}

/// `https://ada:secret@github.com` and `--token=secret`.
fn without_secret(word: &str) -> String {
    if let Some((option, _)) = word.split_once('=')
        && SECRETS.contains(&option)
    {
        return format!("{option}=…");
    }
    if let Some((scheme, rest)) = word.split_once("://") {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        if let Some((user, _)) = rest[..end].rsplit_once('@') {
            let name = user.split(':').next().unwrap_or_default();
            return format!("{scheme}://{name}{}", &rest[user.len()..]);
        }
    }
    word.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The first one is what asks, and each next one has started the one before.
    fn describe_lines(lines: &[&[&str]]) -> Description {
        let programs: Vec<Program> = (lines.iter().rev().enumerate())
            .map(|(at, line)| Program {
                pid: at as u32 + 1,
                parent: at as u32,
                started: at as f64,
                args: line.iter().map(|word| (*word).to_owned()).collect(),
            })
            .collect();
        describe(&programs, lines.len() as u32)
    }

    fn command(lines: &[&[&str]]) -> String {
        describe_lines(lines).command
    }

    #[test]
    fn is_what_somebody_has_typed() {
        let https = ["git", "remote-https", "origin", "https://github.com/acme/shop.git"];
        let push = describe_lines(&[
            &["/opt/cauldron/libexec/git-credential-cauldron", "get"],
            &https,
            &["git", "push"],
            &["bash"],
        ]);
        assert_eq!(
            (push.command.as_str(), &push.started_by, &push.agent),
            ("git push", &None, &None)
        );
        assert_eq!(push.program, Some((2, 1f64.to_bits())), "it is about `git push`");

        let pull: &[&str] =
            &["/usr/bin/git", "-c", "color.ui=false", "-C", "/x", "pull", "--rebase"];
        assert_eq!(command(&[&["git", "fetch"], pull, &["-bash"]]), "git pull --rebase");
        assert_eq!(command(&[&["docker", "push", "acme/shop"]]), "docker push acme/shop");
        let ssh =
            ["ssh", "-4", "-o", "StrictHostKeyChecking=no", "-p22", "-i", "/x", "git@a.test", "ls"];
        assert_eq!(command(&[&ssh]), "ssh git@a.test ls");
        assert_eq!(command(&[&["git"]]), "git");
        assert_eq!(command(&[]), "A program");
        assert_eq!(command(&[&[]]), "A program");
    }

    #[test]
    fn can_be_a_script_or_an_agent() {
        let push: &[&str] = &["git", "push"];
        let of =
            describe_lines(&[push, &["sh", "-c", "git push"], &["npm run release"], &["bash"]]);
        assert_eq!(of.started_by.as_deref(), Some("npm run release"));
        let of = describe_lines(&[push, &["/bin/sh", "./release.sh"], &["bash"]]);
        assert_eq!(of.started_by.as_deref(), Some("sh ./release.sh"));
        // In the background of a container that only waits.
        let of = describe_lines(&[push, &["sleep", "2147483647"]]);
        assert_eq!(of.started_by, None);
        for claude in [&["node", "/usr/local/bin/claude"][..], &["claude"], &["/x/claude", "-c"]] {
            let of = describe_lines(&[push, &["bash", "-c", "git push"], claude, &["bash"]]);
            assert_eq!((of.agent.as_deref(), of.started_by), (Some("Claude Code"), None));
        }
        let of = describe_lines(&[push, &["npm run release"], &["codex"], &["bash"]]);
        assert_eq!(of.agent.as_deref(), Some("Codex"));
        assert_eq!(of.started_by.as_deref(), Some("npm run release"));
    }

    #[test]
    fn has_no_secrets() {
        let url = "https://ada:ghp_1@github.com/acme/shop.git";
        let text = command(&[&["git", "push", url]]);
        assert_eq!(text, "git push https://ada@github.com/acme/shop.git");
        let login = ["docker", "login", "-u", "ada", "-p", "ghp_1", "ghcr.io"];
        assert_eq!(command(&[&login]), "docker login -u ada -p … ghcr.io");
        let compose = ["docker", "compose", "-p", "shop", "up"];
        assert_eq!(command(&[&compose]), "docker compose -p shop up");
        assert_eq!(
            command(&[&["x", "--token=ghp_1", "--password", "ghp_1"]]),
            "x --token=… --password …"
        );
    }

    #[test]
    fn cannot_look_like_something_else() {
        let text = command(&[&["git push\n\u{202e}origin", "main"]]);
        assert!(!text.contains(['\n', '\u{202e}']), "{text:?}");
        assert!(command(&[&["x", &"y".repeat(9000)]]).chars().count() <= LONGEST);
    }

    #[test]
    fn a_circle_has_an_end() {
        let program =
            |pid, parent| Program { pid, parent, args: vec!["a".into()], ..Program::default() };
        assert_eq!(lines(&[program(1, 2), program(2, 1)], 1).len(), 2);
        assert_eq!(lines(&[program(1, 1)], 1).len(), 1);
        assert_eq!(lines(&[], 1).len(), 0);
    }
}
