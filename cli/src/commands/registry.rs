//! Accounts for registries, and searching for images.

use crate::cli::Cli;
use crate::credentials::{self, Account, HUB, VARIABLE, host_name};
use crate::engine::json;
use crate::failure::Result;
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles, ellipsis};
use crate::go::value::Object;
use crate::http::Query;
use crate::json::{Get, Json};
use crate::names::program;
use crate::output::{line, note, show};
use crate::prompt;
use crate::style::{Style, UNDERLINE};
use crate::sys::{ERRORS, INPUT, is_terminal};
use std::io::Read;

pub fn login(cli: &Cli, flags: &Flags) -> Result {
    let (mut user, mut password) =
        (flags.text("username").to_owned(), flags.text("password").to_owned());
    if flags.changed("password-stdin") {
        if flags.changed("password") {
            return Err(
                "conflicting options: cannot specify both --password and --password-stdin".into()
            );
        }
        if !flags.changed("username") {
            return Err("the --password-stdin option requires --username to be set".into());
        }
    }
    if flags.changed("username") && user.is_empty() {
        return Err("username is empty".into());
    }
    if flags.changed("password") && password.is_empty() {
        return Err("password is empty".into());
    }
    if !password.is_empty() {
        note("WARNING! Using --password via the CLI is insecure. Use --password-stdin.");
    }
    if flags.on("password-stdin") {
        password = secret_from_input("password")?;
    }
    warn_about_variable();
    let server = match flags.args.first().map_or("", String::as_str) {
        "" | "docker.io" => HUB,
        server => host_name(server),
    };
    let mut known = Account { server: server.into(), ..Account::default() };
    if user.is_empty() && password.is_empty() {
        known = Account { server: server.into(), ..credentials::find(&cli.config, server) };
        let has_both = !known.user.is_empty() && !known.password.is_empty();
        if has_both && let Some(status) = login_again(cli, known.clone())? {
            line(status);
            return Ok(());
        }
    }
    if (user.is_empty() || password.is_empty()) && !is_terminal(INPUT) {
        return Err("error: cannot perform an interactive login from a non-TTY device".into());
    }
    user = ask_for_user(user.trim(), known.user.trim(), server)?;
    if password.trim().is_empty() {
        password = ask_for_password(server)?;
    }
    let account = Account { server: server.into(), user, password, ..Account::default() };
    let status = send(cli, account)?;
    if !status.is_empty() {
        line(status);
    }
    Ok(())
}

/// Without the end of the line, which `echo` adds. `what` is for the message.
pub fn secret_from_input(what: &str) -> Result<String> {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    let end = ["\r\n", "\n", "\r"].iter().find_map(|end| text.strip_suffix(end));
    let secret = end.unwrap_or(&text).to_owned();
    if secret.trim().is_empty() {
        return Err(format!("{what} is empty").into());
    }
    Ok(secret)
}

fn warn_about_variable() {
    if std::env::var(VARIABLE).is_ok_and(|value| !value.is_empty()) {
        Style::of(ERRORS).warning(&format!(
            "{VARIABLE} is set and takes precedence.\nUnset {VARIABLE} to restore the CLI auth behaviour.\n"
        ));
    }
}

/// With the account that the user has used before. Nothing if the registry does not accept it any
/// more.
fn login_again(cli: &Cli, account: Account) -> Result<Option<String>> {
    note(format!("Authenticating with existing credentials... [Username: {}]", account.user));
    let program = program();
    Style::of(ERRORS).info(&format!(
        "To login with a different account, run '{program} logout' followed by '{program} login'"
    ));
    note("\n");
    match send(cli, account) {
        Ok(status) => Ok(Some(status)),
        Err(problem) if problem.status == 401 => {
            note("Stored credentials invalid or expired");
            Ok(None)
        }
        Err(problem) => {
            note(format!("Login did not succeed, error: {problem}"));
            Ok(None)
        }
    }
}

/// Lets the engine try the account, and keeps it if that worked.
fn send(cli: &Cli, mut account: Account) -> Result<String> {
    let answer = json(cli.engine()?.post("/auth", &Query::new(), Some(&account.json()))?)?;
    let token = answer.text("IdentityToken");
    if !token.is_empty() {
        account.password.clear();
        account.identity = token.into();
    }
    credentials::store(&mut cli.config.clone(), &account)?;
    Ok(answer.text("Status").into())
}

fn ask_for_user(user: &str, known: &str, server: &str) -> Result<String> {
    if !user.is_empty() {
        return Ok(user.into());
    }
    if server == HUB {
        line(
            "Log in with your Docker ID or email address to push and pull images from Docker Hub. If you don't have a Docker ID, head over to https://hub.docker.com/ to create one.",
        );
        line(
            "You can log in with your password or a Personal Access Token (PAT). Using a limited-scope PAT grants better security and is required for organizations using SSO. Learn more at https://docs.docker.com/go/access-tokens/",
        );
        line("");
    }
    show(&if known.is_empty() { "Username: ".into() } else { format!("Username ({known}): ") });
    let answer = prompt::read_line().unwrap_or_default();
    match answer.trim() {
        "" if known.is_empty() => Err("error: username is required".into()),
        "" => Ok(known.into()),
        answer => Ok(answer.into()),
    }
}

fn ask_for_password(server: &str) -> Result<String> {
    if server == HUB {
        let style = Style::of(ERRORS);
        style.info(&format!(
            "A Personal Access Token (PAT) can be used instead.\nTo create a PAT, visit {}\n\n",
            style.paint(&[UNDERLINE], "https://app.docker.com/settings"),
        ));
    }
    match prompt::password("Password: ").unwrap_or_default() {
        password if password.is_empty() => Err("error: password is required".into()),
        password => Ok(password),
    }
}

pub fn logout(cli: &Cli, flags: &Flags) -> Result {
    warn_about_variable();
    let (shown, servers) = match flags.args.first().map_or("", String::as_str) {
        "" => (HUB, vec![HUB.to_owned()]),
        server => {
            let host = host_name(server);
            let names =
                [server.into(), host.into(), format!("http://{host}"), format!("https://{host}")];
            (host, names.into())
        }
    };
    line(format!("Removing login credentials for {shown}"));
    if let Err(problem) = credentials::erase(&mut cli.config.clone(), &servers) {
        note("WARNING: could not erase credentials:");
        note(format!("{shown}: {problem}"));
    }
    Ok(())
}

const RESULTS: Titles = &[
    ("Name", "NAME"),
    ("Description", "DESCRIPTION"),
    ("StarCount", "STARS"),
    ("IsOfficial", "OFFICIAL"),
];

pub fn search(cli: &Cli, flags: &Flags) -> Result {
    let filters = Filters::from(flags.list("filter"));
    if filters.has_name("is-automated") {
        note(
            "WARNING: the \"is-automated\" filter is deprecated, and searching for \"is-automated=true\" will not yield any results in future.",
        );
    }
    let term = &flags.args[0];
    let server = match term.split_once('/') {
        Some((server, _)) if server == "localhost" || server.contains(['.', ':']) => server,
        _ => "docker.io",
    };
    let limit = flags.int("limit");
    let query = Query::new()
        .set("term", term)
        .text("limit", &if limit > 0 { limit.to_string() } else { String::new() })
        .text("filters", &filters.json());
    let account = credentials::find(&cli.config, server).header();
    let found = json(cli.engine()?.get_with("/images/search", &query, &[account])?)?;
    let format = match flags.text("format") {
        "" | "table" => "table {{.Name}}\t{{.Description}}\t{{.StarCount}}\t{{.IsOfficial}}",
        format => format,
    };
    let truncate = !flags.on("no-trunc");
    // In JSON the last column says true or false.
    let is_json = format == "json" || format.contains("json .");
    let row = |image: &Json| {
        let description = image.text("description").replace(['\n', '\r'], " ");
        let official = match (image.flag("is_official"), is_json) {
            (true, true) => "true",
            (true, false) => "[OK]",
            (false, true) => "false",
            (false, false) => "",
        };
        Object::row(
            "*registry.searchContext",
            vec![
                ("Name", image.text("name").into()),
                (
                    "Description",
                    if truncate { ellipsis(&description, 45) } else { description }.into(),
                ),
                ("StarCount", image.int("star_count").to_string().into()),
                ("IsOfficial", official.into()),
            ],
        )
    };
    format::print(format, RESULTS, found.as_array().into_iter().flatten().map(row).collect())
}
