//! Variables such as `$NAME` and `${NAME:-default}`, quotes and escapes, as instructions other than
//! `RUN` know them. It looks like a shell, but follows BuildKit where that differs from one.

use crate::go::quote;
use regex_lite::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::iter::Peekable;
use std::str::Chars;
use wci_api::room::Room;

/// How often a `${...}` can be in another one.
const MOST_LEVELS: usize = 50;

/// The variables that an instruction can use.
#[derive(Clone, Debug, Default)]
pub struct Variables {
    /// Their values, and a number that is larger for the ones that were set later.
    all: BTreeMap<String, (usize, String)>,
    /// The next one of these numbers.
    next: usize,
}

impl Variables {
    /// Reads `NAME=value`. The last one of several with the same name counts.
    pub fn from_list(list: &[String]) -> Self {
        let mut variables = Variables::default();
        for variable in list {
            let (name, value) = variable.split_once('=').unwrap_or((variable, ""));
            variables.set(name, value);
        }
        variables
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.all.get(name).map(|(_, value)| value.as_str())
    }

    /// A variable that is set again moves to the end.
    pub fn set(&mut self, name: &str, value: &str) {
        self.all.insert(name.into(), (self.next, value.into()));
        self.next += 1;
    }

    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.all.keys().map(String::as_str)
    }

    /// The oldest one comes first.
    pub fn list(&self) -> Vec<String> {
        let mut all: Vec<_> = self.all.iter().collect();
        all.sort_unstable_by_key(|(_, (number, _))| *number);
        all.iter().map(|(name, (_, value))| format!("{name}={value}")).collect()
    }
}

/// How to read a text.
#[derive(Clone, Copy, Debug)]
pub struct Lexer<'a> {
    /// `\`, or `` ` `` with the directive `escape`.
    pub escape: char,
    pub keeps_quotes: bool,
    pub keeps_escapes: bool,
    /// Quotes are characters like all others.
    pub ignores_quotes: bool,
    /// Variables without a value stay as they are written.
    pub keeps_unset: bool,
    /// Every place that uses a variable takes room for its value. `None` if somebody trusts the
    /// text.
    pub room: Option<&'a Room>,
}

/// A text with the values of its variables.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Expanded {
    pub text: String,
    /// Its variables that have a value.
    pub used: BTreeSet<String>,
    /// Its variables that have none.
    pub unset: BTreeSet<String>,
}

impl Lexer<'_> {
    pub fn new(escape: char) -> Self {
        Lexer {
            escape,
            keeps_quotes: false,
            keeps_escapes: false,
            ignores_quotes: false,
            keeps_unset: false,
            room: None,
        }
    }

    /// Fills in the variables, and removes the quotes.
    pub fn expand(&self, text: &str, variables: &Variables) -> Result<Expanded, String> {
        let mut reader = Reader::new(*self, text, variables);
        let text = reader.read_all(text, false)?.text;
        Ok(Expanded { text, used: reader.used, unset: reader.unset })
    }

    /// Fills in the variables, and splits the result at spaces that are not in quotes.
    pub fn words(&self, text: &str, variables: &Variables) -> Result<Vec<String>, String> {
        let read = Reader::new(*self, text, variables).read_all(text, true)?;
        Ok(read.words.map(Words::finish).unwrap_or_default())
    }

    fn take(&self, bytes: usize) -> Result<(), String> {
        self.room.map_or(Ok(()), |room| room.take(bytes)).map_err(Into::into)
    }
}

struct Reader<'a> {
    lexer: Lexer<'a>,
    keeps_escapes: bool,
    /// How many `${...}` there are around this place.
    level: usize,
    rest: Peekable<Chars<'a>>,
    variables: &'a Variables,
    used: BTreeSet<String>,
    unset: BTreeSet<String>,
}

/// A text as it grows.
#[derive(Default)]
struct Read {
    text: String,
    /// The same, split at spaces, if somebody wants that.
    words: Option<Words>,
}

#[derive(Default)]
struct Words {
    done: Vec<String>,
    word: String,
}

impl Read {
    /// Adds a character that ends a word if it is a space.
    fn push(&mut self, c: char) {
        self.text.push(c);
        let Some(words) = &mut self.words else { return };
        if !c.is_whitespace() {
            words.word.push(c);
        } else if !words.word.is_empty() {
            words.done.push(std::mem::take(&mut words.word));
        }
    }

    /// Adds something that belongs to one word, even if it has spaces.
    fn push_whole(&mut self, text: &str) {
        self.text.push_str(text);
        if let Some(words) = &mut self.words {
            words.word.push_str(text);
        }
    }

    fn push_escaped(&mut self, c: char) {
        self.push_whole(c.encode_utf8(&mut [0; 4]));
    }
}

impl Words {
    fn finish(mut self) -> Vec<String> {
        if !self.word.is_empty() {
            self.done.push(self.word);
        }
        self.done
    }
}

impl<'a> Reader<'a> {
    fn new(lexer: Lexer<'a>, text: &'a str, variables: &'a Variables) -> Self {
        Reader {
            lexer,
            keeps_escapes: lexer.keeps_escapes,
            level: 0,
            rest: text.chars().peekable(),
            variables,
            used: BTreeSet::new(),
            unset: BTreeSet::new(),
        }
    }

    fn read_all(&mut self, text: &str, has_words: bool) -> Result<Read, String> {
        let words = has_words.then(Words::default);
        let read = self.until(None, words);
        // This is not about one text.
        self.lexer.room.map_or(Ok(()), Room::check)?;
        read.map_err(|error| format!("failed to process {}: {error}", quote(text)))
    }

    /// Reads until `end`, which belongs to a `${`, or everything.
    fn until(&mut self, end: Option<char>, words: Option<Words>) -> Result<Read, String> {
        let mut read = Read { text: String::new(), words };
        while let Some(&c) = self.rest.peek() {
            if end == Some(c) {
                self.rest.next();
                return Ok(read);
            }
            match c {
                '$' => {
                    let value = self.variable()?;
                    if read.words.is_some() {
                        // For words with only one letter.
                        self.lexer.take(size_of::<String>().saturating_mul(value.len()))?;
                    }
                    value.chars().for_each(|c| read.push(c));
                    continue;
                }
                '\'' | '"' if !self.lexer.ignores_quotes => {
                    let quoted =
                        if c == '"' { self.double_quotes()? } else { self.single_quotes()? };
                    read.push_whole(&quoted);
                    continue;
                }
                '<' => {
                    let start = self.redirection();
                    read.push_whole(&start);
                    continue;
                }
                _ => {}
            }
            self.rest.next();
            if c != self.lexer.escape {
                read.push(c);
                continue;
            }
            if self.keeps_escapes {
                read.push_escaped(c);
            }
            // Nothing is left of one at the end.
            if let Some(c) = self.rest.next() {
                read.push_escaped(c);
            }
        }
        match end {
            Some(end) => {
                Err(format!("unexpected end of statement while looking for matching {end}"))
            }
            None => Ok(read),
        }
    }

    fn single_quotes(&mut self) -> Result<String, String> {
        let mut text = String::new();
        let quote = self.rest.next().filter(|_| self.lexer.keeps_quotes);
        text.extend(quote);
        loop {
            match self.rest.next() {
                None => {
                    return Err("unexpected end of statement while looking for matching \
                                single-quote"
                        .into());
                }
                Some('\'') => {
                    text.extend(quote);
                    return Ok(text);
                }
                Some(c) => text.push(c),
            }
        }
    }

    fn double_quotes(&mut self) -> Result<String, String> {
        let mut text = String::new();
        let quote = self.rest.next().filter(|_| self.lexer.keeps_quotes);
        text.extend(quote);
        loop {
            let Some(&c) = self.rest.peek() else {
                return Err(
                    "unexpected end of statement while looking for matching double-quote".into()
                );
            };
            if c == '$' {
                text.push_str(&self.variable()?);
                continue;
            }
            self.rest.next();
            if c == '"' {
                text.extend(quote);
                return Ok(text);
            }
            if c != self.lexer.escape {
                text.push(c);
                continue;
            }
            if self.keeps_escapes {
                text.push(c);
            }
            let escape = self.lexer.escape;
            match self.rest.peek() {
                None => {}
                // Only these need an escape here. In front of others, it is a normal character.
                Some(&next) if next == '"' || next == '$' || next == escape => {
                    self.rest.next();
                    text.push(next);
                }
                Some(_) => text.push(c),
            }
        }
    }

    /// `$NAME` or `${...}`. A `$` in front of anything else stays.
    fn variable(&mut self) -> Result<String, String> {
        self.rest.next();
        if self.rest.peek() != Some(&'{') {
            let name = self.name();
            if name.is_empty() {
                return Ok("$".into());
            }
            return Ok(match self.value(&name) {
                None if self.lexer.keeps_unset => format!("${name}"),
                value => value.unwrap_or_default(),
            });
        }
        self.rest.next();
        match self.rest.peek() {
            None => return Err("syntax error: missing '}'".into()),
            Some('{' | '}' | ':') => return Err("syntax error: bad substitution".into()),
            Some(_) => {}
        }
        let name = self.name();
        match self.rest.next() {
            Some('}') => Ok(match self.value(&name) {
                None if self.lexer.keeps_unset => format!("${{{name}}}"),
                value => value.unwrap_or_default(),
            }),
            Some('/') => self.replaced(&name),
            Some(':') => match self.rest.next() {
                Some(operator) => self.changed(&name, true, operator),
                None => Err("syntax error: missing '}'".into()),
            },
            Some(operator) => self.changed(&name, false, operator),
            None => Err("syntax error: missing '}'".into()),
        }
    }

    /// The part after `${NAME`, such as `:-default}`. With a colon, an empty value counts as none.
    fn changed(&mut self, name: &str, has_colon: bool, operator: char) -> Result<String, String> {
        let written = format!("{}{operator}", if has_colon { ":" } else { "" });
        let unknown = || Err(format!("unsupported modifier ({written}) in substitution"));
        let has_pattern = matches!(operator, '#' | '%');
        if !matches!(operator, '+' | '-' | '?') && has_colon == has_pattern {
            return unknown();
        }
        let word = self.part('}', has_pattern, "}'")?;

        let value = self.value(name);
        if self.lexer.keeps_unset && value.is_none() {
            return Ok(format!("${{{name}{written}{word}}}"));
        }
        let exists = value.as_ref().is_some_and(|value| !(has_colon && value.is_empty()));
        match operator {
            '-' if exists => Ok(value.unwrap_or_default()),
            '-' => Ok(word),
            '+' if exists => Ok(word),
            '+' => Ok(String::new()),
            '?' if exists => Ok(value.unwrap_or_default()),
            '?' => {
                let state = if value.is_none() { "unset" } else { "empty" };
                Err(if word.is_empty() {
                    format!("{name}: is not allowed to be {state}")
                } else {
                    format!("{name}: {word}")
                })
            }
            '#' | '%' => {
                // Twice the same means the longest match.
                let longest = word.strip_prefix(operator);
                let pattern = longest.unwrap_or(&word);
                let value = value.unwrap_or_default();
                self.take_for_pattern(pattern, &value)?;
                let cut = if operator == '#' { without_start } else { without_end };
                cut(pattern, &value, longest.is_some()).map_err(|error| {
                    format!("invalid pattern ({pattern}) in substitution: {error}")
                })
            }
            _ => unknown(),
        }
    }

    /// The part after `${NAME/`: `pattern/replacement}`, or with another `/` in front for every
    /// place where it is found.
    fn replaced(&mut self, name: &str) -> Result<String, String> {
        let replaces_all = self.rest.next_if_eq(&'/').is_some();
        let pattern = self.part('/', true, "/' in ${}")?;
        let replacement = self.part('}', true, "}'")?;
        let value = self.value(name);
        if self.lexer.keeps_unset && value.is_none() {
            return Ok(format!("${{{name}/{pattern}/{replacement}}}"));
        }
        let value = value.unwrap_or_default();
        self.take_for_pattern(&pattern, &value)?;
        let regex = regex(&pattern, true, false)
            .map_err(|error| format!("invalid pattern ({pattern}) in substitution: {error}"))?;
        let places = if replaces_all { regex.find_iter(&value).count() } else { 1 };
        self.lexer.take(places.saturating_mul(replacement.len()))?;
        let replacement = regex_lite::NoExpand(&replacement);
        Ok(regex.replacen(&value, places, replacement).into_owned())
    }

    /// A pattern takes much more memory as a regular expression, and it can take time for each of
    /// its characters at each place of the value.
    fn take_for_pattern(&self, pattern: &str, value: &str) -> Result<(), String> {
        self.lexer.take(pattern.len().saturating_mul(100 + value.len()))
    }

    /// A part of `${...}` until `end`. `missing` is for the message if that never comes.
    fn part(&mut self, end: char, keeps_escapes: bool, missing: &str) -> Result<String, String> {
        if self.level == MOST_LEVELS {
            return Err("syntax error: too many levels of ${...}".into());
        }
        let before = std::mem::replace(&mut self.keeps_escapes, keeps_escapes);
        self.level += 1;
        let read = self.until(Some(end), None);
        self.level -= 1;
        self.keeps_escapes = before;
        match read {
            Ok(read) => Ok(read.text),
            Err(_) if self.rest.peek().is_none() => {
                Err(format!("syntax error: missing '{missing}"))
            }
            Err(error) => Err(error),
        }
    }

    /// Letters, digits and `_`, or only digits, or one of the special parameters such as `$?`.
    fn name(&mut self) -> String {
        let mut name = String::new();
        match self.rest.peek() {
            Some(c) if c.is_numeric() => {
                while let Some(c) = self.rest.next_if(|c| c.is_numeric()) {
                    name.push(c);
                }
            }
            Some('@' | '*' | '#' | '?' | '-' | '$' | '!') => name.extend(self.rest.next()),
            _ => {
                while let Some(c) = self.rest.next_if(|c| c.is_alphanumeric() || *c == '_') {
                    name.push(c);
                }
            }
        }
        name
    }

    /// `<`, or `<<` with the spaces after it, so that these do not take a here-document's name off.
    fn redirection(&mut self) -> String {
        let mut text: String = self.rest.next().into_iter().collect();
        if self.rest.next_if_eq(&'<').is_some() {
            text.push('<');
            while let Some(c) = self.rest.next_if(|c| matches!(c, '\t' | '\r' | ' ')) {
                text.push(c);
            }
        }
        text
    }

    fn value(&mut self, name: &str) -> Option<String> {
        let value = self.variables.get(name);
        let names = if value.is_some() { &mut self.used } else { &mut self.unset };
        names.insert(name.into());
        self.lexer.room.map_or_else(|| value.map(Into::into), |room| room.value(value))
    }
}

/// Turns a shell's pattern into a regular expression. It knows `*` and `?`, but no `[...]`.
fn regex(pattern: &str, is_longest: bool, at_start: bool) -> Result<Regex, String> {
    let mut regex = String::from(if at_start { "^" } else { "" });
    let mut rest = pattern.chars().peekable();
    while let Some(c) = rest.next() {
        match c {
            '*' => regex.push_str(if is_longest { ".*" } else { ".*?" }),
            '?' => regex.push('.'),
            '\\' => match rest.next() {
                // These are escaped because of the `${...}` around them.
                Some(c @ ('}' | '/')) => regex.push_str(&regex_lite::escape(&c.to_string())),
                Some(c @ ('*' | '?' | '\\')) => regex.extend(['\\', c]),
                Some(c) => return Err(format!("invalid escape '\\{c}'")),
                None => return Err("invalid escape '\\'".into()),
            },
            c => regex.push_str(&regex_lite::escape(&c.to_string())),
        }
    }
    Regex::new(&regex).map_err(|error| error.to_string())
}

fn without_start(pattern: &str, value: &str, is_longest: bool) -> Result<String, String> {
    let regex = regex(pattern, is_longest, true)?;
    let end = regex.find(value).map_or(0, |found| found.end());
    Ok(value[end..].into())
}

/// Regular expressions look for the first place, not for the last one. So both are reversed.
fn without_end(pattern: &str, value: &str, is_longest: bool) -> Result<String, String> {
    let value: String = value.chars().rev().collect();
    let rest = without_start(&reversed(pattern), &value, is_longest)?;
    Ok(rest.chars().rev().collect())
}

/// Leaves an escape in front of its character: `a\*c` becomes `c\*a`.
fn reversed(pattern: &str) -> String {
    let mut parts = Vec::new();
    let mut rest = pattern.chars().peekable();
    while let Some(c) = rest.next() {
        let escaped = if c == '\\' { rest.next() } else { None };
        parts.push((c, escaped));
    }
    parts.iter().rev().flat_map(|(c, escaped)| [Some(*c), *escaped]).flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expand(text: &str, variables: &[(&str, &str)]) -> Result<String, String> {
        let list: Vec<String> = variables.iter().map(|(n, v)| format!("{n}={v}")).collect();
        Lexer::new('\\').expand(text, &Variables::from_list(&list)).map(|expanded| expanded.text)
    }

    #[test]
    fn fills_in_variables() {
        let variables = [("PWD", "/home"), ("NULL", ""), ("F", "a.tar.gz"), ("한", "글")];
        for (text, expanded) in [
            ("he$PWD.", "he/home."),
            (r"he\$PWD", "he$PWD"),
            (r"he\\$PWD", r"he\/home"),
            (r#""he'$PWD'""#, "he'/home'"),
            ("'$PWD'", "$PWD"),
            ("${X:-000}xx", "000xx"),
            ("${NULL:-x}${NULL-y}", "x"),
            ("${X:-${Y:-$PWD}}", "/home"),
            ("${PWD:+set}${X:+set}", "set"),
            ("$1x$@$한", "x글"),
            ("$.", "$."),
            ("${F%.*} ${F%%.*} ${F#*.} ${F##*.}", "a.tar a tar.gz gz"),
            ("${F/a/b} ${F//a/b} ${PWD/\\//}", "b.tar.gz b.tbr.gz home"),
            (r#"a\ b "c\d" 'e\f'"#, r"a b c\d e\f"),
            ("end\\", "end"),
        ] {
            assert_eq!(expand(text, &variables), Ok(expanded.into()), "{text}");
        }
    }

    #[test]
    fn says_what_is_wrong() {
        for (text, message) in [
            ("${X", "syntax error: missing '}'"),
            ("${}", "syntax error: bad substitution"),
            ("${X:?}", "X: is not allowed to be unset"),
            ("${E:?}", "E: is not allowed to be empty"),
            ("${X?say why}", "X: say why"),
            ("${X:=1}", "unsupported modifier (:=) in substitution"),
            ("${X:#1}", "unsupported modifier (:#) in substitution"),
            ("${X=1}", "unsupported modifier (=) in substitution"),
            ("${X:-1", "syntax error: missing '}'"),
            ("${X/a}", "syntax error: missing '/' in ${}"),
            (r"${E#\x}", r"invalid pattern (\x) in substitution: invalid escape '\x'"),
            ("'a", "unexpected end of statement while looking for matching single-quote"),
            ("\"a", "unexpected end of statement while looking for matching double-quote"),
        ] {
            let complete = format!("failed to process {}: {message}", quote(text));
            assert_eq!(expand(text, &[("E", "")]), Err(complete));
        }
    }

    #[test]
    fn splits_words_after_filling_in() {
        let variables = Variables::from_list(&["S=a  b".into()]);
        let words = |text| Lexer::new('\\').words(text, &variables).unwrap();
        assert_eq!(words(r#"x$S "$S" y\ z"#), ["xa", "b", "a  b", "y z"]);
        assert_eq!(words("8${X:-0}80"), ["8080"]);
        assert_eq!(words("  "), [""; 0]);
    }

    #[test]
    fn knows_what_a_text_uses() {
        let variables = Variables::from_list(&["A=1".into(), "A=2".into()]);
        let lexer = Lexer { keeps_unset: true, keeps_quotes: true, ..Lexer::new('\\') };
        let expanded = lexer.expand("'$A' \"$A\" $B ${B} ${B:-x}", &variables).unwrap();
        assert_eq!(expanded.text, "'$A' \"2\" $B ${B} ${B:-x}");
        assert_eq!(expanded.used, BTreeSet::from(["A".into()]));
        assert_eq!(expanded.unset, BTreeSet::from(["B".into()]));
    }

    #[test]
    fn a_variable_that_is_set_again_moves_to_the_end() {
        let mut variables = Variables::from_list(&["A=1".into(), "B=2".into()]);
        variables.set("A", "3");
        assert_eq!(variables.list(), ["B=2", "A=3"]);
    }
}
