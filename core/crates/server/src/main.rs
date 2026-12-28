//! Offers the engine on this PC, with the stand-ins for the runtime and the images. It is a tool
//! for tests, not a part of the product.
//!
//! Clients connect as they do to the development proxy: with messages over a WebSocket, or with
//! plain HTTP. So the extension's panel and the `docker` command work with it, too.
//!
//! ```text
//! wci-core-server [--port 23750] [--data folder] [--stop-with-stdin]
//! ```

#![forbid(unsafe_code)]

mod files;
mod host;
mod http;
mod websocket;

use host::PcHost;
use std::io::Read;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::rc::Rc;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::LocalSet;
use wci_compose::api::Projects;
use wci_core::{Engine, Settings};
use wci_environments::Environments;
use wci_runs::Runs;

struct Options {
    port: u16,
    /// Without a folder, everything is gone when the server stops.
    data: Option<PathBuf>,
    /// Stop when the standard input ends, which also happens when the program that has started
    /// this one is gone.
    stop_with_stdin: bool,
}

struct Server {
    engine: Engine<PcHost>,
    /// Every request needs it. It is new each time the server starts.
    token: String,
}

fn main() {
    let options = read_options().unwrap_or_else(|problem| fail(&problem));
    if options.stop_with_stdin {
        std::thread::spawn(|| {
            let _ = std::io::stdin().read_to_end(&mut Vec::new());
            std::process::exit(0);
        });
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
    let runtime = runtime.unwrap_or_else(|error| fail(&error.to_string()));
    if let Err(problem) = LocalSet::new().block_on(&runtime, serve(options)) {
        fail(&problem);
    }
}

fn fail(problem: &str) -> ! {
    eprintln!("{problem}");
    std::process::exit(1);
}

fn read_options() -> Result<Options, String> {
    let mut options = Options { port: 0, data: None, stop_with_stdin: false };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or(format!("{arg} needs a value"));
        match arg.as_str() {
            "--port" => options.port = value()?.parse().map_err(|_| "That is not a port")?,
            "--data" => options.data = Some(value()?.into()),
            "--stop-with-stdin" => options.stop_with_stdin = true,
            _ => return Err(format!("Unknown option {arg}")),
        }
    }
    Ok(options)
}

async fn serve(options: Options) -> Result<(), String> {
    // Not an option: the engine must never be reachable from the network.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, options.port)).await;
    let listener = listener.map_err(|error| format!("Port {}: {error}", options.port))?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;

    let host = PcHost::new(options.data.as_deref())?;
    let token = host::random_token();
    let engine = Engine::open(host, Settings::default()).await?;
    engine.extend("projects", Rc::new(Projects::default()));
    engine.extend("environments", Rc::new(Environments::default()));
    engine.extend("runs", Rc::new(Runs::default()));
    let server = Rc::new(Server { engine, token });
    println!("The engine is running at http://{address}/#{}", server.token);
    println!("The part after # is the access token.");

    loop {
        let Ok((stream, _)) = listener.accept().await else { continue };
        let server = server.clone();
        tokio::task::spawn_local(async move {
            // The client sees that the connection has ended. There is nobody else to tell.
            let _ = handle(&server, stream).await;
        });
    }
}

async fn handle(server: &Server, mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_nodelay(true)?;
    let Some(request) = http::read(&mut stream).await? else { return Ok(()) };
    if request.is_websocket() {
        websocket::serve(server, request, stream).await
    } else {
        http::serve(server, request, stream).await
    }
}
