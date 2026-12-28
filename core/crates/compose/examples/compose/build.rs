//! Answers `POST /cauldron/v1/build` with the real builder: `docker buildx build`. The files are the
//! ones of this computer.

use futures::channel::mpsc;
use futures::stream::StreamExt;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use wci_api::base64;
use wci_api::build::{Build, Context, Error, News, Warning};
use wci_core::{ApiError, Body, Response};

/// The build ends when nobody reads the answer any more. No other one has the same `number`.
pub fn answer(host: String, request: &str, number: u64) -> Response {
    let build: Build = match serde_json::from_str(request) {
        Ok(build) => build,
        Err(error) => return ApiError::invalid(error.to_string()).into(),
    };
    let (lines, body) = mpsc::unbounded();
    let say = move |news: &News| {
        let mut line = serde_json::to_vec(news).expect("news are always valid JSON");
        line.push(b'\n');
        lines.unbounded_send(Ok(line)).is_ok()
    };
    tokio::task::spawn_local(async move {
        let name = format!("compose-build-{number:x}");
        let folder = std::env::temp_dir().join(&name);
        let end = run(&host, &build, &folder, &name, &say).await.unwrap_or_else(|error| {
            let error = Error { message: error.to_string(), ..Error::default() };
            News { error: Some(error), ..News::default() }
        });
        let _ = std::fs::remove_dir_all(&folder);
        for context in 0..build.contexts.len() {
            let name = format!("{name}:{context}");
            let mut remove = docker(&host);
            let remove = remove.args(["image", "rm", &name]);
            let _ = remove.stdout(Stdio::null()).stderr(Stdio::null()).status().await;
        }
        say(&end);
    });
    let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
    let body: Body = body.boxed_local();
    Response { status: 200, headers, body, input: None }
}

/// `folder` is for files that only this build needs, and `name` for images.
async fn run(
    host: &str,
    build: &Build,
    folder: &Path,
    name: &str,
    say: &impl Fn(&News) -> bool,
) -> io::Result<News> {
    std::fs::create_dir_all(folder)?;
    let id = folder.join("id");
    let mut command = docker(host);
    command.args(["buildx", "build", "--progress=rawjson", "--load", "--iidfile"]).arg(&id);
    command.args(flags(host, build, folder, name).await?);
    command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut program = command.spawn()?;
    let mut input = program.stdin.take().expect("it is a pipe");
    input.write_all(build.dockerfile_inline.as_deref().unwrap_or_default().as_bytes()).await?;
    drop(input);

    let output = program.stderr.take().expect("it is a pipe");
    let mut lines = BufReader::new(output).lines();
    let mut text = Vec::new();
    while let Some(line) = lines.next_line().await? {
        match serde_json::from_str::<Value>(&line) {
            Ok(news @ Value::Object(_)) => {
                if !say(&read(news)?) {
                    return Err(io::Error::other("nobody reads the answer"));
                }
            }
            _ => text.push(line),
        }
    }
    if program.wait().await?.success() {
        let image = std::fs::read_to_string(&id)?;
        return Ok(News { image: Some(image.trim().into()), ..News::default() });
    }
    Ok(News { error: Some(explain(&text)), ..News::default() })
}

fn docker(host: &str) -> Command {
    let mut command = Command::new("docker");
    command.env("DOCKER_HOST", host).env_remove("DOCKER_CONTEXT");
    command
}

async fn flags(host: &str, build: &Build, folder: &Path, own: &str) -> io::Result<Vec<String>> {
    let mut flags = Vec::new();
    let mut add = |name: &str, value: &str| flags.push(format!("--{name}={value}"));
    let context = build.context.as_ref().map_or("", |context| &context.path);
    for (name, value) in [
        ("target", &build.target),
        ("platform", &build.platform),
        ("network", &build.network),
        ("shm-size", &build.shm_size.map(|size| size.to_string())),
    ] {
        if let Some(value) = value {
            add(name, value);
        }
    }
    if build.dockerfile_inline.is_some() {
        add("file", "-");
    } else if let Some(file) = &build.dockerfile {
        add("file", &Path::new(context).join(file).to_string_lossy());
    }
    for (name, pairs) in [("build-arg", &build.args), ("label", &build.labels)] {
        pairs.iter().for_each(|(key, value)| add(name, &format!("{key}={value}")));
    }
    for (name, values) in [
        ("tag", &build.tags),
        ("no-cache-filter", &build.no_cache_filter),
        ("add-host", &build.extra_hosts),
    ] {
        values.iter().for_each(|value| add(name, value));
    }
    for (index, (id, data)) in build.secrets.iter().enumerate() {
        let file = folder.join(format!("secret-{index}"));
        std::fs::write(&file, base64::decode(data).unwrap_or_default())?;
        add("secret", &format!("id={id},src={}", file.display()));
    }
    for (index, (name, context)) in build.contexts.iter().enumerate() {
        let source = source(host, context, &format!("{own}:{index}")).await?;
        add("build-context", &format!("{name}={source}"));
    }
    for (name, is_set) in [("no-cache", build.no_cache), ("pull", build.pull)] {
        if is_set {
            add(name, "true");
        }
    }
    flags.push(context.into());
    Ok(flags)
}

/// What a named context is for `buildx`. It only knows images by their names, so one with an ID
/// gets `name` for a while.
async fn source(host: &str, context: &Context, name: &str) -> io::Result<String> {
    let Some(image) = &context.image else { return Ok(context.path.clone()) };
    if !image.starts_with("sha256:") {
        return Ok(format!("docker-image://{image}"));
    }
    docker(host).args(["image", "tag", image, name]).status().await?;
    Ok(format!("docker-image://{name}"))
}

/// The real warnings have their text in Base64, and the rule in front of it.
fn read(mut news: Value) -> io::Result<News> {
    let warnings = news.as_object_mut().and_then(|news| news.remove("warnings"));
    let mut news: News = serde_json::from_value(news)?;
    for warning in warnings.as_ref().and_then(Value::as_array).into_iter().flatten() {
        let text = |key: &str| warning[key].as_str().unwrap_or_default().to_string();
        let short = base64::decode(&text("short")).unwrap_or_default();
        let short = String::from_utf8_lossy(&short).into_owned();
        let (rule, message) = short.split_once(": ").unwrap_or(("", &short));
        let line = |place: &str| {
            let line = &warning["range"][0][place]["line"];
            line.as_u64().unwrap_or_default() as usize
        };
        news.warnings.push(Warning {
            rule: rule.into(),
            message: message.into(),
            url: text("url"),
            file: warning["sourceInfo"]["filename"].as_str().unwrap_or_default().into(),
            first_line: line("start"),
            last_line: line("end"),
            ..Warning::default()
        });
    }
    Ok(news)
}

/// The builder prints the lines of the Dockerfile, and then what is wrong with them.
fn explain(lines: &[String]) -> Error {
    let start = lines.iter().position(|line| line.starts_with("ERROR: ")).unwrap_or(lines.len());
    let (excerpt, message) = lines.split_at(start);
    let message = message.join("\n");
    let message = ["ERROR: ", "failed to build: ", "failed to solve: "]
        .iter()
        .fold(message.as_str(), |text, prefix| text.strip_prefix(prefix).unwrap_or(text));
    let excerpt: String = excerpt.iter().map(|line| format!("{line}\n")).collect();
    Error { message: message.into(), excerpt, ..Error::default() }
}
