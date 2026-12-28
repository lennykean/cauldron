//! What only Cauldron has. There is nobody to compare it with, so the answers of the engine and the
//! output are written by hand in `cases/own.txt`:
//!
//!     $ cauldron moment-save lunch               a command line, after the settings from case.rs
//!     > POST /cauldron/v1/state/moments {...}    a request that it has to make, with its body
//!     >: x-registry-auth e30=                    one of its headers
//!     >> POST /exec/1f3c/start                   the same for the streams of a program, without a body
//!     < 101 hello                                the program writes a line to its terminal
//!     < 200 {...}                                the answer: the status and the body
//!     <: x-cauldron-warnings []                  one of its headers
//!     <+ {...}                                   one more line of that body
//!     <~ {...}                                   the same, but it comes a little later
//!     <4s 200 {...}                              an answer that takes 4 seconds
//!     < nothing                                  the engine closes the connection without an answer
//!     | 1f3c                                     a line of the output
//!     |- Are you sure? [y/N]                     the same without its end, but with a space
//!     ! No such moment: 1f3c                     a line of the errors
//!     = 1                                        the exit code, if it is not 0
//!
//! `NOW-5000` is a number: 5 seconds ago, in milliseconds since 1970.

use crate::case::{self, Case};
use crate::exchange::{Exchange, Piece, Request, Step};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn read(text: &str) -> Vec<(Case, Step)> {
    let mut cases = Vec::new();
    // The settings also have an effect on later lines, so they are read again for each one.
    let mut settings = String::new();
    for line in text.lines().filter(|line| !line.is_empty() && !line.starts_with('#')) {
        if line.starts_with('@') {
            settings += &format!("{line}\n");
            continue;
        }
        let (sign, rest) = line.split_once(' ').unwrap_or((line, ""));
        if sign == "$" {
            settings += &format!("{rest}\n");
            let case = case::read(&settings).pop().unwrap();
            let step = Step {
                line: rest.into(),
                code: 0,
                out: String::new(),
                err: String::new(),
                exchanges: Vec::new(),
            };
            cases.push((case, step));
            continue;
        }
        let (case, step) = cases.last_mut().expect("a command line comes first");
        // A terminal wants both signs at the end of a line.
        let end = if case.terminal.is_some() { "\r\n" } else { "\n" };
        let count = step.exchanges.len();
        let mut last = step.exchanges.last_mut();
        match sign {
            ">" | ">>" => {
                let mut request = request(rest);
                if sign == ">>" {
                    request.is_upgraded = true;
                    request.headers.insert("upgrade".into(), "tcp".into());
                }
                step.exchanges.push(Exchange { request, ..Exchange::default() });
            }
            ">:" => {
                let (name, value) = rest.split_once(' ').unwrap();
                last.as_mut().unwrap().request.headers.insert(name.into(), value.into());
            }
            "<" => last.as_mut().unwrap().answer.push(answer(rest, count)),
            "<4s" => {
                let piece = Piece { busy: 4, ..answer(rest, count) };
                last.as_mut().unwrap().answer.push(piece);
            }
            "<:" => {
                let (name, value) = rest.split_once(' ').unwrap();
                let data = &mut last.as_mut().unwrap().answer.last_mut().unwrap().data;
                let line = data.iter().position(|byte| *byte == b'\n').unwrap() + 1;
                data.splice(line..line, format!("{name}: {value}\r\n").into_bytes());
            }
            "<+" => {
                let data = &mut last.as_mut().unwrap().answer.last_mut().unwrap().data;
                data.extend(format!("{}\n", with_times(rest)).as_bytes());
            }
            "<~" => {
                let data = format!("{}\n", with_times(rest)).into_bytes();
                let later = Piece { requests: count, paused: true, data, ..Piece::default() };
                last.as_mut().unwrap().answer.push(later);
            }
            "|" => step.out += &format!("{rest}{end}"),
            "|-" => step.out += &format!("{rest} "),
            "!" => step.err += &format!("{rest}\n"),
            "=" => step.code = rest.parse().unwrap(),
            _ => panic!("cannot read: {line}"),
        }
    }
    cases
}

/// `POST /cauldron/v1/state {"automatic": false}`
fn request(text: &str) -> Request {
    let mut words = text.splitn(3, ' ');
    let mut word = || words.next().unwrap_or_default();
    let mut request = Request::from_head(&format!("{} {} HTTP/1.1", word(), word()));
    match word() {
        "" => {}
        body => {
            request.set_body(body.as_bytes());
            let kind = if request.body.get("bytes").is_some() { "octet-stream" } else { "json" };
            request.headers.insert("content-type".into(), format!("application/{kind}"));
        }
    }
    request
}

/// `requests` is how many requests come before this answer.
fn answer(text: &str, requests: usize) -> Piece {
    let (status, body) = text.split_once(' ').unwrap_or((text, ""));
    let data = match status {
        "nothing" => String::new(),
        "101" => format!("HTTP/1.1 101 UPGRADED\r\n\r\n{body}\r\n"),
        status => {
            let kind = if body.starts_with(['{', '[']) { "application/json" } else { "text/plain" };
            format!(
                "HTTP/1.1 {status} Status\r\nConnection: close\r\nContent-Type: {kind}\r\n\r\n{}\n",
                with_times(body)
            )
        }
    };
    Piece { requests, data: data.into(), ..Piece::default() }
}

fn with_times(text: &str) -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    let mut parts = text.split("NOW-");
    let mut out = parts.next().unwrap().to_owned();
    for part in parts {
        let end = part.find(|c: char| !c.is_ascii_digit()).unwrap_or(part.len());
        out += &format!("{}{}", now - part[..end].parse::<u128>().unwrap(), &part[end..]);
    }
    out
}
