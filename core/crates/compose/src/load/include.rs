//! `include`: adds the services and resources of other projects.

use super::canonical::in_map;
use super::extend::LONGEST_CHAIN;
use super::find::add_missing;
use super::merge::merge;
use super::model::{Loader, Replaced, Scope, remove};
use super::schema;
use crate::env_file;
use crate::files::{Kind, folder_of, join, relative};
use crate::path::Path;
use crate::problem::{MOST_PROBLEMS, Problem, Result};
use crate::value::{Map, Node, Span, Value};
use futures::future::LocalBoxFuture;

const KINDS: [&str; 7] =
    ["services", "jobs", "volumes", "networks", "secrets", "configs", "models"];

/// Two files that include the same one with other variables double what there is to read.
const MOST_INCLUDED: usize = if cfg!(test) { 100 } else { 1000 };

impl Loader<'_> {
    /// Adds everything that `include` names to `model`. Returns what is wrong.
    pub fn include<'s>(
        &'s self,
        include: Node,
        model: &'s mut Node,
        scope: &'s Scope,
        open: &'s [String],
        replaced: &'s Replaced,
    ) -> LocalBoxFuture<'s, Vec<Problem>> {
        Box::pin(async move {
            if include.is_null() {
                return Vec::new();
            }
            let mut map = Map::default();
            map.insert("include", include);
            let mut node = Node::new(map, Span::NOWHERE);
            let mut problems = match schema::check_until(&node, self.deadline()) {
                Ok(problems) => problems,
                Err(problems) => return problems.0,
            };
            if !problems.is_empty() {
                return problems;
            }
            for entry in super::canonical::items(node.get_mut("include")) {
                if let Err(more) = self.check_time() {
                    problems.extend(more.0);
                    break;
                }
                if problems.len() > MOST_PROBLEMS {
                    break;
                }
                in_map(entry, "path");
                let included = self.read_included(entry, scope, open).await;
                let result = included.and_then(|included| match included {
                    Some(included) => add(included, model, replaced),
                    None => Ok(()),
                });
                problems.extend(result.err().into_iter().flat_map(|problems| problems.0));
            }
            problems
        })
    }

    async fn read_included(
        &self,
        entry: &Node,
        scope: &Scope,
        open: &[String],
    ) -> Result<Option<Node>> {
        let files = texts(entry.get("path"));
        let Some((main, main_span)) = files.first().map(|(file, span)| (*file, *span)) else {
            return Ok(None);
        };
        let main = join(&scope.place, main);
        let (folder, place) = match entry.text_of("project_directory").unwrap_or_default() {
            "" => (self.folder_from(scope, &main).await, folder_of(&main)),
            path if path.starts_with('/') => (path.into(), path.into()),
            path => (self.folder_from(scope, path).await, join(&scope.place, path)),
        };
        if open.contains(&main) {
            let mut files = open[1..].to_vec();
            files.push(main);
            let message = format!(
                "include cycle detected:\n{}\n include {}",
                open[0],
                files.join("\n include ")
            );
            return Err(Problem::error(message).at(main_span).into());
        }
        if open.len() > LONGEST_CHAIN {
            return Err(Problem::error("too many files include each other").at(main_span).into());
        }
        for (file, span) in &files {
            self.open(&join(&scope.place, file), Some(*span)).await?;
        }
        let env_files = self.env_files(entry, scope, &place).await?;
        self.room.take(env_file::size(&scope.environment))?;
        let mut environment = scope.environment.clone();
        add_missing(&mut environment, self.read_env_files(&env_files, &scope.environment).await?);
        let files = files.iter().map(|(file, _)| join(&scope.place, file)).collect();
        let scope = Scope { folder, place, files, environment };
        let known = |(known, node): &(Scope, Node)| (*known == scope).then(|| node.clone());
        if let Some(node) = self.included.borrow().iter().find_map(known) {
            self.room.take(node.size())?;
            return Ok(Some(node));
        }
        if self.included.borrow().len() >= MOST_INCLUDED {
            return Err("the project includes too many files".into());
        }
        let node = self.read(&scope, open, true).await?;
        self.included.borrow_mut().push((scope, node.clone()));
        Ok(Some(node))
    }

    /// The folder of a file, or the folder itself, as seen from the scope.
    pub(super) async fn folder_from(&self, scope: &Scope, path: &str) -> String {
        let absolute = join(&scope.place, path);
        let folder = match self.kind(&absolute).await {
            Some(Kind::Folder) => absolute,
            _ => folder_of(&absolute),
        };
        relative(&scope.place, &folder)
    }

    /// The env files of an entry of `include`, or `.env` in its folder.
    async fn env_files(&self, entry: &Node, scope: &Scope, place: &str) -> Result<Vec<String>> {
        let files = texts(entry.get("env_file"));
        if files.is_empty() {
            let file = join(place, ".env");
            let exists = matches!(self.kind(&file).await, Some(Kind::File | Kind::Other));
            return Ok(if exists { vec![file] } else { Vec::new() });
        }
        let mut found = Vec::new();
        for (file, span) in files {
            if file == "/dev/null" {
                continue;
            }
            let path = join(&scope.place, file);
            let message = match self.kind(&path).await {
                None => format!("stat {path}: no such file or directory"),
                Some(Kind::Folder) => format!("{path} is not a file"),
                Some(_) => {
                    found.push(path);
                    continue;
                }
            };
            return Err(Problem::error(message).at(span).into());
        }
        Ok(found)
    }
}

/// The texts of a list, or a single one.
fn texts(node: Option<&Node>) -> Vec<(&str, Span)> {
    let nodes = match node.map(|node| &node.value) {
        Some(Value::List(list)) => list.iter().collect(),
        Some(Value::Text(_)) => node.into_iter().collect(),
        _ => Vec::new(),
    };
    nodes.into_iter().filter_map(|node| Some((node.text()?, node.span))).collect()
}

/// Adds what other files have. If the model has something with the same name, it goes on top.
fn add(included: Node, model: &mut Node, replaced: &Replaced) -> Result<()> {
    let Value::Map(mut included) = included.value else { return Ok(()) };
    let model = model.map_mut().expect("a model is a map");
    for kind in KINDS {
        let path = Path::of(kind);
        let Some(Node { value: Value::Map(resources), span }) = included.remove(kind) else {
            continue;
        };
        let mut target = match model.remove(kind) {
            Some(Node { value: Value::Map(map), span }) => (map, span),
            None | Some(Node { value: Value::Null, .. }) => (Map::default(), span),
            Some(node) => {
                let problem = Problem::error(format!("{kind} must be a mapping"));
                return Err(problem.at(node.span).field(&path).into());
            }
        };
        for (name, key, node) in resources.into_entries() {
            let path = path.key(&name);
            match target.0.remove(&name) {
                None => target.0.insert_at(name, key, node),
                Some(existing) if existing == node => target.0.insert_at(name, key, existing),
                Some(existing) => {
                    let mut base = node;
                    remove(&mut base, &path, replaced);
                    target.0.insert_at(name, key, merge(base, existing, &path)?);
                }
            }
        }
        model.insert(kind, Node { value: target.0.into(), span: target.1 });
    }
    Ok(())
}
