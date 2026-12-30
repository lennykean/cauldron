//! What a client says to the engine, and what the engine answers.

use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

/// One command line and all that has happened.
pub struct Step {
    pub line: String,
    pub code: i32,
    pub out: String,
    pub err: String,
    pub exchanges: Vec<Exchange>,
}

#[derive(Clone, Debug, Default)]
pub struct Exchange {
    pub request: Request,
    /// The answer with its headers, in pieces.
    pub answer: Vec<Piece>,
    /// The client did not wait for the end.
    pub left: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Request {
    /// `GET /containers/json`, without the version.
    pub target: String,
    pub query: BTreeMap<String, Vec<String>>,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
    /// The connection is for the streams of a program.
    pub is_upgraded: bool,
}

/// A part of an answer, and what the client had done before the engine sent it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Piece {
    /// How many requests the client had made.
    pub requests: usize,
    /// How much it had sent to the program.
    pub input: usize,
    /// Whether it had ended the input of the program.
    pub closed: bool,
    /// Nothing came for a while.
    pub paused: bool,
    /// The engine was busy for so many seconds. Only cases that are written by hand have it.
    pub busy: u64,
    pub data: Vec<u8>,
}

/// Headers that make a difference. All others are the same for each request.
const HEADERS: &[&str] = &["content-type", "x-registry-auth", "x-registry-config", "upgrade"];

impl Request {
    /// Reads the head of a request, up to the empty line.
    pub fn from_head(head: &str) -> Request {
        let mut lines = head.split("\r\n");
        let mut words = lines.next().unwrap_or_default().split(' ');
        let (method, address) =
            (words.next().unwrap_or_default(), words.next().unwrap_or_default());
        let (path, query) = address.split_once('?').unwrap_or((address, ""));
        let mut request =
            Request { target: format!("{method} {}", without_version(path)), ..Request::default() };
        for pair in query.split('&').filter(|pair| !pair.is_empty()) {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            request.query.entry(decode(name)).or_default().push(decode(value));
        }
        for line in lines {
            let Some((name, value)) = line.split_once(": ") else { continue };
            let name = name.to_lowercase();
            if HEADERS.contains(&name.as_str()) {
                request.is_upgraded |= name == "upgrade";
                request.headers.insert(name, value.into());
            }
        }
        request
    }

    pub fn set_body(&mut self, body: &[u8]) {
        self.body = if body.is_empty() {
            Value::Null
        } else if let Ok(json) = serde_json::from_slice(body) {
            json
        } else if let Some(names) = tar_entries(body) {
            json!({ "tar": names })
        } else {
            json!({ "bytes": body.len() })
        };
    }

    /// Without what makes no difference for the engine, to compare it.
    pub fn plain(&self) -> Request {
        let mut request = self.clone();
        request.body = without_defaults(&self.body);
        if let Some(Value::Array(variables)) = request.body.get_mut("Env") {
            *variables = effective(variables);
        }
        // For projects, the command sends all variables. These are other ones in each run.
        let variables = request.body.pointer_mut("/project/environment");
        if let Some(Value::Object(variables)) = variables {
            variables.retain(|name, _| !OF_THE_SHELL.contains(&name.as_str()));
        }
        if self.body.is_null() {
            request.headers.remove("content-type");
        }
        // A Dockerfile from somewhere else gets a name that nobody has.
        let files = request.body.pointer_mut("/tar").and_then(Value::as_array_mut);
        for file in files.into_iter().flatten() {
            let file_or_link = without_link_mode(file.as_str().unwrap_or_default());
            *file = without_random_name(&file_or_link).into();
        }
        for name in request.query.get_mut("dockerfile").into_iter().flatten() {
            *name = without_random_name(name);
        }
        for name in ["since", "until"] {
            for value in request.query.get_mut(name).into_iter().flatten() {
                // `--since 1h` means another time whenever it is asked.
                if value.parse::<f64>().is_ok_and(|seconds| seconds > 1.7e9) {
                    *value = "RECENTLY".into();
                }
            }
        }
        request
    }

    /// Changes all texts in the body, for example to remove the names of folders.
    pub fn change_body(&mut self, change: impl Fn(&str) -> String) {
        self.body = serde_json::from_str(&change(&self.body.to_string())).unwrap();
    }

    fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("target".into(), self.target.clone().into());
        if !self.query.is_empty() {
            object.insert("query".into(), json!(self.query));
        }
        if !self.headers.is_empty() {
            object.insert("headers".into(), json!(self.headers));
        }
        if !self.body.is_null() {
            object.insert("body".into(), self.body.clone());
        }
        object.into()
    }

    fn from_json(json: &Value) -> Request {
        let read = |name: &str| json.get(name).cloned().unwrap_or(json!({}));
        let headers: BTreeMap<String, String> = serde_json::from_value(read("headers")).unwrap();
        Request {
            target: json["target"].as_str().unwrap().into(),
            query: serde_json::from_value(read("query")).unwrap(),
            is_upgraded: headers.contains_key("upgrade"),
            headers,
            body: json.get("body").cloned().unwrap_or_default(),
        }
    }
}

impl Step {
    pub fn to_json(&self) -> Value {
        let exchanges: Vec<Value> = self
            .exchanges
            .iter()
            .map(|exchange| {
                let answer: Vec<Value> = exchange.answer.iter().map(Piece::to_json).collect();
                let mut json = json!({ "request": exchange.request.to_json(), "answer": answer });
                if exchange.left {
                    json["left"] = true.into();
                }
                json
            })
            .collect();
        json!({
            "line": self.line,
            "code": self.code,
            "out": self.out.split_inclusive('\n').collect::<Vec<_>>(),
            "err": self.err.split_inclusive('\n').collect::<Vec<_>>(),
            "exchanges": exchanges,
        })
    }

    pub fn from_json(json: &Value) -> Step {
        let text = |name: &str| {
            json[name].as_array().unwrap().iter().map(|line| line.as_str().unwrap()).collect()
        };
        let exchanges = json["exchanges"].as_array().unwrap().iter();
        Step {
            line: json["line"].as_str().unwrap().into(),
            code: json["code"].as_i64().unwrap() as i32,
            out: text("out"),
            err: text("err"),
            exchanges: exchanges
                .map(|exchange| Exchange {
                    request: Request::from_json(&exchange["request"]),
                    answer: exchange["answer"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(Piece::from_json)
                        .collect(),
                    left: exchange.get("left").is_some(),
                })
                .collect(),
        }
    }
}

impl Piece {
    fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("requests".into(), self.requests.into());
        if self.input > 0 {
            object.insert("input".into(), self.input.into());
        }
        for (name, is_set) in [("closed", self.closed), ("paused", self.paused)] {
            if is_set {
                object.insert(name.into(), true.into());
            }
        }
        match std::str::from_utf8(&self.data) {
            Ok(text) if !text.contains('\0') => object.insert("text".into(), text.into()),
            _ => object.insert("parts".into(), parts(&self.data)),
        };
        object.into()
    }

    fn from_json(json: &Value) -> Piece {
        let data = match json.get("text") {
            Some(text) => text.as_str().unwrap().into(),
            None => json["parts"].as_array().unwrap().iter().flat_map(part).collect(),
        };
        Piece {
            requests: json["requests"].as_u64().unwrap() as usize,
            input: json.get("input").map_or(0, |input| input.as_u64().unwrap() as usize),
            closed: json.get("closed").is_some(),
            paused: json.get("paused").is_some(),
            busy: 0,
            data,
        }
    }
}

/// `2 755 0 link target`: the mode of a symbolic link says nothing. It is always 777 on Linux, and 755
/// on macOS.
fn without_link_mode(entry: &str) -> String {
    match entry.strip_prefix("2 ").and_then(|rest| rest.split_once(' ')) {
        Some((_, rest)) => format!("2 {rest}"),
        None => entry.into(),
    }
}

/// `.dockerfile.0a1b...` has 20 random digits.
fn without_random_name(text: &str) -> String {
    const NAME: &str = ".dockerfile.";
    let Some(at) = text.find(NAME).map(|at| at + NAME.len()) else { return text.into() };
    let digits = text[at..].bytes().take_while(u8::is_ascii_hexdigit).count();
    if digits == 20 {
        format!("{}RANDOM{}", &text[..at], &text[at + digits..])
    } else {
        text.into()
    }
}

/// Archives are mostly zeros. So a number stands for that many of them, and between them are text and
/// the digits of what is no text.
fn parts(data: &[u8]) -> Value {
    let mut parts = Vec::new();
    let mut rest = data;
    while !rest.is_empty() {
        let zeros = rest.iter().take_while(|byte| **byte == 0).count();
        if zeros > 0 {
            parts.push(zeros.into());
            rest = &rest[zeros..];
            continue;
        }
        let end = rest.iter().position(|byte| *byte == 0).unwrap_or(rest.len());
        let (part, after) = rest.split_at(end);
        parts.push(match std::str::from_utf8(part) {
            Ok(text) => text.into(),
            Err(_) => json!({ "bytes": hex(part) }),
        });
        rest = after;
    }
    parts.into()
}

fn part(json: &Value) -> Vec<u8> {
    match json {
        Value::Number(zeros) => vec![0; zeros.as_u64().unwrap() as usize],
        Value::String(text) => text.clone().into(),
        other => unhex(other["bytes"].as_str().unwrap()),
    }
}

fn hex(data: &[u8]) -> String {
    data.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    let digits = text.as_bytes().chunks(2);
    digits.map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap()).collect()
}

fn without_version(path: &str) -> &str {
    let rest =
        path.strip_prefix("/v1.").map(|rest| rest.trim_start_matches(|c: char| c.is_ascii_digit()));
    rest.unwrap_or(path)
}

fn decode(text: &str) -> String {
    let mut out = Vec::new();
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        match byte {
            b'%' => {
                let digits = [rest.next().unwrap(), rest.next().unwrap()];
                out.extend(unhex(std::str::from_utf8(&digits).unwrap()));
            }
            b'+' => out.push(b' '),
            byte => out.push(byte),
        }
    }
    String::from_utf8_lossy(&out).into()
}

const OF_THE_SHELL: &[&str] = &["DOCKER_HOST", "PATH", "PWD", "OLDPWD", "SHLVL", "_"];

/// Go sends all fields, also those without a value. Only for these it is a difference:
const NOT_THE_SAME_AS_NOTHING: &[&str] =
    &["MemorySwappiness", "OomKillDisable", "PidsLimit", "Init", "StopTimeout", "Entrypoint"];

/// Docker's client sends variables in a random order, and some several times. The last one counts.
fn effective(variables: &[Value]) -> Vec<Value> {
    let name = |value: &Value| value.as_str().unwrap().split('=').next().unwrap().to_owned();
    let all: BTreeMap<String, &Value> =
        variables.iter().map(|variable| (name(variable), variable)).collect();
    all.into_values().cloned().collect()
}

fn without_defaults(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut left = Map::new();
            for (name, value) in object {
                let value = without_defaults(value);
                let is_nothing = match &value {
                    Value::Null => true,
                    _ if NOT_THE_SAME_AS_NOTHING.contains(&name.as_str()) => false,
                    Value::Bool(value) => !value,
                    Value::Number(number) => number.as_f64() == Some(0.0),
                    Value::String(text) => text.is_empty(),
                    Value::Array(list) => list.is_empty(),
                    Value::Object(object) => object.is_empty(),
                };
                if !is_nothing {
                    left.insert(name.clone(), value);
                }
            }
            left.into()
        }
        Value::Array(list) => list.iter().map(without_defaults).collect(),
        other => other.clone(),
    }
}

/// `0755 dir/` and `0644 3 dir/file` for each entry of an archive.
fn tar_entries(data: &[u8]) -> Option<Vec<String>> {
    let field = |block: &[u8], at: usize, length: usize| {
        let field = &block[at..at + length];
        let end = field.iter().position(|byte| *byte == 0).unwrap_or(length);
        String::from_utf8_lossy(&field[..end]).trim().to_owned()
    };
    // The shortest archive has one empty block.
    data.get(..512)?;
    let mut names = Vec::new();
    let mut at = 0;
    let mut long = None;
    while let Some(block) = data.get(at..at + 512) {
        if block[0] == 0 {
            break;
        }
        if &block[257..262] != b"ustar" {
            return None;
        }
        let size = u64::from_str_radix(&field(block, 124, 12), 8).ok()? as usize;
        let body = data.get(at + 512..at + 512 + size)?;
        at += 512 + size.next_multiple_of(512);
        if matches!(block[156], b'x' | b'g') {
            let body = String::from_utf8_lossy(body);
            long = body.split_once(" path=").map(|(_, rest)| rest.lines().next().unwrap().into());
            continue;
        }
        let name = long.take().unwrap_or_else(|| field(block, 0, 100));
        let mode = field(block, 100, 8);
        let target = field(block, 157, 100);
        let kind = block[156] as char;
        names.push(
            format!("{kind} {} {size} {name} {target}", mode.trim_start_matches('0')).trim().into(),
        );
    }
    Some(names)
}
