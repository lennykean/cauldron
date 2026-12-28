//! Builds with `POST /build` of Docker's API. The engine gets the files as an archive, so this also
//! works from outside, and with any engine. The output is that of Docker's old builder.

use super::context::{self, Packed};
use super::order::{Order, is_remote};
use crate::cli::Cli;
use crate::credentials;
use crate::engine::describe;
use crate::failure::{Failure, Result};
use crate::flags::Flags;
use crate::go::units::human_size;
use crate::help::product;
use crate::http::Query;
use crate::json::json;
use crate::output::{self, show};
use crate::platform::Platform;
use crate::progress;
use crate::sys::{self, ERRORS, OUTPUT};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::rc::Rc;

/// Returns the ID of the image.
pub fn build(cli: &Cli, order: &Order, flags: &Flags) -> Result<String> {
    let wanted = &order.build;
    for (flag, is_there) in [
        ("secret", !wanted.secrets.is_empty()),
        ("build-context", !wanted.contexts.is_empty()),
        ("no-cache-filter", !wanted.no_cache_filter.is_empty()),
        ("check", wanted.check),
    ] {
        if is_there {
            return Err(format!(
                "--{flag} only works in Cauldron, where the engine reads the files itself"
            )
            .into());
        }
    }
    let mut query = query(order, flags)?;
    let folder = &*order.folder;
    let (file, text) = (wanted.dockerfile.as_deref(), wanted.dockerfile_inline.as_deref());
    let packed = match &order.archive {
        Some(archive) => Packed {
            archive: Box::new(io::Cursor::new(archive.clone())),
            dockerfile: file.unwrap_or_default().into(),
        },
        // The engine gets the files on its own.
        None if is_remote(folder) => {
            query = query.set("remote", folder);
            let dockerfile = flags.text("file").into();
            Packed { archive: Box::new(io::empty()), dockerfile }
        }
        None => match text {
            Some(text) if folder == "-" => context::only(text),
            text => context::pack(folder, file, text)?,
        },
    };
    let query = query.text("dockerfile", &packed.dockerfile).set("version", "1");
    let account = credentials::header_with_all(&cli.config);
    let account = account.unwrap_or(("X-Registry-Config".into(), "e30=".into()));
    // With --quiet, all of this only comes if something goes wrong.
    let hidden = order.is_quiet.then(|| Rc::new(RefCell::new(String::new())));
    let source: Box<dyn Read> = if is_remote(folder) {
        packed.archive
    } else {
        Box::new(Counted {
            source: packed.archive,
            done: 0,
            shown: 0,
            is_terminal: sys::is_terminal(OUTPUT) && !order.is_quiet,
            is_over: false,
            hidden: hidden.clone(),
        })
    };
    let kind = "application/x-tar";
    let answer = cli.engine()?.upload("POST", "/build", &query, &[account], source, kind)?;

    let mut text = String::new();
    let Some(hidden) = hidden else {
        return progress::show_build(answer, Some(OUTPUT), &mut text);
    };
    progress::show_build(answer, None, &mut text).inspect_err(|_| {
        output::write(ERRORS, (hidden.take() + &text).as_bytes());
    })?;
    // This is the ID then.
    Ok(text.trim().into())
}

fn query(order: &Order, flags: &Flags) -> Result<Query> {
    let wanted = &order.build;
    let mut query = Query::new();
    for tag in &wanted.tags {
        query = query.set("t", tag);
    }
    for host in &wanted.extra_hosts {
        query = query.set("extrahosts", host);
    }
    query = query.flag("q", order.is_quiet).flag("nocache", wanted.no_cache);
    if flags.changed("rm") && !flags.on("rm") {
        query = query.set("rm", "0");
    }
    query = query.flag("forcerm", flags.on("force-rm")).flag("pull", wanted.pull);
    query = query.text("networkmode", wanted.network.as_deref().unwrap_or_default());
    if let Some(size) = wanted.shm_size {
        query = query.set("shmsize", size.to_string());
    }
    query = query.text("target", wanted.target.as_deref().unwrap_or_default());
    let mut args: BTreeMap<&str, Option<&String>> =
        wanted.args.iter().map(|(name, value)| (&**name, Some(value))).collect();
    // Names without a value, if there is no variable here either.
    for name in flags.list("build-arg").iter().filter(|arg| !arg.contains('=')) {
        args.entry(name).or_default();
    }
    if !args.is_empty() {
        query = query.set("buildargs", json!(args).to_string());
    }
    if !wanted.labels.is_empty() {
        query = query.set("labels", json!(wanted.labels).to_string());
    }
    if flags.changed("cache-from") {
        query = query.set("cachefrom", json!(flags.list("cache-from")).to_string());
    }
    if let Some(platform) = &wanted.platform {
        let platform = Platform::parse(platform)
            .map_err(|problem| Failure::new(format!("{platform}{problem}")))?;
        query = query.set("platform", platform.to_string());
    }
    Ok(query)
}

/// Tells how much of the context is sent.
struct Counted {
    source: Box<dyn Read>,
    done: u64,
    shown: u64,
    is_terminal: bool,
    is_over: bool,
    /// Where to write this instead of the output.
    hidden: Option<Rc<RefCell<String>>>,
}

impl Read for Counted {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        const STEP: u64 = 512 * 1024;
        let count = self.source.read(buffer).map_err(|error| {
            io::Error::new(
                error.kind(),
                format!("cannot read the build context: {}", describe(&error)),
            )
        })?;
        self.done += count as u64;
        let is_end = count == 0 && !self.is_over;
        if is_end || self.is_terminal && self.done - self.shown > STEP {
            self.shown = self.done;
            self.is_over = count == 0;
            let (product, size) = (product(), human_size(self.done as f64));
            let end = if is_end { "\r\n" } else { "" };
            let text = format!("Sending build context to {product} daemon {size:>8}\r{end}");
            match &self.hidden {
                Some(hidden) => hidden.borrow_mut().push_str(&text),
                None => show(&text),
            }
        }
        Ok(count)
    }
}
