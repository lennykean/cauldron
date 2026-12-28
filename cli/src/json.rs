//! JSON as text, and short ways to get at what is in it.

pub use serde_json::{Map, Value as Json, json};

/// Breaks JSON into lines, as Go's `json.Indent` does it. Numbers and texts stay as they are.
pub fn indented(source: &str, indent: &str) -> String {
    let mut out = String::with_capacity(source.len() * 2);
    let mut depth = 0;
    let mut text = false;
    let mut escaped = false;
    // An empty object or list stays on one line.
    let mut opened = false;
    let line = |out: &mut String, depth: usize| {
        out.push('\n');
        out.extend(std::iter::repeat_n(indent, depth));
    };
    for c in source.chars() {
        if text {
            out.push(c);
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => text = false,
                _ => {}
            }
            continue;
        }
        if c.is_ascii_whitespace() {
            continue;
        }
        if opened && !matches!(c, '}' | ']') {
            depth += 1;
            line(&mut out, depth);
            opened = false;
        }
        match c {
            '{' | '[' => {
                opened = true;
                out.push(c);
            }
            ',' => {
                out.push(c);
                line(&mut out, depth);
            }
            ':' => out.push_str(": "),
            '}' | ']' => {
                if !std::mem::replace(&mut opened, false) {
                    depth -= 1;
                    line(&mut out, depth);
                }
                out.push(c);
            }
            c => {
                text = c == '"';
                out.push(c);
            }
        }
    }
    out
}

/// Without spaces between the parts.
pub fn compact(source: &str) -> String {
    let mut out = String::with_capacity(source.len());
    let (mut text, mut escaped) = (false, false);
    for c in source.chars() {
        if text {
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => text = false,
                _ => {}
            }
        } else if c.is_ascii_whitespace() {
            continue;
        } else {
            text = c == '"';
        }
        out.push(c);
    }
    out
}

/// What is in an object. Everything that is not there or has another type is empty.
pub trait Get {
    fn at(&self, name: &str) -> &Json;
    fn text(&self, name: &str) -> &str;
    fn int(&self, name: &str) -> i64;
    fn flag(&self, name: &str) -> bool;
    fn list(&self, name: &str) -> &[Json];
    /// All fields of the object `name`.
    fn entries(&self, name: &str) -> Vec<(&str, &Json)>;
    /// The same with only texts, for example labels.
    fn texts(&self, name: &str) -> Vec<(String, String)>;
}

static NULL: Json = Json::Null;

impl Get for Json {
    fn at(&self, name: &str) -> &Json {
        self.get(name).unwrap_or(&NULL)
    }

    fn text(&self, name: &str) -> &str {
        self.at(name).as_str().unwrap_or_default()
    }

    fn int(&self, name: &str) -> i64 {
        let value = self.at(name);
        value.as_i64().or(value.as_f64().map(|number| number as i64)).unwrap_or(0)
    }

    fn flag(&self, name: &str) -> bool {
        self.at(name).as_bool().unwrap_or(false)
    }

    fn list(&self, name: &str) -> &[Json] {
        self.at(name).as_array().map_or(&[], Vec::as_slice)
    }

    fn entries(&self, name: &str) -> Vec<(&str, &Json)> {
        let entries = self.at(name).as_object();
        entries.map_or(Vec::new(), |map| map.iter().map(|(key, value)| (&**key, value)).collect())
    }

    fn texts(&self, name: &str) -> Vec<(String, String)> {
        let text = |value: &Json| value.as_str().unwrap_or_default().to_owned();
        self.entries(name).iter().map(|(key, value)| ((*key).into(), text(value))).collect()
    }
}

/// Values of a stream of JSON documents, one after the other, which arrive in pieces.
#[derive(Default)]
pub struct Stream {
    rest: Vec<u8>,
}

impl Stream {
    /// Everything that is complete now. The error is about data that is not JSON.
    pub fn add(&mut self, data: &[u8]) -> std::result::Result<Vec<Json>, String> {
        self.rest.extend_from_slice(data);
        let mut values = Vec::new();
        let mut documents = serde_json::Deserializer::from_slice(&self.rest).into_iter::<Json>();
        let mut used = 0;
        for document in documents.by_ref() {
            match document {
                Ok(value) => values.push(value),
                Err(error) if error.is_eof() => break,
                Err(error) => return Err(error.to_string()),
            }
        }
        used += documents.byte_offset();
        self.rest.drain(..used);
        Ok(values)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn breaks_into_lines() {
        let source = r#"{"a":[1,2.50,{}],"b":{"c":"x, {\"y\": [z]}"},"d":[]}"#;
        let expected = "{\n  \"a\": [\n    1,\n    2.50,\n    {}\n  ],\n  \"b\": {\n    \"c\": \"x, {\\\"y\\\": [z]}\"\n  },\n  \"d\": []\n}";
        assert_eq!(indented(source, "  "), expected);
        assert_eq!(compact(expected), source);
    }

    #[test]
    fn takes_streams_apart() {
        let mut stream = Stream::default();
        assert_eq!(stream.add(b"{\"a\":1}\r\n{\"b\"").unwrap(), [json!({"a": 1})]);
        assert_eq!(stream.add(b":2}{\"c\":3}").unwrap(), [json!({"b": 2}), json!({"c": 3})]);
        assert_eq!(stream.add(b"\n").unwrap(), [] as [Json; 0]);
        assert!(stream.add(b"oops").is_err());
    }
}
