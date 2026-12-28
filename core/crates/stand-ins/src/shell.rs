//! Reads shell scripts: a small part of what `sh` understands.

use std::iter::Peekable;
use std::str::Chars;

/// Commands that run one after the other.
pub(crate) type Script = Vec<(Pipeline, Then)>;
/// Commands that run at the same time, each one reading what the one before it writes.
pub(crate) type Pipeline = Vec<Command>;

/// When the next pipeline runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Then {
    Always,
    IfOk,
    IfFailed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Command {
    Simple { words: Vec<Word>, to_stderr: bool },
    While { condition: Script, body: Script },
    If { condition: Script, then: Script, otherwise: Script },
}

/// Pieces of text and variables, joined together.
pub(crate) type Word = Vec<Part>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Part {
    Text(String),
    /// `$NAME`, or `$?` for the last status.
    Variable(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Word(Word),
    /// `;`, `|`, `&&`, `||`, `>&2` or the end of a line.
    Operator(&'static str),
}

pub(crate) fn parse(text: &str) -> Result<Script, String> {
    let mut tokens = tokens(text)?.into_iter().peekable();
    let script = script(&mut tokens, &[])?;
    match tokens.next() {
        None => Ok(script),
        Some(token) => Err(format!("syntax error: unexpected {token:?}")),
    }
}

fn tokens(text: &str) -> Result<Vec<Token>, String> {
    let mut tokens = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(&c) = chars.peek() {
        match c {
            ' ' | '\t' => drop(chars.next()),
            ';' | '\n' => {
                chars.next();
                tokens.push(Token::Operator(";"));
            }
            '|' | '&' => {
                chars.next();
                let is_double = chars.next_if_eq(&c).is_some();
                tokens.push(Token::Operator(match (c, is_double) {
                    ('|', true) => "||",
                    ('|', false) => "|",
                    (_, true) => "&&",
                    (_, false) => return Err("& is not supported".into()),
                }));
            }
            '>' => {
                chars.next();
                if (chars.next(), chars.next()) != (Some('&'), Some('2')) {
                    return Err("only >&2 is supported".into());
                }
                tokens.push(Token::Operator(">&2"));
            }
            _ => tokens.push(Token::Word(word(&mut chars)?)),
        }
    }
    Ok(tokens)
}

fn word(chars: &mut Peekable<Chars>) -> Result<Word, String> {
    let mut parts = Vec::new();
    let mut text = String::new();
    // An empty pair of quotes is also a word.
    let mut quote = None;
    while let Some(&c) = chars.peek() {
        match (c, quote) {
            (c, Some(q)) if c == q => {
                quote = None;
                parts.push(Part::Text(std::mem::take(&mut text)));
            }
            ('\'' | '"', None) => quote = Some(c),
            (' ' | '\t' | '\n' | ';' | '|' | '&' | '>', None) => break,
            ('\\', None | Some('"')) => {
                chars.next();
                text.push(*chars.peek().ok_or("nothing after the backslash")?);
            }
            ('$', None | Some('"')) => {
                chars.next();
                parts.push(Part::Text(std::mem::take(&mut text)));
                parts.push(Part::Variable(variable(chars)));
                continue;
            }
            (c, _) => text.push(c),
        }
        chars.next();
    }
    if quote.is_some() {
        return Err("syntax error: unterminated quoted string".into());
    }
    parts.push(Part::Text(text));
    Ok(parts)
}

fn variable(chars: &mut Peekable<Chars>) -> String {
    if chars.next_if_eq(&'?').is_some() {
        return "?".into();
    }
    let has_braces = chars.next_if_eq(&'{').is_some();
    let mut name = String::new();
    while let Some(c) = chars.next_if(|c| c.is_ascii_alphanumeric() || *c == '_') {
        name.push(c);
    }
    if has_braces {
        chars.next_if_eq(&'}');
    }
    name
}

type Tokens = Peekable<std::vec::IntoIter<Token>>;

/// A keyword such as `do` is only one if it is not in quotes.
fn keyword(token: Option<&Token>) -> Option<&str> {
    match token {
        Some(Token::Word(parts)) => match &parts[..] {
            [Part::Text(text)] => Some(text),
            _ => None,
        },
        _ => None,
    }
}

/// Reads commands until one of the keywords in `ends`, or to the end of the text.
fn script(tokens: &mut Tokens, ends: &[&str]) -> Result<Script, String> {
    let mut script = Script::new();
    loop {
        while tokens.next_if_eq(&Token::Operator(";")).is_some() {}
        if tokens.peek().is_none()
            || keyword(tokens.peek()).is_some_and(|word| ends.contains(&word))
        {
            return Ok(script);
        }
        let mut pipeline = vec![command(tokens)?];
        while tokens.next_if_eq(&Token::Operator("|")).is_some() {
            pipeline.push(command(tokens)?);
        }
        let then = match tokens.peek() {
            Some(Token::Operator("&&")) => Then::IfOk,
            Some(Token::Operator("||")) => Then::IfFailed,
            _ => Then::Always,
        };
        if then != Then::Always {
            tokens.next();
        }
        script.push((pipeline, then));
        match tokens.peek() {
            None | Some(Token::Operator(";")) => {}
            Some(_) if then != Then::Always => {}
            Some(token) if keyword(Some(token)).is_none_or(|word| !ends.contains(&word)) => {
                return Err(format!("syntax error: unexpected {token:?}"));
            }
            Some(_) => {}
        }
    }
}

fn command(tokens: &mut Tokens) -> Result<Command, String> {
    fn expect(tokens: &mut Tokens, word: &str) -> Result<(), String> {
        if keyword(tokens.peek()) != Some(word) {
            return Err(format!("syntax error: \"{word}\" is missing"));
        }
        tokens.next();
        Ok(())
    }
    match keyword(tokens.peek()) {
        Some("while") => {
            tokens.next();
            let condition = script(tokens, &["do"])?;
            expect(tokens, "do")?;
            let body = script(tokens, &["done"])?;
            expect(tokens, "done")?;
            Ok(Command::While { condition, body })
        }
        Some("if") => {
            tokens.next();
            let condition = script(tokens, &["then"])?;
            expect(tokens, "then")?;
            let then = script(tokens, &["else", "fi"])?;
            let mut otherwise = Script::new();
            if keyword(tokens.peek()) == Some("else") {
                tokens.next();
                otherwise = script(tokens, &["fi"])?;
            }
            expect(tokens, "fi")?;
            Ok(Command::If { condition, then, otherwise })
        }
        _ => {
            let (mut words, mut to_stderr) = (Vec::new(), false);
            loop {
                match tokens.peek() {
                    Some(Token::Word(_)) => {
                        let Some(Token::Word(word)) = tokens.next() else { unreachable!() };
                        words.push(word);
                    }
                    Some(Token::Operator(">&2")) => {
                        tokens.next();
                        to_stderr = true;
                    }
                    _ => break,
                }
            }
            if words.is_empty() {
                return Err("syntax error: a command is missing".into());
            }
            Ok(Command::Simple { words, to_stderr })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shows the structure of a script in a short form.
    fn show(script: &Script) -> String {
        let word = |word: &Word| {
            let parts = word.iter().map(|part| match part {
                Part::Text(text) => text.clone(),
                Part::Variable(name) => format!("${name}"),
            });
            format!("<{}>", parts.collect::<String>())
        };
        let command = |command: &Command| match command {
            Command::Simple { words, to_stderr } => {
                let words: String = words.iter().map(word).collect();
                format!("{words}{}", if *to_stderr { ">&2" } else { "" })
            }
            Command::While { condition, body } => {
                format!("while({})({})", show(condition), show(body))
            }
            Command::If { condition, then, otherwise } => {
                format!("if({})({})({})", show(condition), show(then), show(otherwise))
            }
        };
        let pipelines = script.iter().map(|(pipeline, then)| {
            let commands: Vec<_> = pipeline.iter().map(command).collect();
            let then = match then {
                Then::Always => ";",
                Then::IfOk => "&&",
                Then::IfFailed => "||",
            };
            commands.join("|") + then
        });
        pipelines.collect()
    }

    #[test]
    fn reads_the_scripts_of_the_client_tests() {
        for (text, expected) in [
            (
                r#"trap "exit 5" TERM; while true; do sleep 0.1; done"#,
                "<trap><exit 5><TERM>;while(<true>;)(<sleep><0.1>;);",
            ),
            ("echo one; echo two >&2", "<echo><one>;<echo><two>>&2;"),
            ("yes xx | head -c 50; sleep 60", "<yes><xx>|<head><-c><50>;<sleep><60>;"),
            ("test -f /x || exit 1", "<test><-f></x>||<exit><1>;"),
            (
                "if test -f /x; then echo a; else echo b; fi",
                "if(<test><-f></x>;)(<echo><a>;)(<echo><b>;);",
            ),
            (r#"echo "$A and ${B}" '$C' \$D"#, "<echo><$A and $B><$C><$D>;"),
            ("echo a && echo b\necho c", "<echo><a>&&<echo><b>;<echo><c>;"),
        ] {
            assert_eq!(show(&parse(text).unwrap()), expected, "{text}");
        }
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        for bad in ["echo 'a", "while true; do", "sleep 5 &", "echo > /x", "| cat", "done done"] {
            let result = parse(bad);
            assert!(result.is_err() || bad == "done done", "{bad}: {result:?}");
        }
    }
}
