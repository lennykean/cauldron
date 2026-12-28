//! Features of dev containers: folders with an `install.sh` that adds something to an image, such as
//! Node.js or the client of a database. Mostly, a registry has them.
//! <https://containers.dev/implementors/features/> describes them. A layer on top of the image has each
//! of them, and the label of the new image says what they ask for of a container. So the rest is the
//! same as for an image that somebody else has built with features.

use crate::needs::{user_of, without_comments};
use crate::words;
use futures::stream::{self, StreamExt};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wci_api::base64;
use wci_api::build::{Build, Context as Files};
use wci_api::environments::METADATA;
use wci_compose::docker::{Client, Result, cause, failure};
use wci_compose::files::{Files as Project, clean, join};
use wci_compose::load::cauldron::Feature;
use wci_core::compression::decompress;
use wci_core::tar::{self, Reader};

/// What a feature says about itself.
const ABOUT: &str = "devcontainer-feature.json";
/// It is a text, and nobody writes a long one.
const LONGEST: u64 = 1 << 20;
/// Whoever makes a circle gets an answer, too.
const MOST: usize = 100;

/// Old files name some without a registry. They have moved there since then.
const MOVED: &str = "ghcr.io/devcontainers/features";

/// What the container gets from a feature when it starts. All of this is in the label of the image.
const IN_LABEL: [&str; 12] = [
    "init",
    "privileged",
    "capAdd",
    "securityOpt",
    "entrypoint",
    "mounts",
    "customizations",
    "onCreateCommand",
    "updateContentCommand",
    "postCreateCommand",
    "postStartCommand",
    "postAttachCommand",
];

/// What the step of a feature runs, before its name.
pub const RUNS: &str = "sh /tmp/install/feature ";

/// Runs the script of a feature in a folder of its own, because some write next to it.
const INSTALL: &str = r#"set -e
home() { { getent passwd "$1" 2>/dev/null || grep "^$1:" /etc/passwd || true; } | cut -d: -f6; }
export _CONTAINER_USER_HOME="$(home "$_CONTAINER_USER")" _REMOTE_USER_HOME="$(home "$_REMOTE_USER")"
own=/tmp/cauldron-feature
rm -rf $own && cp -R /tmp/feature $own && cd $own && chmod -R 0755 .
./install.sh
cd / && rm -rf $own
"#;

/// One that is here, with everything that it says.
struct Found {
    /// Without its version: `ghcr.io/devcontainers/features/node`, or a folder of the project.
    id: String,
    /// As people know it: `ghcr.io/devcontainers/features/node:1`.
    name: String,
    options: BTreeMap<String, String>,
    about: Map<String, Value>,
    files: Files,
}

/// Those that a project wants, in the order in which they come. That can be more than it names, because
/// features need others.
#[derive(Default)]
pub struct Features {
    all: Vec<Found>,
    /// Why some of them are not here, for people.
    pub problems: Vec<String>,
}

impl Features {
    /// `project` are its files, with their volume and the folder there. `first` are the features that
    /// it wants to have before the others.
    pub async fn find(
        docker: &Client,
        project: Option<(&dyn Project, &str, &str)>,
        wanted: &[Feature],
        first: &[String],
    ) -> Result<Features> {
        let mut found: Vec<Found> = Vec::new();
        let mut missing: Vec<(String, String)> = Vec::new();
        let mut open: Vec<Feature> = wanted.iter().rev().cloned().collect();
        while let Some(feature) = open.pop() {
            let name = full_name(&feature.name);
            let id = name.as_ref().map_or(&*feature.name, |name| without_version(name));
            if found.iter().any(|it| it.id == id) || missing.iter().any(|(it, _)| it == id) {
                continue;
            }
            if found.len() + missing.len() == MOST {
                return Err(failure(words::many_features(MOST)));
            }
            let id = id.to_string();
            let new = match name {
                Ok(name) => find(docker, project, name, feature.options).await,
                Err(error) => Err(error),
            };
            match new {
                Ok(new) => {
                    open.extend(new.needed());
                    found.push(new);
                }
                Err(error) => missing.push((id, cause(&error).to_string())),
            }
        }
        let first: Vec<String> = first.iter().filter_map(|name| full_name(name).ok()).collect();
        let mut features = Features { all: in_order(found, &first)?, problems: Vec::new() };
        for (id, reason) in missing {
            let others = features.without(&id);
            features.problems.push(words::without_feature(&reason, &others));
        }
        Ok(features)
    }

    pub fn names(&self) -> Vec<String> {
        self.all.iter().map(|it| it.name.clone()).collect()
    }

    /// The folders that each of them adds to `PATH`, with its name.
    pub fn folders(&self) -> Vec<(String, Vec<String>)> {
        self.all.iter().map(|it| (it.name.clone(), it.folders())).collect()
    }

    /// The script of this one has ended with this code. The others can still come, except those that
    /// need it. Returns whether it was one of them.
    pub fn leave_out(&mut self, name: &str, code: &str) -> bool {
        let Some(place) = self.all.iter().position(|it| quoted(&it.name) == name) else {
            return false;
        };
        let feature = self.all.remove(place);
        let others = self.without(&feature.id);
        let reason = words::script_failed(&feature.name, code);
        self.problems.push(words::without_feature(&reason, &others));
        true
    }

    /// Takes those away that need this one, and those that need them. Returns their names.
    fn without(&mut self, id: &str) -> Vec<String> {
        let mut names = Vec::new();
        let mut gone = vec![id.to_string()];
        while let Some(id) = gone.pop() {
            let is_it =
                |it: &Feature| full_name(&it.name).is_ok_and(|it| without_version(&it) == id);
            self.all.retain(|it| {
                let stays = !it.needed().iter().any(is_it);
                if !stays {
                    names.push(it.name.clone());
                    gone.push(it.id.clone());
                }
                stays
            });
        }
        names
    }

    /// The image that has them on top of `image`, as a request for a build. `user` is who works in the
    /// container, if the project says so.
    pub async fn build(&self, docker: &Client, image: &str, user: &str) -> Result<Build> {
        let config = docker.image(image).await?.details.config;
        let label = config.get("Labels").and_then(|labels| labels[METADATA].as_str());
        let own_user = config.get("User").and_then(Value::as_str).unwrap_or_default();
        let of_label = label.and_then(user_of);
        let user = [Some(user), of_label.as_deref(), Some(own_user)].into_iter().flatten();
        let user = user.into_iter().find(|user| !user.is_empty()).unwrap_or("root");
        Ok(build(image, own_user, user, label, &self.all))
    }
}

/// Names of registries have no capital letters, but some files write the owner as GitHub does.
pub fn full_name(name: &str) -> Result<String> {
    if name.starts_with("./") || name.starts_with('/') {
        return Ok(clean(&format!("/{name}")));
    }
    if name.contains("://") || name.starts_with("..") {
        return Err(failure(words::no_such_feature(name)));
    }
    let name = name.trim_end_matches(':');
    let (path, version) = match name.rsplit_once(['@', ':']) {
        Some((path, version)) if !version.contains('/') => (path, &name[path.len()..]),
        _ => (name, ""),
    };
    let version = match version {
        "" if !path.contains('/') => ":1",
        version => version,
    };
    let path = path.to_lowercase();
    Ok(match path.contains('/') {
        true => format!("{path}{version}"),
        false => format!("{MOVED}/{path}{version}"),
    })
}

fn without_version(name: &str) -> &str {
    let path = name.split('@').next().unwrap_or(name);
    match path.rsplit_once(':') {
        Some((path, version)) if !version.contains('/') => path,
        _ => path,
    }
}

async fn find(
    docker: &Client,
    project: Option<(&dyn Project, &str, &str)>,
    name: String,
    options: BTreeMap<String, String>,
) -> Result<Found> {
    let id = without_version(&name).to_string();
    let (text, files) = if name.starts_with('/') {
        let (project, volume, folder) =
            project.ok_or_else(|| failure(words::no_such_feature(&name)))?;
        let path = join(folder, name.trim_start_matches('/'));
        let text = project.read(&join(&path, ABOUT)).await;
        let text = text.map_err(|_| failure(words::no_feature_in(&name, ABOUT)))?;
        (text, Files { volume: Some(volume.into()), path, ..Files::default() })
    } else {
        let archive = docker.artifact(&name).await?.data;
        let data = base64::decode(&archive).unwrap_or_default();
        let text = read_about(data).await.map_err(failure)?;
        let text = text.ok_or_else(|| failure(words::no_feature_in(&name, ABOUT)))?;
        (text, Files { archive: Some(archive), ..Files::default() })
    };
    let about = serde_json::from_str(&without_comments(&String::from_utf8_lossy(&text)));
    let about = about.map_err(|error| failure(words::not_valid(&name, ABOUT, &error)))?;
    Ok(Found { id, name, options, about, files })
}

/// The file in the archive of a feature that says what it is.
async fn read_about(archive: Vec<u8>) -> std::result::Result<Option<Vec<u8>>, String> {
    let archive = decompress(stream::iter([Ok(archive)]).boxed_local());
    let mut reader = Reader::new(archive);
    while let Some(entry) = reader.next().await? {
        if entry.path.trim_start_matches("./") == ABOUT {
            return reader.all(LONGEST).await.map(Some);
        }
    }
    Ok(None)
}

impl Found {
    fn words(&self, field: &str) -> impl Iterator<Item = &str> {
        self.about
            .get(field)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
    }

    /// It does not work without these.
    fn needed(&self) -> Vec<Feature> {
        let needed = self.about.get("dependsOn").and_then(Value::as_object).into_iter().flatten();
        needed.filter_map(|(name, options)| Feature::read(name, options)).collect()
    }

    /// All names that it has had.
    fn ids(&self) -> impl Iterator<Item = String> {
        let place = self.id.rsplit_once('/').map_or("", |(place, _)| place);
        let old = self.words("legacyIds").map(move |id| format!("{place}/{id}"));
        [self.id.clone()].into_iter().chain(old)
    }

    /// Whether all are there that come before it.
    fn can_come(&self, done: &[Found], others: &BTreeSet<String>) -> bool {
        let needed = self.needed();
        let needed = needed.iter().filter_map(|it| full_name(&it.name).ok());
        let before = self.words("installsAfter").filter_map(|name| full_name(name).ok());
        // Those of the second kind only count if somebody wants to have them.
        let mut all = needed.chain(before).map(|name| without_version(&name).to_string());
        all.all(|id| !others.contains(&id) || done.iter().any(|it| it.ids().any(|own| own == id)))
    }

    /// Its options, as the script has them.
    fn variables(&self) -> BTreeMap<String, String> {
        let known = self.about.get("options").and_then(Value::as_object).into_iter().flatten();
        let known = known.filter_map(|(name, option)| {
            Some((name.clone(), Feature::text(option.get("default")?)?))
        });
        let mut all: BTreeMap<_, _> = known.collect();
        all.extend(self.options.clone());
        all.into_iter().map(|(name, value)| (variable(&name), value)).collect()
    }

    /// The folders that it adds to `PATH`, as far as they are known without the image.
    fn folders(&self) -> Vec<String> {
        let set = self.about.get("containerEnv").and_then(Value::as_object);
        let value = |name: &str| set?.get(name)?.as_str();
        let own = value("PATH").unwrap_or_default().split(':').map(|part| {
            // Some name one of their own variables.
            let name = part.strip_prefix('$').unwrap_or_default();
            let name = name.strip_prefix('{').and_then(|it| it.strip_suffix('}')).unwrap_or(name);
            if name == "PATH" { "" } else { value(name).unwrap_or(part) }
        });
        own.filter(|it| it.starts_with('/') && !it.contains('$')).map(String::from).collect()
    }

    /// Its part of the label.
    fn label(&self) -> Value {
        let mut label = self.about.clone();
        label.retain(|field, _| IN_LABEL.contains(&&**field));
        label.insert("id".into(), self.name.clone().into());
        label.into()
    }
}

/// The name that the specification gives an option in the script.
fn variable(option: &str) -> String {
    let is_letter = |letter: char| letter.is_ascii_alphanumeric() || letter == '_';
    let name = option.replace(|letter| !is_letter(letter), "_");
    let rest = name.trim_start_matches(|letter: char| letter.is_ascii_digit() || letter == '_');
    let start = if rest.len() < name.len() { "_" } else { "" };
    format!("{start}{rest}").to_uppercase()
}

/// Round after round, those come whose turn it can be. `first` are those that the project wants to have
/// earlier. The order of the rest is always the same, so that the cache knows it again.
fn in_order(mut open: Vec<Found>, first: &[String]) -> Result<Vec<Found>> {
    let all: BTreeSet<String> = open.iter().flat_map(Found::ids).collect();
    let place = |it: &Found| {
        let place = first.iter().position(|name| without_version(name) == it.id);
        place.unwrap_or(first.len())
    };
    open.sort_by(|one, other| one.name.cmp(&other.name));
    let mut done: Vec<Found> = Vec::new();
    while !open.is_empty() {
        let can: Vec<_> = (0..open.len()).filter(|i| open[*i].can_come(&done, &all)).collect();
        let Some(best) = can.iter().map(|i| place(&open[*i])).min() else {
            let names: Vec<&str> = open.iter().map(|it| &*it.name).collect();
            return Err(failure(words::features_in_a_circle(&names)));
        };
        let mut round = Vec::new();
        for i in can.into_iter().rev().filter(|i| place(&open[*i]) == best).collect::<Vec<_>>() {
            round.push(open.remove(i));
        }
        done.extend(round.into_iter().rev());
    }
    Ok(done)
}

/// `own_user` is the one of the image, and `user` the one who works there.
fn build(image: &str, own_user: &str, user: &str, label: Option<&str>, all: &[Found]) -> Build {
    let mut lines = vec![format!("FROM {image}"), "USER root".into()];
    let or_root = |user: &str| match user.split(':').next() {
        None | Some("") => "root".to_string(),
        Some(user) => user.to_string(),
    };
    let users = [("_CONTAINER_USER", or_root(own_user)), ("_REMOTE_USER", or_root(user))];
    let entries = label.and_then(|label| serde_json::from_str(label).ok());
    let mut entries = match entries {
        Some(Value::Array(entries)) => entries,
        Some(entry @ Value::Object(_)) => vec![entry],
        _ => Vec::new(),
    };
    let mut contexts = BTreeMap::new();
    for (number, feature) in all.iter().enumerate() {
        entries.push(feature.label());
        let set = feature.about.get("containerEnv").and_then(Value::as_object);
        for (name, value) in set.into_iter().flatten() {
            let value = Feature::text(value).unwrap_or_default();
            // `${PATH}` in it means the one of the image.
            let value = value.replace('\\', r"\\").replace('"', r#"\""#).replace('\n', " ");
            lines.push(format!("ENV {name}=\"{value}\""));
        }
        let variables = users.iter().map(|(name, user)| (name.to_string(), user.clone()));
        let variables = variables.chain(feature.variables());
        let variables =
            variables.map(|(name, value)| format!("export {name}={}\n", quoted(&value)));
        let script = variables.collect::<String>() + INSTALL;
        let (context, install) = (format!("feature-{number}"), format!("install-{number}"));
        // The end of the line is what people read while it runs.
        lines.push(format!(
            "RUN --mount=type=bind,from={context},target=/tmp/feature \
             --mount=type=bind,from={install},target=/tmp/install \
             {RUNS}{}",
            quoted(&feature.name)
        ));
        let archive = Some(archive("feature", &script));
        contexts.insert(install, Files { archive, ..Files::default() });
        contexts.insert(context, feature.files.clone());
    }
    if !own_user.is_empty() {
        lines.push(format!("USER {own_user}"));
    }
    let labels = BTreeMap::from([(METADATA.into(), json!(entries).to_string())]);
    let dockerfile_inline = Some(lines.join("\n") + "\n");
    Build { dockerfile_inline, contexts, labels, ..Build::default() }
}

/// Which feature has failed, and with which code, from the message of a build. People know nothing of the
/// file that was built.
pub fn failed(message: &str) -> Option<(&str, &str)> {
    let (_, rest) = message.rsplit_once(RUNS)?;
    let (name, rest) = rest.split_once('"')?;
    Some((name, rest.rsplit_once("exit code: ")?.1.trim()))
}

/// For a shell. Text without anything special stays as people know it.
fn quoted(text: &str) -> String {
    let is_plain = |letter: char| letter.is_ascii_alphanumeric() || "-_./:@".contains(letter);
    match !text.is_empty() && text.chars().all(is_plain) {
        true => text.into(),
        false => format!("'{}'", text.replace('\'', r"'\''")),
    }
}

/// With one file, in Base64.
fn archive(path: &str, text: &str) -> String {
    let size = text.len() as u64;
    let entry = tar::Entry { path: path.into(), size, mode: 0o755, ..tar::Entry::default() };
    let parts = [&tar::header(&entry)[..], text.as_bytes(), &tar::fill_up(size), &tar::END];
    base64::encode(&parts.concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(name: &str, about: Value) -> Found {
        let Value::Object(about) = about else { unreachable!() };
        let name = full_name(name).ok().unwrap();
        let id = without_version(&name).into();
        Found { id, name, options: BTreeMap::new(), about, files: Files::default() }
    }

    #[test]
    fn knows_every_form_of_a_name() {
        for (name, full, id) in [
            (
                "ghcr.io/NicoVIII/features/pnpm:1",
                "ghcr.io/nicoviii/features/pnpm:1",
                "ghcr.io/nicoviii/features/pnpm",
            ),
            ("ghcr.io/a/b/c", "ghcr.io/a/b/c", "ghcr.io/a/b/c"),
            ("ghcr.io/a/b/c:", "ghcr.io/a/b/c", "ghcr.io/a/b/c"),
            ("localhost:5000/a/b", "localhost:5000/a/b", "localhost:5000/a/b"),
            ("ghcr.io/a/b@sha256:1", "ghcr.io/a/b@sha256:1", "ghcr.io/a/b"),
            (
                "github-cli",
                "ghcr.io/devcontainers/features/github-cli:1",
                "ghcr.io/devcontainers/features/github-cli",
            ),
            (
                "node:2",
                "ghcr.io/devcontainers/features/node:2",
                "ghcr.io/devcontainers/features/node",
            ),
            ("./.devcontainer/own", "/.devcontainer/own", "/.devcontainer/own"),
        ] {
            let found = full_name(name).ok().unwrap();
            assert_eq!((&*found, without_version(&found)), (full, id));
        }
        assert!(full_name("https://example.com/feature.tgz").is_err());
        assert!(full_name("../outside").is_err());
    }

    #[test]
    fn names_options_as_the_specification_does() {
        for (option, name) in
            [("version", "VERSION"), ("node-gyp", "NODE_GYP"), ("2fast", "_FAST"), ("_x", "_X")]
        {
            assert_eq!(variable(option), name);
        }
    }

    #[test]
    fn installs_them_in_the_right_order() {
        let names = |first: &[&str]| {
            let all = vec![
                found("r.io/d", json!({ "dependsOn": { "r.io/a:1": {} } })),
                found("r.io/c", json!({ "installsAfter": ["r.io/b", "r.io/nobody-wants-it"] })),
                found("r.io/b:2", json!({})),
                found("r.io/a", json!({ "installsAfter": ["r.io/old-c"] })),
                found("r.io/e", json!({})),
            ];
            let first: Vec<String> = first.iter().map(ToString::to_string).collect();
            let order = in_order(all, &first).ok().unwrap();
            order.iter().map(|it| it.name.replace("r.io/", "")).collect::<Vec<_>>().join(" ")
        };
        assert_eq!(names(&[]), "a b:2 e c d");
        assert_eq!(names(&["r.io/e", "r.io/d"]), "e a b:2 d c");
        let circle = vec![
            found("r.io/a", json!({ "installsAfter": ["r.io/b"] })),
            found("r.io/b", json!({ "legacyIds": ["old"], "installsAfter": ["r.io/a"] })),
        ];
        assert!(in_order(circle, &[]).is_err());
    }

    #[test]
    fn one_that_fails_only_takes_those_along_that_need_it() {
        let all = vec![
            found("r.io/a:1", json!({})),
            found("r.io/b:1", json!({ "dependsOn": { "r.io/a:2": {} } })),
            found("r.io/c:1", json!({ "dependsOn": { "r.io/b": {} } })),
            found("r.io/d:1", json!({ "installsAfter": ["r.io/a"] })),
        ];
        let mut features = Features { all, problems: Vec::new() };
        assert!(!features.leave_out("r.io/x:1", "1"));
        assert!(features.leave_out("r.io/a:1", "100"));
        assert_eq!(features.names(), ["r.io/d:1"]);
        let problem = "a:1 failed with code 100, so b:1 and c:1 are missing too.";
        assert_eq!(features.problems, [problem]);
    }

    #[test]
    fn writes_the_dockerfile_and_the_label() {
        let mut node = found(
            "r.io/node:1",
            json!({
                "id": "node",
                "options": { "version": { "default": "lts" }, "yarn": { "default": true } },
                "containerEnv": { "PATH": "/n/bin:${PATH}" },
                "customizations": { "vscode": { "extensions": ["a.b"] } },
            }),
        );
        node.options.insert("version".into(), "it's 22".into());
        let label = Some(r#"[{ "remoteUser": "vscode" }]"#);
        let build = build("base:1", "1000:1000", "vscode", label, &[node]);
        let text = build.dockerfile_inline.unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[..3], ["FROM base:1", "USER root", r#"ENV PATH="/n/bin:${PATH}""#]);
        let run = " sh /tmp/install/feature r.io/node:1";
        assert!(lines[3].starts_with("RUN --mount=") && lines[3].ends_with(run), "{}", lines[3]);
        let install = build.contexts["install-0"].archive.as_ref().unwrap();
        let install = String::from_utf8(base64::decode(install).unwrap()).unwrap();
        let variables = r"export _CONTAINER_USER=1000
export _REMOTE_USER=vscode
export VERSION='it'\''s 22'
export YARN=true
";
        assert!(install.contains(variables), "{install}");
        assert_eq!(lines[4], "USER 1000:1000");
        let label: Value = serde_json::from_str(&build.labels[METADATA]).unwrap();
        let own = json!({ "id": "r.io/node:1", "customizations": { "vscode": { "extensions": ["a.b"] } } });
        assert_eq!(label, json!([{ "remoteUser": "vscode" }, own]));
        assert_eq!(build.contexts.len(), 2);
        let message = r#"process "/bin/sh -c sh /tmp/install/feature r.io/node:1" did not complete successfully: exit code: 100"#;
        assert_eq!(failed(message), Some(("r.io/node:1", "100")));
    }
}
