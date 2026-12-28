//! The real Docker of this computer, over its socket or a port.

// The tests of `cauldron compose` have this file, too. So the place of the module needs a name.
#[path = "build.rs"]
mod build;

use futures::future::{FutureExt, LocalBoxFuture, ready};
use futures::stream::{self, StreamExt};
use std::collections::BTreeMap;
use std::io;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{TcpStream, UnixStream};
use wci_api::Time;
use wci_compose::docker::Docker;
use wci_core::{ApiError, Body, Request, RequestBody, Response};

/// The largest piece to read at once.
const PIECE: usize = 1 << 16;

type Reader = BufReader<Box<dyn AsyncRead + Unpin>>;
type Writer = Box<dyn AsyncWrite + Unpin>;

pub struct Socket {
    /// Like `DOCKER_HOST`: `unix:///var/run/docker.sock` or `tcp://127.0.0.1:2375`.
    pub host: String,
}

impl Docker for Socket {
    fn request(&self, request: Request) -> LocalBoxFuture<'static, Response> {
        let host = self.host.clone();
        if (request.method.as_str(), request.path.as_str()) == ("POST", "/cauldron/v1/build")
            && let RequestBody::Text(text) = &request.body
        {
            let mut number = [0; 8];
            self.random(&mut number);
            let answer = build::answer(host, text, u64::from_le_bytes(number));
            return ready(answer).boxed_local();
        }
        let answer = async move {
            let what = format!("{} {}", request.method, request.path);
            send(&host, request).await.unwrap_or_else(|error| {
                ApiError::internal(format!("{host}: {what}: {error}")).into()
            })
        };
        answer.boxed_local()
    }

    fn spawn(&self, task: LocalBoxFuture<'static, ()>) {
        tokio::task::spawn_local(task);
    }

    fn sleep(&self, time: Duration) -> LocalBoxFuture<'static, ()> {
        tokio::time::sleep(time).boxed_local()
    }

    fn now(&self) -> Time {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        Time(now.as_nanos() as u64)
    }

    fn random(&self, buffer: &mut [u8]) {
        getrandom::fill(buffer).expect("the system has random numbers");
    }
}

async fn connect(host: &str) -> io::Result<(Reader, Writer)> {
    if let Some(address) = host.strip_prefix("tcp://") {
        let (reader, writer) = TcpStream::connect(address).await?.into_split();
        return Ok((BufReader::new(Box::new(reader)), Box::new(writer)));
    }
    let path = host.strip_prefix("unix://").unwrap_or(host);
    let (reader, writer) = UnixStream::connect(path).await?.into_split();
    Ok((BufReader::new(Box::new(reader)), Box::new(writer)))
}

/// Every request has a connection of its own. Closing it says that nobody reads the answer.
async fn send(host: &str, request: Request) -> io::Result<Response> {
    let (mut reader, mut writer) = connect(host).await?;
    let mut head = format!(
        "{} {} HTTP/1.1\r\nhost: docker\r\nconnection: close\r\n",
        request.method, request.path
    );
    for (name, value) in &request.headers {
        head += &format!("{name}: {value}\r\n");
    }
    match request.body {
        RequestBody::Text(text) => {
            head += &format!("content-length: {}\r\n\r\n{text}", text.len());
            writer.write_all(head.as_bytes()).await?;
        }
        RequestBody::Stream(mut body) => {
            head += "transfer-encoding: chunked\r\n\r\n";
            writer.write_all(head.as_bytes()).await?;
            while let Some(piece) = body.next().await {
                let piece = piece.map_err(io::Error::other)?;
                if !piece.is_empty() {
                    writer.write_all(format!("{:x}\r\n", piece.len()).as_bytes()).await?;
                    writer.write_all(&piece).await?;
                    writer.write_all(b"\r\n").await?;
                }
            }
            writer.write_all(b"0\r\n\r\n").await?;
        }
    }
    let (status, headers) = read_head(&mut reader).await?;
    let has_body = request.method != "HEAD" && !matches!(status, 204 | 304);
    let length = headers.get("content-length").and_then(|length| length.parse().ok());
    let length = match length {
        _ if !has_body => Length::Known(0),
        Some(length) => Length::Known(length),
        None if headers.get("transfer-encoding").is_some_and(|it| it == "chunked") => {
            Length::Chunked
        }
        None => Length::UntilTheEnd,
    };
    let body = body(Answer { reader, _writer: writer, length });
    Ok(Response { status, headers, body, input: None })
}

async fn read_line(reader: &mut Reader) -> io::Result<String> {
    let mut line = String::new();
    if reader.read_line(&mut line).await? == 0 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(line.trim_end().into())
}

async fn read_head(reader: &mut Reader) -> io::Result<(u16, BTreeMap<String, String>)> {
    let line = read_line(reader).await?;
    let status = line.split(' ').nth(1).and_then(|status| status.parse().ok());
    let status = status.ok_or_else(|| io::Error::other(format!("{line:?} is not HTTP")))?;
    let mut headers = BTreeMap::new();
    loop {
        let line = read_line(reader).await?;
        if line.is_empty() {
            return Ok((status, headers));
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.to_lowercase(), value.trim().into());
        }
    }
}

enum Length {
    /// How many bytes are left.
    Known(usize),
    Chunked,
    UntilTheEnd,
}

struct Answer {
    reader: Reader,
    /// Closing this half looks as if the client had left.
    _writer: Writer,
    length: Length,
}

fn body(answer: Answer) -> Body {
    let pieces = stream::unfold(Some(answer), |answer| async move {
        let mut answer = answer?;
        match answer.next().await {
            Ok(Some(piece)) => Some((Ok(piece), Some(answer))),
            Ok(None) => None,
            Err(error) => Some((Err(error.to_string()), None)),
        }
    });
    pieces.boxed_local()
}

impl Answer {
    async fn next(&mut self) -> io::Result<Option<Vec<u8>>> {
        let most = match &self.length {
            Length::Known(0) => return Ok(None),
            Length::Known(left) => PIECE.min(*left),
            Length::UntilTheEnd => PIECE,
            Length::Chunked => {
                let size = read_line(&mut self.reader).await?;
                let size = size.split(';').next().unwrap_or_default();
                let size = usize::from_str_radix(size, 16).map_err(io::Error::other)?;
                let mut piece = vec![0; size];
                self.reader.read_exact(&mut piece).await?;
                read_line(&mut self.reader).await?;
                return Ok((size > 0).then_some(piece));
            }
        };
        let mut piece = vec![0; most];
        let count = self.reader.read(&mut piece).await?;
        piece.truncate(count);
        match &mut self.length {
            Length::Known(_) if count == 0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            Length::Known(left) => *left -= count,
            _ => {}
        }
        Ok((count > 0).then_some(piece))
    }
}
