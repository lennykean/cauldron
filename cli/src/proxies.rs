//! Proxies from the user's configuration, which new containers get as variables.

use crate::cli::Cli;
use crate::failure::Result;
use crate::json::{Get, Json};

/// Adds the proxies to the variables that the user has given. Of several values for one name only
/// the last one stays.
pub fn environment(cli: &Cli, given: Vec<String>) -> Result<Vec<String>> {
    const NAMES: &[(&str, &str)] = &[
        ("httpProxy", "HTTP_PROXY"),
        ("httpsProxy", "HTTPS_PROXY"),
        ("noProxy", "NO_PROXY"),
        ("ftpProxy", "FTP_PROXY"),
        ("allProxy", "ALL_PROXY"),
    ];
    let mut env: Vec<String> = Vec::new();
    let name = |variable: &str| variable.split('=').next().unwrap_or_default().to_owned();
    for variable in given {
        match env.iter_mut().find(|other| name(other) == name(&variable)) {
            Some(other) => *other = variable,
            None => env.push(variable),
        }
    }
    let Some(proxies) = cli.config.content.get("proxies") else { return Ok(env) };
    let host = proxies.at(&cli.engine()?.host);
    let proxies: &Json = if host.is_object() { host } else { proxies.at("default") };
    for (field, variable) in NAMES {
        let value = proxies.text(field);
        for variable in [(*variable).to_owned(), variable.to_lowercase()] {
            if !value.is_empty() && !env.iter().any(|other| name(other) == variable) {
                env.push(format!("{variable}={value}"));
            }
        }
    }
    Ok(env)
}
