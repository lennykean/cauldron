//! Commands for images.

use super::prune::Pruned;
use crate::cli::Cli;
use crate::commands::containers::age;
use crate::credentials;
use crate::engine::{id, json};
use crate::failure::{Failure, Result};
use crate::files::{self, Target};
use crate::filters::Filters;
use crate::flags::Flags;
use crate::format::{self, Titles, ellipsis};
use crate::go::print::quote;
use crate::go::time::Time;
use crate::go::units::{human_size, human_size_with};
use crate::go::value::Object;
use crate::http::{Query, Response};
use crate::json::{Get, Json};
use crate::output::{line, note};
use crate::platform::Platform;
use crate::reference::{Reference, short_id};
use crate::style::{END, GREEN, RED, Style};
use crate::sys::{ERRORS, INPUT, OUTPUT, is_terminal};
use crate::{inspect, mounts, progress, prompt, tree};
use std::collections::BTreeMap;

pub const TITLES: Titles = &[
    ("ID", "IMAGE ID"),
    ("Repository", "REPOSITORY"),
    ("Tag", "TAG"),
    ("Digest", "DIGEST"),
    ("CreatedSince", "CREATED"),
    ("CreatedAt", "CREATED AT"),
    ("Size", "SIZE"),
    ("Containers", "CONTAINERS"),
    ("SharedSize", "SHARED SIZE"),
    ("UniqueSize", "UNIQUE SIZE"),
];

const TAR: &str = "application/x-tar";

/// The platform as the engine wants it. Nothing stays nothing.
pub fn check_platform(text: &str) -> Result<String> {
    if text.is_empty() {
        return Ok(String::new());
    }
    Ok(Platform::parse(text)?.to_string())
}

/// The platforms from the command line, as JSON.
fn platforms(flags: &Flags) -> Result<Vec<String>> {
    let platforms = flags.list("platform").iter().filter(|text| !text.is_empty());
    platforms
        .map(|text| {
            let platform =
                Platform::parse(text).map_err(|problem| format!("invalid platform: {problem}"))?;
            Ok(platform.json().to_string())
        })
        .collect()
}

fn with_platforms(query: Query, name: &str, platforms: Vec<String>) -> Query {
    platforms.into_iter().fold(query, |query, platform| query.set(name, platform))
}

pub fn pull(cli: &Cli, flags: &Flags) -> Result {
    let quiet = flags.on("quiet");
    let image = image_to_transfer(flags)?;
    let platform = check_platform(flags.text("platform"))?;
    let answer = request_pull(cli, &image, &platform)?;
    if quiet {
        progress::hide(answer, |_| {})?
    } else {
        progress::show(answer, OUTPUT, |_| {})?
    }
    line(image);
    Ok(())
}

/// The image of `pull` and `push`. Without a tag it is `latest`, or all of them with `--all-tags`.
fn image_to_transfer(flags: &Flags) -> Result<Reference> {
    let image = Reference::parse(&flags.args[0])?;
    let is_name_only = image.tag.is_empty() && image.digest.is_empty();
    match (flags.on("all-tags"), is_name_only) {
        (true, true) => Ok(image),
        (true, false) => Err("tag can't be used with --all-tags/-a".into()),
        (false, true) => {
            let image = image.or_latest();
            if !flags.on("quiet") {
                line(format!("Using default tag: {}", image.tag));
            }
            Ok(image)
        }
        (false, false) => Ok(image),
    }
}

fn request_pull(cli: &Cli, image: &Reference, platform: &str) -> Result<Response> {
    let tag = if image.digest.is_empty() { &image.tag } else { &image.digest };
    let query = Query::new()
        .set("fromImage", image.name())
        .text("tag", tag)
        .text("platform", &platform.to_lowercase());
    let account = credentials::for_image(&cli.config, image).header();
    cli.engine()?.post_with("/images/create", &query, &[account], None)
}

/// Before a container is created. The result of the command is its ID, so the progress goes to the
/// place for messages.
pub fn pull_for_container(cli: &Cli, image: &str, platform: &str, quiet: bool) -> Result {
    let image = Reference::parse(image)?.or_latest();
    let answer = request_pull(cli, &image, platform)?;
    if quiet { progress::hide(answer, |_| {}) } else { progress::show(answer, ERRORS, |_| {}) }
}

pub fn push(cli: &Cli, flags: &Flags) -> Result {
    let style = Style::of(OUTPUT);
    let mut platform = String::new();
    if !flags.text("platform").is_empty() {
        let text = flags.text("platform");
        platform = Platform::parse(text)
            .map_err(|problem| format!("Invalid platform {text}{problem}"))?
            .json()
            .to_string();
        style.info("Using --platform pushes only the specified platform manifest of a multi-platform image index.\nOther components, like attestations, will not be included.\nTo push the complete multi-platform image, remove the --platform flag.\n");
    }
    let image = image_to_transfer(flags)?;
    if !image.digest.is_empty() {
        return Err("cannot push a digest reference".into());
    }
    push_image(cli, &image, &platform, flags.on("quiet"))?;
    if platform.is_empty() && is_terminal(OUTPUT) && mounts::own_container().is_some() {
        say_where_it_runs(cli, &image);
    }
    Ok(())
}

/// The images that people build here are for the CPU of their PC, and most servers have another one.
/// It is better to hear that now than from the server.
fn say_where_it_runs(cli: &Cli, image: &Reference) {
    let details = || {
        let path = format!("/images/{}/json", id("image", &image.familiar())?);
        cli.engine()?.read(&path, &Query::new())
    };
    // The push has worked, whatever happens here.
    if let Ok(details) = details()
        && details.text("Architecture") == "arm64"
    {
        let name = image.familiar();
        Style::of(OUTPUT).info(&format!(
            "{name} is for arm64, like this PC. Most servers need an image for amd64."
        ));
    }
}

pub fn push_image(cli: &Cli, image: &Reference, platform: &str, is_quiet: bool) -> Result {
    let answer = request_push(cli, image, platform)?;
    let mut notes = Vec::new();
    let aux = |aux: &Json| notes.extend(push_note(aux));
    let result = if is_quiet {
        progress::hide(answer, aux).map(|()| line(image))
    } else {
        progress::show(answer, OUTPUT, aux)
    };
    for text in notes {
        Style::of(OUTPUT).info(&text);
    }
    result
}

pub fn request_push(cli: &Cli, image: &Reference, platform: &str) -> Result<Response> {
    let query = Query::new().text("tag", &image.tag).text("platform", platform);
    let account = credentials::for_image(&cli.config, image).header();
    let path = format!("/images/{}/push", id("image", &image.name())?);
    cli.engine()?.post_with(&path, &query, &[account], None)
}

fn push_note(aux: &Json) -> Option<String> {
    if aux.flag("manifestPushedInsteadOfIndex") {
        // Docker has colours here even if this goes to a file.
        return Some(format!(
            "Not all multiplatform-content is present and only the available single-platform image was pushed\n{RED}{}{END} -> {GREEN}{}{END}",
            aux.at("originalIndex").text("digest"),
            aux.at("selectedManifest").text("digest"),
        ));
    }
    aux.flag("contentMissing").then(|| {
        "You're trying to push a manifest list/index which \n\t\t\t\treferences multiple platform specific manifests, but not all of them are available locally\n\t\t\t\tor available to the remote repository.\n\n\t\t\t\tMake sure you have all the referenced content and try again.\n\n\t\t\t\tYou can also push only a single platform specific manifest directly by specifying the platform you want to push with the --platform flag.".into()
    })
}

pub fn ls(cli: &Cli, flags: &Flags) -> Result {
    let name = flags.args.first().map_or("", String::as_str);
    let mut filters = Filters::from(flags.list("filter"));
    if !name.is_empty() {
        filters.add("reference", name);
    }
    let (quiet, digests, all) = (flags.on("quiet"), flags.on("digests"), flags.on("all"));
    let (expanded, truncate) = (flags.on("tree"), !flags.on("no-trunc"));
    let mut format = flags.text("format");
    let not_a_tree = [
        (quiet, "--quiet"),
        (!truncate, "--no-trunc"),
        (digests, "--show-digest"),
        (!format.is_empty(), "--format"),
    ];
    let reason = not_a_tree.iter().find(|(is_set, _)| *is_set);
    if let Some((_, flag)) = reason.filter(|_| expanded) {
        return Err(format!("{flag} is not yet supported with --tree").into());
    }
    let mut is_tree = reason.is_none();
    let engine = cli.engine()?;
    let mut query = Query::new().text("filters", &filters.json()).flag("all", all);
    query = query.flag("manifests", is_tree && engine.has("1.47")?);
    let list = engine.read("/images/json", &query)?;
    let is_wanted = |image: &&Json| {
        all || !is_dangling(image)
            || filters.has_name("dangling") && !filters.has("dangling", "false")
    };
    let images: Vec<&Json> = list.as_array().into_iter().flatten().filter(is_wanted).collect();
    if format.is_empty() {
        format = cli.config.text("imagesFormat");
        if quiet || expanded {
            format = "";
        }
        is_tree &= format.is_empty();
    }
    let count = if is_tree {
        // Not every engine knows which contents an image has.
        let has_manifests = engine.has("1.47")?
            && (images.is_empty() || images.iter().any(|image| image.get("Manifests").is_some()));
        tree::print(&images, expanded, has_manifests)
    } else {
        let format = list_format(format, quiet, digests);
        let with_digests = digests || format.contains("{{.Digest}}");
        let rows: Vec<Object> =
            images.iter().flat_map(|image| rows(image, truncate, with_digests, digests)).collect();
        let count = rows.len();
        format::print(&format, TITLES, rows)?;
        count
    };
    const COMMANDS: &[&str] = &[
        "build", "history", "import", "inspect", "list", "load", "ls", "prune", "pull", "push",
        "rm", "save", "tag",
    ];
    if count == 0 && COMMANDS.contains(&name) {
        let program = crate::names::program();
        note(format!(
            "No images found matching \"{name}\": did you mean \"{program} image {name}\"?"
        ));
    }
    Ok(())
}

fn list_format(format: &str, quiet: bool, digests: bool) -> String {
    const CREATED: &str = "{{if .CreatedSince }}{{.CreatedSince}}{{else}}N/A{{end}}";
    let digest = if digests { "\t{{.Digest}}" } else { "" };
    match format {
        "raw" if quiet => "image_id: {{.ID}}".into(),
        "raw" => format!(
            "repository: {{{{ .Repository }}}}\ntag: {{{{.Tag}}}}\n{}image_id: {{{{.ID}}}}\ncreated_at: {{{{.CreatedAt}}}}\nvirtual_size: {{{{.Size}}}}\n",
            if digests { "digest: {{.Digest}}\n" } else { "" },
        ),
        "" | "table" if quiet => "{{.ID}}".into(),
        "" | "table" => format!(
            "table {{{{.Repository}}}}\t{{{{.Tag}}}}{digest}\t{{{{.ID}}}}\t{CREATED}\t{{{{.Size}}}}"
        ),
        format if format.starts_with("table") && !format.contains("{{.Digest}}") => {
            format!("{format}{digest}")
        }
        format => format.into(),
    }
}

fn is_dangling(image: &Json) -> bool {
    let is_only = |name, none| matches!(image.list(name), [one] if one == none);
    image.list("RepoTags").is_empty()
        || is_only("RepoTags", "<none>:<none>") && is_only("RepoDigests", "<none>@<none>")
}

/// An image in a list, with one of its names.
pub fn row(image: &Json, truncate: bool, name: &str, tag: &str, digest: &str) -> Object {
    let id = image.text("Id");
    let created = image.int("Created");
    let (size, shared, count) =
        (image.int("Size"), image.int("SharedSize"), image.int("Containers"));
    // The engine sends -1 for what it has not calculated.
    let known = |is_known: bool, text: String| if is_known { text } else { "N/A".into() };
    let own = human_size((size - shared) as f64);
    Object::row(
        "*formatter.imageContext",
        vec![
            ("ID", if truncate { short_id(id) } else { id }.into()),
            ("Repository", name.into()),
            ("Tag", tag.into()),
            ("Digest", digest.into()),
            ("CreatedSince", format!("{} ago", age(created)).into()),
            ("CreatedAt", Time::from_seconds(created).local().display().into()),
            ("Size", human_size_with(size as f64, 3).into()),
            ("Containers", known(count != -1, count.to_string()).into()),
            ("SharedSize", known(shared != -1, human_size(shared as f64)).into()),
            ("UniqueSize", known(size != -1 && shared != -1, own).into()),
        ],
    )
}

/// An image has a row for each of its names.
fn rows(image: &Json, truncate: bool, with_digests: bool, for_each_digest: bool) -> Vec<Object> {
    let row = |name: &str, tag: &str, digest: &str| row(image, truncate, name, tag, digest);
    if is_dangling(image) && image.list("RepoDigests").is_empty() || is_nameless(image) {
        return vec![row("<none>", "<none>", "<none>")];
    }
    let mut names: BTreeMap<String, (Vec<String>, Vec<String>)> = BTreeMap::new();
    for text in ["RepoTags", "RepoDigests"].iter().flat_map(|name| image.list(name)) {
        let Ok(name) = Reference::parse(text.as_str().unwrap_or_default()) else { continue };
        let (tags, digests) = names.entry(name.familiar_name()).or_default();
        if !name.digest.is_empty() {
            digests.push(name.digest);
        } else if !name.tag.is_empty() {
            tags.push(name.tag);
        }
    }
    let mut rows = Vec::new();
    for (name, (tags, digests)) in names {
        if tags.is_empty() {
            match for_each_digest {
                true => rows.extend(digests.iter().map(|digest| row(&name, "<none>", digest))),
                false => rows.push(row(&name, "<none>", "")),
            }
        }
        for tag in tags {
            if digests.is_empty() || !with_digests {
                rows.push(row(&name, &tag, "<none>"));
            } else {
                rows.extend(digests.iter().map(|digest| row(&name, &tag, digest)));
            }
        }
    }
    rows
}

fn is_nameless(image: &Json) -> bool {
    !image.list("RepoTags").is_empty() && is_dangling(image)
}

pub fn rm(cli: &Cli, flags: &Flags) -> Result {
    let force = flags.on("force");
    let query = Query::new().flag("force", force).flag("noprune", flags.on("no-prune"));
    let query = with_platforms(query, "platforms", platforms(flags)?);
    let mut problems = Vec::new();
    for name in &flags.args {
        let removed = id("image", name)
            .and_then(|name| json(cli.engine()?.delete(&format!("/images/{name}"), &query)?));
        match removed {
            Ok(list) => {
                list.as_array().into_iter().flatten().for_each(|item| match item.text("Deleted") {
                    "" => line(format!("Untagged: {}", item.text("Untagged"))),
                    id => line(format!("Deleted: {id}")),
                })
            }
            Err(problem) => problems.push(problem),
        }
    }
    let is_harmless = force && problems.iter().all(Failure::is_not_found);
    let result = Failure::all(problems);
    match result {
        Err(problem) if is_harmless => {
            note(problem);
            Ok(())
        }
        result => result,
    }
}

const HISTORY: Titles = &[
    ("ID", "IMAGE"),
    ("CreatedSince", "CREATED"),
    ("CreatedAt", "CREATED AT"),
    ("CreatedBy", "CREATED BY"),
    ("Size", "SIZE"),
    ("Comment", "COMMENT"),
];

pub fn history(cli: &Cli, flags: &Flags) -> Result {
    let query = with_platforms(Query::new(), "platform", platforms(flags)?);
    let path = format!("/images/{}/history", id("image", &flags.args[0])?);
    let steps = cli.engine()?.read(&path, &query)?;
    let (human, truncate) = (flags.on("human"), !flags.on("no-trunc"));
    let created = if human { "CreatedSince" } else { "CreatedAt" };
    let format = match flags.text("format") {
        "" | "table" if flags.on("quiet") => "{{.ID}}".into(),
        "" | "table" => format!(
            "table {{{{.ID}}}}\t{{{{.{created}}}}}\t{{{{.CreatedBy}}}}\t{{{{.Size}}}}\t{{{{.Comment}}}}"
        ),
        format => format.into(),
    };
    let row = |step: &Json| {
        let id = step.text("Id");
        let time = Time::from_seconds(step.int("Created"));
        // Images that can be built again byte by byte have no time.
        let is_unknown = time.utc().year <= 2000;
        let since = if is_unknown { "N/A".into() } else { format!("{} ago", age(time.seconds)) };
        let by = step.text("CreatedBy").replace('\t', " ");
        let size = step.int("Size");
        Object::row(
            "*image.historyContext",
            vec![
                ("ID", if truncate { short_id(id) } else { id }.into()),
                ("CreatedSince", since.into()),
                (
                    "CreatedAt",
                    if is_unknown { "N/A".into() } else { time.local().rfc3339().into() },
                ),
                ("CreatedBy", if truncate { ellipsis(&by, 45) } else { by }.into()),
                (
                    "Size",
                    if human { human_size_with(size as f64, 3) } else { size.to_string() }.into(),
                ),
                ("Comment", step.text("Comment").into()),
            ],
        )
    };
    format::print(&format, HISTORY, steps.as_array().into_iter().flatten().map(row).collect())
}

pub fn import(cli: &Cli, flags: &Flags) -> Result {
    let source = flags.args[0].as_str();
    let is_address = source.starts_with("http://") || source.starts_with("https://");
    let body = match source {
        "-" => Some(files::open("")?),
        _ if is_address => None,
        path => Some(files::open(path)?),
    };
    let platform = check_platform(flags.text("platform"))?;
    let repository = flags.args.get(1).map_or("", String::as_str);
    if !repository.is_empty() {
        Reference::parse(repository)?;
    }
    let mut query = Query::new()
        .set("fromSrc", if is_address { source } else { "-" })
        .text("repo", repository)
        .text("message", flags.text("message"))
        .text("platform", &platform.to_lowercase());
    for change in flags.list("change") {
        query = query.set("changes", change);
    }
    let engine = cli.engine()?;
    let answer = match body {
        Some(body) => engine.upload("POST", "/images/create", &query, &[], body, "")?,
        None => engine.post("/images/create", &query, None)?,
    };
    progress::show(answer, OUTPUT, |_| {})
}

pub fn load(cli: &Cli, flags: &Flags) -> Result {
    let path = flags.text("input");
    if path.is_empty() && is_terminal(INPUT) {
        return Err("requested load from stdin, but stdin is empty".into());
    }
    let archive = files::open(path)?;
    let quiet = flags.on("quiet") || !is_terminal(OUTPUT);
    let query = Query::new().set("quiet", if quiet { "1" } else { "0" });
    let query = with_platforms(query, "platform", platforms(flags)?);
    let answer = cli.engine()?.upload("POST", "/images/load", &query, &[], archive, TAR)?;
    progress::show(answer, OUTPUT, |_| {})
}

pub fn save(cli: &Cli, flags: &Flags) -> Result {
    let mut query = Query::new();
    for name in &flags.args {
        query = query.set("names", name);
    }
    let query = with_platforms(query, "platform", platforms(flags)?);
    let mut target = Target::open(flags.text("output"), "failed to save image: ")?;
    target.take(cli.engine()?.get("/images/get", &query)?)
}

pub fn tag(cli: &Cli, flags: &Flags) -> Result {
    let [source, name] = flags.args.as_slice() else { return Ok(()) };
    let check = |text: &str| {
        Reference::parse(text).map_err(|problem| {
            format!(
                "error parsing reference: {} is not a valid repository/tag: {problem}",
                quote(text)
            )
        })
    };
    // An ID is no name, but the engine finds the image by it.
    let is_id = source.len() == 64 && source.bytes().all(|b| b.is_ascii_hexdigit());
    if !is_id {
        check(source)?;
    }
    let new = check(name)?;
    if !new.digest.is_empty() {
        return Err("refusing to create a tag with a digest reference".into());
    }
    let new = new.or_latest();
    let query = Query::new().set("repo", new.name()).text("tag", &new.tag);
    cli.engine()?.post(&format!("/images/{}/tag", id("image", source)?), &query, None)?;
    Ok(())
}

pub fn inspect(cli: &Cli, flags: &Flags) -> Result {
    let platforms = platforms(flags)?;
    inspect::print(&flags.args, flags.text("format"), |name| {
        let query = with_platforms(Query::new(), "platform", platforms.clone());
        let path = format!("/images/{}/json", id("image", name)?);
        Ok((cli.engine()?.read_text(&path, &query)?, "image.InspectResponse"))
    })
}

pub fn prune(cli: &Cli, flags: &Flags) -> Result {
    let what = if flags.on("all") {
        "all images without at least one container associated to them"
    } else {
        "all dangling images"
    };
    let warning = format!("WARNING! This will remove {what}.\nAre you sure you want to continue?");
    let mut filters = cli.prune_filters(flags.list("filter"));
    filters.add("dangling", if flags.on("all") { "false" } else { "true" });
    if !flags.on("force") && !prompt::confirm(&warning) {
        return Ok(());
    }
    prune_now(cli, &filters)?.show(true);
    Ok(())
}

pub fn prune_now(cli: &Cli, filters: &Filters) -> Result<Pruned> {
    let query = Query::new().text("filters", &filters.json());
    let report = json(cli.engine()?.post("/images/prune", &query, None)?)?;
    let deleted = report.list("ImagesDeleted").iter().map(|image| match image.text("Untagged") {
        "" => format!("deleted: {}", image.text("Deleted")),
        name => format!("untagged: {name}"),
    });
    Ok(Pruned::new(&report, "Deleted Images", deleted))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    #[test]
    fn has_a_row_for_each_name() {
        let digest = format!("sha256:{}", "ab".repeat(32));
        let image = json!({
            "Id": digest, "Created": 1, "Size": 1000, "SharedSize": -1, "Containers": -1,
            "RepoTags": ["nginx:1", "nginx:latest", "localhost:5000/x:1"],
            "RepoDigests": [format!("nginx@{digest}"), format!("other@{digest}")],
        });
        let show = |with_digests| {
            rows(&image, true, with_digests, with_digests)
                .iter()
                .map(|row| {
                    ["Repository", "Tag", "Digest"]
                        .map(|name| row.get(name).unwrap().print())
                        .join(" ")
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            show(false),
            ["localhost:5000/x 1 <none>", "nginx 1 <none>", "nginx latest <none>", "other <none> "]
        );
        assert_eq!(
            show(true),
            [
                "localhost:5000/x 1 <none>".to_owned(),
                format!("nginx 1 {digest}"),
                format!("nginx latest {digest}"),
                format!("other <none> {digest}"),
            ]
        );
    }
}
