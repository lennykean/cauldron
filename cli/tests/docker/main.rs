//! Runs command lines and compares all that happens with what Docker's own client did: the output,
//! the exit code, and the requests to the engine.
//!
//! The command lines are in `cases`. What Docker's client did with them and a real Docker is in
//! `recordings`, so that the tests need neither of the two. To record again after a change:
//!
//!     CAULDRON_RECORD=tcp://127.0.0.1:2375 cargo test --test docker volumes -- --test-threads=1
//!
//! With `CAULDRON_NEW=1` as well, it only records lines that are not recorded yet. That is enough
//! for lines that need nothing from the ones before them. For `projects`, `tests/wci` has to be
//! built, and with `CAULDRON_WCI=1` it only records what wci does, and keeps Docker Compose's part.
//!
//! With `CAULDRON_LIVE` instead, `cauldron` itself talks to a real Docker. All of this removes
//! everything from that Docker first, so it has to be one of its own: a container of the image
//! `docker:dind`.

mod case;
mod compare;
mod exchange;
mod own;
mod relay;
mod replay;
mod run;
mod socket;

use case::Case;
use exchange::Step;
use run::{Folder, Outcome};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Docker's client, which is only used to record.
const JUDGE: &str = "/opt/homebrew/bin/docker";

macro_rules! scenarios {
    ($($name:ident)*) => { $( #[test] fn $name() { scenario(stringify!($name)); } )* };
}

scenarios! { volumes networks images create containers files running wrong help completion build buildx projects contexts }

/// The one with Compose projects. Docker Compose runs them itself, and our command only shows what
/// wci does. So its output is compared with the one of Docker Compose, and the engine's side of the
/// recording is wci, which did the same with the same Docker.
const PROJECTS: &str = "projects";

/// Only one at a time can use a real Docker.
static DOCKER: Mutex<()> = Mutex::new(());

fn scenario(name: &str) {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/docker");
    let text = std::fs::read_to_string(folder.join(format!("cases/{name}.txt"))).unwrap();
    let cases = case::read(&text);
    let path = folder.join(format!("recordings/{name}.json"));
    let mut recorded = read(&path);
    // The same line can be in a file several times.
    let mut take = |line: &str| {
        let at = recorded.iter().position(|step| step.line == line)?;
        Some(recorded.remove(at))
    };
    if let Ok(host) = std::env::var("CAULDRON_RECORD") {
        let _one = DOCKER.lock();
        let is_on = |name: &str| std::env::var_os(name).is_some();
        let keep = is_on("CAULDRON_NEW") || is_on("CAULDRON_WCI");
        let old: Vec<_> = cases.iter().map(|case| take(&case.line).filter(|_| keep)).collect();
        let lines = cases.iter().zip(&old).filter(|(_, step)| step.is_none());
        let mut lines: Vec<&Case> = lines.map(|(case, _)| case).collect();
        let mut new = play(&lines, Path::new(JUDGE), &host).into_iter();
        let mut steps: Vec<_> =
            old.into_iter().filter_map(|step| step.or_else(|| new.next())).collect();
        if name == PROJECTS {
            if is_on("CAULDRON_WCI") {
                lines = cases.iter().collect();
            }
            let wci = run::Wci::start(&host);
            let ours = play(&lines, Path::new(env!("CARGO_BIN_EXE_cauldron")), &wci.address);
            for (case, step) in cases.iter().zip(&mut steps) {
                let Some(at) = lines.iter().position(|line| std::ptr::eq(*line, case)) else {
                    continue;
                };
                step.exchanges = ours[at].exchanges.clone();
            }
        }
        write(&path, &steps);
        return;
    }
    let ours = &ours();
    let mut problems = Vec::new();
    if let Ok(host) = std::env::var("CAULDRON_LIVE") {
        let _one = DOCKER.lock();
        let lines: Vec<&Case> = cases.iter().collect();
        for (case, step) in cases.iter().zip(play(&lines, ours, &host)) {
            let Some(expected) = take(&step.line) else { continue };
            problems.extend(compare::live(case, &expected, &step));
        }
    } else {
        let folder = Folder::new(ours);
        for case in &cases {
            problems.extend(match take(&case.line) {
                Some(step) => replay(case, &step, &folder, name == PROJECTS),
                None => Some(format!("{}\n  is not recorded yet", case.line)),
            });
        }
    }
    report(&problems, cases.len());
}

/// What only Cauldron has.
#[test]
fn own() {
    let cases = own::read(include_str!("cases/own.txt"));
    let folder = Folder::new(&ours());
    let problems: Vec<_> =
        cases.iter().filter_map(|(case, step)| replay(case, step, &folder, false)).collect();
    report(&problems, cases.len());
}

/// On a terminal, a log line during `cauldron open` goes above the progress block, and later
/// percent updates stay on one line instead of printing a new line for each percent.
#[test]
fn open_keeps_progress_on_one_line() {
    let script = concat!(
        "@terminal 24 80\n",
        "$ cauldron open acme/shop\n",
        "> GET /cauldron/v1/environments\n",
        "< 200 []\n",
        "> POST /cauldron/v1/environments/create {\"name\": null, \"from\": {\"git\": \"acme/shop\"}, \"configuration\": null, \"service\": null, \"login\": null}\n",
        "< 200 {\"time\": 1, \"type\": \"operation\", \"id\": \"a1\", \"command\": \"create\", \"project\": \"shop\"}\n",
        "<+ {\"time\": 1, \"type\": \"step\", \"step\": \"files\", \"status\": \"working\", \"text\": \"Downloading shop\", \"current\": 1, \"total\": 10}\n",
        "<+ {\"time\": 1, \"type\": \"log\", \"name\": \"git\", \"stream\": \"stderr\", \"text\": \"Cloning into 'shop'...\"}\n",
        "<+ {\"time\": 1, \"type\": \"step\", \"step\": \"files\", \"status\": \"working\", \"text\": \"Downloading shop\", \"current\": 2, \"total\": 10}\n",
        "<+ {\"time\": 1, \"type\": \"step\", \"step\": \"files\", \"status\": \"working\", \"text\": \"Downloading shop\", \"current\": 5, \"total\": 10}\n",
        "<+ {\"time\": 1, \"type\": \"step\", \"step\": \"files\", \"status\": \"done\", \"text\": \"Downloading shop\", \"current\": 10, \"total\": 10}\n",
        "<+ {\"time\": 1, \"type\": \"environment\", \"environment\": {\"name\": \"shop\", \"container\": \"c1\", \"state\": \"running\", \"folder\": \"/workspaces/shop\"}}\n",
        "> GET /containers/c1/json\n",
        "< 200 {\"Id\": \"c1\", \"State\": {\"Running\": true}, \"Config\": {\"Tty\": false}}\n",
        "> POST /containers/c1/exec {\"Tty\": true, \"ConsoleSize\": [24, 80], \"AttachStdin\": true, \"AttachStderr\": true, \"AttachStdout\": true, \"WorkingDir\": \"/workspaces/shop\", \"Cmd\": [\"sh\", \"-c\", \"command -v bash > /dev/null && exec bash; exec sh\"]}\n",
        "< 201 {\"Id\": \"e1\"}\n",
        ">> POST /exec/e1/start\n",
        "< 101 hello\n",
        "> POST /exec/e1/resize?h=24&w=80\n",
        "< 200\n",
        "> GET /exec/e1/json\n",
        "< 200 {\"ID\": \"e1\", \"Running\": false, \"ExitCode\": 0}\n",
    );
    let (case, step) = own::read(script).pop().unwrap();
    let folder = Folder::new(&ours());
    let server = replay::Server::start(&step.exchanges, false, folder.path(), None);
    let outcome = run::run(&case, &folder, &server.address, 20);
    assert_eq!(server.end(), Vec::<String>::new());
    assert_eq!(outcome.code, 0, "stderr: {}\nstdout: {:?}", outcome.err, outcome.out);
    let lines = screen(&outcome.out);
    let shown = lines.join("\n");
    let log_index = lines
        .iter()
        .position(|line| line.contains("Cloning into 'shop'..."))
        .unwrap_or_else(|| panic!("missing git log on screen:\n{shown}"));
    let progress_lines: Vec<_> =
        lines.iter().enumerate().filter(|(_, line)| line.contains("Downloading shop")).collect();
    assert_eq!(
        progress_lines.len(),
        1,
        "expected one progress line on screen, got {}:\n{shown}",
        progress_lines.len()
    );
    assert!(log_index < progress_lines[0].0, "log should stay above the progress block:\n{shown}");
    assert!(progress_lines[0].1.contains("100%"), "screen:\n{shown}");
}

/// Renders the ANSI sequences that `Canvas` and `Printer` emit onto a plain-text screen.
fn screen(raw: &str) -> Vec<String> {
    let mut lines: Vec<String> = vec![String::new()];
    let mut row = 0usize;
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\x1b' => {
                if chars.peek() == Some(&'[') {
                    chars.next();
                    let mut params = String::new();
                    let mut final_byte = '\0';
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            final_byte = next;
                            break;
                        }
                        params.push(next);
                    }
                    match final_byte {
                        'A' => {
                            let n = params.parse::<usize>().unwrap_or(1).max(1);
                            row = row.saturating_sub(n);
                        }
                        'G' => {}
                        'K' if row < lines.len() => lines[row].clear(),
                        'J' if row < lines.len() => {
                            lines.truncate(row + 1);
                            lines[row].clear();
                        }
                        _ => {}
                    }
                }
            }
            '\r' => {}
            '\n' => {
                row += 1;
                if row >= lines.len() {
                    lines.push(String::new());
                }
            }
            ch => {
                while row >= lines.len() {
                    lines.push(String::new());
                }
                lines[row].push(ch);
            }
        }
    }
    lines.into_iter().filter(|line| !line.trim().is_empty()).collect()
}

/// The program that this compares: the one that Cargo has built for this PC, or the one that
/// `tests/on-wosix.sh` has built.
fn ours() -> PathBuf {
    std::env::var("CAULDRON_PROGRAM").unwrap_or(env!("CARGO_BIN_EXE_cauldron").into()).into()
}

fn report(problems: &[String], cases: usize) {
    let count = problems.len();
    assert!(count == 0, "{count} of {cases} differ:\n\n{}", problems.join("\n\n"));
}

/// Runs a line with the engine's side of a recording. Returns what is different. If that side is from
/// another run than the output, all IDs and times are different.
fn replay(case: &Case, step: &Step, folder: &Folder, from_another_run: bool) -> Option<String> {
    let has_input = !case.input.is_empty() || !case.typing.is_empty();
    let socket = folder.socket(case);
    let server =
        replay::Server::start(&step.exchanges, has_input, folder.path(), socket.as_deref());
    // A program in a container has another name for this PC.
    let address = match std::env::var("CAULDRON_PC") {
        Ok(name) => server.address.replace("127.0.0.1", &name),
        Err(_) => server.address.clone(),
    };
    let mut outcome = run::run(case, folder, &address, 20);
    for text in [&mut outcome.out, &mut outcome.err] {
        *text = compare::without_place(text, &address, folder.path());
    }
    compare::recorded(case, step, &outcome, server.end(), from_another_run)
}

/// Runs all the lines with a real Docker, and writes down what the client says to it.
fn play(cases: &[&Case], program: &Path, host: &str) -> Vec<Step> {
    let folder = Folder::new(program);
    run::reset(&folder, host);
    let mut steps = Vec::new();
    for case in cases {
        let relay = relay::Relay::start(host, folder.socket(case).as_deref());
        let Outcome { code, out, err } = run::run(case, &folder, &relay.address, 400);
        let mut exchanges = relay.end();
        if case.early {
            exchanges.clear();
        }
        eprintln!("{code:3} {}", case.line);
        let (line, folder) = (case.line.clone(), folder.path());
        for exchange in &mut exchanges {
            normalize_exchange(exchange, folder);
        }
        // Docker's client sometimes says that it has closed a pipe before all was in it.
        let clean = |text: String| {
            let lines = text.split_inclusive('\n').filter(|line| !line.contains("on closed pipe"));
            compare::without_place(&lines.collect::<String>(), &relay.address, folder)
        };
        steps.push(Step { line, code, out: clean(out), err: clean(err), exchanges });
    }
    run::reset(&folder, host);
    steps
}

fn normalize_exchange(exchange: &mut exchange::Exchange, folder: &Path) {
    exchange.request.change_body(|text| compare::without_place(text, "", folder));
    if exchange.request.target.contains(" /cauldron/") {
        for piece in &mut exchange.answer {
            let text = String::from_utf8_lossy(&piece.data);
            piece.data = compare::without_place(&text, "", folder).into();
        }
        return;
    }

    // Docker includes byte counts. Keep the framing and the timing of each read intact.
    let mut bytes = exchange.answer.iter().flat_map(|piece| &piece.data).copied();
    let mut head = Vec::new();
    for byte in bytes.by_ref() {
        head.push(byte);
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let headers = String::from_utf8_lossy(&head).to_ascii_lowercase();
    if !headers.lines().any(|line| line.starts_with("content-type: application/json")) {
        return;
    }

    // A folder name can span both HTTP chunks and reads of the socket.
    let mut wire: Vec<_> = bytes.collect();
    let ranges = if headers.lines().any(|line| line == "transfer-encoding: chunked") {
        relay::chunks(&wire, true)
    } else {
        vec![0..wire.len()]
    };
    let mut body: Vec<_> = ranges.iter().flat_map(|range| &wire[range.clone()]).copied().collect();
    // A recording can end partway through a UTF-8 character.
    let root = folder.as_os_str().as_encoded_bytes();
    let place = format!("{:0<width$}", "/place-", width = root.len());
    let mut changed = false;
    for start in 0..body.len() {
        let rest = &mut body[start..];
        if rest.starts_with(root) && matches!(rest.get(root.len()), None | Some(b'/' | b'"')) {
            rest[..root.len()].copy_from_slice(place.as_bytes());
            changed = true;
        }
    }
    if !changed {
        return;
    }
    let mut rest = &body[..];
    for range in ranges {
        let (part, next) = rest.split_at(range.len());
        wire[range].copy_from_slice(part);
        rest = next;
    }
    let data = exchange.answer.iter_mut().flat_map(|piece| &mut piece.data);
    for (byte, clean) in data.skip(head.len()).zip(wire) {
        *byte = clean;
    }
}

#[test]
fn folder_in_docker_json() {
    let folder = Path::new("/sample/temporary");
    let body = r#"{"dir":"/sample/temporary","file":"/sample/temporary/work/é","other":"/sample/temporary2/work"}"#;
    let expected = r#"{"dir":"/place-0000000000","file":"/place-0000000000/work/é","other":"/sample/temporary2/work"}"#;
    let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json";
    let response =
        |text: &str| format!("{head}\r\nContent-Length: {}\r\n\r\n{text}", text.len()).into_bytes();
    let mut exchange = exchange::Exchange::default();
    exchange.answer.push(exchange::Piece { data: response(body), ..Default::default() });
    normalize_exchange(&mut exchange, folder);
    assert_eq!(exchange.answer[0].data, response(expected));
}

#[test]
fn folder_in_docker_chunks() {
    let head =
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
    let chunk = |text: &str| format!("{:x}\r\n{text}\r\n", text.len());
    let pieces = |left: &str, right: &str| {
        let response = format!("{head}{}{}0\r\n\r\n", chunk(left), chunk(right));
        let (first, last) = response.split_at(head.len() + 17);
        vec![
            exchange::Piece { data: first.as_bytes().into(), ..Default::default() },
            exchange::Piece { data: last.as_bytes().into(), requests: 2, ..Default::default() },
        ]
    };
    let mut exchange = exchange::Exchange::default();
    exchange.answer = pieces(r#"{"file":"/sample/te"#, r#"mporary/work/é"}"#);
    normalize_exchange(&mut exchange, Path::new("/sample/temporary"));
    assert_eq!(exchange.answer, pieces(r#"{"file":"/place-000"#, r#"0000000/work/é"}"#));
}

#[test]
fn folder_in_docker_partial_chunk() {
    let head =
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
    let response = |folder: &str| {
        let mut data =
            format!("{head}9\r\n{{\"file\":\"\r\n40\r\n{folder}/work\",\"next\":\"").into_bytes();
        data.push(0xc3);
        data
    };
    let data = response("/sample/temporary");
    assert_eq!(relay::unchunk(&data[head.len()..]), b"{\"file\":\"");
    let mut exchange = exchange::Exchange::default();
    exchange.answer.push(exchange::Piece { data, ..Default::default() });
    normalize_exchange(&mut exchange, Path::new("/sample/temporary"));
    assert_eq!(exchange.answer[0].data, response("/place-0000000000"));
}

#[test]
fn folder_in_docker_stream() {
    let data = b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n/sample/temporary/work\xff";
    let mut exchange = exchange::Exchange::default();
    exchange.answer.push(exchange::Piece { data: data.to_vec(), ..Default::default() });
    normalize_exchange(&mut exchange, Path::new("/sample/temporary"));
    assert_eq!(exchange.answer[0].data, data);
}

fn read(path: &PathBuf) -> Vec<Step> {
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    let recording: Value = serde_json::from_str(&text).unwrap();
    recording["steps"].as_array().unwrap().iter().map(Step::from_json).collect()
}

fn write(path: &PathBuf, steps: &[Step]) {
    let version = std::process::Command::new(JUDGE).arg("--version").output().unwrap().stdout;
    let steps: Vec<Value> = steps.iter().map(Step::to_json).collect();
    let recording = json!({
        "client": String::from_utf8_lossy(&version).trim(),
        "steps": steps,
    });
    std::fs::write(path, serde_json::to_string_pretty(&recording).unwrap() + "\n").unwrap();
}
