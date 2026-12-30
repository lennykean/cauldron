//! cauldron-bridge connects a virtual network in the browser to real networks.
//!
//! The browser sends raw IPv4 packets over a WebSocket. The bridge ends the connections in them,
//! and opens ordinary sockets instead. That needs no administrator rights.

mod dns;
#[cfg(test)]
mod end_to_end;
mod link;
mod net;
mod packet;
mod ping;
mod policy;
mod protocol;
mod server;
mod session;
mod system;
mod tcp;
mod udp;
#[path = "../client/src/window.rs"]
mod window;

use std::collections::btree_map::{BTreeMap, Entry};
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::{oneshot, watch};

use crate::dns::Dns;
use crate::policy::Policy;
use crate::server::{Bridge, MAX_PACKET};

/// C-A-U-L-D on a phone keypad.
const DEFAULT_PORT: u16 = 22853;
const MIN_TOKEN: usize = 16;

/// How long to wait after the system fails to accept a connection.
const RETRY: Duration = Duration::from_millis(100);

const HELP: &str = "\
Connects containers in the browser to real networks.

Usage: cauldron-bridge --origin <ORIGIN> [OPTIONS]

Options:
      --origin <ORIGIN>    Let this page or extension connect, for example
                           chrome-extension://<id>. Can be used more than once
      --port <PORT>        Listen on this port of 127.0.0.1 [default: 22853]
      --token-file <FILE>  Read the access token from a file. Without this, the token comes from
                           CAULDRON_BRIDGE_TOKEN, or the bridge makes a new one and prints it
      --allow <RANGE>      Let containers reach a private address or range, for example
                           192.168.1.0/24. Can be used more than once
      --allow-private      Let containers reach every private, link-local and loopback address
      --closed <PORT>      Never let containers reach this port of the PC, whatever else is
                           allowed. Can be used more than once
      --dns <ADDRESS>      Use this name server instead of the PC's own
      --mtu <BYTES>        The largest packet on the link [default: 65535]
      --until-eof          Stop when standard input ends, for programs that start the bridge
  -v, --verbose            Show more details
  -h, --help               Show this help
  -V, --version            Show the version
";

static VERBOSE: AtomicBool = AtomicBool::new(false);

/// Prints a line for the user.
///
/// A terminal can stop accepting output. On Windows, selecting text in the window is enough. A
/// separate thread does the waiting, so that the network carries on.
fn print(line: std::fmt::Arguments<'_>) {
    static PRINTER: LazyLock<SyncSender<String>> = LazyLock::new(|| {
        let (sender, lines) = sync_channel::<String>(1000);
        std::thread::spawn(move || {
            for line in lines {
                print_now(&line);
            }
        });
        sender
    });
    // When too many lines wait, this one is lost.
    let _ = PRINTER.try_send(line.to_string());
}

/// Prints a line, but not the same one again within a minute. Programs often retry.
fn print_once(line: String) {
    static RECENT: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());
    let mut recent = RECENT.lock().unwrap_or_else(PoisonError::into_inner);
    recent.retain(|_, printed| printed.elapsed() < Duration::from_secs(60));
    if let Entry::Vacant(entry) = recent.entry(line) {
        print(format_args!("{}", entry.key()));
        entry.insert(Instant::now());
    }
}

fn print_now(line: &str) {
    // Unlike eprintln, this does not panic when nobody reads the output.
    let _ = writeln!(std::io::stderr(), "{line}");
}

/// Prints something the user should know.
#[macro_export]
macro_rules! say {
    ($($arg:tt)*) => { $crate::print(format_args!($($arg)*)) };
}

/// Prints something the user should know, but that could happen many times in a row.
#[macro_export]
macro_rules! say_once {
    ($($arg:tt)*) => { $crate::print_once(format!($($arg)*)) };
}

/// Prints something that only matters when looking for a problem.
#[macro_export]
macro_rules! detail {
    ($($arg:tt)*) => {
        if $crate::VERBOSE.load(std::sync::atomic::Ordering::Relaxed) {
            $crate::print(format_args!($($arg)*));
        }
    };
}

struct Options {
    port: u16,
    origins: Vec<String>,
    token_file: Option<std::path::PathBuf>,
    policy: Policy,
    dns: Option<SocketAddr>,
    mtu: usize,
    until_eof: bool,
}

fn parse_options() -> Result<Option<Options>, lexopt::Error> {
    use lexopt::prelude::*;

    let mut options = Options {
        port: DEFAULT_PORT,
        origins: Vec::new(),
        token_file: None,
        policy: Policy::default(),
        dns: None,
        mtu: MAX_PACKET,
        until_eof: false,
    };
    let mut args = lexopt::Parser::from_env();
    while let Some(arg) = args.next()? {
        match arg {
            Long("origin") => options.origins.push(origin(&args.value()?.string()?)?),
            Long("port") => options.port = args.value()?.parse()?,
            Long("token-file") => options.token_file = Some(args.value()?.into()),
            Long("allow") => options.policy.allow.push(args.value()?.parse()?),
            Long("allow-private") => options.policy.allow_private = true,
            Long("closed") => options.policy.closed.push(args.value()?.parse()?),
            Long("until-eof") => options.until_eof = true,
            Long("dns") => {
                options.dns = Some(args.value()?.parse_with(|text| {
                    text.parse::<IpAddr>()
                        .map(|ip| SocketAddr::new(ip, 53))
                        .or_else(|_| text.parse())
                })?);
            }
            Long("mtu") => {
                options.mtu = args.value()?.parse()?;
                if !(1280..=MAX_PACKET).contains(&options.mtu) {
                    return Err(format!("--mtu must be between 1280 and {MAX_PACKET}").into());
                }
            }
            Short('v') | Long("verbose") => VERBOSE.store(true, Ordering::Relaxed),
            Short('h') | Long("help") => {
                let _ = write!(std::io::stdout(), "{HELP}");
                return Ok(None);
            }
            Short('V') | Long("version") => {
                let _ = writeln!(
                    std::io::stdout(),
                    "cauldron-bridge {}",
                    env!("CARGO_PKG_VERSION")
                );
                return Ok(None);
            }
            _ => return Err(arg.unexpected()),
        }
    }
    if options.origins.is_empty() {
        return Err("nothing could connect. Name a page or extension with --origin".into());
    }
    Ok(Some(options))
}

/// Checks an origin and brings it into the form that browsers send.
fn origin(text: &str) -> Result<String, String> {
    let origin = text.trim_end_matches('/').to_ascii_lowercase();
    if origin == "null" {
        // Every sandboxed frame and local file has this origin, on any site.
        return Err("the origin \"null\" could be any page".into());
    }
    match origin.split_once("://") {
        Some((scheme, host)) if !scheme.is_empty() && !host.is_empty() && !host.contains('/') => {
            Ok(origin)
        }
        _ => Err(format!(
            "{text:?} is not an origin. It should look like https://example.com"
        )),
    }
}

/// Returns the token, and whether it is new and has to be shown.
fn token(file: Option<&std::path::Path>) -> Result<(String, bool), String> {
    let given = match file {
        Some(file) => Some(
            std::fs::read_to_string(file)
                .map_err(|error| format!("cannot read {}: {error}", file.display()))?,
        ),
        None => std::env::var("CAULDRON_BRIDGE_TOKEN").ok(),
    };
    match given {
        Some(token) if token.trim().len() >= MIN_TOKEN => Ok((token.trim().to_string(), false)),
        Some(_) => Err(format!("the token needs at least {MIN_TOKEN} characters")),
        None => {
            let mut random = [0; 16];
            getrandom::fill(&mut random).map_err(|error| error.to_string())?;
            Ok((
                random.iter().map(|byte| format!("{byte:02x}")).collect(),
                true,
            ))
        }
    }
}

/// When launched from Explorer, the console would close with the error message.
#[cfg(windows)]
fn own_console() -> bool {
    use std::io::IsTerminal;
    use windows_sys::Win32::System::Console::GetConsoleProcessList;

    let mut process = 0;
    // SAFETY: the buffer has room for one process ID. The return value counts all of them.
    let count = unsafe { GetConsoleProcessList(&mut process, 1) };
    count == 1 && std::io::stdin().is_terminal() && std::io::stderr().is_terminal()
}

fn main() -> ExitCode {
    #[cfg(windows)]
    if std::env::args_os().len() == 1 && own_console() {
        print_now(
            "Cauldron Bridge starts with a command from Cauldron. In Cauldron, open Bridge, \
             select Turn On and copy the command into PowerShell. Press Enter to close.",
        );
        let _ = std::io::stdin().read_line(&mut String::new());
        return ExitCode::SUCCESS;
    }
    let options = match parse_options() {
        Ok(Some(options)) => options,
        Ok(None) => return ExitCode::SUCCESS,
        Err(error) => {
            print_now(&format!("error: {error}\n\nTry --help."));
            return ExitCode::from(2);
        }
    };
    #[cfg(unix)]
    net::allow_many_sockets();
    let result = tokio::runtime::Builder::new_multi_thread()
        // More threads did not make a download faster. See "Speed" in README.md.
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|error| error.to_string())
        .and_then(|runtime| runtime.block_on(run(options)));
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            print_now(&format!("error: {error}"));
            ExitCode::FAILURE
        }
    }
}

/// Resolves when standard input ends. The system closes it when the program at its other end is
/// gone, for whatever reason.
async fn end_of_input() {
    let (sender, receiver) = oneshot::channel();
    // A thread of our own, because the runtime would wait for one of its own when it stops.
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
        let _ = sender.send(());
    });
    let _ = receiver.await;
}

async fn run(mut options: Options) -> Result<(), String> {
    let (token, is_new) = token(options.token_file.as_deref())?;
    let listener = net::listen(options.port)
        .map_err(|error| format!("cannot listen on 127.0.0.1:{}: {error}", options.port))?;
    let address = listener.local_addr().map_err(|error| error.to_string())?;
    options.policy.closed.push(address.port());

    let (close, closing) = watch::channel(false);
    let bridge = Arc::new(Bridge {
        dns: Dns::new(options.policy.clone(), options.dns),
        origins: options.origins,
        token: token.clone(),
        policy: options.policy,
        mtu: options.mtu,
        clients: Bridge::client_limit(),
        closing,
    });

    say!("cauldron-bridge {}", env!("CARGO_PKG_VERSION"));
    say!("Listening on ws://{address}/");
    say!("Allowed to connect: {}", bridge.origins.join(", "));
    let servers: Vec<String> = bridge.dns.servers().iter().map(|s| s.to_string()).collect();
    say!("Name servers: {}", servers.join(", "));
    if is_new {
        say!("Token: {token}");
    }

    tokio::select! {
        () = server::serve(listener, bridge.clone()) => {}
        _ = tokio::signal::ctrl_c() => {}
        () = end_of_input(), if options.until_eof => {}
    }
    // Tell the clients, and give them a moment to hear it.
    let _ = close.send(true);
    let everyone_left = async {
        while Arc::strong_count(&bridge) > 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), everyone_left).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_origins() {
        assert_eq!(
            origin("https://Example.com/").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            origin("chrome-extension://abc").unwrap(),
            "chrome-extension://abc"
        );
        assert_eq!(
            origin("http://127.0.0.1:8000").unwrap(),
            "http://127.0.0.1:8000"
        );
        for bad in [
            "null",
            "example.com",
            "https://",
            "https://example.com/page",
            "*",
            "",
        ] {
            assert!(origin(bad).is_err(), "{bad:?}");
        }
    }
}
