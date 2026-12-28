//! Finds out from its files which languages a project is written in, and what it needs then: images
//! with these versions, and the commands that get its packages.

use super::toml;
use super::tools::repository;
use super::versions::{exact, newest_in, tag};
use serde_json::Value;
use std::collections::BTreeSet;
use wci_api::files::FileType;
use wci_compose::files::{Files, join};

/// What a project of a language needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Language {
    /// As people call it.
    pub name: &'static str,
    /// It is in every image that has the language.
    pub program: &'static str,
    /// The image with the newest version, or with the newest one that has long support. The small
    /// images are enough, unless packages want to have a C compiler: Cauldron brings Git and the
    /// usual commands along.
    usual: &'static str,
    /// The image for a version.
    image: &'static str,
    /// How many numbers this version has.
    numbers: usize,
    /// Any of these files in a folder means this language. The end is enough if it begins with a
    /// star.
    files: &'static [&'static str],
    /// These mean it as well, if nothing says anything else.
    hints: &'static [&'static str],
    /// What makes it work in another image.
    pub parts: Parts,
    /// A program that belongs to it, but is in another image: this image, and the path.
    pub tool: Option<(&'static str, &'static str)>,
}

/// Where a language is in its image.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Parts {
    /// Folders end with a slash.
    pub paths: &'static [&'static str],
    pub variables: &'static [&'static str],
    /// What comes to the front of `PATH`.
    pub programs: Option<&'static str>,
    /// Shell snippet run after copying libraries, when the runtime needs a fallback on older bases.
    pub after_copy: Option<&'static str>,
}

const LOCAL: Parts =
    Parts { paths: &["/usr/local/"], variables: &[], programs: None, after_copy: None };

/// Fallback when .NET is copied onto a base with an older glibc where ICU cannot load: enable
/// invariant globalization in the shared framework config so .NET still runs instead of aborting.
/// Self-contained binaries (`dotnet publish --self-contained`) bring their own runtime and do not
/// read this shared config; they need `libicu` installed in the base image or
/// `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`.
const DOTNET_AFTER_COPY: &str = r#"if ! ldconfig -p 2>/dev/null | grep -q 'libicuuc\.so'; then
    printf 'cauldron: no compatible libicu on this base image; enabling .NET invariant globalization\n' >&2
    for cfg in /usr/share/dotnet/shared/Microsoft.NETCore.App/*/Microsoft.NETCore.App.runtimeconfig.json; do
        if [ ! -f "$cfg" ] || grep -q 'System.Globalization.Invariant' "$cfg"; then continue; fi
        if grep -q '"configProperties"' "$cfg"; then
            sed -i 's/"configProperties"[[:space:]]*:[[:space:]]*{/"configProperties": { "System.Globalization.Invariant": true,/' "$cfg"
        else
            sed -i 's/"runtimeOptions"[[:space:]]*:[[:space:]]*{/"runtimeOptions": { "configProperties": { "System.Globalization.Invariant": true },/' "$cfg"
        fi
    done
fi
"#;

/// The first ones need the most of the system that their images have, such as a C compiler. So they
/// stay where they are, and the others come to them.
const LANGUAGES: [Language; 11] = [
    Language {
        name: "Rust",
        program: "cargo",
        usual: "rust:1-slim",
        image: "rust:{}-slim",
        numbers: 2,
        files: &["Cargo.toml"],
        hints: &[],
        parts: Parts {
            paths: &["/usr/local/cargo/", "/usr/local/rustup/"],
            variables: &["RUSTUP_HOME=/usr/local/rustup", "CARGO_HOME=/usr/local/cargo"],
            programs: Some("/usr/local/cargo/bin"),
            after_copy: None,
        },
        tool: None,
    },
    Language {
        name: "PHP",
        program: "php",
        usual: "php:cli",
        image: "php:{}-cli",
        numbers: 2,
        files: &["composer.json"],
        hints: &["*.php"],
        parts: Parts { variables: &["PHP_INI_DIR=/usr/local/etc/php"], ..LOCAL },
        tool: Some(("composer:2", "/usr/bin/composer")),
    },
    Language {
        name: "Ruby",
        program: "ruby",
        usual: "ruby:3",
        image: "ruby:{}",
        numbers: 3,
        files: &["Gemfile"],
        hints: &["*.rb"],
        parts: Parts {
            variables: &[
                "GEM_HOME=/usr/local/bundle",
                "BUNDLE_APP_CONFIG=/usr/local/bundle",
                "BUNDLE_SILENCE_ROOT_WARNING=1",
            ],
            programs: Some("/usr/local/bundle/bin"),
            ..LOCAL
        },
        tool: None,
    },
    Language {
        name: "Elixir",
        program: "mix",
        usual: "elixir:slim",
        image: "elixir:{}-slim",
        numbers: 2,
        files: &["mix.exs"],
        hints: &[],
        parts: LOCAL,
        tool: None,
    },
    Language {
        name: ".NET",
        program: "dotnet",
        usual: "mcr.microsoft.com/dotnet/sdk:10.0",
        image: "mcr.microsoft.com/dotnet/sdk:{}",
        numbers: 2,
        files: &["*.sln", "*.slnx", "*.csproj", "*.fsproj", "global.json"],
        hints: &[],
        parts: Parts {
            paths: &["/usr/share/dotnet/"],
            variables: &["DOTNET_ROOT=/usr/share/dotnet"],
            programs: Some("/usr/share/dotnet"),
            after_copy: Some(DOTNET_AFTER_COPY),
        },
        tool: None,
    },
    Language {
        name: "Python",
        program: "python3",
        usual: "python:3-slim",
        image: "python:{}-slim",
        numbers: 2,
        files: &["pyproject.toml", "requirements.txt", "setup.py", "Pipfile", "uv.lock"],
        hints: &["*.py"],
        parts: LOCAL,
        tool: None,
    },
    Language {
        name: "Java",
        program: "java",
        usual: "eclipse-temurin:25-jdk",
        image: "eclipse-temurin:{}-jdk",
        numbers: 1,
        files: &["pom.xml", "build.gradle", "build.gradle.kts", "gradlew"],
        hints: &["*.java"],
        parts: Parts {
            paths: &["/opt/java/openjdk/"],
            variables: &["JAVA_HOME=/opt/java/openjdk"],
            programs: Some("/opt/java/openjdk/bin"),
            after_copy: None,
        },
        tool: None,
    },
    Language {
        name: "Deno",
        program: "deno",
        usual: "denoland/deno:debian",
        image: "denoland/deno:debian-{}",
        numbers: 3,
        files: &["deno.json", "deno.jsonc"],
        hints: &[],
        parts: Parts {
            paths: &["/usr/bin/deno"],
            variables: &["DENO_INSTALL_ROOT=/usr/local"],
            ..LOCAL
        },
        tool: None,
    },
    Language {
        name: "Bun",
        program: "bun",
        usual: "oven/bun:slim",
        image: "oven/bun:{}-slim",
        numbers: 3,
        files: &["bun.lock", "bun.lockb"],
        hints: &[],
        parts: Parts { paths: &["/usr/local/bin/"], ..LOCAL },
        tool: None,
    },
    Language {
        name: "Node.js",
        program: "node",
        usual: "node:lts-slim",
        image: "node:{}-slim",
        numbers: 1,
        files: &["package.json"],
        hints: &["index.html", "*.js", "*.mjs", "*.ts"],
        // Yarn is in the second one.
        parts: Parts { paths: &["/usr/local/", "/opt/"], ..LOCAL },
        tool: None,
    },
    // It needs nothing of the system, so the smallest of its images will do for all others.
    Language {
        name: "Go",
        program: "go",
        usual: "golang:1-alpine",
        image: "golang:{}-alpine",
        numbers: 2,
        files: &["go.mod", "go.work"],
        hints: &["*.go"],
        parts: Parts {
            paths: &["/usr/local/go/", "/etc/ssl/certs/ca-certificates.crt"],
            variables: &["GOPATH=/go"],
            programs: Some("/go/bin:/usr/local/go/bin"),
            after_copy: None,
        },
        tool: None,
    },
];

/// These run the same programs, so one of them is enough for a folder.
const SCRIPTS: [&str; 3] = ["Deno", "Bun", "Node.js"];

/// For projects that say nothing.
pub const OTHER: &str = "debian:stable-slim";

/// How many folders of a project get their packages.
const MOST_FOLDERS: usize = 5;

/// Folders with files of somebody else.
const FOREIGN: [&str; 7] =
    ["node_modules", "vendor", "dist", "build", "target", "venv", "third_party"];

/// Folders that come with a project, but are not what somebody works on.
const ASIDE: [&str; 9] =
    ["benchmarks", "doc", "docs", "e2e", "example", "examples", "scripts", "test", "tests"];

/// A language that is in the files of a project.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub language: Language,
    /// The version that the project asks for.
    pub version: Option<String>,
    /// The file that says so, from the folder of the project.
    pub file: String,
    /// The folders with this language, and what gets their packages.
    pub folders: Vec<Folder>,
}

impl Found {
    /// Whether its files are in the folder of the project itself, and not only below it.
    pub fn is_at_the_top(&self) -> bool {
        self.folders.iter().any(|folder| folder.path.is_empty())
    }

    pub fn image(&self) -> String {
        self.language.image(self.version.as_deref())
    }
}

/// A folder of a project, from the project's own one. That one is empty.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    pub path: String,
    pub install: Option<Install>,
}

/// Gets the packages of a folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Install {
    /// What somebody would type: `pnpm install`.
    pub name: String,
    /// The same for a shell. It gets the tool first if the image does not have it.
    pub command: String,
}

impl Language {
    /// The one with this short name, as in `python-node`.
    pub fn by_id(id: &str) -> Option<Language> {
        LANGUAGES.into_iter().find(|language| match language.name {
            "Node.js" => id == "node",
            ".NET" => id == "dotnet",
            name => name.to_lowercase() == id,
        })
    }

    /// The language that an image is for: `docker.io/library/node:22` or `bitnami/node`.
    pub fn of_image(image: &str) -> Option<Language> {
        let name = |image: &str| {
            let name = repository(image);
            let name = name.strip_prefix("docker.io/").unwrap_or(name);
            name.strip_prefix("library/").unwrap_or(name).to_string()
        };
        let wanted = name(image);
        let last = |name: &str| name.rsplit('/').next().unwrap_or(name).to_string();
        let same = LANGUAGES.iter().find(|language| name(language.image) == wanted);
        let similar =
            || LANGUAGES.iter().find(|language| last(&name(language.image)) == last(&wanted));
        // It has PHP, too.
        let composer =
            || LANGUAGES.iter().find(|language| language.name == "PHP" && wanted == "composer");
        same.or_else(similar).or_else(composer).copied()
    }

    /// Without a version, the usual one.
    pub fn image(&self, version: Option<&str>) -> String {
        version.map_or(self.usual.into(), |version| self.image.replace("{}", version))
    }

    /// The image with the same version, but on the system that all others have, too.
    pub fn similar_image(&self, image: &str) -> String {
        let is_own = repository(self.image);
        let tag = image.split('@').next().unwrap_or(image)[repository(image).len()..]
            .trim_start_matches(':');
        if repository(image) == is_own && !tag.contains("alpine") {
            return image.into();
        }
        let last = |name: &str| name.rsplit('/').next().unwrap_or(name).to_string();
        if last(repository(image)) != last(is_own) {
            // Its versions are about something else.
            return self.usual.into();
        }
        // `denoland/deno` has the system in front.
        let version = tag.strip_prefix("alpine-").unwrap_or(tag);
        let end = version.find(|letter: char| !letter.is_ascii_digit() && letter != '.');
        let version = version[..end.unwrap_or(version.len())].trim_end_matches('.');
        self.image(Some(version).filter(|version| !version.is_empty()))
    }

    /// How much this language needs of the system. More is first.
    pub fn rank(&self) -> usize {
        let position = LANGUAGES.iter().position(|language| language.name == self.name);
        position.unwrap_or(LANGUAGES.len())
    }
}

/// The file with one of these names, or with one of these ends.
fn file_in<'a>(names: &'a [String], wanted: &[&str]) -> Option<&'a str> {
    let is_meant = |wanted: &str, name: &str| match wanted.strip_prefix('*') {
        Some(end) => name.ends_with(end),
        None => name == wanted,
    };
    let names = || names.iter().map(String::as_str);
    wanted.iter().find_map(|wanted| names().find(|name| is_meant(wanted, name)))
}

/// The languages of a folder with these files, and the files that say so.
fn of_files(names: &[String]) -> Vec<(Language, &str)> {
    let mut found: Vec<(Language, &str)> = Vec::new();
    for language in LANGUAGES {
        let Some(file) = file_in(names, language.files) else { continue };
        let is_script = |name: &str| SCRIPTS.contains(&name);
        if is_script(language.name) && found.iter().any(|(other, _)| is_script(other.name)) {
            continue;
        }
        found.push((language, file));
    }
    found
}

/// How many folders have a Compose file of their own, so that each is a project by itself.
pub async fn count_projects(files: &dyn Files, root: &str) -> usize {
    let mut count = 0;
    for entry in files.entries(root).await.unwrap_or_default() {
        if entry.kind != FileType::Directory {
            continue;
        }
        let entries = files.entries(&join(root, &entry.name)).await.unwrap_or_default();
        let names: Vec<String> = entries.into_iter().map(|entry| entry.name).collect();
        count += usize::from(super::compose::file_in(&names).is_some());
    }
    count
}

/// Looks in the folder of a project, in the folders directly in it, and in `others`. The first
/// language is the one of the first folder that has one.
pub async fn find(files: &dyn Files, root: &str, others: &[String]) -> Vec<Found> {
    let entries = files.entries(root).await.unwrap_or_default();
    let is_own =
        |name: &str| !name.starts_with('.') && !FOREIGN.contains(&name) && !ASIDE.contains(&name);
    let inside = entries.iter().filter(|entry| entry.kind == FileType::Directory);
    let inside = inside.map(|entry| entry.name.clone()).filter(|name| is_own(name));
    let mut seen = BTreeSet::new();
    let mut found: Vec<Found> = Vec::new();
    let mut count = 0;
    for path in [String::new()].into_iter().chain(others.iter().cloned()).chain(inside) {
        if !seen.insert(path.clone()) {
            continue;
        }
        let folder = join(root, &path);
        let Ok(entries) = files.entries(&folder).await else { continue };
        let names: Vec<String> = entries.into_iter().map(|entry| entry.name).collect();
        let project = Reader { files, folder: &folder, names: &names };
        for (language, file) in of_files(&names) {
            count += 1;
            let install = project.install(&language).await.filter(|_| count <= MOST_FOLDERS);
            let own = Folder { path: path.clone(), install };
            if let Some(known) = found.iter_mut().find(|it| it.language.name == language.name) {
                known.folders.push(own);
                continue;
            }
            let version = project.version(&language).await;
            let (version, file) = match version {
                Some((version, file)) => (Some(version), file),
                None => (None, file),
            };
            let file = join(&path, file).trim_start_matches('/').into();
            found.push(Found { language, version, file, folders: vec![own] });
        }
    }
    if found.is_empty() {
        let names: Vec<String> = entries.into_iter().map(|entry| entry.name).collect();
        let hint = |language: &Language| Some((*language, file_in(&names, language.hints)?));
        found.extend(LANGUAGES.iter().find_map(hint).map(|(language, file)| Found {
            language,
            version: None,
            file: file.into(),
            folders: Vec::new(),
        }));
    }
    found
}

/// Reads the files of a folder.
struct Reader<'a> {
    files: &'a dyn Files,
    folder: &'a str,
    names: &'a [String],
}

impl Reader<'_> {
    fn has(&self, name: &str) -> bool {
        self.names.iter().any(|it| it == name)
    }

    async fn read(&self, name: &str) -> Option<String> {
        if !self.has(name) {
            return None;
        }
        let data = self.files.read(&join(self.folder, name)).await.ok()?;
        Some(String::from_utf8_lossy(&data).into_owned())
    }

    /// The first line that says something.
    async fn line(&self, name: &str) -> Option<String> {
        let text = self.read(name).await?;
        let mut lines = text.lines().map(str::trim);
        lines.find(|line| !line.is_empty() && !line.starts_with('#')).map(String::from)
    }

    async fn json(&self, name: &str) -> Option<Value> {
        serde_json::from_str(self.read(name).await?.trim_start_matches('\u{feff}')).ok()
    }

    /// The version in a file that only has this. Nothing if there is no number in it.
    async fn exact(&self, name: &str) -> Option<Vec<u32>> {
        exact(&self.line(name).await?)
    }

    /// The version that the project wants to have, as in the name of an image, and the file that
    /// says so.
    async fn version(&self, language: &Language) -> Option<(String, &'static str)> {
        let count = language.numbers;
        let (numbers, file) = match language.name {
            "Node.js" => self.node().await?,
            "Python" => self.python().await?,
            "Ruby" => (self.exact(".ruby-version").await?, ".ruby-version"),
            "Rust" => self.rust().await?,
            "Java" => self.java().await?,
            ".NET" => {
                let json = self.json("global.json").await?;
                (exact(json.pointer("/sdk/version")?.as_str()?)?, "global.json")
            }
            "PHP" => {
                let json = self.json("composer.json").await?;
                let range = json.pointer("/require/php")?.as_str()?;
                (newest_in(range, 2)?, "composer.json")
            }
            _ => return None,
        };
        Some((tag(&numbers, count), file))
    }

    async fn node(&self) -> Option<(Vec<u32>, &'static str)> {
        for file in [".nvmrc", ".node-version"] {
            if let Some(version) = self.exact(file).await {
                return Some((version, file));
            }
        }
        let json = self.json("package.json").await?;
        let volta = json.pointer("/volta/node").and_then(Value::as_str).and_then(exact);
        let range = || newest_in(json.pointer("/engines/node")?.as_str()?, 1);
        Some((volta.or_else(range)?, "package.json"))
    }

    async fn python(&self) -> Option<(Vec<u32>, &'static str)> {
        for file in [".python-version", "runtime.txt"] {
            if let Some(version) = self.exact(file).await.filter(|version| version.len() > 1) {
                return Some((version, file));
            }
        }
        if let Some(text) = self.read("pyproject.toml").await {
            let range = toml::value(&text, "project", "requires-python");
            let range = range.or_else(|| toml::value(&text, "tool.poetry.dependencies", "python"));
            if let Some(version) = range.and_then(|range| newest_in(&range, 2)) {
                return Some((version, "pyproject.toml"));
            }
        }
        let text = self.read("Pipfile").await?;
        Some((exact(&toml::value(&text, "requires", "python_version")?)?, "Pipfile"))
    }

    async fn rust(&self) -> Option<(Vec<u32>, &'static str)> {
        if let Some(text) = self.read("rust-toolchain.toml").await {
            let channel = toml::value(&text, "toolchain", "channel")?;
            return Some((exact(&channel)?, "rust-toolchain.toml"));
        }
        Some((self.exact("rust-toolchain").await?, "rust-toolchain"))
    }

    async fn java(&self) -> Option<(Vec<u32>, &'static str)> {
        let file = ".java-version";
        let (version, file) = match self.exact(file).await {
            Some(version) => (version, file),
            None => {
                let text = self.read("pom.xml").await?;
                let names = ["java.version", "maven.compiler.release", "maven.compiler.source"];
                let version = names.iter().find_map(|name| {
                    let (_, rest) = text.split_once(&format!("<{name}>"))?;
                    exact(rest.split('<').next()?.trim())
                });
                (version?, "pom.xml")
            }
        };
        // Until 8, they were called 1.8 and so on.
        let version = if version.first() == Some(&1) { version[1..].to_vec() } else { version };
        Some((version, file))
    }

    async fn install(&self, language: &Language) -> Option<Install> {
        let one = |command: &str| Some(Install { name: command.into(), command: command.into() });
        match language.name {
            "Node.js" if self.has("package.json") => Some(self.npm().await),
            "Python" => self.pip().await,
            "Go" if self.has("go.mod") => one("go mod download"),
            "Rust" => one("cargo fetch"),
            ".NET"
                if file_in(self.names, &["*.sln", "*.slnx", "*.csproj", "*.fsproj"]).is_some() =>
            {
                one("dotnet restore")
            }
            "Elixir" => Some(Install {
                name: "mix deps.get".into(),
                command: "mix local.hex --force --if-missing && mix deps.get".into(),
            }),
            "Ruby" => one("bundle install"),
            "PHP" => one("composer install"),
            "Deno" => one("deno install"),
            "Bun" => one("bun install"),
            _ => None,
        }
    }

    async fn npm(&self) -> Install {
        let json = self.json("package.json").await.unwrap_or_default();
        // `pnpm@9.12.0+sha512.0f1e`
        let wanted = json.get("packageManager").and_then(Value::as_str).unwrap_or_default();
        let wanted = wanted.split('+').next().unwrap_or_default();
        let manager = wanted.split('@').next().unwrap_or_default();
        let locks = [("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lock", "bun")];
        let by_lock = locks.iter().find(|(lock, _)| self.has(lock)).map(|(_, manager)| *manager);
        let manager = match manager {
            "npm" => "npm",
            "pnpm" | "yarn" | "bun" => manager,
            _ => by_lock.unwrap_or("npm"),
        };
        if manager == "npm" {
            let has_lock = self.has("package-lock.json") || self.has("npm-shrinkwrap.json");
            let command = if has_lock { "npm ci" } else { "npm install" };
            return Install { name: command.into(), command: command.into() };
        }
        let package = match wanted {
            "" => manager.to_string(),
            // npm only has the first one. That one starts whatever the project brings along.
            wanted if wanted.starts_with("yarn@") && !wanted.starts_with("yarn@1") => "yarn".into(),
            wanted => wanted.into(),
        };
        let name = format!("{manager} install");
        Install {
            command: format!(
                "command -v {manager} >/dev/null || npm install --global '{}'; {name}",
                package.replace('\'', "")
            ),
            name,
        }
    }

    async fn pip(&self) -> Option<Install> {
        let with = |tool: &str, name: &str| Install {
            name: name.into(),
            command: format!("command -v {tool} >/dev/null || pip install {tool}; {name}"),
        };
        let one = |command: &str| Install { name: command.into(), command: command.into() };
        if self.has("uv.lock") {
            return Some(with("uv", "uv sync"));
        }
        if self.has("poetry.lock") {
            return Some(with("poetry", "poetry install"));
        }
        if self.has("Pipfile") {
            return Some(with("pipenv", "pipenv install --dev"));
        }
        if self.has("requirements.txt") {
            let mut command = "pip install -r requirements.txt".to_string();
            for name in ["requirements-dev.txt", "dev-requirements.txt"] {
                if self.has(name) {
                    command += &format!(" -r {name}");
                }
            }
            return Some(one(&command));
        }
        let is_package = |text: &str| {
            text.contains("[build-system]")
                || toml::value(text, "project", "dependencies").is_some()
        };
        let text = self.read("pyproject.toml").await.unwrap_or_default();
        (self.has("setup.py") || is_package(&text)).then(|| one("pip install -e ."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;
    use futures::future::{FutureExt, LocalBoxFuture, ready};
    use std::collections::BTreeMap;
    use std::io;
    use wci_api::files::FileEntry;
    use wci_compose::files::Kind;

    /// Files by their paths.
    struct Folder(BTreeMap<String, String>);

    impl Files for Folder {
        fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
            let text = self.0.get(path).map(|text| text.clone().into_bytes());
            ready(text.ok_or(io::ErrorKind::NotFound.into())).boxed_local()
        }

        fn kind<'a>(&'a self, _: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
            unreachable!()
        }

        fn entries<'a>(
            &'a self,
            folder: &'a str,
        ) -> LocalBoxFuture<'a, io::Result<Vec<FileEntry>>> {
            let start = format!("{}/", folder.trim_end_matches('/'));
            let mut names = BTreeMap::new();
            for path in self.0.keys().filter_map(|path| path.strip_prefix(&start)) {
                let (name, kind) = match path.split_once('/') {
                    Some((name, _)) => (name, FileType::Directory),
                    None => (path, FileType::File),
                };
                names.insert(name.to_string(), kind);
            }
            let entry = |(name, kind)| FileEntry {
                name,
                kind,
                size: 0,
                mode: 0o644,
                user: 0,
                group: 0,
                modified: 0,
                ino: None,
                target: None,
                target_type: None,
            };
            ready(Ok(names.into_iter().map(entry).collect())).boxed_local()
        }
    }

    /// For example `node:22-slim (.nvmrc) web: npm ci`.
    fn look(files: &[(&str, &str)], others: &[&str]) -> Vec<String> {
        let files = files.iter().map(|(path, text)| (format!("/{path}"), text.to_string()));
        let others: Vec<String> = others.iter().map(ToString::to_string).collect();
        let found = block_on(find(&Folder(files.collect()), "/", &others));
        let show = |found: Found| {
            let folders = found.folders.iter().map(|folder| {
                let install = folder.install.as_ref().map_or("-", |install| &install.name);
                format!(" {}: {install}", folder.path)
            });
            format!("{} ({}){}", found.image(), found.file, folders.collect::<String>())
        };
        found.into_iter().map(show).collect()
    }

    #[test]
    fn knows_languages_by_their_files() {
        for (files, expected) in [
            (
                &[("README.md", ""), ("package.json", "{}"), ("src/main.py", "")][..],
                &["node:lts-slim (package.json) : npm install"][..],
            ),
            (
                &[("package.json", "{}"), ("package-lock.json", ""), (".nvmrc", "v22.1\n")],
                &["node:22-slim (.nvmrc) : npm ci"],
            ),
            (
                &[(
                    "package.json",
                    r#"{"engines": {"node": ">=18 <21"}, "packageManager": "pnpm@9.1.0"}"#,
                )],
                &["node:20-slim (package.json) : pnpm install"],
            ),
            (
                &[("package.json", ""), ("go.mod", "")],
                &[
                    "node:lts-slim (package.json) : npm install",
                    "golang:1-alpine (go.mod) : go mod download",
                ],
            ),
            (
                &[("package.json", ""), ("bun.lock", "")],
                &["oven/bun:slim (bun.lock) : bun install"],
            ),
            (
                &[("Shop.sln", "")],
                &["mcr.microsoft.com/dotnet/sdk:10.0 (Shop.sln) : dotnet restore"],
            ),
            (&[("main.py", "")], &["python:3-slim (main.py)"]),
            (&[("index.html", ""), ("a/x.py", "")], &["node:lts-slim (index.html)"]),
            (
                &[
                    ("pyproject.toml", "[project]\nrequires-python = '>=3.9,<3.13'\n"),
                    ("uv.lock", ""),
                ],
                &["python:3.12-slim (pyproject.toml) : uv sync"],
            ),
            (
                &[
                    ("requirements.txt", ""),
                    ("requirements-dev.txt", ""),
                    (".python-version", "3.11.2"),
                ],
                &["python:3.11-slim (.python-version) : pip install -r requirements.txt -r \
                   requirements-dev.txt"],
            ),
            (
                &[("Gemfile", ""), (".ruby-version", "ruby-3.3.1")],
                &["ruby:3.3.1 (.ruby-version) : bundle install"],
            ),
            (
                &[("composer.json", r#"{"require": {"php": "~8.2.0"}}"#)],
                &["php:8.2-cli (composer.json) : composer install"],
            ),
            (
                &[("Cargo.toml", ""), ("rust-toolchain", "1.75.0")],
                &["rust:1.75-slim (rust-toolchain) : cargo fetch"],
            ),
            (
                &[("pom.xml", "<java.version>1.8</java.version>")],
                &["eclipse-temurin:8-jdk (pom.xml) : -"],
            ),
            (&[("README.md", "")], &[]),
        ] {
            assert_eq!(look(files, &[]), expected, "{files:?}");
        }
    }

    #[test]
    fn looks_in_the_folders_of_a_project() {
        let files = [
            ("frontend/package.json", ""),
            ("frontend/package-lock.json", ""),
            ("backend/pyproject.toml", "[project]\ndependencies = []\n"),
            ("admin/package.json", ""),
            ("docs/Gemfile", ""),
            ("node_modules/x/Cargo.toml", ""),
            ("services/mail/go.mod", ""),
        ];
        assert_eq!(
            look(&files, &["services/mail", "backend"]),
            [
                "golang:1-alpine (services/mail/go.mod) services/mail: go mod download",
                "python:3-slim (backend/pyproject.toml) backend: pip install -e .",
                "node:lts-slim (admin/package.json) admin: npm install frontend: npm ci",
            ]
        );
        let many: Vec<(String, &str)> =
            (0..9).map(|number| (format!("{number}/package.json"), "")).collect();
        let many: Vec<(&str, &str)> = many.iter().map(|(path, text)| (&**path, *text)).collect();
        let found = look(&many, &[]).remove(0);
        assert_eq!((found.matches("npm install").count(), found.matches(": -").count()), (5, 4));
    }

    #[test]
    fn knows_languages_by_their_images() {
        for (image, name, similar) in [
            ("node:22-alpine", "Node.js", "node:22-slim"),
            ("node:24.1.0-alpine3.20", "Node.js", "node:24.1.0-slim"),
            ("node:lts-alpine", "Node.js", "node:lts-slim"),
            ("node:24", "Node.js", "node:24"),
            ("node", "Node.js", "node"),
            ("docker.io/library/python:3.13", "Python", "python:3.13-slim"),
            ("bitnami/node:20.1", "Node.js", "node:20.1-slim"),
            ("mcr.microsoft.com/dotnet/sdk:8.0-alpine", ".NET", "mcr.microsoft.com/dotnet/sdk:8.0"),
            ("php:8-apache", "PHP", "php:8-apache"),
            ("composer:2", "PHP", "php:cli"),
            ("oven/bun:1", "Bun", "oven/bun:1"),
            ("denoland/deno:alpine-2.1.4", "Deno", "denoland/deno:debian-2.1.4"),
            ("golang:1.25.1-alpine3.22", "Go", "golang:1.25.1-alpine"),
        ] {
            let language = Language::of_image(image).unwrap();
            assert_eq!(
                (language.name, &*language.similar_image(image)),
                (name, similar),
                "{image}"
            );
        }
        assert_eq!(Language::of_image("nginx"), None);
    }
}
