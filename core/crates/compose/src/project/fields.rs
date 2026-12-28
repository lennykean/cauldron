//! How the fields of a project are read from a model, and written like Docker Compose does.

use crate::go::{duration, size};
use crate::out::Out;
use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Map, Node, Value};
use std::collections::BTreeMap;

/// YAML and JSON differ in a few details.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Yaml,
    Json,
}

/// Knows where in the project it is, and collects what is wrong.
#[derive(Default)]
pub struct Reader {
    path: Path,
    pub problems: Vec<Problem>,
}

impl Reader {
    pub fn within<T>(&mut self, path: Path, read: impl FnOnce(&mut Reader) -> T) -> T {
        let outer = std::mem::replace(&mut self.path, path);
        let value = read(self);
        self.path = outer;
        value
    }

    pub fn key<T>(&mut self, key: &str, read: impl FnOnce(&mut Reader) -> T) -> T {
        self.within(self.path.key(key), read)
    }

    pub fn item<T>(&mut self, index: usize, read: impl FnOnce(&mut Reader) -> T) -> T {
        self.within(self.path.item(index), read)
    }

    pub fn problem(&mut self, node: &Node, message: impl std::fmt::Display) {
        let problem = Problem::error(format!("{}: {message}", self.path));
        self.problems.push(problem.at(node.span).field(&self.path));
    }

    pub fn warning(&mut self, node: &Node, message: impl std::fmt::Display) {
        let problem = Problem::warning(format!("{}: {message}", self.path));
        self.problems.push(problem.at(node.span).field(&self.path));
    }

    /// The value, or the default if there is something wrong with it.
    fn take<T: Default>(&mut self, node: &Node, value: Result<T, String>) -> T {
        value.unwrap_or_else(|message| {
            self.problem(node, message);
            T::default()
        })
    }
}

/// A value of a project. The default stands for a field that nobody has written.
pub trait Field: Default {
    fn read(node: &Node, reader: &mut Reader) -> Self;
    fn write(&self, format: Format) -> Out;
    /// Whether the field is left out.
    fn is_unset(&self, format: Format) -> bool;
}

/// Adds a field, if there is something to write.
pub fn write_field(key: &str, value: &impl Field, format: Format, fields: &mut Vec<(String, Out)>) {
    if !value.is_unset(format) {
        fields.push((key.into(), value.write(format)));
    }
}

fn unexpected(node: &Node, wanted: &str) -> String {
    let found = match node.value {
        Value::Null => "nothing",
        Value::Bool(_) => "a boolean",
        Value::Int(_) | Value::Big(_) | Value::Float(_) => "a number",
        Value::Date(_) => "a date",
        Value::Text(_) => "a text",
        Value::List(_) => "a list",
        Value::Map(_) => "a mapping",
    };
    format!("expected {wanted}, got {found}")
}

/// A single value as text.
fn scalar(node: &Node) -> Result<String, String> {
    match &node.value {
        Value::List(_) | Value::Map(_) | Value::Date(_) => Err(unexpected(node, "a text")),
        Value::Null => Ok(String::new()),
        value => Ok(value.to_string()),
    }
}

impl Field for String {
    fn read(node: &Node, reader: &mut Reader) -> String {
        reader.take(node, scalar(node))
    }

    fn write(&self, _: Format) -> Out {
        self.into()
    }

    fn is_unset(&self, _: Format) -> bool {
        self.is_empty()
    }
}

impl Field for bool {
    fn read(node: &Node, reader: &mut Reader) -> bool {
        let value = match &node.value {
            Value::Bool(value) => Ok(*value),
            Value::Null => Ok(false),
            Value::Text(text) => match text.to_lowercase().as_str() {
                "true" | "y" | "yes" | "on" => Ok(true),
                "false" | "n" | "no" | "off" => Ok(false),
                _ => Err(format!("invalid boolean: {text}")),
            },
            _ => Err(unexpected(node, "a boolean")),
        };
        reader.take(node, value)
    }

    fn write(&self, _: Format) -> Out {
        Out::Bool(*self)
    }

    fn is_unset(&self, _: Format) -> bool {
        !self
    }
}

fn whole_number(node: &Node) -> Result<i64, String> {
    match &node.value {
        Value::Int(value) => Ok(*value),
        Value::Null => Ok(0),
        Value::Float(value) if value.is_finite() => Ok(*value as i64),
        Value::Text(text) => {
            text.parse().map_err(|_| format!("expected a whole number, got {text:?}"))
        }
        _ => Err(unexpected(node, "a whole number")),
    }
}

/// Whole numbers of different sizes.
macro_rules! numbers {
    ($($type:ty)*) => {$(
        impl Field for $type {
            fn read(node: &Node, reader: &mut Reader) -> $type {
                let value = whole_number(node).and_then(|number| {
                    number.try_into().map_err(|_| format!("the number {number} does not fit"))
                });
                reader.take(node, value)
            }

            fn write(&self, _: Format) -> Out {
                Out::Int((*self).try_into().unwrap_or(i64::MAX))
            }

            fn is_unset(&self, _: Format) -> bool {
                *self == 0
            }
        }
    )*};
}

numbers!(i64 u64 u32 u16);

impl Field for f32 {
    fn read(node: &Node, reader: &mut Reader) -> f32 {
        let value = match &node.value {
            Value::Null => Ok(0.0),
            Value::Int(value) => Ok(*value as f32),
            Value::Big(value) => Ok(*value as f32),
            Value::Float(value) => Ok(*value as f32),
            Value::Text(text) => text
                .parse::<f64>()
                .map(|value| value as f32)
                .map_err(|_| format!("expected a number, got {text:?}")),
            _ => Err(unexpected(node, "a number")),
        };
        reader.take(node, value)
    }

    fn write(&self, _: Format) -> Out {
        // The shortest number that means the same, and not all digits of a larger type.
        Out::Float(self.to_string().parse().unwrap_or_default())
    }

    fn is_unset(&self, _: Format) -> bool {
        *self == 0.0
    }
}

impl<T: Field> Field for Option<T> {
    fn read(node: &Node, reader: &mut Reader) -> Option<T> {
        if node.is_null() { None } else { Some(T::read(node, reader)) }
    }

    fn write(&self, format: Format) -> Out {
        self.as_ref().map_or(Out::Null, |value| value.write(format))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.is_none()
    }
}

/// A single value counts like a list with one entry.
impl<T: Field> Field for Vec<T> {
    fn read(node: &Node, reader: &mut Reader) -> Vec<T> {
        match &node.value {
            Value::Null => Vec::new(),
            Value::List(list) => {
                let items = list.iter().enumerate();
                items
                    .map(|(index, node)| reader.item(index, |reader| T::read(node, reader)))
                    .collect()
            }
            Value::Map(_) => {
                reader.problem(node, unexpected(node, "a list"));
                Vec::new()
            }
            _ => vec![T::read(node, reader)],
        }
    }

    fn write(&self, format: Format) -> Out {
        Out::List(self.iter().map(|value| value.write(format)).collect())
    }

    fn is_unset(&self, _: Format) -> bool {
        self.is_empty()
    }
}

/// Reads a map, or a list of `KEY=value`. `value` gets nothing for a key that stands alone.
fn read_pairs<T>(
    node: &Node,
    reader: &mut Reader,
    value: impl Fn(Option<&Node>) -> Result<T, String>,
) -> BTreeMap<String, T> {
    let mut pairs = BTreeMap::new();
    match &node.value {
        Value::Null => {}
        Value::Map(map) => {
            for (key, node) in map.iter() {
                match value(Some(node).filter(|node| !node.is_null())) {
                    Ok(value) => _ = pairs.insert(key.into(), value),
                    Err(message) => reader.key(key, |reader| reader.problem(node, message)),
                }
            }
        }
        Value::List(list) => {
            for (index, node) in list.iter().enumerate() {
                let text = node.value.to_string();
                let (key, rest) = match text.split_once('=') {
                    Some((key, rest)) => (key, Some(Node::new(rest, node.span))),
                    None => (text.as_str(), None),
                };
                match value(rest.as_ref()) {
                    Ok(value) => _ = pairs.insert(key.into(), value),
                    Err(message) => reader.item(index, |reader| reader.problem(node, message)),
                }
            }
        }
        _ => reader.problem(node, unexpected(node, "a mapping")),
    }
    pairs
}

/// Labels, options and the like.
impl Field for BTreeMap<String, String> {
    fn read(node: &Node, reader: &mut Reader) -> BTreeMap<String, String> {
        read_pairs(node, reader, |node| node.map_or(Ok(String::new()), scalar))
    }

    fn write(&self, _: Format) -> Out {
        Out::map(self.iter())
    }

    fn is_unset(&self, _: Format) -> bool {
        self.is_empty()
    }
}

/// Things with names, that can be there without settings.
impl<T: Field> Field for BTreeMap<String, Option<T>> {
    fn read(node: &Node, reader: &mut Reader) -> BTreeMap<String, Option<T>> {
        read_named(node, reader)
    }

    fn write(&self, format: Format) -> Out {
        Out::map(self.iter().map(|(key, value)| (key, value.write(format))))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.is_empty()
    }
}

pub fn read_named<T: Field>(node: &Node, reader: &mut Reader) -> BTreeMap<String, T> {
    let Some(map) = node.map() else {
        if !node.is_null() {
            reader.problem(node, unexpected(node, "a mapping"));
        }
        return BTreeMap::new();
    };
    map.iter().map(|(key, node)| (key.into(), reader.key(key, |r| T::read(node, r)))).collect()
}

/// Environment variables. One without a value takes the value from the outside, if there is one.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Environment(pub BTreeMap<String, Option<String>>);

impl Field for Environment {
    fn read(node: &Node, reader: &mut Reader) -> Environment {
        if let Value::List(list) = &node.value {
            for (index, node) in list.iter().enumerate() {
                let text = node.value.to_string();
                let key = text.split('=').next().unwrap_or_default();
                if key.ends_with(char::is_whitespace) {
                    let message =
                        format!("environment variable {key} is declared with a trailing space");
                    reader.item(index, |reader| reader.problem(node, message));
                }
            }
        }
        Environment(read_pairs(node, reader, |node| node.map(scalar).transpose()))
    }

    fn write(&self, _: Format) -> Out {
        let value = |value: &Option<String>| value.as_ref().map_or(Out::Null, Out::from);
        Out::map(self.0.iter().map(|(key, text)| (key, value(text))))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0.is_empty()
    }
}

/// Options that can have several values.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ManyOptions(pub BTreeMap<String, Vec<String>>);

impl Field for ManyOptions {
    fn read(node: &Node, reader: &mut Reader) -> ManyOptions {
        ManyOptions(read_pairs(node, reader, |node| match node.map(|node| &node.value) {
            None => Ok(vec!["<nil>".into()]),
            Some(Value::List(list)) => Ok(list.iter().map(|node| node.value.to_string()).collect()),
            Some(value) => Ok(vec![value.to_string()]),
        }))
    }

    fn write(&self, _: Format) -> Out {
        Out::map(self.0.iter().map(|(key, values)| (key, Out::list(values))))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0.is_empty()
    }
}

/// More addresses for the names of hosts.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hosts(pub BTreeMap<String, Vec<String>>);

impl Hosts {
    /// `name=address`, sorted.
    pub fn list(&self, separator: char) -> Vec<String> {
        let entries = self.0.iter().flat_map(|(name, addresses)| {
            addresses.iter().map(move |address| format!("{name}{separator}{address}"))
        });
        let mut list: Vec<String> = entries.collect();
        list.sort();
        list
    }
}

impl Field for Hosts {
    fn read(node: &Node, reader: &mut Reader) -> Hosts {
        let mut hosts: BTreeMap<String, Vec<String>> = BTreeMap::new();
        match &node.value {
            Value::List(list) => {
                for (index, node) in list.iter().enumerate() {
                    let text = node.value.to_string();
                    let Some((name, addresses)) =
                        text.split_once('=').or_else(|| text.split_once(':'))
                    else {
                        let message = format!("invalid additional host, missing IP: {text}");
                        reader.item(index, |reader| reader.problem(node, message));
                        continue;
                    };
                    let addresses = addresses.split(',').map(String::from);
                    hosts.entry(name.into()).or_default().extend(addresses);
                }
            }
            Value::Map(map) => {
                for (name, node) in map.iter() {
                    let addresses = match &node.value {
                        Value::Null => vec![String::new()],
                        Value::List(list) => {
                            list.iter().map(|node| node.value.to_string()).collect()
                        }
                        _ => vec![reader.key(name, |reader| String::read(node, reader))],
                    };
                    hosts.insert(name.into(), addresses);
                }
            }
            Value::Null => {}
            Value::Text(_) => {
                let list = Node::new(vec![node.clone()], node.span);
                return Hosts::read(&list, reader);
            }
            _ => reader.problem(node, unexpected(node, "a list")),
        }
        for (name, addresses) in &mut hosts {
            if name.is_empty() || name.contains([':', '=']) {
                reader.problem(node, format!("bad host name '{name}'"));
            }
            for address in addresses {
                let inner = address.strip_prefix('[').and_then(|rest| rest.strip_suffix(']'));
                if let Some(inner) = inner.filter(|inner| !inner.is_empty()) {
                    *address = inner.into();
                }
            }
        }
        Hosts(hosts)
    }

    fn write(&self, _: Format) -> Out {
        Out::list(self.list('='))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0.is_empty()
    }
}

/// A size in bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Bytes(pub i64);

impl Field for Bytes {
    fn read(node: &Node, reader: &mut Reader) -> Bytes {
        let bytes = match &node.value {
            Value::Null => Ok(0),
            Value::Int(bytes) => Ok(*bytes),
            Value::Big(bytes) => Err(format!(
                "invalid size: '{bytes}': out of range, must fit in a signed 64 bits integer"
            )),
            Value::Float(bytes) => size::from_float(&node.value.to_string(), *bytes, true),
            Value::Text(text) => size::parse(text),
            _ => Err(unexpected(node, "a size")),
        };
        Bytes(reader.take(node, bytes))
    }

    fn write(&self, _: Format) -> Out {
        self.0.to_string().into()
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0 == 0
    }
}

/// A time span in nanoseconds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Duration(pub i64);

impl Field for Duration {
    fn read(node: &Node, reader: &mut Reader) -> Duration {
        if node.is_null() {
            return Duration(0);
        }
        Duration(reader.take(node, duration::parse(&node.value.to_string())))
    }

    fn write(&self, _: Format) -> Out {
        duration::text(self.0).into()
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0 == 0
    }
}

/// Who can do what with a file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FileMode(pub u32);

impl Field for FileMode {
    fn read(node: &Node, reader: &mut Reader) -> FileMode {
        let mode = match &node.value {
            Value::Int(mode) => u32::try_from(*mode).map_err(|_| {
                format!(
                    "invalid file mode {mode}: must be a non-negative number that fits in 32 bits"
                )
            }),
            Value::Text(text) => {
                let digits = |prefixes: [&str; 2], base: u32| {
                    let digits = prefixes.iter().find_map(|prefix| text.strip_prefix(prefix))?;
                    Some(u32::from_str_radix(digits, base))
                };
                digits(["0x", "0X"], 16)
                    .or_else(|| digits(["0b", "0B"], 2))
                    .or_else(|| digits(["0o", "0O"], 8))
                    .unwrap_or_else(|| u32::from_str_radix(text, 8))
                    .map_err(|_| {
                        format!(
                            "invalid file mode {text:?}: must be an octal number, or a number with \
                             a 0o, 0x or 0b prefix, that fits in 32 bits"
                        )
                    })
            }
            _ => Err(unexpected(node, "a file mode")),
        };
        FileMode(reader.take(node, mode))
    }

    fn write(&self, _: Format) -> Out {
        format!("0{:o}", self.0).into()
    }

    fn is_unset(&self, _: Format) -> bool {
        false
    }
}

/// How many devices: a number, or -1 for all of them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DeviceCount(pub i64);

impl Field for DeviceCount {
    fn read(node: &Node, reader: &mut Reader) -> DeviceCount {
        let count = match &node.value {
            Value::Null => Ok(0),
            Value::Int(count) => Ok(*count),
            Value::Text(text) if text.eq_ignore_ascii_case("all") => Ok(-1),
            Value::Text(text) => text.parse().map_err(|_| {
                format!("invalid value {text:?}, the only value allowed is 'all' or a number")
            }),
            _ => Err(unexpected(node, "a number or \"all\"")),
        };
        DeviceCount(reader.take(node, count))
    }

    fn write(&self, _: Format) -> Out {
        Out::Int(self.0)
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0 == 0
    }
}

/// A program with its arguments. An empty list is not the same as nothing.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Command(pub Option<Vec<String>>);

impl Field for Command {
    fn read(node: &Node, reader: &mut Reader) -> Command {
        Command(match &node.value {
            Value::Null => None,
            Value::Text(text) => Some(match super::words::split(text) {
                Ok((words, "")) => words,
                Ok((words, rest)) => {
                    let message = format!(
                        "this ends the command, and {rest:?} is ignored. For more than one \
                         command use a list, such as [\"sh\", \"-c\", \"...\"]"
                    );
                    reader.warning(node, message);
                    words
                }
                Err(message) => {
                    reader.problem(node, message);
                    Vec::new()
                }
            }),
            _ => Some(Vec::read(node, reader)),
        })
    }

    fn write(&self, _: Format) -> Out {
        self.0.as_ref().map_or(Out::Null, Out::list)
    }

    /// JSON always has it.
    fn is_unset(&self, format: Format) -> bool {
        self.0.is_none() && format == Format::Yaml
    }
}

/// What tells whether a container is healthy: `CMD` and a program, or `CMD-SHELL` and a line.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HealthTest(pub Vec<String>);

impl Field for HealthTest {
    fn read(node: &Node, reader: &mut Reader) -> HealthTest {
        HealthTest(match &node.value {
            Value::Text(text) => vec!["CMD-SHELL".into(), text.clone()],
            _ => Vec::read(node, reader),
        })
    }

    fn write(&self, _: Format) -> Out {
        Out::list(&self.0)
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0.is_empty()
    }
}

/// Something that is on unless somebody turns it off.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OnByDefault(pub bool);

impl Default for OnByDefault {
    fn default() -> OnByDefault {
        OnByDefault(true)
    }
}

impl Field for OnByDefault {
    fn read(node: &Node, reader: &mut Reader) -> OnByDefault {
        OnByDefault(bool::read(node, reader))
    }

    fn write(&self, _: Format) -> Out {
        Out::Bool(self.0)
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0
    }
}

/// Something that is always written down.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Always<T>(pub T);

impl<T: Field> Field for Always<T> {
    fn read(node: &Node, reader: &mut Reader) -> Always<T> {
        Always(T::read(node, reader))
    }

    fn write(&self, format: Format) -> Out {
        self.0.write(format)
    }

    fn is_unset(&self, _: Format) -> bool {
        false
    }
}

/// The most of something that a program can use.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Limit {
    pub single: i64,
    pub soft: i64,
    pub hard: i64,
}

impl Field for Limit {
    fn read(node: &Node, reader: &mut Reader) -> Limit {
        if node.map().is_none() {
            return Limit { single: i64::read(node, reader), ..Limit::default() };
        }
        let mut read = |key: &str| {
            node.get(key).map_or(0, |node| reader.key(key, |reader| i64::read(node, reader)))
        };
        Limit { single: 0, soft: read("soft"), hard: read("hard") }
    }

    fn write(&self, format: Format) -> Out {
        if self.single != 0 {
            return Out::Int(self.single);
        }
        let mut fields = vec![("soft".into(), self.soft.into()), ("hard".into(), self.hard.into())];
        if format == Format::Json {
            fields.retain(|(_, value)| *value != Out::Int(0));
        }
        Out::Fields(fields)
    }

    fn is_unset(&self, _: Format) -> bool {
        false
    }
}

/// Keys that a build can use, each with a name.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SshKeys(pub BTreeMap<String, String>);

impl Field for SshKeys {
    fn read(node: &Node, reader: &mut Reader) -> SshKeys {
        let keys: BTreeMap<String, String> = BTreeMap::read(node, reader);
        for name in keys.keys().filter(|name| name.contains('=')) {
            reader.problem(node, format!("invalid ssh key id {name:?}: must not contain \"=\""));
        }
        SshKeys(keys)
    }

    fn write(&self, _: Format) -> Out {
        Out::list(self.0.iter().map(|(name, path)| {
            if name == "default" && path.is_empty() {
                name.clone()
            } else {
                format!("{name}={path}")
            }
        }))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0.is_empty()
    }
}

/// A group of fields: a struct from [`fields!`].
pub trait Fields: Default {
    /// Reads a field if it is one of these. Returns whether it is.
    fn read_field(&mut self, key: &str, node: &Node, reader: &mut Reader) -> bool;
    fn write_fields(&self, format: Format, fields: &mut Vec<(String, Out)>);
}

/// Reads a struct. Returns the fields that begin with `x-`, too.
pub fn read_struct<T: Fields>(node: &Node, reader: &mut Reader) -> (T, Map) {
    let mut value = T::default();
    let mut extensions = Map::default();
    match &node.value {
        Value::Null => {}
        Value::Map(map) => {
            for (key, node) in map.iter() {
                if !reader.key(key, |reader| value.read_field(key, node, reader))
                    && key.starts_with("x-")
                {
                    extensions.insert(key, node.clone());
                }
            }
        }
        _ => reader.problem(node, unexpected(node, "a mapping")),
    }
    (value, extensions)
}

pub fn write_struct<T: Fields>(value: &T, extensions: &Map, format: Format) -> Out {
    let mut fields = Vec::new();
    value.write_fields(format, &mut fields);
    if format == Format::Yaml {
        fields.extend(sorted_extensions(extensions));
    }
    Out::Fields(fields)
}

pub fn sorted_extensions(extensions: &Map) -> impl Iterator<Item = (String, Out)> {
    extensions.iter().map(|(key, node)| (key.into(), (&node.value).into()))
}

/// Defines structs whose fields are written in this order. A field has the name of its key, or
/// says which one it is. The groups after `with` are part of the same mapping.
macro_rules! fields {
    ($(
        $(#[$about:meta])*
        struct $name:ident {
            $($field:ident $(= $key:literal)? : $type:ty,)*
        } $(with { $($group:ident : $fields:ty,)* })? $(and { $($last:ident : $last_type:ty,)* })?
    )*) => {$(
        $(#[$about])*
        #[derive(Clone, Debug, Default, PartialEq)]
        pub struct $name {
            $(pub $field: $type,)*
            $($(pub $group: $fields,)*)?
            $($(pub $last: $last_type,)*)?
            /// The fields that begin with `x-`.
            pub extensions: $crate::value::Map,
        }

        impl $crate::project::fields::Fields for $name {
            #[allow(unused_variables)]
            fn read_field(
                &mut self,
                key: &str,
                node: &$crate::value::Node,
                reader: &mut $crate::project::fields::Reader,
            ) -> bool {
                use $crate::project::fields::Field;
                match key {
                    $(key if key == fields!(@key $field $($key)?) => {
                        self.$field = Field::read(node, reader);
                    })*
                    $($(key if key == stringify!($last) => {
                        self.$last = Field::read(node, reader);
                    })*)?
                    _ => return false $($(|| self.$group.read_field(key, node, reader))*)?,
                }
                true
            }

            #[allow(unused_variables)]
            fn write_fields(
                &self,
                format: $crate::project::fields::Format,
                fields: &mut Vec<(String, $crate::out::Out)>,
            ) {
                use $crate::project::fields::write_field;
                $(write_field(fields!(@key $field $($key)?), &self.$field, format, fields);)*
                $($(self.$group.write_fields(format, fields);)*)?
                $($(write_field(stringify!($last), &self.$last, format, fields);)*)?
            }
        }

        impl $crate::project::fields::Field for $name {
            fn read(
                node: &$crate::value::Node,
                reader: &mut $crate::project::fields::Reader,
            ) -> $name {
                let (value, extensions) = $crate::project::fields::read_struct(node, reader);
                $name { extensions, ..value }
            }

            fn write(&self, format: $crate::project::fields::Format) -> $crate::out::Out {
                $crate::project::fields::write_struct(self, &self.extensions, format)
            }

            /// JSON always has it, unless it is optional.
            fn is_unset(&self, format: $crate::project::fields::Format) -> bool {
                format == $crate::project::fields::Format::Yaml
                    && self.write(format) == $crate::out::Out::Fields(Vec::new())
            }
        }
    )*};
    (@key $field:ident $key:literal) => { $key };
    (@key $field:ident) => { stringify!($field) };
}

pub(crate) use fields;
