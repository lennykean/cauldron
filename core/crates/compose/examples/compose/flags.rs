//! From the command line of Docker Compose to the request that does the same. The fields have the
//! names of the flags, and wci refuses the ones that it does not know.

use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::io::Read;

pub struct Call {
    pub command: String,
    pub body: Value,
}

const TEXTS: &[&str] = &[
    "entrypoint",
    "exit-code-from",
    "format",
    "hash",
    "name",
    "policy",
    "protocol",
    "pull",
    "rmi",
    "signal",
    "since",
    "until",
    "user",
    "workdir",
];
const NUMBERS: &[&str] = &["index", "tail", "timeout", "wait-timeout"];
const LISTS: &[&str] = &[
    "attach",
    "build-arg",
    "cap-add",
    "cap-drop",
    "env",
    "env-from-file",
    "label",
    "no-attach",
    "publish",
];

/// What only a terminal needs.
const IGNORED: &[&str] = &["menu", "no-tty", "no-TTY", "quiet", "no-log-prefix", "no-color"];

/// What the short flags mean. Some mean something else for one command.
fn long<'a>(command: &str, flag: &'a str) -> &'a str {
    match (command, flag) {
        ("run", "v") => "volume",
        ("rm", "s") => "stop",
        ("rm", "f") => "force",
        ("run" | "exec", "e") => "env",
        ("run", "l") => "label",
        ("run", "p") => "publish",
        ("run" | "exec", "w") => "workdir",
        ("run", "P") => "service-ports",
        ("run" | "exec", "T") => "no-tty",
        ("run" | "exec", "u") => "user",
        ("logs", "f") => "follow",
        ("logs", "t") => "timestamps",
        ("logs", "n") => "tail",
        (_, "a") => "all",
        (_, "d") => "detach",
        (_, "s") => "signal",
        (_, "t") => "timeout",
        (_, "V") => "renew-anon-volumes",
        (_, "v") => "volumes",
        (_, "w") => "watch",
        (_, "y") => "yes",
        (_, flag) => flag,
    }
}

fn field(flag: &str) -> String {
    let mut parts = flag.split('-');
    let mut name = parts.next().unwrap_or_default().to_string();
    for part in parts {
        let (first, rest) = part.split_at(1);
        name += &first.to_uppercase();
        name += rest;
    }
    name
}

pub fn read(arguments: impl Iterator<Item = String>) -> Call {
    let mut arguments = arguments.collect::<Vec<_>>().into_iter();
    let environment: BTreeMap<String, String> = std::env::vars().collect();
    let folder = std::env::current_dir().expect("there is a current folder");
    let mut project = json!({"folder": folder.to_string_lossy(), "environment": environment});
    let mut lists: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    let command = loop {
        let argument = arguments.next().expect("there is a command");
        let mut value = || arguments.next().expect("the flag has a value");
        match argument.as_str() {
            "-f" | "--file" => lists.entry("files").or_default().push(value()),
            "--env-file" => lists.entry("envFiles").or_default().push(value()),
            "--profile" => lists.entry("profiles").or_default().push(value()),
            "-p" | "--project-name" => project["name"] = value().into(),
            "--project-directory" => project["directory"] = value().into(),
            "--all-resources" => project["allResources"] = true.into(),
            "--compatibility" => project["compatibility"] = true.into(),
            // They change how it looks.
            "--verbose" => {}
            "--ansi" | "--progress" => drop(value()),
            _ if argument.starts_with("--ansi=") || argument.starts_with("--progress=") => {}
            _ if argument.starts_with('-') => panic!("unknown flag {argument}"),
            _ => break argument,
        }
    };
    if lists.get("files").is_some_and(|files| files.iter().any(|file| file == "-")) {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text).expect("the input is text");
        project["contents"] = json!({"-": text});
    }
    for (name, list) in lists {
        project[name] = list.into();
    }
    let mut body = Map::from_iter([("project".to_string(), project)]);
    let mut names = Vec::new();
    // What follows the service of these two belongs to the program.
    let has_program = matches!(command.as_str(), "run" | "exec");
    while let Some(argument) = arguments.next() {
        if !argument.starts_with('-') || argument == "-" {
            names.push(argument);
            if has_program {
                break;
            }
            continue;
        }
        let (flag, own) = match argument.split_once('=') {
            Some((flag, value)) => (flag.to_string(), Some(value.to_string())),
            None => (argument, None),
        };
        let flag = long(&command, flag.trim_start_matches('-'));
        // `rm` only asks in a terminal.
        if IGNORED.contains(&flag) || command == "rm" && flag == "force" {
            continue;
        }
        let mut value = || own.clone().or_else(|| arguments.next()).expect("the flag has a value");
        let is_list = LISTS.contains(&flag) || flag == "volume" && command == "run";
        if flag == "scale" {
            add_scale(&mut body, &value());
        } else if TEXTS.contains(&flag) {
            body.insert(field(flag), value().into());
        } else if NUMBERS.contains(&flag) {
            let number: i64 = value().parse().expect("this is a number");
            body.insert(field(flag), number.into());
        } else if is_list {
            let list = body.entry(field(flag)).or_insert_with(|| json!([]));
            list.as_array_mut().expect("this is a list").push(value().into());
        } else if command == "config" && ONLY.contains(&flag) {
            body.insert("only".into(), flag.into());
        } else {
            body.insert(field(flag), (own.as_deref() != Some("false")).into());
        }
    }
    let rest: Vec<String> = arguments.collect();
    match command.as_str() {
        "scale" => names.iter().for_each(|name| add_scale(&mut body, name)),
        "port" => {
            body.insert("service".into(), names[0].clone().into());
            body.insert("port".into(), names[1].parse::<u16>().expect("this is a port").into());
        }
        "run" | "exec" => {
            body.insert("service".into(), names[0].clone().into());
            body.insert("command".into(), rest.into());
            // As if the output went to a file.
            body.insert("tty".into(), false.into());
        }
        "ls" => {}
        _ => {
            body.insert("services".into(), names.into());
        }
    }
    Call { command, body: body.into() }
}

const ONLY: &[&str] = &[
    "environment",
    "images",
    "models",
    "networks",
    "profiles",
    "services",
    "variables",
    "volumes",
];

/// `web=3`
fn add_scale(body: &mut Map<String, Value>, text: &str) {
    let (name, count) = text.split_once('=').expect("this is SERVICE=NUMBER");
    let count: i64 = count.parse().expect("this is a number");
    body.entry("scale").or_insert_with(|| json!({}))[name] = count.into();
}
