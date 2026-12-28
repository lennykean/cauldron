//! cauldron-bridge: a small program on the user's PC, which connects containers with real networks.
//! `docs/networking.md` describes it, and `docs/docker-api.md` the requests.

use super::containers::{age, own_name};
use super::registry::secret_from_input;
use crate::cli::Cli;
use crate::engine::{Engine, json, text};
use crate::failure::Result;
use crate::flags::Flags;
use crate::go::table;
use crate::http::{Query, Response};
use crate::inspect;
use crate::json::{self, Get, Json, json};
use crate::names::program;
use crate::output::{line, note, show};
use crate::prompt;
use crate::reference::short_id;
use crate::sys::{INPUT, is_terminal};

/// The bridge does not run, or it does not allow our page. A browser does not say which.
const UNREACHABLE: &str = "unreachable";

/// What to type on the PC, so that cauldron-bridge allows the page with this engine. An engine
/// outside of a browser has no page, and the server of the page starts its own one by itself.
fn show_start(network: &Json) {
    let origin = network.text("origin");
    if !origin.is_empty() && !network.at("bridge").flag("own") {
        line(format!("  cauldron-bridge --origin {origin}"));
    }
}

fn ask(engine: &Engine) -> Result<Response> {
    engine.own("GET", "network", &Query::new(), &[], None)
}

fn change(engine: &Engine, bridge: Json) -> Result {
    let body = json!({ "bridge": bridge }).to_string();
    engine.own("POST", "network", &Query::new(), &[], Some(&body))?;
    Ok(())
}

pub fn on(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let mut bridge = json!({});
    if flags.changed("url") {
        bridge["url"] = flags.text("url").into();
    }
    if flags.on("token-stdin") {
        bridge["token"] = secret_from_input("token")?.trim().into();
    } else {
        let network = json(ask(engine)?)?;
        // The server of the page has started this one, and knows its token.
        if flags.changed("url") || !network.flag("own") {
            bridge["token"] = token(&network)?.into();
        }
    }
    change(engine, bridge)?;
    let network = wait(engine)?;
    let state = network.at("bridge");
    if state.text("status") == "on" {
        line(state.text("message"));
        return Ok(());
    }
    if state.text("problem") == UNREACHABLE {
        show_start(&network);
    }
    // With these, trying again cannot help.
    if !matches!(state.text("problem"), "wrongToken" | "wrongVersion") {
        note(format!("Cauldron keeps trying. To stop that, run '{} bridge-off'\n", program()));
    }
    Err(state.text("message").into())
}

fn token(network: &Json) -> Result<String> {
    if !is_terminal(INPUT) {
        return Err("cannot ask for the token without a terminal. Use --token-stdin".into());
    }
    line("Start cauldron-bridge on your PC. It prints a token.");
    show_start(network);
    let token = prompt::password("Token: ").unwrap_or_default();
    match token.trim() {
        "" => Err("token is empty".into()),
        token => Ok(token.into()),
    }
}

/// Follows the network until the state of the bridge is decided.
fn wait(engine: &Engine) -> Result<Json> {
    let query = Query::new().text("stream", "1");
    let mut answer = engine.own("GET", "network", &query, &[], None)?;
    let mut lines = json::Stream::default();
    while let Some(data) = answer.read()? {
        for news in lines.add(&data)? {
            if news.at("bridge").text("status") != "connecting" {
                return Ok(news);
            }
        }
    }
    Err("the engine has stopped".into())
}

pub fn off(cli: &Cli, _: &Flags) -> Result {
    change(cli.engine()?, Json::Null)
}

pub fn status(cli: &Cli, flags: &Flags) -> Result {
    let engine = cli.engine()?;
    let answer = ask(engine)?;
    if flags.changed("format") {
        let answer = text(answer)?;
        return inspect::print(&["network".into()], flags.text("format"), |_| {
            Ok((answer.clone(), "any"))
        });
    }
    let network = json(answer)?;
    let bridge = network.at("bridge");
    line(match bridge.text("status") {
        "" => format!("cauldron-bridge is off. To use it, run '{} bridge-on'", program()),
        _ => bridge.text("message").into(),
    });
    // Somebody else could have set this.
    let url = bridge.text("url");
    if !url.is_empty() {
        line(format!("Its address is {url}. Everything that containers send goes there."));
    }
    if bridge.text("problem") == UNREACHABLE {
        show_start(&network);
    }
    let refused = network.list("refused");
    if refused.is_empty() {
        return Ok(());
    }
    let containers = engine.read("/containers/json", &Query::new().set("all", "1"))?;
    let mut table = String::from("\nCONTAINER\tWHEN\tWHAT DID NOT WORK\n");
    for refusal in refused.iter().rev() {
        let id = refusal.text("container");
        let mut all = containers.as_array().into_iter().flatten();
        let name = all.find(|container| container.text("Id") == id).map_or(short_id(id), own_name);
        let when = age(refusal.int("time") / 1000);
        let (what, advice) = (refusal.text("message"), refusal.text("advice"));
        table.push_str(&format!("{name}\t{when} ago\t{what} {advice}\n"));
    }
    show(&table::align(&table, 10, 3));
    Ok(())
}
