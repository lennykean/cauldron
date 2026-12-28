//! `extends`: builds a service on top of another one.

use super::canonical::canonical;
use super::merge::merge;
use super::model::{Loader, Replaced, Scope, omit_empty, remove};
use super::unique::unique_everywhere;
use crate::files::join;
use crate::path::Path;
use crate::problem::{MOST_PROBLEMS, Problem, Result};
use crate::value::{Map, Node, Span, Value};
use futures::future::LocalBoxFuture;

/// The services of a file that others extend, and what they replace instead of extending it.
struct Base {
    services: Map,
    replaced: Replaced,
}

/// Which services extend each other: names with the files that they are in.
type Trail = Vec<(String, String)>;

/// How many services can extend each other, and how many files can include each other. Each one
/// takes some of the stack, which is small in a browser.
pub(super) const LONGEST_CHAIN: usize = 50;

impl Loader<'_> {
    /// Resolves `extends` for all services and jobs of a document. Returns what is wrong.
    pub async fn extend(
        &self,
        node: &mut Node,
        scope: &Scope,
        replaced: &Replaced,
    ) -> Vec<Problem> {
        let mut problems = Vec::new();
        for kind in ["services", "jobs"] {
            let Some(services) = node.get_mut(kind) else { continue };
            let span = services.span;
            let Some(services) = services.map_mut() else {
                let problem = Problem::error(format!("{kind} must be a mapping"));
                problems.push(problem.at(span).field(&Path::of(kind)));
                continue;
            };
            let names: Vec<String> = services.keys().map(String::from).collect();
            for name in names {
                if let Err(more) = self.check_time() {
                    problems.extend(more.0);
                    return problems;
                }
                // All services can have the problems of the same file.
                if problems.len() > MOST_PROBLEMS {
                    break;
                }
                let extended =
                    self.extend_one(kind, &name, services, scope, Trail::new(), replaced).await;
                if let Err(more) = extended {
                    problems.extend(more.0);
                }
            }
        }
        problems
    }

    /// Resolves `extends` of one service, and of those that it extends. Returns the service, or
    /// nothing if it is empty.
    fn extend_one<'s>(
        &'s self,
        kind: &'s str,
        name: &'s str,
        services: &'s mut Map,
        scope: &'s Scope,
        mut trail: Trail,
        replaced: &'s Replaced,
    ) -> LocalBoxFuture<'s, Result<Option<Node>>> {
        Box::pin(async move {
            let path = Path::of(kind).key(name);
            let one = kind.trim_end_matches('s');
            let key = services.key_span(name);
            let Some(service) = services.get(name).filter(|node| !node.is_null()).cloned() else {
                return Ok(None);
            };
            if service.map().is_none() {
                let problem = Problem::error(format!("{path} must be a mapping"));
                return Err(problem.at(service.span).field(&path).into());
            }
            let Some(extends) = service.get("extends") else { return Ok(Some(service)) };
            let place = extends.span;
            let fail = |message: String, span: Span| {
                Problem::error(message).at(span).field(&path.key("extends"))
            };
            let base_name = match &extends.value {
                Value::Text(name) => name.as_str(),
                _ => extends.text_of("service").ok_or_else(|| {
                    let message = format!("{path}.extends: the name of the {one} is missing");
                    fail(message, place).in_full(format!("extends.{name}.service is required"))
                })?,
            };
            let cannot = format!("cannot extend {one} {name:?}");
            let not_found = |file: &str| {
                let reason = format!("{one} {base_name:?} not found{file}");
                let span = extends.get("service").map_or(place, |node| node.span);
                let own_file = self.path_of(place);
                fail(format!("{cannot}: {reason}"), span)
                    .in_full(format!("{cannot} in {own_file}: {reason}"))
            };
            let base = match extends.get("file") {
                Some(file) => {
                    let Some(file_name) = file.text() else {
                        let problem =
                            fail(format!("{path}.extends.file must be a string"), file.span);
                        let full = format!("extends.{name}.file must be a string");
                        return Err(problem.in_full(full).into());
                    };
                    let mut base = self.base(kind, &cannot, file_name, file.span, scope).await?;
                    if !base.services.contains(base_name) {
                        return Err(not_found(&format!(" in {file_name}")).into());
                    }
                    follow(&mut trail, name, file_name).map_err(|text| fail(text, place))?;
                    let Base { services, replaced } = &mut base;
                    self.extend_one(kind, base_name, services, scope, trail, replaced).await?
                }
                None => {
                    if !services.contains(base_name) {
                        return Err(not_found("").into());
                    }
                    follow(&mut trail, name, "").map_err(|text| fail(text, place))?;
                    self.extend_one(kind, base_name, services, scope, trail, replaced).await?
                }
            };
            let Some(mut base) = base else { return Ok(Some(service)) };
            remove(&mut base, &path, replaced);
            let mut merged = merge(base, service, &path)?;
            self.room.take(merged.size())?;
            if let Some(map) = merged.map_mut() {
                map.remove("extends");
            }
            services.insert_at(name, key, merged.clone());
            Ok(Some(merged))
        })
    }

    /// The services or jobs of another file, with paths that are right for `scope`. Messages start
    /// with `cannot`.
    async fn base(
        &self,
        kind: &str,
        cannot: &str,
        file: &str,
        place: Span,
        scope: &Scope,
    ) -> Result<Base> {
        let folder = self.folder_from(scope, file).await;
        let path = join(&scope.place, file);
        let (number, text) = self.open(&path, Some(place)).await?;
        let mut model = Node::new(Map::default(), Span::NOWHERE);
        let mut last = Replaced::new();
        let root = Path::root();
        for document in self.documents(&path, number, &text, false)? {
            let (mut node, replaced, problems) = self.prepare(document, &scope.environment)?;
            self.report(problems)?;
            // These are allowed to be there, but only services and jobs count.
            if let Some(map) = node.map_mut() {
                map.remove("include");
                map.remove("version");
            }
            remove(&mut model, &root, &replaced);
            model = merge(model, node, &root)?;
            self.room.take(model.size())?;
            unique_everywhere(&mut model, &root)?;
            self.report(canonical(&mut model, !self.request.interpolate))?;
            omit_empty(&mut model);
            unique_everywhere(&mut model, &root)?;
            last = replaced;
        }
        let fail = |reason: String| {
            Problem::error(format!("{cannot} in {file}: {reason}"))
                .in_full(format!("{cannot} in {path}: {reason}"))
                .at(place)
        };
        self.report(self.folders(&folder).resolve(&mut model))?;
        match model.map_mut().and_then(|map| map.remove(kind)).map(|node| node.value) {
            Some(Value::Map(services)) => Ok(Base { services, replaced: last }),
            Some(_) => Err(fail(format!("{kind} must be a mapping")).into()),
            None => Err(fail(format!("no {kind} section")).into()),
        }
    }
}

/// Adds a service to those that extend each other. Fails if it is among them already.
fn follow(trail: &mut Trail, name: &str, file: &str) -> std::result::Result<(), String> {
    let next = (name.to_string(), file.to_string());
    let is_new = !trail.contains(&next);
    trail.push(next);
    if trail.len() > LONGEST_CHAIN {
        return Err("too many services extend each other".into());
    }
    if is_new {
        return Ok(());
    }
    let place = |(name, file): &(String, String)| {
        if file.is_empty() { name.clone() } else { format!("{name} in {file}") }
    };
    let names: Vec<String> = trail.iter().map(place).collect();
    Err(format!("Circular reference:\n  {}", names.join("\n  extends ")))
}
