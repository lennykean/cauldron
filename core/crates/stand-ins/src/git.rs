//! Git, as far as somebody only wants to clone. There is one server, `git.test`, and the last name
//! in an address says what happens:
//!
//! - `shop` is a small project for Node.js, with the branches `main` and `dev`.
//! - `empty` has nothing but a README.
//! - `private` is like `shop`, but only `me` gets it, with the password `secret`.
//! - `placed` wants to be in `/src/placed` of its container.
//! - `slow` is like `shop`, and takes a minute.
//! - `app` has a Compose file with the services `web`, `api` and `db`. `api` needs `.env`, and there
//!   is only `.env.example`.
//! - `cellar` has a database whose password comes from a variable that no file has.
//! - `broken` has a Compose file with a mistake, and packages that cannot be installed.
//!
//! There are no others.

use std::time::Duration;

const APP: [(&str, &str); 6] = [
    (
        "compose.yaml",
        r#"services:
  web:
    build: web
    depends_on:
      api:
        condition: service_healthy
    ports: ["8080:80"]
  api:
    image: busybox:1.36.1-uclibc
    command: sh -c 'sleep 2; touch /ready; sleep 1000000'
    env_file: .env
    depends_on: [db]
    healthcheck:
      test: ["CMD", "test", "-f", "/ready"]
      interval: 1s
    stop_signal: KILL
  db:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    volumes: ["data:/data"]
    stop_signal: KILL
volumes:
  data:
"#,
    ),
    (".env.example", "# From the page of the shop.\nSECRET=\n"),
    (
        "web/Dockerfile",
        "FROM alpine:3.20.5\nRUN touch /made\nSTOPSIGNAL KILL\nCMD [\"sleep\", \"1000000\"]\n",
    ),
    ("web/package.json", "{ \"name\": \"web\" }\n"),
    ("web/package-lock.json", "{}\n"),
    (".gitignore", ".env\n"),
];

const CELLAR: [(&str, &str); 1] = [(
    "compose.yaml",
    r#"services:
  db:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    environment:
      POSTGRES_PASSWORD: ${DB_PASSWORD:?choose one}
    volumes: ["data:/data"]
    stop_signal: KILL
  api:
    image: busybox:1.36.1-uclibc
    command: sleep 1000000
    environment:
      DATABASE: db://me:${DB_PASSWORD}@db
      COLOR: ${COLOR}
    stop_signal: KILL
volumes:
  data:
"#,
)];

const BROKEN: [(&str, &str); 2] = [
    ("compose.yaml", "services:\n  web:\n    image: alpine:3.20.5\n    prots: [80]\n"),
    ("package.json", "{ \"name\": \"broken\" }\n"),
];

/// What the program writes, and when.
pub(crate) struct Clone {
    pub lines: Vec<(Duration, String)>,
    /// The files that are there after that.
    pub files: Vec<(&'static str, String)>,
    pub code: i32,
}

impl Clone {
    fn failed(text: String) -> Clone {
        let lines = ["Cloning into '.'...\n".into(), text].map(|line| (Duration::ZERO, line));
        Clone { lines: lines.into(), files: Vec::new(), code: 128 }
    }
}

/// `git clone [OPTIONS] -- ADDRESS .`, with the variables of the program.
pub(crate) fn clone(args: &[&str], variables: &[String]) -> Clone {
    let branch = args.iter().position(|arg| *arg == "--branch").and_then(|at| args.get(at + 1));
    let address = args.iter().position(|arg| *arg == "--").and_then(|at| args.get(at + 1));
    let address = address.copied().unwrap_or_default();
    let server = address.split_once("://").map_or(address, |(_, rest)| rest);
    let (host, path) = server.split_once('/').unwrap_or((server, ""));
    if host != "git.test" {
        return Clone::failed(format!(
            "fatal: unable to access '{address}/': Could not resolve host: {host}\n"
        ));
    }
    let name = path.trim_end_matches(".git").rsplit('/').next().unwrap_or_default();
    let is = |variable: &str| variables.iter().any(|other| other == variable);
    if name == "private" && !(is("GIT_USERNAME=me") && is("GIT_PASSWORD=secret")) {
        return Clone::failed(match variables.iter().any(|it| it.starts_with("GIT_USERNAME=")) {
            true => format!("fatal: Authentication failed for '{address}/'\n"),
            false => format!(
                "fatal: could not read Username for 'https://{host}': terminal prompts disabled\n"
            ),
        });
    }
    if !["shop", "empty", "private", "slow", "app", "cellar", "broken", "placed"].contains(&name) {
        return Clone::failed(format!(
            "remote: Repository not found.\nfatal: repository '{address}/' not found\n"
        ));
    }
    let branch = branch.copied().unwrap_or("main");
    if !["main", "dev"].contains(&branch) {
        return Clone::failed(format!(
            "warning: Could not find remote branch {branch} to clone.\n\
             fatal: Remote branch {branch} not found in upstream origin\n"
        ));
    }
    let pause = Duration::from_secs(if name == "slow" { 20 } else { 0 });
    let lines = [
        "Cloning into '.'...\n",
        "remote: Enumerating objects: 4, done.\n",
        "Receiving objects:  25% (1/4)\r",
        "Receiving objects:  50% (2/4)\rReceiving objects: 100% (4/4), done.\n",
    ];
    let mut files = vec![
        (".git/HEAD", format!("ref: refs/heads/{branch}\n")),
        (".git/config", format!("[remote \"origin\"]\n\turl = {address}\n")),
        ("README.md", format!("# {name}\n")),
    ];
    match name {
        "empty" => {}
        "app" => files.extend(APP.map(|(path, text)| (path, text.into()))),
        "cellar" => files.extend(CELLAR.map(|(path, text)| (path, text.into()))),
        "broken" => files.extend(BROKEN.map(|(path, text)| (path, text.into()))),
        "placed" => files.push((
            ".devcontainer.json",
            "{ \"image\": \"alpine:3.20.5\", \"workspaceFolder\": \"/src/placed\" }\n".into(),
        )),
        _ => files.push(("package.json", "{ \"name\": \"shop\" }\n".into())),
    }
    Clone { lines: lines.map(|line| (pause, line.into())).into(), files, code: 0 }
}
