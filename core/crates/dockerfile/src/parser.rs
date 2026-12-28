//! Takes a Dockerfile apart into statements, without knowing what they mean.

use crate::error::{Error, Lines, Result};
use crate::go::quote;
use crate::shell::{Lexer, Variables};
use serde_json::Value;
use std::slice::from_ref;

/// Somebody who builds a file has not always read it. So it must not take up all of our memory, or
/// all of our time: some things take longer for each instruction that is there already. Real files
/// stay far below these numbers.
const LONGEST: usize = 4 << 20;
/// Instructions, their flags, their arguments, and here-documents.
const MOST_PARTS: usize = 20_000;

/// One instruction with its arguments. They can go over several lines.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Statement {
    /// As it is written, for example `RUN` or `run`.
    pub keyword: String,
    /// For example `--from=build`, without quotes.
    pub flags: Vec<String>,
    /// How these are split depends on the instruction. `ENV` and `LABEL` have three for each
    /// variable: its name, its value, and `=` or nothing for the old form with a space.
    pub arguments: Vec<String>,
    /// The arguments were a list in JSON, as in `CMD ["sh"]`.
    pub is_json: bool,
    /// What comes after `ONBUILD`.
    pub trigger: Option<Box<Statement>>,
    pub documents: Vec<Document>,
    /// The whole statement on one line, without its here-documents.
    pub text: String,
    pub lines: Lines,
    /// The comments right before it.
    pub comments: Vec<String>,
}

/// A here-document: everything between `<<NAME` and a line with only this name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Document {
    pub name: String,
    /// Variables in it are filled in. They are not if the name is in quotes.
    pub expands: bool,
    /// It starts with `<<-`, so tabs at the start of its lines do not count.
    pub strips_tabs: bool,
    /// As it is written, with those tabs.
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Parsed {
    pub statements: Vec<Statement>,
    /// `\`, or what `# escape=` says.
    pub escape: char,
    /// What `# syntax=` says. It names a program that reads the file, but we always do it ourselves.
    pub syntax: Option<String>,
    /// What `# check=` says.
    pub check: Option<String>,
    /// Where statements end that go on after an empty line.
    pub with_empty_lines: Vec<usize>,
}

/// Without a place, because only [`parse`] knows it.
type Parts<T> = std::result::Result<T, String>;

/// Reads a whole Dockerfile.
pub fn parse(text: &str) -> Result<Parsed> {
    if text.len() > LONGEST {
        return Err("the Dockerfile is too large".into());
    }
    let mut parts = 0;
    let mut parsed = Parsed { escape: '\\', ..Default::default() };
    let mut directives = Some(Vec::new());
    let mut comments = Vec::new();
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = (1..).zip(text.split_inclusive('\n'));
    let mut number = 1;

    while let Some((first, line)) = lines.next() {
        number = first;
        let line = line.trim_end_matches(['\r', '\n']).trim_start();
        if let Some(comment) = line.strip_prefix('#') {
            let is_directive = directive(comment, &mut directives, &mut parsed)
                .map_err(|message| Error::at(message, Lines::one(number)))?;
            match comment.trim() {
                "" => comments.clear(),
                _ if is_directive => {}
                comment => comments.push(comment.to_owned()),
            }
            continue;
        }
        directives = None;
        if line.is_empty() {
            continue;
        }

        let (start, mut goes_on) = continued(line, parsed.escape);
        let mut whole = start.to_owned();
        let mut has_empty_line = false;
        while goes_on && let Some((last, line)) = lines.next() {
            number = last;
            let line = line.trim_end_matches(['\r', '\n']);
            let content = line.trim_start();
            if content.is_empty() {
                has_empty_line = true;
            } else if !content.starts_with('#') {
                let (part, more) = continued(line, parsed.escape);
                whole.push_str(part);
                goes_on = more;
            }
        }
        if has_empty_line {
            parsed.with_empty_lines.push(number);
        }

        let mut read = || {
            let mut statement = statement(&whole, parsed.escape, false)?;
            if statement.can_have_documents() {
                statement.documents = documents(&whole, &mut lines, &mut number)?;
            }
            Ok(statement)
        };
        let read = read();
        let lines = Lines { first, last: number };
        let mut statement = read.map_err(|message: String| Error::at(message, lines))?;
        statement.lines = lines;
        statement.comments = std::mem::take(&mut comments);
        parts += 1 + statement.flags.len() + statement.arguments.len() + statement.documents.len();
        if parts > MOST_PARTS {
            return Err(Error::at("the Dockerfile has too many instructions", lines));
        }
        parsed.statements.push(statement);
    }

    if parsed.statements.is_empty() {
        return Err(Error::at("file with no instructions", Lines::one(number)));
    }
    Ok(parsed)
}

/// Reads the comment `# name=value`, which means something as long as there were only others like
/// it before. `seen` are their names, and `None` from the first other line on.
fn directive(comment: &str, seen: &mut Option<Vec<String>>, parsed: &mut Parsed) -> Parts<bool> {
    let Some(names) = seen else { return Ok(false) };
    let (name, value) = comment.split_once('=').unwrap_or_default();
    let (name, value) = (name.trim().to_ascii_lowercase(), value.trim());
    if value.is_empty() || !matches!(name.as_str(), "syntax" | "escape" | "check") {
        *seen = None;
        return Ok(false);
    }
    if names.contains(&name) {
        return Err(format!("only one {name} parser directive can be used"));
    }
    match (name.as_str(), value) {
        ("escape", "\\") => parsed.escape = '\\',
        ("escape", "`") => parsed.escape = '`',
        ("escape", _) => {
            return Err(format!("invalid escape token '{value}' does not match ` or \\"));
        }
        // Everything after a space is a comment.
        ("check", _) => parsed.check = value.split(' ').next().map(Into::into),
        _ => parsed.syntax = value.split(' ').next().map(Into::into),
    }
    names.push(name);
    Ok(true)
}

/// A line without the escape at its end, and whether it has one, so that the next line belongs to
/// it. Two of them are a normal character.
fn continued(line: &str, escape: char) -> (&str, bool) {
    match line.trim_end_matches([' ', '\t']).strip_suffix(escape) {
        Some(start) if !start.ends_with(escape) => (start, true),
        _ => (line, false),
    }
}

/// Reads the line of an instruction, which is already complete.
fn statement(line: &str, escape: char, is_trigger: bool) -> Parts<Statement> {
    let (keyword, rest) = line.trim().split_once(is_blank).unwrap_or((line.trim(), ""));
    let (flags, rest) = flags(rest, escape);
    let rest = rest.trim();
    let mut statement =
        Statement { keyword: keyword.into(), flags, text: line.into(), ..Default::default() };

    let name = keyword.to_ascii_lowercase();
    statement.arguments = match name.as_str() {
        "add" | "copy" | "volume" => statement.json(rest)?.unwrap_or_else(|| split(rest)),
        "cmd" | "entrypoint" | "run" | "shell" => {
            statement.json(rest)?.unwrap_or_else(|| one(rest))
        }
        "healthcheck" => {
            let (kind, command) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            let command = command.trim_start();
            let command = statement.json(command)?.unwrap_or_else(|| one(command));
            one(kind).into_iter().chain(command).collect()
        }
        "expose" | "from" => split(rest),
        "maintainer" | "stopsignal" | "user" | "workdir" => one(rest),
        "arg" => words(rest, escape),
        "env" | "label" => pairs(rest, &name.to_uppercase(), escape)?,
        // An `ONBUILD` in another one is an error, but not here.
        "onbuild" if !rest.is_empty() && !is_trigger => {
            let trigger = self::statement(rest, escape, true)?;
            let arguments = [from_ref(&trigger.keyword), &trigger.arguments[..]].concat();
            statement.trigger = Some(Box::new(trigger));
            arguments
        }
        // Whoever reads the statement knows which ones exist.
        _ => Vec::new(),
    };
    Ok(statement)
}

impl Statement {
    /// `None` if the arguments are no list in JSON, and then mean something else.
    fn json(&mut self, arguments: &str) -> Parts<Option<Vec<String>>> {
        if !arguments.starts_with('[') {
            return Ok(None);
        }
        let Ok(list) = serde_json::from_str::<Vec<Value>>(arguments) else {
            return Ok(None);
        };
        self.is_json = true;
        let texts = list.into_iter().map(|value| match value {
            Value::String(text) => Ok(text),
            _ => {
                Err("when using JSON array syntax, arrays must be comprised of strings only".into())
            }
        });
        texts.collect::<Parts<_>>().map(Some)
    }

    fn can_have_documents(&self) -> bool {
        let is_onbuild = self.keyword.eq_ignore_ascii_case("onbuild");
        let statement = self.trigger.as_deref().filter(|_| is_onbuild).unwrap_or(self);
        let name = statement.keyword.to_ascii_lowercase();
        matches!(name.as_str(), "add" | "copy" | "run") && !statement.is_json
    }
}

/// What separates words in one line. The other spaces of Unicode belong to a word.
fn is_blank(c: char) -> bool {
    matches!(c, '\t' | '\x0b' | '\x0c' | '\r' | ' ')
}

fn one(text: &str) -> Vec<String> {
    if text.is_empty() { Vec::new() } else { vec![text.into()] }
}

fn split(text: &str) -> Vec<String> {
    text.split(is_blank).filter(|word| !word.is_empty()).map(Into::into).collect()
}

/// Splits off the flags at the start. `--` ends them, too.
fn flags(line: &str, escape: char) -> (Vec<String>, &str) {
    let mut flags = Vec::new();
    let mut rest = line.trim_start();
    while rest.starts_with("--") {
        let mut flag = String::new();
        let mut quote = None;
        let mut end = rest.len();
        let mut chars = rest.char_indices();
        while let Some((at, c)) = chars.next() {
            match quote {
                None if c.is_whitespace() => {
                    end = at;
                    break;
                }
                None if c == '\'' || c == '"' => quote = Some(c),
                Some(open) if c == open => quote = None,
                // One at the end does not count.
                _ if c == escape => flag.extend(chars.next().map(|(_, c)| c)),
                _ => flag.push(c),
            }
        }
        rest = rest[end..].trim_start();
        if flag == "--" {
            break;
        }
        flags.push(flag);
    }
    (flags, rest)
}

/// Splits at spaces that are not in quotes. The quotes and escapes stay, because the variables are
/// filled in later.
fn words(text: &str, escape: char) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut quote = None;
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if quote.is_none() && c.is_whitespace() {
            words.push(String::new());
            continue;
        }
        let word = words.last_mut().expect("there is always one");
        // Nothing can be escaped between single quotes.
        if c == escape && quote != Some('\'') {
            // One at the end does not count.
            word.extend(chars.next().into_iter().flat_map(|next| [c, next]));
            continue;
        }
        match quote {
            None if c == '\'' || c == '"' => quote = Some(c),
            Some(open) if c == open => quote = None,
            _ => {}
        }
        word.push(c);
    }
    words.retain(|word| !word.is_empty());
    words
}

/// `name=value` as often as somebody wants, or the old form `name value`, which has only one.
fn pairs(text: &str, instruction: &str, escape: char) -> Parts<Vec<String>> {
    let words = words(text, escape);
    if words.first().is_some_and(|word| !word.contains('=')) {
        let (name, value) = text
            .split_once(is_blank)
            .ok_or_else(|| format!("{instruction} must have two arguments"))?;
        return Ok(vec![name.into(), value.trim_start_matches(is_blank).into(), String::new()]);
    }
    let mut pairs = Vec::new();
    for word in &words {
        let (name, value) = word.split_once('=').ok_or_else(|| {
            let word = quote(word);
            format!("Syntax error - can't find = in {word}. Must be of the form: name=value")
        })?;
        pairs.extend([name.into(), value.into(), "=".into()]);
    }
    Ok(pairs)
}

/// Reads the here-documents that `line` starts, from the lines after it.
fn documents<'a>(
    line: &str,
    lines: &mut impl Iterator<Item = (usize, &'a str)>,
    number: &mut usize,
) -> Parts<Vec<Document>> {
    if !line.contains("<<") {
        return Ok(Vec::new());
    }
    let lexer =
        Lexer { keeps_quotes: true, keeps_escapes: true, keeps_unset: true, ..Lexer::new('\\') };
    // If the shell cannot read the line either, it says so when it runs it.
    let words = lexer.words(line, &Variables::default()).unwrap_or_default();
    let mut documents = Vec::new();
    for word in words {
        let Some(mut document) = Document::start(&word)? else { continue };
        loop {
            let (last, line) = lines.next().ok_or("unterminated heredoc")?;
            *number = last;
            let end = line.trim_end_matches(['\r', '\n']);
            let end = if document.strips_tabs { end.trim_start_matches('\t') } else { end };
            if end == document.name {
                break;
            }
            document.text.push_str(line);
        }
        documents.push(document);
    }
    Ok(documents)
}

impl Document {
    /// Reads how a document starts, for example `<<EOF`, `<<-"EOF"` or `3<<EOF`. `None` if the word
    /// is something else.
    pub fn start(word: &str) -> std::result::Result<Option<Document>, String> {
        let rest = word.trim_start_matches(|c: char| c.is_ascii_digit());
        let Some(rest) = rest.strip_prefix("<<") else { return Ok(None) };
        let without_tabs = rest.strip_prefix('-');
        let name = without_tabs.unwrap_or(rest).trim_start();
        if name.is_empty() || name.contains('<') {
            return Ok(None);
        }
        let lexer = Lexer { keeps_unset: true, ..Lexer::new('\\') };
        let with_quotes = Lexer { keeps_quotes: true, ..lexer };
        let plain = lexer.words(name, &Variables::default())?;
        let quoted = with_quotes.words(name, &Variables::default())?;
        let ([plain], [quoted]) = (&plain[..], &quoted[..]) else { return Ok(None) };
        let quotes = |text: &str| text.matches(['\'', '"']).count();
        Ok(Some(Document {
            name: plain.clone(),
            expands: quotes(plain) == quotes(quoted),
            strips_tabs: without_tabs.is_some(),
            text: String::new(),
        }))
    }

    /// What programs get to see.
    pub fn content(&self) -> String {
        if !self.strips_tabs {
            return self.text.clone();
        }
        self.text.split_inclusive('\n').map(|line| line.trim_start_matches('\t')).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn first(text: &str) -> Statement {
        parse(text).unwrap().statements.remove(0)
    }

    fn arguments(text: &str) -> Vec<String> {
        first(text).arguments
    }

    #[test]
    fn joins_lines() {
        let parsed = parse(
            "\u{feff}# syntax=docker/dockerfile:1\n# Escape = ` \n\n# about\n#  the image\n\
             from alpine\r\nRUN a `\n  # a comment\n\n  b `  \n\tc\nCMD x ``\n",
        )
        .unwrap();
        let [from, run, cmd] = &parsed.statements[..] else { panic!("{parsed:?}") };
        assert_eq!((parsed.escape, &parsed.with_empty_lines[..]), ('`', &[11][..]));
        assert_eq!(
            (from.keyword.as_str(), &from.comments[..]),
            ("from", &["about".into(), "the image".to_owned()][..])
        );
        assert_eq!(
            (run.arguments[0].as_str(), run.lines),
            ("a   b \tc", Lines { first: 7, last: 11 })
        );
        assert_eq!((cmd.arguments[0].as_str(), cmd.lines), ("x ``", Lines::one(12)));
    }

    #[test]
    fn only_the_first_comments_can_be_directives() {
        let after =
            |start: &str| parse(&format!("{start}# escape=`\nRUN a \\\nb")).map(|p| p.escape);
        assert_eq!(after("# check=skip=all\n"), Ok('`'));
        for start in ["\n", "# hello\n", "# other=1\n", "ARG a\n"] {
            assert_eq!(after(start), Ok('\\'), "{start:?}");
        }
        let error = after("# escape=\\\n").unwrap_err();
        assert_eq!(error.message, "only one escape parser directive can be used");
        assert_eq!(error.lines, Some(Lines::one(2)));
        assert!(
            parse("# escape=x\nRUN a").unwrap_err().message.starts_with("invalid escape token")
        );
    }

    #[test]
    fn splits_flags_and_arguments() {
        let copy = first(r#"COPY --from=a "--chown=x y" --link -- --odd  "c d" /"#);
        assert_eq!(copy.flags, ["--from=a"]);
        assert_eq!(
            copy.arguments,
            [r#""--chown=x"#, r#"y""#, "--link", "--", "--odd", "\"c", "d\"", "/"]
        );
        let copy = first(r#"COPY --from="a b" --x=\"c --link -- --odd /"#);
        assert_eq!(copy.flags, ["--from=a b", "--x=\"c", "--link"]);
        assert_eq!(copy.arguments, ["--odd", "/"]);

        assert_eq!(arguments(r#"ENV a=1 b="2 3" c='\' d=4\ 5"#).len(), 12);
        assert_eq!(arguments(r#"ENV a=1 b="2 3""#), ["a", "1", "=", "b", "\"2 3\"", "="]);
        assert_eq!(arguments("LABEL a  b c = d "), ["a", "b c = d", ""]);
        assert_eq!(arguments("ARG a b=\"c d\" e="), ["a", "b=\"c d\"", "e="]);
        assert_eq!(arguments("ONBUILD COPY a b"), ["COPY", "a", "b"]);
        assert_eq!(arguments("HEALTHCHECK --retries=3 CMD [\"a\", \"b\"]"), ["CMD", "a", "b"]);
        assert_eq!(arguments("HEALTHCHECK none"), ["none"]);
        assert_eq!(arguments("FROM a  AS\tb"), ["a", "AS", "b"]);
    }

    #[test]
    fn knows_lists_in_json() {
        let list = first(r#"RUN [ "a b", "\"c\"" ] "#);
        assert!(list.is_json);
        assert_eq!(list.arguments, ["a b", "\"c\""]);
        // Everything else is a command for the shell.
        for text in ["['a']", "[\"a\"", "[\"a\"] b", "[ -f x ]", "\"a\""] {
            let run = first(&format!("RUN {text}"));
            assert!(!run.is_json && run.arguments == [text], "{run:?}");
        }
        assert!(first("CMD []").is_json);
        let error = parse("FROM a\nCMD [\"a\", 1]").unwrap_err();
        assert!(error.message.starts_with("when using JSON array syntax"));
        assert_eq!(error.lines, Some(Lines::one(2)));
    }

    #[test]
    fn reads_here_documents() {
        let run = first("RUN <<EOF cat - <<-'B C'\necho $a\n  EOF\nEOF\n\tx\n\t\ty\n\tB C\n");
        assert_eq!(run.lines, Lines { first: 1, last: 7 });
        let [one, two] = &run.documents[..] else { panic!("{run:?}") };
        assert_eq!((one.name.as_str(), one.expands), ("EOF", true));
        assert_eq!(one.content(), "echo $a\n  EOF\n");
        assert_eq!((two.name.as_str(), two.expands), ("B C", false));
        assert_eq!((two.text.as_str(), two.content().as_str()), ("\tx\n\t\ty\n", "x\ny\n"));

        for without in
            ["RUN cat <<<EOF", "RUN echo '<<EOF'", "CMD <<EOF", "RUN [\"<<EOF\"]", "RUN a << 2"]
        {
            assert_eq!(
                first(&format!("{without}\nENV a b\n2")).documents.len(),
                usize::from(without.ends_with('2')),
                "{without}"
            );
        }
        assert_eq!(first("ONBUILD RUN <<a\nb\na\n").documents[0].text, "b\n");
        let error = parse("FROM a\nCOPY <<x /y\nz\n").unwrap_err();
        assert_eq!(
            (error.message.as_str(), error.lines),
            ("unterminated heredoc", Some(Lines { first: 2, last: 3 }))
        );
    }

    #[test]
    fn says_what_is_wrong() {
        for (text, message) in [
            ("", "file with no instructions"),
            ("# only\n\n", "file with no instructions"),
            ("ENV a", "ENV must have two arguments"),
            (
                "LABEL a=b c",
                "Syntax error - can't find = in \"c\". Must be of the form: name=value",
            ),
        ] {
            assert_eq!(parse(text).unwrap_err().message, message);
        }
    }
}
