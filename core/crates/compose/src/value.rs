//! Values as they come from YAML. Each one knows the place where it was written, so that problems
//! can name it.

use crate::go::{Date, float};
use std::collections::{BTreeMap, btree_map};
use std::fmt;
use std::hash::{Hash, Hasher};

/// A place in a text. Lines start at 1, columns at 1 as well, and they count characters.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Point {
    pub line: u32,
    pub column: u32,
}

/// From where to where something reaches. `file` is a number that [`Sources`](crate::Sources)
/// gives out.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Span {
    pub file: u32,
    pub start: Point,
    pub end: Point,
}

impl Span {
    /// For values that nobody has written, such as defaults.
    pub const NOWHERE: Span =
        Span { file: 0, start: Point { line: 0, column: 0 }, end: Point { line: 0, column: 0 } };

    pub fn is_known(&self) -> bool {
        self.start.line > 0
    }
}

#[derive(Clone, Debug)]
pub struct Node {
    pub value: Value,
    pub span: Span,
}

/// Nodes are equal if their values are, wherever they come from.
impl PartialEq for Node {
    fn eq(&self, other: &Node) -> bool {
        self.value == other.value
    }
}

impl Eq for Node {}

/// For sets, which find equal nodes in long lists without comparing each one with all others.
impl Hash for Node {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.value.to_string().hash(state);
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Int(i64),
    /// A number that does not fit into `Int`.
    Big(u64),
    Float(f64),
    Date(Date),
    Text(String),
    List(Vec<Node>),
    Map(Map),
}

impl Node {
    pub fn new(value: impl Into<Value>, span: Span) -> Node {
        Node { value: value.into(), span }
    }

    pub fn is_null(&self) -> bool {
        self.value == Value::Null
    }

    pub fn text(&self) -> Option<&str> {
        match &self.value {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }

    pub fn list(&self) -> Option<&Vec<Node>> {
        match &self.value {
            Value::List(list) => Some(list),
            _ => None,
        }
    }

    pub fn list_mut(&mut self) -> Option<&mut Vec<Node>> {
        match &mut self.value {
            Value::List(list) => Some(list),
            _ => None,
        }
    }

    pub fn map(&self) -> Option<&Map> {
        match &self.value {
            Value::Map(map) => Some(map),
            _ => None,
        }
    }

    pub fn map_mut(&mut self) -> Option<&mut Map> {
        match &mut self.value {
            Value::Map(map) => Some(map),
            _ => None,
        }
    }

    /// The entry with this name, if this is a map that has one.
    pub fn get(&self, key: &str) -> Option<&Node> {
        self.map()?.get(key)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut Node> {
        self.map_mut()?.get_mut(key)
    }

    /// The text of the entry with this name. Everything else counts as not there.
    /// Goes through everything in it that is a text, without the keys.
    pub fn each_text(&self, see: &mut impl FnMut(&str)) {
        match &self.value {
            Value::Text(text) => see(text),
            Value::List(list) => list.iter().for_each(|node| node.each_text(see)),
            Value::Map(map) => map.values().for_each(|node| node.each_text(see)),
            _ => {}
        }
    }

    pub fn text_of(&self, key: &str) -> Option<&str> {
        self.get(key)?.text()
    }

    /// About how much memory this needs, in bytes.
    pub fn size(&self) -> usize {
        let inside = match &self.value {
            Value::Text(text) => text.len(),
            Value::List(list) => list.iter().map(Node::size).sum(),
            // Even a map with one entry has space for eleven.
            Value::Map(map) => {
                1000 + map.iter().map(|(key, node)| key.len() + node.size()).sum::<usize>()
            }
            _ => 0,
        };
        100 + inside
    }
}

/// What Go prints for `fmt.Sprint`. Docker Compose turns values into text with it in many places.
impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Value::Null => f.write_str("<nil>"),
            Value::Bool(value) => value.fmt(f),
            Value::Int(value) => value.fmt(f),
            Value::Big(value) => value.fmt(f),
            Value::Float(value) => f.write_str(&float::general(*value)),
            Value::Date(value) => f.write_str(&value.long()),
            Value::Text(value) => f.write_str(value),
            Value::List(list) => {
                f.write_str("[")?;
                for (index, node) in list.iter().enumerate() {
                    if index > 0 {
                        f.write_str(" ")?;
                    }
                    node.value.fmt(f)?;
                }
                f.write_str("]")
            }
            Value::Map(map) => {
                f.write_str("map[")?;
                for (index, (key, node)) in map.iter().enumerate() {
                    if index > 0 {
                        f.write_str(" ")?;
                    }
                    write!(f, "{key}:{}", node.value)?;
                }
                f.write_str("]")
            }
        }
    }
}

impl From<&str> for Value {
    fn from(text: &str) -> Value {
        Value::Text(text.into())
    }
}

impl From<String> for Value {
    fn from(text: String) -> Value {
        Value::Text(text)
    }
}

impl From<bool> for Value {
    fn from(value: bool) -> Value {
        Value::Bool(value)
    }
}

impl From<i64> for Value {
    fn from(value: i64) -> Value {
        Value::Int(value)
    }
}

impl From<Vec<Node>> for Value {
    fn from(list: Vec<Node>) -> Value {
        Value::List(list)
    }
}

impl From<Map> for Value {
    fn from(map: Map) -> Value {
        Value::Map(map)
    }
}

/// A map, sorted by its keys.
#[derive(Clone, Debug, Default)]
pub struct Map(BTreeMap<String, Entry>);

#[derive(Clone, Debug)]
struct Entry {
    /// Where the key was written.
    key: Span,
    node: Node,
}

impl PartialEq for Map {
    fn eq(&self, other: &Map) -> bool {
        self.0.len() == other.0.len() && self.iter().eq(other.iter())
    }
}

impl Map {
    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn contains(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    pub fn get(&self, key: &str) -> Option<&Node> {
        self.0.get(key).map(|entry| &entry.node)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut Node> {
        self.0.get_mut(key).map(|entry| &mut entry.node)
    }

    /// Where the key was written, or `NOWHERE`.
    pub fn key_span(&self, key: &str) -> Span {
        self.0.get(key).map_or(Span::NOWHERE, |entry| entry.key)
    }

    pub fn insert_at(&mut self, key: impl Into<String>, key_span: Span, node: Node) {
        self.0.insert(key.into(), Entry { key: key_span, node });
    }

    /// Adds an entry that nobody has written like this. It takes the place of its value.
    pub fn insert(&mut self, key: impl Into<String>, node: Node) {
        let span = node.span;
        self.insert_at(key, span, node);
    }

    pub fn remove(&mut self, key: &str) -> Option<Node> {
        self.0.remove(key).map(|entry| entry.node)
    }

    pub fn retain(&mut self, mut keep: impl FnMut(&str, &mut Node) -> bool) {
        self.0.retain(|key, entry| keep(key, &mut entry.node));
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &Node)> {
        self.0.iter().map(|(key, entry)| (key.as_str(), &entry.node))
    }

    pub fn iter_mut(&mut self) -> impl Iterator<Item = (&str, &mut Node)> {
        self.0.iter_mut().map(|(key, entry)| (key.as_str(), &mut entry.node))
    }

    pub fn values(&self) -> impl Iterator<Item = &Node> {
        self.0.values().map(|entry| &entry.node)
    }

    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut Node> {
        self.0.values_mut().map(|entry| &mut entry.node)
    }

    /// The keys with their places, and the values.
    pub fn into_entries(self) -> impl Iterator<Item = (String, Span, Node)> {
        let entries: btree_map::IntoIter<String, Entry> = self.0.into_iter();
        entries.map(|(key, entry)| (key, entry.key, entry.node))
    }

    /// The keys in the order in which somebody has written them.
    pub fn keys_as_written(&self) -> Vec<&str> {
        let mut keys: Vec<_> =
            self.0.iter().map(|(key, entry)| (entry.key, key.as_str())).collect();
        keys.sort();
        keys.into_iter().map(|(_, key)| key).collect()
    }
}
