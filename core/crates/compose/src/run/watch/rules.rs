//! Which changes of files matter to a service: the entries of `develop.watch`.

use super::files::inside;
use crate::docker::{Result, failure};
use crate::files::{Files, join, name_of};
use crate::load::{NAMES, OVERRIDES};
use crate::project::{Build, Hook, Service};
use std::collections::BTreeSet;
use std::io::ErrorKind;
use wci_dockerfile::pattern::Patterns;

/// Files that nobody means: those of Git, and those that editors and other programs only need for a
/// moment.
const NEVER: [&str; 14] = [
    "**/.git",
    // The editors of JetBrains
    "**/*___jb_old___",
    "**/*___jb_tmp___",
    "**/.idea/**",
    // Emacs
    "**/.#*",
    "**/#*#",
    // Vim
    "**/4913",
    "**/*~",
    "**/.*.swp",
    "**/.*.swx",
    "**/.*.swo",
    "**/.*.swn",
    // Kate
    "**/.*.kate-swp",
    // Go
    "**/*-go-tmp-umask",
];

/// What happens after a change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Rebuild,
    Restart,
    Copy,
    CopyAndRestart,
    /// Runs a program in the containers after that.
    CopyAndRun,
}

impl Action {
    fn parse(text: &str) -> Option<Action> {
        Some(match text {
            "rebuild" => Action::Rebuild,
            "restart" => Action::Restart,
            "sync" => Action::Copy,
            "sync+restart" => Action::CopyAndRestart,
            "sync+exec" => Action::CopyAndRun,
            _ => return None,
        })
    }

    pub fn copies(self) -> bool {
        matches!(self, Action::Copy | Action::CopyAndRestart | Action::CopyAndRun)
    }
}

/// Patterns for what is in a folder.
#[derive(Clone, Debug)]
struct Filter {
    folder: String,
    patterns: Patterns,
}

impl Filter {
    fn new(folder: &str, patterns: &[String]) -> Result<Filter> {
        let patterns = Patterns::new(patterns)
            .map_err(|error| failure(format!("develop.watch: {error}: {}", patterns.join(" "))))?;
        Ok(Filter { folder: folder.into(), patterns })
    }

    fn finds(&self, path: &str) -> bool {
        inside(&self.folder, path).is_some_and(|rest| !rest.is_empty() && self.patterns.find(rest))
    }

    /// Whether it finds a folder and everything in it.
    fn finds_all_in(&self, folder: &str) -> bool {
        !self.patterns.take_back() && self.finds(folder)
    }
}

/// An entry of `develop.watch`.
#[derive(Clone, Debug)]
pub struct Rule {
    pub service: String,
    pub action: Action,
    pub hook: Hook,
    /// The file or the folder to look at.
    pub path: String,
    /// Where it is in the containers.
    target: String,
    include: Option<Filter>,
    ignore: Vec<Filter>,
    /// The name of the file that the image is built from.
    dockerfile: String,
    /// Whether everything is copied before the first change, too.
    pub copies_first: bool,
}

/// The rules of a service. They have the paths of containers, see [`Files::settled`].
pub async fn read(files: &dyn Files, name: &str, service: &Service) -> Result<Vec<Rule>> {
    let watches = service.develop.iter().flat_map(|develop| &develop.watch);
    let mut rules = Vec::new();
    let build = service.workload.build.as_ref();
    let mut usual = vec![Filter::new("/", &NEVER.map(String::from))?];
    if let Some(build) = build {
        usual.extend(ignored_by_build(files, build).await?);
    }
    for watch in watches {
        let action = Action::parse(&watch.action.0).ok_or_else(|| {
            failure(format!("service {name:?}: there is no action {:?}", watch.action.0))
        })?;
        if action == Action::Rebuild && build.is_none() {
            return Err(failure(format!(
                "can't watch service {name:?} with action rebuild without a build context"
            )));
        }
        let path = &watch.path.0;
        let own = Filter::new(path, &patterns_in(files, path, &watch.ignore).await)?;
        rules.push(Rule {
            service: name.into(),
            action,
            hook: watch.exec.clone(),
            path: path.clone(),
            target: watch.target.clone(),
            include: match &watch.include[..] {
                [] => None,
                include => Some(Filter::new(path, &patterns_in(files, path, include).await)?),
            },
            ignore: usual.iter().cloned().chain([own]).collect(),
            dockerfile: build.map_or("", |build| name_of(&build.dockerfile)).into(),
            copies_first: watch.initial_sync,
        });
    }
    Ok(rules)
}

/// Patterns as they are inside of the folder, also if they name all of the path.
async fn patterns_in(files: &dyn Files, folder: &str, patterns: &[String]) -> Vec<String> {
    let mut found = Vec::new();
    for text in patterns {
        let (sign, pattern) = match text.trim().strip_prefix('!') {
            Some(pattern) => ("!", pattern),
            None => ("", text.trim()),
        };
        let mut pattern = pattern.to_string();
        if pattern.starts_with('/') {
            pattern = files.settled(&pattern).await;
            pattern = inside(folder, &pattern).map(String::from).unwrap_or(pattern);
        }
        found.push(format!("{sign}{pattern}"));
    }
    found
}

/// What the image of a service does without, its containers do without, too.
async fn ignored_by_build(files: &dyn Files, build: &Build) -> Result<Option<Filter>> {
    if !build.context.starts_with('/') {
        // It is not in the project.
        return Ok(None);
    }
    for name in [format!("{}.dockerignore", build.dockerfile), ".dockerignore".into()] {
        let path = join(&build.context, &name);
        let text = match files.read(&path).await {
            Ok(text) => String::from_utf8_lossy(&text).into_owned(),
            Err(error)
                if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) =>
            {
                continue;
            }
            Err(error) => return Err(failure(format!("open {path}: {error}"))),
        };
        if text.lines().any(|line| line.trim() == "*") {
            // The image needs no files, or only a few. That says nothing about the containers.
            return Ok(None);
        }
        let patterns = Patterns::from_file(&text)
            .map_err(|error| failure(format!("error reading {path}: {error}")))?;
        return Ok(Some(Filter { folder: files.settled(&build.context).await, patterns }));
    }
    Ok(None)
}

impl Rule {
    pub fn fits(&self, path: &str) -> bool {
        inside(&self.path, path).is_some()
            && self.include.as_ref().is_none_or(|filter| filter.finds(path))
            && !self.ignore.iter().any(|filter| filter.finds(path))
    }

    /// Whether nothing in a folder matters.
    pub fn skips(&self, folder: &str) -> bool {
        match inside(&self.path, folder) {
            Some(_) => self.ignore.iter().any(|filter| filter.finds_all_in(folder)),
            // Our own path can be in it.
            None => inside(folder, &self.path).is_none(),
        }
    }

    /// Where a file belongs in the containers.
    pub fn target(&self, path: &str) -> String {
        match inside(&self.path, path).unwrap_or_default() {
            "" if self.target.ends_with('/') => join(&self.target, name_of(path)),
            rest => join(&self.target, rest),
        }
    }

    /// Whether a file is copied before the first change. The files that describe the project are
    /// not, and here each name on the way to a file is compared with the patterns, too. So
    /// `node_modules` also means those in other folders.
    pub fn is_copied_first(&self, path: &str) -> bool {
        let is_left_out = |name: &str| {
            name == "Dockerfile"
                || name == self.dockerfile
                || NAMES.contains(&name)
                || OVERRIDES.contains(&name)
                || self.ignore.iter().any(|filter| filter.patterns.find(name))
        };
        let names = match inside(&self.path, path).unwrap_or_default() {
            "" => name_of(path),
            names => names,
        };
        self.fits(path) && !names.split('/').any(is_left_out)
    }
}

/// The paths of the rules, without those that are inside of others.
pub fn roots(rules: &[Rule]) -> Vec<String> {
    let paths: BTreeSet<&str> = rules.iter().map(|rule| rule.path.as_str()).collect();
    let is_inside =
        |path: &str| paths.iter().any(|other| *other != path && inside(other, path).is_some());
    paths.iter().filter(|path| !is_inside(path)).map(|path| path.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::super::files::tests::Texts;
    use super::*;
    use crate::project::{Always, Develop, Watch, Workload};
    use futures::executor::block_on;

    fn watch(path: &str, action: &str) -> Watch {
        let (path, action) = (Always(path.into()), Always(action.into()));
        Watch { path, action, target: "/app".into(), ..Watch::default() }
    }

    fn rules(files: &[(&str, &str)], watches: Vec<Watch>) -> Result<Vec<Rule>> {
        let build =
            Build { context: "/p".into(), dockerfile: "Dockerfile".into(), ..Build::default() };
        let service = Service {
            develop: Some(Develop { watch: watches, ..Develop::default() }),
            workload: Workload { build: Some(build), ..Workload::default() },
            ..Service::default()
        };
        block_on(read(&Texts::new(files), "web", &service))
    }

    fn rule(files: &[(&str, &str)], watch: Watch) -> Rule {
        rules(files, vec![watch]).unwrap().remove(0)
    }

    #[test]
    fn finds_files_of_a_rule() {
        let patterns = |list: &[&str]| list.iter().map(|text| text.to_string()).collect();
        let rule = rule(
            &[("/p/.dockerignore", "node_modules\n*.log\n")],
            Watch {
                include: patterns(&["**/*.js", "assets", "!assets/big"]),
                ignore: patterns(&["gen", "/p/src/old.js"]),
                ..watch("/p/src", "sync")
            },
        );
        for (path, fits) in [
            ("/p/src/a.js", true),
            ("/p/src/deep/er/a.js", true),
            ("/p/src/a.ts", false),
            ("/p/src/assets/a.ts", true),
            ("/p/src/assets/big/a.ts", false),
            ("/p/src/gen/a.js", false),
            ("/p/src/old.js", false),
            ("/p/src/a.js~", false),
            ("/p/src/.git/a.js", false),
            // The first pattern is about `/p/node_modules` only.
            ("/p/src/node_modules/a.js", true),
            ("/p/a.js", false),
            ("/p/srcs/a.js", false),
        ] {
            assert_eq!(rule.fits(path), fits, "{path}");
        }
        assert_eq!(rule.target("/p/src/deep/a.js"), "/app/deep/a.js");
        assert!(rule.skips("/p/src/gen") && rule.skips("/p/other"));
        assert!(!rule.skips("/p/src/deep") && !rule.skips("/p"));
        assert!(!rule.is_copied_first("/p/src/node_modules/a.js"));
        assert!(rule.is_copied_first("/p/src/deep/a.js"));
    }

    #[test]
    fn copies_a_single_file() {
        let to = |target: &str| {
            let watch = Watch { target: target.into(), ..watch("/p/package.json", "sync") };
            rule(&[], watch).target("/p/package.json")
        };
        assert_eq!(to("/app/package.json"), "/app/package.json");
        assert_eq!(to("/app/"), "/app/package.json");
        let rule = rule(&[], watch("/p/compose.yaml", "sync"));
        assert!(rule.fits("/p/compose.yaml") && !rule.is_copied_first("/p/compose.yaml"));
    }

    #[test]
    fn prefers_the_ignored_files_of_a_dockerfile() {
        let files = [("/p/Dockerfile.dockerignore", "a"), ("/p/.dockerignore", "b")];
        let rule_with = |files: &[(&str, &str)]| rule(files, watch("/p", "rebuild"));
        let rule = rule_with(&files);
        assert!(!rule.fits("/p/a") && rule.fits("/p/b"));
        let rule = rule_with(&[("/p/.dockerignore", "b\n*\n!c")]);
        assert!(rule.fits("/p/a") && rule.fits("/p/b"));
    }

    #[test]
    fn leaves_out_paths_inside_of_others() {
        let watches = ["/p/a/b", "/p/a", "/p/ab"].map(|path| watch(path, "restart"));
        assert_eq!(roots(&rules(&[], watches.into()).unwrap()), ["/p/a", "/p/ab"]);
    }

    #[test]
    fn needs_something_to_build() {
        let develop = Some(Develop { watch: vec![watch("/p", "rebuild")], ..Develop::default() });
        let service = Service { develop, ..Service::default() };
        let error = block_on(read(&Texts::default(), "web", &service)).unwrap_err();
        assert_eq!(
            error.message,
            "can't watch service \"web\" with action rebuild without a build context"
        );
    }
}
