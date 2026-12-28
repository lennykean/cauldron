//! A real Docker, with one thing from wci: `/cauldron/v1/projects`. So `cauldron compose` and Docker
//! Compose can do the same with the same Docker, and the tests compare what they print.
//!
//!     cargo run -- tcp://127.0.0.1:2375
//!
//! It prints its own address. The files of projects are the ones on this computer.

#[path = "../../../../core/crates/compose/examples/compose/disk.rs"]
mod disk;
#[path = "../../../../core/crates/compose/examples/compose/socket.rs"]
mod socket;

use disk::Disk;
use futures::stream::StreamExt;
use socket::Socket;
use std::collections::BTreeMap;
use std::io;
use std::rc::Rc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::{LocalSet, spawn_local};
use wci_compose::api::{Projects, World};
use wci_core::{Request, Response};

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let host = std::env::args().nth(1).expect("the address of a Docker, such as tcp://127.0.0.1:2375");
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    println!("tcp://{}", listener.local_addr()?);
    let serve = async move {
        let projects = Rc::new(Projects::default());
        loop {
            let (client, _) = listener.accept().await?;
            let (host, projects) = (host.clone(), projects.clone());
            spawn_local(async move {
                // A client that leaves is no problem.
                let _ = answer(client, &host, projects).await;
            });
        }
    };
    LocalSet::new().run_until(serve).await
}

async fn answer(mut client: TcpStream, host: &str, projects: Rc<Projects>) -> io::Result<()> {
    let mut data = Vec::new();
    let end = loop {
        if let Some(at) = data.windows(4).position(|part| part == b"\r\n\r\n") {
            break at + 4;
        }
        if client.read_buf(&mut data).await? == 0 {
            return Ok(());
        }
    };
    let head = String::from_utf8_lossy(&data[..end]).into_owned();
    let mut lines = head.lines();
    let mut words = lines.next().unwrap_or_default().split(' ');
    let (method, path) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
    if !path.starts_with("/cauldron/v1/projects") {
        // The client says itself that the connection ends after the answer.
        let mut docker = TcpStream::connect(host.trim_start_matches("tcp://")).await?;
        docker.write_all(&data).await?;
        tokio::io::copy_bidirectional(&mut client, &mut docker).await?;
        return Ok(());
    }
    let headers: BTreeMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.to_lowercase(), value.trim().into()))
        .collect();
    let length = headers.get("content-length").and_then(|length| length.parse().ok()).unwrap_or(0);
    while data.len() < end + length {
        client.read_buf(&mut data).await?;
    }
    let body = String::from_utf8_lossy(&data[end..]).into_owned();
    let request =
        Request { method: method.into(), path: path.into(), headers, body: body.into(), upgrade: false };
    let docker = Rc::new(Socket { host: host.into() });
    let world = World::new(docker, Rc::new(Disk));
    let Response { status, headers, mut body, .. } = projects.request(world, request).await;
    let mut head = format!("HTTP/1.1 {status} Status\r\nConnection: close\r\n");
    for (name, value) in headers {
        head += &format!("{name}: {value}\r\n");
    }
    client.write_all(format!("{head}\r\n").as_bytes()).await?;
    let (mut reader, mut writer) = client.split();
    let mut rest = [0; 1024];
    loop {
        tokio::select! {
            piece = body.next() => match piece {
                Some(Ok(piece)) => writer.write_all(&piece).await?,
                _ => return Ok(()),
            },
            // The client has left, so nobody wants the rest.
            count = reader.read(&mut rest) => if count? == 0 { return Ok(()) },
        }
    }
}
