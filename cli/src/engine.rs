//! The connection to the engine: wci in Cauldron, or any Docker daemon.

use crate::failure::{Failure, Result};
use crate::http::{self, Address, Body, Query, Request, Response, Socket};
use crate::json::{Get, Json};
use crate::output::note;
use std::cell::RefCell;
use std::io::{self, Read};
use std::os::fd::RawFd;
use std::time::Duration;

/// The newest version of the API that this program knows. Older engines say which one they have.
pub const NEWEST: &str = "1.54";

/// Where the engine is if nobody says something else.
const SOCKET: &str = "/var/run/docker.sock";

/// From then on, people want to know what they wait for.
const PATIENCE: Duration = Duration::from_secs(3);

/// Go wants a name even if there is none.
const HOST: &str = "api.moby.localhost";

pub struct Engine {
    address: Address,
    /// As the user wrote it, for messages.
    pub host: String,
    version: RefCell<Version>,
    /// From the user's configuration.
    headers: Vec<(String, String)>,
}

#[derive(Clone, Debug)]
struct Version {
    number: String,
    /// The engine has agreed, or the user wants exactly this one.
    settled: bool,
}

/// A request whose answer nobody has waited for yet.
pub struct Later {
    answer: Response,
    method: &'static str,
    path: String,
    version: String,
}

impl Later {
    /// The file from which the answer comes.
    pub fn file(&self) -> RawFd {
        self.answer.file()
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Failure::new(describe(&error))
    }
}

/// The words that Go and Docker have for the errors of the system.
pub fn describe(error: &io::Error) -> String {
    let Some(number) = error.raw_os_error() else { return error.to_string() };
    let text = io::Error::from_raw_os_error(number).to_string();
    let text = text.split(" (os error").next().unwrap_or_default();
    let mut letters = text.chars();
    letters.next().map_or(String::new(), |first| first.to_lowercase().chain(letters).collect())
}

/// The other end of an attached container. Both sides can send at any time.
pub struct Attached {
    pub socket: Socket,
    /// What came together with the answer.
    pub early: Vec<u8>,
}

impl Engine {
    /// `host` is `unix:///var/run/docker.sock` or `tcp://127.0.0.1:2375`. Empty means the default.
    pub fn new(host: &str, headers: Vec<(String, String)>) -> Result<Engine> {
        let (host, address) = parse_host(host.trim())?;
        let version = match std::env::var("DOCKER_API_VERSION") {
            Ok(number) if !number.is_empty() => {
                Version { number: number.trim_start_matches('v').into(), settled: true }
            }
            // In Cauldron's terminal, the usual engine is wci, which comes with this program. To ask
            // for a newer version than it has would only cost time.
            _ if cfg!(target_vendor = "wosix") && address == Address::Unix(SOCKET.into()) => {
                Version { number: wci_api::API_VERSION.into(), settled: false }
            }
            _ => Version { number: NEWEST.into(), settled: false },
        };
        Ok(Engine { address, host, version: RefCell::new(version), headers })
    }

    /// The version of the API that both sides speak. Asks the engine if that is not known yet.
    pub fn version(&self) -> Result<String> {
        if !self.version.borrow().settled {
            let answer = self.send("HEAD", "/_ping", &[], Body::Empty)?;
            self.agree(&answer);
        }
        Ok(self.version.borrow().number.clone())
    }

    /// Whether the engine has a version of the API that is at least `wanted`.
    pub fn has(&self, wanted: &str) -> Result<bool> {
        Ok(at_least(&self.version()?, wanted))
    }

    /// Takes the engine's version if it is older. Returns whether something has changed.
    fn agree(&self, answer: &Response) -> bool {
        let mut version = self.version.borrow_mut();
        if version.settled {
            return false;
        }
        version.settled = true;
        // Engines from before this header have at most 1.24.
        let own = answer.header("api-version").unwrap_or("1.24").to_owned();
        let older = !at_least(&own, &version.number);
        if older {
            version.number = own;
        }
        older
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Body,
    ) -> Result<Response> {
        let sent = self.begin(method, path, headers, body)?;
        self.receive(sent, method)
    }

    /// Waits for the answer. If a change takes long because the disk is busy, this says so.
    fn receive(&self, sent: Response, method: &str) -> Result<Response> {
        let mut said = None;
        while method != "GET" && !sent.begins_within(PATIENCE) {
            let is = self.disk_is();
            if let Some(does) = is.as_ref().filter(|_| is != said) {
                note(format_args!("Waiting for the disk, which is {does}"));
                said = is;
            }
        }
        sent.receive().map_err(|error| self.broken(&error))
    }

    /// What others wait for at the disk. Docker's own engine does not know, and then this is nothing.
    fn disk_is(&self) -> Option<String> {
        let sent = self.begin("GET", "/cauldron/v1/machine", &[], Body::Empty).ok()?;
        if !sent.begins_within(PATIENCE) {
            return None;
        }
        let machine: Json = serde_json::from_slice(&sent.receive().ok()?.read_all().ok()?).ok()?;
        Some(machine.text("waitsFor").to_owned()).filter(|text| !text.is_empty())
    }

    /// Sends a request, but does not wait for the answer.
    fn begin(
        &self,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Body,
    ) -> Result<Response> {
        let mut all = self.headers.clone();
        all.extend_from_slice(headers);
        let request = Request { method, path, host: HOST, headers: &all, body };
        http::send(&self.address, request).map_err(|error| self.no_connection(&error))
    }

    /// Sends a request whose answer can take long. See [`Engine::finish`].
    pub fn post_and_go_on(&self, path: &str, query: &Query) -> Result<Later> {
        let path = format!("{path}{}", query.suffix());
        self.begin_with_version("POST", path)
    }

    fn begin_with_version(&self, method: &'static str, path: String) -> Result<Later> {
        let version = self.version.borrow().number.clone();
        let answer = self.begin(method, &format!("/v{version}{path}"), &[], Body::Empty)?;
        Ok(Later { answer, method, path, version })
    }

    /// Waits for the answer to an earlier request.
    pub fn finish(&self, later: Later) -> Result<Response> {
        let Later { answer, method, path, version } = later;
        let answer = self.receive(answer, method)?;
        if answer.status == 400 {
            self.agree(&answer);
            if self.version.borrow().number != version {
                return self.finish(self.begin_with_version(method, path)?);
            }
        }
        check(answer, method, &format!("http://{HOST}/v{version}{path}"))
    }

    /// Does the same with many objects at once. The results are in the order of the requests.
    pub fn all_at_once(
        &self,
        method: &'static str,
        paths: impl IntoIterator<Item = Result<String>>,
    ) -> Vec<Result<Response>> {
        // Docker does not send more at the same time, either.
        const AT_ONCE: usize = 50;
        let mut paths = paths.into_iter().peekable();
        let mut results = Vec::new();
        while paths.peek().is_some() {
            let begin = |path: Result<String>| self.begin_with_version(method, path?);
            let sent: Vec<_> = paths.by_ref().take(AT_ONCE).map(begin).collect();
            results.extend(sent.into_iter().map(|later| self.finish(later?)));
        }
        results
    }

    /// Sends a request with a body that can be sent again. The first request goes out without a
    /// question before it: if the engine is older, it refuses the version, and that is no loss.
    fn request(
        &self,
        method: &str,
        path: &str,
        query: &Query,
        headers: &[(String, String)],
        body: Option<&Json>,
    ) -> Result<Response> {
        let body = body.map(Json::to_string);
        loop {
            let path = format!("/v{}{path}{}", self.version.borrow().number, query.suffix());
            let data = body.as_ref().map_or(Body::Empty, |body| Body::Json(body.as_bytes()));
            let answer = self.send(method, &path, headers, data)?;
            if answer.status == 400 && self.agree(&answer) {
                continue;
            }
            return check(answer, method, &format!("http://{HOST}{path}"));
        }
    }

    pub fn get(&self, path: &str, query: &Query) -> Result<Response> {
        self.request("GET", path, query, &[], None)
    }

    pub fn get_with(
        &self,
        path: &str,
        query: &Query,
        headers: &[(String, String)],
    ) -> Result<Response> {
        self.request("GET", path, query, headers, None)
    }

    pub fn head(&self, path: &str, query: &Query) -> Result<Response> {
        self.request("HEAD", path, query, &[], None)
    }

    pub fn delete(&self, path: &str, query: &Query) -> Result<Response> {
        self.request("DELETE", path, query, &[], None)
    }

    pub fn post(&self, path: &str, query: &Query, body: Option<&Json>) -> Result<Response> {
        self.request("POST", path, query, &[], body)
    }

    pub fn post_with(
        &self,
        path: &str,
        query: &Query,
        headers: &[(String, String)],
        body: Option<&Json>,
    ) -> Result<Response> {
        self.request("POST", path, query, headers, body)
    }

    /// The answer to a `GET` as JSON.
    pub fn read(&self, path: &str, query: &Query) -> Result<Json> {
        json(self.get(path, query)?)
    }

    /// The same as the text that the engine has sent.
    pub fn read_text(&self, path: &str, query: &Query) -> Result<String> {
        text(self.get(path, query)?)
    }

    /// Sends a request to the part of the engine that Docker does not have, `/cauldron/v1`.
    pub fn own(
        &self,
        method: &str,
        path: &str,
        query: &Query,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<Response> {
        let data = body.map_or(Body::Empty, |body| Body::Json(body.as_bytes()));
        self.send_own(method, &format!("{path}{}", query.suffix()), headers, data)
    }

    /// The same with a file. The answer comes after the last byte, and can still be an error then.
    pub fn own_upload(&self, path: &str, source: Box<dyn Read>) -> Result<Json> {
        let body = Body::Stream(source, "application/octet-stream");
        let answer = json(self.send_own("POST", path, &[], body)?)?;
        match answer.text("error") {
            "" => Ok(answer),
            problem => Err(problem.into()),
        }
    }

    fn send_own(
        &self,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Body,
    ) -> Result<Response> {
        let mut answer = self.send(method, &format!("/cauldron/v1/{path}"), headers, body)?;
        let status = answer.status;
        if status < 400 {
            return Ok(answer);
        }
        let warnings = warnings(&answer);
        let refusal: Json = serde_json::from_slice(&answer.read_all()?).unwrap_or_default();
        let message = match refusal.text("message") {
            "" | "page not found" => {
                let (host, part) = (&self.host, path.split(['/', '?']).next().unwrap_or(path));
                format!(
                    "the engine at {host} has no /cauldron/v1/{part}, so it is not Cauldron's, or an old one"
                )
            }
            message => message.into(),
        };
        Err(Failure { message, code: 1, status, warnings })
    }

    /// Sends a file or a stream of any length.
    pub fn upload(
        &self,
        method: &str,
        path: &str,
        query: &Query,
        headers: &[(String, String)],
        source: Box<dyn Read>,
        kind: &str,
    ) -> Result<Response> {
        // The body can only be sent once, so the version has to be right.
        let path = format!("/v{}{path}{}", self.version()?, query.suffix());
        let answer = self.send(method, &path, headers, Body::Stream(source, kind))?;
        check(answer, method, &format!("http://{HOST}{path}"))
    }

    /// Sends a request after which the connection belongs to a container.
    pub fn attach(&self, path: &str, query: &Query, body: Option<&Json>) -> Result<Attached> {
        let headers = [("Connection".into(), "Upgrade".into()), ("Upgrade".into(), "tcp".into())];
        let answer = self.request("POST", path, query, &headers, body)?;
        let (socket, early) = answer.into_socket();
        Ok(Attached { socket, early })
    }

    fn no_connection(&self, error: &io::Error) -> Failure {
        let host = &self.host;
        let what = match &self.address {
            Address::Unix(path) => format!("dial unix {}", path.display()),
            Address::Tcp(address) => format!("dial tcp {address}"),
        };
        Failure::new(match error.kind() {
            io::ErrorKind::PermissionDenied => {
                format!("permission denied while trying to connect to the docker API at {host}")
            }
            io::ErrorKind::NotFound => format!(
                "failed to connect to the docker API at {host}; check if the path is correct and if the daemon is running: {what}: connect: {}",
                describe(error)
            ),
            io::ErrorKind::ConnectionRefused | io::ErrorKind::TimedOut => {
                format!(
                    "Cannot connect to the Docker daemon at {host}. Is the docker daemon running?"
                )
            }
            // For example a name that nobody knows.
            _ if error.raw_os_error().is_none() => {
                format!("failed to connect to the docker API at {host}: {error}")
            }
            _ if matches!(self.address, Address::Unix(_)) => {
                format!(
                    "Cannot connect to the Docker daemon at {host}. Is the docker daemon running?"
                )
            }
            _ => format!("error during connect: {what}: {}", describe(error)),
        })
    }

    fn broken(&self, error: &io::Error) -> Failure {
        if error.to_string().contains("malformed HTTP response") {
            return Failure::new(format!(
                "error during connect: {error}.\n* Are you trying to connect to a TLS-enabled daemon without TLS?"
            ));
        }
        Failure::new(format!("error during connect: {}", describe(error)))
    }
}

/// Whether version `a` is at least version `b`: `1.45` is newer than `1.5`.
pub fn at_least(a: &str, b: &str) -> bool {
    let parts = |text: &str| -> Vec<u32> {
        text.split('.').map(|part| part.parse().unwrap_or(0)).collect()
    };
    parts(a) >= parts(b)
}

fn parse_host(host: &str) -> Result<(String, Address)> {
    let (scheme, rest) = match host.split_once("://") {
        Some((scheme, rest)) => (scheme, rest),
        None if host.is_empty() => ("unix", ""),
        None => ("tcp", host),
    };
    let invalid = || Failure::new(format!("invalid bind address format: {host}"));
    match scheme {
        "unix" => {
            let path = if rest.is_empty() { SOCKET } else { rest };
            Ok((format!("unix://{path}"), Address::Unix(path.into())))
        }
        "tcp" => {
            let address = rest.split('/').next().unwrap_or_default();
            let (name, port) = match address.rsplit_once(':') {
                Some((name, port)) if !port.contains(']') => (name, port),
                _ => (address, ""),
            };
            let name = if name.is_empty() { "localhost" } else { name };
            let port = if port.is_empty() { "2375" } else { port };
            if !port.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(invalid());
            }
            let address = format!("{name}:{port}");
            Ok((format!("tcp://{address}"), Address::Tcp(address)))
        }
        "ssh" | "npipe" | "http" | "https" | "fd" => Err(Failure::new(format!(
            "unable to resolve docker endpoint: this program connects through unix:// and tcp://, not through {scheme}://"
        ))),
        _ => Err(Failure::new(format!("unable to resolve docker endpoint: {}", invalid().message))),
    }
}

/// The engine's own message if it has refused a request.
pub fn check(mut answer: Response, method: &str, url: &str) -> Result<Response> {
    if answer.status < 400 {
        return Ok(answer);
    }
    let status = answer.status;
    let body = answer.read_all().unwrap_or_default();
    let body = String::from_utf8_lossy(&body);
    let message = if body.is_empty() || method == "HEAD" {
        let reason = &answer.reason;
        format!(
            "request returned {status} {reason} for API route and version {url}, check if the server supports the requested API version"
        )
    } else if answer.header("content-type") == Some("application/json") {
        let message =
            serde_json::from_str::<Json>(&body).map(|body| body.text("message").to_owned());
        format!(
            "Error response from daemon: {}",
            match message {
                Ok(message) if !message.is_empty() => message.trim().to_owned(),
                _ => format!(
                    "API returned a {status} ({}) but provided no error-message",
                    answer.reason
                ),
            }
        )
    } else {
        format!("Error response from daemon: {}", body.trim())
    };
    Err(Failure { message, code: 1, status, ..Failure::default() })
}

/// What Cauldron's engine has noticed about a project or a container. Its answers have this in a
/// header.
pub fn warnings(answer: &Response) -> Vec<String> {
    let list = answer.header("x-cauldron-warnings").unwrap_or("[]");
    serde_json::from_str(list).unwrap_or_default()
}

pub fn text(mut answer: Response) -> Result<String> {
    Ok(String::from_utf8_lossy(&answer.read_all()?).into_owned())
}

pub fn json(mut answer: Response) -> Result<Json> {
    let body = answer.read_all()?;
    if body.is_empty() {
        return Ok(Json::Null);
    }
    serde_json::from_slice(&body)
        .map_err(|error| Failure::new(format!("Error reading remote info: {error}")))
}

/// The name of an object as a part of a path. Docker refuses empty ones itself.
pub fn id(kind: &str, name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Failure::new(format!("invalid {kind} name or ID: value is empty")));
    }
    Ok(http::path_part(name))
}

/// `0.0.0.0:80` or `[::]:80`
pub fn host_and_port(host: &str, port: impl std::fmt::Display) -> String {
    if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_engine() {
        for (host, shown, address) in [
            ("", "unix:///var/run/docker.sock", Address::Unix("/var/run/docker.sock".into())),
            ("unix:///run/x.sock", "unix:///run/x.sock", Address::Unix("/run/x.sock".into())),
            ("tcp://10.0.0.1", "tcp://10.0.0.1:2375", Address::Tcp("10.0.0.1:2375".into())),
            ("localhost:99", "tcp://localhost:99", Address::Tcp("localhost:99".into())),
            ("tcp://[::1]:99", "tcp://[::1]:99", Address::Tcp("[::1]:99".into())),
        ] {
            assert_eq!(parse_host(host).unwrap(), (shown.into(), address));
        }
        assert!(parse_host("ssh://host").is_err());
        assert!(parse_host("foo://host").is_err());
    }

    #[test]
    fn compares_versions() {
        assert!(at_least("1.45", "1.45") && at_least("1.54", "1.5") && !at_least("1.9", "1.10"));
    }
}
