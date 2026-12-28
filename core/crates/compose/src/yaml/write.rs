//! Writes YAML exactly like the library that Docker Compose uses, a version of libyaml.

use super::scalar::resolve;
use crate::go::float;
use crate::out::Out;
use crate::value::Value;
use std::cmp::Ordering;
use std::fmt::Write;

/// Text behind this column goes to the next line, at the next space.
const WIDTH: usize = 80;
/// Longer keys get a line of their own, marked with a question mark.
const LONGEST_KEY: usize = 128;

pub fn write(value: &Out) -> String {
    let mut writer = Writer { text: String::new(), column: 0, after_space: true, in_indent: true };
    writer.node(value, None, false);
    writer.indent(0);
    writer.text
}

#[derive(Clone, Copy, PartialEq)]
enum Style {
    Plain,
    Single,
    Double,
    Literal,
}

struct Writer {
    text: String,
    column: usize,
    /// The last character was a space, or there is none.
    after_space: bool,
    /// Only spaces, dashes and question marks have been written to this line.
    in_indent: bool,
}

impl Writer {
    /// Writes a value inside of something that has this indentation.
    fn node(&mut self, value: &Out, parent: Option<usize>, in_list: bool) {
        let indent = match parent {
            None => 0,
            Some(parent) if in_list => parent + 2,
            Some(parent) => (parent + 2) / 2 * 2,
        };
        match value {
            Out::List(items) if items.is_empty() => self.indicator("[]", true),
            Out::Fields(entries) | Out::Map(entries) if entries.is_empty() => {
                self.indicator("{}", true);
            }
            Out::List(items) => {
                for item in items {
                    self.indent(indent);
                    self.bullet("-");
                    self.node(item, Some(indent), true);
                }
            }
            Out::Fields(entries) => {
                for (key, value) in entries {
                    self.entry(key, value, indent);
                }
            }
            Out::Map(entries) => {
                let mut entries: Vec<_> = entries.iter().collect();
                entries.sort_by(|a, b| natural_order(&a.0, &b.0));
                for (key, value) in entries {
                    self.entry(key, value, indent);
                }
            }
            Out::Text(text) => {
                let parent = parent.unwrap_or(0);
                self.string(text, parent, if in_list { parent + 2 } else { indent }, false);
            }
            Out::Null => self.plain("null", indent, false),
            Out::Bool(value) => self.plain(&value.to_string(), indent, false),
            Out::Int(value) => self.plain(&value.to_string(), indent, false),
            Out::Big(value) => self.plain(&value.to_string(), indent, false),
            Out::Date(value) => self.plain(&value.short(), indent, false),
            Out::Float(value) => {
                let text = match float::general(*value).as_str() {
                    "+Inf" => ".inf".into(),
                    "-Inf" => "-.inf".into(),
                    "NaN" => ".nan".into(),
                    text => text.to_string(),
                };
                self.plain(&text, indent, false);
            }
        }
    }

    fn entry(&mut self, key: &str, value: &Out, indent: usize) {
        self.indent(indent);
        if key.len() <= LONGEST_KEY && !key.contains(is_break) {
            self.string(key, indent, indent + 2, true);
            self.indicator(":", false);
        } else {
            self.bullet("?");
            self.string(key, indent, indent + 2, false);
            self.indent(indent);
            self.bullet(":");
        }
        self.node(value, Some(indent), false);
    }

    /// Goes to a new line, except behind the dash of a list.
    fn indent(&mut self, indent: usize) {
        if !self.in_indent || self.column > indent || (self.column == indent && !self.after_space) {
            self.new_line();
        }
        while self.column < indent {
            self.put(' ');
        }
        self.after_space = true;
    }

    fn new_line(&mut self) {
        self.text.push('\n');
        self.column = 0;
        self.in_indent = true;
    }

    fn put(&mut self, c: char) {
        self.text.push(c);
        self.column += 1;
    }

    fn put_all(&mut self, text: &str) {
        text.chars().for_each(|c| self.put(c));
    }

    fn indicator(&mut self, text: &str, needs_space: bool) {
        if needs_space && !self.after_space {
            self.put(' ');
        }
        self.put_all(text);
        self.after_space = false;
        self.in_indent = false;
    }

    /// A dash, or the mark of a long key. What follows can start on the same line.
    fn bullet(&mut self, text: &str) {
        let in_indent = self.in_indent;
        self.indicator(text, true);
        self.in_indent = in_indent;
    }

    fn string(&mut self, text: &str, parent: usize, indent: usize, is_key: bool) {
        match style(text, is_key) {
            Style::Plain => self.plain(text, indent, is_key),
            Style::Single => self.single(text, indent, is_key),
            Style::Double => self.double(text, indent, is_key),
            Style::Literal => self.literal(text, parent, indent),
        }
    }

    fn plain(&mut self, text: &str, indent: usize, is_key: bool) {
        if !text.is_empty() && !self.after_space {
            self.put(' ');
        }
        self.words(text, indent, is_key, |writer, c| writer.put(c));
        if !text.is_empty() {
            self.after_space = false;
        }
        self.in_indent = false;
    }

    fn single(&mut self, text: &str, indent: usize, is_key: bool) {
        self.indicator("'", true);
        let mut lines = text.split_inclusive(is_break).peekable();
        while let Some(line) = lines.next() {
            let end = line.chars().next_back().filter(|c| is_break(*c));
            let line = line.strip_suffix(is_break).unwrap_or(line);
            self.words(line, indent, is_key, |writer, c| {
                if c == '\'' {
                    writer.put('\'');
                }
                writer.put(c);
            });
            if let Some(end) = end {
                self.break_with(end);
                if lines.peek().is_some_and(|next| !next.starts_with(is_break)) {
                    self.indent(indent);
                }
            }
        }
        self.indicator("'", false);
    }

    /// One of the unusual line breaks, which are a part of the text.
    fn break_with(&mut self, c: char) {
        self.text.push(c);
        self.column = 0;
        self.in_indent = true;
    }

    /// Writes text without line breaks, but breaks long lines at single spaces.
    fn words(&mut self, text: &str, indent: usize, is_key: bool, put: impl Fn(&mut Writer, char)) {
        let mut chars = text.chars().enumerate().peekable();
        let mut after_space = false;
        while let Some((position, c)) = chars.next() {
            let next = chars.peek().map(|(_, next)| *next);
            if c != ' ' {
                put(self, c);
                self.in_indent = false;
                after_space = false;
                continue;
            }
            let can_break = !is_key && !after_space && position > 0;
            if can_break && self.column > WIDTH && next.is_some_and(|next| next != ' ') {
                self.indent(indent);
            } else {
                self.put(' ');
            }
            after_space = true;
        }
    }

    fn double(&mut self, text: &str, indent: usize, is_key: bool) {
        self.indicator("\"", true);
        // libyaml looks for a byte order mark at the start of the text only, whatever the position.
        let escape_all = text.starts_with('\u{feff}');
        let mut chars = text.chars().enumerate().peekable();
        let mut after_space = false;
        while let Some((position, c)) = chars.next() {
            let next = chars.peek().map(|(_, next)| *next);
            if c == ' ' && !escape_all {
                let can_break = !is_key && !after_space && position > 0 && next.is_some();
                if can_break && self.column > WIDTH {
                    self.indent(indent);
                    if next == Some(' ') {
                        self.put('\\');
                    }
                } else {
                    self.put(' ');
                }
                after_space = true;
                continue;
            }
            after_space = false;
            if is_printable(c) && !is_break(c) && c != '"' && c != '\\' && !escape_all {
                self.put(c);
            } else {
                self.put_all(&escaped(c));
            }
        }
        self.indicator("\"", false);
    }

    fn literal(&mut self, text: &str, parent: usize, indent: usize) {
        self.indicator("|", true);
        if text.trim_start_matches(is_break).starts_with([' ', '\t']) {
            self.indicator(&(indent - parent).to_string(), false);
        }
        let without_last = text.strip_suffix(is_break);
        match without_last {
            None => self.indicator("-", false),
            Some(rest) if rest.is_empty() || rest.ends_with(is_break) => self.indicator("+", false),
            Some(_) => {}
        }
        self.new_line();
        self.after_space = true;
        let mut at_start = true;
        for c in text.chars() {
            if c == '\n' {
                self.new_line();
                at_start = true;
            } else if is_break(c) {
                self.break_with(c);
                at_start = true;
            } else {
                if at_start {
                    self.indent(indent);
                }
                self.put(c);
                self.in_indent = false;
                at_start = false;
            }
        }
    }
}

/// How a text has to be written so that it stays the same text.
fn style(text: &str, is_key: bool) -> Style {
    let good = analyze(text);
    let wanted = if text.contains('\n') {
        let has_content = text.len() > 1 && text.chars().any(|c| !c.is_whitespace());
        if has_content { Style::Literal } else { Style::Double }
    } else if would_change(text) {
        Style::Double
    } else {
        Style::Plain
    };
    match wanted {
        Style::Literal if is_key || !good.literal => Style::Double,
        Style::Plain if !good.plain && !good.single => Style::Double,
        Style::Plain if !good.plain => Style::Single,
        style => style,
    }
}

/// Without quotes, this text would be a number, a boolean and so on, for this or for older
/// versions of YAML.
fn would_change(text: &str) -> bool {
    let is_old_boolean = matches!(
        text,
        "y" | "Y"
            | "yes"
            | "Yes"
            | "YES"
            | "on"
            | "On"
            | "ON"
            | "n"
            | "N"
            | "no"
            | "No"
            | "NO"
            | "off"
            | "Off"
            | "OFF"
    );
    is_old_boolean || text == "<<" || is_old_time(text) || !matches!(resolve(text), Value::Text(_))
}

/// Older versions of YAML read `12:30` as a number that counts in sixties.
fn is_old_time(text: &str) -> bool {
    let text = text.strip_prefix(['-', '+']).unwrap_or(text);
    let is_digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit() || byte == b'_');
    let (text, fraction) = text.split_once('.').unwrap_or((text, ""));
    let mut parts = text.split(':');
    let first = parts.next().unwrap_or_default();
    let rest: Vec<&str> = parts.collect();
    first.starts_with(|c: char| c.is_ascii_digit())
        && is_digits(first)
        && is_digits(fraction)
        && !rest.is_empty()
        && rest.iter().all(|part| match part.as_bytes() {
            [digit] => digit.is_ascii_digit(),
            [b'0'..=b'5', digit] => digit.is_ascii_digit(),
            _ => false,
        })
}

struct Styles {
    plain: bool,
    single: bool,
    literal: bool,
}

/// Which styles can hold this text.
fn analyze(text: &str) -> Styles {
    if text.is_empty() {
        return Styles { plain: true, single: true, literal: false };
    }
    let mut indicator = text.starts_with("---") || text.starts_with("...");
    let (mut special, mut tab, mut breaks) = (false, false, false);
    let (mut space_break, mut break_space) = (false, false);
    let mut previous = None;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let blank_follows = chars.peek().is_none_or(|next| matches!(next, ' ' | '\t'));
        indicator |= match (previous, c) {
            (
                None,
                '#' | ',' | '[' | ']' | '{' | '}' | '&' | '*' | '!' | '|' | '>' | '\'' | '"' | '%'
                | '@' | '`',
            ) => true,
            (None, '?' | ':' | '-') => blank_follows,
            (Some(_), ':') => blank_follows,
            (Some(previous), '#') => matches!(previous, ' ' | '\t' | '\0') || is_break(previous),
            _ => false,
        };
        tab |= c == '\t';
        special |= c != '\t' && !is_printable(c);
        breaks |= is_break(c);
        break_space |= c == ' ' && previous.is_some_and(is_break);
        space_break |= is_break(c) && previous == Some(' ');
        previous = Some(c);
    }
    let is_blank = |c: Option<char>| c.is_some_and(|c| c == ' ' || is_break(c));
    let blank_ends = is_blank(text.chars().next()) || is_blank(text.chars().next_back());
    let single = !break_space && !space_break && !tab && !special;
    Styles { plain: single && !blank_ends && !breaks && !indicator, single, literal: !special }
}

fn is_break(c: char) -> bool {
    matches!(c, '\r' | '\n' | '\u{85}' | '\u{2028}' | '\u{2029}')
}

fn is_printable(c: char) -> bool {
    matches!(c, '\n' | ' '..='~' | '\u{a0}'..='\u{d7ff}' | '\u{e000}'..='\u{fffd}')
        && c != '\u{feff}'
}

fn escaped(c: char) -> String {
    let short = match c {
        '\0' => '0',
        '\u{7}' => 'a',
        '\u{8}' => 'b',
        '\t' => 't',
        '\n' => 'n',
        '\u{b}' => 'v',
        '\u{c}' => 'f',
        '\r' => 'r',
        '\u{1b}' => 'e',
        '"' => '"',
        '\\' => '\\',
        '\u{85}' => 'N',
        '\u{a0}' => '_',
        '\u{2028}' => 'L',
        '\u{2029}' => 'P',
        _ => {
            let mut text = String::new();
            let _ = match c as u32 {
                code @ 0..=0xff => write!(text, "\\x{code:02X}"),
                code @ 0x100..=0xffff => write!(text, "\\u{code:04X}"),
                code => write!(text, "\\U{code:08X}"),
            };
            return text;
        }
    };
    format!("\\{short}")
}

/// `a9` comes before `a10`, and letters come last.
fn natural_order(a: &str, b: &str) -> Ordering {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let Some(start) = a.iter().zip(&b).position(|(a, b)| a != b) else {
        return a.len().cmp(&b.len());
    };
    let (first_a, first_b) = (a[start], b[start]);
    let after_digit = start > 0 && a[start - 1].is_ascii_digit();
    match (first_a.is_alphabetic(), first_b.is_alphabetic()) {
        (true, true) => return first_a.cmp(&first_b),
        (true, false) if after_digit => return Ordering::Less,
        (true, false) => return Ordering::Greater,
        (false, true) if after_digit => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }
    // If the difference is behind the first digits of a number, a zero counts as a digit too.
    let is_zero = first_a == '0' || first_b == '0';
    let in_number = is_zero
        && a[..start].iter().rev().take_while(|c| c.is_ascii_digit()).any(|digit| *digit != '0');
    let number = |text: &[char]| {
        let digits: String = text.iter().take_while(|c| c.is_ascii_digit()).collect();
        let value = format!("{}{digits}", if in_number { "1" } else { "0" });
        (value.parse::<u128>().unwrap_or(u128::MAX), digits.len())
    };
    let ((value_a, length_a), (value_b, length_b)) = (number(&a[start..]), number(&b[start..]));
    value_a.cmp(&value_b).then(length_a.cmp(&length_b)).then(first_a.cmp(&first_b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_keys_with_numbers() {
        let mut keys = ["b", "a10", "a9", "a", "a-1", "A", "a1b", "a1", "1", "10", "2", "_", "a01"];
        keys.sort_by(|a, b| natural_order(a, b));
        assert_eq!(
            keys,
            ["_", "1", "2", "10", "A", "a", "a-1", "a1", "a1b", "a01", "a9", "a10", "b"]
        );
    }
}
