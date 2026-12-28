use super::scalar::resolve;
use crate::path::Path;
use crate::problem::{Problem, Problems, Result};
use crate::room::Deadline;
use crate::value::{Map, Node, Point, Span, Value};
use saphyr_parser::{Event, Marker, Parser, ScalarStyle, Tag};
use std::collections::HashMap;

/// Aliases can make a small file expand to billions of values, or to gigabytes of text.
const MOST_NODES: usize = 100_000;
const MOST_TEXT: usize = 16 << 20;
/// Reading goes into lists and maps with recursion, and a browser has a small stack.
const DEEPEST: usize = 100;
/// The names of all levels together, in bytes. Every value has a copy of them for a moment, and
/// every problem for longer.
const LONGEST_PATH: usize = 4 << 10;
/// In characters. YAML itself has this limit for keys without a question mark.
const LONGEST_KEY: usize = 1024;

pub struct Document {
    pub node: Node,
    /// What replaces a value of an earlier file instead of being merged with it, marked with
    /// `!reset` or `!override`.
    pub replaced: Vec<Path>,
}

/// What a terminal shows starts with this if something is not YAML.
pub const SYNTAX: &str = "yaml: line ";

/// Reads all documents of a file.
pub fn read(text: &str, file: u32) -> Result<Vec<Document>> {
    read_until(text, file, None)
}

/// Reads all documents of a file, stopping if `deadline` is reached.
pub fn read_until(text: &str, file: u32, deadline: Option<&Deadline>) -> Result<Vec<Document>> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut documents = Vec::new();
    let mut size = Size::default();
    let mut tree = Tree { lines: &lines, nodes: Vec::new(), anchors: HashMap::new() };
    let mut open: Vec<usize> = Vec::new();
    let mut root = None;
    for event in Parser::new_from_str(text) {
        if let Some(deadline) = deadline {
            deadline.step()?;
        }
        let (event, span) = event.map_err(|error| {
            let place = tree.point(*error.marker());
            // Libyaml says first what it was reading. Go leaves that out.
            let info = error.info().rsplit(", ").next().unwrap_or_default();
            Problem::error(error.info())
                .in_full(format!("{SYNTAX}{}: {info}", place.line))
                .at(Span { file, start: place, end: place })
        })?;
        let kind = match event {
            Event::Scalar(text, style, anchor, tag) => {
                let plain = style == ScalarStyle::Plain;
                Some((Kind::Scalar { text: text.into_owned(), plain }, anchor, tag))
            }
            Event::SequenceStart(anchor, tag) => Some((Kind::List(Vec::new()), anchor, tag)),
            Event::MappingStart(anchor, tag) => Some((Kind::Map(Vec::new()), anchor, tag)),
            Event::Alias(anchor) => Some((Kind::Alias(anchor), 0, None)),
            Event::SequenceEnd | Event::MappingEnd => {
                if let Some(index) = open.pop() {
                    tree.close(index, span.end, span.is_empty());
                }
                None
            }
            Event::DocumentEnd => {
                if let Some(root) = root.take() {
                    documents.push(tree.document(root, &mut size, deadline)?);
                }
                // The parser still knows the anchors, but they do not count in the next document.
                tree.anchors.clear();
                tree.nodes.clear();
                None
            }
            _ => None,
        };
        let Some((kind, anchor, tag)) = kind else { continue };
        let is_container = matches!(kind, Kind::List(_) | Kind::Map(_));
        let span =
            Span { file, start: tree.point(span.start), end: tree.end(span.start, span.end) };
        let index = tree.nodes.len();
        if index >= MOST_NODES {
            return Err(Problem::error(TOO_MANY).at(span).into());
        }
        tree.nodes.push(Raw { kind, tag: tag.map(|tag| tag.into_owned()), span });
        if anchor > 0 {
            tree.anchors.insert(anchor, index);
        }
        match open.last() {
            Some(parent) => tree.nodes[*parent].children().push(index),
            None => root = Some(index),
        }
        if is_container {
            open.push(index);
        }
    }
    Ok(documents)
}

const TOO_MANY: &str = "the file has too many values";

/// What the documents of a file have together, with a copy for each alias.
#[derive(Default)]
struct Size {
    nodes: usize,
    text: usize,
}

/// A document as it is written, with aliases instead of what they stand for.
struct Tree<'a> {
    lines: &'a [&'a str],
    nodes: Vec<Raw>,
    /// The nodes that have an anchor, by the number of the anchor.
    anchors: HashMap<usize, usize>,
}

struct Raw {
    kind: Kind,
    tag: Option<Tag>,
    span: Span,
}

enum Kind {
    Scalar {
        text: String,
        plain: bool,
    },
    List(Vec<usize>),
    /// Keys and values in turn.
    Map(Vec<usize>),
    /// The number of an anchor.
    Alias(usize),
}

impl Raw {
    fn children(&mut self) -> &mut Vec<usize> {
        match &mut self.kind {
            Kind::List(children) | Kind::Map(children) => children,
            _ => unreachable!("only lists and maps are open"),
        }
    }

    fn has_tag(&self, name: &str) -> bool {
        self.tag.as_ref().is_some_and(|tag| tag.handle == "!" && tag.suffix == name)
    }
}

impl Tree<'_> {
    fn point(&self, mark: Marker) -> Point {
        Point { line: mark.line() as u32, column: mark.col() as u32 + 1 }
    }

    /// Where a scalar ends. The parser also counts the empty lines behind it.
    fn end(&self, start: Marker, end: Marker) -> Point {
        let (mut line, mut column) = (end.line(), end.col());
        while line > start.line() {
            let text = self.lines.get(line - 1).copied().unwrap_or_default();
            let before: String = text.chars().take(column).collect();
            column = before.trim_end().chars().count();
            if column > 0 {
                break;
            }
            line -= 1;
            column = usize::MAX;
        }
        if column == usize::MAX {
            let text = self.lines.get(line - 1).copied().unwrap_or_default();
            column = text.trim_end().chars().count();
        }
        Point { line: line as u32, column: column as u32 + 1 }
    }

    /// Lists and maps in blocks end with their last value, and the others with a bracket.
    fn close(&mut self, index: usize, end: Marker, is_block: bool) {
        let end = if is_block {
            let last = self.nodes[index].children().last().copied();
            last.map(|last| self.nodes[last].span.end)
        } else {
            Some(self.point(end))
        };
        if let Some(end) = end {
            self.nodes[index].span.end = end;
        }
    }

    fn document(
        &self,
        root: usize,
        size: &mut Size,
        deadline: Option<&Deadline>,
    ) -> Result<Document> {
        let mut builder = Builder {
            tree: self,
            open: Vec::new(),
            size,
            deadline,
            replaced: Vec::new(),
            problems: Vec::new(),
        };
        let node = builder.node(root, &Path::root())?;
        Problems::check(builder.problems)?;
        let node = node.ok_or("!reset cannot be set on the whole document")?;
        Ok(Document { node, replaced: builder.replaced })
    }
}

/// Puts the values in the place of their aliases, and applies merge keys (`<<`).
struct Builder<'a> {
    tree: &'a Tree<'a>,
    /// The lists and maps around the current node.
    open: Vec<usize>,
    size: &'a mut Size,
    deadline: Option<&'a Deadline>,
    replaced: Vec<Path>,
    problems: Vec<Problem>,
}

impl Builder<'_> {
    /// Nothing if the node is marked with `!reset`.
    fn node(&mut self, index: usize, path: &Path) -> Result<Option<Node>> {
        let raw = &self.tree.nodes[index];
        self.count(raw, path).map_err(|message| Problem::error(message).at(raw.span))?;
        if raw.has_tag("reset") {
            self.replaced.push(path.clone());
            return Ok(None);
        }
        if raw.has_tag("override") {
            self.replaced.push(path.clone());
        }
        let value = match &raw.kind {
            Kind::Alias(anchor) => return self.node(self.target(*anchor, raw)?, path),
            Kind::Scalar { text, plain } => scalar(text, *plain, raw.tag.as_ref())
                .map_err(|m| Problem::error(m).at(raw.span))?,
            Kind::List(items) => {
                self.enter(index, raw)?;
                let mut list = Vec::with_capacity(items.len());
                for (position, item) in items.iter().enumerate() {
                    list.extend(self.node(*item, &path.item(position))?);
                }
                self.open.pop();
                Value::List(list)
            }
            Kind::Map(children) => {
                self.enter(index, raw)?;
                let map = self.map(children, path)?;
                self.open.pop();
                Value::Map(map)
            }
        };
        Ok(Some(Node { value, span: raw.span }))
    }

    /// Fails if there is too much of something.
    fn count(&mut self, raw: &Raw, path: &Path) -> std::result::Result<(), &'static str> {
        if let Some(deadline) = self.deadline {
            deadline.step()?;
        }
        self.size.nodes += 1;
        if let Kind::Scalar { text, .. } = &raw.kind {
            self.size.text += text.len();
        }
        if self.size.nodes > MOST_NODES {
            return Err(TOO_MANY);
        }
        if self.size.text > MOST_TEXT {
            return Err("the file has too much text");
        }
        if path.length() > LONGEST_PATH {
            return Err("the names around this value are too long");
        }
        Ok(())
    }

    fn enter(&mut self, index: usize, raw: &Raw) -> Result<()> {
        if self.open.len() >= DEEPEST {
            return Err(Problem::error("the file has too many levels").at(raw.span).into());
        }
        self.open.push(index);
        Ok(())
    }

    /// The node that an alias stands for.
    fn target(&self, anchor: usize, alias: &Raw) -> Result<usize> {
        let target = self.tree.anchors.get(&anchor).copied();
        let target = target.ok_or_else(|| Problem::error("unknown anchor").at(alias.span))?;
        if self.open.contains(&target) {
            let line = self.tree.nodes[target].span.start.line;
            let message =
                format!("cycle detected: the alias is a part of what starts at line {line}");
            return Err(Problem::error(message).at(alias.span).into());
        }
        Ok(target)
    }

    fn map(&mut self, children: &[usize], path: &Path) -> Result<Map> {
        let mut map = Map::default();
        let mut lines = HashMap::new();
        let mut merged = Vec::new();
        for &[key, value] in children.as_chunks().0 {
            let Some((key, span, is_merge)) = self.key(key, path)? else { continue };
            self.size.text += key.len();
            if let Some(line) = lines.insert(key.clone(), span.start.line) {
                let message = format!("mapping key {key:?} already defined at line {line}");
                self.problems.push(Problem::error(message).at(span).field(&path.key(&key)));
                continue;
            }
            if is_merge {
                merged.push(value);
            } else if let Some(node) = self.node(value, &path.key(&key))? {
                map.insert_at(key, span, node);
            }
        }
        for source in merged {
            self.merge(&mut map, source, path)?;
        }
        Ok(map)
    }

    fn key(&mut self, index: usize, path: &Path) -> Result<Option<(String, Span, bool)>> {
        let written = &self.tree.nodes[index];
        let raw = match &written.kind {
            Kind::Alias(anchor) => &self.tree.nodes[self.target(*anchor, written)?],
            _ => written,
        };
        let span = written.span;
        let message = match &raw.kind {
            Kind::Scalar { text, .. } if text.chars().nth(LONGEST_KEY).is_some() => {
                let message = format!("a key cannot be longer than {LONGEST_KEY} characters");
                return Err(Problem::error(message).at(span).into());
            }
            Kind::Scalar { text, plain } => {
                if *plain && raw.tag.is_none() && text == "<<" {
                    return Ok(Some((text.clone(), span, true)));
                }
                let value = scalar(text, *plain, raw.tag.as_ref());
                match value.map_err(|message| Problem::error(message).at(span))? {
                    Value::Text(key) => return Ok(Some((key, span, false))),
                    _ if path.steps().is_empty() => format!("non-string key at top level: {text}"),
                    _ => format!("non-string key in {path}: {text}"),
                }
            }
            _ => "a key has to be a text".into(),
        };
        self.problems.push(Problem::error(message).at(span).field(path));
        Ok(None)
    }

    /// Adds what `map` does not have yet. The source is a map or a list of maps, or an alias of one.
    fn merge(&mut self, map: &mut Map, source: usize, path: &Path) -> Result<()> {
        let raw = &self.tree.nodes[source];
        let target = match &raw.kind {
            Kind::Alias(anchor) => self.target(*anchor, raw)?,
            _ => source,
        };
        let Kind::List(items) = &self.tree.nodes[target].kind else {
            return self.merge_map(map, source, path);
        };
        self.enter(target, raw)?;
        for item in items {
            self.merge_map(map, *item, path)?;
        }
        self.open.pop();
        Ok(())
    }

    fn merge_map(&mut self, map: &mut Map, source: usize, path: &Path) -> Result<()> {
        let span = self.tree.nodes[source].span;
        let Some(node) = self.node(source, path)? else { return Ok(()) };
        let Value::Map(more) = node.value else {
            let message = "map merge requires map or sequence of maps as the value";
            return Err(Problem::error(message).at(span).field(path).into());
        };
        for (key, span, node) in more.into_entries() {
            if !map.contains(&key) {
                map.insert_at(key, span, node);
            }
        }
        Ok(())
    }
}

/// The value of a scalar, in the type that its tag asks for.
fn scalar(text: &str, plain: bool, tag: Option<&Tag>) -> std::result::Result<Value, String> {
    let tag = match tag {
        None if plain => return Ok(resolve(text)),
        None => return Ok(text.into()),
        Some(tag) if tag.is_yaml_core_schema() => tag.suffix.as_str(),
        Some(tag) if tag.suffix == "override" && plain => return Ok(resolve(text)),
        Some(_) => return Ok(text.into()),
    };
    let value = match tag {
        "str" => return Ok(text.into()),
        "binary" => {
            let bytes = base64(text).ok_or("!!binary value contains invalid base64 data")?;
            return String::from_utf8(bytes)
                .map(Value::Text)
                .map_err(|_| "!!binary value is not a text".into());
        }
        _ => resolve(text),
    };
    match (tag, value) {
        ("float", Value::Int(value)) => Ok(Value::Float(value as f64)),
        ("float", Value::Big(value)) => Ok(Value::Float(value as f64)),
        ("null", value @ Value::Null)
        | ("bool", value @ Value::Bool(_))
        | ("int", value @ (Value::Int(_) | Value::Big(_)))
        | ("float", value @ Value::Float(_))
        | ("timestamp", value @ Value::Date(_)) => Ok(value),
        _ => Err(format!("cannot construct `{text}` as a !!{tag}")),
    }
}

fn base64(text: &str) -> Option<Vec<u8>> {
    let text: Vec<u8> = text.bytes().filter(|byte| !byte.is_ascii_whitespace()).collect();
    let mut bytes = Vec::with_capacity(text.len() / 4 * 3);
    for group in text.chunks(4) {
        let padding = group.iter().rev().take_while(|byte| **byte == b'=').count();
        if group.len() != 4 || padding > 2 {
            return None;
        }
        let mut bits = 0u32;
        for byte in &group[..4 - padding] {
            let digit = match byte {
                b'A'..=b'Z' => byte - b'A',
                b'a'..=b'z' => byte - b'a' + 26,
                b'0'..=b'9' => byte - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            bits = bits << 6 | digit as u32;
        }
        bits <<= 6 * padding;
        bytes.extend(&bits.to_be_bytes()[1..4 - padding]);
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;
    use crate::out::Out;

    fn read_one(text: &str) -> String {
        match read(text, 0) {
            Ok(documents) => {
                json::pretty(&Out::from(&documents[0].node.value)).split_whitespace().collect()
            }
            Err(problems) => problems.0[0].message.clone(),
        }
    }

    #[test]
    fn merges_maps_and_lists_of_maps() {
        for (text, expected) in [
            (
                "a: &a { x: 1, y: 1 }\nb: { <<: *a, y: 2 }",
                r#"{"a":{"x":1,"y":1},"b":{"x":1,"y":2}}"#,
            ),
            (
                "a: &a [{ x: 1 }, { x: 2, y: 2 }]\nb: { <<: *a }",
                r#"{"a":[{"x":1},{"x":2,"y":2}],"b":{"x":1,"y":2}}"#,
            ),
            ("b: { <<: [{ x: 1 }, { y: 2 }] }", r#"{"b":{"x":1,"y":2}}"#),
            ("b: { <<: [[{ x: 1 }]] }", "map merge requires map or sequence of maps as the value"),
            ("a: &a [{ <<: *a }]", "cycle detected: the alias is a part of what starts at line 1"),
            (
                "b: { <<: &a [{ <<: *a }] }",
                "cycle detected: the alias is a part of what starts at line 1",
            ),
        ] {
            assert_eq!(read_one(text), expected, "{text}");
        }
    }

    /// The nodes of the first document are gone, and others have their numbers.
    #[test]
    fn anchors_belong_to_their_document() {
        for text in [
            "x: &a [1]\n---\ny: *a\n",
            "x: [1, 2, 3, 4, &a 5]\n---\ny: *a\n",
            "x: &a { b: 1 }\n---\ny: { <<: *a }\n",
            "x: &a b\n---\n*a : y\n",
        ] {
            assert_eq!(read_one(text), "unknown anchor", "{text}");
        }
    }
}
