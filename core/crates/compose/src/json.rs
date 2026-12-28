//! JSON, written like Go does it.

use crate::go::float;
use crate::out::Out;
use std::fmt::Write;

/// On several lines, as `docker compose config --format json` prints it.
pub fn pretty(value: &Out) -> String {
    let mut text = String::new();
    write(&mut text, value, Some(0));
    text
}

/// Takes the spaces out of a text that is JSON already.
pub fn squeeze(text: &str) -> String {
    let mut in_string = false;
    let mut is_escaped = false;
    let keep = |c: &char| {
        let is_space = c.is_ascii_whitespace() && !in_string;
        if is_escaped {
            is_escaped = false;
        } else {
            is_escaped = in_string && *c == '\\';
            in_string ^= *c == '"';
        }
        !is_space
    };
    text.chars().filter(keep).collect()
}

/// On one line, without spaces.
pub fn compact(value: &Out) -> String {
    let mut text = String::new();
    write(&mut text, value, None);
    text
}

fn write(text: &mut String, value: &Out, indent: Option<usize>) {
    match value {
        Out::Null => text.push_str("null"),
        Out::Bool(value) => {
            let _ = write!(text, "{value}");
        }
        Out::Int(value) => {
            let _ = write!(text, "{value}");
        }
        Out::Big(value) => {
            let _ = write!(text, "{value}");
        }
        Out::Float(value) => text.push_str(&float::json(*value)),
        Out::Date(value) => string(text, &value.short()),
        Out::Text(value) => string(text, value),
        Out::List(items) => {
            let items = items.iter().map(|item| (None, item));
            container(text, ['[', ']'], items, indent);
        }
        Out::Fields(entries) => {
            let entries = entries.iter().map(|(key, value)| (Some(key.as_str()), value));
            container(text, ['{', '}'], entries, indent);
        }
        Out::Map(entries) => {
            let mut entries: Vec<_> =
                entries.iter().map(|(key, value)| (Some(key.as_str()), value)).collect();
            entries.sort_by_key(|(key, _)| *key);
            container(text, ['{', '}'], entries.into_iter(), indent);
        }
    }
}

fn container<'a>(
    text: &mut String,
    brackets: [char; 2],
    entries: impl Iterator<Item = (Option<&'a str>, &'a Out)>,
    indent: Option<usize>,
) {
    let new_line = |text: &mut String, indent: Option<usize>| {
        if let Some(indent) = indent {
            let _ = write!(text, "\n{:indent$}", "");
        }
    };
    let inside = indent.map(|indent| indent + 2);
    let mut is_empty = true;
    text.push(brackets[0]);
    for (key, value) in entries {
        if !is_empty {
            text.push(',');
        }
        is_empty = false;
        new_line(text, inside);
        if let Some(key) = key {
            string(text, key);
            text.push_str(if indent.is_some() { ": " } else { ":" });
        }
        write(text, value, inside);
    }
    if !is_empty {
        new_line(text, indent);
    }
    text.push(brackets[1]);
}

/// Go also escapes what could be a tag if somebody put the JSON into a web page.
fn string(text: &mut String, value: &str) {
    text.push('"');
    for c in value.chars() {
        match c {
            '"' => text.push_str("\\\""),
            '\\' => text.push_str("\\\\"),
            '\n' => text.push_str("\\n"),
            '\r' => text.push_str("\\r"),
            '\t' => text.push_str("\\t"),
            '\u{8}' => text.push_str("\\b"),
            '\u{c}' => text.push_str("\\f"),
            '\0'..' ' | '<' | '>' | '&' | '\u{2028}' | '\u{2029}' => {
                let _ = write!(text, "\\u{:04x}", c as u32);
            }
            _ => text.push(c),
        }
    }
    text.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_out_spaces_between_values() {
        let text = "{ \"a b\": [1, \" \\\" \"],\n\t\"c\\\\\": 2 }";
        assert_eq!(squeeze(text), "{\"a b\":[1,\" \\\" \"],\"c\\\\\":2}");
    }
}
