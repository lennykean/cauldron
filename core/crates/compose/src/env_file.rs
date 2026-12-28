//! Files with variables: `.env`, and what `env_file` names.

use crate::problem::{MOST_PROBLEMS, Problem, Result};
use crate::room::Room;
use crate::template::{Failure, Lookup, substitute};
use crate::value::{Point, Span};
use std::collections::BTreeMap;

pub type Variables = BTreeMap<String, String>;

/// About how much memory they need, in bytes.
pub fn size(variables: &Variables) -> usize {
    variables.iter().map(|(name, value)| 100 + name.len() + value.len()).sum()
}

/// Adds the variables of a file. Values may use the variables of `lookup`, and those that `found`
/// has already. The warnings are about variables that do not exist.
pub fn read(
    text: &str,
    file: u32,
    room: &Room,
    lookup: Lookup,
    found: &mut Variables,
    warnings: &mut Vec<Problem>,
) -> Result<()> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut reader =
        Reader { text, position: 0, statement: 0, line: 1, file, room, lookup, found, warnings };
    while reader.go_to_statement() {
        reader.statement()?;
    }
    Ok(())
}

/// Adds the variables of a file whose values stand for themselves: `format: raw`, which is also
/// how `docker run --env-file` reads files.
pub fn read_raw(text: &str, file: u32, lookup: Lookup, found: &mut Variables) -> Result<()> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    for (index, line) in text.lines().enumerate() {
        let line = line.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let place = Span { file, ..line_span(index as u32 + 1, line.chars().count() as u32) };
        let (key, value) = match line.split_once('=') {
            Some((key, value)) => (key, Some(value)),
            None => (line, None),
        };
        if key.is_empty() {
            let message = format!("no variable name on line '{line}'");
            return Err(Problem::error(message).at(place).into());
        }
        if key.contains(char::is_whitespace) {
            let message = format!("variable '{key}' contains whitespaces");
            return Err(Problem::error(message).at(place).into());
        }
        if let Some(value) = value.map(String::from).or_else(|| lookup(key)) {
            found.insert(key.into(), value);
        }
    }
    Ok(())
}

fn line_span(line: u32, length: u32) -> Span {
    let point = |column| Point { line, column };
    Span { file: 0, start: point(1), end: point(length + 1) }
}

struct Reader<'a> {
    text: &'a str,
    position: usize,
    /// Where the current statement starts, and the number of that line.
    statement: usize,
    line: u32,
    file: u32,
    room: &'a Room,
    lookup: Lookup<'a>,
    found: &'a mut Variables,
    warnings: &'a mut Vec<Problem>,
}

/// White space that does not end a line.
fn is_space(c: char) -> bool {
    matches!(c, '\t' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{85}' | '\u{a0}')
}

impl<'a> Reader<'a> {
    fn rest(&self) -> &'a str {
        &self.text[self.position..]
    }

    fn skip(&mut self, skipped: impl Fn(char) -> bool) {
        self.position = self.text.len() - self.rest().trim_start_matches(skipped).len();
    }

    /// Goes behind empty lines and comments. False at the end of the file.
    fn go_to_statement(&mut self) -> bool {
        loop {
            self.skip(char::is_whitespace);
            if !self.rest().starts_with('#') {
                break;
            }
            self.skip(|c| c != '\n');
        }
        self.line = self.line_at(self.position);
        self.statement = self.position;
        !self.rest().is_empty()
    }

    /// The number of the line of a position in the current statement, or behind it.
    fn line_at(&self, position: usize) -> u32 {
        self.line + self.text[self.statement..position].matches('\n').count() as u32
    }

    /// The whole line around a position.
    fn line(&self, position: usize) -> Span {
        let start = self.text[..position].rfind('\n').map_or(0, |end| end + 1);
        let line = self.line_at(position);
        let text = self.text[start..].lines().next().unwrap_or_default();
        Span { file: self.file, ..line_span(line, text.chars().count() as u32) }
    }

    fn problem(&self, message: impl Into<String>, position: usize) -> Problem {
        Problem::error(message).at(self.line(position))
    }

    /// `NAME=value`, `NAME: value`, or only `NAME` for a variable that already has a value.
    fn statement(&mut self) -> Result<()> {
        if let Some(rest) = self.rest().strip_prefix("export")
            && rest.starts_with(char::is_whitespace)
        {
            self.position += "export".len();
            self.skip(is_space);
        }
        let start = self.position;
        let mut end = None;
        for (index, c) in self.rest().char_indices() {
            match c {
                '=' | ':' | '\n' => {
                    end = Some((index, c));
                    break;
                }
                '_' | '.' | '-' | '[' | ']' => {}
                _ if is_space(c) || c.is_alphanumeric() => {}
                _ => {
                    let line = self.rest().lines().next().unwrap_or_default();
                    let c = c.to_string();
                    let message = format!("unexpected character {c:?} in variable name {line:?}");
                    return Err(self.problem(message, start).into());
                }
            }
        }
        let (length, separator) = end.unwrap_or((self.rest().len(), '\n'));
        let key = self.rest()[..length].trim_end().to_string();
        self.position = (start + length + 1).min(self.text.len());
        self.skip(is_space);
        if key.is_empty() {
            return Err(self.problem("key cannot be empty", start).into());
        }
        if key.contains(' ') {
            return Err(self.problem("key cannot contain a space", start).into());
        }
        let value = if separator == '\n' { (self.lookup)(&key) } else { Some(self.value()?) };
        if let Some(value) = value {
            self.found.insert(key, value);
        }
        Ok(())
    }

    fn value(&mut self) -> Result<String> {
        let start = self.position;
        let quote = self.rest().chars().next().filter(|c| matches!(c, '"' | '\''));
        let Some(quote) = quote else {
            let line = self.rest().split('\n').next().unwrap_or_default();
            self.position += line.len();
            let value = line.split(" #").next().unwrap_or_default().trim_end();
            return self.expand(value, start);
        };
        let mut value = String::new();
        let mut escaped = false;
        for (index, c) in self.rest().char_indices().skip(1) {
            if c == quote && !escaped {
                self.position += index + 1;
                return match quote {
                    '"' => self.expand(&unescape(&value), start),
                    _ => Ok(value),
                };
            }
            if c == '\\' && !escaped {
                escaped = true;
                continue;
            }
            if escaped && c != quote {
                value.push('\\');
            }
            escaped = false;
            value.push(c);
        }
        let line = self.rest().split('\n').next().unwrap_or_default();
        Err(self.problem(format!("unterminated quoted value {line}"), start).into())
    }

    /// Variables around the project win over those in the same file.
    fn expand(&mut self, value: &str, position: usize) -> Result<String> {
        let mut missing = Vec::new();
        let own = |name: &str| self.room.value(self.found.get(name));
        let lookup = |name: &str| (self.lookup)(name).or_else(|| own(name));
        let result = substitute(value, &lookup, &mut missing);
        let place = self.line(position);
        let most = MOST_PROBLEMS.saturating_sub(self.warnings.len());
        self.warnings.extend(missing.iter().take(most).map(|name| not_set(name).at(place)));
        self.room.check().map_err(|message| self.problem(message, position))?;
        result.map_err(|failure| self.problem(failure.message(value), position).into())
    }
}

pub fn not_set(variable: &str) -> Problem {
    Problem::warning(format!("The {variable:?} variable is not set. Defaulting to a blank string."))
}

/// The variable that is missing if a problem says so.
pub fn unset_variable(message: &str) -> Option<&str> {
    let after = |start: &str, end: &str| Some(message.strip_prefix(start)?.split_once(end)?.0);
    after("The \"", "\" variable is not set").or_else(|| {
        let start = message.find(REQUIRED)? + REQUIRED.len();
        Some(message[start..].split_once(MISSING)?.0)
    })
}

impl Failure {
    fn message(&self, template: &str) -> String {
        match self {
            Failure::Invalid => format!("Invalid template: {template:?}"),
            Failure::Required { variable, reason } => required(variable, reason),
        }
    }
}

const REQUIRED: &str = "required variable ";
const MISSING: &str = " is missing a value";

pub fn required(variable: &str, reason: &str) -> String {
    let reason = if reason.is_empty() { "".into() } else { format!(": {reason}") };
    format!("{REQUIRED}{variable}{MISSING}{reason}")
}

/// The other way around: which variable a message is about.
pub fn required_variable(message: &str) -> Option<&str> {
    let (_, rest) = message.split_once(REQUIRED)?;
    rest.split_once(MISSING).map(|(variable, _)| variable)
}

/// What a backslash means between double quotes.
fn unescape(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('\\') {
        result.push_str(&rest[..start]);
        rest = &rest[start..];
        let digits: String =
            rest.chars().skip(2).take(3).take_while(|c| c.is_ascii_digit()).collect();
        let (value, length) = match rest.chars().nth(1) {
            Some('a') => ('\u{7}', 2),
            Some('b') => ('\u{8}', 2),
            Some('f') => ('\u{c}', 2),
            Some('n') => ('\n', 2),
            Some('r') => ('\r', 2),
            Some('t') => ('\t', 2),
            Some('v') => ('\u{b}', 2),
            Some('"') => ('"', 2),
            Some('\\') => ('\\', 2),
            // This stays a dollar sign when variables get their values.
            Some('$') => {
                result.push('$');
                ('$', 2)
            }
            Some('0') if digits.len() == 3 && octal(&digits).is_some() => {
                (octal(&digits).unwrap_or_default(), 5)
            }
            _ => ('\\', 1),
        };
        result.push(value);
        rest = &rest[length..];
    }
    result + rest
}

fn octal(digits: &str) -> Option<char> {
    u8::from_str_radix(digits, 8).ok().map(char::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::room::room;

    fn all(text: &str) -> Vec<(String, String)> {
        let mut found = Variables::new();
        let lookup = |name: &str| (name == "OUTSIDE").then(|| "out".to_string());
        read(text, 1, &room(), &lookup, &mut found, &mut Vec::new()).unwrap();
        found.into_iter().collect()
    }

    fn pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect()
    }

    #[test]
    fn says_which_variable_is_missing() {
        for (message, variable) in [
            (not_set("A").message, Some("A")),
            (required("B", ""), Some("B")),
            (format!("services.web.image: {}", required("C", "set it")), Some("C")),
            ("invalid project name".into(), None),
        ] {
            assert_eq!(unset_variable(&message), variable, "{message}");
        }
    }

    #[test]
    fn reads_variables() {
        let text = "\u{feff}# comment\nA=1\n  B = two words # comment\nC: yaml\nexport D=x#y\n\n\
            E='single $A # no'\nF=\"double ${A} \\\"q\\\" \\n \\$A \\x\" # comment\nG=${B}${NONE:-n}\n\
            OUTSIDE\nMISSING\nH=\nI=\"two\nlines\"\nJ=\\n\nK=$OUTSIDE\nL";
        let expected = pairs(&[
            ("A", "1"),
            ("B", "two words"),
            ("C", "yaml"),
            ("D", "x#y"),
            ("E", "single $A # no"),
            ("F", "double 1 \"q\" \n $A \\x"),
            ("G", "two wordsn"),
            ("H", ""),
            ("I", "two\nlines"),
            ("J", "\\n"),
            ("K", "out"),
            ("OUTSIDE", "out"),
        ]);
        assert_eq!(all(text), expected);
    }

    #[test]
    fn names_the_line_of_a_problem() {
        let cases = [
            ("A=1\nB$=2", 2, "unexpected character \"$\" in variable name \"B$=2\""),
            ("A B=1", 1, "key cannot contain a space"),
            ("\n=1", 2, "key cannot be empty"),
            ("A=1\n\nB='x\ny", 3, "unterminated quoted value 'x"),
            ("A=${B:?set it}", 1, "required variable B is missing a value: set it"),
        ];
        for (text, line, message) in cases {
            let (room, mut found) = (room(), Variables::new());
            let error = read(text, 1, &room, &|_| None, &mut found, &mut Vec::new()).unwrap_err();
            assert_eq!(error.0[0].message, message);
            assert_eq!(error.0[0].span.unwrap().start.line, line, "{text}");
        }
    }

    #[test]
    fn reads_raw_files() {
        let mut found = Variables::new();
        let lookup = |name: &str| (name == "OUTSIDE").then(|| "out".to_string());
        read_raw("# c\nA='x' # y\n  B=$A\nOUTSIDE\nNONE\n", 1, &lookup, &mut found).unwrap();
        let expected = pairs(&[("A", "'x' # y"), ("B", "$A"), ("OUTSIDE", "out")]);
        assert_eq!(found.into_iter().collect::<Vec<_>>(), expected);
        assert!(read_raw("A B=1", 1, &lookup, &mut Variables::new()).is_err());
    }
}
