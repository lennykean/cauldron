//! The values that a template works with.

use serde_json::Value as Json;
use std::fmt::Write;
use std::rc::Rc;

#[derive(Clone, Debug)]
pub enum Value {
    /// Not there, such as a key that a map does not have.
    Missing,
    /// A pointer or an interface without anything in it.
    Nil,
    Bool(bool),
    Int(i64),
    /// In nanoseconds. It counts as a number, but looks like `1m30s`.
    Duration(i64),
    Float(f64),
    Text(Rc<str>),
    /// A number from JSON whose type is not known. Go treats it as text.
    Number(Rc<str>),
    List(Rc<List>),
    Map(Rc<Map>),
    Object(Rc<Object>),
}

#[derive(Debug, Default)]
pub struct List {
    pub items: Vec<Value>,
    /// Such a list is `null` in JSON.
    pub nil: bool,
}

/// The keys are sorted.
#[derive(Debug)]
pub struct Map {
    pub entries: Vec<(Rc<str>, Value)>,
    pub nil: bool,
    /// The Go type of the values.
    pub values: &'static str,
}

/// Something with named fields. Go would have a struct or a pointer to one.
#[derive(Debug, Default)]
pub struct Object {
    /// For messages, for example `*formatter.ContainerContext`.
    pub type_name: &'static str,
    pub fields: Vec<Field>,
    /// Rows of tables have a method for this: `{{.Label "com.example.team"}}`.
    pub labels: Option<Vec<(String, String)>>,
    /// A row of a table. Its JSON has escapes for `<`, `>` and `&`, everything else does not.
    pub is_row: bool,
    /// What it looks like in a text, if that is not the list of its fields.
    pub shown: Option<String>,
    /// What it looks like in JSON, in the same way.
    pub json: Option<String>,
    /// Nothing is in it, so JSON can leave it out.
    pub is_zero: bool,
}

#[derive(Debug)]
pub struct Field {
    pub name: Rc<str>,
    pub json: Option<Rc<str>>,
    /// Leave it out of JSON when it is empty.
    pub omit_empty: bool,
    /// The structure inside of this one that it really belongs to. That is only seen in `{{.}}`.
    pub part: &'static str,
    pub value: Value,
}

impl Field {
    pub fn new(name: &str, value: Value) -> Field {
        Field { name: name.into(), json: None, omit_empty: false, part: "", value }
    }
}

impl From<&str> for Value {
    fn from(text: &str) -> Self {
        Value::Text(text.into())
    }
}

impl From<String> for Value {
    fn from(text: String) -> Self {
        Value::Text(text.into())
    }
}

impl From<bool> for Value {
    fn from(value: bool) -> Self {
        Value::Bool(value)
    }
}

impl From<i64> for Value {
    fn from(value: i64) -> Self {
        Value::Int(value)
    }
}

impl From<Vec<Value>> for Value {
    fn from(items: Vec<Value>) -> Self {
        Value::List(Rc::new(List { items, nil: false }))
    }
}

impl Object {
    pub fn new(type_name: &'static str, fields: Vec<(&str, Value)>) -> Object {
        let fields = fields.into_iter().map(|(name, value)| Field::new(name, value)).collect();
        Object { type_name, fields, ..Object::default() }
    }

    /// The fields of a row, with their names in alphabetical order.
    pub fn row(type_name: &'static str, fields: Vec<(&str, Value)>) -> Object {
        let mut row = Object::new(type_name, fields);
        row.fields.sort_by(|a, b| a.name.cmp(&b.name));
        row.is_row = true;
        row
    }

    /// `{a b {c d}}`: embedded structures have braces of their own.
    pub fn print_fields(&self, out: &mut String, mut print: impl FnMut(&mut String, &Field)) {
        out.push('{');
        let mut part = "";
        for (index, field) in self.fields.iter().enumerate() {
            let changes = field.part != part;
            if changes && !part.is_empty() {
                out.push('}');
            }
            if index > 0 {
                out.push(' ');
            }
            if changes && !field.part.is_empty() {
                out.push('{');
            }
            part = field.part;
            print(out, field);
        }
        out.push_str(if part.is_empty() { "}" } else { "}}" });
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.fields.iter().find(|field| &*field.name == name).map(|field| &field.value)
    }
}

impl Map {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.entries.iter().find(|(name, _)| &**name == key).map(|(_, value)| value)
    }

    /// What Go returns for a key that is not there.
    pub fn zero(&self) -> Value {
        match self.values {
            "string" => "".into(),
            "bool" => false.into(),
            "int" | "int64" | "uint64" => 0.into(),
            "struct {}" => Value::Object(Rc::new(Object::default())),
            _ => Value::Nil,
        }
    }
}

impl Value {
    pub fn object(object: Object) -> Value {
        Value::Object(Rc::new(object))
    }

    /// JSON without knowledge of its types, as Go reads it into an `interface{}`.
    pub fn from_json(json: &Json) -> Value {
        match json {
            Json::Null => Value::Nil,
            Json::Bool(value) => Value::Bool(*value),
            Json::Number(number) => Value::Number(number.to_string().into()),
            Json::String(text) => Value::Text(text.as_str().into()),
            Json::Array(items) => items.iter().map(Value::from_json).collect::<Vec<_>>().into(),
            Json::Object(entries) => {
                let mut entries: Vec<(Rc<str>, Value)> = entries
                    .iter()
                    .map(|(name, value)| (name.as_str().into(), Value::from_json(value)))
                    .collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Value::Map(Rc::new(Map { entries, nil: false, values: "interface {}" }))
            }
        }
    }

    /// The type, as Go names it in messages.
    pub fn type_name(&self) -> String {
        match self {
            Value::Missing | Value::Nil => "<nil>".into(),
            Value::Bool(_) => "bool".into(),
            Value::Int(_) => "int".into(),
            Value::Duration(_) => "time.Duration".into(),
            Value::Float(_) => "float64".into(),
            Value::Text(_) => "string".into(),
            Value::Number(_) => "json.Number".into(),
            Value::List(list) => match list.items.first() {
                Some(Value::Text(_)) => "[]string".into(),
                _ => "[]interface {}".into(),
            },
            Value::Map(map) => format!("map[string]{}", map.values),
            Value::Object(object) => object.type_name.into(),
        }
    }

    /// What counts as true in `if`, `and` and `or`.
    pub fn is_true(&self) -> bool {
        match self {
            Value::Missing | Value::Nil => false,
            Value::Bool(value) => *value,
            Value::Int(value) | Value::Duration(value) => *value != 0,
            Value::Float(value) => *value != 0.0,
            Value::Text(text) | Value::Number(text) => !text.is_empty(),
            Value::List(list) => !list.items.is_empty(),
            Value::Map(map) => !map.entries.is_empty(),
            Value::Object(_) => true,
        }
    }

    fn is_empty(&self) -> bool {
        match self {
            Value::Object(object) => object.is_zero,
            other => !other.is_true(),
        }
    }

    /// As with `%v`.
    pub fn print(&self) -> String {
        let mut out = String::new();
        self.print_to(&mut out, false);
        out
    }

    /// With `names`, objects have the names of their fields, as with `%+v`.
    pub fn print_to(&self, out: &mut String, names: bool) {
        match self {
            Value::Missing => out.push_str("<no value>"),
            Value::Nil => out.push_str("<nil>"),
            Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Value::Int(value) => {
                let _ = write!(out, "{value}");
            }
            Value::Duration(value) => out.push_str(&super::time::duration(*value)),
            Value::Float(value) => out.push_str(&super::print::float(*value, 'g', None)),
            Value::Text(text) | Value::Number(text) => out.push_str(text),
            Value::List(list) => {
                out.push('[');
                separated(out, &list.items, |out, item| item.print_to(out, names));
                out.push(']');
            }
            Value::Map(map) => {
                out.push_str("map[");
                separated(out, &map.entries, |out, (name, value)| {
                    out.push_str(name);
                    out.push(':');
                    value.print_to(out, names);
                });
                out.push(']');
            }
            Value::Object(object) => {
                if let Some(text) = &object.shown {
                    return out.push_str(text);
                }
                object.print_fields(out, |out, field| {
                    if names {
                        out.push_str(&field.name);
                        out.push(':');
                    }
                    field.value.print_to(out, names);
                });
            }
        }
    }

    /// As the function `json` of templates: compact, and `<`, `>` and `&` stay as they are.
    pub fn json(&self) -> String {
        let mut out = String::new();
        self.json_to(&mut out);
        out
    }

    fn json_to(&self, out: &mut String) {
        match self {
            Value::Missing | Value::Nil => out.push_str("null"),
            Value::Text(text) => json_text(out, text),
            Value::Float(value) => out.push_str(&super::print::json_float(*value)),
            Value::List(list) if list.nil => out.push_str("null"),
            Value::List(list) => {
                out.push('[');
                let mut comma = "";
                for item in &list.items {
                    out.push_str(std::mem::replace(&mut comma, ","));
                    item.json_to(out);
                }
                out.push(']');
            }
            Value::Map(map) if map.nil => out.push_str("null"),
            Value::Map(map) => {
                json_object(out, map.entries.iter().map(|(name, value)| (&**name, value)));
            }
            Value::Duration(value) => {
                let _ = write!(out, "{value}");
            }
            Value::Object(object) => {
                if let Some(json) = &object.json {
                    return out.push_str(json);
                }
                let fields = object.fields.iter();
                let fields = fields.filter(|field| !(field.omit_empty && field.value.is_empty()));
                let start = out.len();
                json_object(
                    out,
                    fields
                        .map(|field| (&**field.json.as_ref().unwrap_or(&field.name), &field.value)),
                );
                if object.is_row {
                    let text = out.split_off(start);
                    let text = text.replace('&', "\\u0026");
                    out.push_str(&text.replace('<', "\\u003c").replace('>', "\\u003e"));
                }
            }
            other => other.print_to(out, false),
        }
    }
}

fn separated<T>(out: &mut String, items: &[T], mut print: impl FnMut(&mut String, &T)) {
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(' ');
        }
        print(out, item);
    }
}

fn json_object<'a>(out: &mut String, entries: impl Iterator<Item = (&'a str, &'a Value)>) {
    out.push('{');
    let mut comma = "";
    for (name, value) in entries {
        out.push_str(std::mem::replace(&mut comma, ","));
        json_text(out, name);
        out.push(':');
        value.json_to(out);
    }
    out.push('}');
}

/// Go escapes the two separators of JavaScript, too.
pub fn json_text(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\0'..='\u{1f}' | '\u{2028}' | '\u{2029}' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}
