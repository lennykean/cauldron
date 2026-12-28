//! Go's template language (`text/template`), as people use it with `--format`.
//!
//! The messages are Go's, with the position and the part of the template that failed, because the
//! `docker` command shows them.

use super::print::{printf, quote};
use super::value::{List, Map, Value};
use std::cell::RefCell;
use std::fmt::Write;
use std::rc::Rc;

pub struct Template {
    text: Rc<str>,
    body: Vec<Node>,
    /// From `define` and `block`.
    named: Vec<(String, Vec<Node>)>,
}

/// How functions of Docker's client behave.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Functions {
    #[default]
    Normal,
    /// For the titles of a table, which `upper`, `json` and others leave alone.
    Titles,
}

#[derive(Clone, Copy, Default)]
pub struct Options<'a> {
    pub functions: Functions,
    /// A key that a map does not have is an error. Otherwise it prints as `<no value>`.
    pub strict: bool,
    /// Collects the names of the fields that are read from objects.
    pub seen: Option<&'a RefCell<Vec<String>>>,
}

enum Node {
    Text(String),
    Action(Pipe),
    If { pipe: Pipe, then: Vec<Node>, otherwise: Vec<Node> },
    With { pipe: Pipe, then: Vec<Node>, otherwise: Vec<Node> },
    Range { pipe: Pipe, body: Vec<Node>, otherwise: Vec<Node> },
    Break,
    Continue,
    Call { name: String, pipe: Option<Pipe>, at: usize },
}

#[derive(Clone)]
struct Pipe {
    at: usize,
    /// Variables with their `$`.
    variables: Vec<String>,
    assign: bool,
    commands: Vec<Command>,
}

#[derive(Clone)]
struct Command {
    at: usize,
    words: Vec<Word>,
}

#[derive(Clone)]
struct Word {
    at: usize,
    kind: WordKind,
}

#[derive(Clone)]
enum WordKind {
    Dot,
    Nil,
    Bool(bool),
    Text {
        source: String,
        value: String,
    },
    Number {
        source: String,
        value: Value,
    },
    /// `.State.Status`
    Field(Vec<String>),
    /// `$x.Name`, with the name of the variable first.
    Variable(Vec<String>),
    Function(String),
    Pipe(Pipe),
    /// `(index .Config 0).Name`
    Chain(Box<Word>, Vec<String>),
}

const FUNCTIONS: &[&str] = &[
    "and", "call", "eq", "ge", "gt", "html", "index", "js", "join", "json", "le", "len", "lower",
    "lt", "ne", "not", "or", "pad", "print", "printf", "println", "slice", "split", "title",
    "truncate", "upper", "urlquery",
];

// --- Tokens

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    End,
    Error,
    Text,
    LeftDelimiter,
    RightDelimiter,
    Space,
    Identifier,
    Field,
    Variable,
    Dot,
    Nil,
    Bool,
    Number,
    Char,
    String,
    RawString,
    Pipe,
    LeftParen,
    RightParen,
    Declare,
    Assign,
    Comma,
    Keyword,
}

#[derive(Clone, Debug)]
struct Token {
    kind: Kind,
    at: usize,
    line: usize,
    text: String,
}

impl Token {
    fn shown(&self) -> String {
        match self.kind {
            Kind::End => "EOF".into(),
            Kind::Error => self.text.clone(),
            Kind::Keyword | Kind::Dot | Kind::Nil => format!("<{}>", self.text),
            _ if self.text.len() > 10 => {
                format!("{}...", quote(&self.text.chars().take(10).collect::<String>()))
            }
            _ => quote(&self.text),
        }
    }
}

const KEYWORDS: &[&str] =
    &["block", "break", "continue", "define", "else", "end", "if", "range", "template", "with"];

fn tokens(text: &str) -> Vec<Token> {
    let mut lexer = Lexer { text, at: 0, start: 0, line: 1, tokens: Vec::new() };
    lexer.run();
    lexer.tokens
}

struct Lexer<'a> {
    text: &'a str,
    at: usize,
    start: usize,
    line: usize,
    tokens: Vec<Token>,
}

impl Lexer<'_> {
    fn rest(&self) -> &str {
        &self.text[self.at..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn next(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.at += c.len_utf8();
        Some(c)
    }

    fn emit(&mut self, kind: Kind) {
        let text = self.text[self.start..self.at].to_owned();
        let line = self.line;
        self.line += text.matches('\n').count();
        self.tokens.push(Token { kind, at: self.start, line, text });
        self.start = self.at;
    }

    fn ignore(&mut self) {
        self.line += self.text[self.start..self.at].matches('\n').count();
        self.start = self.at;
    }

    fn error(&mut self, message: String) {
        let line = self.line + self.text[self.start..self.at].matches('\n').count();
        self.tokens.push(Token { kind: Kind::Error, at: self.start, line, text: message });
    }

    fn run(&mut self) {
        loop {
            let Some(length) = self.rest().find("{{") else {
                self.at = self.text.len();
                if self.at > self.start {
                    self.emit(Kind::Text);
                }
                return self.emit(Kind::End);
            };
            let action = self.at + length;
            // `{{- ` takes the spaces before it away.
            let trims = is_trim_before(&self.text[action + 2..]);
            self.at = if trims {
                self.start + self.text[self.start..action].trim_end_matches(is_space).len()
            } else {
                action
            };
            if self.at > self.start {
                self.emit(Kind::Text);
            }
            self.at = action;
            self.ignore();
            self.at += 2;
            let after = if trims { 2 } else { 0 };
            if self.text[self.at + after..].starts_with("/*") {
                self.at += after;
                if !self.comment() {
                    return;
                }
                continue;
            }
            self.emit(Kind::LeftDelimiter);
            self.at += after;
            self.ignore();
            if !self.action() {
                return;
            }
        }
    }

    fn comment(&mut self) -> bool {
        self.ignore();
        let Some(length) = self.rest().find("*/") else {
            self.error("unclosed comment".into());
            return false;
        };
        self.at += length + 2;
        let Some((trims, length)) = right_delimiter(self.rest()) else {
            self.error("comment ends before closing delimiter".into());
            return false;
        };
        self.at += length;
        if trims {
            self.skip_spaces();
        }
        self.ignore();
        true
    }

    fn skip_spaces(&mut self) {
        self.at += self.rest().len() - self.rest().trim_start_matches(is_space).len();
    }

    /// Everything between `{{` and `}}`. Returns `false` after an error.
    fn action(&mut self) -> bool {
        let mut parens = 0;
        loop {
            if let Some((trims, length)) = right_delimiter(self.rest()) {
                if parens > 0 {
                    self.error("unclosed left paren".into());
                    return false;
                }
                if trims {
                    self.at += 2;
                    self.ignore();
                }
                self.at += length - if trims { 2 } else { 0 };
                self.emit(Kind::RightDelimiter);
                if trims {
                    self.skip_spaces();
                    self.ignore();
                }
                return true;
            }
            let Some(c) = self.next() else {
                self.error("unclosed action".into());
                return false;
            };
            match c {
                c if is_space(c) => {
                    while let Some(c) = self.peek().filter(|c| is_space(*c)) {
                        // The minus of ` -}}` needs its space.
                        if c == ' ' && right_delimiter(&self.rest()[1..]).is_some_and(|(t, _)| t) {
                            self.at += 1;
                            break;
                        }
                        self.at += 1;
                    }
                    if right_delimiter(&self.text[self.at - 1..]).is_some_and(|(trims, _)| trims) {
                        self.at -= 1;
                        if self.at == self.start {
                            continue;
                        }
                    }
                    self.emit(Kind::Space);
                }
                '=' => self.emit(Kind::Assign),
                ':' => {
                    if self.next() != Some('=') {
                        self.error("expected :=".into());
                        return false;
                    }
                    self.emit(Kind::Declare);
                }
                '|' => self.emit(Kind::Pipe),
                ',' => self.emit(Kind::Comma),
                '"' => {
                    if !self.quoted('"') {
                        self.error("unterminated quoted string".into());
                        return false;
                    }
                    self.emit(Kind::String);
                }
                '`' => {
                    let Some(length) = self.rest().find('`') else {
                        self.error("unterminated raw quoted string".into());
                        return false;
                    };
                    self.at += length + 1;
                    self.emit(Kind::RawString);
                }
                '\'' => {
                    if !self.quoted('\'') {
                        self.error("unterminated character constant".into());
                        return false;
                    }
                    self.emit(Kind::Char);
                }
                '$' | '.' if c == '$' || !self.peek().is_some_and(|c| c.is_ascii_digit()) => {
                    self.word();
                    let kind = match c {
                        '$' => Kind::Variable,
                        _ if self.at - self.start == 1 => Kind::Dot,
                        _ => Kind::Field,
                    };
                    if !self.ends_word() {
                        return self.bad_character();
                    }
                    self.emit(kind);
                }
                '+' | '-' | '.' | '0'..='9' => {
                    let more = |c: char| c.is_ascii_alphanumeric() || "+-._".contains(c);
                    let mut previous = c;
                    while let Some(c) = self.peek().filter(|c| more(*c)) {
                        if "+-".contains(c) && !"eEpP".contains(previous) {
                            break;
                        }
                        previous = c;
                        self.at += 1;
                    }
                    let source = &self.text[self.start..self.at];
                    if parse_number(source).is_none() || !self.ends_word() {
                        let message = format!("bad number syntax: {}", quote(source));
                        self.error(message);
                        return false;
                    }
                    self.emit(Kind::Number);
                }
                c if is_letter(c) => {
                    self.word();
                    if !self.ends_word() {
                        return self.bad_character();
                    }
                    let kind = match &self.text[self.start..self.at] {
                        "nil" => Kind::Nil,
                        "true" | "false" => Kind::Bool,
                        word if KEYWORDS.contains(&word) => Kind::Keyword,
                        _ => Kind::Identifier,
                    };
                    self.emit(kind);
                }
                '(' => {
                    parens += 1;
                    self.emit(Kind::LeftParen);
                }
                ')' => {
                    parens -= 1;
                    if parens < 0 {
                        self.error("unexpected right paren".into());
                        return false;
                    }
                    self.emit(Kind::RightParen);
                }
                c if c.is_ascii_graphic() => self.emit(Kind::Char),
                c => {
                    self.error(format!("unrecognized character in action: {}", code_point(c)));
                    return false;
                }
            }
        }
    }

    fn word(&mut self) {
        while self.peek().is_some_and(is_letter) {
            self.next();
        }
    }

    fn ends_word(&self) -> bool {
        match self.peek() {
            None => true,
            Some(c) => is_space(c) || ".,|:)(".contains(c) || self.rest().starts_with("}}"),
        }
    }

    fn bad_character(&mut self) -> bool {
        let c = self.next().unwrap_or(' ');
        self.error(format!("bad character {}", code_point(c)));
        false
    }

    /// Moves behind the end of a text in quotes. A line break ends it with an error.
    fn quoted(&mut self, quote: char) -> bool {
        loop {
            match self.next() {
                Some('\\') if self.peek().is_some_and(|c| c != '\n') => {
                    self.next();
                }
                Some(c) if c == quote => return true,
                None | Some('\n' | '\\') => return false,
                Some(_) => {}
            }
        }
    }
}

fn is_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

fn is_letter(c: char) -> bool {
    c == '_' || c.is_alphanumeric()
}

fn code_point(c: char) -> String {
    if c.is_control() { format!("U+{:04X}", c as u32) } else { format!("U+{:04X} '{c}'", c as u32) }
}

fn is_trim_before(action: &str) -> bool {
    let mut chars = action.chars();
    chars.next() == Some('-') && chars.next().is_some_and(is_space)
}

/// Whether the action ends here, if that takes away the spaces behind it, and the length.
fn right_delimiter(rest: &str) -> Option<(bool, usize)> {
    if rest.starts_with("}}") {
        return Some((false, 2));
    }
    let trims = rest.starts_with(is_space) && rest[1..].starts_with("-}}");
    trims.then_some((true, 4))
}

fn parse_number(source: &str) -> Option<Value> {
    let (sign, digits) = match source.strip_prefix(['+', '-']) {
        Some(digits) => (&source[..1], digits),
        None => ("", source),
    };
    let lower = digits.to_ascii_lowercase().replace('_', "");
    let radix = |prefix: &str, radix| {
        let digits = lower.strip_prefix(prefix)?;
        i64::from_str_radix(&format!("{sign}{digits}"), radix).ok()
    };
    if let Some(number) = radix("0x", 16).or(radix("0b", 2)).or(radix("0o", 8)) {
        return Some(Value::Int(number));
    }
    if !lower.starts_with(|c: char| c.is_ascii_digit() || c == '.') {
        return None;
    }
    if lower.len() > 1
        && lower.starts_with('0')
        && let Some(number) = radix("0", 8)
    {
        return Some(Value::Int(number));
    }
    if let Ok(number) = format!("{sign}{lower}").parse() {
        return Some(Value::Int(number));
    }
    let number: f64 = format!("{sign}{lower}").parse().ok()?;
    // Go accepts 1e3 where an integer is wanted.
    if number.fract() == 0.0 && number.abs() < 9e15 && !lower.contains('.') {
        return Some(Value::Int(number as i64));
    }
    Some(Value::Float(number))
}

/// The text that `"..."` or `'...'` stands for.
fn unquote(source: &str) -> Option<String> {
    let inner = &source[1..source.len() - 1];
    let mut out = Vec::new();
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.extend(c.encode_utf8(&mut [0; 4]).bytes());
            continue;
        }
        let digits = |chars: &mut std::str::Chars, count: usize, radix: u32| {
            let text: String = chars.take(count).collect();
            (text.len() == count).then(|| u32::from_str_radix(&text, radix).ok()).flatten()
        };
        let c = match chars.next()? {
            'a' => '\u{7}',
            'b' => '\u{8}',
            'f' => '\u{c}',
            'n' => '\n',
            'r' => '\r',
            't' => '\t',
            'v' => '\u{b}',
            c @ ('\\' | '\'' | '"') => c,
            'x' => {
                out.push(digits(&mut chars, 2, 16)? as u8);
                continue;
            }
            'u' => char::from_u32(digits(&mut chars, 4, 16)?)?,
            'U' => char::from_u32(digits(&mut chars, 8, 16)?)?,
            c @ '0'..='7' => {
                let rest = digits(&mut chars, 2, 8)?;
                out.push(u8::try_from(c.to_digit(8)? * 64 + rest).ok()?);
                continue;
            }
            _ => return None,
        };
        out.extend(c.encode_utf8(&mut [0; 4]).bytes());
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

// --- The parser

type Parsed<T> = Result<T, String>;

struct Parser {
    tokens: Vec<Token>,
    next: usize,
    /// The line of the last token, for messages.
    line: usize,
    /// Where the current action began.
    action_line: usize,
    variables: Vec<String>,
    named: Vec<(String, Vec<Node>)>,
    ranges: usize,
}

/// How a list of nodes ended.
#[derive(PartialEq, Eq, Clone, Copy)]
enum Stop {
    End,
    Else,
    File,
}

impl Template {
    pub fn parse(text: &str) -> Parsed<Template> {
        let mut parser = Parser {
            tokens: tokens(text),
            next: 0,
            line: 1,
            action_line: 0,
            variables: vec!["$".into()],
            named: Vec::new(),
            ranges: 0,
        };
        let body = parser.file()?;
        Ok(Template { text: text.into(), body, named: parser.named })
    }

    /// Writes to `out` until the end or the first error.
    pub fn run(&self, data: &Value, options: Options, out: &mut String) -> Result<(), String> {
        let mut run = Run {
            template: self,
            options,
            variables: vec![("$".into(), data.clone())],
            out,
            name: String::new(),
            depth: 0,
        };
        run.nodes(&self.body, data).map(|_| ())
    }
}

impl Parser {
    fn token(&mut self) -> Token {
        let token = self.tokens[self.next.min(self.tokens.len() - 1)].clone();
        self.next += 1;
        self.line = token.line;
        token
    }

    fn back(&mut self) {
        self.next -= 1;
    }

    fn token_non_space(&mut self) -> Token {
        loop {
            let token = self.token();
            if token.kind != Kind::Space {
                return token;
            }
        }
    }

    fn peek(&mut self) -> Token {
        let token = self.token();
        self.back();
        token
    }

    fn peek_non_space(&mut self) -> Token {
        let token = self.token_non_space();
        self.back();
        token
    }

    fn fail<T>(&self, message: impl std::fmt::Display) -> Parsed<T> {
        Err(format!("template: :{}: {message}", self.line))
    }

    fn unexpected<T>(&self, token: &Token, context: &str) -> Parsed<T> {
        if token.kind != Kind::Error {
            return self.fail(format!("unexpected {} in {context}", token.shown()));
        }
        let mut extra = String::new();
        if self.action_line != 0 && self.action_line != token.line {
            extra = format!(" in action started at :{}", self.action_line);
            if token.text.ends_with(" action") {
                extra = extra[" in action".len()..].into();
            }
        }
        self.fail(format!("{}{extra}", token.text))
    }

    fn expect(&mut self, kind: Kind, context: &str) -> Parsed<Token> {
        let token = self.token_non_space();
        if token.kind != kind { self.unexpected(&token, context) } else { Ok(token) }
    }

    fn file(&mut self) -> Parsed<Vec<Node>> {
        match self.nodes()? {
            (nodes, Stop::File) => Ok(nodes),
            (_, Stop::End) => self.fail("unexpected {{end}}"),
            (_, Stop::Else) => self.fail("unexpected {{else}}"),
        }
    }

    /// Nodes until the end of the text, `{{end}}` or `{{else`.
    fn nodes(&mut self) -> Parsed<(Vec<Node>, Stop)> {
        let mut nodes = Vec::new();
        loop {
            let token = self.token();
            match token.kind {
                Kind::End => return Ok((nodes, Stop::File)),
                Kind::Text => nodes.push(Node::Text(token.text)),
                Kind::LeftDelimiter => {
                    self.action_line = token.line;
                    let node = self.action()?;
                    self.action_line = 0;
                    match node {
                        Ok(Some(node)) => nodes.push(node),
                        Ok(None) => {}
                        Err(stop) => return Ok((nodes, stop)),
                    }
                }
                _ => return self.unexpected(&token, "input"),
            }
        }
    }

    /// One action, or how the list ends.
    fn action(&mut self) -> Parsed<Result<Option<Node>, Stop>> {
        let token = self.token_non_space();
        if token.kind == Kind::Keyword {
            return match token.text.as_str() {
                "end" => {
                    self.expect(Kind::RightDelimiter, "end")?;
                    Ok(Err(Stop::End))
                }
                "else" => {
                    let next = self.peek_non_space();
                    // `{{else if ...}}` is an `if` inside of the `else`.
                    if !matches!(next.text.as_str(), "if" | "with") || next.kind != Kind::Keyword {
                        self.expect(Kind::RightDelimiter, "else")?;
                    }
                    Ok(Err(Stop::Else))
                }
                "if" => Ok(Ok(Some(self.if_or_with("if")?))),
                "with" => Ok(Ok(Some(self.if_or_with("with")?))),
                "range" => Ok(Ok(Some(self.range()?))),
                word @ ("break" | "continue") => {
                    let next = self.token_non_space();
                    if next.kind != Kind::RightDelimiter {
                        return self.unexpected(&next, &format!("{{{{{word}}}}}"));
                    }
                    if self.ranges == 0 {
                        return self.fail(format!("{{{{{word}}}}} outside {{{{range}}}}"));
                    }
                    Ok(Ok(Some(if word == "break" { Node::Break } else { Node::Continue })))
                }
                "template" => {
                    let (name, _) = self.template_name("template clause")?;
                    let next = self.token_non_space();
                    let pipe = if next.kind == Kind::RightDelimiter {
                        None
                    } else {
                        self.back();
                        Some(self.pipe("template clause", Kind::RightDelimiter)?)
                    };
                    Ok(Ok(Some(Node::Call { name, pipe, at: token.at })))
                }
                "define" => {
                    let (name, _) = self.template_name("define clause")?;
                    self.expect(Kind::RightDelimiter, "define clause")?;
                    self.define(name, "define clause")?;
                    Ok(Ok(None))
                }
                _ => {
                    let (name, _) = self.template_name("block clause")?;
                    let pipe = self.pipe("block clause", Kind::RightDelimiter)?;
                    self.define(name.clone(), "block clause")?;
                    Ok(Ok(Some(Node::Call { name, pipe: Some(pipe), at: token.at })))
                }
            };
        }
        self.back();
        let known = self.variables.len();
        let pipe = self.pipe("command", Kind::RightDelimiter)?;
        // A variable stays until the end of the block, so nothing is taken away here.
        debug_assert!(self.variables.len() >= known);
        Ok(Ok(Some(Node::Action(pipe))))
    }

    fn template_name(&mut self, context: &str) -> Parsed<(String, usize)> {
        let token = self.token_non_space();
        match token.kind {
            Kind::String | Kind::RawString => Ok((self.text_of(&token)?, token.at)),
            _ => self.unexpected(&token, context),
        }
    }

    fn define(&mut self, name: String, context: &str) -> Parsed<()> {
        let outer = std::mem::replace(&mut self.variables, vec!["$".into()]);
        let ranges = std::mem::replace(&mut self.ranges, 0);
        let (body, stop) = self.nodes()?;
        if stop != Stop::End {
            let found = if stop == Stop::Else { "{{else}}" } else { "EOF" };
            return self.fail(format!("unexpected {found} in {context}"));
        }
        (self.variables, self.ranges) = (outer, ranges);
        self.named.push((name, body));
        Ok(())
    }

    fn if_or_with(&mut self, word: &str) -> Parsed<Node> {
        let known = self.variables.len();
        let pipe = self.pipe(word, Kind::RightDelimiter)?;
        let (then, otherwise) = self.branches(word)?;
        self.variables.truncate(known);
        Ok(match word {
            "if" => Node::If { pipe, then, otherwise },
            _ => Node::With { pipe, then, otherwise },
        })
    }

    fn range(&mut self) -> Parsed<Node> {
        let known = self.variables.len();
        let pipe = self.pipe("range", Kind::RightDelimiter)?;
        self.ranges += 1;
        let (body, stop) = self.nodes()?;
        self.ranges -= 1;
        let otherwise = self.otherwise(stop)?;
        self.variables.truncate(known);
        Ok(Node::Range { pipe, body, otherwise })
    }

    fn branches(&mut self, word: &str) -> Parsed<(Vec<Node>, Vec<Node>)> {
        let (then, stop) = self.nodes()?;
        if stop == Stop::Else {
            let next = self.peek_non_space();
            if next.kind == Kind::Keyword && next.text == word {
                self.token_non_space();
                // The one `{{end}}` ends both.
                return Ok((then, vec![self.if_or_with(word)?]));
            }
        }
        Ok((then, self.otherwise(stop)?))
    }

    fn otherwise(&mut self, stop: Stop) -> Parsed<Vec<Node>> {
        if stop == Stop::File {
            return self.fail("unexpected EOF");
        }
        if stop == Stop::End {
            return Ok(Vec::new());
        }
        let (nodes, stop) = self.nodes()?;
        match stop {
            Stop::End => Ok(nodes),
            Stop::Else => self.fail("expected end; found {{else}}"),
            Stop::File => self.fail("unexpected EOF"),
        }
    }

    fn pipe(&mut self, context: &str, end: Kind) -> Parsed<Pipe> {
        let first = self.peek_non_space();
        let mut pipe =
            Pipe { at: first.at, variables: Vec::new(), assign: false, commands: Vec::new() };
        // Variables on the left of `:=` or `=`.
        while self.peek_non_space().kind == Kind::Variable {
            let begin = self.next;
            let variable = self.token_non_space();
            let next = self.token_non_space();
            match next.kind {
                Kind::Declare | Kind::Assign => {
                    pipe.assign = next.kind == Kind::Assign;
                    pipe.variables.push(variable.text.clone());
                    self.variables.push(variable.text);
                    break;
                }
                Kind::Comma if context == "range" && pipe.variables.is_empty() => {
                    pipe.variables.push(variable.text.clone());
                    self.variables.push(variable.text);
                    let next = self.peek_non_space();
                    if next.kind != Kind::Variable {
                        return self.fail("range can only initialize variables");
                    }
                }
                Kind::Comma => {
                    return self.fail(format!("too many declarations in {context}"));
                }
                _ => {
                    self.next = begin;
                    break;
                }
            }
        }
        loop {
            let token = self.token_non_space();
            if token.kind == end {
                if pipe.commands.is_empty() {
                    return self.fail(format!("missing value for {context}"));
                }
                // Only functions and methods can take the value of the command before them.
                for (index, command) in pipe.commands.iter().enumerate().skip(1) {
                    if matches!(
                        command.words[0].kind,
                        WordKind::Bool(_)
                            | WordKind::Dot
                            | WordKind::Nil
                            | WordKind::Number { .. }
                            | WordKind::Text { .. }
                    ) {
                        return self.fail(format!(
                            "non executable command in pipeline stage {}",
                            index + 1
                        ));
                    }
                }
                return Ok(pipe);
            }
            match token.kind {
                Kind::Bool
                | Kind::Char
                | Kind::Dot
                | Kind::Field
                | Kind::Identifier
                | Kind::Number
                | Kind::Nil
                | Kind::RawString
                | Kind::String
                | Kind::Variable
                | Kind::LeftParen => {
                    self.back();
                    let command = self.command()?;
                    pipe.commands.push(command);
                }
                _ => return self.unexpected(&token, context),
            }
        }
    }

    fn command(&mut self) -> Parsed<Command> {
        let mut command = Command { at: self.peek_non_space().at, words: Vec::new() };
        loop {
            self.peek_non_space();
            while self.peek().kind == Kind::Space {
                self.token();
            }
            if let Some(word) = self.operand()? {
                command.words.push(word);
            }
            let token = self.token();
            match token.kind {
                Kind::Space => continue,
                Kind::RightDelimiter | Kind::RightParen => self.back(),
                Kind::Pipe => {
                    // Something has to follow.
                    let next = self.peek_non_space();
                    if matches!(next.kind, Kind::RightDelimiter | Kind::RightParen) {
                        self.token_non_space();
                        return self.fail("missing value for command");
                    }
                }
                _ => return self.unexpected(&token, "operand"),
            }
            break;
        }
        if command.words.is_empty() {
            return self.fail("empty command");
        }
        Ok(command)
    }

    fn operand(&mut self) -> Parsed<Option<Word>> {
        let Some(word) = self.term()? else { return Ok(None) };
        if self.peek().kind != Kind::Field {
            return Ok(Some(word));
        }
        // Go says that the whole of `.a.b` is where `.b` is.
        let at = self.peek().at;
        let mut fields = Vec::new();
        while self.peek().kind == Kind::Field {
            fields.push(self.token().text[1..].to_owned());
        }
        let own = word.at;
        let kind = match word.kind {
            WordKind::Field(mut path) => {
                path.extend(fields);
                WordKind::Field(path)
            }
            WordKind::Variable(mut path) => {
                path.extend(fields);
                WordKind::Variable(path)
            }
            WordKind::Bool(_)
            | WordKind::Text { .. }
            | WordKind::Number { .. }
            | WordKind::Nil
            | WordKind::Dot => {
                return self.fail(format!("unexpected . after term {}", quote(&word.source())));
            }
            kind => WordKind::Chain(Box::new(Word { at: own, kind }), fields),
        };
        Ok(Some(Word { at, kind }))
    }

    fn term(&mut self) -> Parsed<Option<Word>> {
        let token = self.token_non_space();
        let kind = match token.kind {
            Kind::Identifier => {
                if !FUNCTIONS.contains(&token.text.as_str()) {
                    return self.fail(format!("function {} not defined", quote(&token.text)));
                }
                WordKind::Function(token.text)
            }
            Kind::Dot => WordKind::Dot,
            Kind::Nil => WordKind::Nil,
            Kind::Variable => {
                if !self.variables.contains(&token.text) {
                    return self.fail(format!("undefined variable {}", quote(&token.text)));
                }
                WordKind::Variable(vec![token.text])
            }
            Kind::Field => WordKind::Field(vec![token.text[1..].to_owned()]),
            Kind::Bool => WordKind::Bool(token.text == "true"),
            Kind::Number => {
                let value = parse_number(&token.text).unwrap_or(Value::Int(0));
                WordKind::Number { source: token.text, value }
            }
            Kind::Char if token.text.len() > 1 => {
                let value = unquote(&token.text).and_then(|text| text.chars().next());
                let Some(value) = value else {
                    return self.fail(format!("malformed character constant: {}", token.text));
                };
                WordKind::Number { source: token.text, value: Value::Int(value as i64) }
            }
            Kind::LeftParen => {
                WordKind::Pipe(self.pipe("parenthesized pipeline", Kind::RightParen)?)
            }
            Kind::String | Kind::RawString => {
                let value = self.text_of(&token)?;
                WordKind::Text { source: token.text, value }
            }
            _ => {
                self.back();
                return Ok(None);
            }
        };
        Ok(Some(Word { at: token.at, kind }))
    }

    fn text_of(&self, token: &Token) -> Parsed<String> {
        if token.kind == Kind::RawString {
            return Ok(token.text[1..token.text.len() - 1].replace('\r', ""));
        }
        unquote(&token.text).map_or_else(|| self.fail("invalid syntax"), Ok)
    }
}

// --- The source of nodes, for messages

impl Pipe {
    fn source(&self) -> String {
        let mut out = self.variables.join(", ");
        if !out.is_empty() {
            out.push_str(if self.assign { " = " } else { " := " });
        }
        out + &self.commands.iter().map(Command::source).collect::<Vec<_>>().join(" | ")
    }
}

impl Command {
    fn source(&self) -> String {
        self.words.iter().map(Word::source).collect::<Vec<_>>().join(" ")
    }
}

impl Word {
    fn source(&self) -> String {
        match &self.kind {
            WordKind::Dot => ".".into(),
            WordKind::Nil => "nil".into(),
            WordKind::Bool(value) => value.to_string(),
            WordKind::Text { source, .. } | WordKind::Number { source, .. } => source.clone(),
            WordKind::Field(path) => format!(".{}", path.join(".")),
            WordKind::Variable(path) => path.join("."),
            WordKind::Function(name) => name.clone(),
            WordKind::Pipe(pipe) => format!("({})", pipe.source()),
            WordKind::Chain(word, fields) => format!("{}.{}", word.source(), fields.join(".")),
        }
    }
}

// --- Running

struct Run<'a> {
    template: &'a Template,
    options: Options<'a>,
    variables: Vec<(String, Value)>,
    out: &'a mut String,
    name: String,
    depth: usize,
}

#[derive(PartialEq, Eq)]
enum Flow {
    Next,
    Break,
    Continue,
}

type Running<T> = Result<T, String>;

impl Run<'_> {
    fn fail<T>(&self, at: usize, source: &str, message: impl std::fmt::Display) -> Running<T> {
        let before = &self.template.text[..at];
        let line = 1 + before.matches('\n').count();
        let column = before.rfind('\n').map_or(at, |newline| at - newline - 1);
        let name = quote(&self.name);
        Err(format!("template: :{line}:{column}: executing {name} at <{source}>: {message}"))
    }

    fn nodes(&mut self, nodes: &[Node], dot: &Value) -> Running<Flow> {
        for node in nodes {
            let known = self.variables.len();
            let flow = match node {
                Node::Text(text) => {
                    self.out.push_str(text);
                    Flow::Next
                }
                Node::Action(pipe) => {
                    let value = self.pipe(pipe, dot)?;
                    if pipe.variables.is_empty() {
                        value.print_to(self.out, false);
                    }
                    // Its variable stays for the nodes that follow.
                    continue;
                }
                Node::If { pipe, then, otherwise } => {
                    let value = self.pipe(pipe, dot)?;
                    self.nodes(if value.is_true() { then } else { otherwise }, dot)?
                }
                Node::With { pipe, then, otherwise } => {
                    let value = self.pipe(pipe, dot)?;
                    if value.is_true() {
                        self.nodes(then, &value)?
                    } else {
                        self.nodes(otherwise, dot)?
                    }
                }
                Node::Range { pipe, body, otherwise } => self.range(pipe, body, otherwise, dot)?,
                Node::Break => Flow::Break,
                Node::Continue => Flow::Continue,
                Node::Call { name, pipe, at } => {
                    self.call(name, pipe.as_ref(), *at, dot)?;
                    Flow::Next
                }
            };
            self.variables.truncate(known);
            if flow != Flow::Next {
                return Ok(flow);
            }
        }
        Ok(Flow::Next)
    }

    fn call(&mut self, name: &str, pipe: Option<&Pipe>, at: usize, dot: &Value) -> Running<()> {
        let template = self.template;
        // The last definition counts.
        let Some((_, body)) = template.named.iter().rev().find(|(other, _)| other == name) else {
            let message = format!("template {} not defined", quote(name));
            return self.fail(at, &format!("{{{{template {}}}}}", quote(name)), message);
        };
        if self.depth > 200 {
            return self.fail(at, name, "exceeded maximum template depth (100000)");
        }
        let data = match pipe {
            Some(pipe) => self.pipe(pipe, dot)?,
            None => Value::Missing,
        };
        let variables = std::mem::replace(&mut self.variables, vec![("$".into(), data.clone())]);
        let outer = std::mem::replace(&mut self.name, name.into());
        self.depth += 1;
        self.nodes(body, &data)?;
        self.depth -= 1;
        (self.variables, self.name) = (variables, outer);
        Ok(())
    }

    fn range(
        &mut self,
        pipe: &Pipe,
        body: &[Node],
        otherwise: &[Node],
        dot: &Value,
    ) -> Running<Flow> {
        let known = self.variables.len();
        let value = self.pipe_value(pipe, dot)?;
        let entries: Vec<(Value, Value)> = match &value {
            Value::List(list) => list
                .items
                .iter()
                .enumerate()
                .map(|(index, item)| (Value::Int(index as i64), item.clone()))
                .collect(),
            Value::Map(map) => map
                .entries
                .iter()
                .map(|(key, item)| (Value::Text(key.clone()), item.clone()))
                .collect(),
            Value::Int(count) => (0..*count).map(|i| (Value::Int(i), Value::Int(i))).collect(),
            Value::Missing | Value::Nil => Vec::new(),
            other => {
                let message = format!("range can't iterate over {}", other.print());
                return self.fail(pipe.at, &pipe.source(), message);
            }
        };
        if entries.is_empty() {
            return self.nodes(otherwise, dot);
        }
        for (key, item) in entries {
            match pipe.variables.as_slice() {
                [] => {}
                [one] => self.set(one, item.clone(), pipe.assign),
                [first, second, ..] => {
                    self.set(first, key, pipe.assign);
                    self.set(second, item.clone(), pipe.assign);
                }
            }
            let flow = self.nodes(body, &item)?;
            self.variables.truncate(known);
            if flow == Flow::Break {
                break;
            }
        }
        Ok(Flow::Next)
    }

    fn set(&mut self, name: &str, value: Value, assign: bool) {
        if assign && let Some(variable) = self.variables.iter_mut().rev().find(|(n, _)| n == name) {
            variable.1 = value;
        } else {
            self.variables.push((name.into(), value));
        }
    }

    fn pipe(&mut self, pipe: &Pipe, dot: &Value) -> Running<Value> {
        let value = self.pipe_value(pipe, dot)?;
        for name in &pipe.variables {
            self.set(name, value.clone(), pipe.assign);
        }
        Ok(value)
    }

    fn pipe_value(&mut self, pipe: &Pipe, dot: &Value) -> Running<Value> {
        let mut last = None;
        for command in &pipe.commands {
            last = Some(self.command(command, dot, last)?);
        }
        Ok(last.unwrap_or(Value::Missing))
    }

    fn command(&mut self, command: &Command, dot: &Value, last: Option<Value>) -> Running<Value> {
        let first = &command.words[0];
        let args = &command.words[1..];
        match &first.kind {
            WordKind::Function(name) => return self.function(name, command, args, dot, last),
            WordKind::Field(path) => {
                return self.path(first, dot.clone(), path, args, dot, last);
            }
            WordKind::Variable(path) => {
                let value = self.variable(&path[0]);
                if path.len() == 1 {
                    self.no_args(first, args, last.is_some())?;
                    return Ok(value);
                }
                return self.path(first, value, &path[1..], args, dot, last);
            }
            WordKind::Chain(word, fields) => {
                let value = self.word(word, dot)?;
                return self.path(first, value, fields, args, dot, last);
            }
            WordKind::Pipe(pipe) => {
                self.no_args(first, args, last.is_some())?;
                return self.pipe_value(pipe, dot);
            }
            _ => {}
        }
        self.no_args(first, args, last.is_some())?;
        if matches!(first.kind, WordKind::Nil) {
            return self.fail(first.at, "nil", "nil is not a command");
        }
        self.word(first, dot)
    }

    fn no_args(&self, first: &Word, args: &[Word], last: bool) -> Running<()> {
        if args.is_empty() && !last {
            return Ok(());
        }
        let source = first.source();
        self.fail(first.at, &source, format!("can't give argument to non-function {source}"))
    }

    fn variable(&self, name: &str) -> Value {
        let found = self.variables.iter().rev().find(|(other, _)| other == name);
        found.map_or(Value::Missing, |(_, value)| value.clone())
    }

    /// A word that is an argument.
    fn word(&mut self, word: &Word, dot: &Value) -> Running<Value> {
        Ok(match &word.kind {
            WordKind::Dot => dot.clone(),
            WordKind::Nil => Value::Nil,
            WordKind::Bool(value) => Value::Bool(*value),
            WordKind::Text { value, .. } => value.as_str().into(),
            WordKind::Number { value, .. } => value.clone(),
            WordKind::Field(path) => self.path(word, dot.clone(), path, &[], dot, None)?,
            WordKind::Variable(path) => {
                let value = self.variable(&path[0]);
                self.path(word, value, &path[1..], &[], dot, None)?
            }
            WordKind::Function(name) => {
                let command = Command { at: word.at, words: vec![word.clone()] };
                self.function(name, &command, &[], dot, None)?
            }
            WordKind::Pipe(pipe) => self.pipe_value(pipe, dot)?,
            WordKind::Chain(inner, fields) => {
                let value = self.word(inner, dot)?;
                self.path(word, value, fields, &[], dot, None)?
            }
        })
    }

    /// `.A.B.C`. Only the last part can have arguments.
    fn path(
        &mut self,
        word: &Word,
        mut value: Value,
        path: &[String],
        args: &[Word],
        dot: &Value,
        last: Option<Value>,
    ) -> Running<Value> {
        for (index, name) in path.iter().enumerate() {
            if index + 1 < path.len() {
                value = self.field(word, value, name, None)?;
                continue;
            }
            if args.is_empty() && last.is_none() {
                return self.field(word, value, name, None);
            }
            let mut values = Vec::new();
            for arg in args {
                values.push(self.word(arg, dot)?);
            }
            values.extend(last);
            return self.field(word, value, name, Some(values));
        }
        Ok(value)
    }

    fn field(
        &self,
        word: &Word,
        value: Value,
        name: &str,
        args: Option<Vec<Value>>,
    ) -> Running<Value> {
        let fail = |message: String| self.fail(word.at, &word.source(), message);
        match &value {
            Value::Missing if self.options.strict => {
                fail(format!("nil data; no entry for key {}", quote(name)))
            }
            Value::Missing => Ok(Value::Missing),
            Value::Nil => fail(format!("nil pointer evaluating interface {{}}.{name}")),
            Value::Object(object) => {
                if name == "Label"
                    && let Some(labels) = &object.labels
                {
                    let args = args.unwrap_or_default();
                    let [arg] = args.as_slice() else {
                        let count = args.len();
                        return fail(format!("wrong number of args for Label: want 1 got {count}"));
                    };
                    let Value::Text(label) = arg else {
                        return fail(expected("string", arg));
                    };
                    let found = labels.iter().find(|(name, _)| **name == **label);
                    return Ok(found.map_or("", |(_, value)| value).into());
                }
                if let Some(seen) = self.options.seen {
                    seen.borrow_mut().push(name.into());
                }
                let Some(found) = object.get(name) else {
                    let type_name = object.type_name;
                    return fail(format!("can't evaluate field {name} in type {type_name}"));
                };
                if let Some(args) = args {
                    return fail(if object.labels.is_some() {
                        format!("wrong number of args for {name}: want 0 got {}", args.len())
                    } else {
                        format!("{name} has arguments but cannot be invoked as function")
                    });
                }
                Ok(found.clone())
            }
            Value::Map(map) => {
                if name == "Label"
                    && self.options.functions == Functions::Titles
                    && let Some([Value::Text(label)]) = args.as_deref()
                {
                    let last = label.rsplit('.').next().unwrap_or_default();
                    return Ok(last.replace(['-', '_'], " ").into());
                }
                if args.is_some() {
                    return fail(format!("{name} is not a method but has arguments"));
                }
                match map.get(name) {
                    Some(value) => Ok(value.clone()),
                    None if self.options.strict => {
                        fail(format!("map has no entry for key {}", quote(name)))
                    }
                    None => Ok(Value::Missing),
                }
            }
            other => fail(format!("can't evaluate field {name} in type {}", other.type_name())),
        }
    }

    fn function(
        &mut self,
        name: &str,
        command: &Command,
        args: &[Word],
        dot: &Value,
        last: Option<Value>,
    ) -> Running<Value> {
        let source = match &command.words[0].kind {
            WordKind::Function(name) => name.clone(),
            _ => command.source(),
        };
        // These two stop at the first argument that decides.
        if matches!(name, "and" | "or") {
            if args.is_empty() && last.is_none() {
                let message = format!("wrong number of args for {name}: want at least 1 got 0");
                return self.fail(command.at, &source, message);
            }
            let mut value = Value::Missing;
            for arg in args {
                value = self.word(arg, dot)?;
                if value.is_true() == (name == "or") {
                    return Ok(value);
                }
            }
            return Ok(last.unwrap_or(value));
        }
        let mut values = Vec::new();
        for arg in args {
            values.push(self.word(arg, dot)?);
        }
        values.extend(last);
        if name == "json"
            && let (Some(seen), [Value::Object(object)]) = (self.options.seen, values.as_slice())
        {
            seen.borrow_mut().extend(object.fields.iter().map(|field| field.name.to_string()));
        }
        let titles = self.options.functions == Functions::Titles;
        match apply(name, &values, titles) {
            Ok(value) => Ok(value),
            Err(Problem::Call(message)) => {
                self.fail(command.at, &source, format!("error calling {name}: {message}"))
            }
            Err(Problem::Args(message)) => self.fail(command.at, &source, message),
            Err(Problem::Arg(index, message)) => match args.get(index) {
                Some(arg) => self.fail(arg.at, &arg.source(), message),
                None => self.fail(command.at, &source, message),
            },
        }
    }
}

enum Problem {
    /// The function itself failed.
    Call(String),
    /// Too many arguments, or too few.
    Args(String),
    /// This argument has the wrong type.
    Arg(usize, String),
}

fn expected(wanted: &str, found: &Value) -> String {
    match found {
        Value::Missing => format!("invalid value; expected {wanted}"),
        Value::Nil => format!("cannot assign nil to {wanted}"),
        found => format!("wrong type for value; expected {wanted}; got {}", found.type_name()),
    }
}

fn apply(name: &str, args: &[Value], titles: bool) -> Result<Value, Problem> {
    let count = |wanted: usize| match args.len() == wanted {
        true => Ok(()),
        false => Err(Problem::Args(format!(
            "wrong number of args for {name}: want {wanted} got {}",
            args.len()
        ))),
    };
    let at_least = |wanted: usize| match args.len() >= wanted {
        true => Ok(()),
        false => Err(Problem::Args(format!(
            "wrong number of args for {name}: want at least {wanted} got {}",
            args.len()
        ))),
    };
    let text = |index: usize| match &args[index] {
        Value::Text(text) => Ok(text.clone()),
        other => Err(Problem::Arg(index, expected("string", other))),
    };
    let int = |index: usize| match &args[index] {
        Value::Int(number) => Ok(*number),
        other => Err(Problem::Arg(index, expected("int", other))),
    };
    let all = || args.iter().map(Value::print).collect::<Vec<_>>();
    match name {
        "json" | "title" | "lower" | "upper" | "split" | "join" | "truncate" if titles => {
            count(if matches!(name, "split" | "join" | "truncate") { 2 } else { 1 })?;
            Ok(Value::Text(text(0)?))
        }
        "json" => {
            count(1)?;
            Ok(args[0].json().into())
        }
        "lower" => {
            count(1)?;
            Ok(text(0)?.to_lowercase().into())
        }
        "upper" => {
            count(1)?;
            Ok(text(0)?.to_uppercase().into())
        }
        "title" => {
            count(1)?;
            let mut out = String::new();
            let mut inside = false;
            for c in text(0)?.chars() {
                let letter = c.is_alphanumeric() || c == '_' || c == '\'';
                if letter && !inside {
                    out.extend(c.to_uppercase())
                } else {
                    out.push(c)
                }
                inside = letter;
            }
            Ok(out.into())
        }
        "split" => {
            count(2)?;
            let (text, separator) = (text(0)?, text(1)?);
            let parts: Vec<Value> = if separator.is_empty() {
                text.chars().map(|c| c.to_string().into()).collect()
            } else {
                text.split(&*separator).map(Value::from).collect()
            };
            Ok(parts.into())
        }
        "join" => {
            count(2)?;
            let separator = text(1)?;
            let texts: Vec<String> = match &args[0] {
                Value::Nil | Value::Missing => return Ok("".into()),
                Value::List(list) => list.items.iter().map(Value::print).collect(),
                Value::Map(map) => {
                    let mut texts: Vec<_> = map.entries.iter().map(|(_, v)| v.print()).collect();
                    texts.sort();
                    texts
                }
                other => {
                    let message = format!("expected slice, got {}", other.type_name());
                    return Err(Problem::Call(message));
                }
            };
            Ok(texts.join(&separator).into())
        }
        "pad" => {
            count(3)?;
            let (text, before, after) = (text(0)?, int(1)?, int(2)?);
            if text.is_empty() {
                return Ok("".into());
            }
            let spaces = |count: i64| " ".repeat(count.max(0) as usize);
            Ok(format!("{}{text}{}", spaces(before), spaces(after)).into())
        }
        "truncate" => {
            count(2)?;
            let (text, length) = (text(0)?, int(1)?.max(0) as usize);
            if text.len() < length {
                return Ok(Value::Text(text));
            }
            Ok(String::from_utf8_lossy(&text.as_bytes()[..length]).into_owned().into())
        }
        "not" => {
            count(1)?;
            Ok((!args[0].is_true()).into())
        }
        "print" => Ok(sprint(args).into()),
        "println" => Ok((all().join(" ") + "\n").into()),
        "printf" => {
            at_least(1)?;
            Ok(printf(&text(0)?, &args[1..]).into())
        }
        "len" => {
            count(1)?;
            match &args[0] {
                Value::Text(text) | Value::Number(text) => Ok((text.len() as i64).into()),
                Value::List(list) => Ok((list.items.len() as i64).into()),
                Value::Map(map) => Ok((map.entries.len() as i64).into()),
                Value::Missing | Value::Nil => Err(Problem::Call("len of nil pointer".into())),
                other => Err(Problem::Call(format!("len of type {}", other.type_name()))),
            }
        }
        "index" => {
            at_least(1)?;
            index(args)
        }
        "slice" => {
            at_least(1)?;
            slice(args)
        }
        "html" => Ok(escaped(&sprint(args), |c| match c {
            '"' => Some("&#34;"),
            '\'' => Some("&#39;"),
            '&' => Some("&amp;"),
            '<' => Some("&lt;"),
            '>' => Some("&gt;"),
            _ => None,
        })
        .into()),
        "js" => Ok(escaped(&sprint(args), |c| match c {
            '\\' => Some("\\\\"),
            '\'' => Some("\\'"),
            '"' => Some("\\\""),
            '<' => Some("\\u003C"),
            '>' => Some("\\u003E"),
            '&' => Some("\\u0026"),
            '=' => Some("\\u003D"),
            '\n' => Some("\\u000A"),
            '\r' => Some("\\u000D"),
            '\t' => Some("\\u0009"),
            _ => None,
        })
        .into()),
        "urlquery" => {
            let mut out = String::new();
            for byte in sprint(args).bytes() {
                match byte {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                        out.push(byte as char);
                    }
                    b' ' => out.push('+'),
                    byte => {
                        let _ = write!(out, "%{byte:02X}");
                    }
                }
            }
            Ok(out.into())
        }
        "call" => {
            at_least(1)?;
            Err(Problem::Call(format!(
                "non-function {} of type {}",
                args[0].print(),
                args[0].type_name()
            )))
        }
        "eq" => {
            at_least(1)?;
            if args.len() == 1 {
                return Err(Problem::Call("missing argument for comparison".into()));
            }
            for other in &args[1..] {
                if equal(&args[0], other)? {
                    return Ok(true.into());
                }
            }
            Ok(false.into())
        }
        "ne" => {
            count(2)?;
            Ok((!equal(&args[0], &args[1])?).into())
        }
        "lt" | "le" | "gt" | "ge" => {
            count(2)?;
            let less = less(&args[0], &args[1])?;
            let same = equal(&args[0], &args[1])?;
            Ok(match name {
                "lt" => less,
                "le" => less || same,
                "gt" => !less && !same,
                _ => !less,
            }
            .into())
        }
        _ => Err(Problem::Args(format!("{} is not a defined function", quote(name)))),
    }
}

/// `fmt.Sprint`: spaces only between values that are not text.
fn sprint(args: &[Value]) -> String {
    let mut out = String::new();
    for (index, value) in args.iter().enumerate() {
        let is_text = |value: &Value| matches!(value, Value::Text(_));
        if index > 0 && !is_text(value) && !is_text(&args[index - 1]) {
            out.push(' ');
        }
        out.push_str(&value.print());
    }
    out
}

fn escaped(text: &str, escape: impl Fn(char) -> Option<&'static str>) -> String {
    let mut out = String::new();
    for c in text.chars() {
        match escape(c) {
            Some(escaped) => out.push_str(escaped),
            None => out.push(c),
        }
    }
    out
}

fn index(args: &[Value]) -> Result<Value, Problem> {
    let fail = |message: String| Err(Problem::Call(message));
    let mut value = args[0].clone();
    if matches!(value, Value::Missing | Value::Nil) {
        return fail("index of untyped nil".into());
    }
    for key in &args[1..] {
        value = match &value {
            Value::List(list) => {
                let index = position(key, list.items.len()).map_err(Problem::Call)?;
                match list.items.get(index) {
                    Some(item) => item.clone(),
                    None => return fail("reflect: slice index out of range".into()),
                }
            }
            Value::Text(text) | Value::Number(text) => {
                let index = position(key, text.len()).map_err(Problem::Call)?;
                match text.as_bytes().get(index) {
                    Some(byte) => Value::Int((*byte).into()),
                    None => return fail("reflect: string index out of range".into()),
                }
            }
            Value::Map(map) => match key {
                Value::Text(key) => map.get(key).cloned().unwrap_or_else(|| map.zero()),
                Value::Missing | Value::Nil => {
                    return fail("value is nil; should be of type string".into());
                }
                key => {
                    return fail(format!("value has type {}; should be string", key.type_name()));
                }
            },
            Value::Missing | Value::Nil => return fail("index of nil pointer".into()),
            other => return fail(format!("can't index item of type {}", other.type_name())),
        };
    }
    Ok(value)
}

fn position(key: &Value, length: usize) -> Result<usize, String> {
    match key {
        Value::Int(index) => match usize::try_from(*index) {
            Ok(index) if index <= length => Ok(index),
            _ => Err(format!("index out of range: {index}")),
        },
        Value::Missing | Value::Nil => Err("cannot index slice/array with nil".into()),
        key => Err(format!("cannot index slice/array with type {}", key.type_name())),
    }
}

fn slice(args: &[Value]) -> Result<Value, Problem> {
    let fail = |message: String| Err(Problem::Call(message));
    if args.len() > 4 {
        return fail(format!("too many slice indexes: {}", args.len() - 1));
    }
    let length = match &args[0] {
        Value::Text(text) | Value::Number(text) => text.len(),
        Value::List(list) => list.items.len(),
        Value::Missing | Value::Nil => return fail("slice of untyped nil".into()),
        other => return fail(format!("can't slice item of type {}", other.type_name())),
    };
    let from = args.get(1).map_or(Ok(0), |key| position(key, length)).map_err(Problem::Call)?;
    let to = args.get(2).map_or(Ok(length), |key| position(key, length)).map_err(Problem::Call)?;
    if from > to {
        return fail(format!("invalid slice index: {from} > {to}"));
    }
    Ok(match &args[0] {
        Value::Text(text) | Value::Number(text) => {
            String::from_utf8_lossy(&text.as_bytes()[from..to]).into_owned().into()
        }
        Value::List(list) => {
            Value::List(Rc::new(List { items: list.items[from..to].to_vec(), nil: false }))
        }
        _ => Value::Nil,
    })
}

fn equal(a: &Value, b: &Value) -> Result<bool, Problem> {
    Ok(match (a, b) {
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Int(a) | Value::Duration(a), Value::Int(b) | Value::Duration(b)) => a == b,
        (Value::Float(a), Value::Float(b)) => a == b,
        (Value::Text(a) | Value::Number(a), Value::Text(b) | Value::Number(b)) => a == b,
        (Value::Missing | Value::Nil, Value::Missing | Value::Nil) => true,
        (Value::Missing | Value::Nil, _) | (_, Value::Missing | Value::Nil) => false,
        (Value::List(_) | Value::Map(_), _) => {
            let message = format!("non-comparable type {}: {}", a.print(), a.type_name());
            return Err(Problem::Call(message));
        }
        _ => return Err(Problem::Call("incompatible types for comparison".into())),
    })
}

fn less(a: &Value, b: &Value) -> Result<bool, Problem> {
    Ok(match (a, b) {
        (Value::Int(a) | Value::Duration(a), Value::Int(b) | Value::Duration(b)) => a < b,
        (Value::Float(a), Value::Float(b)) => a < b,
        (Value::Text(a) | Value::Number(a), Value::Text(b) | Value::Number(b)) => a < b,
        (Value::Bool(_), Value::Bool(_)) => {
            return Err(Problem::Call("invalid type for comparison".into()));
        }
        _ => return Err(Problem::Call("incompatible types for comparison".into())),
    })
}

/// An object with every key, for the titles of a table.
pub fn titles(entries: &[(&str, &str)]) -> Value {
    let mut entries: Vec<(Rc<str>, Value)> =
        entries.iter().map(|(name, title)| ((*name).into(), (*title).into())).collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Value::Map(Rc::new(Map { entries, nil: false, values: "string" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(template: &str, json: &str) -> Result<String, String> {
        let data = Value::from_json(&serde_json::from_str(json).unwrap());
        let mut out = String::new();
        Template::parse(template)?.run(&data, Options::default(), &mut out)?;
        Ok(out)
    }

    #[test]
    fn runs_what_people_write() {
        let data = r#"{"Name":"/web","State":{"Running":true},"Env":["A=1","B=2"],
            "Ports":{"80/tcp":[{"HostPort":"8080"}],"9/udp":null}}"#;
        for (template, expected) in [
            ("{{.Name}}", "/web"),
            ("{{ .State.Running }}", "true"),
            ("{{json .Env}}", r#"["A=1","B=2"]"#),
            ("{{range .Env}}{{.}};{{end}}", "A=1;B=2;"),
            ("{{range $i, $e := .Env}}{{$i}}={{$e}} {{end}}", "0=A=1 1=B=2 "),
            ("{{index .Env 1}}", "B=2"),
            ("{{(index (index .Ports \"80/tcp\") 0).HostPort}}", "8080"),
            ("{{if .State.Running}}up{{else}}down{{end}}", "up"),
            ("{{if not .State.Running}}up{{else if .Name}}named{{end}}", "named"),
            ("{{with .Missing}}x{{else}}none{{end}}", "none"),
            ("{{.Missing}}", "<no value>"),
            ("{{.Name | printf \"%q\" | len}}", "6"),
            ("{{slice .Name 1}}", "web"),
            ("a {{- 1 -}} b", "a1b"),
            ("{{/* nothing */}}x", "x"),
            ("{{len .Env}} {{eq .Name \"/web\" \"x\"}} {{and 1 0}} {{or 0 \"y\"}}", "2 true 0 y"),
            ("{{range $k, $v := .Ports}}{{$k}} {{end}}", "80/tcp 9/udp "),
            ("{{join (split \"a,b\" \",\") \"+\"}}", "a+b"),
            ("{{range .Env}}{{if eq . \"A=1\"}}{{continue}}{{end}}{{.}}{{end}}", "B=2"),
            ("{{define \"x\"}}<{{.}}>{{end}}{{template \"x\" .Name}}", "</web>"),
            ("{{$x := .Name}}{{$x}}", "/web"),
            ("{{.Ports}}", "map[80/tcp:[map[HostPort:8080]] 9/udp:<nil>]"),
        ] {
            assert_eq!(run(template, data).as_deref(), Ok(expected), "{template}");
        }
    }

    #[test]
    fn explains_errors_as_go_does() {
        for (template, expected) in [
            ("{{.Name", "template: :1: unclosed action"),
            ("{{foo}}", "template: :1: function \"foo\" not defined"),
            ("{{end}}", "template: :1: unexpected {{end}}"),
            ("{{if .Name}}", "template: :1: unexpected EOF"),
            ("{{}}", "template: :1: missing value for command"),
            ("{{.Name}", "template: :1: bad character U+007D '}'"),
            ("{{ . }", "template: :1: unexpected \"}\" in operand"),
            (
                "{{.Name.X}}",
                "template: :1:7: executing \"\" at <.Name.X>: can't evaluate field X in type string",
            ),
        ] {
            assert_eq!(run(template, r#"{"Name":"a"}"#), Err(expected.into()), "{template}");
        }
    }
}
